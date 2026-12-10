#!/bin/sh
# Launches the isolated Browser Cell inside its own Linux network namespace (browser-ns)
# and dedicated OS user (browser, uid=1001). Invoked as root by agentd RPC.
set -eu

CELL_HOME="/var/lib/browser-cell"
CELL_RUN="/run/browser-cell"
NS_PID_FILE="${CELL_RUN}/ns.pid"

mkdir -p "${CELL_HOME}/profile" "${CELL_RUN}"
chown -R 1001:1001 "${CELL_HOME}"
chmod 700 "${CELL_HOME}" "${CELL_HOME}/profile"
chown 0:1001 "${CELL_RUN}"
chmod 750 "${CELL_RUN}"

# Ensure /dev/shm is mounted with >= 512M
if ! df -m /dev/shm 2>/dev/null | awk 'NR==2{exit ($2 < 500)}'; then
  mount -o remount,size=512M /dev/shm 2>/dev/null || true
fi

# If browser-ns is already running and Chromium is healthy, just return ready
if [ -f "${NS_PID_FILE}" ]; then
  NS_PID="$(cat "${NS_PID_FILE}" 2>/dev/null || true)"
  if [ -n "${NS_PID}" ] && kill -0 "${NS_PID}" 2>/dev/null; then
    if nsenter --net="/proc/${NS_PID}/ns/net" curl -fsS --noproxy '*' http://127.0.0.1:9222/json/version >/dev/null 2>&1; then
      echo "browser_cell_already_running ns_pid=${NS_PID}"
      exit 0
    fi
    exec /usr/local/bin/browser-cell-restart.sh
  fi
fi

# Start persistent isolated network namespace holding:
#  - loopback only (isolated from agent root netns!)
#  - agentd --browser-bridge (Unix sockets in /run/browser-cell + 127.0.0.1:8080 -> host vsock:5001)
#  - Xvfb :99 + Openbox + x11vnc (as uid=1001 browser)
#  - Chromium via supervisor.sh (as uid=1001 browser)
nohup unshare --net /bin/sh -c '
  set -eu
  echo $$ > /run/browser-cell/ns.pid
  ip link set lo up 2>/dev/null || ifconfig lo 127.0.0.1 up

  # Start pure-Go browser-ns Unix<->TCP + vsock egress bridge
  /usr/local/bin/agentd --browser-bridge \
    --cdp-sock /run/browser-cell/cdp.sock \
    --vnc-sock /run/browser-cell/vnc.sock \
    --cdp-target 127.0.0.1:9222 \
    --vnc-target 127.0.0.1:5900 \
    --proxy-listen 127.0.0.1:8080 \
    --egress-port 5001 >>/run/browser-cell/bridge.log 2>&1 &

  # Start Xvfb :99 (1280x720x24) as uid=1001 browser
  su -s /bin/sh browser -c "exec Xvfb :99 -screen 0 1280x720x24 -ac -nolisten tcp" >>/var/lib/browser-cell/xvfb.log 2>&1 &

  # Wait for X11 socket
  i=0
  while [ ! -S /tmp/.X11-unix/X99 ] && [ $i -lt 50 ]; do
    usleep 100000
    i=$((i + 1))
  done

  # Start lightweight Openbox window manager + x11vnc bound strictly to browser-ns 127.0.0.1:5900
  su -s /bin/sh browser -c "export HOME=/var/lib/browser-cell DISPLAY=:99; exec openbox" >>/var/lib/browser-cell/openbox.log 2>&1 &

  su -s /bin/sh browser -c "export HOME=/var/lib/browser-cell DISPLAY=:99; exec x11vnc -display :99 -rfbport 5900 -listen 127.0.0.1 -forever -shared -nopw -noxdamage -wait 10 -defer 10" \
    >>/var/lib/browser-cell/x11vnc.log 2>&1 &

  # Keep the network namespace anchor process alive indefinitely
  while true; do
    sleep 3600
  done
' >/run/browser-cell/ns-boot.log 2>&1 &

# Wait for ns.pid and both /run/browser-cell sockets + Xvfb + x11vnc
i=0
while [ ! -f "${NS_PID_FILE}" ] && [ $i -lt 50 ]; do
  usleep 100000
  i=$((i + 1))
done
NS_PID="$(cat "${NS_PID_FILE}")"

i=0
while [ $i -lt 80 ]; do
  if [ -S /run/browser-cell/cdp.sock ] && [ -S /run/browser-cell/vnc.sock ] && \
     nsenter --net="/proc/${NS_PID}/ns/net" sh -c 'nc -z 127.0.0.1 5900' 2>/dev/null; then
    break
  fi
  usleep 100000
  i=$((i + 1))
done

# Launch supervised Chromium inside browser-ns as uid=1001 browser
nsenter --net="/proc/${NS_PID}/ns/net" \
  su -s /bin/sh browser -c "/usr/local/bin/browser-cell-supervisor.sh"
