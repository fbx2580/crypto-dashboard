/**
 * quant-server.js — Agent monitoring dashboard server
 * Phase 6: +alerts API
 *
 * Serves:
 *   GET /api/agent/list     — existing (Phase 1)
 *   GET /api/agent/tasks    — enriched with calls field (Phase 2)
 *   GET /api/agent/roi      — ROI scoring + ranking (Phase 3)
 *   GET /api/agent/overview — aggregated rollup (Phase 4)
 *   GET /api/agent/trends   — cost/error daily trends (Phase 5)
 *   GET /api/agent/alerts   — alert history from log file (Phase 6)
 *   GET /                    — monitor dashboard (public-quant/index.html)
 *   GET /api/monitor         — system monitor JSON (processes, freshness, volumes)
 *   GET /agent              — static dashboard HTML
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const readline = require('readline');

const PORT = process.env.PORT || 3002;
const AGENTS_DIR = '/root/.openclaw/agents';
const SNAPSHOT_PATH = '/data/daily-snapshots.json';
const ALERTS_PATH = '/tmp/tuhasen-alerts.log';
const DATA_DIR = path.join(__dirname, 'public', 'data');

// ── Global crash guards ──────────────────────────────────────
// Prevent process death from uncaught exceptions/rejections.
// Log and keep running — the request-level try/catch handles normal errors.
process.on('uncaughtException', (err) => {
  console.error('[FATAL] uncaughtException:', err.message, err.stack);
  // Do NOT process.exit() — let the server survive
});

process.on('unhandledRejection', (reason) => {
  console.error('[FATAL] unhandledRejection:', reason);
  // Do NOT process.exit()
});

// ── CORS headers ──────────────────────────────────────────────
function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

// ── Session list via openclaw CLI ──────────────────────────────
function fetchSessionsList() {
  try {
    const raw = execSync('openclaw sessions list --json --limit 500', {
      timeout: 8000,
      encoding: 'utf-8',
      maxBuffer: 10 * 1024 * 1024,
    });
    if (!raw || raw.trim().length === 0) {
      console.error('[fetchSessionsList] CLI returned empty output');
      return [];
    }
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.sessions || !Array.isArray(parsed.sessions)) {
      console.error('[fetchSessionsList] CLI returned non-object or missing sessions array:', typeof parsed);
      return [];
    }
    // 字段名映射：CLI 输出字段名 → 代码内部期望字段名
    // CLI outputs: sessionStartedAt, ageMs, updatedAt, totalTokens
    // Code expects: startedAt,    runtimeMs,  endedAt,  totalTokens
    const sessions = (parsed.sessions || []).map(s => ({
      ...s,                                              // 保留所有原始字段
      startedAt: s.sessionStartedAt || s.startedAt,      // CLI: sessionStartedAt
      endedAt: s.updatedAt || s.endedAt,                 // CLI 无 endedAt, 用 updatedAt
      runtimeMs: s.ageMs || s.runtimeMs,                 // CLI: ageMs
      // estimatedCostUsd — CLI 不输出，保留原值（null），cost 由 estimateCostFromTokens 估算
    }));

    return sessions.filter(s => s.totalTokens != null || s.status === 'running');
  } catch (e) {
    console.error('[fetchSessionsList] CLI failed:', e.message);
    return [];
  }
}

// ── Analyze transcript: count calls + detect code output ──────
// Returns { calls: number, hasCodeOutput: boolean }
function analyzeTranscript(transcriptPath) {
  return new Promise((resolve) => {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
      return resolve({ calls: 0, hasCodeOutput: false });
    }
    let calls = 0;
    let hasCodeOutput = false;
    const stream = fs.createReadStream(transcriptPath, { encoding: 'utf-8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    const timeout = setTimeout(() => {
      rl.close();
      stream.destroy();
      resolve({ calls, hasCodeOutput });
    }, 4000);

    rl.on('line', (line) => {
      try {
        const obj = JSON.parse(line);
        // Count tool results (each = one executed tool call)
        if (obj.type === 'message' && obj.message && obj.message.role === 'toolResult') {
          calls++;
        }
        // Detect code output: assistant messages containing write/edit toolUse
        if (!hasCodeOutput && obj.type === 'message' && obj.message && obj.message.role === 'assistant') {
          const content = obj.message.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block.type === 'toolUse' && block.name &&
                  (block.name.includes('write') || block.name.includes('edit'))) {
                hasCodeOutput = true;
                break;
              }
            }
          }
        }
      } catch (_) { /* skip malformed lines */ }
    });

    rl.on('close', () => {
      clearTimeout(timeout);
      resolve({ calls, hasCodeOutput });
    });

    rl.on('error', () => {
      clearTimeout(timeout);
      resolve({ calls, hasCodeOutput });
    });
  });
}

// ── Count tool calls (backward compat, uses analyzeTranscript) ─
function countCalls(transcriptPath) {
  return analyzeTranscript(transcriptPath).then(r => r.calls);
}

// ── ROI Scoring Engine ────────────────────────────────────────
// 评分规则（CEO 已批）
//   基础分: done=5 / failed=2 / timeout/dead=1
//   加分: 有代码产出(write/edit) +2 / 快(<2min) +1
//   扣分: calls>50 -1
//   上限 10, 下限 0
//   ROI = value_score / cost (min floor $0.50, token-based fallback)
function computeScore(status, estimatedCostUsd, runtimeMs, calls, hasCodeOutput, totalTokens) {
  let score = 0;

  // Base score by status
  if (status === 'done') score = 5;
  else if (status === 'failed' || status === 'error') score = 2;
  else score = 1; // running, timeout, dead, or unknown

  // Bonus: code output detected
  if (hasCodeOutput) score += 2;

  // Bonus: fast execution (<2 minutes)
  if (runtimeMs != null && runtimeMs > 0 && runtimeMs < 120000) score += 1;

  // Penalty: excessive tool calls
  if (calls > 50) score -= 1;

  // Cap to [0, 10]
  score = Math.max(0, Math.min(10, score));

  // ROI = value_score / cost (null-protection: floor at $0.50, fall back to token estimate)
  const cost = Math.max(estimatedCostUsd ?? (totalTokens ? (totalTokens / 1e6 * 0.5) : 0.5), 0.5);
  const roi = parseFloat((score / cost).toFixed(2));

  return { value_score: score, roi };
}

// ── Build /api/agent/list response (Phase 1) ───────────────────
function buildListResponse(sessions) {
  const latest = sessions.map(s => ({
    session_id: s.sessionId || null,
    session_key: s.key || null,
    agent: s.agentId || null,
    model: s.model || null,
    total_tokens: s.totalTokens ?? null,
    estimated_cost_usd: s.estimatedCostUsd ?? (s.totalTokens ? estimateCostFromTokens(s.totalTokens, s.model || s.agentId) : null),
    status: s.status || null,
    started_at: s.startedAt || null,
    ended_at: s.endedAt || null,
    runtime_ms: s.runtimeMs ?? null,
    task_name: null,
    has_output: false,
    error_reason: null,
    parent_session_key: s.parentSessionKey || null,
    collected_at: Date.now(),
  }));

  // Build groups by agent
  const agentMap = {};
  for (const s of sessions) {
    const key = s.agentId || 'unknown';
    if (!agentMap[key]) {
      agentMap[key] = { agent: key, count: 0, total_cost_usd: 0, error_count: 0 };
    }
    agentMap[key].count++;
    // Use estimatedCostUsd if available, otherwise estimate from tokens
    const cost = s.estimatedCostUsd || estimateCostFromTokens(s.totalTokens, s.model || s.agentId);
    agentMap[key].total_cost_usd += cost;
    if (s.status === 'failed' || s.status === 'error') agentMap[key].error_count++;
  }
  const groups = Object.values(agentMap);

  return {
    latest,
    groups,
    updated_at: Date.now(),
  };
}

// ── Build /api/agent/tasks response (Phase 2) ──────────────────
async function buildTasksResponse(sessions) {
  const enriched = await Promise.all(
    sessions.map(async (s) => {
      const calls = await countCalls(s.transcriptPath);
      return {
        session_id: s.sessionId || null,
        session_key: s.key || null,
        agent: s.agentId || null,
        model: s.model || null,
        total_tokens: s.totalTokens ?? null,
        estimated_cost_usd: s.estimatedCostUsd ?? null,
        status: s.status || null,
        started_at: s.startedAt || null,
        ended_at: s.endedAt || null,
        runtime_ms: s.runtimeMs ?? null,
        calls,
        task_name: null,
        has_output: false,
        error_reason: null,
        parent_session_key: s.parentSessionKey || null,
        collected_at: Date.now(),
      };
    })
  );

  // Groups
  const agentMap = {};
  for (const s of sessions) {
    const key = s.agentId || 'unknown';
    if (!agentMap[key]) {
      agentMap[key] = { agent: key, count: 0, total_cost_usd: 0, total_calls: 0, error_count: 0 };
    }
    agentMap[key].count++;
    // Use estimatedCostUsd if available, otherwise estimate from tokens
    const cost = s.estimatedCostUsd || estimateCostFromTokens(s.totalTokens, s.model || s.agentId);
    agentMap[key].total_cost_usd += cost;
    if (s.status === 'failed' || s.status === 'error') agentMap[key].error_count++;
  }
  for (const item of enriched) {
    const key = item.agent || 'unknown';
    if (agentMap[key]) agentMap[key].total_calls += (item.calls || 0);
  }
  const groups = Object.values(agentMap);

  return {
    latest: enriched,
    groups,
    updated_at: Date.now(),
  };
}

// ── Build /api/agent/roi response (Phase 3) ────────────────────
async function buildRoiResponse(sessions) {
  const scored = await Promise.all(
    sessions.map(async (s) => {
      const { calls, hasCodeOutput } = await analyzeTranscript(s.transcriptPath);
      const { value_score, roi } = computeScore(
        s.status,
        s.estimatedCostUsd,
        s.runtimeMs,
        calls,
        hasCodeOutput,
        s.totalTokens
      );
      return {
        session_id: s.sessionId || null,
        session_key: s.key || null,
        agent: s.agentId || null,
        model: s.model || null,
        total_tokens: s.totalTokens ?? null,
        estimated_cost_usd: s.estimatedCostUsd ?? null,
        status: s.status || null,
        started_at: s.startedAt || null,
        ended_at: s.endedAt || null,
        runtime_ms: s.runtimeMs ?? null,
        calls,
        has_code_output: hasCodeOutput,
        value_score,
        roi,
        task_name: null,
        error_reason: null,
        parent_session_key: s.parentSessionKey || null,
        collected_at: Date.now(),
      };
    })
  );

  // ── Agent ranking by avg ROI ──
  const agentMap = {};
  for (const item of scored) {
    const agent = item.agent || 'unknown';
    if (!agentMap[agent]) {
      agentMap[agent] = { agent, total_score: 0, total_roi: 0, task_count: 0 };
    }
    agentMap[agent].total_score += item.value_score;
    agentMap[agent].total_roi += item.roi;
    agentMap[agent].task_count++;
  }

  const ranking = Object.values(agentMap)
    .map(a => ({
      agent: a.agent,
      avg_roi: parseFloat((a.total_roi / a.task_count).toFixed(2)),
      avg_score: parseFloat((a.total_score / a.task_count).toFixed(1)),
      task_count: a.task_count,
    }))
    .sort((a, b) => b.avg_roi - a.avg_roi);

  return {
    tasks: scored,
    ranking,
    updated_at: Date.now(),
  };
}

// ── Model-based token cost estimation ─────────────────────────
// Fallback rates (USD per 1M input tokens). These are approximate
// estimates; OpenClaw native estimatedCostUsd is preferred when available.
const MODEL_BASE_RATE = {
  'deepseek': 0.50,       // deepseek-v4-pro ~$0.50-$0.75/1M input
  'claude': 3.00,         // claude-sonnet-5 ~$3/1M input
  'gpt': 5.00,            // gpt-5.6-sol ~$5/1M input
  'gemini': 0.15,         // gemini-3.6-flash ~$0.15/1M input
  'default': 0.50,
};

function estimateCostFromTokens(tokens, model) {
  if (!tokens) return 0;
  const modelLower = (model || '').toLowerCase();
  let rate = MODEL_BASE_RATE.default;
  for (const [key, r] of Object.entries(MODEL_BASE_RATE)) {
    if (key !== 'default' && modelLower.includes(key)) { rate = r; break; }
  }
  return parseFloat((tokens / 1e6 * rate).toFixed(6));
}

// ── Build /api/agent/overview response (Phase 4) ───────────────
// Pure computation from session list — no transcript analysis (fast).
function buildOverviewResponse(sessions) {
  const statusCounts = { running: 0, done: 0, failed: 0, timeout: 0 };
  let totalCost = 0;
  let totalTokens = 0;
  const agentSet = new Set();
  const agentCost = {}; // agentId → cost

  for (const s of sessions) {
    const status = s.status || 'unknown';
    if (status === 'running') statusCounts.running++;
    else if (status === 'done') statusCounts.done++;
    else if (status === 'failed' || status === 'error') statusCounts.failed++;
    else if (status === 'timeout' || status === 'dead') statusCounts.timeout++;
    else statusCounts.failed++; // treat unknown as failed

    // Use estimatedCostUsd if available, otherwise estimate from tokens
    const cost = s.estimatedCostUsd || estimateCostFromTokens(s.totalTokens, s.model || s.agentId);
    totalCost += cost;
    totalTokens += s.totalTokens || 0;

    const agent = s.agentId || 'unknown';
    agentSet.add(agent);
    agentCost[agent] = (agentCost[agent] || 0) + cost;
  }

  // Find top agent by cost
  let topAgentName = null;
  let topAgentCost = 0;
  for (const [name, cost] of Object.entries(agentCost)) {
    if (cost > topAgentCost) {
      topAgentCost = cost;
      topAgentName = name;
    }
  }

  return {
    total_sessions: sessions.length,
    running: statusCounts.running,
    done: statusCounts.done,
    failed: statusCounts.failed,
    timeout: statusCounts.timeout,
    total_cost: parseFloat(totalCost.toFixed(4)),
    total_tokens: totalTokens,
    total_calls: null,
    active_agents: agentSet.size,
    avg_roi: null,
    top_agent: topAgentName ? { name: topAgentName, cost: parseFloat(topAgentCost.toFixed(4)) } : null,
    cost_is_partial: statusCounts.running > 0,
    updated_at: new Date().toISOString(),
  };
}

// ── Phase 5: Trends helpers ───────────────────────────────────

// Read daily snapshots (supports JSONL and legacy JSON array format).
function parseSnapshotsFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf-8').trim();
  if (!raw) return [];

  // Try JSONL format FIRST (one JSON object per line).
  // Must come before JSON.parse because JSON.parse stops at the first
  // value — if the file starts with "[]\n{...}" it would parse [] and miss data.
  const lines = raw.split('\n').filter(l => l.trim());
  const entries = [];
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        entries.push(obj);
      }
      // Skip array-like fragments (e.g. '[]' from legacy header)
    } catch (_) { /* skip malformed lines */ }
  }
  if (entries.length > 0) return entries;

  // Fallback: try legacy single JSON array
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
  } catch (_) { /* not valid JSON */ }

  return [];
}

// Try reading from persisted daily snapshots (P4 output)
// Snapshots use fields: tasks, ranking  (NOT total_cost/total_sessions/failed)
// Periodic snapshots are aggregated by date (max value per day) with missing-date fill
function buildTrendsFromSnapshots(days, type) {
  try {
    if (!fs.existsSync(SNAPSHOT_PATH)) return null;
    const snapshots = parseSnapshotsFile(SNAPSHOT_PATH);
    if (snapshots.length === 0) return null;

    // Snapshots have no cost data → return null for cost type, forcing live fallback
    if (type === 'cost') return null;

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    cutoff.setHours(0, 0, 0, 0);

    // Aggregate periodic snapshots by date (snapshots are cumulative within the same day)
    const dayMap = {};
    for (const s of snapshots) {
      const d = new Date(s.date);
      if (isNaN(d.getTime()) || d < cutoff) continue;
      const dateKey = d.toISOString().slice(0, 10);
      if (!dayMap[dateKey]) dayMap[dateKey] = { tasks: 0, errors: 0 };
      dayMap[dateKey].tasks = Math.max(dayMap[dateKey].tasks, s.tasks || 0);
      dayMap[dateKey].errors = Math.max(dayMap[dateKey].errors, s.failed || 0);
    }

    // Fill all dates in range (including zeros), ascending order
    const data = [];
    for (let i = days - 1; i >= 0; i--) {
      const dt = new Date();
      dt.setDate(dt.getDate() - i);
      const dateKey = dt.toISOString().slice(0, 10);
      const entry = dayMap[dateKey] || { tasks: 0, errors: 0 };
      data.push({
        date: dateKey,
        cost: 0, // snapshots never have cost data
        tasks: entry.tasks,
        errors: entry.errors,
      });
    }

    return { type, data, source: 'snapshots' };
  } catch (e) {
    console.error('[trends] snapshot read failed:', e.message);
    return null;
  }
}

/**
 * Resolve a sensible date for a session, using multiple fallback sources.
 * Validates each candidate — if a value parses to an invalid Date, it falls
 * through to the next source instead of returning NaN.
 *
 * Priority order:
 *   1. s.startedAt  — native timestamp (from rich CLI output or internal API)
 *   2. s.updatedAt  — always present in CLI output
 *   3. s.transcriptPath file mtime — most reliable disk-based fallback
 *   4. Date.now()   — last resort (session will group into today)
 */
function resolveSessionDate(s) {
  // 1. startedAt (preferred: exact session start)
  if (s.startedAt) {
    const d = new Date(s.startedAt);
    if (!isNaN(d.getTime())) return d;
  }

  // 2. updatedAt (CLI always includes this)
  if (s.updatedAt) {
    const d = new Date(s.updatedAt);
    if (!isNaN(d.getTime())) return d;
  }

  // 3. Transcript file mtime (disk-based, always available)
  if (s.transcriptPath) {
    try {
      const stat = fs.statSync(s.transcriptPath);
      return stat.mtime;
    } catch (_) { /* file doesn't exist or no access */ }
  }

  // 4. Last resort: group into today
  return new Date();
}

// Aggregate live session data by date
// Uses multi-source date resolution (startedAt → updatedAt → file mtime → now)
// and token-based cost estimation when estimatedCostUsd is unavailable.
function buildTrendsFromSessions(sessions, days, type) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);
  cutoff.setHours(0, 0, 0, 0);

  const dayMap = {};
  for (const s of sessions) {
    // Multi-source date resolution — never skip a session for missing startedAt
    const date = resolveSessionDate(s);
    if (isNaN(date.getTime()) || date < cutoff) continue;

    const dateKey = date.toISOString().slice(0, 10);
    if (!dayMap[dateKey]) dayMap[dateKey] = { cost: 0, tasks: 0, errors: 0 };

    // Use native cost if available, otherwise estimate from tokens
    const cost = s.estimatedCostUsd || estimateCostFromTokens(s.totalTokens, s.model || s.agentId);
    dayMap[dateKey].cost += cost;
    dayMap[dateKey].tasks++;
    if (s.status === 'failed' || s.status === 'error') dayMap[dateKey].errors++;
  }

  // Fill all dates in range
  const data = [];
  for (let i = days - 1; i >= 0; i--) {
    const dt = new Date();
    dt.setDate(dt.getDate() - i);
    const dateKey = dt.toISOString().slice(0, 10);
    const entry = dayMap[dateKey] || { cost: 0, tasks: 0, errors: 0 };
    data.push({
      date: dateKey,
      cost: parseFloat(entry.cost.toFixed(4)),
      tasks: entry.tasks,
      errors: entry.errors,
    });
  }

  return { type, data, source: 'live' };
}

// ── Build /api/agent/trends response (Phase 5) ────────────────
function buildTrendsResponse(sessions, days, type) {
  // Prefer live session aggregation for ALL types (cost, sessions, failed)
  // Snapshots are only a fallback when no live sessions are available
  if (sessions.length > 0) {
    return buildTrendsFromSessions(sessions, days, type);
  }

  // Fall back to snapshots when no live sessions available
  const fromSnapshots = buildTrendsFromSnapshots(days, type);
  if (fromSnapshots) return fromSnapshots;

  // No data at all — return zeroed trend
  const data = [];
  for (let i = days - 1; i >= 0; i--) {
    const dt = new Date();
    dt.setDate(dt.getDate() - i);
    data.push({ date: dt.toISOString().slice(0, 10), cost: 0, tasks: 0, errors: 0 });
  }
  return { type, data, source: 'empty' };
}

// ── Phase 6: Alert parsing ────────────────────────────────────

// Parse tuhasen-alerts.log (JSONL: one JSON object per line)
function parseAlertsFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf-8').trim();
    if (!raw) return [];
    const lines = raw.split('\n').filter(l => l.trim());
    const entries = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          entries.push(obj);
        }
      } catch (_) { /* skip malformed lines */ }
    }
    // Sort by timestamp descending (newest first)
    entries.sort((a, b) => {
      const ta = new Date(a.timestamp || 0).getTime();
      const tb = new Date(b.timestamp || 0).getTime();
      return tb - ta;
    });
    return entries;
  } catch (e) {
    console.error('[alerts] parse failed:', e.message);
    return [];
  }
}

// ── /api/monitor — system health endpoint ─────────────────────

// Read saved volume snapshots from DATA_DIR
function readVolumeSnapshots() {
  try {
    if (!fs.existsSync(DATA_DIR)) return { volumes: [], ts: null };
    const files = fs.readdirSync(DATA_DIR).filter(f => f.startsWith('volume-') && f.endsWith('.json')).sort();
    if (!files.length) return { volumes: [], ts: null };
    // Read the newest file
    const content = fs.readFileSync(path.join(DATA_DIR, files[files.length - 1]), 'utf-8');
    const data = JSON.parse(content);
    return { volumes: data.volumes || [], ts: data.period?.end || data.timestamp || null };
  } catch (e) {
    console.error('[volume] read failed:', e.message);
    return { volumes: [], ts: null };
  }
}

// Read saved process snapshots from DATA_DIR
function readProcessSnapshots() {
  try {
    if (!fs.existsSync(DATA_DIR)) return { processes: [], ts: null };
    const files = fs.readdirSync(DATA_DIR).filter(f => f.startsWith('proc-') && f.endsWith('.json')).sort();
    if (!files.length) return { processes: [], ts: null };
    // Read the newest file
    const content = fs.readFileSync(path.join(DATA_DIR, files[files.length - 1]), 'utf-8');
    const data = JSON.parse(content);
    return { processes: data.processes || data.data || [], ts: data.period?.end || data.timestamp || null };
  } catch (e) {
    console.error('[process] read failed:', e.message);
    return { processes: [], ts: null };
  }
}

// Read saved freshness snapshots from DATA_DIR
function readFreshnessSnapshots() {
  try {
    if (!fs.existsSync(DATA_DIR)) return { services: [], ts: null };
    const files = fs.readdirSync(DATA_DIR).filter(f => f.startsWith('fresh-') && f.endsWith('.json')).sort();
    if (!files.length) return { services: [], ts: null };
    // Read the newest file
    const content = fs.readFileSync(path.join(DATA_DIR, files[files.length - 1]), 'utf-8');
    const data = JSON.parse(content);
    return { services: data.services || [], ts: data.period?.end || data.timestamp || null };
  } catch (e) {
    console.error('[freshness] read failed:', e.message);
    return { services: [], ts: null };
  }
}

// ── File-based cache helpers ──────────────────────────────────
// Cache expensive operations in memory to reduce I/O on repeated requests.
// sessionCache: sessions list (expensive CLI call)
// trendsCache: per-(days,type) trend computation
const cache = {
  sessions: { data: null, ts: 0, ttlMs: 30000 },    // 30s TTL for session list
  trends: {},                                         // keyed by "days:type"
  overview: { data: null, ts: 0, ttlMs: 15000 },     // 15s for overview
  roi: { data: null, ts: 0, ttlMs: 60000 },           // 60s for ROI (expensive)
};

function getCachedSessions() {
  const now = Date.now();
  if (cache.sessions.data && (now - cache.sessions.ts) < cache.sessions.ttlMs) {
    return cache.sessions.data;
  }
  const sessions = fetchSessionsList();
  cache.sessions = { data: sessions, ts: now, ttlMs: 30000 };
  return sessions;
}

function getCachedOverview(sessions) {
  const now = Date.now();
  if (cache.overview.data && (now - cache.overview.ts) < cache.overview.ttlMs) {
    return cache.overview.data;
  }
  const data = buildOverviewResponse(sessions);
  cache.overview = { data, ts: now, ttlMs: 15000 };
  return data;
}

function getCachedTrends(sessions, days, type) {
  const now = Date.now();
  const key = `${days}:${type}`;
  const entry = cache.trends[key];
  if (entry && (now - entry.ts) < 30000) { // trends: 30s TTL
    return entry.data;
  }
  const data = buildTrendsResponse(sessions, days, type);
  cache.trends[key] = { data, ts: now };
  return data;
}

function getCachedRoi(sessions) {
  const now = Date.now();
  if (cache.roi.data && (now - cache.roi.ts) < cache.roi.ttlMs) {
    return cache.roi.data;
  }
  // ROI is async (needs transcript analysis), handle at call site
  // Return null to signal cache miss — caller will build and cache
  return null;
}

function setCachedRoi(data) {
  cache.roi = { data, ts: Date.now(), ttlMs: 60000 };
}

// ── Request router ─────────────────────────────────────────────
async function handleRequest(req, res) {
  const headers = { 'Content-Type': 'application/json', ...corsHeaders() };

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }

  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);

    // ── /api/agent/* routes ──
    if (url.pathname.startsWith('/api/agent/')) {
      // ── /api/agent/list ──
      if (req.method === 'GET' && url.pathname === '/api/agent/list') {
        const sessions = getCachedSessions();
        const data = buildListResponse(sessions);
        res.writeHead(200, headers);
        res.end(JSON.stringify(data, null, 2));
        return;
      }

      // ── /api/agent/tasks ──
      if (req.method === 'GET' && url.pathname === '/api/agent/tasks') {
        const sessions = getCachedSessions();
        const data = await buildTasksResponse(sessions);
        res.writeHead(200, headers);
        res.end(JSON.stringify(data, null, 2));
        return;
      }

      // ── /api/agent/roi ──
      if (req.method === 'GET' && url.pathname === '/api/agent/roi') {
        const sessions = getCachedSessions();
        let data = getCachedRoi(sessions);
        if (!data) {
          data = await buildRoiResponse(sessions);
          setCachedRoi(data);
        }
        res.writeHead(200, headers);
        res.end(JSON.stringify(data, null, 2));
        return;
      }

      // ── /api/agent/overview ──
      if (req.method === 'GET' && url.pathname === '/api/agent/overview') {
        const sessions = getCachedSessions();
        const data = getCachedOverview(sessions);
        res.writeHead(200, headers);
        res.end(JSON.stringify(data, null, 2));
        return;
      }

      // ── /api/agent/trends ──
      if (req.method === 'GET' && url.pathname === '/api/agent/trends') {
        const days = Math.max(1, Math.min(90, parseInt(url.searchParams.get('days') || '7', 10)));
        const type = url.searchParams.get('type') || 'cost'; // cost | tasks | errors
        const sessions = getCachedSessions();
        const data = getCachedTrends(sessions, days, type);
        res.writeHead(200, headers);
        res.end(JSON.stringify(data, null, 2));
        return;
      }

      // ── /api/agent/alerts ──
      if (req.method === 'GET' && url.pathname === '/api/agent/alerts') {
        try {
          const limit = Math.max(1, Math.min(500, parseInt(url.searchParams.get('limit') || '20', 10)));
          const alerts = parseAlertsFile(ALERTS_PATH);
          const total = alerts.length;
          const paged = alerts.slice(0, limit);

          res.writeHead(200, headers);
          res.end(JSON.stringify({
            alerts: paged,
            total,
            source: 'tuhasen-alerts.log',
            updated_at: new Date().toISOString(),
          }, null, 2));
        } catch (err) {
          res.writeHead(500, headers);
          res.end(JSON.stringify({
            error: err.message,
            alerts: [],
            total: 0,
            source: 'tuhasen-alerts.log',
            updated_at: new Date().toISOString(),
          }));
        }
        return;
      }

      // ── Unknown /api/agent/* route ──
      res.writeHead(404, headers);
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }

    // ── /agent ── serve agent.html
    if (req.method === 'GET' && url.pathname === '/agent') {
      try {
        const htmlPath = path.join(__dirname, 'agent.html');
        const html = fs.readFileSync(htmlPath, 'utf-8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...corsHeaders() });
        res.end(html);
      } catch (err) {
        res.writeHead(404, headers);
        res.end(JSON.stringify({ error: 'agent.html not found' }));
      }
      return;
    }

    // ── /api/status ── health check (zero-I/O: no file read, no CLI, can never block)
    if (req.method === 'GET' && url.pathname === '/api/status') {
      res.writeHead(200, headers);
      res.end(JSON.stringify({
        status: 'ok',
        uptime: process.uptime(),
        pid: process.pid,
        now: new Date().toISOString()
      }, null, 2));
      return;
    }

    // ── /api/monitor ── system monitor JSON (non-blocking, cached data)
    if (req.method === 'GET' && url.pathname === '/api/monitor') {
      try {
        const volumes = readVolumeSnapshots();
        const processes = readProcessSnapshots();
        const services = readFreshnessSnapshots();

        res.writeHead(200, headers);
        res.end(JSON.stringify({
          timestamp: new Date().toISOString(),
          uptime: process.uptime(),
          pid: process.pid,
          volumes: volumes.volumes,
          volume_ts: volumes.ts,
          processes: processes.processes,
          process_ts: processes.ts,
          services: services.services,
          service_ts: services.ts,
          source: 'data-dir',
        }, null, 2));
      } catch (err) {
        res.writeHead(500, headers);
        res.end(JSON.stringify({ error: err.message, timestamp: new Date().toISOString() }));
      }
      return;
    }

    // ── / ── serve monitor dashboard
    if (req.method === 'GET' && url.pathname === '/') {
      try {
        const htmlPath = path.join(__dirname, 'public', 'quant', 'index.html');
        const html = fs.readFileSync(htmlPath, 'utf-8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...corsHeaders() });
        res.end(html);
      } catch (err) {
        res.writeHead(404, headers);
        res.end(JSON.stringify({ error: 'dashboard not found' }));
      }
      return;
    }

    // ── 404 ──
    res.writeHead(404, headers);
    res.end(JSON.stringify({ error: 'not found' }));
  } catch (outerErr) {
    // Catch-all for errors outside per-route try/catch (e.g. URL parsing failure)
    console.error('[handler] outer error:', outerErr.message);
    try {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json', ...corsHeaders() });
      }
      res.end(JSON.stringify({ error: 'internal server error' }));
    } catch (_) { /* response already sent or socket closed */ }
  }
}

// ── HTTP Server ────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  // Wrap async handler; .catch() prevents unhandled rejections
  handleRequest(req, res).catch(err => {
    console.error('[server] async handler rejection:', err.message);
    try {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json', ...corsHeaders() });
      }
      res.end(JSON.stringify({ error: 'internal error' }));
    } catch (_) { /* best effort */ }
  });
});

// Prevent crash on listen errors (e.g. port already in use)
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error('[quant-server] Port', PORT, 'already in use — is another instance running?');
    console.error('[quant-server] Kill it: fuser -k', PORT + '/tcp');
  } else {
    console.error('[quant-server] server error:', err.message);
  }
});

server.listen(PORT, () => {
  console.log(`[quant-server] listening on :${PORT}`);
  console.log(`[quant-server] endpoints:`);
  console.log(`  GET /                   (monitor dashboard)`);
  console.log(`  GET /api/monitor        (system monitor JSON)`);
  console.log(`  GET /api/agent/list`);
  console.log(`  GET /api/agent/tasks`);
  console.log(`  GET /api/agent/roi     (Phase 3)`);
  console.log(`  GET /api/agent/overview (Phase 4)`);
  console.log(`  GET /api/agent/trends   (Phase 5)`);
  console.log(`  GET /api/agent/alerts   (Phase 6)`);
  console.log(`  GET /agent`);
});
