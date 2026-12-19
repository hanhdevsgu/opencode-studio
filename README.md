# OpenCode Studio

Standalone Electron desktop wrapper for **OpenCode** that renders the **100% native OpenCode Web UI** full-screen, with a compact floating top-right control pill for **Auto IP Rotation (Cloudflare WARP / HTTP / SOCKS5)** and a **1-click `AGENTS.md` toggle & editor**.

## Features

- **100% Native OpenCode UI**: Full-screen embedded OpenCode workspace with automatic local `service.json` token authentication (no manual pairing screen).
- **Isolated Profile**: Uses dedicated `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, and `XDG_STATE_HOME` under `~/.opencode-studio` so it never collides with other OpenCode installs.
- **Auto IP Rotation on Rate Limit**:
  - Watches `opencode-cli` logs for `429`, `403` limit/quota errors, `FreeTierError`, and `too many requests` (with a `20s` cooldown guard).
  - Supports **Cloudflare WARP (`warp-cli`)** auto disconnect/reconnect, **HTTP/HTTPS/SOCKS4/SOCKS5 Proxy Pool** (round-robin or random), or **Proxy -> WARP Fallback**, plus scheduled rotation and TCP latency probing.
- **`AGENTS.md` Toggle & File Loader**:
  - 1-click ON/OFF toggle switch right on the floating pill.
  - Paste or load `.md`/`.txt` files into `AGENTS.md` for this app only; toggling OFF disables `AGENTS.md` without losing your saved draft.

## Requirements

- Node.js 20+
- `opencode-cli` installed (auto-detected from `OPENCODE_CLI_PATH`, `OpenCode-Official`, `OpenCode`, or `PATH`)
- Optional: Cloudflare WARP (`warp-cli`) for WARP rotation

## Run Locally

```bash
npm install
npm test
npm start
```
