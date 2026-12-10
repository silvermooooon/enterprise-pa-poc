package driver

import (
	"context"
	"net"
	"time"
)

type VMState string

const (
	StateCold          VMState = "COLD"
	StateStarting      VMState = "STARTING"
	StateRunning       VMState = "RUNNING"
	StateIdle          VMState = "IDLE"
	StateSuspending    VMState = "SUSPENDING"
	StateSuspendedWarm VMState = "SUSPENDED_WARM"
	StateSuspendedCold VMState = "SUSPENDED_COLD"
	StateStopped       VMState = "STOPPED"
)

type SandboxSpec struct {
	SandboxID      string `json:"sandbox_id"`
	UserID         string `json:"user_id"`
	VCPUs          uint   `json:"vcpus"`
	MemoryMiB      uint64 `json:"memory_mib"`
	KernelPath     string `json:"kernel_path"`
	InitrdPath     string `json:"initrd_path"`
	GoldenRootfs   string `json:"golden_rootfs"`
	DataDir        string `json:"data_dir"`
	SentinelSock   string `json:"sentinel_sock,omitempty"`
	SentinelSecret string `json:"sentinel_secret,omitempty"`
	Bootloader     string `json:"bootloader,omitempty"` // "linux" (default) or "efi"
}

type SandboxInfo struct {
	SandboxID        string    `json:"sandbox_id"`
	UserID           string    `json:"user_id"`
	State            VMState   `json:"state"`
	VCPUs            uint      `json:"vcpus"`
	MemoryMiB        uint64    `json:"memory_mib"`
	HostPID          int       `json:"host_pid"`
	VMMHelperPID     int       `json:"vmm_helper_pid,omitempty"`
	HostRSSBytes     uint64    `json:"host_rss_bytes"`
	DiskPath         string    `json:"disk_path"`
	SnapshotPath     string    `json:"snapshot_path,omitempty"`
	CreatedAt        time.Time `json:"created_at"`
	LastActiveAt     time.Time `json:"last_active_at"`
	BootDurationMs   int64     `json:"boot_duration_ms"`
	CloneDurationMs  int64     `json:"clone_duration_ms"`
	ResumeDurationMs int64     `json:"resume_duration_ms"`
	Bootloader       string    `json:"bootloader"`
}

// SandboxDriver is the unified hardware microVM runtime interface shared between
// local Apple Silicon (AppleVzDriver) and AWS Linux production (FirecrackerDriver).
type SandboxDriver interface {
	Name() string
	CloneDisk(ctx context.Context, goldenPath, dstPath string) (time.Duration, error)
	Start(ctx context.Context, spec SandboxSpec) (*SandboxInfo, error)
	Stop(ctx context.Context, sandboxID string) error
	Suspend(ctx context.Context, sandboxID string) (*SandboxInfo, error)
	Resume(ctx context.Context, sandboxID string) (*SandboxInfo, error)
	Info(ctx context.Context, sandboxID string) (*SandboxInfo, error)
	DialControl(ctx context.Context, sandboxID string) (net.Conn, error)
	DialPort(ctx context.Context, sandboxID string, port uint32) (net.Conn, error)
	SetBalloonTargetMiB(ctx context.Context, sandboxID string, targetMiB uint64) error
	Cleanup(ctx context.Context, sandboxID string) error
}
