#!/usr/bin/env bash
set -euo pipefail

# Provision an AWS EC2 (c8i/m8i/.metal) Linux host for FirecrackerDriver
FIRECRACKER_VER="${FIRECRACKER_VER:-v1.15.0}"
ARCH="$(uname -m)"
INSTALL_DIR="/usr/local/bin"
DATA_DIR="/var/lib/pa-sandboxes"

if [ ! -e /dev/kvm ]; then
  echo "ERROR: /dev/kvm not found. Use an EC2 .metal or c8i/m8i instance with KVM enabled." >&2
  exit 1
fi

echo "[aws-setup] Installing Firecracker ${FIRECRACKER_VER} (${ARCH})..."
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT
URL="https://github.com/firecracker-microvm/firecracker/releases/download/${FIRECRACKER_VER}/firecracker-${FIRECRACKER_VER}-${ARCH}.tgz"
curl -fsSL "${URL}" -o "${TMP}/fc.tgz"
tar -xzf "${TMP}/fc.tgz" -C "${TMP}"
install -m 0755 "${TMP}/release-${FIRECRACKER_VER}-${ARCH}/firecracker-${FIRECRACKER_VER}-${ARCH}" "${INSTALL_DIR}/firecracker"
install -m 0755 "${TMP}/release-${FIRECRACKER_VER}-${ARCH}/jailer-${FIRECRACKER_VER}-${ARCH}" "${INSTALL_DIR}/jailer"

echo "[aws-setup] Preparing cgroup v2 slice and NVMe data directory..."
mkdir -p /sys/fs/cgroup/pa-sandboxes "${DATA_DIR}"/{images/golden,sandboxes,certs}
echo "+cpu +memory +io" > /sys/fs/cgroup/cgroup.subtree_control 2>/dev/null || true

echo "[aws-setup] Done. Install systemd-sandboxd.service to /etc/systemd/system/ and start sandboxd."
