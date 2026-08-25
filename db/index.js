// ─── 数据库层 ───
// 修复记录 2026-08-09（dashboard.db "2.5小时未更新"误报排查，原文件备份见
// db/index.js.bak.20260809_1629）：
//   诊断：db 使用 WAL 模式（journal_mode=WAL）。WAL 模式下，写入实际落在
//   dashboard.db-wal 文件里，主 dashboard.db 文件的 mtime 只有在发生
//   checkpoint（WAL 内容被写回主库文件）时才会更新。SQLite 默认在 WAL 文件
//   增长到约 1000 页（约 4MB）时才自动 checkpoint；如果写入量不大/不密集，
//   主 .db 文件可能长时间不发生 checkpoint，从而被巡检脚本误判为"停滞"，
//   但实际上 -wal/-shm 文件在持续更新，数据并未丢失或停止写入。
//   已用 read 工具核对 dashboard.db-wal / dashboard.db-shm 两个文件确实在
//   持续变化，佐证这是"监控对 WAL 模式不友好"的检测口径问题，而非真正的
//   数据停滞。
//   修复方式（纯代码内部逻辑，不改 cron/supervisor/nginx 配置）：本模块被
//   任意常驻进程 require 时，启动一个低频被动 checkpoint 定时器，每 5 分钟
//   执行一次 PRAGMA wal_checkpoint(PASSIVE)。PASSIVE 模式不会阻塞正在进行
//   的读写事务，只在没有其它连接冲突时才尽量把 WAL 内容刷回主库文件，代价
//   极小，作用是让主 dashboard.db 文件的 mtime 能更及时地反映真实写入活动，
//   避免巡检脚本因为 WAL 检测口径问题产生误报。
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_PATH = path.join(__dirname, '..', 'data', 'dashboard.db');
const DATA_DIR = path.join(__dirname, '..', 'data');

if (!fs.existsSync(path.dirname(DB_PATH))) {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
}

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

// ─── 建表 ───
db.exec(`
  CREATE TABLE IF NOT EXISTS whale_transfers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chain TEXT NOT NULL,
    value REAL NOT NULL,
    hash TEXT UNIQUE NOT NULL,
    ts INTEGER NOT NULL,
    from_addr TEXT,
    to_addr TEXT,
    ex_from TEXT,
    ex_to TEXT,
    direction TEXT,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS news (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    title TEXT,
    content TEXT,
    url TEXT UNIQUE,
    ts INTEGER NOT NULL,
    lang TEXT DEFAULT 'zh',
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    message TEXT,
    data TEXT,
    ts INTEGER NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS addresses (
    address TEXT PRIMARY KEY,
    chain TEXT NOT NULL DEFAULT 'BTC',
    tags TEXT DEFAULT '[]',
    behavior TEXT DEFAULT '中性',
    balance REAL DEFAULT 0,
    last_seen INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS addr_tx_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    address TEXT NOT NULL,
    hash TEXT NOT NULL,
    ts INTEGER NOT NULL,
    net_val REAL NOT NULL,
    is_send INTEGER DEFAULT 0,
    is_receive INTEGER DEFAULT 0,
    FOREIGN KEY (address) REFERENCES addresses(address)
  );

  -- ─── 数据对齐层：DeFi 量化（v2 需求「四、建表对齐设计」）───

  -- 静态表：每池一行（身份 / 费率 / 生老病死）
  CREATE TABLE IF NOT EXISTS pool_meta (
    pool_id TEXT PRIMARY KEY,
    pool_address TEXT,
    dex TEXT,
    network TEXT,
    base TEXT,
    quote TEXT,
    fee_tier TEXT,
    created_at INTEGER,
    first_seen_at INTEGER,
    last_seen_at INTEGER
  );

  -- 时变表：池 × 时间粒度，联合唯一防重复写入
  CREATE TABLE IF NOT EXISTS pool_axis (
    pool_id TEXT NOT NULL,
    timeframe TEXT NOT NULL,
    time INTEGER NOT NULL,
    open REAL,
    high REAL,
    low REAL,
    close REAL,
    volume_usd REAL,
    tvl_usd REAL,
    fees_usd REAL,
    turnover REAL,
    FOREIGN KEY (pool_id) REFERENCES pool_meta(pool_id),
    UNIQUE (pool_id, timeframe, time)
  );

  CREATE INDEX IF NOT EXISTS idx_whale_ts ON whale_transfers(ts);
  CREATE INDEX IF NOT EXISTS idx_whale_chain ON whale_transfers(chain);
  CREATE INDEX IF NOT EXISTS idx_news_ts ON news(ts);
  CREATE INDEX IF NOT EXISTS idx_addr_ts ON addr_tx_history(ts);
  CREATE INDEX IF NOT EXISTS idx_pool_meta_dex ON pool_meta(dex);
  CREATE INDEX IF NOT EXISTS idx_pool_meta_network ON pool_meta(network);
  CREATE INDEX IF NOT EXISTS idx_pool_axis_time ON pool_axis(time);
`);

// ─── 自愈式 schema 迁移：旧库补 whale_transfers.direction 列（幂等，可重跑）───
// 说明：CREATE TABLE IF NOT EXISTS 对已存在的表不生效，故在此对旧库显式补列，
// 再建 idx_whale_direction。这样 server.js / whale-monitor.js / data-store.js
// 任一进程 require('./db') 时都会自动保证列与索引就绪，无需额外人工迁移。
try {
  const _whaleCols = db.prepare('PRAGMA table_info(whale_transfers)').all();
  if (!_whaleCols.some(c => c.name === 'direction')) {
    db.exec('ALTER TABLE whale_transfers ADD COLUMN direction TEXT');
    console.log('[db] ✅ whale_transfers 已补 direction 列');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_whale_direction ON whale_transfers(direction)');
} catch(e) {
  console.error('[db] ⚠ direction 迁移失败:', e.message);
}

// ─── 被动 WAL checkpoint 定时器：让主 .db 文件 mtime 更及时反映写入活动 ───
// PASSIVE 模式：不会中断/阻塞其它正在进行的连接，没有可 checkpoint 的内容
// 时该调用几乎零开销。只在本进程持有的 db 连接常驻期间生效（例如被
// server.js / whale-monitor.js 等长期进程 require 时）；一次性脚本 require
// 本模块后很快退出，不会被此定时器影响退出行为（setInterval 不会阻止
// exit(0) 的手动调用，若脚本本身 process.exit，定时器随进程一起消失）。
const _checkpointTimer = setInterval(() => {
  try { db.pragma('wal_checkpoint(PASSIVE)'); } catch(e) {}
}, 5 * 60 * 1000);
if (_checkpointTimer.unref) _checkpointTimer.unref(); // 不阻止一次性脚本正常退出

module.exports = db;
