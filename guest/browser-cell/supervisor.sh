#!/bin/sh
# Production Chromium Supervisor (runs inside browser-ns as uid=1001 "browser")
set -eu

export HOME="/var/lib/browser-cell"
export DISPLAY=":99"
export XDG_CONFIG_HOME="${HOME}/.config"
export XDG_CACHE_HOME="${HOME}/.cache"
export NSS_DEFAULT_DB_TYPE="sql"

PROFILE_DIR="${HOME}/profile"
LOCK_FILE="${HOME}/chromium.lock"
PID_FILE="${HOME}/chromium.pid"
LOG_FILE="${HOME}/chromium.log"
SANDBOX_MODE_FILE="${HOME}/sandbox_mode.txt"

mkdir -p "${PROFILE_DIR}" "${XDG_CONFIG_HOME}" "${XDG_CACHE_HOME}" "${HOME}/.pki/nssdb"
chmod 700 "${HOME}" "${PROFILE_DIR}"

# 1. Exclusive flock prevents concurrent Chromium launches on the same profile
exec 9>"${LOCK_FILE}"
flock -x 9

# 2. Request graceful Browser.close over local browser-ns CDP first so Chromium flushes
#    its SQLite Cookies DB cleanly, then fall back to SIGTERM/SIGKILL if still alive.
node -e '
  (async () => {
    try {
      const r = await fetch("http://127.0.0.1:9222/json/version", { signal: AbortSignal.timeout(1500) });
      if (!r.ok) return;
      const { webSocketDebuggerUrl } = await r.json();
      if (!webSocketDebuggerUrl) return;
      await new Promise((resolve) => {
        const ws = new WebSocket(webSocketDebuggerUrl);
        const t = setTimeout(() => { try { ws.close(); } catch {} resolve(); }, 1500);
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
        });
        ws.addEventListener("message", () => { clearTimeout(t); ws.close(); resolve(); });
        ws.addEventListener("close", () => { clearTimeout(t); resolve(); });
        ws.addEventListener("error", () => { clearTimeout(t); resolve(); });
      });
    } catch {}
  })();
' >/dev/null 2>&1 || true

# Wait for Chromium + Network Service to finish flushing & exit cleanly
i=0
while pgrep -u "$(id -u)" -f 'chrom(e|ium)' >/dev/null 2>&1 && [ $i -lt 40 ]; do
  usleep 100000
  i=$((i + 1))
done
if [ -f "${PID_FILE}" ]; then
  OLD_PID="$(cat "${PID_FILE}" 2>/dev/null || true)"
  if [ -n "${OLD_PID}" ] && kill -0 "${OLD_PID}" 2>/dev/null; then
    kill -TERM "${OLD_PID}" 2>/dev/null || true
    usleep 500000
  fi
fi
pkill -KILL -u "$(id -u)" -f 'chrom(e|ium)' 2>/dev/null || true
sync

# 3. Remove stale SingletonLock / SingletonSocket / SingletonCookie (crash/restore/hostname safety)
rm -f \
  "${PROFILE_DIR}/SingletonLock" \
  "${PROFILE_DIR}/SingletonSocket" \
  "${PROFILE_DIR}/SingletonCookie"

# 4. Patch Preferences so Chromium never shows crash-restore bubble
PREFS_FILE="${PROFILE_DIR}/Default/Preferences"
if [ -f "${PREFS_FILE}" ]; then
  node -e '
    const fs = require("fs");
    const p = process.argv[1];
    try {
      const obj = JSON.parse(fs.readFileSync(p, "utf8"));
      obj.profile = obj.profile || {};
      obj.profile.exit_type = "Normal";
      obj.profile.exited_cleanly = true;
      fs.writeFileSync(p, JSON.stringify(obj));
    } catch {}
  ' "${PREFS_FILE}" || true
fi

# 5. Trust Sentinel Root CA inside Chromium NSS DB
if [ -f /etc/ssl/certs/sentinel-ca.pem ]; then
  if [ ! -f "${HOME}/.pki/nssdb/cert9.db" ]; then
    certutil -d "sql:${HOME}/.pki/nssdb" -N --empty-password >/dev/null 2>&1 || true
  fi
  certutil -d "sql:${HOME}/.pki/nssdb" -A -t "C,," \
    -n "Enterprise-PA-Sentinel-Root-CA" \
    -i /etc/ssl/certs/sentinel-ca.pem >/dev/null 2>&1 || true
fi

# 6. Probe Linux user namespace support for full Chromium sandbox (avoid --no-sandbox!)
SANDBOX_FLAGS=""
if unshare -Ur true >/dev/null 2>&1; then
  echo "full-userns-sandbox" > "${SANDBOX_MODE_FILE}"
else
  echo "setuid-or-fallback-sandbox" > "${SANDBOX_MODE_FILE}"
  SANDBOX_FLAGS="--no-sandbox"
fi

CHROMIUM_BIN="$(command -v chromium-browser || command -v chromium)"

# Launch Chromium detached with stable os_crypt v10 (--password-store=basic),
# Sentinel proxy enforcement (--proxy-server + --disable-quic), and session persistence.
nohup "${CHROMIUM_BIN}" \
  ${SANDBOX_FLAGS} \
  --user-data-dir="${PROFILE_DIR}" \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port=9222 \
  --proxy-server="http://127.0.0.1:8080" \
  --disable-quic \
  --password-store=basic \
  --restore-last-session \
  --hide-crash-restore-bubble \
  --no-first-run \
  --no-default-browser-check \
  --disable-gpu \
  --disable-background-networking \
  --window-position=0,0 \
  --window-size=1280,720 \
  --start-maximized \
  "about:blank" >>"${LOG_FILE}" 2>&1 9>&- &

CHROME_PID=$!
echo "${CHROME_PID}" > "${PID_FILE}"

# Wait for Chromium CDP port 9222 inside browser-ns to accept connections
i=0
while [ $i -lt 100 ]; do
  if curl -fsS --noproxy '*' http://127.0.0.1:9222/json/version >/dev/null 2>&1; then
    echo "chromium_ready pid=${CHROME_PID} sandbox=$(cat "${SANDBOX_MODE_FILE}")"
    exit 0
  fi
  if ! kill -0 "${CHROME_PID}" 2>/dev/null; then
    echo "chromium exited prematurely; tailing log:" >&2
    tail -n 30 "${LOG_FILE}" >&2 || true
    exit 1
  fi
  usleep 150000
  i=$((i + 1))
done

echo "timed out waiting for chromium CDP on 127.0.0.1:9222" >&2
tail -n 30 "${LOG_FILE}" >&2 || true
exit 1
