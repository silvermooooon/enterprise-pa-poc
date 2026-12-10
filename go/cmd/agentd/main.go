package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	pbvsock "github.com/enterprise-pa/pa-core-poc/pkg/vsock"
)

const (
	browserCellCDPSock = "/run/browser-cell/cdp.sock"
	browserCellVNCSock = "/run/browser-cell/vnc.sock"
)

func main() {
	controlPort := flag.Uint("control-port", uint(pbvsock.ControlPort), "vsock port for control RPC")
	egressPort := flag.Uint("egress-port", uint(pbvsock.EgressPort), "host vsock port for egress proxy tunnel")
	cdpPort := flag.Uint("cdp-port", uint(pbvsock.BrowserCDPPort), "vsock port for host cdp-proxy -> browser-cell CDP")
	vncPort := flag.Uint("vnc-port", uint(pbvsock.BrowserVNCPort), "vsock port for host RFB gate -> browser-cell x11vnc")
	proxyListen := flag.String("proxy-listen", "127.0.0.1:8080", "local TCP address for guest HTTP/HTTPS proxy tunnel")
	unixFallback := flag.String("unix", "", "optional Unix socket path (for local host unit testing)")

	// Internal --browser-bridge mode: runs inside isolated browser-ns network namespace
	browserBridge := flag.Bool("browser-bridge", false, "run browser-ns Unix<->TCP + egress proxy bridge")
	cdpSock := flag.String("cdp-sock", browserCellCDPSock, "Unix socket path bridging to Chromium CDP")
	vncSock := flag.String("vnc-sock", browserCellVNCSock, "Unix socket path bridging to x11vnc RFB")
	cdpTarget := flag.String("cdp-target", "127.0.0.1:9222", "Chromium CDP TCP target inside browser-ns")
	vncTarget := flag.String("vnc-target", "127.0.0.1:5900", "x11vnc TCP target inside browser-ns")
	flag.Parse()

	log.SetPrefix("[agentd] ")
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)

	if *browserBridge {
		runBrowserBridge(*cdpSock, *cdpTarget, *vncSock, *vncTarget, *proxyListen, uint32(*egressPort))
		return
	}

	// Start local HTTP/HTTPS egress proxy tunnel (127.0.0.1:8080 -> host vsock:5001)
	if *proxyListen != "" && *unixFallback == "" {
		go runEgressTunnel(*proxyListen, uint32(*egressPort))
	}

	// Start host->guest vsock bridges for Browser Cell CDP (5002) and VNC/RFB (5003)
	if *unixFallback == "" {
		go runVsockToUnixBridge(uint32(*cdpPort), browserCellCDPSock, "browser-cdp")
		go runVsockToUnixBridge(uint32(*vncPort), browserCellVNCSock, "browser-vnc")
	}

	if *unixFallback != "" {
		_ = os.Remove(*unixFallback)
		ln, err := net.Listen("unix", *unixFallback)
		if err != nil {
			log.Fatalf("listen unix %s: %v", *unixFallback, err)
		}
		log.Printf("listening on unix %s", *unixFallback)
		serveListener(ln)
		return
	}

	// Main vsock accept loop with automatic re-listen recovery (resilient across VM suspend/resume)
	for {
		ln, err := listenVsock(uint32(*controlPort))
		if err != nil {
			log.Printf("vsock listen(%d) failed: %v; retrying in 250ms", *controlPort, err)
			time.Sleep(250 * time.Millisecond)
			continue
		}
		log.Printf("listening on virtio-vsock port %d (pid=%d)", *controlPort, os.Getpid())
		serveListener(ln)
		_ = ln.Close()
		time.Sleep(100 * time.Millisecond)
	}
}

// runBrowserBridge runs inside the isolated browser-ns network namespace so Chromium and x11vnc
// stay unreachable from root-netns agent shell commands while remaining reachable via root:browser
// Unix sockets and host vsock.
func runBrowserBridge(cdpSock, cdpTarget, vncSock, vncTarget, proxyListen string, egressPort uint32) {
	log.SetPrefix("[browser-bridge] ")
	if proxyListen != "" {
		go runEgressTunnel(proxyListen, egressPort)
	}
	go serveUnixToTCP(cdpSock, cdpTarget, "cdp")
	go serveUnixToTCP(vncSock, vncTarget, "vnc")
	select {}
}

func serveUnixToTCP(sockPath, tcpTarget, label string) {
	_ = os.MkdirAll(filepath.Dir(sockPath), 0o750)
	_ = os.Remove(sockPath)
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		log.Fatalf("listen %s (%s): %v", sockPath, label, err)
	}
	_ = os.Chmod(sockPath, 0o660)
	chownBrowserSocket(sockPath)
	log.Printf("bridging unix %s -> tcp %s", sockPath, tcpTarget)
	for {
		c, err := ln.Accept()
		if err != nil {
			time.Sleep(50 * time.Millisecond)
			continue
		}
		go func(src net.Conn) {
			defer src.Close()
			dst, err := net.DialTimeout("tcp", tcpTarget, 5*time.Second)
			if err != nil {
				return
			}
			defer dst.Close()
			spliceConns(src, dst)
		}(c)
	}
}

func runVsockToUnixBridge(port uint32, unixPath, label string) {
	for {
		ln, err := listenVsock(port)
		if err != nil {
			time.Sleep(500 * time.Millisecond)
			continue
		}
		log.Printf("listening on virtio-vsock:%d -> %s (%s)", port, unixPath, label)
		for {
			vc, err := ln.Accept()
			if err != nil {
				break
			}
			go func(src net.Conn) {
				defer src.Close()
				dst, err := net.DialTimeout("unix", unixPath, 5*time.Second)
				if err != nil {
					return
				}
				defer dst.Close()
				spliceConns(src, dst)
			}(vc)
		}
		_ = ln.Close()
		time.Sleep(150 * time.Millisecond)
	}
}

func spliceConns(a, b net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(b, a)
		if cw, ok := b.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(a, b)
		if cw, ok := a.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
	}()
	wg.Wait()
}

func serveListener(ln net.Listener) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			log.Printf("accept error: %v", err)
			return
		}
		go handleConn(conn)
	}
}

func handleConn(conn net.Conn) {
	defer conn.Close()
	for {
		var req pbvsock.Request
		if err := pbvsock.ReadFrame(conn, &req); err != nil {
			if !errors.Is(err, io.EOF) {
				// peer closed
			}
			return
		}
		resp := dispatch(&req)
		if err := pbvsock.WriteFrame(conn, resp); err != nil {
			return
		}
	}
}

func dispatch(req *pbvsock.Request) *pbvsock.Response {
	var (
		res any
		err error
	)
	switch req.Method {
	case "health":
		res, err = handleHealth()
	case "exec":
		res, err = handleExec(req.Params)
	case "readFile":
		res, err = handleReadFile(req.Params)
	case "writeFile":
		res, err = handleWriteFile(req.Params)
	case "listDir":
		res, err = handleListDir(req.Params)
	case "syncClock":
		res, err = handleSyncClock(req.Params)
	case "stats":
		res, err = handleStats()
	case "startBrowserCell":
		res, err = handleBrowserCell("start")
	case "restartBrowserCell":
		res, err = handleBrowserCell("restart")
	default:
		err = fmt.Errorf("unknown method: %s", req.Method)
	}

	if err != nil {
		return &pbvsock.Response{ID: req.ID, OK: false, Error: err.Error()}
	}
	raw, mErr := json.Marshal(res)
	if mErr != nil {
		return &pbvsock.Response{ID: req.ID, OK: false, Error: mErr.Error()}
	}
	return &pbvsock.Response{ID: req.ID, OK: true, Result: raw}
}

func handleBrowserCell(action string) (*pbvsock.BrowserCellResult, error) {
	script := "/usr/local/bin/browser-cell-start.sh"
	if action == "restart" {
		script = "/usr/local/bin/browser-cell-restart.sh"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/sh", script)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("browser-cell %s failed: %w: %s", action, err, strings.TrimSpace(string(out)))
	}
	sandboxMode := "unknown"
	if b, err := os.ReadFile("/var/lib/browser-cell/sandbox_mode.txt"); err == nil {
		sandboxMode = strings.TrimSpace(string(b))
	}
	pid := 0
	if b, err := os.ReadFile("/var/lib/browser-cell/chromium.pid"); err == nil {
		pid, _ = strconv.Atoi(strings.TrimSpace(string(b)))
	}
	cdpOK := probeUnixSock(browserCellCDPSock)
	vncOK := probeUnixSock(browserCellVNCSock)
	return &pbvsock.BrowserCellResult{
		OK:          cdpOK && vncOK,
		CDPReady:    cdpOK,
		VNCReady:    vncOK,
		SandboxMode: sandboxMode,
		ChromiumPID: pid,
		Message:     strings.TrimSpace(string(out)),
	}, nil
}

func probeUnixSock(sockPath string) bool {
	c, err := net.DialTimeout("unix", sockPath, 2*time.Second)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

func isBrowserRestrictedPath(p string) bool {
	clean := filepath.Clean(p)
	return clean == "/var/lib/browser-cell" ||
		strings.HasPrefix(clean, "/var/lib/browser-cell/") ||
		clean == "/run/browser-cell" ||
		strings.HasPrefix(clean, "/run/browser-cell/")
}

func handleHealth() (*pbvsock.HealthResult, error) {
	hn, _ := os.Hostname()
	return &pbvsock.HealthResult{
		OK:              true,
		PID:             os.Getpid(),
		Hostname:        hn,
		Kernel:          getKernelRelease(),
		UptimeSec:       getUptimeSec(),
		GuestTimeUnixMs: nowUnixMs(),
	}, nil
}

func defaultGuestEnv() []string {
	base := map[string]string{
		"PATH":                "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		"HOME":                "/home/agent",
		"USER":                "agent",
		"HTTP_PROXY":          "http://127.0.0.1:8080",
		"HTTPS_PROXY":         "http://127.0.0.1:8080",
		"http_proxy":          "http://127.0.0.1:8080",
		"https_proxy":         "http://127.0.0.1:8080",
		"NO_PROXY":            "127.0.0.1,localhost",
		"no_proxy":            "127.0.0.1,localhost",
		"SSL_CERT_FILE":       "/etc/ssl/certs/ca-certificates.crt",
		"CURL_CA_BUNDLE":      "/etc/ssl/certs/ca-certificates.crt",
		"REQUESTS_CA_BUNDLE":  "/etc/ssl/certs/ca-certificates.crt",
		"NODE_EXTRA_CA_CERTS": "/etc/ssl/certs/sentinel-ca.pem",
	}
	out := make([]string, 0, len(base))
	for k, v := range base {
		out = append(out, k+"="+v)
	}
	return out
}

func mergeEnv(base []string, overrides map[string]string) []string {
	m := make(map[string]string, len(base)+len(overrides))
	for _, kv := range base {
		if k, v, ok := strings.Cut(kv, "="); ok {
			m[k] = v
		}
	}
	for k, v := range overrides {
		if v == "" {
			delete(m, k)
		} else {
			m[k] = v
		}
	}
	out := make([]string, 0, len(m))
	for k, v := range m {
		out = append(out, k+"="+v)
	}
	return out
}

func handleExec(raw json.RawMessage) (*pbvsock.ExecResult, error) {
	var p pbvsock.ExecParams
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, fmt.Errorf("decode exec params: %w", err)
	}
	if p.Cmd == "" {
		return nil, errors.New("cmd is required")
	}

	timeout := 30 * time.Second
	if p.TimeoutMs > 0 {
		timeout = time.Duration(p.TimeoutMs) * time.Millisecond
	}

	var cmd *exec.Cmd
	var ctx context.Context
	var cancel context.CancelFunc
	if p.Detach {
		if p.Shell {
			cmd = exec.Command("/bin/sh", "-c", p.Cmd)
		} else {
			cmd = exec.Command(p.Cmd, p.Args...)
		}
	} else {
		ctx, cancel = context.WithTimeout(context.Background(), timeout)
		defer cancel()
		if p.Shell {
			cmd = exec.CommandContext(ctx, "/bin/sh", "-c", p.Cmd)
		} else {
			cmd = exec.CommandContext(ctx, p.Cmd, p.Args...)
		}
	}

	if p.Cwd != "" {
		cmd.Dir = p.Cwd
	} else if _, err := os.Stat("/home/agent"); err == nil {
		cmd.Dir = "/home/agent"
	}
	cmd.Env = mergeEnv(defaultGuestEnv(), p.Env)
	cmd.SysProcAttr = agentSysProcAttr(p.Detach)

	if p.Detach {
		devNull, err := os.OpenFile(os.DevNull, os.O_RDWR, 0)
		if err == nil {
			cmd.Stdin = devNull
			cmd.Stdout = devNull
			cmd.Stderr = devNull
		}
		if err := cmd.Start(); err != nil {
			if devNull != nil {
				_ = devNull.Close()
			}
			return nil, fmt.Errorf("start detached cmd: %w", err)
		}
		pid := cmd.Process.Pid
		go func() {
			_ = cmd.Wait()
			if devNull != nil {
				_ = devNull.Close()
			}
		}()
		return &pbvsock.ExecResult{ExitCode: 0, PID: pid}, nil
	}

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	exitCode := 0
	pid := 0
	if cmd.Process != nil {
		pid = cmd.Process.Pid
	}
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else if ctx != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
			exitCode = 124
			stderr.WriteString("\ncommand timed out")
		} else {
			return nil, fmt.Errorf("run cmd: %w", err)
		}
	}
	return &pbvsock.ExecResult{
		ExitCode: exitCode,
		Stdout:   stdout.String(),
		Stderr:   stderr.String(),
		PID:      pid,
	}, nil
}

func handleReadFile(raw json.RawMessage) (*pbvsock.ReadFileResult, error) {
	var p pbvsock.ReadFileParams
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	if isBrowserRestrictedPath(p.Path) {
		return nil, fmt.Errorf("permission denied: %s is isolated in browser-cell", p.Path)
	}
	data, err := os.ReadFile(p.Path)
	if err != nil {
		return nil, err
	}
	return &pbvsock.ReadFileResult{
		DataB64: base64.StdEncoding.EncodeToString(data),
		Size:    int64(len(data)),
	}, nil
}

func handleWriteFile(raw json.RawMessage) (*pbvsock.WriteFileResult, error) {
	var p pbvsock.WriteFileParams
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	if isBrowserRestrictedPath(p.Path) {
		return nil, fmt.Errorf("permission denied: %s is isolated in browser-cell", p.Path)
	}
	data, err := base64.StdEncoding.DecodeString(p.DataB64)
	if err != nil {
		return nil, fmt.Errorf("decode data_b64: %w", err)
	}
	mode := os.FileMode(0o644)
	if p.Mode != 0 {
		mode = os.FileMode(p.Mode)
	}
	dir := filepath.Dir(p.Path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	chownAgentFile(dir)
	if err := os.WriteFile(p.Path, data, mode); err != nil {
		return nil, err
	}
	chownAgentFile(p.Path)
	return &pbvsock.WriteFileResult{Written: int64(len(data))}, nil
}

func handleListDir(raw json.RawMessage) (*pbvsock.ListDirResult, error) {
	var p pbvsock.ListDirParams
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	if isBrowserRestrictedPath(p.Path) {
		return nil, fmt.Errorf("permission denied: %s is isolated in browser-cell", p.Path)
	}
	ents, err := os.ReadDir(p.Path)
	if err != nil {
		return nil, err
	}
	out := make([]pbvsock.DirEntry, 0, len(ents))
	for _, e := range ents {
		info, _ := e.Info()
		var size int64
		var mode uint32
		if info != nil {
			size = info.Size()
			mode = uint32(info.Mode())
		}
		out = append(out, pbvsock.DirEntry{
			Name:  e.Name(),
			IsDir: e.IsDir(),
			Size:  size,
			Mode:  mode,
		})
	}
	return &pbvsock.ListDirResult{Entries: out}, nil
}

func handleSyncClock(raw json.RawMessage) (*pbvsock.SyncClockResult, error) {
	var p pbvsock.SyncClockParams
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	before := nowUnixMs()
	if err := setSystemClock(p.UnixSec, p.UnixNsec); err != nil {
		return nil, err
	}
	after := nowUnixMs()
	return &pbvsock.SyncClockResult{
		BeforeUnixMs: before,
		AfterUnixMs:  after,
		DeltaMs:      after - before,
	}, nil
}

func handleStats() (*pbvsock.StatsResult, error) {
	hn, _ := os.Hostname()
	var memTotal, memAvail int64
	if f, err := os.Open("/proc/meminfo"); err == nil {
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			line := sc.Text()
			if strings.HasPrefix(line, "MemTotal:") {
				memTotal = parseMemInfoKB(line)
			} else if strings.HasPrefix(line, "MemAvailable:") {
				memAvail = parseMemInfoKB(line)
			}
		}
		_ = f.Close()
	}
	loadAvg := ""
	if b, err := os.ReadFile("/proc/loadavg"); err == nil {
		loadAvg = strings.TrimSpace(string(b))
	}
	return &pbvsock.StatsResult{
		Hostname:        hn,
		Kernel:          getKernelRelease(),
		MemTotalKB:      memTotal,
		MemAvailKB:      memAvail,
		LoadAvg:         loadAvg,
		GuestTimeUnixMs: nowUnixMs(),
	}, nil
}

func parseMemInfoKB(line string) int64 {
	fields := strings.Fields(line)
	if len(fields) >= 2 {
		v, _ := strconv.ParseInt(fields[1], 10, 64)
		return v
	}
	return 0
}

// runEgressTunnel accepts local TCP connections on 127.0.0.1:8080 and forwards
// raw HTTP/HTTPS proxy traffic over virtio-vsock to host sentinel-proxy.
func runEgressTunnel(listenAddr string, hostPort uint32) {
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		log.Printf("egress tunnel listen %s failed: %v", listenAddr, err)
		return
	}
	log.Printf("egress tunnel listening on %s -> host vsock:%d", listenAddr, hostPort)
	for {
		clientConn, err := ln.Accept()
		if err != nil {
			log.Printf("egress tunnel accept: %v", err)
			time.Sleep(100 * time.Millisecond)
			continue
		}
		go func(c net.Conn) {
			defer c.Close()
			vsConn, err := dialHostVsock(hostPort)
			if err != nil {
				log.Printf("dial host vsock:%d failed: %v", hostPort, err)
				return
			}
			defer vsConn.Close()
			spliceConns(c, vsConn)
		}(clientConn)
	}
}
