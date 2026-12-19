# OpenCode Studio

Standalone Electron desktop wrapper for **OpenCode** featuring an animated glassmorphism UI, an isolated profile directory (`~/.opencode-studio`), and built-in HTTP/SOCKS5 proxy + Cloudflare WARP IP rotation.

## Features

- **Isolated OpenCode Profile**: Uses dedicated `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, and `XDG_STATE_HOME` under `~/.opencode-studio` so it never collides with other OpenCode installs.
- **Embedded OpenCode Web Workspace**: Spawns `opencode-cli` (`opencode serve --hostname 127.0.0.1 --port <port>`) and embeds the live UI directly inside the app.
- **IP & Proxy Rotator**:
  - Supports `http://`, `https://`, `socks4://`, and `socks5://` proxy pools (with optional credentials).
  - Round-robin or random rotation, manual 1-click rotate, and configurable auto-rotate interval.
  - TCP latency probe and public egress IP checker.
  - Optional `warp-cli` status & reconnect integration when Cloudflare WARP CLI is installed.
- **In-App Config & `AGENTS.md` Editor**: Edit `opencode.json` and `AGENTS.md` for this isolated profile and restart the server with one click.

## Requirements

- Node.js 20+
- `opencode-cli` installed (auto-detected from `OPENCODE_CLI_PATH`, `OpenCode-Official`, `OpenCode`, or `PATH`)

## Run Locally

```bash
npm install
npm test
npm start
```
