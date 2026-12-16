// Package local provides non-durable fixtures for the local development executable.
package local

import (
	"context"
	"sync"

	"github.com/enterprise-pa/pa-core-poc/internal/access"
	"github.com/enterprise-pa/pa-core-poc/internal/work"
	"github.com/enterprise-pa/pa-core-poc/internal/workflow"
)

type change struct {
	event     workflow.Event
	actor     access.Actor
	delivered bool
}

type Store struct {
	mu      sync.Mutex
	items   map[work.Key]work.Item
	changes []change
}

func (s *Store) Get(_ context.Context, k work.Key) (work.Item, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	item, ok := s.items[k]
	if !ok {
		return work.Item{}, work.ErrMissing
	}
	return item, nil
}

func (s *Store) Commit(_ context.Context, expected int, item work.Item, actor access.Actor, event workflow.Event) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.items == nil {
		s.items = make(map[work.Key]work.Item)
	}
	if s.items[item.Key].Revision != expected {
		return work.ErrConflict
	}
	s.items[item.Key] = item
	s.changes = append(s.changes, change{event: event, actor: actor})
	return nil
}

func (s *Store) Pending(_ context.Context) ([]workflow.Event, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var result []workflow.Event
	for _, c := range s.changes {
		if !c.delivered {
			result = append(result, c.event)
		}
	}
	return result, nil
}
func (s *Store) Delivered(_ context.Context, id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, c := range s.changes {
		if c.event.ID == id {
			s.changes[i].delivered = true
			return nil
		}
	}
	return work.ErrMissing
}
