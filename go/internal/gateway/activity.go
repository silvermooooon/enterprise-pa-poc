package gateway

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/enterprise-pa/pa-core-poc/internal/access"
)

type Activity struct {
	At      time.Time
	Subject string // Stable only within one tenant and key lifetime.
	Action  string
}

// ActivityFeed is an optional, lossy product analytics port. It must never
// supply authorization, billing or audit decisions.
type ActivityFeed struct {
	key     []byte
	events  chan Activity
	dropped atomic.Uint64
}

func NewActivityFeed(key []byte, capacity int) (*ActivityFeed, error) {
	if len(key) < sha256.Size || capacity < 1 {
		return nil, errors.New("activity feed needs a dedicated key of at least 32 bytes and positive capacity")
	}
	return &ActivityFeed{key: append([]byte(nil), key...), events: make(chan Activity, capacity)}, nil
}

func (f *ActivityFeed) Events() <-chan Activity { return f.events }
func (f *ActivityFeed) Dropped() uint64         { return f.dropped.Load() }

func (f *ActivityFeed) record(actor access.Actor, action string) {
	if f == nil || action == "" {
		return
	}
	mac := hmac.New(sha256.New, f.key)
	mac.Write([]byte(strconv.Itoa(len(actor.Tenant)) + ":" + actor.Tenant + actor.User))
	event := Activity{At: time.Now().UTC(), Subject: hex.EncodeToString(mac.Sum(nil)), Action: action}
	select {
	case f.events <- event:
	default:
		f.dropped.Add(1)
	}
}
