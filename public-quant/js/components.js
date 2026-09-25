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
  costHtml, fieldsHtml, fieldsTech, rCardHead, rRules, rulesTech, supplementHtml, skeletonHtml, sha8,
  asisHtml } from './render.js';
import { techTail } from './table.js';
import { S, REPLAY_STEP } from './state.js';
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
/* ── 第 8 格内的回放结果容器（点开该格才建、才拉 · 只读 GET）─────────────
   容器挂在格子明细之首：第 8 格要看的是「回放判词 + 净额表」。
   本层只做 DOM；数据取数在 data.js（唯一出口 getJSON），HTML 由 render.js 给。 ── */
function replayBox() {
  const cell = document.getElementById('step-' + REPLAY_STEP);
  if (!cell) return null;
  let box = document.getElementById('replaybox');
  if (!box) {
    box = document.createElement('div');
    box.id = 'replaybox';
    box.setAttribute('data-block', 'replay');
    cell.insertBefore(box, cell.firstChild);
  }
  return box;
}
function setReplayLoading(sid) {
  const b = replayBox(); if (!b) return;
  b.innerHTML = '<div class="meta" data-loading="1">' + esc(zhf('replay.loading', sid === null ? DASH : String(sid))) + '</div>';
}
function setReplayHtml(html) { const b = replayBox(); if (!b) return; b.innerHTML = html; }
function setReplayNote(txt) {
  const b = replayBox(); if (!b) return;
  b.innerHTML = '<div class="na">' + esc(txt === undefined || txt === null ? '' : String(txt)) + '</div>';
}
function setReplayFail(html) {
  const b = replayBox(); if (!b) return;
  b.innerHTML = '<div class="fail" data-fallback="' + esc(zh('fb.fail.fetch')) + '">'
    + (html === undefined || html === null ? '' : String(html))
    + '<br><span class="meta">' + esc(zh('replay.fail.retry')) + '</span></div>';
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
/* ── 策略原貌（as-is）· 入口 ＋ 视图挂载 ──
   入口按钮与面板都在布局里（index.html），本层只管写文案/内容并保持「不空白」：
   折叠态面板清空；点开态必先写「取数中」，成功写接口原貌，失败写原因（不留空块）。
   全中文文案走 schema.js 字典；接口值（规则/模块标题/来源）逐字渲染，不翻译。 ── */
function asisPanel() { return document.getElementById('asispanel'); }
function setAsisEntry(open) {
  const b = document.getElementById('asisbtn'); if (!b) return;
  b.textContent = open ? zh('asis.btn.hide') : zh('asis.btn');
  b.setAttribute('aria-expanded', open ? 'true' : 'false');
  b.setAttribute('data-open', open ? 'true' : 'false');
  setView(open ? 'asis' : 'steps');   /* 入口＝视图切换：展开进「策略原貌」视图，收起回「14 步进度」 */
}
/* ── 顶部并列视图（14 步进度 / 策略原貌）──────────────────────────────
   只切 DOM 显隐与选中态，**不发任何请求**：策略原貌仍只在点入口时拉一次。 ── */
function setView(v) {
  const on = (v === 'asis') ? 'asis' : ((v === 'radar') ? 'radar' : 'steps');
  S.view = on;
  const vs = document.getElementById('view-steps'), va = document.getElementById('view-asis'), vr = document.getElementById('view-radar');
  if (vs) vs.hidden = (on !== 'steps');
  if (va) va.hidden = (on !== 'asis');
  if (vr) vr.hidden = (on !== 'radar');
  const bs = document.getElementById('viewbtn-steps'), ba = document.getElementById('asisbtn'), br = document.getElementById('radar-btn');
  if (bs) { bs.className = 'tb' + (on === 'steps' ? ' on' : ''); bs.setAttribute('aria-selected', on === 'steps' ? 'true' : 'false'); }
  if (ba) { ba.className = 'tb' + (on === 'asis' ? ' on' : ''); ba.setAttribute('aria-selected', on === 'asis' ? 'true' : 'false'); }
  if (br) { br.className = 'tb' + (on === 'radar' ? ' on' : ''); br.setAttribute('aria-selected', on === 'radar' ? 'true' : 'false'); }
  return on;
}
function closeAsis() {
  const p = asisPanel(); if (p) { p.hidden = true; p.innerHTML = ''; }
  setAsisEntry(false);
}
function mountAsis(d) {
  const p = asisPanel(); if (!p) return;
  p.hidden = false; p.innerHTML = asisHtml(d);
  setAsisEntry(true);
}
function asisLoading(sid) {
  const p = asisPanel(); if (!p) return;
  p.hidden = false;
  p.innerHTML = '<div class="meta" data-loading="1">' + esc(zhf('asis.loading', sid === null ? DASH : String(sid))) + '</div>';
  setAsisEntry(true);
}
function asisNotice(html) {
  const p = asisPanel(); if (!p) return;
  p.hidden = false; p.innerHTML = html; setAsisEntry(true);
}
/* 失败/结构不符一律明说原因，并留下只读重试路径（再点一次入口＝再发一次 GET） */
function asisFailText(txt) {
  asisNotice('<div class="fail" data-fallback="' + esc(zh('fb.fail.fetch')) + '">'
    + esc(zhf('asis.fail.tpl', txt)) + '<br><span class="meta">' + esc(zhf('asis.fail.retry', zh('asis.btn'))) + '</span></div>');
}
function asisBadShape() { asisNotice('<div class="fail" data-fallback="' + esc(zh('fb.fail.render')) + '">' + esc(zh('asis.badshape')) + '</div>'); }
function asisMismatch(got, want) { asisNotice('<div class="fail" data-fallback="' + esc(zh('fb.fail.render')) + '">' + esc(zhf('asis.mismatch', got, want)) + '</div>'); }
function asisNoSid() { asisNotice('<div class="na" data-fallback="' + esc(zh('fb.list')) + '">' + esc(zh('asis.nosid')) + '</div>'); }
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
  const vt = document.getElementById('viewtabs'); if (vt) vt.setAttribute('aria-label', zh('view.switch.aria'));
  const v1 = document.getElementById('viewbtn-steps'); if (v1) v1.textContent = zh('view.steps');
  const vh = document.getElementById('viewhint'); if (vh) vh.textContent = zh('view.hint');
  const sa = document.getElementById('sec-asis'); if (sa) sa.textContent = zh('asis.label');
  /* 第三个视图「合约雷达」的静态文案（只写文字，不发请求；数据由 data.js 懒加载）*/
  const rb2 = document.getElementById('radar-btn'); if (rb2) rb2.textContent = zh('radar.btn');
  const sr2 = document.getElementById('sec-radar'); if (sr2) sr2.textContent = zh('radar.sect');
  const ri2 = document.getElementById('radar-idle'); if (ri2) ri2.textContent = zh('radar.idle');
  /* 页头限定表述：本模块未通过验收 ⇒ 不许自称通用（数字由 data.js 拿到接口后回填）*/
  const rq2 = document.getElementById('radar-qual'); if (rq2) rq2.textContent = zh('radar.qual');
  setAsisEntry(false);
  document.title = zh('page.title');
}
export { render, enforceNoBlank, mountTopline, mountSteps, clearCells, setCellLoading, setCellDetail,
  cellFail, renderTabs, cardUnavailable, rStrategy, fillStatic,
  setReplayLoading, setReplayHtml, setReplayNote, setReplayFail,
  setAsisEntry, setView, closeAsis, mountAsis, asisLoading, asisFailText, asisBadShape, asisMismatch, asisNoSid };
