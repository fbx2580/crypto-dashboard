const Database = require('better-sqlite3');
const db = new Database('data/research.db', { readonly: true });

const pools = [
  '0x062b5073e30e0f4bdb5e7437cfdc659916d631c0',
  '0x07294086d6a7215797260301a41a69126f37323f',
];

for (const p of pools) {
  const cnt = db.prepare("SELECT COUNT(*) c FROM pool_hourly WHERE chain='eth' AND protocol='uniswap-v3' AND canonical_address=?").get(p).c;
  const neg = db.prepare("SELECT COUNT(*) c FROM pool_hourly WHERE chain='eth' AND protocol='uniswap-v3' AND canonical_address=? AND tvl_usd < 0").get(p).c;
  const negAll = db.prepare("SELECT COUNT(*) c FROM pool_hourly WHERE chain='eth' AND protocol='uniswap-v3' AND canonical_address=? AND (tvl_usd < 0 OR volume_usd < 0 OR fees_usd < 0)").get(p).c;
  const nullTvl = db.prepare("SELECT COUNT(*) c FROM pool_hourly WHERE chain='eth' AND protocol='uniswap-v3' AND canonical_address=? AND tvl_usd IS NULL").get(p).c;
  // primary key duplicates (chain, canonical_address, hour)
  const dup = db.prepare("SELECT COUNT(*) c FROM (SELECT chain, canonical_address, hour, COUNT(*) n FROM pool_hourly WHERE chain='eth' AND protocol='uniswap-v3' AND canonical_address=? GROUP BY chain, canonical_address, hour HAVING n>1)").get(p).c;
  const minH = db.prepare("SELECT MIN(hour) m, MAX(hour) x FROM pool_hourly WHERE chain='eth' AND protocol='uniswap-v3' AND canonical_address=?").get(p);
  const liquidityNull = db.prepare("SELECT COUNT(*) c FROM pool_hourly WHERE chain='eth' AND protocol='uniswap-v3' AND canonical_address=? AND liquidity IS NULL").get(p).c;
  const liquidityType = db.prepare("SELECT typeof(liquidity) t, liquidity FROM pool_hourly WHERE chain='eth' AND protocol='uniswap-v3' AND canonical_address=? AND liquidity IS NOT NULL LIMIT 1").get(p);
  const txNull = db.prepare("SELECT COUNT(*) c FROM pool_hourly WHERE chain='eth' AND protocol='uniswap-v3' AND canonical_address=? AND tx_count IS NULL").get(p).c;
  console.log(`\n=== ${p.slice(0,16)}… ===`);
  console.log(`  行数=${cnt} | 负tvl_usd=${neg} | 任意负值=${negAll} | null_tvl=${nullTvl} | 主键重复=${dup}`);
  console.log(`  hour范围=${minH.m}..${minH.x} | liquidity_null=${liquidityNull} | tx_count_null=${txNull}`);
  console.log(`  liquidity类型=${liquidityType.t} 样例=${liquidityType.liquidity}`);
  // sample 3 rows
  const sample = db.prepare("SELECT hour, open, high, low, close, volume_usd, fees_usd, tvl_usd, tx_count, token0_price, token1_price, liquidity, dq_flag FROM pool_hourly WHERE chain='eth' AND protocol='uniswap-v3' AND canonical_address=? ORDER BY hour LIMIT 3").all(p);
  console.log('  样例行:');
  for (const s of sample) console.log('   ', JSON.stringify(s));
}

// global check: negative tvl across the 2 pools + dq_flag
const dqFlag = db.prepare("SELECT dq_flag, COUNT(*) c FROM pool_hourly WHERE chain='eth' AND protocol='uniswap-v3' AND canonical_address IN (?,?) GROUP BY dq_flag").all(...pools);
console.log('\n=== dq_flag 分布（本次 2 池）===', JSON.stringify(dqFlag));

db.close();
