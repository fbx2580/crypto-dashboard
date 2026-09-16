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
      // P-1（2026-09-13）：本卡 conclusion 段 = 2026-09-03/05 旧口径（见页面 disclaimer）
      // ⇒ 一律套 .pnl-old 灰化，并压掉 🟢盈利 / 🟡跨零未定 徽章，改为中性「旧口径」标记。
      var badge = '⚠️ 旧口径 · 不可作结论';
      var cls = tone === 'pos' ? 'pnl-pos' : (tone === 'neg' ? 'pnl-neg' : (tone === 'mix' ? 'pnl-mix' : 'pnl-neutral'));
      var label = (item && item.label) || fallbackLabel;
      var note = item && item.note;
      return '<div class="pnl-chip pnl-old ' + cls + '">' +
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

  // A（2026-09-13）：正文**首次出现**的旧代号 → 「友好名（原代号 试金石一号）」，其余出现一律保留原代号。
  // 仅作用于渲染层显示：不改后端/接口/数据，不改其余字面；括号内保留原代号 ⇒ 不构成删/软化。
  function renameFirstCodeLine(text) {
    var code = '试金石一号';
    var friendly = '双币窄区间做市（原代号 试金石一号）';
    var s = String(text == null ? '' : text);
    var i = s.indexOf(code);
    if (i === -1) return s;
    if (s.slice(0, i).indexOf('双币窄区间做市') !== -1) return s; // 已展开，避免二次替换
    return s.slice(0, i) + friendly + s.slice(i + code.length);
  }

  // ─── 研究侧 / 执行侧 两行状态（严禁合并、严禁美化）───
  // 研究侧：逐字取自 /api/quant/progress（COO 节奏看板），一个字不改；
  // 执行侧：只陈述 2026-09-13 已发生的实测事实（来源=落盘证据 JSON）。
  var RESEARCH_FALLBACK = 'Phase 4 验证（Gate 3/4 ✅ 已放行）—— 策略一「试金石一号」已放行（依据：CEO 2026-09-13 裁决，GPT 统一回归终检流程停用；执行侧真钱一轮已于 2026-09-13 跑通，受控单次）。遗留：P0-1 hold-out 独立验证（时间不可逆，需未来数据）。';
  var GATE_FALLBACK = 'Gate 3/4（验证门）—— ✅ 已放行（2026-09-13 CEO 裁决；GPT 统一回归终检流程停用，不再作为放行前置）。放行后遗留 P0-1（hold-out 独立验证）仍挂账，不因放行而消失。下一步 = Phase 5 生产门（Gate 5/6，🔒 未启动）。';

  function splitStatus(progress, rm) {
    var research = renameFirstCodeLine((progress && progress.currentPhase) || RESEARCH_FALLBACK);
    var gate = (progress && progress.currentGate) || GATE_FALLBACK;
    var execLine = '执行侧数据加载中…';
    if (rm) {
      execLine = '真钱一轮已跑通（' + (rm.when_bj || '') + '；' + rm.tx_count + ' 笔真链写全部 status=1；净损耗 −$' + Math.abs(parseFloat(rm.net_loss_usd)).toFixed(6) + '）';
    }
    var rowStyle = 'display:flex;gap:8px;align-items:flex-start;margin:4px 0;line-height:1.5;';
    var tagStyle = 'flex:0 0 auto;font-weight:600;';
    return '<div class="quant-status-split" style="border:1px solid var(--border,#333);border-radius:6px;padding:8px 10px;margin-bottom:8px;">' +
      '<div class="quant-status-row status-research" style="' + rowStyle + '">' +
        '<span class="quant-status-tag" style="' + tagStyle + 'color:#f0a020">🔬 研究侧</span>' +
        '<span class="quant-status-text">' + esc(research) + '</span>' +
      '</div>' +
      '<div class="quant-status-row status-research-gate" style="' + rowStyle + '">' +
        '<span class="quant-status-tag" style="' + tagStyle + 'color:#f0a020">🔬 研究侧·门</span>' +
        '<span class="quant-status-text">' + esc(gate) + '</span>' +
      '</div>' +
      '<div class="quant-status-row status-exec" style="' + rowStyle + 'border-top:1px dashed var(--border,#333);padding-top:6px;">' +
        '<span class="quant-status-tag" style="' + tagStyle + 'color:var(--green,#3fb950)">💵 执行侧</span>' +
        '<span class="quant-status-text">' + esc(execLine) + '</span>' +
      '</div>' +
      '<div class="quant-note" style="margin-top:2px">两行互不覆盖：研究侧已放行（CEO 2026-09-13 裁决）≠ 执行侧自动实盘（真钱一轮为受控单次实测；实盘仍需服务器侧武装 + 单次券）。</div>' +
      '</div>';
  }

  // ─── 「💵 真钱闭环」卡：全部数字取自落盘证据，不编、不估 ───
  var LAST_CALIBRATED = null;

  function rmRow(k, v) {
    return '<div class="rm-row" style="display:flex;gap:8px;margin:3px 0;line-height:1.5;">' +
      '<span class="rm-k" style="flex:0 0 42%;color:var(--text2,#999)">' + esc(k) + '</span>' +
      '<span class="rm-v" style="flex:1 1 auto">' + esc(v) + '</span></div>';
  }
  function usd(v, digits) {
    var n = parseFloat(v);
    if (isNaN(n)) return '—';
    return '−$' + Math.abs(n).toFixed(digits == null ? 6 : digits);
  }

  function renderRealMoney(rm) {
    var el = document.getElementById('realMoneyBody');
    if (!el) return;
    if (!rm) { el.innerHTML = '<div class="quant-empty">真钱闭环数据不可用（静态 JSON 未加载）</div>'; return; }
    var bd = rm.tx_breakdown || {};
    el.innerHTML =
      rmRow('链上凭证 tokenId', String(rm.token_id) + '（' + (rm.token_id_note || '本轮结束已 burn') + '）') +
      rmRow('执行档位 / 账本归类', rm.tier_classification || '—') +
      rmRow('nonce 区间（写前→写后）', rm.nonce_from + ' → ' + rm.nonce_to + '（净增 ' + (rm.nonce_to - rm.nonce_from) + ' 笔写）') +
      rmRow('真链笔数', rm.tx_count + ' 笔，全部 status=1（开仓 ' + (bd['开仓'] || 0) + ' / 撤仓 ' + (bd['撤仓'] || 0) + ' / 归一 ' + (bd['归一'] || 0) + '）') +
      rmRow('花费（gas）', rm.gas_bnb + ' BNB ≈ $' + rm.gas_usd) +
      rmRow('整轮净损耗', usd(rm.net_loss_usd) + '（其中非 gas 残差 ' + usd(rm.residual_excl_gas_usd) + '）') +
      rmRow('最近一次时间', (rm.when_bj || '') + '（UTC ' + (rm.when_utc || '') + '）') +
      rmRow('当前是否有在仓仓位', rm.position_now || '—') +
      '<div class="quant-note" style="margin-top:6px">口径：' + esc(rm.caliber || '') + '；' + esc(rm.gas_context || '') + '</div>' +
      '<div class="quant-note">证据：<code>' + esc(rm.evidence || '') + '</code></div>';
  }

  function renderProgress(progress, rm) {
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

    // 2026-09-13 极简重构（只拆输出，不改任何文案/口径）：
    //   首屏① progressBody = pills + stepper（+ fallback 提示）
    //   详情  researchBody = splitStatus() 研究侧/研究侧·门/执行侧 三段原文整块（字/标点零改动）
    var researchBlock = splitStatus(progress, rm);
    var researchEl = document.getElementById('researchBody');
    if (researchEl) {
      // fallback 提示「双写」：首屏 + 详情都在（口径保护，不能只藏详情）
      researchEl.innerHTML = (progress.fallback ? '<div class="quant-note">⚠️ 看板解析失败，显示内置快照</div>' : '') + researchBlock;
      el.innerHTML = head + stepper;
    } else {
      // 回落：老 HTML 未同步（无 researchBody）→ 保持旧行为，避免首屏空白
      el.innerHTML = researchBlock + head + stepper;
    }
  }

  function renderToday(ops) {
    var el = document.getElementById('todayBody');
    if (!el) return;
    // 2026-09-17 文案外置：strategy-board.json 的 today_items 优先（改文案不改代码）；留空则沿用后端 /api/quant/ops 文案
    var _tc = copyOf('s1_touchstone');
    var today = (_tc && _tc.today_items && _tc.today_items.length) ? _tc.today_items : ((ops && ops.strategy1 && ops.strategy1.today) || []);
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
    // 2026-09-17 文案外置：strategy-board.json 的 weakness_items 优先；留空则沿用后端文案
    var _wc = copyOf('s1_touchstone');
    var w = (_wc && _wc.weakness_items && _wc.weakness_items.length) ? _wc.weakness_items : ((ops && ops.strategy1 && ops.strategy1.weaknesses) || []);
    if (!w.length) { el.innerHTML = '<div class="quant-empty">暂无文案</div>'; return; }
    var html = '<ul class="board-list board-list-weakness">';
    w.forEach(function (t) { html += '<li>' + esc(t) + '</li>'; });
    html += '</ul>';
    el.innerHTML = html;
  }

  function renderReturn(summary) {
    var el = document.getElementById('returnBody');
    if (!el) return;
    // 2026-09-13 极简重构：首屏只留区间 + 一行口径保护；明细整块迁入 returnDetailBody
    var detailEl = document.getElementById('returnDetailBody');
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

    var detailHtml = '';
    if (oos) {
      if (oos.caliber_note) {
        detailHtml += '<div class="quant-note">' + esc(oos.caliber_note) + '</div>';
      }
      if (oos.disclaimer) {
        detailHtml += '<div class="quant-note quant-disclaimer" style="font-weight:600">' + esc(oos.disclaimer) + '</div>';
      }
      detailHtml += oosGroup('等权（equal_weight）', oos.equal_weight);
      detailHtml += oosGroup('仓位加权（position_weighted）', oos.position_weighted);
    }

    // 区间（结论，自动读 summary）→ 首屏②（原样保留，含 .pnl-old 灰化）
    var c = (summary && summary.conclusion) || {};
    var screenHtml = '';
    if (c.equal_weight || c.position_weighted) {
      // P-1（2026-09-13）：区间行与盈亏大卡同源（summary.conclusion），同为 2026-09-03/05 旧口径 ⇒ 一并灰化
      screenHtml += '<div class="return-interval pnl-old">';
      if (c.equal_weight) screenHtml += '<div>' + esc(c.equal_weight.label || '选池后等权样本外收益') + ' 区间：' + esc(intervalText(c.equal_weight.interval_pct)) + '</div>';
      if (c.position_weighted) screenHtml += '<div>' + esc(c.position_weighted.label || '选池后仓位加权样本外收益') + ' 区间：' + esc(intervalText(c.position_weighted.interval_pct)) + '</div>';
      screenHtml += '</div>';
    }
    // 首屏一行口径保护（复用原文词，不新增结论）：旧口径 + ⏳ 未收口
    var pendingList = (LAST_CALIBRATED && LAST_CALIBRATED.pending) || [];
    screenHtml += '<div class="quant-note">⚠️ 旧口径 · 不可作结论' +
      (pendingList.length ? ' ｜ ⏳ 未收口（勿当结论）' : '') +
      '</div>';

    var cal = LAST_CALIBRATED;
    if (cal) {
      detailHtml += '<div class="return-group return-calibrated"><div class="return-group-title">✅ 已收口口径（费份额校准 · 2026-09-13）</div>';
      (cal.items || []).forEach(function (it) {
        detailHtml += '<div class="quant-note">· ' + esc(it.label) + '：' + esc(it.before) + ' → <b>' + esc(it.after) + '</b>' + (it.scope ? '（' + esc(it.scope) + '）' : '') + '</div>';
      });
      if (cal.effect) detailHtml += '<div class="quant-note">' + esc(cal.effect) + '</div>';
      detailHtml += '</div>';
      // P-3（2026-09-13）：未收口项拆为**并列独立块**，不得嵌在「✅ 已收口口径」块内部
      if (cal.pending && cal.pending.length) {
        detailHtml += '<div class="return-group return-pending">' +
          '<div class="return-group-title" style="color:var(--red,#f85149)">⏳ 未收口（勿当结论）</div>' +
          '<div class="quant-note quant-disclaimer" style="font-weight:600">以下 ' + cal.pending.length + ' 项未收口（勿当结论）：' + esc(cal.pending.join('；')) + '</div>' +
          '</div>';
      }
    }

    if (detailEl) {
      detailEl.innerHTML = detailHtml || '<div class="quant-empty">无收益数据</div>';
      el.innerHTML = screenHtml;
    } else {
      // 回落：老 HTML 未同步（无 returnDetailBody）→ 保持旧行为与旧顺序，避免首屏空白
      var fallbackHtml = detailHtml + screenHtml;
      if (!fallbackHtml) fallbackHtml = '<div class="quant-empty">无收益数据</div>';
      el.innerHTML = fallbackHtml;
    }
  }

  async function refreshQuantStrategy() {
    var meta = document.getElementById('quantMeta');
    try {
      var pr = fetch('/api/quant/progress').then(function (r) { return r.ok ? r.json() : null; });
      var su = fetch('/api/quant/summary').then(function (r) { return r.ok ? r.json() : null; });
      var op = fetch('/api/quant/ops').then(function (r) { return r.ok ? r.json() : null; });
      // 零重启路径：真钱闭环数据优先取 /api/quant/summary（后端放行后自带），否则回落静态 /quant-real-money.json
      var rmf = fetch('/quant-real-money.json?t=' + Date.now()).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
      // 2026-09-17 重构：① 文案外置文件 strategy-board.json ② 7 天假跑只读数据 /api/quant/paper
      // 两者任一取不到都不影响其它块（paper 404/空 ⇒ 面板显示「暂无假跑数据」，不编数、不抛错）
      var cp = loadBoardCopy();
      var pp = fetch('/api/quant/paper?t=' + Date.now()).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
      var res = await Promise.all([pr, su, op, rmf, pp, cp]);
      var rmFile = res[3];
      var rm = (res[1] && res[1].conclusion && res[1].conclusion.real_money) || (rmFile && rmFile.real_money) || null;
      LAST_CALIBRATED = (res[1] && res[1].conclusion && res[1].conclusion.calibrated) || (rmFile && rmFile.calibrated) || null;
      renderProgress(res[0], rm);
      renderPnl(res[1]);
      renderReturn(res[1]);
      renderRealMoney(rm);
      renderToday(res[2]);
      renderWeakness(res[2]);
      renderStrategyCards();   // 策略卡名 + 状态 pill（真实状态；文案来自外置文件）
      applyBlockTitles();      // 各块标题外置
      renderBoard2();          // 策略二作战看板 5 块（内容来自外置文件）
      renderPaperPanel(res[4]); // 第 6 块：7 天假跑（策略一/策略二 分开显示）
      if (meta) {
        var t = (res[1] && res[1].updated) ? new Date(res[1].updated).toLocaleTimeString() : '—';
        meta.textContent = '更新于 ' + t + ' · 盈亏/进度/收益实时读数据 · 文案由 COO 维护';
      }
    } catch (e) {
      if (meta) meta.textContent = '加载失败：' + (e && e.message ? e.message : e);
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // 2026-09-17 中台重构新增：
  //   ① 文案外置：public/strategy-board.json（改文案不改代码）
  //   ② 第 6 块：7 天假跑实时面板（策略一 / 策略二 分开显示）
  // 硬约束：假跑数据只读 GET /api/quant/paper。取不到 / 为空 / 字段缺失 ⇒ 显示「暂无假跑数据」
  //         或「—」，**绝不编数**，**绝不抛错**（本模块全 try/catch，页面不会 500）。
  // ═══════════════════════════════════════════════════════════════════════════════
  var BOARD_COPY = null;
  var BOARD_COPY_URL = '/strategy-board.json?v=20260917';

  function loadBoardCopy() {
    return fetch(BOARD_COPY_URL)
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { BOARD_COPY = j || null; return BOARD_COPY; })
      .catch(function () { BOARD_COPY = null; return null; });
  }
  function copyOf(k) {
    return (BOARD_COPY && BOARD_COPY.strategies && BOARD_COPY.strategies[k]) || null;
  }
  function paperCfg(k, dflt) {
    var c = (BOARD_COPY && BOARD_COPY.paper_panel) || null;
    return (c && c[k] != null) ? c[k] : dflt;
  }

  // ── 策略卡：卡片名 + 状态 pill（真实状态；文案外置） ──
  var PILL_IDS = { s1_touchstone: 'statusPill1', s2_range: 'statusPill2', s3_placeholder: 'statusPill3', s4_new: 'statusPillAdd' };
  var CARD_KEYS = { s1_touchstone: '1', s2_range: '2', s3_placeholder: '3', s4_new: 'add' };
  function renderStrategyCards() {
    Object.keys(PILL_IDS).forEach(function (k) {
      var c = copyOf(k); if (!c) return;
      var pill = document.getElementById(PILL_IDS[k]);
      if (pill && c.pill) { pill.textContent = c.pill; if (c.pill_color) pill.style.color = c.pill_color; }
      var card = document.querySelector('.strategy-card[data-strategy="' + CARD_KEYS[k] + '"]');
      var nm = card && card.querySelector('.strategy-name');
      if (nm && c.card_name) nm.textContent = c.card_name;
    });
  }

  // ── 各块标题外置（按卡片 id 定位 .board-card-title） ──
  var TITLE_BY_BLOCK = {
    progress: ['progressCard', 's2ProgressCard'],
    return: ['returnCard', 's2ReturnCard'],
    pnl: ['pnlCard', 's2PnlCard'],
    today: ['todayCard', 's2TodayCard'],
    weakness: ['weaknessCard', 's2WeaknessCard'],
    paper: ['paperCard', 's2PaperCard']
  };
  function applyBlockTitles() {
    [['s1_touchstone', 0], ['s2_range', 1]].forEach(function (pair) {
      var c = copyOf(pair[0]); if (!c || !c.blocks) return;
      Object.keys(TITLE_BY_BLOCK).forEach(function (b) {
        var t = c.blocks[b] && c.blocks[b].title; if (!t) return;
        var card = document.getElementById(TITLE_BY_BLOCK[b][pair[1]]);
        var el = card && card.querySelector('.board-card-title');
        if (el) el.textContent = t;
      });
    });
  }

  // ── 策略二作战看板 5 块（内容 100% 来自外置文件，代码零硬编码文案） ──
  var S2_BODY_MAP = { progress: 's2ProgressBody', return: 's2ReturnBody', pnl: 's2PnlBody', today: 's2TodayBody', weakness: 's2WeaknessBody' };
  function renderBoard2() {
    var c = copyOf('s2_range');
    Object.keys(S2_BODY_MAP).forEach(function (b) {
      var el = document.getElementById(S2_BODY_MAP[b]); if (!el) return;
      var lines = (c && c.blocks && c.blocks[b] && c.blocks[b].lines) || null;
      if (!lines || !lines.length) { el.innerHTML = '<div class="quant-empty">暂无文案（strategy-board.json 未加载）</div>'; return; }
      el.innerHTML = '<ul class="board-list' + (b === 'weakness' ? ' board-list-weakness' : '') + '">' +
        lines.map(function (t) { return '<li>' + esc(t) + '</li>'; }).join('') + '</ul>';
    });
  }

  // ── 7 天假跑：格式化 helpers（缺值一律 '—'，不猜） ──
  function fmtUsd(v, digits) {
    if (v === null || v === undefined || v === '') return '—';
    var n = parseFloat(v);
    if (isNaN(n)) return '—';
    return (n >= 0 ? '+' : '') + '$' + n.toFixed(digits == null ? 2 : digits);
  }
  function fmtRaw(v) { return (v === null || v === undefined || v === '') ? '—' : String(v); }
  function judgedWord(j) {
    if (j === null || j === undefined || j === '') return paperCfg('judged_default', '未判定');
    if (typeof j === 'boolean') return j ? '已判定' : '未判定';
    return String(j);
  }
  function paperEmptyHtml() {
    return '<div class="quant-note"><b>' + esc(paperCfg('empty_text', '暂无假跑数据')) + '</b> —— ' +
      esc(paperCfg('empty_hint', 'GET /api/quant/paper 未上线或返回空。本面板不编数。')) + '</div>';
  }

  function paperSection(s, title) {
    var boxStyle = 'border:1px solid var(--border,#333);border-radius:6px;padding:8px 10px;margin:6px 0;';
    if (!s) {
      return '<div class="paper-block" style="' + boxStyle + '">' +
        '<div style="font-weight:600;margin-bottom:4px;">' + esc(title) + '</div>' + paperEmptyHtml() + '</div>';
    }
    var days = (s.days || []);
    var total = s.total || {};
    var stMap = paperCfg('status_words', {});
    var st = stMap[s.status] || ('⚪ ' + fmtRaw(s.status));
    var cov = (total.coverage_days === undefined || total.coverage_days === null) ? days.length : total.coverage_days;
    var head = '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:6px;">' +
      '<span style="font-weight:600;">' + esc(s.name || title) + '</span>' +
      '<span style="font-size:12px;padding:1px 6px;border:1px solid var(--border,#333);border-radius:10px;">' + esc(st) + '</span>' +
      '<span style="font-size:12px;color:var(--text2,#888);">覆盖天数 ' + esc(fmtRaw(cov)) + '/7</span>' +
      '<span style="font-size:12px;color:var(--text2,#888);">累计净额 ' + esc(fmtUsd(total.pnl_usd_cum)) + '</span>' +
      '<span style="font-size:12px;color:var(--text2,#888);">判定：' + esc(judgedWord(total.judged)) + '</span>' +
      '</div>';
    var prog = '<div style="display:flex;gap:4px;margin:2px 0 8px;">';
    for (var i = 0; i < 7; i++) {
      var has = i < days.length;
      prog += '<span title="day' + (i + 1) + (has ? ' · ' + esc(fmtRaw(days[i].day_utc)) : ' · 无数据') +
        '" style="flex:1;height:8px;border-radius:2px;background:' + (has ? '#3fb950' : '#30363d') + ';"></span>';
    }
    prog += '</div>';
    var cols = paperCfg('columns', ['日', '当日净额', '累计净额', 'HOLD 对照', '覆盖天数', '判定']);
    var th = '<tr>' + cols.map(function (c) {
      return '<th style="text-align:left;padding:2px 6px;font-weight:600;color:var(--text2,#888);">' + esc(c) + '</th>';
    }).join('') + '</tr>';
    var trs;
    if (!days.length) {
      trs = '<tr><td colspan="' + cols.length + '" style="padding:6px;color:var(--text2,#888);">' +
        esc(paperCfg('empty_text', '暂无假跑数据')) + '</td></tr>';
    } else {
      trs = days.map(function (d, i) {
        var extra = '费收 ' + esc(fmtUsd(d.fees_usd)) + ' · 边界 ' + esc(fmtUsd(d.boundary_pnl_usd)) +
          ' · 门票 ' + esc(fmtUsd(d.entry_fee_usd)) + ' · gas ' + esc(fmtUsd(d.gas_usd)) +
          ' · 循环 ' + esc(fmtRaw(d.cycles)) + ' · 出界 ' + esc(fmtRaw(d.exits)) +
          ' · 均循环 ' + esc(fmtRaw(d.avg_cycle_s)) + 's · 持仓 ' + esc(fmtRaw(d.open_positions)) +
          ' · NAV ' + esc(fmtUsd(d.nav_usd)) + ' · 新鲜度 ' + esc(fmtRaw(d.data_freshness_s)) + 's' +
          ' · 拒单 ' + esc(JSON.stringify(d.rejects_by_code || {}));
        return '<tr style="border-top:1px solid var(--border,#333);">' +
          '<td style="padding:3px 6px;">day' + (i + 1) + '<div style="font-size:11px;color:var(--text2,#888);">' + esc(fmtRaw(d.day_utc)) + '</div></td>' +
          '<td style="padding:3px 6px;">' + esc(fmtUsd(d.pnl_usd_today)) + '</td>' +
          '<td style="padding:3px 6px;">' + esc(fmtUsd(d.pnl_usd_cum)) + '</td>' +
          '<td style="padding:3px 6px;">' + esc(fmtUsd(d.hold_benchmark_usd)) + '</td>' +
          '<td style="padding:3px 6px;">' + esc(fmtRaw(d.coverage_days)) + '</td>' +
          '<td style="padding:3px 6px;">' + esc(judgedWord(d.judged)) + '</td>' +
          '</tr><tr><td colspan="' + cols.length + '" style="padding:0 6px 5px;font-size:11px;color:var(--text2,#888);">' + extra + '</td></tr>';
      }).join('');
    }
    return '<div class="paper-block" style="' + boxStyle + '">' + head + prog +
      '<table style="width:100%;border-collapse:collapse;font-size:12px;">' + th + trs + '</table></div>';
  }

  // 两策略分开：先按 strategy_id 定位（s1_touchstone / s2_range），缺失则按契约顺序回落；契约外的策略也不丢
  function renderPaperPanel(paper) {
    var els = [];
    ['paperBody', 's2PaperBody'].forEach(function (id) {
      var e = document.getElementById(id); if (e) els.push(e);
    });
    if (!els.length) return;
    var html;
    try {
      var j = paper || null;
      var list = (j && j.strategies) || [];
      if (!list.length) {
        html = paperEmptyHtml() + '<div class="quant-note">策略一 / 策略二 均未出数（接口 404 或返回空时按此显示；出数后自动显示 day1~7）。</div>';
      } else {
        var i1 = -1, i2 = -1, k;
        for (k = 0; k < list.length; k++) {
          if (!list[k]) continue;
          if (list[k].strategy_id === 's1_touchstone' && i1 < 0) i1 = k;
          else if (list[k].strategy_id === 's2_range' && i2 < 0) i2 = k;
        }
        if (i1 < 0 && list[0] && list[0].strategy_id !== 's2_range') i1 = 0;
        if (i2 < 0) { for (k = 0; k < list.length; k++) { if (k !== i1) { i2 = k; break; } } }
        var secs = [paperSection(i1 >= 0 ? list[i1] : null, '策略一 · 试金石一号'),
                    paperSection(i2 >= 0 ? list[i2] : null, '策略二 · 窄区间做市·换池型')];
        list.forEach(function (s, i) {
          if (i === i1 || i === i2 || !s) return;
          secs.push(paperSection(s, s.name || String(s.strategy_id || '策略')));
        });
        html = secs.join('') + '<div class="quant-note">updated_at：' + esc(fmtRaw(j && j.updated_at)) +
          ' · 只读自 GET /api/quant/paper · 本面板不编数、缺值一律「—」</div>';
      }
    } catch (e) {
      html = paperEmptyHtml();
    }
    els.forEach(function (e) { e.innerHTML = html; });
  }
  window.__renderPaperPanel = renderPaperPanel; // 供独立验证/回归调用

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
