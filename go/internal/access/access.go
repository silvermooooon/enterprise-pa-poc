// Package access owns the identity boundary. An actor comes from the gateway, a role is only a request.
package access

import (
	"context"
	"errors"
)

var ErrDenied = errors.New("access denied")
var ErrInvalid = errors.New("invalid command")

type Actor struct {
	Tenant string `json:"tenant"`
	User   string `json:"user"`
}
type Binding struct {
	Room string `json:"room"`
	Role string `json:"role"`
}
type Action string

const (
	Chat     Action = "chat"
	ReadItem Action = "read_item"
	Create   Action = "create"
	Delegate Action = "delegate"
	Approve  Action = "approve"
)

// Authorize must use current membership, delegation and resource restrictions.
// The empty binding is permitted only for personal chat.
type Directory interface {
	Authorize(context.Context, Actor, Binding, Action) error
}
