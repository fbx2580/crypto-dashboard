/* ── data.js · L1 data layer · page entry (<script type="module" src="js/data.js">) ──
   the only network exit point getJSON (GET/read-only) + polling, backoff, low-rate
   secondary apis, boot. Zero write control: fixed GET, no form, no submit, no POST.
   No chinese literal here: strings resolve from schema.js by key.
   ─────────────────────────────────────────────────────────────────────────────── */
import { TMO, MAX_RETRY, miss, num, failText, bjTime, FALLBACK, SCHEMA, zh, zhf } from './adapt.js';
import { costHtml, skeletonHtml, rBatch, rFunnel, rVerdict } from './render.js';
import { render, staleBlock, notImpl, rStrategy, statusHead, enforceNoBlank, fillStatic, renderTabs, cardUnavailable } from './components.js';
import { techTail } from './table.js';
import { S, MIN_POLL, HIDDEN_POLL } from './state.js';
/* ══ api base is configurable (S3 wiring rule, hard) ══
   default: same-origin reverse prefix window.QUANT_API_BASE || '/quant-next-api'
   (before nginx forwarding is live that prefix has no data => render fallback).
   debug: set window.QUANT_API_BASE='http://127.0.0.1:3012' in console to hit staging
   directly - documented as an override only; no fetch path may hardcode it as the only
   route. */
const API_BASE = (typeof window !== 'undefined' && window.QUANT_API_BASE) ? String(window.QUANT_API_BASE) : '/quant-next-api';
const API = { monitor: '/api/monitor', dq: '/api/data-quality', dc: '/api/datacenter' };
const NEWAPI = { list: API_BASE + '/api/strategy/list', card: API_BASE + '/api/strategy/card',
  batch: API_BASE + '/api/batch/progress', funnel: API_BASE + '/api/selection/funnel',
  verdict: API_BASE + '/api/verdict/index' };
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
/* ═══ polling (default 5s; ?poll= override; hidden tab 60s; backoff <=3 then pause) ═══ */
let seq = 0;
function setPoll(ms, note) {
  S.interval = Math.max(MIN_POLL, ms);
  const el = document.getElementById('pollnow');
  if (el) el.textContent = S.interval + 's' + (note ? ' (' + note + ')' : '');
  const sel = document.getElementById('pollsel');
  if (sel) sel.value = String(S.interval);
}
function setBanner(txt, cls) {
  const b = document.getElementById('gbanner'); if (!b) return;
  if (!txt) { b.className = 'banner'; b.innerHTML = ''; return; }
  b.className = 'banner on' + (cls === 'warn' ? ' warn' : ''); b.innerHTML = txt;
}
async function tick() {
  if (S.busy || S.paused) return;
  S.busy = true; seq++;
  const t0 = performance.now();
  let r;
  try {
    /* serialized fetch: local 3002 listen backlog=3, parallel calls starve each other */
    r = [await getJSON(API.monitor), await getJSON(API.dq), await getJSON(API.dc)];
  } catch (e) {
    const m = zh('fail.unknown');
    r = [{ st: 'neterr', msg: m }, { st: 'neterr', msg: m }, { st: 'neterr', msg: m }];
  }
  const mon = r[0], dq = r[1], dc = r[2];
  try {
    statusHead(mon, dq, dc);
    if (seq === 1 || seq % 6 === 1) await secondary(mon);
  } finally {
    const ms = Math.round(performance.now() - t0);
    const clk = document.getElementById('clock');
    if (clk) clk.textContent = bjTime(Date.now()) + ' · ' + ms + 'ms';
    const dt = document.getElementById('datatime');
    if (dt) dt.textContent = bjTime(Date.now());
    const ft = document.getElementById('foot');
    if (ft) ft.textContent = zhf('foot', bjTime(Date.now()));
    S.busy = false;
    enforceNoBlank();
    const allFail = (mon.st !== 'ok' && dq.st !== 'ok' && dc.st !== 'ok');
    if (allFail) {
      S.fail++;
      if (S.fail > MAX_RETRY) {
        S.paused = true;
        setBanner(zhf('banner.paused', S.fail));
      } else {
        setBanner(zhf('banner.allfail', S.fail, MAX_RETRY, failText('', mon)));
      }
    } else { S.fail = 0; setBanner(''); }
    schedule();
  }
}
/* ── P2B2 · strategy tabs + per-strategy card ──────────────────────────
   the list (C-01) resolves the strategy set; each tab reads ONLY its own card.
   has_card===false => no card request at all; a failed/foreign card degrades only
   the card blocks of that tab. No shared card, no substitution, no white page. ── */
function stratRows() { return Array.isArray(S.strategies) ? S.strategies : []; }
function activeRow() {
  const rows = stratRows();
  for (let i = 0; i < rows.length; i++) { if (String(rows[i].strategy_id) === String(S.activeSid)) return rows[i]; }
  return null;
}
function clearCardSnap() {
  /* no cross-strategy leftovers: after a tab switch a snapshot of the previous
     strategy's card must never be what the screen shows */
  delete S.snap['strategy-panel']; delete S.snap['cost-breakdown']; delete S.snap['blk-rules'];
}
async function loadCard(sid, row) {
  if (sid === null || sid === undefined) { clearCardSnap(); cardUnavailable(null, FALLBACK.list, 'fail'); enforceNoBlank(); return; }
  const s = String(sid);
  if (row && row.has_card === false) {       /* the strategy declares no card: never request it */
    clearCardSnap(); cardUnavailable(s, '', 'nocard'); enforceNoBlank(); return;
  }
  const r = await getJSON(NEWAPI.card + '?strategy_id=' + encodeURIComponent(s));
  if (S.activeSid === null || String(S.activeSid) !== s) return;   /* tab switched mid-flight */
  if (r.st === 'ok' && r.data && r.data.data && typeof r.data.data === 'object') {
    try { rStrategy(r.data, s); S.snap['strategy'] = { html: '', at: new Date() }; }
    catch (e) { clearCardSnap(); cardUnavailable(s, (e && e.message) ? e.message : '', 'fail'); }
  } else {
    clearCardSnap();
    cardUnavailable(s, failText('', r), 'fail');
  }
  enforceNoBlank();
}
function selectStrategy(sid) {               /* tab click: read-only view switch + GET only */
  const s = String(sid);
  if (S.activeSid !== null && String(S.activeSid) === s) return;
  S.activeSid = s;
  clearCardSnap();
  renderTabs(stratRows(), S.activeSid);
  cardUnavailable(s, '', 'pending');
  enforceNoBlank();
  loadCard(s, activeRow());
}
async function secondary(mon) {
  /* C-01 read the list first: it resolves both the strategy set and the ids */
  const LS = await getJSON(NEWAPI.list);
  const all = (LS.st === 'ok' && LS.data && Array.isArray(LS.data.data)) ? LS.data.data : [];
  /* v3 §6: one tab per enabled=true strategy; __legacy__ is never shown */
  const rows = all.filter(function (r) {
    return r && r.strategy_id !== undefined && r.strategy_id !== null
      && r.enabled === true && String(r.strategy_id) !== '__legacy__';
  });
  S.strategies = rows;
  const keep = rows.some(function (r) { return S.activeSid !== null && String(r.strategy_id) === String(S.activeSid); });
  if (!keep) { S.activeSid = rows.length ? String(rows[0].strategy_id) : null; clearCardSnap(); }
  renderTabs(rows, S.activeSid);
  const res = [await getJSON(NEWAPI.batch), await getJSON(NEWAPI.funnel),
    await getJSON(NEWAPI.verdict)];
  const B = res[0], FN = res[1], VD = res[2];
  if (B.st === 'ok') render('batch', SCHEMA.blocks['blk-batch'].name_zh, 'batch', function () { return rBatch(B.data); });
  else notImpl('batch', SCHEMA.blocks['blk-batch'].name_zh, 'batch', FALLBACK.batch + ' · ' + failText('', B));
  if (FN.st === 'ok') render('funnel', SCHEMA.blocks['blk-funnel'].name_zh, 'funnel', function () { return rFunnel(FN.data); });
  else notImpl('funnel', SCHEMA.blocks['blk-funnel'].name_zh, 'funnel', FALLBACK.funnel + ' · ' + failText('', FN));
  if (VD.st === 'ok') render('verdict', SCHEMA.blocks['blk-verdict'].name_zh, 'verdict', function () { return rVerdict(VD.data); });
  else notImpl('verdict', SCHEMA.blocks['blk-verdict'].name_zh, 'verdict', FALLBACK.verdict + ' · ' + failText('', VD));
  /* card: strictly the active tab's own strategy */
  if (S.activeSid === null) {
    cardUnavailable(null, (LS.st !== 'ok') ? failText('', LS) : FALLBACK.list, 'fail');
  } else {
    await loadCard(S.activeSid, activeRow());
  }
  const fpEl = document.getElementById('fp');
  const pf = (mon && mon.st === 'ok' && mon.data && mon.data.param_fingerprint_sha256) ? String(mon.data.param_fingerprint_sha256).slice(0, 8) : null;
  if (fpEl) fpEl.textContent = (pf === null ? miss('param_fingerprint_sha256 C-03') : pf);
  enforceNoBlank();
}
function schedule() {
  clearTimeout(S.timer);
  if (S.paused) return;
  S.timer = setTimeout(function () { tick(); }, S.interval * 1000);
}
/* ── boot ── */
(function boot() {
  fillStatic();
  let p = null;
  try { p = new URLSearchParams(location.search).get('poll'); } catch (e) { p = null; }
  const pn = num(p);
  setPoll(pn === null ? MIN_POLL : pn, null);
  const sel = document.getElementById('pollsel');
  if (sel) sel.addEventListener('change', function () { setPoll(num(sel.value) === null ? MIN_POLL : num(sel.value), null); });
  const rb = document.getElementById('retrybtn');
  if (rb) rb.addEventListener('click', function () { S.paused = false; S.fail = 0; setBanner(''); tick(); });
  const tbs = document.getElementById('strat-tabs');
  if (tbs) tbs.addEventListener('click', function (ev) {
    const t = ev.target;
    const sid = (t && t.getAttribute) ? t.getAttribute('data-sid') : null;
    if (sid === null || sid === '') return;      /* read-only view switch: no request but the card GET */
    selectStrategy(sid);
  });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { setPoll(HIDDEN_POLL, 'hidden'); }
    else { setPoll(MIN_POLL, 'visible'); tick(); }
  });
  tick();
})();
export { API_BASE, API, NEWAPI, getJSON, setPoll, setBanner, tick, secondary, schedule, selectStrategy, loadCard };
