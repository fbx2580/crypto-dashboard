#!/usr/bin/env node
// =====================================================================
// stats_layer1_distribution.js — 层1 结构过滤 · 第一步「真实分布统计」（只读，不标记）
//
// 定位：P2-B 层1 第一刀「结构过滤」的前置分布统计。纯只读，不改任何行。
// 产出：tvl_usd / volume_usd / tx_count 分位数、双稳定币占比、池龄分布、
//       chain×protocol 分组分布。
// =====================================================================
const Database = require('better-sqlite3');
const path = require('path');

const DB_PATH = path.join(__dirname, '..', 'data', 'research.db');
const db = new Database(DB_PATH, { readonly: true });

// ─── 稳定币白名单（地址小写，逐链） ───
const STABLE = {
  bsc: new Set([
    '0x55d398326f99059ff775485246999027b3197955', // USDT
    '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', // USDC
    '0xe9e7cea3dedca5984780bafc599bd69add087d56', // BUSD
    '0xc5f0f7b66764f6ec8c8dff7ba683102295e16409', // FDUSD
    '0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3', // DAI
    '0x14016e85a25aeb13065688cafb43044c2ef86784', // TUSD
  ]),
  eth: new Set([
    '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC
    '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
  ]),
};

const NOW = Math.floor(Date.now() / 1000);

function pct(arr, p) {
  if (!arr.length) return null;
  const a = arr.slice().sort((x, y) => x - y);
  const idx = (a.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return a[lo];
  return a[lo] + (a[hi] - a[lo]) * (idx - lo);
}

function fmt(v) {
  if (v == null) return 'NULL';
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return String(v);
    if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(2) + 'M';
    if (Math.abs(v) >= 1e3) return (v / 1e3).toFixed(2) + 'K';
    return v.toFixed(2);
  }
  return String(v);
}

const lines = [];
const log = (s) => { lines.push(s); console.log(s); };

// ─── 总量 ───
const total = db.prepare('SELECT COUNT(*) c FROM pool_universe').get().c;
log(`# 层1 分布统计（只读） — 生成时刻 epoch=${NOW} (${new Date(NOW*1000).toISOString()})`);
log(`总池数: ${total}`);
log('');

// ─── 数值列分位数 ───
for (const col of ['tvl_usd', 'volume_usd', 'fees_usd', 'tx_count']) {
  const rows = db.prepare(`SELECT ${col} AS v FROM pool_universe`).all().map(r => r.v);
  const valid = rows.filter(v => v != null);
  const nullCnt = rows.length - valid.length;
  const finite = valid.filter(v => Number.isFinite(v));
  const neg = finite.filter(v => v < 0).length;
  const zero = finite.filter(v => v === 0).length;
  log(`## ${col}  (N=${rows.length}, null=${nullCnt}, 有效=${finite.length}, 负值=${neg}, 零值=${zero})`);
  let mn = finite.length ? finite[0] : null; let mx = finite.length ? finite[0] : null;
  for (let i=1;i<finite.length;i++){ if(finite[i]<mn) mn=finite[i]; if(finite[i]>mx) mx=finite[i]; }
  log(`  min=${fmt(mn)}  max=${fmt(mx)}`);
  const ps = [0.10, 0.25, 0.50, 0.75, 0.90, 0.95, 0.99];
  log('  ' + ps.map(p => `P${Math.round(p*100)}=${fmt(pct(finite, p))}`).join('  '));
  // 阈值命中统计（用于层1 规则）
  if (col === 'tvl_usd') {
    log(`  → tvl_usd < 50000 命中: ${finite.filter(v => v < 50000).length}`);
  }
  if (col === 'volume_usd') {
    log(`  → volume_usd < 1000 命中: ${finite.filter(v => v < 1000).length}`);
  }
  log('');
}

// ─── 双稳定币占比（按任务白名单，逐链，lower 比对） ───
let dualStable = 0;
let perChain = {};
for (const r of db.prepare(`SELECT chain, token0, token1 FROM pool_universe`).all()) {
  const whitelist = STABLE[r.chain];
  if (!whitelist) continue;
  const t0 = (r.token0 || '').toLowerCase();
  const t1 = (r.token1 || '').toLowerCase();
  const isDual = whitelist.has(t0) && whitelist.has(t1);
  if (isDual) {
    dualStable++;
    perChain[r.chain] = (perChain[r.chain] || 0) + 1;
  }
}
log(`## 双稳定币（token0 且 token1 都在白名单，逐链 lower 比对）`);
log(`  总计: ${dualStable} (${(dualStable/total*100).toFixed(2)}%)`);
for (const [c, n] of Object.entries(perChain)) log(`  ${c}: ${n}`);
log('');

// ─── 池龄分布 ───
const ageRows = db.prepare(`SELECT created_at_timestamp AS ts FROM pool_universe`).all();
let ageNull = 0, ageZero = 0, lt7 = 0, d7_30 = 0, d30plus = 0;
const ageDaysAll = [];
for (const r of ageRows) {
  const ts = r.ts;
  if (ts == null) { ageNull++; continue; }
  if (ts === 0) { ageZero++; continue; }
  const days = (NOW - ts) / 86400;
  ageDaysAll.push(days);
  if (days < 7) lt7++;
  else if (days < 30) d7_30++;
  else d30plus++;
}
log(`## 池龄（(now-created_at_timestamp)/86400）`);
log(`  created_at 为 null: ${ageNull} | 为 0: ${ageZero}`);
log(`  <7天: ${lt7} | 7-30天: ${d7_30} | >=30天: ${d30plus}`);
if (ageDaysAll.length) {
  ageDaysAll.sort((a,b)=>a-b);
  log(`  池龄天数 min=${ageDaysAll[0].toFixed(1)} P50=${pct(ageDaysAll,0.5).toFixed(1)} P95=${pct(ageDaysAll,0.95).toFixed(1)} max=${ageDaysAll[ageDaysAll.length-1].toFixed(1)}`);
}
log('');

// ─── chain×protocol 分组 ───
log(`## chain × protocol 分组分布`);
log(`  chain | protocol | 池数 | tvl P50 | tvl<50k | vol P50 | vol<1k | 双稳定币 | 池龄<7d`);
const groups = db.prepare(`
  SELECT chain, protocol,
    COUNT(*) AS cnt,
    SUM(CASE WHEN tvl_usd < 50000 THEN 1 ELSE 0 END) AS tvl_dust,
    SUM(CASE WHEN volume_usd < 1000 THEN 1 ELSE 0 END) AS vol_zero
  FROM pool_universe GROUP BY chain, protocol ORDER BY chain, protocol
`).all();

for (const g of groups) {
  const tvl = db.prepare(`SELECT tvl_usd v FROM pool_universe WHERE chain=? AND protocol=?`).all(g.chain, g.protocol).map(r=>r.v).filter(v=>Number.isFinite(v));
  const vol = db.prepare(`SELECT volume_usd v FROM pool_universe WHERE chain=? AND protocol=?`).all(g.chain, g.protocol).map(r=>r.v).filter(v=>Number.isFinite(v));
  const dual = db.prepare(`SELECT token0, token1 FROM pool_universe WHERE chain=? AND protocol=?`).all(g.chain, g.protocol)
    .filter(r => { const w=STABLE[g.chain]; if(!w) return false; return w.has((r.token0||'').toLowerCase()) && w.has((r.token1||'').toLowerCase()); }).length;
  const young = db.prepare(`SELECT created_at_timestamp ts FROM pool_universe WHERE chain=? AND protocol=?`).all(g.chain, g.protocol)
    .filter(r => r.ts != null && r.ts !== 0 && (NOW - r.ts)/86400 < 7).length;
  log(`  ${g.chain} | ${g.protocol} | ${g.cnt} | ${fmt(pct(tvl,0.5))} | ${g.tvl_dust} | ${fmt(pct(vol,0.5))} | ${g.vol_zero} | ${dual} | ${young}`);
}
log('');

// ─── 与现行 status/drop_reason 对照（写入前现状） ───
log(`## 标记前现状（status/drop_reason，将被备份覆盖）`);
for (const r of db.prepare(`SELECT status, drop_reason, COUNT(*) c FROM pool_universe GROUP BY status, drop_reason ORDER BY c DESC`).all()) {
  log(`  status=${r.status || '(空)'} | drop_reason=${r.drop_reason || '(空)'} | ${r.c}`);
}

db.close();

// 写报告文件
const fs = require('fs');
const out = path.join(__dirname, '..', 'data', 'stats_layer1_distribution.md');
fs.writeFileSync(out, lines.join('\n') + '\n');
console.log(`\n报告已写入: ${out}`);
