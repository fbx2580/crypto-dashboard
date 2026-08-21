#!/usr/bin/env node
// 冒烟：对每个候选子图 ID 发 { pools(first:1){ id } }，判定可得性。只读，不落库。
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const KEY = fs.readFileSync(path.join(__dirname, '..', 'secrets', 'thegraph.key'), 'utf8').trim();

const CANDIDATES = [
  ['BSC_UniV3',            'G5MUbSBM7Nsrm9tH2tGQUiAF4SZDGf2qeo1xPLYjKr7K'],
  ['BSC_UniV4_bnb',        'EAq1nJKgjnuKH6Gj4RFjCW7LcL7E2uipbncdwV7TTWkX'],
  ['BSC_UniV4_bsc',        '2qQpC8inZPZL4tYfRQPFGZhsE8mYzE67n5z3Yf5uuKMu'],
  ['ETH_UniV4',            'DiYPVdygkfjDWhbxGSqAQxwBKmfKnkWQojqeM2rkLb3G'],
  ['ETH_UniV4_alt',        '6XvRX3WHSvzBVTiPdF66XSBVbxWuHqijWANbjJxRDyzr'],
  ['ETH_PancakeV3',        'CJYGNhb7RvnhfBDjqpRnD3oxgyhibzc7fkAMa38YV3oS'],
  ['ETH_PancakeV3_alt',    'JAGXF8B14mpB8QGKnwhKTs5JxsQZBJQvbDGFcWwL7gbm'],
  ['Base_UniV3_messari',   'FUbEPQw1oMghy39fwWBFY5fE6MXPXZQtjncQy2cXdrNS'],
  ['Base_UniV4',           'HNCFA9TyBqpo5qpe6QreQABAA1kV8g46mhkCcicu6v2R'],
  ['Base_UniV4_alt',       '2L6yxqUZ7dT6GWoTy9qxNBkf9kEk65me3XPMvbGsmJUZ'],
  ['Base_PancakeV3',       '5YYKGBcRkJs6tmDfB3RpHdbK2R5KBACHQebXVgbUcYQp'],
];

const QUERY = { query: '{ pools(first:1){ id } }' };

async function smoke(name, id) {
  const url = `https://gateway.thegraph.com/api/${KEY}/subgraphs/id/${id}`;
  try {
    const res = await axios.post(url, QUERY, { timeout: 45000, headers: { 'Content-Type': 'application/json' } });
    const body = res.data;
    const status = res.status;
    let verdict = '', detail = '';
    if (body && Array.isArray(body.errors) && body.errors.length) {
      verdict = 'GRAPHQL_ERROR';
      detail = body.errors.map(e => e.message).join(' | ').slice(0, 220);
    } else if (body && body.data && Array.isArray(body.data.pools)) {
      verdict = body.data.pools.length > 0 ? 'OK_DATA' : 'OK_EMPTY';
      detail = body.data.pools.length > 0 ? (body.data.pools[0].id || '(no id)') : 'pools=[]';
    } else {
      verdict = 'NO_DATA';
      detail = JSON.stringify(body).slice(0, 220);
    }
    console.log(`[${verdict}] ${name} | http=${status} | ${detail}`);
    return { name, id, http: status, verdict, detail };
  } catch (e) {
    const status = e.response ? e.response.status : 0;
    let detail = e.message.slice(0, 160);
    if (e.response && e.response.data) detail += ' | ' + JSON.stringify(e.response.data).slice(0, 150);
    console.log(`[HTTP_ERR ${status}] ${name} | ${detail}`);
    return { name, id, http: status, verdict: 'HTTP_ERR', detail };
  }
}

(async () => {
  for (const [name, id] of CANDIDATES) {
    await smoke(name, id);
    await new Promise(r => setTimeout(r, 400));
  }
})();
