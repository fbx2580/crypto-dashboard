#!/usr/bin/env node
/**
 * build-exchange-labels.js — 从 wallet-attribution 仓库的归一化 JSON 生成交易所标签快照
 *
 * 输入：wallet-attribution 仓库 data/ethereum.json、data/bitcoin.json（category=exchange）
 * 输出：data/labels/exchange_addresses.json（按链分桶：eth / btc）
 *
 * 用法：
 *   node scripts/build-exchange-labels.js /path/to/wallet-attribution
 *   （缺省在 /tmp/wallet-attribution 查找，找不到则提示先 clone）
 *
 * 说明：
 *   - eth 桶 = ethereum 链 exchange 分类全部地址（ETH/USDT/USDC 共用），key 统一小写
 *   - btc 桶 = bitcoin 链 exchange 分类全部地址，key 保持原样（BTC 大小写敏感）
 *   - name = 归一化后的实体名；tag = 原始 label
 *   - 幂等：每次重跑都会从源 JSON 全量重建快照
 */
const fs = require('fs');
const path = require('path');

const arg = process.argv[2] || '/tmp/wallet-attribution';
const SRC = arg.replace(/\/$/, '');

// 实体名 → 展示名（归一化，让前端标签干净一致）
const NAME_MAP = {
  'binance': '币安',
  'coinbase': 'Coinbase',
  'okx (okex)': 'OKX',
  'okx': 'OKX',
  'huobi': '火币',
  'htx (huobi)': '火币',
  'htx': '火币',
  'kraken': 'Kraken',
  'bitfinex': 'Bitfinex',
  'kucoin': 'KuCoin',
  'bitget': 'Bitget',
  'gate.io': 'Gate.io',
  'gate': 'Gate.io',
  'bybit': 'Bybit',
  'upbit': 'Upbit',
  'gemini': 'Gemini',
  'poloniex': 'Poloniex',
  'mexc': 'MEXC',
  'bithumb': 'Bithumb',
  'deribit': 'Deribit',
  'ftx': 'FTX',
  'nexo': 'Nexo',
  'coinex': 'CoinEx',
  'bitstamp': 'Bitstamp',
  'korbit': 'Korbit',
  'bittrex': 'Bittrex',
  'btse': 'BTSE',
  'biconomy': 'Biconomy',
  'crypto.com': 'Crypto.com',
};

function normalizeName(entity) {
  if (!entity) return '交易所';
  const key = entity.trim().toLowerCase();
  if (NAME_MAP[key]) return NAME_MAP[key];
  // 其余实体：首字母大写，其余保持原样
  return entity.charAt(0).toUpperCase() + entity.slice(1);
}

function title(str) {
  if (!str) return str;
  return str.charAt(0).toUpperCase() + str.slice(1);
}

function loadJSON(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function main() {
  const ethPath = path.join(SRC, 'data', 'ethereum.json');
  const btcPath = path.join(SRC, 'data', 'bitcoin.json');
  if (!fs.existsSync(ethPath) || !fs.existsSync(btcPath)) {
    console.error('[build-exchange-labels] 找不到源数据：', ethPath, btcPath);
    console.error('请先：git clone --depth 1 https://github.com/prettydeath/wallet-attribution.git /tmp/wallet-attribution');
    process.exit(1);
  }

  const ethAll = loadJSON(ethPath);
  const btcAll = loadJSON(btcPath);

  const eth = {};
  for (const r of ethAll) {
    if (r.category !== 'exchange') continue;
    const addr = (r.address || '').toLowerCase();
    if (!addr) continue;
    if (eth[addr]) continue; // 去重，保留首个
    eth[addr] = { name: normalizeName(r.entity), tag: r.label || r.entity || 'exchange' };
  }

  const btc = {};
  for (const r of btcAll) {
    if (r.category !== 'exchange') continue;
    const addr = (r.address || '').trim();
    if (!addr) continue;
    if (btc[addr]) continue;
    btc[addr] = { name: normalizeName(r.entity), tag: r.label || r.entity || 'exchange' };
  }

  // ── 种子地址（原 whale-monitor.js:19 硬编码 8 前缀对应的知名交易所热钱包，
  //    用精确完整地址写死，确保即使未来源数据变动这些核心地址也始终在库）──
  const seeds = {
    eth: {
      // 币安热钱包（原 28c6 前缀）
      '0x28c6c06298d514db089934071355e5743bf21d60': { name: '币安', tag: 'Binance 热钱包' },
      // Coinbase 10（原 f977 前缀指向的 Coinbase 热钱包）
      '0xf977814e90da44bfa03b6295a0616a897441acec': { name: 'Coinbase', tag: 'Coinbase 10' },
    },
    btc: {},
  };
  for (const [addr, meta] of Object.entries(seeds.eth)) {
    eth[addr] = meta; // 种子覆盖（若源数据里实体名不同，以种子为准）
  }
  for (const [addr, meta] of Object.entries(seeds.btc)) {
    btc[addr] = meta;
  }

  const out = {
    updated: Math.floor(Date.now() / 1000),
    version: 3,
    source: 'wallet-attribution (ethereum+bitcoin exchange) + seed-manual',
    counts: { eth: Object.keys(eth).length, btc: Object.keys(btc).length },
    eth,
    btc,
  };

  const outDir = path.join(__dirname, '..', 'data', 'labels');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'exchange_addresses.json');
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log('[build-exchange-labels] ✅ 已生成', outPath);
  console.log('  eth 桶:', out.counts.eth, '地址');
  console.log('  btc 桶:', out.counts.btc, '地址');
  console.log('  合计:', out.counts.eth + out.counts.btc);
}

main();
