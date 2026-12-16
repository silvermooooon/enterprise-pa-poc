// Package work owns business transitions. Only a versioned decision can approve an artifact.
package work

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"

	"github.com/enterprise-pa/pa-core-poc/internal/access"
	"github.com/enterprise-pa/pa-core-poc/internal/run"
	"github.com/enterprise-pa/pa-core-poc/internal/workflow"
)

var ErrConflict = errors.New("stale revision or invalid transition")
var ErrMissing = errors.New("unknown item")

type Policy struct {
	Version       string `json:"version"`
	Lead          string `json:"lead"`
	Developer     string `json:"developer"`
	Approver      string `json:"approver"`
	Worker        string `json:"worker"`
	WorkerVersion string `json:"worker_version"`
}

type Key struct{ Tenant, Room, ID string }
type Item struct {
	Key        Key    `json:"-"`
	ID         string `json:"id"`
	Goal       string `json:"-"`
	Policy     Policy `json:"policy"`
	Revision   int    `json:"revision"`
	State      string `json:"state"`
	Run        string `json:"run,omitempty"`
	Attempt    string `json:"attempt,omitempty"`
	Artifact   string `json:"artifact,omitempty"`
	Candidate  string `json:"candidate,omitempty"`
	ApprovedBy string `json:"approved_by,omitempty"`
}

// Commit must compare the expected revision, append the actor's audit record
// and enqueue the event atomically. Revision zero is a create-only operation.
type Store interface {
	Get(context.Context, Key) (Item, error)
	Commit(context.Context, int, Item, access.Actor, workflow.Event) error
}
type Executor interface {
	Delegate(context.Context, access.Actor, access.Binding, string, run.Task) (run.Receipt, error)
}
type Service struct {
	Store     Store
	Directory access.Directory
	Executor  Executor
	Policy    Policy
}

func (s Service) save(ctx context.Context, actor access.Actor, item Item, state string) (Item, error) {
	previous := item.Revision
	item.Revision++
	item.State = state
	e := workflow.Event{ID: rand.Text(), Tenant: item.Key.Tenant, Room: item.Key.Room, Item: item.ID, Policy: item.Policy.Version, Revision: item.Revision, State: state}
	if err := s.Store.Commit(ctx, previous, item, actor, e); err != nil {
		return Item{}, err
	}
	return item, nil
}

func (s Service) Create(ctx context.Context, actor access.Actor, room, goal string) (Item, error) {
	if room == "" || strings.TrimSpace(goal) == "" || len(goal) > 8192 {
		return Item{}, access.ErrInvalid
	}
	if err := s.Directory.Authorize(ctx, actor, access.Binding{Room: room, Role: s.Policy.Lead}, access.Create); err != nil {
		return Item{}, err
	}
	id := rand.Text()
	item := Item{Key: Key{actor.Tenant, room, id}, ID: id, Policy: s.Policy, Goal: goal}
	return s.save(ctx, actor, item, "ready")
}

func (s Service) Get(ctx context.Context, actor access.Actor, b access.Binding, id string) (Item, error) {
	if b.Room == "" || b.Role == "" {
		return Item{}, access.ErrDenied
	}
	if err := s.Directory.Authorize(ctx, actor, b, access.ReadItem); err != nil {
		return Item{}, err
	}
	return s.Store.Get(ctx, Key{actor.Tenant, b.Room, id})
}

func (s Service) Execute(ctx context.Context, actor access.Actor, room, id string, revision int) (Item, error) {
	item, err := s.Store.Get(ctx, Key{actor.Tenant, room, id})
	if err != nil {
		return Item{}, err
	}
	b := access.Binding{Room: room, Role: item.Policy.Developer}
	if err = s.Directory.Authorize(ctx, actor, b, access.Delegate); err != nil {
		return Item{}, err
	}
	if item.State != "ready" || item.Revision != revision {
		return Item{}, ErrConflict
	}
	item.Run, item.Attempt = rand.Text(), rand.Text()
	item, err = s.save(ctx, actor, item, "running")
	if err != nil {
		return Item{}, err
	}
	task := run.Task{Item: id, Revision: item.Revision, Worker: item.Policy.Worker, Version: item.Policy.WorkerVersion, Run: item.Run, Attempt: item.Attempt}
	receipt, err := s.Executor.Delegate(ctx, actor, b, item.Goal, task)
	if err != nil || receipt.Status != "answered" || receipt.Attempt != item.Attempt || receipt.Run != item.Run {
		// Ambiguous transport failure cannot authorize a second execution.
		if _, saveErr := s.save(context.WithoutCancel(ctx), actor, item, "needs_review"); saveErr != nil {
			return Item{}, saveErr
		}
		if err != nil {
			return Item{}, err
		}
		return Item{}, ErrConflict
	}
	// Local demo artifact is the exact text returned by the worker, not a code delivery.
	item.Candidate = receipt.Output
	item.Artifact = fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(item.Candidate)))
	return s.save(ctx, actor, item, "awaiting_approval")
}

func (s Service) Approve(ctx context.Context, actor access.Actor, room, id string, revision int, artifact string) (Item, error) {
	item, err := s.Store.Get(ctx, Key{actor.Tenant, room, id})
	if err != nil {
		return Item{}, err
	}
	if err = s.Directory.Authorize(ctx, actor, access.Binding{Room: room, Role: item.Policy.Approver}, access.Approve); err != nil {
		return Item{}, err
	}
	if item.State != "awaiting_approval" || item.Revision != revision || item.Artifact != artifact {
		return Item{}, ErrConflict
	}
	item.ApprovedBy = actor.User
	return s.save(ctx, actor, item, "approved")
}
