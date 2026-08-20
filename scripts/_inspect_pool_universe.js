const Database = require('better-sqlite3');
const db = new Database('data/research.db', { readonly: true });

console.log('=== tables ===');
console.log(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name).join('\n'));

console.log('\n=== pool_universe schema ===');
console.log(db.prepare('PRAGMA table_info(pool_universe)').all().map(c => c.cid + '|' + c.name + '|' + c.type + '|notnull=' + c.notnull + '|dflt=' + c.dflt_value).join('\n'));

console.log('\n=== pool_universe count ===');
console.log(db.prepare('SELECT COUNT(*) c FROM pool_universe').get());

console.log('\n=== tx_count buckets ===');
console.log(db.prepare(`
  SELECT CASE
    WHEN tx_count IS NULL THEN 'null'
    WHEN tx_count = 0 THEN '0'
    WHEN tx_count >= 100 THEN '>=100'
    ELSE '1-99'
  END AS bucket, COUNT(*) c
  FROM pool_universe GROUP BY bucket ORDER BY bucket
`).all());

console.log('\n=== volume magnitude ===');
console.log(db.prepare('SELECT COUNT(*) c, MAX(volume_usd) mx, MIN(volume_usd) mn FROM pool_universe').get());

console.log('\n=== top volume rows ===');
console.log(db.prepare('SELECT canonical_address, chain, tx_count, volume_usd, tvl_usd, fees_usd, fee_tier FROM pool_universe ORDER BY volume_usd DESC LIMIT 5').all());

console.log('\n=== sample rows ===');
console.log(db.prepare('SELECT canonical_address, chain, base, quote, tx_count, fee_tier, volume_usd, tvl_usd, fees_usd FROM pool_universe LIMIT 8').all());

console.log('\n=== distinct fee_tier values (top) ===');
console.log(db.prepare('SELECT fee_tier, COUNT(*) c FROM pool_universe GROUP BY fee_tier ORDER BY c DESC LIMIT 15').all());

db.close();
