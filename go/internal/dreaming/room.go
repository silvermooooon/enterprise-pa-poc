package dreaming

import "errors"

// RoomPolicy identifies the accountable project role. It cannot grant a
// particular member access to the input or permission to publish the result.
type RoomPolicy struct {
	Partition           Partition
	Version, ReviewRole string
	Enabled             bool
}

type RoomReview struct {
	Policy      RoomPolicy
	Discussions []Source
	Evidence    []Source
}

// PrepareRoom takes no initiating user. Discussion alone may be reviewed for
// context, but cannot establish an approved decision or an accepted artifact.
func PrepareRoom(policy RoomPolicy, sources []Source) (RoomReview, error) {
	p := policy.Partition
	if p.Tenant == "" || p.Owner != "" || p.Room == "" || p.Audience == "" || policy.Version == "" || policy.ReviewRole == "" {
		return RoomReview{}, errors.New("invalid room policy")
	}
	review := RoomReview{Policy: policy}
	if !policy.Enabled {
		return review, nil
	}
	visible, err := current(p, sources)
	if err != nil {
		return RoomReview{}, err
	}
	for _, src := range visible {
		switch src.Kind {
		case Discussion:
			review.Discussions = append(review.Discussions, src)
		case Decision, Artifact, Retrospective:
			review.Evidence = append(review.Evidence, src)
		default:
			return RoomReview{}, errors.New("unexpected room source")
		}
	}
	return review, nil
}
