package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/enterprise-pa/pa-core-poc/pkg/vault"
)

type TunnelIdentity struct {
	SandboxID string
	UserID    string
}

type AuditEvent struct {
	Timestamp time.Time `json:"timestamp"`
	SandboxID string    `json:"sandbox_id"`
	UserID    string    `json:"user_id"`
	Method    string    `json:"method"`
	Host      string    `json:"host"`
	Path      string    `json:"path"`
	Decision  string    `json:"decision"` // ALLOW, DENY, ESCALATE_APPROVED, ESCALATE_DENIED
	Reason    string    `json:"reason"`
	Status    int       `json:"status"`
}

type ApprovalRequest struct {
	ID           string    `json:"id"`
	SandboxID    string    `json:"sandbox_id"`
	UserID       string    `json:"user_id"`
	Method       string    `json:"method"`
	URL          string    `json:"url"`
	Host         string    `json:"host"`
	Path         string    `json:"path"`
	TokenID      string    `json:"token_id"`
	Status       string    `json:"status"` // PENDING, APPROVED, DENIED, TIMEOUT
	DecisionMode string    `json:"decision_mode,omitempty"`
	Scope        string    `json:"scope,omitempty"`
	CreatedAt    time.Time `json:"created_at"`
	DecidedAt    *time.Time `json:"decided_at,omitempty"`
	decisionCh   chan bool
}

type AllowRule struct {
	Key       string    `json:"key"`
	SandboxID string    `json:"sandbox_id"`
	UserID    string    `json:"user_id"`
	Scope     string    `json:"scope"` // destination_domain | connector
	Host      string    `json:"host,omitempty"`
	TokenID   string    `json:"token_id,omitempty"`
	CreatedAt time.Time `json:"created_at"`
}

type SentinelConfig struct {
	Vault             *vault.Vault
	MITMCA            *MITMCA
	TunnelSecret      string
	SSRFGuard         *SSRFGuard
	HostOverrides     map[string]string // hostname -> dial host:port (for local mock upstreams)
	UpstreamRootCAs   *x509.CertPool
	UpstreamInsecure  bool
	ApprovalTimeout   time.Duration
	ReverseProxyMap   map[string]string // /proxy/<name>/ -> upstream base URL
}

type SentinelProxy struct {
	cfg           SentinelConfig
	httpClient    *http.Client
	mu            sync.RWMutex
	tainted       map[string]bool
	approvals     map[string]*ApprovalRequest
	allowRules    map[string]AllowRule
	audit         []AuditEvent
	hostOverrides map[string]string
	reverseMap    map[string]string
}

func NewSentinelProxy(cfg SentinelConfig) *SentinelProxy {
	if cfg.ApprovalTimeout <= 0 {
		cfg.ApprovalTimeout = 30 * time.Second
	}
	if cfg.SSRFGuard == nil {
		cfg.SSRFGuard = NewSSRFGuard(nil)
	}
	overrides := make(map[string]string)
	for k, v := range cfg.HostOverrides {
		overrides[strings.ToLower(k)] = v
	}
	revMap := make(map[string]string)
	for k, v := range cfg.ReverseProxyMap {
		revMap[k] = v
	}

	sp := &SentinelProxy{
		cfg:           cfg,
		tainted:       make(map[string]bool),
		approvals:     make(map[string]*ApprovalRequest),
		allowRules:    make(map[string]AllowRule),
		hostOverrides: overrides,
		reverseMap:    revMap,
	}

	baseDialer := &net.Dialer{
		Timeout:   10 * time.Second,
		KeepAlive: 30 * time.Second,
		Control:   cfg.SSRFGuard.ControlFn(),
	}

	transport := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, _, err := net.SplitHostPort(addr)
			if err == nil {
				sp.mu.RLock()
				target, ok := sp.hostOverrides[strings.ToLower(host)]
				sp.mu.RUnlock()
				if ok {
					addr = target
				}
			}
			return baseDialer.DialContext(ctx, network, addr)
		},
		TLSClientConfig: &tls.Config{
			RootCAs:            cfg.UpstreamRootCAs,
			InsecureSkipVerify: cfg.UpstreamInsecure,
			MinVersion:         tls.VersionTLS12,
		},
		ForceAttemptHTTP2:     false,
		MaxIdleConns:          100,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}

	// MANDATORY INVARIANT #1: Never auto-follow 3xx redirects on the host.
	sp.httpClient = &http.Client{
		Transport: transport,
		Timeout:   60 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	return sp
}

// ServeTunnelUDS accepts hypervisor-attested connections from sandboxd workers.
func (sp *SentinelProxy) ServeTunnelUDS(ln net.Listener) error {
	for {
		conn, err := ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return nil
			}
			return err
		}
		go sp.handleTunnelConn(conn)
	}
}

func (sp *SentinelProxy) handleTunnelConn(conn net.Conn) {
	defer conn.Close()
	br := bufio.NewReader(conn)
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	line, err := br.ReadString('\n')
	if err != nil {
		return
	}
	_ = conn.SetReadDeadline(time.Time{})

	parts := strings.Fields(strings.TrimSpace(line))
	if len(parts) < 3 || parts[0] != "SENTINEL-TUNNEL-V1" {
		_, _ = io.WriteString(conn, "HTTP/1.1 403 Forbidden\r\nContent-Length: 21\r\n\r\ninvalid tunnel header")
		return
	}
	sandboxID := parts[1]
	userID := parts[2]
	secret := ""
	if len(parts) >= 4 {
		secret = parts[3]
	}
	if sp.cfg.TunnelSecret != "" && subtle.ConstantTimeCompare([]byte(secret), []byte(sp.cfg.TunnelSecret)) != 1 {
		_, _ = io.WriteString(conn, "HTTP/1.1 403 Forbidden\r\nContent-Length: 21\r\n\r\ninvalid tunnel secret")
		return
	}

	id := TunnelIdentity{SandboxID: sandboxID, UserID: userID}
	sp.serveProxyStream(conn, br, id)
}

func (sp *SentinelProxy) serveProxyStream(conn net.Conn, br *bufio.Reader, id TunnelIdentity) {
	for {
		req, err := http.ReadRequest(br)
		if err != nil {
			return
		}
		if req.Method == http.MethodConnect {
			sp.handleConnectMITM(conn, req, id)
			return
		}
		sp.handlePlainHTTPProxy(conn, req, id, "")
		if req.Close {
			return
		}
	}
}

func (sp *SentinelProxy) handleConnectMITM(conn net.Conn, connectReq *http.Request, id TunnelIdentity) {
	targetHost := connectReq.Host
	if sp.cfg.MITMCA == nil {
		_, _ = io.WriteString(conn, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 18\r\n\r\nmitm ca configured")
		return
	}
	if _, err := io.WriteString(conn, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		return
	}

	var negotiatedSNI string
	tlsCfg := &tls.Config{
		MinVersion: tls.VersionTLS12,
		GetCertificate: func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
			negotiatedSNI = strings.ToLower(strings.TrimSpace(hello.ServerName))
			certHost := negotiatedSNI
			if certHost == "" {
				certHost = targetHost
			}
			return sp.cfg.MITMCA.CertForHost(certHost)
		},
	}

	tlsConn := tls.Server(conn, tlsCfg)
	if err := tlsConn.Handshake(); err != nil {
		return
	}
	defer tlsConn.Close()

	br := bufio.NewReader(tlsConn)
	for {
		req, err := http.ReadRequest(br)
		if err != nil {
			return
		}
		req.URL.Scheme = "https"
		if req.URL.Host == "" {
			req.URL.Host = req.Host
		}
		if req.URL.Host == "" {
			req.URL.Host = targetHost
		}
		sp.handlePlainHTTPProxy(tlsConn, req, id, negotiatedSNI)
		if req.Close {
			return
		}
	}
}

func (sp *SentinelProxy) handlePlainHTTPProxy(conn net.Conn, req *http.Request, id TunnelIdentity, tlsSNI string) {
	defer req.Body.Close()

	if req.URL.Scheme == "" {
		req.URL.Scheme = "http"
	}
	if req.URL.Host == "" {
		req.URL.Host = req.Host
	}
	targetHostOnly := extractHostOnly(req.URL.Host)

	// MANDATORY INVARIANT: Enforce TLS SNI == HTTP Host on HTTPS MITM
	if tlsSNI != "" && !strings.EqualFold(tlsSNI, targetHostOnly) {
		sp.recordAudit(id, req.Method, targetHostOnly, req.URL.Path, "DENY", "tls_sni_host_mismatch", http.StatusForbidden)
		writeJSONProxyError(conn, http.StatusForbidden, "tls_sni_host_mismatch", fmt.Sprintf("SNI %q != Host %q", tlsSNI, targetHostOnly))
		return
	}

	outReq, injectedSecrets, status, errCode, errMsg := sp.evaluateAndPrepareRequest(req.Context(), req, id)
	if status != 0 {
		writeJSONProxyError(conn, status, errCode, errMsg)
		return
	}

	resp, err := sp.httpClient.Do(outReq)
	if err != nil {
		if errors.Is(err, ErrSSRFBlocked) {
			sp.recordAudit(id, req.Method, targetHostOnly, req.URL.Path, "DENY", "ssrf_blocked_destination", http.StatusForbidden)
			writeJSONProxyError(conn, http.StatusForbidden, "ssrf_blocked_destination", err.Error())
			return
		}
		writeJSONProxyError(conn, http.StatusBadGateway, "upstream_error", err.Error())
		return
	}
	defer resp.Body.Close()

	// Scrub response headers & wrap body in streaming sliding-window redactor
	ScrubResponseHeaders(resp.Header, injectedSecrets)
	bodyReader := io.Reader(resp.Body)
	if len(injectedSecrets) > 0 {
		redactor := NewStreamingRedactor(resp.Body, injectedSecrets)
		bodyReader = redactor
		// Length may change when redacting; switch to chunked/unbounded transfer
		resp.Header.Del("Content-Length")
		resp.ContentLength = -1
	}

	resp.Header.Set("Connection", "close")
	// Write status line + headers + streamed body
	statusText := http.StatusText(resp.StatusCode)
	if _, err := fmt.Fprintf(conn, "HTTP/1.1 %d %s\r\n", resp.StatusCode, statusText); err != nil {
		return
	}
	resp.Header.Del("Transfer-Encoding")
	if resp.ContentLength >= 0 {
		resp.Header.Set("Content-Length", fmt.Sprintf("%d", resp.ContentLength))
		_ = resp.Header.Write(conn)
		_, _ = io.WriteString(conn, "\r\n")
		_, _ = io.Copy(conn, bodyReader)
	} else {
		resp.Header.Set("Transfer-Encoding", "chunked")
		_ = resp.Header.Write(conn)
		_, _ = io.WriteString(conn, "\r\n")
		cw := httputil.NewChunkedWriter(conn)
		_, _ = io.Copy(cw, bodyReader)
		_ = cw.Close()
		_, _ = io.WriteString(conn, "\r\n")
	}
	req.Close = true
}

func (sp *SentinelProxy) evaluateAndPrepareRequest(ctx context.Context, inReq *http.Request, id TunnelIdentity) (*http.Request, []string, int, string, string) {
	targetHost := extractHostOnly(inReq.URL.Host)
	method := strings.ToUpper(inReq.Method)
	reqPath := inReq.URL.Path
	if reqPath == "" {
		reqPath = "/"
	}

	// Collect all surrogate tokens present across headers and query string
	foundTokens := make(map[string]struct{})
	for _, vals := range inReq.Header {
		for _, v := range vals {
			for _, tok := range sp.cfg.Vault.FindSurrogatesInString(v) {
				foundTokens[tok] = struct{}{}
			}
			// Catch unknown tokens with reserved surrogate prefixes to prevent accidental leak
			for _, pfx := range []string{"surr_v1_", "ghp_SURR", "sk-surr-v1-"} {
				if idx := strings.Index(v, pfx); idx >= 0 {
					end := idx + len(pfx)
					for end < len(v) && !strings.ContainsRune(" \t\r\n;,'\"&", rune(v[end])) {
						end++
					}
					foundTokens[v[idx:end]] = struct{}{}
				}
			}
		}
	}
	if inReq.URL.RawQuery != "" {
		for _, tok := range sp.cfg.Vault.FindSurrogatesInString(inReq.URL.RawQuery) {
			foundTokens[tok] = struct{}{}
		}
	}

	sp.mu.RLock()
	isTainted := sp.tainted[id.SandboxID]
	sp.mu.RUnlock()

	if len(foundTokens) == 0 && isTainted {
		sp.recordAudit(id, method, targetHost, reqPath, "DENY", "sandbox_tainted_egress_blocked", http.StatusForbidden)
		return nil, nil, http.StatusForbidden, "sandbox_tainted_egress_blocked", "egress denied while sandbox is tainted"
	}

	replacements := make(map[string]string)
	var injectedSecrets []string

	for tok := range foundTokens {
		binding, ok := sp.cfg.Vault.LookupByToken(tok)
		if !ok {
			sp.recordAudit(id, method, targetHost, reqPath, "DENY", "unknown_surrogate_token", http.StatusForbidden)
			return nil, nil, http.StatusForbidden, "unknown_surrogate_token", "unrecognized surrogate token"
		}
		// 1. Hypervisor-attested (sandbox_id, user_id) binding check
		if binding.SandboxID != id.SandboxID || binding.UserID != id.UserID {
			sp.recordAudit(id, method, targetHost, reqPath, "DENY", "cross_vm_token_replay_blocked", http.StatusForbidden)
			return nil, nil, http.StatusForbidden, "cross_vm_token_replay_blocked", "token does not belong to caller sandbox/user"
		}
		// 2. Expiration check
		if time.Now().UTC().After(binding.ExpiresAt) {
			sp.recordAudit(id, method, targetHost, reqPath, "DENY", "token_expired", http.StatusForbidden)
			return nil, nil, http.StatusForbidden, "token_expired", "surrogate token has expired"
		}
		// 3. Taint check
		if binding.BlockWhenTainted && isTainted {
			sp.recordAudit(id, method, targetHost, reqPath, "DENY", "blocked_when_tainted", http.StatusForbidden)
			return nil, nil, http.StatusForbidden, "blocked_when_tainted", "token blocked under tainted sandbox"
		}
		// 4. Allowed host check (defeats prompt-injection exfil AND 302 redirect hijacking!)
		if !hostAllowed(targetHost, binding.AllowedHosts) {
			sp.recordAudit(id, method, targetHost, reqPath, "DENY", "host_not_allowed", http.StatusForbidden)
			return nil, nil, http.StatusForbidden, "host_not_allowed", fmt.Sprintf("host %q not in token allowed_hosts", targetHost)
		}
		// 5. Path prefix & deny patterns
		if len(binding.AllowedPathPrefixes) > 0 && !matchesAnyPrefix(reqPath, binding.AllowedPathPrefixes) {
			sp.recordAudit(id, method, targetHost, reqPath, "DENY", "path_not_allowed", http.StatusForbidden)
			return nil, nil, http.StatusForbidden, "path_not_allowed", fmt.Sprintf("path %q not allowed", reqPath)
		}
		if matchesAnySubstring(reqPath, binding.DenyPathPatterns) {
			sp.recordAudit(id, method, targetHost, reqPath, "DENY", "path_denied", http.StatusForbidden)
			return nil, nil, http.StatusForbidden, "path_denied", fmt.Sprintf("path %q matches deny pattern", reqPath)
		}
		// 6. Method check: ESCALATE vs ALLOW vs DENY
		if containsString(binding.RequireApprovalMethods, method) {
			if sp.matchesAllowRule(id.SandboxID, targetHost, binding.TokenID) {
				sp.recordAudit(id, method, targetHost, reqPath, "ALLOW", "always_allow_rule", http.StatusOK)
			} else {
				approved, reason := sp.waitForApproval(ctx, id, method, inReq.URL.String(), targetHost, reqPath, binding.TokenID)
				if !approved {
					sp.recordAudit(id, method, targetHost, reqPath, "ESCALATE_DENIED", reason, http.StatusForbidden)
					return nil, nil, http.StatusForbidden, "approval_denied", reason
				}
				sp.recordAudit(id, method, targetHost, reqPath, "ESCALATE_APPROVED", "human_approved", http.StatusOK)
			}
		} else if len(binding.AllowedMethods) > 0 && !containsString(binding.AllowedMethods, method) {
			sp.recordAudit(id, method, targetHost, reqPath, "DENY", "method_not_allowed", http.StatusForbidden)
			return nil, nil, http.StatusForbidden, "method_not_allowed", fmt.Sprintf("method %q not allowed", method)
		}

		// 7. Resolve real secret in host RAM ONLY after all policy gates pass
		realSec, err := sp.cfg.Vault.ResolveRealSecret(ctx, binding)
		if err != nil {
			sp.recordAudit(id, method, targetHost, reqPath, "DENY", "vault_resolve_failed", http.StatusForbidden)
			return nil, nil, http.StatusForbidden, "vault_resolve_failed", err.Error()
		}
		replacements[tok] = realSec
		injectedSecrets = append(injectedSecrets, realSec)
	}

	// Build outbound request with surrogate -> real secret substitution
	outURL := *inReq.URL
	if outURL.RawQuery != "" && len(replacements) > 0 {
		q := outURL.RawQuery
		for surr, real := range replacements {
			q = strings.ReplaceAll(q, surr, real)
		}
		outURL.RawQuery = q
	}
	outReq, err := http.NewRequestWithContext(ctx, method, outURL.String(), inReq.Body)
	if err != nil {
		return nil, nil, http.StatusBadRequest, "bad_request", err.Error()
	}
	outReq.Host = inReq.Host
	outReq.ContentLength = inReq.ContentLength
	for k, vals := range inReq.Header {
		if strings.EqualFold(k, "Proxy-Connection") || strings.EqualFold(k, "Proxy-Authorization") {
			continue
		}
		for _, v := range vals {
			nv := v
			for surr, real := range replacements {
				nv = strings.ReplaceAll(nv, surr, real)
			}
			outReq.Header.Add(k, nv)
		}
	}

	sp.recordAudit(id, method, targetHost, reqPath, "ALLOW", fmt.Sprintf("injected=%d", len(injectedSecrets)), http.StatusOK)
	return outReq, injectedSecrets, 0, "", ""
}

func (sp *SentinelProxy) waitForApproval(ctx context.Context, id TunnelIdentity, method, rawURL, host, reqPath, tokenID string) (bool, string) {
	buf := make([]byte, 8)
	_, _ = rand.Read(buf)
	appID := "apr_" + hex.EncodeToString(buf)
	ar := &ApprovalRequest{
		ID:         appID,
		SandboxID:  id.SandboxID,
		UserID:     id.UserID,
		Method:     method,
		URL:        rawURL,
		Host:       host,
		Path:       reqPath,
		TokenID:    tokenID,
		Status:     "PENDING",
		CreatedAt:  time.Now().UTC(),
		decisionCh: make(chan bool, 1),
	}
	sp.mu.Lock()
	sp.approvals[appID] = ar
	sp.mu.Unlock()
	log.Printf("[sentinel] ESCALATE approval_id=%s sandbox=%s user=%s %s %s", appID, id.SandboxID, id.UserID, method, rawURL)

	timer := time.NewTimer(sp.cfg.ApprovalTimeout)
	defer timer.Stop()
	select {
	case approved := <-ar.decisionCh:
		if approved {
			return true, "approved"
		}
		return false, "denied_by_operator"
	case <-timer.C:
		sp.mu.Lock()
		if ar.Status == "PENDING" {
			ar.Status = "TIMEOUT"
		}
		sp.mu.Unlock()
		return false, "approval_timeout"
	case <-ctx.Done():
		return false, "request_cancelled"
	}
}

func (sp *SentinelProxy) recordAudit(id TunnelIdentity, method, host, path, decision, reason string, status int) {
	sp.mu.Lock()
	defer sp.mu.Unlock()
	sp.audit = append(sp.audit, AuditEvent{
		Timestamp: time.Now().UTC(),
		SandboxID: id.SandboxID,
		UserID:    id.UserID,
		Method:    method,
		Host:      host,
		Path:      path,
		Decision:  decision,
		Reason:    reason,
		Status:    status,
	})
	if len(sp.audit) > 1000 {
		sp.audit = sp.audit[len(sp.audit)-1000:]
	}
}

// AdminHandler exposes the control-plane REST API for authd secret registration,
// approval queue decisions, taint flags, audit inspection, and explicit reverse proxy routes.
func (sp *SentinelProxy) AdminHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "service": "sentinel-proxy"})
	})
	mux.HandleFunc("POST /v1/secrets", func(w http.ResponseWriter, r *http.Request) {
		var req vault.IssueRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		resp, err := sp.cfg.Vault.Issue(r.Context(), req)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, resp)
	})
	mux.HandleFunc("GET /v1/bindings", func(w http.ResponseWriter, r *http.Request) {
		userFilter := r.URL.Query().Get("user_id")
		writeJSON(w, http.StatusOK, map[string]any{"bindings": sp.cfg.Vault.ListBindings(userFilter)})
	})
	mux.HandleFunc("PATCH /v1/bindings/{token_id}/policy", func(w http.ResponseWriter, r *http.Request) {
		tokenID := r.PathValue("token_id")
		var body struct {
			Policy string `json:"policy"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		meta, err := sp.cfg.Vault.UpdateBindingPolicy(tokenID, body.Policy)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"binding": meta, "policy": strings.ToUpper(strings.TrimSpace(body.Policy))})
	})
	mux.HandleFunc("GET /v1/allow-rules", func(w http.ResponseWriter, r *http.Request) {
		sp.mu.RLock()
		rules := make([]AllowRule, 0, len(sp.allowRules))
		for _, rule := range sp.allowRules {
			rules = append(rules, rule)
		}
		sp.mu.RUnlock()
		writeJSON(w, http.StatusOK, map[string]any{"rules": rules})
	})
	mux.HandleFunc("POST /v1/allow-rules", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			SandboxID string `json:"sandbox_id"`
			UserID    string `json:"user_id"`
			Scope     string `json:"scope"`
			Host      string `json:"host"`
			TokenID   string `json:"token_id"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		rule := sp.addAllowRule(body.SandboxID, body.UserID, body.Scope, body.Host, body.TokenID)
		writeJSON(w, http.StatusOK, map[string]any{"rule": rule})
	})
	mux.HandleFunc("GET /v1/approvals", func(w http.ResponseWriter, r *http.Request) {
		statusFilter := r.URL.Query().Get("status")
		sp.mu.RLock()
		out := make([]*ApprovalRequest, 0, len(sp.approvals))
		for _, a := range sp.approvals {
			if statusFilter == "" || a.Status == statusFilter {
				cp := *a
				out = append(out, &cp)
			}
		}
		sp.mu.RUnlock()
		writeJSON(w, http.StatusOK, map[string]any{"approvals": out})
	})
	mux.HandleFunc("POST /v1/approvals/{id}/approve", func(w http.ResponseWriter, r *http.Request) {
		sp.decideApproval(w, r.PathValue("id"), true, "allow_once", "")
	})
	mux.HandleFunc("POST /v1/approvals/{id}/deny", func(w http.ResponseWriter, r *http.Request) {
		sp.decideApproval(w, r.PathValue("id"), false, "deny", "")
	})
	mux.HandleFunc("POST /v1/approvals/{id}/decision", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Decision string `json:"decision"`
			Scope    string `json:"scope"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		dec := strings.ToLower(strings.TrimSpace(body.Decision))
		switch dec {
		case "allow_once", "approve":
			sp.decideApproval(w, r.PathValue("id"), true, "allow_once", "")
		case "allow_always":
			scope := strings.ToLower(strings.TrimSpace(body.Scope))
			if scope == "" {
				scope = "destination_domain"
			}
			sp.decideApproval(w, r.PathValue("id"), true, "allow_always", scope)
		case "deny":
			sp.decideApproval(w, r.PathValue("id"), false, "deny", "")
		default:
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid decision"})
		}
	})
	mux.HandleFunc("POST /v1/taint/{sandbox_id}", func(w http.ResponseWriter, r *http.Request) {
		sbID := r.PathValue("sandbox_id")
		var body struct {
			Tainted bool `json:"tainted"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		sp.mu.Lock()
		sp.tainted[sbID] = body.Tainted
		sp.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"sandbox_id": sbID, "tainted": body.Tainted})
	})
	mux.HandleFunc("GET /v1/audit", func(w http.ResponseWriter, r *http.Request) {
		sp.mu.RLock()
		cp := append([]AuditEvent(nil), sp.audit...)
		sp.mu.RUnlock()
		writeJSON(w, http.StatusOK, map[string]any{"events": cp})
	})
	// Explicit reverse proxy endpoint: /proxy/{service}/{path...}
	mux.HandleFunc("/proxy/{service}/", func(w http.ResponseWriter, r *http.Request) {
		svc := r.PathValue("service")
		sp.mu.RLock()
		baseStr, ok := sp.reverseMap[svc]
		sp.mu.RUnlock()
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "unknown reverse proxy service"})
			return
		}
		targetURL, err := url.Parse(baseStr)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		id := TunnelIdentity{
			SandboxID: r.Header.Get("X-Sentinel-Sandbox-ID"),
			UserID:    r.Header.Get("X-Sentinel-User-ID"),
		}
		rp := &httputil.ReverseProxy{
			FlushInterval: -1, // Zero-buffering SSE streaming
			Transport:     sp.httpClient.Transport,
			Rewrite: func(pr *httputil.ProxyRequest) {
				pr.SetURL(targetURL)
				pr.Out.URL.Path = strings.TrimPrefix(r.URL.Path, "/proxy/"+svc)
				if pr.Out.URL.Path == "" {
					pr.Out.URL.Path = "/"
				}
			},
		}
		_ = id
		rp.ServeHTTP(w, r)
	})
	return mux
}

func (sp *SentinelProxy) matchesAllowRule(sandboxID, host, tokenID string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	sp.mu.RLock()
	defer sp.mu.RUnlock()
	if _, ok := sp.allowRules[sandboxID+"|host|"+h]; ok {
		return true
	}
	if tokenID != "" {
		if _, ok := sp.allowRules[sandboxID+"|token|"+tokenID]; ok {
			return true
		}
	}
	return false
}

func (sp *SentinelProxy) addAllowRule(sandboxID, userID, scope, host, tokenID string) AllowRule {
	h := strings.ToLower(strings.TrimSpace(host))
	sc := strings.ToLower(strings.TrimSpace(scope))
	if sc != "connector" {
		sc = "destination_domain"
	}
	key := sandboxID + "|host|" + h
	if sc == "connector" && tokenID != "" {
		key = sandboxID + "|token|" + tokenID
	}
	rule := AllowRule{
		Key:       key,
		SandboxID: sandboxID,
		UserID:    userID,
		Scope:     sc,
		Host:      h,
		TokenID:   tokenID,
		CreatedAt: time.Now().UTC(),
	}
	sp.mu.Lock()
	sp.allowRules[key] = rule
	sp.mu.Unlock()
	return rule
}

func (sp *SentinelProxy) decideApproval(w http.ResponseWriter, id string, approve bool, mode, scope string) {
	sp.mu.Lock()
	ar, ok := sp.approvals[id]
	if !ok {
		sp.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "approval not found"})
		return
	}
	if ar.Status != "PENDING" {
		st := ar.Status
		sp.mu.Unlock()
		writeJSON(w, http.StatusConflict, map[string]any{"error": "already decided", "status": st})
		return
	}
	now := time.Now().UTC()
	ar.DecidedAt = &now
	ar.DecisionMode = mode
	ar.Scope = scope
	if approve {
		ar.Status = "APPROVED"
	} else {
		ar.Status = "DENIED"
	}
	sbID := ar.SandboxID
	uid := ar.UserID
	host := ar.Host
	tokID := ar.TokenID
	sp.mu.Unlock()

	var createdRule *AllowRule
	if approve && mode == "allow_always" {
		r := sp.addAllowRule(sbID, uid, scope, host, tokID)
		createdRule = &r
	}

	select {
	case ar.decisionCh <- approve:
	default:
	}
	resp := map[string]any{"id": id, "status": ar.Status, "decision": mode, "scope": scope}
	if createdRule != nil {
		resp["allow_rule"] = createdRule
	}
	writeJSON(w, http.StatusOK, resp)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeJSONProxyError(conn net.Conn, status int, code, msg string) {
	body, _ := json.Marshal(map[string]any{"error": code, "message": msg})
	_, _ = fmt.Fprintf(conn, "HTTP/1.1 %d %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
		status, http.StatusText(status), len(body), body)
}

func extractHostOnly(hostPort string) string {
	h := strings.TrimSpace(hostPort)
	if host, _, err := net.SplitHostPort(h); err == nil {
		return strings.ToLower(host)
	}
	return strings.ToLower(h)
}

func hostAllowed(host string, allowed []string) bool {
	host = strings.ToLower(host)
	for _, a := range allowed {
		a = strings.ToLower(strings.TrimSpace(a))
		if a == "" {
			continue
		}
		if a == host {
			return true
		}
		if strings.HasPrefix(a, "*.") && strings.HasSuffix(host, a[1:]) {
			return true
		}
	}
	return false
}

func matchesAnyPrefix(p string, prefixes []string) bool {
	for _, pfx := range prefixes {
		if strings.HasPrefix(p, pfx) {
			return true
		}
	}
	return false
}

func matchesAnySubstring(p string, pats []string) bool {
	for _, pat := range pats {
		if pat != "" && strings.Contains(p, pat) {
			return true
		}
	}
	return false
}

func containsString(list []string, target string) bool {
	for _, s := range list {
		if strings.EqualFold(s, target) {
			return true
		}
	}
	return false
}
