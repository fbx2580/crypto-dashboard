/* ── components.js · L4 component layer ─────────────────────────────────
   DOM mount + per-block fault isolation (a failing block only breaks itself, keeps
   previous snapshot), blank guard, strategy card component, status bar component.
   No chinese literal: strings resolve from schema.js by key.
   ─────────────────────────────────────────────────────────────────────── */
import { DASH, esc, num, bjTime, humanAge, srcLimits, failText, fpLine, mismatch, fcv, FALLBACK, SCHEMA, zh, zhf } from './adapt.js';
import { costHtml, skeletonHtml, fieldsHtml, fieldsTech, rCardHead, rRules, rulesTech, supplementHtml } from './render.js';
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
function snapOk(id, html, when) { S.snap[id] = { html: html, at: when === undefined ? new Date() : when }; }
/* fetch failure: keep previous snapshot + banner, never clear to a white page */
function staleBlock(id, label, contentEl, r) {
  const box = document.getElementById(contentEl);
  if (!box) return;
  const t = S.snap[id] ? bjTime(S.snap[id].at) : DASH;
  if (S.snap[id]) {
    box.innerHTML = '<div class="fail" data-fallback="' + esc(zh('fb.fail.fetch')) + '" style="margin-bottom:6px">' + esc(failText(label, r))
      + '<br><span class="blk-stale">' + esc(zhf('fail.snap', t)) + ' ' + esc(zh('fail.stale.tag')) + '</span></div>' + S.snap[id].html;
  } else {
    box.innerHTML = '<div class="fail" data-fallback="' + esc(zh('fb.fail.render')) + '">' + esc(failText(label, r)) + '<br>' + esc(zh('fail.nosnap')) + '</div>';
  }
}
function notImpl(id, label, contentEl, txt) {
  const box = document.getElementById(contentEl); if (!box) return;
  box.innerHTML = '<div class="na" data-fallback="' + esc(zh('fb.notimpl')) + '">' + esc(txt) + '</div>';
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
/* ── P2B2 · strategy tabs ──────────────────────────────────────────────
   one tab per enabled strategy (__legacy__ never shown). Tab title is the DATA
   value display_name (falls back to strategy_id) - nothing hardcoded here.
   The strip is pure read-only navigation: clicking only decides which strategy's
   own card is displayed; it issues no write request. ── */
function renderTabs(rows, activeSid) {
  const box = document.getElementById('strat-tabs');
  if (!box) return;
  const rs = Array.isArray(rows) ? rows : [];
  if (!rs.length) {
    box.innerHTML = '<div class="na" data-fallback="' + esc(zh('fb.list')) + '">' + esc(FALLBACK.list) + '</div>';
    return;
  }
  let h = '<span class="nv">' + esc(zhf('strat.tab.count', rs.length)) + '</span>';
  h += rs.map(function (r) {
    const sid = String(r.strategy_id);
    const on = (activeSid !== null && activeSid !== undefined && sid === String(activeSid));
    const dn = r.display_name;
    const label = (dn === undefined || dn === null || String(dn) === '') ? sid : String(dn);
    return '<span class="tb' + (on ? ' on' : '') + '" data-sid="' + esc(sid) + '" data-active="'
      + esc(on ? 'true' : 'false') + '" title="' + esc(sid) + '">' + esc(label) + '</span>';
  }).join('');
  box.innerHTML = h;
}
/* ── P2B2 · honest card fallback: the card blocks of THIS tab cannot be shown
      (no card declared / still loading / fetch failed / returned card is another
      strategy's). Only the card contract blocks degrade; every other block keeps
      rendering. Never blank, never a fabricated value, never another strategy's card. ── */
function cardUnavailable(sid, reason, mode) {
  const head = document.getElementById('cardhead'), body = document.getElementById('stratbody'),
    cbody = document.getElementById('costbody'), rules = document.getElementById('rulesbody'),
    bar = document.getElementById('driftbar'), card = document.getElementById('strategy-panel');
  const why = (reason === undefined || reason === null) ? '' : String(reason);
  let line, note;
  if (mode === 'nocard') { line = zh('fb.card.nocard'); note = zh('msg.card.nocard.note'); }
  else if (mode === 'mismatch') { line = zhf('msg.card.mismatch', why, sid === null ? DASH : String(sid)); note = zh('msg.skeleton.note'); }
  else if (mode === 'pending') { line = zhf('msg.card.pending', sid === null ? DASH : String(sid)); note = zh('msg.skeleton.note'); }
  else { line = FALLBACK.card + ' · ' + why; note = zh('msg.skeleton.note'); }
  const txt = line + ' · ' + zhf('msg.card.sid', sid === null ? DASH : String(sid));
  if (card) card.classList.toggle('gray', mode !== 'pending');
  if (bar) { bar.className = 'banner'; bar.innerHTML = ''; }
  if (head) head.textContent = txt;
  if (cbody) cbody.innerHTML = '<div class="na" data-fallback="' + esc(zh('fb.cost')) + '">' + esc(txt)
    + (mode === 'fail' ? ' ' + esc(zhf('msg.cost.rows.kept', DASH)) : '')
    + '</div>' + costHtml(mode === 'pending' ? null : { reason: (mode === 'nocard' ? zh('fb.card.nocard') : why) });
  if (rules) rules.innerHTML = '<div class="na" data-fallback="' + esc(zh('fb.rules')) + '">' + esc(txt)
    + (mode === 'fail' ? '' : ' · ' + esc(note)) + '</div>';
  if (body) body.innerHTML = '<div class="na" data-fallback="' + esc(zh('fb.skeleton')) + '">' + esc(txt) + '<br>' + esc(note) + '</div>' + skeletonHtml();
}
function rStrategy(j, expectedSid) {
  const d = (j && typeof j.data === 'object' && j.data) ? j.data : null;
  /* P2B2 guard: a card is only shown for the strategy it was requested for. */
  if (d !== null && expectedSid !== undefined && expectedSid !== null) {
    const got = (d.strategy_id === undefined || d.strategy_id === null) ? null : String(d.strategy_id);
    if (got !== null && got !== String(expectedSid)) { cardUnavailable(expectedSid, got, 'mismatch'); return; }
  }
  const head = document.getElementById('cardhead'), body = document.getElementById('stratbody'),
    card = document.getElementById('strategy-panel'), bar = document.getElementById('driftbar'),
    cbody = document.getElementById('costbody'), rules = document.getElementById('rulesbody');
  if (d === null) {
    if (card) card.classList.remove('gray');
    if (bar) bar.className = 'banner';
    if (head) head.innerHTML = esc(zh('msg.card.notready'));
    if (cbody) cbody.innerHTML = costHtml(null) + techTail('cost-breakdown', [[zh('msg.api.path'), esc(SCHEMA.blocks['cost-breakdown'].api)], [zh('msg.api.code'), esc('C-02')]], null);
    if (rules) rules.innerHTML = rRules(null) + techTail('blk-rules', rulesTech(null), null);
    if (body) body.innerHTML = '<div class="na" data-fallback="' + esc(zh('fb.skeleton')) + '">' + esc(zh('fb.skeleton'))
      + '<br>' + esc(zh('msg.data.null')) + (j && j.reason ? ' · reason=' + esc(j.reason) : '') + '<br>' + esc(zh('msg.skeleton.note')) + '</div>' + skeletonHtml();
    return;
  }
  const fl = (d && typeof d.fingerprint_match === 'boolean') ? d.fingerprint_match : null;
  const fp = fpLine(d);
  if (head) head.innerHTML = rCardHead(d, j);
  if (card) card.classList.toggle('gray', fl === false || fp.cls === 'bad');
  if (cbody) cbody.innerHTML = costHtml(d) + techTail('cost-breakdown', [
    [zh('msg.api.path'), esc(SCHEMA.blocks['cost-breakdown'].api)],
    [zh('msg.api.code'), esc('C-02')],
    [zh('msg.checked.at'), bjTime(d.generated_at ? d.generated_at : new Date())],
    [zh('msg.keys'), '<code>cost_breakdown[].key/value/signed/is_always_zero</code>'],
    [zh('msg.cost.src'), esc('params.yaml:1266-1273')]
  ], d.cost_breakdown);
  if (rules) rules.innerHTML = rRules(d) + techTail('blk-rules', rulesTech(d), null);
  if (bar) {
    if (fl === false || fp.cls === 'bad') {
      bar.className = 'banner on';
      bar.innerHTML = esc(zhf('msg.drift.banner', mismatch(d)));
    } else if (fp.cls === 'warn') { bar.className = 'banner on warn'; bar.innerHTML = esc(fp.txt); }
    else bar.className = 'banner';
  }
  if (body) body.innerHTML = fieldsHtml(d) + supplementHtml(d) + techTail('strategy-panel', fieldsTech(d), d);
}
/* status bar: icon/colour render the machine code, text comes from schema */
function statusHead(mon, dq, dc) {
  const hs = document.getElementById('hstatus'), hd = document.getElementById('hdot'), hx = document.getElementById('hstate');
  if (!hs) return;
  const set = function (cls, head, sub) { hs.textContent = head; hd.className = 'dot ' + cls; hx.textContent = sub; document.title = zh('page.title'); };
  if (mon.st !== 'ok') { set('bad', zh('st.head.unknown'), zhf('st.if.down', failText('', mon))); return; }
  const v = mon.data || {};
  const fv = Array.isArray(v.freshness) ? v.freshness : null;
  if (fv === null) { set('bad', zh('st.head.unknown'), zh('st.noFresh')); return; }
  let mx = null, stale = null;
  fv.forEach(function (f) {
    const s = num(f ? f.delay : null); if (s === null) return;
    const lim = srcLimits(f ? f.name : null, f);
    if (mx === null || s > mx) mx = s;
    if (s * 1000 > lim.deadMs && (stale === null || s > stale)) stale = s;
  });
  const dump = [fcv(dq), fcv(dc)];
  if (mx === null && stale === null) { set('bad', zh('st.head.unknown'), zh('st.noDelay')); return; }
  const live = dump.filter(Boolean);
  const extra = live.length ? zhf('st.extra', live.length, live.join(' / ')) : '';
  if (stale !== null) set('bad', zh('st.head.bad'), zhf('st.stale', humanAge(stale), bjTime(Date.now() - stale * 1000)) + extra);
  else set('ok', zh('st.head.ok'), zhf('st.fresh', humanAge(mx)) + extra);
}
/* static head/nav/section labels are filled from schema at boot (page holds no copy) */
function fillStatic() {
  const t = document.getElementById('cardmeta'); if (t) t.textContent = zhf('msg.src.tag', SCHEMA.blocks['strategy-panel'].api + ' (C-02)');
  const c = document.getElementById('costmeta'); if (c) c.textContent = zhf('msg.src.tag', SCHEMA.blocks['cost-breakdown'].api + ' (C-02)');
  const rm = document.getElementById('rulesmeta'); if (rm) rm.textContent = zhf('msg.src.tag', SCHEMA.blocks['blk-rules'].api + ' (C-02)');
  const st = document.getElementById('sec-task'); if (st) st.textContent = zh('sect.task');
  const ss = document.getElementById('sec-strategy'); if (ss) ss.textContent = zh('sect.strategy');
  const rt = document.getElementById('retrybtn'); if (rt) rt.textContent = zh('top.retry');
  const ps = document.getElementById('pollsel'); if (ps) ps.title = zh('top.poll.title');
  const ro = document.getElementById('roline'); if (ro) ro.textContent = zh('top.readonly');
  const dt = document.getElementById('dttag'); if (dt) dt.textContent = zh('top.datatime');
  const fpt = document.getElementById('fptag'); if (fpt) fpt.textContent = zh('top.fingerprint');
  const plt = document.getElementById('polltag'); if (plt) plt.textContent = zh('top.poll');
  const ttl = document.getElementById('pagetitle'); if (ttl) ttl.textContent = SCHEMA.page.title;
  document.title = zh('page.title');
  const nav = document.getElementById('nav');
  if (nav) {
    let h = '<div class="nv">' + esc(zh('nav.title')) + '</div>';
    S.blocks.forEach(function (id) {
      const b = SCHEMA.blocks[id];
      if (!b) return;
      h += '<a href="#' + esc(id) + '" data-nav="' + esc(id) + '">' + esc(b.name_zh) + '</a>';
    });
    nav.innerHTML = h;
  }
  S.blocks.forEach(function (id) {
    const b = SCHEMA.blocks[id];
    const h = document.getElementById('h-' + id);
    if (b && h) h.textContent = b.name_zh;
  });
}
export { render, snapOk, staleBlock, notImpl, enforceNoBlank, rStrategy, statusHead, fillStatic, renderTabs, cardUnavailable };
