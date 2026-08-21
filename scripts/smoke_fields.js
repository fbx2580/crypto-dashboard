#!/usr/bin/env node
// 字段可得性检查：对可用的"pools"子图，拉 1 池全字段，确认 feesUSD/liquidity/sqrtPrice 等是否存在。
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const KEY = fs.readFileSync(path.join(__dirname, '..', 'secrets', 'thegraph.key'), 'utf8').trim();

const TARGETS = [
  ['BSC_UniV3',    'G5MUbSBM7Nsrm9tH2tGQUiAF4SZDGf2qeo1xPLYjKr7K'],
  ['BSC_UniV4',    'EAq1nJKgjnuKH6Gj4RFjCW7LcL7E2uipbncdwV7TTWkX'],
  ['ETH_UniV3',    '5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV'],
  ['ETH_UniV4',    'DiYPVdygkfjDWhbxGSqAQxwBKmfKnkWQojqeM2rkLb3G'],
  ['ETH_PancakeV3','CJYGNhb7RvnhfBDjqpRnD3oxgyhibzc7fkAMa38YV3oS'],
];

// 常见字段名集合（V3 与 V4 略有差异，用 fragment 宽松试探）
async function check(name, id) {
  const url = `https://gateway.thegraph.com/api/${KEY}/subgraphs/id/${id}`;
  // 用 __type(Pool) 拿实体字段，更稳
  const introspect = `{ __type(name:"Pool"){ fields{ name } } }`;
  try {
    const r = await axios.post(url, { query: introspect }, { timeout: 45000, headers: { 'Content-Type': 'application/json' } });
    const b = r.data;
    if (b && b.data && b.data.__type) {
      const fields = b.data.__type.fields.map(f => f.name);
      const want = ['id','feeTier','liquidity','sqrtPrice','feesUSD','volumeUSD','totalValueLockedUSD','txCount','createdAtTimestamp','token0','token1','currency0','currency1'];
      const have = want.filter(w => fields.includes(w));
      const missing = want.filter(w => !fields.includes(w));
      console.log(`[${name}] Pool fields(${fields.length}):`);
      console.log(`   有: ${have.join(', ')}`);
      console.log(`   缺: ${missing.join(', ')}`);
    } else {
      console.log(`[${name}] no __type: ${JSON.stringify(b).slice(0,200)}`);
    }
  } catch (e) {
    console.log(`[${name}] ERR ${e.response ? e.response.status : 0}: ${e.message.slice(0,140)}`);
  }
}

(async () => {
  for (const [name, id] of TARGETS) {
    await check(name, id);
    await new Promise(r => setTimeout(r, 400));
  }
})();
