//go:build darwin

package driver

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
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
	"syscall"
	"time"

	"github.com/Code-Hex/vz/v3"
	pbvsock "github.com/enterprise-pa/pa-core-poc/pkg/vsock"
)

// AppleVzDriver implements SandboxDriver on Apple Silicon using macOS Virtualization.framework
// via Code-Hex/vz/v3. Each microVM runs in an isolated signed worker subprocess (--vz-worker)
// so suspending cleanly terminates the VMM + XPC helper and returns 100% of host RAM (0 MiB RSS).
type AppleVzDriver struct {
	mu           sync.Mutex
	workerBinary string
	vms          map[string]*vzManagedVM
}

type vzManagedVM struct {
	spec       SandboxSpec
	info       SandboxInfo
	cmd        *exec.Cmd
	workerSock string
	exitedCh   chan struct{}
}

func NewAppleVzDriver(workerBinary string) (*AppleVzDriver, error) {
	if workerBinary == "" {
		exe, err := os.Executable()
		if err != nil {
			return nil, fmt.Errorf("resolve executable: %w", err)
		}
		workerBinary = exe
	}
	return &AppleVzDriver{
		workerBinary: workerBinary,
		vms:          make(map[string]*vzManagedVM),
	}, nil
}

func (d *AppleVzDriver) Name() string { return "apple-vz" }

// CloneDisk uses native APFS clonefile(2) via `cp -c` for O(1) zero-copy CoW disk cloning.
func (d *AppleVzDriver) CloneDisk(ctx context.Context, goldenPath, dstPath string) (time.Duration, error) {
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return 0, err
	}
	_ = os.Remove(dstPath)
	start := time.Now()
	cmd := exec.CommandContext(ctx, "/bin/cp", "-c", goldenPath, dstPath)
	if out, err := cmd.CombinedOutput(); err != nil {
		return 0, fmt.Errorf("apfs cp -c failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	if err := os.Chmod(dstPath, 0o644); err != nil {
		return 0, fmt.Errorf("chmod cloned disk: %w", err)
	}
	return time.Since(start), nil
}

func (d *AppleVzDriver) Start(ctx context.Context, spec SandboxSpec) (*SandboxInfo, error) {
	if spec.VCPUs == 0 {
		spec.VCPUs = 2
	}
	if spec.MemoryMiB == 0 {
		spec.MemoryMiB = 512
	}
	if spec.Bootloader == "" {
		spec.Bootloader = "linux"
	}
	if err := os.MkdirAll(spec.DataDir, 0o755); err != nil {
		return nil, err
	}

	diskPath := filepath.Join(spec.DataDir, "rootfs.raw")
	var cloneDur time.Duration
	if _, err := os.Stat(diskPath); errors.Is(err, os.ErrNotExist) {
		var cErr error
		cloneDur, cErr = d.CloneDisk(ctx, spec.GoldenRootfs, diskPath)
		if cErr != nil {
			return nil, cErr
		}
	}

	d.mu.Lock()
	if existing, ok := d.vms[spec.SandboxID]; ok && existing.info.State == StateRunning {
		info := existing.info
		d.mu.Unlock()
		return &info, nil
	}
	d.mu.Unlock()

	bootStart := time.Now()
	mvm, err := d.spawnWorker(ctx, spec, diskPath, "")
	if err != nil {
		return nil, err
	}
	mvm.info.CloneDurationMs = cloneDur.Milliseconds()
	mvm.info.BootDurationMs = time.Since(bootStart).Milliseconds()
	mvm.info.CreatedAt = time.Now().UTC()
	mvm.info.LastActiveAt = mvm.info.CreatedAt

	// Wait for agentd vsock RPC health check
	if err := d.waitAgentReady(ctx, mvm.workerSock, 25*time.Second); err != nil {
		_ = d.killWorker(mvm)
		return nil, fmt.Errorf("guest agentd did not become ready: %w", err)
	}
	// Sync guest clock immediately on boot
	_ = d.syncGuestClock(ctx, mvm.workerSock)

	mvm.info.BootDurationMs = time.Since(bootStart).Milliseconds()
	mvm.info.State = StateRunning
	d.refreshRSS(mvm)

	d.mu.Lock()
	d.vms[spec.SandboxID] = mvm
	info := mvm.info
	d.mu.Unlock()
	return &info, nil
}

func (d *AppleVzDriver) Suspend(ctx context.Context, sandboxID string) (*SandboxInfo, error) {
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

	statePath := filepath.Join(mvm.spec.DataDir, "state.vzvmsave")
	_ = os.Remove(statePath)

	resp, err := workerRPC(ctx, mvm.workerSock, "SUSPEND "+statePath)
	if err != nil {
		return nil, fmt.Errorf("worker suspend failed: %w", err)
	}
	if !strings.HasPrefix(resp, "OK") {
		return nil, fmt.Errorf("worker suspend rejected: %s", resp)
	}

	// Wait for worker process to exit cleanly so host VMM & XPC helper release 100% of RAM
	select {
	case <-mvm.exitedCh:
	case <-time.After(10 * time.Second):
		_ = d.killWorker(mvm)
	}
	_ = os.Remove(mvm.workerSock)

	d.mu.Lock()
	mvm.cmd = nil
	mvm.info.State = StateSuspendedWarm
	mvm.info.HostPID = 0
	mvm.info.VMMHelperPID = 0
	mvm.info.HostRSSBytes = 0
	mvm.info.SnapshotPath = statePath
	mvm.info.LastActiveAt = time.Now().UTC()
	info := mvm.info
	d.mu.Unlock()
	return &info, nil
}

func (d *AppleVzDriver) Resume(ctx context.Context, sandboxID string) (*SandboxInfo, error) {
	d.mu.Lock()
	mvm, ok := d.vms[sandboxID]
	d.mu.Unlock()
	if !ok {
		return nil, fmt.Errorf("sandbox %q not found", sandboxID)
	}
	if mvm.info.State == StateRunning {
		d.refreshRSS(mvm)
		info := mvm.info
		return &info, nil
	}
	statePath := mvm.info.SnapshotPath
	if statePath == "" {
		statePath = filepath.Join(mvm.spec.DataDir, "state.vzvmsave")
	}
	if _, err := os.Stat(statePath); err != nil {
		return nil, fmt.Errorf("snapshot state missing at %s: %w", statePath, err)
	}

	resumeStart := time.Now()
	newMVM, err := d.spawnWorker(ctx, mvm.spec, mvm.info.DiskPath, statePath)
	if err != nil {
		return nil, fmt.Errorf("resume spawnWorker: %w", err)
	}

	if err := d.waitAgentReady(ctx, newMVM.workerSock, 10*time.Second); err != nil {
		_ = d.killWorker(newMVM)
		return nil, fmt.Errorf("agentd not reachable after resume: %w", err)
	}
	if err := d.syncGuestClock(ctx, newMVM.workerSock); err != nil {
		log.Printf("[apple-vz] warning: syncClock after resume failed for %s: %v", sandboxID, err)
	}

	newMVM.info.CreatedAt = mvm.info.CreatedAt
	newMVM.info.CloneDurationMs = mvm.info.CloneDurationMs
	newMVM.info.BootDurationMs = mvm.info.BootDurationMs
	newMVM.info.ResumeDurationMs = time.Since(resumeStart).Milliseconds()
	newMVM.info.LastActiveAt = time.Now().UTC()
	newMVM.info.SnapshotPath = statePath
	newMVM.info.State = StateRunning
	d.refreshRSS(newMVM)

	d.mu.Lock()
	d.vms[sandboxID] = newMVM
	info := newMVM.info
	d.mu.Unlock()
	return &info, nil
}

func (d *AppleVzDriver) Stop(ctx context.Context, sandboxID string) error {
	d.mu.Lock()
	mvm, ok := d.vms[sandboxID]
	d.mu.Unlock()
	if !ok {
		return nil
	}
	if mvm.cmd != nil {
		_, _ = workerRPC(ctx, mvm.workerSock, "STOP")
		select {
		case <-mvm.exitedCh:
		case <-time.After(5 * time.Second):
			_ = d.killWorker(mvm)
		}
		_ = os.Remove(mvm.workerSock)
	}
	d.mu.Lock()
	mvm.cmd = nil
	mvm.info.State = StateStopped
	mvm.info.HostPID = 0
	mvm.info.VMMHelperPID = 0
	mvm.info.HostRSSBytes = 0
	d.mu.Unlock()
	return nil
}

func (d *AppleVzDriver) Cleanup(ctx context.Context, sandboxID string) error {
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

func (d *AppleVzDriver) Info(ctx context.Context, sandboxID string) (*SandboxInfo, error) {
	d.mu.Lock()
	mvm, ok := d.vms[sandboxID]
	d.mu.Unlock()
	if !ok {
		return nil, fmt.Errorf("sandbox %q not found", sandboxID)
	}
	if mvm.info.State == StateRunning {
		d.refreshRSS(mvm)
	}
	d.mu.Lock()
	info := mvm.info
	d.mu.Unlock()
	return &info, nil
}

func (d *AppleVzDriver) DialControl(ctx context.Context, sandboxID string) (net.Conn, error) {
	return d.DialPort(ctx, sandboxID, pbvsock.ControlPort)
}

func (d *AppleVzDriver) DialPort(ctx context.Context, sandboxID string, port uint32) (net.Conn, error) {
	d.mu.Lock()
	mvm, ok := d.vms[sandboxID]
	d.mu.Unlock()
	if !ok {
		return nil, fmt.Errorf("sandbox %q not found", sandboxID)
	}
	if mvm.info.State != StateRunning {
		return nil, fmt.Errorf("sandbox %q is not running (state=%s)", sandboxID, mvm.info.State)
	}
	return dialWorkerPort(ctx, mvm.workerSock, port)
}

func (d *AppleVzDriver) SetBalloonTargetMiB(ctx context.Context, sandboxID string, targetMiB uint64) error {
	d.mu.Lock()
	mvm, ok := d.vms[sandboxID]
	d.mu.Unlock()
	if !ok {
		return fmt.Errorf("sandbox %q not found", sandboxID)
	}
	resp, err := workerRPC(ctx, mvm.workerSock, fmt.Sprintf("BALLOON %d", targetMiB))
	if err != nil {
		return err
	}
	if !strings.HasPrefix(resp, "OK") {
		return fmt.Errorf("balloon error: %s", resp)
	}
	return nil
}

func (d *AppleVzDriver) spawnWorker(ctx context.Context, spec SandboxSpec, diskPath, restorePath string) (*vzManagedVM, error) {
	specPath := filepath.Join(spec.DataDir, "spec.json")
	rawSpec, err := json.MarshalIndent(spec, "", "  ")
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(specPath, rawSpec, 0o644); err != nil {
		return nil, err
	}

	// Keep Unix socket path short (< 104 bytes on macOS)
	sockDir := filepath.Join(os.TempDir(), "pa-vz-socks")
	_ = os.MkdirAll(sockDir, 0o700)
	workerSock := filepath.Join(sockDir, fmt.Sprintf("%s-%d.sock", sanitizeID(spec.SandboxID), time.Now().UnixNano()))
	_ = os.Remove(workerSock)

	args := []string{
		"--vz-worker",
		"--spec", specPath,
		"--disk", diskPath,
		"--sock", workerSock,
	}
	if restorePath != "" {
		args = append(args, "--restore", restorePath)
	}

	logFile, err := os.OpenFile(filepath.Join(spec.DataDir, "worker.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return nil, err
	}

	cmd := exec.Command(d.workerBinary, args...)
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	if err := cmd.Start(); err != nil {
		_ = logFile.Close()
		return nil, fmt.Errorf("start vz worker: %w", err)
	}

	exitedCh := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		_ = logFile.Close()
		close(exitedCh)
	}()

	// Wait for worker socket to become ready
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case <-exitedCh:
			logBytes, _ := os.ReadFile(filepath.Join(spec.DataDir, "worker.log"))
			return nil, fmt.Errorf("vz worker exited prematurely: %s", strings.TrimSpace(string(logBytes)))
		case <-ctx.Done():
			_ = cmd.Process.Kill()
			return nil, ctx.Err()
		default:
		}
		if resp, err := workerRPC(ctx, workerSock, "PING"); err == nil && strings.HasPrefix(resp, "OK") {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if resp, err := workerRPC(ctx, workerSock, "PING"); err != nil || !strings.HasPrefix(resp, "OK") {
		_ = cmd.Process.Kill()
		logBytes, _ := os.ReadFile(filepath.Join(spec.DataDir, "worker.log"))
		return nil, fmt.Errorf("vz worker did not answer PING: %v (%s)", err, strings.TrimSpace(string(logBytes)))
	}

	return &vzManagedVM{
		spec:       spec,
		cmd:        cmd,
		workerSock: workerSock,
		exitedCh:   exitedCh,
		info: SandboxInfo{
			SandboxID:  spec.SandboxID,
			UserID:     spec.UserID,
			State:      StateStarting,
			VCPUs:      spec.VCPUs,
			MemoryMiB:  spec.MemoryMiB,
			HostPID:    cmd.Process.Pid,
			DiskPath:   diskPath,
			Bootloader: spec.Bootloader,
		},
	}, nil
}

func (d *AppleVzDriver) killWorker(mvm *vzManagedVM) error {
	if mvm.cmd != nil && mvm.cmd.Process != nil {
		_ = mvm.cmd.Process.Signal(syscall.SIGKILL)
		select {
		case <-mvm.exitedCh:
		case <-time.After(3 * time.Second):
		}
	}
	_ = os.Remove(mvm.workerSock)
	return nil
}

func (d *AppleVzDriver) waitAgentReady(ctx context.Context, workerSock string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	var lastErr error
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}
		conn, err := dialWorkerControl(ctx, workerSock)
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
		time.Sleep(60 * time.Millisecond)
	}
	return fmt.Errorf("timeout waiting for agentd: %w", lastErr)
}

func (d *AppleVzDriver) syncGuestClock(ctx context.Context, workerSock string) error {
	conn, err := dialWorkerControl(ctx, workerSock)
	if err != nil {
		return err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	now := time.Now().UTC()
	var res pbvsock.SyncClockResult
	return pbvsock.CallConn(conn, "syncClock", &pbvsock.SyncClockParams{
		UnixSec:  now.Unix(),
		UnixNsec: int64(now.Nanosecond()),
	}, &res)
}

func (d *AppleVzDriver) refreshRSS(mvm *vzManagedVM) {
	if mvm.info.HostPID == 0 {
		mvm.info.HostRSSBytes = 0
		mvm.info.VMMHelperPID = 0
		return
	}
	rssBytes, helperPID := measureDarwinVMRSS(mvm.info.HostPID)
	mvm.info.HostRSSBytes = rssBytes
	mvm.info.VMMHelperPID = helperPID
}

// measureDarwinVMRSS sums the RSS of the worker process plus any child VirtualMachine XPC helper
// process associated with it.
func measureDarwinVMRSS(workerPID int) (uint64, int) {
	out, err := exec.Command("/bin/ps", "-ax", "-o", "pid=,ppid=,rss=,comm=").Output()
	if err != nil {
		return 0, 0
	}
	var totalKB uint64
	var helperPID int
	sc := bufio.NewScanner(strings.NewReader(string(out)))
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 4 {
			continue
		}
		pid, _ := strconv.Atoi(fields[0])
		ppid, _ := strconv.Atoi(fields[1])
		rssKB, _ := strconv.ParseUint(fields[2], 10, 64)
		comm := strings.Join(fields[3:], " ")
		if pid == workerPID {
			totalKB += rssKB
		} else if ppid == workerPID {
			totalKB += rssKB
			if strings.Contains(comm, "VirtualMachine") || helperPID == 0 {
				helperPID = pid
			}
		}
	}
	return totalKB * 1024, helperPID
}

func workerRPC(ctx context.Context, sockPath, line string) (string, error) {
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "unix", sockPath)
	if err != nil {
		return "", err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(30 * time.Second))
	if _, err := io.WriteString(conn, line+"\n"); err != nil {
		return "", err
	}
	br := bufio.NewReader(conn)
	resp, err := br.ReadString('\n')
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(resp), nil
}

func dialWorkerControl(ctx context.Context, sockPath string) (net.Conn, error) {
	return dialWorkerPort(ctx, sockPath, pbvsock.ControlPort)
}

func dialWorkerPort(ctx context.Context, sockPath string, port uint32) (net.Conn, error) {
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "unix", sockPath)
	if err != nil {
		return nil, err
	}
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := fmt.Fprintf(conn, "DIAL %d\n", port); err != nil {
		_ = conn.Close()
		return nil, err
	}
	// Read exactly one line ("OK\n" or "ERR ...\n") without over-reading binary frame bytes.
	var lineBuf []byte
	var b [1]byte
	for {
		if _, err := conn.Read(b[:]); err != nil {
			_ = conn.Close()
			return nil, err
		}
		if b[0] == '\n' {
			break
		}
		lineBuf = append(lineBuf, b[0])
		if len(lineBuf) > 1024 {
			_ = conn.Close()
			return nil, errors.New("worker DIAL response too long")
		}
	}
	resp := strings.TrimSpace(string(lineBuf))
	if resp != "OK" {
		_ = conn.Close()
		return nil, fmt.Errorf("worker DIAL failed: %s", resp)
	}
	_ = conn.SetDeadline(time.Time{})
	return conn, nil
}

func sanitizeID(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	out := b.String()
	if len(out) > 24 {
		out = out[:24]
	}
	if out == "" {
		return "vm"
	}
	return out
}

// -----------------------------------------------------------------------------
// Per-VM Worker Subprocess Entrypoint (--vz-worker)
// -----------------------------------------------------------------------------

// RunVZWorker runs a single Apple Virtualization.framework Linux ARM64 microVM
// and serves its host control UDS until stopped or suspended.
func RunVZWorker(specPath, diskPath, sockPath, restorePath string) error {
	rawSpec, err := os.ReadFile(specPath)
	if err != nil {
		return fmt.Errorf("read spec: %w", err)
	}
	var spec SandboxSpec
	if err := json.Unmarshal(rawSpec, &spec); err != nil {
		return fmt.Errorf("unmarshal spec: %w", err)
	}

	// 1. Load or create persisted VZGenericMachineIdentifier
	machineIDPath := filepath.Join(spec.DataDir, "machine-id.bin")
	var machineID *vz.GenericMachineIdentifier
	if _, err := os.Stat(machineIDPath); err == nil {
		machineID, err = vz.NewGenericMachineIdentifierWithDataPath(machineIDPath)
		if err != nil {
			return fmt.Errorf("load machine identifier: %w", err)
		}
	} else {
		machineID, err = vz.NewGenericMachineIdentifier()
		if err != nil {
			return fmt.Errorf("create machine identifier: %w", err)
		}
		if err := os.WriteFile(machineIDPath, machineID.DataRepresentation(), 0o600); err != nil {
			return fmt.Errorf("save machine identifier: %w", err)
		}
	}

	// 2. Bootloader
	hostname := fmt.Sprintf("%s-%s", sanitizeID(spec.UserID), sanitizeID(spec.SandboxID))
	var bootLoader vz.BootLoader
	switch spec.Bootloader {
	case "efi":
		nvramPath := filepath.Join(spec.DataDir, "efi-nvram.bin")
		var varStore *vz.EFIVariableStore
		if _, err := os.Stat(nvramPath); err == nil {
			varStore, err = vz.NewEFIVariableStore(nvramPath)
		} else {
			varStore, err = vz.NewEFIVariableStore(nvramPath, vz.WithCreatingEFIVariableStore())
		}
		if err != nil {
			return fmt.Errorf("efi variable store: %w", err)
		}
		bootLoader, err = vz.NewEFIBootLoader(vz.WithEFIVariableStore(varStore))
		if err != nil {
			return fmt.Errorf("efi bootloader: %w", err)
		}
	default:
		cmdline := fmt.Sprintf("console=hvc0 root=/dev/vda rw pa.hostname=%s quiet", hostname)
		opts := []vz.LinuxBootLoaderOption{vz.WithCommandLine(cmdline)}
		if spec.InitrdPath != "" {
			opts = append(opts, vz.WithInitrd(spec.InitrdPath))
		}
		bootLoader, err = vz.NewLinuxBootLoader(spec.KernelPath, opts...)
		if err != nil {
			return fmt.Errorf("linux bootloader: %w", err)
		}
	}

	// 3. Build VirtualMachineConfiguration (strictly hardware-airgapped: NO network devices!)
	memBytes := spec.MemoryMiB * 1024 * 1024
	buildConfig := func(includeSerial, includeBalloon bool) (*vz.VirtualMachineConfiguration, *os.File, *os.File, error) {
		cfg, err := vz.NewVirtualMachineConfiguration(bootLoader, spec.VCPUs, memBytes)
		if err != nil {
			return nil, nil, nil, err
		}
		platform, err := vz.NewGenericPlatformConfiguration(vz.WithGenericMachineIdentifier(machineID))
		if err != nil {
			return nil, nil, nil, err
		}
		cfg.SetPlatformVirtualMachineConfiguration(platform)

		// Storage: VirtIO Block (CoW APFS cloned rootfs.raw)
		att, err := vz.NewDiskImageStorageDeviceAttachment(diskPath, false)
		if err != nil {
			return nil, nil, nil, err
		}
		blk, err := vz.NewVirtioBlockDeviceConfiguration(att)
		if err != nil {
			return nil, nil, nil, err
		}
		cfg.SetStorageDevicesVirtualMachineConfiguration([]vz.StorageDeviceConfiguration{blk})

		// Socket: VirtIO Socket (virtio-vsock) — ONLY I/O channel (no_net!)
		sockCfg, err := vz.NewVirtioSocketDeviceConfiguration()
		if err != nil {
			return nil, nil, nil, err
		}
		cfg.SetSocketDevicesVirtualMachineConfiguration([]vz.SocketDeviceConfiguration{sockCfg})

		// Entropy: VirtIO RNG
		entCfg, err := vz.NewVirtioEntropyDeviceConfiguration()
		if err != nil {
			return nil, nil, nil, err
		}
		cfg.SetEntropyDevicesVirtualMachineConfiguration([]*vz.VirtioEntropyDeviceConfiguration{entCfg})

		// Optional Memory Balloon
		if includeBalloon {
			balCfg, err := vz.NewVirtioTraditionalMemoryBalloonDeviceConfiguration()
			if err != nil {
				return nil, nil, nil, err
			}
			cfg.SetMemoryBalloonDevicesVirtualMachineConfiguration([]vz.MemoryBalloonDeviceConfiguration{balCfg})
		}

		// Optional Serial Console to console.log
		var rPipe, wLog *os.File
		if includeSerial {
			devNull, err := os.Open(os.DevNull)
			if err != nil {
				return nil, nil, nil, err
			}
			consoleLog, err := os.OpenFile(filepath.Join(spec.DataDir, "console.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
			if err != nil {
				_ = devNull.Close()
				return nil, nil, nil, err
			}
			serialAtt, err := vz.NewFileHandleSerialPortAttachment(devNull, consoleLog)
			if err != nil {
				_ = devNull.Close()
				_ = consoleLog.Close()
				return nil, nil, nil, err
			}
			serialCfg, err := vz.NewVirtioConsoleDeviceSerialPortConfiguration(serialAtt)
			if err != nil {
				_ = devNull.Close()
				_ = consoleLog.Close()
				return nil, nil, nil, err
			}
			cfg.SetSerialPortsVirtualMachineConfiguration([]*vz.VirtioConsoleDeviceSerialPortConfiguration{serialCfg})
			rPipe = devNull
			wLog = consoleLog
		}
		return cfg, rPipe, wLog, nil
	}

	// Probe configurations keeping no_net + vsock + blk + entropy while guaranteeing ValidateSaveRestoreSupport()
	var (
		cfg          *vz.VirtualMachineConfiguration
		serialR      *os.File
		serialW      *os.File
		validateErr  error
	)
	attempts := [][2]bool{
		{true, true},  // serial + balloon
		{false, true}, // balloon without serial
		{true, false}, // serial without balloon
		{false, false},
	}
	for _, a := range attempts {
		c, r, w, err := buildConfig(a[0], a[1])
		if err != nil {
			validateErr = err
			continue
		}
		if ok, err := c.Validate(); !ok || err != nil {
			if r != nil {
				_ = r.Close()
			}
			if w != nil {
				_ = w.Close()
			}
			validateErr = fmt.Errorf("validate(serial=%v,balloon=%v): %w", a[0], a[1], err)
			continue
		}
		if ok, err := c.ValidateSaveRestoreSupport(); !ok || err != nil {
			log.Printf("[vz-worker] save/restore unsupported with serial=%v balloon=%v: %v", a[0], a[1], err)
			if r != nil {
				_ = r.Close()
			}
			if w != nil {
				_ = w.Close()
			}
			validateErr = fmt.Errorf("validateSaveRestore(serial=%v,balloon=%v): %w", a[0], a[1], err)
			continue
		}
		log.Printf("[vz-worker] ValidateSaveRestoreSupport() PASSED (bootloader=%s serial=%v balloon=%v no_net=true)", spec.Bootloader, a[0], a[1])
		cfg = c
		serialR = r
		serialW = w
		validateErr = nil
		break
	}
	if cfg == nil {
		return fmt.Errorf("no valid save/restore VM config found: %w", validateErr)
	}
	defer func() {
		if serialR != nil {
			_ = serialR.Close()
		}
		if serialW != nil {
			_ = serialW.Close()
		}
	}()

	vm, err := vz.NewVirtualMachine(cfg)
	if err != nil {
		return fmt.Errorf("NewVirtualMachine: %w", err)
	}

	sockDevs := vm.SocketDevices()
	if len(sockDevs) == 0 {
		return errors.New("VM has no virtio-vsock device")
	}
	sockDev := sockDevs[0]

	// Start guest->host egress proxy listener on vsock port 5001 BEFORE VM starts/resumes
	if spec.SentinelSock != "" {
		vsLn, err := sockDev.Listen(pbvsock.EgressPort)
		if err != nil {
			log.Printf("[vz-worker] warning: vsock listen(%d) failed: %v", pbvsock.EgressPort, err)
		} else {
			defer vsLn.Close()
			go bridgeEgressVsock(vsLn, spec)
		}
	}

	// Start or Restore + Resume VM
	if restorePath != "" {
		log.Printf("[vz-worker] Restoring machine state from %s...", restorePath)
		if err := vm.RestoreMachineStateFromURL(restorePath); err != nil {
			return fmt.Errorf("RestoreMachineStateFromURL(%s): %w", restorePath, err)
		}
		if err := vm.Resume(); err != nil {
			return fmt.Errorf("Resume after restore: %w", err)
		}
		log.Printf("[vz-worker] Restored & Resumed sandbox %s", spec.SandboxID)
	} else {
		if err := vm.Start(); err != nil {
			return fmt.Errorf("vm.Start: %w", err)
		}
		log.Printf("[vz-worker] Cold-booted sandbox %s (pid=%d)", spec.SandboxID, os.Getpid())
	}

	// Serve worker UDS
	_ = os.Remove(sockPath)
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		return fmt.Errorf("listen worker sock %s: %w", sockPath, err)
	}
	defer func() {
		_ = ln.Close()
		_ = os.Remove(sockPath)
	}()

	var vmMu sync.Mutex
	exitCh := make(chan int, 1)

	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go handleWorkerConn(c, vm, sockDev, &vmMu, exitCh)
		}
	}()

	code := <-exitCh
	_ = ln.Close()
	os.Exit(code)
	return nil
}

func handleWorkerConn(c net.Conn, vm *vz.VirtualMachine, sockDev *vz.VirtioSocketDevice, vmMu *sync.Mutex, exitCh chan int) {
	defer c.Close()
	br := bufio.NewReader(c)
	line, err := br.ReadString('\n')
	if err != nil {
		return
	}
	line = strings.TrimSpace(line)
	switch {
	case line == "PING":
		_, _ = io.WriteString(c, "OK\n")

	case line == "DIAL" || strings.HasPrefix(line, "DIAL "):
		port := pbvsock.ControlPort
		if strings.HasPrefix(line, "DIAL ") {
			pVal, pErr := strconv.ParseUint(strings.TrimSpace(strings.TrimPrefix(line, "DIAL ")), 10, 32)
			if pErr != nil {
				_, _ = io.WriteString(c, fmt.Sprintf("ERR invalid port: %v\n", pErr))
				return
			}
			port = uint32(pVal)
		}
		vsConn, err := sockDev.Connect(port)
		if err != nil {
			_, _ = io.WriteString(c, fmt.Sprintf("ERR %v\n", err))
			return
		}
		defer vsConn.Close()
		if _, err := io.WriteString(c, "OK\n"); err != nil {
			return
		}
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, _ = io.Copy(vsConn, br)
			_ = vsConn.Close()
		}()
		go func() {
			defer wg.Done()
			_, _ = io.Copy(c, vsConn)
			_ = c.Close()
		}()
		wg.Wait()

	case strings.HasPrefix(line, "SUSPEND "):
		statePath := strings.TrimSpace(strings.TrimPrefix(line, "SUSPEND "))
		vmMu.Lock()
		err := doSuspendVM(vm, statePath)
		vmMu.Unlock()
		if err != nil {
			_, _ = io.WriteString(c, fmt.Sprintf("ERR %v\n", err))
			return
		}
		_, _ = io.WriteString(c, "OK\n")
		// Exit worker immediately so macOS tears down VirtualMachine XPC helper (0 MiB RSS)
		select {
		case exitCh <- 0:
		default:
		}

	case strings.HasPrefix(line, "BALLOON "):
		mibStr := strings.TrimSpace(strings.TrimPrefix(line, "BALLOON "))
		mib, err := strconv.ParseUint(mibStr, 10, 64)
		if err != nil {
			_, _ = io.WriteString(c, fmt.Sprintf("ERR invalid mib: %v\n", err))
			return
		}
		devs := vm.MemoryBalloonDevices()
		if len(devs) == 0 {
			_, _ = io.WriteString(c, "ERR no balloon device\n")
			return
		}
		trad := vz.AsVirtioTraditionalMemoryBalloonDevice(devs[0])
		if trad == nil {
			_, _ = io.WriteString(c, "ERR balloon device cast failed\n")
			return
		}
		trad.SetTargetVirtualMachineMemorySize(mib * 1024 * 1024)
		_, _ = io.WriteString(c, "OK\n")

	case line == "STOP":
		vmMu.Lock()
		if vm.CanStop() {
			_ = vm.Stop()
		}
		vmMu.Unlock()
		_, _ = io.WriteString(c, "OK\n")
		select {
		case exitCh <- 0:
		default:
		}

	default:
		_, _ = io.WriteString(c, "ERR unknown command\n")
	}
}

func doSuspendVM(vm *vz.VirtualMachine, statePath string) error {
	if err := vm.Pause(); err != nil {
		return fmt.Errorf("vm.Pause: %w", err)
	}
	if err := vm.SaveMachineStateToPath(statePath); err != nil {
		return fmt.Errorf("vm.SaveMachineStateToPath: %w", err)
	}
	return nil
}

// bridgeEgressVsock accepts guest outbound proxy streams from virtio-vsock:5001,
// prepends the hypervisor-attested (sandbox_id, user_id, secret) preface on the host,
// and splices the connection into host sentinel-proxy UDS.
func bridgeEgressVsock(vsLn *vz.VirtioSocketListener, spec SandboxSpec) {
	for {
		guestConn, err := vsLn.Accept()
		if err != nil {
			return
		}
		go func(gc net.Conn) {
			defer gc.Close()
			upstream, err := net.DialTimeout("unix", spec.SentinelSock, 5*time.Second)
			if err != nil {
				log.Printf("[vz-worker] dial sentinel %s failed: %v", spec.SentinelSock, err)
				return
			}
			defer upstream.Close()
			preface := fmt.Sprintf("SENTINEL-TUNNEL-V1 %s %s %s\n", spec.SandboxID, spec.UserID, spec.SentinelSecret)
			if _, err := io.WriteString(upstream, preface); err != nil {
				return
			}
			var wg sync.WaitGroup
			wg.Add(2)
			go func() {
				defer wg.Done()
				_, _ = io.Copy(upstream, gc)
				if cw, ok := upstream.(interface{ CloseWrite() error }); ok {
					_ = cw.CloseWrite()
				}
			}()
			go func() {
				defer wg.Done()
				_, _ = io.Copy(gc, upstream)
				if cw, ok := gc.(interface{ CloseWrite() error }); ok {
					_ = cw.CloseWrite()
				}
			}()
			wg.Wait()
		}(guestConn)
	}
}
