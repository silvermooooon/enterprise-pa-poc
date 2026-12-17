package dreaming

import (
	"errors"
	"time"

	"github.com/enterprise-pa/pa-core-poc/internal/suggestion"
)

// Outcome is the task service's current decision, not an assistant's claim.
// FirstAcceptedAt is stable across later edits to the same occurrence.
type Outcome struct {
	Partition                 Partition
	WorkID, OriginRequest     string
	Shape                     Shape
	Bindings                  []string
	Occurrence                string
	Revision                  int
	UserInitiated, Retainable bool
	FirstAcceptedAt           time.Time
	Proof                     Proof
}

// One work item can span many requests. Feature use is observable even when a
// request never leads to an accepted deliverable.
type PersonalReview struct {
	FeatureUses    map[string]int
	RequestsByWork map[string][]Source
	Unlinked       []Source
	Matches        map[string]Match
	AcceptedByWork map[string]Outcome
	Completions    []suggestion.Completion
}

func PreparePersonal(p Partition, requests []Source, outcomes []Outcome, profiles []Profile) (PersonalReview, error) {
	if p.Tenant == "" || p.Owner == "" || p.Room != "" || p.Audience != "" {
		return PersonalReview{}, errors.New("invalid personal partition")
	}
	index, err := newCatalog(p, profiles)
	if err != nil {
		return PersonalReview{}, err
	}
	turns, err := current(p, requests)
	if err != nil {
		return PersonalReview{}, err
	}
	review := PersonalReview{
		FeatureUses:    make(map[string]int),
		RequestsByWork: make(map[string][]Source),
		Matches:        make(map[string]Match),
		AcceptedByWork: make(map[string]Outcome),
	}
	links := make(map[string]string)
	for _, turn := range turns {
		if turn.Kind != Request {
			return PersonalReview{}, errors.New("unexpected personal source")
		}
		if turn.Feature != "" {
			review.FeatureUses[turn.Feature]++
		}
		if turn.WorkID == "" {
			review.Unlinked = append(review.Unlinked, turn)
			continue
		}
		links[turn.ID] = turn.WorkID
		review.RequestsByWork[turn.WorkID] = append(review.RequestsByWork[turn.WorkID], turn)
	}
	// Outcomes must be current task snapshots, not a history of attempts.
	seen := make(map[string]bool)
	for _, result := range outcomes {
		if result.Partition != p {
			return PersonalReview{}, errors.New("unexpected outcome partition")
		}
		if result.WorkID == "" || seen[result.WorkID] {
			return PersonalReview{}, errors.New("expected one current outcome per work item")
		}
		seen[result.WorkID] = true
		match := index.match(result.Shape, result.Bindings)
		review.Matches[result.WorkID] = match
		if links[result.OriginRequest] != result.WorkID ||
			!result.UserInitiated || !result.Retainable || !result.Proof.covers(result.Revision) ||
			result.FirstAcceptedAt.IsZero() {
			continue
		}
		review.AcceptedByWork[result.WorkID] = result
		if match.Target == "" || result.Occurrence == "" {
			continue
		}
		review.Completions = append(review.Completions, suggestion.Completion{
			Series:     suggestion.Series{Tenant: p.Tenant, Owner: p.Owner, Kind: index.kindByID[match.Target], Target: match.Target},
			Occurrence: result.Occurrence, CompletedAt: result.FirstAcceptedAt,
			Personal: true, UserInitiated: true, Accepted: true, Retainable: true,
		})
	}
	return review, nil
}
