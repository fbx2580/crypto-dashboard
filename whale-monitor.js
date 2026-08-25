// whale-monitor.js — 鲸鱼大额转账监控（bounded one-shot，适配 rt-daemon.js 30s spawn 调度）
// 修复记录 2026-08-10:
//   - 移除内部 setInterval 常驻循环，改为 one-shot 全链扫描→落盘→exit(0)
//   - Etherscan API 调用加入指数退避重试（3次，429/网络错误）
//   - 与 rt-daemon.js whaleLoop 30s 间隔对齐，月 API 调用量在 Etherscan 免费配额内
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const apiMon = require('./api-monitor');
try { apiMon.wrapAxios(axios); } catch(e){}

const DATA_DIR = path.join(__dirname, 'public', 'data', 'whale');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const CACHE_FILE = path.join(DATA_DIR, 'transfers.json');

let ETHERSCAN_KEY = '';
try { ETHERSCAN_KEY = fs.readFileSync(path.join(__dirname, 'secrets', 'etherscan.key'), 'utf8').trim().split('\n').filter(l => !l.startsWith('#') && l.trim())[0] || ''; } catch(e) {}

// P0：交易所识别改为完整地址精确匹配（lib/exchange-labels.js），替代原 8 前缀模糊匹配
const { lookupEx } = require('./lib/exchange-labels');
// 兼容旧 getEx(addr)：返回交易所名（字符串）或 null（ETH/USDT/USDC 共用 eth 桶）
function getEx(addr) {
  const hit = lookupEx(addr, 'eth');
  return hit ? hit.name : null;
}
// 方向判定：from/to 两侧是否命中交易所的笛卡尔积
function deriveDirection(exFrom, exTo) {
  if (exFrom && exTo) return 'exchange-exchange';
  if (exFrom) return 'out';
  if (exTo) return 'in';
  return 'wallet-wallet';
}

const ETHERSCAN_V2 = 'https://api.etherscan.io/v2/api';

// ─── 指数退避 HTTP GET 重试（Etherscan 429 / 网络错误）───
// 对齐 eth-monitor.js call() 模式：最多 3 次重试，1s→2s→4s + jitter
async function fetchWithRetry(url, options = {}, maxRetries = 3) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const r = await axios.get(url, { ...options, timeout: options.timeout || 10000 });
      return r;
    } catch (e) {
      const status = e.response?.status;
      const is429 = status === 429;
      const isNetErr = !e.response && (
        e.code === 'ECONNABORTED' || e.code === 'ETIMEDOUT' ||
        e.code === 'ECONNRESET' || e.code === 'ENOTFOUND'
      );

      if (attempt < maxRetries && (is429 || isNetErr)) {
        const baseMs = is429 ? 1000 : 500;
        const wait = Math.pow(2, attempt) * baseMs + Math.random() * baseMs;
        const reason = is429 ? '429 限流' : (e.code || '网络错误');
        console.log(`[whale] ⚠ ${reason} → ${Math.round(wait)}ms 后退避 (${attempt+1}/${maxRetries})`);
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      throw e;
    }
  }
}

// ─── USDT/USDC 转账（Etherscan V2 tokentx）───
async function fetchTokenTxs(contract, decimals, minVal, chain) {
  const txs = [];
  if (!ETHERSCAN_KEY) return txs;
  try {
    const url = ETHERSCAN_V2 + '?chainid=1&module=account&action=tokentx&contractaddress=' + contract + '&sort=desc&apikey=' + ETHERSCAN_KEY;
    const r = await fetchWithRetry(url, { timeout: 10000 });
    if (r.data && r.data.status === '1' && r.data.result) {
      for (const tx of r.data.result) {
        const val = parseFloat(tx.value) / Math.pow(10, decimals);
        if (val > minVal) {
          const exFrom = getEx(tx.from);
          const exTo = getEx(tx.to);
          txs.push({c:chain, val:parseFloat(val.toFixed(2)), hash:tx.hash, ts:parseInt(tx.timeStamp)||Math.floor(Date.now()/1000), from:tx.from, to:tx.to, exFrom, exTo, direction:deriveDirection(exFrom, exTo)});
        }
      }
    }
  } catch(e) {
    console.error('[whale] fetchTokenTxs', chain, '失败:', e.message?.slice(0,60)||e);
  }
  return txs;
}

// ─── 原生 ETH 大额转账（Etherscan V2 proxy eth_getBlockByNumber）───
async function scanEthBlock() {
  if (!ETHERSCAN_KEY) return [];
  const txs = [];
  try {
    const r = await fetchWithRetry(ETHERSCAN_V2 + '?chainid=1&module=proxy&action=eth_getBlockByNumber&tag=latest&boolean=true&apikey=' + ETHERSCAN_KEY, { timeout: 8000 });
    if (!r.data || !r.data.result) return txs;
    const block = r.data.result;
    let ts = parseInt(block.timestamp, 16);
    if (!ts || isNaN(ts)) ts = Math.floor(Date.now()/1000);
    for (const t of (block.transactions || [])) {
      const val = parseInt(t.value, 16) / 1e18;
      if (val > 800 && t.from && t.to) {
        const exFrom = getEx(t.from);
        const exTo = getEx(t.to);
        txs.push({c:'ETH', val:parseFloat(val.toFixed(0)), hash:t.hash, ts, from:t.from, to:t.to, exFrom, exTo, direction:deriveDirection(exFrom, exTo)});
      }
    }
  } catch(e) { console.error('[whale] ETH区块扫描失败:', e.message?.slice(0,60)||e); }
  return txs;
}

// ─── BTC 最新区块大额转账（mempool.space，用块哈希查）───
async function scanBtcBlock() {
  const txs = [];
  try {
    const h = await fetchWithRetry('https://mempool.space/api/blocks/tip/height', { timeout: 5000 });
    const blk = await fetchWithRetry('https://mempool.space/api/block-height/' + parseInt(h.data), { timeout: 8000 });
    const hash = blk.data.trim();
    // P1：翻页拉前 4 页（start_index 0/25/50/75，每页 25 条）合并约 100 笔，避免单页 25 条漏扫大额转账
    const blockTxs = [];
    const seenTxids = new Set();        // 跨页去重：4 页之间可能存在重叠，同一 txid 只保留第一条
    for (const start of [0, 25, 50, 75]) {
      const pageRes = await fetchWithRetry('https://mempool.space/api/block/' + hash + '/txs/' + start, { timeout: 10000 });
      // 明确判断响应是否为数组：是数组才继续，否则视为端点异常，立即停止翻页
      const page = Array.isArray(pageRes?.data) ? pageRes.data : null;
      if (!page) break;                 // 端点格式异常（非数组），立即停止翻页
      for (const tx of page) {
        if (!seenTxids.has(tx.txid)) {  // 去重：跳过与前面页重复的交易
          seenTxids.add(tx.txid);
          blockTxs.push(tx);
        }
      }
      if (page.length < 25) break;      // 最后一页不足 25 条，说明已到区块末尾
    }
    
    for (const tx of blockTxs.slice(0, 100)) {
      let val = 0;
      for (const vout of (tx.vout || [])) val += (vout.value || 0);
      val = val / 1e8;
      if (val <= 25) continue;
      
      // P2：遍历完整 vin/vout，任一输入/输出命中交易所即判定侧属交易所
      const inputs = (tx.vin || []).map(v => v.prevout?.scriptpubkey_address).filter(Boolean);
      const outputs = (tx.vout || []).map(o => o.scriptpubkey_address).filter(Boolean);
      const fromSide = inputs.find(a => lookupEx(a, 'btc')) || null;
      const toSide = outputs.find(a => lookupEx(a, 'btc')) || null;
      const exFrom = fromSide ? fromSide.name : '';
      const exTo = toSide ? toSide.name : '';
      const from = inputs[0] || 'unknown';   // 展示仍取第一个
      const to = outputs[0] || 'unknown';
      const ts = tx.status?.block_time || Math.floor(Date.now()/1000);
      txs.push({c:'BTC', val:parseFloat(val.toFixed(5)), hash:tx.txid, ts, from, to, exFrom, exTo, direction:deriveDirection(exFrom, exTo)});
    }
  } catch(e) { /* rate limit - wait for next cycle */ }
  return txs;
}

// ─── 缓存写入（增量追加，500 上限）───
function updateCache(fresh) {
  if (!fresh.length) return;
  let old = [];
  try { old = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')).transfers || []; } catch(e) {}
  const seen = new Set(old.map(t => t.hash));
  for (const t of fresh) {
    if (!seen.has(t.hash)) { old.unshift(t); seen.add(t.hash); }
  }
  fs.writeFileSync(CACHE_FILE, JSON.stringify({updated:Date.now(), transfers:old.slice(0,500)}, null, 2));
  // P0: 写 SQLite
  try { require('./data-store').save('whale', fresh, 'hash'); } catch(e) {}
  // P2: 按日归档
  try { const { archive } = require('./archive-manager'); archive('whale', fresh, 'hash'); } catch(e) {}
  
  // 同步写 SQLite（主存储）
  try {
    const db = require('./db');
    const insert = db.prepare('INSERT OR IGNORE INTO whale_transfers (chain, value, hash, ts, from_addr, to_addr, ex_from, ex_to, direction) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const tx = db.transaction((items) => {
      for (const t of items) {
        insert.run(t.c || '', t.val || 0, t.hash, t.ts || Math.floor(Date.now()/1000), t.from || '', t.to || '', t.exFrom || '', t.exTo || '', t.direction || deriveDirection(t.exFrom, t.exTo));
      }
    });
    tx(fresh);
  } catch(e) {}
}

// ─── 启动（bounded one-shot：全链扫描→落盘→exit，由 rt-daemon.js 30s 调度）───
if (require.main === module) {
  const START_TS = Date.now();
  console.log('[whale] 🐋 one-shot 全链扫描启动');

  (async () => {
    const res = await Promise.allSettled([
      scanEthBlock(),
      fetchTokenTxs('0xdAC17F958D2ee523a2206206994597C13D831ec7', 6, 1500000, "USDT"),
      fetchTokenTxs('0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 6, 1500000, "USDC"),
      scanBtcBlock(),
    ]);
    const fresh = [];
    for (const r of res) { if (r.status === 'fulfilled') fresh.push(...r.value); }
    if (fresh.length) {
      updateCache(fresh);
      const labels = ['ETH', 'USDT', 'USDC', 'BTC'];
      const counts = [];
      for (let i = 0; i < 4; i++) {
        const r = res[i];
        if (r.status === 'fulfilled') counts.push(`${labels[i]}:${r.value.length}`);
      }
      console.log('[whale] ✅ one-shot 完成:', counts.join(' '), `(用时${Date.now()-START_TS}ms)`);
    } else {
      console.log('[whale] ⏳ one-shot 完成: 无新转账 (用时', Date.now()-START_TS, 'ms)');
    }
    process.exit(0);
  })().catch(e => {
    console.error('[whale] ❌ 致命错误:', e.message?.slice(0, 100) || e);
    process.exit(1);
  });
}

module.exports = { scanAll: async () => {} };
