/* ── data.js · L1 data layer · page entry (<script type="module" src="js/data.js">) ──
   the only network exit point getJSON (GET/read-only). Zero write control:
   fixed GET, no form, no submit, no POST.
   P2 (2026-09-21) 首屏预算（需求书 §8.2/§8.3）:
     首屏 = 策略清单 + 14 步摘要；**只调这两个**（外加点开某个策略卡时才调卡）。
     单步明细（产出物 / sha256 / 判据 / missing / 折进的明细块）走 step 接口，
     **点开那一格才调**。不轮询、不预取、不并行铺量：每块能单独失败。
   No chinese literal here: strings resolve from schema.js by key.
   ─────────────────────────────────────────────────────────────────────────── */
import { TMO, num, failText, bjTime, FALLBACK, SCHEMA, zh, zhf } from './adapt.js';
import { enforceNoBlank, mountTopline, mountSteps, clearCells, setCellLoading, setCellDetail,
  cellFail, renderTabs, cardUnavailable, rStrategy, fillStatic, setView,
  closeAsis, mountAsis, asisLoading, asisFailText, asisBadShape, asisMismatch, asisNoSid,
  setReplayLoading, setReplayHtml, setReplayNote, setReplayFail } from './components.js';
import { stepDetailHtml, replayHtml } from './render.js';
import { radarHtml, radarLoadingHtml, radarFailHtml, radarRowDetailHtml, radarQualText } from './radar.js';
import { S, REPLAY_STEP } from './state.js';
/* ══ api base is configurable (S3 wiring rule, hard) ══
   default: same-origin reverse prefix window.QUANT_API_BASE || '/quant-next-api'
   debug: set window.QUANT_API_BASE='http://127.0.0.1:3012' in console to hit staging
   directly - documented as an override only; no fetch path may hardcode it as the only route. */
const API_BASE = (typeof window !== 'undefined' && window.QUANT_API_BASE) ? String(window.QUANT_API_BASE) : '/quant-next-api';
const API = { list: API_BASE + '/api/strategy/list', card: API_BASE + '/api/strategy/card',
  summary: API_BASE + '/api/process/summary', step: API_BASE + '/api/process/step',
  asis: API_BASE + '/api/strategy/as-is', replay: API_BASE + '/api/replay/latest',
  radar: API_BASE + '/api/perp-radar/latest' };
const SUMMARY_TTL_MS = 8000;      /* front-side mirror of the backend's 5–10 s summary cache */
/* ── fetch: per-request timeout; failures distinguish not-wired / bad param / not implemented ── */
async function getJSON(url, ms) {
  const ac = new AbortController();
  const tid = setTimeout(function () { ac.abort(); }, ms === undefined ? TMO : ms);
  try {
    const r = await fetch(url, { signal: ac.signal, cache: 'no-store' });
    if (r.status === 404) return { st: 'notimpl' };
    if (r.status === 501) return { st: 'notimpl' };
    if (r.status === 400) return { st: 'badparam' };
    if (!r.ok) return { st: 'httperr', code: r.status };
    let j = null; try { j = await r.json(); } catch (e) { return { st: 'badjson' }; }
    return { st: 'ok', data: j };
  } catch (e) {
    return { st: (e && e.name === 'AbortError') ? 'timeout' : 'neterr', msg: (e && e.message) ? e.message : zh('reason.none') };
  } finally { clearTimeout(tid); }
}
async function timed(label, p) {
  const t0 = performance.now();
  const r = await p;
  S.timing.push({ label: label, ms: Math.round(performance.now() - t0), st: r.st });
  return r;
}
function setBanner(txt, cls) {
  const b = document.getElementById('gbanner'); if (!b) return;
  if (!txt) { b.className = 'banner'; b.innerHTML = ''; return; }
  b.className = 'banner on' + (cls === 'warn' ? ' warn' : ''); b.innerHTML = escTxt(txt);
}
function escTxt(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function stratRows() { return Array.isArray(S.strategies) ? S.strategies : []; }
function activeRow() {
  const rows = stratRows();
  for (let i = 0; i < rows.length; i++) { if (String(rows[i].strategy_id) === String(S.activeSid)) return rows[i]; }
  return null;
}
/* ── 首屏耗时分解（实测，不估） ── */
function foot(total) {
  const el = document.getElementById('foot'); if (!el) return;
  const parts = (S.timing || []).map(function (t) {
    return t.cache ? zhf('foot.cache', t.label, Math.round(SUMMARY_TTL_MS / 1000)) : zhf('foot.per', t.label, t.ms);
  });
  el.textContent = zhf('foot.main', parts.join(' · '), total);
}
function stamp(genAt, ms) {
  const clk = document.getElementById('clock'); if (clk) clk.textContent = (ms === undefined ? '' : ms + 'ms');
  const dt = document.getElementById('datatime'); if (dt) dt.textContent = zh('top.datatime') + ' ' + bjTime(genAt === undefined ? Date.now() : genAt);
}
/* ── summary（首屏唯一数据源） ── */
async function loadSummary(sid, force) {
  const c = S.cache[sid];
  let r;
  if (!force && c && (Date.now() - c.at) < SUMMARY_TTL_MS) {
    S.timing.push({ label: 'summary', ms: 0, st: 'ok', cache: true });
    r = { st: 'ok', data: c.data };
  } else {
    r = await timed('summary', getJSON(API.summary + '?strategy_id=' + encodeURIComponent(sid)));
    if (r.st === 'ok' && r.data && typeof r.data === 'object') S.cache[sid] = { data: r.data, at: Date.now() };
  }
  if (String(S.activeSid) !== String(sid)) return;
  const dot = document.getElementById('hdot');
  if (r.st === 'ok' && r.data && typeof r.data === 'object') {
    S.sum = r.data; S.sumAt = new Date();
    mountTopline(r.data);
    mountSteps(r.data);
    stamp(r.data.generated_at);
    if (dot) dot.className = 'dot ok';
    setBanner('');
  } else {
    S.sum = null;
    const why = failText(zh('sect.steps'), r);
    mountTopline(null, why);
    mountSteps(null, why);
    if (dot) dot.className = 'dot bad';
    setBanner(why);
  }
  enforceNoBlank();
}
/* ── refresh（首屏 / 手动刷新）：list 定策略集，summary 定 14 格 ── */
async function refresh(force) {
  if (S.busy) return;
  S.busy = true;
  S.timing = [];
  resetAsis();                     /* 手动刷新只收起原貌面板：不发请求（懒加载纪律） */
  const t0 = performance.now();
  try {
    const L = await timed('list', getJSON(API.list));
    const all = (L.st === 'ok' && L.data && Array.isArray(L.data.data)) ? L.data.data : null;
    if (all === null) {
      S.strategies = []; S.activeSid = null; S.sum = null;
      renderTabs([], null);
      clearCells();
      const why = failText(zh('sect.stratlist'), L);
      mountTopline(null, why); mountSteps(null, why);
      const dot = document.getElementById('hdot'); if (dot) dot.className = 'dot bad';
      setBanner(why);
      return;
    }
    const rows = all.filter(function (r) {
      return r && r.strategy_id !== undefined && r.strategy_id !== null
        && r.enabled === true && String(r.strategy_id) !== '__legacy__';
    });
    S.strategies = rows;
    const keep = rows.some(function (r) { return S.activeSid !== null && String(r.strategy_id) === String(S.activeSid); });
    if (!keep) { S.activeSid = rows.length ? String(rows[0].strategy_id) : null; S.card = null; }
    renderTabs(rows, S.activeSid);
    clearCells();
    if (S.activeSid === null) {
      mountTopline(null, FALLBACK.list);
      mountSteps(null, FALLBACK.list);
      setBanner(FALLBACK.list);
      return;
    }
    if (force) delete S.cache[S.activeSid];
    await loadSummary(S.activeSid, force);
    /* 刷新时把已展开的格子重拉（只有已开的格才发请求） */
    const open = Object.keys(S.loaded);
    for (let i = 0; i < open.length; i++) {
      const no = num(String(open[i]).split(':')[1]);
      if (no !== null) await toggleStep(no, true);
    }
  } finally {
    const total = Math.round(performance.now() - t0);
    S.busy = false;
    foot(total);
    stamp(S.sum ? S.sum.generated_at : Date.now(), total);
    enforceNoBlank();
  }
}
function selectStrategy(sid) {
  const s = String(sid);
  if (S.activeSid !== null && String(S.activeSid) === s) return;
  S.activeSid = s;
  S.card = null;
  renderTabs(S.strategies, S.activeSid);
  clearCells();
  const fold = document.getElementById('cardfold'); if (fold) fold.open = false;
  resetAsis();                     /* 原貌按策略一份：切策略即收起并作废，点开才重拉 */
  cardUnavailable(s, '', 'pending');
  loadSummary(s, false).then(function () { enforceNoBlank(); });
}
/* ── lazy step detail: only the opened cell is fetched ── */
async function toggleStep(no, force) {
  const sid = S.activeSid;
  const box = document.getElementById('step-' + no);
  if (!box || sid === null) return;
  const k = String(sid) + ':' + no;
  const rec = S.loaded[k];
  if (rec && !force) { box.hidden = !box.hidden; return; }
  setCellLoading(no);
  const r = await timed('step' + no, getJSON(API.step + '?strategy_id=' + encodeURIComponent(String(sid)) + '&no=' + no));
  if (String(S.activeSid) !== String(sid)) return;
  if (r.st === 'ok' && r.data && typeof r.data === 'object' && num(r.data.no) === no) {
    try {
      const html = stepDetailHtml(r.data);
      S.loaded[k] = { html: html, at: new Date(), json: r.data };
      box.hidden = false; setCellDetail(no, html);
    } catch (e) { cellFail(no, { st: 'render', msg: (e && e.message) ? e.message : '' }); }
  } else {
    cellFail(no, r);
  }
  /* 第 8 格（回测/回放）：点开本格才拉 /api/replay/latest（GET 只读）；收起 / 命中快照不发请求 */
  if (no === REPLAY_STEP) await loadReplay(force);
  enforceNoBlank();
}
/* ── 第 7 步「参数总表」：默认折叠（后端只给汇总）；点「展开参数总表」才带 expand=1 再拉一次 ──
   纪律与 replay / as-is 同款：展开态**只取一次**（缓存进 S.loaded[k].p7），再点=收起（0 请求）；
   切策略 / 刷新会重建该格记录 ⇒ 展开态自动作废，回来仍是折叠态（懒加载纪律）。
   出口仍只有本文件 getJSON（固定 GET，只读，无写路径）；渲染全在 render.js（纯函数）。 ── */
async function expandStep7() {
  const sid = S.activeSid;
  const no = 7;
  if (sid === null) return;
  const k = String(sid) + ':' + no;
  const rec = S.loaded[k];
  if (!rec || !rec.json) return;                    /* 本格还没点开过：不越权发请求 */
  if (rec.p7Shown) { rec.p7Shown = false; reRenderStep7(no, { st: 'idle' }); return; }   /* 收起：0 请求 */
  if (rec.p7 && rec.p7.data) { rec.p7Shown = true; reRenderStep7(no, { st: 'ok', data: rec.p7.data }); return; }   /* 命中快照：0 请求 */
  reRenderStep7(no, { st: 'loading' });
  const r = await timed('step' + no + '-expand', getJSON(API.step + '?strategy_id=' + encodeURIComponent(String(sid)) + '&no=' + no + '&expand=1'));
  if (String(S.activeSid) !== String(sid)) return;   /* 中途切了策略：丢弃结果，禁张冠李戴 */
  if (r.st === 'ok' && r.data && typeof r.data === 'object' && num(r.data.no) === no) {
    const ed = (r.data.block && typeof r.data.block === 'object' && r.data.block.data && typeof r.data.block.data === 'object') ? r.data.block.data : null;
    if (ed === null || !Array.isArray(ed.rows)) { reRenderStep7(no, { st: 'fail', msg: zh('p.fold.badshape') }); enforceNoBlank(); return; }
    rec.p7 = { data: r.data, at: new Date() };
    rec.p7Shown = true;
    reRenderStep7(no, { st: 'ok', data: r.data });
  } else reRenderStep7(no, { st: 'fail', msg: failText(zh('p.fold.btn'), r) });
  enforceNoBlank();
}
/* 只重渲染第 7 格（不回服务端）：复用 render.js 的 stepDetailHtml，展开态由 opt.p7 传入 */
function reRenderStep7(no, o) {
  const k = String(S.activeSid) + ':' + no;
  const rec = S.loaded[k];
  if (!rec || !rec.json) return;
  const html = stepDetailHtml(rec.json, { p7: o });
  rec.html = html;
  setCellDetail(no, html);
}
/* ── 回放结果（第 8 格内）· 只在点开该格时拉一次；只读 GET ──
   走 data.js 唯一网络出口 getJSON（固定 GET，无写路径）；
   失败只在第 8 格内明说原因，不影响首屏与其它格子。 ── */
async function loadReplay(force) {
  const sid = S.activeSid;
  if (sid === null) { setReplayNote(zh('replay.nosid')); return; }
  const c = S.replay;
  if (!force && c && String(c.sid) === String(sid) && c.data) {   /* 命中前端快照：0 新增请求 */
    S.replayOpen = true; setReplayHtml(replayHtml(c.data)); return;
  }
  S.replayOpen = true;
  setReplayLoading(sid);
  const r = await timed('replay', getJSON(API.replay + '?strategy_id=' + encodeURIComponent(String(sid))));
  if (String(S.activeSid) !== String(sid)) return;                /* 中途切了策略：丢弃结果，禁张冠李戴 */
  if (r.st === 'ok' && r.data && typeof r.data === 'object') {
    const got = (r.data.strategy_id === undefined || r.data.strategy_id === null) ? null : String(r.data.strategy_id);
    if (got !== null && got !== String(sid)) { setReplayFail(escTxt(zhf('replay.mismatch', got, String(sid)))); return; }
    if (!(r.data.grid && typeof r.data.grid === 'object' && Array.isArray(r.data.grid.rows))) {
      setReplayFail(escTxt(zh('replay.badshape'))); return;
    }
    S.replay = { sid: String(sid), data: r.data, at: new Date() };
    setReplayHtml(replayHtml(r.data));
  } else setReplayFail(escTxt(zhf('replay.fail.tpl', failText(zh('replay.sec'), r))));
  enforceNoBlank();
}
function resetReplay() { S.replay = null; S.replayOpen = false; }
/* ── strategy card: folded at the top, fetched only when opened ── */
async function loadCard() {
  const sid = S.activeSid;
  if (sid === null) { cardUnavailable(null, FALLBACK.list, 'fail'); return; }
  const row = activeRow();
  if (row && row.has_card === false) { cardUnavailable(sid, '', 'nocard'); return; }
  cardUnavailable(sid, '', 'pending');
  const r = await getJSON(API.card + '?strategy_id=' + encodeURIComponent(String(sid)));
  if (String(S.activeSid) !== String(sid)) return;
  if (r.st === 'ok' && r.data && typeof r.data === 'object') {
    const expect = [String(sid)];
    if (row) { [row.card_strategy_id, row.alias, row.legacy_id].forEach(function (x) { if (x !== undefined && x !== null && String(x) !== '' && expect.indexOf(String(x)) < 0) expect.push(String(x)); }); }
    try { rStrategy(r.data, expect); } catch (e) { cardUnavailable(sid, (e && e.message) ? e.message : '', 'fail'); }
  } else {
    cardUnavailable(sid, failText('', r), 'fail');
  }
  enforceNoBlank();
}
/* ── 策略原貌（as-is）：只在点开入口时拉一次；收起/刷新/切策略都不发请求 ──
   出口仍只有 getJSON（固定 GET，只读）；失败只在面板内明说原因，不影响首屏。 ── */
function resetAsis() { S.asis = null; S.asisOpen = false; closeAsis(); resetReplay(); }
async function toggleAsis() {
  const sid = S.activeSid;
  if (S.asisOpen) { S.asisOpen = false; closeAsis(); return; }   /* 收起：不发请求，保留已拉快照 */
  S.asisOpen = true;
  if (sid === null) { asisNoSid(); return; }
  const c = S.asis;
  if (c && String(c.sid) === String(sid) && c.data) { mountAsis(c.data); return; }
  asisLoading(sid);
  const r = await timed('as-is', getJSON(API.asis + '?strategy_id=' + encodeURIComponent(String(sid))));
  if (String(S.activeSid) !== String(sid)) return;   /* 中途切了策略：丢弃结果，禁张冠李戴 */
  if (r.st === 'ok' && r.data && typeof r.data === 'object') {
    const got = (r.data.strategy_id === undefined || r.data.strategy_id === null) ? null : String(r.data.strategy_id);
    if (got !== null && got !== String(sid)) { asisMismatch(got, String(sid)); return; }
    if (!r.data.modules || typeof r.data.modules !== 'object') { asisBadShape(); return; }
    S.asis = { sid: String(sid), data: r.data, at: new Date() };
    mountAsis(r.data);
  } else asisFailText(failText(zh('asis.label'), r));
  enforceNoBlank();
}
/* ── 合约雷达（perp-radar）· 第三个 tab ────────────────────────────────────
   懒加载纪律（与 as-is / replay 同款）：只在点开本 tab 时发一次 GET；
   30s TTL 内再点不重取（与后端 30s/mtime 缓存对齐）；切走则丢弃结果，禁张冠李戴。
   网络出口仍只有本文件的 getJSON（固定 GET，只读，无写路径）；渲染全在 radar.js（纯函数）。 ── */
const RADAR_TTL_MS = 30000;
function radarPanel() { return document.getElementById('radarpanel'); }
/* 页头限定表述（未通过验收 ⇒ 不许自称通用）；数字来自接口 counts.flagged */
function setRadarQual(d) {
  const q = document.getElementById('radar-qual');
  if (q) q.textContent = radarQualText(d);
}
function setRadarHtml(html) { const p = radarPanel(); if (p) { p.hidden = false; p.innerHTML = html; } }
function setRadarLoading() { setRadarHtml(radarLoadingHtml()); }
function setRadarFail(txt) { setRadarHtml(radarFailHtml(txt)); }
/* 503 = 生产者本轮无产出（后端 RADAR_NO_DATA）⇒ 明说原因，不显示假数据 */
function radarWhy(r) {
  if (r && r.st === 'httperr' && r.code === 503) return zh('radar.fail.nodata');
  return zhf('radar.fail.tpl', failText(zh('radar.btn'), r));
}
async function openRadar(force) {
  const c = S.radar;
  if (!force && c && c.data && (Date.now() - c.at) < RADAR_TTL_MS) {
    S.timing.push({ label: 'perp-radar', ms: 0, st: 'ok', cache: true });
    setRadarHtml(radarHtml(c.data));
    setRadarQual(c.data);
    return;
  }
  setRadarLoading();
  const r = await timed('perp-radar', getJSON(API.radar));
  if (S.view !== 'radar') return;              /* 中途切走：丢弃结果（禁张冠李戴） */
  if (r.st === 'ok' && r.data && typeof r.data === 'object' && !Array.isArray(r.data)) {
    if (!Array.isArray(r.data.rows) || !r.data.criteria || typeof r.data.criteria !== 'object') {
      setRadarFail(zh('radar.badshape'));
      return;
    }
    S.radar = { data: r.data, at: Date.now() };
    let html;
    try { html = radarHtml(r.data); }
    catch (e) { setRadarFail(zhf('radar.fail.tpl', (e && e.message) ? e.message : '')); return; }
    setRadarHtml(html);
    setRadarQual(r.data);
  } else setRadarFail(radarWhy(r));
  enforceNoBlank();
}
/* 展开/收起单行明细（纯 DOM 显隐，不发请求）；
   明细内容二次懒渲染：首次展开该行时才生成（原先 35 行 × 9 张子表一次性入 DOM）*/
function hydrateRadarRow(det) {
  if (!det || !det.querySelector) return;
  const body = det.querySelector('[data-detbody]');
  if (!body || body.getAttribute('data-filled') === '1') return;
  body.innerHTML = radarRowDetailHtml(num(det.getAttribute('data-di')));
  body.setAttribute('data-filled', '1');
}
function toggleRadarRow(tog) {
  if (!tog || !tog.getAttribute) return;
  const k = tog.getAttribute('data-tog');
  if (k === null || k === '') return;
  const det = document.getElementById('rdet-' + k);
  if (!det) return;
  const open = (det.hidden === true);
  if (open) hydrateRadarRow(det);              /* 先填内容再展开，避免闪空 */
  det.hidden = !open;
  tog.setAttribute('aria-expanded', open ? 'true' : 'false');
  tog.textContent = open ? '-' : '+';
}
function radarRowToggleFrom(ev, root) {
  let t = ev && ev.target ? ev.target : null;
  while (t && t !== root) {
    if (t.getAttribute && t.getAttribute('data-tog') !== null) return t;
    if (t.tagName === 'TR' && t.classList && t.classList.contains('rsum') && t.querySelector) {
      return t.querySelector('[data-tog]');
    }
    t = t.parentNode;
  }
  return null;
}
/* 点/回车命中「展开参数总表」按钮（data-p7）时返回该节点；否则 null（让格头点击走老路） */
function p7TargetFrom(ev, root) {
  let t = ev && ev.target ? ev.target : null;
  while (t && t !== root) {
    if (t.getAttribute && t.getAttribute('data-p7') !== null) return t;
    t = t.parentNode;
  }
  return null;
}
/* ── boot ── */
(function boot() {
  fillStatic();
  const rb = document.getElementById('retrybtn');
  if (rb) rb.addEventListener('click', function () { refresh(true); });
  const tbs = document.getElementById('strat-tabs');
  if (tbs) tbs.addEventListener('click', function (ev) {
    const t = ev.target;
    const sid = (t && t.getAttribute) ? t.getAttribute('data-sid') : null;
    if (sid === null || sid === '') return;      /* read-only view switch: no write */
    selectStrategy(sid);
  });
  const steps = document.getElementById('steps');
  if (steps) steps.addEventListener('click', function (ev) {
    const p7 = p7TargetFrom(ev, steps);
    if (p7) { if (ev.preventDefault) ev.preventDefault(); expandStep7(); return; }
    let n = ev.target;
    while (n && n !== steps && !(n.classList && n.classList.contains('chd'))) n = n.parentNode;
    if (!n || n === steps) return;
    const no = num(n.getAttribute ? n.getAttribute('data-step') : null);
    if (no === null) return;
    toggleStep(no, false);
  });
  if (steps) steps.addEventListener('keydown', function (ev) {
    const k = ev && ev.key ? String(ev.key) : '';
    if (k !== 'Enter' && k !== ' ') return;
    const p7 = p7TargetFrom(ev, steps);
    if (p7) { ev.preventDefault(); expandStep7(); }
  });
  /* 顶部「14 步进度」视图（与「策略原貌」并列）：只切视图，不发请求 */
  const vb = document.getElementById('viewbtn-steps');
  if (vb) {
    const toSteps = function () { if (S.asisOpen) { S.asisOpen = false; closeAsis(); } setView('steps'); };
    vb.addEventListener('click', toSteps);
    vb.addEventListener('keydown', function (ev) {
      const k = ev && ev.key ? String(ev.key) : '';
      if (k === 'Enter' || k === ' ') { ev.preventDefault(); toSteps(); }
    });
  }
  const ab = document.getElementById('asisbtn');
  if (ab) {
    ab.addEventListener('click', function () { toggleAsis(); });
    ab.addEventListener('keydown', function (ev) {
      const k = ev && ev.key ? String(ev.key) : '';
      if (k === 'Enter' || k === ' ') { ev.preventDefault(); toggleAsis(); }
    });
  }
  /* 第三个视图「合约雷达」：切视图 ＋ 懒加载（只在点开时 GET，30s TTL 内不重取）*/
  const rdb = document.getElementById('radar-btn');
  if (rdb) {
    const toRadar = function () {
      if (S.asisOpen) { S.asisOpen = false; closeAsis(); }
      setView('radar');
      openRadar(false);
    };
    rdb.addEventListener('click', toRadar);
    rdb.addEventListener('keydown', function (ev) {
      const k = ev && ev.key ? String(ev.key) : '';
      if (k === 'Enter' || k === ' ') { ev.preventDefault(); toRadar(); }
    });
  }
  const rp = document.getElementById('radarpanel');
  if (rp) {
    rp.addEventListener('click', function (ev) {
      const tog = radarRowToggleFrom(ev, rp);
      if (tog) toggleRadarRow(tog);
    });
    rp.addEventListener('keydown', function (ev) {
      const k = ev && ev.key ? String(ev.key) : '';
      if (k !== 'Enter' && k !== ' ') return;
      const t = ev.target;
      if (t && t.getAttribute && t.getAttribute('data-tog') !== null) { ev.preventDefault(); toggleRadarRow(t); }
    });
  }
  const cf = document.getElementById('cardfold');
  if (cf) cf.addEventListener('toggle', function () { if (cf.open && !S.card) loadCard(); });
  refresh(false);
  /* 只读面板：无定时轮询（首屏不许有第二个数据源在跑） */
})();
export { API_BASE, API, getJSON, refresh, selectStrategy, toggleStep, loadCard, toggleAsis, loadReplay,
  openRadar, toggleRadarRow, expandStep7 };
