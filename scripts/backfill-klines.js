#!/usr/bin/env node
// =====================================================================
// Binance 现货 K 线历史回拉（backfill）
// 用途：反推 Uniswap V3 / PancakeSwap V3 双币质押池收益，需要币种层现货
//       K 线（判断币价稳定度/趋势）。默认回拉 1h×14天 + 1d×30天。
//
// 方案选型说明：
//   现有 binance-fetcher.js 已改为「永续合约」采集器（fapi.binance.com），
//   其 fetchAndSaveKlines / fetchHistorical 都打的是 /fapi/v1/klines（合约），
//   无法直接复用于「现货」。因此本脚本为方案2：独立写现货 fetch 逻辑
//   （api.binance.com /api/v3/klines），但复用其 K 线归一化字段结构与
//   merge（按 time 去重合并）的思路，保证落盘 JSON 与现有约定兼容。
//
// 落盘：data/klines_backfill/{interval}/{symbol}.json（每文件一个 candle 数组）
// =====================================================================

const axios = require('axios');
const fs = require('fs');
const path = require('path');

// ─── 常量 ───
// 现货 base URL 候选（主用官方，备用 data-api 镜像）
const SPOT_BASES = ['https://api.binance.com', 'https://data-api.binance.vision'];
const OUT_DIR = path.join(__dirname, '..', 'data', 'klines_backfill');

// 稳定币（大小写不敏感；另有 "含 USD 子串" 的启发式兜底）
const STABLECOINS = new Set([
  'USDT', 'USDC', 'BUSD', 'DAI', 'USD1', 'USD', 'USDP', 'TUSD', 'FDUSD',
  'USDD', 'UST', 'USDE', 'SUSD', 'GUSD', 'LUSD', 'USDB',
  'FRAX', 'MIM', 'DOLA', 'EUSD', 'PAX', 'PYUSD',
]);

// 包装币 → 原生币（Binance 现货只有原生 ETH/BTC/BNB 等）
const WRAPPED_MAP = {
  WETH: 'ETH', WBTC: 'BTC', WBNB: 'BNB', BTCB: 'BTC',
  WMATIC: 'MATIC', WAVAX: 'AVAX', WFTM: 'FTM', WGLMR: 'GLMR',
};

// 支持的粒度（Binance 现货）→ 毫秒
const INTERVALS = {
  '1m': 60000, '3m': 180000, '5m': 300000, '15m': 900000, '30m': 1800000,
  '1h': 3600000, '2h': 7200000, '4h': 14400000, '6h': 21600000, '8h': 28800000,
  '12h': 43200000, '1d': 86400000, '3d': 259200000, '1w': 604800000,
};

// 默认回拉计划：1h×14天 + 1d×30天
const DEFAULT_PLAN = [
  { interval: '1h', days: 14 },
  { interval: '1d', days: 30 },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── 币种清单来源 ───
// 从 defi.db 的 defi_pools 表 distinct base+quote（两者都取，避免
// "USDC/WETH" 这种 stable 在 base、真实资产在 quote 的池子漏币）
function getAssetsFromDb() {
  let Database;
  try { Database = require('better-sqlite3'); } catch (e) { return null; }
  const dbPath = path.join(__dirname, '..', 'data', 'defi.db');
  if (!fs.existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare('SELECT DISTINCT base, quote FROM defi_pools').all();
    const set = new Set();
    for (const r of rows) {
      if (r.base) set.add(String(r.base).trim());
      if (r.quote) set.add(String(r.quote).trim());
    }
    return Array.from(set);
  } catch (e) {
    return null;
  } finally {
    try { db.close(); } catch (e) {}
  }
}

// 兜底：从 data/defi-pools.json 拿 base/quote
function getAssetsFromJson() {
  const fp = path.join(__dirname, '..', 'data', 'defi-pools.json');
  if (!fs.existsSync(fp)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const set = new Set();
    for (const p of (data.pools || [])) {
      if (p.base) set.add(String(p.base).trim());
      if (p.quote) set.add(String(p.quote).trim());
    }
    return Array.from(set);
  } catch (e) {
    return [];
  }
}

function isStablecoin(t) {
  const u = String(t || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!u) return true; // 空值视为无效，排除
  if (STABLECOINS.has(u)) return true;
  if (u.includes('USD')) return true; // 含 USD 子串几乎必是美元稳定币
  return false;
}

function normalizeBase(t) {
  const u = String(t || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!u) return null;
  return WRAPPED_MAP[u] || u;
}

// 得到「候选现货 symbol」（BASE + USDT）
function toSymbol(base) {
  const u = base.toUpperCase();
  if (u.endsWith('USDT')) return u;
  return u + 'USDT';
}

// ─── exchangeInfo：获取现货 TRADING symbol 集合（用于过滤未上架币） ───
let _spotSymbols = null;
async function getSpotSymbols() {
  if (_spotSymbols) return _spotSymbols;
  for (const base of SPOT_BASES) {
    try {
      const res = await axios.get(`${base}/api/v3/exchangeInfo`, { timeout: 20000 });
      const symbols = (res.data?.symbols || [])
        .filter((s) => s.status === 'TRADING' && s.quoteAsset === 'USDT')
        .map((s) => s.symbol);
      _spotSymbols = new Set(symbols);
      return _spotSymbols;
    } catch (e) {
      // 换下一个 base 再试
    }
  }
  return new Set();
}

// ─── K 线拉取 ───
function normalizeCandle(k) {
  return {
    time: Math.floor(k[0] / 1000),      // 秒级时间戳
    open: parseFloat(k[1]),
    high: parseFloat(k[2]),
    low: parseFloat(k[3]),
    close: parseFloat(k[4]),
    volume: parseFloat(k[5]),           // 成交量（基础资产）
    quoteVol: parseFloat(k[7]),         // 成交额（计价资产）
    trades: k[8],
    takerBuyVol: parseFloat(k[9]),
    takerBuyQuoteVol: parseFloat(k[10]),
  };
}

function dedupSorted(candles) {
  const map = new Map();
  for (const c of candles) map.set(c.time, c);
  return Array.from(map.values()).sort((a, b) => a.time - b.time);
}

// 分页拉取指定 symbol + interval 最近 days 天的 K 线（去重 + 升序）
async function fetchKlines(symbol, interval, days, sleepMs = 100) {
  const msPer = INTERVALS[interval];
  if (!msPer) throw new Error(`不支持的粒度: ${interval}`);
  const targetCount = Math.max(1, Math.ceil((days * 86400000) / msPer));
  // 单次请求只取目标根数（最多 1000，超过则分页），避免 1d×30 却拉回 1000 根
  const limit = Math.min(targetCount, 1000);
  const candles = [];
  let endTime = Date.now();
  let lastError = null;

  for (const base of SPOT_BASES) {
    try {
      while (candles.length < targetCount) {
        const res = await axios.get(`${base}/api/v3/klines`, {
          params: { symbol, interval, endTime, limit },
          timeout: 15000,
        });
        const batch = (res.data || []).map(normalizeCandle);
        if (batch.length === 0) break;
        candles.unshift(...batch);
        if (batch.length < limit) break; // 已到最早数据
        endTime = batch[0].time * 1000 - 1;
        await sleep(sleepMs);
      }
      return dedupSorted(candles);
    } catch (e) {
      lastError = e;
      if (e.response && (e.response.status === 429 || e.response.status === 418)) {
        await sleep(1000);
      }
    }
  }
  throw lastError || new Error('fetch failed');
}

// ─── 主流程 ───
async function run(opts = {}) {
  const outDir = opts.out || OUT_DIR;
  const sleepMs = Number.isFinite(opts.sleep) ? opts.sleep : 100;
  const days = Number.isFinite(opts.days) && opts.days > 0 ? opts.days : undefined;

  // 1) 决定币种清单
  let bases = [];
  if (opts.symbols) {
    // 用户显式指定：LINK,UNI 或 LINKUSDT,UNIUSDT 均可
    bases = opts.symbols.split(',').map((s) => s.trim()).filter(Boolean)
      .map((s) => s.toUpperCase().replace(/[^A-Z0-9]/g, ''));
  } else {
    const fromDb = getAssetsFromDb();
    const raw = fromDb !== null && fromDb.length > 0 ? fromDb : getAssetsFromJson();
    bases = Array.from(new Set(
      raw.map(normalizeBase).filter((b) => b && !isStablecoin(b))
    )).sort();
  }

  if (bases.length === 0) {
    console.log('⚠ 未找到任何非稳定币币种（defi_pools 为空或 defi.db 不存在）');
    console.log('  可手动指定：node scripts/backfill-klines.js --symbols ETH,BTC,BNB');
    return { symbols: [], results: [] };
  }

  // 2) 决定回拉计划
  let plan;
  if (opts.interval) {
    plan = opts.interval.split(',').map((s) => s.trim()).filter(Boolean)
      .map((iv) => ({ interval: iv, days: days || (iv === '1d' ? 30 : 14) }));
  } else {
    plan = days ? DEFAULT_PLAN.map((p) => ({ ...p, days })) : DEFAULT_PLAN;
  }

  // 3) exchangeInfo 过滤（仅对「非用户显式指定」的清单做上架校验）
  let spotSymbols = null;
  if (!opts.symbols) {
    const s = await getSpotSymbols();
    // 只有成功拿到非空 symbol 集合才启用过滤；exchangeInfo 失败时不过滤，
    // 避免把所有币误判为「未上架」而一个都不拉
    if (s.size > 0) spotSymbols = s;
  }

  const candidates = bases.map((b) => toSymbol(b));
  const listed = [];
  const skipped = [];
  for (const sym of candidates) {
    if (spotSymbols && !spotSymbols.has(sym)) skipped.push(sym);
    else listed.push(sym);
  }

  console.log(`\n📡 Binance 现货 K 线回拉`);
  console.log('-'.repeat(56));
  console.log(`  币种清单: ${bases.length} 个（去稳定币/包装映射后）`);
  if (skipped.length > 0) console.log(`  未上架(跳过): ${skipped.length} 个 → ${skipped.join(', ')}`);
  console.log(`  计划: ${plan.map((p) => `${p.interval}×${p.days}天`).join(', ')}`);
  console.log(`  落盘: ${outDir}`);
  console.log('-'.repeat(56));

  if (opts.dryRun) {
    console.log(`  [dry-run] 待拉取币种 (${listed.length}): ${listed.join(', ')}`);
    return { symbols: listed, skipped, results: [] };
  }

  // 4) 遍历 symbol × interval 拉取
  const results = [];

  for (const intervalDef of plan) {
    const { interval, days: d } = intervalDef;
    const intervalDir = path.join(outDir, interval);
    if (!fs.existsSync(intervalDir)) fs.mkdirSync(intervalDir, { recursive: true });

    for (const symbol of listed) {
      let candles = [];
      let status = 'fail';
      let error = null;

      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          candles = await fetchKlines(symbol, interval, d, sleepMs);
          if (candles.length > 0) { status = 'ok'; break; }
          error = '空数据（symbol 可能新上市或数据不足）';
        } catch (e) {
          const code = e.response?.data?.code;
          error = code != null ? `Binance ${code} ${e.response?.data?.msg || ''}` : e.message;
          await sleep(sleepMs);
        }
      }

      if (status === 'ok') {
        const filePath = path.join(intervalDir, `${symbol}.json`);
        fs.writeFileSync(filePath, JSON.stringify(candles));
        const last = candles[candles.length - 1];
        console.log(`  ✓ ${symbol} ${interval}: ${candles.length} 根 | 最新 close=${last.close}`);
      } else {
        console.log(`  ✗ ${symbol} ${interval}: ${error}`);
      }
      results.push({ symbol, interval, status, candles: candles.length, error });

      await sleep(sleepMs); // 请求间隔，防限流
    }
  }

  // 5) 摘要（按币种汇总各粒度的成败，避免同一币 1h 成功/1d 失败被重复计数）
  const tally = new Map(); // symbol -> { ok, fail }
  for (const r of results) {
    if (!tally.has(r.symbol)) tally.set(r.symbol, { ok: 0, fail: 0 });
    tally.get(r.symbol)[r.status === 'ok' ? 'ok' : 'fail']++;
  }
  const fullSuccess = Array.from(tally.entries()).filter(([, v]) => v.fail === 0).map(([s]) => s);
  const partial = Array.from(tally.entries()).filter(([, v]) => v.ok > 0 && v.fail > 0).map(([s]) => s);
  const allFailed = Array.from(tally.entries()).filter(([, v]) => v.ok === 0).map(([s]) => s);

  console.log('\n' + '-'.repeat(56));
  console.log(`✅ 回拉完成`);
  console.log(`  成功(全粒度): ${fullSuccess.length} 币`);
  if (partial.length > 0) console.log(`  部分成功: ${partial.length} 币 → ${partial.join(', ')}`);
  if (allFailed.length > 0) console.log(`  失败: ${allFailed.length} 币 → ${allFailed.join(', ')}`);
  if (skipped.length > 0) console.log(`  跳过(未上架): ${skipped.length} 币`);
  console.log(`  落盘路径: ${outDir}`);
  console.log('-'.repeat(56) + '\n');

  return { symbols: listed, skipped, results, fullSuccess, partial, allFailed };
}

// ─── CLI 参数 ───
function parseArgs() {
  const args = process.argv.slice(2);
  const get = (name) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
  };
  const has = (name) => args.includes(`--${name}`);
  const daysRaw = get('days');
  const sleepRaw = get('sleep');
  const days = daysRaw != null ? parseInt(daysRaw, 10) : undefined;
  const sleep = sleepRaw != null ? parseInt(sleepRaw, 10) : 100;
  return {
    symbols: get('symbols'),
    interval: get('interval'),
    days: Number.isFinite(days) ? days : undefined,
    out: get('out'),
    sleep: Number.isFinite(sleep) ? sleep : 100,
    dryRun: has('dry-run') || has('list'),
  };
}

function printHelp() {
  console.log(`
用法: node scripts/backfill-klines.js [选项]

选项:
  --symbols ETH,BTC,BNB   手动指定币种（裸币名或完整 symbol 均可，逗号分隔）
                          缺省时自动从 defi_pools 表 distinct 非稳定币
  --interval 1h,1d        回拉粒度（逗号分隔），缺省 1h+1d
  --days 14               回拉天数，缺省 1h→14天、1d→30天
  --out <dir>             落盘目录，缺省 data/klines_backfill
  --sleep 100             请求间隔毫秒，缺省 100
  --dry-run / --list      只打印币种清单与计划，不实际拉取
  --help                  显示本帮助

示例:
  node scripts/backfill-klines.js                          # 全量回拉（defi 币种）
  node scripts/backfill-klines.js --symbols LINK,UNI --interval 1d --days 30  # 试跑
`);
}

if (require.main === module) {
  const args = parseArgs();
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printHelp();
  } else {
    run(args).catch((e) => {
      console.error('✗ 回拉异常终止:', e.message);
      process.exit(1);
    });
  }
}

module.exports = { fetchKlines, run, getAssetsFromDb, getAssetsFromJson, isStablecoin, normalizeBase, toSymbol };
