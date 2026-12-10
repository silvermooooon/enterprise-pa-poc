#!/bin/sh
# Restarts Chromium cleanly inside the running browser-ns via supervisor.sh
# (verifying flock + SingletonLock/Socket/Cookie cleanup + Preferences repair + session restore).
set -eu

NS_PID_FILE="/run/browser-cell/ns.pid"
if [ ! -f "${NS_PID_FILE}" ]; then
  exec /usr/local/bin/browser-cell-start.sh
fi
NS_PID="$(cat "${NS_PID_FILE}")"
if ! kill -0 "${NS_PID}" 2>/dev/null; then
  rm -f "${NS_PID_FILE}"
  exec /usr/local/bin/browser-cell-start.sh
fi

nsenter --net="/proc/${NS_PID}/ns/net" \
  su -s /bin/sh browser -c "/usr/local/bin/browser-cell-supervisor.sh"
