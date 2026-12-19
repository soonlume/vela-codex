import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  configureFingerprintPaths,
  getFingerprintStatus,
  startFingerprint,
  cancelFingerprint,
  clearFingerprintHistory,
} from './fingerprint.mjs';
import {
  defaultTokenPricingConfig,
  normalizeTokenPricingConfig,
  scanCodexTokens,
  computeApiValuation,
} from './token-pricing.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.dirname(__dirname);

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

const CONFIG_PATH = process.env.VELA_CONFIG || path.join(REPO_ROOT, 'vela.config.json');
const USER_CFG = readJsonSafe(CONFIG_PATH) || {};

const rawDataDir = USER_CFG.dataDir || path.join(REPO_ROOT, 'data');
const DATA_DIR = path.isAbsolute(rawDataDir) ? rawDataDir : path.resolve(REPO_ROOT, rawDataDir);
const AUTH_DIR = path.join(DATA_DIR, 'auth');
const STANDBY_DIR = path.join(DATA_DIR, 'auth-standby');
const CODEX_VAULT_DIR = path.join(DATA_DIR, 'codex-main-backup');
const CODEX_VAULT_AUTH = path.join(CODEX_VAULT_DIR, 'auth.json');
const PROXIES_FILE = path.join(DATA_DIR, 'proxies.json');
const LEDGER_FILE = path.join(DATA_DIR, 'usage-ledger.json');
const NATIVE_STATE_FILE = path.join(DATA_DIR, 'native-state.json');

const INDEX_HTML = path.join(__dirname, 'index.html');
const ICON_PATH = path.join(REPO_ROOT, 'assets', 'vela.ico');
const REPLACE_IP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'replace-ip.py');

const TEMP_DIR = USER_CFG.tempDir || path.join(os.tmpdir(), 'vela-tmp');
const PROFILE_DIR = path.join(TEMP_DIR, 'codex-login-profile');

const MAIN_CODEX_DIR = USER_CFG.codexHome || path.join(os.homedir(), '.codex');
const MAIN_CODEX_CFG = path.join(MAIN_CODEX_DIR, 'config.toml');
const MAIN_CODEX_AUTH = path.join(MAIN_CODEX_DIR, 'auth.json');

const VELA_HOST = USER_CFG.host || '127.0.0.1';
const VELA_PORT = Number(USER_CFG.port) || 18317;
const BRIDGE_HOST = USER_CFG.bridgeHost || '127.0.0.1';
const BRIDGE_PORT = Number(USER_CFG.bridgePort) || 17898;
const BRIDGE_URL = `http://${BRIDGE_HOST}:${BRIDGE_PORT}`;

const CPA_CFG = USER_CFG.cliProxyApi || {};
const CPA_ENABLED = Boolean(CPA_CFG.enabled && CPA_CFG.exePath);
const CPA_EXE_PATH = CPA_CFG.exePath || '';
const CPA_CFG_PATH = CPA_CFG.configPath || '';
const CPA_PORT = Number(CPA_CFG.port) || 8317;
const CPA_HOST = '127.0.0.1';

const MAIN_PROTECTED_IP = String(process.env.VELA_MAIN_PROTECTED_IP || USER_CFG.mainProtectedIp || '').trim();
const ROUTER_HOST = String((USER_CFG.router && USER_CFG.router.host) || '').trim();
const ROUTER_ENABLED = Boolean(USER_CFG.router && USER_CFG.router.enabled && ROUTER_HOST);

fs.mkdirSync(AUTH_DIR, { recursive: true });
fs.mkdirSync(STANDBY_DIR, { recursive: true });
fs.mkdirSync(CODEX_VAULT_DIR, { recursive: true });
fs.mkdirSync(TEMP_DIR, { recursive: true });

configureFingerprintPaths({
  dataDir: DATA_DIR,
  dataCachePath: path.join(DATA_DIR, 'lmfpd-data', 'data.bin'),
  historyFile: path.join(DATA_DIR, 'fingerprint-history.json'),
  modelsCacheFile: path.join(MAIN_CODEX_DIR, 'models_cache.json'),
  tmpDir: TEMP_DIR,
});

let cpaChild = null;
let bridgeServer = null;
let bridgeStats = { connections: 0, lastHost: '', lastError: '', lastAt: 0, recentHosts: [] };

function recordBridgeHost(h) {
  if (!h) return;
  bridgeStats.lastHost = h;
  bridgeStats.lastAt = Date.now();
  if (!bridgeStats.recentHosts.includes(h)) {
    bridgeStats.recentHosts.push(h);
    if (bridgeStats.recentHosts.length > 40) bridgeStats.recentHosts.shift();
  }
}

let loginState = {
  running: false,
  stage: 'idle',
  message: '',
  authUrl: '',
  exitIp: '',
  startedAt: 0,
  proc: null,
};

function escapeCurlQuoted(val) {
  return String(val || '')
    .replace(/[\r\n]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}

function isProtectedIp(ip) {
  return Boolean(MAIN_PROTECTED_IP && ip && ip === MAIN_PROTECTED_IP);
}

/* ==================== Persistent Weekly Quota Value Ledger ==================== */
function defaultLedger() {
  return {
    settings: {
      monthlyUsd: 20,
      weeksPerMonth: 30 / 7,
      fxRate: 7.25,
    },
    tokenPricing: defaultTokenPricingConfig(),
    accounts: {},
  };
}

function loadLedger() {
  const saved = readJsonSafe(LEDGER_FILE);
  const def = defaultLedger();
  if (!saved || typeof saved !== 'object') return def;
  const s = saved.settings || {};
  return {
    settings: {
      monthlyUsd: Number(s.monthlyUsd) > 0 ? Number(s.monthlyUsd) : def.settings.monthlyUsd,
      weeksPerMonth: Number(s.weeksPerMonth) > 0 ? Number(s.weeksPerMonth) : def.settings.weeksPerMonth,
      fxRate: Number(s.fxRate) > 0 ? Number(s.fxRate) : def.settings.fxRate,
    },
    tokenPricing: normalizeTokenPricingConfig(saved.tokenPricing),
    accounts: saved.accounts && typeof saved.accounts === 'object' ? saved.accounts : {},
  };
}

async function buildTokenPricingSummary(ledgerInput) {
  const ledger = ledgerInput || loadLedger();
  const ledgerSummary = computeLedgerSummary(ledger);
  const usage = await scanCodexTokens(MAIN_CODEX_DIR);
  const val = computeApiValuation(usage, ledger.tokenPricing, ledger.settings.fxRate);
  const costCny = ledgerSummary.totals.costCny;
  const fx = ledgerSummary.settings.fxRate || 7.25;
  const netProfitCny = val.active.cnyValue - costCny;
  const roiRatio = costCny > 0 ? val.active.cnyValue / costCny : null;
  return {
    ...val,
    totals: {
      costCny,
      cnyValue: val.active.cnyValue,
      usdValue: val.active.usdValue,
      netProfitCny: Math.round(netProfitCny * 100) / 100,
      netProfitUsd: Math.round((netProfitCny / fx) * 100) / 100,
      roiRatio: roiRatio !== null ? Math.round(roiRatio * 100) / 100 : null,
    },
  };
}

function saveLedger(ledger) {
  fs.writeFileSync(LEDGER_FILE, JSON.stringify(ledger, null, 2), 'utf8');
}

function ensureLedgerEntry(ledger, email, patch = {}) {
  const key = String(email || '').trim().toLowerCase();
  if (!key) return null;
  const now = Date.now();
  let created = false;
  if (!ledger.accounts[key]) {
    ledger.accounts[key] = {
      email: String(email).trim(),
      planType: patch.planType || 'plus',
      addedAt: now,
      deletedAt: patch.deletedAt || null,
      lastState: patch.lastState || '',
      lastLabel: patch.lastLabel || '',
      costCny: Number.isFinite(Number(patch.costCny)) ? Math.max(0, Number(patch.costCny)) : 0,
      manualExtraWeeks: Number.isFinite(Number(patch.manualExtraWeeks)) ? Math.max(0, Number(patch.manualExtraWeeks)) : 0,
      note: String(patch.note || ''),
      cycles: {},
    };
    created = true;
  }
  const entry = ledger.accounts[key];
  if (!entry.addedAt) entry.addedAt = now;
  if (!entry.cycles || typeof entry.cycles !== 'object') entry.cycles = {};
  if (typeof entry.costCny !== 'number' || !Number.isFinite(entry.costCny) || entry.costCny < 0) entry.costCny = 0;
  if (typeof entry.manualExtraWeeks !== 'number' || !Number.isFinite(entry.manualExtraWeeks) || entry.manualExtraWeeks < 0) {
    entry.manualExtraWeeks = 0;
  }
  if (typeof entry.note !== 'string') entry.note = '';
  if (patch.email) entry.email = String(patch.email).trim();
  if (patch.planType) entry.planType = patch.planType;
  if (patch.lastState !== undefined) entry.lastState = patch.lastState;
  if (patch.lastLabel !== undefined) entry.lastLabel = patch.lastLabel;
  if (patch.deletedAt !== undefined) entry.deletedAt = patch.deletedAt;
  return { key, entry, created };
}

function syncLiveAccountsIntoLedger() {
  const live = listAccountFiles();
  const ledger = loadLedger();
  let changed = false;
  for (const acc of live) {
    if (!acc.email) continue;
    const res = ensureLedgerEntry(ledger, acc.email, { planType: acc.planType || 'plus' });
    if (res && res.created) changed = true;
    if (res && res.entry.deletedAt) {
      res.entry.deletedAt = null;
      changed = true;
    }
  }
  if (changed) saveLedger(ledger);
  return ledger;
}

function markAccountDeletedInLedger(email) {
  if (!email) return;
  const ledger = loadLedger();
  const res = ensureLedgerEntry(ledger, email, { deletedAt: Date.now() });
  if (res) {
    res.entry.deletedAt = Date.now();
    saveLedger(ledger);
  }
}

function recordLedgerFromHealthResults(results) {
  if (!Array.isArray(results) || !results.length) return loadLedger();
  const ledger = loadLedger();
  let changed = false;
  const now = Date.now();
  for (const item of results) {
    if (!item || !item.email) continue;
    const res = ensureLedgerEntry(ledger, item.email, {
      email: item.email,
      planType: item.planType || 'plus',
    });
    if (!res) continue;
    if (res.created) changed = true;
    const entry = res.entry;

    if (item.state && item.state !== 'network_error') {
      if (entry.lastState !== item.state || entry.lastLabel !== (item.label || '')) {
        entry.lastState = item.state;
        entry.lastLabel = item.label || '';
        changed = true;
      }
    }

    if (item.quota7d) {
      const used = Number(item.quota7d.usedPercent);
      const resetAt = Number(item.quota7d.resetAt);
      if (Number.isFinite(used) && used >= 0 && used <= 100 && Number.isFinite(resetAt) && resetAt > 0) {
        // Bucket resetAt to nearest 6 hours so minor server jitter never splits one 7d window
        const bucketKey = String(Math.round(resetAt / 21600) * 21600);
        const prev = entry.cycles[bucketKey];
        const prevLatest = prev ? Number(prev.latestUsedPercent ?? prev.maxUsedPercent ?? 0) : 0;
        const prevMax = prev ? Number(prev.maxUsedPercent || 0) : 0;

        // Detect in-place quota refill/reset (e.g. global reset back to 0% used without advancing resetAt)
        const isInPlaceReset = Boolean(
          prev &&
          prevMax > 0 &&
          ((used === 0 && prevLatest >= 2) || (prevLatest - used >= 8))
        );

        if (isInPlaceReset) {
          let seq = 1;
          while (entry.cycles[`${bucketKey}#r${seq}`]) seq++;
          entry.cycles[`${bucketKey}#r${seq}`] = {
            resetAt: Number(prev.resetAt || resetAt),
            maxUsedPercent: prevMax,
            latestUsedPercent: prevLatest,
            updatedAt: Number(prev.updatedAt || now),
            archivedAt: now,
            reason: 'in_place_reset',
          };
          entry.cycles[bucketKey] = {
            resetAt,
            maxUsedPercent: used,
            latestUsedPercent: used,
            updatedAt: now,
          };
          changed = true;
        } else {
          const nextMax = prev ? Math.max(prevMax, used) : used;
          if (!prev || nextMax !== prevMax || prevLatest !== used) {
            entry.cycles[bucketKey] = {
              resetAt,
              maxUsedPercent: nextMax,
              latestUsedPercent: used,
              updatedAt: now,
            };
            changed = true;
          }
        }
      }
    }
  }
  if (changed) saveLedger(ledger);
  return ledger;
}

function computeLedgerSummary(ledgerInput) {
  const ledger = ledgerInput || syncLiveAccountsIntoLedger();
  const { monthlyUsd, weeksPerMonth, fxRate } = ledger.settings;
  const usdPerWeek = monthlyUsd / weeksPerMonth;
  const liveEmails = new Set(listAccountFiles().map((a) => String(a.email || '').toLowerCase()));

  const perAccount = {};
  const accountList = [];
  let totalWeeksUsed = 0;
  let totalCycles = 0;
  let totalCostCny = 0;
  let activeCount = 0;
  let deletedCount = 0;
  let bannedCount = 0;

  for (const [key, entry] of Object.entries(ledger.accounts || {})) {
    const cyclesObj = entry.cycles || {};
    const cycleList = Object.entries(cyclesObj)
      .map(([bucketKey, c]) => ({
        bucketKey,
        resetAt: Number(c.resetAt || String(bucketKey).split('#')[0]),
        maxUsedPercent: Number(c.maxUsedPercent || 0),
        latestUsedPercent: Number(c.latestUsedPercent ?? c.maxUsedPercent ?? 0),
        updatedAt: Number(c.updatedAt || 0),
        reason: c.reason || '',
      }))
      .sort((a, b) => a.resetAt - b.resetAt || a.bucketKey.localeCompare(b.bucketKey));

    const sumPct = cycleList.reduce((acc, c) => acc + c.maxUsedPercent, 0);
    const autoWeeksUsed = sumPct / 100;
    const manualExtraWeeks = Math.max(0, Number(entry.manualExtraWeeks || 0));
    const weeksUsed = Math.max(0, autoWeeksUsed + manualExtraWeeks);
    const usdValue = weeksUsed * usdPerWeek;
    const cnyValue = usdValue * fxRate;
    const costCny = Math.max(0, Number(entry.costCny || 0));
    const netProfitCny = cnyValue - costCny;
    const netProfitUsd = netProfitCny / fxRate;
    const roiRatio = costCny > 0 ? cnyValue / costCny : null;

    const inPool = liveEmails.has(key);
    const isDeleted = !inPool || Boolean(entry.deletedAt);
    const isBanned = entry.lastState === 'banned' || entry.lastState === 'expired';
    let lifecycle = 'active';
    if (isDeleted && isBanned) lifecycle = 'banned_deleted';
    else if (isDeleted) lifecycle = 'deleted';
    else if (isBanned) lifecycle = 'banned';

    if (lifecycle === 'active') activeCount++;
    if (isDeleted) deletedCount++;
    if (isBanned) bannedCount++;

    totalWeeksUsed += weeksUsed;
    totalCycles += cycleList.length;
    totalCostCny += costCny;

    const item = {
      key,
      email: entry.email || key,
      planType: entry.planType || 'plus',
      inPool,
      isDeleted,
      isBanned,
      lifecycle,
      lastState: entry.lastState || '',
      lastLabel: entry.lastLabel || '',
      addedAt: Number(entry.addedAt || 0),
      deletedAt: entry.deletedAt ? Number(entry.deletedAt) : null,
      note: entry.note || '',
      costCny: Math.round(costCny * 100) / 100,
      manualExtraWeeks: Math.round(manualExtraWeeks * 1000) / 1000,
      autoWeeksUsed: Math.round(autoWeeksUsed * 1000) / 1000,
      cycleCount: cycleList.length,
      totalPercentUsed: Math.round(weeksUsed * 1000) / 10,
      weeksUsed: Math.round(weeksUsed * 1000) / 1000,
      usdValue: Math.round(usdValue * 100) / 100,
      cnyValue: Math.round(cnyValue * 100) / 100,
      netProfitCny: Math.round(netProfitCny * 100) / 100,
      netProfitUsd: Math.round(netProfitUsd * 100) / 100,
      roiRatio: roiRatio !== null ? Math.round(roiRatio * 100) / 100 : null,
      monthEquivalent: Math.round((weeksUsed / weeksPerMonth) * 1000) / 1000,
      cycles: cycleList,
    };
    perAccount[key] = item;
    accountList.push(item);
  }

  accountList.sort((a, b) => Number(b.inPool) - Number(a.inPool) || (b.addedAt - a.addedAt) || a.email.localeCompare(b.email));

  const totalUsd = totalWeeksUsed * usdPerWeek;
  const totalCny = totalUsd * fxRate;
  const totalMonthEq = totalWeeksUsed / weeksPerMonth;
  const netProfitCny = totalCny - totalCostCny;
  const netProfitUsd = netProfitCny / fxRate;
  const totalCostUsd = totalCostCny / fxRate;
  const roiRatio = totalCostCny > 0 ? totalCny / totalCostCny : null;

  return {
    settings: {
      monthlyUsd: Math.round(monthlyUsd * 100) / 100,
      weeksPerMonth: Math.round(weeksPerMonth * 10000) / 10000,
      fxRate: Math.round(fxRate * 100) / 100,
      usdPerWeek: Math.round(usdPerWeek * 100) / 100,
      cnyPerWeek: Math.round(usdPerWeek * fxRate * 100) / 100,
    },
    totals: {
      accountCount: accountList.length,
      activeCount,
      deletedCount,
      bannedCount,
      cycleCount: totalCycles,
      weeksUsed: Math.round(totalWeeksUsed * 1000) / 1000,
      monthEquivalent: Math.round(totalMonthEq * 1000) / 1000,
      usdValue: Math.round(totalUsd * 100) / 100,
      cnyValue: Math.round(totalCny * 100) / 100,
      costCny: Math.round(totalCostCny * 100) / 100,
      costUsd: Math.round(totalCostUsd * 100) / 100,
      netProfitCny: Math.round(netProfitCny * 100) / 100,
      netProfitUsd: Math.round(netProfitUsd * 100) / 100,
      roiRatio: roiRatio !== null ? Math.round(roiRatio * 100) / 100 : null,
    },
    accounts: perAccount,
    accountList,
  };
}

/* ==================== Proxy Store & Always-On Isolated Bridge ==================== */
function defaultProxyStore() {
  const fromCfg = Array.isArray(USER_CFG.defaultProxies)
    ? USER_CFG.defaultProxies.filter((x) => x && x.id && x.name && x.url)
    : [];
  if (fromCfg.length > 0) {
    return {
      activeId: fromCfg[0].id,
      items: fromCfg.map((x) => ({
        id: String(x.id),
        name: String(x.name),
        url: String(x.url),
        builtin: Boolean(x.builtin !== false),
      })),
    };
  }
  return {
    activeId: 'clash',
    items: [
      {
        id: 'clash',
        name: '本地 Clash 隔离口',
        url: 'http://127.0.0.1:17899',
        builtin: true,
      },
    ],
  };
}

function loadProxyStore() {
  const saved = readJsonSafe(PROXIES_FILE);
  if (saved && Array.isArray(saved.items) && saved.items.length > 0) {
    if (!saved.items.some((p) => p.id === saved.activeId)) {
      saved.activeId = saved.items[0].id;
    }
    return saved;
  }
  const def = defaultProxyStore();
  fs.writeFileSync(PROXIES_FILE, JSON.stringify(def, null, 2), 'utf8');
  return def;
}

function saveProxyStore(store) {
  fs.writeFileSync(PROXIES_FILE, JSON.stringify(store, null, 2), 'utf8');
}

function parseProxyUrl(rawUrl) {
  let s = String(rawUrl || '').trim();
  if (!s) throw new Error('代理地址不能为空');
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
    s = 'http://' + s;
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error('代理地址格式无效，请使用 http://IP:端口 或 http://账号:密码@IP:端口');
  }
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new Error('当前本地透明桥支持 HTTP/HTTPS 代理（如 http://127.0.0.1:17899 或 http://user:pass@host:port）');
  }
  const host = u.hostname;
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('代理主机或端口无效');
  }
  if (isProtectedIp(host)) {
    throw new Error(`防串台熔断：禁止把受保护主力 IP (${MAIN_PROTECTED_IP}) 添加为隔离代理`);
  }
  const hasAuth = Boolean(u.username || u.password);
  const authHeader = hasAuth
    ? 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')
    : '';
  return {
    normalizedUrl: u.toString().replace(/\/$/, ''),
    host,
    port,
    hasAuth,
    authHeader,
    display: `${host}:${port}${hasAuth ? ' · 已鉴权' : ''}`,
  };
}

function getActiveProxy() {
  const store = loadProxyStore();
  const item = store.items.find((p) => p.id === store.activeId) || store.items[0];
  const parsed = parseProxyUrl(item.url);
  return { ...item, ...parsed };
}

function getPublicProxyStore() {
  const store = loadProxyStore();
  return {
    activeId: store.activeId,
    bridgeUrl: BRIDGE_URL,
    bridgeStats,
    items: store.items.map((item) => {
      let parsed = null;
      try { parsed = parseProxyUrl(item.url); } catch {}
      return {
        id: item.id,
        name: item.name,
        builtin: Boolean(item.builtin),
        display: parsed ? parsed.display : item.url,
        host: parsed ? parsed.host : '',
        port: parsed ? parsed.port : 0,
        hasAuth: parsed ? parsed.hasAuth : false,
        isRouter: parsed && ROUTER_HOST ? parsed.host === ROUTER_HOST : false,
        isLocalClash: parsed ? (parsed.host === '127.0.0.1' || parsed.host === 'localhost') : false,
      };
    }),
  };
}

function syncOptionalCpaProxyUrl() {
  try {
    if (CPA_CFG_PATH && fs.existsSync(CPA_CFG_PATH)) {
      const raw = fs.readFileSync(CPA_CFG_PATH, 'utf8');
      const next = raw.replace(/^(\s*proxy-url:\s*)"[^"]*"/m, `$1"${BRIDGE_URL}"`);
      if (next !== raw) fs.writeFileSync(CPA_CFG_PATH, next, 'utf8');
    }
    for (const dir of [AUTH_DIR, STANDBY_DIR]) {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith('codex-') || !name.endsWith('.json')) continue;
        const fp = path.join(dir, name);
        const raw = fs.readFileSync(fp, 'utf8');
        const next = raw.replace(/"proxy_url"\s*:\s*"[^"]*"/, `"proxy_url":"${BRIDGE_URL}"`);
        if (next !== raw) fs.writeFileSync(fp, next, 'utf8');
      }
    }
  } catch {}
}

function startAlwaysOnBridge() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let active;
      try {
        active = getActiveProxy();
      } catch (e) {
        bridgeStats.lastError = e.message;
        res.writeHead(502);
        return res.end('Bridge proxy config error');
      }
      bridgeStats.connections++;
      recordBridgeHost(req.headers.host || req.url || '');

      const headers = { ...req.headers };
      if (active.hasAuth) headers['proxy-authorization'] = active.authHeader;
      else delete headers['proxy-authorization'];

      const proxyReq = http.request({
        host: active.host,
        port: active.port,
        method: req.method,
        path: req.url,
        headers,
      }, (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      });
      proxyReq.setTimeout(120000, () => proxyReq.destroy(new Error('Upstream timeout')));
      proxyReq.on('error', (err) => {
        bridgeStats.lastError = err.message;
        if (!res.headersSent) res.writeHead(502);
        res.end('Upstream isolated proxy unreachable (blocked direct fallback)');
      });
      req.on('error', () => proxyReq.destroy());
      req.pipe(proxyReq);
    });

    srv.on('connect', (req, clientSocket, head) => {
      const target = String(req.url || '');
      // Reject CRLF / whitespace to prevent HTTP request smuggling into upstream proxy
      if (!target || /[\r\n\s]/.test(target)) {
        clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }

      let active;
      try {
        active = getActiveProxy();
      } catch (e) {
        bridgeStats.lastError = e.message;
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        return;
      }
      bridgeStats.connections++;
      recordBridgeHost(target);

      const upstream = net.connect(active.port, active.host, () => {
        let reqLines =
          `CONNECT ${target} HTTP/1.1\r\n` +
          `Host: ${target}\r\n`;
        if (active.hasAuth) {
          reqLines += `Proxy-Authorization: ${active.authHeader}\r\n`;
        }
        reqLines += `Proxy-Connection: Keep-Alive\r\n\r\n`;
        upstream.write(reqLines);
        if (head && head.length) upstream.write(head);
      });

      upstream.setTimeout(120000, () => upstream.destroy());
      clientSocket.setTimeout(120000, () => clientSocket.destroy());
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
      upstream.on('error', (err) => {
        bridgeStats.lastError = err.message;
        if (!clientSocket.destroyed) {
          try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch {}
          clientSocket.destroy();
        }
      });
      clientSocket.on('error', () => upstream.destroy());
    });

    srv.on('error', (err) => {
      if (err.code === 'EADDRINUSE') return resolve(null);
      reject(err);
    });
    srv.listen(BRIDGE_PORT, BRIDGE_HOST, () => {
      bridgeServer = srv;
      console.log(`Vela isolated proxy bridge listening on ${BRIDGE_URL}`);
      resolve(srv);
    });
  });
}

/* ==================== Isolated Exit IP Verification ==================== */
async function fetchIsolatedIp() {
  const active = getActiveProxy();
  try {
    const { stdout } = await execFileAsync('curl.exe', [
      '-fsS', '--max-time', '10',
      '-x', BRIDGE_URL,
      'https://api.ipify.org',
    ], { timeout: 12000 });
    const ip = stdout.trim();
    return {
      ok: Boolean(ip),
      ip,
      safe: Boolean(ip) && !isProtectedIp(ip),
      mainProtectedIp: MAIN_PROTECTED_IP,
      proxyName: active.name,
      proxyDisplay: active.display,
    };
  } catch (e) {
    return {
      ok: false,
      ip: '',
      safe: false,
      mainProtectedIp: MAIN_PROTECTED_IP,
      proxyName: active.name,
      proxyDisplay: active.display,
      error: e.message,
    };
  }
}

/* ==================== Native Isolated Codex Desktop Launcher ==================== */
function peekAuthInfo(authPath) {
  const d = readJsonSafe(authPath);
  if (!d || !d.tokens) return { email: '', accountId: '', hasTokens: false };
  let email = '';
  const tok = d.tokens.id_token || '';
  if (tok && tok.split('.').length === 3) {
    try {
      const payload = tok.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      const claims = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
      email = claims.email || '';
    } catch {}
  }
  return {
    email,
    accountId: d.tokens.account_id || '',
    hasTokens: Boolean(d.tokens.access_token && d.tokens.id_token),
  };
}

function isDisposableAccount(accountId, email) {
  const all = listAccountFiles();
  return all.some((a) =>
    (accountId && a.accountId && a.accountId === accountId) ||
    (email && a.email && a.email.toLowerCase() === email.toLowerCase())
  );
}

function backupMainAuthIfPresent() {
  fs.mkdirSync(CODEX_VAULT_DIR, { recursive: true });
  if (!fs.existsSync(MAIN_CODEX_AUTH)) return;
  const info = peekAuthInfo(MAIN_CODEX_AUTH);
  if (info.hasTokens && !isDisposableAccount(info.accountId, info.email)) {
    fs.copyFileSync(MAIN_CODEX_AUTH, CODEX_VAULT_AUTH);
  }
}

async function findCodexDesktopExe() {
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-Command',
    "$p = Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1; if ($p) { Join-Path $p.InstallLocation 'app\\ChatGPT.exe' }",
  ], { timeout: 6000 });
  const exe = stdout.trim();
  if (!exe || !fs.existsSync(exe)) {
    throw new Error('未找到 Windows 商店版 Codex（OpenAI.Codex\\app\\ChatGPT.exe）');
  }
  return exe;
}

async function getCodexDesktopProcessInfo() {
  try {
    const marker = `${BRIDGE_HOST}:${BRIDGE_PORT}`;
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-Command',
      `$p = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'ChatGPT.exe' -and $_.CommandLine -notlike '*--type=*' }); $p | ForEach-Object { "$($_.ProcessId)|$($_.CommandLine -like '*${marker}*')" }`,
    ], { timeout: 5000 });
    const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
    const pids = [];
    let isolatedProxy = false;
    for (const line of lines) {
      const [pidStr, isoStr] = line.split('|');
      const pid = Number(pidStr);
      if (Number.isFinite(pid) && pid > 0) pids.push(pid);
      if (String(isoStr).trim().toLowerCase() === 'true') isolatedProxy = true;
    }
    return { running: pids.length > 0, pids, isolatedProxy };
  } catch {
    return { running: false, pids: [], isolatedProxy: false };
  }
}

async function stopAllCodexDesktop() {
  const info = await getCodexDesktopProcessInfo();
  for (const pid of info.pids) {
    await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeout: 5000 }).catch(() => {});
  }
  await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-Command',
    "Get-Process -Name 'ChatGPT','codex' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue",
  ], { timeout: 5000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 600));
  const after = await getCodexDesktopProcessInfo();
  return { stopped: !after.running, killed: info.pids };
}

function readNativeCodexState() {
  const st = readJsonSafe(NATIVE_STATE_FILE) || {};
  const activeAuth = peekAuthInfo(MAIN_CODEX_AUTH);
  const vaultAuth = peekAuthInfo(CODEX_VAULT_AUTH);
  const activeIsDisposable = isDisposableAccount(activeAuth.accountId, activeAuth.email);
  return {
    file: activeIsDisposable ? (st.file || '') : '',
    email: activeAuth.email || st.email || '',
    isMainAccount: !activeIsDisposable && activeAuth.hasTokens,
    mainEmail: vaultAuth.email || (!activeIsDisposable ? activeAuth.email : ''),
    hasVault: vaultAuth.hasTokens,
    launchedAt: st.launchedAt || 0,
    exitIp: activeIsDisposable ? (st.exitIp || '') : '',
    proxyName: activeIsDisposable ? (st.proxyName || '') : '',
  };
}

function writeNativeAuthToMainCodex(acc) {
  backupMainAuthIfPresent();

  const officialAuth = {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: acc.idToken || '',
      access_token: acc.accessToken || '',
      refresh_token: acc.refreshToken || '',
      account_id: acc.accountId || '',
    },
    last_refresh: acc.lastRefresh || new Date().toISOString(),
  };
  if (!officialAuth.tokens.access_token || !officialAuth.tokens.id_token) {
    throw new Error('该账号缺少 id_token 或 access_token，请重新登录');
  }

  // Ensure config.toml stays pure native (strips legacy model_provider = "vela" if present)
  if (fs.existsSync(MAIN_CODEX_CFG)) {
    const raw = fs.readFileSync(MAIN_CODEX_CFG, 'utf8');
    const cleaned = raw.replace(/^model_provider\s*=\s*"vela"[^\r\n]*/gm, '# model_provider = "vela"');
    if (cleaned !== raw) fs.writeFileSync(MAIN_CODEX_CFG, cleaned, 'utf8');
  }

  fs.mkdirSync(MAIN_CODEX_DIR, { recursive: true });
  fs.writeFileSync(MAIN_CODEX_AUTH, JSON.stringify(officialAuth, null, 2), 'utf8');
}

async function launchIsolatedCodex(file) {
  const all = listAccountFiles();
  const targetFile = file ? safeFileName(file) : (all.find((a) => a.active)?.file || all[0]?.file);
  if (!targetFile) throw new Error('账号池为空，请先点击「+ 添加新号」登录一个隔离账号');
  const acc = all.find((a) => a.file === targetFile);
  if (!acc) throw new Error('未找到指定账号凭证');

  // Mandatory pre-launch circuit breaker: verify live exit IP != mainProtectedIp
  const ipCheck = await fetchIsolatedIp();
  if (!ipCheck.ok) {
    throw new Error(`当前代理「${ipCheck.proxyName}」(${ipCheck.proxyDisplay}) 未连通，已阻断启动，绝不回退默认出口！`);
  }
  if (!ipCheck.safe) {
    throw new Error(`防串台硬熔断：当前代理出口 (${ipCheck.ip}) 与受保护主力 IP (${MAIN_PROTECTED_IP}) 相同，拒绝启动！`);
  }

  const chatExe = await findCodexDesktopExe();

  backupMainAuthIfPresent();
  await stopAllCodexDesktop();
  writeNativeAuthToMainCodex(acc);

  // NODE_USE_ENV_PROXY=1 forces Node/Electron background services to honor HTTP_PROXY/HTTPS_PROXY
  const child = spawn(chatExe, [
    `--proxy-server=${BRIDGE_URL}`,
    '--proxy-bypass-list=127.0.0.1;localhost;[::1]',
  ], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      NODE_USE_ENV_PROXY: '1',
      ELECTRON_GET_USE_PROXY: 'true',
      GLOBAL_AGENT_HTTP_PROXY: BRIDGE_URL,
      GLOBAL_AGENT_HTTPS_PROXY: BRIDGE_URL,
      GLOBAL_AGENT_NO_PROXY: '127.0.0.1,localhost,::1',
      HTTP_PROXY: BRIDGE_URL,
      HTTPS_PROXY: BRIDGE_URL,
      ALL_PROXY: BRIDGE_URL,
      http_proxy: BRIDGE_URL,
      https_proxy: BRIDGE_URL,
      all_proxy: BRIDGE_URL,
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1',
      TEMP: TEMP_DIR,
      TMP: TEMP_DIR,
    },
  });
  child.unref();

  fs.writeFileSync(NATIVE_STATE_FILE, JSON.stringify({
    file: acc.file,
    email: acc.email,
    launchedAt: Date.now(),
    exitIp: ipCheck.ip,
    proxyName: ipCheck.proxyName,
  }, null, 2), 'utf8');

  await new Promise((r) => setTimeout(r, 1200));
  const procInfo = await getCodexDesktopProcessInfo();
  return {
    ok: true,
    pid: procInfo.pids[0] || child.pid,
    email: acc.email,
    file: acc.file,
    ipCheck,
  };
}

async function restoreMainCodex(launchAfter = true) {
  if (!fs.existsSync(CODEX_VAULT_AUTH)) {
    throw new Error(`未找到主力号保险箱备份（${CODEX_VAULT_AUTH}）`);
  }
  await stopAllCodexDesktop();
  fs.copyFileSync(CODEX_VAULT_AUTH, MAIN_CODEX_AUTH);
  if (fs.existsSync(MAIN_CODEX_CFG)) {
    const raw = fs.readFileSync(MAIN_CODEX_CFG, 'utf8');
    const cleaned = raw.replace(/^model_provider\s*=\s*"vela"[^\r\n]*/gm, '# model_provider = "vela"');
    if (cleaned !== raw) fs.writeFileSync(MAIN_CODEX_CFG, cleaned, 'utf8');
  }
  const restored = peekAuthInfo(MAIN_CODEX_AUTH);
  if (launchAfter) {
    const chatExe = await findCodexDesktopExe();
    const cleanEnv = { ...process.env, TEMP: TEMP_DIR, TMP: TEMP_DIR };
    for (const k of [
      'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
      'http_proxy', 'https_proxy', 'all_proxy',
      'NODE_USE_ENV_PROXY', 'ELECTRON_GET_USE_PROXY',
      'GLOBAL_AGENT_HTTP_PROXY', 'GLOBAL_AGENT_HTTPS_PROXY', 'GLOBAL_AGENT_NO_PROXY',
    ]) {
      delete cleanEnv[k];
    }
    const child = spawn(chatExe, [], { detached: true, stdio: 'ignore', env: cleanEnv });
    child.unref();
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { ok: true, email: restored.email, launched: launchAfter };
}

/* ==================== Account Pool & Health / Quota Check ==================== */
function listAccountFiles() {
  const items = [];
  for (const [dir, active] of [[AUTH_DIR, true], [STANDBY_DIR, false]]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json') || !name.startsWith('codex-')) continue;
      const fullPath = path.join(dir, name);
      const data = readJsonSafe(fullPath);
      if (!data) continue;
      items.push({
        file: name,
        fullPath,
        active,
        email: data.email || name,
        accountId: data.account_id || '',
        planType: data.plan_type || (name.includes('-plus') ? 'plus' : 'unknown'),
        lastRefresh: data.last_refresh || '',
        expired: data.expired || '',
        accessToken: data.access_token || '',
        refreshToken: data.refresh_token || '',
        idToken: data.id_token || '',
      });
    }
  }
  items.sort((a, b) => Number(b.active) - Number(a.active) || a.email.localeCompare(b.email));
  return items;
}

function runCurlHealthCheck(acc) {
  return new Promise((resolve, reject) => {
    const cfgLines = [
      `url = "https://chatgpt.com/backend-api/wham/usage"`,
      `proxy = "${escapeCurlQuoted(BRIDGE_URL)}"`,
      `header = "Authorization: Bearer ${escapeCurlQuoted(acc.accessToken)}"`,
      `header = "ChatGPT-Account-Id: ${escapeCurlQuoted(acc.accountId)}"`,
      `header = "User-Agent: codex_cli_rs/0.144.1"`,
      `header = "Accept: application/json"`,
      `write-out = "\\n__HTTP_CODE__:%{http_code}"`,
      '',
    ].join('\n');

    const child = spawn('curl.exe', ['-sS', '--compressed', '--max-time', '15', '--config', '-'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TEMP: TEMP_DIR, TMP: TEMP_DIR },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('curl timeout'));
    }, 18000);

    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const err = new Error(stderr.trim() || `curl exit ${code}`);
        err.code = code;
        err.stderr = stderr;
        return reject(err);
      }
      resolve(stdout);
    });
    child.stdin.end(cfgLines, 'utf8');
  });
}

async function inspectAccountHealth(acc) {
  if (!acc.accessToken) {
    return { state: 'invalid', label: '凭证缺失', detail: 'access_token 为空', quota5h: null, quota7d: null };
  }

  try {
    let stdout = '';
    try {
      stdout = await runCurlHealthCheck(acc);
    } catch {
      await new Promise((r) => setTimeout(r, 600));
      stdout = await runCurlHealthCheck(acc);
    }

    const marker = '\n__HTTP_CODE__:';
    const idx = stdout.lastIndexOf(marker);
    const body = idx >= 0 ? stdout.slice(0, idx).trim() : stdout.trim();
    const httpCode = idx >= 0 ? Number(stdout.slice(idx + marker.length).trim()) : 0;

    if (httpCode === 0) {
      return { state: 'network_error', label: '代理未通', detail: '当前选中的隔离代理未连通或超时', quota5h: null, quota7d: null };
    }

    let parsed = null;
    try { parsed = JSON.parse(body); } catch {}
    const low = body.toLowerCase();

    if (httpCode === 200 && parsed && parsed.rate_limit) {
      const rl = parsed.rate_limit;
      const w5 = rl.primary_window || null;
      const w7 = rl.secondary_window || null;
      const quota5h = w5 ? {
        usedPercent: Number(w5.used_percent ?? 0),
        leftPercent: Math.max(0, 100 - Number(w5.used_percent ?? 0)),
        resetAfterSeconds: Number(w5.reset_after_seconds ?? 0),
        resetAt: Number(w5.reset_at ?? 0),
      } : null;
      const quota7d = w7 ? {
        usedPercent: Number(w7.used_percent ?? 0),
        leftPercent: Math.max(0, 100 - Number(w7.used_percent ?? 0)),
        resetAfterSeconds: Number(w7.reset_after_seconds ?? 0),
        resetAt: Number(w7.reset_at ?? 0),
      } : null;

      if (rl.limit_reached || rl.allowed === false) {
        return {
          state: 'limited',
          label: '活跃中 · 限额已满',
          detail: parsed.rate_limit_reached_type || '账号存活，等待窗口重置',
          planType: parsed.plan_type || acc.planType,
          quota5h,
          quota7d,
        };
      }
      return {
        state: 'ok',
        label: '活跃中',
        detail: '已通过官方接口实测存活',
        planType: parsed.plan_type || acc.planType,
        quota5h,
        quota7d,
      };
    }

    if (httpCode === 429) {
      return { state: 'limited', label: '活跃中 · 限额已满', detail: 'HTTP 429 触发速率限制', quota5h: null, quota7d: null };
    }

    if (
      low.includes('account_deactivated') ||
      low.includes('user_deactivated') ||
      low.includes('deactivated') ||
      low.includes('banned') ||
      low.includes('suspended') ||
      low.includes('terminated')
    ) {
      return { state: 'banned', label: '已封号', detail: `HTTP ${httpCode} · 账号已被官方停用`, quota5h: null, quota7d: null };
    }

    if (httpCode === 401 || httpCode === 403) {
      const errCode = parsed?.error?.code || parsed?.detail?.code || parsed?.detail || `HTTP ${httpCode}`;
      const isBanHint = String(errCode).toLowerCase().includes('invalid_grant') || String(errCode).toLowerCase().includes('deactiv');
      return {
        state: isBanHint ? 'banned' : 'expired',
        label: isBanHint ? '已封号' : '已封号 / 失效',
        detail: `HTTP ${httpCode} · ${String(errCode).slice(0, 80)}`,
        httpCode,
        repairKind: isBanHint ? '' : 'auth',
        repairLabel: httpCode === 401 ? '尝试修复 401' : '尝试修复',
        quota5h: null,
        quota7d: null,
      };
    }

    return {
      state: 'network_error',
      label: `异常 HTTP ${httpCode}`,
      detail: body.slice(0, 100) || `HTTP ${httpCode}`,
      httpCode,
      repairKind: 'network',
      repairLabel: '尝试修复',
      quota5h: null,
      quota7d: null,
    };
  } catch (e) {
    const errLine = String(e.stderr || e.message || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
    const codeHint = e.code ? `curl ${e.code}` : '超时';
    const cleanDetail = errLine.includes('curl:')
      ? errLine.slice(0, 96)
      : `上游隔离线路瞬时抖动（${codeHint}），可点「尝试修复」重测`;
    return {
      state: 'network_error',
      label: '线路超时',
      detail: cleanDetail,
      httpCode: 0,
      repairKind: 'network',
      repairLabel: '尝试修复',
      quota5h: null,
      quota7d: null,
    };
  }
}

function decodeJwtClaims(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

function runCurlRefreshToken(bodyPath) {
  return new Promise((resolve, reject) => {
    const cfgLines = [
      `url = "https://auth.openai.com/oauth/token"`,
      `proxy = "${escapeCurlQuoted(BRIDGE_URL)}"`,
      `request = "POST"`,
      `header = "Content-Type: application/json"`,
      `header = "Accept: application/json"`,
      `header = "User-Agent: codex_cli_rs/0.144.1"`,
      `data-binary = "@${escapeCurlQuoted(bodyPath)}"`,
      `write-out = "\\n__HTTP_CODE__:%{http_code}"`,
      '',
    ].join('\n');

    const child = spawn('curl.exe', ['-sS', '--compressed', '--max-time', '18', '--config', '-'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TEMP: TEMP_DIR, TMP: TEMP_DIR },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('refresh timeout'));
    }, 22000);
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(stderr.trim() || `curl exit ${code}`));
      resolve(stdout);
    });
    child.stdin.end(cfgLines, 'utf8');
  });
}

async function repairAccount401(file) {
  const base = safeFileName(file);
  const all = listAccountFiles();
  const acc = all.find((a) => a.file === base);
  if (!acc) throw new Error('未找到该账号凭证文件');
  if (!acc.refreshToken) {
    return {
      ok: false,
      repaired: false,
      reason: 'missing_refresh_token',
      message: '凭证缺少 refresh_token，无法自动刷新，请重新通过「+ 添加新号」登录',
    };
  }

  // Circuit breaker: strictly verify isolated exit IP != mainProtectedIp
  const ipCheck = await fetchIsolatedIp();
  if (!ipCheck.ok || !ipCheck.safe) {
    return {
      ok: false,
      repaired: false,
      reason: 'proxy_blocked',
      message: !ipCheck.ok
        ? `当前隔离代理「${ipCheck.proxyName}」未连通，已阻断刷新（绝不回退默认出口）`
        : `防串台熔断：出口 IP (${ipCheck.ip}) 与受保护主力 IP 相同，已阻断刷新`,
    };
  }

  const accessClaims = decodeJwtClaims(acc.accessToken) || {};
  const idClaims = decodeJwtClaims(acc.idToken) || {};
  const audFirst = Array.isArray(idClaims.aud) ? idClaims.aud[0] : idClaims.aud;
  const clientId = String(accessClaims.client_id || audFirst || 'app_EMoamEEZ73f0CkXaXp7hrann');

  fs.mkdirSync(TEMP_DIR, { recursive: true });
  const bodyPath = path.join(TEMP_DIR, `vela-rf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`);
  let stdout = '';
  try {
    fs.writeFileSync(bodyPath, JSON.stringify({
      client_id: clientId,
      grant_type: 'refresh_token',
      refresh_token: acc.refreshToken,
    }), 'utf8');
    stdout = await runCurlRefreshToken(bodyPath);
  } catch (e) {
    return {
      ok: false,
      repaired: false,
      reason: 'network_error',
      message: `刷新请求网络超时或代理异常（${String(e.message || e).slice(0, 80)}），未修改原凭证，请稍后再试`,
    };
  } finally {
    try { if (fs.existsSync(bodyPath)) fs.unlinkSync(bodyPath); } catch {}
  }

  const marker = '\n__HTTP_CODE__:';
  const idx = stdout.lastIndexOf(marker);
  const body = idx >= 0 ? stdout.slice(0, idx).trim() : stdout.trim();
  const httpCode = idx >= 0 ? Number(stdout.slice(idx + marker.length).trim()) : 0;
  let parsed = null;
  try { parsed = JSON.parse(body); } catch {}

  if (httpCode !== 200 || !parsed || !parsed.access_token) {
    const errCode = parsed?.error?.code || parsed?.error?.message || parsed?.error || parsed?.detail || `HTTP ${httpCode}`;
    const errText = String(errCode).slice(0, 120);
    const low = (errText + ' ' + body).toLowerCase();
    const isRevoked =
      low.includes('invalid_grant') ||
      low.includes('refresh_token_reused') ||
      low.includes('refresh_token_expired') ||
      low.includes('refresh_token_invalidated') ||
      low.includes('token_revoked') ||
      low.includes('account_deactivated') ||
      low.includes('user_deactivated') ||
      low.includes('deactivated');
    return {
      ok: false,
      repaired: false,
      reason: isRevoked ? 'revoked' : 'refresh_failed',
      httpCode,
      message: isRevoked
        ? `无法自动修复（${errText}）：refresh_token 已失效或账号已被官方吊销/封禁，需重新登录或换号`
        : `刷新失败（HTTP ${httpCode} · ${errText}），原凭证未改动`,
    };
  }

  const rawObj = readJsonSafe(acc.fullPath) || {};
  const nowIso = new Date().toISOString();
  const newAccessClaims = decodeJwtClaims(parsed.access_token) || {};
  const nextExpired = Number.isFinite(Number(newAccessClaims.exp))
    ? new Date(Number(newAccessClaims.exp) * 1000).toISOString()
    : (parsed.expires_in ? new Date(Date.now() + Number(parsed.expires_in) * 1000).toISOString() : rawObj.expired || '');

  const updatedObj = {
    ...rawObj,
    access_token: parsed.access_token,
    id_token: parsed.id_token || rawObj.id_token || '',
    refresh_token: parsed.refresh_token || rawObj.refresh_token || '',
    last_refresh: nowIso,
    expired: nextExpired,
    proxy_url: BRIDGE_URL,
  };
  fs.writeFileSync(acc.fullPath, JSON.stringify(updatedObj, null, 2), 'utf8');

  const activeAuth = peekAuthInfo(MAIN_CODEX_AUTH);
  if (
    isDisposableAccount(activeAuth.accountId, activeAuth.email) &&
    ((acc.accountId && activeAuth.accountId === acc.accountId) || (acc.email && activeAuth.email.toLowerCase() === acc.email.toLowerCase()))
  ) {
    const mainObj = readJsonSafe(MAIN_CODEX_AUTH) || { auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: {} };
    mainObj.tokens = {
      ...(mainObj.tokens || {}),
      access_token: updatedObj.access_token,
      id_token: updatedObj.id_token,
      refresh_token: updatedObj.refresh_token,
      account_id: updatedObj.account_id || acc.accountId,
    };
    mainObj.last_refresh = nowIso;
    fs.writeFileSync(MAIN_CODEX_AUTH, JSON.stringify(mainObj, null, 2), 'utf8');
  }

  const recheckAcc = {
    ...acc,
    accessToken: updatedObj.access_token,
    idToken: updatedObj.id_token,
    refreshToken: updatedObj.refresh_token,
    lastRefresh: nowIso,
    expired: nextExpired,
  };
  const health = {
    file: acc.file,
    email: acc.email,
    active: acc.active,
    ...(await inspectAccountHealth(recheckAcc)),
  };
  const ledger = recordLedgerFromHealthResults([health]);
  const repaired = health.state === 'ok' || health.state === 'limited';
  return {
    ok: true,
    repaired,
    exitIp: ipCheck.ip,
    health,
    ledger: computeLedgerSummary(ledger),
    message: repaired
      ? `已通过隔离通道 (${ipCheck.ip}) 刷新令牌并复检通过：${health.label}`
      : `令牌已刷新，但复检仍异常：${health.detail || health.label}`,
  };
}

async function repairAccountNetwork(file) {
  const base = safeFileName(file);
  const all = listAccountFiles();
  const acc = all.find((a) => a.file === base);
  if (!acc) throw new Error('未找到该账号凭证文件');

  const ipCheck = await fetchIsolatedIp();
  if (!ipCheck.ok) {
    return {
      ok: false,
      repaired: false,
      reason: 'proxy_down',
      message: `隔离代理「${ipCheck.proxyName}」(${ipCheck.proxyDisplay}) 未连通，请检查 Clash/路由器或切换前置中转`,
    };
  }
  if (!ipCheck.safe) {
    return {
      ok: false,
      repaired: false,
      reason: 'proxy_blocked',
      message: `防串台熔断：出口 IP (${ipCheck.ip}) 与受保护主力 IP 相同，已阻断请求`,
    };
  }

  let res = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    res = await inspectAccountHealth(acc);
    if (res.state !== 'network_error') break;
    if (attempt < 2) await new Promise((r) => setTimeout(r, 900));
  }
  const health = { file: acc.file, email: acc.email, active: acc.active, ...res };
  const ledger = recordLedgerFromHealthResults([health]);
  const repaired = health.state === 'ok' || health.state === 'limited';
  return {
    ok: repaired,
    repaired,
    exitIp: ipCheck.ip,
    health,
    ledger: computeLedgerSummary(ledger),
    message: repaired
      ? `线路已恢复（出口 ${ipCheck.ip}）：${health.label}`
      : `隔离出口 ${ipCheck.ip} 已通，但接口仍返回：${health.detail || health.label}${health.repairKind === 'auth' ? '（可再点尝试修复令牌）' : ''}`,
  };
}

function safeFileName(file) {
  const base = path.basename(String(file || ''));
  if (!base || base !== file || !base.endsWith('.json') || !base.startsWith('codex-')) {
    throw new Error('Invalid account file name');
  }
  return base;
}

function moveAccountFile(file, toActive) {
  const base = safeFileName(file);
  const src = path.join(toActive ? STANDBY_DIR : AUTH_DIR, base);
  const dst = path.join(toActive ? AUTH_DIR : STANDBY_DIR, base);
  if (fs.existsSync(dst)) return;
  if (!fs.existsSync(src)) throw new Error(`Account file not found: ${base}`);
  fs.renameSync(src, dst);
}

function deleteAccountFile(file) {
  const base = safeFileName(file);
  for (const dir of [AUTH_DIR, STANDBY_DIR]) {
    const p = path.join(dir, base);
    if (fs.existsSync(p)) {
      const data = readJsonSafe(p);
      if (data && data.email) markAccountDeletedInLedger(data.email);
      fs.unlinkSync(p);
      return true;
    }
  }
  return false;
}

/* ==================== Isolated InPrivate Edge/Chrome OAuth Login ==================== */
function findBrowser() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function cleanupLogin() {
  if (loginState.proc && !loginState.proc.killed) {
    try { loginState.proc.kill('SIGKILL'); } catch {}
  }
  loginState.proc = null;
  loginState.running = false;
}

function getPublicLoginState() {
  return {
    running: loginState.running,
    stage: loginState.stage,
    message: loginState.message,
    authUrl: loginState.authUrl,
    exitIp: loginState.exitIp,
    startedAt: loginState.startedAt,
  };
}

function isValidOpenAiAuthUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' && u.hostname === 'auth.openai.com';
  } catch {
    return false;
  }
}

async function startOAuthLogin() {
  if (loginState.running) {
    return { ok: true, alreadyRunning: true, state: getPublicLoginState() };
  }
  if (!CPA_EXE_PATH || !fs.existsSync(CPA_EXE_PATH)) {
    return {
      ok: false,
      error: '未配置可选的 cliProxyApi.exe 路径，请在 vela.config.json 中设置 cliProxyApi.exePath（或手动将 codex-*.json 放入 data/auth/）',
    };
  }

  loginState = {
    running: true,
    stage: 'checking_ip',
    message: '正在核验当前隔离代理出口 IP...',
    authUrl: '',
    exitIp: '',
    startedAt: Date.now(),
    proc: null,
  };

  const ipCheck = await fetchIsolatedIp();
  if (!ipCheck.ok) {
    loginState.running = false;
    loginState.stage = 'error';
    loginState.message = `当前代理「${ipCheck.proxyName}」(${ipCheck.proxyDisplay}) 不可达，已阻止登录`;
    return { ok: false, error: loginState.message };
  }
  if (!ipCheck.safe) {
    loginState.running = false;
    loginState.stage = 'error';
    loginState.message = `防串台熔断：出口 IP (${ipCheck.ip}) 与受保护主力 IP (${MAIN_PROTECTED_IP}) 相同，拒绝登录！`;
    return { ok: false, error: loginState.message };
  }
  loginState.exitIp = ipCheck.ip;

  const browser = findBrowser();
  if (!browser) {
    loginState.running = false;
    loginState.stage = 'error';
    loginState.message = '未找到 Edge 或 Chrome 浏览器';
    return { ok: false, error: loginState.message };
  }

  try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch {}
  fs.mkdirSync(PROFILE_DIR, { recursive: true });

  loginState.stage = 'launching';
  loginState.message = `隔离出口 ${ipCheck.ip}（${ipCheck.proxyName}）已验真，正在拉起无痕浏览器...`;

  const procArgs = ['-codex-login', '-no-browser', '-login-proxy', BRIDGE_URL];
  if (CPA_CFG_PATH && fs.existsSync(CPA_CFG_PATH)) {
    procArgs.unshift('-config', CPA_CFG_PATH);
  }
  const proc = spawn(CPA_EXE_PATH, procArgs, {
    cwd: path.dirname(CPA_EXE_PATH),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, TEMP: TEMP_DIR, TMP: TEMP_DIR },
  });
  loginState.proc = proc;

  let browserOpened = false;
  const onData = (chunk) => {
    if (loginState.stage === 'cancelled') return;
    const text = chunk.toString('utf8');
    const m = text.match(/(https:\/\/auth\.openai\.com\/\S+)/);
    if (m && !browserOpened && isValidOpenAiAuthUrl(m[1])) {
      browserOpened = true;
      loginState.authUrl = m[1];
      loginState.stage = 'waiting_user';
      loginState.message = `已在无痕浏览器打开登录页（出口 ${ipCheck.ip}），请在 5 分钟内完成登录、2FA 与授权`;
      const flag = browser.toLowerCase().endsWith('msedge.exe') ? '--inprivate' : '--incognito';
      const b = spawn(browser, [
        flag,
        `--proxy-server=${BRIDGE_URL}`,
        `--user-data-dir=${PROFILE_DIR}`,
        '--no-first-run',
        '--no-default-browser-check',
        m[1],
      ], { detached: true, stdio: 'ignore' });
      b.unref();
    }
  };

  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('exit', (code) => {
    loginState.proc = null;
    loginState.running = false;
    if (code === 0) {
      syncOptionalCpaProxyUrl();
      loginState.stage = 'done';
      loginState.message = '新账号授权成功！点击卡片「原生启动 Codex」即可零反代隔离使用';
    } else if (loginState.stage !== 'cancelled') {
      loginState.stage = 'error';
      loginState.message = `登录流程已结束（退出码 ${code}，若超时请重新点击启动）`;
    }
  });

  return { ok: true, state: getPublicLoginState() };
}

/* ==================== Optional Local Reverse Proxy (CLIProxyAPI) ==================== */
function checkPortOpen(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.on('connect', () => finish(true));
    sock.on('timeout', () => finish(false));
    sock.on('error', () => finish(false));
  });
}

async function getCpaPids() {
  try {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-Command',
      "(Get-Process -Name 'cli-proxy-api' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id) -join ','",
    ], { timeout: 4000 });
    return stdout.trim().split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

async function startProxy() {
  if (!CPA_ENABLED || !fs.existsSync(CPA_EXE_PATH)) {
    return { started: false, error: '未在 vela.config.json 配置可用的 cliProxyApi.exePath' };
  }
  syncOptionalCpaProxyUrl();
  if (await checkPortOpen(CPA_HOST, CPA_PORT)) return { started: true, alreadyRunning: true };
  const args = CPA_CFG_PATH && fs.existsSync(CPA_CFG_PATH) ? ['-config', CPA_CFG_PATH] : [];
  const child = spawn(CPA_EXE_PATH, args, {
    cwd: path.dirname(CPA_EXE_PATH),
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, TEMP: TEMP_DIR, TMP: TEMP_DIR },
  });
  child.unref();
  cpaChild = child;
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await checkPortOpen(CPA_HOST, CPA_PORT)) return { started: true, pid: child.pid };
  }
  return { started: false, error: `CLIProxyAPI 启动超时（端口 ${CPA_PORT} 未就绪）` };
}

async function stopProxy() {
  const pids = await getCpaPids();
  if (cpaChild && cpaChild.pid && Number.isInteger(cpaChild.pid) && !pids.includes(cpaChild.pid)) {
    pids.push(cpaChild.pid);
  }
  if (pids.length > 0) {
    await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-Command',
      `Stop-Process -Id ${pids.join(',')} -Force -ErrorAction SilentlyContinue`,
    ], { timeout: 5000 }).catch(() => {});
  }
  cpaChild = null;
  await new Promise((r) => setTimeout(r, 300));
  return { stopped: !(await checkPortOpen(CPA_HOST, CPA_PORT)), killed: pids };
}

/* ==================== Isolated IP Replacement Bridge ==================== */
function runIpTool(payload, timeoutMs = 28000) {
  return new Promise((resolve, reject) => {
    const child = spawn('python', [REPLACE_IP_SCRIPT], {
      cwd: REPO_ROOT,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TEMP: TEMP_DIR, TMP: TEMP_DIR, PYTHONIOENCODING: 'utf-8', VELA_CONFIG: CONFIG_PATH },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('换 IP 脚本执行超时，请检查路由器或网络连通性'));
    }, timeoutMs);

    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`无法启动换 IP 脚本: ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed = null;
      try { parsed = JSON.parse(stdout.trim()); } catch {}
      if (parsed && parsed.ok) return resolve(parsed);
      const msg = (parsed && parsed.error) || stderr.trim() || stdout.trim() || `脚本退出码 ${code}`;
      reject(new Error(msg));
    });
    child.stdin.end(JSON.stringify(payload || {}));
  });
}

/* ==================== HTTP Server & Localhost Security Guards ==================== */
function isAllowedLocalHost(hostHeader) {
  if (!hostHeader) return true;
  const h = String(hostHeader).toLowerCase().trim();
  const allowed = new Set([
    `${VELA_HOST}:${VELA_PORT}`,
    `127.0.0.1:${VELA_PORT}`,
    `localhost:${VELA_PORT}`,
  ]);
  return allowed.has(h);
}

function isAllowedOrigin(req) {
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite === 'cross-site') return false;
  const origin = String(req.headers.origin || '').trim();
  if (!origin) return true; // Non-browser local CLI callers
  try {
    const u = new URL(origin);
    return (
      u.protocol === 'http:' &&
      ['127.0.0.1', 'localhost'].includes(u.hostname) &&
      Number(u.port || 80) === VELA_PORT
    );
  } catch {
    return false;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;
    req.on('data', (c) => {
      if (failed) return;
      total += c.length;
      if (total > 1024 * 1024) {
        failed = true;
        req.destroy();
        return reject(new Error('Body too large'));
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (failed) return;
      const data = Buffer.concat(chunks).toString('utf8');
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', (err) => {
      if (!failed) reject(err);
    });
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  // DNS rebinding & cross-site CSRF protection for local control plane
  if (!isAllowedLocalHost(req.headers.host)) {
    return sendJson(res, 403, { error: 'Forbidden host' });
  }
  if ((req.method !== 'GET' && req.method !== 'HEAD') && !isAllowedOrigin(req)) {
    return sendJson(res, 403, { error: 'Cross-origin request blocked' });
  }

  const u = new URL(req.url || '/', `http://${VELA_HOST}:${VELA_PORT}`);
  const p = u.pathname;

  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const html = fs.readFileSync(INDEX_HTML, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
      });
      return res.end(html);
    }

    if (req.method === 'GET' && p === '/favicon.ico') {
      if (fs.existsSync(ICON_PATH)) {
        res.writeHead(200, { 'Content-Type': 'image/x-icon' });
        return res.end(fs.readFileSync(ICON_PATH));
      }
      res.writeHead(204);
      return res.end();
    }

    if (req.method === 'GET' && p === '/api/status') {
      const [proxyRunning, procInfo, ipCheck] = await Promise.all([
        checkPortOpen(CPA_HOST, CPA_PORT),
        getCodexDesktopProcessInfo(),
        u.searchParams.get('checkIp') === '1' ? fetchIsolatedIp() : Promise.resolve(null),
      ]);
      const rawAccounts = listAccountFiles();
      const accounts = rawAccounts.map(({ accessToken, refreshToken, idToken, fullPath, ...pub }) => pub);
      const nativeState = readNativeCodexState();
      return sendJson(res, 200, {
        meta: {
          mainProtectedIp: MAIN_PROTECTED_IP,
          bridgeUrl: BRIDGE_URL,
          routerEnabled: ROUTER_ENABLED,
          routerHost: ROUTER_ENABLED ? ROUTER_HOST : '',
          cpaEnabled: CPA_ENABLED,
          cpaPort: CPA_PORT,
        },
        proxies: getPublicProxyStore(),
        ipCheck,
        nativeCodex: {
          running: procInfo.running,
          isolatedProxy: procInfo.isolatedProxy,
          pids: procInfo.pids,
          ...nativeState,
        },
        accounts,
        ledger: computeLedgerSummary(),
        dshProxy: { running: proxyRunning },
        login: getPublicLoginState(),
      });
    }

    if (req.method === 'POST' && p === '/api/proxies/select') {
      const body = await readBody(req);
      const store = loadProxyStore();
      if (!store.items.some((x) => x.id === body.id)) throw new Error('未找到该代理');
      store.activeId = body.id;
      saveProxyStore(store);
      syncOptionalCpaProxyUrl();
      const ipCheck = await fetchIsolatedIp();
      return sendJson(res, 200, { ok: true, proxies: getPublicProxyStore(), ipCheck });
    }

    if (req.method === 'POST' && p === '/api/proxies/add') {
      const body = await readBody(req);
      const name = String(body.name || '').trim();
      if (!name) throw new Error('请填写代理名称');
      const parsed = parseProxyUrl(body.url);
      const store = loadProxyStore();
      const id = 'p_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
      store.items.push({ id, name, url: parsed.normalizedUrl, builtin: false });
      if (body.activate !== false) store.activeId = id;
      saveProxyStore(store);
      syncOptionalCpaProxyUrl();
      const ipCheck = body.activate !== false ? await fetchIsolatedIp() : null;
      return sendJson(res, 200, { ok: true, id, proxies: getPublicProxyStore(), ipCheck });
    }

    if (req.method === 'POST' && p === '/api/proxies/delete') {
      const body = await readBody(req);
      const store = loadProxyStore();
      const target = store.items.find((x) => x.id === body.id);
      if (!target) throw new Error('未找到该代理');
      if (store.items.length <= 1) throw new Error('至少保留一条隔离代理');
      store.items = store.items.filter((x) => x.id !== body.id);
      if (store.activeId === body.id) store.activeId = store.items[0].id;
      saveProxyStore(store);
      syncOptionalCpaProxyUrl();
      return sendJson(res, 200, { ok: true, proxies: getPublicProxyStore() });
    }

    if (req.method === 'POST' && p === '/api/native/launch') {
      const body = await readBody(req);
      return sendJson(res, 200, await launchIsolatedCodex(body.file));
    }

    if (req.method === 'POST' && p === '/api/native/stop') {
      return sendJson(res, 200, await stopAllCodexDesktop());
    }

    if (req.method === 'POST' && p === '/api/native/restore-main') {
      const body = await readBody(req);
      return sendJson(res, 200, await restoreMainCodex(body.launch !== false));
    }

    if (req.method === 'GET' && p === '/api/health') {
      const targetFile = u.searchParams.get('file');
      const all = listAccountFiles();
      const list = targetFile ? all.filter((a) => a.file === targetFile) : all;
      const results = await Promise.all(
        list.map(async (acc) => ({
          file: acc.file,
          email: acc.email,
          active: acc.active,
          ...(await inspectAccountHealth(acc)),
        }))
      );
      const ledger = recordLedgerFromHealthResults(results);
      return sendJson(res, 200, { checkedAt: Date.now(), results, ledger: computeLedgerSummary(ledger) });
    }

    if (req.method === 'GET' && p === '/api/ledger') {
      const ledger = syncLiveAccountsIntoLedger();
      const summary = computeLedgerSummary(ledger);
      const tokenPricing = await buildTokenPricingSummary(ledger);
      return sendJson(res, 200, { ...summary, tokenPricing });
    }

    if (req.method === 'GET' && p === '/api/ledger/tokens') {
      const ledger = loadLedger();
      return sendJson(res, 200, { ok: true, tokenPricing: await buildTokenPricingSummary(ledger) });
    }

    if (req.method === 'POST' && p === '/api/ledger/token-pricing') {
      const body = await readBody(req);
      const ledger = loadLedger();
      const cur = normalizeTokenPricingConfig(ledger.tokenPricing);
      const next = normalizeTokenPricingConfig({
        mode: body.mode !== undefined ? body.mode : cur.mode,
        selectedModels: body.selectedModels ? { ...cur.selectedModels, ...body.selectedModels } : cur.selectedModels,
        overrides: body.resetOverrides ? {} : (body.overrides !== undefined ? body.overrides : cur.overrides),
        custom: body.custom ? { ...cur.custom, ...body.custom } : cur.custom,
      });
      ledger.tokenPricing = next;
      saveLedger(ledger);
      const summary = computeLedgerSummary(ledger);
      const tokenPricing = await buildTokenPricingSummary(ledger);
      return sendJson(res, 200, { ok: true, ledger: { ...summary, tokenPricing }, tokenPricing });
    }

    if (req.method === 'POST' && p === '/api/ledger/settings') {
      const body = await readBody(req);
      const ledger = loadLedger();
      const monthlyUsd = Number(body.monthlyUsd);
      const weeksPerMonth = Number(body.weeksPerMonth);
      const fxRate = Number(body.fxRate);
      if (Number.isFinite(monthlyUsd) && monthlyUsd > 0 && monthlyUsd <= 10000) ledger.settings.monthlyUsd = monthlyUsd;
      if (Number.isFinite(weeksPerMonth) && weeksPerMonth > 0 && weeksPerMonth <= 31) ledger.settings.weeksPerMonth = weeksPerMonth;
      if (Number.isFinite(fxRate) && fxRate > 0 && fxRate <= 100) ledger.settings.fxRate = fxRate;
      saveLedger(ledger);
      return sendJson(res, 200, { ok: true, ledger: computeLedgerSummary(ledger) });
    }

    if (req.method === 'POST' && p === '/api/ledger/account') {
      const body = await readBody(req);
      const email = String(body.email || '').trim();
      if (!email) throw new Error('账号邮箱/标识不能为空');
      const ledger = loadLedger();
      const resEntry = ensureLedgerEntry(ledger, email, { email });
      if (!resEntry) throw new Error('无效账号');
      const entry = resEntry.entry;
      if (body.costCny !== undefined) {
        const v = Number(body.costCny);
        if (!Number.isFinite(v) || v < 0 || v > 1000000) throw new Error('成本价必须是非负数字');
        entry.costCny = v;
      }
      if (body.manualExtraWeeks !== undefined) {
        const w = Number(body.manualExtraWeeks);
        if (!Number.isFinite(w) || w < 0 || w > 1000) throw new Error('手动补录周数无效');
        entry.manualExtraWeeks = w;
      }
      if (body.note !== undefined) {
        entry.note = String(body.note || '').trim().slice(0, 120);
      }
      if (body.status === 'deleted') {
        entry.deletedAt = entry.deletedAt || Date.now();
      } else if (body.status === 'banned') {
        entry.lastState = 'banned';
        entry.lastLabel = '已封号';
      }
      saveLedger(ledger);
      return sendJson(res, 200, { ok: true, ledger: computeLedgerSummary(ledger) });
    }

    if (req.method === 'POST' && p === '/api/ledger/delete') {
      const body = await readBody(req);
      const key = String(body.email || body.key || '').trim().toLowerCase();
      if (!key) throw new Error('缺少账号标识');
      const ledger = loadLedger();
      delete ledger.accounts[key];
      saveLedger(ledger);
      return sendJson(res, 200, { ok: true, ledger: computeLedgerSummary(ledger) });
    }

    if (req.method === 'POST' && p === '/api/ledger/reset') {
      const body = await readBody(req);
      const ledger = loadLedger();
      if (body.email) {
        delete ledger.accounts[String(body.email).toLowerCase()];
      } else {
        ledger.accounts = {};
      }
      saveLedger(ledger);
      return sendJson(res, 200, { ok: true, ledger: computeLedgerSummary(ledger) });
    }

    if (req.method === 'POST' && p === '/api/account/delete') {
      const body = await readBody(req);
      return sendJson(res, 200, { ok: deleteAccountFile(body.file) });
    }

    if (req.method === 'POST' && p === '/api/account/toggle') {
      const body = await readBody(req);
      moveAccountFile(body.file, Boolean(body.active));
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/account/repair-401') {
      const body = await readBody(req);
      return sendJson(res, 200, await repairAccount401(body.file));
    }

    if (req.method === 'POST' && p === '/api/account/repair') {
      const body = await readBody(req);
      const kind = body.kind === 'network' ? 'network' : 'auth';
      return sendJson(res, 200, kind === 'network'
        ? await repairAccountNetwork(body.file)
        : await repairAccount401(body.file));
    }

    if (req.method === 'POST' && p === '/api/login/start') {
      return sendJson(res, 200, await startOAuthLogin());
    }

    if (req.method === 'POST' && p === '/api/login/cancel') {
      loginState.stage = 'cancelled';
      loginState.message = '已手动取消登录';
      cleanupLogin();
      return sendJson(res, 200, { ok: true, state: getPublicLoginState() });
    }

    if (req.method === 'GET' && p === '/api/ip/config') {
      const info = await runIpTool({ action: 'inspect' }, 10000);
      const active = getActiveProxy();
      return sendJson(res, 200, {
        ...info,
        upstreamMode: active.host === '127.0.0.1' || active.host === 'localhost' ? 'clash' : 'router',
        upstreamDisplay: active.display,
      });
    }

    if (req.method === 'POST' && p === '/api/ip/relay') {
      const body = await readBody(req);
      const resData = await runIpTool({
        action: 'set-relay',
        dialerProxy: body.dialerProxy,
        syncRouter: body.syncRouter !== false,
        syncClash: body.syncClash !== false,
        dryRun: Boolean(body.dryRun),
      }, 30000);
      let ipCheck = null;
      if (!body.dryRun) {
        await new Promise((r) => setTimeout(r, 450));
        ipCheck = await fetchIsolatedIp();
      }
      const configInfo = await runIpTool({ action: 'inspect' }, 10000).catch(() => null);
      return sendJson(res, 200, {
        ...resData,
        ipCheck,
        config: configInfo,
      });
    }

    if (req.method === 'POST' && p === '/api/ip/replace') {
      const body = await readBody(req);
      const resData = await runIpTool({
        action: 'apply',
        host: body.host,
        port: body.port,
        username: body.username,
        password: body.password,
        syncRouter: body.syncRouter !== false,
        syncClash: body.syncClash !== false,
        dryRun: Boolean(body.dryRun),
      }, 30000);
      let ipCheck = null;
      if (!body.dryRun) {
        await new Promise((r) => setTimeout(r, 450));
        ipCheck = await fetchIsolatedIp();
      }
      const configInfo = await runIpTool({ action: 'inspect' }, 10000).catch(() => null);
      return sendJson(res, 200, {
        ...resData,
        ipCheck,
        matched: Boolean(ipCheck && ipCheck.ok && resData.target && ipCheck.ip === resData.target.host),
        config: configInfo,
      });
    }

    if (req.method === 'POST' && p === '/api/ip/rollback') {
      const body = await readBody(req);
      const resData = await runIpTool({
        action: 'rollback',
        syncRouter: body.syncRouter !== false,
        syncClash: body.syncClash !== false,
      }, 30000);
      await new Promise((r) => setTimeout(r, 450));
      const ipCheck = await fetchIsolatedIp();
      const configInfo = await runIpTool({ action: 'inspect' }, 10000).catch(() => null);
      return sendJson(res, 200, {
        ...resData,
        ipCheck,
        matched: Boolean(ipCheck && ipCheck.ok && resData.target && ipCheck.ip === resData.target.host),
        config: configInfo,
      });
    }

    if (req.method === 'POST' && p === '/api/proxy/start') {
      return sendJson(res, 200, await startProxy());
    }

    if (req.method === 'POST' && p === '/api/proxy/stop') {
      return sendJson(res, 200, await stopProxy());
    }

    if (req.method === 'GET' && p === '/api/fingerprint/status') {
      return sendJson(res, 200, getFingerprintStatus());
    }

    if (req.method === 'POST' && p === '/api/fingerprint/start') {
      const body = await readBody(req);
      const all = listAccountFiles();
      const targetFile = body.file ? safeFileName(body.file) : (readNativeCodexState().file || all[0]?.file);
      const acc = all.find((a) => a.file === targetFile);
      if (!acc) throw new Error('未找到可用于测指纹的隔离账号凭证');
      if (!acc.accessToken) throw new Error('该账号缺少 access_token，请重新登录');
      return sendJson(res, 200, await startFingerprint({
        acc,
        model: body.model,
        count: body.count,
        effort: body.effort,
        bridgeUrl: BRIDGE_URL,
        fetchIsolatedIp,
      }));
    }

    if (req.method === 'POST' && p === '/api/fingerprint/cancel') {
      return sendJson(res, 200, cancelFingerprint());
    }

    if (req.method === 'POST' && p === '/api/fingerprint/history/clear') {
      return sendJson(res, 200, { ok: true, history: clearFingerprintHistory() });
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    sendJson(res, 400, { error: e.message || String(e) });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') process.exit(0);
  console.error(err);
  process.exit(1);
});

await startAlwaysOnBridge();
syncOptionalCpaProxyUrl();

server.listen(VELA_PORT, VELA_HOST, () => {
  console.log(`Vela 2.0 listening on http://${VELA_HOST}:${VELA_PORT}`);
});
