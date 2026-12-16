package work_test

import (
	"context"
	"errors"
	"sync"
	"testing"

	"github.com/enterprise-pa/pa-core-poc/internal/access"
	"github.com/enterprise-pa/pa-core-poc/internal/adapters/local"
	"github.com/enterprise-pa/pa-core-poc/internal/dispatch"
	"github.com/enterprise-pa/pa-core-poc/internal/run"
	"github.com/enterprise-pa/pa-core-poc/internal/work"
	"github.com/enterprise-pa/pa-core-poc/internal/workflow"
)

type guest struct{ stale bool }

func (v guest) Execute(_ context.Context, r run.Request) (run.Receipt, error) {
	receipt := run.Receipt{Version: 1, Run: r.Run, Attempt: r.Attempt, Status: "answered", Output: "candidate", Steps: 2, ToolsUsed: []string{"workspace_status"}}
	if v.stale {
		receipt.Attempt = "previous"
	}
	return receipt, nil
}

type directory struct {
	local.Directory
	revoked string
}

func (d *directory) Authorize(ctx context.Context, a access.Actor, b access.Binding, action access.Action) error {
	if a.User == d.revoked {
		return access.ErrDenied
	}
	return d.Directory.Authorize(ctx, a, b, action)
}

type signals struct {
	workflow.Engine
	first string
	fail  bool
}

func (q *signals) Signal(_ context.Context, e workflow.Event) error {
	if q.first == "" {
		q.first = e.ID
	}
	if q.fail {
		return context.DeadlineExceeded
	}
	return nil
}

func TestRoleHandoverAndDelivery(t *testing.T) {
	ctx := t.Context()
	store, d := new(local.Store), new(directory)
	s := work.Service{Store: store, Directory: d, Policy: local.DemoPolicy(),
		Executor: dispatch.Service{Transport: guest{}, Directory: d, Workers: d}}
	alice := access.Actor{Tenant: "demo", User: "alice"}
	bob := access.Actor{Tenant: "demo", User: "bob"}
	chen := access.Actor{Tenant: "demo", User: "chen"}
	item, err := s.Create(ctx, alice, "project", "private prompt text")
	if err != nil {
		t.Fatal(err)
	}
	item, err = s.Execute(ctx, alice, "project", item.ID, item.Revision)
	if err != nil {
		t.Fatal(err)
	}
	approve := func(a access.Actor) error {
		_, err := s.Approve(ctx, a, "project", item.ID, item.Revision, item.Artifact)
		return err
	}
	d.revoked = "bob"
	if !errors.Is(approve(bob), access.ErrDenied) {
		t.Fatal("revoked approver accepted")
	}
	d.revoked = ""
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, a := range []access.Actor{bob, chen} {
		wg.Go(func() { results <- approve(a) })
	}
	wg.Wait()
	a, b := <-results, <-results
	if a != nil {
		a, b = b, a
	}
	if a != nil || !errors.Is(b, work.ErrConflict) {
		t.Fatalf("want one decision: %v, %v", a, b)
	}
	final, err := store.Get(ctx, item.Key)
	if err != nil || final.State != "approved" || final.ApprovedBy == "" {
		t.Fatal("decision or signer missing")
	}
	sink := &signals{fail: true}
	if !errors.Is(workflow.Deliver(ctx, store, sink), context.DeadlineExceeded) {
		t.Fatal("expected failed delivery")
	}
	pending, _ := store.Pending(ctx)
	if len(pending) != 4 || pending[0].ID != sink.first {
		t.Fatal("lost event after timeout")
	}
	sink.fail = false
	if err := workflow.Deliver(ctx, store, sink); err != nil {
		t.Fatal(err)
	}
	if pending, _ = store.Pending(ctx); len(pending) != 0 {
		t.Fatal("confirmed events should be removed")
	}
}

func TestDelayedReceiptCannotAdvance(t *testing.T) {
	ctx := t.Context()
	store, d := new(local.Store), local.Directory{}
	s := work.Service{Store: store, Directory: d, Policy: local.DemoPolicy(),
		Executor: dispatch.Service{Transport: guest{stale: true}, Directory: d, Workers: d}}
	alice := access.Actor{Tenant: "demo", User: "alice"}
	item, err := s.Create(ctx, alice, "project", "task")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Execute(ctx, alice, "project", item.ID, item.Revision); err == nil {
		t.Fatal("accepted stale receipt")
	}
	got, err := store.Get(ctx, item.Key)
	if err != nil || got.State != "needs_review" || got.Artifact != "" {
		t.Fatal("stale receipt published")
	}
	if _, err = s.Execute(ctx, alice, "project", item.ID, got.Revision); !errors.Is(err, work.ErrConflict) {
		t.Fatal("replayed ambiguous operation")
	}
}
