#!/usr/bin/env node
// split_layer2_watchlist.js — 层2 落地：主候选 + bsc-pan 观察名单，回写 pool_universe
// 只动层2 通过的池，不碰其他。可重入（幂等：先校验数量再写库）。
//
// ── C5 修复记录（2026-09-12，developer / 变更单 影子策略-清名单全链同步变更单-2026-09-12）──
// 原脚本写死断言 560 / 417 / 143；主清单清洗后（560→458）会导致脚本必然中断、全链不可重跑。
// 现改为：
//   1) 动态校验：以主清单「实际读入行数」为基准，只做自洽性硬校验（watch+final===total、
//      行结构合法、主键不重复），不再与任何写死常量比较。
//   2) 区间软校验：数量落在经验区间外 → ⚠ 告警（软，不中断）；加 --strict-ranges 可升级为硬失败。
//   3) 可选期望值交叉校验：--expect-total/--expect-watch/--expect-final（不传则不校验）。
//   4) 新增 --dry-run（不写文件、不写库）与 --skip-db（只写文件、不写库）。
//   5) 新增「冻结守卫」：写库前若池表处于 freeze 态则拒绝写并 exit 3（与 pull_* 系列守卫一致）。
// 铁律：本脚本不新增/删除业务行；仅在 stage / drop_reason 上打标。
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DATA = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA, 'research.db');
const CAND = path.join(DATA, 'layer2_candidates.csv');

const FINAL = path.join(DATA, 'layer2_candidates_final.csv');
const WATCH = path.join(DATA, 'layer2_watchlist_txcount.csv');
const REASON = 'G3待补tx_count';

// ─── 运行开关 ───
const ARGV = process.argv.slice(2);
const DRY_RUN = ARGV.includes('--dry-run');
const SKIP_DB = DRY_RUN || ARGV.includes('--skip-db');
const STRICT_RANGES = ARGV.includes('--strict-ranges');
const argNum = (name) => {
  const i = ARGV.indexOf(name);
  if (i >= 0 && ARGV[i + 1] != null) {
    const n = Number(ARGV[i + 1]);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};
const EXPECT = { total: argNum('--expect-total'), watch: argNum('--expect-watch'), final: argNum('--expect-final') };

// 经验区间（软校验用；数量级异常即告警，防手滑）
const RANGE = { total: [300, 700], watch: [0, 150], final: [200, 600] };

// ─── 读候选清单 ───
const lines = fs.readFileSync(CAND, 'utf8').split('\n').filter((l) => l.trim() !== '');
const header = lines[0];
const cols = header.split(',');

let badRows = 0;
const dataRows = lines.slice(1).map((l, i) => {
  // 列内无逗号（协议/地址均无逗号），直接 split 即可；仍做保守处理
  const v = l.split(',');
  if (v.length < 3 || !v[0] || !v[2]) {
    badRows++;
    console.error(`✗ 第 ${i + 2} 行结构异常（字段数=${v.length}）: ${l.slice(0, 80)}`);
  }
  return { chain: v[0], protocol: v[1], address: v[2], raw: v };
});

const isBscPan = (r) => r.chain === 'bsc' && r.protocol === 'pancakeswap-v3';
const watch = dataRows.filter(isBscPan);
const final = dataRows.filter((r) => !isBscPan(r));

console.log(`读入候选总数: ${dataRows.length}`);
console.log(`bsc/pancakeswap-v3 观察名单: ${watch.length}`);
console.log(`其余主候选: ${final.length}`);
console.log(`合计: ${watch.length + final.length}`);

// ─── 校验 A｜结构性硬校验（与写死常量无关）───
if (badRows > 0) { console.error(`✗ 存在 ${badRows} 行结构异常，拒绝继续（防脏数据落盘）`); process.exit(4); }
if (watch.length + final.length !== dataRows.length) { console.error('✗ 分类不自洽：watch + final != total'); process.exit(2); }
if (dataRows.length === 0) { console.error('✗ 主清单为空'); process.exit(2); }

// 主键（chain+address）不重复
const seen = new Set();
let dup = 0;
for (const r of dataRows) {
  const k = `${r.chain}|${r.address}`;
  if (seen.has(k)) { dup++; console.error(`✗ 主键重复: ${k}`); }
  seen.add(k);
}
if (dup > 0) { console.error(`✗ 主键重复 ${dup} 条，拒绝继续`); process.exit(2); }

// ─── 校验 B｜可选期望值交叉校验（显式传入才生效）───
for (const [k, exp] of Object.entries(EXPECT)) {
  if (exp == null) continue;
  const got = k === 'total' ? dataRows.length : k === 'watch' ? watch.length : final.length;
  if (got !== exp) { console.error(`✗ --expect-${k}=${exp} 与实际 ${got} 不符`); process.exit(2); }
  console.log(`✓ --expect-${k}=${exp} 与实际一致`);
}

// ─── 校验 C｜区间软校验（默认告警；--strict-ranges 升级为硬失败）───
let softWarn = false;
const checkRange = (label, val, [lo, hi]) => {
  if (val < lo || val > hi) {
    softWarn = true;
    console.warn(`⚠ [软校验] ${label}=${val} 落在经验区间 [${lo}, ${hi}] 之外（不中断；如确认无误可忽略）`);
  }
};
checkRange('总数', dataRows.length, RANGE.total);
checkRange('观察名单', watch.length, RANGE.watch);
checkRange('主候选', final.length, RANGE.final);
if (softWarn && STRICT_RANGES) { console.error('✗ --strict-ranges 生效：区间软校验未通过'); process.exit(2); }

console.log(`✓ 动态校验通过（总数=${dataRows.length}，无写死常量依赖）`);

// ─── 落两份清单（不删原文件）───
if (DRY_RUN) {
  console.log('[dry-run] 跳过写文件 / 写库；以上行数即为本脚本输出行数。');
  console.log('完成（dry-run）。');
  process.exit(0);
}

// final：与原始候选同列
fs.writeFileSync(FINAL, header + '\n' + final.map((r) => r.raw.join(',')).join('\n') + '\n');
// watch：追加 reason 列
fs.writeFileSync(WATCH, header + ',reason\n' + watch.map((r) => r.raw.join(',') + ',' + REASON).join('\n') + '\n');
console.log(`✓ 已写 ${FINAL}`);
console.log(`✓ 已写 ${WATCH}`);

if (SKIP_DB) {
  console.log('[--skip-db] 跳过写库（pool_universe 未改动）。');
  console.log('完成。');
  process.exit(0);
}

// ─── 冻结守卫（与 pull_candidate_*:231 同款）：池表冻结态则拒绝写 ───
function assertNotFrozen(db, table) {
  let frozen = null;
  try {
    frozen = db.prepare("SELECT checksum, created_at FROM dataset_version WHERE ds_id = ? AND kind = 'freeze'").get(`DS-main:${table}`);
  } catch (_e) { /* 元数据表缺失则视为未冻结 */ }
  if (frozen) {
    console.error(`🛑 [freeze-guard] ${table} 处于冻结态（DS-main:${table}，checksum=${String(frozen.checksum).slice(0, 16)}…）。禁止 UPSERT/DO UPDATE 静默覆盖冻结数据。请先 node scripts/a7b-unfreeze.js --table ${table} 解冻。`);
    process.exit(3);
  }
}

// ─── 回写 pool_universe（事务，只动层2 通过的池）───
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
assertNotFrozen(db, 'pool_universe');

const updFinal = db.prepare('UPDATE pool_universe SET stage = ? WHERE chain = ? AND canonical_address = ?');
const updWatch = db.prepare('UPDATE pool_universe SET stage = ?, drop_reason = ? WHERE chain = ? AND canonical_address = ?');

const tx = db.transaction(() => {
  let nFinal = 0, nWatch = 0;
  for (const r of final) {
    const res = updFinal.run(2, r.chain, r.address);
    nFinal += res.changes;
  }
  for (const r of watch) {
    const res = updWatch.run('2-watch', REASON, r.chain, r.address);
    nWatch += res.changes;
  }
  return { nFinal, nWatch };
});
const { nFinal, nWatch } = tx();

console.log(`✓ pool_universe 更新：主候选 stage=2 → ${nFinal} 行`);
console.log(`✓ pool_universe 更新：观察名单 stage=2-watch → ${nWatch} 行`);

// ─── 校验：这 ${dataRows.length} 池的 stage 现状 ───
const chk = db.prepare('SELECT stage, COUNT(*) c FROM pool_universe WHERE stage IN (2, \'2-watch\') GROUP BY stage ORDER BY stage').all();
console.log('校验 pool_universe stage 分布:', JSON.stringify(chk));

db.close();
console.log('完成。');
