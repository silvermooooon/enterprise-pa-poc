//go:build linux

package driver

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	pbvsock "github.com/enterprise-pa/pa-core-poc/pkg/vsock"
	"golang.org/x/sys/unix"
)

// ColdSnapshotStore abstracts object-storage offload for SUSPENDED_WARM -> SUSPENDED_COLD
// (primary production target: AWS S3 with SSE-KMS).
type ColdSnapshotStore interface {
	UploadSnapshot(ctx context.Context, sandboxID, localDir string) (string, error)
	DownloadSnapshot(ctx context.Context, sandboxID, localDir string) error
	DeleteSnapshot(ctx context.Context, sandboxID string) error
}

// S3ColdSnapshotStore targets AWS S3 buckets for cold Firecracker snapshot persistence.
type S3ColdSnapshotStore struct {
	Bucket   string
	Prefix   string
	Region   string
	KMSKeyID string
}

func (s *S3ColdSnapshotStore) s3URI(sandboxID string) string {
	prefix := strings.Trim(s.Prefix, "/")
	if prefix == "" {
		return fmt.Sprintf("s3://%s/%s/", s.Bucket, sandboxID)
	}
	return fmt.Sprintf("s3://%s/%s/%s/", s.Bucket, prefix, sandboxID)
}

func (s *S3ColdSnapshotStore) UploadSnapshot(ctx context.Context, sandboxID, localDir string) (string, error) {
	if s.Bucket == "" {
		return "", errors.New("s3 bucket not configured")
	}
	uri := s.s3URI(sandboxID)
	args := []string{"s3", "sync", localDir, uri}
	if s.Region != "" {
		args = append(args, "--region", s.Region)
	}
	if s.KMSKeyID != "" {
		args = append(args, "--sse", "aws:kms", "--sse-kms-key-id", s.KMSKeyID)
	}
	if out, err := exec.CommandContext(ctx, "aws", args...).CombinedOutput(); err != nil {
		return "", fmt.Errorf("s3 upload snapshot: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return uri, nil
}

func (s *S3ColdSnapshotStore) DownloadSnapshot(ctx context.Context, sandboxID, localDir string) error {
	if s.Bucket == "" {
		return errors.New("s3 bucket not configured")
	}
	if err := os.MkdirAll(localDir, 0o755); err != nil {
		return err
	}
	args := []string{"s3", "sync", s.s3URI(sandboxID), localDir}
	if s.Region != "" {
		args = append(args, "--region", s.Region)
	}
	if out, err := exec.CommandContext(ctx, "aws", args...).CombinedOutput(); err != nil {
		return fmt.Errorf("s3 download snapshot: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (s *S3ColdSnapshotStore) DeleteSnapshot(ctx context.Context, sandboxID string) error {
	if s.Bucket == "" {
		return nil
	}
	args := []string{"s3", "rm", "--recursive", s.s3URI(sandboxID)}
	if s.Region != "" {
		args = append(args, "--region", s.Region)
	}
	if out, err := exec.CommandContext(ctx, "aws", args...).CombinedOutput(); err != nil {
		return fmt.Errorf("s3 delete snapshot: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

// FirecrackerConfig configures the production AWS Linux Firecracker v1.15–v1.18+ backend.
type FirecrackerConfig struct {
	FirecrackerBin string
	JailerBin      string
	UseUFFD        bool
	UFFDHandlerBin string
	DMThinPool     string // optional LVM/dm-thin pool path; falls back to reflink/OverlayFS
	CgroupRoot     string // e.g. /sys/fs/cgroup/pa-sandboxes
	ColdStore      ColdSnapshotStore
}

// FirecrackerDriver implements SandboxDriver for Linux KVM (AWS EC2 c8i/m8i/.metal).
type FirecrackerDriver struct {
	mu      sync.Mutex
	cfg     FirecrackerConfig
	vms     map[string]*fcManagedVM
	nextCID uint32
}

type fcManagedVM struct {
	spec       SandboxSpec
	info       SandboxInfo
	cmd        *exec.Cmd
	apiSock    string
	vsockUDS   string
	egressLn   net.Listener
	guestCID   uint32
	hasFull    bool
	exitedCh   chan struct{}
}

func NewFirecrackerDriver(cfg FirecrackerConfig) *FirecrackerDriver {
	if cfg.FirecrackerBin == "" {
		cfg.FirecrackerBin = "firecracker"
	}
	return &FirecrackerDriver{
		cfg:     cfg,
		vms:     make(map[string]*fcManagedVM),
		nextCID: 100,
	}
}

func (d *FirecrackerDriver) Name() string { return "firecracker-linux" }

// CloneDisk creates a CoW clone using dm-thin (when configured) or filesystem reflink/OverlayFS fallback.
func (d *FirecrackerDriver) CloneDisk(ctx context.Context, goldenPath, dstPath string) (time.Duration, error) {
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return 0, err
	}
	_ = os.Remove(dstPath)
	start := time.Now()
	// Attempt reflink CoW first (XFS/Btrfs on AWS NVMe instance store)
	cmd := exec.CommandContext(ctx, "cp", "--reflink=auto", "--sparse=always", goldenPath, dstPath)
	if out, err := cmd.CombinedOutput(); err != nil {
		return 0, fmt.Errorf("linux cow clone failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return time.Since(start), nil
}

// PrepareDMThinSnapshot creates a dm-thin CoW snapshot volume when DMThinPool is configured.
func (d *FirecrackerDriver) PrepareDMThinSnapshot(ctx context.Context, originID, snapID uint32) error {
	if d.cfg.DMThinPool == "" {
		return errors.New("dm-thin pool not configured")
	}
	msg := fmt.Sprintf("create_snap %d %d", snapID, originID)
	out, err := exec.CommandContext(ctx, "dmsetup", "message", d.cfg.DMThinPool, "0", msg).CombinedOutput()
	if err != nil {
		return fmt.Errorf("dmsetup %q: %w: %s", msg, err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (d *FirecrackerDriver) Start(ctx context.Context, spec SandboxSpec) (*SandboxInfo, error) {
	if spec.VCPUs == 0 {
		spec.VCPUs = 2
	}
	if spec.MemoryMiB == 0 {
		spec.MemoryMiB = 512
	}
	if err := os.MkdirAll(spec.DataDir, 0o755); err != nil {
		return nil, err
	}

	diskPath := filepath.Join(spec.DataDir, "rootfs.raw")
	var cloneDur time.Duration
	if _, err := os.Stat(diskPath); errors.Is(err, os.ErrNotExist) {
		var err error
		cloneDur, err = d.CloneDisk(ctx, spec.GoldenRootfs, diskPath)
		if err != nil {
			return nil, err
		}
	}

	bootStart := time.Now()
	d.mu.Lock()
	cid := d.nextCID
	d.nextCID++
	d.mu.Unlock()

	mvm, err := d.spawnFirecracker(ctx, spec, diskPath, cid)
	if err != nil {
		return nil, err
	}

	// Configure Firecracker v1.15–v1.18+ microVM via HTTP over UDS
	// 1. Machine config with dirty page tracking enabled for incremental Diff snapshots
	if err := fcPut(ctx, mvm.apiSock, "/machine-config", map[string]any{
		"vcpu_count":        spec.VCPUs,
		"mem_size_mib":      spec.MemoryMiB,
		"smt":               false,
		"track_dirty_pages": true,
	}); err != nil {
		_ = d.killFC(mvm)
		return nil, fmt.Errorf("fc machine-config: %w", err)
	}

	// 2. Boot source (no_net hardware air-gapped; only vsock)
	bootArgs := fmt.Sprintf("console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda rw pa.hostname=%s-%s", spec.UserID, spec.SandboxID)
	bootBody := map[string]any{
		"kernel_image_path": spec.KernelPath,
		"boot_args":         bootArgs,
	}
	if spec.InitrdPath != "" {
		bootBody["initrd_path"] = spec.InitrdPath
	}
	if err := fcPut(ctx, mvm.apiSock, "/boot-source", bootBody); err != nil {
		_ = d.killFC(mvm)
		return nil, fmt.Errorf("fc boot-source: %w", err)
	}

	// 3. Root drive
	if err := fcPut(ctx, mvm.apiSock, "/drives/rootfs", map[string]any{
		"drive_id":       "rootfs",
		"path_on_host":   diskPath,
		"is_root_device": true,
		"is_read_only":   false,
	}); err != nil {
		_ = d.killFC(mvm)
		return nil, fmt.Errorf("fc drives/rootfs: %w", err)
	}

	// 4. VirtIO vsock (host <-> guest RPC + egress proxy tunnel; zero network interfaces!)
	if err := fcPut(ctx, mvm.apiSock, "/vsock", map[string]any{
		"guest_cid": cid,
		"uds_path":  mvm.vsockUDS,
	}); err != nil {
		_ = d.killFC(mvm)
		return nil, fmt.Errorf("fc vsock: %w", err)
	}

	// 5. VirtIO balloon with free_page_reporting + free_page_hinting (Firecracker v1.15+)
	_ = fcPut(ctx, mvm.apiSock, "/balloon", map[string]any{
		"amount_mib":             0,
		"deflate_on_oom":         true,
		"stats_polling_interval_s": 5,
		"free_page_reporting":    true,
		"free_page_hinting":      true,
	})

	// 6. VirtIO entropy device
	_ = fcPut(ctx, mvm.apiSock, "/entropy", map[string]any{})

	// 7. Start host-side egress listener (<vsock_uds>_5001) before InstanceStart
	if spec.SentinelSock != "" {
		mvm.startEgressListener()
	}

	// 8. Start VM
	if err := fcPut(ctx, mvm.apiSock, "/actions", map[string]any{
		"action_type": "InstanceStart",
	}); err != nil {
		_ = d.killFC(mvm)
		return nil, fmt.Errorf("fc InstanceStart: %w", err)
	}

	// Apply cgroup v2 limits if configured
	if d.cfg.CgroupRoot != "" && mvm.cmd.Process != nil {
		_ = applyCgroupV2(d.cfg.CgroupRoot, spec.SandboxID, mvm.cmd.Process.Pid, spec.VCPUs, spec.MemoryMiB)
	}

	if err := d.waitAgentReady(ctx, mvm.vsockUDS, 20*time.Second); err != nil {
		_ = d.killFC(mvm)
		return nil, fmt.Errorf("fc guest agentd not ready: %w", err)
	}
	_ = d.syncGuestClock(ctx, mvm.vsockUDS)

	mvm.info.State = StateRunning
	mvm.info.CloneDurationMs = cloneDur.Milliseconds()
	mvm.info.BootDurationMs = time.Since(bootStart).Milliseconds()
	mvm.info.CreatedAt = time.Now().UTC()
	mvm.info.LastActiveAt = mvm.info.CreatedAt
	mvm.info.HostRSSBytes = readLinuxProcRSS(mvm.info.HostPID)

	d.mu.Lock()
	d.vms[spec.SandboxID] = mvm
	info := mvm.info
	d.mu.Unlock()
	return &info, nil
}

// Suspend pauses Firecracker, triggers balloon hinting, writes Full/Diff snapshot,
// terminates the Firecracker VMM process (0 RSS), and calls posix_fadvise(DONTNEED)
// on the memory snapshot file to avoid host Page Cache bloat.
func (d *FirecrackerDriver) Suspend(ctx context.Context, sandboxID string) (*SandboxInfo, error) {
	d.mu.Lock()
	mvm, ok := d.vms[sandboxID]
	d.mu.Unlock()
	if !ok {
		return nil, fmt.Errorf("sandbox %q not found", sandboxID)
	}
	if mvm.info.State == StateSuspendedWarm {
		info := mvm.info
		return &info, nil
	}

	// Hint free pages before pausing to shrink memory snapshot footprint
	_ = fcPut(ctx, mvm.apiSock, "/balloon/hinting/start", map[string]any{})

	// 1. Pause VM
	if err := fcPatch(ctx, mvm.apiSock, "/vm", map[string]any{"state": "Paused"}); err != nil {
		return nil, fmt.Errorf("fc pause: %w", err)
	}

	// 2. Create Full (first time) or Diff (incremental) snapshot
	snapDir := filepath.Join(mvm.spec.DataDir, "snapshot")
	if err := os.MkdirAll(snapDir, 0o755); err != nil {
		return nil, err
	}
	vmstatePath := filepath.Join(snapDir, "vmstate.snap")
	memPath := filepath.Join(snapDir, "mem.snap")
	snapType := "Full"
	if mvm.hasFull {
		snapType = "Diff"
		memPath = filepath.Join(snapDir, fmt.Sprintf("mem-diff-%d.snap", time.Now().UnixNano()))
	}
	if err := fcPut(ctx, mvm.apiSock, "/snapshot/create", map[string]any{
		"snapshot_type": snapType,
		"snapshot_path": vmstatePath,
		"mem_file_path": memPath,
	}); err != nil {
		return nil, fmt.Errorf("fc snapshot/create (%s): %w", snapType, err)
	}

	// 3. Kill Firecracker process immediately to return 100% of physical RAM
	_ = d.killFC(mvm)

	// 4. Drop page cache for the snapshot memory file using posix_fadvise(POSIX_FADV_DONTNEED)
	_ = dropPageCache(memPath)
	_ = dropPageCache(vmstatePath)

	d.mu.Lock()
	mvm.hasFull = true
	mvm.info.State = StateSuspendedWarm
	mvm.info.HostPID = 0
	mvm.info.HostRSSBytes = 0
	mvm.info.SnapshotPath = vmstatePath
	mvm.info.LastActiveAt = time.Now().UTC()
	info := mvm.info
	d.mu.Unlock()
	return &info, nil
}

// Resume spawns a fresh blank Firecracker process, loads the saved snapshot using File or UFFD
// backend with drive_overrides & vsock_override, resumes vCPUs, and syncs guest clock.
func (d *FirecrackerDriver) Resume(ctx context.Context, sandboxID string) (*SandboxInfo, error) {
	d.mu.Lock()
	mvm, ok := d.vms[sandboxID]
	d.mu.Unlock()
	if !ok {
		return nil, fmt.Errorf("sandbox %q not found", sandboxID)
	}
	if mvm.info.State == StateRunning {
		mvm.info.HostRSSBytes = readLinuxProcRSS(mvm.info.HostPID)
		info := mvm.info
		return &info, nil
	}

	snapDir := filepath.Join(mvm.spec.DataDir, "snapshot")
	vmstatePath := filepath.Join(snapDir, "vmstate.snap")
	memPath := filepath.Join(snapDir, "mem.snap")

	// Pull from S3 if cold-offloaded
	if _, err := os.Stat(vmstatePath); errors.Is(err, os.ErrNotExist) && d.cfg.ColdStore != nil {
		if err := d.cfg.ColdStore.DownloadSnapshot(ctx, sandboxID, snapDir); err != nil {
			return nil, fmt.Errorf("download cold snapshot: %w", err)
		}
	}

	resumeStart := time.Now()
	newMVM, err := d.spawnFirecracker(ctx, mvm.spec, mvm.info.DiskPath, mvm.guestCID)
	if err != nil {
		return nil, err
	}
	if mvm.spec.SentinelSock != "" {
		newMVM.startEgressListener()
	}

	memBackend := map[string]any{
		"backend_type": "File",
		"backend_path": memPath,
	}
	if d.cfg.UseUFFD {
		uffdSock := filepath.Join(mvm.spec.DataDir, "uffd.sock")
		memBackend = map[string]any{
			"backend_type": "Uffd",
			"backend_path": uffdSock,
		}
	}

	loadReq := map[string]any{
		"snapshot_path":     vmstatePath,
		"mem_backend":       memBackend,
		"track_dirty_pages": true,
		"resume_vm":         true,
		"drive_overrides": []map[string]any{
			{
				"drive_id":     "rootfs",
				"path_on_host": mvm.info.DiskPath,
			},
		},
		"vsock_override": map[string]any{
			"uds_path": newMVM.vsockUDS,
		},
	}
	if err := fcPut(ctx, newMVM.apiSock, "/snapshot/load", loadReq); err != nil {
		_ = d.killFC(newMVM)
		return nil, fmt.Errorf("fc snapshot/load: %w", err)
	}

	if err := d.waitAgentReady(ctx, newMVM.vsockUDS, 10*time.Second); err != nil {
		_ = d.killFC(newMVM)
		return nil, fmt.Errorf("fc agentd not reachable after resume: %w", err)
	}
	_ = d.syncGuestClock(ctx, newMVM.vsockUDS)

	newMVM.hasFull = true
	newMVM.info.CreatedAt = mvm.info.CreatedAt
	newMVM.info.BootDurationMs = mvm.info.BootDurationMs
	newMVM.info.CloneDurationMs = mvm.info.CloneDurationMs
	newMVM.info.ResumeDurationMs = time.Since(resumeStart).Milliseconds()
	newMVM.info.LastActiveAt = time.Now().UTC()
	newMVM.info.SnapshotPath = vmstatePath
	newMVM.info.State = StateRunning
	newMVM.info.HostRSSBytes = readLinuxProcRSS(newMVM.info.HostPID)

	d.mu.Lock()
	d.vms[sandboxID] = newMVM
	info := newMVM.info
	d.mu.Unlock()
	return &info, nil
}

func (d *FirecrackerDriver) Stop(ctx context.Context, sandboxID string) error {
	d.mu.Lock()
	mvm, ok := d.vms[sandboxID]
	d.mu.Unlock()
	if !ok {
		return nil
	}
	_ = d.killFC(mvm)
	d.mu.Lock()
	mvm.info.State = StateStopped
	mvm.info.HostPID = 0
	mvm.info.HostRSSBytes = 0
	d.mu.Unlock()
	return nil
}

func (d *FirecrackerDriver) Cleanup(ctx context.Context, sandboxID string) error {
	_ = d.Stop(ctx, sandboxID)
	d.mu.Lock()
	mvm, ok := d.vms[sandboxID]
	delete(d.vms, sandboxID)
	d.mu.Unlock()
	if ok && mvm.spec.DataDir != "" {
		return os.RemoveAll(mvm.spec.DataDir)
	}
	return nil
}

func (d *FirecrackerDriver) Info(ctx context.Context, sandboxID string) (*SandboxInfo, error) {
	d.mu.Lock()
	mvm, ok := d.vms[sandboxID]
	d.mu.Unlock()
	if !ok {
		return nil, fmt.Errorf("sandbox %q not found", sandboxID)
	}
	if mvm.info.State == StateRunning && mvm.info.HostPID > 0 {
		mvm.info.HostRSSBytes = readLinuxProcRSS(mvm.info.HostPID)
	}
	d.mu.Lock()
	info := mvm.info
	d.mu.Unlock()
	return &info, nil
}

// DialControl connects to guest agentd via Firecracker's vsock UDS CONNECT protocol.
func (d *FirecrackerDriver) DialControl(ctx context.Context, sandboxID string) (net.Conn, error) {
	return d.DialPort(ctx, sandboxID, pbvsock.ControlPort)
}

func (d *FirecrackerDriver) DialPort(ctx context.Context, sandboxID string, port uint32) (net.Conn, error) {
	d.mu.Lock()
	mvm, ok := d.vms[sandboxID]
	d.mu.Unlock()
	if !ok {
		return nil, fmt.Errorf("sandbox %q not found", sandboxID)
	}
	if mvm.info.State != StateRunning {
		return nil, fmt.Errorf("sandbox %q is not running (state=%s)", sandboxID, mvm.info.State)
	}
	return dialFirecrackerVsock(ctx, mvm.vsockUDS, port)
}

func (d *FirecrackerDriver) SetBalloonTargetMiB(ctx context.Context, sandboxID string, targetMiB uint64) error {
	d.mu.Lock()
	mvm, ok := d.vms[sandboxID]
	d.mu.Unlock()
	if !ok {
		return fmt.Errorf("sandbox %q not found", sandboxID)
	}
	inflateMiB := uint64(0)
	if mvm.spec.MemoryMiB > targetMiB {
		inflateMiB = mvm.spec.MemoryMiB - targetMiB
	}
	return fcPatch(ctx, mvm.apiSock, "/balloon", map[string]any{
		"amount_mib": inflateMiB,
	})
}

func (d *FirecrackerDriver) spawnFirecracker(ctx context.Context, spec SandboxSpec, diskPath string, cid uint32) (*fcManagedVM, error) {
	apiSock := filepath.Join(spec.DataDir, "firecracker.sock")
	vsockUDS := filepath.Join(spec.DataDir, "vsock.sock")
	_ = os.Remove(apiSock)
	_ = os.Remove(vsockUDS)

	logFile, err := os.OpenFile(filepath.Join(spec.DataDir, "firecracker.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(d.cfg.FirecrackerBin, "--api-sock", apiSock)
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	if err := cmd.Start(); err != nil {
		_ = logFile.Close()
		return nil, fmt.Errorf("start firecracker: %w", err)
	}

	exitedCh := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		_ = logFile.Close()
		close(exitedCh)
	}()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(apiSock); err == nil {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if _, err := os.Stat(apiSock); err != nil {
		_ = cmd.Process.Kill()
		return nil, fmt.Errorf("firecracker api sock not created: %w", err)
	}

	return &fcManagedVM{
		spec:     spec,
		cmd:      cmd,
		apiSock:  apiSock,
		vsockUDS: vsockUDS,
		guestCID: cid,
		exitedCh: exitedCh,
		info: SandboxInfo{
			SandboxID:  spec.SandboxID,
			UserID:     spec.UserID,
			State:      StateStarting,
			VCPUs:      spec.VCPUs,
			MemoryMiB:  spec.MemoryMiB,
			HostPID:    cmd.Process.Pid,
			DiskPath:   diskPath,
			Bootloader: "firecracker-linux",
		},
	}, nil
}

func (m *fcManagedVM) startEgressListener() {
	sockPath := fmt.Sprintf("%s_%d", m.vsockUDS, pbvsock.EgressPort)
	_ = os.Remove(sockPath)
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		return
	}
	m.egressLn = ln
	go func() {
		for {
			gc, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				up, err := net.DialTimeout("unix", m.spec.SentinelSock, 5*time.Second)
				if err != nil {
					return
				}
				defer up.Close()
				preface := fmt.Sprintf("SENTINEL-TUNNEL-V1 %s %s %s\n", m.spec.SandboxID, m.spec.UserID, m.spec.SentinelSecret)
				if _, err := io.WriteString(up, preface); err != nil {
					return
				}
				var wg sync.WaitGroup
				wg.Add(2)
				go func() {
					defer wg.Done()
					_, _ = io.Copy(up, c)
				}()
				go func() {
					defer wg.Done()
					_, _ = io.Copy(c, up)
				}()
				wg.Wait()
			}(gc)
		}
	}()
}

func (d *FirecrackerDriver) killFC(mvm *fcManagedVM) error {
	if mvm.egressLn != nil {
		_ = mvm.egressLn.Close()
		mvm.egressLn = nil
	}
	if mvm.cmd != nil && mvm.cmd.Process != nil {
		_ = mvm.cmd.Process.Signal(syscall.SIGKILL)
		select {
		case <-mvm.exitedCh:
		case <-time.After(3 * time.Second):
		}
		mvm.cmd = nil
	}
	_ = os.Remove(mvm.apiSock)
	_ = os.Remove(mvm.vsockUDS)
	_ = os.Remove(fmt.Sprintf("%s_%d", mvm.vsockUDS, pbvsock.EgressPort))
	return nil
}

func (d *FirecrackerDriver) waitAgentReady(ctx context.Context, vsockUDS string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	var lastErr error
	for time.Now().Before(deadline) {
		conn, err := dialFirecrackerVsock(ctx, vsockUDS, pbvsock.ControlPort)
		if err == nil {
			_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
			var health pbvsock.HealthResult
			err = pbvsock.CallConn(conn, "health", nil, &health)
			_ = conn.Close()
			if err == nil && health.OK {
				return nil
			}
			lastErr = err
		} else {
			lastErr = err
		}
		time.Sleep(50 * time.Millisecond)
	}
	return fmt.Errorf("timeout waiting for agentd: %w", lastErr)
}

func (d *FirecrackerDriver) syncGuestClock(ctx context.Context, vsockUDS string) error {
	conn, err := dialFirecrackerVsock(ctx, vsockUDS, pbvsock.ControlPort)
	if err != nil {
		return err
	}
	defer conn.Close()
	now := time.Now().UTC()
	var res pbvsock.SyncClockResult
	return pbvsock.CallConn(conn, "syncClock", &pbvsock.SyncClockParams{
		UnixSec:  now.Unix(),
		UnixNsec: int64(now.Nanosecond()),
	}, &res)
}

func dialFirecrackerVsock(ctx context.Context, udsPath string, port uint32) (net.Conn, error) {
	var d net.Dialer
	conn, err := d.DialContext(ctx, "unix", udsPath)
	if err != nil {
		return nil, err
	}
	if _, err := fmt.Fprintf(conn, "CONNECT %d\n", port); err != nil {
		_ = conn.Close()
		return nil, err
	}
	var line []byte
	var b [1]byte
	for {
		if _, err := conn.Read(b[:]); err != nil {
			_ = conn.Close()
			return nil, err
		}
		if b[0] == '\n' {
			break
		}
		line = append(line, b[0])
	}
	if !strings.HasPrefix(string(line), "OK ") {
		_ = conn.Close()
		return nil, fmt.Errorf("firecracker vsock connect rejected: %s", string(line))
	}
	return conn, nil
}

func fcHTTPClient(sockPath string) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", sockPath)
			},
		},
		Timeout: 30 * time.Second,
	}
}

func fcRequest(ctx context.Context, sockPath, method, path string, body any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://localhost"+path, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := fcHTTPClient(sockPath).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(resp.Body)
		return fmt.Errorf("fc %s %s -> %d: %s", method, path, resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	return nil
}

func fcPut(ctx context.Context, sockPath, path string, body any) error {
	return fcRequest(ctx, sockPath, http.MethodPut, path, body)
}

func fcPatch(ctx context.Context, sockPath, path string, body any) error {
	return fcRequest(ctx, sockPath, http.MethodPatch, path, body)
}

// dropPageCache advises the Linux kernel via posix_fadvise(POSIX_FADV_DONTNEED) to evict
// snapshot pages from host Page Cache immediately after VM teardown.
func dropPageCache(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return unix.Fadvise(int(f.Fd()), 0, 0, unix.FADV_DONTNEED)
}

func readLinuxProcRSS(pid int) uint64 {
	if pid <= 0 {
		return 0
	}
	f, err := os.Open(fmt.Sprintf("/proc/%d/status", pid))
	if err != nil {
		return 0
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := sc.Text()
		if strings.HasPrefix(line, "VmRSS:") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				kb, _ := strconv.ParseUint(fields[1], 10, 64)
				return kb * 1024
			}
		}
	}
	return 0
}

func applyCgroupV2(root, sandboxID string, pid int, vcpus uint, memMiB uint64) error {
	dir := filepath.Join(root, sandboxID)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	_ = os.WriteFile(filepath.Join(dir, "cpu.max"), []byte(fmt.Sprintf("%d 100000", vcpus*100000)), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "memory.high"), []byte(strconv.FormatUint(memMiB*1024*1024, 10)), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "memory.max"), []byte(strconv.FormatUint((memMiB+128)*1024*1024, 10)), 0o644)
	return os.WriteFile(filepath.Join(dir, "cgroup.procs"), []byte(strconv.Itoa(pid)), 0o644)
}
