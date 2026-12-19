---
name: vela-setup
description: Deploy, configure, verify, and troubleshoot Vela 2.0 (zero-reverse-proxy isolated Codex Desktop launcher, Clash/Mihomo listener isolation, hot IP/relay switching, purchased-account card-string/2FA login onboarding, quota value ledger, and lmfpd fingerprint verification) on Windows. Use when a user asks an AI agent to set up Vela, isolate a secondary/purchased Codex account from their main IP, migrate from an old reverse-proxy setup, or safely log in a newly purchased account.
---

# Vela 2.0 Setup & Account Onboarding Skill

Use this standalone Skill to deploy **Vela 2.0** (`https://github.com/soonlume/vela-codex`) cleanly from scratch, configure isolated Clash/Mihomo routing, and guide the user safely through **purchased account login, 2FA, health checks, cost bookkeeping, and fingerprint verification**.

> **Zero-leak rule (highest priority)**:
> - **NEVER** ask the user to paste passwords, 2FA secrets, card strings (`邮箱----密码----2FA密钥`), proxy passwords, SSH passwords, or `auth.json` into chat.
> - Tell the user to enter sensitive credentials **only** inside Vela's local UI (`http://127.0.0.1:18317`) or their local gitignored `vela.config.json`.
> - **NEVER** hardcode personal IPs, emails, tokens, or drive letters into tracked files.

---

## Step 0 — Pre-flight Audit & Confirm User Intent

Before modifying any file or restarting any service, inspect the environment read-only and confirm:

1. **OS & prerequisites** (PowerShell):
   - Windows 10/11 with Store Codex Desktop installed:
     `Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object Name, Version, InstallLocation`
   - `node -v` (`>= 20`, recommend `22+`)
   - `python --version` (`>= 3.10`)
   - `curl.exe --version` (built into Windows 10/11)
2. **Choose install directory & disk rule**:
   - Ask the user which directory to install into (e.g. `D:\vela` or another non-system drive if they want zero system-drive writes).
   - If the user avoids `C:` writes, set `$env:TEMP`, `$env:TMP`, and `$env:npm_config_cache` on the chosen drive **and** set `dataDir` / `tempDir` in `vela.config.json`.
3. **Check whether Clash Verge / Mihomo is currently running** and whether the user is actively using Codex right now:
   - Never restart Clash/Mihomo or kill an active Codex turn without explicit approval.
4. **Identify the user's protected main IP** (`mainProtectedIp`):
   - Ask the user for (or verify with permission via `curl.exe -s https://api.ipify.org`) the exit IP used by their **main** Codex account so Vela's circuit breaker strictly forbids routing disposable accounts through it.
5. **Check if upgrading from a legacy reverse proxy** (e.g. `CLIProxyAPI` / `model_provider = "vela"`):
   - If `~\.codex\config.toml` contains `model_provider = "vela"`, schedule Step 3b (safe migration with `--dry-run` first).

---

## Step 1 — Isolate a Dedicated Clash / Mihomo Listener (Never Touch Main Exit)

Read [`references/clash-template.yaml`](./references/clash-template.yaml) for the clean minimal YAML snippet.

1. Locate the user's Clash Verge / Mihomo profile YAML (typically `%APPDATA%\io.github.clash-verge-rev.clash-verge-rev\profiles\<profile>.yaml`) and **back it up first** (outside Git).
2. Add:
   - A dedicated `listeners` entry named `codex-isolated` (mixed proxy on `127.0.0.1:17899`, bound directly to the isolated residential node — **never** to a main `url-test` / `fallback` / default group).
   - A dedicated residential SOCKS5/HTTP node (e.g. `Isolated-Res`) with `dialer-proxy` pointing to a fast relay node in the user's existing `proxies` list (do **not** alter the user's main node or main strategy group).
3. Validate offline **without disrupting running traffic**:
   ```powershell
   & "<path-to-verge-mihomo.exe>" -t -d "<clash-config-dir>" -f "<profile.yaml>"
   ```
   Abort and restore backup immediately if validation fails.
4. Verify the isolated port works **only after** the user allows reloading/refreshing Clash:
   ```powershell
   curl.exe -fsS --max-time 10 -x http://127.0.0.1:17899 https://api.ipify.org
   ```
   Confirm the returned IP **differs** from `mainProtectedIp`.

> Optional OpenWrt / Nikki router sync: only enable `router.enabled: true` in `vela.config.json` when the user explicitly provides router host/paths. Recommend supplying secrets via environment variables (`VELA_ROUTER_PASS`, `VELA_ROUTER_API_TOKEN`) and configuring `router.knownHostsPath` for strict SSH host-key verification.

---

## Step 2 — Clone, Install & Configure Vela 2.0

```powershell
git clone https://github.com/soonlume/vela-codex.git "<install-dir>"
Set-Location "<install-dir>"
# Optional: keep npm cache on your preferred drive
# $env:npm_config_cache = "<drive>:\Cache\npm"
npm install --no-audit --no-fund
Copy-Item vela.config.example.json vela.config.json
```

Fill `vela.config.json` (gitignored) with the user's values:

| Key | Value to set |
| :--- | :--- |
| `mainProtectedIp` | User's protected main account exit IP (critical for hard circuit breaker!) |
| `mainProtectedNode` | Name of the main proxy node in Clash YAML (prevents accidental overwrite) |
| `dataDir` | `"./data"` (or dedicated path on non-C drive) |
| `tempDir` | Dedicated temp path (e.g. `"D:\\Temp\\vela-tmp"`) |
| `defaultProxies` | `[{ "id": "clash", "name": "Local Clash", "url": "http://127.0.0.1:17899", "builtin": true }]` (add router entry only if user has one) |
| `clash.profilePath` | Full path to the user's Clash YAML profile |
| `clash.dir` | Clash Verge config directory |
| `clash.mihomoBin` | Full path to `verge-mihomo.exe` |
| `clash.listenerName` | `"codex-isolated"` |
| `clash.preferredRelays` | Optional array restricting the relay strip pills; leave `[]` to auto-discover |
| `cliProxyApi.enabled` / `exePath` / `configPath` | Optional. Required **only** if using the built-in one-click 「+ 添加新号」 OAuth login helper or optional local reverse proxy. Download official [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) separately if desired. |

Run built-in self-checks before starting:

```powershell
npm run check
npm test
npm run build:icon
```

Optional desktop shortcut (silent app window): point a shortcut to `<install-dir>\scripts\launch-vela.vbs` using `<install-dir>\assets\vela.ico`.

---

## Step 3 — Legacy Reverse-Proxy Migration (Only If Applicable)

### 3a. Skip if fresh install
If the user has never modified `~\.codex\config.toml` to use a custom `model_provider` (like `"vela"`), skip directly to Step 4.

### 3b. Migrate existing threads back to native `openai`
Make sure Codex Desktop is closed (with user approval), then **always dry-run first**:

```powershell
python scripts/migrate-vela-threads.py --dry-run
# Only after reviewing the JSON summary:
python scripts/migrate-vela-threads.py
```

The script automatically backs up `state_5.sqlite`, `config.toml`, and affected rollout `.jsonl` files, updates `model_provider` to `'openai'`, cleans `config.toml`, and runs `PRAGMA integrity_check`.

---

## Step 4 — Start Vela & Verify Circuit Breaker

1. Start Vela via `scripts\launch-vela.vbs` (or `npm start`, then open `http://127.0.0.1:18317`).
2. Verify the top-right IP pill turns **green**:
   `<Proxy Name> · <Isolated IP> · 安全`
   Confirm `<Isolated IP>` **does not equal** `mainProtectedIp`.
3. Confirm main-account backup safety: before switching to any disposable account, Vela automatically copies the primary `~\.codex\auth.json` into `data/codex-main-backup/auth.json`. Verify with the user that they are currently signed into their main account (or note they can click **「切回主力号」** at any time).

---

## Step 5 — Purchased Account Onboarding & Login Workflow

**Always read [`references/account-onboarding.md`](./references/account-onboarding.md) for the complete user-facing checklist, card-string parsing, 2FA login, troubleshooting, and risk disclaimer.**

Core flow to walk the user through (do **not** collect secrets in chat!):

1. **Pre-check before login**:
   - Top-right IP pill is **green** and shows the isolated residential IP.
   - If the user just bought a fresh residential IP too, open **「更换隔离 IP」** → paste `IP:port:user:pass` / `socks5://...` / provider row → click **「一键替换并验真」** and confirm `matched` + green IP pill.
2. **Choose login path**:
   - **Path A (推荐 · 真无痕浏览器 OAuth 直登 + 离线 2FA)** — requires `cliProxyApi.exePath` configured in `vela.config.json`:
     1. Click **「+ 添加新号」**.
     2. User pastes their card string (`邮箱----密码----2FA密钥`) **directly inside the Vela drawer** (never in chat!). Vela splits email/password/secret locally in the browser and displays a live 6-digit RFC 6238 TOTP code via WebCrypto — nothing leaves the browser.
     3. Click **「启动隔离无痕登录」**. Vela verifies `exitIp != mainProtectedIp`, then opens real Edge `--inprivate` (or Chrome `--incognito`) routed through `127.0.0.1:17898`.
     4. User copies email, password, and the live 6-digit 2FA code directly into the browser window and approves OAuth.
     5. Credential is automatically saved to `data/auth/codex-*.json` and appears in the account pool.
   - **Path B (免 CLIProxyAPI · 直接导入官方凭证)** — if the user already has a `codex-*.json` file, place it in `data/auth/` and refresh Vela.
3. **Post-login mandatory checks**:
   - Click **「一键体检 / 查额度」**: verify green badge `活跃中` and visible 5h / 7d quota bars.
   - Switch to **Page 2「收益账本」**: immediately enter the account's purchase cost (`成本 ¥`) and optional source note, then click **「保存成本」** so net profit & ROI% stay accurate (even if the account is later banned or deleted, its history stays archived).
   - Launch Codex via **「用此号原生启动 Codex」** on the account card (active card shows a 2px emerald green border). Confirm zero direct leak (check `NODE_USE_ENV_PROXY=1` is present and main account traffic remains unaffected).
   - Optional **Page 3「测指纹」**: run **「快速 1 轮」** (`low` effort) manually to verify `response.model` and `lmfpd` ranking. Explain clearly that `x-codex-safety-buffering-faster-model` is a *fallback policy header*, not automatically proof of substitution when `lmfpd` ranks the requested model `#1`.

---

## Step 6 — Final Acceptance Checklist

Verify every item with factual output before reporting completion:

- [ ] `npm run check` and `npm test` pass (`ALL_CHECKS_PASSED`).
- [ ] `vela.config.json` and `data/` are gitignored and contain no secrets committed anywhere.
- [ ] Isolated exit IP verified `!= mainProtectedIp` and top-right pill is green.
- [ ] Main account `auth.json` backup exists at `data/codex-main-backup/auth.json` (once user has launched an isolated account).
- [ ] Account health check returns live status & 5h/7d quotas (or clearly diagnosed HTTP code).
- [ ] Purchase cost entered in **「收益账本」** (or reminded to the user if not yet bought).
- [ ] User reminded honestly about risks (no "zero ban risk" guarantee; shared `.codex` keeps projects/MCP but shares local device ID; `dot` stays cloud-bound per `account_id`).
