#!/usr/bin/env node
// =====================================================================
// P2-A2 池登记（精简版）：把 3 个池写进 research.db 的 id_mapping 表
//
// 数据源（方案 1，已验证可用）：GeckoTerminal 公开 API，免费无需 key。
//   GET https://api.geckoterminal.com/api/v2/networks/eth/pools/{池地址}
//   → data.id                       = gecko_id（形如 "eth_0x88e6..."）
//   → data.attributes.address       = 池地址
//   → data.attributes.pool_created_at = 创建时间（ISO 字符串）
//
// 填法（id_mapping 列）：
//   canonical_0x = 池地址（小写 0x）
//   gecko_id     = data.id
//   native_id    = 池地址
//   dex          = 'uniswap_v3'
//   network      = 'ethereum'
//   created_at   = pool_created_at 转 unix 秒（INTEGER，匹配列类型）
//
// 幂等：用 UPSERT（ON CONFLICT(canonical_0x) DO UPDATE），重复跑不会产生重复行，
//       且能修正历史写入的过期 created_at。不重建表、不改表结构、不碰 token 精度。
// 429 退避重试（有限次数），不写 dashboard.db / defi.db。
// =====================================================================

const path = require('path');
const axios = require('axios');
const Database = require('better-sqlite3');

const DB_PATH = path.join(__dirname, '..', 'data', 'research.db');

const POOLS = [
  '0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640',
  '0x11b815efb8f581194ae79006d24e0d814b7697f6',
  '0xe0554a476a092703abdb3ef35c80e0d76d32939f',
];

const DEX = 'uniswap_v3';
const NETWORK = 'ethereum';
const MAX_RETRIES = 5; // 429 退避重试上限，防死循环

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchPool(address) {
  const url = `https://api.geckoterminal.com/api/v2/networks/eth/pools/${address}`;
  let lastErr;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await axios.get(url, { timeout: 30000 });
      const d = res.data && res.data.data;
      if (!d || !d.id) {
        throw new Error(`no data.id in response for ${address}`);
      }
      return {
        canonical_0x: address,
        gecko_id: d.id,
        native_id: (d.attributes && d.attributes.address) || address,
        dex: DEX,
        network: NETWORK,
        created_at: toUnix(d.attributes && d.attributes.pool_created_at),
      };
    } catch (err) {
      lastErr = err;
      const status = err.response && err.response.status;
      if (status === 429 && attempt < MAX_RETRIES) {
        const waitMs = Math.min(1000 * Math.pow(2, attempt), 15000); // 1s,2s,4s,8s,15s
        console.warn(`  [429] ${address} 第${attempt + 1}次重试，sleep ${waitMs}ms`);
        await sleep(waitMs);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function toUnix(iso) {
  if (!iso) return null;
  if (typeof iso === 'number') return iso;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

async function main() {
  const db = new Database(DB_PATH);
  // 幂等 UPSERT：主键冲突时更新，修正历史过期数据
  const upsert = db.prepare(`
    INSERT INTO id_mapping (canonical_0x, gecko_id, native_id, dex, network, created_at)
    VALUES (@canonical_0x, @gecko_id, @native_id, @dex, @network, @created_at)
    ON CONFLICT(canonical_0x) DO UPDATE SET
      gecko_id = excluded.gecko_id,
      native_id = excluded.native_id,
      dex = excluded.dex,
      network = excluded.network,
      created_at = excluded.created_at
  `);

  let ok = 0;
  for (const addr of POOLS) {
    try {
      const row = await fetchPool(addr);
      upsert.run(row);
      ok++;
      console.log(`✓ ${addr}`);
      console.log(`    gecko_id=${row.gecko_id}`);
      console.log(`    created_at=${row.created_at} (${row.created_at ? new Date(row.created_at * 1000).toISOString() : 'null'})`);
    } catch (err) {
      const status = err.response && err.response.status;
      console.error(`✗ ${addr} 失败 (status=${status || 'n/a'}): ${err.message}`);
    }
  }

  const count = db.prepare('SELECT COUNT(*) AS c FROM id_mapping').get().c;
  console.log(`\n完成：成功写入 ${ok}/${POOLS.length}，id_mapping 当前共 ${count} 行。`);
  db.close();
  if (ok < POOLS.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exitCode = 1;
});
