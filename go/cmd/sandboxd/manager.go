package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"net"
	"path/filepath"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/enterprise-pa/pa-core-poc/pkg/driver"
	pbvsock "github.com/enterprise-pa/pa-core-poc/pkg/vsock"
	"golang.org/x/sync/singleflight"
)

type Lease struct {
	LeaseID   string    `json:"lease_id"`
	SandboxID string    `json:"sandbox_id"`
	Owner     string    `json:"owner"`
	ExpiresAt time.Time `json:"expires_at"`
}

type ManagerConfig struct {
	MaxActiveVMs    int
	MaxActiveRAMMiB uint64
	GoldenDir       string
	WorkDir         string
	SentinelSock    string
	SentinelSecret  string
	DefaultVCPUs    uint
	DefaultMemoryMiB uint64
}

type PoolStats struct {
	Driver             string `json:"driver"`
	MaxActiveVMs       int    `json:"max_active_vms"`
	MaxActiveRAMMiB    uint64 `json:"max_active_ram_mib"`
	ActiveVMs          int    `json:"active_vms"`
	PeakActiveVMs      int    `json:"peak_active_vms"`
	ActiveRAMMiB       uint64 `json:"active_ram_mib"`
	TotalHostRSSBytes  uint64 `json:"total_host_rss_bytes"`
	SandboxesTotal     int    `json:"sandboxes_total"`
	EvictionsTotal     int64  `json:"evictions_total"`
	WakesTotal         int64  `json:"wakes_total"`
	SingleflightShared int64  `json:"singleflight_shared"`
}

type BrowserCellEndpoint struct {
	OK            bool   `json:"ok"`
	CDPReady      bool   `json:"cdp_ready"`
	VNCReady      bool   `json:"vnc_ready"`
	SandboxMode   string `json:"sandbox_mode"`
	ChromiumPID   int    `json:"chromium_pid"`
	CDPBridgeAddr string `json:"cdp_bridge_addr"`
	VNCBridgeAddr string `json:"vnc_bridge_addr"`
	Message       string `json:"message,omitempty"`
}

type sandboxRecord struct {
	spec          driver.SandboxSpec
	info          driver.SandboxInfo
	lastActiveAt  time.Time
	leases        map[string]*Lease
	cdpLn         net.Listener
	vncLn         net.Listener
	cdpBridgeAddr string
	vncBridgeAddr string
}

type Manager struct {
	drv   driver.SandboxDriver
	cfg   ManagerConfig

	mu      sync.RWMutex
	evictMu sync.Mutex // serializes capacity enforcement + eviction + start/resume
	records map[string]*sandboxRecord
	wakeSF  singleflight.Group

	peakActiveVMs      int
	evictionsTotal     atomic.Int64
	wakesTotal         atomic.Int64
	singleflightShared atomic.Int64
}

func NewManager(drv driver.SandboxDriver, cfg ManagerConfig) *Manager {
	if cfg.MaxActiveVMs <= 0 {
		cfg.MaxActiveVMs = 4
	}
	if cfg.MaxActiveRAMMiB == 0 {
		cfg.MaxActiveRAMMiB = 4096
	}
	if cfg.DefaultVCPUs == 0 {
		cfg.DefaultVCPUs = 2
	}
	if cfg.DefaultMemoryMiB == 0 {
		cfg.DefaultMemoryMiB = 512
	}
	return &Manager{
		drv:     drv,
		cfg:     cfg,
		records: make(map[string]*sandboxRecord),
	}
}

func (m *Manager) CreateAndStart(ctx context.Context, spec driver.SandboxSpec) (*driver.SandboxInfo, error) {
	if spec.SandboxID == "" {
		return nil, fmt.Errorf("sandbox_id is required")
	}
	if spec.UserID == "" {
		spec.UserID = spec.SandboxID
	}
	if spec.VCPUs == 0 {
		spec.VCPUs = m.cfg.DefaultVCPUs
	}
	if spec.MemoryMiB == 0 {
		spec.MemoryMiB = m.cfg.DefaultMemoryMiB
	}
	if spec.KernelPath == "" && m.cfg.GoldenDir != "" {
		spec.KernelPath = filepath.Join(m.cfg.GoldenDir, "vmlinux-Image")
	}
	if spec.InitrdPath == "" && m.cfg.GoldenDir != "" {
		spec.InitrdPath = filepath.Join(m.cfg.GoldenDir, "initramfs.cpio.gz")
	}
	if spec.GoldenRootfs == "" && m.cfg.GoldenDir != "" {
		spec.GoldenRootfs = filepath.Join(m.cfg.GoldenDir, "rootfs.raw")
	}
	if spec.DataDir == "" {
		spec.DataDir = filepath.Join(m.cfg.WorkDir, spec.SandboxID)
	}
	if spec.SentinelSock == "" {
		spec.SentinelSock = m.cfg.SentinelSock
	}
	if spec.SentinelSecret == "" {
		spec.SentinelSecret = m.cfg.SentinelSecret
	}

	m.evictMu.Lock()
	defer m.evictMu.Unlock()

	// If already running, touch LRU & return
	m.mu.RLock()
	existing, exists := m.records[spec.SandboxID]
	m.mu.RUnlock()
	if exists && existing.info.State == driver.StateRunning {
		m.touch(spec.SandboxID)
		return m.GetInfo(ctx, spec.SandboxID)
	}

	// Enforce MAX_ACTIVE_VMS and MAX_ACTIVE_RAM_MIB before starting
	if err := m.ensureCapacityLocked(ctx, spec.SandboxID, spec.MemoryMiB); err != nil {
		return nil, err
	}

	info, err := m.drv.Start(ctx, spec)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	m.mu.Lock()
	if rec, ok := m.records[spec.SandboxID]; ok {
		rec.spec = spec
		rec.info = *info
		rec.lastActiveAt = now
	} else {
		m.records[spec.SandboxID] = &sandboxRecord{
			spec:         spec,
			info:         *info,
			lastActiveAt: now,
			leases:       make(map[string]*Lease),
		}
	}
	m.updatePeakLocked()
	m.mu.Unlock()
	return info, nil
}

// EnsureRunning wakes a SUSPENDED_WARM (or STOPPED) sandbox using Singleflight deduplication
// so concurrent requests coalesce cleanly into a single Resume/Start with zero 5xx.
func (m *Manager) EnsureRunning(ctx context.Context, sandboxID string) (*driver.SandboxInfo, error) {
	m.mu.RLock()
	rec, ok := m.records[sandboxID]
	if !ok {
		m.mu.RUnlock()
		return nil, fmt.Errorf("sandbox %q not found", sandboxID)
	}
	state := rec.info.State
	m.mu.RUnlock()

	if state == driver.StateRunning {
		m.touch(sandboxID)
		return m.GetInfo(ctx, sandboxID)
	}

	val, err, shared := m.wakeSF.Do(sandboxID, func() (any, error) {
		m.evictMu.Lock()
		defer m.evictMu.Unlock()

		m.mu.RLock()
		r, ok := m.records[sandboxID]
		if !ok {
			m.mu.RUnlock()
			return nil, fmt.Errorf("sandbox %q not found", sandboxID)
		}
		curState := r.info.State
		memMiB := r.spec.MemoryMiB
		spec := r.spec
		m.mu.RUnlock()

		if curState == driver.StateRunning {
			m.touch(sandboxID)
			return m.GetInfo(ctx, sandboxID)
		}

		if err := m.ensureCapacityLocked(ctx, sandboxID, memMiB); err != nil {
			return nil, err
		}

		var (
			info *driver.SandboxInfo
			err  error
		)
		if curState == driver.StateSuspendedWarm || curState == driver.StateSuspendedCold {
			info, err = m.drv.Resume(ctx, sandboxID)
		} else {
			info, err = m.drv.Start(ctx, spec)
		}
		if err != nil {
			return nil, err
		}
		m.wakesTotal.Add(1)
		m.mu.Lock()
		if rec2, ok := m.records[sandboxID]; ok {
			rec2.info = *info
			rec2.lastActiveAt = time.Now().UTC()
		}
		m.updatePeakLocked()
		m.mu.Unlock()
		return info, nil
	})
	if shared {
		m.singleflightShared.Add(1)
	}
	if err != nil {
		return nil, err
	}
	return val.(*driver.SandboxInfo), nil
}

// ensureCapacityLocked suspends LRU active sandboxes until adding `incomingMemMiB`
// stays strictly within MaxActiveVMs and MaxActiveRAMMiB. Caller holds m.evictMu.
func (m *Manager) ensureCapacityLocked(ctx context.Context, incomingID string, incomingMemMiB uint64) error {
	for {
		active := m.listRunningExcluding(incomingID)
		var usedRAM uint64
		for _, r := range active {
			usedRAM += r.spec.MemoryMiB
		}
		needEvictCount := len(active) >= m.cfg.MaxActiveVMs
		needEvictRAM := m.cfg.MaxActiveRAMMiB > 0 && (usedRAM+incomingMemMiB) > m.cfg.MaxActiveRAMMiB
		if !needEvictCount && !needEvictRAM {
			return nil
		}
		if len(active) == 0 {
			return fmt.Errorf("requested memory %d MiB exceeds MAX_ACTIVE_RAM_MIB=%d", incomingMemMiB, m.cfg.MaxActiveRAMMiB)
		}

		// Sort candidates: non-leased first, then oldest LastActiveAt first (LRU)
		now := time.Now().UTC()
		sort.Slice(active, func(i, j int) bool {
			li := active[i].hasActiveLease(now)
			lj := active[j].hasActiveLease(now)
			if li != lj {
				return !li // evict idle (unleased) VMs before leased VMs
			}
			return active[i].lastActiveAt.Before(active[j].lastActiveAt)
		})

		victim := active[0]
		log.Printf("[sandboxd] LRU evicting sandbox=%s (last_active=%s mem=%dMiB) to make room for %s (active=%d/%d ram=%d/%dMiB)",
			victim.spec.SandboxID, victim.lastActiveAt.Format(time.RFC3339), victim.spec.MemoryMiB,
			incomingID, len(active), m.cfg.MaxActiveVMs, usedRAM, m.cfg.MaxActiveRAMMiB)

		info, err := m.drv.Suspend(ctx, victim.spec.SandboxID)
		if err != nil {
			return fmt.Errorf("lru evict suspend %s: %w", victim.spec.SandboxID, err)
		}
		m.evictionsTotal.Add(1)
		m.mu.Lock()
		if rec, ok := m.records[victim.spec.SandboxID]; ok {
			rec.info = *info
		}
		m.mu.Unlock()
	}
}

func (m *Manager) listRunningExcluding(excludeID string) []*sandboxRecord {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var out []*sandboxRecord
	for id, rec := range m.records {
		if id == excludeID {
			continue
		}
		if rec.info.State == driver.StateRunning {
			out = append(out, rec)
		}
	}
	return out
}

func (r *sandboxRecord) hasActiveLease(now time.Time) bool {
	for _, l := range r.leases {
		if l.ExpiresAt.After(now) {
			return true
		}
	}
	return false
}

func (m *Manager) Suspend(ctx context.Context, sandboxID string) (*driver.SandboxInfo, error) {
	m.evictMu.Lock()
	defer m.evictMu.Unlock()
	info, err := m.drv.Suspend(ctx, sandboxID)
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	if rec, ok := m.records[sandboxID]; ok {
		rec.info = *info
	}
	m.mu.Unlock()
	return info, nil
}

func (m *Manager) Stop(ctx context.Context, sandboxID string) error {
	m.evictMu.Lock()
	defer m.evictMu.Unlock()
	if err := m.drv.Stop(ctx, sandboxID); err != nil {
		return err
	}
	m.mu.Lock()
	if rec, ok := m.records[sandboxID]; ok {
		rec.info.State = driver.StateStopped
		rec.info.HostPID = 0
		rec.info.HostRSSBytes = 0
	}
	m.mu.Unlock()
	return nil
}

func (m *Manager) Delete(ctx context.Context, sandboxID string) error {
	m.evictMu.Lock()
	defer m.evictMu.Unlock()
	m.mu.Lock()
	if rec, ok := m.records[sandboxID]; ok {
		if rec.cdpLn != nil {
			_ = rec.cdpLn.Close()
		}
		if rec.vncLn != nil {
			_ = rec.vncLn.Close()
		}
	}
	delete(m.records, sandboxID)
	m.mu.Unlock()
	return m.drv.Cleanup(ctx, sandboxID)
}

func (m *Manager) GetInfo(ctx context.Context, sandboxID string) (*driver.SandboxInfo, error) {
	info, err := m.drv.Info(ctx, sandboxID)
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	if rec, ok := m.records[sandboxID]; ok {
		rec.info = *info
	}
	m.mu.Unlock()
	return info, nil
}

func (m *Manager) ListInfos(ctx context.Context) []driver.SandboxInfo {
	m.mu.RLock()
	ids := make([]string, 0, len(m.records))
	for id := range m.records {
		ids = append(ids, id)
	}
	m.mu.RUnlock()
	sort.Strings(ids)
	out := make([]driver.SandboxInfo, 0, len(ids))
	for _, id := range ids {
		if info, err := m.GetInfo(ctx, id); err == nil {
			out = append(out, *info)
		}
	}
	return out
}

func (m *Manager) Stats(ctx context.Context) PoolStats {
	infos := m.ListInfos(ctx)
	var activeVMs int
	var activeRAMMiB uint64
	var totalRSS uint64
	for _, info := range infos {
		if info.State == driver.StateRunning {
			activeVMs++
			activeRAMMiB += info.MemoryMiB
			totalRSS += info.HostRSSBytes
		}
	}
	m.mu.RLock()
	peak := m.peakActiveVMs
	m.mu.RUnlock()
	if activeVMs > peak {
		peak = activeVMs
	}
	return PoolStats{
		Driver:             m.drv.Name(),
		MaxActiveVMs:       m.cfg.MaxActiveVMs,
		MaxActiveRAMMiB:    m.cfg.MaxActiveRAMMiB,
		ActiveVMs:          activeVMs,
		PeakActiveVMs:      peak,
		ActiveRAMMiB:       activeRAMMiB,
		TotalHostRSSBytes:  totalRSS,
		SandboxesTotal:     len(infos),
		EvictionsTotal:     m.evictionsTotal.Load(),
		WakesTotal:         m.wakesTotal.Load(),
		SingleflightShared: m.singleflightShared.Load(),
	}
}

func (m *Manager) CallAgent(ctx context.Context, sandboxID, method string, params any, out any) error {
	if _, err := m.EnsureRunning(ctx, sandboxID); err != nil {
		return err
	}
	conn, err := m.drv.DialControl(ctx, sandboxID)
	if err != nil {
		return err
	}
	defer conn.Close()
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	} else {
		_ = conn.SetDeadline(time.Now().Add(60 * time.Second))
	}
	err = pbvsock.CallConn(conn, method, params, out)
	m.touch(sandboxID)
	return err
}

func (m *Manager) AcquireLease(sandboxID, owner string, ttl time.Duration) (*Lease, error) {
	if ttl <= 0 {
		ttl = 60 * time.Second
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, ok := m.records[sandboxID]
	if !ok {
		return nil, fmt.Errorf("sandbox %q not found", sandboxID)
	}
	buf := make([]byte, 8)
	_, _ = rand.Read(buf)
	l := &Lease{
		LeaseID:   "lease_" + hex.EncodeToString(buf),
		SandboxID: sandboxID,
		Owner:     owner,
		ExpiresAt: time.Now().UTC().Add(ttl),
	}
	rec.leases[l.LeaseID] = l
	rec.lastActiveAt = time.Now().UTC()
	return l, nil
}

func (m *Manager) HeartbeatLease(sandboxID, leaseID string, ttl time.Duration) (*Lease, error) {
	if ttl <= 0 {
		ttl = 60 * time.Second
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, ok := m.records[sandboxID]
	if !ok {
		return nil, fmt.Errorf("sandbox %q not found", sandboxID)
	}
	l, ok := rec.leases[leaseID]
	if !ok {
		return nil, fmt.Errorf("lease %q not found", leaseID)
	}
	l.ExpiresAt = time.Now().UTC().Add(ttl)
	rec.lastActiveAt = time.Now().UTC()
	cp := *l
	return &cp, nil
}

func (m *Manager) ReleaseLease(sandboxID, leaseID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, ok := m.records[sandboxID]
	if !ok {
		return fmt.Errorf("sandbox %q not found", sandboxID)
	}
	delete(rec.leases, leaseID)
	return nil
}

func (m *Manager) SetBalloon(ctx context.Context, sandboxID string, targetMiB uint64) error {
	return m.drv.SetBalloonTargetMiB(ctx, sandboxID, targetMiB)
}

func (m *Manager) CloneDisk(ctx context.Context, goldenPath, dstPath string) (time.Duration, error) {
	if goldenPath == "" && m.cfg.GoldenDir != "" {
		goldenPath = filepath.Join(m.cfg.GoldenDir, "rootfs.raw")
	}
	return m.drv.CloneDisk(ctx, goldenPath, dstPath)
}

func (m *Manager) StartBrowserCell(ctx context.Context, sandboxID string, restart bool) (*BrowserCellEndpoint, error) {
	method := "startBrowserCell"
	if restart {
		method = "restartBrowserCell"
	}
	var res pbvsock.BrowserCellResult
	if err := m.CallAgent(ctx, sandboxID, method, nil, &res); err != nil {
		return nil, err
	}
	cdpAddr, vncAddr, err := m.ensureBrowserBridges(sandboxID)
	if err != nil {
		return nil, err
	}
	return &BrowserCellEndpoint{
		OK:            res.OK,
		CDPReady:      res.CDPReady,
		VNCReady:      res.VNCReady,
		SandboxMode:   res.SandboxMode,
		ChromiumPID:   res.ChromiumPID,
		CDPBridgeAddr: cdpAddr,
		VNCBridgeAddr: vncAddr,
		Message:       res.Message,
	}, nil
}

func (m *Manager) ensureBrowserBridges(sandboxID string) (string, string, error) {
	m.mu.Lock()
	rec, ok := m.records[sandboxID]
	if !ok {
		m.mu.Unlock()
		return "", "", fmt.Errorf("sandbox %q not found", sandboxID)
	}
	if rec.cdpLn != nil && rec.vncLn != nil {
		cdpAddr, vncAddr := rec.cdpBridgeAddr, rec.vncBridgeAddr
		m.mu.Unlock()
		return cdpAddr, vncAddr, nil
	}
	cdpLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		m.mu.Unlock()
		return "", "", err
	}
	vncLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		_ = cdpLn.Close()
		m.mu.Unlock()
		return "", "", err
	}
	rec.cdpLn = cdpLn
	rec.vncLn = vncLn
	rec.cdpBridgeAddr = cdpLn.Addr().String()
	rec.vncBridgeAddr = vncLn.Addr().String()
	cdpAddr, vncAddr := rec.cdpBridgeAddr, rec.vncBridgeAddr
	m.mu.Unlock()

	go m.servePortBridge(cdpLn, sandboxID, pbvsock.BrowserCDPPort)
	go m.servePortBridge(vncLn, sandboxID, pbvsock.BrowserVNCPort)
	return cdpAddr, vncAddr, nil
}

func (m *Manager) servePortBridge(ln net.Listener, sandboxID string, port uint32) {
	for {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		go func(client net.Conn) {
			defer client.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			vsConn, err := m.drv.DialPort(ctx, sandboxID, port)
			if err != nil {
				return
			}
			defer vsConn.Close()
			var wg sync.WaitGroup
			wg.Add(2)
			go func() {
				defer wg.Done()
				_, _ = io.Copy(vsConn, client)
				if cw, ok := vsConn.(interface{ CloseWrite() error }); ok {
					_ = cw.CloseWrite()
				}
			}()
			go func() {
				defer wg.Done()
				_, _ = io.Copy(client, vsConn)
				if cw, ok := client.(interface{ CloseWrite() error }); ok {
					_ = cw.CloseWrite()
				}
			}()
			wg.Wait()
		}(c)
	}
}

func (m *Manager) ShutdownAll(ctx context.Context) {
	m.mu.RLock()
	ids := make([]string, 0, len(m.records))
	for id := range m.records {
		ids = append(ids, id)
	}
	m.mu.RUnlock()
	for _, id := range ids {
		_ = m.drv.Stop(ctx, id)
	}
}

func (m *Manager) touch(sandboxID string) {
	m.mu.Lock()
	if rec, ok := m.records[sandboxID]; ok {
		rec.lastActiveAt = time.Now().UTC()
	}
	m.mu.Unlock()
}

func (m *Manager) updatePeakLocked() {
	active := 0
	for _, rec := range m.records {
		if rec.info.State == driver.StateRunning {
			active++
		}
	}
	if active > m.peakActiveVMs {
		m.peakActiveVMs = active
	}
}
