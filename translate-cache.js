// =====================================================================
// 译文持久缓存（2026-09-13 新增 · 翻译限流治理最小集）
// 位置：<repo>/data/trans-cache.json —— 【非 public/】，不对 express.static 暴露
// 结构：{ version, updated, entries: { "<原文标题>": { cn, src, at } } }
// 语义：先查后写；只缓存成功译文（空/失败/与原文相同 ⇒ 不入缓存）；幂等
// 用法：
//   const c = require('./translate-cache');
//   const hit = c.get(title);           // { cn, src, at } | null
//   c.set(title, cn, 'primary');        // 内存写入
//   c.flush();                          // 原子落盘（tmp + rename）
// 说明：本模块为【纯新增】，不改动任何既有调用方行为。
// =====================================================================

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const CACHE_FILE = path.join(DATA_DIR, 'trans-cache.json');
const MAX_ENTRIES = 5000;   // 上限（超出按 at 淘汰最旧），防缓存文件无界膨胀

let mem = null;             // Map<title, {cn,src,at}>
let dirty = false;

function load() {
  if (mem) return mem;
  mem = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    const entries = (raw && raw.entries) || {};
    for (const k of Object.keys(entries)) {
      const e = entries[k];
      if (e && typeof e.cn === 'string' && e.cn) mem.set(k, e);
    }
  } catch (e) { /* 无缓存 / 损坏 ⇒ 空缓存起步（不抛出） */ }
  return mem;
}

function get(title) {
  if (!title || typeof title !== 'string') return null;
  const m = load();
  const e = m.get(title);
  if (!e || !e.cn || e.cn === title) return null;
  return e;
}

function set(title, cn, src) {
  if (!title || typeof title !== 'string') return false;
  if (!cn || typeof cn !== 'string' || !cn.trim() || cn === title) return false;
  const m = load();
  m.set(title, { cn: cn, src: src || 'unknown', at: Date.now() });
  dirty = true;
  if (m.size > MAX_ENTRIES) {
    const arr = Array.from(m.entries()).sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
    const drop = m.size - MAX_ENTRIES;
    for (let i = 0; i < drop; i++) m.delete(arr[i][0]);
  }
  return true;
}

function size() { return load().size; }

function flush() {
  if (!dirty || !mem) return false;
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const entries = {};
  for (const [k, v] of mem.entries()) entries[k] = v;
  const payload = JSON.stringify({ version: 1, updated: Date.now(), entries: entries }, null, 0);
  const tmp = CACHE_FILE + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, payload);
  fs.renameSync(tmp, CACHE_FILE);   // 原子替换
  dirty = false;
  return true;
}

module.exports = { get, set, flush, size, CACHE_FILE };
