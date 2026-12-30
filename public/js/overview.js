/* ==================== VIEW 1: OVERVIEW CHARTS ==================== */
function buildDonutSvg(segments, centerTop, centerBottom) {
  const total = segments.reduce((a, b) => a + b.value, 0);
  const r = 34;
  const circ = 2 * Math.PI * r;
  let offset = 0;
  const circles = total > 0
    ? segments.filter(s => s.value > 0).map(seg => {
        const len = (seg.value / total) * circ;
        const el = '<circle cx="46" cy="46" r="' + r + '" fill="none" stroke="' + seg.color +
          '" stroke-width="10" stroke-dasharray="' + len.toFixed(2) + ' ' + circ.toFixed(2) +
          '" stroke-dashoffset="' + (-offset).toFixed(2) + '" transform="rotate(-90 46 46)"></circle>';
        offset += len;
        return el;
      }).join('')
    : '';

  return '<svg class="donut-svg" viewBox="0 0 92 92">' +
    '<circle cx="46" cy="46" r="' + r + '" fill="none" stroke="#E5E7EB" stroke-width="10"></circle>' +
    circles +
    '<text x="46" y="44" text-anchor="middle" font-size="14" font-weight="700" fill="#111827" font-family="var(--font-mono)">' + esc(centerTop) + '</text>' +
    '<text x="46" y="58" text-anchor="middle" font-size="9.5" fill="#6B7280">' + esc(centerBottom) + '</text>' +
  '</svg>';
}

function renderOverviewCharts() {
  const repos = state.repos || [];
  const s = state.summary || {};
  const an = state.analytics || {};

  // 1. Repo scale bar chart (independent normalization for symbols vs call edges, compact scrollable ranking)
  const barsEl = document.getElementById('chartRepoBars');
  if (repos.length === 0) {
    barsEl.innerHTML = '<div class="empty-inset">' +
      (isAdmin()
        ? '暂无已录入仓库，点击右上角「手动录入仓库」开始构建代码知识库'
        : '暂无已录入仓库，请联系管理员登录后台录入代码仓库') +
    '</div>';
  } else {
    const ranked = [...repos]
      .sort((a, b) => ((b.totalSymbols || 0) + (b.totalCallEdges || 0)) - ((a.totalSymbols || 0) + (a.totalCallEdges || 0)));
    const maxSym = Math.max(1, ...ranked.map(r => r.totalSymbols || 0));
    const maxEdg = Math.max(1, ...ranked.map(r => r.totalCallEdges || 0));
    barsEl.innerHTML = '<div class="bar-list repo-rank-list">' + ranked.map((r, i) => {
      const sym = r.totalSymbols || 0;
      const edg = r.totalCallEdges || 0;
      const symPct = sym > 0 ? Math.max(4, Math.round((sym / maxSym) * 100)) : 0;
      const edgPct = edg > 0 ? Math.max(4, Math.round((edg / maxEdg) * 100)) : 0;
      const scipVariants = (r.scipVariants || []).filter(v => v !== 'default');
      const scipTag = r.hasScipIndex
        ? ('<span class="scip-chip-xs">SCIP' + (scipVariants.length ? (' · ' + esc(scipVariants.join('/'))) : ' L2') + '</span>')
        : '';
      return '<div class="bar-item" data-overview-graph="' + esc(r.id) + '">' +
        '<div class="bar-head">' +
          '<div class="bar-left">' +
            '<span class="rank-num' + (i < 3 ? ' top' : '') + '">' + (i + 1) + '</span>' +
            '<span class="bar-name" title="' + esc(r.id) + '">' + esc(r.id) + '</span>' +
            scipTag +
          '</div>' +
          '<span class="bar-nums">' + fmtNum(sym) + ' 符号 · ' + fmtNum(edg) + ' 边</span>' +
        '</div>' +
        '<div class="bar-tracks">' +
          '<div class="bar-track"><div class="bar-seg-sym" style="width:' + symPct + '%;"></div></div>' +
          '<div class="bar-track"><div class="bar-seg-edge" style="width:' + edgPct + '%;"></div></div>' +
        '</div>' +
      '</div>';
    }).join('') + '</div>';
  }

  // 2. Coverage, Health Donuts & SCIP L2 Breakdown (balanced vertical layout, zero dead whitespace)
  const trackedTotal = typeof s.totalTrackedBranches === 'number'
    ? s.totalTrackedBranches
    : (s.totalIndexedBranches || 0);
  const indexed = typeof s.totalTrackedIndexedBranches === 'number'
    ? s.totalTrackedIndexedBranches
    : Math.min(s.totalIndexedBranches || 0, trackedTotal);
  const unindexed = Math.max(0, trackedTotal - indexed);
  const covPct = trackedTotal > 0 ? Math.round((indexed / trackedTotal) * 100) + '%' : '0%';

  const statusCounts = { completed: 0, active: 0, failed: 0, idle: 0 };
  repos.forEach(r => { statusCounts[classifyRepoStatus(r)] += 1; });
  const healthyPct = repos.length > 0 ? Math.round((statusCounts.completed / repos.length) * 100) + '%' : '0%';

  const scipRepos = repos.filter(r => r.hasScipIndex);
  const scipCount = s.scipIndexedRepos || scipRepos.length;
  const l1OnlyCount = Math.max(0, statusCounts.completed - scipCount);
  const scipPct = repos.length > 0 ? Math.round((scipCount / repos.length) * 100) : 0;
  const l1Pct = repos.length > 0 ? Math.round((l1OnlyCount / repos.length) * 100) : 0;

  const scipChipsHtml = scipRepos.length > 0
    ? ('<div class="scip-repo-chips">' +
        scipRepos.slice(0, 6).map(r => {
          const vs = (r.scipVariants || []).filter(v => v !== 'default');
          return '<button type="button" class="scip-repo-chip" data-overview-graph="' + esc(r.id) + '">' +
            '<span>' + esc(r.id) + '</span>' +
            (vs.length ? ('<span class="vtag">' + esc(vs.join('/')) + '</span>') : '<span class="vtag">L2</span>') +
          '</button>';
        }).join('') +
        (scipRepos.length > 6 ? ('<span style="font-size:11px;color:var(--text-muted);align-self:center;">+' + (scipRepos.length - 6) + ' 个仓库</span>') : '') +
      '</div>')
    : '<div style="font-size:11px;color:var(--text-muted);">尚未接入编译器级 .scip 索引 · 当前全部仓库运行在 L1 符号解析模式</div>';

  document.getElementById('chartDonuts').innerHTML =
    '<div class="overview-health-body">' +
      '<div class="donut-grid">' +
        '<div class="donut-card">' +
          buildDonutSvg([
            { value: indexed, color: '#2563EB' },
            { value: unindexed, color: '#E2E8F0' }
          ], covPct, '分支覆盖') +
          '<div class="donut-legend">' +
            '<div class="legend-row"><span class="legend-row-left"><span class="legend-dot" style="background:#2563EB;"></span>已索引分支</span><b>' + fmtNum(indexed) + '</b></div>' +
            '<div class="legend-row"><span class="legend-row-left"><span class="legend-dot" style="background:#CBD5E1;"></span>待索引分支</span><b>' + fmtNum(unindexed) + '</b></div>' +
            '<div class="legend-row"><span class="legend-row-left"><span class="legend-dot" style="background:#64748B;"></span>追踪总计</span><b>' + fmtNum(trackedTotal) + '</b></div>' +
          '</div>' +
        '</div>' +
        '<div class="donut-card">' +
          buildDonutSvg([
            { value: statusCounts.completed, color: '#16A34A' },
            { value: statusCounts.active, color: '#2563EB' },
            { value: statusCounts.failed, color: '#DC2626' },
            { value: statusCounts.idle, color: '#CBD5E1' }
          ], healthyPct, '就绪仓库') +
          '<div class="donut-legend">' +
            '<div class="legend-row"><span class="legend-row-left"><span class="legend-dot" style="background:#16A34A;"></span>已完成</span><b>' + statusCounts.completed + '</b></div>' +
            '<div class="legend-row"><span class="legend-row-left"><span class="legend-dot" style="background:#2563EB;"></span>解析中</span><b>' + statusCounts.active + '</b></div>' +
            '<div class="legend-row"><span class="legend-row-left"><span class="legend-dot" style="background:#DC2626;"></span>失败</span><b>' + statusCounts.failed + '</b></div>' +
            '<div class="legend-row"><span class="legend-row-left"><span class="legend-dot" style="background:#CBD5E1;"></span>未刷新</span><b>' + statusCounts.idle + '</b></div>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="scip-coverage-box">' +
        '<div class="scip-cov-head">' +
          '<span class="scip-cov-title">SCIP L2 编译器级精准覆盖</span>' +
          '<span class="scip-cov-ratio">' + fmtNum(scipCount) + ' / ' + fmtNum(repos.length) + ' 仓库 (' + scipPct + '%)</span>' +
        '</div>' +
        '<div class="seg-bar">' +
          (scipPct > 0 ? '<div class="seg-bar-l2" style="width:' + scipPct + '%;" title="SCIP L2 精准索引"></div>' : '') +
          (l1Pct > 0 ? '<div class="seg-bar-l1" style="width:' + l1Pct + '%;" title="L1 AST 符号索引"></div>' : '') +
        '</div>' +
        '<div class="scip-cov-meta">' +
          '<span><i class="legend-dot" style="display:inline-block;background:#16A34A;margin-right:5px;"></i>SCIP L2：' + fmtNum(scipCount) + ' 库</span>' +
          '<span><i class="legend-dot" style="display:inline-block;background:#3B82F6;margin-right:5px;"></i>L1 符号：' + fmtNum(l1OnlyCount) + ' 库</span>' +
        '</div>' +
        scipChipsHtml +
      '</div>' +
    '</div>';

  // 3. Symbol Kind Breakdown
  const kinds = an.symbolKinds || [];
  const kindColors = {
    method: '#2563EB', function: '#3B82F6', class: '#4F46E5',
    interface: '#7C3AED', struct: '#0D9488', enum: '#059669', namespace: '#0284C7'
  };
  const kindsEl = document.getElementById('chartSymbolKinds');
  if (kinds.length === 0) {
    kindsEl.innerHTML = '<div class="empty-inset">刷新任意仓库后，将在此展示 Class / Method / Function / Struct 类型分布</div>';
  } else {
    const totalSym = Math.max(1, kinds.reduce((acc, k) => acc + k.count, 0));
    kindsEl.innerHTML = '<div class="bar-list">' + kinds.slice(0, 7).map(k => {
      const pct = Math.max(3, Math.round((k.count / totalSym) * 100));
      const color = kindColors[k.kind] || '#64748B';
      return '<div class="kind-bar-row">' +
        '<span class="kind-label">' + esc(k.kind) + '</span>' +
        '<div class="kind-track"><div class="kind-fill" style="width:' + pct + '%;background:' + color + ';"></div></div>' +
        '<span class="kind-val">' + fmtNum(k.count) + ' (' + pct + '%)</span>' +
      '</div>';
    }).join('') + '</div>';
  }

  // 4. MCP Tool Usage & Response Latency
  const tools = an.toolCalls || [];
  const totalCalls = tools.reduce((acc, t) => acc + (t.ok || 0) + (t.error || 0), 0);
  const okCalls = tools.reduce((acc, t) => acc + (t.ok || 0), 0);
  const okRate = totalCalls > 0 ? Math.round((okCalls / totalCalls) * 100) + '%' : '-';
  const weightedAvgMs = totalCalls > 0
    ? Math.round(tools.reduce((acc, t) => acc + ((t.ok || 0) + (t.error || 0)) * (t.avgMs || 0), 0) / totalCalls)
    : 0;
  const maxTool = Math.max(1, ...tools.map(t => (t.ok || 0) + (t.error || 0)));

  const toolBars = tools.length === 0
    ? '<div class="empty-inset">暂无 MCP 工具调用记录，IDE 或 Agent 接入 /mcp 后将实时展示各工具调用统计与耗时</div>'
    : '<div class="bar-list">' + tools.slice(0, 6).map(t => {
        const totalT = (t.ok || 0) + (t.error || 0);
        const pct = Math.max(6, Math.round((totalT / maxTool) * 100));
        return '<div class="kind-bar-row">' +
          '<span class="kind-label" style="width:118px;">' + esc(t.tool) + '</span>' +
          '<div class="kind-track"><div class="kind-fill" style="width:' + pct + '%;background:#2563EB;"></div></div>' +
          '<span class="kind-val" style="width:104px;">' + fmtNum(totalT) + ' 次 · ' + t.avgMs + 'ms</span>' +
        '</div>';
      }).join('') + '</div>';

  document.getElementById('chartRuntime').innerHTML =
    '<div class="health-kv-grid">' +
      '<div class="health-kv"><div class="health-k">累计工具调用</div><div class="health-v">' + fmtNum(totalCalls) + ' <span style="font-size:11px;font-weight:500;color:var(--text-muted);">次 · 成功率 ' + esc(okRate) + '</span></div></div>' +
      '<div class="health-kv"><div class="health-k">平均响应耗时</div><div class="health-v">' + (totalCalls > 0 ? (fmtNum(weightedAvgMs) + ' ms') : '-') + ' <span style="font-size:11px;font-weight:500;color:var(--text-muted);">覆盖 ' + fmtNum(tools.length) + ' 个工具</span></div></div>' +
    '</div>' + toolBars;
}
