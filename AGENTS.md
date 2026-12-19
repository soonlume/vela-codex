# AGENTS.md — Repository Guide for AI Coding Agents

This file gives coding agents (Codex, Antigravity, Claude Code, Cursor, etc.) a concise map of **Vela 2.0** (`soonlume/vela-codex`) and strict safety rules when reading, modifying, or deploying it.

## What This Repo Does

Vela 2.0 is a **local, zero-reverse-proxy** isolated launcher, multi-account quota value ledger, and `lmfpd` model fingerprint verifier for Windows Store Codex Desktop (`OpenAI.Codex`).

- **Control plane**: `http://127.0.0.1:18317` (`src/server.mjs` + `src/index.html`)
- **Fail-closed proxy bridge**: `http://127.0.0.1:17898` (returns `502` if upstream is down; never falls back to direct/main exit)
- **Want to deploy/configure Vela for a user?** Read and follow [`skills/vela-setup/SKILL.md`](./skills/vela-setup/SKILL.md) step by step.

## File Map

| Path | Responsibility |
| :--- | :--- |
| `src/server.mjs` | HTTP control plane (`Host`/`Origin`/`Sec-Fetch-Site` checks), `17898` proxy bridge (`CONNECT` CRLF check + timeouts), main-account `auth.json` vault, native Codex launcher (`NODE_USE_ENV_PROXY=1`), `curl --config -` health/quota checks, persistent value ledger (with in-place quota reset `#rN` archiving), OAuth InPrivate browser launcher |
| `src/fingerprint.mjs` | `lmfpd-sdk` numeric fingerprint probe + response header verifier (`response.model`, `x-codex-safety-buffering-*`, `x-codex-turn-state`) via `curl --config -` |
| `src/index.html` | Single-file 3-page UI: **控制台** (proxies, relays, IP replace, accounts, offline RFC 6238 TOTP), **收益账本** (cost/ROI/history), **测指纹** (manual single-run probe + hard stop + last 20 history) |
| `scripts/replace-ip.py` | Config-driven YAML updater for Clash/Mihomo and optional OpenWrt/Nikki routers (both flow- and block-style YAML, `shlex.quote` on SSH args, `mihomo -t` validation, auto-rollback) |
| `scripts/migrate-vela-threads.py` | Safe migrator (`--dry-run` first) moving legacy reverse-proxy `threads.model_provider` rows & JSONL headers back to native `openai` |
| `scripts/make-vela-ico.py` | Procedural pure-Python `.ico` generator (`assets/vela.ico`) |
| `scripts/launch-vela.ps1` / `.vbs` | Relative-path (`$PSScriptRoot`) silent desktop app-window launchers |
| `vela.config.example.json` | Sanitized config template (users copy to gitignored `vela.config.json`) |
| `docs/SECURITY.md` | Threat model, hardening details, and self-audit checklist |
| `docs/GUIDE.md` | Step-by-step human-readable beginner guide (setup + purchased-account login + 2FA + ledger + FAQ) |
| `tests/audit_and_test.py` | Syntax checks, YAML flow/block tests, verdict logic tests, icon/JSON checks, and secret/PII zero-leak scanner |
| `skills/vela-setup/` | Standalone, clean deployment & purchased-account onboarding Skill for AI Agents |

## Hard Rules (Never Violate)

1. **Zero secrets in Git or chat**: Never commit `vela.config.json`, `data/`, `proxies.json`, `usage-ledger.json`, `fingerprint-history.json`, `native-state.json`, `last-ip-backup.json`, `auth/`, `codex-main-backup/`, `*.bak*`, or real IPs/emails/tokens. Never ask users to paste account passwords, 2FA secrets, or `auth.json` into chat.
2. **Preserve fail-closed isolation**:
   - Always keep `NODE_USE_ENV_PROXY=1`, `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`, `GLOBAL_AGENT_*`, and `--proxy-server=${BRIDGE_URL}` when launching isolated Codex.
   - Never bypass the pre-launch circuit breaker (`ipCheck.ok && ipCheck.safe`).
   - Keep `Host`/`Origin`/`Sec-Fetch-Site` validation on `src/server.mjs` and `CONNECT` CRLF rejection on the `17898` bridge.
3. **Never leak tokens onto OS command lines**: Keep `curl.exe --config -` (stdin) for `Authorization: Bearer ...` headers in both `src/server.mjs` and `src/fingerprint.mjs`.
4. **Do not disrupt active sessions**: Never kill running Codex Desktop, restart Clash/Mihomo, or modify a user's main exit node without explicit approval.
5. **Respect user disk conventions**: Never hardcode drive letters or user paths (`C:\Users\...`). Honor `dataDir`, `tempDir`, `codexHome`, and `VELA_CONFIG`.
6. **Honest risk reporting**: Never promise "zero ban risk." Explain clearly that IP isolation prevents cross-contamination, while account origin, proxy IP reputation, and shared `.codex` local device IDs still matter.

## Required Verification Before Finishing Any Change

```powershell
npm run check
npm test
```

If you touch `src/server.mjs`, also run an isolated smoke test on ephemeral ports (never against a user's live `18317`/`17898` instance) verifying `Host` rebinding returns `403`, cross-origin `POST` returns `403`, protected IP is rejected with `400`, and malformed `CONNECT` is rejected.
