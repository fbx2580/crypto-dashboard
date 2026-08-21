const Database = require('better-sqlite3');
const db = new Database('data/research.db', { readonly: true });

console.log('=== 目标集合中已被打标的 2 个池详情 ===');
console.log(db.prepare(`
  SELECT p.chain, p.canonical_address, p.tvl_usd, p.volume_usd, p.status, p.drop_reason, s.tvl_src, s.volume_src, s.fixed_at
  FROM pool_universe p
  JOIN pool_usd_price_source s ON s.chain=p.chain AND s.canonical_address=p.canonical_address
  WHERE (p.tvl_usd < 0) OR (p.tvl_usd = 0 AND p.volume_usd > 0)
`).all());

console.log('\n=== 负值池 volume 分布 ===');
console.log(db.prepare(`SELECT CASE WHEN volume_usd>=1000 THEN '>=1000' WHEN volume_usd>0 THEN '0~1000' ELSE '=0' END AS v, COUNT(*) c FROM pool_universe WHERE tvl_usd<0 GROUP BY v`).all());

console.log('\n=== 负值池的 volume 前几个 sample ===');
console.log(db.prepare(`SELECT chain, canonical_address, tvl_usd, volume_usd FROM pool_universe WHERE tvl_usd<0 AND volume_usd=0 LIMIT 3`).all());
db.close();
