# Vela 2.0 — Codex 桌面端零反代原生隔离控制台

[![CI](https://img.shields.io/badge/CI-Windows%20Node%2022%20%2B%20Python%203.12-10b981?style=flat-square)](./.github/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-111318?style=flat-square)](./LICENSE)

> 🇬🇧 English summary: [README.en.md](./README.en.md) · **新手图文手册（给人读）：[docs/GUIDE.md](./docs/GUIDE.md)** · **Agent 配置 Skill（给 AI 读）：[skills/vela-setup/SKILL.md](./skills/vela-setup/SKILL.md)** · [AGENTS.md](./AGENTS.md) · [安全说明](./docs/SECURITY.md)

## 两种上手方式（任选其一）

- **给人读（手把手零基础教程）**：直接看 [docs/GUIDE.md](./docs/GUIDE.md) — 从配 Clash 独立通道、装 Vela、到**买号卡密解析 + 无痕 2FA 登录 + 填成本 + 测指纹**全流程大白话说明。
- **给 AI Agent 读（一键自动帮你配）**：把下面这句话发给你的 Codex / Antigravity / Claude Code：
  > 请先阅读 `https://github.com/soonlume/vela-codex/blob/main/skills/vela-setup/SKILL.md`，按步骤帮我部署并配置 Vela 2.0，并引导我完成隔离代理与新账号登录。

---

**Vela 2.0** 是面向 Windows 商店版 Codex Desktop（`OpenAI.Codex`）的本地轻量级控制台。它采用**零反代原生直连架构**：保留你现有的 `.codex` 项目、历史会话、MCP 与 Skills，同时通过本地熔断代理桥（`127.0.0.1:17898`）确保隔离账号的全部流量（包括 Electron Node 后台服务）严格走指定代理出口，绝不污染受保护的主力 IP。

---

## 为什么做零反代架构？

| 对比维度 | 传统本地 API 反代 | Vela 2.0 零反代原生隔离 |
| :--- | :--- | :--- |
| 请求链路 | Codex → 本地反代 → OpenAI | 官方 Codex Desktop → `127.0.0.1:17898` → 隔离代理 → OpenAI |
| 协议指纹 | 易引入反代特征头/行为差异 | 100% 官方客户端原生 TLS 与请求流 |
| 主力账号保护 | 需手工替换配置 | 内置主力 `auth.json` 保险箱，一键切回 |
| 防直连泄露 | 依赖反代配置 | 启动前硬熔断 + `NODE_USE_ENV_PROXY=1` 强制代理 |
| 历史项目与 MCP | 容易隔离成空工作区 | 共用本机 `.codex` 目录，项目/MCP/Skills 原地保留 |
| 额外功能 | 通常无 | 离线 2FA、一键换 IP/切中转、收益账本、`lmfpd` 指纹检测 |

---

## 架构总览

```mermaid
flowchart LR
  UI["Vela Web 控制台\n127.0.0.1:18317"] --> API["Node.js 本地控制面\nCSRF/Host 校验"]
  API --> Bridge["Fail-Closed 透明代理桥\n127.0.0.1:17898"]
  Codex["官方 Codex Desktop\nChatGPT.exe + NODE_USE_ENV_PROXY=1"] --> Bridge
  Browser["无痕 Edge / Chrome\nOAuth 登录"] --> Bridge
  API --> FP["lmfpd-sdk 指纹探针\ncurl --config -"]
  FP --> Bridge
  Bridge --> Clash["本地 Clash / Mihomo\n或路由器隔离口 :17899"]
  Clash --> Relay["前置中转节点\ndialer-proxy 可热切"]
  Relay --> ExitIP["隔离住宅出口 IP\n(与主力 IP 严格分离)"]
```

---

## 核心功能（三页闭环）

### 1. 控制台（隔离代理 + 原生启动 + 账号体检）
- **秒切隔离代理通道**：内置代理池管理，支持带账密 HTTP/HTTPS 上游与自定义新增；切换即实测出口 IP。
- **前置中转热切换**：自动发现 Clash 配置中的直连中转节点，热切换 `dialer-proxy`（支持单行 flow 与多行 block YAML），不断网且保持隔离住宅出口不变。
- **一键更换隔离住宅 IP**：支持直接粘贴 `IP:端口`、`IP:端口:账号:密码`、`socks5://...` 或供应商表格整行，自动校验语法并同步本机 Clash 与（可选）OpenWrt/Nikki 路由器；失败自动回滚，并保留上一条 IP 一键回滚。
- **零反代原生启动与主力号保险箱**：
  - 启动前强制核验出口 IP 连通且不等于 `mainProtectedIp`。
  - 切换隔离账号前自动把主力号 `auth.json` 备份到 `data/codex-main-backup/auth.json`，随时一键「切回主力号」。
  - 正在运行的隔离账号与当前选中的代理/中转均以 2px 翡翠绿框高亮标识。
- **真浏览器无痕登录 + 离线 2FA**：支持粘贴 `邮箱----密码----2FA密钥` 自动拆分，浏览器内纯 WebCrypto（RFC 6238 HMAC-SHA1）离线计算 6 位动态验证码。
- **并发体检与额度监控**：直连官方 `/backend-api/wham/usage` 查询 5 小时滑动窗口与 7 天周限额剩余百分比及重置时间（瞬时超时自动重试 1 次）。
- **可选本地兼容反代**：默认关闭，若你在 `vela.config.json` 配置了外部 `CLIProxyAPI`，可在页脚按需启停。

### 2. 收益账本（永久留档 + 成本核算）
- **全生命周期留档**：自动记录所有添加过、封禁过与已删除的隔离账号，也支持「+ 补录历史号」。
- **官方价值折算**：默认按官方 Plus `$20/月 ÷ (30/7 ≈ 4.29 次/月) = $4.67/周`（可按自己口径修改月费、刷新次数与汇率）折算人民币与美元产出。
- **原地重置防丢保护**：针对「不移动 `resetAt` 就直接将已用百分比清零」的特殊全员重置事件，自动把上一轮峰值归档为 `#r1`、`#r2` 子周期，新用量在此基础上继续累加。
- **净收益与回本率**：支持为每个账号单独填入买入成本（¥）、补录周数和备注，实时汇总总产出、总成本、净收益（产出 − 成本）与 ROI%。
- **6 项 API Token 精算切换**：支持直接扫描本机 Codex `sessions/` 与 `archived_sessions/` 的逐轮 `token_count`（精确拆分未缓存输入 / 缓存命中读 / 缓存写 / 输出含推理，避免虚高 10×），一键在 **`Plus 周额度` ｜ `ChatGPT` ｜ `Claude` ｜ `Gemini` ｜ `DeepSeek` ｜ `自定义`** 间切换重算总收益；预填四家官方单价且支持表格在线编辑。

### 3. 测指纹（`lmfpd-sdk` 数字指纹 + 响应头双验真）
- **手动单次触发**：绝不自动轮询消耗额度；提供「快速 1 轮」与「校准 3 轮」两种模式，支持实时流式进度展示与「硬停止」中止。
- **双重验真**：
  1. 解析 `https://chatgpt.com/backend-api/codex/responses` 响应头与流事件（`response.model`、`x-codex-safety-buffering-enabled`、`x-codex-safety-buffering-faster-model`、`x-codex-turn-state` 长度、套餐与限额快照、Request ID / CF-Ray）。
  2. 基于零依赖 `lmfpd-sdk` 生成无语义数字挑战序列并与本地缓存指纹库比对，输出候选模型排名与置信度。
- **实测经验提示**：官方接口返回的 `x-codex-safety-buffering-faster-model` 通常是服务端的安全缓冲*备选策略头*，并不必然代表本次回答被降级；Vela 会结合实际 `response.model` 与 `lmfpd` 排名综合判定。

---

## 目录结构

```text
vela/
├── src/
│   ├── server.mjs               # Node.js 控制面 + 17898 熔断代理桥 + 账本 + 原生启动器
│   ├── fingerprint.mjs          # lmfpd-sdk 指纹探测与官方响应头双验真模块
│   └── index.html               # 三页控制台前端（控制台 / 收益账本 / 测指纹）
├── scripts/
│   ├── replace-ip.py            # Clash/Mihomo 与可选 OpenWrt/Nikki 热换 IP/中转脚本
│   ├── migrate-vela-threads.py  # 旧版反代会话无损迁回官方 openai 的迁移工具
│   ├── make-vela-ico.py         # 纯 Python 生成程序化 Vela 图标
│   ├── launch-vela.ps1          # 相对路径启动器（自动拉起后端并开独立 Edge/Chrome 窗口）
│   └── launch-vela.vbs          # 无黑框静默启动封装
├── tests/
│   └── audit_and_test.py        # 语法校验、YAML/安全单元测试与敏感信息扫描
├── docs/
│   ├── GUIDE.md                 # 面向人类的零基础部署与买号登录实操手册
│   └── SECURITY.md              # 安全架构、威胁模型与自检清单
├── skills/
│   └── vela-setup/              # 独立干净的 AI Agent 部署与买号登录配置 Skill
│       ├── SKILL.md
│       └── references/
│           ├── clash-template.yaml
│           └── account-onboarding.md
├── AGENTS.md                    # 面向 AI 编码 Agent 的仓库说明与红线规则
├── assets/
│   └── vela.ico                 # 生成的应用图标
├── vela.config.example.json     # 脱敏配置模板（复制为 vela.config.json 后填写）
├── .github/workflows/ci.yml     # Windows CI 自动校验
├── package.json
├── README.md
└── README.en.md
```

---

## 环境要求

- **OS**：Windows 10 / 11（已安装商店版 Codex Desktop `OpenAI.Codex`）
- **Node.js**：`>= 20`（推荐 22+）
- **Python**：`>= 3.10`（仅使用标准库；若启用可选的路由器 SSH 同步，再 `pip install paramiko`）
- **curl.exe**：Windows 10/11 系统自带
- **代理环境**：本机 Clash Verge / Mihomo（或其他提供 HTTP/HTTPS 代理端口的隔离通道），推荐单独开一个 `listener`（例如 `127.0.0.1:17899`）绑定你的隔离住宅节点，与主力流量分离。

---

## 快速开始

### 1. 克隆与安装依赖

```powershell
git clone https://github.com/soonlume/vela-codex.git
cd vela-codex
npm install
```

> 若你想避免占用系统默认缓存目录，可先设置 `$env:npm_config_cache = "<你的盘符>\Cache\npm"`。

### 2. 创建本地配置

```powershell
Copy-Item vela.config.example.json vela.config.json
```

按需编辑 `vela.config.json`（该文件已在 `.gitignore` 中，绝不会被提交）：

| 字段 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `host` / `port` | Vela Web 控制台监听地址 | `127.0.0.1:18317` |
| `bridgeHost` / `bridgePort` | Fail-Closed 隔离透明桥地址 | `127.0.0.1:17898` |
| `mainProtectedIp` | 受保护的主力出口 IP（强烈建议填写，触发防串台硬熔断） | `""`（也可用 `VELA_MAIN_PROTECTED_IP`） |
| `mainProtectedNode` | 受保护的主力节点名（防止误改到主力节点） | `""` |
| `codexHome` | `.codex` 目录路径 | 自动取 `~/.codex` |
| `dataDir` | 运行时数据、账本、凭证与指纹库目录 | `./data` |
| `tempDir` | 临时文件目录 | 系统临时目录 `vela-tmp` |
| `defaultProxies` | 预置的隔离代理列表（HTTP/HTTPS，支持 `user:pass@host:port`） | `http://127.0.0.1:17899` |
| `clash.profilePath` | 本机 Clash YAML 配置路径（用于一键换 IP 与切中转） | 自动探测单文件 |
| `clash.mihomoBin` | `verge-mihomo.exe` 路径（用于写入前 `-t` 校验） | `""` |
| `clash.listenerName` | YAML `listeners` 中隔离监听器的 `name` | `codex-isolated` |
| `clash.preferredRelays` | 可选，限制前端展示的中转节点白名单（留空自动发现） | `[]` |
| `router.enabled` | 是否启用 OpenWrt / Nikki 路由器同步 | `false` |
| `router.host` / `port` / `user` / `password` | 路由器 SSH 信息（密码建议用环境变量 `VELA_ROUTER_PASS`） | — |
| `router.apiPort` / `apiToken` | Mihomo 控制口与密钥（建议用 `VELA_ROUTER_API_TOKEN`） | `9090` / `""` |
| `router.knownHostsPath` | 可选，SSH 严格 Host Key 校验文件 | `""` |
| `cliProxyApi.enabled` / `exePath` / `configPath` | 可选，仅用于内置「+ 添加新号」自动 OAuth 或按需本地兼容反代 | `false` |

### 3. 准备 Clash 隔离监听器示例（Mihomo）

在你的 Clash/Mihomo 配置文件中新增一条独立监听与隔离出口节点（与主力策略组彻底分离）：

```yaml
listeners:
  - name: codex-isolated
    type: mixed
    port: 17899
    listen: 127.0.0.1
    proxy: 'Isolated-US-Res'

proxies:
  # 你的前置中转节点（示例）
  - name: 'Relay-HK'
    type: hysteria2
    server: relay.example.com
    port: 443
    password: 'replace-with-your-password'

  # 隔离住宅 SOCKS5 落地节点（示例）
  - name: 'Isolated-US-Res'
    type: socks5
    server: 203.0.113.10
    port: 1080
    username: 'replace-me'
    password: 'replace-me'
    dialer-proxy: 'Relay-HK'
```

### 4. 启动 Vela

- **方式 A（推荐，桌面静默窗口）**：双击 `scripts/launch-vela.vbs`（或为其创建桌面快捷方式，图标选 `assets/vela.ico`）。
- **方式 B（终端启动）**：

```powershell
npm start
# 然后访问 http://127.0.0.1:18317
```

---

## 添加隔离账号的两种方式

1. **导入官方凭证文件**：如果你已有 `codex-*.json` 格式凭证，直接放入 `data/auth/` 后刷新控制台即可。
2. **界面一键无痕 OAuth 登录**：在 `vela.config.json` 中配置可选的 `cliProxyApi.exePath`（来自开源项目 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)），即可点击「+ 添加新号」→ 粘贴卡密自动算 2FA → 拉起带代理的真 Edge/Chrome 无痕窗口完成登录。

---

## 从旧版反代迁移历史会话

如果你此前把 Codex `model_provider` 改成了自定义反代名（如 `"vela"`），切换回原生模式前可先预演迁移：

```powershell
python scripts/migrate-vela-threads.py --dry-run
# 确认无误后执行（自动备份 state_5.sqlite、config.toml 与 rollout JSONL）
python scripts/migrate-vela-threads.py
```

---

## 运行自检与测试

```powershell
npm run check
npm test
```

`tests/audit_and_test.py` 会自动验证：
- JS / Python 全部源码语法检查
- `replace-ip.py` 单行 flow-style 与多行 block-style YAML 重写、防主力 IP 篡改熔断、中转切换、输入校验与 `shlex.quote` 转义
- 收益账本「原地清零重置」分段归档算法回归测试
- **全仓敏感信息零泄露扫描**（确保无硬编码私网 IP、密钥、Token、本机用户名路径或真实邮箱）

---

## 常见问题（FAQ）

<details>
<summary><b>Q1：多个号共用同一个 <code>.codex</code> 目录，<code>dot</code> 和会话会串吗？</b></summary>
<p><code>dot</code> 绑定在 OpenAI 账号云端（<code>account_id</code>），切换账号后看到的是对应账号自己的 <code>dot</code>；本机项目与历史会话保留在 <code>.codex</code> 中方便无缝继续工作。需要注意的是，本地设备标识与远程注册表会共享同一台机器。</p>
</details>

<details>
<summary><b>Q2：为什么检测报告里出现 <code>x-codex-safety-buffering-faster-model</code>，但指纹仍排 #1？</b></summary>
<p>实测该响应头在部分官方路由下表示服务端挂起的<em>安全缓冲备选策略</em>，而非一定已经发生替换。建议同时核对流内 <code>response.model</code> 与 <code>lmfpd</code> 排名；需要更高置信度时切换「校准 3 轮」。</p>
</details>

<details>
<summary><b>Q3：体检显示 401 是封号了吗？</b></summary>
<p><code>401</code> 表示凭证未通过鉴权，可能是 <code>access_token</code> 过期需要刷新，也可能是账号被停用/令牌被吊销（如 <code>account_deactivated</code> / <code>invalid_grant</code> / <code>token_revoked</code>）。Vela 会结合错误体关键字给出更细的提示。</p>
</details>

<details>
<summary><b>Q4：首次测指纹会下载什么？会污染系统目录吗？</b></summary>
<p>首次运行测指纹时，<code>lmfpd-sdk</code> 会经当前隔离代理下载约 7.3 MB 的公开参考特征库至 <code>data/lmfpd-data/data.bin</code>，后续直接本地复用，不向系统 C 盘额外写入数据。</p>
</details>

---

## 致谢与依赖

- [`lmfpd-sdk`](https://www.npmjs.com/package/lmfpd-sdk) — 零依赖模型数字指纹检测 SDK
- [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) — 可选的本地 OAuth 登录与兼容反代组件（未打包进本仓库）
- [Clash Verge Rev](https://github.com/clash-verge-rev/clash-verge-rev) / [Mihomo](https://github.com/MetaCubeX/mihomo) — 代理内核与分流支持

---

## 免责声明与协议

本项目仅用于**个人网络隔离、链路可靠性排查、额度记账与模型行为观测研究**，不包含任何账号、代理节点或第三方凭据。请遵守相关平台与网络服务商的使用条款。

以 [MIT License](./LICENSE) 开源。
