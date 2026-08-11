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
    return (parsed.sessions || []).filter(s => s.totalTokens != null || s.status === 'running');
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
//   ROI = value_score / max(cost, 0.01)
function computeScore(status, estimatedCostUsd, runtimeMs, calls, hasCodeOutput) {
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

  // ROI = value_score / max(cost, 0.01)
  const cost = Math.max(estimatedCostUsd || 0, 0.01);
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
    estimated_cost_usd: s.estimatedCostUsd ?? (s.totalTokens ? estimateCostFromTokens(s.totalTokens) : null),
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
    const cost = s.estimatedCostUsd || estimateCostFromTokens(s.totalTokens);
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
    const cost = s.estimatedCostUsd || estimateCostFromTokens(s.totalTokens);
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
        hasCodeOutput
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

// ── Estimate USD cost from token count ─────────────────────────
// Fallback when estimatedCostUsd is missing from CLI output.
// Rough average: ~$0.25 per 1M tokens (DeepSeek / mixed providers)
function estimateCostFromTokens(tokens) {
  if (!tokens) return 0;
  return parseFloat((tokens / 1000000 * 0.25).toFixed(6));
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
    const cost = s.estimatedCostUsd || estimateCostFromTokens(s.totalTokens);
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

// Fallback: aggregate live session data by date
function buildTrendsFromSessions(sessions, days, type) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);
  cutoff.setHours(0, 0, 0, 0);

  const dayMap = {};

  for (const s of sessions) {
    if (!s.startedAt) continue;
    const d = new Date(s.startedAt);
    if (d < cutoff) continue;

    const dateKey = d.toISOString().slice(0, 10);
    if (!dayMap[dateKey]) {
      dayMap[dateKey] = { cost: 0, tasks: 0, errors: 0 };
    }
    dayMap[dateKey].tasks++;
    // Use estimatedCostUsd if available, otherwise estimate from tokens
    dayMap[dateKey].cost += s.estimatedCostUsd || estimateCostFromTokens(s.totalTokens);
    if (s.status === 'failed' || s.status === 'error' || s.status === 'timeout') {
      dayMap[dateKey].errors++;
    }
  }

  // Fill all dates in range (including zeros), ascending order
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

// ── Phase 6: Alerts parser ────────────────────────────────────

// Build a single alert entry from a timestamp and accumulated message lines
function buildAlertEntry(timeStr, lines) {
  const fullText = lines.join(' ');
  let level = 'warning';
  if (/🔴|❌/u.test(fullText)) level = 'error';
  else if (/⚠️|🟡/u.test(fullText)) level = 'warning';

  // Strip noisy headers to get a readable message
  let message = fullText
    // Remove "🚨 [Category] 异常 — YYYY-MM-DD HH:MM:SS" style headers
    .replace(/^🚨\s*\[[\u4e00-\u9fa5\w]+\]\s*(?:异常|告警)?\s*[—–-]?\s*\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\s*/u, '')
    // Remove "🚨 TUHASEN 巡检告警 YYYY-MM-DD HH:MM:SS" style headers
    .replace(/^🚨\s*TUHASEN\s*\S*\s*\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\s*/u, '')
    // Collapse whitespace
    .replace(/\s+/g, ' ')
    .trim();

  if (message.length > 300) message = message.substring(0, 297) + '...';

  return {
    time: new Date(timeStr.replace(' ', 'T') + 'Z').toISOString(),
    level,
    message: message || fullText.substring(0, 300),
  };
}

// Parse the alerts log file and return alert entries
function parseAlertsFile(filePath) {
  const alerts = [];
  if (!fs.existsSync(filePath)) return alerts;

  const raw = fs.readFileSync(filePath, 'utf-8');
  const lines = raw.split('\n');
  const tsRegex = /(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})/;

  let currentTime = null;
  let currentLines = [];

  for (const line of lines) {
    const match = line.match(tsRegex);
    if (match) {
      // Flush previous alert block
      if (currentTime && currentLines.length > 0) {
        alerts.push(buildAlertEntry(currentTime, currentLines));
      }
      currentTime = match[1];
      currentLines = [line.trim()];
    } else if (line.trim()) {
      currentLines.push(line.trim());
    } else if (currentLines.length > 1) {
      // Blank line signals end of block
      if (currentTime) {
        alerts.push(buildAlertEntry(currentTime, currentLines));
      }
      currentTime = null;
      currentLines = [];
    }
  }
  // Don't forget the last block
  if (currentTime && currentLines.length > 0) {
    alerts.push(buildAlertEntry(currentTime, currentLines));
  }

  // Sort newest first
  alerts.sort((a, b) => b.time.localeCompare(a.time));
  return alerts;
}

// ── Build /api/monitor response ────────────────────────────────
function buildMonitorResponse() {
  // 1. Process checks
  const procs = [
    { name: 'rt-daemon', pid: 0, status: 'dead', uptime: '' },
    { name: 'jin10-scraper', pid: 0, status: 'dead', uptime: '' },
    { name: 'supervisor', pid: 0, status: 'dead', uptime: '' },
    { name: 'quant-server', pid: 0, status: 'dead', uptime: '' },
  ];
  for (const p of procs) {
    try {
      const out = execSync(`pgrep -f '${p.name}' | head -1`, { encoding: 'utf8', timeout: 3000 }).trim();
      if (out) {
        p.pid = parseInt(out);
        p.status = 'alive';
        try {
          const etime = execSync(`ps -p ${p.pid} -o etime=`, { encoding: 'utf8', timeout: 2000 }).trim();
          p.uptime = etime;
        } catch (e) {}
      }
    } catch (e) {}
  }

  // 2. Data freshness
  const freshness = [];
  const checkFresh = (name, filepath, maxDelaySec) => {
    const fp = path.join(DATA_DIR, filepath);
    if (!fs.existsSync(fp)) return { name, status: 'missing', delay: null, updated: null };
    try {
      const st = fs.statSync(fp);
      const now = Date.now();
      const delay = Math.round((now - st.mtimeMs) / 1000);
      const status = delay < maxDelaySec ? 'fresh' : delay < maxDelaySec * 3 ? 'stale' : 'dead';
      return { name, status, delay, updated: new Date(st.mtimeMs).toISOString() };
    } catch (e) { return { name, status: 'error', delay: null, updated: null }; }
  };
  freshness.push(checkFresh('金十快讯', 'news/jin10.json', 30));
  freshness.push(checkFresh('RSS新闻', 'news/latest.json', 30));
  freshness.push(checkFresh('鲸鱼转账', 'whale/transfers.json', 60));
  freshness.push(checkFresh('ETH大户', 'analysis/eth_whales.json', 30));
  freshness.push(checkFresh('市场快照', 'market_data/latest.json', 3600));
  freshness.push(checkFresh('数据质量', 'market_data/data_quality.json', 600));
  freshness.push(checkFresh('告警日志', 'market_data/alerts_log.json', 600));

  // 3. Archive stats (safe import)
  let archiveStats = {};
  try { archiveStats = require('./archive-manager').stats(); } catch (e) {}

  // 4. Actual data volumes (read file counts)
  const volumes = {};
  try { const d = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'news', 'jin10.json'), 'utf8')); volumes.jin10 = (d.items || []).length; } catch (e) {}
  try { const d = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'news', 'latest.json'), 'utf8')); volumes.rss = (d.items || []).length; } catch (e) {}
  try { const d = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'whale', 'transfers.json'), 'utf8')); volumes.whale = (d.transfers || []).length; } catch (e) {}
  try { const d = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'analysis', 'eth_whales.json'), 'utf8')); volumes.eth = (d.whales || []).length; } catch (e) {}

  // Archive volumes
  const archVolumes = {};
  for (const [type, info] of Object.entries(archiveStats)) {
    archVolumes[type] = info.total;
  }

  // SQLite database stats (safe import)
  let dbStats = {};
  try { dbStats = require('./data-store').dbStats(); } catch (e) {}

  // 5. Market snapshot
  let marketSnapshot = null;
  try {
    const mktFile = path.join(DATA_DIR, 'market_data', 'latest.json');
    if (fs.existsSync(mktFile)) {
      const raw = JSON.parse(fs.readFileSync(mktFile, 'utf8'));
      const st = fs.statSync(mktFile);
      marketSnapshot = {
        date: raw.date || raw.today,
        updated: st.mtime.toISOString(),
        btc: raw.btc ? { price: raw.btc.price, change24h: raw.btc.change24h, ma200: raw.btc.ma200 } : null,
        eth: raw.eth ? { price: raw.eth.price, change24h: raw.eth.change24h, ethbtc: raw.eth.ethBtc } : null,
        btcDominance: raw.coingecko ? raw.coingecko.btcDominance : null,
        totalMarketCap: raw.coingecko ? raw.coingecko.totalMarketCap : null,
        fundingAvg: raw.funding ? raw.funding.avgFunding : null,
        traditional: raw.traditional ? Object.keys(raw.traditional).reduce((o, k) => { o[k] = { price: raw.traditional[k].price, changePct: raw.traditional[k].changePct }; return o; }, {}) : null,
      };
    }
  } catch (e) {}

  return { procs, freshness, archive: archiveStats, volumes, archVolumes, dbStats, marketSnapshot, timestamp: Date.now() };
}

// ── Request handler (sync wrapper with outer try/catch) ───────
async function handleRequest(req, res) {
  try {
    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders());
      return res.end();
    }

    const url = new URL(req.url, `http://localhost:${PORT}`);
    const headers = { 'Content-Type': 'application/json', ...corsHeaders() };

    // ── / ── serve monitor dashboard (public-quant/index.html)
    // nginx rewrites /monitor/ → / on this port
    if (req.method === 'GET' && url.pathname === '/') {
      try {
        const htmlPath = path.join(__dirname, 'public-quant', 'index.html');
        const html = fs.readFileSync(htmlPath, 'utf-8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...corsHeaders() });
        res.end(html);
      } catch (err) {
        res.writeHead(404, headers);
        res.end(JSON.stringify({ error: 'monitor page not found' }));
      }
      return;
    }

    // ── /api/monitor ── system monitor JSON
    if (req.method === 'GET' && url.pathname === '/api/monitor') {
      try {
        const data = buildMonitorResponse();
        res.writeHead(200, headers);
        res.end(JSON.stringify(data, null, 2));
      } catch (err) {
        res.writeHead(500, headers);
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    // ── /api/agent/list ──
    if (req.method === 'GET' && url.pathname === '/api/agent/list') {
      try {
        const sessions = fetchSessionsList();
        const data = buildListResponse(sessions);
        res.writeHead(200, headers);
        res.end(JSON.stringify(data, null, 2));
      } catch (err) {
        res.writeHead(500, headers);
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    // ── /api/agent/tasks (Phase 2) ──
    if (req.method === 'GET' && url.pathname === '/api/agent/tasks') {
      try {
        const sessions = fetchSessionsList();
        const data = await buildTasksResponse(sessions);
        res.writeHead(200, headers);
        res.end(JSON.stringify(data, null, 2));
      } catch (err) {
        res.writeHead(500, headers);
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    // ── /api/agent/roi (Phase 3) ──
    if (req.method === 'GET' && url.pathname === '/api/agent/roi') {
      try {
        const sessions = fetchSessionsList();
        const data = await buildRoiResponse(sessions);
        res.writeHead(200, headers);
        res.end(JSON.stringify(data, null, 2));
      } catch (err) {
        res.writeHead(500, headers);
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    // ── /api/agent/overview (Phase 4) ──
    if (req.method === 'GET' && url.pathname === '/api/agent/overview') {
      try {
        const sessions = fetchSessionsList();
        const data = buildOverviewResponse(sessions);
        res.writeHead(200, headers);
        res.end(JSON.stringify(data, null, 2));
      } catch (err) {
        res.writeHead(500, headers);
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    // ── /api/agent/trends (Phase 5) ──
    if (req.method === 'GET' && url.pathname === '/api/agent/trends') {
      try {
        const days = Math.max(1, Math.min(365, parseInt(url.searchParams.get('days') || '7', 10)));
        const type = url.searchParams.get('type') || 'cost';

        // Prefer persisted snapshots (fast, no CLI); fall back to live aggregation
        let result = buildTrendsFromSnapshots(days, type);
        if (!result) {
          const sessions = fetchSessionsList();
          result = buildTrendsFromSessions(sessions, days, type);
        }

        result.updated_at = new Date().toISOString();
        res.writeHead(200, headers);
        res.end(JSON.stringify(result, null, 2));
      } catch (err) {
        res.writeHead(500, headers);
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    // ── /api/agent/alerts (Phase 6) ──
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
