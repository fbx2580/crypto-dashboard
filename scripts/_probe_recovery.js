const axios = require('axios');
const Database = require('better-sqlite3');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const db = new Database('data/research.db', { readonly: true });
  // 负值池中 volume>=1000 的候选（可能捞回），按 chain 统计
  const cand = db.prepare(`
    SELECT chain, COUNT(*) c FROM pool_universe
    WHERE tvl_usd < 0 AND volume_usd >= 1000
    GROUP BY chain
  `).all();
  console.log('负值且 volume>=1000 候选:', cand);

  // 取 eth 负值且 volume>=1000 的样本（前 90 个），探 reserve 分布
  const rows = db.prepare(`
    SELECT chain, canonical_address, tvl_usd, volume_usd FROM pool_universe
    WHERE tvl_usd < 0 AND volume_usd >= 1000 AND chain='eth'
    ORDER BY volume_usd DESC LIMIT 90
  `).all();
  db.close();
  console.log('探针样本(eth, vol>=1000, 按volume降序):', rows.length);

  const BATCH = 30;
  let geReserve50k = 0, reserve1k_50k = 0, reserve0_1k = 0, nullRes = 0, fake = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    const url = `https://api.geckoterminal.com/api/v2/networks/eth/pools/multi/${batch.map(r => r.canonical_address).join(',')}`;
    let r;
    try {
      r = await axios.get(url, { timeout: 30000, headers: { 'User-Agent': 'crypto-dashboard-fix/2.0' } });
    } catch (e) {
      console.log('batch err', e.response && e.response.status, e.message);
      await sleep(2000);
      continue;
    }
    const data = (r.data && r.data.data) || [];
    const found = new Map();
    for (const p of data) {
      const a = p.attributes || {};
      found.set(String(a.address || '').toLowerCase(), a.reserve_in_usd);
    }
    for (const row of batch) {
      const a = row.canonical_address.toLowerCase();
      if (!found.has(a)) { nullRes++; continue; }
      const v = found.get(a);
      if (v == null) { nullRes++; }
      else if (v >= 1e12) { fake++; }
      else if (v >= 50000) { geReserve50k++; console.log(`  >=50k  reserve=${v}  vol=${row.volume_usd}  ${a.slice(0,18)}`); }
      else if (v >= 1000) { reserve1k_50k++; }
      else { reserve0_1k++; }
    }
    if (i + BATCH < rows.length) await sleep(2000);
  }
  console.log(`\n结果(样本 ${rows.length}): reserve>=50k=${geReserve50k} | 1k~50k=${reserve1k_50k} | 0~1k=${reserve0_1k} | null=${nullRes} | fake>=1e12=${fake}`);
})();
