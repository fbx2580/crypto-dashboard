const express = require('express');
const axios = require('axios');
const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');
const router = express.Router();

// ─── defi.db 初始化（SQL 结构化查询 / 历史回测） ───
// 数据不再只存内存缓存：拉到新数据后同时写 SQL（defi_pools 历史快照表）
// 与 JSON（data/defi-pools.json 前端快照），进程重启数据不丢。
// 复用 db/index.js 的「被动 checkpoint 定时器」模式：WAL 模式下写入实际落
// 在 defi.db-wal 文件，主 defi.db 的 mtime 只在 checkpoint 时才更新；若不
// 定时被动 checkpoint，主 .db 文件 mtime 会长时间不更新，巡检脚本会误判
// 为「数据停滞」。因此每 5 分钟执行一次 wal_checkpoint(PASSIVE)。
const DATA_DIR = path.join(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'defi.db'));
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

// ─── 建历史快照表（保留历史，供回测） ───
db.exec(`
  CREATE TABLE IF NOT EXISTS defi_pools (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pool_id TEXT NOT NULL,
    pool_address TEXT,
    name TEXT,
    dex TEXT,
    network TEXT,
    base TEXT,
    quote TEXT,
    fee_tier TEXT,
    price_usd REAL,
    tvl_usd REAL,
    volume_24h_usd REAL,
    turnover REAL,
    tx_24h INTEGER,
    unique_addresses INTEGER,
    risk_score INTEGER,
    fake_liquidity INTEGER,
    reason TEXT,
    snapshot_ts INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_defi_pools_poolid ON defi_pools(pool_id);
  CREATE INDEX IF NOT EXISTS idx_defi_pools_snapshot ON defi_pools(snapshot_ts);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_defi_pools_dedup ON defi_pools(pool_address, network, snapshot_ts);
`);

// 批量 INSERT 预编译语句（历史快照：每次拉取新增一行）
const insertPool = db.prepare(`
  INSERT OR IGNORE INTO defi_pools (
    pool_id, pool_address, name, dex, network, base, quote, fee_tier,
    price_usd, tvl_usd, volume_24h_usd, turnover, tx_24h, unique_addresses,
    risk_score, fake_liquidity, reason, snapshot_ts
  ) VALUES (
    @pool_id, @pool_address, @name, @dex, @network, @base, @quote, @fee_tier,
    @price_usd, @tvl_usd, @volume_24h_usd, @turnover, @tx_24h, @unique_addresses,
    @risk_score, @fake_liquidity, @reason, @snapshot_ts
  )
`);

// ─── 被动 WAL checkpoint 定时器（照抄 db/index.js 模式） ───
const _checkpointTimer = setInterval(() => {
  try { db.pragma('wal_checkpoint(PASSIVE)'); } catch(e) {}
}, 5 * 60 * 1000);
if (_checkpointTimer.unref) _checkpointTimer.unref();

// ─── /llama 现有路由（前端 P2 才切换，保留） ───
let llamaCache = { data: null, time: 0 };
router.get('/llama', async (req, res) => {
  const minTvl = parseFloat(req.query.minTvl || '1000000');
  const limit = parseInt(req.query.limit || '50');
  if (llamaCache.data && Date.now() - llamaCache.time < 300000)
    return res.json({ ...llamaCache.data, pools: llamaCache.data.pools.slice(0, limit) });
  try {
    const r = await axios.get('https://yields.llama.fi/pools', { timeout: 10000 });
    const filtered = (r.data.data || []).filter(p => p.tvlUsd >= minTvl);
    llamaCache = { data: { pools: filtered }, time: Date.now() };
    res.json({ pools: filtered.slice(0, limit) });
  } catch(e) { res.json({ pools: [] }); }
});

// ─── /pools 新增路由（DeFi 池筛选数据接入 P1） ───
// 假流动性评分阈值（模块顶部常量，方便后续调）
const CACHE_TTL_MS = 60 * 1000;        // 60 秒 TTL
const SNAPSHOT_INTERVAL_MS = 60 * 1000;       // 固定 60 秒主动快照周期
const TURNOVER_HIGH = 10;             // 换手率 > 10x
const TURNOVER_EXTREME = 20;          // 换手率 > 20x
const AVG_TX_HIGH = 10000;            // 平均单笔 > $10,000
const MIN_ADDR_BIG = 50;              // 独立地址 < 50
const MIN_ADDR_TINY = 10;             // 独立地址 < 10
const VOL_TINY_ADDR = 100000;         // volume > $100,000
const RISK_THRESHOLD = 50;            // 合计 >= 50 判假流动性

const SOURCES = [
  {
    dex: 'uniswap_v3',
    network: 'ethereum',
    url: 'https://api.geckoterminal.com/api/v2/networks/eth/dexes/uniswap_v3/pools?per_page=20',
  },
  {
    dex: 'uniswap-v4-ethereum',
    network: 'ethereum',
    url: 'https://api.geckoterminal.com/api/v2/networks/eth/dexes/uniswap-v4-ethereum/pools?per_page=20',
  },
  {
    dex: 'pancakeswap-v3-ethereum',
    network: 'ethereum',
    url: 'https://api.geckoterminal.com/api/v2/networks/eth/dexes/pancakeswap-v3-ethereum/pools?per_page=20',
  },
  {
    dex: 'uniswap-bsc',
    network: 'bsc',
    url: 'https://api.geckoterminal.com/api/v2/networks/bsc/dexes/uniswap-bsc/pools?per_page=20',
  },
  {
    dex: 'pancakeswap-v3-bsc',
    network: 'bsc',
    url: 'https://api.geckoterminal.com/api/v2/networks/bsc/dexes/pancakeswap-v3-bsc/pools?per_page=20',
  },
  {
    dex: 'uniswap-v4-bsc',
    network: 'bsc',
    url: 'https://api.geckoterminal.com/api/v2/networks/bsc/dexes/uniswap-v4-bsc/pools?per_page=20',
  },
];

const SORT_KEY = {
  turnover: 'turnover',
  volume: 'volume_24h_usd',
  tvl: 'tvl_usd',
  txs: 'tx_24h',
  addresses: 'unique_addresses',
};

let poolsCache = { data: null, time: 0 };
let snapshotInFlight = null;   // 并发去重：同一时刻只允许一个「拉取+落盘」在飞

const r2 = n => Math.round(n * 100) / 100;
const r4 = n => Math.round(n * 10000) / 10000;
const r6 = n => Math.round(n * 1000000) / 1000000;

// 从 name（形如 "USDC / WETH 0.01%"）解析费率与 base/quote
function normalize(pool, dex, network) {
  const a = pool.attributes || {};
  const rawName = a.name || '';

  // 费率：提取 name 末尾百分比
  const feeMatch = rawName.match(/([\d.]+)%\s*$/);
  const fee_tier = feeMatch ? feeMatch[1] + '%' : null;

  // base/quote：去掉费率后缀后按 " / " 分割
  const tokenPart = feeMatch ? rawName.slice(0, feeMatch.index).trim() : rawName.trim();
  const parts = tokenPart.split('/').map(s => (s || '').trim()).filter(Boolean);
  const base = parts[0] || '';
  const quote = parts[1] || '';

  const vol = parseFloat(a.volume_usd && a.volume_usd.h24) || 0;
  const tvl = parseFloat(a.reserve_in_usd) || 0;
  const t = (a.transactions && a.transactions.h24) || {};
  const tx = (t.buys || 0) + (t.sells || 0);
  const addr = (t.buyers || 0) + (t.sellers || 0);
  const turnover = tvl > 0 ? vol / tvl : 0;

  // 自研假流动性启发式评分
  let risk = 0;
  const reason = [];
  if (turnover > TURNOVER_EXTREME) { risk += 50; reason.push('换手率异常'); }
  else if (turnover > TURNOVER_HIGH) { risk += 30; reason.push('换手率异常'); }

  const avgTx = tx > 0 ? vol / tx : 0;
  if (tx > 0 && avgTx > AVG_TX_HIGH && addr < MIN_ADDR_BIG) { risk += 30; reason.push('大单刷量'); }

  if (addr < MIN_ADDR_TINY && vol > VOL_TINY_ADDR) { risk += 30; reason.push('极少地址对倒'); }

  risk = Math.min(risk, 100);
  const fake_liquidity = risk >= RISK_THRESHOLD;

  return {
    id: pool.id || '',
    pool_address: a.address || '',
    name: base && quote ? `${base}/${quote}` : rawName,
    dex,
    network,
    base,
    quote,
    fee_tier,
    price_usd: r6(parseFloat(a.base_token_price_usd) || 0),
    tvl_usd: r2(tvl),
    volume_24h_usd: r2(vol),
    turnover: r4(turnover),
    tx_24h: tx,
    unique_addresses: addr,
    risk_score: risk,
    fake_liquidity,
    reason,
  };
}

// 拉取 + 归一化 + SQL/JSON 双写。
// 用 snapshotInFlight 共享同一个 in-flight Promise：并发调用（多个 /pools 请求、
// 或定时器与请求撞车）只会触发一次拉取和一次落盘，杜绝「同次采集重复写入」
// 造成的 6ms 级重复快照。定时器与请求都走这里，拉取逻辑只此一份。
async function snapshotNow() {
  if (snapshotInFlight) return snapshotInFlight;
  snapshotInFlight = (async () => {
    const results = await Promise.allSettled(
      SOURCES.map(s => axios.get(s.url, { timeout: 15000 }))
    );
    const pools = [];
    results.forEach((r, i) => {
      if (r.status === 'fulfilled' && r.value && r.value.data) {
        const meta = SOURCES[i];
        (r.value.data.data || []).forEach(p => pools.push(normalize(p, meta.dex, meta.network)));
      }
    });
    // 至少一个源成功才缓存，避免把空结果缓存 60 秒
    if (pools.length > 0) {
      poolsCache = { data: pools, time: Date.now() };

      // ─── SQL + JSON 双写（仅在成功拉到新数据时触发） ───
      const snapshotTs = Date.now();
      try {
        const writeTxn = db.transaction(() => {
          for (const p of pools) {
            insertPool.run({
              pool_id: p.id,
              pool_address: p.pool_address,
              name: p.name,
              dex: p.dex,
              network: p.network,
              base: p.base,
              quote: p.quote,
              fee_tier: p.fee_tier,
              price_usd: p.price_usd,
              tvl_usd: p.tvl_usd,
              volume_24h_usd: p.volume_24h_usd,
              turnover: p.turnover,
              tx_24h: p.tx_24h,
              unique_addresses: p.unique_addresses,
              risk_score: p.risk_score,
              fake_liquidity: p.fake_liquidity ? 1 : 0,
              reason: JSON.stringify(p.reason),
              snapshot_ts: snapshotTs,
            });
          }
        });
        writeTxn();
      } catch (e) {
        // 双写失败不阻断响应，仅静默跳过
      }
      try {
        fs.writeFileSync(
          path.join(__dirname, '..', 'data', 'defi-pools.json'),
          JSON.stringify({ updated: Date.now(), total: pools.length, pools }, null, 2)
        );
      } catch (e) {
        // JSON 快照失败不阻断响应
      }
    }
    return pools;
  })();
  try {
    return await snapshotInFlight;
  } finally {
    snapshotInFlight = null;
  }
}

// 请求路径：先走 60 秒内存缓存，缓存过期才触发一次快照
async function getPools() {
  if (poolsCache.data && Date.now() - poolsCache.time < CACHE_TTL_MS) return poolsCache.data;
  return snapshotNow();
}

// ─── 固定周期主动快照定时器（每 60 秒，与请求触发完全解耦） ───
// 无人访问 /pools 也照常拉取 + 双写落盘，保证回测所需的快照间隔稳定在 60 秒
// 量级，不再从 7 分钟到 7.5 小时乱跳。.unref()：不阻止一次性脚本/进程正常退出；
// 常驻 server 进程会保持其存活。
const _snapshotTimer = setInterval(() => {
  snapshotNow().catch(() => {
    // 主动快照失败静默，下个周期再试；不因单次网络抖动影响常驻进程
  });
}, SNAPSHOT_INTERVAL_MS);
if (_snapshotTimer.unref) _snapshotTimer.unref();

router.get('/pools', async (req, res) => {
  const dex = (req.query.dex || 'all').toLowerCase();
  const sort = (req.query.sort || 'turnover').toLowerCase();
  const minTvl = parseFloat(req.query.minTvl != null ? req.query.minTvl : '10000') || 0;
  const minTurnover = parseFloat(req.query.minTurnover != null ? req.query.minTurnover : '0') || 0;
  const limit = Math.max(1, Math.min(parseInt(req.query.limit || '50') || 50, 200));
  const fakeOnly = req.query.fakeOnly === 'true' || req.query.fakeOnly === '1';

  let pools;
  try {
    pools = await getPools();
  } catch (e) {
    return res.json({ updated: Date.now(), total: 0, pools: [] });
  }

  let filtered = pools;
  if (dex !== 'all') filtered = filtered.filter(p => p.dex === dex);
  filtered = filtered.filter(p => p.tvl_usd >= minTvl && p.turnover >= minTurnover);
  if (fakeOnly) filtered = filtered.filter(p => p.fake_liquidity === true);

  const sortKey = SORT_KEY[sort] || 'turnover';
  filtered.sort((a, b) => (b[sortKey] || 0) - (a[sortKey] || 0));

  const sliced = filtered.slice(0, limit);
  res.json({ updated: Date.now(), total: filtered.length, pools: sliced });
});

module.exports = router;
