#!/usr/bin/env node
// 一次性只读探针：核实 5 组合子图 schema + 总数字段 + 字段全（不改库、不拉全量）
const path = require('path');
const fs = require('fs');
const axios = require('axios');

const KEY = fs.readFileSync(path.join(__dirname, '..', 'secrets', 'thegraph.key'), 'utf8').trim();

const COMBOS = [
  { name: 'bsc-uniswap-v3',  chain: 'bsc', protocol: 'uniswap-v3',  id: 'G5MUbSBM7Nsrm9tH2tGQUiAF4SZDGf2qeo1xPLYjKr7K' },
  { name: 'bsc-uniswap-v4',  chain: 'bsc', protocol: 'uniswap-v4',  id: 'EAq1nJKgjnuKH6Gj4RFjCW7LcL7E2uipbncdwV7TTWkX' },
  { name: 'eth-uniswap-v3',  chain: 'eth', protocol: 'uniswap-v3',  id: '5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV' },
  { name: 'eth-uniswap-v4',  chain: 'eth', protocol: 'uniswap-v4',  id: 'DiYPVdygkfjDWhbxGSqAQxwBKmfKnkWQojqeM2rkLb3G' },
  { name: 'eth-pancakeswap-v3', chain: 'eth', protocol: 'pancakeswap-v3', id: 'CJYGNhb7RvnhfBDjqpRnD3oxgyhibzc7fkAMa38YV3oS' },
];

async function gql(subgraphId, query, variables) {
  const endpoint = `https://gateway.thegraph.com/api/${KEY}/subgraphs/id/${subgraphId}`;
  const res = await axios.post(endpoint, { query, variables: variables || {} }, {
    timeout: 60000, headers: { 'Content-Type': 'application/json' },
  });
  return res.data;
}

async function probe(c) {
  console.log('\n' + '='.repeat(70));
  console.log(`探针 ${c.name}  (subgraph ${c.id})`);
  // 1. Pool 实体字段内省
  try {
    const intro = await gql(c.id, `
      query { __type(name: "Pool") { fields { name } } }
    `);
    const fields = (intro.data && intro.data.__type && intro.data.__type.fields || []).map(f => f.name);
    console.log(`Pool 字段(${fields.length}):`, fields.join(', '));
  } catch (e) {
    console.log('Pool 内省失败:', (e.response && e.response.data) || e.message);
  }
  // 2. 总数实体探测（factory/factories 等）
  try {
    const q = gql(c.id, `
      query {
        _meta { block { number } hasIndexingErrors }
        factories(first: 1) { id poolCount }
      }
    `).then(r => r).catch(() => null);
    const r = await q;
    console.log('factories:', r && r.data ? JSON.stringify(r.data) : '(无 factories 实体或报错)');
  } catch (e) {
    console.log('factories 探测失败:', (e.response && e.response.data && JSON.stringify(e.response.data)) || e.message);
  }
}

(async () => {
  for (const c of COMBOS) {
    try { await probe(c); } catch (e) { console.log(`${c.name} 探针异常:`, e.message); }
  }
})();
