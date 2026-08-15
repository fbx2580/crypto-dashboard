// ─── 数据对齐层两张表验证脚本 ───
// 运行：cd /root/.openclaw/workspace/crypto-dashboard && node db/verify_alignment_tables.js
// 验证内容：
//   1) 两张表 schema（PRAGMA table_info 输出）
//   2) 联合唯一约束存在（PRAGMA index_list / index_info）
//   3) 插入测试数据 + 重复插入同 (pool_id,timeframe,time) 应被唯一约束拦截
//   4) 清理测试数据（不留脏数据）
const db = require('./index');

function dumpTableInfo(name) {
  const cols = db.prepare(`PRAGMA table_info(${name})`).all();
  console.log(`\n===== PRAGMA table_info(${name}) =====`);
  console.log('cid | name          | type     | notnull | dflt | pk');
  for (const c of cols) {
    console.log(
      String(c.cid).padEnd(3) + ' | ' +
      String(c.name).padEnd(13) + ' | ' +
      String(c.type).padEnd(8) + ' | ' +
      String(c.notnull).padEnd(7) + ' | ' +
      String(c.dflt_value === null ? '' : c.dflt_value).padEnd(5) + ' | ' +
      c.pk
    );
  }
  return cols;
}

function dumpUniqueIndex(name) {
  console.log(`\n===== PRAGMA index_list(${name}) =====`);
  const idxs = db.prepare(`PRAGMA index_list(${name})`).all();
  for (const i of idxs) {
    const info = db.prepare(`PRAGMA index_info(${i.name})`).all();
    const cols = info.map(x => x.name).join(', ');
    console.log(`index=${i.name}  unique=${i.unique}  origin=${i.origin}  cols=(${cols})`);
  }
}

// 1) schema
const metaCols = dumpTableInfo('pool_meta');
const axisCols = dumpTableInfo('pool_axis');

// 2) 唯一约束
dumpUniqueIndex('pool_meta');
dumpUniqueIndex('pool_axis');

// 3) 防重复写入验证
const TEST_POOL = '__verify_test_pool__';
const TEST_TIME = 1750000000;
const TEST_TF = '1m';

const insertMeta = db.prepare(`
  INSERT OR REPLACE INTO pool_meta
    (pool_id, pool_address, dex, network, base, quote, fee_tier, created_at, first_seen_at, last_seen_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
`);
insertMeta.run(TEST_POOL, '0xdeadbeef', 'uniswap_v3', 'eth', 'WETH', 'USDC', '0.05%', TEST_TIME, TEST_TIME);

const insertAxis = db.prepare(`
  INSERT INTO pool_axis
    (pool_id, timeframe, time, open, high, low, close, volume_usd, tvl_usd, fees_usd, turnover)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
insertAxis.run(TEST_POOL, TEST_TF, TEST_TIME, 100, 101, 99, 100.5, 50000, 200000, 25, 0.25);

console.log('\n===== 第一次插入 pool_axis 成功 =====');

let dupBlocked = false;
try {
  insertAxis.run(TEST_POOL, TEST_TF, TEST_TIME, 100, 101, 99, 100.5, 50000, 200000, 25, 0.25);
} catch (e) {
  dupBlocked = true;
  console.log(`重复插入被拦截：${e.message}`);
}

if (!dupBlocked) {
  console.log('!! 警告：重复插入未被拦截，唯一约束可能缺失 !!');
  process.exitCode = 1;
} else {
  console.log('\n===== 防重复验证通过：同 (pool_id,timeframe,time) 第二次插入被唯一约束拦截 =====');
}

// 4) 清理测试数据
db.prepare('DELETE FROM pool_axis WHERE pool_id = ?').run(TEST_POOL);
db.prepare('DELETE FROM pool_meta WHERE pool_id = ?').run(TEST_POOL);
console.log('\n已清理测试数据');

// 简单校验字段名是否与需求一致
const expectMeta = ['pool_id','pool_address','dex','network','base','quote','fee_tier','created_at','first_seen_at','last_seen_at'];
const expectAxis = ['pool_id','timeframe','time','open','high','low','close','volume_usd','tvl_usd','fees_usd','turnover'];
const gotMeta = metaCols.map(c => c.name);
const gotAxis = axisCols.map(c => c.name);
console.log('\npool_meta 字段匹配:', JSON.stringify(gotMeta) === JSON.stringify(expectMeta) ? 'OK' : 'MISMATCH', gotMeta.join(','));
console.log('pool_axis 字段匹配:', JSON.stringify(gotAxis) === JSON.stringify(expectAxis) ? 'OK' : 'MISMATCH', gotAxis.join(','));

process.exit(process.exitCode || 0);
