#!/usr/bin/env node
// 探针3：全子图扫描，找出所有 token0/token1 为 null 的池（错误驱动的二分定位）
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const KEY = fs.readFileSync(path.join(__dirname, '..', 'secrets', 'thegraph.key'), 'utf8').trim();
const SUBGRAPH = 'G5MUbSBM7Nsrm9tH2tGQUiAF4SZDGf2qeo1xPLYjKr7K';
const ENDPOINT = `https://gateway.thegraph.com/api/${KEY}/subgraphs/id/${SUBGRAPH}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let qcount = 0;

async function post(query, variables) {
  qcount++;
  const res = await axios.post(ENDPOINT, { query, variables: variables || {} }, { timeout: 60000, headers: { 'Content-Type': 'application/json' } });
  return res.data;
}

async function queryIds(whereStr, first = 1000) {
  const where = whereStr ? `where: { ${whereStr} }` : '';
  const body = await post(`query { pools(first: ${first}, ${where}, orderBy: id, orderDirection: asc) { id } }`, {});
  if (body && body.errors && body.errors.length) return { err: true, msg: body.errors };
  return { data: (body.data.pools || []).map(p => p.id) };
}

async function rangeHasNull(loId, hiId, first = 1000) {
  const body = await post(`query($lo:String,$hi:String){ pools(first: ${first}, where: { id_gte: $lo, id_lte: $hi }, orderBy: id, orderDirection: asc){ id token0 { id } token1 { id } } }`, { lo: loId, hi: hiId });
  if (body && body.errors && body.errors.length) {
    if (/Null value resolved for non-null field/.test(JSON.stringify(body.errors))) return { hasNull: true };
    return { otherErr: body.errors };
  }
  return { hasNull: false };
}

async function main() {
  const allIds = [];
  let cur = null;
  for (let i = 0; i < 200; i++) {
    const r = await queryIds(cur ? `id_gt: "${cur}"` : null, 1000);
    if (r.err) { console.log('标量翻页错误', JSON.stringify(r.msg)); break; }
    if (!r.data.length) break;
    allIds.push(...r.data);
    cur = r.data[r.data.length - 1];
    await sleep(60);
  }
  console.log('全量池 id 数:', allIds.length);

  const CHUNK = 1000;
  const badChunks = [];
  for (let i = 0; i < allIds.length; i += CHUNK) {
    const lo = allIds[i], hi = allIds[Math.min(i + CHUNK, allIds.length) - 1];
    const r = await rangeHasNull(lo, hi, CHUNK);
    if (r.otherErr) { console.log('chunk', i, '其他错误', JSON.stringify(r.otherErr)); }
    if (r.hasNull) badChunks.push(i);
    if ((i / CHUNK) % 5 === 0) console.log(`  粗扫 chunk ${Math.floor(i / CHUNK) + 1}/${Math.ceil(allIds.length / CHUNK)}...`);
    await sleep(60);
  }
  console.log('含 null-token 的 chunk 起始索引:', badChunks);

  const badPools = [];
  async function locate(loIdx, hiIdx) {
    if (loIdx === hiIdx) { badPools.push(allIds[loIdx]); return; }
    const mid = Math.floor((loIdx + hiIdx) / 2);
    const r1 = await rangeHasNull(allIds[loIdx], allIds[mid], mid - loIdx + 1);
    if (r1.hasNull) await locate(loIdx, mid);
    const r2 = await rangeHasNull(allIds[mid + 1], allIds[hiIdx], hiIdx - mid);
    if (r2.hasNull) await locate(mid + 1, hiIdx);
  }
  for (const start of badChunks) {
    const end = Math.min(start + CHUNK, allIds.length) - 1;
    await locate(start, end);
  }
  console.log('null-token 池 id 列表:', badPools);
  console.log('null-token 池数量:', badPools.length);
  console.log('总查询次数:', qcount);

  for (const id of badPools) {
    const idx = allIds.indexOf(id);
    console.log(`  bad pool: ${id} @ index ${idx} (第 ${Math.floor(idx / CHUNK) + 1} 块)`);
  }
}

main().catch(e => { console.error('fatal:', e.message); process.exit(1); });
