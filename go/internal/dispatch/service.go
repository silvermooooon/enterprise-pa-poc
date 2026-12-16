// Package dispatch resolves authorization and routes work. It never interprets prompts or runs a model.
package dispatch

import (
	"context"
	"crypto/rand"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/enterprise-pa/pa-core-poc/internal/access"
	"github.com/enterprise-pa/pa-core-poc/internal/run"
	"github.com/enterprise-pa/pa-core-poc/internal/worker"
)

type Service struct {
	Directory access.Directory
	Workers   worker.Catalog
	Transport run.Transport
}

func (s Service) Chat(ctx context.Context, actor access.Actor, binding access.Binding, input string) (run.Receipt, error) {
	return s.execute(ctx, actor, binding, input, nil)
}

func (s Service) Delegate(ctx context.Context, actor access.Actor, binding access.Binding, input string, task run.Task) (run.Receipt, error) {
	return s.execute(ctx, actor, binding, input, &task)
}

func (s Service) execute(ctx context.Context, actor access.Actor, b access.Binding, input string, task *run.Task) (run.Receipt, error) {
	if actor.Tenant == "" || actor.User == "" {
		return run.Receipt{}, access.ErrDenied
	}
	if (b.Room == "") != (b.Role == "") || strings.TrimSpace(input) == "" || len(input) > 8192 {
		return run.Receipt{}, access.ErrInvalid
	}
	action := access.Chat
	if task != nil {
		if b.Room == "" || task.Item == "" || task.Run == "" || task.Attempt == "" || task.Revision < 1 {
			return run.Receipt{}, access.ErrInvalid
		}
		action = access.Delegate
	}
	if err := s.Directory.Authorize(ctx, actor, b, action); err != nil {
		return run.Receipt{}, err
	}
	scope := run.Scope{Actor: actor, Mode: "personal", Room: b.Room, Role: b.Role}
	if b.Room != "" {
		scope.Mode = "room"
	}
	req := run.Request{Version: 1, Run: rand.Text(), Attempt: rand.Text(), Scope: scope, Input: input, Tools: []string{}, MaxSteps: 4}
	if task != nil {
		grant, err := s.Workers.Resolve(ctx, actor, b, task.Worker, task.Version)
		if err != nil {
			return run.Receipt{}, err
		}
		if grant.Definition.Name != task.Worker || grant.Definition.Version != task.Version {
			return run.Receipt{}, access.ErrDenied
		}
		req.Run, req.Attempt = task.Run, task.Attempt
		req.Scope.Mode, req.Scope.Item, req.Scope.Revision = "worker", task.Item, task.Revision
		req.Scope.Definition = &grant.Definition
		req.Tools = append(req.Tools, grant.Tools...)
	}
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	deadline, _ := ctx.Deadline()
	req.DeadlineMS = deadline.UnixMilli()
	result, err := s.Transport.Execute(ctx, req)
	if err != nil {
		return run.Receipt{}, err
	}
	if err := ctx.Err(); err != nil {
		return run.Receipt{}, err
	}
	if result.Run != req.Run || result.Attempt != req.Attempt || result.Version != req.Version ||
		result.Steps < 1 || result.Steps > req.MaxSteps || (result.Status != "answered" && result.Status != "exhausted") ||
		(result.Status == "answered" && strings.TrimSpace(result.Output) == "") {
		return run.Receipt{}, errors.New("invalid runtime receipt")
	}
	for _, name := range result.ToolsUsed {
		if !slices.Contains(req.Tools, name) {
			return run.Receipt{}, access.ErrDenied
		}
	}
	if err := s.Directory.Authorize(ctx, actor, b, action); err != nil {
		return run.Receipt{}, err
	}
	return result, nil
}
