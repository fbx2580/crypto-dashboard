const Database = require('better-sqlite3');
const db = new Database('data/research.db', { readonly: true });

console.log('=== 1) tvl>=1e12 且 status=保留 (垃圾币) ===');
console.log(db.prepare(`SELECT chain, canonical_address, protocol, tvl_usd, volume_usd, status, drop_reason, token0_symbol, token1_symbol FROM pool_universe WHERE tvl_usd >= 1e12 AND status='保留' ORDER BY tvl_usd DESC`).all());
console.log('');
console.log('=== 1b) tvl>=1e12 全部 (不限 status) ===');
console.log(db.prepare(`SELECT status, COUNT(*) c FROM pool_universe WHERE tvl_usd >= 1e12 GROUP BY status`).all());
console.log('');
console.log('=== 2) 负值 tvl 总数 ===');
console.log(db.prepare(`SELECT COUNT(*) c FROM pool_universe WHERE tvl_usd < 0`).get());
console.log('=== 2b) 负值 tvl 按 status 分布 ===');
console.log(db.prepare(`SELECT status, COUNT(*) c FROM pool_universe WHERE tvl_usd < 0 GROUP BY status`).all());
console.log('=== 2c) 负值 tvl 按 chain 分布 ===');
console.log(db.prepare(`SELECT chain, COUNT(*) c FROM pool_universe WHERE tvl_usd < 0 GROUP BY chain`).all());
console.log('');
console.log('=== 3) 零值 tvl 总数 ===');
console.log(db.prepare(`SELECT COUNT(*) c FROM pool_universe WHERE tvl_usd = 0`).get());
console.log('=== 3b) 零值 tvl 且 volume>0 ===');
console.log(db.prepare(`SELECT COUNT(*) c FROM pool_universe WHERE tvl_usd = 0 AND volume_usd > 0`).get());
console.log(db.prepare(`SELECT chain, canonical_address, protocol, tvl_usd, volume_usd, status, drop_reason, token0_symbol, token1_symbol FROM pool_universe WHERE tvl_usd = 0 AND volume_usd > 0`).all());
console.log('');
console.log('=== 4) 已打标 gecko 的池数量 (pool_usd_price_source) ===');
const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`).all();
console.log(tables.map(t => t.name));
console.log('pool_usd_price_source 存在:', tables.some(t => t.name === 'pool_usd_price_source'));
if (tables.some(t => t.name === 'pool_usd_price_source')) {
  console.log(db.prepare(`SELECT COUNT(*) c FROM pool_usd_price_source`).get());
  console.log(db.prepare(`SELECT source, COUNT(*) c FROM (SELECT tvl_src AS source FROM pool_usd_price_source) GROUP BY source`).all());
  console.log('按 chain 分布:');
  console.log(db.prepare(`SELECT chain, COUNT(*) c FROM pool_usd_price_source GROUP BY chain`).all());
}
db.close();
