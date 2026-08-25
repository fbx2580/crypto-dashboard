#!/usr/bin/env node
/**
 * migrate-whale-direction.js — whale_transfers 加 direction 列 + 历史回填（幂等，可重跑）
 *
 * 步骤：
 *   1. 备份 data/dashboard.db（VACUUM INTO 一致性快照，带时间戳）
 *   2. PRAGMA table_info 判断 direction 列是否存在，不存在则 ALTER TABLE 加列
 *   3. 建 idx_whale_direction 索引（IF NOT EXISTS）
 *   4. 分批（5000/批）用新标签库重算 ex_from/ex_to/direction 并 UPDATE
 *   5. 打印各 direction 计数 + 覆盖率
 *
 * 用法：node scripts/migrate-whale-direction.js
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const DB_PATH = path.join(REPO, 'data', 'dashboard.db');

// 幂等备份（每跑一次留一份带时间戳快照）
function backup() {
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const dest = path.join(REPO, 'backups', `dashboard_pre_whale_direction_${ts}.db`);
  if (!fs.existsSync(path.dirname(dest))) fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest)) fs.unlinkSync(dest);
  execFileSync('sqlite3', [DB_PATH, `VACUUM INTO '${dest}'`]);
  console.log('[migrate] ✅ 已备份 →', dest);
  return dest;
}

function derive(exFrom, exTo) {
  if (exFrom && exTo) return 'exchange-exchange';
  if (exFrom) return 'out';
  if (exTo) return 'in';
  return 'wallet-wallet';
}

async function main() {
  backup();

  const db = require('../db');
  db.pragma('busy_timeout = 30000');

  // ── 1. 加列（幂等）──
  const cols = db.prepare('PRAGMA table_info(whale_transfers)').all();
  const hasDirection = cols.some(c => c.name === 'direction');
  if (!hasDirection) {
    db.exec('ALTER TABLE whale_transfers ADD COLUMN direction TEXT');
    console.log('[migrate] ✅ 已加 direction 列');
  } else {
    console.log('[migrate] ℹ direction 列已存在，跳过 ALTER');
  }

  // ── 2. 建索引（幂等）──
  db.exec('CREATE INDEX IF NOT EXISTS idx_whale_direction ON whale_transfers(direction)');
  console.log('[migrate] ✅ 索引 idx_whale_direction 就绪');

  // ── 3. 分批回填 ──
  const { lookupEx } = require('../lib/exchange-labels');
  const total = db.prepare('SELECT COUNT(*) AS n FROM whale_transfers').get().n;
  console.log('[migrate] 总行数:', total);

  const BATCH = 5000;
  let offset = 0;
  let updated = 0;
  let exchanged = 0;

  const sel = db.prepare('SELECT id, chain, from_addr, to_addr FROM whale_transfers ORDER BY id LIMIT ? OFFSET ?');
  const upd = db.prepare('UPDATE whale_transfers SET ex_from = ?, ex_to = ?, direction = ? WHERE id = ?');

  const doBatch = db.transaction((rows) => {
    for (const r of rows) {
      const chainIsBtc = (r.chain || '').toUpperCase() === 'BTC';
      const exFrom = lookupEx(r.from_addr, chainIsBtc ? 'btc' : 'eth');
      const exTo = lookupEx(r.to_addr, chainIsBtc ? 'btc' : 'eth');
      const exFromName = exFrom ? exFrom.name : '';
      const exToName = exTo ? exTo.name : '';
      const direction = derive(exFromName, exToName);
      upd.run(exFromName, exToName, direction, r.id);
      if (direction !== 'wallet-wallet') exchanged++;
    }
  });

  while (offset < total) {
    const rows = sel.all(BATCH, offset);
    if (!rows.length) break;
    doBatch(rows);
    updated += rows.length;
    offset += BATCH;
    if (offset % 20000 === 0 || offset >= total) {
      console.log(`[migrate] 进度 ${offset}/${total}`);
    }
  }

  // ── 4. 打印结果 ──
  const dist = db.prepare('SELECT direction, COUNT(*) AS n FROM whale_transfers GROUP BY direction ORDER BY n DESC').all();
  const nonNull = db.prepare("SELECT COUNT(*) AS n FROM whale_transfers WHERE direction IS NOT NULL AND direction != ''").get().n;
  const coverage = total ? (exchanged / total * 100).toFixed(2) : '0.00';

  console.log('\n========== 回填结果 ==========');
  console.log('总行数:', total, '| 本次回填行数:', updated);
  console.log('命中交易所（direction ≠ wallet-wallet）:', exchanged, `(${coverage}%)`);
  console.log('direction 非空行数:', nonNull);
  console.log('\ndirection 分布:');
  for (const d of dist) console.log(`  ${(d.direction || '(null)')}: ${d.n}`);
  console.log('==============================\n');

  db.close();
}

main().catch(e => {
  console.error('[migrate] ❌ 失败:', e.message);
  process.exit(1);
});
