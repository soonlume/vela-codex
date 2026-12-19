import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { loadDetector, generateChallenges, parseNumbers } from 'lmfpd-sdk';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.dirname(__dirname);
const CODEX_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses';
const CODEX_UA = 'codex_cli_rs/0.144.1';

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function resolveRuntimePaths() {
  const cfgPath = process.env.VELA_CONFIG || path.join(REPO_ROOT, 'vela.config.json');
  const cfg = readJsonSafe(cfgPath) || {};
  const rawDataDir = cfg.dataDir || path.join(REPO_ROOT, 'data');
  const dataDir = path.isAbsolute(rawDataDir) ? rawDataDir : path.resolve(REPO_ROOT, rawDataDir);
  const codexHome = cfg.codexHome || path.join(os.homedir(), '.codex');
  const tmpDir = cfg.tempDir || path.join(os.tmpdir(), 'vela-tmp');
  return {
    dataDir,
    dataCachePath: path.join(dataDir, 'lmfpd-data', 'data.bin'),
    historyFile: path.join(dataDir, 'fingerprint-history.json'),
    modelsCacheFile: path.join(codexHome, 'models_cache.json'),
    tmpDir,
  };
}

let paths = resolveRuntimePaths();

export function configureFingerprintPaths(overrides = {}) {
  paths = { ...paths, ...overrides };
  fs.mkdirSync(path.dirname(paths.dataCachePath), { recursive: true });
  fs.mkdirSync(paths.tmpDir, { recursive: true });
}

let detectorPromise = null;
let detectorBuiltAt = '';

let fpState = {
  running: false,
  stage: 'idle', // idle | checking_ip | loading_bank | probing | analyzing | done | cancelled | error
  message: '',
  accountFile: '',
  email: '',
  model: '',
  effort: 'low',
  count: 1,
  exitIp: '',
  startedAt: 0,
  finishedAt: 0,
  samples: [],
  result: null,
  error: '',
  cancelRequested: false,
};

const activeChildren = new Set();
const activeTempFiles = new Set();

function escapeCurlQuoted(val) {
  return String(val || '')
    .replace(/[\r\n]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}

export function listAvailableModels() {
  const cached = readJsonSafe(paths.modelsCacheFile);
  const fallback = [
    { slug: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra' },
    { slug: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra' },
    { slug: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol' },
    { slug: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol' },
    { slug: 'gpt-6.1-terra', displayName: 'GPT-6.1 Terra' },
    { slug: 'gpt-6-astra', displayName: 'GPT-6-Astra' },
    { slug: 'gpt-6-sol', displayName: 'GPT-6-Sol' },
    { slug: 'gpt-6-luna', displayName: 'GPT-6-Luna' },
    { slug: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol' },
    { slug: 'gpt-5.6-terra', displayName: 'GPT-5.6-Terra' },
    { slug: 'gpt-5.6-luna', displayName: 'GPT-5.6-Luna' },
  ];
  if (!cached || !Array.isArray(cached.models)) return fallback;
  const out = [];
  for (const m of cached.models) {
    const slug = String(m.slug || '').trim();
    if (!slug || slug === 'codex-auto-review' || slug === 'gpt-reserve') continue;
    out.push({ slug, displayName: String(m.display_name || slug) });
  }
  return out.length ? out : fallback;
}

export function loadFingerprintHistory() {
  const d = readJsonSafe(paths.historyFile);
  return Array.isArray(d) ? d : [];
}

function saveFingerprintHistory(list) {
  fs.mkdirSync(path.dirname(paths.historyFile), { recursive: true });
  fs.writeFileSync(paths.historyFile, JSON.stringify(list.slice(0, 20), null, 2), 'utf8');
}

export function clearFingerprintHistory() {
  saveFingerprintHistory([]);
  return [];
}

async function getDetector(bridgeUrl) {
  if (!detectorPromise) {
    fs.mkdirSync(path.dirname(paths.dataCachePath), { recursive: true });
    const prevProxy = process.env.HTTPS_PROXY;
    const prevNodeProxy = process.env.NODE_USE_ENV_PROXY;
    if (bridgeUrl && !fs.existsSync(paths.dataCachePath)) {
      process.env.HTTPS_PROXY = bridgeUrl;
      process.env.NODE_USE_ENV_PROXY = '1';
    }
    detectorPromise = loadDetector({ cache: paths.dataCachePath, ttl: 86400 })
      .then((det) => {
        detectorBuiltAt = det.builtAt || '';
        return det;
      })
      .catch((err) => {
        detectorPromise = null;
        throw err;
      })
      .finally(() => {
        if (prevProxy === undefined) delete process.env.HTTPS_PROXY;
        else process.env.HTTPS_PROXY = prevProxy;
        if (prevNodeProxy === undefined) delete process.env.NODE_USE_ENV_PROXY;
        else process.env.NODE_USE_ENV_PROXY = prevNodeProxy;
      });
  }
  return detectorPromise;
}

function parseRawHeaders(raw) {
  const blocks = String(raw || '').split(/\r?\n\r?\n/).filter((b) => /^HTTP\//i.test(b.trim()));
  const last = blocks.length ? blocks[blocks.length - 1] : String(raw || '');
  const lines = last.split(/\r?\n/);
  const statusLine = lines[0] || '';
  const sm = statusLine.match(/HTTP\/\S+\s+(\d{3})/i);
  const statusCode = sm ? Number(sm[1]) : 0;
  const headers = {};
  for (let i = 1; i < lines.length; i++) {
    const idx = lines[i].indexOf(':');
    if (idx <= 0) continue;
    const k = lines[i].slice(0, idx).trim().toLowerCase();
    const v = lines[i].slice(idx + 1).trim();
    headers[k] = v;
  }
  return { statusCode, headers };
}

function runSingleProbe({ acc, model, effort, challenge, bridgeUrl, index, onUpdate }) {
  return new Promise((resolve) => {
    fs.mkdirSync(paths.tmpDir, { recursive: true });
    const stamp = `${Date.now()}_${index}_${Math.random().toString(36).slice(2, 6)}`;
    const bodyPath = path.join(paths.tmpDir, `vela-fp-req-${stamp}.json`);
    const hdrPath = path.join(paths.tmpDir, `vela-fp-hdr-${stamp}.txt`);

    const payload = {
      model,
      store: false,
      stream: true,
      instructions: 'Follow the user instructions directly. Output only the requested integer sequence. Do not use any tools.',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: challenge.prompt }],
        },
      ],
    };
    if (effort && effort !== 'none') {
      payload.reasoning = { effort };
    }

    fs.writeFileSync(bodyPath, JSON.stringify(payload), 'utf8');
    activeTempFiles.add(bodyPath);
    activeTempFiles.add(hdrPath);

    const startedAt = Date.now();
    let firstByteMs = null;
    let sseBuf = '';
    let collectedText = '';
    let fallbackItemText = '';
    let responseModel = '';
    let responseId = '';
    let usage = null;
    let completed = false;
    let errorMsg = '';
    let rawErrorBuf = '';
    let lastProgressAt = 0;

    onUpdate({
      state: 'waiting',
      count: 0,
      expectedCount: challenge.expected_count,
      firstByteMs: null,
      responseModel: '',
      error: '',
    });

    // Pass Authorization bearer token via curl --config - (stdin) so secrets never appear in OS process args.
    const curlCfg = [
      `url = "${escapeCurlQuoted(CODEX_RESPONSES_URL)}"`,
      `proxy = "${escapeCurlQuoted(bridgeUrl)}"`,
      `request = "POST"`,
      `header = "Authorization: Bearer ${escapeCurlQuoted(acc.accessToken)}"`,
      `header = "ChatGPT-Account-Id: ${escapeCurlQuoted(acc.accountId)}"`,
      `header = "User-Agent: ${escapeCurlQuoted(CODEX_UA)}"`,
      `header = "Content-Type: application/json"`,
      `header = "Accept: text/event-stream"`,
      `dump-header = "${escapeCurlQuoted(hdrPath)}"`,
      `data-binary = "@${escapeCurlQuoted(bodyPath)}"`,
      '',
    ].join('\n');

    const child = spawn('curl.exe', ['-sS', '-N', '--max-time', '95', '--config', '-'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TEMP: paths.tmpDir, TMP: paths.tmpDir },
    });
    activeChildren.add(child);
    child.stdin.end(curlCfg, 'utf8');

    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (!trimmed.startsWith('data:')) {
        if (rawErrorBuf.length < 1500) rawErrorBuf += trimmed + '\n';
        return;
      }
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') return;
      let evt;
      try {
        evt = JSON.parse(dataStr);
      } catch {
        return;
      }
      const t = evt.type || '';
      if (t === 'response.created' || t === 'response.in_progress') {
        const resp = evt.response || {};
        if (resp.model) responseModel = String(resp.model);
        if (resp.id) responseId = String(resp.id);
      } else if (t === 'response.output_text.delta') {
        collectedText += String(evt.delta || '');
        const now = Date.now();
        if (now - lastProgressAt >= 260) {
          lastProgressAt = now;
          const cnt = parseNumbers(collectedText).length;
          onUpdate({
            state: 'streaming',
            count: cnt,
            expectedCount: challenge.expected_count,
            firstByteMs,
            responseModel,
            error: '',
          });
        }
      } else if (t === 'response.output_item.done') {
        const item = evt.item || {};
        if (item.type === 'message' && Array.isArray(item.content)) {
          const txt = item.content.map((c) => c.text || '').join('');
          if (txt) fallbackItemText = txt;
        }
      } else if (t === 'response.completed') {
        completed = true;
        const resp = evt.response || {};
        if (resp.model) responseModel = String(resp.model);
        if (resp.id) responseId = String(resp.id);
        if (resp.usage) usage = resp.usage;
      } else if (t === 'response.failed' || t === 'error') {
        const eObj = evt.error || (evt.response && evt.response.error) || {};
        errorMsg = String(eObj.message || eObj.code || t).slice(0, 200);
      }
    };

    let stderr = '';
    child.stdout.on('data', (chunk) => {
      if (firstByteMs === null) firstByteMs = Date.now() - startedAt;
      sseBuf += chunk.toString('utf8');
      const lines = sseBuf.split(/\r?\n/);
      sseBuf = lines.pop() || '';
      for (const ln of lines) processLine(ln);
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

    const cleanupFiles = () => {
      for (const fp of [bodyPath, hdrPath]) {
        activeTempFiles.delete(fp);
        try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch {}
      }
    };

    child.on('close', (code) => {
      activeChildren.delete(child);
      if (sseBuf.trim()) processLine(sseBuf);

      let parsedHdr = { statusCode: 0, headers: {} };
      try {
        if (fs.existsSync(hdrPath)) {
          parsedHdr = parseRawHeaders(fs.readFileSync(hdrPath, 'utf8'));
        }
      } catch {}
      cleanupFiles();

      const finalText = collectedText.trim() || fallbackItemText.trim();
      const nums = parseNumbers(finalText);
      const count = nums.length;
      const elapsedMs = Date.now() - startedAt;

      let state = 'complete';
      if (fpState.cancelRequested) {
        state = 'cancelled';
        errorMsg = '已手动中止';
      } else if (parsedHdr.statusCode >= 400 || (parsedHdr.statusCode === 0 && code !== 0)) {
        state = 'failed';
        let bodyMsg = '';
        try {
          const j = JSON.parse(rawErrorBuf);
          bodyMsg = (j.error && j.error.message) || j.detail || '';
        } catch {
          bodyMsg = rawErrorBuf.trim().slice(0, 140);
        }
        errorMsg = errorMsg || bodyMsg || stderr.trim().slice(0, 140) || `HTTP ${parsedHdr.statusCode || code}`;
      } else if (!completed && count < Math.floor(challenge.expected_count * 0.7)) {
        state = 'truncated';
        if (!errorMsg) errorMsg = `流提前结束（仅解析到 ${count}/${challenge.expected_count} 个数）`;
      } else if (count === 0) {
        state = 'failed';
        errorMsg = errorMsg || '回复中未解析出有效数字序列';
      }

      const h = parsedHdr.headers;
      const turnState = h['x-codex-turn-state'] || '';
      const headerSummary = {
        statusCode: parsedHdr.statusCode,
        safetyBufferingEnabled: h['x-codex-safety-buffering-enabled'] || '',
        safetyBufferingFasterModel: h['x-codex-safety-buffering-faster-model'] || '',
        turnStateLength: turnState ? turnState.length : 0,
        turnStatePreview: turnState ? `${turnState.slice(0, 10)}…(${turnState.length})` : '',
        planType: h['x-codex-plan-type'] || '',
        activeLimit: h['x-codex-active-limit'] || '',
        primaryUsedPct: h['x-codex-primary-used-percent'] || '',
        secondaryUsedPct: h['x-codex-secondary-used-percent'] || '',
        requestId: h['x-oai-request-id'] || '',
        cfRay: h['cf-ray'] || '',
      };

      const sampleOut = {
        index,
        state,
        text: finalText,
        count,
        expectedCount: challenge.expected_count,
        firstByteMs,
        elapsedMs,
        responseModel,
        responseId,
        usage,
        headers: headerSummary,
        error: errorMsg,
      };
      onUpdate({
        state,
        count,
        expectedCount: challenge.expected_count,
        firstByteMs,
        elapsedMs,
        responseModel,
        error: errorMsg,
      });
      resolve(sampleOut);
    });

    child.on('error', (err) => {
      activeChildren.delete(child);
      cleanupFiles();
      const sampleOut = {
        index,
        state: 'failed',
        text: '',
        count: 0,
        expectedCount: challenge.expected_count,
        firstByteMs: null,
        elapsedMs: Date.now() - startedAt,
        responseModel: '',
        responseId: '',
        usage: null,
        headers: {},
        error: err.message,
      };
      onUpdate(sampleOut);
      resolve(sampleOut);
    });
  });
}

function normalizeModelToken(s) {
  return String(s || '').toLowerCase().trim();
}

export function modelsLooselyMatch(requested, candidate) {
  const r = normalizeModelToken(requested);
  const c = normalizeModelToken(candidate);
  if (!r || !c) return false;
  if (r === c) return true;
  // lmfpd merges gpt-6-astra and gpt-6.1-sol into "gpt-6-astra/6.1-sol"
  if (c === 'gpt-6-astra' && (r === 'gpt-6-astra' || r === 'gpt-6.1-sol')) return true;
  if (r.startsWith(c + '-') || c.startsWith(r + '-')) return true;
  return false;
}

export function buildVerdict({ requestedModel, samples, analysis }) {
  const safetyFasterModels = [...new Set(samples.map((s) => s.headers?.safetyBufferingFasterModel).filter(Boolean))];
  const safetyEnabled = samples.some((s) => String(s.headers?.safetyBufferingEnabled || '').toLowerCase() === 'true');
  const responseModels = [...new Set(samples.map((s) => s.responseModel).filter(Boolean))];

  const headerModelMismatch = responseModels.some((m) => !modelsLooselyMatch(requestedModel, m));
  const safetyRerouted = safetyFasterModels.some((m) => !modelsLooselyMatch(requestedModel, m));

  const validSamples = samples.filter((s) => s.state === 'complete' || s.state === 'truncated');
  const pred = analysis?.prediction || '';
  const predName = analysis?.prediction_name || pred;
  const prob = typeof analysis?.probability === 'number' ? analysis.probability : null;
  const fpMatches = pred ? modelsLooselyMatch(requestedModel, pred) : false;
  const isLowerTier = /luna|mini|4o|5\.4|5\.5/i.test(pred) && !/luna|mini|4o|5\.4|5\.5/i.test(requestedModel);

  const reqRank = (analysis?.results || []).findIndex(
    (r) => modelsLooselyMatch(requestedModel, r.model) || modelsLooselyMatch(requestedModel, r.display_name)
  );

  let level = 'warn'; // ok | warn | bad
  let label = '样本不足 / 待复核';
  let summary = '';

  if (headerModelMismatch) {
    level = 'bad';
    label = '检测到实际返回模型不符';
    summary = `请求 ${requestedModel}，但官方流事件返回了 ${responseModels.join(', ')}。`;
  } else if (!validSamples.length || !analysis || analysis.decision === 'unscorable') {
    level = 'warn';
    label = '未能完成指纹评分';
    summary = '回复未凑够有效数字序列（可能超时、限额或被拒答），建议切换较低推理强度重试。';
  } else if (analysis.decision === 'not_model') {
    level = 'warn';
    label = '非典型模型序列';
    summary = '输出序列过于规律（像模板或公式生成），不适合用于指纹判定，建议再测一轮。';
  } else if (fpMatches) {
    level = 'ok';
    const safetyNote = safetyRerouted
      ? `（注：响应头附带安全缓冲备选策略 ${safetyFasterModels.join(', ')}，但本次实测指纹仍为 #1，未实际替换）`
      : '';
    label = analysis.decision === 'scored' ? '指纹吻合 · 未见降智' : '初步吻合 · 未见降智';
    summary = analysis.decision === 'scored'
      ? `官方返回模型一致，lmfpd 3 轮校准首选为「${predName}」${prob !== null ? `（闭集置信度 ${(prob * 100).toFixed(1)}%）` : ''}。${safetyNote}`
      : `官方返回模型一致，单轮/非满轮指纹首选为「${predName}」（想看精确置信度可选「校准 3 轮」）。${safetyNote}`;
  } else if (isLowerTier && (analysis.decision === 'scored' || (reqRank >= 4 || reqRank === -1))) {
    level = 'bad';
    label = '疑似降智 / 偏向低端模型';
    summary = `指纹首选为「${predName}」${prob !== null ? `（${(prob * 100).toFixed(1)}%）` : ''}，明显低于请求的 ${requestedModel}${reqRank >= 0 ? `（请求模型排第 ${reqRank + 1}）` : ''}。${safetyRerouted ? `响应头同时附带安全备选 ${safetyFasterModels.join(', ')}。` : ''}`;
  } else {
    level = 'warn';
    label = `指纹偏向 ${predName || '其他模型'}`;
    summary = `指纹库首选为「${predName}」${prob !== null ? `（闭集置信度 ${(prob * 100).toFixed(1)}%）` : ''}${reqRank >= 0 ? `，请求的 ${requestedModel} 排第 ${reqRank + 1}` : ''}。${safetyRerouted ? `响应头附带安全备选 ${safetyFasterModels.join(', ')}。` : ''}建议用「校准 3 轮」复核或对比另一账号。`;
  }

  return {
    level,
    label,
    summary,
    safetyEnabled,
    safetyFasterModels,
    responseModels,
    headerModelMismatch,
    requestedRank: reqRank >= 0 ? reqRank + 1 : null,
  };
}

export function getFingerprintStatus() {
  return {
    running: fpState.running,
    stage: fpState.stage,
    message: fpState.message,
    accountFile: fpState.accountFile,
    email: fpState.email,
    model: fpState.model,
    effort: fpState.effort,
    count: fpState.count,
    exitIp: fpState.exitIp,
    startedAt: fpState.startedAt,
    finishedAt: fpState.finishedAt,
    samples: fpState.samples,
    result: fpState.result,
    error: fpState.error,
    bankBuiltAt: detectorBuiltAt,
    bankCached: fs.existsSync(paths.dataCachePath),
    models: listAvailableModels(),
    history: loadFingerprintHistory(),
  };
}

export function cancelFingerprint() {
  if (!fpState.running) return { ok: true, state: getFingerprintStatus() };
  fpState.cancelRequested = true;
  fpState.stage = 'cancelled';
  fpState.message = '正在中止测指纹请求...';
  for (const ch of activeChildren) {
    try { ch.kill('SIGKILL'); } catch {}
  }
  activeChildren.clear();
  for (const fp of activeTempFiles) {
    try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch {}
  }
  activeTempFiles.clear();
  return { ok: true, state: getFingerprintStatus() };
}

export async function startFingerprint({ acc, model, count, effort, bridgeUrl, fetchIsolatedIp }) {
  if (fpState.running) {
    return { ok: true, alreadyRunning: true, state: getFingerprintStatus() };
  }
  const reqModel = String(model || 'gpt-6.3-astra').trim();
  const reqCount = Math.max(1, Math.min(3, Number(count) || 1));
  const reqEffort = ['low', 'medium', 'high'].includes(String(effort || '').toLowerCase())
    ? String(effort).toLowerCase()
    : 'low';

  fpState = {
    running: true,
    stage: 'checking_ip',
    message: '正在核验隔离出口 IP（防串台熔断）...',
    accountFile: acc.file,
    email: acc.email,
    model: reqModel,
    effort: reqEffort,
    count: reqCount,
    exitIp: '',
    startedAt: Date.now(),
    finishedAt: 0,
    samples: Array.from({ length: reqCount }, (_, i) => ({
      index: i,
      state: 'queued',
      count: 0,
      expectedCount: 0,
      firstByteMs: null,
      elapsedMs: 0,
      responseModel: '',
      error: '',
    })),
    result: null,
    error: '',
    cancelRequested: false,
  };

  (async () => {
    try {
      const ipCheck = await fetchIsolatedIp();
      if (fpState.cancelRequested) throw new Error('已手动中止');
      if (!ipCheck.ok) throw new Error(`当前隔离代理「${ipCheck.proxyName}」未连通，已阻断检测`);
      if (!ipCheck.safe) throw new Error(`防串台熔断：出口 IP (${ipCheck.ip}) 与受保护主力 IP 相同，拒绝发送检测请求`);
      fpState.exitIp = ipCheck.ip;

      fpState.stage = 'loading_bank';
      fpState.message = `出口 ${ipCheck.ip} 已验真，正在加载 lmfpd 指纹库...`;
      const detector = await getDetector(bridgeUrl);
      if (fpState.cancelRequested) throw new Error('已手动中止');

      const challenges = generateChallenges(reqCount);
      fpState.samples = challenges.map((ch, i) => ({
        index: i,
        state: 'queued',
        count: 0,
        expectedCount: ch.expected_count,
        firstByteMs: null,
        elapsedMs: 0,
        responseModel: '',
        error: '',
      }));

      fpState.stage = 'probing';
      fpState.message = `正在通过 ${ipCheck.ip} 向 ${reqModel} 发送 ${reqCount} 轮无语义数字指纹探针...`;

      const sampleResults = await Promise.all(
        challenges.map((ch, i) =>
          runSingleProbe({
            acc,
            model: reqModel,
            effort: reqEffort,
            challenge: ch,
            bridgeUrl,
            index: i,
            onUpdate: (patch) => {
              fpState.samples[i] = { ...fpState.samples[i], ...patch };
            },
          })
        )
      );

      if (fpState.cancelRequested) throw new Error('已手动中止');

      fpState.stage = 'analyzing';
      fpState.message = '正在进行 lmfpd 序列特征匹配与响应头核验...';

      const outputs = sampleResults
        .filter((s) => s.text && s.count > 0)
        .map((s) => ({ text: s.text, expected_count: s.expectedCount }));

      const analysis = outputs.length > 0 ? detector.analyze(outputs) : null;
      const verdict = buildVerdict({ requestedModel: reqModel, samples: sampleResults, analysis });

      const firstHeaderSample = sampleResults.find((s) => s.headers && Object.keys(s.headers).length > 0) || sampleResults[0];
      const avgTtfb = (() => {
        const vals = sampleResults.map((s) => s.firstByteMs).filter((v) => typeof v === 'number' && v >= 0);
        return vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
      })();

      const record = {
        id: `fp_${Date.now()}`,
        checkedAt: Date.now(),
        email: acc.email,
        accountFile: acc.file,
        requestedModel: reqModel,
        effort: reqEffort,
        count: reqCount,
        validCount: sampleResults.filter((s) => s.state === 'complete' || s.state === 'truncated').length,
        exitIp: ipCheck.ip,
        avgFirstByteMs: avgTtfb,
        bankBuiltAt: detector.builtAt || detectorBuiltAt,
        verdict,
        headers: firstHeaderSample ? firstHeaderSample.headers : {},
        samples: sampleResults.map(({ text, ...rest }) => rest),
        analysis: analysis ? {
          decision: analysis.decision,
          prediction: analysis.prediction,
          predictionName: analysis.prediction_name,
          familyPrediction: analysis.family_prediction_name,
          probability: analysis.probability,
          probabilityStatus: analysis.probability_status,
          usedOutputs: analysis.used_outputs,
          rankingScore: analysis.ranking_score,
          sequence: analysis.sequence,
          top5: (analysis.results || []).slice(0, 6),
        } : null,
      };

      const hist = loadFingerprintHistory();
      hist.unshift(record);
      saveFingerprintHistory(hist);

      fpState.result = record;
      fpState.stage = 'done';
      fpState.finishedAt = Date.now();
      fpState.message = verdict.label;
    } catch (e) {
      fpState.error = e.message || String(e);
      fpState.stage = fpState.cancelRequested ? 'cancelled' : 'error';
      fpState.finishedAt = Date.now();
      fpState.message = fpState.cancelRequested ? '已手动中止测指纹' : fpState.error;
    } finally {
      fpState.running = false;
    }
  })();

  return { ok: true, state: getFingerprintStatus() };
}
