# Browser Cell (Stage 2 Target)

Isolated Chromium Browser Cell (`Xorg-dummy/Xvfb + Openbox + Chromium with full sandbox/AppArmor userns + noVNC/KasmVNC`), paired with host-side `go/cmd/cdp-proxy/` for dual-plane takeover mutex (`-32099 CONTROL_OWNED_BY_HUMAN`) and `Network.*ExtraInfo` cookie scrubbing.

Implemented in Stage 2 alongside `ts/verify/verify_06_browser_takeover.ts`.
