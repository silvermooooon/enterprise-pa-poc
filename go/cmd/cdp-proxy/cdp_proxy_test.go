package main

import (
	"encoding/json"
	"io"
	"net"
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

func TestRFBGateViewOnlyDropAndModifierReset(t *testing.T) {
	// Mock TCP VNC/RFB server recording received client frames
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen mock vnc: %v", err)
	}
	defer ln.Close()

	connCh := make(chan net.Conn, 1)
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		_, _ = c.Write([]byte("RFB 003.008\n"))
		connCh <- c
	}()

	cdp := NewCDPProxyFull("", "", ln.Addr().String())
	srv := httptest.NewServer(cdp.Handler())
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/vnc"
	ws, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial /vnc: %v", err)
	}
	defer ws.Close()

	vncConn := <-connCh
	defer vncConn.Close()

	// Complete RFB handshake: version (12B) + secType (1B) + ClientInit (1B) = 14B exact
	_, _, _ = ws.ReadMessage()
	_ = ws.WriteMessage(websocket.BinaryMessage, append([]byte("RFB 003.008\n"), 1, 1))
	hsBuf := make([]byte, 14)
	if _, err := io.ReadFull(vncConn, hsBuf); err != nil {
		t.Fatalf("read 14B RFB handshake: %v", err)
	}

	// While in AGENT_ACTIVE (VIEW_ONLY), KeyEvent (type=4, 8B) MUST be dropped at host gate!
	keyDown := []byte{4, 1, 0, 0, 0, 0, 0, 'a'}
	_ = ws.WriteMessage(websocket.BinaryMessage, keyDown)
	// Send FramebufferUpdateRequest (type=3, 10B) which MUST pass
	fbReq := []byte{3, 0, 0, 0, 0, 0, 0, 10, 0, 10}
	_ = ws.WriteMessage(websocket.BinaryMessage, fbReq)

	got := make([]byte, 10)
	if _, err := io.ReadFull(vncConn, got); err != nil {
		t.Fatalf("read 10B FramebufferUpdateRequest: %v", err)
	}
	if got[0] != 3 {
		t.Fatalf("expected VIEW_ONLY gate to drop KeyEvent and forward FramebufferUpdateRequest (3), got msg type %d", got[0])
	}

	// Switch to HUMAN_TAKEOVER -> KeyEvent MUST pass!
	_ = cdp.SetMode(ModeHumanTakeover)
	_ = ws.WriteMessage(websocket.BinaryMessage, keyDown)
	got2 := make([]byte, 8)
	if _, err := io.ReadFull(vncConn, got2); err != nil {
		t.Fatalf("read 8B KeyEvent in HUMAN_TAKEOVER: %v", err)
	}
	if got2[0] != 4 {
		t.Fatalf("expected KeyEvent (4) forwarded in HUMAN_TAKEOVER, got %v", got2)
	}

	// Transition HUMAN_TAKEOVER -> SYNCING_STATE -> MUST inject modifier keyUp + pointer release!
	_ = cdp.SetMode(ModeSyncingState)
	resetBytes := make([]byte, 70)
	if _, err := io.ReadFull(vncConn, resetBytes); err != nil {
		t.Fatalf("read 70B modifier+pointer reset burst: %v", err)
	}
	// 8 modifier keyUp events (8*8=64B) + 1 pointer release (6B) = 70B
	if len(resetBytes) != 70 || resetBytes[0] != 4 || resetBytes[1] != 0 || resetBytes[64] != 5 || resetBytes[65] != 0 {
		t.Fatalf("expected 70-byte modifier+pointer reset burst, got len=%d bytes=%v", len(resetBytes), resetBytes)
	}
}
