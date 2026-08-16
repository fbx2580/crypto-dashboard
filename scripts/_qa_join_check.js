#!/usr/bin/env node
// QA 验收脚本：验证 pool_meta.pool_id → The Graph Pool(id) join 命中情况
const graph = require('../modules/thegraph');

const ids = [
  '0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640', // WETH/USDC (backfilled)
  '0x11b815efb8f581194ae79006d24e0d814b7697f6', // WETH/USDT (backfilled)
  '0x4585fe77225b41b697c938b018e2ac67ac5a20c0', // WBTC/WETH (incr only)
  '0x745ed21124474c643bd14a8a924f611e18e928f5', // KINGPINS/WETH (suspected missing)
];

(async () => {
  for (const id of ids) {
    try {
      const p = await graph.fetchPool(id);
      if (p && p.id) {
        console.log(`HIT   ${id}  token0=${p.token0 ? p.token0.symbol : '?'}  token1=${p.token1 ? p.token1.symbol : '?'}  feeTier=${p.feeTier}  tvlUSD=${p.totalValueLockedUSD}`);
      } else {
        console.log(`MISS  ${id}  (Pool(id) 返回 null)`);
      }
    } catch (e) {
      console.log(`ERR   ${id}  ${e.message}`);
    }
  }
})();
