/**
 * quant-server.js — Agent monitoring dashboard server
 * Phase 3: +ROI auto-scoring system
 *
 * Serves:
 *   GET /api/agent/list  — existing (Phase 1)
 *   GET /api/agent/tasks  — enriched with calls field (Phase 2)
 *   GET /api/agent/roi    — ROI scoring + ranking (Phase 3)
 *   GET /agent             — static dashboard HTML
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const readline = require('readline');

const PORT = process.env.PORT || 3002;
const AGENTS_DIR = '/root/.openclaw/agents';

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
    estimated_cost_usd: s.estimatedCostUsd ?? null,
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
    if (s.estimatedCostUsd) agentMap[key].total_cost_usd += s.estimatedCostUsd;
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
    if (s.estimatedCostUsd) agentMap[key].total_cost_usd += s.estimatedCostUsd;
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

// ── HTTP Server ────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    return res.end();
  }

  const url = new URL(req.url, `http://localhost:${PORT}`);
  const headers = { 'Content-Type': 'application/json', ...corsHeaders() };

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

  // ── 404 ──
  res.writeHead(404, headers);
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, () => {
  console.log(`[quant-server] listening on :${PORT}`);
  console.log(`[quant-server] endpoints:`);
  console.log(`  GET /api/agent/list`);
  console.log(`  GET /api/agent/tasks`);
  console.log(`  GET /api/agent/roi    (Phase 3)`);
  console.log(`  GET /agent`);
});
