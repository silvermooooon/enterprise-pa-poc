//go:build darwin

package main

import (
	"github.com/enterprise-pa/pa-core-poc/pkg/driver"
)

func createPlatformDriver() (driver.SandboxDriver, error) {
	return driver.NewAppleVzDriver("")
}
