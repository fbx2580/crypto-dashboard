// modules/quant-paper.js — 【只读】两策略 7 天假跑（paper）日线数据 → GET /api/quant/paper
//
// 红线：
//   - 只读 daily.json，绝不写盘、不触链、不碰真钱、不起子进程。
//   - 数据源不存在 / JSON 损坏 / 无有效日期 ⇒ 该策略 status="no_data" + days=[]，整体仍 200。
//   - 不编数：文件里没有的字段一律回落类型零值（数字 0 / 对象 {} / judged 暂判），不改写文件。
const fs = require('fs');
const path = require('path');

// 数据源根目录（只读）。可用环境变量重定向以便自测。
const PAPER_DIR = process.env.QUANT_PAPER_DIR || '/root/.openclaw/quantcore/dryrun/paper';

// 契约写死：strategy_id / name 不许改
const STRATEGIES = [
  { strategy_id: 's1_touchstone', name: '策略一·试金石一号' },
  { strategy_id: 's2_range', name: '策略二·窄区间做市（换池型）' },
];

const JUDGED = ['正预期', '负预期', '暂时判不了'];
const JUDGED_DEFAULT = '暂时判不了';
const STATUS = ['paper_running', 'no_data', 'stopped'];

const num = v => (typeof v === 'number' && isFinite(v)) ? v : 0;
const int = v => (typeof v === 'number' && isFinite(v)) ? Math.trunc(v) : 0;
const isoOk = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v.trim());

// 兼容 Python 落盘的非标准 JSON（NaN / Infinity 字面量）——与 quant.js 同口径
function readJsonLenient(p) {
  try {
    const raw = fs.readFileSync(p, 'utf8');
    return JSON.parse(raw.replace(/:\s*(NaN|-?Infinity)\b/g, ': null'));
  } catch (e) {
    return null;
  }
}

function normalizeDay(d) {
  const rb = (d.rejects_by_code && typeof d.rejects_by_code === 'object'
    && !Array.isArray(d.rejects_by_code)) ? d.rejects_by_code : {};
  const rejects = {};
  for (const k of Object.keys(rb)) rejects[k] = num(rb[k]);
  return {
    day_utc: String(d.day_utc),
    nav_usd: num(d.nav_usd),
    pnl_usd_today: num(d.pnl_usd_today),
    pnl_usd_cum: num(d.pnl_usd_cum),
    fees_usd: num(d.fees_usd),
    boundary_pnl_usd: num(d.boundary_pnl_usd),
    gas_usd: num(d.gas_usd),
    entry_fee_usd: num(d.entry_fee_usd),
    cycles: int(d.cycles),
    exits: int(d.exits),
    avg_cycle_s: num(d.avg_cycle_s),
    hold_benchmark_usd: num(d.hold_benchmark_usd),
    open_positions: int(d.open_positions),
    rejects_by_code: rejects,
    data_freshness_s: num(d.data_freshness_s),
    judged: JUDGED.includes(d.judged) ? d.judged : JUDGED_DEFAULT,
    coverage_days: int(d.coverage_days),
  };
}

function noData(cfg) {
  return {
    strategy_id: cfg.strategy_id,
    name: cfg.name,
    status: 'no_data',
    days: [],
    total: { pnl_usd_cum: 0, judged: JUDGED_DEFAULT },
  };
}

function loadStrategy(cfg) {
  const file = path.join(PAPER_DIR, cfg.strategy_id, 'daily.json');
  const raw = readJsonLenient(file);
  if (!raw) return noData(cfg); // 文件不存在 / 损坏 ⇒ no_data

  const arr = Array.isArray(raw) ? raw : (Array.isArray(raw.days) ? raw.days : null);
  if (!Array.isArray(arr)) return noData(cfg);

  // 只保留带合法 day_utc 的条目；空集合视同无数据
  const days = arr
    .filter(d => d && typeof d === 'object'
      && typeof d.day_utc === 'string' && d.day_utc.trim())
    .map(normalizeDay)
    .sort((a, b) => (a.day_utc < b.day_utc ? -1 : a.day_utc > b.day_utc ? 1 : 0));
  if (!days.length) return noData(cfg);

  const status = (!Array.isArray(raw) && STATUS.includes(raw.status) && raw.status !== 'no_data')
    ? raw.status : 'paper_running';
  const last = days[days.length - 1];

  let updated = '';
  if (!Array.isArray(raw) && isoOk(raw.updated_at)) updated = raw.updated_at.trim();
  else {
    try { updated = fs.statSync(file).mtime.toISOString(); } catch (e) { updated = ''; }
  }

  return {
    strategy_id: cfg.strategy_id,
    name: cfg.name,
    status,
    days,
    total: { pnl_usd_cum: last.pnl_usd_cum, judged: last.judged },
    _updated_at: updated, // 内部用：聚合成顶层 updated_at，不外发
  };
}

function buildPaper() {
  const loaded = STRATEGIES.map(loadStrategy);
  const ups = loaded.map(s => s._updated_at).filter(Boolean).sort();
  const strategies = loaded.map(s => ({
    strategy_id: s.strategy_id,
    name: s.name,
    status: s.status,
    days: s.days,
    total: s.total,
  }));
  return { updated_at: ups.length ? ups[ups.length - 1] : '', strategies };
}

// 兜底：任何意外异常都退化成全员 no_data，保证 200 不崩
function noDataAll() {
  return {
    updated_at: '',
    strategies: STRATEGIES.map(noData),
  };
}

module.exports = { buildPaper, noDataAll, PAPER_DIR };
