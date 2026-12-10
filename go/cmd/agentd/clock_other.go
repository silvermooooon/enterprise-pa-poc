//go:build !linux

package main

import (
	"fmt"
	"runtime"
	"syscall"
	"time"
)

func setSystemClock(sec, nsec int64) error {
	return fmt.Errorf("setSystemClock is only supported on linux (got %d.%d)", sec, nsec)
}

func agentSysProcAttr(detach bool) *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		Setsid: detach,
	}
}

func chownAgentFile(_ string) {}

func chownBrowserSocket(_ string) {}

func reapZombies() {}

func getKernelRelease() string {
	return runtime.GOOS + "-" + runtime.GOARCH
}

func getUptimeSec() float64 {
	return 0
}

func nowUnixMs() int64 {
	return time.Now().UnixMilli()
}
