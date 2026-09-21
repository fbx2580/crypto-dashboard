/* ── components.js · L4 component layer ─────────────────────────────────
   DOM mount + per-block fault isolation (a failing block only breaks itself),
   blank guard, strategy list strip, strategy card component.
   P2 (2026-09-21): mounts ① the one-line current-step banner ② the 14-step grid.
   Detail is fetched only when a cell is opened (lazy) and a cell failure stays
   inside that cell — the rest of the grid is untouched.
   No chinese literal: strings resolve from schema.js by key.
   ─────────────────────────────────────────────────────────────────────── */
import { DASH, esc, num, bjTime, failText, fpLine, mismatch, FALLBACK, SCHEMA, zh, zhf } from './adapt.js';
import { toplineHtml, stepsHtml, stepsEmptyHtml, stepDetailHtml, cardListLine,
  costHtml, fieldsHtml, fieldsTech, rCardHead, rRules, rulesTech, supplementHtml, skeletonHtml, sha8 } from './render.js';
import { techTail } from './table.js';
import { S } from './state.js';
/* per-block render: independent try/catch; failure keeps the previous snapshot */
function render(id, label, contentEl, fn, when) {
  const box = document.getElementById(contentEl);
  if (!box) return;
  try { S.snap[id] = { html: fn(), at: when === undefined ? new Date() : when }; box.innerHTML = S.snap[id].html; }
  catch (e) {
    const t = S.snap[id] ? bjTime(S.snap[id].at) : DASH;
    box.innerHTML = '<div class="fail" data-fallback="' + esc(zh('fb.fail.render')) + '">' + esc(zhf('fail.block', label, esc((e && e.message) ? e.message : '')))
      + (S.snap[id] ? '<br><span class="blk-stale">' + esc(zhf('fail.snap.prev', t)) + '</span>' : '') + '</div>';
  }
}
/* blank guard: machine check of "blank count = 0" */
function enforceNoBlank() {
  (S.blocks || []).forEach(function (id) {
    const el = document.getElementById(id); if (!el) return;
    const txt = String(el.textContent === undefined || el.textContent === null ? '' : el.textContent).replace(/\s/g, '');
    if (txt === '') { el.innerHTML = '<div class="na" data-fallback="' + esc(zh('fb.blank')) + '">' + esc(zh('na.blank')) + '</div>'; return; }
    const nodes = el.querySelectorAll ? el.querySelectorAll('[data-fallback]') : [];
    Array.prototype.forEach.call(nodes, function (nd) {
      const t = String(nd.textContent === undefined || nd.textContent === null ? '' : nd.textContent).replace(/\s/g, '');
      if (t === '') nd.textContent = zh('na.fallback') + ': ' + String(nd.getAttribute ? nd.getAttribute('data-fallback') : '');
    });
  });
}
/* ── ① 顶部一行：策略X · 当前第 N 步（名称）· 卡在：<blocked_by> ── */
function mountTopline(sum, reasonTxt) {
  const box = document.getElementById('topline'); if (!box) return;
  try {
    box.innerHTML = (sum === null || sum === undefined)
      ? '<div class="na" data-fallback="' + esc(zh('fb.blank')) + '">' + esc(zhf('step.none', reasonTxt === undefined ? zh('step.grid.noreason') : reasonTxt)) + '</div>'
      : toplineHtml(sum);
  } catch (e) {
    box.innerHTML = '<div class="fail" data-fallback="' + esc(zh('fb.fail.render')) + '">' + esc(zhf('fail.block', zh('sect.steps'), (e && e.message) ? e.message : '')) + '</div>';
  }
}
/* ── ② 14 个格子 ── */
function clearCells() {
  S.loaded = {};
  const box = document.getElementById('steps'); if (box) box.innerHTML = '';
}
function mountSteps(sum, reasonTxt) {
  const box = document.getElementById('steps'); if (!box) return;
  try {
    box.setAttribute('data-count', String((sum && Array.isArray(sum.steps)) ? sum.steps.length : 0));
    box.innerHTML = (sum === null || sum === undefined)
      ? stepsEmptyHtml(reasonTxt === undefined ? zh('step.grid.noreason') : reasonTxt)
      : stepsHtml(sum);
  } catch (e) {
    box.innerHTML = '<div class="fail" data-fallback="' + esc(zh('fb.fail.render')) + '">' + esc(zhf('fail.block', zh('sect.steps'), (e && e.message) ? e.message : '')) + '</div>';
  }
}
function cellBox(no) { return document.getElementById('step-' + no); }
function setCellLoading(no) {
  const b = cellBox(no); if (!b) return;
  b.hidden = false;
  b.innerHTML = '<div class="meta" data-loading="1">' + esc(zh('step.loading')) + '</div>';
}
function setCellDetail(no, html) {
  const b = cellBox(no); if (!b) return;
  b.hidden = false; b.innerHTML = html;
}
/* a failing cell states its own cause and leaves every other cell alone */
function cellFail(no, r) {
  const b = cellBox(no); if (!b) return;
  b.hidden = false;
  b.innerHTML = '<div class="fail" data-fallback="' + esc(zh('fb.fail.fetch')) + '">'
    + esc(zhf('step.load.fail', no, failText('', r))) + '</div>';
}
/* ── 策略清单（顶部；来自策略清单接口，不拉卡） ── */
function renderTabs(rows, activeSid) {
  const box = document.getElementById('strat-tabs');
  const head = document.getElementById('cardhead');
  const rs = Array.isArray(rows) ? rows : [];
  if (!box) return;
  if (!rs.length) {
    box.innerHTML = '<div class="na" data-fallback="' + esc(zh('fb.list')) + '">' + esc(FALLBACK.list) + '</div>';
    if (head) head.textContent = FALLBACK.list;
    return;
  }
  let active = null;
  for (let i = 0; i < rs.length; i++) {
    if (activeSid !== null && activeSid !== undefined && String(rs[i].strategy_id) === String(activeSid)) active = rs[i];
  }
  let h = '<span class="nv">' + esc(zhf('strat.list.count', rs.length)) + '</span>';
  h += rs.map(function (r) {
    const sid = String(r.strategy_id);
    const on = (active !== null && sid === String(activeSid));
    const dn = r.display_name;
    const label = (dn === undefined || dn === null || String(dn) === '') ? sid : String(dn);
    return '<span class="tb' + (on ? ' on' : '') + '" data-sid="' + esc(sid) + '" data-active="'
      + esc(on ? 'true' : 'false') + '" title="' + esc(sid) + '">' + esc(label) + '</span>';
  }).join('');
  box.innerHTML = h;
  if (head) head.innerHTML = (active === null) ? '' : cardListLine(active);
}
/* ── strategy card · 默认折叠，点开才拉 ──
      honest fallbacks: no card declared / still loading / fetch failed / the
      returned card belongs to another strategy. Only the card degrades. ── */
function cardUnavailable(sid, reason, mode) {
  const head = document.getElementById('cardhead'), body = document.getElementById('stratbody'),
    rules = document.getElementById('rulesbody');
  const why = (reason === undefined || reason === null) ? '' : String(reason);
  let line, note;
  if (mode === 'nocard') { line = zh('fb.card.nocard'); note = zh('msg.card.nocard.note'); }
  else if (mode === 'mismatch') { line = zhf('msg.card.mismatch', why, sid === null ? DASH : String(sid)); note = zh('msg.skeleton.note'); }
  else if (mode === 'pending') { line = zhf('msg.card.pending', sid === null ? DASH : String(sid)); note = zh('msg.skeleton.note'); }
  else { line = FALLBACK.card + ' · ' + why; note = zh('msg.skeleton.note'); }
  const txt = line + ' · ' + zhf('msg.card.sid', sid === null ? DASH : String(sid));
  if (head) head.innerHTML = '<span class="meta">' + esc(txt) + '</span>';
  if (rules) rules.innerHTML = '<div class="na" data-fallback="' + esc(zh('fb.rules')) + '">' + esc(txt)
    + (mode === 'fail' ? '' : ' · ' + esc(note)) + '</div>';
  if (body) body.innerHTML = '<div class="na" data-fallback="' + esc(zh('fb.skeleton')) + '">' + esc(txt) + '<br>' + esc(note) + '</div>';
  S.card = null;
}
function rStrategy(j, expectedSid) {
  const d = (j && typeof j.data === 'object' && j.data) ? j.data : null;
  /* a card is only shown for the strategy it was requested for; the strategy list may
     declare the card under its own id/alias, so those are accepted ids too. */
  const ok = Array.isArray(expectedSid) ? expectedSid.filter(function (x) { return x !== undefined && x !== null && String(x) !== ''; }).map(String)
    : ((expectedSid === undefined || expectedSid === null) ? [] : [String(expectedSid)]);
  if (d !== null && ok.length) {
    const got = (d.strategy_id === undefined || d.strategy_id === null) ? null : String(d.strategy_id);
    if (got !== null && ok.indexOf(got) < 0) { cardUnavailable(ok[0], got, 'mismatch'); return; }
  }
  const head = document.getElementById('cardhead'), body = document.getElementById('stratbody'),
    rules = document.getElementById('rulesbody');
  if (d === null) {
    cardUnavailable(expectedSid, (j && j.reason) ? String(j.reason) : '', 'fail');
    return;
  }
  if (head) head.innerHTML = rCardHead(d, j);
  if (body) body.innerHTML = fieldsHtml(d) + supplementHtml(d) + techTail('strategy-panel', fieldsTech(d), null);
  if (rules) rules.innerHTML = rRules(d) + techTail('blk-rules', rulesTech(d), null);
  S.card = { data: d, sid: (d.strategy_id === undefined || d.strategy_id === null) ? null : String(d.strategy_id), at: new Date() };
}
/* static head/section labels (page holds no copy) */
function fillStatic() {
  const t = document.getElementById('hstatus'); if (t) t.textContent = SCHEMA.page.title;
  const hs = document.getElementById('hstate'); if (hs) hs.textContent = zh('top.readonly');
  const rt = document.getElementById('retrybtn'); if (rt) rt.textContent = zh('top.refresh');
  const ro = document.getElementById('roline'); if (ro) ro.textContent = zh('top.only');
  const dtg = document.getElementById('dttag'); if (dtg) dtg.textContent = zh('top.datatime');
  const ss = document.getElementById('sec-stratlist'); if (ss) ss.textContent = zh('sect.stratlist');
  const st = document.getElementById('sec-steps'); if (st) st.textContent = zh('sect.steps');
  const sp = document.getElementById('h-strategy-panel'); if (sp) sp.textContent = SCHEMA.blocks['strategy-panel'].name_zh;
  const cf = document.getElementById('cardfoldsum'); if (cf) cf.textContent = zh('fold.card');
  document.title = zh('page.title');
}
export { render, enforceNoBlank, mountTopline, mountSteps, clearCells, setCellLoading, setCellDetail,
  cellFail, renderTabs, cardUnavailable, rStrategy, fillStatic };
