// quant-strategy.js — DeFi 内部「策略研究运营中台」子 tab
// 自包含 IIFE，fetch /api/quant/{summary,progress,ops} 渲染「作战看板」。
// v2：升级为多策略列表 + 策略一 5 块作战看板（盈亏大卡 / 进度条 / 今天该做什么 / 当前收益 / 缺点&改进方案）。
(function () {
  'use strict';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // 数值 → 带符号百分比（v 为百分比数值，如 -1.06）
  function pct(v) {
    if (v == null || isNaN(v)) return '—';
    var n = parseFloat(v);
    return (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
  }

  function pctClass(v) {
    if (v == null || isNaN(v)) return '';
    return parseFloat(v) > 0 ? 'quant-badge-pos' : 'quant-badge-neg';
  }

  // ─── 区间结论：整段颜色判定 ───
  // 全正 → green；全负 → red；跨零 → amber（未定）
  function intervalTone(lo, hi) {
    if (lo == null || hi == null || isNaN(lo) || isNaN(hi)) return 'neutral';
    if (lo >= 0) return 'pos';
    if (hi < 0) return 'neg';
    return 'mix';
  }
  function intervalText(iv) {
    if (!iv || !Array.isArray(iv) || iv.length < 2) return '—';
    var lo = iv[0], hi = iv[1];
    var sign = function (v) { return v >= 0 ? '+' : ''; };
    return '[' + sign(lo) + lo + '%, ' + sign(hi) + hi + '%]';
  }

  // ─── 卡片渲染 ───

  function renderPnl(summary) {
    var el = document.getElementById('pnlBody');
    if (!el) return;
    var c = (summary && summary.conclusion) || {};
    var a = c.equal_weight;
    var b = c.position_weighted;
    if (!a && !b) { el.innerHTML = '<div class="quant-empty">无盈亏结论数据</div>'; return; }

    function chip(item, fallbackLabel) {
      var iv = item && item.interval_pct;
      var tone = intervalTone(iv && iv[0], iv && iv[1]);
      var badge = tone === 'pos' ? '🟢 盈利' : (tone === 'neg' ? '🔴 亏损' : (tone === 'mix' ? '🟡 跨零未定' : '—'));
      var cls = tone === 'pos' ? 'pnl-pos' : (tone === 'neg' ? 'pnl-neg' : (tone === 'mix' ? 'pnl-mix' : 'pnl-neutral'));
      var label = (item && item.label) || fallbackLabel;
      var note = item && item.note;
      return '<div class="pnl-chip ' + cls + '">' +
        '<div class="pnl-chip-label">' + esc(label) + '</div>' +
        '<div class="pnl-chip-value">' + esc(intervalText(iv)) + '</div>' +
        '<div class="pnl-chip-badge">' + badge + '</div>' +
        (note ? '<div class="pnl-chip-note">' + esc(note) + '</div>' : '') +
        '</div>';
    }

    var disc = (summary && summary.conclusion && summary.conclusion.disclaimer) || '';
    el.innerHTML = '<div class="pnl-chips">' +
      (a ? chip(a, '选池后等权样本外收益') : '') +
      (b ? chip(b, '选池后仓位加权样本外收益') : '') +
      '</div>' +
      '<div class="quant-note">区间呈现（禁单点），来源：Phase 4 样本外验证（理想口径）。</div>' +
      (disc ? '<div class="quant-note quant-disclaimer" style="font-weight:600">' + esc(disc) + '</div>' : '');
  }

  function renderProgress(progress) {
    var el = document.getElementById('progressBody');
    if (!el) return;
    if (!progress) { el.innerHTML = '<div class="quant-empty">进度数据加载失败</div>'; return; }

    var head = '<div class="quant-status-line">' +
      '<span class="quant-status-pill">当前 Phase：' + esc(progress.currentPhaseShort || progress.currentPhase || '—') + '</span>' +
      '<span class="quant-status-pill">当前 Gate：' + esc(progress.currentGateShort || progress.currentGate || '—') + '</span>' +
      '</div>';
    if (progress.fallback) {
      head += '<div class="quant-note">⚠️ 看板解析失败，显示内置快照</div>';
    }

    // Phase 步进条：从 gates 表推导 Phase 状态
    var gates = progress.gates || [];
    var steps = [];
    var phaseNames = { 'Phase 1': 'P1 立项', 'Phase 2': 'P2 数据', 'Phase 3': 'P3 数学', 'Phase 4': 'P4 验证', 'Phase 5': 'P5 生产' };
    gates.forEach(function (g) {
      var belong = g['属于'] || '';
      var m = belong.match(/Phase\s*\d/);
      if (!m) return;
      var key = m[0];
      var status = g['状态'] || '';
      var state = 'locked';
      if (/✅/.test(status)) state = 'done';
      else if (/🔶|进行|有条件|暂缓/.test(status)) state = 'active';
      else if (/🔒|未启动/.test(status)) state = 'locked';
      else state = 'pending';
      steps.push({ key: key, label: phaseNames[key] || key, state: state, status: status });
    });

    var stepper = '';
    if (steps.length) {
      stepper = '<div class="progress-stepper">';
      steps.forEach(function (s, i) {
        var dot = s.state === 'done' ? '✓' : (s.state === 'active' ? '●' : '○');
        stepper += '<div class="stepper-step ' + s.state + '">' +
          '<span class="stepper-dot">' + dot + '</span>' +
          '<span class="stepper-label">' + esc(s.label) + '</span>' +
          '</div>';
        if (i < steps.length - 1) stepper += '<div class="stepper-line ' + s.state + '"></div>';
      });
      stepper += '</div>';
      stepper += '<div class="quant-status-desc">' + esc(progress.currentPhase || '') + '</div>';
      stepper += '<div class="quant-status-desc">' + esc(progress.currentGate || '') + '</div>';
    }

    el.innerHTML = head + stepper;
  }

  function renderToday(ops) {
    var el = document.getElementById('todayBody');
    if (!el) return;
    var today = (ops && ops.strategy1 && ops.strategy1.today) || [];
    if (!today.length) { el.innerHTML = '<div class="quant-empty">暂无文案</div>'; return; }
    var html = '<ul class="board-list">';
    today.forEach(function (t) { html += '<li>' + esc(t) + '</li>'; });
    html += '</ul>';
    if (ops && ops.fallback) html += '<div class="quant-note">⚠️ 文案文件缺失/解析失败，显示内置初稿</div>';
    el.innerHTML = html;
  }

  function renderWeakness(ops) {
    var el = document.getElementById('weaknessBody');
    if (!el) return;
    var w = (ops && ops.strategy1 && ops.strategy1.weaknesses) || [];
    if (!w.length) { el.innerHTML = '<div class="quant-empty">暂无文案</div>'; return; }
    var html = '<ul class="board-list board-list-weakness">';
    w.forEach(function (t) { html += '<li>' + esc(t) + '</li>'; });
    html += '</ul>';
    el.innerHTML = html;
  }

  function renderReturn(summary) {
    var el = document.getElementById('returnBody');
    if (!el) return;
    var h = (summary && summary.headline) || {};
    var oos = h.oos;

    // 数值 stat：带 +/- 号、按正负取色（用于中位/均值/最差）
    function statVal(label, v) {
      return '<div class="return-stat">' +
        '<span class="return-stat-label">' + esc(label) + '</span>' +
        '<span class="return-stat-value ' + pctClass(v) + '">' + pct(v) + '</span>' +
        '</div>';
    }

    // 正占比 stat：0~100 的占比，不带 +/- 号更直观
    function statFrac(label, v) {
      var cls = (v != null && !isNaN(v)) ? pctClass(v) : '';
      var txt = (v == null || isNaN(v)) ? '—' : (parseFloat(v).toFixed(2) + '%');
      return '<div class="return-stat">' +
        '<span class="return-stat-label">' + esc(label) + '</span>' +
        '<span class="return-stat-value ' + cls + '">' + txt + '</span>' +
        '</div>';
    }

    function oosGroup(title, g) {
      if (!g) return '';
      return '<div class="return-group">' +
        '<div class="return-group-title">' + esc(title) + '</div>' +
        statVal('中位（median_pct）', g.median_pct) +
        statVal('均值（mean_pct）', g.mean_pct) +
        statFrac('正占比（pos_frac_pct）', g.pos_frac_pct) +
        statVal('最差（worst_pct）', g.worst_pct) +
        '</div>';
    }

    var html = '';
    if (oos) {
      if (oos.caliber_note) {
        html += '<div class="quant-note">' + esc(oos.caliber_note) + '</div>';
      }
      if (oos.disclaimer) {
        html += '<div class="quant-note quant-disclaimer" style="font-weight:600">' + esc(oos.disclaimer) + '</div>';
      }
      html += oosGroup('等权（equal_weight）', oos.equal_weight);
      html += oosGroup('仓位加权（position_weighted）', oos.position_weighted);
    }

    // 区间（结论，自动读 summary）
    var c = (summary && summary.conclusion) || {};
    if (c.equal_weight || c.position_weighted) {
      html += '<div class="return-interval">';
      if (c.equal_weight) html += '<div>' + esc(c.equal_weight.label || '选池后等权样本外收益') + ' 区间：' + esc(intervalText(c.equal_weight.interval_pct)) + '</div>';
      if (c.position_weighted) html += '<div>' + esc(c.position_weighted.label || '选池后仓位加权样本外收益') + ' 区间：' + esc(intervalText(c.position_weighted.interval_pct)) + '</div>';
      html += '</div>';
    }

    if (!html) { html = '<div class="quant-empty">无收益数据</div>'; }
    el.innerHTML = html;
  }

  async function refreshQuantStrategy() {
    var meta = document.getElementById('quantMeta');
    try {
      var pr = fetch('/api/quant/progress').then(function (r) { return r.ok ? r.json() : null; });
      var su = fetch('/api/quant/summary').then(function (r) { return r.ok ? r.json() : null; });
      var op = fetch('/api/quant/ops').then(function (r) { return r.ok ? r.json() : null; });
      var res = await Promise.all([pr, su, op]);
      renderProgress(res[0]);
      renderPnl(res[1]);
      renderReturn(res[1]);
      renderToday(res[2]);
      renderWeakness(res[2]);
      if (meta) {
        var t = (res[1] && res[1].updated) ? new Date(res[1].updated).toLocaleTimeString() : '—';
        meta.textContent = '更新于 ' + t + ' · 盈亏/进度/收益实时读数据 · 文案由 COO 维护';
      }
    } catch (e) {
      if (meta) meta.textContent = '加载失败：' + (e && e.message ? e.message : e);
    }
  }

  // DeFi 内部子 tab 切换（独立作用域，不与市场情绪 tab 的 .sub-tab 冲突）
  function switchDefiSubTab(btn, tabId) {
    document.querySelectorAll('.defi-sub-tab').forEach(function (b) {
      b.classList.remove('active');
      b.style.background = 'var(--surface2)';
      b.style.color = 'var(--text)';
    });
    btn.classList.add('active');
    btn.style.background = 'var(--accent)';
    btn.style.color = '#fff';
    document.querySelectorAll('.defi-sub-content').forEach(function (c) {
      c.style.display = 'none';
    });
    var el = document.getElementById(tabId);
    if (el) el.style.display = '';
    if (tabId === 'defiStrategy') refreshQuantStrategy();
  }
  window.switchDefiSubTab = switchDefiSubTab;

  // 多策略列表切换
  function switchStrategy(id) {
    document.querySelectorAll('.strategy-card').forEach(function (c) {
      c.classList.remove('active');
    });
    var card = document.querySelector('.strategy-card[data-strategy="' + id + '"]');
    if (card) card.classList.add('active');

    var map = { '1': 'strategyBoard1', '2': 'strategyBoard2', '3': 'strategyBoard3', 'add': 'strategyBoardAdd' };
    document.querySelectorAll('.strategy-board').forEach(function (b) { b.style.display = 'none'; });
    var target = document.getElementById(map[id]);
    if (target) target.style.display = '';
  }
  window.switchStrategy = switchStrategy;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { refreshQuantStrategy(); });
  } else {
    refreshQuantStrategy();
  }

  // 轮询：仅在「策略研究运营中台」子 tab 可见时刷新（30s）
  setInterval(function () {
    var s = document.getElementById('defiStrategy');
    if (s && s.style.display !== 'none') refreshQuantStrategy();
  }, 30000);
})();
