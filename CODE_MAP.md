# 代码地图: crypto-dashboard

> 生成时间: 2026-08-08T15:57:04.603239+00:00
> 根目录: `/root/.openclaw/workspace/crypto-dashboard`
> 排除: .cache, .git, .idea, .vscode, __pycache__, backup, backups, build, collectors, coverage, dist, factor-reverse-engineering, legacy, logs, node_modules, public-quant, public_bak, secrets, temp, test_output, tmp

---

## ① 文件清单

| 文件 | 行数 |
|------|------|
| CHANGELOG.md | 129 |
| CODE_MAP.md | 401 |
| DATA_STABILITY_AUDIT.md | 143 |
| PROJECT_NOTES.md | 355 |
| PROJECT_NOTES.md.bak | 188 |
| SYSTEM_AUDIT.md | 251 |
| SYSTEM_AUDIT_PART2.md | 128 |
| accumulation-radar.js | 184 |
| accumulation-scanner.js | 536 |
| ai-degradation.js | 177 |
| ai-news.js | 152 |
| analyze.js | 380 |
| api-monitor.js | 318 |
| archive-manager.js | 137 |
| auto-commit.sh | 39 |
| auto-git.sh | 23 |
| backtest.js | 142 |
| backup-db.sh | 45 |
| bd-worker.js | 176 |
| binance-fetcher.js | 320 |
| bottom-detection-v2-backtest.js | 314 |
| bottom-failure-analysis.js | 273 |
| coin-data-layer.js | 211 |
| cost-calc.js | 58 |
| data-quality-monitor.js | 344 |
| data-store.js | 209 |
| data-store.js.bak | 210 |
| data/dashboard.db | 191702 |
| data/dashboard.db.corrupted | 402194 |
| db/index.js | 79 |
| eth-analyzer.js | 151 |
| eth-monitor.js | 134 |
| event-analysis-layer.js | 195 |
| exchange-flow.js | 108 |
| factor-analysis.js | 360 |
| factor-report.md | 82 |
| gap-checker.js | 71 |
| historical-backfill.js | 461 |
| huma-monitor.sh | 44 |
| jin10-fetch.js | 26 |
| jin10-http.js | 89 |
| jin10-scraper.js | 258 |
| lifecycle-backtest.js | 344 |
| lifecycle-diagnosis-v2.js | 1295 |
| market-data-layer.js | 287 |
| market-scanner.js | 194 |
| merged-strategy.js | 178 |
| modules/alpha-beta.js | 91 |
| modules/bd.js | 44 |
| modules/binance.js | 125 |
| modules/config.js | 25 |
| modules/defi.js | 17 |
| modules/market.js | 346 |
| modules/news.js | 98 |
| modules/social.js | 441 |
| modules/wallet.js | 27 |
| monitor.js | 102 |
| pnl-analysis.js | 135 |
| price-alert.js | 218 |
| public/app.js | 1676 |
| public/app.js.bak | 1429 |
| public/app.js.v16.bak | 1429 |
| public/app.js.v18.bak | 1429 |
| public/app_radar.js | 177 |
| public/app_radar.js.drawer.bak | 177 |
| public/app_radar.js.v16.bak | 177 |
| public/data/analysis/accumulation_factor_report.md | 57 |
| public/data/analysis/failure_report.md | 49 |
| public/data/analysis/phase_model_report.md | 39 |
| public/data/analysis/radar_performance_report.md | 27 |
| public/data/analysis/robustness_report.md | 44 |
| public/data/data.db | 0 |
| public/data/radar_tracking.db | 924 |
| public/data/snapshots.db | 144023 |
| public/data/wallets/history/0xsifu.jsonl | 130 |
| public/data/wallets/history/gcr.jsonl | 130 |
| public/data/wallets/history/james_fickel.jsonl | 130 |
| public/index.html | 314 |
| public/index.html.bak | 234 |
| public/index.html.drawer.bak | 261 |
| public/index.html.v16.bak | 261 |
| public/style.css | 778 |
| public/style.css.drawer.bak | 816 |
| public/style.css.v16.bak | 816 |
| quant-server.js | 183 |
| radar-mkt.js | 87 |
| radar-tracking.js | 186 |
| reality-check.js | 411 |
| restart-supervisor.sh | 9 |
| restart.sh | 8 |
| rss-fetcher.js | 173 |
| rt-daemon.js | 47 |
| server.js | 242 |
| server.js.new | 77 |
| server.js.old | 780 |
| snapshot-db.js | 182 |
| source-monitor.js | 89 |
| supervisor-realtime.sh | 19 |
| supervisor.js | 76 |
| supervisor.sh | 53 |
| test.js | 109 |
| v1.1-comparison.js | 91 |
| v1.1-research.js | 303 |
| v2-research.js | 419 |
| v2-validation.js | 378 |
| v2.1-research.js | 386 |
| v2.2-diagnosis.js | 277 |
| v2.2-diagnosis.js.bak | 278 |
| v2.2-reality.js | 290 |
| v2.2-validation.js | 462 |
| v2.3-cross-cycle.js | 306 |
| v3-leading-factors.js | 260 |
| v4-factor-map.js | 316 |
| v5-trend-mgmt.js | 295 |
| wallet-monitor.js | 109 |
| whale-monitor.js | 145 |

**合计**: 116 文件, 768,337 行

## ② 路由清单

| 文件 | 行号 | 路由声明 |
|------|------|---------|
| ai-degradation.js | 72 | const res = await axios.post('https://api.deepseek.com/v1/chat/completions', { |
| bd-worker.js | 151 | const res = await axios.post('https://api.deepseek.com/chat/completions', { |
| data-quality-monitor.js | 56 | try { await axios.get('https://cointelegraph.com/rss',{timeout:8000}); d.ok = true; d.detail = 'rt-d |
| data-store.js | 196 | stats._jin10_today = db.prepare('SELECT COUNT(*) as cnt FROM news_archive WHERE source=? AND ts >= ? |
| data-store.js | 197 | stats._rss_today = db.prepare('SELECT COUNT(*) as cnt FROM news_archive WHERE source != ? AND ts >=  |
| jin10-fetch.js | 5 | const r=await axios.get('https://www.jin10.com',{timeout:10000,headers:{'User-Agent':'Mozilla/5.0'}} |
| jin10-http.js | 13 | const resp = await axios.get('https://www.jin10.com', { |
| jin10-scraper.js | 136 | const resp = await axios.get('https://www.jin10.com', { timeout: 10000, headers: { 'User-Agent': 'Mo |
| quant-server.js | 12 | app.use(cors()); |
| quant-server.js | 13 | app.use(express.static(path.join(__dirname, 'public-quant'))); |
| quant-server.js | 14 | app.use(express.json()); |
| quant-server.js | 23 | app.get('/api/status', (req, res) => { |
| quant-server.js | 35 | app.get('/api/datacenter', (req, res) => { |
| quant-server.js | 78 | app.get('/api/data-quality', (req, res) => { |
| quant-server.js | 97 | app.get('/api/monitor', (req, res) => { |
| server.js | 12 | app.use(cors()); |
| server.js | 13 | app.use((req, res, next) => { |
| server.js | 19 | app.use(express.static(path.join(__dirname, 'public'))); |
| server.js | 20 | app.use(express.json()); |
| server.js | 23 | app.use('/api/market', require('./modules/market')); |
| server.js | 24 | app.use('/api/binance', require('./modules/binance')); |
| server.js | 25 | app.use('/api/news', require('./modules/news')); |
| server.js | 26 | app.use('/api/wallets', require('./modules/wallet')); |
| server.js | 27 | app.use('/api/bd', require('./modules/bd')); |
| server.js | 28 | app.use('/api/config', require('./modules/config')); |
| server.js | 29 | app.use('/api/defi', require('./modules/defi')); |
| server.js | 30 | app.use('/api/alpha-beta', require('./modules/alpha-beta')); |
| server.js | 31 | app.use('/api/social', require('./modules/social').createRouter()); |
| server.js | 35 | app.get('/api/whale/transfers', (req, res) => { |
| server.js | 83 | app.get('/api/whale/addresses', (req, res) => { |
| server.js | 94 | app.get('/api/whale/address/:chain/:address', (req, res) => { |
| server.js | 103 | app.get('/api/symbols', (req, res) => { |
| server.js | 106 | app.get('/api/symbols/all', (req, res) => { res.redirect('/api/symbols'); }); |
| server.js | 107 | app.get('/api/latest', (req, res) => { res.json({ timestamp: Date.now() }); }); |
| server.js | 110 | app.get('/api/fetch', async (req, res) => { res.json({ timestamp: Date.now(), results: [] }); }); |
| server.js | 111 | app.get('/api/data/:chain/:address', (req, res) => { |
| server.js | 129 | app.get('/api/signals/:chain/:address', (req, res) => { |
| server.js | 132 | app.get('/api/binance/fetch', async (req, res) => { res.json({ success: true }); }); |
| server.js | 133 | app.get('/api/smart-pool', (req, res) => { res.json({ pools: [] }); }); |
| server.js | 134 | app.get('/api/smart-alerts', (req, res) => { res.json({ alerts: [] }); }); |
| server.js | 137 | app.get('/api/market/coin-analysis', async (req, res) => { |
| server.js | 145 | const ticker = await axios.get('https://fapi.binance.com/fapi/v1/ticker/24hr?symbol=' + sym, {timeou |
| server.js | 147 | const depthRes = await axios.get('https://fapi.binance.com/fapi/v1/depth?symbol=' + sym + '&limit=10 |
| server.js | 167 | app.use((err, req, res, next) => { |
| server.js | 173 | app.get('/api/health', (req, res) => { |
| server.js | 182 | app.get('/api/whale/smart-money', (req, res) => { |
| server.js | 198 | app.get('/api/storage/shares', (req, res) => { |
| server.js | 207 | app.get('/api/alerts/price', (req, res) => { |
| whale-monitor.js | 66 | const h = await axios.get('https://mempool.space/api/blocks/tip/height', {timeout:5000}); |
| whale-monitor.js | 67 | const blk = await axios.get('https://mempool.space/api/block-height/' + parseInt(h.data), {timeout:8 |
| whale-monitor.js | 69 | const txRes = await axios.get('https://mempool.space/api/block/' + hash + '/txs', {timeout:10000}); |
| modules/alpha-beta.js | 37 | router.get('/', (req, res) => { |
| modules/bd.js | 8 | router.post('/send', express.json(), (req, res) => { |
| modules/bd.js | 20 | router.get('/messages', (req, res) => { |
| modules/bd.js | 28 | router.get('/status', (req, res) => { |
| modules/binance.js | 16 | const res = await axios.get('https://fapi.binance.com/fapi/v1/ticker/24hr', { timeout: 10000 }); |
| modules/binance.js | 24 | const res = await axios.get('https://fapi.binance.com/fapi/v1/exchangeInfo', { timeout: 10000 }); |
| modules/binance.js | 38 | router.get('/price/btc', (req, res) => { |
| modules/binance.js | 47 | router.get('/majors', async (req, res) => { |
| modules/binance.js | 60 | router.get('/anomalies', async (req, res) => { |
| modules/binance.js | 75 | router.get('/signals', async (req, res) => { |
| modules/binance.js | 110 | router.get('/klines/:symbol/:interval', (req, res) => { |
| modules/binance.js | 120 | router.get('/snapshot', (req, res) => { |
| modules/config.js | 16 | router.get('/', (req, res) => res.json(config)); |
| modules/config.js | 17 | router.post('/', (req, res) => { |
| modules/defi.js | 5 | router.get('/llama', async (req, res) => { |
| modules/defi.js | 11 | const r = await axios.get('https://yields.llama.fi/pools', { timeout: 10000 }); |
| modules/market.js | 9 | router.get('/overview', async (req, res) => { |
| modules/market.js | 29 | const aRes = await axios.get('https://web.sqt.gtimg.cn/q=sh000001,sz399001,sz399006,sh000300', { |
| modules/market.js | 64 | axios.get('https://fapi.binance.com/fapi/v1/ticker/24hr?symbol=BZUSDT', { headers: { 'User-Agent': ' |
| modules/market.js | 65 | axios.get('https://fapi.binance.com/fapi/v1/ticker/24hr?symbol=XAUUSDT', { headers: { 'User-Agent':  |
| modules/market.js | 108 | router.get('/indicators', async (req, res) => { |
| modules/market.js | 125 | const fng = await axios.get('https://pro-api.coinmarketcap.com/v3/fear-and-greed/latest', { |
| modules/market.js | 133 | const fng = await axios.get('https://api.alternative.me/fng/?limit=1', { timeout: 5000 }); |
| modules/market.js | 159 | const altResp = await axios.get('https://api.blockchaincenter.net/api/v1/altcoin-season-index', { ti |
| modules/market.js | 166 | const cg = await axios.get('https://api.coingecko.com/api/v3/global', { timeout: 5000 }); |
| modules/market.js | 179 | const lsResp = await axios.get('https://fapi.binance.com/futures/data/globalLongShortAccountRatio',  |
| modules/market.js | 204 | const liqResp = await axios.get('https://fapi.binance.com/fapi/v1/allForceOrders', opts); |
| modules/market.js | 227 | const vixResp = await axios.get('https://query1.finance.yahoo.com/v8/finance/chart/%5EVIX', { |
| modules/market.js | 244 | const dxyResp = await axios.get('https://query1.finance.yahoo.com/v8/finance/chart/DX-Y.NYB', { |
| modules/news.js | 10 | router.get('/jin10', (req, res) => { |
| modules/news.js | 45 | router.get('/rss', (req, res) => { |
| modules/news.js | 77 | router.get('/', (req, res) => { |
| modules/news.js | 90 | router.get('/alerts', (req, res) => { |
| modules/social.js | 230 | const resp = await axios.get('https://api.coingecko.com/api/v3/search/trending', { timeout: 15000 }) |
| modules/social.js | 253 | const resp = await axios.post('https://api.santiment.net/graphql', { query }, { |
| modules/social.js | 387 | router.get('/sentiment', (req, res) => { |
| modules/social.js | 400 | router.get('/trend/:symbol', (req, res) => { |
| modules/wallet.js | 8 | router.get('/', (req, res) => { |
| modules/wallet.js | 16 | router.get('/history/:id', (req, res) => { |

## ③ 数据库结构

### public/data/data.db (0B)


### public/data/radar_tracking.db (132KB)

```
radar_history
```

**radar_history**
```sql
CREATE TABLE radar_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      symbol TEXT NOT NULL,
      radar_score INTEGER,
      tier TEXT,
      drawdown_pct REAL,
      accum_days INTEGER,
      atr_contraction REAL,
      price_vs_ma60 REAL,
      market_cap REAL,
      risk_deduct INTEGER,
      btc_regime TEXT,
      entry_price REAL,
      return_7d REAL DEFAULT NULL,
      return_30d REAL DEFAULT NULL,
      return_60d REAL DEFAULT NULL,
      UNIQUE(date, symbol)
    );
CREATE INDEX idx_rh_date ON radar_history(date);
CREATE INDEX idx_rh_score ON radar_history(radar_score);
```


### public/data/snapshots.db (13.8MB)

```
radar_market_history  snapshots
```

**radar_market_history**
```sql
CREATE TABLE radar_market_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL UNIQUE,
    timestamp TEXT NOT NULL,
    market_regime TEXT,
    btc_price REAL,
    radar_total INTEGER,
    high_count INTEGER,
    candidate_count INTEGER,
    watch_count INTEGER,
    average_score REAL,
    max_score INTEGER,
    score_90plus INTEGER,
    score_80_89 INTEGER,
    score_70_79 INTEGER,
    score_below60 INTEGER
  );
```

**snapshots**
```sql
CREATE TABLE snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      symbol TEXT NOT NULL,
      price REAL,
      market_cap REAL,
      volume_24h REAL,
      funding_rate REAL,
      open_interest REAL DEFAULT 0,
      score INTEGER,
      met_count INTEGER,
      volume_profile_score REAL DEFAULT 0,
      breakout_confidence INTEGER DEFAULT 0,
      trend_score REAL DEFAULT 0,
      final_score INTEGER,
      btc_price REAL,
      btc_ma200 REAL,
      btc_trend TEXT,
      market_regime TEXT,
      acc_type TEXT,
      entry_status TEXT,
      price_vs_cost REAL,
      accum_days INTEGER,
      est_accumulation REAL,
      return_1d REAL DEFAULT NULL,
      return_3d REAL DEFAULT NULL,
      return_7d REAL DEFAULT NULL,
      return_30d REAL DEFAULT NULL,
      UNIQUE(timestamp, symbol)
    );
CREATE INDEX idx_snap_time ON snapshots(timestamp);
CREATE INDEX idx_snap_symbol ON snapshots(symbol);
CREATE INDEX idx_snap_score ON snapshots(score);
CREATE INDEX idx_snap_return ON snapshots(return_7d);
```


### data/dashboard.db (5.1MB)

```
addr_tx_history  alerts           news             wallets        
addresses        fear_greed       news_archive     whale_transfers
```

**addr_tx_history**
```sql
CREATE TABLE addr_tx_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    address TEXT NOT NULL,
    hash TEXT NOT NULL,
    ts INTEGER NOT NULL,
    net_val REAL NOT NULL,
    is_send INTEGER DEFAULT 0,
    is_receive INTEGER DEFAULT 0,
    FOREIGN KEY (address) REFERENCES addresses(address)
  );
CREATE INDEX idx_addr_ts ON addr_tx_history(ts);
```

**alerts**
```sql
CREATE TABLE alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    message TEXT,
    data TEXT,
    ts INTEGER NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );
```

**news**
```sql
CREATE TABLE news (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    title TEXT,
    content TEXT,
    url TEXT UNIQUE,
    ts INTEGER NOT NULL,
    lang TEXT DEFAULT 'zh',
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );
CREATE INDEX idx_news_ts ON news(ts);
```

**wallets**
```sql
CREATE TABLE wallets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    address TEXT,
    chain TEXT DEFAULT "ETH",
    balance REAL DEFAULT 0,
    label TEXT,
    ts INTEGER NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );
```

**addresses**
```sql
CREATE TABLE addresses (
    address TEXT PRIMARY KEY,
    chain TEXT NOT NULL DEFAULT 'BTC',
    tags TEXT DEFAULT '[]',
    behavior TEXT DEFAULT '中性',
    balance REAL DEFAULT 0,
    last_seen INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );
```

**fear_greed**
```sql
CREATE TABLE fear_greed (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    value INTEGER NOT NULL,
    label TEXT,
    ts INTEGER NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );
```

**news_archive**
```sql
CREATE TABLE news_archive (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    title TEXT,
    content TEXT,
    url TEXT,
    ts INTEGER NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );
```

**whale_transfers**
```sql
CREATE TABLE whale_transfers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chain TEXT NOT NULL,
    value REAL NOT NULL,
    hash TEXT UNIQUE NOT NULL,
    ts INTEGER NOT NULL,
    from_addr TEXT,
    to_addr TEXT,
    ex_from TEXT,
    ex_to TEXT,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );
CREATE INDEX idx_whale_ts ON whale_transfers(ts);
CREATE INDEX idx_whale_chain ON whale_transfers(chain);
```


## ④ 敏感点定位

> 仅列出文件名 + 行号，不输出实际值。

| 文件 | 行号 |
|------|------|
| ai-degradation.js | 46 |
| ai-degradation.js | 47 |
| ai-degradation.js | 54 |
| ai-degradation.js | 59 |
| ai-degradation.js | 60 |
| ai-degradation.js | 75 |
| ai-degradation.js | 79 |
| ai-degradation.js | 142 |
| ai-news.js | 10 |
| ai-news.js | 11 |
| ai-news.js | 12 |
| ai-news.js | 16 |
| ai-news.js | 54 |
| ai-news.js | 131 |
| ai-news.js | 134 |
| api-monitor.js | 13 |
| api-monitor.js | 14 |
| bd-worker.js | 32 |
| bd-worker.js | 33 |
| bd-worker.js | 34 |
| bd-worker.js | 37 |
| bd-worker.js | 157 |
| bd-worker.js | 159 |
| data-quality-monitor.js | 21 |
| data-quality-monitor.js | 67 |
| data-quality-monitor.js | 70 |
| data-quality-monitor.js | 76 |
| eth-monitor.js | 10 |
| eth-monitor.js | 13 |
| eth-monitor.js | 15 |
| eth-monitor.js | 16 |
| exchange-flow.js | 22 |
| exchange-flow.js | 63 |
| exchange-flow.js | 67 |
| source-monitor.js | 12 |
| whale-monitor.js | 12 |
| whale-monitor.js | 23 |
| whale-monitor.js | 24 |
| whale-monitor.js | 28 |
| whale-monitor.js | 47 |
| whale-monitor.js | 120 |
| whale-monitor.js | 121 |
| whale-monitor.js | 137 |
| public/data/config.json | 2 |
| modules/config.js | 8 |
| modules/config.js | 18 |
| modules/market.js | 124 |
| modules/market.js | 126 |

## ⑤ 目录树

```
├── data/
│   ├── dashboard.db
│   ├── dashboard.db-shm
│   ├── dashboard.db-wal
│   ├── dashboard.db.corrupted
│   ├── price_state.json
│   └── source_state.json
├── db/
│   └── index.js
├── modules/
│   ├── alpha-beta.js
│   ├── bd.js
│   ├── binance.js
│   ├── config.js
│   ├── defi.js
│   ├── market.js
│   ├── news.js
│   ├── social.js
│   └── wallet.js
├── public/
│   ├── analysis/
│   │   ├── bitcoin_14d.json
│   │   ├── ethereum_14d.json
│   │   ├── latest_analysis.json
│   │   └── solana_14d.json
│   ├── data/
│   │   ├── alerts/
│   │   ├── analysis/
│   │   ├── archive/
│   │   ├── bd/
│   │   ├── binance/
│   │   ├── klines_cache/
│   │   ├── market_data/
│   │   ├── news/
│   │   ├── social/
│   │   ├── solana/
│   │   ├── system/
│   │   ├── wallets/
│   │   ├── whale/
│   │   ├── backdoor.log
│   │   ├── backdoor_resp.json
│   │   ├── config.json
│   │   ├── data.db
│   │   ├── radar_tracking.db
│   │   └── snapshots.db
│   ├── app.js
│   ├── app.js.bak
│   ├── app.js.v16.bak
│   ├── app.js.v18.bak
│   ├── app_radar.js
│   ├── app_radar.js.drawer.bak
│   ├── app_radar.js.v16.bak
│   ├── index.html
│   ├── index.html.bak
│   ├── index.html.drawer.bak
│   ├── index.html.v16.bak
│   ├── style.css
│   ├── style.css.drawer.bak
│   └── style.css.v16.bak
├── .env.example
├── .gitignore
├── .server.pid
├── .server_pid_checked
├── CHANGELOG.md
├── CODE_MAP.md
├── DATA_STABILITY_AUDIT.md
├── PROJECT_NOTES.md
├── PROJECT_NOTES.md.bak
├── SYSTEM_AUDIT.md
├── SYSTEM_AUDIT_PART2.md
├── accumulation-radar.js
├── accumulation-scanner.js
├── ai-degradation.js
└── ai-news.js
... (+74 more files)
```

## ⑥ 包依赖摘要

### Node.js

- **项目**: crypto-dashboard v1.0.0
- **入口**: index.js

| 包 | 版本 |
|---|---|
| @binance/connector | ^3.6.1 |
| axios | ^1.18.1 |
| better-sqlite3 | ^13.0.1 |
| cors | ^2.8.6 |
| express | ^5.2.1 |
| playwright | ^1.61.1 |
| xml2js | ^0.6.2 |

生产依赖: 7 个


---
*Generated by code-scout.py @ server*