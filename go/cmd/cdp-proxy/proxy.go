package main

import (
	"encoding/json"
	"fmt"
	"io"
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
	upstreamURL  string // explicit WS URL (for direct /cdp or unit tests)
	upstreamHTTP string // host:port of Chromium CDP HTTP+WS bridge (e.g. 127.0.0.1:xxxxx)
	upstreamVNC  string // host:port of x11vnc RFB TCP bridge
	upgrader     websocket.Upgrader

	mu                 sync.RWMutex
	mode               ControlMode
	blockedWrites      int64
	blockedPolicy      int64
	scrubbedEvents     int64
	droppedRFBInputs   int64
	modifierResetsSent int64

	rfbMu       sync.Mutex
	rfbSessions map[*rfbSession]struct{}
}

func NewCDPProxy(upstreamURL string) *CDPProxy {
	return NewCDPProxyFull(upstreamURL, "", "")
}

func NewCDPProxyFull(upstreamWS, upstreamHTTP, upstreamVNC string) *CDPProxy {
	return &CDPProxy{
		upstreamURL:  upstreamWS,
		upstreamHTTP: upstreamHTTP,
		upstreamVNC:  upstreamVNC,
		mode:         ModeAgentActive,
		upgrader: websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool { return true },
		},
		rfbSessions: make(map[*rfbSession]struct{}),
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
		prev := p.mode
		p.mode = m
		p.mu.Unlock()
		// When leaving HUMAN_TAKEOVER, immediately flush modifier keyUp + pointer release
		// to every connected RFB session to guarantee zero stuck keys.
		if prev == ModeHumanTakeover && m != ModeHumanTakeover {
			p.BroadcastRFBModifierReset()
		}
		return nil
	default:
		return fmt.Errorf("invalid cdp control mode: %q", m)
	}
}

func (p *CDPProxy) SetUpstream(cdpHTTPAddr, vncTCPAddr string) {
	p.mu.Lock()
	if cdpHTTPAddr != "" {
		p.upstreamHTTP = cdpHTTPAddr
	}
	if vncTCPAddr != "" {
		p.upstreamVNC = vncTCPAddr
	}
	p.mu.Unlock()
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
			"mode":                 p.mode,
			"blocked_writes":       p.blockedWrites,
			"blocked_policy":       p.blockedPolicy,
			"scrubbed_events":      p.scrubbedEvents,
			"dropped_rfb_inputs":   p.droppedRFBInputs,
			"modifier_resets_sent": p.modifierResetsSent,
			"upstream_http":        p.upstreamHTTP,
			"upstream_vnc":         p.upstreamVNC,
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
	mux.HandleFunc("POST /v1/upstream", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			CDPHTTPAddr string `json:"cdp_http_addr"`
			VNCTCPAddr  string `json:"vnc_tcp_addr"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeCDPJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		p.SetUpstream(body.CDPHTTPAddr, body.VNCTCPAddr)
		writeCDPJSON(w, http.StatusOK, map[string]any{"ok": true})
	})

	// Chromium CDP JSON discovery proxy (rewrites webSocketDebuggerUrl to point through cdp-proxy)
	mux.HandleFunc("/json", p.handleCDPJSON)
	mux.HandleFunc("/json/", p.handleCDPJSON)

	// CDP Policy & Takeover Mutex WebSocket proxy
	mux.HandleFunc("/cdp", p.handleWS)
	mux.HandleFunc("/devtools/", p.handleWS)

	// Host-side RFB/VNC WebSocket Display Gate (VIEW_ONLY vs HUMAN_TAKEOVER + modifier reset)
	mux.HandleFunc("/vnc", p.handleVNCWS)
	return mux
}

func (p *CDPProxy) handleCDPJSON(w http.ResponseWriter, r *http.Request) {
	p.mu.RLock()
	httpAddr := p.upstreamHTTP
	p.mu.RUnlock()
	if httpAddr == "" {
		writeCDPJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "upstream cdp http not configured"})
		return
	}
	targetURL := "http://" + httpAddr + r.URL.RequestURI()
	req, err := http.NewRequestWithContext(r.Context(), r.Method, targetURL, nil)
	if err != nil {
		writeCDPJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	// Chromium checks Host header on /json endpoints; set localhost:9222
	req.Host = "127.0.0.1:9222"
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		writeCDPJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		writeCDPJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	// Rewrite ws://127.0.0.1:9222/devtools/... -> ws://<proxy-host>/devtools/...
	rewritten := strings.ReplaceAll(string(body), "ws://127.0.0.1:9222/", "ws://"+r.Host+"/")
	rewritten = strings.ReplaceAll(rewritten, "ws://localhost:9222/", "ws://"+r.Host+"/")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(resp.StatusCode)
	_, _ = io.WriteString(w, rewritten)
}

func (p *CDPProxy) handleWS(w http.ResponseWriter, r *http.Request) {
	p.mu.RLock()
	target := p.upstreamURL
	httpAddr := p.upstreamHTTP
	p.mu.RUnlock()

	if q := r.URL.Query().Get("upstream"); q != "" {
		target = q
	} else if strings.HasPrefix(r.URL.Path, "/devtools/") && httpAddr != "" {
		target = "ws://" + httpAddr + r.URL.RequestURI()
	}

	clientWS, err := p.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer clientWS.Close()

	dialHdr := http.Header{"Host": []string{"127.0.0.1:9222"}}
	upstreamWS, _, err := websocket.DefaultDialer.Dial(target, dialHdr)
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
