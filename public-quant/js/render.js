/* ── render.js · L3 pure view layer ─────────────────────────────────────
   In: api payload (process summary / process step / strategy card).
   Out: HTML strings. No DOM touch, no fetch.
   P2 (2026-09-21): renders exactly two things —
     ① 顶部一行 策略X · 当前第 N 步（名称）· 卡在：<blocked_by>
     ② 14 个格子（步号/名称/★DeFi/状态色块；点开才拉 step 明细）
   The pre-existing blocks survive only folded INSIDE their step cell
   (funnel→6, params→7, verdict→11, cost/positions→12); the batch/task block is gone.
   No chinese literal here: every string resolves from schema.js by key.
   No api path / contract code is ever emitted into HTML.
   ─────────────────────────────────────────────────────────────────────── */
import { DASH, esc, num, miss, bjTime, FALLBACK, SCHEMA, zh, zhf, fieldName, fieldUnit,
  provMeta, provBadge, reasonTag, signedBadge, fpLine, mismatch, fieldCheck,
  FIELDS, FCOUNT, GROUPS, COST, SUP_KEY, SUP_SRC, SUP_SRC_MORE } from './adapt.js';
import { row, tableHtml, techTail, safeJson, cell, valOf } from './table.js';
import { S } from './state.js';
/* ── shared small formatters ─────────────────────────────────────────── */
const STATUS_KEY = { done: 'step.status.done', in_progress: 'step.status.in_progress',
  blocked: 'step.status.blocked', not_started: 'step.status.not_started', unknown: 'step.status.unknown' };
function statusRaw(v) { return (v === null || v === undefined || String(v) === '') ? 'unknown' : String(v); }
function statusLabel(v) { const k = STATUS_KEY[statusRaw(v)]; return k ? zh(k) : zh('step.status.unknown'); }
function chip(v) { const c = statusRaw(v); return '<span class="chip" data-status="' + esc(c) + '">' + esc(statusLabel(c)) + '</span>'; }
function sha8(h) { return (h === null || h === undefined || String(h) === '') ? null : String(h).slice(0, 8); }
function fmt(n, dp) {
  const v = num(n); if (v === null) return null;
  try { return (dp === undefined) ? v.toLocaleString('en-US') : v.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp }); }
  catch (e) { return String(dp === undefined ? v : v.toFixed(dp)); }
}
function kv(k, v) { return '<div class="kv"><span class="k">' + esc(k) + '</span><span class="v">' + v + '</span></div>'; }
function sec(k) { return '<div class="sec2">' + esc(k) + '</div>'; }
function fold(id, label, inner) {
  return '<details class="fold" id="' + esc(id) + '"><summary>' + esc(label) + '</summary>' + (inner || '') + '</details>';
}
function blockData(blk) { return (blk && typeof blk === 'object' && blk.data && typeof blk.data === 'object') ? blk.data : null; }
function reasonTxt(r, fallbackKey) {
  const s = (r === undefined || r === null || String(r) === '') ? zh(fallbackKey) : String(r);
  return '<span class="meta">' + esc(s) + '</span>';
}
function missingTxt(r) { return reasonTxt(r, 'step.grid.noreason'); }
/* ═══ ① 顶部一行 ═══ */
function toplineHtml(sum) {
  const sid = (sum && sum.display_name) ? String(sum.display_name) : ((sum && sum.strategy_id) ? String(sum.strategy_id) : zh('step.cur.unknown'));
  if (sum && sum.all_steps_done === true) return '<span class="sid">' + esc(zhf('step.line.alldone', sid)) + '</span>';
  const no = num(sum && sum.current_step);
  const title = (sum && sum.current_step_title) ? String(sum.current_step_title) : zh('step.title.unknown');
  const b = (sum && sum.blocked_by !== undefined && sum.blocked_by !== null && String(sum.blocked_by) !== '') ? String(sum.blocked_by) : null;
  const br = (sum && sum.blocked_by_reason) ? String(sum.blocked_by_reason) : zh('step.block.noreason');
  const blk = (b !== null) ? esc(b) : '<span class="meta">' + esc(zhf('step.block.unknown', br)) + '</span>';
  return '<span class="sid">' + esc(zhf('step.line.head', sid, no === null ? zh('step.cur.unknown') : no, title)) + '</span><span class="blk">' + blk + '</span>';
}
/* ═══ ② 14 个格子（首屏只用 summary，点开才拉 step） ═══ */
function stepsEmptyHtml(why) { return '<div class="na" data-fallback="' + esc(zh('fb.blank')) + '">' + esc(zhf('step.grid.empty', why)) + '</div>'; }
function stepsHtml(sum) {
  const st = (sum && Array.isArray(sum.steps)) ? sum.steps : null;
  if (st === null || !st.length) return stepsEmptyHtml(zhf('step.grid.null', (sum && sum.steps_reason) ? String(sum.steps_reason) : zh('step.grid.noreason')));
  let h = '';
  st.forEach(function (s) {
    const no = num(s && s.no);
    const title = (s && s.title !== undefined && s.title !== null && String(s.title) !== '') ? String(s.title) : zh('step.title.unknown');
    const c = statusRaw(s && s.status);
    const star = (s && s.deFi_specific === true) ? ' <span class="star" title="' + esc(zh('step.star.title')) + '">★</span>' : '';
    h += '<div class="cell" id="cell-' + esc(no === null ? 'x' : no) + '" data-step="' + esc(no === null ? '' : no) + '"'
      + ' data-key="' + esc((s && s.key) ? String(s.key) : '') + '" data-status="' + esc(c) + '">'
      + '<div class="chd" data-step="' + esc(no === null ? '' : no) + '" role="button" tabindex="0">'
      + '<b>' + esc(no === null ? '?' : no) + '</b><span class="ct">' + esc(title) + '</span>' + star + chip(c)
      + '</div><div class="hint" data-hint="1">' + esc(zh('step.hint')) + '</div>'
      + '<div class="cdet" id="step-' + esc(no === null ? 'x' : no) + '" hidden></div></div>';
  });
  return h;
}
/* ═══ 单步明细（点开才调 step 接口） ═══ */
function artsHtml(st) {
  const a = Array.isArray(st && st.artifacts) ? st.artifacts : null;
  if (a === null || !a.length) return '<div class="na">' + esc(zh('d.art.none')) + '</div>';
  let body = '';
  a.forEach(function (x) {
    const path = (x && x.path) ? String(x.path) : null;
    const sh = sha8(x && x.sha256);
    const ex = (x && typeof x.exists === 'boolean') ? x.exists : null;
    const role = (x && x.role) ? String(x.role) : zh('d.owner.unknown');
    const id = (x && x.id) ? String(x.id) : DASH;
    let shaCell;
    if (sh !== null) shaCell = '<code>' + esc(sh) + '</code>';
    else shaCell = '<span class="meta">' + esc(zhf('d.art.sha.none', (x && x.sha256_reason) ? String(x.sha256_reason) : zh('step.grid.noreason'))) + '</span>';
    let exCell = (ex === null) ? '<span class="meta">' + esc(zh('step.grid.noreason')) + '</span>'
      : (ex ? '<span class="vok">' + esc(zh('d.art.exists.yes')) + '</span>' : '<span class="vbad">' + esc(zh('d.art.exists.no')) + '</span>');
    body += '<tr data-artifact="' + esc(id) + '"><td>' + esc(path === null ? id : path) + '<div class="meta">' + esc(id) + ' · ' + esc(role) + '</div></td>'
      + '<td>' + shaCell + '</td><td>' + exCell + '</td></tr>'
      + ((x && x.reason) ? '<tr><td colspan="3"><span class="meta">' + esc(String(x.reason)) + '</span></td></tr>' : '');
  });
  return '<table class="dt"><thead><tr><th>' + esc(zh('msg.ref.path')) + '</th><th>' + esc(zh('msg.ref.sha')) + '</th><th>' + esc(zh('d.art.exists')) + '</th></tr></thead><tbody>' + body + '</tbody></table>';
}
function critHtml(st) {
  const c = (st && st.criteria !== undefined && st.criteria !== null && String(st.criteria) !== '') ? String(st.criteria) : null;
  let h = '<div>' + (c === null ? '<span class="meta">' + esc(zhf('d.criteria.none', (st && st.criteria_reason) ? String(st.criteria_reason) : zh('step.grid.noreason'))) + '</span>' : esc(c)) + '</div>';
  if (st && st.criteria_source) h += '<div class="meta">' + esc(zhf('d.criteria.src', String(st.criteria_source))) + '</div>';
  const pr = sha8(st && st.prereg_sha256);
  let pm;
  if (pr === null) pm = '<span class="meta">' + esc(zh('d.prereg.none')) + '</span>';
  else if (st.prereg_sha256_match === true) pm = '<code>' + esc(pr) + '</code> <span class="vok">' + esc(zh('d.prereg.match')) + '</span>';
  else if (st.prereg_sha256_match === false) pm = '<code>' + esc(pr) + '</code> <span class="vbad">' + esc(zh('d.prereg.mismatch')) + '</span>';
  else pm = '<code>' + esc(pr) + '</code> <span class="meta">' + esc(zh('d.prereg.na')) + '</span>';
  h += kv(zh('d.prereg'), pm + ((st && st.prereg_doc) ? ' <span class="meta">' + esc(String(st.prereg_doc)) + '</span>' : ''));
  return h;
}
function missingHtml(st) {
  const m = Array.isArray(st && st.missing) ? st.missing : null;
  if (m === null) return '<div class="meta">' + esc(zhf('d.missing.nodata', (st && st.missing_reason) ? String(st.missing_reason) : zh('step.grid.noreason'))) + '</div>';
  if (!m.length) return '<div class="meta">' + esc(zh('d.missing.none')) + '</div>';
  return m.map(function (x) { return '<div class="li">' + esc(x === null || x === undefined ? zh('step.grid.noreason') : String(x)) + '</div>'; }).join('');
}
function gateHtml(st) {
  const g = (st && typeof st.gate_passed === 'boolean') ? st.gate_passed : null;
  if (g === true) return '<span class="vok">' + esc(zh('d.gate.pass')) + '</span>';
  if (g === false) return '<span class="vbad">' + esc(zh('d.gate.fail')) + '</span>';
  return '<span class="meta">' + esc(zh('d.gate.unknown')) + '</span>';
}
/* observed 展示出口：结构化原样序列化，null → <UNSIGNED>（与后端人话层同口径；不改 observed 数据本身）
   仅用于门证据表 observed 列；size 上限与 safeJson 同规则（默认 4000 / 传入 200） */
function obsJson(o, max) {
  try {
    const s2 = JSON.stringify(o, function (k, v) { return v === null ? '<UNSIGNED>' : v; });
    if (typeof s2 !== 'string') return safeJson(o, max);
    const lim = (max === undefined) ? 4000 : max;
    return s2.length > lim ? s2.slice(0, lim) + ' …' : s2;
  } catch (e) { return safeJson(o, max); }
}
function checksHtml(st) {
  const c = Array.isArray(st && st.checks) ? st.checks : null;
  if (c === null || !c.length) return '<div class="meta">' + esc(zh('d.checks.none')) + '</div>';
  let body = '';
  c.forEach(function (x) {
    const ev = (x && x.evaluated === false) ? '<span class="vthr">' + esc(zh('d.checks.skip')) + '</span>'
      : (x && x.ok === true ? '<span class="vok">' + esc(zh('d.checks.ok')) + '</span>' : '<span class="vbad">' + esc(zh('d.checks.fail')) + '</span>');
    const ob = (x && x.observed) ? '<code>' + esc(obsJson(x.observed, 200)) + '</code>' : '<span class="meta">' + esc(zh('step.grid.noreason')) + '</span>';
    body += '<tr><td>' + esc((x && x.kind) ? String(x.kind) : DASH) + '</td><td>' + ev + '</td>'
      + '<td>' + esc((x && x.evidence) ? String(x.evidence) : zh('step.grid.noreason')) + '</td>'
      + '<td>' + ob + ((x && x.reason) ? '<div class="meta">' + esc(String(x.reason)) + '</div>' : '')
      + ((x && x.on_fail) ? '<div class="meta">' + esc(zhf('d.onfail', String(x.on_fail))) + '</div>' : '') + '</td></tr>';
  });
  return '<table class="dt"><thead><tr><th>kind</th><th>' + esc(zh('d.gate')) + '</th><th>' + esc(zh('d.checks.evidence')) + '</th><th>observed</th></tr></thead><tbody>' + body + '</tbody></table>';
}
function techDetail(st) {
  const e = [];
  e.push([zh('msg.keys'), '<code>schema_version</code> <code>generated_at</code> <code>view</code> <code>no</code> <code>key</code> <code>status</code> <code>artifacts[]</code> <code>criteria</code> <code>prereg_sha256</code> <code>checks[]</code> <code>missing[]</code> <code>gate_passed</code> <code>owner</code> <code>block</code>']);
  e.push(['schema_version', esc((st && st.schema_version) ? String(st.schema_version) : DASH)]);
  e.push([zh('msg.checked.at'), esc((st && st.generated_at) ? bjTime(st.generated_at) : DASH)]);
  e.push(['key', esc((st && st.key) ? String(st.key) : DASH)]);
  e.push([zh('d.prereg'), '<code>' + esc((st && st.prereg_sha256) ? String(st.prereg_sha256) : DASH) + '</code>']);
  e.push([zh('msg.ref.path'), esc((st && st.prereg_doc) ? String(st.prereg_doc) : DASH)]);
  e.push([zh('d.status.reason'), esc((st && st.status_reason) ? String(st.status_reason) : zh('step.grid.noreason'))]);
  e.push(['view', esc((st && st.view) ? String(st.view) : DASH)]);
  if (st && st.cache && typeof st.cache === 'object') e.push(['cache', esc('hit=' + String(st.cache.hit) + ' ttl_ms=' + String(st.cache.ttl_ms) + ' compute_ms=' + String(st.cache.compute_ms))]);
  return techTail('step-' + ((st && st.no !== undefined) ? st.no : 'x'), e, null, 'fold.more');
}
function stepDetailHtml(st, opt) {
  const no = num(st && st.no);
  let h = kv(zh('d.status'), chip(st && st.status) + ((st && st.status_reason) ? ' <span class="meta">' + esc(zhf('d.status.reason', String(st.status_reason))) + '</span>' : ''));
  h += sec(zh('d.artifacts')) + artsHtml(st);
  h += sec(zh('d.criteria')) + critHtml(st);
  h += sec(zh('d.missing')) + missingHtml(st);
  h += kv(zh('d.gate'), gateHtml(st));
  h += kv(zh('d.owner'), esc((st && st.owner) ? String(st.owner) : zh('d.owner.unknown')));
  const sf = Array.isArray(st && st.signed_fields) ? st.signed_fields : [];
  if (sf.length) h += kv(zh('d.gate'), esc(zhf('d.signed', sf.length)) + ' ' + sf.map(function (x) {
    return '<span class="stt ' + (x && x.signed === true ? 'vok' : 'vbad') + '">' + esc((x && x.key) ? String(x.key) : DASH) + '</span>';
  }).join(' '));
  h += sec(zh('d.checks')) + checksHtml(st);
  h += blockHtml(no, st && st.block, opt);
  h += techDetail(st);
  return h;
}
/* ═══ 折进格内的原有块（6/7/11/12）═══
   格内先给一行主视图（人一眼要看的），明细一律默认折叠：
     6 选池漏斗 / 7 参数总表 / 11 裁决（主视图只显示「独立复现过没」）/ 12 成本曲线·持仓与收益 */
function naline(txt) { return '<div class="na">' + esc(txt) + '</div>'; }
function blockHtml(no, blk, opt) {
  const d = blockData(blk);
  if (no === 6) return (d === null ? naline(zh('f.none')) : headFunnel(d)) + fold('funnel', zh('fold.funnel'), d === null ? '' : bodyFunnel(d));
  if (no === 7) return paramsBlockHtml(d, opt && opt.p7);
  if (no === 11) return (d === null ? naline(zh('v.none')) : headVerdict(d)) + fold('verdict', zh('fold.verdict'), d === null ? '' : bodyVerdict(d));
  if (no === 12) return (d === null ? naline(zh('c.none')) : headCost(d)) + fold('cost-breakdown', zh('fold.cost'), d === null ? '' : bodyCost(d));
  return '';
}
function stageTable(f) {
  let mx = null;
  ['all', 'l1', 'l2', 'main', 'watch'].forEach(function (k) { const n = num(f[k]); if (n !== null && (mx === null || n > mx)) mx = n; });
  let h = '<table class="dt"><thead><tr><th>' + esc(zh('f.stage.all')) + '</th><th>' + esc(zh('msg.batch.count')) + '</th></tr></thead><tbody>';
  [['all', 'f.stage.all'], ['l1', 'f.stage.l1'], ['l2', 'f.stage.l2'], ['main', 'f.stage.main'], ['watch', 'f.stage.watch']].forEach(function (p) {
    const n = num(f[p[0]]);
    const w = (n === null || mx === null || mx <= 0) ? 0 : Math.max(2, n / mx * 100);
    h += '<tr data-stage="' + esc(p[0]) + '"><td>' + esc(zh(p[1])) + '</td><td>'
      + (n === null ? '<span class="meta">' + esc(zh('step.grid.noreason')) + '</span>'
        : '<span class="bar"><i style="width:' + w.toFixed(1) + '%;background:var(--blue)"></i></span>' + esc(fmt(n)))
      + '</td></tr>';
  });
  return h + '</tbody></table>';
}
function headFunnel(d) {
  const un = num(d.universe_n), pc = num(d.n_pass_c1_c3);
  let h = kv(zh('f.universe'), (un === null ? '<span class="meta">' + esc(zh('f.universe.none')) + '</span>' : '<b>' + esc(fmt(un)) + '</b>'));
  if (pc !== null) h += kv(zh('f.pass'), '<b>' + esc(fmt(pc)) + '</b>');
  if (d.as_of) h += kv(zh('f.asof'), esc(bjTime(d.as_of)));
  return h;
}
function bodyFunnel(d) {
  let h = '';
  if (d.universe_name) h += '<div class="meta">' + esc(String(d.universe_name)) + '</div>';
  const f = (d.funnel && typeof d.funnel === 'object') ? d.funnel : null;
  h += (f === null) ? '<div class="meta">' + esc(zh('f.none')) + '</div>' : stageTable(f);
  const cr = (d.criteria && typeof d.criteria === 'object') ? d.criteria : null;
  if (cr !== null) {
    h += sec(zh('f.criteria'));
    Object.keys(cr).forEach(function (k) { h += '<div class="li"><code>' + esc(k) + '</code> ' + esc(String(cr[k])) + '</div>'; });
  }
  const dr = (d.dropped && typeof d.dropped === 'object') ? d.dropped : null;
  if (dr !== null) {
    h += sec(zh('f.dropped'));
    Object.keys(dr).forEach(function (k) { h += '<div class="li"><code>' + esc(k) + '</code> ' + esc(String(dr[k])) + '</div>'; });
  }
  if (d.funnel_source) h += kv(zh('f.source'), '<span class="meta">' + esc(String(d.funnel_source)) + '</span>');
  return h;
}
function headParams(d) {
  const rows = Array.isArray(d.rows) ? d.rows : null;
  const md = Array.isArray(d.md_rows) ? d.md_rows : null;
  /* 折叠态 rows/md_rows 为 null：行数改读汇总字段 rows_total / table_md_rows（后端折叠时仍下发）
     ⇒ 不再落「没有原因」占位；展开态 rows 为数组时按数组长度，两条路同一行数字口径一致。 */
  const rn = (rows !== null) ? rows.length : num(d.rows_total);
  const mdn = (md !== null) ? md.length : num(d.table_md_rows);
  let h = kv(zh('p.total'), (rn === null ? '<span class="meta">' + esc(zh('step.grid.noreason')) + '</span>' : '<b>' + esc(zhf('p.rows', fmt(rn))) + '</b>')
    + ' · ' + esc(zhf('p.signed', fmt(d.signed_true), fmt(d.signed_false), fmt(d.signed_null))));
  h += kv('', esc(zhf('p.mdrows', mdn === null ? zh('step.grid.noreason') : fmt(mdn)))
    + ' · ' + esc(zhf('p.claimed', num(d.claimed_rows_in_requirement) === null ? zh('step.grid.noreason') : fmt(d.claimed_rows_in_requirement))));
  if (d.claimed_rows_note) h += '<div class="meta">' + esc(String(d.claimed_rows_note)) + '</div>';
  return h;
}
/* ── 第 7 步「参数总表」：默认折叠（后端只给汇总，rows/md_rows=null）；
   点「展开参数总表」才带 expand=1 再拉一次，全表复用下方 bodyParams 同一套表格逻辑（不另写一套）。
   展开态只取一次、可收起；切策略/刷新按懒加载纪律作废（见 data.js expandStep7）。
   后端未折叠（rows 为数组）时就地按老路直接渲染 ⇒ 向后兼容。 ── */
function p7Folded(d) {
  if (d.rows_reason === 'folded_use_expand_1') return true;
  if (d.md_rows_reason === 'folded_use_expand_1') return true;
  return !Array.isArray(d.rows) && num(d.rows_total) !== null;
}
function paramsBlockHtml(d, o) {
  if (d === null) return naline(zh('p.none'));
  const st = (o && typeof o === 'object') ? o : {};
  const h = headParams(d) + paramsFoldInfoHtml(d);
  if (st.st === 'ok' && st.data && typeof st.data === 'object') {
    const ed = blockData(st.data.block);
    if (ed !== null && Array.isArray(ed.rows)) {
      return h + fold('params-table', zh('fold.params'), bodyParams(ed)) + paramsFoldActionHtml('collapse');
    }
  }
  if (st.st === 'loading') return h + paramsFoldActionHtml('loading');
  if (st.st === 'fail') {
    const msg = (st.msg === undefined || st.msg === null || String(st.msg) === '') ? zh('p.fold.fail') : String(st.msg);
    return h + '<div class="na">' + esc(msg) + '</div>' + paramsFoldActionHtml('idle');
  }
  if (!p7Folded(d)) return h + fold('params-table', zh('fold.params'), bodyParams(d));
  return h + paramsFoldActionHtml('idle');
}
/* 「齐不齐」（表＝镜像 / 全签）＋「缺哪些」（未签键名，可折叠）——三值都给，判不出就明说判不出 */
function paramsFoldInfoHtml(d) {
  const rt = num(d.rows_total), mdr = num(d.table_md_rows);
  const eq = (d.rows_eq_mirror === true) ? true : ((d.rows_eq_mirror === false) ? false : null);
  const all = (d.all_rows_signed === true) ? true : ((d.all_rows_signed === false) ? false : null);
  const uk = Array.isArray(d.unsigned_keys) ? d.unsigned_keys : null;
  let h = kv(zh('p.mirror'), eq === null ? '<span class="meta">' + esc(zh('p.mirror.unknown')) + '</span>'
    : (eq ? '<span class="vok">' + esc(zhf('p.mirror.eq', fmt(rt), fmt(mdr))) + '</span>'
      : '<span class="vbad">' + esc(zhf('p.mirror.ne', fmt(rt), fmt(mdr))) + '</span>'));
  h += kv(zh('p.allsigned'), all === null ? '<span class="meta">' + esc(zh('p.allsigned.unknown')) + '</span>'
    : (all ? '<span class="vok">' + esc(zh('p.allsigned.yes')) + '</span>'
      : '<span class="vbad">' + esc(zh('p.allsigned.no')) + '</span>'));
  if (uk === null) h += '<div class="meta">' + esc(zh('p.unsigned.unknown')) + '</div>';
  else if (!uk.length) h += '<div class="meta">' + esc(zh('p.unsigned.none')) + '</div>';
  else {
    let b = '';
    uk.forEach(function (k) { b += '<tr data-unsigned="' + esc(String(k)) + '"><td><code>' + esc(String(k)) + '</code></td></tr>'; });
    h += fold('params-unsigned', zhf('p.unsigned.fold', fmt(uk.length)),
      '<table class="dt"><thead><tr><th>' + esc(zh('p.unsigned.key')) + '</th></tr></thead><tbody>' + b + '</tbody></table>');
  }
  return h;
}
/* 展开/收起控件（纯 DOM 事件，data.js 接线；按钮文案一律取自 schema.js） */
function paramsFoldActionHtml(state) {
  if (state === 'loading') return '<div class="meta" id="p7-foldnote">' + esc(zh('p.fold.loading')) + '</div>'
    + '<span class="btn" id="p7-expand" data-p7="expand" role="button" tabindex="0" aria-busy="true">' + esc(zh('p.fold.loading')) + '</span>';
  if (state === 'collapse') return '<div class="meta" id="p7-foldnote">' + esc(zh('p.fold.expanded')) + '</div>'
    + '<span class="btn" id="p7-expand" data-p7="collapse" role="button" tabindex="0" aria-expanded="true">' + esc(zh('p.fold.collapse')) + '</span>';
  return '<div class="meta" id="p7-foldnote">' + esc(zh('p.fold.hint')) + '</div>'
    + '<span class="btn" id="p7-expand" data-p7="expand" role="button" tabindex="0" aria-expanded="false">' + esc(zh('p.fold.btn')) + '</span>';
}
function bodyParams(d) {
  const rows = Array.isArray(d.rows) ? d.rows : null;
  const md = Array.isArray(d.md_rows) ? d.md_rows : null;
  let h = '';
  if (rows !== null) {
    let b = '';
    rows.forEach(function (x) {
      const sg = (x && x.signed === true) ? '<span class="vok">' + esc(zh('p.signed.true')) + '</span>'
        : ((x && x.signed === false) ? '<span class="vbad">' + esc(zh('p.signed.false')) + '</span>'
          : '<span class="vthr">' + esc(zh('p.signed.none')) + '</span>');
      const v = (x && x.value !== undefined && x.value !== null) ? String(x.value) : plusReason(x);
      b += '<tr data-param="' + esc((x && x.key) ? String(x.key) : DASH) + '"><td><code>' + esc((x && x.key) ? String(x.key) : DASH) + '</code></td>'
        + '<td>' + esc(v) + '</td><td>' + esc((x && x.unit) ? String(x.unit) : '') + '</td><td>' + sg + '</td>'
        + '<td><span class="meta">' + esc((x && x.source) ? String(x.source) : zh('step.grid.noreason')) + '</span></td></tr>';
    });
    h += '<details class="fold"><summary>' + esc(zhf('p.rows.fold', fmt(rows.length))) + '</summary>'
      + '<table class="dt"><thead><tr><th>' + esc(fieldName('rule_id')) + '</th><th>' + esc(fieldName('value')) + '</th><th>' + esc(fieldName('unit')) + '</th><th>' + esc(fieldName('signed')) + '</th><th>' + esc(fieldName('params_ref')) + '</th></tr></thead><tbody>' + b + '</tbody></table></details>';
  }
  if (md !== null) {
    let b = '';
    md.forEach(function (x) {
      b += '<tr data-param="' + esc((x && x.key) ? String(x.key) : DASH) + '"><td><code>' + esc((x && x.key) ? String(x.key) : DASH) + '</code></td>'
        + '<td>' + esc((x && x.meaning) ? String(x.meaning) : zh('step.grid.noreason')) + '</td>'
        + '<td>' + esc((x && x.default !== undefined && x.default !== null) ? String(x.default) : zh('step.grid.noreason')) + '</td>'
        + '<td>' + esc((x && x.range) ? String(x.range) : zh('step.grid.noreason')) + '</td>'
        + '<td>' + esc((x && x.signer) ? String(x.signer) : zh('step.grid.noreason')) + '</td>'
        + '<td>' + esc((x && x.consumer) ? String(x.consumer) : zh('step.grid.noreason')) + '</td></tr>';
    });
    h += '<details class="fold"><summary>' + esc(zhf('p.md.fold', fmt(md.length))) + '</summary>'
      + '<table class="dt"><thead><tr><th>' + esc(fieldName('rule_id')) + '</th><th>' + esc(zh('p.md.meaning')) + '</th><th>default</th><th>range</th><th>' + esc(fieldName('signed')) + '</th><th>' + esc(zh('msg.ref.path')) + '</th></tr></thead><tbody>' + b + '</tbody></table></details>';
  }
  return h;
}
function plusReason(x) {
  const r = (x && x.reason) ? String(x.reason) : zh('step.grid.noreason');
  return zhf('d.missing.nodata', r);
}
function headVerdict(d) {
  const total = num(d.total), rep = num(d.independently_reproduced), jf = num(d.judge_filled);
  let h = kv(zh('v.main'), '<b>' + esc(zhf('v.repro', rep === null ? zh('step.grid.noreason') : fmt(rep), total === null ? zh('step.grid.noreason') : fmt(total))) + '</b>');
  h += kv('', esc(zhf('v.judge', jf === null ? zh('step.grid.noreason') : fmt(jf), total === null ? zh('step.grid.noreason') : fmt(total)))
    + (d.judge_filled_reason ? ' <span class="meta">reason=' + esc(String(d.judge_filled_reason)) + '</span>' : ''));
  if (d.note) h += '<div class="meta">' + esc(String(d.note)) + '</div>';
  return h;
}
function bodyVerdict(d) {
  const total = num(d.total), di = num(d.doc_id_filled);
  let h = kv('', esc(zhf('v.docid', di === null ? zh('step.grid.noreason') : fmt(di), total === null ? zh('step.grid.noreason') : fmt(total))));
  const rd = Array.isArray(d.rows_detail) ? d.rows_detail : null;
  if (rd !== null && rd.length) {
    let b = '';
    rd.forEach(function (x) {
      const j = (x && x.judge !== undefined && x.judge !== null && String(x.judge) !== '') ? esc(String(x.judge)) : '<span class="meta">' + esc(zh('v.judge.miss')) + '</span>';
      const sh = sha8(x && x.verdict_doc_sha256);
      b += '<tr data-verdict="' + esc((x && x.verdict_id) ? String(x.verdict_id) : DASH) + '"><td><code>' + esc((x && x.verdict_id) ? String(x.verdict_id) : DASH) + '</code></td>'
        + '<td>' + esc((x && x.date) ? String(x.date) : zh('step.grid.noreason')) + '</td>'
        + '<td>' + esc((x && x.title) ? String(x.title) : DASH) + '</td><td>' + j + '</td>'
        + '<td>' + (sh === null ? '<span class="meta">' + esc(zh('step.grid.noreason')) + '</span>' : '<code>' + esc(sh) + '</code>') + '</td>'
        + '<td><span class="meta">' + esc((x && x.doc_path) ? String(x.doc_path) : DASH) + '</span></td></tr>';
    });
    h += '<details class="fold"><summary>' + esc(zhf('v.rows.fold', fmt(rd.length))) + '</summary>'
      + '<table class="dt"><thead><tr><th>' + esc(fieldName('rule_id')) + '</th><th>date</th><th>title</th><th>' + esc(zh('msg.verdict.judge')) + '</th><th>' + esc(zh('msg.ref.sha')) + '</th><th>' + esc(zh('msg.ref.path')) + '</th></tr></thead><tbody>' + b + '</tbody></table></details>';
  }
  return h;
}
function curveTable(d) {
  const cc = Array.isArray(d.cost_curve) ? d.cost_curve : null;
  if (cc === null || !cc.length) return '<div class="na">' + esc(zhf('c.curve.none', (d.cost_curve_reason) ? String(d.cost_curve_reason) : zh('step.grid.noreason'))) + '</div>';
  const col = function (v, dp) { const s = fmt(v, dp); return s === null ? '<span class="meta">' + esc(zh('step.grid.noreason')) + '</span>' : esc(s); };
  let b = '';
  cc.forEach(function (x) {
    b += '<tr data-pool="' + esc((x && x.pool) ? String(x.pool) : DASH) + '"><td><code>' + esc((x && x.pool) ? String(x.pool) : DASH) + '</code></td>'
      + '<td>' + col(x && x.fee_usd, 2) + '</td><td>' + col(x && x.boundary_usd, 2) + '</td><td>' + col(x && x.ticket_usd, 2) + '</td>'
      + '<td>' + col(x && x.gas_usd, 2) + '</td><td>' + col(x && x.net_usd, 2) + '</td><td>' + col(x && x.net_on_principal, 4) + '</td></tr>';
  });
  return '<table class="dt"><thead><tr><th>' + esc(zh('c.pool')) + '</th><th>' + esc(zh('c.fee')) + '</th><th>' + esc(zh('c.boundary')) + '</th><th>' + esc(zh('c.ticket')) + '</th><th>' + esc(zh('c.gas')) + '</th><th>' + esc(zh('c.net')) + '</th><th>' + esc(zh('c.net.principal')) + '</th></tr></thead><tbody>' + b + '</tbody></table>';
}
function headCost(d) {
  const cc = Array.isArray(d.cost_curve) ? d.cost_curve : null;
  const pl = num(d.positions_ledger_lines);
  let h = kv(zh('c.curve'), cc === null ? '<span class="meta">' + esc(zhf('c.curve.none', (d.cost_curve_reason) ? String(d.cost_curve_reason) : zh('step.grid.noreason'))) + '</span>'
    : '<b>' + esc(zhf('p.rows', fmt(cc.length))) + '</b>');
  h += kv(zh('c.positions'), (pl === null ? '<span class="meta">' + esc(zh('step.grid.noreason')) + '</span>'
    : esc(zhf('c.positions.zero', fmt(pl), (d.positions_reason) ? String(d.positions_reason) : zh('step.grid.noreason')))));
  if (d.equity_curve === true) h += '<div>' + esc(zh('c.equity.yes')) + '</div>';
  else h += '<div class="meta">' + esc(zhf('c.equity.no', (d && d.equity_curve_reason) ? String(d.equity_curve_reason) : zh('step.grid.noreason'))) + '</div>';
  return h;
}
function bodyCost(d) {
  let h = curveTable(d);
  if (Array.isArray(d.cost_items) && d.cost_items.length) h += '<div class="meta">' + d.cost_items.map(function (k) { return '<code>' + esc(String(k)) + '</code>'; }).join(' ') + '</div>';
  const cd = S.card && S.card.data;
  h += sec(zh('c.card.src'));
  h += cd ? costHtml(cd) : '<div class="meta">' + esc(zh('c.card.src')) + '</div>';
  return h;
}
/* ═══ 策略清单（顶部，来自 /api/strategy/list） ═══ */
function cardListLine(row) {
  const dn = (row && row.display_name !== undefined && row.display_name !== null && String(row.display_name) !== '') ? String(row.display_name)
    : ((row && row.strategy_id) ? String(row.strategy_id) : DASH);
  const pc = num(row && row.pools_count);
  const pools = (pc === null) ? zhf('strat.pools.unset', (row && row.status_reason) ? String(row.status_reason) : zh('step.grid.noreason')) : fmt(pc);
  const pr = sha8(row && row.prereg_sha256);
  const prereg = (pr === null) ? zhf('strat.prereg.unset', (row && row.prereg_reason) ? String(row.prereg_reason) : zh('step.grid.noreason'))
    : '<code>' + esc(pr) + '</code>' + ((row && row.prereg_doc) ? ' ' + esc(String(row.prereg_doc)) : '');
  let card;
  if (row && row.has_card === true) card = zh('strat.card.yes') + ((row.card_strategy_id) ? ' → ' + esc(String(row.card_strategy_id)) : '');
  else if (row && row.has_card === false) card = zhf('strat.card.no', (row.has_card_reason) ? String(row.has_card_reason) : zh('step.grid.noreason'));
  else card = zh('strat.card.loading');
  const st = (row && row.status !== undefined && row.status !== null && String(row.status) !== '') ? String(row.status)
    : zhf('strat.status.unset', (row && row.status_reason) ? String(row.status_reason) : zh('step.grid.noreason'));
  return zhf('strat.row', esc(dn), pools, prereg, card) + ' <span class="meta">status=' + esc(st) + '</span>';
}
/* ═══ strategy card — 顶部折叠，点开才拉 ═══ */
function rCardHead(d, root) {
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
  out.push([zh('msg.checked.at'), bjTime(d && d.generated_at ? d.generated_at : new Date())]);
  return out;
}
/* ═══ cost four items (folded into step 12) ═══ */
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
/* ═══ red lines (8 rows) — folded into the strategy card ═══ */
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
    [zh('msg.ref.path'), esc(d && d.prereg_doc ? String(d.prereg_doc) : DASH)]
  ];
}
/* ═══ supplement row (card) ═══ */
function supplementHtml(d) {
  const arr = (d && Array.isArray(d.supplement)) ? d.supplement.filter(function (x) { return x && x.key === SUP_KEY; }) : [];
  const it = arr.length ? arr[0] : null;
  const v = it ? num(it.value) : null;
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
function skeletonHtml() {
  const rows = FIELDS.map(function (f) {
    return row(f.k, null, { name_zh: f.zh, unit: f.u, type: f.type, reason: zh('fb.skeleton'), attrs: 'data-fallback="' + esc(zh('fb.param')) + '"' });
  });
  return '<div class="grp">' + esc(zh('fb.skeleton')) + '</div>' + tableHtml(rows);
}
/* ═══ 策略原貌（as-is 规则清单）· 逐字渲染接口，零硬编码 ═══
   数据来源：GET /api/strategy/as-is?strategy_id=<sid>（点开入口才拉）。
   本段不写任何规则文本/规则值/阈值数字/模块标题：模块 title_zh、规则 text_zh、
   value/unit、source、source_ref、action_owner、note、unknown_items 全部取自入参 d。
   §C 唯一例外 = 来源标签配色键（SCHEMA.asis_source_class）。 ═══ */
const SRC_CLS = SCHEMA.asis_source_class;
function srcEnum() { return Object.keys(SRC_CLS); }
/* 配色键 -> class；枚举外的来源值一律走中性虚线样式（不猜、不翻译） */
function srcCls(v) { const k = (v === undefined || v === null) ? '' : String(v); return SRC_CLS[k] || 'st-na'; }
function asisStatusLabel(st) {
  if (st === 'ok') return zh('asis.status.ok');
  if (st === 'partial') return zh('asis.status.partial');
  if (st === 'unknown') return zh('asis.status.unknown');
  return zhf('asis.status.raw', st);
}
function txt(v) { return (v === undefined || v === null) ? '' : String(v); }
function cellOrDash(v) { const t = txt(v); return t === '' ? DASH : t; }
function asisItemHtml(it) {
  const o = (it && typeof it === 'object') ? it : {};
  const id = txt(o.id);
  const src = txt(o.source);
  const ref = txt(o.source_ref);
  const unit = txt(o.unit);
  const val = (o.value === undefined || o.value === null || o.value === '') ? null : o.value;
  const valHtml = (val === null)
    ? '<span class="meta">' + esc(zh('asis.value.none')) + '</span>'
    : esc(String(val)) + (unit === '' ? '' : ' <span class="meta">' + esc(unit) + '</span>');
  const srcHtml = (src === '' ? esc(DASH)
    : '<span class="srctag ' + srcCls(src) + '" data-source="' + esc(src) + '">' + esc(src) + '</span>')
    + (ref === '' ? '' : '<div class="meta" data-source-ref="' + esc(ref) + '">' + esc(zhf('asis.row.ref', ref)) + '</div>');
  const extra = [];
  if (id !== '') extra.push(zhf('asis.row.id', id));
  if (txt(o.basis_zh) !== '') extra.push(zhf('asis.row.basis', txt(o.basis_zh)));
  if (txt(o.decided_by) !== '') extra.push(zhf('asis.row.decided', txt(o.decided_by)));
  return '<tr data-item-id="' + esc(id) + '" data-source="' + esc(src) + '" data-owner="' + esc(txt(o.action_owner)) + '">'
    + '<td>' + esc(cellOrDash(o.text_zh)) + (extra.length ? '<div class="hint">' + esc(extra.join(' · ')) + '</div>' : '') + '</td>'
    + '<td>' + valHtml + '</td>'
    + '<td>' + srcHtml + '</td>'
    + '<td>' + esc(cellOrDash(o.action_owner)) + '</td></tr>';
}
function asisModuleHtml(key, m) {
  const mod = (m && typeof m === 'object') ? m : {};
  const items = Array.isArray(mod.items) ? mod.items : [];
  const st = statusRaw(mod.status);
  const title = (txt(mod.title_zh) === '') ? String(key) : txt(mod.title_zh);
  let h = '<div class="mod" data-module="' + esc(String(key)) + '" data-status="' + esc(st) + '">'
    + '<div class="modhd">' + esc(title) + ' <span class="chip" data-status="' + esc(st) + '">' + esc(asisStatusLabel(st)) + '</span>'
    + ' <span class="meta">' + esc(zhf('asis.mod.items', items.length)) + '</span></div>';
  if (txt(mod.note) !== '') h += '<div class="hint" data-module-note="1">' + esc(zhf('asis.note', txt(mod.note))) + '</div>';
  if (!items.length) return h + '<div class="na">' + esc(zh('asis.mod.noitems')) + '</div></div>';
  return h + '<table class="dt"><thead><tr><th>' + esc(zh('asis.col.rule')) + '</th><th>' + esc(zh('col.value'))
    + '</th><th>' + esc(zh('asis.col.source')) + '</th><th>' + esc(zh('asis.col.owner')) + '</th></tr></thead><tbody>'
    + items.map(asisItemHtml).join('') + '</tbody></table></div>';
}
/* 未知项专区：unknown_items[] 逐条给 module / id / reason / basis */
function asisUnknownHtml(d, mods) {
  const un = Array.isArray(d.unknown_items) ? d.unknown_items : [];
  let h = sec(zhf('asis.sect.unknown', un.length));
  if (!un.length) return h + naline(zh('asis.mod.noitems'));
  const rows = un.map(function (x) {
    const o = (x && typeof x === 'object') ? x : {};
    const k = txt(o.module);
    const mm = (mods && mods[k] && txt(mods[k].title_zh) !== '') ? txt(mods[k].title_zh) : k;
    return '<tr data-unknown-module="' + esc(k) + '" data-unknown-id="' + esc(txt(o.id)) + '">'
      + '<td>' + esc(cellOrDash(mm)) + '</td><td>' + esc(cellOrDash(o.id)) + '</td>'
      + '<td>' + esc(cellOrDash(o.reason)) + '</td><td>' + esc(cellOrDash(o.basis)) + '</td></tr>';
  }).join('');
  return h + '<table class="dt"><thead><tr><th>' + esc(zh('asis.col.module')) + '</th><th>' + esc(zh('asis.unk.id'))
    + '</th><th>' + esc(zh('asis.unk.why')) + '</th><th>' + esc(zh('asis.unk.basis')) + '</th></tr></thead><tbody>' + rows + '</tbody></table>';
}
/* 只读提取源（sources_index）：文件 / sha256 / 行段 / 用途，全来自接口 */
function asisSourcesHtml(d) {
  const sx = Array.isArray(d.sources_index) ? d.sources_index : [];
  if (!sx.length) return '';
  const rows = sx.map(function (x) {
    const o = (x && typeof x === 'object') ? x : {};
    const ln = Array.isArray(o.lines_used) ? o.lines_used.map(function (r) {
      return Array.isArray(r) ? r.map(function (n) { return txt(n); }).join('-') : txt(r);
    }).join(', ') : '';
    return '<tr><td>' + esc(cellOrDash(o.file)) + '</td><td><code>' + esc(cellOrDash(o.sha256))
      + '</code></td><td>' + esc(cellOrDash(o.role)) + '</td><td>' + esc(ln) + '</td></tr>';
  }).join('');
  return '<details class="tech" data-block="asis-sources"><summary>' + esc(zhf('asis.sect.src', sx.length)) + '</summary>'
    + '<table class="dt"><thead><tr><th>' + esc(zh('asis.col.file')) + '</th><th>' + esc(zh('asis.col.sha'))
    + '</th><th>' + esc(zh('asis.col.role')) + '</th><th>' + esc(zh('asis.col.lines')) + '</th></tr></thead><tbody>'
    + rows + '</tbody></table></details>';
}
/* 原貌主视图：13 模块（缺内容模块仍显示 + note）＋ 未知项专区 ＋ 提取源 */
function asisHtml(d) {
  const mods = (d && typeof d.modules === 'object' && d.modules) ? d.modules : null;
  const keys = mods ? Object.keys(mods) : [];
  let nItems = 0;
  keys.forEach(function (k) {
    nItems += (mods[k] && Array.isArray(mods[k].items)) ? mods[k].items.length : 0;
  });
  const name = (txt(d && d.display_name) === '') ? txt(d && d.strategy_id) : txt(d.display_name);
  let h = '<div class="meta" data-flag="asis-identity" data-strategy="' + esc(txt(d && d.strategy_id))
    + '" data-generated="' + esc(txt(d && d.generated_at)) + '">' + esc(zhf('asis.meta', cellOrDash(name), bjTime(d && d.generated_at))) + '</div>';
  h += sec(zhf('asis.sect.rules', keys.length, nItems));
  h += keys.map(function (k) { return asisModuleHtml(k, mods[k]); }).join('');
  h += asisUnknownHtml(d, mods);
  h += asisSourcesHtml(d);
  return h;
}
/* ═══ 回放结果（第 8 格内 · 数据点开该格才拉 · GET 只读）══════════════════════
   取值纪律：判词 / 窗口 / 池数 / 格数 / BNB 价 / 本金 / 半宽 / 预注册指纹 /
   成本四项与净额 / HOLD 对照 / 每格循环数 / 两份报告口径 —— **一律逐字取自入参 j**，
   本段不写任何业务数值、池地址、日期（唯一数字常量 = 显示小数位 RDP）。
   成本四项带符号展示：接口 cost_breakdown.items[].sign 为「+」→ 取原值符号；
   为「-」→ 取幅度负号；使页面「四项带符号求和 ＝ 净额」直观成立。
   原值另挂行内 data-* 属性（JSON 原样字符串），供逐格精确核验（禁前端四舍五入再算）。 */
const RDP = 6;                                  /* 显示小数位（展示精度，非业务数值） */
function rSigned(v, sign) {
  const n = num(v); if (n === null) return null;
  const x = (String(sign) === '-') ? -n : n;   /* 接口 items[].sign 是「对该项取正/负」，逐字照做（禁再取幅度） */
  return (x < 0 ? '-' : '+') + Math.abs(x).toFixed(RDP);
}
function rPlain(v) {
  const n = num(v); if (n === null) return null;
  return (n < 0 ? '-' : '') + Math.abs(n).toFixed(RDP);
}
function rRaw(v) { return esc(JSON.stringify(v === undefined ? null : v)); }
function rReason(o) {
  if (o && o.note !== undefined && o.note !== null && String(o.note) !== '') return String(o.note);
  if (o && o.cycles_detail_reason !== undefined && o.cycles_detail_reason !== null && String(o.cycles_detail_reason) !== '') return String(o.cycles_detail_reason);
  return zh('replay.reason.none');
}
function rMissTxt(reason) {
  const r = (reason === undefined || reason === null || String(reason) === '') ? zh('replay.reason.none') : String(reason);
  return '<span class="meta">' + esc(zhf('replay.miss.tpl', r)) + '</span>';
}
function rCostCols(cb) {
  const it = (cb && Array.isArray(cb.items)) ? cb.items : [];
  const out = [];
  it.forEach(function (x) {
    if (out.length >= 4) return;
    out.push({ key: (x && x.key) ? String(x.key) : ('#' + (out.length + 1)),
      label: (x && x.label_zh) ? String(x.label_zh) : zh('replay.col.item'),
      sign: (x && x.sign) ? String(x.sign) : '+' });
  });
  return out;
}
function rPoolCell(o) {
  const tag = (o.tag !== undefined && o.tag !== null && String(o.tag) !== '') ? String(o.tag)
    : ((o.pool !== undefined && o.pool !== null) ? String(o.pool) : DASH);
  const nm = (o.name !== undefined && o.name !== null && String(o.name) !== '') ? String(o.name) : null;
  const grp = (o.group !== undefined && o.group !== null && String(o.group) !== '') ? String(o.group) : null;
  const sub = [nm, grp].filter(function (x) { return x !== null; }).join(' · ');
  return '<td>' + esc(tag) + (sub === '' ? '' : '<div class="meta">' + esc(sub) + '</div>') + '</td>';
}
function rCostCells(o, cols, reason) {
  return cols.map(function (c) {
    const s = rSigned(o[c.key], c.sign);
    return '<td data-cost="' + esc(c.key) + '" data-sign="' + esc(c.sign) + '">'
      + (s === null ? rMissTxt(reason) : esc(s)) + '</td>';
  }).join('');
}
function rGridTable(rows, cols, id, flag) {
  let b = '';
  rows.forEach(function (r) {
    const o = (r && typeof r === 'object') ? r : {};
    const v = (o.variant !== undefined && o.variant !== null && String(o.variant) !== '') ? String(o.variant) : DASH;
    const kind = (o.row_kind !== undefined && o.row_kind !== null) ? String(o.row_kind) : DASH;
    const rsn = rReason(o);
    const net = rPlain(o.net_usd);
    b += '<tr ' + esc(flag) + '="1" data-row-kind="' + esc(kind) + '" data-variant="' + esc(v) + '"'
      + ' data-fee_usd="' + rRaw(o.fee_usd) + '" data-boundary_usd="' + rRaw(o.boundary_usd) + '"'
      + ' data-ticket_usd="' + rRaw(o.ticket_usd) + '" data-gas_usd="' + rRaw(o.gas_usd) + '"'
      + ' data-net_usd="' + rRaw(o.net_usd) + '">'
      + rPoolCell(o) + '<td>' + esc(v) + '</td>' + rCostCells(o, cols, rsn)
      + '<td data-cost="net">' + (net === null ? rMissTxt(rsn) : esc(net)) + '</td></tr>';
  });
  const head = [zh('replay.col.pool'), zh('replay.col.variant')]
    .concat(cols.map(function (c) { return c.label; })).concat([zh('replay.col.net')]);
  return '<table class="dt" id="' + esc(id) + '" data-replay-rows="' + esc(String(rows.length)) + '"><thead><tr>'
    + head.map(function (x) { return '<th>' + esc(x) + '</th>'; }).join('') + '</tr></thead><tbody>' + b + '</tbody></table>';
}
function rCyclesTable(j) {
  const c = (j && j.cycles && typeof j.cycles === 'object') ? j.cycles : null;
  const rows = (c && Array.isArray(c.rows)) ? c.rows : null;
  if (rows === null) return naline(zh('replay.grid.none'));
  let b = '';
  rows.forEach(function (r) {
    const o = (r && typeof r === 'object') ? r : {};
    const v = (o.variant !== undefined && o.variant !== null && String(o.variant) !== '') ? String(o.variant) : DASH;
    const tag = (o.pool !== undefined && o.pool !== null && String(o.pool) !== '') ? String(o.pool) : DASH;
    const rsn = rReason(o);
    const iv = function (x) { const n = num(x); return n === null ? rMissTxt(rsn) : esc(String(n)); };
    const dur = num(o.cycle_dur_med_s);
    b += '<tr data-cycles-row="1" data-variant="' + esc(v) + '"><td>' + esc(tag) + '</td><td>' + esc(v) + '</td>'
      + '<td>' + iv(o.cycles) + '</td><td>' + iv(o.reopens) + '</td><td>' + iv(o.exits) + '</td>'
      + '<td>' + (dur === null ? rMissTxt(rsn) : esc(String(dur) + ' ' + zh('replay.col.med.unit'))) + '</td></tr>';
  });
  const head = [zh('replay.col.pool'), zh('replay.col.variant'), zh('replay.col.cycles'),
    zh('replay.col.reopens'), zh('replay.col.exits'), zh('replay.col.med')];
  return '<table class="dt" id="replay-cycles" data-replay-rows="' + esc(String(rows.length)) + '"><thead><tr>'
    + head.map(function (x) { return '<th>' + esc(x) + '</th>'; }).join('') + '</tr></thead><tbody>' + b + '</tbody></table>';
}
function rWindowText(w) {
  if (!w || typeof w !== 'object') return DASH;
  const st = (w.start_utc !== undefined && w.start_utc !== null) ? String(w.start_utc) : null;
  const en = (w.end_utc !== undefined && w.end_utc !== null) ? String(w.end_utc) : null;
  if (st !== null && en !== null) {
    const dy = num(w.span_days);
    const bf = (w.block_from !== undefined && w.block_from !== null) ? String(w.block_from) : null;
    const bt = (w.block_to !== undefined && w.block_to !== null) ? String(w.block_to) : null;
    if (bf !== null && bt !== null) return st + ' .. ' + en + zhf('replay.window.blocks', fmt(dy), bf, bt);
    return st + ' .. ' + en + (dy === null ? '' : zhf('replay.window.days', fmt(dy)));
  }
  const hr = num(w.span_hours);
  if (hr !== null) return zhf('replay.window.hours', fmt(hr));
  if (w.raw) return String(w.raw);
  return zhf('replay.window.na', (w.reason ? String(w.reason) : zh('replay.reason.none')), DASH);
}
function rVerdictHtml(j) {
  const v = (j && j.verdict !== undefined && j.verdict !== null && String(j.verdict) !== '') ? String(j.verdict) : null;
  return kv(zh('replay.verdict'), '<b data-flag="replay-verdict">'
    + (v === null ? esc(zh('replay.verdict.none')) : esc(v)) + '</b>');
}
function rMetaHtml(j) {
  const m = (j && j.meta && typeof j.meta === 'object') ? j.meta : {};
  const w = (m.window && typeof m.window === 'object') ? m.window : null;
  const src = (m.bnb_usd_src === undefined || m.bnb_usd_src === null || String(m.bnb_usd_src) === '') ? DASH : String(m.bnb_usd_src);
  let h = sec(zh('replay.meta'));
  h += kv(zh('replay.window'), esc(rWindowText(w)));
  h += kv(zh('replay.pools'), esc(zhf('replay.pools.val', fmt(m.n_pools), fmt(m.coverage_pools))));
  h += kv(zh('replay.rows'), esc(zhf('replay.rows.val', fmt(m.rows_total), fmt(m.rows_variant), fmt(m.rows_aggregate))));
  h += kv(zh('replay.bnb'), esc(zhf('replay.bnb.val', fmt(m.bnb_usd, 4), src)));
  h += kv(zh('replay.principal'), esc(fmt(m.principal, 2) + ' ' + zh('replay.unit.usd')));
  h += kv(zh('replay.half'), esc(zhf('replay.half.val', fmt(m.half_ticks))));
  h += kv(zh('replay.finished'), esc(m.finished_utc ? bjTime(m.finished_utc) : DASH));
  if (m.rows_note_zh) h += '<div class="meta">' + esc(String(m.rows_note_zh)) + '</div>';
  if (m.pool_count_note_zh) h += '<div class="meta">' + esc(String(m.pool_count_note_zh)) + '</div>';
  return h;
}
function rPreregHtml(j) {
  const p = (j && j.prereg && typeof j.prereg === 'object') ? j.prereg : null;
  let h = sec(zh('replay.prereg'));
  if (p === null) return h + naline(zh('replay.prereg.na'));
  const sh = (p.sha256 !== undefined && p.sha256 !== null && String(p.sha256) !== '') ? String(p.sha256) : null;
  let st;
  if (p.match === true) st = '<span class="vok">' + esc(zh('replay.prereg.ok')) + '</span>';
  else if (p.match === false) st = '<span class="vbad">' + esc(zh('replay.prereg.bad')) + '</span>';
  else st = '<span class="meta">' + esc(zh('replay.prereg.na')) + '</span>';
  h += kv(zh('replay.prereg'), (sh === null ? rMissTxt(p.sha256_reason) : '<code>' + esc(sh) + '</code>') + ' ' + st);
  if (p.doc) h += '<div class="meta">' + esc(zhf('replay.prereg.doc', String(p.doc))) + '</div>';
  if (p.report_declared_sha256) h += '<div class="meta">' + esc(zhf('replay.prereg.declared', String(p.report_declared_sha256))) + '</div>';
  return h;
}
function rSourcesHtml(j) {
  const sc = (j && Array.isArray(j.sources_compare)) ? j.sources_compare : [];
  let h = sec(zh('replay.src.sec'));
  if (!sc.length) return h + naline(zh('replay.src.none'));
  let cur = null, leg = null;
  sc.forEach(function (s) {
    const o = (s && typeof s === 'object') ? s : {};
    const auth = (o.is_authoritative === true);
    const sid = (o.source_id !== undefined && o.source_id !== null) ? String(o.source_id) : DASH;
    if (auth) { if (cur === null) cur = o; } else if (leg === null) leg = o;
    h += '<div class="mod" data-report="' + esc(sid) + '" data-authoritative="' + (auth ? 'true' : 'false') + '" data-status="' + (auth ? 'ok' : 'unknown') + '">'
      + '<div class="modhd">' + esc(auth ? zh('replay.src.current') : zh('replay.src.legacy'))
      + ' <span class="srctag st-code" data-source-id="' + esc(sid) + '">' + esc(sid) + '</span>'
      + ' <span class="chip" data-status="' + (auth ? 'done' : 'unknown') + '">' + esc(auth ? zh('replay.src.auth.yes') : zh('replay.src.auth.no')) + '</span></div>'
      + kv(zh('replay.window'), esc(rWindowText(o.window)))
      + kv(zh('replay.pools'), esc(zhf('replay.src.pools', fmt(o.pool_count))))
      + kv(zh('replay.verdict'), '<b data-flag="report-verdict">' + esc((o.verdict === undefined || o.verdict === null) ? DASH : String(o.verdict)) + '</b>')
      + (o.purpose ? '<div class="meta">' + esc(zhf('replay.src.purpose', String(o.purpose))) + '</div>' : '')
      + (o.authority_basis_zh ? '<div class="meta">' + esc(zhf('replay.src.basis', String(o.authority_basis_zh))) + '</div>' : '')
      + '</div>';
  });
  if (leg !== null) h += '<div class="meta" data-flag="replay-note-status">' + esc(zhf('replay.note.status', fmt(leg.pool_count), rWindowText(leg.window))) + '</div>';
  if (cur !== null) h += '<div class="meta" data-flag="replay-note-authority">' + esc(zhf('replay.note.authority', fmt(cur.pool_count), rWindowText(cur.window))) + '</div>';
  return h;
}
function rHoldHtml(j, cols) {
  const hd = (j && j.hold && typeof j.hold === 'object') ? j.hold : null;
  const rows = (hd && Array.isArray(hd.rows)) ? hd.rows : null;
  if (rows === null) return sec(zh('replay.hold.sec.unknown')) + naline(zh('replay.grid.none'));
  let h = sec(zhf('replay.hold.sec', fmt(rows.length)));
  h += rGridTable(rows, cols, 'replay-hold', 'data-hold-row');
  const idn = (hd.identity_signed_cost_items && typeof hd.identity_signed_cost_items === 'object') ? hd.identity_signed_cost_items : null;
  if (idn !== null) h += '<div class="meta" data-flag="replay-hold-identity">'
    + esc(zhf('replay.hold.identity', fmt(idn.rows_passed), fmt(idn.rows_checked))) + '</div>';
  return h;
}
function rCyclesFold(j) {
  const c = (j && j.cycles && typeof j.cycles === 'object') ? j.cycles : null;
  const rows = (c && Array.isArray(c.rows)) ? c.rows : null;
  const label = (rows === null) ? zh('replay.cycles.sec.unknown') : zhf('replay.cycles.sec', fmt(rows.length));
  let inner = '<div class="meta">' + esc((c && c.note_zh) ? String(c.note_zh) : zh('replay.reason.none')) + '</div>';
  inner += (rows === null ? naline(zh('replay.grid.none')) : rCyclesTable(j));
  return fold('replay-cycles', label, inner);
}
function rAllRowInfo(rows) {
  for (let i = 0; i < rows.length; i++) {
    const k = rows[i] && rows[i].row_kind;
    if (k !== undefined && k !== null && String(k) !== 'variant_grid') return { no: i + 1, kind: String(k) };
  }
  return null;
}
function replayHtml(j) {
  const cb = (j && j.cost_breakdown && typeof j.cost_breakdown === 'object') ? j.cost_breakdown : null;
  const cols = rCostCols(cb);
  const g = (j && j.grid && typeof j.grid === 'object') ? j.grid : null;
  const grows = (g && Array.isArray(g.rows)) ? g.rows : null;
  let h = sec(zh('replay.sec'));
  h += rVerdictHtml(j);
  h += rMetaHtml(j);
  h += rPreregHtml(j);
  h += rSourcesHtml(j);
  if (grows === null) {
    h += sec(zh('replay.grid.none')) + naline(zh('replay.grid.none'));
    return h;
  }
  h += sec(zhf('replay.grid.sec', fmt(grows.length)));
  h += rGridTable(grows, cols, 'replay-grid', 'data-replay-row');
  h += '<div class="meta">' + esc(zh('replay.grid.signed')) + '</div>';
  const idn = (cb && cb.identity_signed_cost_items && typeof cb.identity_signed_cost_items === 'object') ? cb.identity_signed_cost_items : null;
  if (idn !== null) {
    h += '<div class="meta" data-flag="replay-identity">' + esc(zhf('replay.grid.identity', fmt(idn.rows_passed),
      fmt(idn.rows_checked), fmt(idn.rows_skipped_missing_values),
      (idn.expr === undefined || idn.expr === null) ? DASH : String(idn.expr))) + '</div>';
    h += '<div class="meta">' + esc(zhf('replay.grid.precision', String(RDP),
      (idn.tolerance_num === undefined || idn.tolerance_num === null) ? DASH : String(idn.tolerance_num))) + '</div>';
  }
  const ai = rAllRowInfo(grows);
  if (ai !== null) h += '<div class="meta" data-flag="replay-allrow">' + esc(zhf('replay.allrow', fmt(ai.no), ai.kind)) + '</div>';
  h += rHoldHtml(j, cols);
  h += rCyclesFold(j);
  return h;
}
export {
  STATUS_KEY, statusRaw, statusLabel, chip, sha8, fmt, fold, blockData,
  toplineHtml, stepsHtml, stepsEmptyHtml, stepDetailHtml, blockHtml,
  cardListLine, rCardHead, fieldsHtml, fieldsTech, costHtml, supplementHtml, skeletonHtml,
  rRules, rulesTech, FALLBACK, asisHtml, asisItemHtml, asisModuleHtml, srcEnum, srcCls,
  replayHtml };
