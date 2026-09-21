#!/usr/bin/env node
'use strict';
/*
 * quant-next-api/server.js — 前后端联调 S1–S2 staging 只读 API
 * 硬边界：零构建 / 纯 node 内置模块 / 只读 / 只绑 127.0.0.1 / 无写接口 / 不 import 生产代码
 * 依据：workspace-architect/output/联调落点与零扰动口径-2026-09-17.md
 *       workspace-architect/output/接口契约v2.1|v2.2-前后端联调-2026-09-17.md
 * 缺数据语义（硬）：字段无值 ⇒ null + reason；禁 0、禁默认值、禁猜。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const APP_DIR = __dirname;
// 日志文件由 run.sh 以 shell 重定向（> logs/api.log）产生；本进程零写文件调用
const LOG_DIR = path.join(APP_DIR, 'logs');
const STATE_DIR = process.env.QN_STATE_DIR || path.join(APP_DIR, 'state');

// ——— 只读数据面：路径只从 config/sources.json 查表（本文件内禁出现绝对路径） ———
const SOURCES_JSON = path.join(APP_DIR, 'config', 'sources.json');
const SOURCES = (function () {
  const j = readJson(SOURCES_JSON);
  return (j && j.sources) ? j.sources : {};
})();
function srcPath(id) { const s = SOURCES[id]; return (s && typeof s.path === 'string') ? s.path : null; }
function srcSnap(id) { const s = SOURCES[id]; return (s && typeof s.snapshot === 'string') ? s.snapshot : null; }
function readSnapshot(id) { const n = srcSnap(id); return n ? readJson(path.join(STATE_DIR, n)) : null; }

const PREREG_V3 = process.env.QN_PREREG || srcPath('prereg_paper7v3');
const STATUS_CARD = process.env.QN_STATUS_CARD || srcPath('status_card');
const TPL_DOC = process.env.QN_TPL || srcPath('tpl_design');
const QUANT_REQ_26 = process.env.QN_QUANT_REQ || srcPath('quant_req_26');
const PARAMS_YAML = process.env.QN_PARAMS || srcPath('params_yaml');
const G7_LOG_DIR = process.env.G7_LOG_DIR || null;            // 未证 ⇒ 显式报错（CT-未证⑩）
const VERDICT_DIR = process.env.QN_VERDICT_DIR || srcPath('verdict_dir');
// 策略注册表（交易侧配置，**只读**；相对 __dirname 解析，避免绝对路径字面量）
const REGISTRY_PATH = process.env.QN_STRATEGY_REGISTRY ||
  path.join(APP_DIR, '..', 'real_exit', 'strategy_registry.json');
const AUDIT_LOG_CANDIDATES = [path.join(STATE_DIR, 'audit.log'), srcPath('audit_log')].filter(Boolean);

const SCHEMA_VERSION = '2.1';
const QUERY_TIMEOUT_MS = 2000;   // 查询超时上限 2s（硬约束）

// ————————————————————————— 小工具 —————————————————————————
function isoNow() { return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'); }

function log(level, msg, extra) {
  try {
    // 零写文件：日志只写 stdout，由 run.sh 重定向落盘（进程内不打开任何写句柄）
    process.stdout.write(JSON.stringify(Object.assign({ ts: isoNow(), level, msg }, extra || {})) + '\n');
  } catch (_) { /* 日志失败不得影响服务 */ }
}

// 只读打开：flag 'r'，无锁、无事务、不建目录
function readText(p) {
  try { return fs.readFileSync(p, { encoding: 'utf8', flag: 'r' }); }
  catch (_) { return null; }
}
function readJson(p) {
  const t = readText(p);
  if (t === null) return null;
  try { return JSON.parse(t); } catch (_) { return null; }
}
function sha256OfFile(p) {
  try {
    const buf = fs.readFileSync(p, { flag: 'r' });
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch (_) { return null; }
}
function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } }
function todayUtc() { return new Date().toISOString().slice(0, 10); }

// ——————————————————— TPL §5 参数总表（只读解析） ———————————————————
// 返回 { ok, rows: {tplKey: {line, unit, signer, rawDefault}} }
let _tplCache = null;
function tplTable() {
  if (_tplCache) return _tplCache;
  const rows = (function () {
    const j = readSnapshot('tpl_design');   // 读结构化快照（不再 parse TPL 正文）
    return (j && j.rows && typeof j.rows === 'object') ? j.rows : null;
  })();
  if (!rows) { _tplCache = { ok: false, reason: 'tpl_unreadable', rows: {} }; return _tplCache; }
  _tplCache = { ok: Object.keys(rows).length > 0, reason: null, rows };
  return _tplCache;
}
function pickRow(tplKey, fieldKey, extractor) {
  const t = tplTable();
  const row = t.rows[tplKey];
  const src = 'param_table:TPL-策略模板化设计稿-2026-09-14.md' + (row ? ':' + row.line : '');
  if (!row) return { value: null, reason: 'param_table_missing', unit: null, source: src, frozen: null, frozen_by: null };
  const m = extractor.exec(row.rawDefault);
  if (!m) return { value: null, reason: 'unverified', unit: row.unit, source: src, frozen: null, frozen_by: null };
  const token = m[1];
  const value = /^-?\d+(\.\d+)?$/.test(token) ? Number(token) : token;
  const frozen = row.signer ? true : null;
  return {
    value, reason: null, unit: row.unit, source: src,
    frozen, frozen_by: row.signer || null,
    frozen_reason: row.signer ? null : 'unverified'
  };
}

// C-02 · 15 字段定义（键名单 = 前端设计v1.1 §3 = 契约 C-02 fields[].key）
const CARD_FIELDS = [
  { key: 'account.principal_cap_usd', tplKey: 'account.principal_cap_usd', re: /^\*{0,2}([\d,.]+)/ },
  { key: 'strategy.drawdown_halt_usd', tplKey: 'strategy.drawdown_halt_usd', re: /^\*{0,2}([\d,.]+)/ },
  { key: 'strategy.principal_cap_usd_per_position', tplKey: 'strategy.principal_cap_usd_per_position', re: /^\*{0,2}([\d,.]+)/ },
  { key: 'strategy.principal_cap_usd_per_round', tplKey: 'strategy.principal_cap_usd_per_round', re: /^\*{0,2}([\d,.]+)/ },
  { key: 'strategy.notional_per_pool_usd', tplKey: 'strategy.notional_per_pool_usd', re: /^\*{0,2}([\d,.]+)/ },
  { key: 'strategy.bootstrap_cap_usd', tplKey: 'strategy.bootstrap_cap_usd', re: /([\d.]+)/ },
  { key: 'selection.pool_count_max', tplKey: 'strategy.pool_count_max', re: /^\*{0,2}(\d+)/ },
  { key: 'selection.freshness_max_min', tplKey: 'selection.freshness_max_min', re: /^\*{0,2}(\d+)/ },
  { key: 'selection.annualized_min', tplKey: 'selection.annualized_min', re: /(\d+)%/ },
  { key: 'selection.k_min', tplKey: 'selection.k_min', re: /^\*{0,2}([\d.]+)/ },
  { key: 'selection.rank_key', tplKey: 'selection.rank_key', re: /`([^`]+)`/ },
  { key: 'range.half_width_price', tplKey: 'range.half_width_price', re: /(±[\d.]+%)/ },
  { key: 'exit.out_of_band_action', tplKey: 'exit.out_of_band_action', re: /规则\s*([A-Z])/ },
  { key: 'exec.poll_interval_s', tplKey: 'exec.poll_interval_s', re: /^\*{0,2}(\d+)/ },
  { key: 'settle.profit_share_ratio', tplKey: 'settle.profit_share_ratio', re: /^\*{0,2}([\d.]+)/ }
];

// 红线 8 条（键名 = 前端 SCHEMA.rules 的 param）＋ signed 真值来源 = params.yaml（经快照读取）
const RULE_PARAM_KEYS = ['strategy.notional_per_pool_usd', 'strategy.principal_cap_usd_per_round',
  'account.principal_cap_usd', 'strategy.drawdown_halt_usd', 'selection.pool_count_max',
  'selection.freshness_max_min', 'selection.annualized_min', 'range.half_width_price'];
const PARAM_KEY_ALIAS = { 'selection.pool_count_max': 'strategy.pool_count_max' };
let _signedCache = null;
function signedOf(fieldKey) {
  if (!_signedCache) {
    const j = readSnapshot('params_yaml');
    _signedCache = (j && j.fields) ? j.fields : {};
  }
  const e = _signedCache[PARAM_KEY_ALIAS[fieldKey] || fieldKey];
  // 只认 params.yaml 的 signed 布尔真值；取不到 ⇒ 不下发该键（禁以 frozen 冒充 signed）
  return (e && typeof e.signed === 'boolean') ? e.signed : null;
}
function buildFields() {
  return CARD_FIELDS.map(f => {
    const r = pickRow(f.tplKey, f.key, f.re);
    const row = {
      key: f.key,
      group: f.key.split('.')[0],
      value: r.value,
      unit: r.unit,
      frozen: r.frozen,
      frozen_by: r.frozen_by,
      readonly: true,
      source: r.source,
      reason: r.reason
    };
    if (RULE_PARAM_KEYS.indexOf(f.key) >= 0) {
      const sg = signedOf(f.key);
      if (sg !== null) row.signed = sg;    // status 无真值 ⇒ 不下发该键（前端走「未采集」）
    }
    return row;
  });
}
// 指纹算法（契约写死）：15 字段 key=value 按 key 字典序(ASCII) \n 连接 UTF-8 sha256 hex
function cardFingerprint(fields) {
  const ok = fields.filter(f => f.value !== null);
  const norm = ok.map(f => f.key + '=' + String(f.value))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join('\n');
  return { sha256: crypto.createHash('sha256').update(norm, 'utf8').digest('hex'), complete: ok.length === fields.length };
}

// ————————————————————— 各路由数据装配（只读） —————————————————————
// A · 字段来源标注：production=已在生产找到出处（带 source 行号）；staging_placeholder=无生产出处（前端据此灰显/标未证）
const IDENTITY_FIELDS = ['strategy_id', 'name', 'status', 'param_table_version'];
function identityProvenance(s) {
  const prov = (s && s._field_provenance) || {};
  const out = {};
  for (const k of IDENTITY_FIELDS) {
    out[k] = prov[k] || { provenance: 'staging_placeholder', source: null,
      reason: 'no_production_source' };
  }
  return out;
}

function strategySnapshot() {
  const p = path.join(STATE_DIR, 'strategy.json');
  const j = readJson(p);
  if (!j || !Array.isArray(j.strategies)) return null;
  return { path: p, strategies: j.strategies };
}

function registrySnapshot() {
  // 真源：real_exit/strategy_registry.json（交易侧配置，**只读**，绝不写）
  const j = readJson(REGISTRY_PATH);
  if (!j || !j.strategies || typeof j.strategies !== 'object') return null;
  const def = j.default_strategy_id || null;
  const ids = Object.keys(j.strategies).filter(id =>
    j.strategies[id] && j.strategies[id].enabled === true && id !== '__legacy__');
  ids.sort((a, b) => (a === def ? -1 : (b === def ? 1 : 0)));   // 默认策略排前
  return { path: REGISTRY_PATH, default_id: def, ids, all: j.strategies };
}
function registryProvenance(id) {
  const base = 'real_exit/strategy_registry.json:strategies.' + id;
  const ph = { provenance: 'staging_placeholder', source: null, reason: 'no_production_source' };
  return {
    strategy_id: { provenance: 'production', source: base + '（键即 id）', reason: null },
    name: { provenance: 'production', source: base + '.display_name', reason: null },
    status: ph, param_table_version: ph
  };
}
function viewC01() {
  const reg = registrySnapshot();
  const preregSha = sha256OfFile(PREREG_V3);
  const preregDoc = PREREG_V3 ? path.basename(PREREG_V3) : null;
  if (!reg) return { data: [], reason: 'not_collected', source: REGISTRY_PATH };
  const fields = buildFields();
  const hasCard = fields.length === CARD_FIELDS.length;
  const data = reg.ids.map(id => {
    const r = reg.all[id] || {};
    const provenance = registryProvenance(id);
    return {
      strategy_id: id,
      name: r.display_name !== undefined ? r.display_name : null,
      status: null,
      status_reason: 'no_production_source',
      param_table_version: null,
      display_name: r.display_name !== undefined ? r.display_name : null,
      enabled: r.enabled === true,
      readonly: r.readonly === true,
      pools_count: Array.isArray(r.pools) ? r.pools.length : null,
      // 钱包/凭据/账本/风险文件路径一律不下发（掩码到「不给」），避免完整地址外泄
      prereg_sha256: preregSha,
      prereg_doc: preregDoc,
      prereg_reason: preregSha ? null : 'unverified',
      has_card: hasCard,
      provenance,
      unverified_fields: IDENTITY_FIELDS.filter(k => provenance[k].provenance !== 'production')
    };
  });
  return { data, source: reg.path, default_strategy_id: reg.default_id };
}

function viewC02(strategyId) {
  // B · 缺参 与 未知 id 分列两条结构化错误（不再共用措辞）
  if (strategyId === null || strategyId === undefined || strategyId === '') {
    return { code: 400, body: { error: 'E_BAD_PARAM', reason: 'missing_param',
      missing_param: 'strategy_id', data: null } };
  }
  const snap = strategySnapshot();
  if (!snap) return { code: 200, body: { data: null, reason: 'param_table_missing' } };
  const s = snap.strategies.find(x => x.strategy_id === strategyId);
  if (!s) return { code: 400, body: { error: 'E_BAD_PARAM', reason: 'unknown_strategy_id',
    unknown_strategy_id: strategyId, data: null } };

  const fields = buildFields();
  const fp = cardFingerprint(fields);
  const preregSha = sha256OfFile(PREREG_V3);

  // 审计日志（last_changed_at）：无记录 ⇒ null + no_audit_log
  const auditPath = AUDIT_LOG_CANDIDATES.find(p => readText(p) !== null);
  const lastChanged = auditPath ? { value: null, reason: 'audit_parse_unverified' }
    : { value: null, reason: 'no_audit_log' };

  // 成本四项：键名 = params.yaml:1266-1273 / 量化:26；值未落盘 ⇒ missing_snapshot
  const costKeys = ['fees_usd', 'boundary_pnl_usd', 'entry_fee_usd', 'gas_usd'];
  const cost_breakdown = costKeys.map(k => ({
    key: k, value: null, unit: 'USD', signed: false, is_always_zero: true,
    zero_reason: 'missing_snapshot', source: 'params.yaml:1266-1273', readonly: true
  }));
  const cost_gate = cost_breakdown.every(c => c.signed === true && c.is_always_zero === false);
  // 低项修复（S3）：cost_gate=false 必须带 reason（禁裸 false）。口径：四项现值未落盘 ⇒ signed=false 且 is_always_zero=true
  const cost_gate_reason = cost_gate ? null :
    ('cost_breakdown 四项现值均未落盘（zero_reason=missing_snapshot，键名出处 params.yaml:1266-1273）'
     + ' ⇒ signed=false 且 is_always_zero=true（' + cost_breakdown.filter(c => c.signed !== true || c.is_always_zero !== false).length + '/4 项不满足闭合条件）'
     + ' ⇒ 成本口径未闭合，门禁不放行；现值禁以 0 代替。');

  // supplement：min_pools_for_verdict（读结构化快照，不再 parse v3 正文）
  const preSnap = readSnapshot('prereg_paper7v3');
  const supValue = (preSnap && typeof preSnap.min_pools_for_verdict === 'number')
    ? preSnap.min_pools_for_verdict : null;
  const supSource = (supValue === null || !preSnap.source_line)
    ? null : 'PREREG-PAPER7v3-2026-09-17.md:' + preSnap.source_line;
  const supplement = [{
    key: 'selection.min_pools_for_verdict',
    value: supValue,
    source: supSource,
    reason: supValue === null ? 'unverified' : null,
    provisional: false,
    frontend_label: '依据行随显'
  }];

  return {
    code: 200,
    body: {
      data: {
        strategy_id: strategyId,
        param_table_version: s.param_table_version !== undefined ? s.param_table_version : null,
        name: s.name !== undefined ? s.name : null,
        provenance: identityProvenance(s),
        unverified_fields: IDENTITY_FIELDS.filter(k =>
          identityProvenance(s)[k].provenance !== 'production').concat(['rules[].status']),
        prereg_sha256: preregSha,
        prereg_doc: path.basename(PREREG_V3),
        card_fingerprint_sha256: fp.complete ? fp.sha256 : null,
        fingerprint_complete: fp.complete,
        fingerprint_match: null,              // 比对对象 = v3 同键名单；v3 无该名单 ⇒ 未证（禁猜）
        fingerprint_reason: 'prereg_key_list_unavailable',
        fields,
        supplement,
        cost_breakdown,
        cost_gate,
        cost_gate_reason,
        last_changed_at: lastChanged.value,
        last_changed_reason: lastChanged.reason
      }
    }
  };
}

function viewC05() {
  const p = path.join(STATE_DIR, 'batch_progress.json');
  const j = readJson(p);
  if (!j) return { data: null, reason: 'not_collected', source: p };
  return { data: j, source: p };
}

function viewC06(poolAddr, date) {
  const snap = readSnapshot('status_card');   // 读结构化快照（不再 parse 状态卡正文）
  const card = (snap && snap.source_line) ? snap : null;
  if (!card) return { data: null, reason: 'not_collected', source: snap ? STATUS_CARD + ':not_found' : STATUS_CARD };
  const lineNo = card.source_line;
  const gg = card.g || {};
  const num = v => (v === undefined || v === null) ? null : Number(v);
  const g = { all: num(gg.all), l1: num(gg.l1), l2: num(gg.l2), main: num(gg.main), obs: num(gg.obs) };
  if (poolAddr) {
    // 下钻：读 ${G7_LOG_DIR}/selection_rejections-<date>.jsonl（只读；缺 ⇒ no_rejection_log）
    if (!G7_LOG_DIR) return { data: null, reason: 'no_rejection_log', detail: 'G7_LOG_DIR_unset' };
    const dir = G7_LOG_DIR.replace(/\$\{[^}]+\}/g, '');
    if (!isDir(dir)) return { data: null, reason: 'no_rejection_log', detail: 'g7_dir_absent' };
    const f = path.join(dir, 'selection_rejections-' + (date || todayUtc()) + '.jsonl');
    const raw = readText(f);
    if (raw === null) return { data: null, reason: 'no_rejection_log', detail: 'file_absent' };
    for (const ln of raw.split('\n')) {          // 逐行容错：半行/坏行跳过，不落盘
      const t = ln.trim(); if (!t) continue;
      try {
        const o = JSON.parse(t);
        if (String(o.pool_addr).toLowerCase() === String(poolAddr).toLowerCase()) {
          return { data: { rule_id: o.rule_id, field: o.field, value: o.value, reason_code: o.reason_code, ts: o.ts }, source: f };
        }
      } catch (_) { /* 跳过坏行 */ }
    }
    return { data: null, reason: 'no_rejection_log', detail: 'pool_not_found' };
  }
  if ([g.all, g.l1, g.l2, g.main].some(v => v === null)) {
    return { data: null, reason: 'not_collected', source: STATUS_CARD + ':' + lineNo };
  }
  return {
    data: {
      as_of: '2026-08-22',
      stages: [
        { name: '全量名单', count: g.all },
        { name: '层1保留', count: g.l1 },
        { name: '层2通过', count: g.l2 },
        { name: '主候选', count: g.main }
      ],
      observation: { name: '观察名单(bsc-pan 缺 tx_count)', count: g.obs, reason: 'missing_field' }
    },
    source: STATUS_CARD + ':' + lineNo
  };
}

function viewC07(limit, since) {
  const snap = readSnapshot('verdict_dir');   // 读结构化快照（不再逐 md parse）
  if (!snap || !Array.isArray(snap.rows)) return { data: [], reason: 'unverified', source: VERDICT_DIR };
  let rows = snap.rows.map(r => ({
    verdict_id: r.verdict_id,
    date: r.date === undefined ? null : r.date,
    title: r.title,
    judge: r.judge === undefined ? null : r.judge,
    judge_reason: r.judge ? null : 'unverified',
    verdict_doc_sha256: r.verdict_doc_sha256 === undefined ? null : r.verdict_doc_sha256,
    verdict_doc_sha256_reason: r.verdict_doc_sha256 ? null : 'unverified',
    doc_path: r.doc_path
  }));
  if (since) rows = rows.filter(r => r.date && r.date >= since);
  rows.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  if (limit && /^\d+$/.test(limit)) rows = rows.slice(0, Number(limit));
  return { data: rows };
}

// ————————————————————————— HTTP —————————————————————————
function envelope(res, code, payload) {
  const body = JSON.stringify(Object.assign(
    { schema_version: SCHEMA_VERSION, generated_at: isoNow() }, payload));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function dispatch(urlPath, q) {
  switch (urlPath) {
    case '/api/strategy/list':    return { code: 200, body: viewC01() };
    case '/api/strategy/card':    return viewC02(q.get('strategy_id'));
    case '/api/batch/progress':   return { code: 200, body: viewC05() };
    case '/api/selection/funnel': return { code: 200, body: viewC06(q.get('pool'), q.get('date')) };
    case '/api/verdict/index':    return { code: 200, body: viewC07(q.get('limit'), q.get('since')) };
    case '/healthz':              return { code: 200, body: { data: { status: 'up', readonly: true } } };
    default:                      return { code: 404, body: { error: 'E_NOT_FOUND', data: null, reason: 'route_not_registered' } };
  }
}

const server = http.createServer((req, res) => {
  const started = Date.now();
  let url;
  try { url = new URL(req.url, 'http://127.0.0.1'); }
  catch (_) { return envelope(res, 400, { error: 'E_BAD_PARAM', data: null }); }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    log('warn', 'readonly_violation', { method: req.method, path: url.pathname });
    return envelope(res, 405, { error: 'E_READONLY_VIOLATION', data: null, reason: 'readonly_service' });
  }

  let done = false;
  const timer = setTimeout(() => {          // 查询超时上限 2s
    if (done) return;
    done = true;
    log('error', 'query_timeout', { path: url.pathname });
    envelope(res, 500, { error: 'E_INTERNAL', data: null, reason: 'query_timeout' });
  }, QUERY_TIMEOUT_MS);

  try {
    const out = dispatch(url.pathname, url.searchParams);
    if (done) return;
    done = true; clearTimeout(timer);
    envelope(res, out.code, out.body);
    log('info', 'ok', { path: url.pathname, code: out.code, ms: Date.now() - started });
  } catch (e) {
    if (done) return;
    done = true; clearTimeout(timer);
    log('error', 'internal_error', { path: url.pathname, err: String(e && e.message) });
    envelope(res, 500, { error: 'E_INTERNAL', data: null, reason: 'internal_error' });
  }
});
server.keepAliveTimeout = 5000;

// ————————————————————— 启动（严格绑定） —————————————————————
function parseArgs(argv) {
  const a = { port: 3012, bind: '127.0.0.1' };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--port') a.port = Number(argv[++i]);
    else if (argv[i] === '--bind') a.bind = argv[++i];
  }
  return a;
}
function fail(reason, extra) {
  process.stderr.write(JSON.stringify(Object.assign(
    { level: 'error', event: 'startup_failed', reason, ts: isoNow() }, extra || {})) + '\n');
  process.exit(2);
}

const args = parseArgs(process.argv);
if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) {
  fail('E_BAD_PORT', { port: args.port });
}
// 显式拒绝任何非 loopback 绑定（0.0.0.0 / :: / * 一律拒）
if (args.bind !== '127.0.0.1') {
  fail('E_BIND_REFUSED', { requested: args.bind, allowed: '127.0.0.1',
    note: 'staging API 只允许绑定 127.0.0.1（契约 §4 硬约束）' });
}

server.on('error', err => fail('E_LISTEN_FAILED', { code: err.code, message: err.message }));
server.listen(args.port, args.bind, () => {
  log('info', 'listen', { bind: args.bind, port: args.port, pid: process.pid });
  process.stdout.write(JSON.stringify({
    level: 'info', event: 'listening', bind: args.bind, port: args.port, pid: process.pid, ts: isoNow()
  }) + '\n');
});
