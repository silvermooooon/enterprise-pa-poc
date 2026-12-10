package main

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"syscall"
)

var (
	ErrSSRFBlocked = errors.New("ssrf_blocked_destination")

	blockedPrefixes = mustParsePrefixes([]string{
		"0.0.0.0/8",
		"10.0.0.0/8",
		"100.64.0.0/10",
		"127.0.0.0/8",
		"169.254.0.0/16",
		"172.16.0.0/12",
		"192.168.0.0/16",
		"224.0.0.0/4",
		"240.0.0.0/4",
		"::1/128",
		"::/128",
		"fc00::/7",
		"fe80::/10",
		"ff00::/8",
	})
)

func mustParsePrefixes(cidrs []string) []netip.Prefix {
	out := make([]netip.Prefix, 0, len(cidrs))
	for _, c := range cidrs {
		out = append(out, netip.MustParsePrefix(c))
	}
	return out
}

// SSRFGuard enforces TOCTOU-free destination IP checks inside net.Dialer.Control.
// allowedAddrs may ONLY contain explicitly configured local test-harness upstream host:port
// entries (e.g. "127.0.0.1:19001"). Any other private, loopback, or link-local IP
// (including 169.254.169.254 and ::ffff:169.254.169.254) is unconditionally rejected.
type SSRFGuard struct {
	allowedAddrs map[string]struct{}
}

func NewSSRFGuard(allowedHostPorts []string) *SSRFGuard {
	m := make(map[string]struct{}, len(allowedHostPorts))
	for _, hp := range allowedHostPorts {
		if t := strings.TrimSpace(hp); t != "" {
			if ap, err := netip.ParseAddrPort(t); err == nil {
				m[netip.AddrPortFrom(ap.Addr().Unmap(), ap.Port()).String()] = struct{}{}
			} else {
				m[t] = struct{}{}
			}
		}
	}
	return &SSRFGuard{allowedAddrs: m}
}

func (g *SSRFGuard) IsBlockedAddrPort(ap netip.AddrPort) bool {
	unmapped := netip.AddrPortFrom(ap.Addr().Unmap(), ap.Port())
	if _, ok := g.allowedAddrs[unmapped.String()]; ok {
		return false
	}
	return isBlockedIP(unmapped.Addr())
}

func isBlockedIP(addr netip.Addr) bool {
	addr = addr.Unmap()
	if !addr.IsValid() {
		return true
	}
	for _, pfx := range blockedPrefixes {
		if pfx.Contains(addr) {
			return true
		}
	}
	return false
}

// ControlFn returns a net.Dialer.Control callback that validates the post-DNS resolved
// socket destination BEFORE the kernel issues connect(2), eliminating DNS rebinding TOCTOU.
func (g *SSRFGuard) ControlFn() func(network, address string, c syscall.RawConn) error {
	return func(network, address string, _ syscall.RawConn) error {
		ap, err := netip.ParseAddrPort(address)
		if err != nil {
			host, portStr, splitErr := net.SplitHostPort(address)
			if splitErr != nil {
				return fmt.Errorf("%w: invalid address %q", ErrSSRFBlocked, address)
			}
			ip, ipErr := netip.ParseAddr(host)
			if ipErr != nil {
				return fmt.Errorf("%w: invalid ip %q", ErrSSRFBlocked, host)
			}
			var port uint16
			_, _ = fmt.Sscanf(portStr, "%d", &port)
			ap = netip.AddrPortFrom(ip, port)
		}
		if g.IsBlockedAddrPort(ap) {
			return fmt.Errorf("%w: %s", ErrSSRFBlocked, ap.Addr().Unmap().String())
		}
		return nil
	}
}
