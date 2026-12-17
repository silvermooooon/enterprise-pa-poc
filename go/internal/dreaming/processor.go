package dreaming

import (
	"context"
	"errors"
	"slices"
)

// Input names one versioned stream. A processor upgrade or a backfill writes
// to a different checkpoint and output namespace from the live consumer.
type Stage struct {
	Name, Version, Input string
}

type Cursor struct {
	Partition Partition
	Stage     Stage
	After     uint64
	ReplayID  string
	Through   uint64 // Fixed inclusive upper bound for a historical run only.
}

// Change is an authorized reference, not a transcript. The reader substitutes
// empty references for positions that must be skipped without revealing data.
type Change struct {
	Partition Partition
	Input     string
	Position  uint64
	Ref       string
}

type Processor[T any] struct {
	Stage   Stage
	Analyze func(context.Context, Partition, []Change) (T, error)
}

// Pending is a proposal. The store must commit output and cursor together
// only if the old cursor and permissions are still current.
type Pending[T any] struct {
	Before, Next Cursor
	Output       T
	Analyzed     bool // False for a page containing only authorized skips.
}

func (p Processor[T]) Prepare(ctx context.Context, cursor Cursor, page []Change) (Pending[T], error) {
	var empty Pending[T]
	if !cursor.Partition.Valid() || cursor.Stage != p.Stage || p.Stage.Name == "" ||
		p.Stage.Version == "" || p.Stage.Input == "" || p.Analyze == nil || len(page) == 0 ||
		(cursor.ReplayID == "") != (cursor.Through == 0) {
		return empty, errors.New("invalid processor or cursor")
	}
	next := cursor
	for _, c := range page {
		if c.Partition != cursor.Partition || c.Input != p.Stage.Input || c.Position == 0 || c.Position != next.After+1 ||
			(cursor.Through != 0 && c.Position > cursor.Through) {
			return empty, errors.New("change outside processor window")
		}
		next.After = c.Position
	}
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	changes := slices.DeleteFunc(slices.Clone(page), func(c Change) bool { return c.Ref == "" })
	pending := Pending[T]{Before: cursor, Next: next}
	if len(changes) > 0 {
		result, err := p.Analyze(ctx, cursor.Partition, changes)
		if err != nil {
			return empty, err
		}
		pending.Output, pending.Analyzed = result, true
	}
	return pending, nil
}
