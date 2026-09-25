// defi-pools.js — DeFi 池数据 tab（接入 GET /api/defi/pools）
// 自包含，不依赖 app.js 内部变量
(function () {
  'use strict';

  // 金额格式化（自包含，不依赖 app.js 的 fmt）
  function vol(v) {
    var n = parseFloat(v);
    if (isNaN(n)) return '—';
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    return '$' + n.toFixed(0);
  }

  // 年化（费收 APR）格式化：入参为小数（0.0365 = 3.65%），null/NaN → —
  function fmtApy(v) {
    if (v == null) return '—';
    var n = parseFloat(v);
    if (isNaN(n)) return '—';
    var pct = n * 100;
    if (pct >= 100) return pct.toFixed(0) + '%';
    if (pct >= 10) return pct.toFixed(1) + '%';
    return pct.toFixed(2) + '%';
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function dexLabel(dex) {
    var map = {
      'uniswap_v3': 'Uniswap V3 (ETH)',
      'uniswap-v4-ethereum': 'Uniswap V4 (ETH)',
      'pancakeswap-v3-ethereum': 'Pancake V3 (ETH)',
      'uniswap-bsc': 'Uniswap V3 (BSC)',
      'pancakeswap-v3-bsc': 'Pancake V3 (BSC)',
      'uniswap-v4-bsc': 'Uniswap V4 (BSC)'
    };
    return map[dex] || dex;
  }

  function getFilters() {
    var dexBtn = document.querySelector('.defi-dex-group .btn-sm.active');
    var dex = dexBtn && dexBtn.dataset.dex ? dexBtn.dataset.dex : 'all';
    var sortEl = document.getElementById('defiSort');
    var sort = (sortEl && sortEl.value) || 'annualized';
    var minTvl = parseFloat((document.getElementById('defiMinTvl') || {}).value);
    var minTurnover = parseFloat((document.getElementById('defiMinTurnover') || {}).value);
    // 「只看真量」：勾选后 fakeOnly=true → 后端排除 fake_liquidity=true，只显示真量
    var fakeOnly = !!(document.getElementById('defiFakeOnly') && document.getElementById('defiFakeOnly').checked);
    // 「含小池」开关（默认关）：关 → 后端默认榜用 $50k TVL 门槛挡小池；开 → 放开门槛看全部池
    var includeSmall = !!(document.getElementById('defiIncludeSmall') && document.getElementById('defiIncludeSmall').checked);
    if (isNaN(minTvl)) minTvl = 10000;
    if (isNaN(minTurnover)) minTurnover = 0;
    return { dex: dex, sort: sort, minTvl: minTvl, minTurnover: minTurnover, fakeOnly: fakeOnly, includeSmall: includeSmall };
  }

  async function refreshDefiPools() {
    var tbody = document.getElementById('defiTbody');
    var meta = document.getElementById('defiMeta');
    if (!tbody) return;
    var f = getFilters();
    try {
      var qs = 'dex=' + encodeURIComponent(f.dex) +
        '&sort=' + encodeURIComponent(f.sort) +
        '&minTvl=' + f.minTvl +
        '&minTurnover=' + f.minTurnover +
        '&fakeOnly=' + (f.fakeOnly ? 'true' : 'false') +
        '&includeSmall=' + (f.includeSmall ? 'true' : 'false') +
        '&limit=120';
      var resp = await fetch('/api/defi/pools?' + qs);
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      var data = await resp.json();
      var pools = data.pools || [];

      if (!pools.length) {
        tbody.innerHTML = '<tr><td colspan="10" class="defi-empty">无匹配池</td></tr>';
        if (meta) meta.textContent = '共 0 池 · 无匹配';
        return;
      }

      tbody.innerHTML = pools.map(function (p) {
        var turnover = parseFloat(p.turnover) || 0;
        var flagCount = (p.reason && p.reason.length) ? p.reason.length : 0;
        var fake = p.fake_liquidity === true;          // ≥2 flag（疑似假量及以上）
        var confirmed = flagCount >= 3;                // ≥3 flag（确认假量）
        var reason = (p.reason && p.reason.length) ? p.reason.join('、') : '';
        var badge;
        if (confirmed) badge = '<span class="fake-liquidity-badge" title="' + esc(reason) + '">🚫 确认假量</span>';
        else if (fake) badge = '<span class="fake-liquidity-badge" title="' + esc(reason) + '">⚠ 疑似假量</span>';
        else badge = '—';
        var trClass = fake ? ' class="fake"' : '';
        // 高换手 = 热度中性信号（CEO 08-16），仅高亮不判假
        var turnoverHtml = turnover > 10
          ? '<span class="defi-turnover-hot">' + turnover.toFixed(2) + ' 倍</span>'
          : turnover.toFixed(2) + ' 倍';
        return '<tr' + trClass + '>' +
          '<td class="token-name">' + esc(p.name) + '</td>' +
          '<td>' + dexLabel(p.dex) + '</td>' +
          '<td>' + vol(p.volume_24h_usd) + '</td>' +
          '<td>' + vol(p.tvl_usd) + '</td>' +
          '<td>' + turnoverHtml + '</td>' +
          '<td>' + (p.tx_24h || 0) + '</td>' +
          '<td>' + (p.unique_addresses || 0) + '</td>' +
          '<td>' + esc(p.fee_tier || '—') + '</td>' +
          '<td>' + fmtApy(p.annualized) +
            (p.apr_saturated === true
              ? ' <span class="defi-apr-capped" title="换手已到封顶档：该行 APR 为封顶值（min（换手, 封顶）），不是真实值">封顶</span>'
              : '') + '</td>' +
          '<td>' + badge + '</td>' +
          '</tr>';
      }).join('');

      var updated = data.updated ? new Date(data.updated).toLocaleTimeString() : '—';
      var fakeCount = pools.filter(function (p) { return p.fake_liquidity === true; }).length;
      var confirmedCount = pools.filter(function (p) { return (p.reason && p.reason.length) >= 3; }).length;
      var shown = pools.length;
      var total = data.total != null ? data.total : pools.length;
      var countText = total > shown ? '显示 ' + shown + ' / 共 ' + total + ' 池' : '共 ' + total + ' 池';
      if (meta) meta.textContent = countText +
        (fakeCount ? (' · 假量 ' + fakeCount + (confirmedCount ? '（确认 ' + confirmedCount + '）' : '')) : '') +
        ' · 更新于 ' + updated + ' · GeckoTerminal';
    } catch (e) {
      tbody.innerHTML = '<tr><td colspan="10" class="defi-empty">加载失败：' + esc(e && e.message ? e.message : e) + '</td></tr>';
      if (meta) meta.textContent = '加载失败';
    }
  }

  function debounce(fn, ms) {
    var t;
    return function () { clearTimeout(t); t = setTimeout(fn, ms); };
  }

  function bind() {
    var group = document.querySelector('.defi-dex-group');
    if (group) group.addEventListener('click', function (e) {
      var btn = e.target.closest('.btn-sm');
      if (!btn || !btn.dataset.dex) return;
      group.querySelectorAll('.btn-sm').forEach(function (b) { b.classList.remove('active'); });
      btn.classList.add('active');
      refreshDefiPools();
    });

    var sort = document.getElementById('defiSort');
    if (sort) sort.addEventListener('change', refreshDefiPools);

    var tvl = document.getElementById('defiMinTvl');
    var turn = document.getElementById('defiMinTurnover');
    if (tvl) tvl.addEventListener('input', debounce(refreshDefiPools, 300));
    if (turn) turn.addEventListener('input', debounce(refreshDefiPools, 300));

    var fake = document.getElementById('defiFakeOnly');
    if (fake) fake.addEventListener('change', refreshDefiPools);

    var small = document.getElementById('defiIncludeSmall');
    if (small) small.addEventListener('change', refreshDefiPools);

    document.querySelectorAll('.tab[data-tab="defi"]').forEach(function (tab) {
      tab.addEventListener('click', refreshDefiPools);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { bind(); refreshDefiPools(); });
  } else {
    bind();
    refreshDefiPools();
  }
  setInterval(refreshDefiPools, 30000);
})();
