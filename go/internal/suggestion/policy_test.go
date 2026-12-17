package suggestion

import (
	"testing"
	"time"
)

func TestOnlyDistinctEligiblePersonalTasksCount(t *testing.T) {
	now := time.Date(2026, 12, 17, 10, 0, 0, 0, time.UTC)
	key := Series{Tenant: "org", Owner: "alice", Kind: "report", Target: "weekly"}
	makeTask := func(id string) Completion {
		return Completion{Series: key, Occurrence: id, CompletedAt: now, Personal: true,
			UserInitiated: true, Accepted: true, Retainable: true}
	}
	tasks := []Completion{makeTask("w1"), makeTask("w2"), makeTask("w1"), makeTask("")}
	for id, change := range map[string]func(*Completion){
		"room":        func(c *Completion) { c.Personal = false },
		"automatic":   func(c *Completion) { c.UserInitiated = false },
		"failed":      func(c *Completion) { c.Accepted = false },
		"private":     func(c *Completion) { c.Retainable = false },
		"foreign":     func(c *Completion) { c.Series.Tenant = "other" },
		"someone":     func(c *Completion) { c.Series.Owner = "bob" },
		"otherReport": func(c *Completion) { c.Series.Target = "sales" },
		"old":         func(c *Completion) { c.CompletedAt = now.AddDate(0, 0, -91) },
		"future":      func(c *Completion) { c.CompletedAt = now.Add(time.Second) },
	} {
		c := makeTask(id)
		change(&c)
		tasks = append(tasks, c)
	}
	if got := Evaluate(now, key, History{}, tasks); got.Invite || got.Count != 2 {
		t.Fatal(got)
	}
	tasks = append(tasks, makeTask("w3"))
	if got := Evaluate(now, key, History{}, tasks); !got.Invite || got.Count != 3 {
		t.Fatal(got)
	}
	key.Target = ""
	if Evaluate(now, key, History{}, tasks).Invite {
		t.Fatal("ambiguous series")
	}
}

func TestFatigueAndReconsideration(t *testing.T) {
	now := time.Date(2026, 12, 17, 10, 0, 0, 0, time.UTC)
	key := Series{Tenant: "org", Owner: "alice", Kind: "report", Target: "weekly"}
	task := func(id string, days int) Completion {
		return Completion{Series: key, Occurrence: id, CompletedAt: now.AddDate(0, 0, -days),
			Personal: true, UserInitiated: true, Accepted: true, Retainable: true}
	}
	tasks := []Completion{task("a", 45), task("b", 40), task("c", 38), task("d", 1), task("a", 0)}
	for _, history := range []History{
		{Muted: true}, {HasWorkflow: true}, {AnyOpen: true}, {LastInviteAt: now.AddDate(0, 0, -6)},
		{DeclinedAt: now.AddDate(0, 0, -31)},
	} {
		if got := Evaluate(now, key, history, tasks); got.Invite {
			t.Fatal(history, got)
		}
	}
	tasks = append(tasks, task("e", 0))
	if Evaluate(now, key, History{DeclinedAt: now.AddDate(0, 0, -29)}, tasks).Invite {
		t.Fatal("decline still recent")
	}
	got := Evaluate(now, key, History{DeclinedAt: now.AddDate(0, 0, -30), LastInviteAt: now.AddDate(0, 0, -7)}, tasks)
	if !got.Invite || got.Count != 5 {
		t.Fatal(got)
	}
}
