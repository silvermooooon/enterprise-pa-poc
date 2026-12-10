package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"

	"github.com/gorilla/websocket"
)

type ControlMode string

const (
	ModeAgentActive   ControlMode = "AGENT_ACTIVE"
	ModePausingAgent  ControlMode = "PAUSING_AGENT"
	ModeHumanTakeover ControlMode = "HUMAN_TAKEOVER"
	ModeSyncingState  ControlMode = "SYNCING_STATE"
)

const (
	ErrCodeControlOwnedByHuman = -32099
	ErrCodeForbiddenByPolicy   = -32098
)

var sensitiveHeaders = map[string]bool{
	"cookie":              true,
	"set-cookie":          true,
	"authorization":       true,
	"proxy-authorization": true,
}

type CDPProxy struct {
	upstreamURL string
	upgrader    websocket.Upgrader

	mu             sync.RWMutex
	mode           ControlMode
	blockedWrites  int64
	blockedPolicy  int64
	scrubbedEvents int64
}

func NewCDPProxy(upstreamURL string) *CDPProxy {
	return &CDPProxy{
		upstreamURL: upstreamURL,
		mode:        ModeAgentActive,
		upgrader: websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool { return true },
		},
	}
}

func (p *CDPProxy) Mode() ControlMode {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.mode
}

func (p *CDPProxy) SetMode(m ControlMode) error {
	switch m {
	case ModeAgentActive, ModePausingAgent, ModeHumanTakeover, ModeSyncingState:
		p.mu.Lock()
		p.mode = m
		p.mu.Unlock()
		return nil
	default:
		return fmt.Errorf("invalid cdp control mode: %q", m)
	}
}

func IsAlwaysBlockedMethod(method string) bool {
	if method == "Network.getCookies" || method == "Network.getAllCookies" || method == "Storage.getCookies" {
		return true
	}
	return strings.HasPrefix(method, "Fetch.")
}

func IsMutatingMethod(method string) bool {
	if strings.HasPrefix(method, "Input.") ||
		strings.HasPrefix(method, "Emulation.") ||
		strings.HasPrefix(method, "DOM.set") {
		return true
	}
	switch method {
	case "Page.navigate", "Page.reload", "Page.navigateToHistoryEntry", "Page.handleJavaScriptDialog",
		"Page.setDocumentContent", "Runtime.evaluate", "Runtime.callFunctionOn",
		"DOM.focus", "DOM.removeNode", "DOM.setFileInputFiles",
		"Target.createTarget", "Target.activateTarget", "Target.closeTarget":
		return true
	}
	return false
}

// ScrubCDPEvent strips sensitive Cookie / Set-Cookie / Authorization headers from
// Browser -> Agent CDP events (especially Network.requestWillBeSentExtraInfo and
// Network.responseReceivedExtraInfo).
func ScrubCDPEvent(raw []byte) ([]byte, bool) {
	var msg map[string]any
	if err := json.Unmarshal(raw, &msg); err != nil {
		return raw, false
	}
	method, _ := msg["method"].(string)
	switch method {
	case "Network.requestWillBeSentExtraInfo",
		"Network.responseReceivedExtraInfo",
		"Network.requestWillBeSent",
		"Network.responseReceived":
	default:
		return raw, false
	}

	params, ok := msg["params"].(map[string]any)
	if !ok {
		return raw, false
	}
	changed := false
	if scrubHeaderMap(params, "headers") {
		changed = true
	}
	if _, ok := params["headersText"]; ok {
		params["headersText"] = "[REDACTED_HEADERS]"
		changed = true
	}
	if _, ok := params["associatedCookies"]; ok {
		params["associatedCookies"] = []any{}
		changed = true
	}
	if reqObj, ok := params["request"].(map[string]any); ok {
		if scrubHeaderMap(reqObj, "headers") {
			changed = true
		}
	}
	if respObj, ok := params["response"].(map[string]any); ok {
		if scrubHeaderMap(respObj, "headers") {
			changed = true
		}
		if scrubHeaderMap(respObj, "requestHeaders") {
			changed = true
		}
	}
	if !changed {
		return raw, false
	}
	out, err := json.Marshal(msg)
	if err != nil {
		return raw, false
	}
	return out, true
}

func scrubHeaderMap(obj map[string]any, key string) bool {
	hdrs, ok := obj[key].(map[string]any)
	if !ok {
		return false
	}
	changed := false
	for k := range hdrs {
		if sensitiveHeaders[strings.ToLower(k)] {
			delete(hdrs, k)
			changed = true
		}
	}
	return changed
}

func (p *CDPProxy) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeCDPJSON(w, http.StatusOK, map[string]any{"ok": true, "mode": p.Mode()})
	})
	mux.HandleFunc("GET /v1/state", func(w http.ResponseWriter, r *http.Request) {
		p.mu.RLock()
		st := map[string]any{
			"mode":            p.mode,
			"blocked_writes":  p.blockedWrites,
			"blocked_policy":  p.blockedPolicy,
			"scrubbed_events": p.scrubbedEvents,
		}
		p.mu.RUnlock()
		writeCDPJSON(w, http.StatusOK, st)
	})
	mux.HandleFunc("POST /v1/mode", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Mode ControlMode `json:"mode"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeCDPJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		if err := p.SetMode(body.Mode); err != nil {
			writeCDPJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeCDPJSON(w, http.StatusOK, map[string]any{"mode": p.Mode()})
	})
	mux.HandleFunc("/cdp", p.handleWS)
	mux.HandleFunc("/devtools/", p.handleWS)
	return mux
}

func (p *CDPProxy) handleWS(w http.ResponseWriter, r *http.Request) {
	target := p.upstreamURL
	if q := r.URL.Query().Get("upstream"); q != "" {
		target = q
	}
	clientWS, err := p.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer clientWS.Close()

	upstreamWS, _, err := websocket.DefaultDialer.Dial(target, nil)
	if err != nil {
		_ = clientWS.WriteJSON(map[string]any{
			"error": map[string]any{"code": -32000, "message": "upstream cdp dial failed: " + err.Error()},
		})
		return
	}
	defer upstreamWS.Close()

	var clientWriteMu sync.Mutex
	writeClient := func(msgType int, data []byte) error {
		clientWriteMu.Lock()
		defer clientWriteMu.Unlock()
		return clientWS.WriteMessage(msgType, data)
	}

	done := make(chan struct{})
	// Upstream Browser -> Agent (scrub sensitive headers in Network.*ExtraInfo events)
	go func() {
		defer close(done)
		for {
			mt, data, err := upstreamWS.ReadMessage()
			if err != nil {
				return
			}
			if mt == websocket.TextMessage {
				if scrubbed, changed := ScrubCDPEvent(data); changed {
					p.mu.Lock()
					p.scrubbedEvents++
					p.mu.Unlock()
					data = scrubbed
				}
			}
			if err := writeClient(mt, data); err != nil {
				return
			}
		}
	}()

	// Agent -> Upstream Browser (enforce takeover mutex + cookie/fetch policy)
	for {
		mt, data, err := clientWS.ReadMessage()
		if err != nil {
			return
		}
		if mt == websocket.TextMessage {
			var req struct {
				ID        any    `json:"id"`
				Method    string `json:"method"`
				SessionID string `json:"sessionId,omitempty"`
			}
			if json.Unmarshal(data, &req) == nil && req.Method != "" {
				if IsAlwaysBlockedMethod(req.Method) {
					p.mu.Lock()
					p.blockedPolicy++
					p.mu.Unlock()
					errResp := buildCDPError(req.ID, req.SessionID, ErrCodeForbiddenByPolicy, "FORBIDDEN_BY_POLICY: "+req.Method)
					_ = writeClient(websocket.TextMessage, errResp)
					continue
				}
				if p.Mode() != ModeAgentActive && IsMutatingMethod(req.Method) {
					p.mu.Lock()
					p.blockedWrites++
					p.mu.Unlock()
					errResp := buildCDPError(req.ID, req.SessionID, ErrCodeControlOwnedByHuman, "CONTROL_OWNED_BY_HUMAN")
					_ = writeClient(websocket.TextMessage, errResp)
					continue
				}
			}
		}
		if err := upstreamWS.WriteMessage(mt, data); err != nil {
			return
		}
	}
}

func buildCDPError(id any, sessionID string, code int, msg string) []byte {
	resp := map[string]any{
		"id": id,
		"error": map[string]any{
			"code":    code,
			"message": msg,
		},
	}
	if sessionID != "" {
		resp["sessionId"] = sessionID
	}
	b, _ := json.Marshal(resp)
	return b
}

func writeCDPJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
