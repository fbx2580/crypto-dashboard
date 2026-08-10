// run-spike.js — Step 0 spike：单币验证 30 天 Transfer 数据拉取 + 双源交叉核对
// 用法: node run-spike.js <symbol>   (默认 LINK)
//
// 输出: onchain-spike/data/<symbol>_etherscan.json, <symbol>_drpc.json,
//       <symbol>_compare_report.json

const fs = require('fs');
const path = require('path');
const csv = fs.readFileSync(path.join(__dirname, 'assets.csv'), 'utf8');
const rows = csv.trim().split('\n').slice(1).map(l => {
  const [asset_id, symbol, chain_id, contract, decimals, binance_symbol, listed_at] = l.split(',');
  return { asset_id, symbol, chain_id, contract, decimals: parseInt(decimals), binance_symbol, listed_at };
});

const etherscan = require('./lib/etherscan-source');
const drpc = require('./lib/drpc-source');

const ETHERSCAN_KEY = fs.readFileSync(
  path.join(__dirname, '..', 'secrets', 'etherscan.key'), 'utf8'
).trim().split('\n').filter(l => !l.startsWith('#') && l.trim())[0];

const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const BLOCKS_PER_DAY = 7200; // ~12s/block
const DAYS = 30;

async function getCurrentBlock() {
  const r = await require('axios').post('https://eth.drpc.org', {
    jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [],
  });
  return parseInt(r.data.result, 16);
}

function dedupe(records) {
  // 主键 (chain_id, tx_hash, log_index)；log_index=-1（Etherscan 偶发异常值）
  // 时退化用 (tx_hash, from, to, raw_value) 出现顺序去重，并在报告里统计异常占比
  const seen = new Set();
  const out = [];
  let badLogIndexCount = 0;
  for (const r of records) {
    let key;
    if (r.log_index >= 0) {
      key = `${r.chain_id}:${r.tx_hash}:${r.log_index}`;
    } else {
      badLogIndexCount++;
      // 兜底键：同一 tx 内 from/to/raw_value 组合 + 出现次数
      const base = `${r.chain_id}:${r.tx_hash}:${r.from}:${r.to}:${r.raw_value}`;
      let n = 0;
      while (seen.has(base + ':' + n)) n++;
      key = base + ':' + n;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return { out, badLogIndexCount };
}

async function main() {
  const symbol = process.argv[2] || 'LINK';
  const asset = rows.find(r => r.symbol === symbol);
  if (!asset) throw new Error(`未在 assets.csv 找到 ${symbol}`);

  console.log(`[spike] 目标: ${symbol} (${asset.contract})`);
  const curBlock = await getCurrentBlock();
  const fromBlock = curBlock - BLOCKS_PER_DAY * DAYS;
  console.log(`[spike] 区块区间: ${fromBlock} → ${curBlock} (约${DAYS}天, ${curBlock-fromBlock}块)`);

  // ── 源1: Etherscan ── (完整 30 天区间)，支持缓存复用（--reuse-etherscan 参数）
  const esCachePath = path.join(DATA_DIR, `${symbol}_etherscan.json`);
  let dedupedEs, badEs, rawEsLen;
  if (process.argv.includes('--reuse-etherscan') && fs.existsSync(esCachePath)) {
    dedupedEs = JSON.parse(fs.readFileSync(esCachePath, 'utf8'));
    badEs = dedupedEs.filter(r => r.log_index === -1).length;
    rawEsLen = dedupedEs.length;
    console.log(`[spike] 复用缓存 Etherscan 数据: ${dedupedEs.length}条`);
  } else {
    console.log('[spike] 拉取源1: Etherscan getLogs (完整 30 天)...');
    const t1 = Date.now();
    const rawEs = await etherscan.fetchTransferLogs(asset.contract, fromBlock, curBlock, ETHERSCAN_KEY);
    const normEs = etherscan.normalize(rawEs, asset.decimals);
    const r1 = dedupe(normEs);
    dedupedEs = r1.out; badEs = r1.badLogIndexCount; rawEsLen = rawEs.length;
    console.log(`[spike] Etherscan: 原始${rawEsLen}条 → 去重后${dedupedEs.length}条 (异常logIndex ${badEs}条, 用时${Date.now()-t1}ms)`);
    fs.writeFileSync(esCachePath, JSON.stringify(dedupedEs, null, 2));
  }
  const rawEs = { length: rawEsLen };

  // ── 源2: drpc.org 公共 RPC ── 仅抽样最新 1 天（~7200块）交叉核对，
  // 因 30 天全量数据量大且光free公共RPC不稳定(408/限流)，完整拉取成本过高，
  // Step0 spike 阶段只需样本样验证两源数据一致性，不需完整 30 天双拉。
  console.log('[spike] 拉取源2: publicnode.org eth_getLogs (抽样最新~100块交叉核对, 免费非archive范围限制)...');
  const t2 = Date.now();
  // 交叉核对需用双源在同一区间重新拉取（即时的"头部区块"，不能用早先缓存的 30 天
  // 数据，因为时间遇到现在 head 可能已推进，publicnode 非archive范围仅~128块）
  const refHead = curBlock;
  const sampleFrom = refHead - 100; // publicnode 免费端点非archive范围实测仅~128块
  console.log('[spike] 重新拉取 Etherscan 头部小区间用于交叉核对...');
  const rawEsHead = await etherscan.fetchTransferLogs(asset.contract, sampleFrom, refHead, ETHERSCAN_KEY);
  const normEsHead = etherscan.normalize(rawEsHead, asset.decimals);
  const { out: dedupedEsSampleFresh } = dedupe(normEsHead);
  let dedupedDrpc = [], badDrpc = 0, rawDrpcCount = 0;
  try {
    const rawDrpc = await drpc.fetchTransferLogs(asset.contract, sampleFrom, refHead);
    rawDrpcCount = rawDrpc.length;
    const normDrpc = drpc.normalize(rawDrpc, asset.decimals);
    const r2 = dedupe(normDrpc);
    dedupedDrpc = r2.out; badDrpc = r2.badLogIndexCount;
    console.log(`[spike] drpc(抽样区间): 原始${rawDrpcCount}条 → 去重后${dedupedDrpc.length}条 (异常logIndex ${badDrpc}条, 用时${Date.now()-t2}ms)`);
    fs.writeFileSync(path.join(DATA_DIR, `${symbol}_drpc_sample.json`), JSON.stringify(dedupedDrpc, null, 2));
  } catch (e) {
    console.error('[spike] drpc 源失败:', e.message);
  }

  const dedupedEsSample = dedupedEsSampleFresh;

  // ── 交叉核对（仅在抽样区间内比对，Etherscan 侧用同一区间子集）──
  const esKeys = new Set(dedupedEsSample.map(r => `${r.tx_hash}:${r.from}:${r.to}:${r.raw_value}`));
  const drpcKeys = new Set(dedupedDrpc.map(r => `${r.tx_hash}:${r.from}:${r.to}:${r.raw_value}`));
  let onlyInEs = 0, onlyInDrpc = 0, inBoth = 0;
  for (const k of esKeys) { if (drpcKeys.has(k)) inBoth++; else onlyInEs++; }
  for (const k of drpcKeys) { if (!esKeys.has(k)) onlyInDrpc++; }

  const report = {
    symbol,
    contract: asset.contract,
    range: { fromBlock, toBlock: curBlock, days: DAYS },
    sampleRange: { fromBlock: sampleFrom, toBlock: refHead, note: '抽样~100块 (publicnode 非archive限制)' },
    etherscan: { rawCount: rawEs.length, dedupedCount: dedupedEs.length, badLogIndexCount: badEs, sampleSubsetCount: dedupedEsSample.length },
    drpc: { rawCount: rawDrpcCount, dedupedCount: dedupedDrpc.length, badLogIndexCount: badDrpc, note: '仅抽样最新~1天用于交叉核对，非完整 30 天' },
    crossCheck: { inBoth, onlyInEtherscan: onlyInEs, onlyInDrpc, agreementRatio: inBoth / Math.max(esKeys.size, 1) },
    generatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(DATA_DIR, `${symbol}_compare_report.json`), JSON.stringify(report, null, 2));
  console.log('[spike] ✅ 完成, 交叉核对:', JSON.stringify(report.crossCheck));
}

main().catch(e => { console.error('[spike] 致命错误:', e); process.exit(1); });
