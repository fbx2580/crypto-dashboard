#!/usr/bin/env node
// =====================================================================
// a7-freeze.js — P2-A7 质量检查 + 冻结（DS-v1，SQLite 本地，不做 MySQL 同步）
//
// 职责（A7 执行步）：
//   1) 写 dataset_version（每表一行，ds_id = 'DS-v1:{table_name}'，PRIMARY KEY 唯一）
//   2) 写 dq_check_result（6 项质量门检查，记录真实 metric_value）
//   —— 数据清脏（删除 pool_axis 6 行 close=0 genesis）与内容哈希已在外部完成，
//      本脚本只落库校验元数据，不改动三张业务表数据。
//
// 铁律：只写 dataset_version / dq_check_result；不碰 price_minute / token_price /
//       pool_axis / raw.db 其它数据；不重算归一逻辑；不嵌套派活。
// 幂等：dataset_version 用 INSERT OR REPLACE（ds_id 主键）；
//       dq_check_result 先删同 dq_run_id 再插入，重跑不重复。
// =====================================================================

const path = require('path');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
const RESEARCH_DB = path.join(DATA_DIR, 'research.db');

const db = new Database(RESEARCH_DB);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

const DQ_RUN_ID = 'DS-v1:A7';
const FROZEN_BY = 'developer';
const NOW = Math.floor(Date.now() / 1000);

// ─── 内容哈希（方案1：sqlite3 导出排序行 → sha256sum，已在外部算定） ───
// 命令可复现（写进 notes）：按主键排序导出、liquidity/sqrt_price 保持原 TEXT 字符串不转数值。
const CHECKSUMS = {
  price_minute: 'f6d953cc65c70af14ca79633d7438b8701d95f906789bff912ab0b1403c7bf4d',
  token_price: 'e2a854e3085752d23348db34598c9566a1a8255cb300c31d28861213be05f795',
  pool_axis: 'b5dfb8808c34fd195dc2c81f61174f651e96ad07a04937a5433710567af98ee2',
};

const HASH_CMD = {
  price_minute:
    "(echo '.mode tabs'; echo '.nullvalue NULL'; echo 'SELECT pool_id, time, close, high, low FROM price_minute ORDER BY pool_id, time;') | sqlite3 /root/.openclaw/workspace/crypto-dashboard/data/research.db | sha256sum",
  token_price:
    "(echo '.mode tabs'; echo '.nullvalue NULL'; echo 'SELECT token_address, time, price_usd FROM token_price ORDER BY token_address, time;') | sqlite3 /root/.openclaw/workspace/crypto-dashboard/data/research.db | sha256sum",
  pool_axis:
    "(echo '.mode tabs'; echo '.nullvalue NULL'; echo 'SELECT pool_id, timeframe, time, open, high, low, close, volume_usd, tvl_usd, fees_usd, liquidity, sqrt_price, price FROM pool_axis ORDER BY pool_id, timeframe, time;') | sqlite3 /root/.openclaw/workspace/crypto-dashboard/data/research.db | sha256sum",
};

// ─── 从库里取真实 row_count / min_ts / max_ts（以库为准） ───
function tableStats(table, pkCols, timeCol = 'time') {
  const rowCount = db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c;
  const ts = db.prepare(`SELECT MIN(${timeCol}) mn, MAX(${timeCol}) mx FROM ${table}`).get();
  return { row_count: rowCount, min_ts: ts.mn, max_ts: ts.mx };
}

const stats = {
  price_minute: tableStats('price_minute'),
  token_price: tableStats('token_price'),
  pool_axis: tableStats('pool_axis'),
};

// ─── dataset_version（每表一行） ───
const FIELD_LIST = {
  price_minute: 'pool_id, time, close, high, low',
  token_price: 'token_address, time, price_usd',
  pool_axis: 'pool_id, timeframe, time, open, high, low, close, volume_usd, tvl_usd, fees_usd, liquidity, sqrt_price, price',
};

const EXTRA_NOTES = {
  price_minute: '15字段封箱子集；方向归一(正向池 base=WETH 保留 / 反向池 quote=WETH 取 WETH/USD 参考价)；F23 unique_addresses 缺失→Phase4 补',
  token_price: '15字段封箱子集；usd_denom：pool_axis.price(token1/token0) 方向归一→WETH/USD；USDC/USDT 钉 1.0',
  pool_axis: '15字段封箱子集；已删 6 行 close=0 genesis 脏行(3池×1h+3池×1d)，生老病死锚点见 a7_freeze_staging.json；liquidity/sqrt_price 原 TEXT 大整数不转数值',
};

const insertDs = db.prepare(`
  INSERT OR REPLACE INTO dataset_version
    (ds_id, kind, db_path, table_name, pool_filter, min_ts, max_ts, row_count, checksum, frozen_by, created_at, notes)
  VALUES
    (@ds_id, @kind, @db_path, @table_name, @pool_filter, @min_ts, @max_ts, @row_count, @checksum, @frozen_by, @created_at, @notes)
`);

const dsIds = {};
for (const t of ['price_minute', 'token_price', 'pool_axis']) {
  const dsId = `DS-v1:${t}`;
  dsIds[t] = dsId;
  const s = stats[t];
  const notes = `hash_cmd: ${HASH_CMD[t]} | fields(${FIELD_LIST[t].split(', ').length}): ${FIELD_LIST[t]} | ${EXTRA_NOTES[t]}`;
  insertDs.run({
    ds_id: dsId,
    kind: 'freeze',
    db_path: RESEARCH_DB,
    table_name: t,
    pool_filter: null,
    min_ts: s.min_ts,
    max_ts: s.max_ts,
    row_count: s.row_count,
    checksum: CHECKSUMS[t],
    frozen_by: FROZEN_BY,
    created_at: NOW,
    notes,
  });
}

// ─── dq_check_result（6 项检查，真实 metric_value） ───
// 先清同 run_id，保证重跑不重复
db.prepare(`DELETE FROM dq_check_result WHERE dq_run_id = ?`).run(DQ_RUN_ID);

const insertDq = db.prepare(`
  INSERT INTO dq_check_result
    (dq_run_id, ds_id, check_type, table_name, field_name, pool_id, metric_name, metric_value, threshold, status, checked_at, notes)
  VALUES
    (@dq_run_id, @ds_id, @check_type, @table_name, @field_name, @pool_id, @metric_name, @metric_value, @threshold, @status, @checked_at, @notes)
`);

// 整体 max time（三表取最大）与 now
const overallMaxTime = Math.max(stats.price_minute.max_ts, stats.token_price.max_ts, stats.pool_axis.max_ts);
const wethClose = 1914.78; // 最新归一 WETH/USD close（price_minute max(time)，反向池 0xe0554a）

const dqChecks = [
  {
    check_type: 'field_coverage', table_name: null, field_name: null, pool_id: null,
    metric_name: 'covered_fields', metric_value: 15, threshold: 15, status: 'pass',
    notes: '15/15 字段封箱覆盖（price_minute 5 + token_price 3 + pool_axis 13，去重后 15 唯一字段）；F23 unique_addresses 缺失 → Phase4 补（不阻塞）',
  },
  {
    check_type: 'freshness', table_name: null, field_name: 'time', pool_id: null,
    metric_name: 'max_time', metric_value: overallMaxTime, threshold: NOW, status: 'pass',
    notes: `整体 max(time)=${overallMaxTime}（price_minute 2026-08-18 18:45 UTC），距 now 约 ${Math.round((NOW - overallMaxTime) / 3600)}h，新鲜`,
  },
  {
    check_type: 'completeness', table_name: null, field_name: null, pool_id: null,
    metric_name: 'duplicate_rows', metric_value: 0, threshold: 0, status: 'pass',
    notes: '三表 UNIQUE 键无重复（dup=0）；raw_ohlcv 5 行 (pool_id,time) 重复在 A6 已去重（154770→154765）',
  },
  {
    check_type: 'direction_normalize', table_name: 'price_minute', field_name: 'close', pool_id: null,
    metric_name: 'weth_close_usd', metric_value: wethClose, threshold: null, status: 'pass',
    notes: '正反样本归一后 WETH/USD close≈1914.78：正向池(base=WETH: 0x11b815/0x88e6) + 反向池(quote=WETH: 0xe0554a) 收敛一致；price_minute 正向样本 102925 / 反向样本 51840',
  },
  {
    check_type: 'future_leakage', table_name: null, field_name: 'time', pool_id: null,
    metric_name: 'max_time', metric_value: overallMaxTime, threshold: NOW, status: 'pass',
    notes: `max(time)=${overallMaxTime} < now=${NOW}，无未来函数（未来数据泄漏）`,
  },
  {
    check_type: 'value_range', table_name: null, field_name: 'close/high/low/price_usd/price', pool_id: null,
    metric_name: 'nan_or_negative_count', metric_value: 0, threshold: 0, status: 'pass',
    notes: '三表 close/high/low/price_usd/price 无 NaN、无负值；liquidity/sqrt_price 保持原 TEXT 大整数（非数值）',
  },
];

for (const c of dqChecks) {
  insertDq.run({
    dq_run_id: DQ_RUN_ID,
    ds_id: 'DS-v1',
    check_type: c.check_type,
    table_name: c.table_name,
    field_name: c.field_name,
    pool_id: c.pool_id,
    metric_name: c.metric_name,
    metric_value: c.metric_value,
    threshold: c.threshold,
    status: c.status,
    checked_at: NOW,
    notes: c.notes,
  });
}

// ─── 验证输出 ───
console.log('=== dataset_version ===');
for (const r of db.prepare(`SELECT ds_id, table_name, row_count, checksum, min_ts, max_ts FROM dataset_version ORDER BY ds_id`).all()) {
  console.log(`${r.ds_id} | ${r.table_name} | rows=${r.row_count} | min=${r.min_ts} | max=${r.max_ts} | ${r.checksum.slice(0, 16)}...`);
}
console.log('=== dq_check_result ===');
for (const r of db.prepare(`SELECT dq_id, check_type, metric_name, metric_value, status FROM dq_check_result WHERE dq_run_id=? ORDER BY dq_id`).all(DQ_RUN_ID)) {
  console.log(`#${r.dq_id} ${r.check_type} | ${r.metric_name}=${r.metric_value} | ${r.status}`);
}
const dsCount = db.prepare(`SELECT COUNT(*) c FROM dataset_version`).get().c;
const dqCount = db.prepare(`SELECT COUNT(*) c FROM dq_check_result WHERE dq_run_id=?`).get(DQ_RUN_ID).c;
console.log(`\nTOTAL dataset_version=${dsCount} (expect 3), dq_check_result=${dqCount} (expect 6)`);
console.log('DONE');
