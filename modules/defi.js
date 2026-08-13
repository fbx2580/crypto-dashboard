const express = require('express');
const axios = require('axios');
const router = express.Router();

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
const CACHE_TTL_MS = 5 * 60 * 1000;   // 5 分钟 TTL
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
    url: 'https://api.geckoterminal.com/api/v2/networks/eth/dexes/uniswap_v3/pools?per_page=100',
  },
  {
    dex: 'pancakeswap-v3-bsc',
    network: 'bsc',
    url: 'https://api.geckoterminal.com/api/v2/networks/bsc/dexes/pancakeswap-v3-bsc/pools?per_page=100',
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

// 拉取并缓存「归一化 + 派生后的全量池列表（未过滤未排序）」
async function getPools() {
  if (poolsCache.data && Date.now() - poolsCache.time < CACHE_TTL_MS) return poolsCache.data;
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
  // 至少一个源成功才缓存，避免把空结果缓存 5 分钟
  if (pools.length > 0) poolsCache = { data: pools, time: Date.now() };
  return pools;
}

router.get('/pools', async (req, res) => {
  const dex = (req.query.dex || 'all').toLowerCase();
  const sort = (req.query.sort || 'turnover').toLowerCase();
  const minTvl = parseFloat(req.query.minTvl != null ? req.query.minTvl : '10000') || 0;
  const minTurnover = parseFloat(req.query.minTurnover != null ? req.query.minTurnover : '0') || 0;
  const limit = Math.max(1, Math.min(parseInt(req.query.limit || '50') || 50, 200));

  let pools;
  try {
    pools = await getPools();
  } catch (e) {
    return res.json({ updated: Date.now(), total: 0, pools: [] });
  }

  let filtered = pools;
  if (dex !== 'all') filtered = filtered.filter(p => p.dex === dex);
  filtered = filtered.filter(p => p.tvl_usd >= minTvl && p.turnover >= minTurnover);

  const sortKey = SORT_KEY[sort] || 'turnover';
  filtered.sort((a, b) => (b[sortKey] || 0) - (a[sortKey] || 0));

  const sliced = filtered.slice(0, limit);
  res.json({ updated: Date.now(), total: filtered.length, pools: sliced });
});

module.exports = router;
