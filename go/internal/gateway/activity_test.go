package gateway

import (
	"testing"

	"github.com/enterprise-pa/pa-core-poc/internal/access"
)

func TestActivityFeedIsolationAndOverflow(t *testing.T) {
	feed, err := NewActivityFeed(make([]byte, 32), 2)
	if err != nil {
		t.Fatal(err)
	}
	feed.record(access.Actor{Tenant: "ab", User: "c"}, "personal_turn")
	feed.record(access.Actor{Tenant: "a", User: "bc"}, "personal_turn")
	feed.record(access.Actor{Tenant: "a", User: "c"}, "personal_turn")
	if feed.Dropped() != 1 || len(feed.Events()) != 2 {
		t.Fatal("full feed should drop the newest event")
	}
	if (<-feed.Events()).Subject == (<-feed.Events()).Subject {
		t.Fatal("tenant and user boundaries must be preserved")
	}
}
