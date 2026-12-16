// Package run describes the private wire contract with the VM. No platform-specific addressing belongs here.
package run

import (
	"context"

	"github.com/enterprise-pa/pa-core-poc/internal/access"
	"github.com/enterprise-pa/pa-core-poc/internal/worker"
)

// Task is an internal delegation from a versioned business item.
type Task struct {
	Item, Worker, Version, Run, Attempt string
	Revision                            int
}

type Scope struct {
	access.Actor
	Mode       string             `json:"mode"`
	Room       string             `json:"room,omitempty"`
	Role       string             `json:"role,omitempty"`
	Item       string             `json:"item,omitempty"`
	Revision   int                `json:"revision,omitempty"`
	Definition *worker.Definition `json:"definition,omitempty"`
}

type Request struct {
	Version    int      `json:"version"`
	Run        string   `json:"run"`
	Attempt    string   `json:"attempt"`
	Scope      Scope    `json:"scope"`
	Input      string   `json:"input"`
	Tools      []string `json:"tools"`
	MaxSteps   int      `json:"max_steps"`
	DeadlineMS int64    `json:"deadline_ms"`
}
type Receipt struct {
	Version   int      `json:"version"`
	Run       string   `json:"run"`
	Attempt   string   `json:"attempt"`
	Status    string   `json:"status"`
	Output    string   `json:"output"`
	Steps     int      `json:"steps"`
	ToolsUsed []string `json:"tools_used"`
}

// Transport is the only seam for sandboxd, Substrate or the company envelope.
type Transport interface {
	Execute(context.Context, Request) (Receipt, error)
}
