/* ── data.js · L1 data layer · page entry (<script type="module" src="js/data.js">) ──
   the only network exit point getJSON (GET/read-only) + polling, backoff, low-rate
   secondary apis, boot. Zero write control: fixed GET, no form, no submit, no POST.
   No chinese literal here: strings resolve from schema.js by key.
   ─────────────────────────────────────────────────────────────────────────────── */
import { TMO, MAX_RETRY, miss, num, failText, bjTime, FALLBACK, SCHEMA, zh, zhf } from './adapt.js';
import { costHtml, skeletonHtml, rBatch, rFunnel, rVerdict } from './render.js';
import { render, staleBlock, notImpl, rStrategy, statusHead, enforceNoBlank, fillStatic } from './components.js';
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
async function secondary(mon) {
  /* C-01 read the list first to resolve strategy_id (never hardcode the id in the page) */
  const LS = await getJSON(NEWAPI.list);
  const rows = (LS.st === 'ok' && LS.data && Array.isArray(LS.data.data)) ? LS.data.data : [];
  let sid = null;
  if (rows.length && rows[0] && rows[0].strategy_id !== undefined && rows[0].strategy_id !== null) sid = String(rows[0].strategy_id);
  const cardUrl = NEWAPI.card + (sid === null ? '' : '?strategy_id=' + encodeURIComponent(sid));
  const res = [await getJSON(NEWAPI.batch), await getJSON(NEWAPI.funnel),
    await getJSON(NEWAPI.verdict), await getJSON(cardUrl)];
  const B = res[0], FN = res[1], VD = res[2], CD = res[3];
  if (B.st === 'ok') render('batch', SCHEMA.blocks['blk-batch'].name_zh, 'batch', function () { return rBatch(B.data); });
  else notImpl('batch', SCHEMA.blocks['blk-batch'].name_zh, 'batch', FALLBACK.batch + ' · ' + failText('', B));
  if (FN.st === 'ok') render('funnel', SCHEMA.blocks['blk-funnel'].name_zh, 'funnel', function () { return rFunnel(FN.data); });
  else notImpl('funnel', SCHEMA.blocks['blk-funnel'].name_zh, 'funnel', FALLBACK.funnel + ' · ' + failText('', FN));
  if (VD.st === 'ok') render('verdict', SCHEMA.blocks['blk-verdict'].name_zh, 'verdict', function () { return rVerdict(VD.data); });
  else notImpl('verdict', SCHEMA.blocks['blk-verdict'].name_zh, 'verdict', FALLBACK.verdict + ' · ' + failText('', VD));
  if (CD.st === 'ok') { rStrategy(CD.data); S.snap['strategy'] = { html: '', at: new Date() }; }
  else {
    const head = document.getElementById('cardhead'), body = document.getElementById('stratbody'), cbody = document.getElementById('costbody'), rules = document.getElementById('rulesbody');
    const why = failText('', CD);
    if (head) head.textContent = FALLBACK.card + ' · ' + why;
    if (cbody) cbody.innerHTML = '<div class="na" data-fallback="' + zh('fb.cost') + '">' + FALLBACK.card + ' · ' + why
      + ' ' + zhf('msg.cost.rows.kept', '—') + '</div>' + costHtml({ reason: why });
    if (body) body.innerHTML = '<div class="na" data-fallback="' + zh('fb.skeleton') + '">' + FALLBACK.card + ' · ' + why + '<br>' + zh('msg.skeleton.note') + '</div>' + skeletonHtml();
    if (rules) rules.innerHTML = '<div class="na" data-fallback="' + zh('fb.rules') + '">' + zh('fb.rules') + ' · ' + why + '</div>';
  }
  if (rows.length === 0) {
    const why = (LS.st !== 'ok') ? failText('', LS) : FALLBACK.list;
    const h0 = document.getElementById('cardhead');
    if (h0) h0.textContent = FALLBACK.card + ' · ' + why;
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
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { setPoll(HIDDEN_POLL, 'hidden'); }
    else { setPoll(MIN_POLL, 'visible'); tick(); }
  });
  tick();
})();
export { API_BASE, API, NEWAPI, getJSON, setPoll, setBanner, tick, secondary, schedule };
