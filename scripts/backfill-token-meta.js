#!/usr/bin/env node
// =====================================================================
// P2-A3 token 精度/符号（精简版）：把 3 池 × 2 token 的地址/精度/符号
// 写进 research.db 的 pool_universe 表。
//
// 数据源（方案 1，已验证 200 可用）：GeckoTerminal 公开 API，免费无需 key。
//   GET https://api.geckoterminal.com/api/v2/networks/eth/pools/{池地址}
//     → data.relationships.base_token.data.id  / quote_token.data.id
//       （形如 "eth_0x..."，去掉 "eth_" 前缀即 token 地址）
//     → data.attributes.pool_fee_percentage（"0.05" / "0.01"，÷100 即费率）
//   GET https://api.geckoterminal.com/api/v2/networks/eth/tokens/{token地址}
//     → data.attributes.symbol / data.attributes.decimals
//
// 填法（pool_universe 列）：
//   pool_id          = 池地址（小写 0x）
//   pool_address     = 池地址
//   dex              = 'uniswap_v3'
//   network          = 'ethereum'
//   base             = base token symbol（Gecko base_token）
//   quote            = quote token symbol（Gecko quote_token）
//   fee_tier         = 费率（0.0005 / 0.0001，pool_fee_percentage ÷ 100）
//   base_address     = base token 地址（新增列）
//   base_decimals    = base token decimals（新增列）
//   quote_address    = quote token 地址（新增列）
//   quote_decimals   = quote token decimals（新增列）
//
// 本脚本负责：ALTER TABLE pool_universe 补 4 列（幂等跳过已存在列），
//   并把 ADD COLUMN 记进 schema_version（schema_ver='2', change_type='add_column'）。
//   只做静态身份，不碰时序数据（P2-A4），不重建表，不写 dashboard.db / defi.db。
// 幂等：UPSERT（ON CONFLICT(pool_id) DO UPDATE）。429 退避重试（有限次数）。
// =====================================================================

const path = require('path');
const axios = require('axios');
const Database = require('better-sqlite3');

const DB_PATH = path.join(__dirname, '..', 'data', 'research.db');

const POOLS = [
  '0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640', // WETH/USDC
  '0x11b815efb8f581194ae79006d24e0d814b7697f6', // WETH/USDT
  '0xe0554a476a092703abdb3ef35c80e0d76d32939f', // USDC/WETH
];

const DEX = 'uniswap_v3';
const NETWORK = 'ethereum';
const GECKO_NETWORK = 'eth';
const MAX_RETRIES = 6; // 429 退避重试上限，防死循环

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// "eth_0x..." → "0x..."（小写）
function addrFromGeckoId(id) {
  if (!id) return null;
  const m = String(id).match(/0x[a-fA-F0-9]{40}/);
  return m ? m[0].toLowerCase() : null;
}

// "0.05" → "0.0005"（费率 = 百分比 ÷ 100，消除浮点噪声）
function feeToRate(pct) {
  if (pct == null || pct === '') return null;
  const rate = Number(pct) / 100;
  return Number.isFinite(rate) ? String(parseFloat(rate.toFixed(6))) : null;
}

async function geckoGet(url) {
  let lastErr = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await axios.get(url, { timeout: 30000 });
      return res.data;
    } catch (err) {
      lastErr = err;
      const status = err.response && err.response.status;
      if (status === 429 && attempt < MAX_RETRIES) {
        const waitMs = Math.min(1000 * Math.pow(2, attempt), 15000); // 1s,2s,4s,8s,15s
        console.warn(`  [429] ${url} 第${attempt + 1}次重试，sleep ${waitMs}ms`);
        await sleep(waitMs);
        continue;
      }
      if ((status === 502 || status === 503 || status === 504) && attempt < MAX_RETRIES) {
        await sleep(500 * Math.pow(2, attempt));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function fetchPoolMeta(address) {
  const url = `https://api.geckoterminal.com/api/v2/networks/${GECKO_NETWORK}/pools/${address}`;
  const data = await geckoGet(url);
  const d = data && data.data;
  if (!d) throw new Error(`no data in pool response: ${address}`);
  const rel = d.relationships || {};
  const attrs = d.attributes || {};
  return {
    pool_address: address,
    base_token_id: rel.base_token && rel.base_token.data ? rel.base_token.data.id : null,
    quote_token_id: rel.quote_token && rel.quote_token.data ? rel.quote_token.data.id : null,
    fee_pct: attrs.pool_fee_percentage != null ? String(attrs.pool_fee_percentage) : null,
  };
}

async function fetchTokenMeta(address) {
  const url = `https://api.geckoterminal.com/api/v2/networks/${GECKO_NETWORK}/tokens/${address}`;
  const data = await geckoGet(url);
  const d = data && data.data;
  if (!d) throw new Error(`no data in token response: ${address}`);
  const attrs = d.attributes || {};
  return {
    address,
    symbol: attrs.symbol || null,
    decimals: attrs.decimals != null ? parseInt(attrs.decimals, 10) : null,
  };
}

// 幂等补列：若列已存在则跳过
function ensureColumns(db) {
  const existing = new Set(
    db.prepare(`PRAGMA table_info(pool_universe)`).all().map((c) => c.name)
  );
  const wanted = [
    ['base_address', 'TEXT'],
    ['base_decimals', 'INTEGER'],
    ['quote_address', 'TEXT'],
    ['quote_decimals', 'INTEGER'],
  ];
  const added = [];
  for (const [col, type] of wanted) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE pool_universe ADD COLUMN ${col} ${type}`);
      added.push(col);
    }
  }
  return added;
}

function recordSchemaVersion(db, addedCols, appliedAt) {
  if (addedCols.length === 0) {
    console.log('  [schema_version] 4 列均已存在，跳过 ADD COLUMN 记录');
    return;
  }
  const exists = db
    .prepare(
      `SELECT COUNT(*) AS c FROM schema_version
       WHERE table_name='pool_universe' AND schema_ver='2' AND change_type='add_column'`
    )
    .get().c;
  if (exists > 0) {
    console.log('  [schema_version] pool_universe v2 add_column 已记录，跳过重复写入');
    return;
  }
  const ddl = addedCols
    .map((c) => `ALTER TABLE pool_universe ADD COLUMN ${c} ${c.endsWith('_decimals') ? 'INTEGER' : 'TEXT'}`)
    .join(';\n');
  const snapshot = {
    schema_ver: '2',
    scope: 'P2-A3：pool_universe 增加 4 列（base/quote token 地址+精度）',
    db: DB_PATH,
    ddl,
  };
  db.prepare(
    `INSERT INTO schema_version
       (table_name, schema_ver, prev_ver, change_type, change_detail, ddl_snapshot, applied_at, applied_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    'pool_universe',
    '2',
    '1',
    'add_column',
    `P2-A3：pool_universe 新增列 ${addedCols.join(', ')}（base/quote token 地址+decimals）`,
    JSON.stringify(snapshot, null, 2),
    appliedAt,
    'backfill-token-meta'
  );
  console.log(`  [schema_version] pool_universe :: v2 add_column (${addedCols.join(', ')}) ✓`);
}

async function main() {
  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');

  // 1) 补 4 列
  const addedCols = ensureColumns(db);
  const appliedAt = Math.floor(Date.now() / 1000);
  if (addedCols.length > 0) {
    console.log(`  [ALTER TABLE] 新增列: ${addedCols.join(', ')}`);
  } else {
    console.log('  [ALTER TABLE] 4 列均已存在，无需新增');
  }
  recordSchemaVersion(db, addedCols, appliedAt);

  const upsert = db.prepare(`
    INSERT INTO pool_universe
      (pool_id, pool_address, dex, network, base, quote, fee_tier,
       base_address, base_decimals, quote_address, quote_decimals)
    VALUES
      (@pool_id, @pool_address, @dex, @network, @base, @quote, @fee_tier,
       @base_address, @base_decimals, @quote_address, @quote_decimals)
    ON CONFLICT(pool_id) DO UPDATE SET
      pool_address = excluded.pool_address,
      dex = excluded.dex,
      network = excluded.network,
      base = excluded.base,
      quote = excluded.quote,
      fee_tier = excluded.fee_tier,
      base_address = excluded.base_address,
      base_decimals = excluded.base_decimals,
      quote_address = excluded.quote_address,
      quote_decimals = excluded.quote_decimals
  `);

  let ok = 0;
  console.log('\n📡 backfill-token-meta — P2-A3 token 精度/符号落地');
  console.log('-'.repeat(64));

  for (const pool of POOLS) {
    try {
      const pm = await fetchPoolMeta(pool);
      const baseAddr = addrFromGeckoId(pm.base_token_id);
      const quoteAddr = addrFromGeckoId(pm.quote_token_id);
      if (!baseAddr || !quoteAddr) {
        throw new Error(`base/quote token 地址缺失: base=${pm.base_token_id} quote=${pm.quote_token_id}`);
      }

      const baseTok = await fetchTokenMeta(baseAddr);
      const quoteTok = await fetchTokenMeta(quoteAddr);
      const feeTier = feeToRate(pm.fee_pct);

      const row = {
        pool_id: pool,
        pool_address: pool,
        dex: DEX,
        network: NETWORK,
        base: baseTok.symbol,
        quote: quoteTok.symbol,
        fee_tier: feeTier,
        base_address: baseAddr,
        base_decimals: baseTok.decimals,
        quote_address: quoteAddr,
        quote_decimals: quoteTok.decimals,
      };

      upsert.run(row);
      ok++;
      console.log(`  ✓ ${pool}`);
      console.log(`      base=${baseTok.symbol}(${baseTok.decimals}) ${baseAddr}`);
      console.log(`      quote=${quoteTok.symbol}(${quoteTok.decimals}) ${quoteAddr}`);
      console.log(`      fee_tier=${feeTier}`);
    } catch (err) {
      const status = err.response && err.response.status;
      console.error(`  ✗ ${pool} 失败 (status=${status || 'n/a'}): ${err.message}`);
    }
    await sleep(500); // 请求间退避，降低 429 风险
  }

  const count = db.prepare('SELECT COUNT(*) AS c FROM pool_universe').get().c;
  console.log('-'.repeat(64));
  console.log(`完成：成功写入 ${ok}/${POOLS.length}，pool_universe 当前共 ${count} 行。`);

  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
  if (ok < POOLS.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exitCode = 1;
});
