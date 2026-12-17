// Package suggestion decides when to invite a user to draft a personal workflow.
// It consumes trusted task metadata only. An invitation never grants execution.
package suggestion

import "time"

type Series struct {
	Tenant, Owner string
	Kind, Target  string // Stable business identifiers, never inferred from chat text.
}

// Completion is a current task-service record. Occurrence identifies the business
// instance (e.g. a report period), shared across retries and revisions.
type Completion struct {
	Series                                        Series
	Occurrence                                    string
	CompletedAt                                   time.Time
	Personal, UserInitiated, Accepted, Retainable bool
}

// History is scoped to the owner; Muted, HasWorkflow and DeclinedAt refer to
// the current series. AnyOpen and LastInviteAt span all workflow invitations.
type History struct {
	Muted, HasWorkflow, AnyOpen bool
	LastInviteAt, DeclinedAt    time.Time
}

type Verdict struct {
	Invite bool
	Count  int
	Reason string
}

const (
	window       = 90 * 24 * time.Hour
	minimum      = 3
	quietPeriod  = 7 * 24 * time.Hour
	afterDecline = 30 * 24 * time.Hour
)

func Evaluate(now time.Time, key Series, history History, records []Completion) Verdict {
	switch {
	case key.Tenant == "" || key.Owner == "" || key.Kind == "" || key.Target == "":
		return Verdict{Reason: "unknown_series"}
	case history.Muted:
		return Verdict{Reason: "muted"}
	case history.HasWorkflow:
		return Verdict{Reason: "already_defined"}
	case history.AnyOpen:
		return Verdict{Reason: "already_open"}
	case now.Before(history.LastInviteAt.Add(quietPeriod)):
		return Verdict{Reason: "owner_cooldown"}
	case now.Before(history.DeclinedAt.Add(afterDecline)):
		return Verdict{Reason: "series_cooldown"}
	}

	first := make(map[string]time.Time)
	for _, r := range records {
		if r.Series != key || !r.Personal || !r.UserInitiated || !r.Accepted || !r.Retainable ||
			r.Occurrence == "" || r.CompletedAt.IsZero() || r.CompletedAt.After(now) {
			continue
		}
		if prior, ok := first[r.Occurrence]; !ok || r.CompletedAt.Before(prior) {
			first[r.Occurrence] = r.CompletedAt
		}
	}
	count, fresh := 0, 0
	for _, at := range first {
		if at.Before(now.Add(-window)) {
			continue
		}
		count++
		if at.After(history.DeclinedAt) {
			fresh++
		}
	}
	switch {
	case count < minimum:
		return Verdict{Count: count, Reason: "not_enough_occurrences"}
	case !history.DeclinedAt.IsZero() && fresh < 2:
		return Verdict{Count: count, Reason: "no_new_pattern"}
	default:
		return Verdict{Invite: true, Count: count, Reason: "eligible"}
	}
}
