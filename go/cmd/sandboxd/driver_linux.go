//go:build linux

package main

import (
	"errors"
	"os"

	"github.com/enterprise-pa/pa-core-poc/pkg/driver"
)

func createPlatformDriver() (driver.SandboxDriver, error) {
	cfg := driver.FirecrackerConfig{
		FirecrackerBin: os.Getenv("FIRECRACKER_BIN"),
		UseUFFD:        os.Getenv("FIRECRACKER_USE_UFFD") == "true",
		DMThinPool:     os.Getenv("FIRECRACKER_DM_THIN_POOL"),
		CgroupRoot:     os.Getenv("FIRECRACKER_CGROUP_ROOT"),
	}
	if bucket := os.Getenv("AWS_SNAPSHOT_S3_BUCKET"); bucket != "" {
		cfg.ColdStore = &driver.S3ColdSnapshotStore{
			Bucket:   bucket,
			Prefix:   os.Getenv("AWS_SNAPSHOT_S3_PREFIX"),
			Region:   os.Getenv("AWS_REGION"),
			KMSKeyID: os.Getenv("AWS_SNAPSHOT_KMS_KEY_ID"),
		}
	}
	return driver.NewFirecrackerDriver(cfg), nil
}

func runVZWorkerMode(_, _, _, _ string) error {
	return errors.New("--vz-worker is only supported on darwin")
}

func runDay0Smoke(_, _ string) error {
	return errors.New("--day0-smoke is only supported on darwin")
}
