package main

import (
	"context"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/enterprise-pa/pa-core-poc/pkg/driver"
)

type fakeDriver struct {
	mu           sync.Mutex
	vms          map[string]*driver.SandboxInfo
	resumeCalls  atomic.Int32
	suspendCalls atomic.Int32
}

func newFakeDriver() *fakeDriver {
	return &fakeDriver{vms: make(map[string]*driver.SandboxInfo)}
}

func (f *fakeDriver) Name() string { return "fake" }
func (f *fakeDriver) CloneDisk(_ context.Context, _, _ string) (time.Duration, error) {
	return time.Millisecond, nil
}
func (f *fakeDriver) Start(_ context.Context, spec driver.SandboxSpec) (*driver.SandboxInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	info := &driver.SandboxInfo{
		SandboxID:    spec.SandboxID,
		UserID:       spec.UserID,
		State:        driver.StateRunning,
		MemoryMiB:    spec.MemoryMiB,
		HostPID:      100,
		HostRSSBytes: spec.MemoryMiB * 1024 * 1024 / 2,
	}
	f.vms[spec.SandboxID] = info
	cp := *info
	return &cp, nil
}
func (f *fakeDriver) Stop(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if v, ok := f.vms[id]; ok {
		v.State = driver.StateStopped
		v.HostPID = 0
		v.HostRSSBytes = 0
	}
	return nil
}
func (f *fakeDriver) Suspend(_ context.Context, id string) (*driver.SandboxInfo, error) {
	f.suspendCalls.Add(1)
	f.mu.Lock()
	defer f.mu.Unlock()
	v := f.vms[id]
	v.State = driver.StateSuspendedWarm
	v.HostPID = 0
	v.HostRSSBytes = 0
	cp := *v
	return &cp, nil
}
func (f *fakeDriver) Resume(_ context.Context, id string) (*driver.SandboxInfo, error) {
	time.Sleep(40 * time.Millisecond) // allow concurrent Singleflight callers to pile up
	f.resumeCalls.Add(1)
	f.mu.Lock()
	defer f.mu.Unlock()
	v := f.vms[id]
	v.State = driver.StateRunning
	v.HostPID = 200
	v.HostRSSBytes = v.MemoryMiB * 1024 * 1024 / 2
	cp := *v
	return &cp, nil
}
func (f *fakeDriver) Info(_ context.Context, id string) (*driver.SandboxInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cp := *f.vms[id]
	return &cp, nil
}
func (f *fakeDriver) DialControl(_ context.Context, _ string) (net.Conn, error) { return nil, nil }
func (f *fakeDriver) DialPort(_ context.Context, _ string, _ uint32) (net.Conn, error) {
	return nil, nil
}
func (f *fakeDriver) SetBalloonTargetMiB(_ context.Context, _ string, _ uint64) error {
	return nil
}
func (f *fakeDriver) Cleanup(_ context.Context, id string) error {
	f.mu.Lock()
	delete(f.vms, id)
	f.mu.Unlock()
	return nil
}

func TestManagerLRUEvictionAndSingleflight(t *testing.T) {
	ctx := context.Background()
	fd := newFakeDriver()
	mgr := NewManager(fd, ManagerConfig{
		MaxActiveVMs:    2,
		MaxActiveRAMMiB: 2048,
	})

	for _, id := range []string{"u1", "u2", "u3", "u4"} {
		if _, err := mgr.CreateAndStart(ctx, driver.SandboxSpec{
			SandboxID: id,
			UserID:    id,
			MemoryMiB: 1024,
		}); err != nil {
			t.Fatalf("start %s: %v", id, err)
		}
		time.Sleep(5 * time.Millisecond)
	}

	st := mgr.Stats(ctx)
	if st.ActiveVMs > 2 || st.PeakActiveVMs > 2 {
		t.Fatalf("active VM cap violated: active=%d peak=%d", st.ActiveVMs, st.PeakActiveVMs)
	}
	if st.EvictionsTotal != 2 {
		t.Fatalf("expected 2 LRU evictions, got %d", st.EvictionsTotal)
	}
	i1, _ := mgr.GetInfo(ctx, "u1")
	i2, _ := mgr.GetInfo(ctx, "u2")
	if i1.State != driver.StateSuspendedWarm || i2.State != driver.StateSuspendedWarm {
		t.Fatalf("expected u1 & u2 suspended, got %s & %s", i1.State, i2.State)
	}

	// Concurrent wake of u1 must coalesce via Singleflight into a SINGLE Resume call
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := mgr.EnsureRunning(ctx, "u1"); err != nil {
				t.Errorf("EnsureRunning(u1): %v", err)
			}
		}()
	}
	wg.Wait()

	if fd.resumeCalls.Load() != 1 {
		t.Fatalf("expected exactly 1 Resume call via Singleflight, got %d", fd.resumeCalls.Load())
	}
	st2 := mgr.Stats(ctx)
	if st2.ActiveVMs > 2 || st2.PeakActiveVMs > 2 {
		t.Fatalf("cap violated after wake: active=%d peak=%d", st2.ActiveVMs, st2.PeakActiveVMs)
	}
}
