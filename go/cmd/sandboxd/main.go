package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"
)

func main() {
	// Internal per-VM worker mode (darwin Apple Virtualization.framework)
	vzWorker := flag.Bool("vz-worker", false, "internal per-VM Apple VZ worker mode")
	specPath := flag.String("spec", "", "sandbox spec json path")
	diskPath := flag.String("disk", "", "disk image path")
	sockPath := flag.String("sock", "", "worker unix socket path")
	restorePath := flag.String("restore", "", "vzvmsave restore file path")

	// Day-0 standalone smoke gate
	day0Smoke := flag.Bool("day0-smoke", false, "run Day-0 real microVM suspend/resume smoke test")

	// Daemon flags
	listen := flag.String("listen", "127.0.0.1:18080", "HTTP API listen address")
	udsPath := flag.String("uds", "", "optional Unix domain socket path for sandboxd HTTP API")
	goldenDir := flag.String("golden-dir", "data/images/golden", "golden image directory")
	workDir := flag.String("work-dir", "data/sandboxes", "per-sandbox working directory")
	sentinelSock := flag.String("sentinel-sock", "", "sentinel-proxy tunnel UDS path")
	sentinelSecret := flag.String("sentinel-secret", "pa-sentinel-tunnel-secret", "shared secret for sentinel-proxy tunnel auth")
	maxActiveVMs := flag.Int("max-active-vms", envInt("MAX_ACTIVE_VMS", 4), "maximum concurrently running VMs before LRU suspend")
	maxActiveRAMMiB := flag.Uint64("max-active-ram-mib", envUint64("MAX_ACTIVE_RAM_MIB", 4096), "maximum active VM memory cap (MiB)")
	defaultMemMiB := flag.Uint64("default-mem-mib", 512, "default per-VM memory (MiB)")
	defaultVCPUs := flag.Uint("default-vcpus", 2, "default per-VM vCPUs")
	flag.Parse()

	if *vzWorker {
		if err := runVZWorkerMode(*specPath, *diskPath, *sockPath, *restorePath); err != nil {
			log.Fatalf("vz-worker fatal: %v", err)
		}
		return
	}
	if *day0Smoke {
		if err := runDay0Smoke(*goldenDir, *workDir); err != nil {
			fmt.Fprintf(os.Stderr, "DAY0 SMOKE FAILED: %v\n", err)
			os.Exit(1)
		}
		return
	}

	log.SetPrefix("[sandboxd] ")
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)

	drv, err := createPlatformDriver()
	if err != nil {
		log.Fatalf("init driver: %v", err)
	}

	mgr := NewManager(drv, ManagerConfig{
		MaxActiveVMs:     *maxActiveVMs,
		MaxActiveRAMMiB:  *maxActiveRAMMiB,
		GoldenDir:        *goldenDir,
		WorkDir:          *workDir,
		SentinelSock:     *sentinelSock,
		SentinelSecret:   *sentinelSecret,
		DefaultVCPUs:     *defaultVCPUs,
		DefaultMemoryMiB: *defaultMemMiB,
	})

	handler := buildHTTPHandler(mgr)
	httpSrv := &http.Server{Addr: *listen, Handler: handler}

	var udsSrv *http.Server
	if *udsPath != "" {
		_ = os.Remove(*udsPath)
		ln, err := net.Listen("unix", *udsPath)
		if err != nil {
			log.Fatalf("listen uds %s: %v", *udsPath, err)
		}
		udsSrv = &http.Server{Handler: handler}
		go func() {
			log.Printf("UDS API listening on %s", *udsPath)
			_ = udsSrv.Serve(ln)
		}()
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigCh
		log.Printf("shutting down sandboxd...")
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(ctx)
		if udsSrv != nil {
			_ = udsSrv.Shutdown(ctx)
		}
		mgr.ShutdownAll(ctx)
		if *udsPath != "" {
			_ = os.Remove(*udsPath)
		}
		os.Exit(0)
	}()

	log.Printf("listening on http://%s (driver=%s max_active_vms=%d max_active_ram_mib=%d)",
		*listen, drv.Name(), *maxActiveVMs, *maxActiveRAMMiB)
	if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("http server error: %v", err)
	}
}

func envInt(key string, fallback int) int {
	if v := os.Getenv(key); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return fallback
}

func envUint64(key string, fallback uint64) uint64 {
	if v := os.Getenv(key); v != "" {
		if n, err := strconv.ParseUint(v, 10, 64); err == nil {
			return n
		}
	}
	return fallback
}
