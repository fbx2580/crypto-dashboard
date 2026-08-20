const Database = require('better-sqlite3');
const db = new Database('data/research.db', { readonly: true });

console.log('=== volume_usd magnitude by tx bucket ===');
console.log(db.prepare(`
  SELECT
    CASE WHEN tx_count IS NULL THEN 'null' WHEN tx_count=0 THEN '0' WHEN tx_count>=100 THEN '>=100' ELSE '1-99' END AS bucket,
    COUNT(*) c,
    MAX(volume_usd) mx_vol,
    AVG(volume_usd) avg_vol,
    SUM(CASE WHEN volume_usd > 1e15 THEN 1 ELSE 0 END) ge1e15,
    SUM(CASE WHEN volume_usd > 1e12 THEN 1 ELSE 0 END) ge1e12,
    SUM(CASE WHEN volume_usd > 1e9 THEN 1 ELSE 0 END) ge1e9
  FROM pool_universe GROUP BY bucket
`).all());

console.log('\n=== fee_tier distinct values ===');
console.log(db.prepare('SELECT fee_tier, COUNT(*) c FROM pool_universe GROUP BY fee_tier ORDER BY c DESC LIMIT 20').all());

console.log('\n=== volume_usd > 1e15 count total ===');
console.log(db.prepare('SELECT COUNT(*) c, MAX(volume_usd) mx FROM pool_universe WHERE volume_usd > 1e15').get());

console.log('\n=== volume_usd > 1e15 by bucket detail ===');
console.log(db.prepare(`
  SELECT
    CASE WHEN tx_count IS NULL THEN 'null' WHEN tx_count=0 THEN '0' WHEN tx_count>=100 THEN '>=100' ELSE '1-99' END AS bucket,
    COUNT(*) c
  FROM pool_universe WHERE volume_usd > 1e15 GROUP BY bucket
`).all());

db.close();
