// Package im exposes only business operations. Credentials and native OpenIM paths
// are private to the enterprise adapter.
package im

import (
	"context"

	"github.com/enterprise-pa/pa-core-poc/internal/access"
)

type Message struct {
	ID, Conversation, Text string
	Sender                 access.Actor
	Source                 string
}
type Publication struct {
	ID, Tenant, Room, AudienceRole, ContentRef string
}

type Client interface {
	Send(context.Context, Message) (string, error)
	ReadConfirmed(ctx context.Context, viewer access.Actor, conversation, cursor string) ([]Message, string, error)
	Publish(context.Context, Publication) (string, error)
}
