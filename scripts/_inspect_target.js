const Database = require('better-sqlite3');
const db = new Database('data/research.db', { readonly: true });

// 1) 目标集合
console.log('=== 目标集合: 负值 or (零值且 volume>0) ===');
const target = db.prepare(`
  SELECT chain, COUNT(*) c FROM pool_universe
  WHERE (tvl_usd < 0) OR (tvl_usd = 0 AND volume_usd > 0)
  GROUP BY chain
`).all();
console.log(target);
console.log('total =', db.prepare(`SELECT COUNT(*) c FROM pool_universe WHERE (tvl_usd < 0) OR (tvl_usd = 0 AND volume_usd > 0)`).get());

// 2) 与已打标 gecko 的重叠
console.log('\n=== 目标集合中已被 pool_usd_price_source 打标的数量 ===');
console.log(db.prepare(`
  SELECT COUNT(*) c FROM pool_universe p
  JOIN pool_usd_price_source s ON s.chain=p.chain AND s.canonical_address=p.canonical_address
  WHERE (p.tvl_usd < 0) OR (p.tvl_usd = 0 AND p.volume_usd > 0)
`).get());

// 3) 目标集合中 volume>=1000 的数量（可能捞回候选）
console.log('\n=== 目标集合 volume>=1000 的数量 ===');
console.log(db.prepare(`SELECT COUNT(*) c FROM pool_universe WHERE (tvl_usd < 0) OR (tvl_usd = 0 AND volume_usd > 0) AND volume_usd >= 1000`).get());

// 4) 目标集合中双稳定币（粗略：token0/token1 symbol 都含 USD/DAI 等）— 用精确白名单后面在脚本里做
console.log('\n=== 目标集合 protocol 分布 ===');
console.log(db.prepare(`SELECT chain, protocol, COUNT(*) c FROM pool_universe WHERE (tvl_usd < 0) OR (tvl_usd = 0 AND volume_usd > 0) GROUP BY chain, protocol ORDER BY chain, c DESC`).all());

// 5) 负值池 tx_count 分布
console.log('\n=== 负值池 tx_count 分布 (前10) ===');
console.log(db.prepare(`SELECT tx_count, COUNT(*) c FROM pool_universe WHERE tvl_usd < 0 GROUP BY tx_count ORDER BY c DESC LIMIT 10`).all());

db.close();
