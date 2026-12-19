# Vela 2.0

**Zero-reverse-proxy isolated launcher, multi-account quota value ledger, and `lmfpd` model fingerprint verifier for Codex Desktop on Windows.**

> 🇨🇳 **中文完整文档：[README.md](./README.md)** · **Beginner Walkthrough (Chinese): [docs/GUIDE.md](./docs/GUIDE.md)** · **AI Agent Setup Skill: [skills/vela-setup/SKILL.md](./skills/vela-setup/SKILL.md)** · [AGENTS.md](./AGENTS.md) · [Security Policy](./docs/SECURITY.md)

## Why Vela?

Most multi-account Codex setups rely on local API reverse proxies, which introduce extra protocol fingerprints and maintenance overhead. **Vela 2.0** launches the **official Windows Store Codex Desktop** directly against your isolated HTTP/Mihomo proxy bridge (`127.0.0.1:17898` with `NODE_USE_ENV_PROXY=1`), keeping your existing `.codex` projects, threads, MCP servers, and skills intact while preventing traffic from falling back to your main residential IP.

## Key Features

- **Zero-Reverse-Proxy Isolated Launch**: Spawns official `OpenAI.Codex\app\ChatGPT.exe` with `HTTP_PROXY`/`HTTPS_PROXY`/`NODE_USE_ENV_PROXY=1` pointing to a fail-closed local bridge (`127.0.0.1:17898`). Pre-launch circuit breaker refuses to start if the proxy is down or matches `mainProtectedIp`.
- **Main Account Vault**: Automatically backs up your primary `auth.json` to `./data/codex-main-backup/auth.json` before switching to any disposable account, with one-click restore.
- **Hot IP & Relay Switching (`scripts/replace-ip.py`)**: Config-driven YAML updater supporting both single-line flow-style and multi-line block-style Clash/Mihomo profiles (plus optional OpenWrt/Nikki routers over SSH/SFTP with `mihomo -t` validation and automatic rollback).
- **In-Browser Offline 2FA (`RFC 6238`)**: Pure WebCrypto HMAC-SHA1 TOTP generator for account card strings (`email----password----totp_secret`) — nothing leaves your browser.
- **Persistent Quota Value & Profit Ledger**: Tracks every added, banned, and deleted account, automatically archives peaks on in-place quota resets (`#r1`, `#r2`, ...) without double-counting or losing history, and computes net profit and ROI against your configurable official Plus benchmark.
- **Model Fingerprint & Degrade Checker (`lmfpd-sdk`)**: Manual single-click probe through the isolated bridge combining numeric fingerprint ranking (`lmfpd-sdk@0.3.0`) with raw response headers (`response.model`, `x-codex-safety-buffering-*`, `x-codex-turn-state`).

## Quick Start

```powershell
git clone https://github.com/soonlume/vela-codex.git
cd vela-codex
npm install
Copy-Item vela.config.example.json vela.config.json
# Edit vela.config.json with your own proxy/Clash/protected IP settings
npm start
```

Or double-click `scripts/launch-vela.vbs` to start silently and open Vela in an Edge/Chrome app window.

## Security & Privacy

- All runtime secrets, account credentials, ledgers, and `lmfpd` caches stay strictly inside `./data/` (gitignored).
- Local control plane (`127.0.0.1:18317`) validates `Host`, `Origin`, and `Sec-Fetch-Site` against DNS rebinding and cross-site CSRF.
- Bearer tokens for health checks and fingerprint probes are passed via `curl.exe --config -` (stdin), never in OS process command-line arguments.
- See [docs/SECURITY.md](./docs/SECURITY.md) for the full threat model and audit checklist.

## Disclaimer

For personal network isolation, reliability diagnostics, and account safety research only. Follow OpenAI's and your proxy provider's terms of service.

## License

[MIT](./LICENSE)
