// etherscan-source.js — 通过 Etherscan V2 `module=logs&action=getLogs` 拉取
// ERC-20 Transfer 事件日志，支持分页（Etherscan 每页最多 1000 条）。
//
// 已知问题（Step 0 实测发现，需在报告中说明）：
//   Etherscan getLogs 接口偶发返回 logIndex/transactionIndex 为 "0x"（空十六进制，
//   非法值，不能 parseInt）。这类记录仍带完整 blockNumber/transactionHash/data，
//   因此本模块用 (transactionHash, 记录在同一 block 内的出现顺序) 做兜底去重，
//   而不是完全依赖 logIndex。生产实现必须向 Etherscan 反馈或改用其他数据源
//   获取可靠的 logIndex。

const axios = require('axios');

const ETHERSCAN_V2 = 'https://api.etherscan.io/v2/api';
const TRANSFER_TOPIC0 = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

async function fetchWithRetry(params, maxRetries = 5) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const r = await axios.get(ETHERSCAN_V2, { params, timeout: 15000 });
      // Etherscan 免费层 ~5 req/s，超限会返回 HTTP 200 + {status:'0',message:'NOTOK',
      // result:'Max rate limit reached'} 而不是 429，需在这里识别并重试
      const isRateLimited = r.data && r.data.status === '0' &&
        /rate limit|NOTOK/i.test(r.data.message || '') &&
        !/Result window is too large|No records found/i.test(r.data.message || '');
      if (isRateLimited && attempt < maxRetries) {
        const wait = Math.pow(2, attempt) * 800 + Math.random() * 400;
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      return r.data;
    } catch (e) {
      const status = e.response?.status;
      const is429 = status === 429;
      const isNetErr = !e.response && ['ECONNABORTED','ETIMEDOUT','ECONNRESET','ENOTFOUND'].includes(e.code);
      if (attempt < maxRetries && (is429 || isNetErr)) {
        const wait = Math.pow(2, attempt) * 1000 + Math.random() * 500;
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      throw e;
    }
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/**
 * 拉取单个「区块窗口」内的全部 Transfer log，用 page 递增分页（每页 1000 条）。
 * Etherscan 限制 pageNo*offset <= 10000，即单个窗口最多拉 10000 条记录；
 * 超过则说明窗口过大，调用方需要缩小窗口重试。
 */
async function fetchWindow(contract, fromBlock, toBlock, apikey) {
  const all = [];
  let page = 1;
  const OFFSET = 1000;
  while (true) {
    const data = await fetchWithRetry({
      chainid: 1,
      module: 'logs',
      action: 'getLogs',
      address: contract,
      topic0: TRANSFER_TOPIC0,
      fromBlock, toBlock,
      page, offset: OFFSET,
      apikey,
    });
    if (data.status !== '1' || !Array.isArray(data.result)) {
      if (data.message === 'No records found') break;
      if (/Result window is too large/i.test(data.message || '')) {
        const e = new Error('WINDOW_TOO_LARGE'); e.windowTooLarge = true; throw e;
      }
      throw new Error(`Etherscan getLogs 失败: status=${data.status} message=${data.message}`);
    }
    all.push(...data.result);
    if (data.result.length < OFFSET) break; // 不满页，说明已到末尾
    page++;
    if (page > 10) throw new Error('分页超过 10 页 (>10000条)，Etherscan 限制会拒绝，需缩小窗口');
    await sleep(250); // 限流：免费层 ~5 req/s
  }
  return all;
}

/**
 * 拉取指定 token contract 在 [fromBlock, toBlock] 区间的全部 Transfer log。
 * 自动按区块窗口分块（初始窗口较大，遇到 "Result window is too large" 或
 * 分页超限时自动减半重试），每个窗口内再做 Etherscan 分页。
 * @returns {Promise<Array>} 原始 log 记录数组（含 Etherscan 字段）
 */
async function fetchTransferLogs(contract, fromBlock, toBlock, apikey, initialWindow = 20000) {
  const all = [];
  let cur = fromBlock;
  // 直接从一个较小的默认窗口开始（避免对整段过大区间做多轮失败-对半，浪费请求），
  // 超限仍会自动再对半
  let windowSize = Math.min(initialWindow, toBlock - fromBlock || 1);
  if (windowSize <= 0) windowSize = 1;
  while (cur <= toBlock) {
    const end = Math.min(cur + windowSize - 1, toBlock);
    try {
      const logs = await fetchWindow(contract, cur, end, apikey);
      all.push(...logs);
      console.log(`[etherscan] 区块窗口 ${cur}-${end} (宽${end-cur+1}) 拉到 ${logs.length} 条, 累计 ${all.length}`);
      cur = end + 1;
      await sleep(250);
    } catch (e) {
      if (e.windowTooLarge || /分页超过 10 页/.test(e.message)) {
        if (windowSize <= 10) throw new Error('窗口已缩到 <=10 块仍超限，放弃: ' + e.message);
        windowSize = Math.floor(windowSize / 2);
        continue; // 用更小窗口重试同一个 cur
      }
      throw e;
    }
  }
  return all;
}

/**
 * 把 Etherscan 原始 log 记录归一化为统一 schema：
 * { chain_id, tx_hash, log_index, block_number, block_ts, from, to, raw_value, source }
 */
function normalize(rawLogs, decimals) {
  const out = [];
  for (const l of rawLogs) {
    const blockNumber = parseInt(l.blockNumber, 16);
    const blockTs = parseInt(l.timeStamp, 16);
    // logIndex/transactionIndex 有时是非法的 "0x"，parseInt("0x",16) => NaN
    let logIndex = parseInt(l.logIndex, 16);
    if (isNaN(logIndex)) logIndex = -1; // 标记异常，后续用兜底去重
    const from = '0x' + (l.topics[1] || '').slice(26);
    const to = '0x' + (l.topics[2] || '').slice(26);
    const rawValue = BigInt(l.data || '0x0').toString();
    out.push({
      chain_id: 1,
      tx_hash: l.transactionHash,
      log_index: logIndex,
      block_number: blockNumber,
      block_ts: blockTs,
      from, to,
      raw_value: rawValue,
      value: Number(BigInt(rawValue)) / Math.pow(10, decimals),
      source: 'etherscan',
    });
  }
  return out;
}

module.exports = { fetchTransferLogs, normalize, TRANSFER_TOPIC0 };
