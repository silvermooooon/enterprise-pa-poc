// Package dreaming prepares bounded, authorized evidence for background analysis.
// Inputs are projections from trusted services, never model or client declarations.
package dreaming

import (
	"errors"
	"sort"
)

// A personal partition has an Owner only. A project partition has a Room and
// an Audience (a specific set of access restrictions), never a personal owner.
type Partition struct {
	Tenant, Owner  string
	Room, Audience string
}

type Kind string

const (
	Request       Kind = "request"
	Discussion    Kind = "discussion"
	Decision      Kind = "decision"
	Artifact      Kind = "artifact"
	Retrospective Kind = "retrospective"
)

// ID is stable across revisions and unique within a partition. A withdrawn
// source must still supersede the old revision even when its body is gone.
type Source struct {
	Partition Partition
	ID        string
	Revision  int
	Position  uint64 // Original event order, independent of edits and delivery order.
	Allowed   bool
	Kind      Kind
	WorkID    string
	Feature   string
}

// current selects revisions from a supplied snapshot, not an arbitrary stream.
// Adapters must include the current revision for every source being reconsidered.
func current(partition Partition, sources []Source) ([]Source, error) {
	latest := make(map[string]Source)
	for _, src := range sources {
		if src.Partition != partition || src.ID == "" || src.Revision < 1 {
			return nil, errors.New("invalid dreaming source")
		}
		old, ok := latest[src.ID]
		if ok && old.Revision == src.Revision && old != src {
			return nil, errors.New("conflicting source revision")
		}
		if !ok || src.Revision > old.Revision {
			latest[src.ID] = src
		}
	}
	var out []Source
	for _, src := range latest {
		if src.Allowed {
			out = append(out, src)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Position != out[j].Position {
			return out[i].Position < out[j].Position
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}
