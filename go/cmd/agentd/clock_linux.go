//go:build linux

package main

import (
	"fmt"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

func setSystemClock(sec, nsec int64) error {
	ts := unix.Timespec{Sec: sec, Nsec: nsec}
	if err := unix.ClockSettime(unix.CLOCK_REALTIME, &ts); err == nil {
		return nil
	}
	tv := syscall.Timeval{Sec: sec, Usec: nsec / 1000}
	if err := syscall.Settimeofday(&tv); err != nil {
		return fmt.Errorf("settimeofday failed: %w", err)
	}
	return nil
}

func detachSysProcAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		Setsid: true,
	}
}

func reapZombies() {
	for {
		var ws syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &ws, syscall.WNOHANG, nil)
		if pid <= 0 || err != nil {
			return
		}
	}
}

func getKernelRelease() string {
	var u unix.Utsname
	if err := unix.Uname(&u); err != nil {
		return "linux"
	}
	return unix.ByteSliceToString(u.Release[:])
}

func getUptimeSec() float64 {
	var si unix.Sysinfo_t
	if err := unix.Sysinfo(&si); err != nil {
		return 0
	}
	return float64(si.Uptime)
}

func nowUnixMs() int64 {
	return time.Now().UnixMilli()
}
