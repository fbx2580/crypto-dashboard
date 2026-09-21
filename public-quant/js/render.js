/* ── render.js · L3 pure view layer ─────────────────────────────────────
   In: api payload / normalized facts. Out: HTML strings. No DOM touch, no fetch.
   Every block = schema-driven table (columns: name_zh | value | unit) + a collapsed
   <details class="tech" data-block="<id>"> holding mechanical facts only.
   Missing value renders as — (never 0). No chinese literal here: resolve via schema.
   ─────────────────────────────────────────────────────────────────────── */
import { DASH, esc, num, miss, bjTime, provMeta, provBadge, reasonTag, identityProvHtml,
  FALLBACK, GROUPS, FIELDS, FCOUNT, fpLine, mismatch, fieldCheck, needCeo, signedBadge,
  COST, SUP_KEY, SUP_SRC, SUP_SRC_MORE, SCHEMA, zh, zhf, fieldName, fieldUnit } from './adapt.js';
import { row, tableHtml, techTail, blockView, techRow, cell, valOf, safeJson } from './table.js';
import { S } from './state.js';
function api(blockId) { const b = SCHEMA.blocks[blockId]; return b ? b.api : ''; }
function code(blockId) { const b = SCHEMA.blocks[blockId]; return b ? b.contract : ''; }
function rawFold(raw) { return raw; }
/* ═══ blk-batch · batch progress ═══ */
function rBatch(j) {
  const d = (j && typeof j.data === 'object' && j.data) ? j.data : null;
  if (d === null) return fallbackBlock('blk-batch', FALLBACK.batch, zh('msg.data.null') + (j && j.reason ? ' · reason=' + esc(j.reason) : ''), j);
  const list = Array.isArray(d.batches) ? d.batches : null;
  if (list === null || !list.length) return fallbackBlock('blk-batch', FALLBACK.batch, zh('msg.batches.missing'), j);
  const rows = [];
  rows.push(row('current', d.current, { name_zh: zh('msg.batch.current'), type: 'str' }));
  rows.push(row('count', list.length, { name_zh: zh('msg.batch.count'), type: 'num', unit: SCHEMA.units.count }));
  let items = '';
  list.forEach(function (b) {
    const st = (b && b.state) ? String(b.state) : null;
    const stTxt = st ? (SCHEMA.enums[st] !== undefined ? SCHEMA.enums[st] : zh('state.unknown')) : zh('state.unknown');
    const stCode = st ? st.toUpperCase() : 'MISSING';
    const cls = (st === 'blocked') ? 'vbad' : (st === 'done' ? 'vok' : '');
    items += '<div class="brow" data-field="' + esc(b && b.id ? b.id : DASH) + '" data-state="' + esc(stCode) + '">'
      + '<b>' + esc(b && b.id ? b.id : DASH) + '</b> ' + esc(b && b.title ? b.title : DASH)
      + ' <span class="stt ' + cls + '">' + esc(stTxt) + '</span></div>';
  });
  rows.push(row('state', '', { name_zh: zh('msg.batch.list'), html: items, type: 'str' }));
  if (d.mapping_note) rows.push(row('mapping_note', '', { name_zh: zh('msg.mapping.note'), html: esc(String(d.mapping_note)), type: 'str' }));
  const tech = techRow('blk-batch', api('blk-batch'), code('blk-batch'), j && j.generated_at ? bjTime(j.generated_at) : null, null, [
    [zh('msg.keys'), '<code>current</code> <code>batches[].id/title/state</code>'],
    ['provenance', esc(String(d._provenance === undefined ? DASH : d._provenance))]
  ]);
  return blockView('blk-batch', rows, tech, j);
}
/* ═══ blk-funnel · selection funnel ═══ */
function rFunnel(j) {
  const d = (j && typeof j.data === 'object' && j.data) ? j.data : null;
  if (d === null) return fallbackBlock('blk-funnel', FALLBACK.funnel, zh('msg.data.null') + (j && j.reason ? ' · reason=' + esc(j.reason) : ''), j);
  const st = Array.isArray(d.stages) ? d.stages : null;
  if (st === null || !st.length) return fallbackBlock('blk-funnel', FALLBACK.funnel, zh('msg.stages.missing'), j);
  let mx = null;
  st.forEach(function (s) { const n = num(s ? s.count : null); if (n !== null && (mx === null || n > mx)) mx = n; });
  if (mx === null || mx <= 0) return fallbackBlock('blk-funnel', FALLBACK.funnel, zh('msg.counts.missing'), j);
  S.sieveN = num(st[st.length - 1] ? st[st.length - 1].count : null);
  const rows = [];
  rows.push(row('as_of', d.as_of, { name_zh: zh('msg.funnel.asof'), type: 'str' }));
  st.forEach(function (s, i) {
    const n = num(s ? s.count : null);
    const w = (n === null) ? 0 : Math.max(2, n / mx * 100);
    const bar = '<span class="bar"><i style="width:' + w.toFixed(1) + '%;background:var(--blue)"></i></span>';
    const nm = (s && s.name) ? String(s.name) : zh('msg.funnel.stage');
    rows.push({ key: 'stage.' + i, name_zh: nm, unit: fieldUnit('selection.pool_count_max'),
      value: (n === null ? cell(null, '', 'num', 'count') : bar + '<b>' + n.toLocaleString('en-US') + '</b>'), cls: '', attrs: 'data-stage="' + i + '"' });
  });
  const ob = d.observation;
  if (ob && typeof ob === 'object') {
    const on = num(ob.count);
    rows.push(row('observation', '', { name_zh: (ob.name ? String(ob.name) : zh('msg.watchlist')), unit: fieldUnit('selection.pool_count_max'),
      html: (on === null ? cell(null, '', 'num', 'count') : on.toLocaleString('en-US')) + (ob.reason ? ' · ' + esc(ob.reason) : ''), type: 'num' }));
  } else {
    rows.push(row('observation', null, { name_zh: zh('msg.watchlist'), unit: fieldUnit('selection.pool_count_max'), type: 'num', reason: zh('msg.watchlist.miss') }));
  }
  const tech = techRow('blk-funnel', api('blk-funnel'), code('blk-funnel'), j && j.generated_at ? bjTime(j.generated_at) : null, null, [
    [zh('msg.keys'), '<code>stages[].name/count</code> <code>observation.count/reason</code>']
  ]);
  return blockView('blk-funnel', rows, tech, j);
}
/* ═══ blk-verdict · verdict record (honest degraded state) ═══ */
const V_STRUCT = ['project_id', 'verdict_type', 'result', 'judge', 'decided_at'];
function rVerdict(j) {
  const list = (j && Array.isArray(j.data)) ? j.data : null;
  if (list === null) return fallbackBlock('blk-verdict', FALLBACK.verdict, zh('msg.data.notarray') + (j && j.reason ? ' · reason=' + esc(j.reason) : ''), j);
  if (!list.length) return fallbackBlock('blk-verdict', FALLBACK.verdict, zh('msg.verdict.empty'), j);
  const missf = V_STRUCT.filter(function (k) {
    return list.every(function (v) { const x = v ? v[k] : null; return x === undefined || x === null || String(x) === ''; });
  });
  const vcode = (missf.length === V_STRUCT.length) ? 'NOT_WIRED' : (missf.length ? 'PARTIAL' : 'WIRED');
  const codes = missf.map(function (k) { return '<code>' + esc(k) + '</code>'; }).join(' ');
  const rows = [row('verdict.state', null, {
    name_zh: zh('msg.verdict.status'), type: 'code',
    html: '<span class="vthr prov-unv" data-flag="verdict_state" data-value="' + esc(vcode) + '">' + esc(vcode) + '</span>'
      + ' · <b data-count="verdict.n">N=' + list.length + '</b>'
      + '<div class="meta" data-flag="verdict_missing" data-value="' + esc(missf.join(',')) + '">' + codes + ' · ' + esc(zh('msg.verdict.caliber')) + '</div>',
    attrs: 'data-flag="verdict_state" data-value="' + esc(vcode) + '" data-count="' + list.length + '"'
  })];
  const grp = '<div class="grp" data-group-key="project_id" data-group-count="0">' + esc(zh('msg.verdict.group')) + '</div>'
    + '<div class="na" data-group-empty="project_id">' + esc(zh('msg.verdict.group.empty')) + '</div>';
  const tech = techRow('blk-verdict', api('blk-verdict'), code('blk-verdict'), j && j.generated_at ? bjTime(j.generated_at) : null, null, [
    ['n_docs', esc(String(list.length))],
    [zh('msg.keys'), '<code>data[].verdict_id/date/title/judge/verdict_doc_sha256/doc_path/doc_id</code>']
  ]);
  list.forEach(function (v) {
    const id = (v && v.verdict_id) ? String(v.verdict_id) : ((v && v.doc_id) ? String(v.doc_id) : DASH);
    const sha = (v && v.verdict_doc_sha256) ? String(v.verdict_doc_sha256) : null;
    tech.push([id, ((v && v.date) ? esc(String(v.date)) : DASH) + ' · ' + esc(v && v.title ? String(v.title) : DASH)
      + (sha ? ' · <code>' + esc(sha) + '</code>' : '') + ' · ' + esc(v && v.doc_path ? String(v.doc_path) : DASH)]);
  });
  return blockView('blk-verdict', rows, tech, j, grp, zh('msg.verdict.detail'));
}
/* ═══ strategy panel head: main view = value only, mechanics folded ═══ */
function rCardHead(d, root) {
  const ga = (d && d.generated_at) ? d.generated_at : ((root && root.generated_at) ? root.generated_at : null);
  const fp = fpLine(d);
  const name = d ? (d.display_name !== undefined && d.display_name !== null ? String(d.display_name) : (d.name !== undefined && d.name !== null ? String(d.name) : (d.strategy_id !== undefined && d.strategy_id !== null ? String(d.strategy_id) : DASH))) : DASH;
  const fl = (d && typeof d.fingerprint_match === 'boolean') ? d.fingerprint_match : null;
  const code2 = fl === true ? 'MATCH' : (fl === false ? 'DRIFT' : 'NA');
  const cls = fl === true ? 'vok' : (fl === false ? 'vbad' : 'vthr');
  return '<div class="chead" data-field="display_name">'
    + '<b class="sname">' + esc(name) + '</b>'
    + ' <span class="' + cls + '" data-flag="fingerprint_match" data-value="' + esc(code2) + '">' + esc(code2) + '</span>'
    + (d && d.signed === false ? ' <span class="unsig" data-flag="unsigned">&lt;UNSIGNED&gt;</span>' : '')
    + '</div>';
}
/* 15 fields in 5 groups: rows = name_zh | value | unit */
function fieldsHtml(d) {
  const map = {};
  (Array.isArray(d.fields) ? d.fields : []).forEach(function (f) { if (f && f.key) map[f.key] = f; });
  let html = '';
  GROUPS.forEach(function (gname, gi) {
    const rows = FIELDS.filter(function (f) { return f.g === gi; }).map(function (f) {
      const o = map[f.k];
      if (!o) return row(f.k, null, { name_zh: f.zh, unit: f.u, type: f.type, reason: zh('msg.contract.missing'), attrs: 'data-fallback="' + esc(zh('fb.field')) + '"' });
      const pm = provMeta(o, f.k, Array.isArray(d.unverified_fields) ? d.unverified_fields : []);
      const ck = fieldCheck(o);
      const sg = signedBadge(o);
      const unit = o.unit ? String(o.unit) : f.u;
      const shown = (o.value === null || o.value === undefined);
      const val = shown ? ((o.reason ? esc(String(o.reason)) : cell(null, unit, 'num', zh('reason.none'))) + reasonTag(o)) : (valOf(o.value, unit, f.type) + provBadge(pm));
      return row(f.k, null, { name_zh: f.zh, unit: unit, type: f.type, html: val, cls: (pm.unverified ? 'prov-unv ' : '') + ck.cls, attrs: 'data-provenance="' + esc(String(pm.p || '')) + '"' + (sg ? ' data-flag="signed"' : '') });
    });
    html += '<div class="grp">' + esc(gname) + '</div>' + tableHtml(rows);
  });
  html += '<div class="meta" data-flag="threshold-src">' + esc(zhf('msg.fields.left', FCOUNT - Object.keys(map).length, FCOUNT)) + '</div>';
  return html;
}
function fieldsTech(d) {
  const map = {};
  (Array.isArray(d.fields) ? d.fields : []).forEach(function (f) { if (f && f.key) map[f.key] = f; });
  const out = [[zh('msg.keys'), '<code>' + FIELDS.map(function (f) { return f.k; }).join('</code> <code>') + '</code>']];
  const pv = (d && d.provenance && typeof d.provenance === 'object') ? d.provenance : {};
  ['strategy_id', 'name', 'status', 'param_table_version'].forEach(function (k) {
    const p = pv[k];
    if (p !== undefined && p !== null) out.push([k, esc(String(p))]);
  });
  out.push([zh('msg.prereg.fp'), '<code>' + esc(d && d.prereg_sha256 ? String(d.prereg_sha256) : DASH) + '</code>']);
  out.push([zh('msg.card.fp'), '<code>' + esc(d && d.card_fingerprint_sha256 ? String(d.card_fingerprint_sha256) : DASH) + '</code>']);
  out.push([zh('msg.ref.path'), esc(d && d.prereg_doc ? String(d.prereg_doc) : DASH)]);
  out.push([zh('msg.param.version'), esc(d && d.param_table_version ? String(d.param_table_version) : DASH)]);
  const frz = FIELDS.map(function (f) {
    const o = map[f.k];
    if (!o) return null;
    return '<code>' + f.k + '</code> '
      + (o.source ? 'src=' + esc(String(o.source)) : 'src=—')
      + ' readonly=' + esc(String(o.readonly))
      + ' frozen=' + esc(String(o.frozen))
      + (o.frozen_by ? ' frozen_by=' + esc(String(o.frozen_by)) : '')
      + (o.frozen_at ? ' frozen_at=' + esc(String(o.frozen_at)) : '')
      + (o.thresholds || o.invariant || o.threshold ? ' thresholds=' + esc(safeJson(o.thresholds || o.invariant || o.threshold, 300)) : ' thresholds=none');
  }).filter(Boolean).join('<br>');
  out.push([zh('msg.keys') + ' · ' + 'field-meta', frz]);
  out.push([zh('msg.checked.at'), bjTime(d && d.generated_at ? d.generated_at : new Date())]);
  return out;
}
/* ═══ cost four items ═══ */
function costHtml(d) {
  const cb = (d && Array.isArray(d.cost_breakdown)) ? d.cost_breakdown : null;
  const map = {};
  (cb || []).forEach(function (x) { if (x && x.key) map[String(x.key)] = x; });
  let incomplete = (cb === null || cb.length !== 4);
  const rows = COST.map(function (c) {
    const key = c[0], o = map[c[1]];
    const sg = !!(o && o.signed === true), az = !!(o && o.is_always_zero === true);
    const v = (o && o.value !== undefined) ? o.value : null;
    if (!sg || az || v === null) incomplete = true;
    const unit = (o && o.unit) ? String(o.unit) : fieldUnit(key);
    const bits = [];
    if (o) bits.push('<span class="stt ' + (sg ? 'vok' : 'vbad') + '" data-flag="signed" data-signed="' + esc(String(sg)) + '">' + esc(sg ? SCHEMA.enums.SIGNED : SCHEMA.enums.UNSIGNED) + '</span>');
    else bits.push('<span class="stt vbad" data-flag="signed" data-signed="missing">' + esc(SCHEMA.enums.MISSING) + '</span>');
    if (o) bits.push('<span class="stt ' + (az ? 'vbad' : '') + '" data-flag="always-zero" data-value="' + esc(String(az)) + '">' + esc(zhf('msg.zero.flag', az ? zh('msg.zero.true') : zh('msg.zero.false'))) + '</span>');
    else bits.push('<span class="stt" data-flag="always-zero" data-value="missing">' + esc(zhf('msg.zero.flag', zh('msg.zero.none'))) + '</span>');
    const html = ((v === null) ? cell(null, unit, 'num', (o && o.reason) ? String(o.reason) : zh('msg.null.reason')) : valOf(v, unit, 'num'))
      + (o && o.zero_reason ? '<div class="meta">' + esc(zhf('msg.zero.reason', String(o.zero_reason))) + '</div>' : '')
      + '<div class="meta">' + bits.join(' ') + '</div>';
    return row(key, null, { name_zh: c[2], unit: unit, type: 'num', html: html, attrs: 'data-field="' + esc(key) + '"' });
  });
  const gate = (d && (d.cost_gate === true || d.cost_gate === false)) ? String(d.cost_gate) : null;
  rows.push(row('cost.gate', null, { name_zh: zh('msg.cost.gate.name'), unit: '', type: 'code',
    html: esc(zhf('msg.cost.gate', gate === null ? zh('msg.cost.gate.none') : gate)) + '<div class="meta">' + esc((d && d.cost_gate_reason) ? String(d.cost_gate_reason) : zh('msg.cost.reason.none')) + '</div>',
    attrs: 'data-flag="cost-gate"' }));
  let html = tableHtml(rows);
  if (incomplete) html += '<div class="wm" data-watermark="cost-incomplete">' + esc(zh('msg.cost.incomplete')) + '</div>';
  if (cb === null) {
    html = '<div class="na" data-fallback="' + esc(zh('fb.cost')) + '">'
      + esc(zhf('msg.cost.null', (d && d.reason) ? zhf('msg.cost.null.reason', String(d.reason)) : zh('msg.cost.null.noreason'))) + '</div>' + html;
  }
  return html;
}
/* ═══ FR-5-03 supplement row ═══ */
function supplementHtml(d) {
  const arr = (d && Array.isArray(d.supplement)) ? d.supplement.filter(function (x) { return x && x.key === SUP_KEY; }) : [];
  const it = arr.length ? arr[0] : null;
  const v = it ? num(it.value) : null;
  const rows = [];
  rows.push([zh('msg.api.path'), '<code>' + esc(SUP_SRC) + '</code> · <code>' + esc(SUP_SRC_MORE) + '</code>',
    zh('msg.suppl.src.note', '') , '']);
  let body;
  if (it === null) body = '<tr data-field="' + esc(SUP_KEY) + '" data-fallback="' + esc(zh('msg.suppl.miss')) + '"><td class="nm">' + esc(fieldName(SUP_KEY)) + '</td><td class="vl">' + esc(zh('msg.suppl.miss')) + '</td><td class="un">' + esc(fieldUnit(SUP_KEY)) + '</td></tr>';
  else {
    const shown = (v === null) ? cell(null, '', 'num', (it.reason) ? String(it.reason) : zh('prov.unverified') + zh('msg.unverified.na')) : String(v);
    body = '<tr data-field="' + esc(SUP_KEY) + '"><td class="nm">' + esc(fieldName(SUP_KEY)) + '</td><td class="vl">' + shown
      + (it.provisional === true ? '<div class="meta">' + esc(zh('msg.suppl.provisional')) + '</div>' : '') + '</td><td class="un">' + esc(fieldUnit(SUP_KEY)) + '</td></tr>';
  }
  const n = num(S.sieveN);
  let judge;
  if (v === null || n === null) judge = zh('msg.suppl.undecided');
  else if (n < v) judge = zhf('msg.suppl.below', n, v);
  else judge = zhf('msg.suppl.above', n, v);
  return '<div class="grp">' + esc(zh('msg.suppl.extra')) + '</div>'
    + '<table class="dt"><thead><tr><th>' + esc(SCHEMA.cols.name) + '</th><th>' + esc(SCHEMA.cols.value) + '</th><th>' + esc(SCHEMA.cols.unit) + '</th></tr></thead><tbody>'
    + body + '</tbody></table><div class="meta">' + esc(judge) + '</div>';
}
/* ═══ 8 red-line rows: headers + enum labels from schema, values from data only ═══ */
function rRules(d) {
  const map = {};
  (d && Array.isArray(d.fields) ? d.fields : []).forEach(function (f) { if (f && f.key) map[String(f.key)] = f; });
  const head = [zh('msg.rules.name'), zh('msg.rules.threshold'), zh('msg.rules.unit'), zh('msg.rules.signed'), zh('msg.rules.status')];
  let body = '';
  SCHEMA.rules.forEach(function (r) {
    const o = map[r.param];
    const v = (o && o.value !== undefined) ? o.value : null;
    const unit = (o && o.unit) ? String(o.unit) : r.unit;
    const signed = (o && typeof o.signed === 'boolean') ? o.signed : null;
    const stOk = (o && typeof o.fingerprint_ok === 'boolean') ? (o.fingerprint_ok ? 'PASS' : 'FAIL') : ((o && typeof o.status === 'string') ? o.status : null);
    const stTxt = (stOk === null) ? esc(miss('status')) : esc((SCHEMA.enums[stOk] !== undefined) ? SCHEMA.enums[stOk] : zh('state.unknown'));
    const stCls = (stOk === null) ? 'vthr prov-unv' : ((String(stOk).toUpperCase() === 'PASS') ? 'vok' : ((String(stOk).toUpperCase() === 'FAIL') ? 'vbad' : 'vthr'));
    body += '<tr data-field="' + esc(r.rule_id) + '" data-param="' + esc(r.param) + '" data-operator="' + esc(r.operator) + '">'
      + '<td class="nm">' + esc(r.name_zh) + '</td>'
      + '<td class="vl">' + (v === null ? cell(null, unit, 'num', (o && o.reason) ? String(o.reason) : zh('msg.contract.missing')) : valOf(v, unit, 'num')) + '</td>'
      + '<td class="un">' + esc(unit) + '</td>'
      + '<td class="un"><span class="stt ' + (signed === null ? 'vthr prov-unv' : (signed ? 'vok' : 'vbad')) + '" data-flag="signed" data-signed="' + esc(signed === null ? 'missing' : String(signed)) + '">' + (signed === null ? esc(miss('signed')) : esc(signed ? zh('msg.rules.signed.yes') : zh('msg.rules.signed.no'))) + '</span></td>'
      + '<td class="un"><span class="stt ' + stCls + '" data-flag="status" data-status="' + esc(stOk === null ? 'missing' : String(stOk)) + '">' + stTxt + '</span></td></tr>';
  });
  return '<table class="dt"><thead><tr>' + head.map(function (h) { return '<th>' + esc(h) + '</th>'; }).join('') + '</tr></thead><tbody>' + body + '</tbody></table>';
}
function rulesTech(d) {
  return [
    [zh('msg.keys'), '<code>rule_id</code> <code>subject_id</code> <code>operator</code> <code>value</code> <code>unit</code> <code>signed</code> <code>status</code> <code>reason_code</code> <code>ref_sha256</code>'],
    [zh('msg.ref.sha'), '<code>' + esc(d && d.prereg_sha256 ? String(d.prereg_sha256) : DASH) + '</code>'],
    [zh('msg.ref.path'), esc(d && d.prereg_doc ? String(d.prereg_doc) : DASH)],
    [zh('msg.api.code'), esc('C-02')],
    [zh('msg.evaluated.at'), DASH]
  ];
}
/* ═══ fallbacks ═══ */
function fallbackBlock(blockId, title, why, raw) {
  const tech = techRow(blockId, api(blockId), code(blockId), null, null, [[zh('msg.keys'), esc(why)]]);
  return '<div class="na" data-fallback="' + esc(zh('fb.fallback.generic')) + '">' + esc(title) + ' · ' + esc(why) + '</div>' + techTail(blockId, tech, raw);
}
function skeletonHtml() {
  const rows = FIELDS.map(function (f) {
    return row(f.k, null, { name_zh: f.zh, unit: f.u, type: f.type, reason: zh('fb.skeleton'), attrs: 'data-fallback="' + esc(zh('fb.param')) + '"' });
  });
  return '<div class="grp">' + esc(zh('fb.skeleton')) + '</div>' + tableHtml(rows)
    + '<div class="meta">' + esc(zh('msg.skeleton.note')) + '</div>';
}
function fmtVal(f, unit) {
  const u = (f && f.unit) ? String(f.unit) : ((unit === undefined) ? '' : unit);
  const v = (f === null || f === undefined) ? null : f.value;
  if (v === null || v === undefined) return miss((f && f.reason) ? esc(String(f.reason)) : zh('reason.none'));
  return valOf(v, u, (f && f.type) ? f.type : 'num') + (u === 'USD' ? ' ' + u : '');
}
export {
  rBatch, rFunnel, rVerdict, rCardHead, costHtml, supplementHtml, fmtVal, fieldsHtml, fieldsTech,
  skeletonHtml, rRules, rulesTech, fallbackBlock, rawFold };
