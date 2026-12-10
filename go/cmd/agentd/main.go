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

func main() {
	controlPort := flag.Uint("control-port", uint(pbvsock.ControlPort), "vsock port for control RPC")
	egressPort := flag.Uint("egress-port", uint(pbvsock.EgressPort), "host vsock port for egress proxy tunnel")
	proxyListen := flag.String("proxy-listen", "127.0.0.1:8080", "local TCP address for guest HTTP/HTTPS proxy tunnel")
	unixFallback := flag.String("unix", "", "optional Unix socket path (for local host unit testing)")
	flag.Parse()

	log.SetPrefix("[agentd] ")
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)

	// Start local HTTP/HTTPS egress proxy tunnel (127.0.0.1:8080 -> host vsock:5001)
	if *proxyListen != "" && *unixFallback == "" {
		go runEgressTunnel(*proxyListen, uint32(*egressPort))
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
				// Connection reset or closed by peer is normal after single-shot RPC.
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
		"PATH":                 "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		"HOME":                 "/home/agent",
		"USER":                 "agent",
		"HTTP_PROXY":           "http://127.0.0.1:8080",
		"HTTPS_PROXY":          "http://127.0.0.1:8080",
		"http_proxy":           "http://127.0.0.1:8080",
		"https_proxy":          "http://127.0.0.1:8080",
		"NO_PROXY":             "127.0.0.1,localhost",
		"no_proxy":             "127.0.0.1,localhost",
		"SSL_CERT_FILE":        "/etc/ssl/certs/ca-certificates.crt",
		"CURL_CA_BUNDLE":       "/etc/ssl/certs/ca-certificates.crt",
		"REQUESTS_CA_BUNDLE":   "/etc/ssl/certs/ca-certificates.crt",
		"NODE_EXTRA_CA_CERTS":  "/etc/ssl/certs/sentinel-ca.pem",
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

	if p.Detach {
		cmd.SysProcAttr = detachSysProcAttr()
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
	data, err := base64.StdEncoding.DecodeString(p.DataB64)
	if err != nil {
		return nil, fmt.Errorf("decode data_b64: %w", err)
	}
	mode := os.FileMode(0o644)
	if p.Mode != 0 {
		mode = os.FileMode(p.Mode)
	}
	if err := os.MkdirAll(filepath.Dir(p.Path), 0o755); err != nil {
		return nil, err
	}
	if err := os.WriteFile(p.Path, data, mode); err != nil {
		return nil, err
	}
	return &pbvsock.WriteFileResult{Written: int64(len(data))}, nil
}

func handleListDir(raw json.RawMessage) (*pbvsock.ListDirResult, error) {
	var p pbvsock.ListDirParams
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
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
			var wg sync.WaitGroup
			wg.Add(2)
			go func() {
				defer wg.Done()
				_, _ = io.Copy(vsConn, c)
				if cw, ok := vsConn.(interface{ CloseWrite() error }); ok {
					_ = cw.CloseWrite()
				}
			}()
			go func() {
				defer wg.Done()
				_, _ = io.Copy(c, vsConn)
				if cw, ok := c.(interface{ CloseWrite() error }); ok {
					_ = cw.CloseWrite()
				}
			}()
			wg.Wait()
		}(clientConn)
	}
}
