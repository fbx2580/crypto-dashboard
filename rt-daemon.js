// P0: 实时数据采集 daemon — 不可修改采集间隔
// RSS: 每1秒 | 鲸鱼: 每30秒 | ETH: 每3分钟（增量扫描，防 Alchemy 额度爆）
// 修复 2026-08-10: whale-monitor 从 1s 改为 30s，防止 Etherscan API 配额耗尽
const {spawn} = require('child_process');
const fs = require('fs');
const path = require('path');
const B = __dirname;

// 2026-09-13 运维：子进程 stdout/stderr 落盘（原 stdio:'pipe' 无消费者 ⇒ 输出实际丢弃，
// 每轮 spawn 的 rss-fetcher/whale-monitor/eth-monitor 无持久日志）。
// 与既有 logrotate copytruncate 兼容：每次 spawn 以 'a' 重新 open，旋转后偏移归零、不留空洞。
// 其余逻辑逐字未改。
const LOG_DIR = path.join(B, 'logs');
const RT_LOG = path.join(LOG_DIR, 'rt-daemon.log');
try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (e) {}
function openRtLog() {
  try { return fs.openSync(RT_LOG, 'a'); } catch (e) { return 'ignore'; }
}

// execSync timeout 后子进程可能泄漏 → 改用 spawn + 强制 SIGKILL
// 修复 2026-08-10: 默认 timeout 8s→30s，适配指数退避重试耗时
function runOne(script, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const logFd = openRtLog();
    const child = spawn('node', [script], {
      cwd: B,
      stdio: ['ignore', logFd, logFd],
      detached: false,
    });
    if (typeof logFd === 'number') { try { fs.closeSync(logFd); } catch (e) {} }
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        child.kill('SIGKILL');
        resolve();
      }
    }, timeoutMs);
    child.on('close', () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('error', () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

let tick = 0;
function heartbeat() { tick++; console.log(`[rt] 💓 ${new Date().toISOString().slice(11,19)} #${tick}`); }
setInterval(heartbeat, 30000); heartbeat();

async function rssLoop() { while (1) { await runOne(`${B}/rss-fetcher.js`); await new Promise(r => setTimeout(r, 1000)); } }
// 修复 2026-08-10: whale-monitor 从 1s 改为 30s 最小间隔，防止 Etherscan API 配额耗尽
async function whaleLoop() { while (1) { await runOne(`${B}/whale-monitor.js`); await new Promise(r => setTimeout(r, 30000)); } }
// 修复 2026-08-10: eth-monitor 从 1s 改为 30s 最小间隔，防止 429 限流
async function ethLoop() { while (1) { await runOne(`${B}/eth-monitor.js`); await new Promise(r => setTimeout(r, 180000)); } }

rssLoop(); whaleLoop(); ethLoop();
