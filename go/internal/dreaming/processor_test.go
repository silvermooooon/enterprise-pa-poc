package dreaming_test

import (
	"context"
	"errors"
	"testing"

	"github.com/enterprise-pa/pa-core-poc/internal/dreaming"
)

func TestIndependentBackfillAndLiveProcessing(t *testing.T) {
	ctx := context.Background()
	p := dreaming.Partition{Tenant: "org", Owner: "me"}
	live := dreaming.Processor[dreaming.PersonalReview]{
		Stage: dreaming.Stage{Name: "work", Version: "1", Input: "journal@1"},
		Analyze: func(_ context.Context, partition dreaming.Partition, changes []dreaming.Change) (dreaming.PersonalReview, error) {
			var requests []dreaming.Source
			for _, c := range changes {
				requests = append(requests, dreaming.Source{Partition: partition, ID: c.Ref, Kind: dreaming.Request, Revision: 1, Allowed: true})
			}
			return dreaming.PreparePersonal(partition, requests, nil, nil)
		},
	}
	page := []dreaming.Change{{Partition: p, Input: "journal@1", Position: 1, Ref: "turn1"}, {Partition: p, Input: "journal@1", Position: 2}, {Partition: p, Input: "journal@1", Position: 3, Ref: "turn3"}}
	checkpoint := dreaming.Cursor{Partition: p, Stage: live.Stage}
	first, err := live.Prepare(ctx, checkpoint, page[:2])
	if err != nil || first.Next.After != 2 || len(first.Output.Unlinked) != 1 {
		t.Fatal(first, err)
	}
	replay := dreaming.Processor[string]{
		Stage: dreaming.Stage{Name: "goals", Version: "1", Input: "journal@1"},
		Analyze: func(_ context.Context, _ dreaming.Partition, changes []dreaming.Change) (string, error) {
			ref := changes[0].Ref
			changes[0].Ref = "changed"
			return ref, nil
		},
	}
	history := dreaming.Cursor{Partition: p, Stage: replay.Stage, ReplayID: "trial", Through: 2}
	result, err := replay.Prepare(ctx, history, page[:2])
	if err != nil || result.Output != "turn1" || result.Next.After != 2 || history.After != 0 || page[0].Ref != "turn1" {
		t.Fatal(result, err)
	}
	skip := history
	skip.After = 1
	if pending, err := replay.Prepare(ctx, skip, page[1:2]); err != nil || pending.Next.After != 2 || pending.Analyzed {
		t.Fatal("skipped positions should advance without publishing data")
	}
	if _, err := replay.Prepare(ctx, history, page); err == nil {
		t.Fatal("read beyond historical cutoff")
	}
	if _, err := replay.Prepare(ctx, first.Next, page[2:]); err == nil {
		t.Fatal("reused unrelated checkpoint")
	}
	if _, err := live.Prepare(ctx, checkpoint, page[2:]); err == nil {
		t.Fatal("advanced over gap")
	}
	second, err := live.Prepare(ctx, first.Next, page[2:])
	if err != nil || second.Next.After != 3 || second.Output.Unlinked[0].ID != "turn3" {
		t.Fatal(second, err)
	}
	replay.Analyze = func(context.Context, dreaming.Partition, []dreaming.Change) (string, error) {
		return "", errors.New("try later")
	}
	if pending, err := replay.Prepare(ctx, history, page[:2]); err == nil || pending.Next.After != 0 {
		t.Fatal("advanced after failure")
	}
	page[0].Input = "another-stream"
	if _, err := live.Prepare(ctx, checkpoint, page[:2]); err == nil {
		t.Fatal("wrong source stream")
	}
	page[0].Input = live.Stage.Input
	page[0].Partition.Owner = "other"
	if _, err := live.Prepare(ctx, checkpoint, page[:2]); err == nil {
		t.Fatal("read different owner")
	}
}

func TestSimilarProfilesDoNotProveIdentity(t *testing.T) {
	p := dreaming.Partition{Tenant: "corp", Owner: "a"}
	shape := dreaming.Shape{Kind: "report", Subject: "sales", Deliverable: "table", Purpose: "review"}
	profiles := []dreaming.Profile{
		{Partition: p, ID: "north", Shape: shape, Bindings: []string{"definition:north"}},
		{Partition: p, ID: "south", Shape: shape, Bindings: []string{"definition:south"}},
	}
	items := []dreaming.Outcome{
		{Partition: p, WorkID: "1", Shape: shape},
		{Partition: p, WorkID: "2", Bindings: []string{"definition:north", "definition:south"}},
		{Partition: p, WorkID: "3", Shape: shape, Bindings: []string{"definition:south"}},
		{Partition: p, WorkID: "4"},
	}
	review, err := dreaming.PreparePersonal(p, nil, items, profiles)
	if err != nil || review.Matches["1"].Reason != "ambiguous" || review.Matches["2"].Reason != "conflict" ||
		review.Matches["3"].Target != "south" || review.Matches["4"].Reason != "unresolved" {
		t.Fatal(review, err)
	}
	profiles[0].Partition.Owner = "other"
	if _, err := dreaming.PreparePersonal(p, nil, items, profiles); err == nil {
		t.Fatal("crossed profile partition")
	}
}
