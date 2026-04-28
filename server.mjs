#!/usr/bin/env node
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, watchFile } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { basename, dirname, join, sep } from 'node:path';
import { homedir } from 'node:os';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CODEX_ROOT = join(homedir(), '.codex');
const SESSIONS_ROOT = join(CODEX_ROOT, 'sessions');
const SESSION_INDEX_PATH = join(CODEX_ROOT, 'session_index.jsonl');
const HTML_PATH = join(__dirname, 'index.html');
const PORT = Number(process.env.PORT || 3334);

const CREDIT_RATES = {
  'gpt-5.5': { input: 125, cached: 12.5, output: 750 },
  'gpt-5.4': { input: 62.5, cached: 6.25, output: 375 },
  'gpt-5.4-mini': { input: 18.75, cached: 1.875, output: 113 },
  'gpt-5.3-codex': { input: 43.75, cached: 4.375, output: 350 },
  'gpt-5.2': { input: 43.75, cached: 4.375, output: 350 },
  'gpt-5.2-codex': { input: 43.75, cached: 4.375, output: 350 },
  'gpt-5.1-codex-mini': { input: 18.75, cached: 1.875, output: 113 },
};

const state = {
  stats: null,
  builtAt: 0,
  files: new Map(),
  clients: new Set(),
};

function emptyUsage() {
  return { input: 0, cached: 0, output: 0, reasoning: 0, total: 0 };
}

function addUsage(target, usage) {
  target.input += usage.input || 0;
  target.cached += usage.cached || 0;
  target.output += usage.output || 0;
  target.reasoning += usage.reasoning || 0;
  target.total += usage.total || 0;
  return target;
}

function normalizeUsage(raw = {}) {
  return {
    input: Number(raw.input_tokens || 0),
    cached: Number(raw.cached_input_tokens || 0),
    output: Number(raw.output_tokens || 0),
    reasoning: Number(raw.reasoning_output_tokens || 0),
    total: Number(raw.total_tokens || ((raw.input_tokens || 0) + (raw.output_tokens || 0))),
  };
}

function diffUsage(current, previous) {
  if (!previous) return { ...current };
  return {
    input: Math.max(0, current.input - previous.input),
    cached: Math.max(0, current.cached - previous.cached),
    output: Math.max(0, current.output - previous.output),
    reasoning: Math.max(0, current.reasoning - previous.reasoning),
    total: Math.max(0, current.total - previous.total),
  };
}

function calcCredits(usage, model) {
  const rates = CREDIT_RATES[model] || CREDIT_RATES[model?.replace(/-latest$/, '')];
  if (!rates) return 0;
  const cached = Math.min(usage.cached || 0, usage.input || 0);
  const uncached = Math.max(0, (usage.input || 0) - cached);
  return (uncached * rates.input + cached * rates.cached + (usage.output || 0) * rates.output) / 1_000_000;
}

function scanJsonl(dir = SESSIONS_ROOT, result = []) {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) scanJsonl(full, result);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) result.push(full);
    }
  } catch {}
  return result;
}

function sessionIdFromFile(filePath) {
  const name = basename(filePath, '.jsonl');
  const match = name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return match?.[1] || name;
}

function projectName(cwd) {
  if (!cwd) return 'unknown';
  return cwd.split(/[\\/]/).filter(Boolean).pop() || cwd;
}

function loadSessionIndex() {
  const map = new Map();
  try {
    for (const line of readFileSync(SESSION_INDEX_PATH, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row.id) map.set(row.id, row);
    }
  } catch {}
  return map;
}

function snapshotFile(filePath) {
  const meta = {};
  let total = null;
  try {
    for (const line of readFileSync(filePath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row.type === 'session_meta') {
        meta.cwd ||= row.payload?.cwd || '';
        meta.project = projectName(meta.cwd);
      }
      if (row.type === 'turn_context') {
        meta.cwd ||= row.payload?.cwd || '';
        meta.project = projectName(meta.cwd);
        meta.model = row.payload?.model || meta.model || 'unknown';
      }
      if (row.type === 'event_msg' && row.payload?.type === 'token_count' && row.payload.info?.total_token_usage) {
        total = normalizeUsage(row.payload.info.total_token_usage);
      }
    }
  } catch {}
  return { total, meta };
}

async function readJsonl(filePath, onRow) {
  const rl = createInterface({ input: createReadStream(filePath), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      await onRow(JSON.parse(line));
    } catch {}
  }
}

async function parseSession(filePath, titles) {
  const id = sessionIdFromFile(filePath);
  const indexed = titles.get(id);
  const session = {
    id,
    filePath,
    title: indexed?.thread_name || indexed?.title || id,
    cwd: '',
    project: 'unknown',
    model: 'unknown',
    effort: '',
    planType: '',
    usage: emptyUsage(),
    credits: 0,
    firstTs: null,
    lastTs: null,
    maxContext: 0,
    contextWindow: 0,
    maxContextPct: 0,
    primaryLimit: null,
    secondaryLimit: null,
    events: [],
  };

  let previousTotal = null;
  let lastUsageEventKey = '';

  try {
    await readJsonl(filePath, row => {
      if (!session.firstTs && row.timestamp) session.firstTs = row.timestamp;
      if (row.timestamp) session.lastTs = row.timestamp;

      if (row.type === 'session_meta') {
        session.cwd ||= row.payload?.cwd || '';
        session.project = projectName(session.cwd);
      }

      if (row.type === 'turn_context') {
        session.cwd ||= row.payload?.cwd || '';
        session.project = projectName(session.cwd);
        session.model = row.payload?.model || session.model;
        session.effort = row.payload?.effort || session.effort;
      }

      if (row.type !== 'event_msg' || row.payload?.type !== 'token_count') return;
      const payload = row.payload;
      if (payload.rate_limits) {
        session.primaryLimit = payload.rate_limits.primary || session.primaryLimit;
        session.secondaryLimit = payload.rate_limits.secondary || session.secondaryLimit;
        session.planType = payload.rate_limits.plan_type || session.planType;
      }
      if (!payload.info?.total_token_usage) return;

      const currentTotal = normalizeUsage(payload.info.total_token_usage);
      const eventUsage = diffUsage(currentTotal, previousTotal);
      previousTotal = currentTotal;
      if (!eventUsage.total) return;

      const contextWindow = Number(payload.info.model_context_window || 0);
      const contextSize = Number(currentTotal.input || 0);
      if (contextSize > session.maxContext) session.maxContext = contextSize;
      if (contextWindow) session.contextWindow = contextWindow;

      addUsage(session.usage, eventUsage);
      const credits = calcCredits(eventUsage, session.model);
      session.credits += credits;

      const key = `${row.timestamp}:${currentTotal.total}`;
      if (key !== lastUsageEventKey) {
        lastUsageEventKey = key;
        session.events.push({
          ts: row.timestamp,
          sessionId: id,
          title: session.title,
          project: session.project,
          model: session.model,
          usage: eventUsage,
          credits,
          rateLimits: payload.rate_limits || null,
          contextSize,
          contextWindow,
        });
      }
    });
  } catch {}

  session.maxContextPct = session.contextWindow ? session.maxContext / session.contextWindow * 100 : 0;
  return session;
}

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function dayKey(ts) {
  return new Date(ts).toISOString().slice(0, 10);
}

function ensureSeries(days) {
  const out = [];
  const base = new Date();
  base.setHours(0, 0, 0, 0);
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(base.getTime() - i * 86400_000);
    out.push({ date: d.toISOString().slice(0, 10), tokens: 0, credits: 0, events: 0 });
  }
  return out;
}

function summarize(sessions, days) {
  const sinceMs = Date.now() - days * 86400_000;
  const todayMs = startOfToday();
  const allEvents = sessions.flatMap(s => s.events).sort((a, b) => new Date(a.ts) - new Date(b.ts));
  const windowEvents = allEvents.filter(e => e.ts && new Date(e.ts).getTime() >= sinceMs);
  const todayEvents = allEvents.filter(e => e.ts && new Date(e.ts).getTime() >= todayMs);
  const totals = emptyUsage();
  const today = emptyUsage();
  let credits = 0;
  let todayCredits = 0;
  let latestRateLimits = null;

  for (const e of windowEvents) {
    addUsage(totals, e.usage);
    credits += e.credits || 0;
    if (e.rateLimits) latestRateLimits = e.rateLimits;
  }
  for (const e of todayEvents) {
    addUsage(today, e.usage);
    todayCredits += e.credits || 0;
  }

  const dailyMap = new Map(ensureSeries(days).map(x => [x.date, x]));
  const byModel = new Map();
  const byProject = new Map();
  for (const e of windowEvents) {
    const d = dayKey(e.ts);
    const bucket = dailyMap.get(d);
    if (bucket) {
      bucket.tokens += e.usage.total;
      bucket.credits += e.credits || 0;
      bucket.events += 1;
    }

    const model = byModel.get(e.model) || { model: e.model, tokens: 0, credits: 0, events: 0 };
    model.tokens += e.usage.total;
    model.credits += e.credits || 0;
    model.events += 1;
    byModel.set(e.model, model);

    const project = byProject.get(e.project) || { project: e.project, tokens: 0, credits: 0, events: 0 };
    project.tokens += e.usage.total;
    project.credits += e.credits || 0;
    project.events += 1;
    byProject.set(e.project, project);
  }

  const activeSessions = sessions
    .filter(s => s.lastTs && new Date(s.lastTs).getTime() >= sinceMs)
    .sort((a, b) => new Date(b.lastTs || 0) - new Date(a.lastTs || 0));

  return {
    generatedAt: new Date().toISOString(),
    codexRoot: CODEX_ROOT,
    days,
    totals,
    credits,
    today,
    todayCredits,
    latestRateLimits,
    daily: [...dailyMap.values()],
    byModel: [...byModel.values()].sort((a, b) => b.tokens - a.tokens),
    byProject: [...byProject.values()].sort((a, b) => b.tokens - a.tokens),
    liveFeed: [...windowEvents].reverse().slice(0, 80),
    sessions: activeSessions,
  };
}

async function loadStats(days = 7, force = false) {
  if (!force && state.stats && Date.now() - state.builtAt < 15_000 && state.stats.days === days) {
    return state.stats;
  }
  const titles = loadSessionIndex();
  const files = scanJsonl();
  const sessions = [];
  const batchSize = 8;
  for (let i = 0; i < files.length; i += batchSize) {
    const batch = await Promise.all(files.slice(i, i + batchSize).map(file => parseSession(file, titles)));
    sessions.push(...batch);
  }
  state.stats = summarize(sessions, days);
  state.builtAt = Date.now();
  return state.stats;
}

function broadcast(message) {
  const payload = `data: ${JSON.stringify(message)}\n\n`;
  for (const client of [...state.clients]) {
    try {
      client.write(payload);
    } catch {
      state.clients.delete(client);
    }
  }
}

async function readNewTokenEvents(filePath) {
  const tracked = state.files.get(filePath);
  let st;
  try { st = statSync(filePath); } catch { return; }
  if (!tracked || st.size <= tracked.size) {
    state.files.set(filePath, { size: st.size, total: tracked?.total || null, meta: tracked?.meta || {} });
    return;
  }

  const stream = createReadStream(filePath, { start: tracked.size });
  tracked.size = st.size;
  state.files.set(filePath, tracked);
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }

    const meta = tracked.meta || {};
    if (row.type === 'turn_context') {
      meta.cwd ||= row.payload?.cwd || '';
      meta.project = projectName(meta.cwd);
      meta.model = row.payload?.model || meta.model || 'unknown';
    }
    if (row.type !== 'event_msg' || row.payload?.type !== 'token_count') continue;
    if (!row.payload.info?.total_token_usage) continue;

    const currentTotal = normalizeUsage(row.payload.info.total_token_usage);
    const eventUsage = diffUsage(currentTotal, tracked.total);
    tracked.total = currentTotal;
    tracked.meta = meta;
    if (!eventUsage.total) continue;

    const id = sessionIdFromFile(filePath);
    const titles = loadSessionIndex();
    const title = titles.get(id)?.thread_name || id;
    const model = meta.model || 'unknown';
    const credits = calcCredits(eventUsage, model);
    const contextWindow = Number(row.payload.info.model_context_window || 0);
    const event = {
      ts: row.timestamp || new Date().toISOString(),
      sessionId: id,
      title,
      project: meta.project || projectName(meta.cwd),
      model,
      usage: eventUsage,
      credits,
      rateLimits: row.payload.rate_limits || null,
      contextSize: currentTotal.input,
      contextWindow,
    };
    state.files.set(filePath, tracked);
    state.stats = null;
    broadcast({ type: 'token_event', event });
  }
}

function initializeWatchers() {
  for (const filePath of scanJsonl()) {
    if (state.files.has(filePath)) continue;
    let size = 0;
    try { size = statSync(filePath).size; } catch {}
    const snapshot = snapshotFile(filePath);
    state.files.set(filePath, { size, total: snapshot.total, meta: snapshot.meta });
    watchFile(filePath, { interval: 900, persistent: true }, () => {
      readNewTokenEvents(filePath).catch(() => {});
    });
  }
}

if (!existsSync(SESSIONS_ROOT)) {
  mkdirSync(SESSIONS_ROOT, { recursive: true });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    state.clients.add(res);
    res.write(': connected\n\n');
    const keepAlive = setInterval(() => {
      try { res.write(':\n\n'); } catch {}
    }, 20_000);
    req.on('close', () => {
      clearInterval(keepAlive);
      state.clients.delete(res);
    });
    return;
  }

  if (url.pathname === '/api/stats') {
    const days = Math.min(30, Math.max(1, Number(url.searchParams.get('days') || 7)));
    try {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(await loadStats(days)));
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(error?.stack || error));
    }
    return;
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(readFileSync(HTML_PATH, 'utf8'));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

server.listen(PORT, () => {
  const url = `http://localhost:${PORT}`;
  console.log(`OpenAI Codex Usage Monitor -> ${url}`);
  console.log(`Reading ${SESSIONS_ROOT}`);
  initializeWatchers();
  setInterval(initializeWatchers, 5_000);
  loadStats(7).catch(error => console.error(error));

  const opener = process.platform === 'win32' ? `start ${url}`
    : process.platform === 'darwin' ? `open ${url}`
    : `xdg-open ${url}`;
  exec(opener, () => {});
});
