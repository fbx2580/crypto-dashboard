#!/usr/bin/env node
// 对"bad indexers/暂时性错误"的子图做多次重试 + schema 自省。只读。
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const KEY = fs.readFileSync(path.join(__dirname, '..', 'secrets', 'thegraph.key'), 'utf8').trim();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const TARGETS = [
  ['Base_UniV4',    'HNCFA9TyBqpo5qpe6QreQABAA1kV8g46mhkCcicu6v2R'],
  ['Base_PancakeV3','5YYKGBcRkJs6tmDfB3RpHdbK2R5KBACHQebXVgbUcYQp'],
  ['Base_UniV3_messari','FUbEPQw1oMghy39fwWBFY5fE6MXPXZQtjncQy2cXdrNS'],
  ['ETH_PancakeV3_alt','JAGXF8B14mpB8QGKnwhKTs5JxsQZBJQvbDGFcWwL7gbm'],
];

async function post(id, query) {
  const url = `https://gateway.thegraph.com/api/${KEY}/subgraphs/id/${id}`;
  return axios.post(url, { query }, { timeout: 45000, headers: { 'Content-Type': 'application/json' } });
}

// 重试 pools 冒烟
async function retryPools(name, id, tries = 6) {
  const url = `https://gateway.thegraph.com/api/${KEY}/subgraphs/id/${id}`;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await axios.post(url, { query: '{ pools(first:1){ id } }' }, { timeout: 45000, headers: { 'Content-Type': 'application/json' } });
      const b = res.data;
      if (b && Array.isArray(b.errors) && b.errors.length) {
        console.log(`  [try ${i + 1}] ${name} GRAPHQL_ERROR: ${b.errors.map(e=>e.message).join(' | ').slice(0,160)}`);
        await sleep(1500 * (i + 1));
        continue;
      }
      if (b && b.data && Array.isArray(b.data.pools)) {
        console.log(`  [try ${i + 1}] ${name} OK (pools=${b.data.pools.length}) firstId=${b.data.pools[0] && b.data.pools[0].id}`);
        return 'OK';
      }
      console.log(`  [try ${i + 1}] ${name} NO_DATA ${JSON.stringify(b).slice(0,160)}`);
      await sleep(1500 * (i + 1));
    } catch (e) {
      const st = e.response ? e.response.status : 0;
      console.log(`  [try ${i + 1}] ${name} HTTP_ERR ${st}: ${e.message.slice(0,120)}`);
      await sleep(1500 * (i + 1));
    }
  }
  return 'FAIL';
}

// schema 自省：列出 Query 顶层字段 + 关键实体字段
async function introspect(name, id) {
  const q = `{ __type(name:"Query"){ fields{ name } } }`;
  try {
    const res = await post(id, q);
    const b = res.data;
    const fields = b && b.data && b.data.__type ? b.data.__type.fields.map(f=>f.name) : (b && b.errors ? b.errors.map(e=>e.message) : '??');
    console.log(`  [introspect] ${name} Query fields: ${JSON.stringify(fields)}`);
  } catch (e) {
    console.log(`  [introspect] ${name} ERR ${e.response ? e.response.status : 0}: ${e.message.slice(0,120)}`);
  }
}

(async () => {
  for (const [name, id] of TARGETS) {
    console.log(`\n=== ${name} ===`);
    await retryPools(name, id);
    await introspect(name, id);
    await sleep(500);
  }
})();
