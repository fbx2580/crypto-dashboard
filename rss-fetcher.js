// =====================================================================
// 消息面：可靠 RSS 数据源 · 专注加密/宏观
// 数据来源真实可查，无任何硬编码伪造内容
// =====================================================================

const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { Parser } = require('xml2js');

const DATA_DIR = path.join(__dirname, 'public', 'data', 'news');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// 兜底缓存文件 —— 所有源都挂了时用最后成功的数据
const db = require('./db');
const FALLBACK_FILE = path.join(DATA_DIR, 'fallback.json');

// 可信数据源 — 只包含真实可访问的 RSS feed
const SOURCES = [
  // 加密垂直媒体
  { url: 'https://www.coindesk.com/arc/outboundfeeds/rss/',           name: 'CoinDesk' },
  { url: 'https://cointelegraph.com/rss',                             name: 'CoinTelegraph' },
  { url: 'https://decrypt.co/feed',                                   name: 'Decrypt' },
  { url: 'https://u.today/rss',                                       name: 'U.Today' },
  // 宏观经济（影响币市）
  { url: 'https://feeds.bbci.co.uk/news/business/rss.xml',            name: 'BBC Business' },
  { url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=10001147', name: 'CNBC' },
];

async function fetchWithRetry(url, opts, retries = 2) {
  for (let i = 0; i < retries; i++) {
    try {
      return await axios.get(url, opts);
    } catch (e) {
      if (i < retries - 1) {
        console.log(`[rss] retry ${i+1} ${url.split('/')[2]}...`);
        await new Promise(r => setTimeout(r, 1000));
      } else throw e;
    }
  }
}

async function fetchNews() {
  const T0 = Date.now();          // ★本轮起点：单轮时间预算 TR_ROUND_BUDGET_MS 以此为基准
  const parser = new Parser({ explicitArray: false });
  let items = [];
  let successCount = 0;

  for (const src of SOURCES) {
    try {
      const res = await fetchWithRetry(src.url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        timeout: 10000,
      });
      successCount++;
      const result = await parser.parseStringPromise(res.data);
      const rawItems = result.rss?.channel?.item;
      const list = Array.isArray(rawItems) ? rawItems : (rawItems ? [rawItems] : []);
      if (!list.length) continue;

      for (const item of list.slice(0, 10)) {
        // 标题 —— 原始字段，不加工不改写
        const title = (item.title && typeof item.title === 'object' ? item.title._ : item.title || '').trim();
        if (!title || title.length < 5) continue;

        // 时间 —— 只取 RSS pubDate，无 pubDate 直接丢弃，绝不 fallback
        let pubDate = null;
        if (item.pubDate) {
          const d = new Date(item.pubDate);
          if (!isNaN(d.getTime())) pubDate = d;
        }
        if (!pubDate) continue;

        // 原文链接
        const link = item.link && typeof item.link === 'object' ? item.link._ || '' : (item.link || '');

        const ts = Math.floor(pubDate.getTime() / 1000);

        // 去重：相同标题只保留最早出现的
        if (items.some(ex => ex.s === title)) continue;

        items.push({
          s: title,          // 标题（原始英文）
          t: pubDate.toISOString(),  // ISO 时间
          ts: ts,            // unix 时间戳（用于排序）
          src: src.name,     // 来源
          link: link,        // 原文链接
        });
      }
    } catch (e) {
      console.error(`[rss] ${src.name}: ${e.message}`);
    }
  }

  // 按时间排序，最新的排最前
  items.sort((a, b) => b.ts - a.ts);
  // 保留最近 100 条
  items = items.slice(0, 100);

  // —— 翻译：英文→中文 ——
  // 主端点：clients5.google.com (dict-chrome-ex) —— 实测 200 可用
  // 备用端点：api.mymemory.translated.net —— 主端点失败时自动降级
  // 失败不再静默：显式计数 + 打日志，可看见失败率
  const TR_PRIMARY = 'https://clients5.google.com/translate_a/t';
  const TR_FALLBACK = 'https://api.mymemory.translated.net/get';
  // ★2026-09-13 限流治理：持久缓存先查后写 / 只翻未命中 / 并发5→2 / 全局限速1s / 429熔断
  // ★2026-09-13(复验修正)：全局限速改为【预占时间槽】实现 ⇒ 注释与事实一致（见 trAwaitSlot）
  // ★2026-09-13 数据契约：【s_cn_src = COO 批准新增】的对外字段（译文出处透明化 primary|fallback），
  //   供前端/下游追溯译文来源；属契约内字段，勿删（前端 public/app.js 已按 s_cn || s 消费）。
  const translateCache = require('./translate-cache');
  const TR_BATCH = 2;            // 并发上限（原 BATCH=5 → 2）：仅限制"在途请求数"，派发速率由 TR_MIN_GAP_MS 恒定约束
  const TR_MIN_GAP_MS = 1000;    // 全局最小间隔：任意两次端点请求的派发间隔 ≥1s（跨 worker 串行闸门保证）
  const TR_GAP_SLACK_MS = 5;     // 限速余量：吸收 setTimeout 提前触发(~1ms) + Date.now 毫秒粒度抖动
  const TR_MAX_PER_ROUND = 10;   // 单轮翻译预算上限（原 20→10：单轮请求数减半；未翻条目由后续轮次幂等补齐；防单轮超长被 rt-daemon 30s SIGKILL）
  // ★2026-09-13 新增：单轮时间预算（自本轮进入 fetchNews 起算）——到点即停止【派发新翻译请求】，
  //   未翻条目不带 s_cn ⇒ 下一轮「只翻未命中」逻辑幂等续跑；缓存优先/去重/落盘形状零改动。
  const TR_ROUND_BUDGET_MS = 15000;
  const trDeadline = T0 + TR_ROUND_BUDGET_MS;
  let trBudgetStop = false;      // 本轮是否因时间预算到点而提前收尾
  let trDispatched = 0;          // 本轮真实派发到端点的请求数（用于精确计算「超预算延后」条数）
  let trPrimaryOk = 0, trFallbackOk = 0, trFail = 0, trSkip = 0;
  let trCacheHit = 0, trAborted = 0, trDeferred = 0;
  let trAbort = false;           // 熔断标志：429/403 ⇒ 本轮不再打任何端点

  // 解析主端点返回：[ "译文" ] 或 [ ["译文","en"] ]
  const parsePrimary = (data) => {
    if (!Array.isArray(data)) return '';
    const parts = data
      .map(x => Array.isArray(x) ? (x[0] || '') : x)
      .filter(x => typeof x === 'string' && x.trim());
    return parts.join(' ').trim();
  };

  const toCn = async (text) => {
    if (trAbort) return { cn: '', via: 'abort' };
    if (!text || text.length < 3) return { cn: '', via: 'skip' };
    const q = text.slice(0, 500);
    // ① 主端点
    try {
      const res = await axios.get(TR_PRIMARY, {
        params: { client: 'dict-chrome-ex', sl: 'en', tl: 'zh-CN', q },
        timeout: 8000, headers: { 'User-Agent': 'Mozilla/5.0' },
        validateStatus: s => s === 200,
      });
      const t = parsePrimary(res.data);
      if (t && t !== text) return { cn: t, via: 'primary' };
      console.warn(`[rss] ⚠️ 主翻译端点返回空: ${text.slice(0, 40)}...`);
    } catch (e) {
      const st = (e.response && e.response.status) || 0;
      if (st === 429 || st === 403) {
        trAbort = true; trAborted++;
        console.error(`[rss] 🛑 主翻译端点 ${st} ⇒ 本轮熔断（不重试、不再打任何端点）`);
        return { cn: '', via: 'abort' };
      }
      console.warn(`[rss] ⚠️ 主翻译端点失败(${e.response && e.response.status || e.code || e.message})，降级备用: ${text.slice(0, 40)}...`);
    }
    // ② 备用端点
    try {
      const res = await axios.get(TR_FALLBACK, {
        params: { q, langpair: 'en|zh-CN' },
        timeout: 8000, headers: { 'User-Agent': 'Mozilla/5.0' },
        validateStatus: s => s === 200,
      });
      const t = ((res.data && res.data.responseData && res.data.responseData.translatedText) || '').trim();
      if (t && t !== text && !/^MYMEMORY WARNING/i.test(t)) return { cn: t, via: 'fallback' };
      console.warn(`[rss] ⚠️ 备用翻译端点返回无效: ${text.slice(0, 40)}...`);
    } catch (e) {
      const st = (e.response && e.response.status) || 0;
      if (st === 429 || st === 403) {
        trAbort = true; trAborted++;
        console.error(`[rss] 🛑 备用翻译端点 ${st} ⇒ 本轮熔断（不重试、不再打任何端点）`);
        return { cn: '', via: 'abort' };
      }
      console.warn(`[rss] ❌ 备用翻译端点失败(${e.response && e.response.status || e.code || e.message}): ${text.slice(0, 40)}...`);
    }
    return { cn: '', via: 'fail' };
  };

  // ① 先查持久缓存（命中零请求）
  for (const item of items) {
    const hit = translateCache.get(item.s);
    if (hit) { item.s_cn = hit.cn; if (hit.src) item.s_cn_src = hit.src; trCacheHit++; } // s_cn_src=COO 批准新增字段
  }
  // ② 只翻「缓存未命中」条目 ⇒ 请求量与真实新增内容挂钩，不再与调度频率挂钩
  const trPending = items.filter(i => !i.s_cn && i.s && i.s.length >= 3);
  const trQueue = trPending.slice(0, TR_MAX_PER_ROUND);

  // ★2026-09-13(复验修正·限速)：原「检查距上次派发的时间差」在 TR_BATCH=2 下不成立——
  //   两个 worker 会在同一毫秒各查一次（都认为 gap 已满）⇒ 实测派发间隔 1001/0/1001ms，
  //   存在同毫秒双请求，与注释宣称的"请求之间 ≥1s"不符（隔离复现：12 条队列出现 4 次 0ms 派发）。
  //   改【串行派发闸门】：取号→等待→记账 整体互斥，任意两次端点请求的派发间隔恒 ≥ TR_MIN_GAP_MS。
  //   保留 TR_BATCH=2 的理由：慢请求不再让队列空转（可重叠等待），而"防 429"的关键是派发速率 ≤1 req/s。
  //   （TR_BATCH=1 也能满足限速，但白白丢掉"上一个请求未返回时先准备下一个"的重叠收益 ⇒ 选闸门方案。）
  let trCursor = 0;
  let trLastDispatch = 0;             // 上一次【真实派发】时刻（在闸门内记账，无竞态）
  let trGate = Promise.resolve();     // 串行闸门：保证"等待 + 记账"互斥
  const trAwaitSlot = async () => {
    const mine = trGate.then(async () => {
      const target = trLastDispatch + TR_MIN_GAP_MS + TR_GAP_SLACK_MS;
      let left = target - Date.now();
      while (left > 0) {                      // 循环兜底：setTimeout 可能提前 ~1ms 触发
        await new Promise(r => setTimeout(r, left));
        left = target - Date.now();
      }
      trLastDispatch = Date.now();            // 记账：本次派发占用时间槽
    });
    trGate = mine.catch(() => {});            // 后续 worker 必须等本次记账完成
    await mine;
  };
  const trWorker = async () => {
    while (trCursor < trQueue.length && !trAbort) {
      if (Date.now() >= trDeadline) { trBudgetStop = true; break; }   // ★时间预算到点：本轮不再派发
      const item = trQueue[trCursor++];
      await trAwaitSlot();
      if (Date.now() >= trDeadline) { trBudgetStop = true; break; }   // ★等限速槽期间已到点：本轮收尾，条目留待下轮
      let via = 'fail', cn = '';
      trDispatched++;                                                 // ★真实派发计数（到点未派发的不计）
      try { const r = await toCn(item.s); via = r.via; cn = r.cn; } catch (e) { via = 'fail'; }
      if (via === 'abort') { trAborted++; break; }   // 熔断：本轮不再打端点
      if (via === 'skip') { trSkip++; continue; }
      if (via === 'primary') { trPrimaryOk++; item.s_cn = cn; item.s_cn_src = 'primary'; translateCache.set(item.s, cn, 'primary'); continue; } // s_cn_src=COO 批准新增
      if (via === 'fallback') { trFallbackOk++; item.s_cn = cn; item.s_cn_src = 'fallback'; translateCache.set(item.s, cn, 'fallback'); continue; } // s_cn_src=COO 批准新增
      trFail++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(TR_BATCH, trQueue.length) }, () => trWorker()));
  trDeferred = trPending.length - trDispatched;   // ★精确口径：未被派发的（含超 TR_MAX_PER_ROUND / 时间预算到点）留待下轮
  translateCache.flush();
  if (trBudgetStop) console.warn(`[rss] ⏱ 单轮时间预算 ${TR_ROUND_BUDGET_MS}ms 到点 ⇒ 本轮停止派发翻译，剩余 ${trDeferred} 条留待下轮幂等续跑`);
  if (trAbort) console.warn(`[rss] 🛑 翻译已熔断：本轮停止请求端点，未翻条目留待下轮幂等续跑`);

  const cnCount = items.filter(i => i.s_cn).length;
  const trTotal = trPrimaryOk + trFallbackOk + trFail;
  const failRate = trTotal ? ((trFail / trTotal) * 100).toFixed(1) : '0.0';
  console.log(`[rss] 🌐 翻译: 缓存命中 ${trCacheHit} | 请求 ${trTotal} → 主端点 ${trPrimaryOk} / 备用 ${trFallbackOk} / 失败 ${trFail} (失败率 ${failRate}%)${trSkip ? ' | 跳过 ' + trSkip : ''}${trDeferred ? ' | 超预算延后 ' + trDeferred : ''} | 窗口内 ${cnCount}/${items.length} 有中文`);
  if (trFail > 0) console.warn(`[rss] ⚠️ 翻译失败 ${trFail} 条，已保留英文原文`);

  const finalCount = SOURCES.length - (SOURCES.length - successCount);

  // ★ 合并新旧数据，不覆盖
  let existingItems = [];
  let prevMeta = {};   // ★2026-09-13：保留上一轮顶层字段（updated/lastItemTs/staleSince），供"0 条不刷新 updated"使用
  try { const prev = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'latest.json'), 'utf8')); existingItems = prev.items || []; prevMeta = prev || {}; } catch(e) {}
  const seen = new Set(existingItems.map(i => i.s));
  const existByTitle = new Map();                 // 仅用于查找，不改变任何顺序
  for (const ex of existingItems) if (!existByTitle.has(ex.s)) existByTitle.set(ex.s, ex);
  let sCnFilled = 0;
  // ★排序修复(2026-09-13)：items 已按 pubDate 降序（新→旧）；原「正向遍历 + unshift」把同一批整体
  //   倒序（最旧的插到批内最上面）。改【反向遍历 + unshift】⇒ 批内保持 新→旧。
  //   去重语义零改动：seen 判定、算"新"的条目、slice(0,500)、批间顺序、条数均不变，只改插入顺序。
  for (let k = items.length - 1; k >= 0; k--) {
    const item = items[k];
    if (!seen.has(item.s)) {
      item._ts = Date.now();
      existingItems.unshift(item);
      seen.add(item.s);
    } else if (item.s_cn) {
      // ★2026-09-13 增量补展示字段：seen 命中的既有条目若缺 s_cn ⇒ 仅补 s_cn/s_cn_src。
      //   去重 key/顺序/长度/s/t/ts/src/link/_ts 一字不动；已有 s_cn 不覆盖（幂等）。
      const ex = existByTitle.get(item.s);
      if (ex && !ex.s_cn) { ex.s_cn = item.s_cn; if (item.s_cn_src) ex.s_cn_src = item.s_cn_src; sCnFilled++; } // s_cn_src=COO 批准新增
    }
  }
  // ★2026-09-13(复验遗留修复)：RSS 侧"假活"——原实现无论本轮抓到多少条都刷新 updated，
  //   全源 0 条时出现"内容一动不动、时间戳每轮刷新"的假活（与金十同族缺陷，已隔离复现）。
  //   照搬金十已验收语义（【字段名一致】，便于告警统一消费）：
  //     · 本轮抓到 0 条 ⇒ 不刷新 updated（保持上次成功值），只写
  //         staleSince = 首次停滞时刻（幂等，不每轮刷新）
  //         lastItemTs = 最后一条真新闻的采集时间（item._ts）
  //     · 本轮抓到 ≥1 条 ⇒ 清除 staleSince，并更新 lastItemTs
  //   不影响：去重语义、抓取窗口、条数、slice(0,500)、缓存逻辑、sources 计数（逐字未动）。
  const roundItems = items.length;
  const merged = { ...prevMeta, items: existingItems.slice(0, 500), sources: successCount };
  if (roundItems > 0) {
    merged.updated = Date.now();                                                   // 成功抓到 ⇒ 正常心跳
    merged.lastItemTs = (existingItems[0] && existingItems[0]._ts) || Date.now();   // 最后一条真新闻的采集时间
    delete merged.staleSince;                                                      // 拿到真数据 ⇒ 停滞解除（不残留）
  } else {
    merged.updated = prevMeta.updated || null;                                     // 0 条 ⇒ 保持上次成功值，绝不刷新（防假活）
    const maxItemTs = existingItems.reduce((mx, i) => Math.max(mx, (i && i._ts) || 0), 0);
    merged.lastItemTs = maxItemTs || prevMeta.lastItemTs || null;                  // 最后一条真新闻的采集时间
    merged.staleSince = prevMeta.staleSince || Date.now();                         // 首次停滞时刻（幂等）
    console.log(`[rss] ⚠️ 本轮 0 条，内容停滞中（since ${new Date(merged.staleSince).toISOString()}，lastItemTs ${merged.lastItemTs ? new Date(merged.lastItemTs).toISOString() : 'n/a'}）—— updated 不刷新`);
  }
  fs.writeFileSync(path.join(DATA_DIR, 'latest.json'), JSON.stringify(merged, null, 2));
  fs.writeFileSync(FALLBACK_FILE, JSON.stringify(merged, null, 2));
  console.log(`[rss] 🧩 既有条目补写 s_cn ${sCnFilled} 条（仅补展示字段，去重语义未动）`);
  // P0: 写SQLite
  try { require('./data-store').save('news', items, 's'); } catch(e) {}
  // P2: 按日归档 — 用本次新抓的 items
  try { const { archive } = require('./archive-manager'); archive('news', items, 's'); } catch(e) {}
  try { const ins = db.prepare('INSERT OR IGNORE INTO news_archive (source, title, content, url, ts) VALUES (?, ?, ?, ?, ?)'); const tx = db.transaction((list) => { for (const i of list) { try { ins.run(i.src||i.source||'rss', i.s||'', i.c||i.desc||'', i.u||i.link||'', Math.floor(i.t||Date.now()/1000)); }catch(e){} } }); tx(items); } catch(e2) {}

  console.log(`[rss] ✅ ${items.length} articles from ${finalCount}/${SOURCES.length} sources`);
  return merged;
}

// 加载兜底缓存
function loadFallback() {
  try {
    if (fs.existsSync(FALLBACK_FILE)) {
      const data = JSON.parse(fs.readFileSync(FALLBACK_FILE, 'utf8'));
      data.fromFallback = true;
      return data;
    }
  } catch(e) {}
  return null;
}

// 独立运行
if (require.main === module) {
  fetchNews().then(r => console.log('Done:', r?.items?.length, 'articles'));
}

module.exports = { fetchNews, loadFallback };
