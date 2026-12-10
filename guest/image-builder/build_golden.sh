#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BUILDER_DIR="${ROOT_DIR}/guest/image-builder"
DATA_DIR="${PA_DATA_DIR:-${ROOT_DIR}/data}"
CACHE_DIR="${DATA_DIR}/cache/alpine"
GOLDEN_DIR="${DATA_DIR}/images/golden"
CERTS_DIR="${DATA_DIR}/certs"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pa-golden.XXXXXX")"
trap 'rm -rf "${WORK_DIR}"' EXIT

ALPINE_BRANCH="v3.21"
ALPINE_VERSION="3.21.10"
ALPINE_MIRROR="https://dl-cdn.alpinelinux.org/alpine/${ALPINE_BRANCH}"
ROOTFS_SIZE_MB="${PA_GOLDEN_SIZE_MB:-1024}"
MKFS_EXT4="${MKFS_EXT4:-/opt/homebrew/opt/e2fsprogs/sbin/mkfs.ext4}"
GO_BIN="${GO_BIN:-/opt/homebrew/bin/go}"

if ! command -v "${MKFS_EXT4}" >/dev/null 2>&1; then
  MKFS_EXT4="$(command -v mkfs.ext4 || true)"
fi
if [ -z "${MKFS_EXT4}" ]; then
  echo "ERROR: mkfs.ext4 not found. Install e2fsprogs (brew install e2fsprogs)." >&2
  exit 1
fi

mkdir -p "${CACHE_DIR}/apks" "${GOLDEN_DIR}" "${CERTS_DIR}"

# 1. Generate local Sentinel Root CA if missing
CA_KEY="${CERTS_DIR}/sentinel-ca.key"
CA_CERT="${CERTS_DIR}/sentinel-ca.pem"
if [ ! -f "${CA_KEY}" ] || [ ! -f "${CA_CERT}" ]; then
  echo "[image-builder] Generating Sentinel local Root CA..."
  openssl req -x509 -newkey rsa:2048 -nodes \
    -keyout "${CA_KEY}" \
    -out "${CA_CERT}" \
    -days 365 \
    -subj "/CN=Enterprise-PA-Sentinel-Root-CA/O=EnterprisePA" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=critical,digitalSignature,cRLSign,keyCertSign" 2>/dev/null
  chmod 600 "${CA_KEY}"
fi

# 2. Cross-compile static Linux ARM64 agentd
echo "[image-builder] Building static Linux ARM64 agentd..."
(
  cd "${ROOT_DIR}/go"
  CGO_ENABLED=0 GOOS=linux GOARCH=arm64 "${GO_BIN}" build -ldflags="-s -w" \
    -o "${WORK_DIR}/agentd" ./cmd/agentd
)

# 3. Fetch Alpine minirootfs & APKINDEX (cached)
MINIROOTFS_TAR="${CACHE_DIR}/alpine-minirootfs-${ALPINE_VERSION}-aarch64.tar.gz"
if [ ! -f "${MINIROOTFS_TAR}" ]; then
  echo "[image-builder] Downloading Alpine ${ALPINE_VERSION} aarch64 minirootfs..."
  curl -fsSL "${ALPINE_MIRROR}/releases/aarch64/alpine-minirootfs-${ALPINE_VERSION}-aarch64.tar.gz" -o "${MINIROOTFS_TAR}"
fi

APKINDEX_TAR="${CACHE_DIR}/APKINDEX-main.tar.gz"
if [ ! -f "${APKINDEX_TAR}" ]; then
  echo "[image-builder] Downloading Alpine ${ALPINE_BRANCH} main APKINDEX..."
  curl -fsSL "${ALPINE_MIRROR}/main/aarch64/APKINDEX.tar.gz" -o "${APKINDEX_TAR}"
fi
tar -xzf "${APKINDEX_TAR}" -C "${WORK_DIR}" APKINDEX

# 4. Download linux-virt kernel APK & extract uncompressed ARM64 Image + modules
KERNEL_APK_NAME="$(node "${BUILDER_DIR}/resolve_apks.mjs" resolve-apks "${WORK_DIR}/APKINDEX" linux-virt | grep '^linux-virt-')"
KERNEL_APK="${CACHE_DIR}/apks/${KERNEL_APK_NAME}"
if [ ! -f "${KERNEL_APK}" ]; then
  echo "[image-builder] Downloading ${KERNEL_APK_NAME}..."
  curl -fsSL "${ALPINE_MIRROR}/main/aarch64/${KERNEL_APK_NAME}" -o "${KERNEL_APK}"
fi

mkdir -p "${WORK_DIR}/kernel"
tar -xzf "${KERNEL_APK}" -C "${WORK_DIR}/kernel" 2>/dev/null || true
node "${BUILDER_DIR}/resolve_apks.mjs" extract-zboot \
  "${WORK_DIR}/kernel/boot/vmlinuz-virt" \
  "${GOLDEN_DIR}/vmlinux-Image"

KVER="$(ls "${WORK_DIR}/kernel/lib/modules" | head -n 1)"
echo "[image-builder] Kernel version: ${KVER}"

# 5. Prepare rootfs directory
ROOTFS_DIR="${WORK_DIR}/rootfs"
mkdir -p "${ROOTFS_DIR}"
tar -xzf "${MINIROOTFS_TAR}" -C "${ROOTFS_DIR}"

# Resolve and extract guest packages (bash, curl, jq, coreutils, procps-ng, ca-certificates-bundle, nodejs)
GUEST_PKGS=(bash curl jq coreutils procps-ng ca-certificates-bundle openssl nodejs)
echo "[image-builder] Resolving guest APKs: ${GUEST_PKGS[*]}..."
RESOLVED_APKS=()
while IFS= read -r line; do
  [ -n "${line}" ] && RESOLVED_APKS+=("${line}")
done < <(node "${BUILDER_DIR}/resolve_apks.mjs" resolve-apks "${WORK_DIR}/APKINDEX" "${GUEST_PKGS[@]}")

for apk in "${RESOLVED_APKS[@]}"; do
  dest="${CACHE_DIR}/apks/${apk}"
  if [ ! -f "${dest}" ]; then
    curl -fsSL "${ALPINE_MIRROR}/main/aarch64/${apk}" -o "${dest}"
  fi
  tar -xzf "${dest}" -C "${ROOTFS_DIR}" --exclude='.PKGINFO' --exclude='.SIGN.*' --exclude='.pre-*' --exclude='.post-*' --exclude='.trigger' 2>/dev/null || true
done

# 6. Install agentd, Sentinel CA, /sbin/init, and /home/agent workspace
mkdir -p "${ROOTFS_DIR}/usr/local/bin" \
         "${ROOTFS_DIR}/home/agent" \
         "${ROOTFS_DIR}/etc/ssl/certs" \
         "${ROOTFS_DIR}/usr/local/share/ca-certificates" \
         "${ROOTFS_DIR}/proc" "${ROOTFS_DIR}/sys" "${ROOTFS_DIR}/dev" \
         "${ROOTFS_DIR}/tmp" "${ROOTFS_DIR}/run" "${ROOTFS_DIR}/mnt"

cp "${WORK_DIR}/agentd" "${ROOTFS_DIR}/usr/local/bin/agentd"
chmod 0755 "${ROOTFS_DIR}/usr/local/bin/agentd"

# Trust Sentinel Root CA in OS bundle, curl, openssl, and Node
cp "${CA_CERT}" "${ROOTFS_DIR}/etc/ssl/certs/sentinel-ca.pem"
cp "${CA_CERT}" "${ROOTFS_DIR}/usr/local/share/ca-certificates/sentinel-ca.crt"
touch "${ROOTFS_DIR}/etc/ssl/certs/ca-certificates.crt"
cat "${CA_CERT}" >> "${ROOTFS_DIR}/etc/ssl/certs/ca-certificates.crt"
# Also append to /etc/ssl/cert.pem if present (Alpine curl/libssl uses /etc/ssl/cert.pem)
if [ -f "${ROOTFS_DIR}/etc/ssl/cert.pem" ] && [ ! -L "${ROOTFS_DIR}/etc/ssl/cert.pem" ]; then
  cat "${CA_CERT}" >> "${ROOTFS_DIR}/etc/ssl/cert.pem"
else
  rm -f "${ROOTFS_DIR}/etc/ssl/cert.pem"
  cp "${ROOTFS_DIR}/etc/ssl/certs/ca-certificates.crt" "${ROOTFS_DIR}/etc/ssl/cert.pem"
fi

# Profile & DNS (explicitly points to loopback; all outbound goes via HTTP_PROXY/vsock)
cat > "${ROOTFS_DIR}/etc/profile" <<'EOF'
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export HOME="/home/agent"
export HTTP_PROXY="http://127.0.0.1:8080"
export HTTPS_PROXY="http://127.0.0.1:8080"
export http_proxy="http://127.0.0.1:8080"
export https_proxy="http://127.0.0.1:8080"
export NO_PROXY="127.0.0.1,localhost"
export SSL_CERT_FILE="/etc/ssl/certs/ca-certificates.crt"
export CURL_CA_BUNDLE="/etc/ssl/certs/ca-certificates.crt"
export NODE_EXTRA_CA_CERTS="/etc/ssl/certs/sentinel-ca.pem"
EOF

cat > "${ROOTFS_DIR}/etc/hosts" <<'EOF'
127.0.0.1 localhost
::1 localhost
EOF

# Write /sbin/init (PID 1): mounts virtual filesystems, configures hostname & lo, supervises agentd
rm -f "${ROOTFS_DIR}/sbin/init"
cat > "${ROOTFS_DIR}/sbin/init" <<'EOF'
#!/bin/sh
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

mount -t proc proc /proc 2>/dev/null || true
mount -t sysfs sysfs /sys 2>/dev/null || true
mount -t devtmpfs devtmpfs /dev 2>/dev/null || true
mkdir -p /dev/pts /dev/shm /run /tmp /home/agent
mount -t devpts devpts /dev/pts 2>/dev/null || true
mount -t tmpfs -o size=256M tmpfs /dev/shm 2>/dev/null || true
mount -t tmpfs tmpfs /run 2>/dev/null || true
chmod 1777 /tmp /dev/shm

# Parse pa.hostname=<name> from kernel cmdline
HOST="pa-vm"
for arg in $(cat /proc/cmdline); do
  case "$arg" in
    pa.hostname=*) HOST="${arg#pa.hostname=}" ;;
  esac
done
hostname "$HOST"
echo "$HOST" > /etc/hostname

# Bring up loopback only (no external NIC — hardware air-gapped)
ip link set lo up 2>/dev/null || ifconfig lo 127.0.0.1 up 2>/dev/null || true

# Mount optional persistent user data volume (/dev/vdb) if attached
if [ -b /dev/vdb ]; then
  mount -t ext4 /dev/vdb /home/agent 2>/dev/null || true
fi

echo "[pa-init] hostname=${HOST} kernel=$(uname -r) ready; launching agentd"

# Supervise agentd while PID 1 stays alive to reap any orphaned background children
while true; do
  /usr/local/bin/agentd &
  AGENT_PID=$!
  wait "$AGENT_PID" || true
  sleep 0.2
done
EOF
chmod 0755 "${ROOTFS_DIR}/sbin/init"

# Pre-populate deterministic runtime cache asset (~180 MiB) so the Golden Image has substantial
# real allocated blocks on APFS for realistic CoW resource-reuse benchmarking (verify_02).
mkdir -p "${ROOTFS_DIR}/usr/share/pa-golden"
if [ ! -f "${CACHE_DIR}/runtime-bundle.bin" ]; then
  echo "[image-builder] Creating deterministic 180 MiB runtime bundle asset..."
  openssl rand -out "${CACHE_DIR}/runtime-bundle.bin" $((180 * 1024 * 1024))
fi
cp "${CACHE_DIR}/runtime-bundle.bin" "${ROOTFS_DIR}/usr/share/pa-golden/runtime-bundle.bin"

# 7. Build minimal initramfs.cpio.gz with busybox + virtio/vsock/ext4 modules
echo "[image-builder] Building initramfs.cpio.gz..."
INITRD_DIR="${WORK_DIR}/initrd"
mkdir -p "${INITRD_DIR}"/{bin,sbin,dev,proc,sys,newroot,lib/modules}
cp "${ROOTFS_DIR}/bin/busybox" "${INITRD_DIR}/bin/busybox"
chmod 0755 "${INITRD_DIR}/bin/busybox"
# Copy dynamic loader & musl libc needed by Alpine busybox
mkdir -p "${INITRD_DIR}/lib"
cp -a "${ROOTFS_DIR}"/lib/ld-musl-*.so.1 "${INITRD_DIR}/lib/"
for app in sh mount umount switch_root insmod mkdir mknod sleep cat ls echo; do
  ln -sf busybox "${INITRD_DIR}/bin/${app}"
done

MOD_SRC="${WORK_DIR}/kernel/lib/modules/${KVER}"
MODULES=(
  kernel/crypto/crc32c_generic.ko.gz
  kernel/lib/libcrc32c.ko.gz
  kernel/lib/crc16.ko.gz
  kernel/fs/mbcache.ko.gz
  kernel/fs/jbd2/jbd2.ko.gz
  kernel/fs/ext4/ext4.ko.gz
  kernel/drivers/virtio/virtio_mmio.ko.gz
  kernel/drivers/block/virtio_blk.ko.gz
  kernel/drivers/virtio/virtio_balloon.ko.gz
  kernel/drivers/char/hw_random/rng-core.ko.gz
  kernel/drivers/char/hw_random/virtio-rng.ko.gz
  kernel/net/vmw_vsock/vsock.ko.gz
  kernel/net/vmw_vsock/vmw_vsock_virtio_transport_common.ko.gz
  kernel/net/vmw_vsock/vmw_vsock_virtio_transport.ko.gz
)
for mod in "${MODULES[@]}"; do
  base="$(basename "${mod}" .gz)"
  gzip -dc "${MOD_SRC}/${mod}" > "${INITRD_DIR}/lib/modules/${base}"
done

cat > "${INITRD_DIR}/init" <<'EOF'
#!/bin/sh
/bin/busybox --install -s /bin
export PATH=/bin:/sbin
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devtmpfs devtmpfs /dev

insmod /lib/modules/crc32c_generic.ko
insmod /lib/modules/libcrc32c.ko
insmod /lib/modules/crc16.ko
insmod /lib/modules/mbcache.ko
insmod /lib/modules/jbd2.ko
insmod /lib/modules/ext4.ko
insmod /lib/modules/virtio_mmio.ko
insmod /lib/modules/virtio_blk.ko
insmod /lib/modules/virtio_balloon.ko
insmod /lib/modules/rng-core.ko
insmod /lib/modules/virtio-rng.ko
insmod /lib/modules/vsock.ko
insmod /lib/modules/vmw_vsock_virtio_transport_common.ko
insmod /lib/modules/vmw_vsock_virtio_transport.ko

i=0
while [ ! -b /dev/vda ] && [ $i -lt 50 ]; do
  usleep 50000
  i=$((i + 1))
done

if ! mount -t ext4 -o rw /dev/vda /newroot; then
  echo "[initrd] mount /dev/vda failed! /dev contents:"
  ls -la /dev/vd* /proc/filesystems
  sleep 5
fi
mount --move /dev /newroot/dev 2>/dev/null || umount /dev
umount /proc /sys
exec switch_root /newroot /sbin/init
EOF
chmod 0755 "${INITRD_DIR}/init"

(
  cd "${INITRD_DIR}"
  find . | cpio -o -H newc --quiet | gzip -9 > "${GOLDEN_DIR}/initramfs.cpio.gz"
)

# 8. Build ext4 rootfs.raw using mkfs.ext4 -d
echo "[image-builder] Creating ${ROOTFS_SIZE_MB} MiB ext4 Golden rootfs.raw..."
TMP_ROOTFS="${WORK_DIR}/rootfs.raw"
truncate -s "${ROOTFS_SIZE_MB}M" "${TMP_ROOTFS}"
"${MKFS_EXT4}" -q -F -L "pa-golden" -d "${ROOTFS_DIR}" "${TMP_ROOTFS}"
rm -f "${GOLDEN_DIR}/rootfs.raw"
mv -f "${TMP_ROOTFS}" "${GOLDEN_DIR}/rootfs.raw"
chmod 0444 "${GOLDEN_DIR}/rootfs.raw"

# Record metadata & SHA-256
SHA256="$(shasum -a 256 "${GOLDEN_DIR}/rootfs.raw" | awk '{print $1}')"
cat > "${GOLDEN_DIR}/manifest.json" <<EOF
{
  "arch": "arm64",
  "kernel_version": "${KVER}",
  "alpine_version": "${ALPINE_VERSION}",
  "rootfs_size_mb": ${ROOTFS_SIZE_MB},
  "rootfs_sha256": "${SHA256}",
  "kernel_path": "${GOLDEN_DIR}/vmlinux-Image",
  "initramfs_path": "${GOLDEN_DIR}/initramfs.cpio.gz",
  "rootfs_path": "${GOLDEN_DIR}/rootfs.raw",
  "ca_cert_path": "${CA_CERT}"
}
EOF

echo "[image-builder] Golden Image ready:"
ls -lh "${GOLDEN_DIR}"
cat "${GOLDEN_DIR}/manifest.json"
