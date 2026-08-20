const Database = require('better-sqlite3');
const db = new Database('data/research.db', { readonly: true });
const STABLE = new Set([
  '0x55d398326f99059ff775485246999027b3197955', // USDT
  '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', // USDC
  '0xe9e7cea3dedca5984780bafc599bd69add087d56', // BUSD
  '0xc5f0f7b66764f6ec8c8dff7ba683102295e16409', // FDUSD
  '0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3', // DAI
  '0x14016e85a25aeb13065688cafb43044c2ef86784', // TUSD
]);
const WBNB = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c';
const rows = db.prepare(
  'SELECT canonical_address, token0, token1, token0_symbol, token1_symbol, token0_decimals, token1_decimals, liquidity, sqrt_price, tvl_usd, tx_count, volume_usd ' +
  'FROM pool_universe WHERE chain=? AND tx_count>=100 AND (' +
  '(token0=? AND token1 IN (?,?,?,?,?,?)) OR (token1=? AND token0 IN (?,?,?,?,?,?))' +
  ') ORDER BY tvl_usd DESC LIMIT 10'
).all('bsc', WBNB, ...STABLE, WBNB, ...STABLE);
console.log(JSON.stringify(rows, null, 1));
db.close();
