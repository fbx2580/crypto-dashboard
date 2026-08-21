#!/usr/bin/env node
// 探针4：聚焦 chunk[9000..9999]，逐步二分并打印错误，定位 null-token 池
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const KEY = fs.readFileSync(path.join(__dirname, '..', 'secrets', 'thegraph.key'), 'utf8').trim();
const SUBGRAPH = 'G5MUbSBM7Nsrm9tH2tGQUiAF4SZDGf2qeo1xPLYjKr7K';
const ENDPOINT = `https://gateway.thegraph.com/api/${KEY}/subgraphs/id/${SUBGRAPH}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(query, variables) {
  const res = await axios.post(ENDPOINT, { query, variables: variables || {} }, { timeout: 60000, headers: { 'Content-Type': 'application/json' } });
  return res.data;
}

async function test(loId, hiId, first, label) {
  const body = await post(`query($lo:String,$hi:String){ pools(first: ${first}, where: { id_gte: $lo, id_lte: $hi }, orderBy: id, orderDirection: asc){ id token0 { id } token1 { id } } }`, { lo: loId, hi: hiId });
  if (body && body.errors && body.errors.length) {
    console.log(`[${label}] ERR first=${first}: ${JSON.stringify(body.errors)}`);
    return 'err';
  }
  const n = body.data.pools.length;
  console.log(`[${label}] OK first=${first}: got ${n} pools (first=${n?body.data.pools[0].id:'-'} last=${n?body.data.pools[n-1].id:'-'})`);
  return 'ok';
}

async function main() {
  // 先拿 allIds
  const allIds = [];
  let cur = null;
  for (let i = 0; i < 200; i++) {
    const where = cur ? `where: { id_gt: "${cur}" }` : '';
    const body = await post(`query { pools(first: 1000, ${where}, orderBy: id, orderDirection: asc) { id } }`, {});
    if (body.errors) { console.log('scalar err', JSON.stringify(body.errors)); break; }
    const ps = body.data.pools;
    if (!ps.length) break;
    allIds.push(...ps.map(p => p.id));
    cur = ps[ps.length - 1].id;
    await sleep(60);
  }
  console.log('allIds.length=', allIds.length);

  // 手动二分定位
  let lo = 9000, hi = 9999;
  for (let step = 0; step < 25; step++) {
    console.log(`\nstep ${step}: lo=${lo} hi=${hi} (loId=${allIds[lo]} hiId=${allIds[hi]})`);
    if (lo === hi) {
      console.log('  → FOUND null pool at index', lo, 'id', allIds[lo]);
      break;
    }
    const mid = Math.floor((lo + hi) / 2);
    const r1 = await test(allIds[lo], allIds[mid], mid - lo + 1, `left [${lo}..${mid}]`);
    if (r1 === 'err') { hi = mid; continue; }
    const r2 = await test(allIds[mid + 1], allIds[hi], hi - mid, `right [${mid+1}..${hi}]`);
    if (r2 === 'err') { lo = mid + 1; continue; }
    console.log('  → BOTH halves OK?! 无法继续。mid=', mid, 'loId=', allIds[lo], 'midId=', allIds[mid], 'mid1Id=', allIds[mid+1], 'hiId=', allIds[hi]);
    break;
  }
}

main().catch(e => { console.error('fatal:', e.message); process.exit(1); });
