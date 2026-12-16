package local

import (
	"context"

	"github.com/enterprise-pa/pa-core-poc/internal/access"
	"github.com/enterprise-pa/pa-core-poc/internal/work"
	"github.com/enterprise-pa/pa-core-poc/internal/worker"
)

func DemoPolicy() work.Policy {
	return work.Policy{Version: "demo-v1", Lead: "lead", Developer: "developer", Approver: "reviewer", Worker: "code", WorkerVersion: "v1"}
}

type Directory struct{}

func (Directory) Authorize(_ context.Context, a access.Actor, b access.Binding, action access.Action) error {
	if a.Tenant != "demo" || (a.User != "alice" && a.User != "bob" && a.User != "chen") {
		return access.ErrDenied
	}
	if b == (access.Binding{}) && action == access.Chat {
		return nil
	}
	if b.Room != "project" {
		return access.ErrDenied
	}
	switch b.Role {
	case "lead":
		if a.User == "alice" && (action == access.Chat || action == access.ReadItem || action == access.Create) {
			return nil
		}
	case "developer":
		if a.User == "alice" && (action == access.Chat || action == access.ReadItem || action == access.Delegate) {
			return nil
		}
	case "reviewer":
		if a.User != "alice" && (action == access.Chat || action == access.ReadItem || action == access.Approve) {
			return nil
		}
	}
	return access.ErrDenied
}

func (d Directory) Resolve(ctx context.Context, a access.Actor, b access.Binding, name, version string) (worker.Grant, error) {
	if d.Authorize(ctx, a, b, access.Delegate) != nil || name != "code" || version != "v1" {
		return worker.Grant{}, access.ErrDenied
	}
	return worker.Grant{Definition: worker.Definition{Name: name, Version: version, Instructions: "核对指定工作区，报告结果。", Baseline: "demo-v1"}, Tools: []string{"workspace_status"}}, nil
}
