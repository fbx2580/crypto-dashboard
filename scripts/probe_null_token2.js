#!/usr/bin/env node
// 探针2：用 token0:null 过滤 + 二分定位 null-token 池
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

async function q(query, variables) {
  const body = await post(query, variables);
  if (body && body.errors && body.errors.length) {
    return { err: body.errors };
  }
  return { body };
}

async function main() {
  const CURSOR = process.argv[2] || '0x7f13164f7f7091175f3c291aeaf9d7d4f627a3c2';

  console.log('=== A) token0:null 过滤（全子图范围，不分页游标） ===');
  let r = await q(`query { pools(first: 100, where: { token0: null }, orderBy: id, orderDirection: asc) { id } }`, {});
  if (r.err) console.log('  ERROR', JSON.stringify(r.err));
  else {
    const ps = r.body.data.pools;
    console.log('  返回', ps.length, '个池');
    console.log('  前20:', ps.slice(0, 20).map(p => p.id).join('\n         '));
  }

  console.log('\n=== B) token1:null 过滤 ===');
  r = await q(`query { pools(first: 100, where: { token1: null }, orderBy: id, orderDirection: asc) { id } }`, {});
  if (r.err) console.log('  ERROR', JSON.stringify(r.err));
  else console.log('  返回', r.body.data.pools.length, '个池; 前10:', r.body.data.pools.slice(0,10).map(p=>p.id).join(', '));

  console.log('\n=== C) 二分定位 cursor 之后第一个 null-token 池 ===');
  // 先取 cursor 之后 1000 个池的 id（纯标量）
  r = await q(`query($c: String){ pools(first: 1000, where:{ id_gt: $c }, orderBy: id, orderDirection: asc) { id } }`, { c: CURSOR });
  if (r.err) { console.log('  标量取1000失败', JSON.stringify(r.err)); }
  else {
    const ids = r.body.data.pools.map(p => p.id);
    console.log('  cursor 之后可取', ids.length, '个池');
    // 二分：查询 [0..mid) 的 id 范围，带 token0，看是否报错
    async function hasNullToken(lo, hi) {
      // 用 id_gt 和 id_lte 界定范围，取第一个即可触发
      const loId = lo === 0 ? CURSOR : ids[lo - 1];
      const hiId = ids[hi - 1];
      const rr = await q(`query($lo:String,$hi:String){ pools(first: 1, where:{ id_gt: $lo, id_lte: $hi }, orderBy: id, orderDirection: asc){ id token0 { id } } }`, { lo: loId, hi: hiId });
      if (rr.err) {
        // 报错 => 该范围内有 null token
        return 'err';
      }
      // 没报错 => 范围内（前若干个）token 正常，但不能确定没有（因为 first:1 只取第一个）
      // 用 first: 1000 覆盖整个范围
      const rr2 = await q(`query($lo:String,$hi:String){ pools(first: 1000, where:{ id_gt: $lo, id_lte: $hi }, orderBy: id, orderDirection: asc){ id token0 { id } } }`, { lo: loId, hi: hiId });
      return rr2.err ? 'err' : 'ok';
    }
    const bad = await hasNullToken(0, ids.length);
    console.log('  前1000池范围是否含 null token:', bad);
  }

  // 全局扫描：token0:null 过滤翻页到底有多少
  console.log('\n=== D) 全局 token0:null 计数（翻页） ===');
  let totalNull = 0;
  let cur = null;
  for (let i = 0; i < 200; i++) {
    const where = cur ? `id_gt: "${cur}", token0: null` : `token0: null`;
    r = await q(`query { pools(first: 1000, where: { ${where} }, orderBy: id, orderDirection: asc) { id } }`, {});
    if (r.err) { console.log('  ERROR at', i, JSON.stringify(r.err)); break; }
    const ps = r.body.data.pools;
    if (!ps.length) break;
    totalNull += ps.length;
    cur = ps[ps.length - 1].id;
    console.log(`  page ${i}: +${ps.length}, 累计=${totalNull}, 末id=${cur}`);
    await sleep(150);
  }
  console.log('  全局 token0 null 池总数 =', totalNull);
}

main().catch(e => { console.error('probe fatal:', e.message); process.exit(1); });
