const Database = require('better-sqlite3');
const db = new Database('data/research.db', { readonly: true });

console.log('=== tables ===');
console.log(db.prepare('SELECT name FROM sqlite_master WHERE type=\'table\' ORDER BY name').all().map(r => r.name).join('\n'));

console.log('\n=== token_meta schema ===');
try {
  console.log(db.prepare('PRAGMA table_info(token_meta)').all().map(c => c.name + '|' + c.type).join('\n'));
} catch (e) { console.log('no token_meta: ' + e.message); }

console.log('\n=== token_meta count ===');
try { console.log(JSON.stringify(db.prepare('SELECT COUNT(*) c FROM token_meta').get())); } catch (e) { console.log('n/a ' + e.message); }

console.log('\n=== token_meta sample (first 10) ===');
try { console.log(JSON.stringify(db.prepare('SELECT * FROM token_meta LIMIT 10').all(), null, 1)); } catch (e) { console.log('n/a ' + e.message); }

console.log('\n=== whitelist addresses from pool_universe (bsc) ===');
const syms = ['USDT', 'USDC', 'BUSD', 'FDUSD', 'DAI', 'TUSD', 'WBNB', 'ETH', 'BTCB'];
for (const s of syms) {
  const set = new Map();
  const r0 = db.prepare('SELECT DISTINCT token0, token0_symbol FROM pool_universe WHERE chain=? AND UPPER(token0_symbol)=?').all('bsc', s);
  const r1 = db.prepare('SELECT DISTINCT token1, token1_symbol FROM pool_universe WHERE chain=? AND UPPER(token1_symbol)=?').all('bsc', s);
  for (const r of r0) set.set(String(r.token0).toLowerCase(), r.token0_symbol);
  for (const r of r1) set.set(String(r.token1).toLowerCase(), r.token1_symbol);
  console.log(s + ' -> ' + JSON.stringify(Array.from(set.entries())));
}

db.close();
