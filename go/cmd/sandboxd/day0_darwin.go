//go:build darwin

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/enterprise-pa/pa-core-poc/pkg/driver"
	pbvsock "github.com/enterprise-pa/pa-core-poc/pkg/vsock"
)

func runVZWorkerMode(specPath, diskPath, sockPath, restorePath string) error {
	return driver.RunVZWorker(specPath, diskPath, sockPath, restorePath)
}

func runDay0Smoke(goldenDir, workDir string) error {
	ctx := context.Background()
	drv, err := driver.NewAppleVzDriver("")
	if err != nil {
		return err
	}

	sbDir := filepath.Join(workDir, "day0-smoke")
	_ = os.RemoveAll(sbDir)
	spec := driver.SandboxSpec{
		SandboxID:    "day0-smoke",
		UserID:       "user_day0",
		VCPUs:        2,
		MemoryMiB:    512,
		KernelPath:   filepath.Join(goldenDir, "vmlinux-Image"),
		InitrdPath:   filepath.Join(goldenDir, "initramfs.cpio.gz"),
		GoldenRootfs: filepath.Join(goldenDir, "rootfs.raw"),
		DataDir:      sbDir,
		Bootloader:   "linux",
	}

	defer func() {
		if b, err := os.ReadFile(filepath.Join(sbDir, "worker.log")); err == nil && len(b) > 0 {
			fmt.Printf("--- worker.log ---\n%s\n", string(b))
		}
		if b, err := os.ReadFile(filepath.Join(sbDir, "console.log")); err == nil && len(b) > 0 {
			fmt.Printf("--- console.log ---\n%s\n", string(b))
		}
		_ = drv.Cleanup(ctx, spec.SandboxID)
	}()

	fmt.Println("[day0] 1. Cold-booting real Apple VZ ARM64 Linux microVM (no_net + virtio-vsock + virtio-blk)...")
	info, err := drv.Start(ctx, spec)
	if err != nil {
		return fmt.Errorf("Start failed: %w", err)
	}
	fmt.Printf("[day0] Booted! clone=%dms boot=%dms pid=%d helper=%d rss=%d MiB\n",
		info.CloneDurationMs, info.BootDurationMs, info.HostPID, info.VMMHelperPID, info.HostRSSBytes/(1024*1024))

	callRPC := func(method string, params any, out any) error {
		c, err := drv.DialControl(ctx, spec.SandboxID)
		if err != nil {
			return err
		}
		defer c.Close()
		_ = c.SetDeadline(time.Now().Add(10 * time.Second))
		return pbvsock.CallConn(c, method, params, out)
	}

	var health pbvsock.HealthResult
	if err := callRPC("health", nil, &health); err != nil {
		return fmt.Errorf("health failed: %w", err)
	}
	fmt.Printf("[day0] Health: hostname=%s kernel=%s agentd_pid=%d\n", health.Hostname, health.Kernel, health.PID)

	// Start a stateful in-memory Node counter process inside the VM
	fmt.Println("[day0] 2. Starting live stateful in-memory counter process inside VM...")
	counterJS := `const fs=require('fs'); const token='xyz-day0'; let n=1; setInterval(()=>{ n++; fs.writeFileSync('/tmp/counter.json', JSON.stringify({pid:process.pid, n, token, ts:Date.now()})); }, 200); fs.writeFileSync('/tmp/counter.json', JSON.stringify({pid:process.pid, n, token, ts:Date.now()}));`
	var detRes pbvsock.ExecResult
	if err := callRPC("exec", &pbvsock.ExecParams{
		Cmd:    "node",
		Args:   []string{"-e", counterJS},
		Detach: true,
	}, &detRes); err != nil {
		return fmt.Errorf("start counter failed: %w", err)
	}
	counterPID := detRes.PID
	time.Sleep(800 * time.Millisecond)

	readCounter := func() (int, int, string, error) {
		var r pbvsock.ExecResult
		if err := callRPC("exec", &pbvsock.ExecParams{Cmd: "cat", Args: []string{"/tmp/counter.json"}}, &r); err != nil {
			return 0, 0, "", err
		}
		var doc struct {
			PID   int    `json:"pid"`
			N     int    `json:"n"`
			Token string `json:"token"`
		}
		if err := json.Unmarshal([]byte(strings.TrimSpace(r.Stdout)), &doc); err != nil {
			return 0, 0, "", fmt.Errorf("parse counter %q: %w", r.Stdout, err)
		}
		return doc.PID, doc.N, doc.Token, nil
	}

	pidBefore, nBefore, tokBefore, err := readCounter()
	if err != nil {
		return fmt.Errorf("read counter before suspend: %w", err)
	}
	infoBefore, _ := drv.Info(ctx, spec.SandboxID)
	fmt.Printf("[day0] Before Suspend: counter_pid=%d (spawned=%d) n=%d token=%s host_pid=%d rss=%d MiB\n",
		pidBefore, counterPID, nBefore, tokBefore, infoBefore.HostPID, infoBefore.HostRSSBytes/(1024*1024))

	// Suspend (Pause -> SaveMachineStateToPath -> Worker Exit -> 0 RSS)
	fmt.Println("[day0] 3. Suspending VM (Pause -> SaveMachineStateToPath -> exit worker)...")
	susStart := time.Now()
	susInfo, err := drv.Suspend(ctx, spec.SandboxID)
	if err != nil {
		return fmt.Errorf("Suspend failed: %w", err)
	}
	susDur := time.Since(susStart)
	fi, _ := os.Stat(susInfo.SnapshotPath)
	fmt.Printf("[day0] Suspended in %dms! state=%s host_pid=%d rss=%d state_file=%d MiB\n",
		susDur.Milliseconds(), susInfo.State, susInfo.HostPID, susInfo.HostRSSBytes, fi.Size()/(1024*1024))

	fmt.Println("[day0] Waiting 3s while VM is completely suspended (0 host RAM)...")
	time.Sleep(3 * time.Second)

	// Resume (RestoreMachineStateFromURL -> Resume -> syncClock -> agentd health)
	fmt.Println("[day0] 4. Resuming VM (RestoreMachineStateFromURL -> Resume)...")
	resInfo, err := drv.Resume(ctx, spec.SandboxID)
	if err != nil {
		return fmt.Errorf("Resume failed: %w", err)
	}
	fmt.Printf("[day0] Resumed in %dms! state=%s host_pid=%d rss=%d MiB\n",
		resInfo.ResumeDurationMs, resInfo.State, resInfo.HostPID, resInfo.HostRSSBytes/(1024*1024))

	time.Sleep(600 * time.Millisecond)
	pidAfter, nAfter, tokAfter, err := readCounter()
	if err != nil {
		return fmt.Errorf("read counter after resume: %w", err)
	}
	var hAfter pbvsock.HealthResult
	if err := callRPC("health", nil, &hAfter); err != nil {
		return fmt.Errorf("health after resume: %w", err)
	}
	clockDeltaMs := time.Now().UnixMilli() - hAfter.GuestTimeUnixMs
	if clockDeltaMs < 0 {
		clockDeltaMs = -clockDeltaMs
	}
	fmt.Printf("[day0] After Resume: counter_pid=%d n=%d token=%s clock_delta=%dms\n",
		pidAfter, nAfter, tokAfter, clockDeltaMs)

	if pidAfter != pidBefore {
		return fmt.Errorf("PID changed across suspend/resume: before=%d after=%d", pidBefore, pidAfter)
	}
	if nAfter <= nBefore {
		return fmt.Errorf("counter did not monotonically continue: before=%d after=%d", nBefore, nAfter)
	}
	if tokAfter != "xyz-day0" {
		return fmt.Errorf("in-memory token corrupted: %q", tokAfter)
	}
	if clockDeltaMs >= 1000 {
		return fmt.Errorf("guest clock delta too large: %dms", clockDeltaMs)
	}
	fmt.Println("[day0] PASS! Real Apple VZ Linux ARM64 Suspend/Resume + PID/RAM preservation + vsock + clock-sync verified! (PID=" + strconv.Itoa(pidAfter) + ", n=" + strconv.Itoa(nBefore) + "->" + strconv.Itoa(nAfter) + ")")
	return nil
}
