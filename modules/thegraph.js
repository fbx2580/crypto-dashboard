// ─── The Graph (Uniswap V3 / Ethereum) 历史数据接入层 ───
// 用途：从 The Graph 官方 Uniswap V3 subgraph 拉取 poolHourDatas / poolDayDatas，
//       落库到 dashboard.db 的 pool_axis（时变历史层，UNIQUE(pool_id,timeframe,time) 幂等）。
//
// 关键实测结论（2026-08-16，见 DEFI_QUANT_DATA_INGESTION_PLAN.md 第 10 节）：
//   1. 本 subgraph 的 Pool.id 是「带 0x 前缀的小写地址」，与 Gecko 的 pool_address
//      （0x 前缀、小写）完全一致 → join key = toLowerCase() 且保留 0x 前缀。
//      注意：方案文档第 7 节写的是「去 0x 前缀」，但实测本 subgraph 保留 0x，故此处
//      按实测为准，toPoolKey() 保留 0x 前缀，直接与 Pool.id 对齐。
//   2. poolHourDatas 的时间字段是 periodStartUnix；poolDayDatas 的时间字段是 date
//      （两者字段名不同，是官方 schema 的历史遗留差异）。
//   3. 所有数值字段（tvlUSD/feesUSD/volumeUSD/open/close/high/low）都以字符串返回
//      （BigDecimal/BigInt 序列化），需 parseFloat 归一化。
//   4. Pool.feeTier 是字符串整数（"100"/"500"/"3000"/"10000"，单位 1e-6），
//      入库 pool_meta.fee_tier 需 feeTierToPct() 转为 "0.01%"/"0.05%"/"0.3%"/"1%"。
//   5. liquidity / sqrtPrice 是 BigInt 序列化字符串（sqrtPrice 为 Q64.96 定点数），
//      必须原样保留字符串（TEXT）入库，禁止 parseFloat/Number（会精度丢失）。
//
// 免责：本模块只封装查询/分页/退避，不持有长连接、不启动定时器，一次进程即用即走。
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const SUBGRAPH_ID = '5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV';
const KEY_PATH = path.join(__dirname, '..', 'secrets', 'thegraph.key');
const PAGE_SIZE = 1000;      // The Graph 单次查询上限
const MAX_PAGES = 2000;      // 兜底：防止异常数据导致死循环

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── 归一化工具 ───

// join key：小写 + 去/补 0x 前缀（保留 0x，直接对齐本 subgraph 的 Pool.id）
function toPoolKey(address) {
  if (!address) return '';
  let a = String(address).trim().toLowerCase();
  if (!a.startsWith('0x')) a = '0x' + a;
  return a;
}

// feeTier 整数（"100"/500/3000/10000，单位 1e-6）→ 百分比字符串 "0.01%"/"0.05%"/"0.3%"/"1%"
const FEE_TIER_PCT = {
  100: '0.01%', 500: '0.05%', 3000: '0.3%', 10000: '1%',
};
function feeTierToPct(feeTier) {
  const n = parseInt(feeTier, 10);
  if (FEE_TIER_PCT[n]) return FEE_TIER_PCT[n];
  if (Number.isFinite(n)) return (n / 10000).toString() + '%';
  return null;
}

// 字符串数值 → number（null/空 保持 null）
function num(v) {
  if (v == null || v === '') return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

// 大整数定点数（liquidity / sqrtPrice）→ 原样字符串（null/空 保持 null），禁止转 number
function str(v) {
  if (v == null || v === '') return null;
  return String(v);
}

// ─── 密钥读取 ───
function readKey() {
  const raw = fs.readFileSync(KEY_PATH, 'utf8').trim();
  if (!raw) throw new Error('The Graph key 为空：' + KEY_PATH);
  return raw;
}

// ─── 单次 GraphQL POST + 429/5xx 退避 ───
let _keyCache = null;
function endpoint() {
  if (!_keyCache) _keyCache = readKey();
  return `https://gateway.thegraph.com/api/${_keyCache}/subgraphs/id/${SUBGRAPH_ID}`;
}

async function post(query, variables, retries = 5) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await axios.post(
        endpoint(),
        { query, variables },
        { timeout: 30000, headers: { 'Content-Type': 'application/json' } }
      );
      const data = res.data;
      if (data && Array.isArray(data.errors) && data.errors.length > 0) {
        throw new Error('GraphQL error: ' + JSON.stringify(data.errors));
      }
      return data && data.data ? data.data : {};
    } catch (e) {
      lastErr = e;
      const status = e.response ? e.response.status : 0;
      // 429 / 5xx / 403 网关限流 → 指数退避 + 尊重 Retry-After
      if (status === 429 || status === 403 || status === 502 || status === 503 || status === 504) {
        const retryAfter = parseInt((e.response && e.response.headers && e.response.headers['retry-after']) || '0', 10);
        const wait = retryAfter > 0
          ? retryAfter * 1000
          : Math.min(60000, 1000 * Math.pow(2, attempt));
        await sleep(wait + Math.random() * 400);
        continue;
      }
      // 其它错误：短退避后重试
      if (attempt < retries) {
        await sleep(500 * Math.pow(2, attempt));
        continue;
      }
    }
  }
  throw lastErr || new Error('The Graph 请求失败');
}

// ─── 归一化（字段名到 pool_axis 字段） ───
function normalizeRow(r) {
  return {
    open: num(r.open),
    high: num(r.high),
    low: num(r.low),
    close: num(r.close),
    volume_usd: num(r.volumeUSD),
    tvl_usd: num(r.tvlUSD),
    fees_usd: num(r.feesUSD),
    liquidity: str(r.liquidity),       // BigInt 字符串，保持原样（X96 相关精度），禁止转 number
    sqrt_price: str(r.sqrtPrice),      // Q64.96 定点数字符串，保持原样，禁止转 number
  };
}

// 通用分页拉取：field=时间字段名，返回 [{time, open, high, low, close, volume_usd, tvl_usd, fees_usd, liquidity, sqrt_price}]
async function fetchByField(entity, field, poolKey, gte, opts = {}) {
  const out = [];
  let cursor = gte || 0;
  let pages = 0;
  const pageSize = Math.min(opts.first || PAGE_SIZE, PAGE_SIZE);

  while (pages < MAX_PAGES) {
    const query = `
      query($pool: String!, $gte: Int!, $first: Int!) {
        ${entity}(first: $first, where: { pool: $pool, ${field}_gte: $gte }, orderBy: ${field}, orderDirection: asc) {
          ${field} tvlUSD feesUSD volumeUSD open close high low liquidity sqrtPrice
        }
      }`;
    const data = await post(query, { pool: poolKey, gte: cursor, first: pageSize });
    const batch = (data[entity] || []);
    for (const r of batch) {
      const t = parseInt(r[field], 10);
      if (!Number.isFinite(t)) continue;
      out.push({ time: t, ...normalizeRow(r) });
    }
    pages++;
    if (batch.length < pageSize) break;      // 已到最新数据
    // 下一页游标：当前页最后一条时间 + 1，避免重复取边界桶
    const last = batch[batch.length - 1];
    cursor = parseInt(last[field], 10) + 1;
  }
  // 按时间升序去重（同 time 仅保留最后一条，防御边界重复）
  const map = new Map();
  for (const r of out) map.set(r.time, r);
  return Array.from(map.values()).sort((a, b) => a.time - b.time);
}

// 小时级：periodStartUnix
async function fetchPoolHourDatas(poolKey, gte = 0, opts = {}) {
  return fetchByField('poolHourDatas', 'periodStartUnix', toPoolKey(poolKey), gte, opts);
}

// 日级：date（注意字段名与小时级不同）
async function fetchPoolDayDatas(poolKey, gte = 0, opts = {}) {
  return fetchByField('poolDayDatas', 'date', toPoolKey(poolKey), gte, opts);
}

// 冒烟验证：查单个 Pool 实体是否非空（返回 Pool 基础信息或 null）
async function fetchPool(poolKey) {
  const query = `
    query($id: String!) {
      pool(id: $id) {
        id
        feeTier
        createdAtTimestamp
        token0 { id symbol decimals }
        token1 { id symbol decimals }
        totalValueLockedUSD
      }
    }`;
  const data = await post(query, { id: toPoolKey(poolKey) });
  return data.pool || null;
}

module.exports = {
  SUBGRAPH_ID,
  toPoolKey,
  feeTierToPct,
  fetchPool,
  fetchPoolHourDatas,
  fetchPoolDayDatas,
  post,
};
