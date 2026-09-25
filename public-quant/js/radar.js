/* ── radar.js · 合约雷达（perp-radar）视图渲染器（L3，与 render.js / table.js 同层）──
   输入：GET <API_BASE>/api/perp-radar/latest 的原样 body。
        字段名逐字取自冻结契约 ../perp-radar/SCHEMA.md（schema_version = "radar-1"）：
        本文件不猜字段、不改名、不造派生指标；接口没给的显示「—」，**绝不渲染 undefined / NaN**。
   输出：HTML 字符串。本文件不碰 DOM、不发请求 —— 网络出口仍只有 data.js 的 getJSON。
   文案：全部走 schema.js 的 radar.* 键（本项目硬约定：只有 schema.js 可以带中文）。
   懒加载：本模块只在用户点开「合约雷达」tab 时被 data.js 调用一次。
   2026-09-25 手机可用性修复：行明细（9 张子表 + 原始 JSON）改为二次懒渲染 ——
   mainTable() 只输出空占位 <div class="cdet">，首次展开该行时 data.js 才调
   radarRowDetailHtml(i) 生成内容（原实现一次性生成 318 张 table / 2679 个 tr）。
   ───────────────────────────────────────────────────────────────────────────── */
import { zh, zhf } from './schema.js';

const DASH = '—';

/* ── 基础工具（防御式：null / undefined / 非数 一律退化为「—」或原因，不写 undefined）── */
function esc(s) {
  const t = (s === null || s === undefined) ? '' : String(s);
  return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function n(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const x = (typeof v === 'number') ? v : Number(v);
  return Number.isFinite(x) ? x : null;
}
function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function pk(o, k) { return isObj(o) ? o[k] : undefined; }
function d(v) { return (v === null || v === undefined || v === '') ? DASH : String(v); }
function tok(v) { const x = n(v); return x === null ? DASH : String(x); }
/* 千分位（负号保留；dp 省略时用原样字符串） */
function grp(x, dp) {
  const y = (typeof x === 'number') ? x : Number(x);   /* 归一：字符串数字也接受，禁把 '1,234' 类字符串漏成 DASH-NaN */
  if (!Number.isFinite(y)) return DASH;
  const s = (dp === null || dp === undefined) ? String(y) : y.toFixed(dp);
  const neg = s.charAt(0) === '-';
  const b = neg ? s.slice(1) : s;
  const i = b.indexOf('.');
  const ip = (i < 0) ? b : b.slice(0, i);
  const fp = (i < 0) ? '' : b.slice(i);
  return (neg ? '-' : '') + ip.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + fp;
}
function pct(v, dp) { const x = n(v); return x === null ? DASH : x.toFixed(dp === undefined ? 2 : dp) + '%'; }
function rpct(v, dp) { const x = n(v); return x === null ? DASH : (x * 100).toFixed(dp === undefined ? 4 : dp) + '%'; }
function usd(v) {
  const x = n(v);
  if (x === null) return DASH;
  const a = Math.abs(x);
  /* 注意：必须把「数字」交给 grp，不能先 toFixed 成字符串（否则 grp 的 Number.isFinite 判定失败 ⇒ 全部美元值退化成 $—）*/
  return (x < 0 ? '-$' : '$') + grp(a >= 1000 ? Math.round(a) : Math.round(a * 100) / 100, a >= 1000 ? 0 : 2);
}

/* ── 契约字段 → 显示单位。键名逐字取自 SCHEMA.md 的 perp / spot / cross / positioning /
      price / funding 字段表（不是猜的；未登记的新键自动走 default 分支，不丢字段）。 ── */
const UM = {
  perp: { last: 'price', quote_volume_24h: 'usd', mark: 'price', index: 'price', basis: 'ratio',
    funding_rate: 'ratio', funding_interval_h: 'h', oi_coins: 'int', oi_notional_usd: 'usd',
    oi_turnover: 'x', price_change_24h_pct: 'pct' },
  spot: { last: 'price', quote_volume_24h: 'usd', depth_1pct_usd: 'usd', depth_5pct_usd: 'usd',
    depth_10pct_usd: 'usd', push_up_10pct_cost_usd: 'usd', push_down_10pct_cost_usd: 'usd' },
  cross: { okx_last: 'price', spread: 'ratio' },
  positioning: { retail_long_pct: 'pct', retail_short_pct: 'pct', top_long_pct: 'pct', top_short_pct: 'pct' },
  price: { high_30d: 'price', high_30d_at: 'str', low_30d: 'price', last: 'price',
    drawdown_from_high_pct: 'pct', leg_gain_pct: 'pct', leg_retrace_pct: 'pct' },
  funding: { cum_pct: 'pct', sign_flips: 'int', min: 'ratio', max: 'ratio', samples: 'int', window_h: 'h' },
  signal_values: { cross_venue_spread: 'ratio', perp_spot_vol_ratio: 'x', depth_1pct_usd: 'usd',
    funding_rate: 'ratio', funding_interval_h: 'h', oi_turnover: 'x', retail_skew: 'ratio' }
};
function fmt(u, v, raw) {
  if (v === null || v === undefined || v === '') return DASH;
  if (u === 'str') return esc(String(v));
  if (typeof v === 'boolean') return v ? zh('radar.yes') : zh('radar.no');
  /* 契约里确实存在嵌套值（如 cross.daily[] / cross.daily_recent_segments[]）；
     直接 String(v) 会渲染成 "[object Object]" ⇒ 这里逐字给 JSON（禁 undefined/NaN/[object）*/
  if (isObj(v) || Array.isArray(v)) return '<code>' + esc(safeJson(v)) + '</code>';
  const x = n(v);
  if (x === null) return esc(String(v));
  let plain;
  if (u === 'pct') plain = pct(x, 2);
  else if (u === 'ratio') plain = rpct(x, 4);
  else if (u === 'usd') plain = usd(x);
  else if (u === 'h') plain = grp(x, 2) + ' h';
  else if (u === 'x') plain = grp(x, 2) + '×';
  else if (u === 'int') plain = grp(Math.round(x), 0);
  else if (u === 'price') plain = grp(x, Math.abs(x) >= 1 ? 4 : 8);
  else plain = grp(x, Math.abs(x) < 1 ? 6 : 2);
  /* 比例类字段在展开明细里同时给原始小数，避免「只看百分比看不出量级」 */
  if (raw && u === 'ratio') return plain + ' <span class="meta">(' + grp(x, 8) + ')</span>';
  return plain;
}

/* ── 展开明细里的「全字段」表：契约字段 ∪ 实际字段（缺失的显式写「—」，不静默省略）── */
function fieldTable(group, obj) {
  const m = UM[group] || {};
  const keys = Object.keys(m);
  Object.keys(isObj(obj) ? obj : {}).forEach(function (k) { if (keys.indexOf(k) < 0) keys.push(k); });
  if (!keys.length) return '<div class="meta">' + esc(zh('radar.none')) + '</div>';
  return '<table class="tt"><tbody>' + keys.map(function (k) {
    const v = isObj(obj) ? obj[k] : undefined;
    return '<tr><td class="tk"><code>' + esc(k) + '</code></td><td class="tv">'
      + fmt(m[k] === undefined ? '' : m[k], v, true) + '</td></tr>';
  }).join('') + '</tbody></table>';
}
/* 只按实际存在的键渲染（用于 signal_values：键名不在契约字段表里，不凭空补键） */
function kvTable(obj) {
  const m = UM.signal_values || {};
  const ks = Object.keys(isObj(obj) ? obj : {});
  if (!ks.length) return '<div class="meta">' + esc(zh('radar.none')) + '</div>';
  return '<table class="tt"><tbody>' + ks.map(function (k) {
    return '<tr><td class="tk"><code>' + esc(k) + '</code></td><td class="tv">'
      + fmt(m[k] === undefined ? '' : m[k], obj[k], true) + '</td></tr>';
  }).join('') + '</tbody></table>';
}
/* signals：以 criteria.signals[].id 为键逐条查 row.signals[id] ⇒ 真/假；查不到写「—」 */
function signalsTable(critSignals, rowSignals) {
  const arr = Array.isArray(critSignals) ? critSignals : [];
  if (!arr.length) return '<div class="meta">' + esc(zh('radar.none')) + '（criteria.signals[]）</div>';
  return '<table class="tt"><tbody>' + arr.map(function (c) {
    const id = (pk(c, 'id') === undefined || pk(c, 'id') === null) ? null : String(pk(c, 'id'));
    const got = (id !== null) ? pk(rowSignals, id) : undefined;
    const mark = (got === true) ? '<span class="sig-t">' + esc(zh('radar.yes')) + '</span>'
      : (got === false) ? '<span class="sig-f">' + esc(zh('radar.no')) + '</span>'
        : '<span class="sig-f">' + esc(DASH) + '</span>';
    const rule = esc(d(pk(c, 'op'))) + ' ' + esc(tok(pk(c, 'threshold')))
      + ' ' + esc(d(pk(c, 'unit')));
    return '<tr><td class="tk"><code>' + esc(d(id)) + '</code> ' + esc(d(pk(c, 'name')))
      + '<div class="meta">' + rule + '</div></td><td class="tv">' + mark + '</td></tr>';
  }).join('') + '</tbody></table>';
}
/* ladder[]：杠杆阶梯表（breached 用同一套 chip 视觉标记） */
function ladderTable(lad) {
  const arr = Array.isArray(lad) ? lad : [];
  if (!arr.length) return '<div class="meta">' + esc(zh('radar.none')) + '</div>';
  return '<table class="dt"><thead><tr><th>' + esc(zh('radar.ladder.col.lev')) + '</th><th class="num">'
    + esc(zh('radar.ladder.col.liq')) + '</th><th>' + esc(zh('radar.ladder.col.breached')) + '</th></tr></thead><tbody>'
    + arr.map(function (r) {
      const br = (pk(r, 'breached') === true);
      return '<tr><td>' + esc(tok(pk(r, 'leverage'))) + '×</td>'
        + '<td class="num">' + fmt('price', pk(r, 'liq')) + '</td>'
        + '<td>' + (br ? '<span class="sig-t">' + esc(zh('radar.yes')) + '</span>'
          : '<span class="sig-f">' + esc(zh('radar.no')) + '</span>') + '</td></tr>';
    }).join('') + '</tbody></table>';
}
function liqLine(a) {
  if (!isObj(a)) return '<div class="meta">' + esc(zh('radar.liq.none')) + '</div>';
  return '<div class="meta">' + esc(zhf('radar.liq.v', fmt('x', pk(a, 'leverage')),
    fmt('price', pk(a, 'liq')), fmt('ratio', pk(a, 'distance_pct')))) + '</div>';
}
function notesList(notes) {
  const arr = Array.isArray(notes) ? notes.filter(function (x) {
    return x !== null && x !== undefined && String(x).trim() !== '';
  }) : [];
  if (!arr.length) return '<div class="meta">' + esc(zh('radar.notes.none')) + '</div>';
  return '<ul>' + arr.map(function (x) { return '<li class="li">' + esc(String(x)) + '</li>'; }).join('') + '</ul>';
}
function noteOf(key, body) { return '<div class="grp">' + esc(zh(key)) + '</div>' + body; }

/* ── 判据冻结块（criteria）——「判据冻结」必须可见，故放在主表上面 ── */
function criteriaBlock(o) {
  const crit = isObj(o.criteria) ? o.criteria : {};
  const sig = Array.isArray(crit.signals) ? crit.signals : [];
  const T = crit.machine_threshold;
  let h = '<div class="card"><h3><span>' + esc(zh('radar.criteria.title')) + '</span><span class="tag">'
    + esc(zh('radar.criteria.tag')) + '</span></h3>';
  h += '<div class="topline">' + esc(zhf('radar.criteria.thr', T === null || T === undefined ? DASH : String(T))) + '</div>';
  h += '<table class="dt"><thead><tr><th>' + esc(zh('radar.crit.col.id')) + '</th><th>'
    + esc(zh('radar.crit.col.name')) + '</th><th>' + esc(zh('radar.crit.col.rule')) + '</th><th>'
    + esc(zh('radar.crit.col.note')) + '</th></tr></thead><tbody>';
  if (!sig.length) h += '<tr><td colspan="4" class="meta">' + esc(zh('radar.none')) + '</td></tr>';
  sig.forEach(function (c) {
    h += '<tr><td><code>' + esc(d(pk(c, 'id'))) + '</code></td><td>' + esc(d(pk(c, 'name'))) + '</td>'
      + '<td><code>' + esc(d(pk(c, 'op'))) + ' ' + esc(tok(pk(c, 'threshold'))) + '</code> '
      + esc(d(pk(c, 'unit'))) + '</td><td class="meta">' + esc(d(pk(c, 'note'))) + '</td></tr>';
  });
  h += '</tbody></table>';
  const meta = [];
  if (pk(crit, 'frozen_at') !== null && pk(crit, 'frozen_at') !== undefined) {
    meta.push(zhf('radar.criteria.frozen', String(pk(crit, 'frozen_at'))));
  }
  if (pk(crit, 'universe_rule') !== null && pk(crit, 'universe_rule') !== undefined) {
    meta.push(zh('radar.criteria.universe') + '：' + String(pk(crit, 'universe_rule')));
  }
  const lv = pk(crit, 'ladder_leverages');
  if (Array.isArray(lv) && lv.length) {
    meta.push(zh('radar.criteria.ladder') + '：' + lv.map(function (x) { return tok(x) + '×'; }).join(' / '));
  }
  /* 判据冻结块不许静默丢键：契约里出现、本渲染器未单列过的 criteria 键一并列出 */
  const KNOWN = ['signals', 'machine_threshold', 'frozen_at', 'universe_rule', 'ladder_leverages'];
  Object.keys(crit).forEach(function (k) {
    if (KNOWN.indexOf(k) >= 0) return;
    const v = crit[k];
    meta.push(k + '：' + ((v === null || v === undefined) ? DASH
      : (Array.isArray(v) ? v.map(function (x) { return String(x); }).join(' / ') : String(v))));
  });
  if (meta.length) h += '<div class="meta">' + meta.map(function (x) { return esc(x); }).join(' · ') + '</div>';
  return h + '</div>';
}

/* ── 元信息块 ── */
function metaBlock(o) {
  const counts = isObj(o.counts) ? o.counts : {};
  const src = isObj(o.source) ? o.source : {};
  const eps = Array.isArray(src.endpoints) ? src.endpoints : [];
  let h = '<div class="card"><h3><span>' + esc(zh('radar.meta.title')) + '</span><span class="tag">'
    + esc(d(o.schema_version)) + '</span></h3>';
  h += '<div class="meta">' + esc(zhf('radar.meta.line', d(o.generated_at), d(o.compute_ms), d(o.schema_version))) + '</div>';
  h += '<div class="kv"><span class="k">' + esc(zh('radar.meta.counts')) + '</span><span class="v">'
    + esc(zhf('radar.meta.counts.v', d(counts.universe), d(counts.enriched), d(counts.flagged))) + '</span></div>';
  h += '<div class="kv"><span class="k">' + esc(zh('radar.meta.source')) + '</span><span class="v">'
    + esc(zhf('radar.meta.source.v', d(src.exchange), d(src.cross_venue))) + '</span></div>';
  if (eps.length) {
    h += '<details class="tech"><summary>' + esc(zhf('radar.meta.endpoints', eps.length)) + '</summary>'
      + '<table class="tt"><tbody>' + eps.map(function (e, i) {
        return '<tr><td class="tk"><code>' + esc(String(i + 1)) + '</code></td><td class="tv">' + esc(d(e)) + '</td></tr>';
      }).join('') + '</tbody></table></details>';
  }
  return h + '</div>';
}

/* ── errors[]：非空必须显式显示（不许静默吞掉）── */
function errorsBlock(o) {
  const errs = Array.isArray(o.errors) ? o.errors : [];
  let h = '<div class="card"><h3><span>' + esc(zh('radar.errors.title')) + '</span><span class="tag">'
    + esc(zhf('radar.errors.n', errs.length)) + '</span></h3>';
  if (!errs.length) return h + '<div class="hint">' + esc(zh('radar.errors.none')) + '</div></div>';
  h += '<div class="fail">' + errs.map(function (e, i) {
    return esc(zhf('radar.err.tpl', String(i + 1), d(e)));
  }).join('<br>') + '</div></div>';
  return h;
}

/* ── 主表：rows[] 按 score 降序；每行可展开（展开行 = 全字段明细）──
   2026-09-25：明细改为「首次展开才生成」。mainTable() 只给占位 div，
   真实内容由 radarRowDetailHtml(i) 产出（data.js 在展开时调用）。 */
let ROWDATA = [];          /* 本次渲染的 rows[]（已排序），radarRowDetailHtml 按序取 */
let CRITDATA = {};         /* 本次渲染的 criteria */
/* 窄屏卡片布局用的列标签（中文一律走 schema.js） */
function L(key) { return ' data-l="' + esc(zh(key)) + '"'; }
function radarRowDetailHtml(i) {
  try { return rowDetailHtmlOf(i); }
  catch (e) {
    return '<div class="na">' + esc(zhf('radar.det.fail', (e && e.message) ? e.message : '')) + '</div>';
  }
}
function rowDetailHtmlOf(i) {
  const r = ROWDATA[i];
  if (!isObj(r)) return '<div class="meta">' + esc(zh('radar.none')) + '</div>';
  const critSignals = Array.isArray(pk(CRITDATA, 'signals')) ? pk(CRITDATA, 'signals') : [];
  const perp = pk(r, 'perp'), spot = pk(r, 'spot'), cross = pk(r, 'cross'), price = pk(r, 'price');
  let h = '';
  h += noteOf('radar.sig.title', signalsTable(critSignals, pk(r, 'signals')));
  h += noteOf('radar.sv.title', kvTable(pk(r, 'signal_values')));
  h += noteOf('radar.ladder.title', ladderTable(pk(r, 'ladder')));
  h += noteOf('radar.liq.title', liqLine(pk(r, 'at_liquidation_line')));
  h += noteOf('radar.funding.title', fieldTable('funding', pk(r, 'funding')));
  h += noteOf('radar.rent.title', '<div class="meta">' + fmt('usd', pk(r, 'rent_estimate_usd')) + '</div>');
  h += noteOf('radar.block.perp', fieldTable('perp', perp));
  h += noteOf('radar.block.spot', fieldTable('spot', spot));
  h += noteOf('radar.block.cross', fieldTable('cross', cross));
  h += noteOf('radar.block.positioning', fieldTable('positioning', pk(r, 'positioning')));
  h += noteOf('radar.block.price', fieldTable('price', price));
  h += '<details class="fold"><summary>' + esc(zh('radar.raw.summary')) + '</summary>'
    + '<pre class="raw">' + esc(safeJson(r)) + '</pre></details>';
  h += noteOf('radar.notes.title', notesList(pk(r, 'notes')));
  return h;
}
function mainTable(o, crit) {
  const rs = Array.isArray(o.rows) ? o.rows.slice() : [];
  rs.sort(function (a, b) {                   /* 契约已按 score 降序；此处防御性稳定排序，保证前端也不乱序 */
    const x = n(pk(a, 'score')), y = n(pk(b, 'score'));
    if (x === null && y === null) return 0;
    if (x === null) return 1;
    if (y === null) return -1;
    return y - x;
  });
  ROWDATA = rs; CRITDATA = isObj(crit) ? crit : {};
  let h = '<div class="sect">' + esc(zhf('radar.table.title', rs.length)) + '</div>';
  h += '<div class="hint">' + esc(zh('radar.table.hint')) + '</div>';
  h += '<div class="card scrollx"><table class="dt rmob"><thead><tr>';
  h += '<th>' + esc(zh('radar.col.toggle')) + '</th><th>symbol</th><th class="num">score</th><th>machine_on</th>'
    + '<th class="num">perp.quote_volume_24h</th><th class="num">perp.funding_rate</th>'
    + '<th class="num">perp.funding_interval_h</th><th class="num">spot.depth_1pct_usd</th>'
    + '<th class="num">cross.spread</th><th class="num">price.drawdown_from_high_pct</th>'
    + '<th class="num">rent_estimate_usd</th></tr></thead><tbody>';
  if (!rs.length) {
    h += '<tr><td colspan="11" class="meta">' + esc(zh('radar.none')) + '（rows[]）</td></tr>';
  }
  rs.forEach(function (r, i) {
    const sym = (pk(r, 'symbol') === null || pk(r, 'symbol') === undefined) ? null : String(pk(r, 'symbol'));
    const k = (sym === null) ? 'NOSYM' : sym.replace(/[^A-Za-z0-9_.-]/g, '_');
    const score = n(pk(r, 'score'));
    const mon = (pk(r, 'machine_on') === true);
    const perp = pk(r, 'perp'), spot = pk(r, 'spot'), cross = pk(r, 'cross'), price = pk(r, 'price');
    const w = (score === null) ? 0 : Math.max(0, Math.min(100, Math.round(score / 7 * 100)));
    const barc = mon ? 'var(--gr)' : 'var(--yl)';
    h += '<tr class="rsum' + (mon ? ' mon' : '') + '" data-row="' + esc(k) + '">';
    h += '<td><span class="btn rsw" data-tog="' + esc(k) + '" role="button" tabindex="0" aria-expanded="false"'
      + ' aria-controls="rdet-' + esc(k) + '" title="' + esc(zh('radar.row.open')) + '">+</span></td>';
    h += '<td' + L('radar.col.sym') + '><b>' + esc(d(sym)) + '</b><div class="meta">' + esc(d(pk(r, 'base'))) + '</div></td>';
    h += '<td' + L('radar.col.score') + ' class="num"><span class="bar"><i style="width:' + w + '%;background:' + barc + '"></i></span>'
      + esc(tok(score)) + '</td>';
    h += '<td' + L('radar.col.mon') + '>' + (mon ? '<span class="sig-t">ON</span>' : '<span class="sig-f">off</span>') + '</td>';
    h += '<td' + L('radar.col.vol') + ' class="num">' + fmt('usd', pk(perp, 'quote_volume_24h')) + '</td>';
    h += '<td' + L('radar.col.fr') + ' class="num">' + fmt('ratio', pk(perp, 'funding_rate')) + '</td>';
    h += '<td' + L('radar.col.fi') + ' class="num">' + fmt('h', pk(perp, 'funding_interval_h')) + '</td>';
    h += '<td' + L('radar.col.d1') + ' class="num">' + fmt('usd', pk(spot, 'depth_1pct_usd')) + '</td>';
    h += '<td' + L('radar.col.spr') + ' class="num">' + fmt('ratio', pk(cross, 'spread')) + '</td>';
    h += '<td' + L('radar.col.dd') + ' class="num">' + fmt('pct', pk(price, 'drawdown_from_high_pct')) + '</td>';
    h += '<td' + L('radar.col.rent') + ' class="num">' + fmt('usd', pk(r, 'rent_estimate_usd')) + '</td></tr>';
    /* 明细占位：内容在首次展开时才生成（见 rowDetailHtml / data.js::hydrateRadarRow）*/
    h += '<tr class="rdet" id="rdet-' + esc(k) + '" data-det="' + esc(k) + '" data-di="' + i + '" hidden>'
      + '<td colspan="11"><div class="cdet" data-detbody="1"></div></td></tr>';
  });
  return h + '</tbody></table></div>';
}
function safeJson(o) {
  try {
    const s = JSON.stringify(o);
    if (typeof s !== 'string') return String(s);
    return s.length > 1200 ? s.slice(0, 1200) + ' …' : s;
  } catch (e) { return zh('radar.unknown'); }
}

/* ── 出口：整块面板 HTML（data.js 只负责塞进 #radarpanel）── */
function radarHtml(d) {
  const o = isObj(d) ? d : {};
  const crit = isObj(o.criteria) ? o.criteria : {};
  return metaBlock(o) + criteriaBlock(o) + errorsBlock(o) + mainTable(o, crit);
}
function radarLoadingHtml() {
  return '<div class="meta" data-loading="1">' + esc(zh('radar.loading')) + '</div>';
}
function radarFailHtml(txt) {
  return '<div class="fail" data-fallback="' + esc(zh('radar.fail.tb')) + '">' + esc(d(txt))
    + '<br><span class="meta">' + esc(zhf('radar.fail.retry', zh('radar.btn'))) + '</span></div>';
}
/* ── 面板页头的「限定表述」纯文本（未通过验收 ⇒ 不许自称通用/可复用）──
   有 counts.flagged 时把真实样本量写进去（数字来自接口，不写死）；
   拿不到就退化为不带数字的限定句。返回纯文本，由 data.js 写入 textContent。 */
function radarQualText(d) {
  const o = isObj(d) ? d : {};
  const c = isObj(o.counts) ? o.counts : {};
  const f = n(c.flagged);
  if (f === null) return zh('radar.qual');
  return zhf('radar.qual.v', String(Math.round(f)));
}
export { radarHtml, radarLoadingHtml, radarFailHtml, radarRowDetailHtml, radarQualText };
