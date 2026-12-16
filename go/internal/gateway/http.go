// Package gateway is the application facade behind enterprise authentication.
// The local HTTP routes exercise this facade; production may bind existing Go handlers instead.
package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/enterprise-pa/pa-core-poc/internal/access"
	"github.com/enterprise-pa/pa-core-poc/internal/dispatch"
	"github.com/enterprise-pa/pa-core-poc/internal/im"
	"github.com/enterprise-pa/pa-core-poc/internal/work"
)

type Authenticate func(context.Context, string) (access.Actor, error)
type API struct {
	Authenticate Authenticate
	Runs         dispatch.Service
	Items        work.Service
	Messages     im.Client
	Activity     *ActivityFeed
}

type handler func(access.Actor, *http.Request) (any, error)

func decode(r *http.Request, input any) error {
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	if d.Decode(input) != nil || d.Decode(new(any)) != io.EOF {
		return access.ErrInvalid
	}
	return nil
}

func (api API) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	bind := func(pattern, action string, fn handler) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
			if !ok || token == "" {
				http.Error(w, "authentication required", 401)
				return
			}
			actor, err := api.Authenticate(r.Context(), token)
			if err != nil || actor.Tenant == "" || actor.User == "" {
				http.Error(w, "authentication required", 401)
				return
			}
			r.Body = http.MaxBytesReader(w, r.Body, 32<<10)
			result, err := fn(actor, r)
			if err != nil {
				switch {
				case errors.Is(err, access.ErrInvalid):
					http.Error(w, "invalid input", 400)
				case errors.Is(err, access.ErrDenied):
					http.Error(w, "forbidden", 403)
				case errors.Is(err, work.ErrMissing):
					http.Error(w, "not found", 404)
				case errors.Is(err, work.ErrConflict):
					http.Error(w, "revision or state conflict", 409)
				case errors.Is(err, errUnavailable):
					http.Error(w, "adapter not configured", 501)
				default:
					http.Error(w, "operation unavailable", 502)
				}
				return
			}
			api.Activity.record(actor, action)
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			_ = json.NewEncoder(w).Encode(result)
		})
	}
	bind("POST /pa/v1/personal/turns", "personal_turn", func(a access.Actor, r *http.Request) (any, error) {
		var body struct{ Input string }
		if err := decode(r, &body); err != nil {
			return nil, err
		}
		return api.Runs.Chat(r.Context(), a, access.Binding{}, body.Input)
	})
	bind("POST /pa/v1/rooms/{room}/turns", "room_turn", func(a access.Actor, r *http.Request) (any, error) {
		var body struct{ Input, Role string }
		if err := decode(r, &body); err != nil {
			return nil, err
		}
		return api.Runs.Chat(r.Context(), a, access.Binding{Room: r.PathValue("room"), Role: body.Role}, body.Input)
	})
	bind("POST /pa/v1/conversations/{conversation}/messages", "", func(a access.Actor, r *http.Request) (any, error) {
		var body struct{ ID, Text string }
		if decode(r, &body) != nil || body.ID == "" || strings.TrimSpace(body.Text) == "" {
			return nil, access.ErrInvalid
		}
		if api.Messages == nil {
			return nil, errUnavailable
		}
		id, err := api.Messages.Send(r.Context(), im.Message{ID: body.ID, Conversation: r.PathValue("conversation"), Sender: a, Text: body.Text, Source: "human"})
		return map[string]string{"message": id}, err
	})
	bind("POST /pa/v1/rooms/{room}/items", "item_create", func(a access.Actor, r *http.Request) (any, error) {
		var body struct{ Goal string }
		if err := decode(r, &body); err != nil {
			return nil, err
		}
		return api.Items.Create(r.Context(), a, r.PathValue("room"), body.Goal)
	})
	bind("GET /pa/v1/rooms/{room}/items/{item}", "", func(a access.Actor, r *http.Request) (any, error) {
		return api.Items.Get(r.Context(), a, access.Binding{Room: r.PathValue("room"), Role: r.URL.Query().Get("role")}, r.PathValue("item"))
	})
	bind("POST /pa/v1/rooms/{room}/items/{item}/execute", "item_execute", func(a access.Actor, r *http.Request) (any, error) {
		var body struct{ Revision int }
		if err := decode(r, &body); err != nil {
			return nil, err
		}
		return api.Items.Execute(r.Context(), a, r.PathValue("room"), r.PathValue("item"), body.Revision)
	})
	bind("POST /pa/v1/rooms/{room}/items/{item}/approve", "item_approve", func(a access.Actor, r *http.Request) (any, error) {
		var body struct {
			Revision int
			Artifact string
		}
		if err := decode(r, &body); err != nil {
			return nil, err
		}
		return api.Items.Approve(r.Context(), a, r.PathValue("room"), r.PathValue("item"), body.Revision, body.Artifact)
	})
	return mux
}

var errUnavailable = errors.New("adapter not configured")
