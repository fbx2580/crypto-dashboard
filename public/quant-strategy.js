// quant-strategy.js — DeFi 内部「策略进程」子 tab
// 自包含 IIFE（照抄 defi-pools.js 模式），fetch /api/quant/* 渲染文字表格。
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

  // 无符号百分比（占比类，0~100%）
  function pctPlain(v) {
    if (v == null || isNaN(v)) return '—';
    return parseFloat(v).toFixed(2) + '%';
  }

  function table(headers, rows) {
    var h = '<tr>' + headers.map(function (x) { return '<th>' + esc(x) + '</th>'; }).join('') + '</tr>';
    var b = rows.map(function (r) {
      return '<tr>' + r.map(function (c) { return '<td>' + c + '</td>'; }).join('') + '</tr>';
    }).join('');
    return '<div class="quant-table-wrap"><table class="token-table defi-table quant-table">' +
      '<thead>' + h + '</thead><tbody>' + b + '</tbody></table></div>';
  }

  function renderProgress(p) {
    var el = document.getElementById('quantProgress');
    if (!el) return;
    if (!p) { el.innerHTML = '<div class="quant-empty">进度数据加载失败</div>'; return; }

    var head = '<div class="quant-status-line">' +
      '<span class="quant-status-pill">当前 Phase：' + esc(p.currentPhaseShort || p.currentPhase || '—') + '</span>' +
      '<span class="quant-status-pill">当前 Gate：' + esc(p.currentGateShort || p.currentGate || '—') + '</span>' +
      '</div>';
    if (p.fallback) {
      head += '<div class="quant-note">⚠️ 看板解析失败，显示内置快照</div>';
    }
    head += '<div class="quant-status-desc">' + esc(p.currentPhase || '') + '</div>';
    head += '<div class="quant-status-desc">' + esc(p.currentGate || '') + '</div>';

    var html = head;

    // Gate 状态表
    var gates = p.gates || [];
    if (gates.length) {
      html += '<div class="quant-section-title">🚪 Gate 状态</div>';
      html += table(['Gate', '属于', '状态'], gates.map(function (g) {
        return [esc(g.Gate), esc(g['属于']), esc(g['状态'])];
      }));
    }

    // P3 各关状态表
    var levels = p.p3Levels || [];
    if (levels.length) {
      html += '<div class="quant-section-title">🔬 P3 各关状态</div>';
      html += table(['关卡', '内容', '状态'], levels.map(function (l) {
        return [esc(l['关卡']), esc(l['内容']), esc(l['状态'])];
      }));
    }

    el.innerHTML = html;
  }

  function renderSummary(s) {
    var el = document.getElementById('quantSummary');
    if (!el) return;
    if (!s) { el.innerHTML = '<div class="quant-empty">结论数据加载失败</div>'; return; }

    var h = s.headline || {};
    var html = '';

    // 结论区间（三关卡验收，区间呈现禁单点）
    var c = s.conclusion || {};
    if (c.net_A_passive_hold || c.net_B_rebalance) {
      html += '<div class="quant-section-title">🎯 最终结论（区间呈现，禁单点）</div>';
      var rows = [];
      if (c.net_A_passive_hold) {
        var a = c.net_A_passive_hold;
        rows.push(['net_A 被动持有', '[' + a.interval_pct[0] + '%, ' + (a.interval_pct[1] >= 0 ? '+' : '') + a.interval_pct[1] + '%]', esc(a.note || '')]);
      }
      if (c.net_B_rebalance) {
        var b2 = c.net_B_rebalance;
        rows.push(['net_B 出界再平衡', '[' + b2.interval_pct[0] + '%, ' + (b2.interval_pct[1] >= 0 ? '+' : '') + b2.interval_pct[1] + '%]', esc(b2.note || '')]);
      }
      html += table(['口径', '区间', '说明'], rows);
    }

    // L6 成本建模结论
    var l6 = h.level6;
    if (l6) {
      html += '<div class="quant-section-title">💸 第 6 关 · 成本建模（' + esc(l6.title || '') + '）</div>';
      function netRow(label, x) {
        if (!x) return [label, '—', '—', '—', '—'];
        return [label,
          '<span class="' + pctClass(x.median_pct) + '">' + pct(x.median_pct) + '</span>',
          pct(x.mean_pct),
          pctPlain(x.pos_frac_pct),
          x.n != null ? x.n : '—'];
      }
      html += table(['口径', '净收益中位', '净收益均值', '正收益占比', 'n'],
        [
          netRow('全池 · net_A 被动持有', l6.all && l6.all.net_A),
          netRow('全池 · net_B 出界再平衡', l6.all && l6.all.net_B),
          netRow('稳定池 · net_A 被动持有', l6.stable && l6.stable.net_A),
          netRow('稳定池 · net_B 出界再平衡', l6.stable && l6.stable.net_B),
          netRow('全池 · net_30d（旧口径·作废对照）', l6.all && l6.all.net_30d_deprecated),
        ]);
      html += '<div class="quant-note">net_A=被动持有（去 gas/滑点）；net_B=出界即再平衡；net_30d 为旧混搭口径已作废，仅对照。</div>';
    }

    // L7 最优 Δ 决策结论
    var l7 = h.level7;
    if (l7) {
      html += '<div class="quant-section-title">🧭 第 7 关 · 最优 Δ 决策（' + esc(l7.title || '') + '）</div>';
      var d = l7.optimal_delta_dist || {};
      var allDist = d.all_non_anomaly;
      var mainDist = d.main_non_anomaly;
      if (allDist) {
        html += table(['范围', 'd05(0.5%)', 'd1(1%)', 'd2(2%)', 'd5(5%)', '合计'],
          [
            ['全池(非异常)', allDist.d05, allDist.d1, allDist.d2, allDist.d5, allDist.n_opt],
            (mainDist ? ['主攻池(非异常)', mainDist.d05, mainDist.d1, mainDist.d2, mainDist.d5, mainDist.n_opt] : null),
          ].filter(Boolean));
      }
      var m = l7.main_non_anomaly;
      if (m) {
        html += table(['主攻池口径', '净收益中位', '净收益均值', '正收益占比', 'n'],
          [
            ['最优 Δ · net', '<span class="' + pctClass(m.optimal_net && m.optimal_net.median_pct) + '">' + pct(m.optimal_net && m.optimal_net.median_pct) + '</span>', pct(m.optimal_net && m.optimal_net.mean_pct), pctPlain(m.optimal_net && m.optimal_net.pos_frac_pct), m.optimal_net && m.optimal_net.n],
            ['net_A 被动持有', '<span class="' + pctClass(m.net_A && m.net_A.median_pct) + '">' + pct(m.net_A && m.net_A.median_pct) + '</span>', pct(m.net_A && m.net_A.mean_pct), pctPlain(m.net_A && m.net_A.pos_frac_pct), m.net_A && m.net_A.n],
            ['net_B 出界再平衡', '<span class="' + pctClass(m.net_B && m.net_B.median_pct) + '">' + pct(m.net_B && m.net_B.median_pct) + '</span>', pct(m.net_B && m.net_B.mean_pct), pctPlain(m.net_B && m.net_B.pos_frac_pct), m.net_B && m.net_B.n],
          ]);
      }
      html += '<div class="quant-note">最优 Δ 按 σ 桶分布，d5(5%) 仍为主导；数据源：p3_level7_optimal_delta_560_summary.json</div>';
    }

    if (!l6 && !l7) {
      html = '<div class="quant-empty">无结论数据</div>';
    }
    el.innerHTML = html;
  }

  async function refreshQuantStrategy() {
    var meta = document.getElementById('quantMeta');
    try {
      var pr = fetch('/api/quant/progress').then(function (r) { return r.ok ? r.json() : null; });
      var su = fetch('/api/quant/summary').then(function (r) { return r.ok ? r.json() : null; });
      var res = await Promise.all([pr, su]);
      renderProgress(res[0]);
      renderSummary(res[1]);
      if (meta) {
        var t = res[1] && res[1].updated ? new Date(res[1].updated).toLocaleTimeString() : '—';
        meta.textContent = '更新于 ' + t + ' · 后端实时读取 data/ + 节奏看板';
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

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { refreshQuantStrategy(); });
  } else {
    refreshQuantStrategy();
  }

  // 轮询：仅在「策略进程」子 tab 可见时刷新（30s，对齐 defi-pools.js）
  setInterval(function () {
    var s = document.getElementById('defiStrategy');
    if (s && s.style.display !== 'none') refreshQuantStrategy();
  }, 30000);
})();
