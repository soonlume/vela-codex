# 安全架构与审计说明（Security Policy & Threat Model）

Vela 2.0 是仅监听本机回环地址（`127.0.0.1`）的桌面控制工具。在开源发布前，已对全部源码完成逐行安全审核，核心防护机制如下：

## 1. 零外泄与凭据边界

- **敏感配置全外置**：`vela.config.json`（含受保护主力 IP、本机 Clash 配置路径、可选路由器 SSH 与控制 API 凭据）、`data/`（账号凭证、主力号备份 `codex-main-backup/`、收益账本、指纹历史、`lmfpd` 缓存）均已在 `.gitignore` 中排除。
- **环境变量覆盖**：路由器 SSH 密码、API Token 与受保护主力 IP 均支持通过环境变量注入（`VELA_ROUTER_PASS`、`VELA_ROUTER_API_TOKEN`、`VELA_MAIN_PROTECTED_IP`、`VELA_CONFIG`），无需落盘明文。
- **Bearer Token 不上命令行**：账号体检（`src/server.mjs`）和指纹探测（`src/fingerprint.mjs`）均通过 `curl.exe --config -` 标准输入传递请求头，`Authorization: Bearer ...` 不会出现在操作系统进程命令行参数（Task Manager / `Win32_Process`）中。
- **浏览器端离线 2FA**：卡密拆分与 RFC 6238 TOTP 计算完全在本地浏览器 WebCrypto 中完成，不向任何后端或第三方发送密码与密钥。

## 2. 防串台硬熔断机制

- **Fail-Closed 本地透明桥（`127.0.0.1:17898`）**：所有隔离登录、原生 Codex 启动、查额度与指纹检测统一经本地桥转发至当前选中的隔离代理。若上游代理不可达，直接返回 `502 Bad Gateway`，**绝不回退系统直连或默认出口**。
- **启动前出口验真**：在 `launchIsolatedCodex()`、`startOAuthLogin()`、`startFingerprint()` 执行前，都会通过 `17898` 实测出口 IP；一旦连通失败或出口等于 `mainProtectedIp`，立即硬阻断。
- **强制 Node 子进程走代理**：启动官方 Codex Desktop 时同时注入 `--proxy-server`、`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`、`GLOBAL_AGENT_*` 与 **`NODE_USE_ENV_PROXY=1`**，确保 Electron 主进程与 Node 后台服务均无直连泄露。
- **配置替换前双校验**：`scripts/replace-ip.py` 在写入前校验目标 IP 不等于 `mainProtectedIp`，写入后校验主力 IP 在整个 YAML 文件中的出现次数未发生变化，并调用 `mihomo -t` 验证语法；任何失败立即从备份回滚。

## 3. 本机控制面安全加固

- **DNS Rebinding 与跨站 CSRF 防护**：HTTP 服务仅绑定 `127.0.0.1`，并校验请求 `Host` 头必须匹配本机地址与端口；所有非 GET/HEAD 请求均校验 `Origin` 与 `Sec-Fetch-Site`，拦截恶意网页发起的跨站操作。
- **CONNECT 请求走私防护**：透明桥对 `CONNECT` 目标严格拒绝含 `\r`、`\n` 或空白字符的畸形请求，并为连接设置 120 秒空闲超时。
- **SSH 命令注入防护**：`scripts/replace-ip.py` 对所有远程 shell 参数统一使用 `shlex.quote()` 转义；默认不启用路由器同步，需用户显式开启；支持配置 `router.knownHostsPath` 启用严格 Host Key 校验（未配置时使用 `AutoAddPolicy` TOFU，仅建议在可信局域网内使用）。
- **XSS 与属性逃逸防护**：前端 `src/index.html` 对所有动态文本使用 `escapeHtml()`，对内联属性使用完整转义的 `escapeAttr()`（转义 `\`、`'`、`"`、`<`、`>`、换行），对徽章与状态类名执行白名单校验。
- **OAuth URL 校验**：无痕登录仅放行 `https://auth.openai.com` 的合法 HTTPS URL。
- **临时文件及时清理**：测指纹过程中产生的临时请求体与响应头在结束、出错及点击「硬停止」时立即删除。

## 4. 使用前安全自检清单

1. 若准备 fork 或提交 PR，请务必确认未提交 `vela.config.json`、`data/`、`*.bak*`、`proxies.json`、`usage-ledger.json` 或任何真实 IP/Token。
2. 建议定期运行 `npm test`（`python tests/audit_and_test.py`），内置正则扫描会自动拦截常见泄露模式。
3. 本工具**不内置**任何账号、代理节点或第三方服务密钥；切勿在公共 Wi-Fi 下使用未配置 `knownHostsPath` 的路由器 SSH 同步功能。
4. 若你曾使用本地 `CLIProxyAPI` 反代，可用 `scripts/migrate-vela-threads.py --dry-run` 先预演，再将旧会话无损迁移回官方 `openai` provider。

## 5. 漏洞报告

如发现安全隐患或疑似敏感信息残留，请通过 GitHub Security Advisory 或提交不包含任何真实凭据的 Issue 报告。
