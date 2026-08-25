/**
 * exchange-labels.js — 交易所地址标签库加载器（P0）
 *
 * 读取 data/labels/exchange_addresses.json（按链分桶：eth / btc），
 * require 时构建内存 Map，命中 O(1)。对外只暴露 lookupEx(addr, chain)。
 *
 * 约定：
 *   - chain 缺省 = 'eth'
 *   - eth 桶：ETH / USDT / USDC 共用（都是 0x 前缀 40 hex），key 统一 toLowerCase()
 *   - btc 桶：key 保持原样（BTC 地址 base58/bech32 大小写敏感）
 *   - 命中返回 { name, tag }，未命中返回 null
 *
 * 以后接 Whale Alert（BTC $30 付费接口）只需在本模块 lookupEx 里加一个数据源
 * 分支（如：本地库未命中时再查外部源），不要在任何调用点写死付费调用。
 */
const fs = require('fs');
const path = require('path');

const LABELS_FILE = path.join(__dirname, '..', 'data', 'labels', 'exchange_addresses.json');

function buildMaps() {
  const ethMap = new Map();
  const btcMap = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(LABELS_FILE, 'utf8'));
    if (raw.eth) {
      for (const [addr, meta] of Object.entries(raw.eth)) {
        ethMap.set(addr.toLowerCase(), meta);
      }
    }
    if (raw.btc) {
      for (const [addr, meta] of Object.entries(raw.btc)) {
        btcMap.set(addr, meta); // 保持原样
      }
    }
  } catch (e) {
    console.error('[exchange-labels] 读取标签库失败:', e.message);
  }
  return { ethMap, btcMap };
}

const { ethMap, btcMap } = buildMaps();

/**
 * 查询地址是否属于已知交易所
 * @param {string} addr 地址
 * @param {string} chain 链标识：'eth'（默认，含 ETH/USDT/USDC）或 'btc'
 * @returns {{ name: string, tag: string } | null}
 */
function lookupEx(addr, chain = 'eth') {
  if (!addr) return null;
  const key = String(addr);
  if (chain === 'btc') {
    return btcMap.get(key) || null;
  }
  return ethMap.get(key.toLowerCase()) || null;
}

/** 兼容旧 getEx(addr) 调用点：只返回交易所名（或 null） */
function getExName(addr, chain = 'eth') {
  const hit = lookupEx(addr, chain);
  return hit ? hit.name : null;
}

module.exports = { lookupEx, getExName, LABELS_FILE, stats: () => ({ eth: ethMap.size, btc: btcMap.size }) };
