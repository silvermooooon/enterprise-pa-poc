// Package worker owns published, versioned Room capabilities. Definitions contain no credentials.
package worker

import (
	"context"

	"github.com/enterprise-pa/pa-core-poc/internal/access"
)

type Definition struct {
	Name         string `json:"name"`
	Version      string `json:"version"`
	Instructions string `json:"instructions"`
	Baseline     string `json:"baseline"`
}

type Grant struct {
	Definition Definition
	Tools      []string
}

// Resolve intersects the definition's requirements with the actor's current tool permissions.
type Catalog interface {
	Resolve(ctx context.Context, actor access.Actor, binding access.Binding, name, version string) (Grant, error)
}
