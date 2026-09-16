// modules/quant.js — 量化「策略进程 / 策略算法」数据接口
// 方案2（后端实时）：实时读 data/ 下 P3 summary JSON + COO 节奏看板 markdown，
// 聚合后吐 JSON，前端 fetch 渲染文字表格。
//
// 注意：本模块只读 data/ 下 CSV/JSON 原文件，不做任何写入；量化脚本不在此重跑。
const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
// 【只读】两策略 7 天假跑日线数据源（modules/quant-paper.js；不写盘/不触链）
const paper = require('./quant-paper');

const DATA_DIR = path.join(__dirname, '..', 'data');
// COO 节奏看板（单一事实来源，只读）
const BOARD_PATH = process.env.QUANT_BOARD_PATH ||
  '/root/.openclaw/workspace-coo/memory/phase-rhythm-board.md';
// COO 可编辑文案（「今天该做什么 / 缺点&改进方案」，只读；改文案不改代码）
const OPS_PATH = process.env.QUANT_OPS_PATH ||
  '/root/.openclaw/workspace-coo/memory/quant-research/策略中台文案-v1.md';

const L6_FILE = path.join(DATA_DIR, 'p3_level6_cost_net_560_summary.json');
const L7_FILE = path.join(DATA_DIR, 'p3_level7_optimal_delta_560_summary.json');
const P4_OOS_FILE = path.join(DATA_DIR, 'p4_oos_walkforward_summary.json');
// 业务数字外置（改数字而不改代码）：两块卡（盈亏大卡 / 当前收益）的数字与口径文案
// 统一放在本文件；文件缺失或损坏 ⇒ 回落本模块内置原值，行为不变、不报错。
const BOARD_NUMBERS_FILE = process.env.QUANT_BOARD_NUMBERS ||
  path.join(DATA_DIR, 'quant_board_numbers.json');

// ─── 工具 ───
const r2 = n => Math.round(n * 100) / 100;

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return null;
  }
}

// 兼容 Python 脚本落盘的非标准 JSON（含 NaN / Infinity 字面量），先清洗再 parse。
function readJsonLenient(p) {
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const sanitized = raw.replace(/:\s*(NaN|-?Infinity)\b/g, ': null');
    return JSON.parse(sanitized);
  } catch (e) {
    return null;
  }
}

function readBoard() {
  try {
    return fs.readFileSync(BOARD_PATH, 'utf8');
  } catch (e) {
    return null;
  }
}

// 把一个 {median, mean, pos_frac, n} 块转成「已百分比格式化」结论（数值型）
function fmtNet(b) {
  if (!b || typeof b.median !== 'number') return null;
  return {
    median_pct: r2(b.median * 100),
    mean_pct: b.mean != null ? r2(b.mean * 100) : null,
    pos_frac_pct: b.pos_frac != null ? r2(b.pos_frac * 100) : null,
    n: b.n != null ? b.n : null,
  };
}

// ─── 盈亏大卡结论（Phase 4 样本外验证 · 选池后 23 真样本外） ───
// 来源：workspace-quant/memory/quant-research/P4批次2-汇总判定+口径核实-2026-09-06.md
// 运行时数字取自 data/quant_board_numbers.json；此常量仅作文件缺失/损坏时的回落值。
// 口径红线：均为「理想口径」（乐观上界），三重风险未计提，非可落袋收益。
const CONCLUSION_FALLBACK = {
  equal_weight: {
    label: '选池后等权样本外收益',
    interval_pct: [14.9, 20.4],
    note: '收口后（清伪OOS+三重风险补计提）：中位+14.9%~+20.4%/月（中枢+17.5%），等权判定 STAND；理想口径（乐观上界），非可落袋收益',
  },
  position_weighted: {
    label: '选池后仓位加权样本外收益',
    interval_pct: [-21.65, 16.03],
    note: '对照口径较弱：中位约+14%~+16%/月，最差-12.1%~-21.65%已击穿-10%门槛，规模化后风险放大',
  },
};

// 两块卡的「口径重算中」说明行（同样外置，改字不改码）
const DISCLAIMER_FALLBACK =
  '⏳ 口径重算中（2026-09-13）：研究层 gas 成本口径已修正、费份额正由常数改为状态量；下列数字为 2026-09-03/05 旧口径，重算完成后刷新。';

// 读 data/quant_board_numbers.json；缺失/损坏 ⇒ null（调用方走内置回落）
function loadBoardNumbers() {
  const d = readJsonLenient(BOARD_NUMBERS_FILE);
  return (d && typeof d === 'object') ? d : null;
}
function boardDisclaimer(n) {
  return (n && typeof n.disclaimer === 'string' && n.disclaimer) ? n.disclaimer : DISCLAIMER_FALLBACK;
}

function parseConclusion() {
  // Phase 4 样本外验证结论：数字来自 data/quant_board_numbers.json 的 conclusion 段
  // （不再从节奏看板正则提取 net_A/net_B 全池旧口径）；文件不可读 ⇒ 回落 CONCLUSION_FALLBACK。
  const n = loadBoardNumbers();
  const src = (n && n.conclusion) ? n.conclusion : CONCLUSION_FALLBACK;
  const out = JSON.parse(JSON.stringify(src));
  out.disclaimer = boardDisclaimer(n);
  return out;
}

// ─── markdown 表格解析（针对看板里「### P3 进度」「## Gate 状态追踪」两张表） ───
function parseRow(rowLine) {
  return rowLine.split('|').slice(1, -1).map(c => c.trim());
}
function isSeparator(rowLine) {
  const cells = rowLine.split('|').slice(1, -1);
  return cells.length > 0 && cells.every(c => /^:?-+:?$/.test(c.trim()));
}
function extractTable(lines, headingText) {
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === headingText) { start = i + 1; break; }
  }
  if (start < 0) return [];
  const rows = [];
  for (let i = start; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t.startsWith('|')) rows.push(t);
    else if (rows.length > 0) break;
  }
  if (rows.length < 2) return [];
  const header = parseRow(rows[0]);
  return rows.slice(1)
    .filter(r => !isSeparator(r))
    .map(r => {
      const cells = parseRow(r);
      const obj = {};
      header.forEach((h, i) => { obj[h] = cells[i] != null ? cells[i] : ''; });
      return obj;
    });
}

// ─── 进度解析（当前 Phase / 当前 Gate / Gate 状态表 / P3 各关状态） ───
// 方案1 主路径：解析 markdown；解析失败（关键字段缺失）回退硬编码快照（方案2）。
const PROGRESS_FALLBACK = {
  currentPhase: 'Phase 4 验证（Gate 3/4 ✅ 已放行）—— 策略一「试金石一号」已放行（依据：CEO 2026-09-13 裁决，GPT 统一回归终检流程停用；执行侧真钱一轮已于 2026-09-13 跑通，受控单次）。遗留：P0-1 hold-out 独立验证（时间不可逆，需未来数据）。',
  currentPhaseShort: 'Phase 4 验证',
  currentGate: 'Gate 3/4（验证门）—— ✅ 已放行（2026-09-13 CEO 裁决；GPT 统一回归终检流程停用，不再作为放行前置）。放行后遗留 P0-1（hold-out 独立验证）仍挂账，不因放行而消失。下一步 = Phase 5 生产门（Gate 5/6，🔒 未启动）。',
  currentGateShort: 'Gate 3/4（验证门）',
  gates: [
    { Gate: 'Gate 0', 属于: 'Phase 1 立项', 状态: '✅ 通过（2026-08-18）' },
    { Gate: 'Gate 1', 属于: 'Phase 2 数据质量门', 状态: '✅ 通过（2026-08-22）' },
    { Gate: 'Gate 2', 属于: 'Phase 3 数学门', 状态: '✅ 有条件放行（2026-09-03）' },
    { Gate: 'Gate 3/4', 属于: 'Phase 4 验证门', 状态: '✅ 已放行（2026-09-13 CEO 裁决）' },
    { Gate: 'Gate 5/6', 属于: 'Phase 5 生产门', 状态: '🔒 未启动' },
  ],
  p3Levels: [],
  fallback: true,
};

function parseProgress(text) {
  if (!text) return PROGRESS_FALLBACK;
  const lines = text.split('\n');
  const phaseM = text.match(/当前\s*Phase[：:]\s*([^\n*]+)/);
  const gateM = text.match(/当前\s*Gate[：:]\s*([^\n]+)/);
  const currentPhase = phaseM ? phaseM[1].trim() : null;
  const currentGate = gateM ? gateM[1].trim() : null;
  const gates = extractTable(lines, '## Gate 状态追踪');
  const p3Levels = extractTable(lines, '### P3 进度');

  const ok = currentPhase && currentGate && gates.length > 0;
  if (!ok) return PROGRESS_FALLBACK;

  return {
    currentPhase,
    currentPhaseShort: (currentPhase.split('（')[0] || currentPhase).trim(),
    currentGate,
    currentGateShort: (currentGate.split('（')[0] || currentGate).trim(),
    gates,
    p3Levels,
    fallback: false,
    source: BOARD_PATH,
  };
}

// ─── 作战看板文案（COO 维护，实时读盘） ───
// 文案文件为 markdown：`## ` 开头是区块标题，区块下 `- ` 开头是单条文案。
const OPS_FALLBACK = {
  strategy1: {
    today: [
      '① 成本口径重算进行中（gas 口径已修正、费份额校准中）；',
      '② 上实盘前留债未清：崩盘尾险 / 费率衰减 / 仓位加权回撤裂缝；25% 全撤红线执行路径暂无数据源；',
      '③ 执行侧自动降险未接入生产，接入前只靠人工看仓。',
    ],
    weaknesses: [
      '① 建的是「被动窄区间 LP」，不是立项本义的「抓妖币」——数学答错了题；',
      '② 收益数字建立在偏高成本口径 + 未建模费份额之上，属理想口径上界，重算完成前不作为结论；',
      '③ 可投池极少、小资金分不到肉；自动降险未接入生产。',
    ],
  },
};

function parseOps(text) {
  if (!text) return { fallback: true, ...OPS_FALLBACK };
  const lines = text.split('\n');
  const sections = {};      // 标题（去掉 `## `）-> 文案数组
  let cur = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('## ')) {
      cur = line.slice(3).trim();
      sections[cur] = [];
    } else if (cur && (line.startsWith('- ') || line.startsWith('* '))) {
      sections[cur].push(line.replace(/^[-*]\s+/, '').trim());
    }
  }
  // 按标题关键字归类（兼容 COO 微调标题措辞）
  const find = (keywords) => {
    for (const key of Object.keys(sections)) {
      if (keywords.some(k => key.includes(k))) return sections[key];
    }
    return null;
  };
  const today = find(['今天该做什么', '今天该做', '今日']);
  const weaknesses = find(['缺点', '改进方案', '改进', '缺点&改进', '缺点 & 改进']);
  const ok = (today && today.length) && (weaknesses && weaknesses.length);
  if (!ok) return { fallback: true, ...OPS_FALLBACK };
  return {
    fallback: false,
    source: OPS_PATH,
    strategy1: { today, weaknesses },
  };
}

// ─── 当前收益卡 · 样本外收益分布（Phase 4，修正后 23 真 OOS） ───
// 读 data/p4_oos_walkforward_summary.json（含 24 窗原始数组），并输出口径修正后的关键数字。
// 运行时数字取自 data/quant_board_numbers.json 的 oos 段；下面常量为文件缺失/损坏时的回落值。
// 修正数字与 data/p4_oos_judgment_corrected.json 的 corrected_23oos 完全一致
// （剔除窗口23 in-sample + fee×pin + il/κ 四件修正）。
// 口径红线：理想口径（乐观上界），三重风险未计提，非可落袋收益。
const OOS_CORRECTED = {
  equal_weight: { median_pct: 17.5, mean_pct: 20.0, pos_frac_pct: 96, worst_pct: -4.3 },
  position_weighted: { median_pct: 14.6, mean_pct: 15.5, pos_frac_pct: 83, worst_pct: -21.65 },
};
const OOS_CORRECTED_NOTE =
  '收口后（清伪OOS改13项+三重风险补计提）：23 真样本外窗；n_exit 日内修正、σ/κ 滚动、CAPTURE 滚动已计；理想口径（乐观上界），非可落袋收益';

function buildOos() {
  const d = readJsonLenient(P4_OOS_FILE);
  const ew = (d && Array.isArray(d.equal_weight_returns)) ? d.equal_weight_returns : null;
  const pw = (d && Array.isArray(d.position_weighted_returns)) ? d.position_weighted_returns : null;
  // 数字来自 data/quant_board_numbers.json 的 oos 段；文件不可读 ⇒ 回落 OOS_CORRECTED。
  const n = loadBoardNumbers();
  const nb = (n && n.oos) ? n.oos : null;
  const oosSrc = {
    caliber_note: (nb && nb.caliber_note) || OOS_CORRECTED_NOTE,
    equal_weight: (nb && nb.equal_weight) || OOS_CORRECTED.equal_weight,
    position_weighted: (nb && nb.position_weighted) || OOS_CORRECTED.position_weighted,
  };
  const oosOut = JSON.parse(JSON.stringify(oosSrc));
  return {
    source: P4_OOS_FILE,
    sourceExists: !!d,
    n_windows_raw: (ew && ew.length) || (d && (d.N_windows || d.n_windows_with_selection)) || null,
    n_oos: 23,
    excluded_windows: [23],
    excluded_reason: '窗口23 = 调参段本身（in-sample, off-by-one），从 OOS 统计剔除',
    caliber_note: oosOut.caliber_note,
    equal_weight: oosOut.equal_weight,
    position_weighted: oosOut.position_weighted,
    disclaimer: boardDisclaimer(n),
  };
}

// ─── 聚合结论 headline ───
function buildHeadline(l6, l7) {
  const h = { level6: null, level7: null, oos: buildOos() };
  if (l6 && l6.net) {
    h.level6 = {
      title: l6.title,
      n_total: l6.n_total,
      hold_days: l6.hold_days,
      all: {
        net_A: fmtNet(l6.net.all && l6.net.all.net_A),
        net_B: fmtNet(l6.net.all && l6.net.all.net_B),
        net_30d_deprecated: fmtNet(l6.net.all && l6.net.all.net_30d),
      },
      main: {
        net_A: fmtNet(l6.net.main && l6.net.main.net_A),
        net_B: fmtNet(l6.net.main && l6.net.main.net_B),
      },
      stable: {
        net_A: fmtNet(l6.net.stable && l6.net.stable.net_A),
        net_B: fmtNet(l6.net.stable && l6.net.stable.net_B),
      },
      stable_filtered: {
        net_A: fmtNet(l6.net.stable_filtered && l6.net.stable_filtered.net_A),
        net_B: fmtNet(l6.net.stable_filtered && l6.net.stable_filtered.net_B),
      },
    };
  }
  if (l7) {
    h.level7 = {
      title: l7.title,
      n_total: l7.n_total,
      optimal_delta_dist: l7.optimal_delta_dist || null,
      main_non_anomaly: (l7.net_by_caliber && l7.net_by_caliber.main_non_anomaly) ? {
        optimal_net: fmtNet(l7.net_by_caliber.main_non_anomaly.optimal_net),
        net_A: fmtNet(l7.net_by_caliber.main_non_anomaly.net_A),
        net_B: fmtNet(l7.net_by_caliber.main_non_anomaly.net_B),
      } : null,
    };
  }
  return h;
}

// ─── 路由 ───
router.get('/summary', (req, res) => {
  const l6 = readJson(L6_FILE);
  const l7 = readJson(L7_FILE);
  if (!l6 && !l7) {
    return res.status(500).json({ error: 'summary 数据文件不可读', updated: Date.now() });
  }
  res.json({
    updated: Date.now(),
    conclusion: parseConclusion(),
    headline: buildHeadline(l6, l7),
    level6: l6,
    level7: l7,
  });
});

router.get('/progress', (req, res) => {
  const board = readBoard();
  const p = parseProgress(board);
  res.json({ updated: Date.now(), ...p });
});

// 作战看板文案（今天该做什么 / 缺点&改进方案，COO 实时维护）
router.get('/ops', (req, res) => {
  let text = null;
  try { text = fs.readFileSync(OPS_PATH, 'utf8'); } catch (e) { text = null; }
  const p = parseOps(text);
  res.json({
    updated: Date.now(),
    source: OPS_PATH,
    opsExists: fs.existsSync(OPS_PATH),
    fallback: !!p.fallback,
    strategy1: p.strategy1,
  });
});

// 【只读】两策略 7 天假跑结果（契约写死）：无数据 ⇒ 200 + status=no_data
router.get('/paper', (req, res) => {
  try { res.json(paper.buildPaper()); }
  catch (e) { res.json(paper.noDataAll()); }
});

// 健康/元信息（可选，便于排查）
router.get('/', (req, res) => {
  res.json({
    updated: Date.now(),
    endpoints: ['/api/quant/summary', '/api/quant/progress', '/api/quant/ops'],
    boardPath: BOARD_PATH,
    boardExists: fs.existsSync(BOARD_PATH),
    l6Exists: fs.existsSync(L6_FILE),
    l7Exists: fs.existsSync(L7_FILE),
  });
});

module.exports = router;
