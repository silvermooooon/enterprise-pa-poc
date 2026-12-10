#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="${PA_DATA_DIR:-${ROOT_DIR}/data}"
GOLDEN_DIR="${DATA_DIR}/images/golden"
CERTS_DIR="${DATA_DIR}/certs"
SENTINEL_UDS="${PA_SENTINEL_UDS:-/tmp/pa-dev-sentinel.sock}"
TUNNEL_SECRET="${PA_TUNNEL_SECRET:-pa-sentinel-tunnel-secret}"
GO_BIN="${GO_BIN:-/opt/homebrew/bin/go}"

if [ ! -f "${GOLDEN_DIR}/rootfs.raw" ] || [ ! -f "${CERTS_DIR}/sentinel-ca.pem" ]; then
  echo "[dev] Golden Image not found; building ARM64 Linux Golden Image with Browser Cell..."
  bash "${ROOT_DIR}/guest/image-builder/build_golden.sh"
fi

if [ ! -f "${ROOT_DIR}/bin/sandboxd" ] || [ ! -f "${ROOT_DIR}/bin/sentinel-proxy" ] || [ ! -f "${ROOT_DIR}/bin/cdp-proxy" ]; then
  echo "[dev] Building Go daemons (sandboxd, sentinel-proxy, cdp-proxy)..."
  mkdir -p "${ROOT_DIR}/bin"
  (
    cd "${ROOT_DIR}/go"
    "${GO_BIN}" build -o ../bin/sandboxd ./cmd/sandboxd
    "${GO_BIN}" build -o ../bin/sentinel-proxy ./cmd/sentinel-proxy
    "${GO_BIN}" build -o ../bin/cdp-proxy ./cmd/cdp-proxy
  )
  codesign --entitlements "${ROOT_DIR}/go/cmd/sandboxd/entitlements.plist" --force -s - "${ROOT_DIR}/bin/sandboxd"
fi

mkdir -p "${DATA_DIR}/sandboxes" "${DATA_DIR}/logs"
PIDS=()
SANDBOXD_PID=""
cleanup() {
  echo ""
  echo "[dev] Stopping all Enterprise PA services..."
  # Terminate child --vz-worker processes owned by this sandboxd cleanly (prevents stale rootfs.raw locks on restart)
  if [ -n "${SANDBOXD_PID}" ]; then
    pkill -TERM -P "${SANDBOXD_PID}" 2>/dev/null || true
  fi
  for pid in "${PIDS[@]:-}"; do
    kill -TERM "${pid}" 2>/dev/null || true
  done
  sleep 0.5
  if [ -n "${SANDBOXD_PID}" ]; then
    pkill -KILL -P "${SANDBOXD_PID}" 2>/dev/null || true
  fi
  wait 2>/dev/null || true
  rm -f "${SENTINEL_UDS}"
}
trap cleanup EXIT INT TERM

echo "[dev] Starting sentinel-proxy (admin :18081, UDS ${SENTINEL_UDS})..."
"${ROOT_DIR}/bin/sentinel-proxy" \
  --uds "${SENTINEL_UDS}" \
  --admin-listen 127.0.0.1:18081 \
  --ca-cert "${CERTS_DIR}/sentinel-ca.pem" \
  --ca-key "${CERTS_DIR}/sentinel-ca.key" \
  --vault-path "${DATA_DIR}/dev-vault.enc.json" \
  --tunnel-secret "${TUNNEL_SECRET}" \
  >"${DATA_DIR}/logs/sentinel-proxy.log" 2>&1 &
PIDS+=($!)

echo "[dev] Starting sandboxd (HTTP :18080, MAX_ACTIVE_VMS=${MAX_ACTIVE_VMS:-4})..."
"${ROOT_DIR}/bin/sandboxd" \
  --listen 127.0.0.1:18080 \
  --golden-dir "${GOLDEN_DIR}" \
  --work-dir "${DATA_DIR}/sandboxes" \
  --sentinel-sock "${SENTINEL_UDS}" \
  --sentinel-secret "${TUNNEL_SECRET}" \
  --max-active-vms "${MAX_ACTIVE_VMS:-4}" \
  --max-active-ram-mib "${MAX_ACTIVE_RAM_MIB:-4096}" \
  >"${DATA_DIR}/logs/sandboxd.log" 2>&1 &
SANDBOXD_PID=$!
PIDS+=("${SANDBOXD_PID}")

echo "[dev] Starting cdp-proxy (HTTP/WS :18082)..."
"${ROOT_DIR}/bin/cdp-proxy" \
  --listen 127.0.0.1:18082 \
  >"${DATA_DIR}/logs/cdp-proxy.log" 2>&1 &
PIDS+=($!)

sleep 1

echo "[dev] Starting TypeScript Control Plane (HTTP :18090, LLM_PROVIDER=${LLM_PROVIDER:-mock})..."
(
  cd "${ROOT_DIR}/ts"
  CONTROL_PLANE_PORT=18090 \
  SANDBOXD_URL=http://127.0.0.1:18080 \
  SENTINEL_ADMIN_URL=http://127.0.0.1:18081 \
  CDP_PROXY_URL=http://127.0.0.1:18082 \
  PA_DATA_DIR="${DATA_DIR}" \
  npm run dev:control-plane
) >"${DATA_DIR}/logs/control-plane.log" 2>&1 &
PIDS+=($!)

echo "[dev] Starting Muse-inspired Web UI (http://127.0.0.1:5173)..."
echo "      Logs: ${DATA_DIR}/logs/"
echo "      Press Ctrl-C to stop all services."
(
  cd "${ROOT_DIR}/ts"
  CONTROL_PLANE_URL=http://127.0.0.1:18090 npm run dev:web-ui
)
