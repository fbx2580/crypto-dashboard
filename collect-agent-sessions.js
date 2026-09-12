#!/usr/bin/env node
/**
 * collect-agent-sessions.js
 * ------------------------------------------------------------
 * Phase 0 · Agent 数据采集层
 *
 * 做什么：
 *   1. 通过 Gateway HTTP API (POST /tools/invoke) 调 sessions_list，
 *      拉取全部会话（含 estimatedCostUsd 字段）。
 *   2. 对每条 session 抽取统一字段，写一行 JSON 到
 *      /root/.openclaw/state/agent-sessions.jsonl（追加型，不覆盖）。
 *   3. 用 `session_id + ended_at` 做去重键，避免同一条数据重复落盘。
 *   4. 不做历史回填——只采集"本次运行时刻"能看到的会话快照。
 *
 * 运行方式：
 *   node collect-agent-sessions.js
 *
 * 依赖：Node 内置模块 only（fs / path / http），不引入第三方包。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');

const STATE_DIR = '/root/.openclaw/state';
const OUT_FILE = path.join(STATE_DIR, 'agent-sessions.jsonl');
const CONFIG_FILE = '/root/.openclaw/openclaw.json';

// ─────────────────────────────────────────────────────────
// 0. 读取 Gateway 认证 token
// ─────────────────────────────────────────────────────────
function getGatewayToken() {
  try {
    const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    const token = config?.gateway?.auth?.token;
    if (!token) throw new Error('gateway.auth.token 未配置');
    return token;
  } catch (e) {
    throw new Error(`读取网关 token 失败: ${e.message}`);
  }
}

// ─────────────────────────────────────────────────────────
// 0b. 解析 /tools/invoke 的归属 agent（多 Agent 归属修复）
//     agents.ownership = "explicit" 且配置了多个 agent 时，请求体若不带
//     agentId/sessionKey，Gateway 会落到默认 key "main" 并因"无归属"拒绝
//     （session key "main" has no explicit owner）。这里显式带一个已配置
//     agent 作为请求归属方；返回 null 表示沿用 Gateway 默认归属（单 Agent）。
// ─────────────────────────────────────────────────────────
function getOwnerAgentId() {
  try {
    const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    const ids = Object.keys(config?.agents?.entries || {});
    if (ids.length <= 1) return null;
    const preferred = config?.agents?.defaults?.systemAgent?.agentId;
    return preferred && ids.includes(preferred) ? preferred : ids[0];
  } catch (e) {
    return null;
  }
}

// ─────────────────────────────────────────────────────────
// 1. 通过 HTTP API 拉取全部会话
// ─────────────────────────────────────────────────────────
function fetchSessions() {
  const token = getGatewayToken();
  const ownerAgentId = getOwnerAgentId();
  const payload = {
    tool: 'sessions_list',
    args: { limit: 9999, includeLastMessage: false }
  };
  if (ownerAgentId) payload.agentId = ownerAgentId;
  const postData = JSON.stringify(payload);

  const options = {
    hostname: 'localhost',
    port: 8443,
    path: '/tools/invoke',
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(postData)
    },
    timeout: 30000
  };

  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          if (!parsed.ok) {
            reject(new Error(`Gateway 返回错误: ${parsed.error?.message || JSON.stringify(parsed)}`));
            return;
          }
          const sessions = parsed?.result?.details?.sessions;
          if (!Array.isArray(sessions)) {
            reject(new Error(`sessions_list 返回格式异常: ${body.slice(0, 200)}`));
            return;
          }
          resolve(sessions);
        } catch (e) {
          reject(new Error(`解析 sessions_list 响应失败: ${e.message} | body: ${body.slice(0, 200)}`));
        }
      });
      res.on('error', (e) => reject(new Error(`HTTP 连接错误: ${e.message}`)));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('HTTP 请求超时 (30s)')); });
    req.on('error', (e) => reject(new Error(`HTTP 请求失败: ${e.message}`)));
    req.write(postData);
    req.end();
  });
}

// ─────────────────────────────────────────────────────────
// 2. 从 transcript 里解析任务名 / 是否有产出 / 失败原因
//    （尽量轻量，读不到就返回 null，不让采集脚本因单条会话异常整体挂掉）
// ─────────────────────────────────────────────────────────
const OUTPUT_TOOL_NAMES = new Set(['write', 'exec', 'sh', 'bash', 'run_command']);

function readTranscriptSummary(transcriptPath) {
  const summary = { taskName: null, hasOutput: false, errorReason: null };
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return summary;

  let lines;
  try {
    lines = fs.readFileSync(transcriptPath, 'utf8').split('\n').filter(Boolean);
  } catch (e) {
    return summary;
  }

  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (e) {
      continue;
    }

    // 首条 user 消息 → 当作任务名（截断避免行过长）
    if (!summary.taskName && entry.role === 'user' && typeof entry.content === 'string') {
      summary.taskName = entry.content.slice(0, 120);
    }
    if (!summary.taskName && entry.role === 'user' && Array.isArray(entry.content)) {
      const textPart = entry.content.find((c) => c && c.type === 'text' && c.text);
      if (textPart) summary.taskName = textPart.text.slice(0, 120);
    }

    // 扫描 write / exec 类工具调用 → 判定"有产出"
    if (!summary.hasOutput && Array.isArray(entry.content)) {
      const toolCall = entry.content.find(
        (c) => c && c.type === 'toolCall' && OUTPUT_TOOL_NAMES.has((c.name || '').toLowerCase())
      );
      if (toolCall) summary.hasOutput = true;
    }

    // 记录最后一条包含 error 信息的内容，作为失败原因
    if (entry.error || entry.stopReason === 'error') {
      summary.errorReason = (entry.error && (entry.error.message || String(entry.error))) || 'error';
    }
  }

  return summary;
}

// ─────────────────────────────────────────────────────────
// 3. 加载已写入的去重键集合（session_id + ended_at）
// ─────────────────────────────────────────────────────────
function loadExistingKeys() {
  const keys = new Set();
  if (!fs.existsSync(OUT_FILE)) return keys;
  try {
    const lines = fs.readFileSync(OUT_FILE, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const row = JSON.parse(line);
        keys.add(`${row.session_id}|${row.ended_at}`);
      } catch (e) {
        // 忽略坏行
      }
    }
  } catch (e) {
    console.error('[collect-agent-sessions] 读取已有 jsonl 失败：', e.message);
  }
  return keys;
}

// ─────────────────────────────────────────────────────────
// 4. 主流程
// ─────────────────────────────────────────────────────────
async function main() {
  if (!fs.existsSync(STATE_DIR)) {
    fs.mkdirSync(STATE_DIR, { recursive: true });
  }

  const sessions = await fetchSessions();
  const existingKeys = loadExistingKeys();

  const rows = [];
  for (const s of sessions) {
    const sessionId = s.sessionId || null;
    const endedAt = s.endedAt != null ? s.endedAt : null;
    const dedupeKey = `${sessionId}|${endedAt}`;
    if (existingKeys.has(dedupeKey)) continue;

    const transcriptSummary = readTranscriptSummary(s.transcriptPath);

    const row = {
      session_id: sessionId,
      session_key: s.key || null,
      agent: s.agentId || null,
      model: s.model || null,
      total_tokens: s.totalTokens != null ? s.totalTokens : null,
      estimated_cost_usd: s.estimatedCostUsd != null ? s.estimatedCostUsd : null,
      status: s.status || (s.abortedLastRun ? 'aborted' : null),
      started_at: s.startedAt != null ? s.startedAt : null,
      ended_at: endedAt,
      runtime_ms: s.runtimeMs != null ? s.runtimeMs : null,
      task_name: transcriptSummary.taskName,
      has_output: transcriptSummary.hasOutput,
      error_reason: transcriptSummary.errorReason,
      parent_session_key: s.parentSessionKey || null,
      collected_at: Date.now(),
    };

    rows.push(row);
    existingKeys.add(dedupeKey);
  }

  if (rows.length === 0) {
    console.log('[collect-agent-sessions] 无新增会话，跳过写入。');
    return;
  }

  const lines = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.appendFileSync(OUT_FILE, lines, 'utf8');
  console.log(`[collect-agent-sessions] 写入 ${rows.length} 条新记录 → ${OUT_FILE}`);

  // 打印 cost 统计
  let totalCost = 0;
  let costRows = 0;
  for (const r of rows) {
    if (r.estimated_cost_usd != null) {
      totalCost += r.estimated_cost_usd;
      costRows++;
    }
  }
  console.log(`[collect-agent-sessions] 本轮采集 cost: \$${totalCost.toFixed(4)} (${costRows}/${rows.length} 条有 cost)`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error('[collect-agent-sessions] 采集失败：', e.message);
    process.exitCode = 1;
  });
}

module.exports = { fetchSessions, readTranscriptSummary, loadExistingKeys };
