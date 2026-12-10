package main

import (
	"encoding/json"
	"net/http"
	"time"

	"github.com/enterprise-pa/pa-core-poc/pkg/driver"
	pbvsock "github.com/enterprise-pa/pa-core-poc/pkg/vsock"
)

func buildHTTPHandler(mgr *Manager) http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeResp(w, http.StatusOK, map[string]any{"ok": true, "service": "sandboxd", "driver": mgr.drv.Name()})
	})
	mux.HandleFunc("GET /v1/stats", func(w http.ResponseWriter, r *http.Request) {
		writeResp(w, http.StatusOK, mgr.Stats(r.Context()))
	})
	mux.HandleFunc("POST /v1/clone", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			GoldenPath string `json:"golden_path"`
			DstPath    string `json:"dst_path"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		dur, err := mgr.CloneDisk(r.Context(), body.GoldenPath, body.DstPath)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeResp(w, http.StatusOK, map[string]any{
			"dst_path":       body.DstPath,
			"duration_ms":    float64(dur.Microseconds()) / 1000.0,
			"duration_ns":    dur.Nanoseconds(),
		})
	})

	mux.HandleFunc("POST /v1/sandboxes", func(w http.ResponseWriter, r *http.Request) {
		var spec driver.SandboxSpec
		if err := json.NewDecoder(r.Body).Decode(&spec); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		info, err := mgr.CreateAndStart(r.Context(), spec)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeResp(w, http.StatusOK, info)
	})
	mux.HandleFunc("GET /v1/sandboxes", func(w http.ResponseWriter, r *http.Request) {
		writeResp(w, http.StatusOK, map[string]any{"sandboxes": mgr.ListInfos(r.Context())})
	})
	mux.HandleFunc("GET /v1/sandboxes/{id}", func(w http.ResponseWriter, r *http.Request) {
		info, err := mgr.GetInfo(r.Context(), r.PathValue("id"))
		if err != nil {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeResp(w, http.StatusOK, info)
	})
	mux.HandleFunc("POST /v1/sandboxes/{id}/suspend", func(w http.ResponseWriter, r *http.Request) {
		info, err := mgr.Suspend(r.Context(), r.PathValue("id"))
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeResp(w, http.StatusOK, info)
	})
	mux.HandleFunc("POST /v1/sandboxes/{id}/resume", func(w http.ResponseWriter, r *http.Request) {
		info, err := mgr.EnsureRunning(r.Context(), r.PathValue("id"))
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeResp(w, http.StatusOK, info)
	})
	mux.HandleFunc("POST /v1/sandboxes/{id}/stop", func(w http.ResponseWriter, r *http.Request) {
		if err := mgr.Stop(r.Context(), r.PathValue("id")); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeResp(w, http.StatusOK, map[string]any{"ok": true})
	})
	mux.HandleFunc("DELETE /v1/sandboxes/{id}", func(w http.ResponseWriter, r *http.Request) {
		if err := mgr.Delete(r.Context(), r.PathValue("id")); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeResp(w, http.StatusOK, map[string]any{"ok": true})
	})

	// Agent RPC proxies (auto-wake via Singleflight!)
	mux.HandleFunc("POST /v1/sandboxes/{id}/exec", func(w http.ResponseWriter, r *http.Request) {
		var p pbvsock.ExecParams
		if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		var res pbvsock.ExecResult
		if err := mgr.CallAgent(r.Context(), r.PathValue("id"), "exec", &p, &res); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeResp(w, http.StatusOK, res)
	})
	mux.HandleFunc("POST /v1/sandboxes/{id}/files/read", func(w http.ResponseWriter, r *http.Request) {
		var p pbvsock.ReadFileParams
		if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		var res pbvsock.ReadFileResult
		if err := mgr.CallAgent(r.Context(), r.PathValue("id"), "readFile", &p, &res); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeResp(w, http.StatusOK, res)
	})
	mux.HandleFunc("POST /v1/sandboxes/{id}/files/write", func(w http.ResponseWriter, r *http.Request) {
		var p pbvsock.WriteFileParams
		if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		var res pbvsock.WriteFileResult
		if err := mgr.CallAgent(r.Context(), r.PathValue("id"), "writeFile", &p, &res); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeResp(w, http.StatusOK, res)
	})
	mux.HandleFunc("POST /v1/sandboxes/{id}/files/list", func(w http.ResponseWriter, r *http.Request) {
		var p pbvsock.ListDirParams
		if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		var res pbvsock.ListDirResult
		if err := mgr.CallAgent(r.Context(), r.PathValue("id"), "listDir", &p, &res); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeResp(w, http.StatusOK, res)
	})
	mux.HandleFunc("GET /v1/sandboxes/{id}/health", func(w http.ResponseWriter, r *http.Request) {
		var res pbvsock.HealthResult
		if err := mgr.CallAgent(r.Context(), r.PathValue("id"), "health", nil, &res); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeResp(w, http.StatusOK, res)
	})
	mux.HandleFunc("GET /v1/sandboxes/{id}/stats", func(w http.ResponseWriter, r *http.Request) {
		var res pbvsock.StatsResult
		if err := mgr.CallAgent(r.Context(), r.PathValue("id"), "stats", nil, &res); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeResp(w, http.StatusOK, res)
	})
	mux.HandleFunc("POST /v1/sandboxes/{id}/balloon", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			TargetMiB uint64 `json:"target_mib"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		if err := mgr.SetBalloon(r.Context(), r.PathValue("id"), body.TargetMiB); err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeResp(w, http.StatusOK, map[string]any{"ok": true, "target_mib": body.TargetMiB})
	})
	mux.HandleFunc("POST /v1/sandboxes/{id}/browser/start", func(w http.ResponseWriter, r *http.Request) {
		ep, err := mgr.StartBrowserCell(r.Context(), r.PathValue("id"), false)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeResp(w, http.StatusOK, ep)
	})
	mux.HandleFunc("POST /v1/sandboxes/{id}/browser/restart", func(w http.ResponseWriter, r *http.Request) {
		ep, err := mgr.StartBrowserCell(r.Context(), r.PathValue("id"), true)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeResp(w, http.StatusOK, ep)
	})

	// Leases
	mux.HandleFunc("POST /v1/sandboxes/{id}/leases", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Owner      string `json:"owner"`
			TTLSeconds int    `json:"ttl_seconds"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		l, err := mgr.AcquireLease(r.PathValue("id"), body.Owner, time.Duration(body.TTLSeconds)*time.Second)
		if err != nil {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeResp(w, http.StatusOK, l)
	})
	mux.HandleFunc("POST /v1/sandboxes/{id}/leases/{lease_id}/heartbeat", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			TTLSeconds int `json:"ttl_seconds"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		l, err := mgr.HeartbeatLease(r.PathValue("id"), r.PathValue("lease_id"), time.Duration(body.TTLSeconds)*time.Second)
		if err != nil {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeResp(w, http.StatusOK, l)
	})
	mux.HandleFunc("DELETE /v1/sandboxes/{id}/leases/{lease_id}", func(w http.ResponseWriter, r *http.Request) {
		if err := mgr.ReleaseLease(r.PathValue("id"), r.PathValue("lease_id")); err != nil {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeResp(w, http.StatusOK, map[string]any{"ok": true})
	})

	return mux
}

func writeResp(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, err error) {
	writeResp(w, status, map[string]any{"error": err.Error()})
}
