// Package workflow is the durable orchestration boundary. Keep prompts, credentials,
// model histories and artifact contents out of Temporal inputs.
package workflow

import (
	"context"
	"time"
)

type Event struct {
	ID, Tenant, Room, Item, Policy, State string
	Revision                              int
}

type Schedule struct {
	ID, Tenant, Owner, InputRef, TimeZone, CatchUp string
	Due                                            time.Time
}

// Engine is implemented by the enterprise Temporal client. Signal must be
// idempotent on event ID. A successful signal does not imply task completion.
type Engine interface {
	Signal(context.Context, Event) error
	Schedule(context.Context, Schedule) error
	CancelSchedule(ctx context.Context, tenant, id string) error
}

type Outbox interface {
	Pending(context.Context) ([]Event, error)
	Delivered(ctx context.Context, eventID string) error
}

// Deliver leaves failed or ambiguous sends pending for the next delivery attempt.
func Deliver(ctx context.Context, queue Outbox, engine Engine) error {
	events, err := queue.Pending(ctx)
	if err != nil {
		return err
	}
	for _, e := range events {
		if err = engine.Signal(ctx, e); err != nil {
			return err
		}
		if err = queue.Delivered(ctx, e.ID); err != nil {
			return err
		}
	}
	return nil
}
