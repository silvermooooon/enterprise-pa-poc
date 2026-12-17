package journal_test

import (
	"bytes"
	"testing"
	"time"

	"github.com/enterprise-pa/pa-core-poc/internal/journal"
)

func TestRestoreOriginalAndCorrection(t *testing.T) {
	p := journal.Partition{Tenant: "org", Owner: "alice"}
	at := time.Now().UTC()
	events := []journal.Event{
		{Partition: p, Position: 43, ID: "u1", Kind: "request", OccurredAt: at, Payload: []byte(" 周报\r\n　按上周来。 ")},
		{Partition: p, Position: 44, ID: "u2", Kind: "edit", OccurredAt: at, Payload: []byte("只统计境内")},
		{Partition: p, Position: 45, ID: "a1", Kind: "tool", OccurredAt: at, Payload: []byte{255, 0, 1}},
	}
	m, data, err := journal.Seal(events)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		copies, err := journal.Restore(m, data)
		if err != nil {
			t.Fatal(err)
		}
		for i, v := range copies {
			if v.ID != events[i].ID || !bytes.Equal(v.Payload, events[i].Payload) {
				t.Fatal("replay altered history")
			}
			clear(v.Payload)
		}
	}
	other := m
	other.Partition.Owner = "bob"
	if _, err := journal.Restore(other, data); err == nil {
		t.Fatal("wrong partition")
	}
	data[0] ^= 1
	if _, err := journal.Restore(m, data); err == nil {
		t.Fatal("damaged data accepted")
	}
	if _, _, err := journal.Seal([]journal.Event{events[0], events[2]}); err == nil {
		t.Fatal("missing event accepted")
	}
	events[1].Partition.Owner = "bob"
	if _, _, err := journal.Seal(events); err == nil {
		t.Fatal("mixed owners")
	}
}
