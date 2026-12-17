// Package journal encodes one immutable page of the PA event history. It does
// not select who can read it or where a durable copy has been committed.
package journal

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"time"
)

type Partition struct {
	Tenant, Owner  string
	Room, Audience string
}

func (p Partition) Valid() bool {
	return p.Tenant != "" && ((p.Owner != "" && p.Room == "" && p.Audience == "") ||
		(p.Owner == "" && p.Room != "" && p.Audience != ""))
}

type Event struct {
	Partition  Partition
	Position   uint64 // Commit order in this partition. Edits get new positions.
	ID, Kind   string
	OccurredAt time.Time
	Payload    []byte // Exact allowed bytes, including whitespace and binary data.
}

type Manifest struct {
	Partition   Partition
	First, Last uint64
	Schema      uint32
	Digest      [sha256.Size]byte
}

func Seal(events []Event) (Manifest, []byte, error) {
	if len(events) == 0 {
		return Manifest{}, nil, errors.New("empty journal segment")
	}
	m := Manifest{Partition: events[0].Partition, First: events[0].Position, Last: events[len(events)-1].Position, Schema: 1}
	if err := m.validate(events); err != nil {
		return Manifest{}, nil, err
	}
	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)
	if err := json.NewEncoder(w).Encode(events); err != nil {
		return Manifest{}, nil, err
	}
	if err := w.Close(); err != nil {
		return Manifest{}, nil, err
	}
	m.Digest = sha256.Sum256(buf.Bytes())
	return m, buf.Bytes(), nil
}

// Restore needs the trusted manifest. Every call decodes a fresh copy.
func Restore(m Manifest, data []byte) ([]Event, error) {
	if m.Schema != 1 || sha256.Sum256(data) != m.Digest {
		return nil, errors.New("unsupported or corrupt journal segment")
	}
	r, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	defer r.Close()
	raw, err := io.ReadAll(r)
	if err != nil {
		return nil, err
	}
	var events []Event
	if err := json.Unmarshal(raw, &events); err != nil {
		return nil, err
	}
	if err := m.validate(events); err != nil {
		return nil, err
	}
	return events, nil
}

func (m Manifest) validate(events []Event) error {
	if !m.Partition.Valid() || m.First == 0 || m.Last < m.First || m.Last-m.First+1 != uint64(len(events)) {
		return errors.New("invalid journal range")
	}
	seen := make(map[string]bool)
	for i, event := range events {
		if event.Partition != m.Partition || event.Position != m.First+uint64(i) || event.Kind == "" ||
			event.ID == "" || seen[event.ID] || event.OccurredAt.IsZero() {
			return errors.New("invalid journal event")
		}
		seen[event.ID] = true
	}
	return nil
}
