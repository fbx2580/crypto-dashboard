#!/usr/bin/env node
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const KEY = fs.readFileSync(path.join(__dirname, '..', 'secrets', 'thegraph.key'), 'utf8').trim();
async function gql(id, q) {
  const ep = `https://gateway.thegraph.com/api/${KEY}/subgraphs/id/${id}`;
  const r = await axios.post(ep, { query: q }, { timeout: 60000, headers: { 'Content-Type': 'application/json' } });
  return r.data;
}
(async () => {
  for (const c of [{ n: 'bsc-v4', id: 'EAq1nJKgjnuKH6Gj4RFjCW7LcL7E2uipbncdwV7TTWkX' }, { n: 'eth-v4', id: 'DiYPVdygkfjDWhbxGSqAQxwBKmfKnkWQojqeM2rkLb3G' }]) {
    console.log('\n=== ' + c.n + ' ===');
    const r1 = await gql(c.id, `query{ __type(name:"PoolManager"){ fields{ name } } }`);
    console.log('PoolManager fields:', (r1.data.__type && r1.data.__type.fields || []).map(f => f.name).join(', '));
    const r2 = await gql(c.id, `query{ poolManagers(first:1){ id poolCount } }`);
    console.log('poolManagers:', JSON.stringify(r2.data && r2.data.poolManagers));
    const r4 = await gql(c.id, `query{ bundles(first:1){ id } }`).catch(e => null);
    console.log('bundles:', JSON.stringify(r4 && r4.data && r4.data.bundles));
  }
})();
