#!/usr/bin/env node
// 探针：定位 bsc/uniswap-v3 子图中 token0/token1 为 null 的池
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

async function tryQuery(name, query, variables) {
  try {
    const body = await post(query, variables);
    if (body && body.errors && body.errors.length) {
      console.log(`[${name}] ERROR: ${JSON.stringify(body.errors)}`);
      return { err: body.errors };
    }
    console.log(`[${name}] OK, data keys=${body && body.data ? Object.keys(body.data) : null}`);
    return { body };
  } catch (e) {
    console.log(`[${name}] THREW: ${e.message}`);
    return { err: [e.message] };
  }
}

async function main() {
  const CURSOR = process.argv[2] || '0x7f13164f7f7091175f3c291aeaf9d7d4f627a3c2';

  console.log('=== 1) token 字段查询（会报错吗？） ===');
  await tryQuery('with-token', `
    query($c: String){ pools(first: 5, where:{ id_gt: $c }, orderBy: id, orderDirection: asc) { id token0 { id symbol decimals } token1 { id symbol decimals } } }
  `, { c: CURSOR });

  console.log('\n=== 2) 纯标量查询（不含 token 子字段） ===');
  const scalar = await tryQuery('scalar-only', `
    query($c: String){ pools(first: 5, where:{ id_gt: $c }, orderBy: id, orderDirection: asc) { id feeTier liquidity sqrtPrice volumeUSD feesUSD totalValueLockedUSD txCount createdAtTimestamp } }
  `, { c: CURSOR });
  if (scalar.body && scalar.body.data && scalar.body.data.pools) {
    console.log('  前5个池 id:', scalar.body.data.pools.map(p => p.id).join(', '));
  }

  console.log('\n=== 3) 过滤 token0 为 null ===');
  await tryQuery('token0-null-filter', `
    query($c: String){ pools(first: 10, where:{ id_gt: $c, token0: null }, orderBy: id, orderDirection: asc) { id } }
  `, { c: CURSOR });

  console.log('\n=== 4) 过滤 token0 非 null ===');
  await tryQuery('token0-notnull-filter', `
    query($c: String){ pools(first: 3, where:{ id_gt: $c, token0_not: null }, orderBy: id, orderDirection: asc) { id } }
  `, { c: CURSOR });

  console.log('\n=== 5) 查看 schema 中 Pool.token0 是否 non-null（introspection） ===');
  const intro = await tryQuery('introspection', `
    query { __type(name: "Pool") { fields { name type { kind ofType { kind name ofType { kind name } } } } } }
  `, {});
  if (intro.body && intro.body.data && intro.body.data.__type) {
    const f = intro.body.data.__type.fields.filter(x => x.name === 'token0' || x.name === 'token1');
    console.log('  token0/token1 字段类型:', JSON.stringify(f, null, 2));
  }
}

main().catch(e => { console.error('probe fatal:', e.message); process.exit(1); });
