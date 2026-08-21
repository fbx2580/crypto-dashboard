const Database = require('better-sqlite3');
const db = new Database('data/research.db', { readonly: true });

const STABLE = {
  bsc: ['0x55d398326f99059ff775485246999027b3197955','0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d','0xe9e7cea3dedca5984780bafc599bd69add087d56','0xc5f0f7b66764f6ec8c8dff7ba683102295e16409','0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3','0x14016e85a25aeb13065688cafb43044c2ef86784'],
  eth: ['0xdac17f958d2ee523a2206206994597c13d831ec7','0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48','0x6b175474e89094c44da98b954eedeac495271d0f'],
};
const inL = (arr) => arr.map(a=>`'${a}'`).join(',');
const dual = `( (p.chain='bsc' AND LOWER(COALESCE(p.token0,'')) IN (${inL(STABLE.bsc)}) AND LOWER(COALESCE(p.token1,'')) IN (${inL(STABLE.bsc)})) OR (p.chain='eth' AND LOWER(COALESCE(p.token0,'')) IN (${inL(STABLE.eth)}) AND LOWER(COALESCE(p.token1,'')) IN (${inL(STABLE.eth)})) )`;

console.log('========== 边界补救 验收审计 ==========');

// ① 13 垃圾币
const junk = db.prepare(`SELECT chain, protocol, token0_symbol, token1_symbol, tvl_usd, status, drop_reason FROM pool_universe WHERE tvl_usd>=1e12 ORDER BY tvl_usd DESC`).all();
console.log(`\n① 天文数字池(tvl>=1e12): ${junk.length} 个`);
for (const j of junk) console.log(`   ${j.chain} ${j.protocol} ${j.token0_symbol}/${j.token1_symbol} | status=${j.status} drop=${j.drop_reason}`);
const junkKept = junk.filter(j => j.status==='保留').length;
console.log(`   → 仍保留的: ${junkKept} ${junkKept===0?'✅':'❌'}`);

// ② 打标
const tagThisRun = db.prepare(`SELECT COUNT(*) c FROM pool_usd_price_source WHERE volume_src IS NULL`).get().c;
const tagAll = db.prepare(`SELECT COUNT(*) c FROM pool_usd_price_source`).get().c;
console.log(`\n② 打标表 pool_usd_price_source 总行数: ${tagAll} | 本轮新增(volume_src IS NULL): ${tagThisRun}`);

// 目标集合（本轮边界补救范围）
const target = db.prepare(`
  SELECT DISTINCT p.chain, p.canonical_address
  FROM pool_universe p
  LEFT JOIN pool_usd_price_source s ON s.chain=p.chain AND s.canonical_address=p.canonical_address
  WHERE (p.tvl_usd < 0) OR (p.tvl_usd = 0 AND p.volume_usd > 0)
     OR (s.canonical_address IS NOT NULL AND s.volume_src IS NULL)
`).all();
console.log(`\n   边界补救目标集合: ${target.length} 个池`);

// ③ 捞回真池审计
const recovered = db.prepare(`
  SELECT p.chain, p.protocol, p.token0_symbol, p.token1_symbol, p.tvl_usd, p.volume_usd
  FROM pool_universe p
  LEFT JOIN pool_usd_price_source s ON s.chain=p.chain AND s.canonical_address=p.canonical_address
  WHERE (s.canonical_address IS NOT NULL AND s.volume_src IS NULL)
     AND p.status='保留'
  ORDER BY p.tvl_usd DESC
`).all();
console.log(`\n③ 本轮捞回(status=保留)的池: ${recovered.length} 个`);
let badRecover = 0;
for (const r of recovered) {
  const ok = r.tvl_usd >= 50000 && r.volume_usd >= 1000;
  if (!ok) { badRecover++; console.log(`   ❌ 不满足门槛: ${r.chain} ${r.token0_symbol}/${r.token1_symbol} tvl=${r.tvl_usd} vol=${r.volume_usd}`); }
}
console.log(`   → 满足 tvl>=50000 AND volume>=1000: ${recovered.length - badRecover}/${recovered.length} ${badRecover===0?'✅':'❌'}`);
console.log('   捞回池样例(前8):');
for (const r of recovered.slice(0,8)) console.log(`     ${r.chain} ${r.protocol} ${r.token0_symbol}/${r.token1_symbol} tvl=${r.tvl_usd.toFixed(2)} vol=${r.volume_usd.toFixed(2)}`);

// ③b 漏捞审计：目标集合中满足门槛但 status != 保留 的（应=0）
const missed = db.prepare(`
  SELECT p.chain, p.canonical_address, p.tvl_usd, p.volume_usd, p.status
  FROM pool_universe p
  LEFT JOIN pool_usd_price_source s ON s.chain=p.chain AND s.canonical_address=p.canonical_address
  WHERE (s.canonical_address IS NOT NULL AND s.volume_src IS NULL)
     AND p.tvl_usd >= 50000 AND p.volume_usd >= 1000
     AND NOT ${dual}
     AND p.status != '保留'
`).all();
console.log(`\n   漏捞(满足门槛却非保留): ${missed.length} ${missed.length===0?'✅':'❌'}`);
for (const m of missed.slice(0,10)) console.log(`     ${m.chain} ${m.canonical_address.slice(0,20)} tvl=${m.tvl_usd} vol=${m.volume_usd} status=${m.status}`);

// ③c 误捞审计：target 中 status=保留 但其实是双稳定币 的
const dualRecovered = db.prepare(`
  SELECT COUNT(*) c FROM pool_universe p
  LEFT JOIN pool_usd_price_source s ON s.chain=p.chain AND s.canonical_address=p.canonical_address
  WHERE (s.canonical_address IS NOT NULL AND s.volume_src IS NULL) AND p.status='保留' AND ${dual}
`).get().c;
console.log(`\n   误捞双稳定币: ${dualRecovered} ${dualRecovered===0?'✅':'❌'}`);

// ④ 不物理删行
const total = db.prepare('SELECT COUNT(*) c FROM pool_universe').get().c;
console.log(`\n④ 总行数: ${total} ${total===486394?'✅(未物理删行)':'❌'}`);

// ⑤ 负值残留
const neg = db.prepare('SELECT COUNT(*) c FROM pool_universe WHERE tvl_usd<0').get().c;
console.log(`⑤ 负值 tvl 残留: ${neg} ${neg===0?'✅':'❌'}`);

// ⑥ 最终三分类
console.log('\n⑥ 最终三分类:');
const stat = db.prepare('SELECT status, COUNT(*) c FROM pool_universe GROUP BY status').all();
let s=0; for (const x of stat) { console.log(`   ${x.status}: ${x.c}`); s+=x.c; }
console.log(`   合计: ${s}`);

// ⑦ 目标集合最终 drop_reason 分布
console.log('\n⑦ 目标集合最终状态分布:');
const dist = db.prepare(`
  SELECT p.status, p.drop_reason, COUNT(*) c
  FROM pool_universe p
  LEFT JOIN pool_usd_price_source s ON s.chain=p.chain AND s.canonical_address=p.canonical_address
  WHERE (s.canonical_address IS NOT NULL AND s.volume_src IS NULL)
  GROUP BY p.status, p.drop_reason ORDER BY c DESC
`).all();
for (const d of dist) console.log(`   ${d.status} | ${d.drop_reason}: ${d.c}`);

db.close();
