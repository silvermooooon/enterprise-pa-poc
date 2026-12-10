package vsock

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"sync/atomic"
)

const (
	// ControlPort is the virtio-vsock port where guest agentd listens for host RPCs.
	ControlPort uint32 = 5000
	// EgressPort is the virtio-vsock port where host sandboxd accepts guest HTTP/HTTPS proxy tunnels.
	EgressPort uint32 = 5001
	// BrowserCDPPort is the virtio-vsock port where host cdp-proxy connects to guest Browser Cell CDP.
	BrowserCDPPort uint32 = 5002
	// BrowserVNCPort is the virtio-vsock port where host RFB gate connects to guest Browser Cell x11vnc.
	BrowserVNCPort uint32 = 5003

	maxFrameSize = 32 * 1024 * 1024 // 32 MiB
)

type Request struct {
	ID     string          `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params,omitempty"`
}

type Response struct {
	ID     string          `json:"id"`
	OK     bool            `json:"ok"`
	Error  string          `json:"error,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
}

type HealthResult struct {
	OK              bool    `json:"ok"`
	PID             int     `json:"pid"`
	Hostname        string  `json:"hostname"`
	Kernel          string  `json:"kernel"`
	UptimeSec       float64 `json:"uptime_sec"`
	GuestTimeUnixMs int64   `json:"guest_time_unix_ms"`
}

type ExecParams struct {
	Cmd       string            `json:"cmd"`
	Args      []string          `json:"args,omitempty"`
	Shell     bool              `json:"shell,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	Cwd       string            `json:"cwd,omitempty"`
	TimeoutMs int               `json:"timeout_ms,omitempty"`
	Detach    bool              `json:"detach,omitempty"`
}

type ExecResult struct {
	ExitCode int    `json:"exit_code"`
	Stdout   string `json:"stdout"`
	Stderr   string `json:"stderr"`
	PID      int    `json:"pid"`
}

type ReadFileParams struct {
	Path string `json:"path"`
}

type ReadFileResult struct {
	DataB64 string `json:"data_b64"`
	Size    int64  `json:"size"`
}

type WriteFileParams struct {
	Path    string `json:"path"`
	DataB64 string `json:"data_b64"`
	Mode    uint32 `json:"mode,omitempty"`
}

type WriteFileResult struct {
	Written int64 `json:"written"`
}

type ListDirParams struct {
	Path string `json:"path"`
}

type DirEntry struct {
	Name  string `json:"name"`
	IsDir bool   `json:"is_dir"`
	Size  int64  `json:"size"`
	Mode  uint32 `json:"mode"`
}

type ListDirResult struct {
	Entries []DirEntry `json:"entries"`
}

type SyncClockParams struct {
	UnixSec  int64 `json:"unix_sec"`
	UnixNsec int64 `json:"unix_nsec"`
}

type SyncClockResult struct {
	BeforeUnixMs int64 `json:"before_unix_ms"`
	AfterUnixMs  int64 `json:"after_unix_ms"`
	DeltaMs      int64 `json:"delta_ms"`
}

type StatsResult struct {
	Hostname        string `json:"hostname"`
	Kernel          string `json:"kernel"`
	MemTotalKB      int64  `json:"mem_total_kb"`
	MemAvailKB      int64  `json:"mem_avail_kb"`
	LoadAvg         string `json:"load_avg"`
	GuestTimeUnixMs int64  `json:"guest_time_unix_ms"`
}

type BrowserCellResult struct {
	OK          bool   `json:"ok"`
	CDPReady    bool   `json:"cdp_ready"`
	VNCReady    bool   `json:"vnc_ready"`
	SandboxMode string `json:"sandbox_mode"`
	ChromiumPID int    `json:"chromium_pid"`
	Message     string `json:"message,omitempty"`
}

// WriteFrame serializes v as JSON and writes a 4-byte big-endian length-prefixed frame.
func WriteFrame(w io.Writer, v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return fmt.Errorf("marshal frame: %w", err)
	}
	if len(data) > maxFrameSize {
		return fmt.Errorf("frame too large: %d > %d", len(data), maxFrameSize)
	}
	var hdr [4]byte
	binary.BigEndian.PutUint32(hdr[:], uint32(len(data)))
	if _, err := w.Write(hdr[:]); err != nil {
		return fmt.Errorf("write frame header: %w", err)
	}
	if _, err := w.Write(data); err != nil {
		return fmt.Errorf("write frame payload: %w", err)
	}
	return nil
}

// ReadFrame reads a 4-byte big-endian length-prefixed JSON frame into v.
func ReadFrame(r io.Reader, v any) error {
	var hdr [4]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return err
	}
	n := binary.BigEndian.Uint32(hdr[:])
	if n > maxFrameSize {
		return fmt.Errorf("frame exceeds max size: %d > %d", n, maxFrameSize)
	}
	buf := make([]byte, n)
	if _, err := io.ReadFull(r, buf); err != nil {
		return fmt.Errorf("read frame payload: %w", err)
	}
	if err := json.Unmarshal(buf, v); err != nil {
		return fmt.Errorf("unmarshal frame: %w", err)
	}
	return nil
}

var reqSeq atomic.Uint64

// CallConn executes a single request/response RPC over an established connection.
func CallConn(conn net.Conn, method string, params any, out any) error {
	var rawParams json.RawMessage
	if params != nil {
		b, err := json.Marshal(params)
		if err != nil {
			return fmt.Errorf("marshal params: %w", err)
		}
		rawParams = b
	}
	id := fmt.Sprintf("req-%d", reqSeq.Add(1))
	if err := WriteFrame(conn, &Request{
		ID:     id,
		Method: method,
		Params: rawParams,
	}); err != nil {
		return err
	}
	var resp Response
	if err := ReadFrame(conn, &resp); err != nil {
		return err
	}
	if !resp.OK {
		return fmt.Errorf("agentd error (%s): %s", method, resp.Error)
	}
	if out != nil && len(resp.Result) > 0 {
		if err := json.Unmarshal(resp.Result, out); err != nil {
			return fmt.Errorf("unmarshal result (%s): %w", method, err)
		}
	}
	return nil
}
