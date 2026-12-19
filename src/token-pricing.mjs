import fs from 'node:fs';
import path from 'node:path';

/**
 * Default API pricing catalog (USD per 1M tokens).
 * Verified 2026-12-19 from official OpenAI, Anthropic, Google, and DeepSeek pricing pages.
 * `null` indicates no confirmed public rate — user can fill it in the UI.
 */
export const DEFAULT_VENDOR_CATALOG = {
  chatgpt: {
    label: 'ChatGPT',
    note: 'OpenAI Standard API（≤272K 上下文）',
    models: {
      'gpt-6.3-astra': { label: 'GPT-6.3 Astra', input: 8.00, cached: 0.40, cacheWrite: 0, output: 40.00 },
      'gpt-6.2-sol': { label: 'GPT-6.2 Sol', input: 2.00, cached: 0.10, cacheWrite: 0, output: 10.00 },
      'gpt-6.1-sol': { label: 'GPT-6.1 Sol', input: 2.00, cached: 0.10, cacheWrite: 0, output: 10.00 },
      'gpt-6.1-terra': { label: 'GPT-6.1 Terra', input: 1.00, cached: 0.05, cacheWrite: 0, output: 5.00 },
      'gpt-6.2-astra': { label: 'GPT-6.2 Astra（待补价）', input: null, cached: null, cacheWrite: 0, output: null },
      'gpt-6-sol': { label: 'GPT-6 Sol（待补价）', input: null, cached: null, cacheWrite: 0, output: null },
      'gpt-6-luna': { label: 'GPT-6 Luna（待补价）', input: null, cached: null, cacheWrite: 0, output: null },
    },
  },
  claude: {
    label: 'Claude',
    note: 'Anthropic API 标准价（5m 缓存写 1.25×）',
    models: {
      'fable-5.2': { label: 'Claude Fable 5.2', input: 8.00, cached: 0.20, cacheWrite: 10.00, output: 40.00 },
      'fable-5.1': { label: 'Claude Fable 5.1', input: 10.00, cached: 0.25, cacheWrite: 12.50, output: 50.00 },
      'opus-5.5': { label: 'Claude Opus 5.5', input: 4.00, cached: 0.20, cacheWrite: 5.00, output: 20.00 },
      'sonnet-5.5': { label: 'Claude Sonnet 5.5', input: 2.00, cached: 0.10, cacheWrite: 2.50, output: 10.00 },
      'haiku-5.5': { label: 'Claude Haiku 5.5 (<100K)', input: 0.10, cached: 0.01, cacheWrite: 0.125, output: 0.50 },
    },
  },
  gemini: {
    label: 'Gemini',
    note: 'Google Gemini API 标准付费层（3.8 Flash 优惠至 2026-12-31）',
    models: {
      '4-carbon': { label: 'Gemini 4 Carbon', input: 4.00, cached: 0.20, cacheWrite: 0, output: 20.00 },
      '4-neon': { label: 'Gemini 4 Neon', input: 3.00, cached: 0.15, cacheWrite: 0, output: 15.00 },
      '4-hydrogen': { label: 'Gemini 4 Hydrogen', input: 1.50, cached: 0.075, cacheWrite: 0, output: 7.50 },
      '3.8-flash-intro': { label: 'Gemini 3.8 Flash（优惠期）', input: 0.75, cached: 0.075, cacheWrite: 0, output: 3.75 },
      '3.8-flash-std': { label: 'Gemini 3.8 Flash（2027标准）', input: 1.50, cached: 0.15, cacheWrite: 0, output: 7.50 },
      '3.1-pro': { label: 'Gemini 3.1 Pro（≤200K）', input: 2.00, cached: 0.20, cacheWrite: 0, output: 12.00 },
      '3.5-flash-lite': { label: 'Gemini 3.5 Flash-Lite', input: 0.30, cached: 0.03, cacheWrite: 0, output: 2.50 },
    },
  },
  deepseek: {
    label: 'DeepSeek',
    note: '峰时为工作日 01-04 / 06-10 UTC，其余闲时半价',
    models: {
      'v4-pro-peak': { label: 'DeepSeek V4 Pro（峰时）', input: 1.32, cached: 0.044, cacheWrite: 0, output: 3.96 },
      'v4-pro-offpeak': { label: 'DeepSeek V4 Pro（闲时）', input: 0.66, cached: 0.022, cacheWrite: 0, output: 1.98 },
      'flash-peak': { label: 'DeepSeek V4.1 Flash（峰时）', input: 0.30, cached: 0.006, cacheWrite: 0, output: 1.20 },
      'flash-offpeak': { label: 'DeepSeek V4.1 Flash（闲时）', input: 0.15, cached: 0.003, cacheWrite: 0, output: 0.60 },
    },
  },
};

export function defaultTokenPricingConfig() {
  return {
    mode: 'plus', // plus | chatgpt | claude | gemini | deepseek | custom
    selectedModels: {
      chatgpt: 'auto', // auto | model slug
      claude: 'opus-5.5',
      gemini: '4-carbon',
      deepseek: 'v4-pro-offpeak',
    },
    overrides: {}, // { vendor: { modelKey: { input, cached, cacheWrite, output } } }
    custom: {
      name: '自定义 API 单价',
      input: 2.00,
      cached: 0.10,
      cacheWrite: 0,
      output: 10.00,
    },
  };
}

function toFiniteOrNull(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 10000 ? n : null;
}

export function normalizeTokenPricingConfig(raw) {
  const def = defaultTokenPricingConfig();
  if (!raw || typeof raw !== 'object') return def;
  const validModes = new Set(['plus', 'chatgpt', 'claude', 'gemini', 'deepseek', 'custom']);
  const mode = validModes.has(raw.mode) ? raw.mode : def.mode;
  const selectedModels = {
    chatgpt: String(raw.selectedModels?.chatgpt || def.selectedModels.chatgpt),
    claude: String(raw.selectedModels?.claude || def.selectedModels.claude),
    gemini: String(raw.selectedModels?.gemini || def.selectedModels.gemini),
    deepseek: String(raw.selectedModels?.deepseek || def.selectedModels.deepseek),
  };
  const overrides = {};
  if (raw.overrides && typeof raw.overrides === 'object') {
    for (const [vendor, modelsObj] of Object.entries(raw.overrides)) {
      if (!DEFAULT_VENDOR_CATALOG[vendor] || !modelsObj || typeof modelsObj !== 'object') continue;
      overrides[vendor] = {};
      for (const [mk, prices] of Object.entries(modelsObj)) {
        if (!prices || typeof prices !== 'object') continue;
        overrides[vendor][mk] = {
          input: toFiniteOrNull(prices.input),
          cached: toFiniteOrNull(prices.cached),
          cacheWrite: toFiniteOrNull(prices.cacheWrite) ?? 0,
          output: toFiniteOrNull(prices.output),
        };
      }
    }
  }
  const c = raw.custom || {};
  return {
    mode,
    selectedModels,
    overrides,
    custom: {
      name: String(c.name || def.custom.name).trim().slice(0, 60) || def.custom.name,
      input: toFiniteOrNull(c.input) ?? def.custom.input,
      cached: toFiniteOrNull(c.cached) ?? def.custom.cached,
      cacheWrite: toFiniteOrNull(c.cacheWrite) ?? 0,
      output: toFiniteOrNull(c.output) ?? def.custom.output,
    },
  };
}

export function getMergedCatalog(cfgInput) {
  const cfg = normalizeTokenPricingConfig(cfgInput);
  const out = {};
  for (const [vendor, meta] of Object.entries(DEFAULT_VENDOR_CATALOG)) {
    const models = {};
    for (const [mk, base] of Object.entries(meta.models)) {
      const ov = cfg.overrides[vendor]?.[mk];
      models[mk] = {
        label: base.label,
        input: ov ? ov.input : base.input,
        cached: ov ? ov.cached : base.cached,
        cacheWrite: ov ? (ov.cacheWrite ?? 0) : (base.cacheWrite ?? 0),
        output: ov ? ov.output : base.output,
        isCustomOverride: Boolean(ov),
      };
    }
    if (cfg.overrides[vendor]) {
      for (const [mk, ov] of Object.entries(cfg.overrides[vendor])) {
        if (!models[mk]) {
          models[mk] = {
            label: mk,
            input: ov.input,
            cached: ov.cached,
            cacheWrite: ov.cacheWrite ?? 0,
            output: ov.output,
            isCustomOverride: true,
          };
        }
      }
    }
    out[vendor] = { label: meta.label, note: meta.note, models };
  }
  return out;
}

/* ==================== Session JSONL Scanner (mtime+size cached) ==================== */
const fileCache = new Map();

function collectJsonlFiles(dir, out = []) {
  if (!dir || !fs.existsSync(dir)) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) collectJsonlFiles(full, out);
    else if (ent.isFile() && ent.name.toLowerCase().endsWith('.jsonl')) out.push(full);
  }
  return out;
}

function parseSessionFile(fp, dbModelByTid) {
  let st;
  try { st = fs.statSync(fp); } catch { return null; }
  const sig = `${st.size}:${st.mtimeMs}`;
  const cached = fileCache.get(fp);
  if (cached && cached.sig === sig) return cached;

  let raw;
  try { raw = fs.readFileSync(fp, 'utf8'); } catch { return null; }
  const lines = raw.split(/\r?\n/);
  if (!lines.length || !lines[0].trim()) return null;

  let tid = '';
  try {
    const hdr = JSON.parse(lines[0]);
    const hp = hdr.payload || {};
    tid = String(hp.id || hp.session_id || '');
  } catch {}

  let curModel = (tid && dbModelByTid.get(tid)) || 'unknown';
  let lastTotalKey = '';
  let prevIn = 0;
  let prevCached = 0;
  let prevCWrite = 0;
  let prevOut = 0;
  let prevReas = 0;
  const byModel = {};

  for (let i = 1; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln || (!ln.includes('"turn_context"') && !ln.includes('"token_count"'))) continue;
    let obj;
    try { obj = JSON.parse(ln); } catch { continue; }
    const p = obj.payload;
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'turn_context' && p.model) {
      curModel = String(p.model);
    } else if (p.type === 'token_count' && p.info && typeof p.info === 'object') {
      const tot = p.info.total_token_usage;
      const last = p.info.last_token_usage || {};
      if (!tot || typeof tot !== 'object') continue;
      const tIn = Number(tot.input_tokens || 0);
      const tCa = Number(tot.cached_input_tokens || 0);
      const tCw = Number(tot.cache_write_input_tokens || 0);
      const tOu = Number(tot.output_tokens || 0);
      const tRe = Number(tot.reasoning_output_tokens || 0);
      const key = `${tIn}|${tCa}|${tCw}|${tOu}`;
      if (key === lastTotalKey) continue;
      lastTotalKey = key;

      const dIn = tIn >= prevIn ? tIn - prevIn : Number(last.input_tokens || 0);
      const dCa = tCa >= prevCached ? tCa - prevCached : Number(last.cached_input_tokens || 0);
      const dCw = tCw >= prevCWrite ? tCw - prevCWrite : Number(last.cache_write_input_tokens || 0);
      const dOu = tOu >= prevOut ? tOu - prevOut : Number(last.output_tokens || 0);
      const dRe = tRe >= prevReas ? tRe - prevReas : Number(last.reasoning_output_tokens || 0);
      prevIn = tIn; prevCached = tCa; prevCWrite = tCw; prevOut = tOu; prevReas = tRe;

      if (!byModel[curModel]) {
        byModel[curModel] = { turns: 0, input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, over272k: 0 };
      }
      const b = byModel[curModel];
      b.turns++;
      b.input += dIn;
      b.cached += dCa;
      b.cacheWrite += dCw;
      b.output += dOu;
      b.reasoning += dRe;
      if (Number(last.input_tokens || 0) > 272000) b.over272k++;
    }
  }

  const entry = { sig, tid, byModel, hasUsage: Object.keys(byModel).length > 0 };
  fileCache.set(fp, entry);
  return entry;
}

let sqliteModPromise = null;
async function loadSqliteMeta(codexHome) {
  const modelByTid = new Map();
  let sqliteThreadCount = 0;
  let sqliteRows = [];
  const dbPath = path.join(codexHome, 'state_5.sqlite');
  if (!fs.existsSync(dbPath)) return { modelByTid, sqliteThreadCount, sqliteRows };
  try {
    if (!sqliteModPromise) sqliteModPromise = import('node:sqlite').catch(() => null);
    const mod = await sqliteModPromise;
    if (!mod || typeof mod.DatabaseSync !== 'function') return { modelByTid, sqliteThreadCount, sqliteRows };
    const db = new mod.DatabaseSync(dbPath, { readOnly: true });
    try {
      sqliteRows = db.prepare('SELECT id, model, tokens_used FROM threads').all();
      sqliteThreadCount = sqliteRows.length;
      for (const r of sqliteRows) {
        if (r.id && r.model) modelByTid.set(String(r.id), String(r.model));
      }
    } finally {
      db.close();
    }
  } catch {}
  return { modelByTid, sqliteThreadCount, sqliteRows };
}

export async function scanCodexTokens(codexHome) {
  const { modelByTid, sqliteThreadCount, sqliteRows } = await loadSqliteMeta(codexHome);
  const files = new Set([
    ...collectJsonlFiles(path.join(codexHome, 'sessions')),
    ...collectJsonlFiles(path.join(codexHome, 'archived_sessions')),
  ]);

  const byModel = {};
  const seenTids = new Set();
  let sessionCount = 0;
  let totalTurns = 0;
  let totalInput = 0;
  let totalCached = 0;
  let totalCacheWrite = 0;
  let totalOutput = 0;
  let totalReasoning = 0;
  let totalOver272k = 0;

  for (const fp of files) {
    const parsed = parseSessionFile(fp, modelByTid);
    if (!parsed || !parsed.hasUsage) continue;
    sessionCount++;
    if (parsed.tid) seenTids.add(parsed.tid);
    for (const [mdl, m] of Object.entries(parsed.byModel)) {
      if (!byModel[mdl]) {
        byModel[mdl] = { model: mdl, turns: 0, input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, over272k: 0 };
      }
      const dst = byModel[mdl];
      dst.turns += m.turns;
      dst.input += m.input;
      dst.cached += m.cached;
      dst.cacheWrite += m.cacheWrite;
      dst.output += m.output;
      dst.reasoning += m.reasoning;
      dst.over272k += m.over272k;

      totalTurns += m.turns;
      totalInput += m.input;
      totalCached += m.cached;
      totalCacheWrite += m.cacheWrite;
      totalOutput += m.output;
      totalReasoning += m.reasoning;
      totalOver272k += m.over272k;
    }
  }

  let legacyNoFileCount = 0;
  let legacyNoFileTokens = 0;
  for (const r of sqliteRows) {
    if (!seenTids.has(String(r.id || ''))) {
      legacyNoFileCount++;
      legacyNoFileTokens += Number(r.tokens_used || 0);
    }
  }

  const uncachedInput = Math.max(0, totalInput - totalCached);
  const cacheHitRate = totalInput > 0 ? Math.round((totalCached / totalInput) * 1000) / 10 : 0;
  const modelList = Object.values(byModel)
    .map((m) => ({
      ...m,
      uncachedInput: Math.max(0, m.input - m.cached),
      totalTokens: m.input + m.output,
      cacheHitRate: m.input > 0 ? Math.round((m.cached / m.input) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  return {
    scannedAt: Date.now(),
    jsonFilesFound: files.size,
    sessionCount,
    sqliteThreadCount,
    legacyNoFileCount,
    legacyNoFileTokens,
    totalTurns,
    totalInput,
    uncachedInput,
    totalCached,
    totalCacheWrite,
    totalOutput,
    totalReasoning,
    totalTokens: totalInput + totalOutput,
    totalOver272k,
    cacheHitRate,
    models: modelList,
  };
}

function calcCost(uncached, cached, cacheWrite, output, rate) {
  if (!rate || rate.input === null || rate.output === null) return null;
  const rIn = Number(rate.input);
  const rCa = rate.cached !== null && rate.cached !== undefined ? Number(rate.cached) : rIn;
  const rCw = rate.cacheWrite !== null && rate.cacheWrite !== undefined ? Number(rate.cacheWrite) : 0;
  const rOut = Number(rate.output);
  if (![rIn, rCa, rCw, rOut].every((x) => Number.isFinite(x) && x >= 0)) return null;
  return (uncached * rIn + cached * rCa + cacheWrite * rCw + output * rOut) / 1e6;
}

export function computeApiValuation(usage, pricingCfgInput, fxRate = 7.25) {
  const cfg = normalizeTokenPricingConfig(pricingCfgInput);
  const catalog = getMergedCatalog(cfg);
  const fx = Number(fxRate) > 0 ? Number(fxRate) : 7.25;

  const evalForVendorModel = (vendor, modelKey) => {
    if (vendor === 'custom') {
      const rate = cfg.custom;
      const usd = calcCost(usage.uncachedInput, usage.totalCached, usage.totalCacheWrite, usage.totalOutput, rate) ?? 0;
      return {
        label: `自定义 · ${rate.name}`,
        rate,
        usd,
        cny: usd * fx,
        unpricedModels: [],
        breakdown: usage.models.map((m) => {
          const mu = calcCost(m.uncachedInput, m.cached, m.cacheWrite, m.output, rate) ?? 0;
          return { ...m, appliedRate: rate, usd: Math.round(mu * 100) / 100, cny: Math.round(mu * fx * 100) / 100, unpriced: false };
        }),
      };
    }

    const vMeta = catalog[vendor] || catalog.chatgpt;
    if (vendor === 'chatgpt' && modelKey === 'auto') {
      let sumUsd = 0;
      const unpricedModels = [];
      const breakdown = usage.models.map((m) => {
        const rate = vMeta.models[m.model] || null;
        const mu = calcCost(m.uncachedInput, m.cached, m.cacheWrite, m.output, rate);
        if (mu === null) {
          unpricedModels.push(m.model);
          return { ...m, appliedRate: null, usd: null, cny: null, unpriced: true };
        }
        sumUsd += mu;
        return { ...m, appliedRate: rate, usd: Math.round(mu * 100) / 100, cny: Math.round(mu * fx * 100) / 100, unpriced: false };
      });
      return {
        label: 'ChatGPT · 按实际模型自动匹配',
        rate: null,
        usd: sumUsd,
        cny: sumUsd * fx,
        unpricedModels,
        breakdown,
      };
    }

    const fallbackKey = Object.keys(vMeta.models)[0];
    const rate = vMeta.models[modelKey] || vMeta.models[fallbackKey];
    const usd = calcCost(usage.uncachedInput, usage.totalCached, usage.totalCacheWrite, usage.totalOutput, rate);
    const unpricedModels = usd === null ? [modelKey] : [];
    const breakdown = usage.models.map((m) => {
      const mu = calcCost(m.uncachedInput, m.cached, m.cacheWrite, m.output, rate);
      return {
        ...m,
        appliedRate: rate,
        usd: mu !== null ? Math.round(mu * 100) / 100 : null,
        cny: mu !== null ? Math.round(mu * fx * 100) / 100 : null,
        unpriced: mu === null,
      };
    });
    return {
      label: `${vMeta.label} · ${rate ? rate.label : modelKey}`,
      rate,
      usd: usd ?? 0,
      cny: (usd ?? 0) * fx,
      unpricedModels,
      breakdown,
    };
  };

  const activeVendor = cfg.mode === 'plus' ? 'chatgpt' : cfg.mode;
  const activeModelKey = activeVendor === 'custom' ? 'custom' : (cfg.selectedModels[activeVendor] || 'auto');
  const activeEval = evalForVendorModel(activeVendor, activeModelKey);

  return {
    config: cfg,
    catalog,
    usage,
    activeMode: cfg.mode,
    active: {
      vendor: activeVendor,
      modelKey: activeModelKey,
      label: activeEval.label,
      usdValue: Math.round(activeEval.usd * 100) / 100,
      cnyValue: Math.round(activeEval.cny * 100) / 100,
      unpricedModels: activeEval.unpricedModels,
      rate: activeEval.rate,
      breakdown: activeEval.breakdown,
    },
    comparisons: [
      { mode: 'chatgpt', modelKey: 'auto', ...summarizeEval(evalForVendorModel('chatgpt', 'auto')) },
      { mode: 'claude', modelKey: 'opus-5.5', ...summarizeEval(evalForVendorModel('claude', 'opus-5.5')) },
      { mode: 'gemini', modelKey: '4-carbon', ...summarizeEval(evalForVendorModel('gemini', '4-carbon')) },
      { mode: 'deepseek', modelKey: 'v4-pro-offpeak', ...summarizeEval(evalForVendorModel('deepseek', 'v4-pro-offpeak')) },
      { mode: 'custom', modelKey: 'custom', ...summarizeEval(evalForVendorModel('custom', 'custom')) },
    ],
  };
}

function summarizeEval(ev) {
  return {
    label: ev.label,
    usdValue: Math.round(ev.usd * 100) / 100,
    cnyValue: Math.round(ev.cny * 100) / 100,
    unpricedModels: ev.unpricedModels,
  };
}
