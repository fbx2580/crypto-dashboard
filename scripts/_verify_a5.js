const Database = require('better-sqlite3');
const raw = new Database('data/raw.db', { readonly: true });
const res = new Database('data/research.db', { readonly: true });

// liquidity/sqrt_price 精度对比：随机 200 行非零流动性小时级
const hr = raw.prepare("SELECT pool_id, period_start_unix AS t, liquidity, sqrt_price FROM raw_pool_hour_data WHERE liquidity <> '0' ORDER BY random() LIMIT 200").all();
let liqMatch = 0, liqMismatch = 0, spMatch = 0, spMismatch = 0;
for (const r of hr) {
  const a = res.prepare("SELECT liquidity, sqrt_price, price FROM pool_axis WHERE pool_id=? AND timeframe='1h' AND time=?").get(r.pool_id, r.t);
  if (!a) { console.log('MISSING axis row', r.pool_id, r.t); continue; }
  if (String(a.liquidity) === String(r.liquidity)) liqMatch++; else { liqMismatch++; console.log('LIQ MISMATCH', r.pool_id, r.t); }
  if (String(a.sqrt_price) === String(r.sqrt_price)) spMatch++; else { spMismatch++; console.log('SP MISMATCH', r.pool_id, r.t); }
}
console.log(`liquidity: match=${liqMatch} mismatch=${liqMismatch}`);
console.log(`sqrt_price: match=${spMatch} mismatch=${spMismatch}`);

// price vs close 一致性（应逐位一致，相对误差 ~1e-15）
const known = res.prepare("SELECT pool_id, timeframe, time, close, price FROM pool_axis WHERE price IS NOT NULL AND pool_id='0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640' ORDER BY time LIMIT 5").all();
for (const k of known) console.log('WETH/USDC', k.timeframe, k.time, 'close=', k.close.toFixed(6), 'price=', k.price.toFixed(6), 'relErr=', (Math.abs(k.close - k.price) / k.close).toExponential(2));

// 大整数 liquidity 抽样展示（确认 TEXT 保精度，非科学计数法）
const big = raw.prepare("SELECT pool_id, liquidity, sqrt_price FROM raw_pool_hour_data WHERE liquidity <> '0' ORDER BY length(liquidity) DESC LIMIT 2").all();
for (const b of big) {
  const a = res.prepare("SELECT liquidity, sqrt_price FROM pool_axis WHERE pool_id=? AND timeframe='1h' ORDER BY length(liquidity) DESC LIMIT 1").get(b.pool_id);
  console.log('BIG liquidity raw =', b.liquidity);
  console.log('BIG liquidity axis=', a.liquidity, 'equal=', String(a.liquidity) === String(b.liquidity));
  console.log('BIG sqrt_price raw =', b.sqrt_price);
  console.log('BIG sqrt_price axis=', a.sqrt_price, 'equal=', String(a.sqrt_price) === String(b.sqrt_price));
}
res.close(); raw.close();
