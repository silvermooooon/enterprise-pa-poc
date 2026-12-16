package gateway_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/enterprise-pa/pa-core-poc/internal/access"
	"github.com/enterprise-pa/pa-core-poc/internal/adapters/local"
	"github.com/enterprise-pa/pa-core-poc/internal/dispatch"
	"github.com/enterprise-pa/pa-core-poc/internal/gateway"
	"github.com/enterprise-pa/pa-core-poc/internal/im"
	"github.com/enterprise-pa/pa-core-poc/internal/run"
)

type recordIM struct {
	im.Client
	message im.Message
}

func (r *recordIM) Send(_ context.Context, m im.Message) (string, error) {
	r.message = m
	return "sent", nil
}

type recordVM struct{ requests []run.Request }

func (vm *recordVM) Execute(_ context.Context, r run.Request) (run.Receipt, error) {
	vm.requests = append(vm.requests, r)
	return run.Receipt{Version: 1, Run: r.Run, Attempt: r.Attempt, Steps: 1, Status: "answered", Output: "reply"}, nil
}

func TestGatewayOwnsIdentityAndSeparatesIM(t *testing.T) {
	messages, vm := new(recordIM), new(recordVM)
	feed, err := gateway.NewActivityFeed(make([]byte, 32), 2)
	if err != nil {
		t.Fatal(err)
	}
	api := gateway.API{Activity: feed, Messages: messages, Runs: dispatch.Service{Directory: local.Directory{}, Transport: vm},
		Authenticate: func(_ context.Context, token string) (access.Actor, error) {
			if token != "connection" {
				return access.Actor{}, access.ErrDenied
			}
			return access.Actor{Tenant: "demo", User: "alice"}, nil
		}}
	h := api.Handler()
	for _, tc := range []struct {
		path, token, body string
		want              int
	}{
		{"personal/turns", "wrong", `{"input":"hi"}`, 401},
		{"personal/turns", "connection", `{"input":"hi","user":"bob"}`, 400},
		{"personal/turns", "connection", `{"input":"hi","scope":{"mode":"worker"}}`, 400},
		{"rooms/project/turns", "connection", `{"input":"hi","role":"reviewer"}`, 403},
		{"rooms/other/turns", "connection", `{"input":"hi","role":"lead"}`, 403},
		{"conversations/chat/messages", "connection", `{"id":"m","text":"同意"}`, 200},
		{"openim/send", "connection", `{}`, 404},
		{"personal/turns", "connection", `{"input":"hi"}`, 200},
		{"rooms/project/turns", "connection", `{"input":"hi","role":"lead"}`, 200},
	} {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/pa/v1/"+tc.path, strings.NewReader(tc.body))
		req.Header.Set("Authorization", "Bearer "+tc.token)
		h.ServeHTTP(w, req)
		if w.Code != tc.want {
			t.Errorf("%s got %d, want %d", tc.path, w.Code, tc.want)
		}
	}
	if messages.message.Sender.User != "alice" || messages.message.Source != "human" || len(vm.requests) != 2 {
		t.Fatal("unexpected message routing")
	}
	if len(feed.Events()) != 2 || feed.Dropped() != 0 {
		t.Fatal("only successful PA interactions should be counted")
	}
	first, second := <-feed.Events(), <-feed.Events()
	if first.Action != "personal_turn" || second.Action != "room_turn" ||
		first.Subject != second.Subject || len(first.Subject) != 64 || first.At.IsZero() {
		t.Fatal("incorrect pseudonymous activity")
	}
	private, room := vm.requests[0], vm.requests[1]
	if private.Scope.Mode != "personal" || private.Scope.Room != "" || room.Scope.Mode != "room" || room.Scope.Room != "project" || len(room.Tools) > 0 {
		t.Fatal("incorrect grant")
	}
}
