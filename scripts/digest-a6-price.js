#!/usr/bin/env node
// =====================================================================
// digest-a6-price.js — P2-A6 第 2 步：分钟线方向归一 + WETH/USD 美元价
//
// 职责（A6 清洗层，产出喂给 A6-2 正式回拉后的全量 digest）：
//   A. raw.db.raw_ohlcv（5m，Gecko base/quote 原始方向）→ research.db.price_minute
//      —— 按 token 地址方向归一（禁止硬编码池地址）：
//         正向池 base==WETH → 保留 close/high/low（即 WETH/USD）。
//         反向池 quote==WETH（base=稳定币，如 USDC/WETH）→ 不再取倒数，
//         直接取「正向池 5m WETH/USD 参考价」（同时间多池取均值，缺失桶前向填充）。
//         base/quote 地址从 research.db.pool_universe 读。
//   B. research.db.pool_axis（1h/1d price）→ research.db.token_price（WETH/USD）
//      —— pool_axis.price = x96ToPrice 输出 = token1/token0（The Graph 方向）：
//         token1==WETH → 保留；token0==WETH → 取倒数。token 地址从 token_meta 读。
//         复用 pool_axis.price，不再重算 sqrtPrice。同 (token_address=WETH, time)
//         多池多粒度取时间桶均值；USDC/USDT 钉 1.0（可选）。
//   C. 同事务写 lineage（transform: direction_normalize / usd_denom，ds_id='DS-v1'，transform_ver='v1'）。
//
// 幂等：price_minute/token_price 均有 UNIQUE 键，用 INSERT OR REPLACE；
//       lineage 按 (ds_id, target_table) 去重（已存在则跳过），重跑不重复。
//
// 铁律：只做 A6 清洗+lineage；不 spawn 子代理；不做 A6-2 全量回拉；
//       不写 dashboard.db / defi.db / raw.db（raw.db 只读）；不碰 research.db 其它表。
// =====================================================================

const path = require('path');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
const RAW_DB = path.join(DATA_DIR, 'raw.db');        // 只读源（raw_ohlcv）
const RESEARCH_DB = path.join(DATA_DIR, 'research.db'); // 落库目标（price_minute/token_price/lineage）

// 基准 token = WETH（协议常量，非池地址）
const WETH_ADDR = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';

const DS_ID = 'DS-v1';
const TRANSFORM_VER = 'v1';

// ─── 归一化工具 ───
function toPoolKey(address) {
  if (!address) return '';
  let a = String(address).trim().toLowerCase();
  if (!a.startsWith('0x')) a = '0x' + a;
  return a;
}

// 防御性桶对齐：floor(ts / interval) * interval
function alignBucket(ts, interval) {
  return Math.floor(ts / interval) * interval;
}

// 取倒数（0/null/非有限数 → null）
function invert(v) {
  if (v == null || !Number.isFinite(v) || v === 0) return null;
  return 1 / v;
}

function openRawReadonly() {
  return new Database(RAW_DB, { readonly: true, fileMustExist: true });
}

function openResearch() {
  const db = new Database(RESEARCH_DB);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  return db;
}

// ─── A. 读 raw_ohlcv（5m）并去重（同 pool+time 保留最新 ingested_at） ───
function loadRawOhlcv(raw) {
  const rows = raw.prepare(`SELECT * FROM raw_ohlcv WHERE timeframe = '5m'`).all();
  const map = new Map();
  for (const r of rows) {
    const key = `${r.pool_id}|${r.time}`;
    const prev = map.get(key);
    if (!prev || (r.ingested_at || 0) > (prev.ingested_at || 0)) {
      map.set(key, r);
    }
  }
  return Array.from(map.values());
}

// ─── 读 pool_universe 的 base/quote 地址（Gecko 方向依据） ───
function loadGeckoDirection(research) {
  const map = {};
  const rows = research.prepare(`SELECT pool_id, base_address, quote_address FROM pool_universe`).all();
  for (const r of rows) {
    map[toPoolKey(r.pool_id)] = {
      base: toPoolKey(r.base_address),
      quote: toPoolKey(r.quote_address),
    };
  }
  return map;
}

// ─── 读 token_meta 的 token0/token1 地址（The Graph 方向依据） ───
function loadGraphDirection(research) {
  const map = {};
  const rows = research.prepare(`SELECT pool_id, position, token_address FROM token_meta`).all();
  for (const r of rows) {
    if (!map[toPoolKey(r.pool_id)]) map[toPoolKey(r.pool_id)] = { token0: null, token1: null };
    if (r.position === 'token0') map[toPoolKey(r.pool_id)].token0 = toPoolKey(r.token_address);
    else if (r.position === 'token1') map[toPoolKey(r.pool_id)].token1 = toPoolKey(r.token_address);
  }
  return map;
}

// ─── A. raw_ohlcv → price_minute 归一记录 ───
// Gecko 方向（按 token 地址方向识别，禁止硬编码池地址）：
//   正向池（base==WETH）：close/high/low 即 WETH/USD，保留。
//   反向池（quote==WETH，base=稳定币）：不再取倒数，直接取「正向池 5m WETH/USD 参考价」。
// 参考价表：由正向池（base==WETH）raw rows 按 5m 时间戳聚合 close/high/low 均值；
//   反向池若该时间戳无参考，用「最近一次已知 WETH 价」前向填充。
function buildPriceMinute(rawRows, geckoDir) {
  // 第一遍：正向池（base==WETH）建 5m 时间戳 → WETH/USD 参考价表（多池同时间取均值）
  const refByTime = new Map(); // time -> { closeSum, highSum, lowSum, cnt }
  for (const r of rawRows) {
    const dir = geckoDir[toPoolKey(r.pool_id)];
    if (!dir || dir.base !== WETH_ADDR) continue; // 仅正向池参与参考
    const t = alignBucket(r.time, 300);
    let acc = refByTime.get(t);
    if (!acc) { acc = { closeSum: 0, highSum: 0, lowSum: 0, cnt: 0 }; refByTime.set(t, acc); }
    acc.closeSum += r.close; acc.highSum += r.high; acc.lowSum += r.low; acc.cnt += 1;
  }
  const refTimes = Array.from(refByTime.keys()).sort((a, b) => a - b);

  const refAt = (t) => {
    const acc = refByTime.get(t);
    if (!acc || acc.cnt === 0) return null;
    return {
      close: acc.closeSum / acc.cnt,
      high: acc.highSum / acc.cnt,
      low: acc.lowSum / acc.cnt,
    };
  };

  // 前向填充：最近一次已知参考价（refTime <= t）
  const refForwardFill = (t) => {
    let lo = 0, hi = refTimes.length - 1, idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (refTimes[mid] <= t) { idx = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (idx < 0) return null;
    return refAt(refTimes[idx]);
  };

  const records = [];
  const skipped = [];
  let reverseExact = 0;  // 反向池：同时间戳有参考
  let reverseFilled = 0; // 反向池：前向填充补齐

  for (const r of rawRows) {
    const dir = geckoDir[toPoolKey(r.pool_id)];
    let close = r.close, high = r.high, low = r.low;
    if (!dir || (!dir.base && !dir.quote)) {
      skipped.push(r.pool_id);
      continue;
    }
    const t = alignBucket(r.time, 300);
    if (dir.base === WETH_ADDR) {
      // 正向：base=WETH → close/high/low 即 WETH/USD，保留
    } else if (dir.quote === WETH_ADDR) {
      // 反向：quote=WETH → 取正向池 WETH/USD 参考价（不再取倒数）
      let ref = refAt(t);
      if (!ref) { ref = refForwardFill(t); reverseFilled++; }
      else reverseExact++;
      if (!ref) { skipped.push(r.pool_id); continue; }
      close = ref.close; high = ref.high; low = ref.low;
    } else {
      skipped.push(r.pool_id);
      continue;
    }
    records.push({ pool_id: toPoolKey(r.pool_id), time: t, close, high, low });
  }
  return { records, skipped, refCount: refTimes.length, reverseExact, reverseFilled };
}

// ─── B. pool_axis → token_price（WETH/USD） ───
// The Graph 方向：x96ToPrice 输出=token1/token0。token1==WETH 保留；token0==WETH 取倒数。
// 同 (token_address=WETH, time) 多池多粒度聚合（时间桶均值）。
function buildTokenPrice(axisRows, graphDir) {
  const weth = new Map();       // time -> { sum, count }
  const times = new Set();      // WETH 出现的所有时间（供钉 USDC/USDT 对齐）
  let skipped = 0;

  for (const r of axisRows) {
    if (r.price == null || !Number.isFinite(r.price)) continue;
    const dir = graphDir[toPoolKey(r.pool_id)];
    if (!dir || (!dir.token0 && !dir.token1)) { skipped++; continue; }

    let usd = null;
    if (dir.token1 === WETH_ADDR) {
      usd = r.price;                            // price = WETH/USD，保留
    } else if (dir.token0 === WETH_ADDR) {
      usd = invert(r.price);                    // price = USD/WETH，取倒数 → WETH/USD
    } else {
      skipped++;
      continue;
    }
    if (usd == null || !Number.isFinite(usd)) { skipped++; continue; }

    const key = r.time;
    const cur = weth.get(key) || { sum: 0, count: 0 };
    cur.sum += usd;
    cur.count += 1;
    weth.set(key, cur);
    times.add(key);
  }

  const rows = [];
  for (const [time, acc] of weth) {
    rows.push({ token_address: WETH_ADDR, time, price_usd: acc.sum / acc.count });
  }
  return { rows, times, skipped };
}

// ─── 读稳定币地址（USDC/USDT，用于可选钉 1.0） ───
function loadStableTokens(research) {
  return research
    .prepare(`SELECT DISTINCT token_address, symbol FROM token_meta WHERE symbol IN ('USDC','USDT') ORDER BY symbol`)
    .all()
    .map((r) => ({ token_address: toPoolKey(r.token_address), symbol: r.symbol }));
}

// ─── lineage：按 (ds_id, target_table) 去重写入 ───
function insertLineageIfNew(research, targetTable, rows, created_at) {
  const existing = research
    .prepare(`SELECT COUNT(*) c FROM lineage WHERE ds_id = ? AND target_table = ?`)
    .get(DS_ID, targetTable).c;
  if (existing > 0) return 0;

  const ins = research.prepare(`
    INSERT INTO lineage
      (ds_id, source_layer, source_table, source_field, transform, transform_ver,
       target_layer, target_table, target_field, created_at)
    VALUES
      (@ds_id, @source_layer, @source_table, @source_field, @transform, @transform_ver,
       @target_layer, @target_table, @target_field, @created_at)
  `);
  for (const r of rows) {
    ins.run({ ...r, ds_id: DS_ID, transform_ver: TRANSFORM_VER, created_at });
  }
  return rows.length;
}

function priceMinuteLineageRows() {
  const base = { source_layer: 'raw', source_table: 'raw_ohlcv', transform: 'direction_normalize',
    target_layer: 'digest', target_table: 'price_minute' };
  return [
    { ...base, source_field: 'close', target_field: 'close' },
    { ...base, source_field: 'high', target_field: 'high' },
    { ...base, source_field: 'low', target_field: 'low' },
    { ...base, source_field: 'time', target_field: 'time', transform: 'bucket_align' },
  ];
}

function tokenPriceLineageRows(pin) {
  const base = { source_layer: 'std', source_table: 'pool_axis', transform: 'usd_denom',
    target_layer: 'digest', target_table: 'token_price' };
  const rows = [
    { ...base, source_field: 'price', target_field: 'price_usd' },
  ];
  if (pin) {
    rows.push({ ...base, source_field: 'price', target_field: 'price_usd', source_table: 'token_meta',
      transform: 'usd_denom', note: 'stablecoin_peg_1.0' });
  }
  return rows;
}

// ─── 主流程 ───
function run(opts = {}) {
  const pin = opts.pin !== false; // 默认钉 USDC/USDT=1.0
  const t0 = Date.now();
  const raw = openRawReadonly();
  const research = openResearch();

  const created_at = Math.floor(Date.now() / 1000);

  // 方向依据（token 地址驱动，禁止硬编码池地址）
  const geckoDir = loadGeckoDirection(research);
  const graphDir = loadGraphDirection(research);

  // ── A. raw_ohlcv → price_minute ──
  const rawRows = loadRawOhlcv(raw);
  const { records: minuteRecords, skipped: minuteSkipped, refCount, reverseExact, reverseFilled } = buildPriceMinute(rawRows, geckoDir);

  // ── B. pool_axis → token_price（WETH/USD）──
  const axisRows = research.prepare(`SELECT pool_id, timeframe, time, price FROM pool_axis`).all();
  const { rows: tokenRows, times: wethTimes, skipped: axisSkipped } = buildTokenPrice(axisRows, graphDir);

  const stableTokens = pin ? loadStableTokens(research) : [];
  const pinRows = [];
  for (const st of stableTokens) {
    for (const time of wethTimes) {
      pinRows.push({ token_address: st.token_address, time, price_usd: 1.0 });
    }
  }

  // 预编译写入语句
  const insertMinute = research.prepare(`
    INSERT OR REPLACE INTO price_minute (pool_id, time, close, high, low)
    VALUES (@pool_id, @time, @close, @high, @low)
  `);
  const insertToken = research.prepare(`
    INSERT OR REPLACE INTO token_price (token_address, time, price_usd)
    VALUES (@token_address, @time, @price_usd)
  `);

  // 单事务写数据 + lineage（原子一致）
  const writeAll = research.transaction(() => {
    for (const rec of minuteRecords) insertMinute.run(rec);
    for (const rec of tokenRows) insertToken.run(rec);
    for (const rec of pinRows) insertToken.run(rec);
    insertLineageIfNew(research, 'price_minute', priceMinuteLineageRows(), created_at);
    insertLineageIfNew(research, 'token_price', tokenPriceLineageRows(pin), created_at);
  });
  writeAll();

  // 汇总统计
  const pmCount = research.prepare(`SELECT COUNT(*) c FROM price_minute`).get().c;
  const tpCount = research.prepare(`SELECT COUNT(*) c FROM token_price`).get().c;
  const wethTpCount = research
    .prepare(`SELECT COUNT(*) c FROM token_price WHERE token_address = ?`)
    .get(WETH_ADDR).c;

  console.log('\n' + '='.repeat(64));
  console.log('🧼 digest-a6-price 清洗：分钟线归一 + WETH/USD 美元价');
  console.log('='.repeat(64));
  console.log(`  A. raw_ohlcv(5m) → price_minute（direction_normalize，Gecko base/quote）`);
  console.log(`     源行数(去重后): ${rawRows.length} | 归一写入: ${minuteRecords.length}` +
    (minuteSkipped.length ? ` | 跳过(无法归一): ${minuteSkipped.length}` : ''));
  console.log(`     正向参考价表(5m WETH/USD): ${refCount} 桶 | 反向池同时间戳命中 ${reverseExact} / 前向填充 ${reverseFilled}`);
  console.log(`  B. pool_axis(1h/1d price) → token_price（usd_denom，WETH/USD）`);
  console.log(`     源行数: ${axisRows.length} | WETH/USD 时间桶数: ${tokenRows.length}` +
    (axisSkipped ? ` | 跳过: ${axisSkipped}` : ''));
  console.log(`     钉稳定币=1.0: ${pin ? '开启 (' + stableTokens.map((s) => s.symbol).join('/') + ')' : '关闭'}` +
    (pinRows.length ? ` | 钉入行数: ${pinRows.length}` : ''));
  console.log(`  落库后: price_minute=${pmCount} 行 | token_price=${tpCount} 行（WETH=${wethTpCount}）`);
  console.log('-'.repeat(64));

  // 方向归一正确性自检：抽样打印 0xe055（应为 WETH/USD 量级，不再≈1.0）
  const sample = research.prepare(`
    SELECT pool_id, time, close, high, low FROM price_minute ORDER BY time DESC LIMIT 5
  `).all();
  for (const s of sample) {
    console.log(`  price_minute ${s.pool_id.slice(0, 14)}… t=${s.time} close=${s.close} high=${s.high} low=${s.low}`);
  }
  const wethSample = research.prepare(`
    SELECT time, price_usd FROM token_price WHERE token_address = ? ORDER BY time DESC LIMIT 3
  `).all(WETH_ADDR);
  for (const s of wethSample) {
    console.log(`  token_price WETH t=${s.time} price_usd=${s.price_usd}`);
  }

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`  耗时: ${elapsed}s`);
  console.log('='.repeat(64) + '\n');

  research.pragma('wal_checkpoint(TRUNCATE)');
  research.close();
  raw.close();

  return {
    minuteWritten: minuteRecords.length,
    tokenWritten: tokenRows.length,
    pinWritten: pinRows.length,
    priceMinuteTotal: pmCount,
    tokenPriceTotal: tpCount,
    refCount,
    reverseExact,
    reverseFilled,
  };
}

if (require.main === module) {
  try {
    const pin = !process.argv.includes('--no-pin');
    run({ pin });
  } catch (e) {
    console.error('✗ digest-a6-price 异常终止:', e && e.message ? e.message : e);
    console.error(e);
    process.exit(1);
  }
}

module.exports = { run, buildPriceMinute, buildTokenPrice, invert, alignBucket, WETH_ADDR };
