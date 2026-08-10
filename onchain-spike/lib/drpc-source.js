// drpc-source.js — 第二数据源（用于交叉核对），通过公共 RPC 节点的
// eth_getLogs 拉取同样的 Transfer 事件。
//
// 已知限制（Step 0 实测）：
//   - eth.drpc.org 免费端点在本次 spike 中大范围区块请求经常返回
//     "Can't route your request to suitable provider"，稳定性不足，
//     已切换为 ethereum-rpc.publicnode.com。
//   - publicnode.com 免费公共 RPC 对超出其"非archive"服务范围的历史区块
//     会报 "Archive requests require a personal token"（无法查询 30 天前
//     的深度历史），因此本模块仅适合抽样验证"最近的"区块窗口
//     （实测约在当前头部区块的一定范围内可正常查询，具体边界因节点状态波动），
//     不能作为 30 天完整历史的可靠源。生产环境如需公共 RPC 兜底，需要
//     evaluate archive 节点（付费）或改用 Etherscan/Alchemy 归档能力。
//   - 无 API Key，也无官方 SLA，仅用于抽样交叉核对，不建议作为生产主源。

const axios = require('axios');

const DRPC_URL = 'https://ethereum-rpc.publicnode.com';
const TRANSFER_TOPIC0 = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

async function rpcCall(method, params, maxRetries = 3) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const r = await axios.post(DRPC_URL, { jsonrpc: '2.0', id: 1, method, params }, { timeout: 20000 });
      if (r.data.error) {
        const err = r.data.error;
        const throwable = new Error(err.message);
        throwable.rpcError = err;
        throw throwable;
      }
      return r.data.result;
    } catch (e) {
      const isTooMany = e.rpcError && /too many logs|narrow your filter/i.test(e.message);
      if (isTooMany) throw e; // 让调用方缩小窗口，不在这里重试
      const status = e.response?.status;
      const isRetryableStatus = status === 429 || status === 403 || status === 502 || status === 503;
      const isNetErr = !e.response && ['ECONNABORTED','ETIMEDOUT','ECONNRESET','ENOTFOUND'].includes(e.code);
      if (attempt < maxRetries && (isRetryableStatus || isNetErr)) {
        await new Promise(r => setTimeout(r, Math.pow(2, attempt) * 1000 + Math.random() * 500));
        continue;
      }
      throw e;
    }
  }
}

/**
 * 按固定步长分批拉取 [fromBlock, toBlock] 区间的 Transfer 日志，
 * 遇到 "too many logs" 自动把当前窗口减半重试。
 */
async function fetchTransferLogs(contract, fromBlock, toBlock) {
  const all = [];
  let cur = fromBlock;
  let step = 100; // publicnode 免费非archive范围实测仅~128块，需小步长
  while (cur <= toBlock) {
    const end = Math.min(cur + step - 1, toBlock);
    try {
      const logs = await rpcCall('eth_getLogs', [{
        address: contract,
        topics: [TRANSFER_TOPIC0],
        fromBlock: '0x' + cur.toString(16),
        toBlock: '0x' + end.toString(16),
      }]);
      all.push(...logs);
      cur = end + 1;
    } catch (e) {
      if (e.rpcError && /too many logs|narrow your filter/i.test(e.message)) {
        if (step <= 50) throw new Error('区块步长已缩到 <=50 仍报 too many logs，放弃: ' + e.message);
        step = Math.floor(step / 2);
        continue; // 用更小 step 重试同一个 cur
      }
      throw e;
    }
  }
  return all;
}

function normalize(rawLogs, decimals) {
  const out = [];
  for (const l of rawLogs) {
    const blockNumber = parseInt(l.blockNumber, 16);
    let logIndex = parseInt(l.logIndex, 16);
    if (isNaN(logIndex)) logIndex = -1;
    const from = '0x' + (l.topics[1] || '').slice(26);
    const to = '0x' + (l.topics[2] || '').slice(26);
    const rawValue = BigInt(l.data || '0x0').toString();
    out.push({
      chain_id: 1,
      tx_hash: l.transactionHash,
      log_index: logIndex,
      block_number: blockNumber,
      block_ts: null, // drpc getLogs 不含 timestamp，需要 eth_getBlockByNumber 单独补，Step0 不做
      from, to,
      raw_value: rawValue,
      value: Number(BigInt(rawValue)) / Math.pow(10, decimals),
      source: 'drpc',
    });
  }
  return out;
}

module.exports = { fetchTransferLogs, normalize, rpcCall, TRANSFER_TOPIC0 };
