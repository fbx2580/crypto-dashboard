#!/usr/bin/env node
// 冒烟：摸清 6 子图的 poolDayDatas 实体名 + 字段名
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const Database = require('better-sqlite3');

const KEY = fs.readFileSync(path.join(__dirname, '..', 'secrets', 'thegraph.key'), 'utf8').trim();
const DB = new Database(path.join(__dirname, '..', 'data', 'research.db'), { readonly: true });

const SUBGRAPHS = [
  { key: 'bsc/uniswap-v3',      id: 'G5MUbSBM7Nsrm9tH2tGQUiAF4SZDGf2qeo1xPLYjKr7K' },
  { key: 'bsc/uniswap-v4',      id: 'EAq1nJKgjnuKH6Gj4RFjCW7LcL7E2uipbncdwV7TTWkX' },
  { key: 'eth/uniswap-v3',      id: '5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV' },
  { key: 'eth/uniswap-v4',      id: 'DiYPVdygkfjDWhbxGSqAQxwBKmfKnkWQojqeM2rkLb3G' },
  { key: 'eth/pancakeswap-v3',  id: 'CJYGNhb7RvnhfBDjqpRnD3oxgyhibzc7fkAMa38YV3oS' },
  { key: 'bsc/pancakeswap-v3',  id: 'Hv1GncLY5docZoGtXjo4kwbTvxm3MAhVZqBZE4sUT9eZ' },
];

function endpoint(id) {
  return `https://gateway.thegraph.com/api/${KEY}/subgraphs/id/${id}`;
}
async function graphql(id, query, variables) {
  const res = await axios.post(endpoint(id), { query, variables: variables || {} }, {
    timeout: 60000,
    headers: { 'Content-Type': 'application/json' },
  });
  return res.data;
}
function samplePool(chain, protocol) {
  const row = DB.prepare(
    "SELECT canonical_address FROM pool_universe WHERE status='保留' AND chain=? AND protocol=? ORDER BY tx_count DESC LIMIT 1"
  ).get(chain, protocol);
  return row ? row.canonical_address : null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  for (const sg of SUBGRAPHS) {
    const [chain, protocol] = sg.key.split('/');
    const pool = samplePool(chain, protocol);
    console.log('\n' + '='.repeat(80));
    console.log(`SUBGRAPH ${sg.key}  id=${sg.id}`);
    console.log(`  样本池: ${pool || '(无候选池!)'}`);
    if (!pool) continue;

    const q = `query($p:String!){
      poolDayDatas(where:{pool:$p}, orderBy: date, orderDirection: desc, first: 2) {
        id date volumeUSD feesUSD tvlUSD txCount close
        open high low liquidity sqrtPrice token0Price token1Price
      }
    }`;
    try {
      const body = await graphql(sg.id, q, { p: pool });
      if (body && Array.isArray(body.errors) && body.errors.length) {
        console.log(`  ✗ ${body.errors[0].message}`);
        continue;
      }
      const arr = body && body.data && body.data.poolDayDatas;
      console.log(`  ✅ poolDayDatas 命中，条数=${arr ? arr.length : 0}`);
      if (arr && arr.length) {
        console.log(`  最新条:`);
        console.log(JSON.stringify(arr[0], null, 2));
      }
    } catch (e) {
      const st = e.response ? e.response.status : 0;
      const msg = (e.response && e.response.data && JSON.stringify(e.response.data)) || e.message;
      console.log(`  ✗ HTTP/err status=${st} ${msg.slice(0, 300)}`);
    }
    await sleep(800);
  }
}

main().then(() => { DB.close(); }).catch((e) => { console.error('✗', e.message); process.exit(1); });
