// ─── ETH 大户监控（bounded one-shot：适配 rt-daemon.js 的 spawn+8s SIGKILL 调用模型） ───
// 修复记录 2026-08-09: 原版是内部 setInterval 常驻 daemon，但被 rt-daemon.js 当作
// 一次性脚本反复 spawn 并在 8 秒后 SIGKILL。扫描完整周期(区块扫描+多次限速API调用)
// 远超 8 秒，导致每次都在 fs.writeFileSync 之前被强杀 —— 数据从未落盘，这是
// eth_whales.json 停滞的根因。现改为：进程内维护 7 秒软截止时间，各扫描循环随时
// 检查剩余时间，一旦不足就提前收尾并保存已完成的部分，正常 exit(0)。
// 原备份见 eth-monitor.js.bak.20260809_1629
// 修复记录 2026-08-10: call() 加入指数退避重试(429/网络错误)，Alchemy 免费配额友好
const A = 'https://eth-mainnet.g.alchemy.com/v2/alch_E3kX4fkHDTYOIEWORr0nd';
const ax = require('axios');
const fs = require('fs');
const path = require('path');
const FILE = path.join(__dirname, 'public', 'data', 'analysis', 'eth_whales.json');
const BLOCKS_24H = 7200; // 最近24h区块数（ETH ~12s/块），增量扫描窗口
const P = {'0x7a250d5630b4cf539739df2c5dacb4c659f2488d':'🔄Uniswap','0xae7ab96520de3a18e5e111b589fa27aff3ab053b':'🥩Lido','0xdac17f958d2ee523a2206206994597c13d831ec7':'USDT','0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48':'USDC'};

// 令牌桶限速：Alchemy免费配额 ~10次/秒
let _tokens = 5, _lastRefill = Date.now();
function rateLimit() {
  const now = Date.now();
  _tokens = Math.min(5, _tokens + (now - _lastRefill) * 3 / 1000);
  _lastRefill = now;
  if (_tokens < 1) return new Promise(r => setTimeout(r, Math.ceil((1 - _tokens) * 400)));
  _tokens -= 1;
  return Promise.resolve();
}

// call() — 指数退避重试：429 或网络瞬断时自动退避，最多 3 次重试
// 避免单次 429 直接抛出被外层 catch(e){} 吞掉 → 数据空洞
async function call(m, p) {
  const maxRetries = 3;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    await rateLimit();
    try {
      const r = await ax.post(A, {
        jsonrpc: '2.0', id: 1, method: m, params: p
      }, { timeout: 5000 });
      return r.data.result;
    } catch (e) {
      const status = e.response?.status;
      const is429 = status === 429;
      const isNetErr = !e.response && (
        e.code === 'ECONNABORTED' || e.code === 'ETIMEDOUT' ||
        e.code === 'ECONNRESET' || e.code === 'ENOTFOUND'
      );

      if (attempt < maxRetries && (is429 || isNetErr)) {
        // 指数退避: 1s, 2s, 4s + jitter
        const baseMs = is429 ? 1000 : 500;
        const wait = Math.pow(2, attempt) * baseMs + Math.random() * baseMs;
        const reason = is429 ? `429 限流` : e.code;
        console.log(`[eth] ⚠ ${reason} → ${Math.round(wait)}ms 后退避 (${attempt+1}/${maxRetries})`);
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      throw e;
    }
  }
}

// ─── 软截止时间：给 rt-daemon 的 8000ms SIGKILL 留 1s 余量 ───
const START_TS = Date.now();
const DEADLINE_MS = 7000;
function timeLeft() { return DEADLINE_MS - (Date.now() - START_TS); }

async function scanNew() {
  const data = JSON.parse(fs.readFileSync(FILE,'utf8'));
  const known = new Set((data.whales||[]).map(w=>(w.fullAddr||'').toLowerCase()));

  const latest = parseInt(await call('eth_blockNumber',[]),16);
  const fromBlock = '0x' + Math.max(0, latest - BLOCKS_24H).toString(16); // 增量窗口：只扫最近24h
  let added = 0;

  for (let i = 0; i < 10 && added < 10 && timeLeft() > 500; i++) {
    const block = await call('eth_getBlockByNumber',['0x'+(latest-i).toString(16), true]);
    if (!block?.transactions) continue;
    for (const tx of block.transactions) {
      if (timeLeft() < 500) break;
      const val = parseInt(tx.value,16)/1e18;
      if (val < 10) continue;
      for (const addr of [tx.from?.toLowerCase(), (tx.to||'').toLowerCase()]) {
        if (timeLeft() < 500) break;
        if (!addr || addr.length < 30 || known.has(addr)) continue;
        try {
          const b = parseInt(await call('eth_getBalance',[addr,'latest']),16)/1e18;
          if (b < 1) continue;
          if ((await call('eth_getCode',[addr,'latest'])) !== '0x') continue;
          const tc = parseInt(await call('eth_getTransactionCount',[addr,'latest']),16);

          const [o,ii] = await Promise.all([
            call('alchemy_getAssetTransfers',[{fromBlock:fromBlock,toBlock:'latest',category:['external','erc20'],withMetadata:true,maxCount:20,order:'desc',fromAddress:addr}]),
            call('alchemy_getAssetTransfers',[{fromBlock:fromBlock,toBlock:'latest',category:['external','erc20'],withMetadata:true,maxCount:20,order:'desc',toAddress:addr}])
          ]);

          const txs = []; const seen = new Set();
          for (const s of [o?.transfers||[], ii?.transfers||[]]) {
            for (const t of s) {
              const v = parseFloat(t.value||0);
              if (v < 0.01 || seen.has(t.hash)) continue;
              seen.add(t.hash);
              const ti = (t.metadata?.blockTimestamp||'').slice(11,16);
              const as = t.asset||'ETH';
              const d = (t.from||'').toLowerCase()===addr?'📤':'📥';
              txs.push((ti?'['+ti+']':'')+' '+(P[(t.rawContract?.address||'').toLowerCase()]||P[(t.to||'').toLowerCase()]||d)+' '+v.toFixed(4)+' '+as);
            }
          }

          data.whales.push({
            fullAddr: addr, balance: b.toFixed(2), txCount: tc, addedAt: Date.now(),
            category: tc>1000?'超短线交易员 ⚡':tc>100?'短线交易员 🔹':'中线交易员',
            recentTxs: txs.slice(0,20),
            behavior: txs.length+'笔交易',
          });
          known.add(addr); added++;
          console.log(`[eth] 新增 ${addr.slice(0,12)}.. ${b.toFixed(0)}ETH`);
        } catch(e) {
          // 只有非时间预算的异常才打印（退避重试失败的 429/网络错误）
          if (timeLeft() > 500) {
            console.error(`[eth] 扫描地址失败: ${e.message?.slice(0,60) || e}`);
          }
        }
      }
    }
  }
  if (added > 0) {
    fs.writeFileSync(FILE, JSON.stringify(data,null,2));
    try { require('./data-store').save('eth', data.whales.slice(-added), 'fullAddr'); } catch(e) {}
    try { const { archive } = require('./archive-manager'); archive('eth', data.whales.slice(-added), 'fullAddr'); } catch(e) {}
  }
  return added;
}

async function checkBalance(fullScan, maxCount) {
  const data = JSON.parse(fs.readFileSync(FILE,'utf8'));
  const whales = data.whales || [];
  const now = Date.now();
  const cutoff = now - 7*86400000; // 7天内活跃

  let targets = fullScan ? whales : whales.filter(w => {
    const lastActive = w.lastBalanceChange || w.addedAt || 0;
    return lastActive > cutoff;
  });
  if (maxCount) targets = targets.slice(0, maxCount);

  if (targets.length === 0) return 0;

  let changed = 0;
  for (const w of targets) {
    if (timeLeft() < 400) break;
    const addr = w.fullAddr;
    if (!addr) continue;
    try {
      const b = parseInt(await call('eth_getBalance',[addr,'latest']),16)/1e18;
      if (Math.abs(b - parseFloat(w.balance||0)) > 0.5) {
        console.log(`[eth] 余额变化 ${addr.slice(0,12)}.. ${w.balance}→${b.toFixed(2)}ETH`);
        w.balance = b.toFixed(2);
        w.lastBalanceChange = now;
        changed++;
      }
    } catch(e) {
      if (timeLeft() > 400) {
        console.error(`[eth] 余额查询失败 ${addr.slice(0,12)}..: ${e.message?.slice(0,60) || e}`);
      }
    }
  }
  if (changed) {
    fs.writeFileSync(FILE, JSON.stringify(data,null,2));
    try { const { archive } = require('./archive-manager'); archive('eth', data.whales, 'fullAddr'); } catch(e) {}
  }
  return changed;
}

// ─── 12小时全量余额扫描：不再用内部 setInterval 常驻，改为通过状态文件
// 记录"上次全量扫描时间"，每次 one-shot 调用时判断是否到点，到点才在剩余
// 时间预算内跑一小段全量（而不是一次性跑完全部，避免超时）。
const FULLSCAN_STATE = path.join(__dirname, 'data', 'eth_fullscan_state.json');
function shouldRunFull() {
  try {
    const st = JSON.parse(fs.readFileSync(FULLSCAN_STATE, 'utf8'));
    return (Date.now() - (st.lastFullScan || 0)) > 12 * 3600 * 1000;
  } catch(e) { return true; }
}
function markFullScanTick() {
  try {
    const dir = path.dirname(FULLSCAN_STATE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(FULLSCAN_STATE, JSON.stringify({ lastFullScan: Date.now() }));
  } catch(e) {}
}

async function main() {
  let added = 0, changed = 0;
  try { added = await scanNew(); } catch(e) { console.error('[eth-monitor] scanNew 出错:', e.message); }

  if (timeLeft() > 1200) {
    try {
      if (shouldRunFull()) {
        changed = await checkBalance(true, 8); // 全量地址里先处理一小批，下次 one-shot 继续
        markFullScanTick();
      } else {
        changed = await checkBalance(false, 5);
      }
    } catch(e) { console.error('[eth-monitor] checkBalance 出错:', e.message); }
  }

  console.log(`[eth-monitor] ✅ 单轮完成: 新增${added} 变动${changed} (用时${Date.now()-START_TS}ms, 剩余预算${Math.max(0,timeLeft())}ms)`);
  process.exit(0);
}

main().catch(e => { console.error('[eth-monitor] 致命错误:', e.message); process.exit(1); });
