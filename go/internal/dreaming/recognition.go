package dreaming

import "errors"

// Shape contains verified catalog keys only. Text and model predictions are
// useful for retrieving candidates, but cannot populate these fields directly.
type Shape struct {
	Kind, Subject, Deliverable, Purpose string
}

type Profile struct {
	Partition Partition
	ID        string
	Shape     Shape
	Bindings  []string // Namespaced, exclusive links, e.g. a dedicated report definition.
}

type Basis string

const (
	Confirmed Basis = "confirmed"
	Checked   Basis = "checked"
	Adopted   Basis = "adopted"
)

// Proof is issued by the task service. Checked and Adopted require a verified
// rule for the entire requested deliverable, not just a successful tool call.
type Proof struct {
	Basis    Basis
	Revision int
	Ref      string
	Rule     string
}

func (proof Proof) covers(revision int) bool {
	if revision < 1 || proof.Revision != revision || proof.Ref == "" {
		return false
	}
	switch proof.Basis {
	case Confirmed:
		return true
	case Checked, Adopted:
		return proof.Rule != ""
	}
	return false
}

type Match struct {
	Target, Reason string
}

type catalog struct {
	kindByID  map[string]string
	byBinding map[string]Profile
	byShape   map[Shape][]Profile
}

func newCatalog(p Partition, profiles []Profile) (catalog, error) {
	c := catalog{kindByID: make(map[string]string), byBinding: make(map[string]Profile), byShape: make(map[Shape][]Profile)}
	for _, profile := range profiles {
		s := profile.Shape
		if profile.Partition != p || profile.ID == "" || c.kindByID[profile.ID] != "" ||
			s.Kind == "" || s.Subject == "" || s.Deliverable == "" || s.Purpose == "" {
			return catalog{}, errors.New("invalid work profile")
		}
		c.kindByID[profile.ID] = s.Kind
		c.byShape[s] = append(c.byShape[s], profile)
		for _, key := range profile.Bindings {
			if key == "" || c.byBinding[key].ID != "" {
				return catalog{}, errors.New("non-exclusive work binding")
			}
			c.byBinding[key] = profile
		}
	}
	return c, nil
}

func (c catalog) match(s Shape, bindings []string) Match {
	if len(bindings) > 0 {
		var selected Profile
		for _, key := range bindings {
			profile, ok := c.byBinding[key]
			if !ok {
				return Match{Reason: "unresolved_binding"}
			}
			if (selected.ID != "" && selected.ID != profile.ID) ||
				(s.Kind != "" && s.Kind != profile.Shape.Kind) ||
				(s.Subject != "" && s.Subject != profile.Shape.Subject) ||
				(s.Deliverable != "" && s.Deliverable != profile.Shape.Deliverable) ||
				(s.Purpose != "" && s.Purpose != profile.Shape.Purpose) {
				return Match{Reason: "conflict"}
			}
			selected = profile
		}
		return Match{Target: selected.ID, Reason: "binding"}
	}
	switch candidates := c.byShape[s]; len(candidates) {
	case 0:
		return Match{Reason: "unresolved"}
	case 1:
		return Match{Target: candidates[0].ID, Reason: "verified_shape"}
	default:
		return Match{Reason: "ambiguous"}
	}
}
