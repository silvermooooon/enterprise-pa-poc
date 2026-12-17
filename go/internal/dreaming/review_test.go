package dreaming_test

import (
	"testing"
	"time"

	"github.com/enterprise-pa/pa-core-poc/internal/dreaming"
	"github.com/enterprise-pa/pa-core-poc/internal/suggestion"
)

func TestPersonalWorkAcrossFollowups(t *testing.T) {
	p := dreaming.Partition{Tenant: "corp", Owner: "a"}
	now := time.Date(2026, 12, 17, 10, 0, 0, 0, time.UTC)
	request := func(id, work, feature string) dreaming.Source {
		return dreaming.Source{Partition: p, ID: id, Revision: 1, Allowed: true, Kind: dreaming.Request, WorkID: work, Feature: feature}
	}
	accepted := func(id, work, week string) dreaming.Outcome {
		return dreaming.Outcome{Partition: p, OriginRequest: id, WorkID: work, Kind: "report", Target: "operations", Occurrence: week,
			UserInitiated: true, Accepted: true, Retainable: true, FirstAcceptedAt: now, EvidenceRef: "artifact-" + work}
	}
	series := suggestion.Series{Tenant: "corp", Owner: "a", Kind: "report", Target: "operations"}
	turns := []dreaming.Source{
		request("1", "first", "report"), request("1", "first", "report"),
		request("2", "first", "progress"), request("3", "first", "revise"),
		request("4", "second", "report"), request("5", "third", "report"), request("6", "", "question"),
		request("7", "redo", "report"),
	}
	results := []dreaming.Outcome{accepted("1", "first", "w1"), accepted("4", "second", "w2"), accepted("7", "redo", "w2")}
	third := accepted("5", "third", "w3")
	check := func(snapshot []dreaming.Outcome, expected int, invite bool) {
		t.Helper()
		review, err := dreaming.PreparePersonal(p, turns, snapshot)
		if err != nil {
			t.Fatal(err)
		}
		if len(review.RequestsByWork["first"]) != 3 || review.FeatureUses["progress"] != 1 || len(review.Unlinked) != 1 {
			t.Fatalf("lost or duplicated context: %+v", review)
		}
		if (review.AcceptedByWork["third"].EvidenceRef != "") != invite {
			t.Fatal("wrong evidence for third report")
		}
		got := suggestion.Evaluate(now, series, suggestion.History{}, review.Completions)
		if got.Invite != invite || got.Count != expected {
			t.Fatal(got)
		}
	}
	for _, change := range []func(*dreaming.Outcome){
		func(r *dreaming.Outcome) { r.Accepted = false },
		func(r *dreaming.Outcome) { r.UserInitiated = false },
		func(r *dreaming.Outcome) { r.OriginRequest = "2" },
		func(r *dreaming.Outcome) { r.EvidenceRef = "" },
		func(r *dreaming.Outcome) { r.Retainable = false },
		func(r *dreaming.Outcome) { r.Occurrence = "" },
	} {
		incomplete := third
		change(&incomplete)
		check(append(results, incomplete), 2, false)
	}
	results = append(results, third)
	check(results, 3, true)
	revoked := request("5", "third", "report")
	revoked.Revision, revoked.Allowed = 2, false
	turns = append([]dreaming.Source{revoked}, turns...)
	check(results, 2, false)
}

func TestRoomEvidenceFollowsTheProject(t *testing.T) {
	p := dreaming.Partition{Tenant: "corp", Room: "billing", Audience: "team"}
	policy := dreaming.RoomPolicy{Partition: p, Version: "v1", ReviewRole: "lead", Enabled: true}
	message := dreaming.Source{Partition: p, Kind: dreaming.Discussion, ID: "m1", Revision: 1, Allowed: true}
	decision := dreaming.Source{Partition: p, Kind: dreaming.Decision, ID: "d1", Revision: 1, Allowed: true}
	withdrawn := decision
	withdrawn.Revision, withdrawn.Allowed = 2, false
	artifact := dreaming.Source{Partition: p, Kind: dreaming.Artifact, ID: "v3", Revision: 1, Allowed: true}
	input := []dreaming.Source{message, message, withdrawn, decision, artifact}
	review, err := dreaming.PrepareRoom(policy, input)
	if err != nil || len(review.Discussions) != 1 || len(review.Evidence) != 1 || review.Evidence[0] != artifact || review.Policy.ReviewRole != "lead" {
		t.Fatalf("unexpected room review: %+v %v", review, err)
	}
	policy.Enabled = false
	review, err = dreaming.PrepareRoom(policy, input)
	if err != nil || len(review.Evidence)+len(review.Discussions) != 0 {
		t.Fatal(review, err)
	}
}

func TestPartitionMismatchRejectsBatch(t *testing.T) {
	p := dreaming.Partition{Tenant: "corp", Owner: "a"}
	room := dreaming.Partition{Tenant: "corp", Room: "billing", Audience: "team"}
	policy := dreaming.RoomPolicy{Partition: room, Version: "v1", ReviewRole: "lead", Enabled: true}
	for _, other := range []dreaming.Partition{p, {Tenant: "corp", Room: "billing", Audience: "finance"},
		{Tenant: "corp", Room: "other", Audience: "team"}, {Tenant: "foreign", Room: "billing", Audience: "team"}} {
		src := dreaming.Source{Partition: other, Kind: dreaming.Decision, ID: "source", Revision: 1, Allowed: true}
		if _, err := dreaming.PrepareRoom(policy, []dreaming.Source{src}); err == nil {
			t.Fatal(other)
		}
	}
	if _, err := dreaming.PreparePersonal(p, nil, []dreaming.Outcome{{Partition: room}}); err == nil {
		t.Fatal("room outcome passed as personal")
	}
	if _, err := dreaming.PreparePersonal(room, nil, nil); err == nil {
		t.Fatal("room treated as owner")
	}
}

func TestCurrentSourceOrderAndConflicts(t *testing.T) {
	p := dreaming.Partition{Tenant: "corp", Owner: "a"}
	start := dreaming.Source{Partition: p, Kind: dreaming.Request, ID: "z", Revision: 1, Position: 1, Allowed: true, WorkID: "weekly"}
	follow := start
	follow.ID, follow.Position = "a", 2
	got, err := dreaming.PreparePersonal(p, []dreaming.Source{follow, start}, nil)
	if err != nil || got.RequestsByWork["weekly"][0] != start {
		t.Fatal("request order must follow the source, not identifiers")
	}
	conflict := start
	conflict.Allowed = false
	if _, err := dreaming.PreparePersonal(p, []dreaming.Source{start, conflict}, nil); err == nil {
		t.Fatal("conflicting revision accepted")
	}
	result := dreaming.Outcome{Partition: p, WorkID: "weekly"}
	if _, err := dreaming.PreparePersonal(p, nil, []dreaming.Outcome{result, result}); err == nil {
		t.Fatal("ambiguous task snapshot")
	}
}
