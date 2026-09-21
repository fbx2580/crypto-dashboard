/* ── adapt.js · L2 contract adapter (zero deps) ─────────────────────────
   api payload -> normalized facts: null discipline (never 0), provenance class,
   fingerprint recompute/compare (C-02), field-level threshold check, failure text
   (not-wired | reason passthrough). No chinese literal: all display text comes
   from schema.js by key.
   ─────────────────────────────────────────────────────────────────────── */
import { SCHEMA, zh, zhf, fieldName, fieldUnit, enumZh, node } from './schema.js';
/* ── null discipline: null/missing -> — (not collected); real 0 stays 0.
      No `|| 0` fallback, no missing-as-zero, no hardcoded business constant. ── */
const DASH = '—';
const TMO = 12000;               /* per-request timeout (3002 peaks 5~12s; poll stays 5s, busy lock prevents overlap) */
const SLOW_SEC = 3600;           /* freshSec>=1h => slow source (daily refresh) */
const BACKOFF = [5, 10, 30];     /* failure backoff: stop after 3 tries */
const MAX_RETRY = 3;
function num(v) {                /* missing -> null; non-numeric -> null (0 kept) */
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}
function pick() {
  for (let i = 0; i < arguments.length; i++) { const n = num(arguments[i]); if (n !== null) return n; }
  return null;
}
function sumN() {                /* all missing => null (never 0) */
  let any = false, tot = 0;
  for (let i = 0; i < arguments.length; i++) { const n = num(arguments[i]); if (n !== null) { any = true; tot += n; } }
  return any ? tot : null;
}
function show(v, sfx) { const n = num(v); return n === null ? DASH : n + (sfx === undefined ? '' : sfx); }
function miss(reason) { return zhf('miss.tpl', reason); }
function esc(s) { const t = (s === null || s === undefined) ? '' : String(s); return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function fmtUsd(v) { const n = num(v); return n === null ? DASH : '$' + n.toFixed(2); }
function fmtPct(v) { const n = num(v); return n === null ? DASH : n + '%'; }
function humanAge(sec) {
  const s = num(sec); if (s === null || s < 0) return DASH;
  if (s < 60) return zhf('age.sec', s);
  const m = Math.floor(s / 60); if (m < 60) return zhf('age.min', m);
  const h = Math.floor(m / 60); if (h < 24) return zhf('age.hour', h, m % 60 ? m % 60 : 0);
  const d = Math.floor(h / 24); return zhf('age.day', d, h % 24 ? h % 24 : 0);
}
function bjTime(t) {
  const d = new Date(t); if (isNaN(d.getTime())) return DASH;
  try { return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(d); }
  catch (e) { return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC'; }
}
/* per-source thresholds: api thresholds first; slow source uses its own; otherwise 30/180 (no loosening) */
function srcLimits(name, f) {
  const t = (f && typeof f.thresholds === 'object' && f.thresholds) ? f.thresholds : null;
  const fs = num(t ? t.freshSec : null), ds = num(t ? t.deadSec : null);
  if (fs !== null && ds !== null && fs >= SLOW_SEC) return { freshMs: fs * 1000, deadMs: Math.max(ds * 1000, fs * 1000) };
  return { freshMs: 30 * 1000, deadMs: 180 * 1000 };
}
function srcStatus(sec, lim) {
  const s = num(sec); if (s === null) return null;
  return s * 1000 <= lim.freshMs ? 'fresh' : (s * 1000 <= lim.deadMs ? 'stale' : 'dead');
}
/* failure text: strictly separate from "field not collected" */
function failText(label, r) {
  const l = label === undefined || label === null ? '' : String(label);
  if (!r) return zhf('fail.noresp', l);
  if (r.st === 'notimpl') return zhf('fail.notimpl', l);
  if (r.st === 'badparam') return zhf('fail.badparam', l);
  if (r.st === 'httperr') return zhf('fail.httperr', l, r.code);
  if (r.st === 'timeout') return zhf('fail.timeout', l, TMO / 1000);
  if (r.st === 'neterr') return zhf('fail.neterr', l, esc(r.msg));
  if (r.st === 'badjson') return zhf('fail.badjson', l);
  return zhf('fail.unknown', l);
}
/* ── provenance consumption (S3 core) ──
   production -> normal display; staging_placeholder -> grey + badge; key listed in
   unverified_fields -> same; value=null -> show reason verbatim (never 0/default). */
function provMeta(o, key, unverified) {
  const keyUnv = (Array.isArray(unverified) ? unverified : []).indexOf(key) >= 0;
  let p = null, src = null, rsn = null;
  if (o && typeof o.provenance === 'object' && o.provenance) { p = o.provenance.provenance; src = o.provenance.source; rsn = o.provenance.reason; }
  else if (o && typeof o.provenance === 'string') { p = o.provenance; src = (o.source === undefined ? null : o.source); rsn = null; }
  const isUnv = (p === 'staging_placeholder') || (p !== 'production' && keyUnv === true);
  return { p: p, unverified: isUnv, src: src, reason: rsn };
}
function provBadge(m) {
  if (m.unverified) return '<span class="bprov" data-flag="provenance" data-provenance="' + esc(String(m.p || 'staging_placeholder')) + '" title="' + esc(String(m.reason || 'no_production_source')) + '">' + esc(zh('prov.unverified')) + '</span>';
  if (m.p === 'production') return '<span class="bprov prod" data-flag="provenance" data-provenance="production" title="' + esc(String(m.src || '')) + '">' + esc(zhf('prov.production', (m.src === undefined || m.src === null) ? zh('prov.nosrc') : m.src)) + '</span>';
  return '';
}
function reasonTag(o) {
  const r = (o && o.reason !== undefined && o.reason !== null && o.reason !== '') ? String(o.reason) : zh('reason.none');
  return '<div class="meta" data-flag="null-reason" data-reason="' + esc(r) + '">' + esc(zhf('reason.raw', r)) + '</div>';
}
function identityProvHtml(d) {
  const pv = (d && d.provenance && typeof d.provenance === 'object') ? d.provenance : {};
  const unv = (d && Array.isArray(d.unverified_fields)) ? d.unverified_fields : [];
  const keys = ['strategy_id', 'name', 'status', 'param_table_version'];
  return '<div class="meta" style="margin-top:3px" data-flag="identity-prov">' + esc(zh('prov.identity'))
    + keys.map(function (k) {
      const m = provMeta({ provenance: pv[k] }, k, unv);
      const body = (m.unverified ? String(k) : (k + (m.src ? (' · ' + esc(String(m.src))) : (' · ' + zh('prov.nosrc')))));
      return '<span class="' + (m.unverified ? 'prov-unv' : '') + '" data-field="' + k + '" data-provenance="' + esc(String(m.p || 'staging_placeholder')) + '">' + body + '</span>' + provBadge(m);
    }).join(' | ') + '</div>';
}
/* ── new blocks: not-wired -> contract fallback text; no blank, no fabricated number ── */
const FALLBACK = {
  batch: zh('fb.batch'),
  funnel: zh('fb.funnel'),
  verdict: zh('fb.verdict'),
  card: zh('fb.card'),
  list: zh('fb.list')
};
/* ── strategy panel (read-only): 15 fields in 5 groups. Structure (key/group/unit)
      comes from schema.js; values/sources/frozen flags always from the api. ── */
const GROUPS = SCHEMA.groups.map(function (g) { return g.name_zh; });
const FIELDS = (function () {
  const out = [];
  SCHEMA.groups.forEach(function (g, gi) {
    g.keys.forEach(function (k) {
      const f = SCHEMA.fields[k] || {};
      out.push({ k: k, g: gi, u: String(f.unit === undefined || f.unit === null ? '' : f.unit), type: f.type || 'num', zh: f.name_zh || k });
    });
  });
  return out;
})();
const FCOUNT = FIELDS.length;
/* local SHA-256 recompute (no external dep, works offline) */
function sha256(msg) {
  const K = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
  let H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const u8 = unescape(encodeURIComponent(msg)), len = u8.length, b = [];
  for (let i = 0; i < len; i++) b.push(u8.charCodeAt(i) & 255);
  b.push(128);
  while (b.length % 64 !== 56) b.push(0);
  const bits = len * 8;
  b.push(0, 0, 0, 0, (bits >>> 24) & 255, (bits >>> 16) & 255, (bits >>> 8) & 255, bits & 255);
  const rr = function (x, n) { return (x >>> n) | (x << (32 - n)); };
  for (let j = 0; j < b.length; j += 64) {
    const w = [];
    for (let i = 0; i < 64; i++) w.push(0);
    for (let i = 0; i < 16; i++) w[i] = (b[j + i * 4] << 24) | (b[j + i * 4 + 1] << 16) | (b[j + i * 4 + 2] << 8) | b[j + i * 4 + 3];
    for (let i = 16; i < 64; i++) {
      const s0 = rr(w[i - 15], 7) ^ rr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rr(w[i - 2], 17) ^ rr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = H[0], bb = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rr(e, 6) ^ rr(e, 11) ^ rr(e, 25);
      const ch = (e & f) ^ ((~e) & g);
      const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rr(a, 2) ^ rr(a, 13) ^ rr(a, 22);
      const mj = (a & bb) ^ (a & c) ^ (bb & c);
      const t2 = (S0 + mj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = bb; bb = a; a = (t1 + t2) >>> 0;
    }
    H = [(H[0] + a) >>> 0, (H[1] + bb) >>> 0, (H[2] + c) >>> 0, (H[3] + d) >>> 0, (H[4] + e) >>> 0, (H[5] + f) >>> 0, (H[6] + g) >>> 0, (H[7] + h) >>> 0];
  }
  return H.map(function (x) { return ('00000000' + x.toString(16)).slice(-8); }).join('');
}
/* ── fingerprint alignment: local recompute == contract C-02 frozen algorithm
      key list = this page's 15 fields; key=value; ASCII key order; '\n'; UTF-8; sha256 hex.
      compare target = api card_fingerprint_sha256 (same list, same algorithm). ── */
function rLocalFp(d) {
  const map = {};
  (d && Array.isArray(d.fields) ? d.fields : []).forEach(function (x) { if (x && x.key) map[String(x.key)] = x; });
  const ks = FIELDS.map(function (f) { return f.k; }).sort(function (a, b) { return a < b ? -1 : (a > b ? 1 : 0); });
  if (!ks.length) return null;
  try {
    return sha256(ks.map(function (k) {
      const o = map[k];
      const v = (o === undefined || o.value === undefined || o.value === null) ? 'null' : String(o.value);
      return k + '=' + v;
    }).join('\n'));
  } catch (e) { return null; }
}
/* short prefix from api side -> prefix compare, and the text must say "only first N digits" */
function fpCmp(cf, loc) {
  if (cf === null || loc === null) return null;
  const n = Math.min(cf.length, loc.length);
  return { same: cf.slice(0, n) === loc.slice(0, n), full: (cf.length === loc.length), n: n };
}
function cmpScope(cf, loc) {
  const c = fpCmp(cf, loc);
  if (c === null) return zh('msg.fp.range.none');
  return c.full ? zhf('msg.fp.range.full', c.n) : zhf('msg.fp.range.prefix', c.n, cf.length);
}
function fpLine(d) {
  const api = (d && typeof d.fingerprint_match === 'boolean') ? d.fingerprint_match : null;
  const loc = rLocalFp(d);
  const cf = (d && d.card_fingerprint_sha256) ? String(d.card_fingerprint_sha256).toLowerCase() : null;
  let locTxt;
  const cmp = fpCmp(cf, loc);
  if (loc === null) locTxt = zh('msg.fp.local.na');
  else if (cf === null) locTxt = zhf('msg.fp.api.miss', loc.slice(0, 8));
  else if (cmp.same) locTxt = cmp.full ? zhf('msg.fp.same.full', loc.slice(0, 8), cmp.n) : zhf('msg.fp.same.prefix', loc.slice(0, 8), cmp.n);
  else locTxt = zhf('msg.fp.diff', loc.slice(0, 8), cf.slice(0, 8), cmpScope(cf, loc));
  if (api === false) return { cls: 'bad', txt: zhf('msg.fp.api.false', locTxt) };
  if (api === true) {
    const mis = (cf !== null && loc !== null && !fpCmp(cf, loc).same);
    return { cls: mis ? 'warn' : 'ok', txt: zhf(mis ? 'msg.fp.api.true' : 'msg.fp.api.true', locTxt) };
  }
  return { cls: 'neutral', txt: zhf('msg.fp.api.miss2', locTxt) };
}
/* ── field-level pass/fail boxes: thresholds come from the api only; absent =>
      show "threshold not delivered", never hardcode ── */
function fieldCheck(o) {
  const th = (o && typeof o.thresholds === 'object' && o.thresholds) ? o.thresholds : ((o && typeof o.threshold === 'object' && o.threshold) ? o.threshold : null);
  const iv = (o && typeof o.invariant === 'object' && o.invariant) ? o.invariant : ((o && typeof o.check === 'object' && o.check) ? o.check : null);
  const rule = th || iv;
  if (!rule) return { cls: '', txt: '<span class="vthr" data-fallback="' + esc(zh('msg.thr.absent')) + '">' + esc(zh('msg.thr.absent.full')) + '</span>' };
  const n = num(o.value);
  const kind = String(rule.kind || rule.op || zh('msg.check.kind'));
  const rt = rule.desc ? esc(String(rule.desc)) : (esc(kind) + (rule.value !== undefined ? ' ' + esc(String(rule.value)) : ''));
  const lv = (String(rule.level || rule.severity || '').toLowerCase() === 'warn') ? 'vwarn' : 'vbad';
  let bad = null;
  if (rule.equals !== undefined) bad = (String(o.value) !== String(rule.equals));
  else if (rule.max !== undefined && n !== null) bad = (n > num(rule.max));
  else if (rule.min !== undefined && n !== null) bad = (n < num(rule.min));
  else if (Array.isArray(rule.enum_list) && o.value !== null && o.value !== undefined) bad = (rule.enum_list.map(String).indexOf(String(o.value)) < 0);
  if (bad === true) return { cls: lv, txt: '<span class="' + lv + '" data-flag="threshold-violation">' + esc(zh('msg.thr.violate')) + rt + esc(zh('msg.thr.src')) + '</span>' };
  if (bad === false) return { cls: '', txt: '<span class="vok">' + esc(zh('msg.thr.satisfy')) + rt + esc(zh('msg.thr.src')) + '</span>' };
  return { cls: '', txt: '<span class="meta">' + esc(zhf('msg.thr.undecidable', rt)) + '</span>' };
}
function needCeo(o) {
  if (o.frozen !== true) return '<span class="vwarn" data-flag="ceo-sign">' + esc(zh('msg.ceo.no')) + '</span>';
  const by = o.frozen_by ? String(o.frozen_by).toUpperCase() : '';
  if (by.indexOf('CEO') < 0) return '<span class="vwarn" data-flag="ceo-sign">' + esc(zhf('msg.ceo.by', o.frozen_by ? o.frozen_by : zh('msg.ceo.none'))) + '</span>';
  return '';
}
function signedBadge(o) {
  if (o.signed === true) return '<span class="vok">' + esc(zh('msg.signed.yes')) + '</span>';
  if (o.signed === false) return '<span class="unsig" data-flag="unsigned">&lt;UNSIGNED&gt; ' + esc(zh('msg.signed.no')) + '</span>';
  return '';
}
/* ── cost four items (contract C-02 / design delta-1): null => 4 rows — + watermark,
      never omitted, never 0 ── */
const COST = ['cost.fees_usd', 'cost.boundary_pnl_usd', 'cost.entry_fee_usd', 'cost.gas_usd'].map(function (k) {
  const f = SCHEMA.fields[k] || {};
  const api = k.split('.')[1];
  return [k, api, f.name_zh || k];
});
/* ── FR-5-03 supplement row (min_pools_for_verdict): value from api only ── */
const SUP_KEY = 'selection.min_pools_for_verdict';
const SUP_SRC = 'PREREG-PAPER7v3-2026-09-17.md:101';
const SUP_SRC_MORE = 'PREREG-PAPER7v3-2026-09-17.md:171 / PREREG-PAPER7v3-2026-09-17.md:304';
function mismatch(d) {
  const loc = rLocalFp(d);
  const cf = (d && d.card_fingerprint_sha256) ? String(d.card_fingerprint_sha256) : null;
  if (loc === null) return miss(zh('msg.fp.recalc.na'));
  return zhf('msg.fp.summary', loc.slice(0, 8), cf ? zhf('msg.fp.summary.diff', cf.slice(0, 8), cmpScope(cf, loc)) : zh('msg.fp.summary.noapi')) + zh('msg.fp.detail.na');
}
function fcv(r) { if (r.st === 'ok') return ''; return failText(node('api'), r); }
export { DASH, TMO, SLOW_SEC, BACKOFF, MAX_RETRY, num, pick, sumN, show, miss, esc, fmtUsd, fmtPct,
  humanAge, bjTime, srcLimits, srcStatus, failText, provMeta, provBadge, reasonTag,
  identityProvHtml, FALLBACK, GROUPS, FIELDS, FCOUNT, sha256, rLocalFp, fpCmp, cmpScope, fpLine,
  fieldCheck, needCeo, signedBadge, COST, SUP_KEY, SUP_SRC, SUP_SRC_MORE, mismatch, fcv,
  SCHEMA, zh, zhf, fieldName, fieldUnit, enumZh };
