#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BUILDER_DIR="${ROOT_DIR}/guest/image-builder"
BROWSER_CELL_DIR="${ROOT_DIR}/guest/browser-cell"
DATA_DIR="${PA_DATA_DIR:-${ROOT_DIR}/data}"
CACHE_DIR="${DATA_DIR}/cache/alpine"
GOLDEN_DIR="${DATA_DIR}/images/golden"
CERTS_DIR="${DATA_DIR}/certs"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pa-golden.XXXXXX")"
trap 'rm -rf "${WORK_DIR}"' EXIT

ALPINE_BRANCH="v3.21"
ALPINE_VERSION="3.21.10"
ALPINE_MIRROR="https://dl-cdn.alpinelinux.org/alpine/${ALPINE_BRANCH}"
ROOTFS_SIZE_MB="${PA_GOLDEN_SIZE_MB:-1536}"
MKFS_EXT4="${MKFS_EXT4:-/opt/homebrew/opt/e2fsprogs/sbin/mkfs.ext4}"
GO_BIN="${GO_BIN:-/opt/homebrew/bin/go}"

if ! command -v "${MKFS_EXT4}" >/dev/null 2>&1; then
  MKFS_EXT4="$(command -v mkfs.ext4 || true)"
fi
if [ -z "${MKFS_EXT4}" ]; then
  echo "ERROR: mkfs.ext4 not found. Install e2fsprogs (brew install e2fsprogs)." >&2
  exit 1
fi

mkdir -p "${CACHE_DIR}/apks/main" "${CACHE_DIR}/apks/community" "${GOLDEN_DIR}" "${CERTS_DIR}"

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

# 3. Fetch Alpine minirootfs & main+community APKINDEX (cached)
MINIROOTFS_TAR="${CACHE_DIR}/alpine-minirootfs-${ALPINE_VERSION}-aarch64.tar.gz"
if [ ! -f "${MINIROOTFS_TAR}" ]; then
  echo "[image-builder] Downloading Alpine ${ALPINE_VERSION} aarch64 minirootfs..."
  curl -fsSL "${ALPINE_MIRROR}/releases/aarch64/alpine-minirootfs-${ALPINE_VERSION}-aarch64.tar.gz" -o "${MINIROOTFS_TAR}"
fi

for repo in main community; do
  idx_tar="${CACHE_DIR}/APKINDEX-${repo}.tar.gz"
  if [ ! -f "${idx_tar}" ]; then
    echo "[image-builder] Downloading Alpine ${ALPINE_BRANCH} ${repo} APKINDEX..."
    curl -fsSL "${ALPINE_MIRROR}/${repo}/aarch64/APKINDEX.tar.gz" -o "${idx_tar}"
  fi
  tar -xzf "${idx_tar}" -C "${WORK_DIR}" APKINDEX
  mv "${WORK_DIR}/APKINDEX" "${WORK_DIR}/APKINDEX-${repo}"
done

# 4. Download linux-virt kernel APK & extract uncompressed ARM64 Image + modules
KERNEL_APK_NAME="$(node "${BUILDER_DIR}/resolve_apks.mjs" resolve-apks "main:${WORK_DIR}/APKINDEX-main" linux-virt | awk '$2 ~ /^linux-virt-/ {print $2; exit}')"
KERNEL_APK="${CACHE_DIR}/apks/main/${KERNEL_APK_NAME}"
if [ ! -f "${KERNEL_APK}" ]; then
  if [ -f "${CACHE_DIR}/apks/${KERNEL_APK_NAME}" ]; then
    cp "${CACHE_DIR}/apks/${KERNEL_APK_NAME}" "${KERNEL_APK}"
  else
    echo "[image-builder] Downloading ${KERNEL_APK_NAME}..."
    curl -fsSL "${ALPINE_MIRROR}/main/aarch64/${KERNEL_APK_NAME}" -o "${KERNEL_APK}"
  fi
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

# Resolve and download guest + Browser Cell APKs (parallel downloads for speed)
GUEST_PKGS=(
  bash curl jq coreutils procps-ng ca-certificates-bundle openssl nodejs
  chromium xvfb openbox x11vnc nss-tools font-dejavu util-linux dbus
)
echo "[image-builder] Resolving guest + Browser Cell APKs..."
APK_LIST="${WORK_DIR}/apk_list.txt"
node "${BUILDER_DIR}/resolve_apks.mjs" resolve-apks \
  "main:${WORK_DIR}/APKINDEX-main,community:${WORK_DIR}/APKINDEX-community" \
  "${GUEST_PKGS[@]}" > "${APK_LIST}"

PKG_COUNT="$(wc -l < "${APK_LIST}" | tr -d ' ')"
echo "[image-builder] Ensuring ${PKG_COUNT} APKs are cached (parallel fetch)..."

# Reuse any previously cached flat APKs from Stage 1
while read -r repo apk _size; do
  dest="${CACHE_DIR}/apks/${repo}/${apk}"
  if [ ! -f "${dest}" ] && [ -f "${CACHE_DIR}/apks/${apk}" ]; then
    cp "${CACHE_DIR}/apks/${apk}" "${dest}"
  fi
done < "${APK_LIST}"

export ALPINE_MIRROR CACHE_DIR
awk '{print $1, $2}' "${APK_LIST}" | xargs -P 8 -n 2 sh -c '
  repo="$1"; apk="$2"
  dest="${CACHE_DIR}/apks/${repo}/${apk}"
  if [ ! -f "${dest}" ]; then
    curl -fsSL "${ALPINE_MIRROR}/${repo}/aarch64/${apk}" -o "${dest}.tmp" && mv "${dest}.tmp" "${dest}"
  fi
' _

echo "[image-builder] Extracting ${PKG_COUNT} APKs into rootfs..."
while read -r repo apk _size; do
  tar -xzf "${CACHE_DIR}/apks/${repo}/${apk}" -C "${ROOTFS_DIR}" \
    --exclude='.PKGINFO' --exclude='.SIGN.*' --exclude='.pre-*' --exclude='.post-*' --exclude='.trigger' 2>/dev/null || true
done < "${APK_LIST}"

# 6. Install agentd, Browser Cell scripts, Sentinel CA, OS users, Chromium policy, /sbin/init
mkdir -p "${ROOTFS_DIR}/usr/local/bin" \
         "${ROOTFS_DIR}/home/agent/workspace" \
         "${ROOTFS_DIR}/home/agent/spaces" \
         "${ROOTFS_DIR}/var/lib/browser-cell/profile" \
         "${ROOTFS_DIR}/run/browser-cell" \
         "${ROOTFS_DIR}/etc/ssl/certs" \
         "${ROOTFS_DIR}/usr/local/share/ca-certificates" \
         "${ROOTFS_DIR}/etc/chromium/policies/managed" \
         "${ROOTFS_DIR}/proc" "${ROOTFS_DIR}/sys" "${ROOTFS_DIR}/dev" \
         "${ROOTFS_DIR}/tmp" "${ROOTFS_DIR}/run" "${ROOTFS_DIR}/mnt"

cp "${WORK_DIR}/agentd" "${ROOTFS_DIR}/usr/local/bin/agentd"
cp "${BROWSER_CELL_DIR}/supervisor.sh" "${ROOTFS_DIR}/usr/local/bin/browser-cell-supervisor.sh"
cp "${BROWSER_CELL_DIR}/browser-cell-start.sh" "${ROOTFS_DIR}/usr/local/bin/browser-cell-start.sh"
cp "${BROWSER_CELL_DIR}/browser-cell-restart.sh" "${ROOTFS_DIR}/usr/local/bin/browser-cell-restart.sh"
chmod 0755 \
  "${ROOTFS_DIR}/usr/local/bin/agentd" \
  "${ROOTFS_DIR}/usr/local/bin/browser-cell-supervisor.sh" \
  "${ROOTFS_DIR}/usr/local/bin/browser-cell-start.sh" \
  "${ROOTFS_DIR}/usr/local/bin/browser-cell-restart.sh"

# Add unprivileged agent (uid=1000) and isolated browser (uid=1001) users
grep -q '^agent:' "${ROOTFS_DIR}/etc/passwd" || echo "agent:x:1000:1000:Agent:/home/agent:/bin/sh" >> "${ROOTFS_DIR}/etc/passwd"
grep -q '^browser:' "${ROOTFS_DIR}/etc/passwd" || echo "browser:x:1001:1001:Browser Cell:/var/lib/browser-cell:/bin/sh" >> "${ROOTFS_DIR}/etc/passwd"
grep -q '^agent:' "${ROOTFS_DIR}/etc/group" || echo "agent:x:1000:" >> "${ROOTFS_DIR}/etc/group"
grep -q '^browser:' "${ROOTFS_DIR}/etc/group" || echo "browser:x:1001:" >> "${ROOTFS_DIR}/etc/group"

# Chromium enterprise managed policy: force Sentinel proxy, disable QUIC, suppress prompts
cat > "${ROOTFS_DIR}/etc/chromium/policies/managed/sentinel.json" <<'EOF'
{
  "ProxyMode": "fixed_servers",
  "ProxyServer": "http://127.0.0.1:8080",
  "QuicAllowed": false,
  "DefaultBrowserSettingEnabled": false,
  "PasswordManagerEnabled": false,
  "TranslateEnabled": false,
  "SyncDisabled": true,
  "MetricsReportingEnabled": false
}
EOF

# Trust Sentinel Root CA in OS bundle, curl, openssl, and Node
cp "${CA_CERT}" "${ROOTFS_DIR}/etc/ssl/certs/sentinel-ca.pem"
cp "${CA_CERT}" "${ROOTFS_DIR}/usr/local/share/ca-certificates/sentinel-ca.crt"
touch "${ROOTFS_DIR}/etc/ssl/certs/ca-certificates.crt"
cat "${CA_CERT}" >> "${ROOTFS_DIR}/etc/ssl/certs/ca-certificates.crt"
if [ -f "${ROOTFS_DIR}/etc/ssl/cert.pem" ] && [ ! -L "${ROOTFS_DIR}/etc/ssl/cert.pem" ]; then
  cat "${CA_CERT}" >> "${ROOTFS_DIR}/etc/ssl/cert.pem"
else
  rm -f "${ROOTFS_DIR}/etc/ssl/cert.pem"
  cp "${ROOTFS_DIR}/etc/ssl/certs/ca-certificates.crt" "${ROOTFS_DIR}/etc/ssl/cert.pem"
fi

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

# Write /sbin/init (PID 1): mounts virtual filesystems (/dev/shm >= 512M), sets ownership, launches agentd
rm -f "${ROOTFS_DIR}/sbin/init"
cat > "${ROOTFS_DIR}/sbin/init" <<'EOF'
#!/bin/sh
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

mount -t proc proc /proc 2>/dev/null || true
mount -t sysfs sysfs /sys 2>/dev/null || true
mount -t devtmpfs devtmpfs /dev 2>/dev/null || true
mkdir -p /dev/pts /dev/shm /run /tmp /home/agent/workspace /home/agent/spaces /var/lib/browser-cell/profile /run/browser-cell
mount -t devpts devpts /dev/pts 2>/dev/null || true
mount -t tmpfs -o size=512M tmpfs /dev/shm 2>/dev/null || true
mount -t tmpfs tmpfs /run 2>/dev/null || true
chmod 1777 /tmp /dev/shm

# Enforce strict Linux UID/GID isolation between agent (1000) and browser-cell (1001)
chown -R 1000:1000 /home/agent 2>/dev/null || true
chown -R 1001:1001 /var/lib/browser-cell 2>/dev/null || true
chmod 700 /var/lib/browser-cell /var/lib/browser-cell/profile 2>/dev/null || true
mkdir -p /run/browser-cell
chown 0:1001 /run/browser-cell 2>/dev/null || true
chmod 750 /run/browser-cell 2>/dev/null || true

# Enable unprivileged user namespaces for Chromium full sandbox
sysctl -w kernel.unprivileged_userns_clone=1 >/dev/null 2>&1 || true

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
  chown -R 1000:1000 /home/agent 2>/dev/null || true
fi

echo "[pa-init] hostname=${HOST} kernel=$(uname -r) shm=$(df -h /dev/shm | awk 'NR==2{print $2}') ready; launching agentd"

while true; do
  /usr/local/bin/agentd &
  AGENT_PID=$!
  wait "$AGENT_PID" || true
  sleep 0.2
done
EOF
chmod 0755 "${ROOTFS_DIR}/sbin/init"

# 7. Build minimal initramfs.cpio.gz with busybox + virtio/vsock/ext4 modules
echo "[image-builder] Building initramfs.cpio.gz..."
INITRD_DIR="${WORK_DIR}/initrd"
mkdir -p "${INITRD_DIR}"/{bin,sbin,dev,proc,sys,newroot,lib/modules}
cp "${ROOTFS_DIR}/bin/busybox" "${INITRD_DIR}/bin/busybox"
chmod 0755 "${INITRD_DIR}/bin/busybox"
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
echo "[image-builder] Creating ${ROOTFS_SIZE_MB} MiB ext4 Golden rootfs.raw (with Chromium Browser Cell)..."
TMP_ROOTFS="${WORK_DIR}/rootfs.raw"
truncate -s "${ROOTFS_SIZE_MB}M" "${TMP_ROOTFS}"
"${MKFS_EXT4}" -q -F -L "pa-golden" -d "${ROOTFS_DIR}" "${TMP_ROOTFS}"
rm -f "${GOLDEN_DIR}/rootfs.raw"
mv -f "${TMP_ROOTFS}" "${GOLDEN_DIR}/rootfs.raw"
chmod 0444 "${GOLDEN_DIR}/rootfs.raw"

SHA256="$(shasum -a 256 "${GOLDEN_DIR}/rootfs.raw" | awk '{print $1}')"
cat > "${GOLDEN_DIR}/manifest.json" <<EOF
{
  "arch": "arm64",
  "kernel_version": "${KVER}",
  "alpine_version": "${ALPINE_VERSION}",
  "browser_cell": true,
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
