// Package sandbox implements run.Transport against the existing local microVM daemon.
package sandbox

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"time"

	"github.com/enterprise-pa/pa-core-poc/internal/run"
	"github.com/enterprise-pa/pa-core-poc/pkg/driver"
	"github.com/enterprise-pa/pa-core-poc/pkg/vsock"
	"golang.org/x/sync/singleflight"
)

type Transport struct {
	URL       string
	Bundle    []byte
	provision singleflight.Group
}

func Target(r run.Request) string {
	// No user-controlled path components. Personal guests are reusable. Every
	// collaboration attempt gets a disposable guest, never the member's private disk.
	keys := []string{r.Scope.Tenant, r.Scope.User, r.Scope.Mode}
	if r.Scope.Mode != "personal" {
		keys = append(keys, r.Scope.Room, r.Scope.Role, r.Run, r.Attempt)
	}
	raw, _ := json.Marshal(keys)
	return fmt.Sprintf("pa-%x", sha256.Sum256(raw))[:27]
}

func (t *Transport) call(ctx context.Context, method, path string, input, output any) (int, error) {
	body, err := json.Marshal(input)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, method, t.URL+"/v1/sandboxes"+path, bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return res.StatusCode, fmt.Errorf("sandboxd %s returned %d", method, res.StatusCode)
	}
	if output != nil {
		err = json.NewDecoder(res.Body).Decode(output)
	}
	return res.StatusCode, err
}

func (t *Transport) Execute(ctx context.Context, r run.Request) (run.Receipt, error) {
	var result run.Receipt
	id := Target(r)
	root := "/" + id
	_, err, _ := t.provision.Do(id, func() (any, error) {
		status, err := t.call(ctx, "GET", root, nil, nil)
		if status == http.StatusNotFound {
			_, err = t.call(ctx, "POST", "", driver.SandboxSpec{SandboxID: id, UserID: r.Scope.User, VCPUs: 2, MemoryMiB: 1024}, nil)
		}
		return nil, err
	})
	if err != nil {
		return result, err
	}
	if r.Scope.Mode != "personal" {
		defer func() {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			defer cancel()
			if _, err := t.call(cleanup, "DELETE", root, nil, nil); err != nil {
				log.Printf("temporary sandbox cleanup failed: %s", id)
			}
		}()
	}
	raw, err := json.Marshal(r)
	if err != nil {
		return result, err
	}
	prefix := fmt.Sprintf("/home/agent/.pa/%x", sha256.Sum256([]byte(r.Attempt)))
	for _, f := range []struct {
		suffix string
		data   []byte
	}{{".cjs", t.Bundle}, {".json", raw}} {
		_, err = t.call(ctx, "POST", root+"/files/write", vsock.WriteFileParams{
			Path: prefix + f.suffix, DataB64: base64.StdEncoding.EncodeToString(f.data), Mode: 0600,
		}, nil)
		if err != nil {
			return result, err
		}
	}
	var proc vsock.ExecResult
	_, err = t.call(ctx, "POST", root+"/exec", vsock.ExecParams{Cmd: "node", Args: []string{prefix + ".cjs", prefix + ".json"}, TimeoutMs: 45000}, &proc)
	if err != nil {
		return result, err
	}
	if proc.ExitCode != 0 {
		return result, fmt.Errorf("guest runtime exited %d", proc.ExitCode)
	}
	err = json.Unmarshal([]byte(proc.Stdout), &result)
	return result, err
}
