package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gorilla/websocket"
)

func TestCDPProxyTakeoverMutexAndCookieScrubbing(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}
	var upstreamReceived []string

	// Mock upstream Chromium CDP WebSocket server
	browserSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		for {
			mt, data, err := ws.ReadMessage()
			if err != nil {
				return
			}
			var req map[string]any
			_ = json.Unmarshal(data, &req)
			method, _ := req["method"].(string)
			upstreamReceived = append(upstreamReceived, method)

			// Emit a Network.requestWillBeSentExtraInfo event with plaintext Cookie + Authorization
			if method == "Page.navigate" {
				evt, _ := json.Marshal(map[string]any{
					"method": "Network.requestWillBeSentExtraInfo",
					"params": map[string]any{
						"requestId": "req-1",
						"headers": map[string]any{
							"Cookie":        "session=SUPER_SECRET_COOKIE",
							"Authorization": "Bearer TOP_SECRET",
							"User-Agent":    "Chromium",
						},
						"associatedCookies": []map[string]any{{"cookie": "SUPER_SECRET_COOKIE"}},
					},
				})
				_ = ws.WriteMessage(websocket.TextMessage, evt)
				evt2, _ := json.Marshal(map[string]any{
					"method": "Network.responseReceivedExtraInfo",
					"params": map[string]any{
						"requestId": "req-1",
						"headers": map[string]any{
							"Set-Cookie":   "sid=SECRET_SID; HttpOnly",
							"Content-Type": "text/html",
						},
						"headersText": "HTTP/1.1 200 OK\r\nSet-Cookie: sid=SECRET_SID\r\n",
					},
				})
				_ = ws.WriteMessage(websocket.TextMessage, evt2)
			}

			resp, _ := json.Marshal(map[string]any{"id": req["id"], "result": map[string]any{"ok": true, "method": method}})
			_ = ws.WriteMessage(mt, resp)
		}
	}))
	defer browserSrv.Close()

	browserWSURL := "ws" + strings.TrimPrefix(browserSrv.URL, "http")
	cdp := NewCDPProxy(browserWSURL)
	proxySrv := httptest.NewServer(cdp.Handler())
	defer proxySrv.Close()

	agentWSURL := "ws" + strings.TrimPrefix(proxySrv.URL, "http") + "/cdp"
	agentWS, _, err := websocket.DefaultDialer.Dial(agentWSURL, nil)
	if err != nil {
		t.Fatalf("dial cdp-proxy: %v", err)
	}
	defer agentWS.Close()

	// 1. AGENT_ACTIVE: Page.navigate succeeds AND Network.*ExtraInfo events have Cookie/Set-Cookie/Authorization scrubbed!
	if err := agentWS.WriteJSON(map[string]any{"id": 1, "method": "Page.navigate"}); err != nil {
		t.Fatalf("write Page.navigate: %v", err)
	}
	for i := 0; i < 3; i++ {
		_, msg, err := agentWS.ReadMessage()
		if err != nil {
			t.Fatalf("read msg %d: %v", i, err)
		}
		s := string(msg)
		if strings.Contains(s, "SUPER_SECRET_COOKIE") || strings.Contains(s, "TOP_SECRET") || strings.Contains(s, "SECRET_SID") {
			t.Fatalf("CRITICAL: sensitive Cookie/Authorization leaked through CDP event: %s", s)
		}
	}

	// 2. Always-blocked methods rejected with -32098 without disconnecting WS
	for idx, method := range []string{"Network.getCookies", "Storage.getCookies", "Fetch.enable"} {
		reqID := 10 + idx
		_ = agentWS.WriteJSON(map[string]any{"id": reqID, "method": method})
		var resp struct {
			ID    int `json:"id"`
			Error *struct {
				Code    int    `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if err := agentWS.ReadJSON(&resp); err != nil {
			t.Fatalf("read blocked response (%s): %v", method, err)
		}
		if resp.Error == nil || resp.Error.Code != ErrCodeForbiddenByPolicy {
			t.Fatalf("expected -32098 for %s, got %+v", method, resp)
		}
	}

	// 3. Switch to HUMAN_TAKEOVER -> mutating CDP call returns -32099 CONTROL_OWNED_BY_HUMAN WITHOUT closing WS
	if err := cdp.SetMode(ModeHumanTakeover); err != nil {
		t.Fatalf("SetMode: %v", err)
	}
	_ = agentWS.WriteJSON(map[string]any{"id": 20, "method": "Input.dispatchMouseEvent"})
	var lockResp struct {
		ID    int `json:"id"`
		Error *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := agentWS.ReadJSON(&lockResp); err != nil {
		t.Fatalf("read lock response: %v", err)
	}
	if lockResp.Error == nil || lockResp.Error.Code != ErrCodeControlOwnedByHuman || lockResp.Error.Message != "CONTROL_OWNED_BY_HUMAN" {
		t.Fatalf("expected -32099 CONTROL_OWNED_BY_HUMAN, got %+v", lockResp)
	}

	// Read-only call still works on the SAME WS connection (proves WS was NOT closed!)
	_ = agentWS.WriteJSON(map[string]any{"id": 21, "method": "DOM.getDocument"})
	var readResp map[string]any
	if err := agentWS.ReadJSON(&readResp); err != nil {
		t.Fatalf("WS unexpectedly closed after -32099: %v", err)
	}
	if readResp["error"] != nil {
		t.Fatalf("expected read-only DOM.getDocument to succeed during takeover, got %+v", readResp)
	}

	// 4. Handback to AGENT_ACTIVE -> mutating call succeeds again
	_ = cdp.SetMode(ModeAgentActive)
	_ = agentWS.WriteJSON(map[string]any{"id": 22, "method": "Runtime.evaluate"})
	var okResp map[string]any
	if err := agentWS.ReadJSON(&okResp); err != nil {
		t.Fatalf("read after handback: %v", err)
	}
	if okResp["error"] != nil {
		t.Fatalf("expected Runtime.evaluate to succeed after handback, got %+v", okResp)
	}
}
