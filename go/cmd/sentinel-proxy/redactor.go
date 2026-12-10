package main

import (
	"bytes"
	"encoding/base64"
	"io"
	"net/http"
	"net/url"
	"strings"
)

const RedactedPlaceholder = "[REDACTED_CREDENTIAL]"

// buildSecretPatterns returns raw, URL-encoded, and Base64-encoded variants of each secret
// so upstream error reflections cannot leak injected credentials in any encoding.
func buildSecretPatterns(secrets []string) [][]byte {
	seen := make(map[string]struct{})
	var out [][]byte
	add := func(s string) {
		if len(s) < 4 {
			return
		}
		if _, ok := seen[s]; ok {
			return
		}
		seen[s] = struct{}{}
		out = append(out, []byte(s))
	}
	for _, sec := range secrets {
		if sec == "" {
			continue
		}
		add(sec)
		add(url.QueryEscape(sec))
		add(base64.StdEncoding.EncodeToString([]byte(sec)))
		add(base64.RawStdEncoding.EncodeToString([]byte(sec)))
	}
	return out
}

// StreamingRedactor wraps an io.ReadCloser with a sliding-window buffer so secrets split
// across arbitrary TCP/HTTP chunk boundaries are reliably redacted while preserving streaming.
type StreamingRedactor struct {
	src        io.ReadCloser
	patterns   [][]byte
	maxPatLen  int
	pending    []byte
	outBuf     []byte
	eof        bool
	redactedCt int
}

func NewStreamingRedactor(src io.ReadCloser, secrets []string) *StreamingRedactor {
	pats := buildSecretPatterns(secrets)
	maxLen := 0
	for _, p := range pats {
		if len(p) > maxLen {
			maxLen = len(p)
		}
	}
	return &StreamingRedactor{
		src:       src,
		patterns:  pats,
		maxPatLen: maxLen,
	}
}

func (r *StreamingRedactor) Read(p []byte) (int, error) {
	if len(r.patterns) == 0 {
		return r.src.Read(p)
	}
	for len(r.outBuf) == 0 {
		if r.eof {
			if len(r.pending) == 0 {
				return 0, io.EOF
			}
			r.outBuf = r.redactBytes(r.pending)
			r.pending = nil
			break
		}
		tmp := make([]byte, max(4096, len(p)))
		n, err := r.src.Read(tmp)
		if n > 0 {
			r.pending = append(r.pending, tmp[:n]...)
			r.pending = r.redactBytes(r.pending)
			keep := r.maxPatLen - 1
			if len(r.pending) > keep {
				emitLen := len(r.pending) - keep
				r.outBuf = append(r.outBuf, r.pending[:emitLen]...)
				r.pending = append([]byte(nil), r.pending[emitLen:]...)
			}
		}
		if err != nil {
			if err == io.EOF {
				r.eof = true
				if len(r.outBuf) == 0 && len(r.pending) > 0 {
					r.outBuf = r.redactBytes(r.pending)
					r.pending = nil
				}
				break
			}
			return 0, err
		}
	}
	n := copy(p, r.outBuf)
	r.outBuf = r.outBuf[n:]
	return n, nil
}

func (r *StreamingRedactor) Close() error {
	return r.src.Close()
}

func (r *StreamingRedactor) redactBytes(in []byte) []byte {
	cur := in
	for _, pat := range r.patterns {
		if bytes.Contains(cur, pat) {
			r.redactedCt++
			cur = bytes.ReplaceAll(cur, pat, []byte(RedactedPlaceholder))
		}
	}
	return cur
}

// ScrubResponseHeaders removes Authorization headers and, when real vault credentials
// were injected into the request, strips managed Set-Cookie headers and redacts any
// secret reflected in arbitrary response headers.
func ScrubResponseHeaders(hdr http.Header, secrets []string) {
	hdr.Del("Authorization")
	hdr.Del("Proxy-Authorization")
	if len(secrets) == 0 {
		return
	}
	hdr.Del("Set-Cookie")
	pats := buildSecretPatterns(secrets)
	for k, vals := range hdr {
		for i, v := range vals {
			nv := v
			for _, p := range pats {
				if strings.Contains(nv, string(p)) {
					nv = strings.ReplaceAll(nv, string(p), RedactedPlaceholder)
				}
			}
			vals[i] = nv
		}
		hdr[k] = vals
	}
}
