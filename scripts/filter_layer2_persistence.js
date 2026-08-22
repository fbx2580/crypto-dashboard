#!/usr/bin/env node
// =====================================================================
// filter_layer2_persistence.js — 层2「量持续度筛选」（6 道门 AND）
//
// 定位：P2-B 层2。用 pool_daily 日线序列判「量是否持续真实」，
//       替代原「假流动性浅判断」。输入 = 层1 已收口 2973 候选（status='保留'）。
//
// 口径铁律（来自 22-层2量持续度筛选方案 §3，已冻结，不改阈值）：
//   - 锚点 now = max(date)（pool_daily 全局最大值，≈ 1787270400 = 2026-08-21）
//   - date 为 Unix 秒，窗口统一用「date > now - N*86400」严格大于
//   - 占比分母一律用「有记录天数」（防稀疏序列扭曲）
//   - 6 道门：G1 新鲜 / G2 量持续占比 / G3 交易持续占比 / G4 近期量水平 /
//              G5 非脉冲（集中度）/ G6 非衰减（趋势）
//   - 出口 AND：g1 AND (g2 OR g3) AND g4 AND g5 AND g6
//   - 稀疏守卫：days90<60 或 days30<20 → 转「数据待补」，占比类不参与判定
//   - 缺口① BSC PanV3 断更通道（§3.5）：last_seen>30d 且 bsc/pancakeswap-v3
//     （注：数据缺口修复已落地，272 池已由 Gecko 补齐近 181 天，此通道当前应为空）
//   - 缺口② ETH UniV4 负 TVL：层2 不用 tvl，不阻塞主流程
//
// 只读：pool_daily / pool_universe。只落输出文件，不写库、不改核心数据。
//
// 用法：node scripts/filter_layer2_persistence.js [--out-dir <dir>]
// =====================================================================
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_PATH = path.join(__dirname, '..', 'data', 'research.db');
const OUT_DIR = (() => {
  const i = process.argv.indexOf('--out-dir');
  return i >= 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : path.join(__dirname, '..', 'data');
})();

// ─── 冻结阈值（§3.1 / §3.3，起步校准值，不在此改动）───
const V = {
  FRESH_DAYS: 30,        // G1 数据新鲜 ≤30 天
  VOL_MIN: 1000,         // G2/G4 「有量」下限 $1000/天
  TX_MIN: 10,            // G3 「有交易」下限 10 笔/天
  PERSIST_RATIO: 0.70,   // G2/G3 持续性占比 ≥0.70
  RECENT_MIN: 1000,      // G4 近期日均 ≥$1000/天
  CONC_MAX: 0.50,        // G5 单日集中度 <0.50
  TREND_MIN: 0.30,       // G6 趋势比 ≥0.30
  MIN_DAYS90: 60,        // 稀疏守卫：90 天窗最少记录天数
  MIN_DAYS30: 20,        // 稀疏守卫：30 天窗最少记录天数
  YOUNG_DAYS: 90,        // G6 池龄守卫：池龄 <90 天跳过趋势判定
};
const DAY = 86400;

const db = new Database(DB_PATH, { readonly: true });

// 锚点 now = max(date)
const now = db.prepare('SELECT MAX(date) mx FROM pool_daily').get().mx;
if (now == null) { console.error('✗ pool_daily 为空'); process.exit(2); }

// ─── 每池聚合特征（直译方案 §3.2 per CTE）+ created_at（池龄，来自 pool_universe）───
const perSQL = `
WITH mx AS (SELECT ? AS now)
SELECT
  d.chain, d.protocol, d.canonical_address,
  u.created_at_timestamp,
  MAX(d.date) AS last_seen,
  SUM(CASE WHEN d.date > mx.now - ${90 * DAY} THEN 1 ELSE 0 END) AS days90,
  SUM(CASE WHEN d.date > mx.now - ${90 * DAY} AND d.volume_usd >= ${V.VOL_MIN} THEN 1 ELSE 0 END) AS v1k90,
  SUM(CASE WHEN d.date > mx.now - ${90 * DAY} AND d.tx_count >= ${V.TX_MIN} THEN 1 ELSE 0 END) AS tx10_90,
  SUM(CASE WHEN d.date > mx.now - ${90 * DAY} THEN d.volume_usd ELSE 0 END) AS vol90,
  MAX(CASE WHEN d.date > mx.now - ${90 * DAY} THEN d.volume_usd ELSE 0 END) AS maxday90,
  SUM(CASE WHEN d.date > mx.now - ${30 * DAY} THEN 1 ELSE 0 END) AS days30,
  SUM(CASE WHEN d.date > mx.now - ${30 * DAY} THEN d.volume_usd ELSE 0 END) AS vol30,
  SUM(CASE WHEN d.date > mx.now - ${90 * DAY} AND d.date <= mx.now - ${30 * DAY} THEN d.volume_usd ELSE 0 END) AS vol_prev60
FROM pool_daily d
CROSS JOIN mx
LEFT JOIN (
  SELECT chain, canonical_address, MAX(created_at_timestamp) AS created_at_timestamp
  FROM pool_universe WHERE status = '保留'
  GROUP BY chain, canonical_address
) u ON u.chain = d.chain AND u.canonical_address = d.canonical_address
GROUP BY d.chain, d.protocol, d.canonical_address
`;

const per = db.prepare(perSQL).all(now);

// ─── 逐池判定 ───
function classify(r) {
  const last_seen = r.last_seen || 0;
  const pool_age_days = (r.created_at_timestamp && r.created_at_timestamp > 0)
    ? (now - r.created_at_timestamp) / DAY
    : (last_seen > 0 ? (now - last_seen) / DAY : Infinity);

  const g1 = (now - last_seen) <= V.FRESH_DAYS * DAY;
  const g2 = r.days90 >= V.MIN_DAYS90 && (r.v1k90 * 1.0 / r.days90) >= V.PERSIST_RATIO;
  const g3 = r.days90 >= V.MIN_DAYS90 && (r.tx10_90 * 1.0 / r.days90) >= V.PERSIST_RATIO;
  const g4 = r.days30 >= V.MIN_DAYS30 && (r.vol30 * 1.0 / r.days30) >= V.RECENT_MIN;
  const g5 = r.vol90 > 0 && (r.maxday90 * 1.0 / r.vol90) < V.CONC_MAX;
  const g6 = pool_age_days < V.YOUNG_DAYS || r.vol_prev60 <= 0 || (r.vol30 * 1.0 / r.vol_prev60) >= V.TREND_MIN;

  const is_sparse = r.days90 < V.MIN_DAYS90 || r.days30 < V.MIN_DAYS30;
  const is_stale_pan = (now - last_seen > V.FRESH_DAYS * DAY) && r.chain === 'bsc' && r.protocol === 'pancakeswap-v3';

  const hard_ok = g1 && g4 && g5 && g6;
  const passed = g1 && (g2 || g3) && g4 && g5 && g6;

  let cls;
  if (is_stale_pan) cls = '数据待补(BSC PanV3断更)';
  else if (is_sparse) cls = '数据待补(稀疏)';
  else if (passed) cls = '通过';
  else if (hard_ok && !g2 && !g3) cls = '疑似假量(进层3复核)';
  else cls = '淘汰(僵尸/脉冲/衰减)';

  const fail_reasons = [];
  if (!g1) fail_reasons.push('G1新鲜');
  if (!g2) fail_reasons.push('G2量持续');
  if (!g3) fail_reasons.push('G3交易持续');
  if (!g4) fail_reasons.push('G4近期量');
  if (!g5) fail_reasons.push('G5非脉冲');
  if (!g6) fail_reasons.push('G6非衰减');

  return {
    chain: r.chain,
    protocol: r.protocol,
    address: r.canonical_address,
    created_at_timestamp: r.created_at_timestamp,
    last_seen,
    pool_age_days: Math.round(pool_age_days * 10) / 10,
    days90: r.days90,
    days30: r.days30,
    v1k90: r.v1k90,
    tx10_90: r.tx10_90,
    vol90: Math.round(r.vol90 * 100) / 100,
    vol30: Math.round(r.vol30 * 100) / 100,
    vol_prev60: Math.round(r.vol_prev60 * 100) / 100,
    maxday90: Math.round(r.maxday90 * 100) / 100,
    g1, g2, g3, g4, g5, g6,
    passed,
    classification: cls,
    fail_reasons: fail_reasons.join('|'),
  };
}

const rows = per.map(classify);

// ─── 无日线的 19 池（层1 保留但 pool_daily 无记录）单独列出 ───
const noDaily = db.prepare(`
  SELECT u.chain, u.protocol, u.canonical_address AS address
  FROM pool_universe u
  WHERE u.status = '保留'
    AND NOT EXISTS (
      SELECT 1 FROM pool_daily d
      WHERE d.chain = u.chain AND d.canonical_address = u.canonical_address
    )
  ORDER BY u.chain, u.protocol, u.canonical_address
`).all();
for (const n of noDaily) n.classification = '无日线(层1保留但未拉取)';

db.close();

// ─── 统计 ───
const cnt = { passed: 0, fake: 0, fail: 0, sparse: 0, stale_pan: 0 };
for (const r of rows) {
  if (r.classification === '通过') cnt.passed++;
  else if (r.classification.startsWith('疑似假量')) cnt.fake++;
  else if (r.classification.startsWith('数据待补(稀疏)')) cnt.sparse++;
  else if (r.classification.startsWith('数据待补(BSC')) cnt.stale_pan++;
  else cnt.fail++;
}

// 各道门通过数（非稀疏池上统计，才是有意义的门通过口径）
const nonSparse = rows.filter((r) => !r.classification.startsWith('数据待补'));
const gateCount = { G1: 0, G2: 0, G3: 0, G4: 0, G5: 0, G6: 0 };
for (const r of nonSparse) {
  if (r.g1) gateCount.G1++;
  if (r.g2) gateCount.G2++;
  if (r.g3) gateCount.G3++;
  if (r.g4) gateCount.G4++;
  if (r.g5) gateCount.G5++;
  if (r.g6) gateCount.G6++;
}
// G1 全局（含稀疏）新鲜数（对齐 §3.6「G1 数据新鲜」口径 = last_seen<=30d）
const g1Global = rows.filter((r) => r.g1).length;

// 通过池协议分布
const protoDist = {};
for (const r of rows) {
  if (r.classification !== '通过') continue;
  const k = `${r.chain}/${r.protocol}`;
  protoDist[k] = (protoDist[k] || 0) + 1;
}

// ─── 落文件 ───
fs.mkdirSync(OUT_DIR, { recursive: true });

// ① 全量审计 CSV（chain/protocol/address + 各门 pass/fail + 分类）
const auditPath = path.join(OUT_DIR, 'layer2_pool_audit.csv');
const esc = (v) => { if (v == null) return ''; const s = String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const auditHead = 'chain,protocol,address,pool_age_days,last_seen,days90,days30,v1k90,tx10_90,vol90,vol30,vol_prev60,maxday90,g1,g2,g3,g4,g5,g6,passed,classification,fail_reasons';
const auditLines = [auditHead];
for (const r of rows) {
  auditLines.push([
    esc(r.chain), esc(r.protocol), esc(r.address), r.pool_age_days, r.last_seen,
    r.days90, r.days30, r.v1k90, r.tx10_90, r.vol90, r.vol30, r.vol_prev60, r.maxday90,
    r.g1 ? 1 : 0, r.g2 ? 1 : 0, r.g3 ? 1 : 0, r.g4 ? 1 : 0, r.g5 ? 1 : 0, r.g6 ? 1 : 0,
    r.passed ? 1 : 0, esc(r.classification), esc(r.fail_reasons),
  ].join(','));
}
fs.writeFileSync(auditPath, auditLines.join('\n') + '\n');

// ② 通过池候选清单 CSV
const passRows = rows.filter((r) => r.classification === '通过');
const candPath = path.join(OUT_DIR, 'layer2_candidates.csv');
const candLines = ['chain,protocol,address,pool_age_days,days90,days30,vol90,vol30,vol_prev60,maxday90'];
for (const r of passRows) {
  candLines.push([esc(r.chain), esc(r.protocol), esc(r.address), r.pool_age_days, r.days90, r.days30, r.vol90, r.vol30, r.vol_prev60, r.maxday90].join(','));
}
fs.writeFileSync(candPath, candLines.join('\n') + '\n');

// ③ JSON 汇总
const summary = {
  now, now_iso: new Date(now * 1000).toISOString(),
  thresholds: V,
  layer2_input_candidates: 2973,
  pools_with_daily: rows.length,
  pools_no_daily: noDaily.length,
  counts: {
    passed: cnt.passed,
    fake_volume_tag: cnt.fake,
    sparse_pending: cnt.sparse,
    stale_bsc_panv3: cnt.stale_pan,
    hard_fail: cnt.fail,
  },
  gate_pass_counts_non_sparse: gateCount,
  g1_fresh_global: g1Global,
  protocol_distribution_pass: protoDist,
};
const summaryPath = path.join(OUT_DIR, 'layer2_summary.json');
fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2));

// ─── 控制台报告 ───
console.log('='.repeat(72));
console.log(`层2 量持续度筛选 — now=${now} (${new Date(now * 1000).toISOString()})`);
console.log(`阈值: 新鲜≤${V.FRESH_DAYS}d | 有量≥$${V.VOL_MIN} | 有交易≥${V.TX_MIN}笔 | 持续性≥${V.PERSIST_RATIO} | 近期日均≥$${V.RECENT_MIN} | 集中度<${V.CONC_MAX} | 趋势≥${V.TREND_MIN}`);
console.log('='.repeat(72));
console.log(`层2 输入(层1保留): 2973 | 有日线: ${rows.length} | 无日线: ${noDaily.length}`);
console.log('');
console.log('## 出口分类');
console.log(`  通过(进层3):            ${cnt.passed}`);
console.log(`  疑似假量(层3复核):      ${cnt.fake}`);
console.log(`  数据待补(稀疏):         ${cnt.sparse}`);
console.log(`  数据待补(BSC PanV3断更): ${cnt.stale_pan}`);
console.log(`  淘汰(僵尸/脉冲/衰减):   ${cnt.fail}`);
console.log('');
console.log('## 各道门通过数（非稀疏池口径）');
console.log(`  G1 数据新鲜:   ${gateCount.G1}   (全局含稀疏 last_seen≤30d = ${g1Global})`);
console.log(`  G2 量持续占比: ${gateCount.G2}`);
console.log(`  G3 交易持续占比: ${gateCount.G3}`);
console.log(`  G4 近期量水平: ${gateCount.G4}`);
console.log(`  G5 非脉冲:     ${gateCount.G5}`);
console.log(`  G6 非衰减:     ${gateCount.G6}`);
console.log('');
console.log('## 通过池协议分布（对照 §3.6 预期）');
const exp = { 'eth/uniswap-v3': 186, 'eth/uniswap-v4': 132, 'bsc/uniswap-v3': 71, 'bsc/uniswap-v4': 13, 'eth/pancakeswap-v3': 8, 'bsc/pancakeswap-v3': 0 };
const keys = new Set([...Object.keys(protoDist), ...Object.keys(exp)]);
for (const k of [...keys].sort()) {
  const got = protoDist[k] || 0, want = exp[k] != null ? exp[k] : '(未预期)';
  console.log(`  ${k}: 实际=${got} | 预期≈${want}${exp[k] != null ? (got === exp[k] ? ' ✅' : ' ⚠️') : ''}`);
}
console.log('');
console.log('## 输出文件');
console.log(`  ${auditPath}`);
console.log(`  ${candPath}`);
console.log(`  ${summaryPath}`);
console.log('');
console.log(`完成。`);
