const axios = require('axios');
const Database = require('better-sqlite3');

(async () => {
  const db = new Database('data/research.db', { readonly: true });
  const bscV4 = '0x01f006177331e730d4c714a0c0473f32634ada0fc3a273af9721c7ada3645009';
  const bscV3 = db.prepare(`SELECT canonical_address FROM pool_universe WHERE tvl_usd < 0 AND chain='bsc' AND protocol='uniswap-v3' LIMIT 1`).get();
  const ethNeg = db.prepare(`SELECT canonical_address FROM pool_universe WHERE tvl_usd < 0 AND chain='eth' ORDER BY canonical_address LIMIT 3`).all();
  const zeroBsc = '0x076c813c39771fb8218d5840cf846c3b8c285b70';
  db.close();

  const test = async (chain, addrs, label) => {
    const url = `https://api.geckoterminal.com/api/v2/networks/${chain}/pools/multi/${addrs.join(',')}`;
    try {
      const r = await axios.get(url, { timeout: 30000, headers: { 'User-Agent': 'crypto-dashboard-fix/2.0' } });
      const d = r.data.data || [];
      console.log(`[${label}] status=${r.status} returned=${d.length} of ${addrs.length}`);
      for (const p of d.slice(0, 8)) {
        const a = p.attributes || {};
        console.log('  addr=', (a.address || '').slice(0, 24), 'reserve_in_usd=', a.reserve_in_usd, 'vol_h24=', a.volume_usd && a.volume_usd.h24, 'name=', a.name);
      }
    } catch (e) {
      console.log(`[${label}] ERR status=${e.response ? e.response.status : 0} ${e.message}`);
    }
  };

  await test('bsc', [bscV4], 'bsc-v4-66char');
  if (bscV3) await test('bsc', [bscV3.canonical_address], 'bsc-v3');
  await test('eth', ethNeg.map(r => r.canonical_address), 'eth-neg');
  await test('bsc', [zeroBsc], 'bsc-zero-with-vol');
})();
