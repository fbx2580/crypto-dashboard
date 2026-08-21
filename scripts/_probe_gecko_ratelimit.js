#!/usr/bin/env node
// 一次性限流探针（有界，铁律：累计 429/403 ≥ 2 次立即停止）
// 目标：摸清 Gecko 免费档 IP 级限流的触发速率与可持续速率。
// 只用列表端点 page=1（1 请求 = 1 call），与 multi 同主机同 IP 限流池。
const axios = require('axios');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const URL = 'https://api.geckoterminal.com/api/v2/networks/bsc/pools?page=1';
const HDRS = { 'User-Agent': 'crypto-dashboard-rateprobe/1.0' };

let rejections = 0;

async function hit(label, i) {
  const t0 = Date.now();
  try {
    const r = await axios.get(URL, { timeout: 30000, validateStatus: (s) => true, headers: HDRS });
    const ms = Date.now() - t0;
    console.log(`[${label}] #${i} status=${r.status} ms=${ms}`);
    if (r.status === 429 || r.status === 403) {
      rejections += 1;
      console.log(`  >>> REJECT (${r.status}) total_rejections=${rejections}`);
      if (rejections >= 2) {
        console.log('  >>> 铁律：累计被打回 2 次，立即停止，不再打。');
        return false; // signal stop
      }
    }
    return true;
  } catch (e) {
    console.log(`[${label}] #${i} ERR ${e.message}`);
    return true;
  }
}

(async () => {
  // Phase A：6s 间隔 = 10 calls/min（官方保守口径）
  console.log('=== Phase A: 6s 间隔 (10/min), 8 发 ===');
  for (let i = 1; i <= 8; i++) {
    const ok = await hit('A', i);
    if (!ok) return;
    await sleep(6000);
  }
  // Phase B：4s 间隔 = 15 calls/min
  console.log('=== Phase B: 4s 间隔 (15/min), 8 发 ===');
  for (let i = 1; i <= 8; i++) {
    const ok = await hit('B', i);
    if (!ok) return;
    await sleep(4000);
  }
  console.log(`=== DONE total_rejections=${rejections} ===`);
})();
