// ─── 币安行情信号模块 ───
const express = require('express');
const axios = require('axios');
const path = require('path');
const fs = require('fs');
const router = express.Router();

const MAJOR_PAIRS = ['BTCUSDT','ETHUSDT','BNBUSDT','SOLUSDT','XRPUSDT','DOGEUSDT','ADAUSDT','AVAXUSDT','TRXUSDT','LINKUSDT'];
const DATA_DIR = path.join(__dirname, '..', 'public', 'data', 'binance');

function getLatestSnapshot() {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'latest_snapshot.json'), 'utf8')); } catch(e) { return null; }
}

async function getAllPerpTickers() {
  const res = await axios.get('https://fapi.binance.com/fapi/v1/ticker/24hr', { timeout: 10000 });
  return (res.data || []).filter(t => t.symbol.endsWith('USDT')).map(t => ({
    symbol: t.symbol, price: parseFloat(t.lastPrice), change24h: parseFloat(t.priceChangePercent),
    quoteVolume: parseFloat(t.quoteVolume), volume: parseFloat(t.volume),
  }));
}

async function getPerpetualSymbols() {
  const res = await axios.get('https://fapi.binance.com/fapi/v1/exchangeInfo', { timeout: 10000 });
  return (res.data?.symbols || []).filter(s => (s.contractType === 'PERPETUAL' || s.contractType === 'TRADIFI_PERPETUAL') && s.quoteAsset === 'USDT').map(s => s.symbol);
}

// ─── 统一定排序：BTC/ETH 永远在最前面，其余按涨跌
function sortMajors(tickers) {
  const btc = tickers.find(t => t.symbol === 'BTCUSDT');
  const eth = tickers.find(t => t.symbol === 'ETHUSDT');
  const rest = tickers.filter(t => t.symbol !== 'BTCUSDT' && t.symbol !== 'ETHUSDT')
    .sort((a, b) => b.change24h - a.change24h);
  return [btc, eth, ...rest].filter(Boolean);
}

// ─── 从 perps 目录聚合 K 线数据（兜底方案） ───
function getKlinesFromPerps(symbol, interval) {
  const dir = path.join(DATA_DIR, 'perps', symbol, interval);
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir).sort();
  if (files.length === 0) return null;
  const all = [];
  for (const file of files) {
    const fp = path.join(dir, file);
    if (fs.existsSync(fp)) all.push(...JSON.parse(fs.readFileSync(fp, 'utf8')));
  }
  return all.sort((a, b) => a.time - b.time);
}

// BTC 实时价
router.get('/price/btc', (req, res) => {
  const snapshot = getLatestSnapshot();
  let btc = null;
  if (Array.isArray(snapshot)) btc = snapshot.find(t => t.symbol === 'BTCUSDT');
  else if (snapshot?.majors) btc = snapshot.majors.find(m => m.symbol === 'BTCUSDT');
  res.json({ price: btc?.price || null, change24h: btc?.change24h || null });
});

// 主流行情
router.get('/majors', async (req, res) => {
  const snapshot = getLatestSnapshot();
  if (snapshot?.majors && Date.now() - snapshot.timestamp < 60000) return res.json(snapshot.majors);
  try {
    const [tickers, perps] = await Promise.all([getAllPerpTickers(), getPerpetualSymbols()]);
    const usdtTickers = tickers.filter(t => perps.includes(t.symbol));
    res.json(usdtTickers.filter(t => MAJOR_PAIRS.includes(t.symbol)));
  } catch(e) {
    res.json(snapshot?.majors || []);
  }
});

// 异动检测
router.get('/anomalies', async (req, res) => {
  const snapshot = getLatestSnapshot();
  if (snapshot?.anomalies && Date.now() - snapshot.timestamp < 60000) return res.json(snapshot.anomalies);
  try {
    const [tickers, perps] = await Promise.all([getAllPerpTickers(), getPerpetualSymbols()]);
    const usdtTickers = tickers.filter(t => perps.includes(t.symbol));
    const vols = usdtTickers.map(t => t.quoteVolume);
    const avgVol = vols.reduce((a, b) => a + b, 0) / vols.length;
    return res.json(usdtTickers.filter(t => t.quoteVolume > avgVol * 5 && !MAJOR_PAIRS.includes(t.symbol)).sort((a, b) => b.quoteVolume - a.quoteVolume).slice(0, 15));
  } catch(e) {
    return res.json(snapshot?.anomalies || []);
  }
});

// 涨跌排行
router.get('/signals', async (req, res) => {
  const snapshot = getLatestSnapshot();
  const fresh = snapshot && (Date.now() - snapshot.timestamp < 120000);
  // 缓存命中且数据完整
  if (fresh && snapshot.allTickers && snapshot.allTickers.length > 100) {
    return res.json({
      timestamp: Date.now(), fetchedAt: snapshot.timestamp,
      majors: sortMajors(snapshot.allTickers.filter(t => MAJOR_PAIRS.includes(t.symbol))),
      altcoins: snapshot.allTickers.filter(t => !MAJOR_PAIRS.includes(t.symbol)).sort((a, b) => b.change24h - a.change24h),
    });
  }
  // 尝试实时拉取
  try {
    const [tickers, perps] = await Promise.all([getAllPerpTickers(), getPerpetualSymbols()]);
    const usdtTickers = tickers.filter(t => perps.includes(t.symbol));
    if (usdtTickers.length > 100) {
      return res.json({
        timestamp: Date.now(), fetchedAt: Date.now(),
        majors: sortMajors(usdtTickers.filter(t => MAJOR_PAIRS.includes(t.symbol))),
        altcoins: usdtTickers.filter(t => !MAJOR_PAIRS.includes(t.symbol)).sort((a, b) => b.change24h - a.change24h),
      });
    }
  } catch(e) {}
  // 兜底：用过期缓存（即使超过120秒也比空的好）
  if (snapshot && snapshot.allTickers && snapshot.allTickers.length > 100) {
    return res.json({
      timestamp: Date.now(), fetchedAt: snapshot.timestamp,
      majors: sortMajors(snapshot.allTickers.filter(t => MAJOR_PAIRS.includes(t.symbol))),
      altcoins: snapshot.allTickers.filter(t => !MAJOR_PAIRS.includes(t.symbol)).sort((a, b) => b.change24h - a.change24h),
    });
  }
  return res.json({ timestamp: Date.now(), fetchedAt: null, majors: [], altcoins: [] });
});

// ─── FIXED: K线端点 — 从 latest.json 读取（由 binance-fetcher daemon 写入），
// 降级到 perps/ 目录聚合数据 ───
router.get('/klines/:symbol/:interval', (req, res) => {
  const { symbol, interval } = req.params;

  // 1) 优先读 latest.json（binance-fetcher daemon 写入的快捷文件）
  const latestFile = path.join(DATA_DIR, symbol, interval, 'latest.json');
  try {
    if (fs.existsSync(latestFile)) {
      const data = JSON.parse(fs.readFileSync(latestFile, 'utf8'));
      if (Array.isArray(data) && data.length > 0) return res.json(data);
    }
  } catch(e) {
    console.error('[binance-api] latest.json read error:', e.message);
  }

  // 2) 降级：从 perps/ 目录聚合（兜底）
  const perpsData = getKlinesFromPerps(symbol, interval);
  if (perpsData && perpsData.length > 0) return res.json(perpsData);

  // 3) 都为空
  res.json([]);
});

// 快照
router.get('/snapshot', (req, res) => {
  const snapshot = getLatestSnapshot();
  res.json(snapshot || {});
});

module.exports = router;
