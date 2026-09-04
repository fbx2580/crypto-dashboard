// modules/quant.js — 量化「策略进程 / 策略算法」数据接口
// 方案2（后端实时）：实时读 data/ 下 P3 summary JSON + COO 节奏看板 markdown，
// 聚合后吐 JSON，前端 fetch 渲染文字表格。
//
// 注意：本模块只读 data/ 下 CSV/JSON 原文件，不做任何写入；量化脚本不在此重跑。
const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();

const DATA_DIR = path.join(__dirname, '..', 'data');
// COO 节奏看板（单一事实来源，只读）
const BOARD_PATH = process.env.QUANT_BOARD_PATH ||
  '/root/.openclaw/workspace-coo/memory/phase-rhythm-board.md';
// COO 可编辑文案（「今天该做什么 / 缺点&改进方案」，只读；改文案不改代码）
const OPS_PATH = process.env.QUANT_OPS_PATH ||
  '/root/.openclaw/workspace-coo/memory/quant-research/策略中台文案-v1.md';

const L6_FILE = path.join(DATA_DIR, 'p3_level6_cost_net_560_summary.json');
const L7_FILE = path.join(DATA_DIR, 'p3_level7_optimal_delta_560_summary.json');

// ─── 工具 ───
const r2 = n => Math.round(n * 100) / 100;

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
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

// ─── 结论区间（CAPTURE 敏感性，三关卡最终验收结论，来源 phase-rhythm-board） ───
const CONCLUSION_FALLBACK = {
  net_A_passive_hold: {
    interval_pct: [-6.5, 1.7],
    note: '被动持有口径；CAPTURE 敏感，拐点≈0.50，仅手续费打 5 折以上才勉强转正',
  },
  net_B_rebalance: {
    interval_pct: [-74, -39],
    note: '出界再平衡口径；CAPTURE∈[0.2,0.6] 全区间为负，稳健',
  },
};

function parseConclusion(text) {
  if (!text) return CONCLUSION_FALLBACK;
  const na = text.match(/net_A\s*被动持有[^\n]*\[([-+]?\d+(?:\.\d+)?)%\s*,\s*([-+]?\d+(?:\.\d+)?)%\]/);
  const nb = text.match(/net_B\s*出界再平衡[^\n]*\[([-+]?\d+(?:\.\d+)?)%\s*,\s*([-+]?\d+(?:\.\d+)?)%\]/);
  const out = {};
  if (na) {
    out.net_A_passive_hold = {
      interval_pct: [parseFloat(na[1]), parseFloat(na[2])],
      note: '被动持有口径；CAPTURE 敏感，拐点≈0.50（来自节奏看板三关卡验收）',
    };
  }
  if (nb) {
    out.net_B_rebalance = {
      interval_pct: [parseFloat(nb[1]), parseFloat(nb[2])],
      note: '出界再平衡口径；CAPTURE∈[0.2,0.6] 全区间为负（来自节奏看板三关卡验收）',
    };
  }
  // 兜底：任一解析失败则整体回退，避免只回退一半造成口径混乱
  return (na && nb) ? out : CONCLUSION_FALLBACK;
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
  currentPhase: 'Phase 3 数学审查（12 关，Gate 2）',
  currentPhaseShort: 'Phase 3 数学审查',
  currentGate: 'Gate 2（数学门）✅ 有条件放行（2026-09-03）',
  currentGateShort: 'Gate 2（数学门）',
  gates: [
    { Gate: 'Gate 0', 属于: 'Phase 1 立项', 状态: '✅ 通过（2026-08-18）' },
    { Gate: 'Gate 1', 属于: 'Phase 2 数据质量门', 状态: '✅ 通过（2026-08-22）' },
    { Gate: 'Gate 2', 属于: 'Phase 3 数学门', 状态: '✅ 有条件放行（2026-09-03，前 7 关闭环）' },
    { Gate: 'Gate 3/4', 属于: 'Phase 4 验证门', 状态: '🔒 未启动' },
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
      '① 数学审查前 7 关已闭环、Gate 2 有条件放行；',
      '② 待 CEO 拍板：决策线 8~10（调仓触发/池筛选/仓位）+ 对抗线 11~12（拥挤/MEV-JIT）；',
      '③ 已知留债：手续费 4.5 折、gas 常数需实盘实测。',
    ],
    weaknesses: [
      '① 手续费折扣（CAPTURE 0.45）是拍脑袋假设非实测 → 需实盘校准；',
      '② 出界再平衡口径 net_B 全程负（-39%~-74%）→ 策略在当前模型不成立，待实盘验证。',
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

// ─── 聚合结论 headline ───
function buildHeadline(l6, l7) {
  const h = { level6: null, level7: null };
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
  const board = readBoard();
  if (!l6 && !l7) {
    return res.status(500).json({ error: 'summary 数据文件不可读', updated: Date.now() });
  }
  res.json({
    updated: Date.now(),
    conclusion: parseConclusion(board),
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
