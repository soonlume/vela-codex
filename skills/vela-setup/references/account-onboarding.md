# Purchased Account Login, 2FA, Bookkeeping & Troubleshooting Guide

Reference companion for [`../SKILL.md`](../SKILL.md). Share these exact steps with the user without ever asking them to send passwords, card strings, 2FA secrets, or tokens in chat.

---

## 1. Supported Account Card Format (Parsed Locally in Browser)

Vela's **「+ 添加新号」** drawer parses common delimiter formats entirely client-side:

```text
email@example.invalid----YourPasswordHere----<YOUR_2FA_SECRET>
```

Also accepted delimiters: `---`, `|`, or tab (`\t`).

- **Security property**: The card string stays strictly in browser memory inside `src/index.html` (`parseKami()` + WebCrypto `crypto.subtle` HMAC-SHA1 RFC 6238). It is **never** sent to Vela's Node.js backend or logged to disk.
- Clicking the 6-digit code copies it immediately; the countdown updates every second (`剩余 XXs`).
- If the card has **no** 2FA secret (only `email----password`), leave the 3rd field empty — the TOTP row simply stays hidden.

---

## 2. Step-by-Step Login Flow (Real InPrivate Browser, Never Blank WebView)

1. Confirm Vela's top-right IP pill is **green** (`<Proxy> · <Isolated IP> · 安全`).
   - If the pill is red or gray, **stop** — fix the Clash/Mihomo listener first. Vela's circuit breaker will refuse to start login anyway.
2. Click **「+ 添加新号」**.
3. Paste the card string into the top input box inside Vela.
4. Click **「启动隔离无痕登录」**.
   - Vela re-verifies `exitIp != mainProtectedIp`.
   - Vela launches `CLIProxyAPI -codex-login -no-browser -login-proxy http://127.0.0.1:17898`, waits for the official `https://auth.openai.com/...` URL (strictly validated for HTTPS + exact hostname), and opens **real Edge `--inprivate`** (or Chrome `--incognito`) forced through `127.0.0.1:17898`.
   - Why real InPrivate browser instead of an embedded WebView? Embedded WebViews frequently render blank white windows or hang behind proxies during OpenAI OAuth popups; real Edge/Chrome avoids that completely.
5. In the opened browser window:
   - Copy email → paste → submit.
   - Copy password → paste → submit.
   - Copy the live 6-digit **2FA 码** (watch the remaining seconds; wait for the next cycle if `< 5s`) → paste → verify.
   - Complete OAuth authorization.
6. Return to Vela — it detects exit code `0`, saves the token file under `data/auth/codex-*.json`, and triggers an automatic health & quota check.
7. If login times out after ~5 minutes, click **「取消登录」** and start again.

> **Alternative (no `CLIProxyAPI` installed)**: If the user obtained an official `codex-*.json` credential file directly, copy it into `<install-dir>\data\auth\` and refresh Vela.

---

## 3. Immediate Post-Login Routine

1. **Check account health & quotas** (**「一键体检 / 查额度」**):
   - `活跃中` (green): healthy, 5h and 7d bars populated.
   - `活跃中 · 限额已满` (amber / `HTTP 429`): alive, waiting for window reset.
   - `已封号` (`account_deactivated` / `user_deactivated` / `invalid_grant` / `banned`): deactivated by OpenAI.
   - `已封号 / 失效` (`HTTP 401` / `403`): unauthorized — either `access_token` expired and needs re-login/refresh, **or** the account/token was revoked. Check the detail string carefully before discarding the account.
   - `线路超时` (`curl 28` / `35` / `56`): transient upstream relay jitter (Vela automatically retries once); try **「单独体检」** or hot-switch the **「前置中转线路」** pill.
2. **Record purchase cost** (**Page 2「收益账本」**):
   - Enter **`成本 ¥`** (actual CNY paid), optional **`补录周数`** (if partially used before tracking), and **`备注`** (e.g. batch date / vendor note — avoid writing raw passwords in notes!).
   - Click **「保存成本」**.
   - Even if you later delete the account or it gets banned, Vela **retains** its historical cycles, cost, and net profit calculation.
   - Special global/in-place quota resets (where used% resets to `0%` without advancing `resetAt`) are automatically archived as `#r1`, `#r2`, ... sub-cycles so cumulative earnings keep growing accurately.
3. **Launch isolated Codex Desktop**:
   - Click **「用此号原生启动 Codex」** on the account card.
   - Wait for the card to highlight with a **2px emerald green border** (`当前使用中 · 原生运行`).
   - All your local `.codex` projects, threads, MCP servers, and skills stay visible.
   - Click **「切回主力号」** anytime to restore `data/codex-main-backup/auth.json` and relaunch Codex cleanly without isolation proxy env vars.
4. **Optional fingerprint check** (**Page 3「测指纹」**):
   - Pick the account and target model, start with **「快速 1 轮」** (`low` effort) to minimize quota usage.
   - Run **「校准 3 轮」** only when you want full `lmfpd` closed-set probability confidence.
   - Note on `x-codex-safety-buffering-faster-model`: empirical probes show this header often indicates the server's *fallback policy candidate*, not necessarily that the reply was substituted. Always evaluate it together with `response.model` and the `#1` `lmfpd` match.

---

## 4. Common Questions & Risk Transparency

- **Does `dot` carry over between accounts?** No. `dot` is cloud-bound per OpenAI `account_id`. Switching accounts shows that account's `dot`; switching back restores the original one.
- **Why does Codex sometimes say "Reconnecting..." mid-output and wipe the draft?** Before blaming the proxy, verify whether the isolated proxy stream itself drops (e.g. a 20–30s SSE curl through `127.0.0.1:17898`). Frequently it is an upstream OpenAI `internal_server_error` (`error_kind="stream"`) before `response.completed`, which causes Codex Desktop to clear the partial draft and retry automatically.
- **What if the relay node gets flaky/high packet loss?** Use Vela's **「隔离前置中转线路」** pills to hot-switch `dialer-proxy` (e.g. to a lower-loss CN2 GIA / Reality node) while keeping the isolated residential exit IP **unchanged**.
- **Does Vela guarantee zero ban risk?** **No.** Never claim zero risk. What Vela strictly enforces is *IP isolation and zero fallback to your main IP*. Remaining risk factors include:
  - Disposable/purchased account origin and seller reuse history
  - Residential proxy IP reputation / sharing density
  - Shared local machine/device ID when reusing the same `~\.codex` directory (`remote_control_enrollments`)
  - Terms-of-service enforcement by OpenAI
