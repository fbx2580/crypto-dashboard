#!/usr/bin/env node
// 探针2：V4 子图总数字段探测 + 全实体列表
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const KEY = fs.readFileSync(path.join(__dirname, '..', 'secrets', 'thegraph.key'), 'utf8').trim();

const COMBOS = [
  { name: 'bsc-uniswap-v4', id: 'EAq1nJKgjnuKH6Gj4RFjCW7LcL7E2uipbncdwV7TTWkX' },
  { name: 'eth-uniswap-v4', id: 'DiYPVdygkfjDWhbxGSqAQxwBKmfKnkWQojqeM2rkLb3G' },
];

async function gql(subgraphId, query) {
  const endpoint = `https://gateway.thegraph.com/api/${KEY}/subgraphs/id/${subgraphId}`;
  const res = await axios.post(endpoint, { query }, { timeout: 60000, headers: { 'Content-Type': 'application/json' } });
  return res.data;
}

(async () => {
  for (const c of COMBOS) {
    console.log('\n' + '='.repeat(70));
    console.log(`探针 ${c.name}`);
    // 顶层查询实体
    try {
      const r = await gql(c.id, `query { __schema { queryType { fields { name } } } }`);
      const names = (r.data.__schema.queryType.fields || []).map(f => f.name);
      console.log('顶层实体:', names.join(', '));
    } catch (e) { console.log('schema 失败:', e.message); }

    // 逐个尝试可能的 count 实体
    for (const ent of ['factories', 'factory', 'uniswapFactories', 'uniswapFactory', 'protocols', 'protocolStats', 'dexes', 'dexAmmProtocols']) {
      try {
        const r = await gql(c.id, `query { ${ent}(first: 1) { id poolCount } }`);
        if (r.data && r.data[ent]) console.log(`${ent}:`, JSON.stringify(r.data[ent]));
      } catch (e) {
        const msg = (e.response && e.response.data && e.response.data.errors && e.response.data.errors[0] && e.response.data.errors[0].message) || e.message;
        if (!/Cannot query field|does not exist|Unknown/.test(msg)) console.log(`${ent}: 报错 ${msg}`);
      }
    }
  }
})();
