const { chromium } = require('playwright');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const db = require('./db');
const DATA_DIR = path.join(__dirname, 'public', 'data', 'news');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const CACHE_FILE = path.join(DATA_DIR, 'jin10.json');
const FALLBACK_FILE = path.join(DATA_DIR, 'jin10_fallback.json');

async function scrapeJin10() {
  let browser;
  try {
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-cache"] });
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    await page.goto('https://www.jin10.com', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(6000);

    const items = await page.evaluate(() => {
      const lines = document.body.innerText.split('\n').map(l => l.trim()).filter(l => l);
      const results = [];

      for (let i = 0; i < lines.length - 1; i++) {
        const m = lines[i].match(/^(\d{2}:\d{2}):\d{2}$/);
        if (!m) continue;
        const time = m[1];

        let bodyLines = [];
        let tags = [];
        for (let j = i + 1; j < Math.min(i + 10, lines.length); j++) {
          const line = lines[j];
          if (/^\d{2}:\d{2}:\d{2}$/.test(line)) break;
          if (/^[火热沸爆]/.test(line)) { tags.push(line); continue; }
          if (line.length < 5 || /^\d+(\.\d+)?%?$/.test(line)) continue;
          if (['重要事件','查看更多','市场快讯','VIP快讯','分类','PLUS'].some(s => line.includes(s))) continue;
          bodyLines.push(line);
        }
        if (bodyLines.length === 0) continue;

        const title = bodyLines[0];
        if (results.some(r => r.s === title)) continue;

        // 检测颜色：遍历所有叶子元素找到匹配标题的红色文字
        let isRed = false;
        const allEls = document.querySelectorAll('b, strong, span, div');
        for (const el of allEls) {
          if (el.children.length > 0) continue;
          const txt = (el.textContent || '').trim();
          // 标题可能被截断，用前20字匹配
          if (txt.length > 5 && title.startsWith(txt.slice(0, 20))) {
            const color = getComputedStyle(el).color;
            if (color === 'rgb(225, 68, 84)') { isRed = true; break; }
          }
        }

        const item = { t: time, s: title, src: '金十数据' };
        // 过滤金十自身推广内容
        if (['金十数据·电脑版','金十数据APP','TradingHero','金十开放平台','金十数据VIP','金十数据PLUS','金十数据Pro','金十数据·'].some(k => title.includes(k))) continue;
        if (title.startsWith('金十数据') && title.length < 15) continue;
        if (isRed) item.imp = true;
        if (tags.length > 0) item.tags = tags;
        if (bodyLines.length > 1) item.body = bodyLines.slice(1).join(' ');
        results.push(item);
      }
      return results;
    });

    if (items.length > 0) {
      // ★ 合并新旧数据，不覆盖
      let existing = [];
      try { existing = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')).items || []; } catch(e) {}
      const seen = new Set(existing.map(i => i.s));
      // ★排序修复(2026-09-13)：抓取结果 items 是【页面顺序 = 新→旧】；正向遍历 + unshift 会把同一批
      //   整体倒序（最旧的插到批内最上面）。改为【反向遍历】再 unshift ⇒ 批内保持 新→旧。
      //   附带好处：_ts 按"越新越大"单调赋值（正向遍历时最新条目反而拿到最小 _ts）。
      //   去重语义零改动：seen 判定、哪些条目算"新"、slice(0,500)、批间顺序、条数全部不变，仅插入顺序。
      for (let k = items.length - 1; k >= 0; k--) {
        const item = items[k];
        if (!seen.has(item.s)) {
          item._ts = Date.now();
          existing.unshift(item);
          seen.add(item.s);
        }
      }
      const merged = { items: existing.slice(0, 500), updated: Date.now(), source: 'jin10' };
      fs.writeFileSync(CACHE_FILE, JSON.stringify(merged, null, 2));
      fs.writeFileSync(FALLBACK_FILE, JSON.stringify(merged, null, 2));
  try { const ins = db.prepare('INSERT OR IGNORE INTO news_archive (source, title, content, url, ts) VALUES (?, ?, ?, ?, ?)'); const tx = db.transaction((list) => { for (const i of list) { const hashUrl = 'jin10:' + crypto.createHash('sha256').update((i.s||'') + (i.body||'').slice(0,200)).digest('hex').slice(0,16); try { ins.run('金十数据', i.s||'', i.body||'', hashUrl, Math.floor((i._ts||Date.now())/1000)); }catch(e){} } }); tx(items); } catch(e2) {}
      console.log(`[jin10] ✅ ${items.length} new, ${existing.length} total`);
    }

    const imp = items.filter(i => i.imp).length;
    console.log(`[jin10] ✅ ${items.length} items (${imp} 红色重要)`);
    return { items };

  } catch (err) {
    console.error(`[jin10] ✗ ${err.message}`);
    if (fs.existsSync(FALLBACK_FILE)) {
      try { return JSON.parse(fs.readFileSync(FALLBACK_FILE, 'utf8')); } catch(e2) {}
    }
    return { items: [] };
  } finally {
    if (browser) await browser.close();
  }
}

if (require.main === module) {
  console.log('[jin10] P0: 间隔1s, 复用浏览器 — 不可修改');
  let browser, page, tick = 0;
  async function init() {
    try { if (browser) await browser.close(); } catch(e) {}
    browser = null; page = null;
    const { chromium } = require('playwright');
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-cache"] });
    page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    console.log('[jin10] 浏览器已启动');
  }
  // 心跳
  let crashCount = 0;
  setInterval(() => console.log(`[jin10] 💓 ${new Date().toISOString().slice(11,19)} #${tick}`), 30000);
  async function loop() {
    tick++;
    try {
      if (!page || tick % 50 === 0) { crashCount=0; await init(); } // 每50轮或空时重建
      // 超时保护: 10秒不返回就抛异常
      await Promise.race([
        scrapeJin10WithPage(page),
        new Promise((_,rej)=>setTimeout(()=>rej(new Error('page超时')),20000))
      ]);
      crashCount = 0;
    } catch(e) {
      crashCount++;
      console.error(`[jin10] 崩溃 #${crashCount}:`, e.message?.slice(0,40));
      browser = null; page = null;
      // ⚠️ 以下 HTTP 降级对 jin10 SPA 无效（快讯由前端 JS 异步渲染，静态 HTML 里没有快讯文本），
      //    判定为死代码；按指令【只标注、不删除】，仅作兜底保留。
      if (crashCount >= 3) {
        console.log('[jin10] 🔄 连续3次崩溃，切HTTP降级抓取...');
        try {
          const axios = require('axios');
          const resp = await axios.get('https://www.jin10.com', { timeout: 10000, headers: { 'User-Agent': 'Mozilla/5.0' } });
          // 简单文本解析
          const text = resp.data;
          const timeRe = /(\d{2}:\d{2}:\d{2})[\s\S]*?>(.*?)</g;
          let m; const items = [];
          const seen = new Set();
          while ((m = timeRe.exec(text)) !== null && items.length < 30) {
            const title = m[2].replace(/<[^>]*>/g, '').trim();
            if (title.length < 5 || seen.has(title)) continue;
            if (['TradingHero','金十数据·','VIP年会员'].some(k=>title.includes(k))) continue;
            seen.add(title);
            items.push({ t: m[1].slice(0,5), s: title, src: 'jin10-http' });
          }
          if (items.length > 0) {
            const fs=require('fs');const p=require('path');
            const f=p.join(__dirname,'public','data','news','jin10.json');
            let e=[];try{e=JSON.parse(fs.readFileSync(f,'utf8')).items||[]}catch(e){}
            const es=new Set(e.map(i=>i.s));
            for(const i of items){if(!es.has(i.s)){e.unshift(i);es.add(i.s)}}
            // ★复核(2026-09-13)：此处的显式排序【与主路径新逻辑不一致】——主路径以「数组顺序 + _ts 降序」为排序键，
            //   本降级段按 HH:MM + 跨天启发式(小时>当前北京小时则 -24)排序，且【不给条目写 _ts】，排序键与主路径不同源。
            //   另：该排序作用于合并后的整个数组，对既有带 _ts 的多日数据按 HH:MM 重排，跨天/跨周会错。
            //   结论：本段仅作死代码兜底（对金十 SPA 无效，静态 HTML 无快讯文本），按指令【只标注、不删除】。
            e.sort((a,b)=>{const bj=(new Date().getUTCHours()+8)%24;const sk=x=>{let h=parseInt(x.t||'0'),m=parseInt((x.t||'0:0').split(':')[1]||0);if(h>bj)h-=24;return h*60+m};return sk(b)-sk(a)});
            fs.writeFileSync(f,JSON.stringify({items:e.slice(0,500),updated:Date.now(),source:'jin10-http'},null,2));
            console.log(`[jin10] HTTP降级 ✅ ${items.length} items`);
            crashCount = 0;
          }
        } catch(e2) { console.error('[jin10] HTTP降级失败:', e2.message.slice(0,40)); }
      }
      await new Promise(r => setTimeout(r, 3000));
    }
    setTimeout(loop, 1000);
  }
  loop();
}

// P0: 复用浏览器版本的爬取（1秒间隔）
async function scrapeJin10WithPage(page) {
  try {
    await page.goto('https://www.jin10.com', { waitUntil: "domcontentloaded", timeout: 8000 });
    // ★修复①(2026-09-13)：原 waitForTimeout(500) 不够——金十首页快讯区异步渲染 ≈1.5s，
    //   domcontentloaded 后 500ms 时快讯仍未上屏 ⇒ 正则匹配 0 条 ⇒ 走"0 条分支"。
    //   改为等快讯元素真正出现（最多 8s），失败不抛（保留原兜底语义）。
    await page.waitForSelector('.jin-flash-item', { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(300); // 极短 settle：等渲染收尾

    const items = await page.evaluate(() => {
      const lines = document.body.innerText.split('\n').map(l => l.trim()).filter(l => l);
      const results = [];
      for (let i = 0; i < lines.length - 1; i++) {
        const m = lines[i].match(/^(\d{2}:\d{2}):\d{2}$/);
        if (!m) continue;
        const time = m[1];
        let bodyLines = [];
        for (let j = i + 1; j < Math.min(i + 10, lines.length); j++) {
          const line = lines[j];
          if (/^\d{2}:\d{2}:\d{2}$/.test(line)) break;
          if (/^[火热沸爆]/.test(line)) continue;
          if (line.length < 5 || /^\d+(\.\d+)?%?$/.test(line)) continue;
          if (['重要事件','查看更多','市场快讯','VIP快讯','分类','PLUS','推荐阅读','换一批','阅读更多','登录后查看','立即登录'].some(s => line.includes(s))) continue;
          bodyLines.push(line);
        }
        if (bodyLines.length === 0) continue;
        let title = bodyLines[0];
        // ★ 清洗推广污染：金十页面body.innerText会把"推荐阅读"区域混入标题
        title = title.replace(/\s*推荐阅读[\s\S]*$/, '').replace(/\s*换一批[\s\S]*$/, '').replace(/\s*阅读更多[\s\S]*$/, '').trim();
        // 清洗后太短或纯推广→跳过
        if (title.length < 8) continue;
        if (/^(精选|VIP|PLUS|周[一二三四五六日])[\s\u4e00-\u9fff]*$/.test(title) && title.length < 30) continue;
        if (results.some(r => r.s === title)) continue;
        let isRed = false;
        const allEls = document.querySelectorAll('b, strong, span, div');
        for (const el of allEls) {
          if (el.children.length > 0) continue;
          const txt = (el.textContent || '').trim();
          if (txt.length > 5 && title.startsWith(txt.slice(0, 20))) {
            const color = getComputedStyle(el).color;
            if (color === 'rgb(225, 68, 84)') { isRed = true; break; }
          }
        }
        const item = { t: time, s: title, src: '金十数据' };
        if (['TradingHero','金十数据·','金十数据APP','金十开放平台','VIP年会员','高定礼盒'].some(k => title.includes(k))) continue;
        if (title.startsWith('金十数据') && title.length < 15) continue;
        if (isRed) item.imp = true;
        if (bodyLines.length > 1) item.body = bodyLines.slice(1).join(' ');
        results.push(item);
      }
      return results;
    });

    if (items.length > 0) {
      const fs = require('fs');const path = require('path');
      const DATA_DIR = path.join(__dirname, 'public', 'data', 'news');
      const CACHE_FILE = path.join(DATA_DIR, 'jin10.json');
      const FALLBACK_FILE = path.join(DATA_DIR, 'jin10_fallback.json');
      let existing = [];
      try { existing = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')).items || []; } catch(e) {}
      const seen = new Set(existing.map(i => i.s));
      // ★排序修复(2026-09-13)：items = 页面顺序 新→旧。原「正向遍历 + unshift」把同一批整体倒序，
      //   且批内 _ts 常常同毫秒 ⇒ 下面那次稳定排序无法纠正批内顺序（生产实测 94/94 多条批批内反转）。
      //   改【反向遍历 + unshift】⇒ 批内保持 新→旧，且 _ts 随"越新越大"单调，紧随其后的
      //   按 _ts 降序稳定排序会正确保留批内 新→旧（不再二次倒转）。
      //   去重语义零改动：seen 判定、算"新"的条目、slice(0,500)、批间顺序、条数均不变，只改插入顺序。
      for (let k = items.length - 1; k >= 0; k--) {
        const item = items[k];
        if (!seen.has(item.s)) {
          item._ts = Date.now(); // ★ 采集时间戳，解决金十只有HH:MM没日期的排序问题
          existing.unshift(item);
          seen.add(item.s);
        }
      }
      // 按_ts降序（新采集的在前，跨天自动正确）
      existing.sort((a,b)=>(b._ts||0)-(a._ts||0));
      const merged = { items: existing.slice(0, 500), updated: Date.now(), source: 'jin10', alive: true, lastItemTs: existing[0] && existing[0]._ts ? existing[0]._ts : Date.now() };
      delete merged.staleSince; // ★修复②：拿到真数据 ⇒ 停滞解除（不再残留 staleSince）
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(CACHE_FILE, JSON.stringify(merged, null, 2));
      fs.writeFileSync(FALLBACK_FILE, JSON.stringify(merged, null, 2));
      // P0: 写 SQLite
      try { require('./data-store').save('jin10', items, 's'); } catch(e) {}
      const imp = items.filter(i => i.imp).length;
      console.log(`[jin10] ✅ ${items.length} new (${imp} 🔴) | total ${existing.length}`);
    } else {
      // ★修复②(2026-09-13)：0 条分支【禁止】再刷新 updated（那会造成"内容不动、时间戳每轮刷新"的假活）。
      //   只记录 lastItemTs（最后一条真新闻的采集时间）与 staleSince（开始停滞的时刻）；updated 保持上次成功值。
      try {
        let d = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
        d.alive = true;                                   // 保留 alive 字段语义，前端可能读它
        const list = Array.isArray(d.items) ? d.items : [];
        const maxItemTs = list.reduce((mx, i) => Math.max(mx, (i && i._ts) || 0), 0);
        d.lastItemTs = maxItemTs || d.lastItemTs || null;  // 最后一条真新闻的 _ts
        d.staleSince = d.staleSince || Date.now();         // 首次停滞时刻（幂等，不每轮刷新）
        // d.updated 在此分支【保持上次成功值不动】
        fs.writeFileSync(CACHE_FILE, JSON.stringify(d, null, 2));
        console.log(`[jin10] ⚠️ 0 条，内容停滞中（since ${new Date(d.staleSince).toISOString()}，lastItemTs ${d.lastItemTs ? new Date(d.lastItemTs).toISOString() : 'n/a'}）—— updated 不刷新`);
      } catch(e) {}
    }
  } catch(e) {
    console.error(`[jin10] ✗ ${e.message}`);
  }
}

module.exports = { scrapeJin10 };
