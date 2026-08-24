#!/usr/bin/env node
// =====================================================================
// dq-gate.js — 主数据「自动 DQ 门」（方案 1 执行 · 8 检查 + 三层阻断）
//
// 职责：对 pool_daily / pool_hourly / pool_universe 三张生产主表做
//       自动数据质量检测，替换掉 a7-freeze.js 里硬编码 pass 的假检查。
//
// 8 个检查项（6 FAIL 阻断 + 2 WARN 记录）：
//   ① close_overflow    任一价格列 abs >= 1e30            阈值 0   FAIL
//   ② close_nonpositive close<=0 且 volume_usd>0（真坏）  阈值 0   FAIL（close=0 且 volume_usd=0 豁免）
//   ③ negative_liquidity liquidity(CAST AS REAL) < 0     阈值 0   FAIL
//   ④ future_timestamp  时间列 > now                     阈值 0   FAIL
//   ⑤ negative_usd       tvl_usd/fees_usd/volume_usd < 0 阈值 0   FAIL
//   ⑥ integrity          主键重复 + pool_hourly 乱序(hour<=prev_hour) 阈值 0 FAIL
//   ⑦ tvl_null_ratio     tvl_usd NULL 占比(daily>5% / hourly>2%)      WARN
//   ⑧ hour_gap_ratio     pool_hourly 相邻 hour gap>3600s 占比 >40%    WARN
//
// 三层阻断：
//   1) exit code：任一 FAIL → process.exit(1)（供 shell set -e / 显式判断中断）
//   2) dq_check_result：每条检查写真实 metric_value/threshold/status（fail/pass/warn）
//   3) 门闩文件 data/dq_gate_result.json：{ok, failed:[], warned:[]}，供 freeze 前置读
//
// 铁律：
//   - 本门【只检测 + 阻断】，绝不改任何业务数据行（不钳制、不置 NULL、不 UPDATE/DELETE
//     池表业务列）。close 溢出钳制 / 负值置 NULL 属「清脏」独立脚本，本门不做。
//   - 唯一写库对象 = dq_check_result 元数据表（门脚本正常输出，允许）。
//   - close<=0 且 volume_usd>0 按 FAIL（真坏）；close=0 且 volume_usd=0（无成交占位）豁免不 FAIL。
//   - gap 检测(#8)只 WARN 不 FAIL（低活跃池停摆是常态，设 FAIL 会 100% 常红废门）。
//
// 性能：pool_hourly 16.7M 行，#6 乱序与 #8 gap 共用同一次 LAG 窗口扫描（约 50s），
//       避免对 16.7M 行做多次无索引扫描；主键重复 GROUP BY 走 PK 自建索引。
//
// 用法：node scripts/dq-gate.js     # 跑门，写 dq_check_result + dq_gate_result.json，失败 exit 1
// =====================================================================

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
const RESEARCH_DB = path.join(DATA_DIR, 'research.db');
const RESULT_FILE = path.join(DATA_DIR, 'dq_gate_result.json');

const NOW = Math.floor(Date.now() / 1000);          // 门检查时刻（秒）
const RUN_ID = `dq-gate:${Date.now()}`;             // 本次运行唯一 id（审计留痕）
const DS_ID = 'DS-main';                             // 关联主数据集（冻结 ds_id 前缀为 DS-main:）

// ─── 阈值（落代码，非写死 pass） ───
const THRESHOLDS = {
  close_overflow: 0,
  close_nonpositive: 0,
  negative_liquidity: 0,
  future_timestamp: 0,
  negative_usd: 0,
  integrity: 0,
  tvl_null_ratio: { daily: 5, hourly: 2 },   // 百分比
  hour_gap_ratio: 40,                        // 百分比
};

// 简短取单值查询
function one(db, sql, params) {
  return db.prepare(sql).get(...(params || [])).v;
}

// 判定 + 汇总一行结果
function push(results, r, blocking) {
  // blocking = 'fail' | 'warn'（warn 不阻断，仅记录）
  let status;
  if (blocking === 'fail') {
    status = r.metric_value > r.threshold ? 'fail' : 'pass';
  } else {
    status = r.metric_value > r.threshold ? 'warn' : 'pass';
  }
  results.push({ ...r, status });
}

function main() {
  const db = new Database(RESEARCH_DB);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');

  const results = [];
  const now = NOW;

  // ═══ ① close_overflow：任一价格列 abs >= 1e30（FAIL，覆盖全 6 价格列） ═══
  {
    const PRICE_COLS = ['open', 'high', 'low', 'close', 'token0_price', 'token1_price'];
    const anyCond = PRICE_COLS.map((c) => `abs(${c}) >= 1e30`).join(' OR ');
    const colSum = PRICE_COLS.map((c) => `COALESCE(SUM(CASE WHEN abs(${c}) >= 1e30 THEN 1 ELSE 0 END),0) AS ${c}_ovf`).join(', ');
    const d = db.prepare(`SELECT COALESCE(SUM(CASE WHEN ${anyCond} THEN 1 ELSE 0 END),0) AS any_ovf, ${colSum} FROM pool_daily`).get();
    const h = db.prepare(`SELECT COALESCE(SUM(CASE WHEN ${anyCond} THEN 1 ELSE 0 END),0) AS any_ovf, ${colSum} FROM pool_hourly`).get();
    const total = d.any_ovf + h.any_ovf;
    push(results, {
      check_type: 'close_overflow', table_name: 'pool_daily,pool_hourly',
      field_name: 'open,high,low,close,token0_price,token1_price',
      metric_name: 'price_abs_ge_1e30_count', metric_value: total, threshold: THRESHOLDS.close_overflow,
      notes: `任一价格列 abs>=1e30 行数（float32 溢出伪值）：daily=${d.any_ovf} + hourly=${h.any_ovf} = ${total}；逐列 daily[${PRICE_COLS.map((c) => `${c}=${d[`${c}_ovf`]}`).join(', ')}] hourly[${PRICE_COLS.map((c) => `${c}=${h[`${c}_ovf`]}`).join(', ')}]`,
    }, 'fail');
  }

  // ═══ ② close_nonpositive：close<=0 且 volume_usd>0（真坏，FAIL）；close=0 且 volume_usd=0（无成交占位，豁免） ═══
  {
    const d = db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN close <= 0 AND volume_usd > 0 THEN 1 ELSE 0 END),0) AS fail_cnt,
             COALESCE(SUM(CASE WHEN close = 0 AND volume_usd = 0 THEN 1 ELSE 0 END),0) AS exempt_cnt
      FROM pool_daily`).get();
    const h = db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN close <= 0 AND volume_usd > 0 THEN 1 ELSE 0 END),0) AS fail_cnt,
             COALESCE(SUM(CASE WHEN close = 0 AND volume_usd = 0 THEN 1 ELSE 0 END),0) AS exempt_cnt
      FROM pool_hourly`).get();
    const total = d.fail_cnt + h.fail_cnt;
    push(results, {
      check_type: 'close_nonpositive', table_name: 'pool_daily,pool_hourly', field_name: 'close',
      metric_name: 'close_le_0_with_volume_count', metric_value: total, threshold: THRESHOLDS.close_nonpositive,
      notes: `close<=0 且 volume_usd>0（真坏）行数：daily=${d.fail_cnt} + hourly=${h.fail_cnt} = ${total}；豁免 close=0 且 volume_usd=0（无成交占位）：daily=${d.exempt_cnt} + hourly=${h.exempt_cnt}`,
    }, 'fail');
  }

  // ═══ ③ negative_liquidity：liquidity < 0（FAIL） ═══
  {
    const universe = one(db, `SELECT COUNT(*) v FROM pool_universe WHERE CAST(liquidity AS REAL) < 0`);
    const hourly = one(db, `SELECT COUNT(*) v FROM pool_hourly WHERE CAST(liquidity AS REAL) < 0`);
    const total = universe + hourly;
    push(results, {
      check_type: 'negative_liquidity', table_name: 'pool_universe,pool_hourly', field_name: 'liquidity',
      metric_name: 'liquidity_negative_count', metric_value: total, threshold: THRESHOLDS.negative_liquidity,
      notes: `liquidity<0 行数（TEXT 大整数 CAST 判定）：universe=${universe} + hourly=${hourly} = ${total}`,
    }, 'fail');
  }

  // ═══ ④ future_timestamp：时间列 > now（FAIL，预防性） ═══
  {
    const daily = one(db, `SELECT COUNT(*) v FROM pool_daily WHERE date > ?`, [now]);
    const hourly = one(db, `SELECT COUNT(*) v FROM pool_hourly WHERE hour > ?`, [now]);
    const universe = one(db, `SELECT COUNT(*) v FROM pool_universe WHERE created_at_timestamp > ?`, [now]);
    const total = daily + hourly + universe;
    push(results, {
      check_type: 'future_timestamp', table_name: 'pool_daily,pool_hourly,pool_universe',
      field_name: 'date,hour,created_at_timestamp', metric_name: 'future_ts_count',
      metric_value: total, threshold: THRESHOLDS.future_timestamp,
      notes: `时间列>now(${now}) 行数：daily(date)=${daily} + hourly(hour)=${hourly} + universe(created_at_timestamp)=${universe} = ${total}`,
    }, 'fail');
  }

  // ═══ ⑤ negative_usd：tvl/fees/volume < 0（FAIL，预防性） ═══
  {
    const daily = one(db, `SELECT COUNT(*) v FROM pool_daily WHERE volume_usd < 0 OR fees_usd < 0 OR tvl_usd < 0`);
    const hourly = one(db, `SELECT COUNT(*) v FROM pool_hourly WHERE volume_usd < 0 OR fees_usd < 0 OR tvl_usd < 0`);
    const universe = one(db, `SELECT COUNT(*) v FROM pool_universe WHERE volume_usd < 0 OR fees_usd < 0 OR tvl_usd < 0`);
    const total = daily + hourly + universe;
    push(results, {
      check_type: 'negative_usd', table_name: 'pool_daily,pool_hourly,pool_universe',
      field_name: 'tvl_usd,fees_usd,volume_usd', metric_name: 'negative_usd_count',
      metric_value: total, threshold: THRESHOLDS.negative_usd,
      notes: `tvl_usd/fees_usd/volume_usd 任一<0 行数：daily=${daily} + hourly=${hourly} + universe=${universe} = ${total}`,
    }, 'fail');
  }

  // ═══ ⑥ + ⑧ 共用一次 LAG 窗口扫描（pool_hourly 16.7M 行，单次约 50s） ═══
  //   disorder = 乱序(hour <= prev_hour)  → ⑥ integrity 的「无乱序」子项
  //   gap      = gap > 3600s 的过渡数      → ⑧ hour_gap_ratio 分子
  //   total    = 有前一行的过渡总数（分母）
  const lag = db.prepare(`
    WITH g AS (
      SELECT hour,
             LAG(hour) OVER (PARTITION BY chain, canonical_address ORDER BY hour) AS prev_hour
      FROM pool_hourly
    )
    SELECT COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN prev_hour IS NOT NULL AND hour <= prev_hour THEN 1 ELSE 0 END), 0) AS disorder,
           COALESCE(SUM(CASE WHEN prev_hour IS NOT NULL AND (hour - prev_hour) > 3600 THEN 1 ELSE 0 END), 0) AS gap
    FROM g
  `).get();

  // ═══ ⑥ integrity：主键重复 + pool_hourly 乱序（FAIL，预防性） ═══
  {
    const dupDaily = one(db, `SELECT COUNT(*) v FROM (SELECT 1 FROM pool_daily GROUP BY chain, canonical_address, date HAVING COUNT(*) > 1)`);
    const dupHourly = one(db, `SELECT COUNT(*) v FROM (SELECT 1 FROM pool_hourly GROUP BY chain, canonical_address, hour HAVING COUNT(*) > 1)`);
    const dupUniverse = one(db, `SELECT COUNT(*) v FROM (SELECT 1 FROM pool_universe GROUP BY chain, canonical_address HAVING COUNT(*) > 1)`);
    const dupTotal = dupDaily + dupHourly + dupUniverse;
    const disorder = lag.disorder;
    const total = dupTotal + disorder;
    push(results, {
      check_type: 'integrity', table_name: 'pool_daily,pool_hourly,pool_universe',
      field_name: '(primary_key),hour', metric_name: 'integrity_violations',
      metric_value: total, threshold: THRESHOLDS.integrity,
      notes: `主键重复组数(daily=${dupDaily} + hourly=${dupHourly} + universe=${dupUniverse}) + pool_hourly 乱序(hour<=prev_hour)=${disorder} = ${total}`,
    }, 'fail');
  }

  // ═══ ⑦ tvl_null_ratio：tvl_usd NULL 占比（WARN，daily>5% / hourly>2%） ═══
  {
    const d = db.prepare(`SELECT COUNT(*) AS total, SUM(tvl_usd IS NULL) AS nulls FROM pool_daily`).get();
    const dPct = d.total ? (d.nulls / d.total) * 100 : 0;
    push(results, {
      check_type: 'tvl_null_ratio', table_name: 'pool_daily', field_name: 'tvl_usd',
      metric_name: 'tvl_null_pct', metric_value: Number(dPct.toFixed(4)), threshold: THRESHOLDS.tvl_null_ratio.daily,
      notes: `pool_daily tvl_usd NULL=${d.nulls}/${d.total} = ${dPct.toFixed(2)}%（阈值 ${THRESHOLDS.tvl_null_ratio.daily}%）`,
    }, 'warn');

    const h = db.prepare(`SELECT COUNT(*) AS total, SUM(tvl_usd IS NULL) AS nulls FROM pool_hourly`).get();
    const hPct = h.total ? (h.nulls / h.total) * 100 : 0;
    push(results, {
      check_type: 'tvl_null_ratio', table_name: 'pool_hourly', field_name: 'tvl_usd',
      metric_name: 'tvl_null_pct', metric_value: Number(hPct.toFixed(4)), threshold: THRESHOLDS.tvl_null_ratio.hourly,
      notes: `pool_hourly tvl_usd NULL=${h.nulls}/${h.total} = ${hPct.toFixed(2)}%（阈值 ${THRESHOLDS.tvl_null_ratio.hourly}%）`,
    }, 'warn');
  }

  // ═══ ⑧ hour_gap_ratio：gap>3600s 占比（WARN >40%） ═══
  {
    const pct = lag.total ? (lag.gap / lag.total) * 100 : 0;
    push(results, {
      check_type: 'hour_gap_ratio', table_name: 'pool_hourly', field_name: 'hour',
      metric_name: 'hour_gap_pct', metric_value: Number(pct.toFixed(4)), threshold: THRESHOLDS.hour_gap_ratio,
      notes: `pool_hourly 相邻 hour gap>3600s 占比：${lag.gap}/${lag.total} = ${pct.toFixed(2)}%（阈值 ${THRESHOLDS.hour_gap_ratio}%；低活跃池停摆属常态，仅 WARN 不 FAIL）`,
    }, 'warn');
  }

  // ═══ 写 dq_check_result（真实 status） ═══
  const insertDq = db.prepare(`
    INSERT INTO dq_check_result
      (dq_run_id, ds_id, check_type, table_name, field_name, pool_id, metric_name, metric_value, threshold, status, checked_at, notes)
    VALUES
      (@dq_run_id, @ds_id, @check_type, @table_name, @field_name, @pool_id, @metric_name, @metric_value, @threshold, @status, @checked_at, @notes)
  `);
  for (const r of results) {
    insertDq.run({
      dq_run_id: RUN_ID,
      ds_id: DS_ID,
      check_type: r.check_type,
      table_name: r.table_name,
      field_name: r.field_name,
      pool_id: null,
      metric_name: r.metric_name,
      metric_value: r.metric_value,
      threshold: r.threshold,
      status: r.status,
      checked_at: NOW,
      notes: r.notes,
    });
  }

  // ═══ 汇总 + 门闩文件 ═══
  const failed = results.filter(r => r.status === 'fail');
  const warned = results.filter(r => r.status === 'warn');
  const passed = results.filter(r => r.status === 'pass');
  const ok = failed.length === 0;

  const result = {
    ok,
    run_id: RUN_ID,
    checked_at: NOW,
    now: NOW,
    summary: {
      total_checks: results.length,
      failed: failed.length,
      warned: warned.length,
      passed: passed.length,
    },
    failed,
    warned,
    passed,
  };
  fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));

  // ═══ 控制台输出 ═══
  console.log(`=== dq-gate 主数据 DQ 门 ${new Date().toISOString()} ===`);
  console.log(`run_id=${RUN_ID}  db=${RESEARCH_DB}`);
  console.log('');
  for (const r of results) {
    const mark = r.status === 'fail' ? '❌ FAIL' : r.status === 'warn' ? '⚠️  WARN' : '✅ pass';
    console.log(`[${mark}] ${r.check_type.padEnd(18)} ${r.metric_name}=${r.metric_value} (threshold=${r.threshold})`);
    console.log(`         ${r.notes}`);
  }
  console.log('');
  console.log(`总计 ${results.length} 项：FAIL=${failed.length} WARN=${warned.length} pass=${passed.length}`);
  console.log(`门闩文件已写：${RESULT_FILE}  →  ok=${ok}`);
  console.log(ok ? 'DQ GATE PASS' : 'DQ GATE FAIL（存在阻断项）');

  db.close();
  process.exit(ok ? 0 : 1);
}

main();
