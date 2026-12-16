// Local-only composition root. Enterprise deployments supply their own gateway,
// identity, store, Temporal, IM and VM adapters.
package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/enterprise-pa/pa-core-poc/internal/access"
	"github.com/enterprise-pa/pa-core-poc/internal/adapters/local"
	"github.com/enterprise-pa/pa-core-poc/internal/adapters/sandbox"
	"github.com/enterprise-pa/pa-core-poc/internal/dispatch"
	"github.com/enterprise-pa/pa-core-poc/internal/gateway"
	"github.com/enterprise-pa/pa-core-poc/internal/work"
)

func main() {
	addr := flag.String("port", "18091", "local HTTP port")
	url := flag.String("sandboxd", "http://127.0.0.1:18080", "local microVM daemon")
	path := flag.String("bundle", "../ts/dist/pa-guest.cjs", "local runtime bundle")
	flag.Parse()
	bundle, err := os.ReadFile(*path)
	if err != nil {
		log.Fatal(err)
	}
	sessions := map[string]string{}
	for _, user := range []string{"alice", "bob", "chen"} {
		token := os.Getenv("PA_LOCAL_" + strings.ToUpper(user))
		if token == "" || sessions[token] != "" {
			log.Fatal("set distinct PA_LOCAL_ALICE, PA_LOCAL_BOB and PA_LOCAL_CHEN fixture tokens")
		}
		sessions[token] = user
	}
	directory := local.Directory{}
	runs := dispatch.Service{Directory: directory, Workers: directory, Transport: &sandbox.Transport{URL: *url, Bundle: bundle}}
	api := gateway.API{Runs: runs, Items: work.Service{Store: &local.Store{}, Executor: runs, Directory: directory, Policy: local.DemoPolicy()},
		Authenticate: func(_ context.Context, token string) (access.Actor, error) {
			if user, ok := sessions[token]; ok {
				return access.Actor{Tenant: "demo", User: user}, nil
			}
			return access.Actor{}, access.ErrDenied
		},
	}
	server := http.Server{Addr: "127.0.0.1:" + *addr, Handler: api.Handler(), ReadHeaderTimeout: 5 * time.Second}
	log.Printf("Local PA gateway %s (fixture identities, volatile items, guest mock model)", server.Addr)
	log.Fatal(server.ListenAndServe())
}
