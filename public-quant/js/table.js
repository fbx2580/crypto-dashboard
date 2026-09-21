/* ── table.js · generic data view renderer (L3.5) ───────────────────────
   Input: schema node (from schema.js) + normalized rows/tech entries.
   Output: HTML string. Never touches DOM, never fetches.
   Main view  : columns = name_zh | value | unit  (headers come from schema, never keys)
   Tech detail: <details class="tech" data-block="<id>"> holds keys / sha256 / paths /
                api codes / evaluated_at / checked_at / alias_used / raw payload.
   No chinese literal lives here: every string is resolved from schema.js by key.
   ─────────────────────────────────────────────────────────────────────── */
import { SCHEMA, zh, zhf, fieldName, fieldUnit } from './schema.js';
const U = SCHEMA.units;
const DASH = '—';
function esc(s) {
  const t = (s === null || s === undefined) ? '' : String(s);
  return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}
function pad(n) { const a = Math.abs(n); return a >= 1000 ? n.toFixed(2) : (Math.round(n * 100) / 100).toFixed(2); }
/* value cell: null/undefined -> — (never 0); else formatted by type+unit */
function valOf(v, unit, type) {
  if (v === null || v === undefined || v === '') return null;
  if (type === 'code' || type === 'str' || type === 'ts') return esc(String(v));
  const n = num(v);
  if (n === null) return esc(String(v));
  if (unit === U.pct) return pad(n) + U.pct;
  if (unit === U.min) return pad(n) + ' ' + U.min;
  if (unit === U.sec) return pad(n) + ' ' + U.sec;
  if (unit === U.times) return pad(n) + ' ' + U.times;
  if (unit === U.count || unit === U.pool) return String(Math.round(n));
  return pad(n);
}
function missCell(reason) {
  const r = (reason === undefined || reason === null || reason === '') ? zh('reason.none') : String(reason);
  return esc(zhf('miss.tpl', r));
}
function cell(v, unit, type, reason) {
  const s = valOf(v, unit, type);
  return s === null ? missCell(reason) : s;
}
/* row factory: key -> name_zh/unit defaults from schema, overridable */
function row(key, value, opt) {
  const o = opt || {};
  const nm = o.name_zh !== undefined ? o.name_zh : fieldName(key);
  const un = o.unit !== undefined ? o.unit : fieldUnit(key);
  return { key: key, name_zh: nm, unit: un,
    value: o.html !== undefined ? o.html : cell(value, un, o.type, o.reason),
    cls: o.cls || '', attrs: o.attrs || '' };
}
function colHead() { return [SCHEMA.cols.name, SCHEMA.cols.value, SCHEMA.cols.unit]; }
function tableHtml(rows, head) {
  const hs = head || colHead();
  let h = '<table class="dt"><thead><tr>' + hs.map(function (c) { return '<th>' + esc(c) + '</th>'; }).join('') + '</tr></thead><tbody>';
  rows.forEach(function (r) {
    h += '<tr data-field="' + esc(r.key) + '"' + (r.attrs ? ' ' + r.attrs : '') + '>'
      + '<td class="nm">' + esc(r.name_zh) + '</td>'
      + '<td class="vl ' + (r.cls || '') + '">' + r.value + '</td>'
      + '<td class="un">' + esc(r.unit === undefined || r.unit === null ? '' : String(r.unit)) + '</td></tr>';
  });
  return h + '</tbody></table>';
}
function safeJson(o, max) {
  try {
    const s = JSON.stringify(o);
    if (typeof s !== 'string') return String(s);
    const lim = max === undefined ? 4000 : max;
    return s.length > lim ? s.slice(0, lim) + ' …' : s;
  } catch (e) { return String(o); }
}
/* tech entries: [[key, htmlValue], ...] — keys/ids/paths/codes/times only */
function techTail(blockId, entries, raw, labelKey) {
  const list = entries || [];
  let h = '<details class="tech" data-block="' + esc(blockId) + '"><summary>' + esc(zh(labelKey === undefined ? 'tech.summary' : labelKey)) + '</summary>';
  h += '<table class="tt"><tbody>' + list.map(function (e) {
    return '<tr><td class="tk"><code>' + esc(e[0]) + '</code></td><td class="tv">' + (e[1] === undefined || e[1] === null ? esc(DASH) : e[1]) + '</td></tr>';
  }).join('') + '</tbody></table>';
  if (raw !== undefined && raw !== null) {
    h += '<div class="rw-lb">' + esc(zh('tech.raw')) + '</div><pre class="raw">' + esc(safeJson(raw)) + '</pre>';
  }
  return h + '</details>';
}
/* one block = main table + collapsed tech detail */
function blockView(blockId, rows, techEntries, raw, extraHtml, labelKey) {
  return tableHtml(rows) + (extraHtml === undefined || extraHtml === null ? '' : extraHtml) + techTail(blockId, techEntries, raw, labelKey);
}
/* standard tech rows: api path / contract code / checked_at / sha + extras */
function techRow(blockId, api, code, at, sha, extra) {
  const e = [[zh('msg.api.path'), esc(api || '')], ['contract', esc(code || '')]];
  if (at !== undefined && at !== null) e.push([zh('msg.checked.at'), esc(String(at))]);
  if (sha !== undefined && sha !== null) e.push([zh('msg.ref.sha'), '<code>' + esc(String(sha)) + '</code>']);
  (extra || []).forEach(function (x) { e.push(x); });
  return e;
}
export { DASH, esc, num, cell, missCell, row, tableHtml, techTail, blockView, techRow, valOf, safeJson };
