#!/usr/bin/env node
/**
 * Quant Data Center — 精简版
 * 只保留数据中心相关的 API
 */
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const app = express();

app.use(cors());
app.use(express.static(path.join(__dirname, 'public-quant')));
app.use(express.json());

const DATA_DIR = path.join(__dirname, 'public', 'data');
const CACHE_DIR = path.join(DATA_DIR, 'klines_cache');
const MKT_DIR = path.join(DATA_DIR, 'market_data');
const AGENT_SESSIONS_FILE = '/root/.openclaw/state/agent-sessions.jsonl';

function avg(arr) { return arr.length ? arr.reduce((s,v)=>s+v,0)/arr.length : 0; }

// ═══ 数据源状态 ═══
app.get('/api/status', (req, res) => {
  const checks = [
    { name: 'Binance FAPI', ok: fs.existsSync(path.join(CACHE_DIR, 'BTC.json')) },
    { name: 'K线缓存', ok: fs.existsSync(CACHE_DIR) && fs.readdirSync(CACHE_DIR).filter(f=>f.endsWith('.json')).length > 200 },
    { name: '新闻 RSS', ok: fs.existsSync(path.join(DATA_DIR, 'news', 'latest.json')) },
    { name: '市场快照', ok: fs.existsSync(path.join(MKT_DIR, 'latest.json')) },
    { name: '金十快讯', ok: fs.existsSync(path.join(DATA_DIR, 'news', 'jin10.json')) },
  ];
  res.json({ checks });
});

// ═══ 数据中心 ═══
app.get('/api/datacenter', (req, res) => {
  const stats = { sources: [], coverage: {}, storage: {}, fields: {} };

  stats.sources = [
    { name: 'Binance FAPI', ok: true, lastSync: '1秒(实时)', volume: '528合约+K线' },
    { name: 'CoinGecko', ok: fs.existsSync(path.join(MKT_DIR, 'latest.json')), lastSync: '1秒(实时)', volume: 'BTC.D/总市值' },
    { name: 'K线缓存', ok: fs.existsSync(CACHE_DIR), lastSync: '1秒(实时)', volume: (fs.existsSync(CACHE_DIR)?fs.readdirSync(CACHE_DIR).filter(f=>f.endsWith('.json')).length:0)+' 币' },
    { name: '新闻 RSS', ok: fs.existsSync(path.join(DATA_DIR, 'news', 'latest.json')), lastSync: '1秒(实时)', volume: 'RSS聚合' },
    { name: '金十快讯', ok: fs.existsSync(path.join(DATA_DIR, 'news', 'jin10.json')), lastSync: '1秒(实时)', volume: '497条' },
    { name: '鲸鱼监控', ok: fs.existsSync(path.join(DATA_DIR, 'whale', 'transfers.json')), lastSync: '1秒(实时)', volume: 'ETH链' },
    { name: 'ETH追踪', ok: fs.existsSync(path.join(DATA_DIR, 'analysis', 'eth_whales.json')), lastSync: '1秒(实时)', volume: 'ETH大户' },
  ];

  const cacheFiles = fs.existsSync(CACHE_DIR) ? fs.readdirSync(CACHE_DIR).filter(f=>f.endsWith('.json')) : [];
  stats.coverage = {
    kline: { cached: cacheFiles.length, target: 528, pct: (cacheFiles.length/528*100).toFixed(0)+'%', missing: 528 - cacheFiles.length },
    periods: ['1d'],
  };

  const dirs = ['klines_cache','market_data','news','alerts','whale','wallets','binance','analysis','bd'];
  stats.storage = dirs.map(d => {
    const p = path.join(DATA_DIR, d);
    if(!fs.existsSync(p)) return { dir: d, files: 0, size: '0MB', updated: '—' };
    try {
      const files = fs.readdirSync(p,{recursive:true}).filter(f=>fs.statSync(path.join(p,f)).isFile());
      const size = files.reduce((s,f)=>s+(fs.statSync(path.join(p,f)).size||0),0);
      const newest = files.length ? files.reduce((a,f)=>Math.max(a,fs.statSync(path.join(p,f)).mtimeMs),0) : 0;
      return { dir: d, files: files.length, size: (size/1024/1024).toFixed(1)+'MB', updated: newest ? new Date(newest).toISOString().slice(0,16) : '—' };
    } catch(e) { return { dir: d, files: 0, size: '0MB', updated: '—' }; }
  });

  stats.fields = {
    btc: ['price','change24h','ma200','volatility','ret7d','ret30d','athDistance','source','updatedAt'],
    coin: ['symbol','price','change24h','volume24h','fundingRate'],
    news: ['time','title','source'],
    alerts: ['symbol','change','level','time'],
    whale: ['chain','value','hash','ts','from','to'],
  };

  res.json(stats);
});

// ═══ 数据质量 ═══
app.get('/api/data-quality', (req, res) => {
  try {
    const f = path.join(MKT_DIR, 'data_quality.json');
    if (!fs.existsSync(f)) return res.json({ overall_score: 0, status: 'no_data', checks: {} });
    const q = JSON.parse(fs.readFileSync(f, 'utf8'));
    // 追加告警记录
    try {
      const af = path.join(MKT_DIR, 'alerts_log.json');
      if (fs.existsSync(af)) q.alerts = JSON.parse(fs.readFileSync(af, 'utf8')).alerts || [];
    } catch(e) {}
    res.json(q);
  } catch(e) { res.json({ error: e.message }); }
});

// ═══ [Phase 0 新增] Agent 数据采集层 · 辅助函数 ═══
// 读取 agent-sessions.jsonl 全量记录（文件不存在时返回空数组，不抛错）
function readAgentSessions() {
  if (!fs.existsSync(AGENT_SESSIONS_FILE)) return [];
  try {
    const lines = fs.readFileSync(AGENT_SESSIONS_FILE, 'utf8').split('\n').filter(Boolean);
    const rows = [];
    for (const line of lines) {
      try { rows.push(JSON.parse(line)); } catch(e) { /* 忽略坏行 */ }
    }
    return rows;
  } catch(e) { return []; }
}

// ═══ [Phase 2 新增] 统计 session JSONL 中的 toolCall 次数 ═══
// 从 /root/.openclaw/agents/{agent}/sessions/{session_id}.jsonl 读取
// 统计 message.role === "toolResult" 的行数
// 保护：文件不存在返回 0，超时 3s 自动跳过
function countCalls(agent, sessionId) {
  return new Promise((resolve) => {
    if (!agent || !sessionId) return resolve(0);
    const filepath = path.join('/root/.openclaw/agents', agent, 'sessions', sessionId + '.jsonl');
    if (!fs.existsSync(filepath)) return resolve(0);

    let count = 0;
    let resolved = false;
    const done = (n) => { if (!resolved) { resolved = true; resolve(n); } };

    try {
      const stream = fs.createReadStream(filepath, { encoding: 'utf-8' });
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

      const timer = setTimeout(() => {
        rl.close();
        stream.destroy();
        done(count);
      }, 3000);

      rl.on('line', (line) => {
        if (resolved) return;
        try {
          const obj = JSON.parse(line);
          if (obj.type === 'message' && obj.message && obj.message.role === 'toolResult') {
            count++;
          }
        } catch (_) { /* 跳过格式异常的行 */ }
      });

      rl.on('close', () => { clearTimeout(timer); done(count); });
      rl.on('error', () => { clearTimeout(timer); done(count); });
    } catch (_) { done(0); }
  });
}

// ═══ [Phase 0 新增] Agent 总览 ═══
app.get('/api/agent/overview', (req, res) => {
  try {
    const rows = readAgentSessions();
    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);

    const todayRows = rows.filter(r => {
      const ts = r.started_at || r.ended_at || r.collected_at;
      if (!ts) return false;
      return new Date(ts).toISOString().slice(0, 10) === todayStr;
    });

    const totalCount = todayRows.length;
    const totalCostUsd = todayRows.reduce((s, r) => s + (Number(r.estimated_cost_usd) || 0), 0);
    const runningCount = todayRows.filter(r => r.status === 'running').length;
    const errorCount = todayRows.filter(r => r.status === 'failed' || r.status === 'error' || r.error_reason).length;

    res.json({
      date: todayStr,
      total_count: totalCount,
      total_cost_usd: Number(totalCostUsd.toFixed(6)),
      running_count: runningCount,
      error_count: errorCount,
      source_rows: rows.length,
      updated_at: Date.now(),
    });
  } catch(e) { res.json({ error: e.message }); }
});

// ═══ [Phase 0 新增] Agent 列表（最新50条 + 按 agent 分组聚合） ═══
app.get('/api/agent/list', (req, res) => {
  try {
    const rows = readAgentSessions();

    // 最新 50 条（按 started_at/ended_at 倒序）
    const sorted = [...rows].sort((a, b) => {
      const ta = a.ended_at || a.started_at || a.collected_at || 0;
      const tb = b.ended_at || b.started_at || b.collected_at || 0;
      return tb - ta;
    });
    const latest50 = sorted.slice(0, 50);

    // 按 agent 分组聚合
    const groupMap = {};
    for (const r of rows) {
      const key = r.agent || 'unknown';
      if (!groupMap[key]) {
        groupMap[key] = { agent: key, count: 0, total_cost_usd: 0, error_count: 0 };
      }
      groupMap[key].count += 1;
      groupMap[key].total_cost_usd += Number(r.estimated_cost_usd) || 0;
      if (r.status === 'failed' || r.status === 'error' || r.error_reason) groupMap[key].error_count += 1;
    }
    const groups = Object.values(groupMap).map(g => ({
      ...g,
      total_cost_usd: Number(g.total_cost_usd.toFixed(6)),
    }));

    res.json({ latest: latest50, groups, updated_at: Date.now() });
  } catch(e) { res.json({ error: e.message }); }
});

// ═══ [Phase 2 新增] Agent Tasks — enriched with calls 字段 ═══
app.get('/api/agent/tasks', async (req, res) => {
  try {
    const rows = readAgentSessions();

    // 最新 50 条
    const sorted = [...rows].sort((a, b) => {
      const ta = a.ended_at || a.started_at || a.collected_at || 0;
      const tb = b.ended_at || b.started_at || b.collected_at || 0;
      return tb - ta;
    });
    const latest50 = sorted.slice(0, 50);

    // 并发读取每个 session 的 JSONL 统计 calls（带保护）
    const enriched = await Promise.all(
      latest50.map(async (r) => {
        const calls = await countCalls(r.agent, r.session_id);
        return {
          session_id: r.session_id || null,
          session_key: r.session_key || null,
          agent: r.agent || null,
          model: r.model || null,
          total_tokens: r.total_tokens ?? null,
          estimated_cost_usd: r.estimated_cost_usd ?? null,
          status: r.status || null,
          started_at: r.started_at || null,
          ended_at: r.ended_at || null,
          runtime_ms: r.runtime_ms ?? null,
          calls,                                     // ← Phase 2 新增
          task_name: r.task_name || null,
          has_output: r.has_output || false,
          error_reason: r.error_reason || null,
          parent_session_key: r.parent_session_key || null,
          collected_at: r.collected_at || null,
        };
      })
    );

    // 按 agent 分组聚合（含 calls 合计）
    const groupMap = {};
    for (const r of rows) {
      const key = r.agent || 'unknown';
      if (!groupMap[key]) {
        groupMap[key] = { agent: key, count: 0, total_cost_usd: 0, error_count: 0, total_calls: 0 };
      }
      groupMap[key].count += 1;
      groupMap[key].total_cost_usd += Number(r.estimated_cost_usd) || 0;
      if (r.status === 'failed' || r.status === 'error' || r.error_reason) groupMap[key].error_count += 1;
    }
    // 补 calls 合计
    for (const item of enriched) {
      const key = item.agent || 'unknown';
      if (groupMap[key]) groupMap[key].total_calls += (item.calls || 0);
    }
    const groups = Object.values(groupMap).map(g => ({
      ...g,
      total_cost_usd: Number(g.total_cost_usd.toFixed(6)),
    }));

    res.json({ latest: enriched, groups, updated_at: Date.now() });
  } catch(e) { res.json({ error: e.message }); }
});

// ═══ [Phase 0 新增] Agent 监控独立页面 ═══
app.get('/agent', (req, res) => {
  const file = path.join(__dirname, 'agent.html');
  try {
    const html = fs.readFileSync(file, 'utf8');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch(e) {
    res.status(500).json({error: e.message, file});
  }
});

app.listen(3002, '0.0.0.0', () => {
  console.log('🗄 Data Center — Port 3002');
});

// ═══ 实时监控 ═══
app.get('/api/monitor', (req, res) => {
  const { execSync } = require('child_process');

  // 1. 进程检查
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
        } catch(e) {}
      }
    } catch(e) {}
  }

  // 2. 数据新鲜度（每个数据文件的上次更新时间和延迟）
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
    } catch(e) { return { name, status: 'error', delay: null, updated: null }; }
  };
  freshness.push(checkFresh('金十快讯', 'news/jin10.json', 30));
  freshness.push(checkFresh('RSS新闻', 'news/latest.json', 30));
  freshness.push(checkFresh('鲸鱼转账', 'whale/transfers.json', 60));
  freshness.push(checkFresh('ETH大户', 'analysis/eth_whales.json', 30));
  freshness.push(checkFresh('市场快照', 'market_data/latest.json', 3600));
  freshness.push(checkFresh('数据质量', 'market_data/data_quality.json', 600));
  freshness.push(checkFresh('告警日志', 'market_data/alerts_log.json', 600));

  // 3. 归档统计
  let archiveStats = {};
  try { archiveStats = require('./archive-manager').stats(); } catch(e) {}

  // 4. 实际数据量（读文件计数）
  const volumes = {};
  try { const d=JSON.parse(fs.readFileSync(path.join(DATA_DIR,'news','jin10.json'),'utf8')); volumes.jin10=(d.items||[]).length; } catch(e) {}
  try { const d=JSON.parse(fs.readFileSync(path.join(DATA_DIR,'news','latest.json'),'utf8')); volumes.rss=(d.items||[]).length; } catch(e) {}
  try { const d=JSON.parse(fs.readFileSync(path.join(DATA_DIR,'whale','transfers.json'),'utf8')); volumes.whale=(d.transfers||[]).length; } catch(e) {}
  try { const d=JSON.parse(fs.readFileSync(path.join(DATA_DIR,'analysis','eth_whales.json'),'utf8')); volumes.eth=(d.whales||[]).length; } catch(e) {}

  // P2: 归档存量
  const archVolumes = {};
  for (const [type, info] of Object.entries(archiveStats)) {
    archVolumes[type] = info.total;
  }
  // P0: SQLite数据库统计
  let dbStats = {};
  try { dbStats = require('./data-store').dbStats(); } catch(e) {}

  // 5. 市场快照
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
        btcDominance: raw.coingecko?.btcDominance,
        totalMarketCap: raw.coingecko?.totalMarketCap,
        fundingAvg: raw.funding?.avgFunding,
        traditional: raw.traditional ? Object.keys(raw.traditional).reduce((o,k) => { o[k]={price:raw.traditional[k].price,changePct:raw.traditional[k].changePct}; return o; },{}) : null
      };
    }
  } catch(e) {}

  res.json({ procs, freshness, archive: archiveStats, volumes, archVolumes, dbStats, marketSnapshot, timestamp: Date.now() });
});
