/* ==================== PORTAL CODE & SYMBOL SEARCH + PLATFORM DIFF MATRIX ==================== */
const searchState = {
  mode: 'symbol', // 'symbol' | 'code'
  query: '',
  repo: '',
  variant: '',
  symbolMode: 'all',
  loading: false,
  data: null,
  activeHitIdx: -1,
  snippet: null
};

function syncPortalSearchFilters() {
  const repoSel = document.getElementById('portalSearchRepo');
  const varSel = document.getElementById('portalSearchVariant');
  const repos = state.repos || [];
  if (repoSel) {
    const prev = searchState.repo;
    repoSel.innerHTML =
      '<option value="">全部仓库 (' + repos.length + ')</option>' +
      repos.map(r =>
        '<option value="' + esc(r.id) + '"' + (r.id === prev ? ' selected' : '') + '>' +
          esc(r.id) + (r.hasScipIndex ? ' [SCIP]' : '') +
        '</option>'
      ).join('');
  }
  if (varSel) {
    const allVars = new Set(['qnx', 'android', 'tbox']);
    repos.forEach(r => (r.scipVariants || []).forEach(v => { if (v && v !== 'default') allVars.add(v); }));
    const prevV = searchState.variant;
    varSel.innerHTML =
      '<option value="">全部平台（对比差异）</option>' +
      [...allVars].sort().map(v =>
        '<option value="' + esc(v) + '"' + (v === prevV ? ' selected' : '') + '>仅看 ' + esc(v) + '</option>'
      ).join('');
  }
  const symModeSel = document.getElementById('portalSearchSymMode');
  if (symModeSel) symModeSel.classList.toggle('hidden', searchState.mode !== 'symbol');
  if (varSel) varSel.classList.toggle('hidden', searchState.mode !== 'symbol');
}

async function runPortalSearch() {
  const input = document.getElementById('portalSearchInput');
  const q = (input?.value || '').trim();
  if (!q) {
    showToast('请输入函数名、类名或代码关键词', 'info');
    if (input) input.focus();
    return;
  }
  searchState.query = q;
  searchState.loading = true;
  searchState.activeHitIdx = -1;
  searchState.snippet = null;

  const listEl = document.getElementById('searchResultsList');
  const metaEl = document.getElementById('searchMetaCaption');
  if (metaEl) metaEl.textContent = '正在跨仓检索 "' + q + '"...';
  if (listEl) listEl.innerHTML = '<div class="empty-inset">正在检索中...</div>';

  try {
    const qs = new URLSearchParams({
      q,
      mode: searchState.mode,
      symbolMode: searchState.symbolMode,
      limit: '50'
    });
    if (searchState.repo) qs.set('repo', searchState.repo);
    if (searchState.variant && searchState.mode === 'symbol') qs.set('variant', searchState.variant);

    const data = await api('/api/portal/search?' + qs.toString());
    searchState.data = data;
    renderPortalSearchResults();

    // Auto-preview the first hit so the right-hand code panel immediately comes alive
    if ((data.hits || []).length > 0) {
      selectSearchHit(0);
    } else {
      renderSnippetPane(null);
    }
  } catch (err) {
    if (metaEl) metaEl.textContent = '检索失败';
    if (listEl) listEl.innerHTML = '<div class="empty-inset" style="color:var(--error);">' + esc(err.message) + '</div>';
  } finally {
    searchState.loading = false;
  }
}

function renderPortalSearchResults() {
  const data = searchState.data;
  const matrixWrap = document.getElementById('searchPlatformMatrix');
  const listEl = document.getElementById('searchResultsList');
  const metaEl = document.getElementById('searchMetaCaption');
  if (!data) return;

  const hits = data.hits || [];
  const matrix = data.platformMatrix || [];
  const cross = data.crossRepoSymbols || [];

  if (metaEl) {
    metaEl.textContent =
      '命中 ' + fmtNum(hits.length) + ' 条 · 覆盖 ' + fmtNum(data.totalRepos || 0) + ' 个仓库' +
      ((data.scipRepos || []).length > 0 ? (' · SCIP L2 精准命中 ' + data.scipRepos.length + ' 库') : '');
  }

  // 1. Cross-Platform Compilation Matrix & Cross-Repo Linkage Panel
  if (matrix.length > 0 || cross.length > 0) {
    matrixWrap.classList.remove('hidden');
    let html = '';
    if (matrix.length > 0) {
      html +=
        '<div class="panel">' +
          '<div class="panel-head">' +
            '<div>' +
              '<h2 class="panel-title">跨平台编译差异矩阵（SCIP L2 编译器实测）</h2>' +
              '<div class="panel-caption">展示符号 "' + esc(data.query) + '" 在不同构建平台是否参与编译及对应实现文件（点击路径预览源码）</div>' +
            '</div>' +
          '</div>' +
          '<div class="panel-body" style="gap:10px;">' +
            matrix.map(m => {
              const compiledChips = (m.compiledIn || []).map(c => {
                const firstDef = (c.definitions || [])[0] || '';
                const parts = firstDef.split('#L');
                const defPath = parts[0] || '';
                const defLine = Number(parts[1]) || 1;
                return '<button type="button" class="plat-pill compiled" ' +
                  (defPath
                    ? ('data-preview-repo="' + esc(m.repo) + '" data-preview-branch="' + esc(m.branch) + '" data-preview-path="' + esc(defPath) + '" data-preview-line="' + defLine + '"')
                    : '') + '>' +
                  '<span>' + esc(c.variant) + ' ✓</span>' +
                  '<span class="plat-loc">' + esc(firstDef || (c.referenceCount + ' 处引用')) + '</span>' +
                '</button>';
              }).join('');
              const missingChips = (m.notCompiledIn || []).map(v =>
                '<span class="plat-pill excluded">' + esc(v) + ' ✕ 未参与编译</span>'
              ).join('');
              return '<div class="matrix-row">' +
                '<div class="matrix-repo">' +
                  '<span class="mono" style="font-weight:600;">' + esc(m.repo) + '</span>' +
                  '<span class="meta-chip">' + esc(m.branch) + '</span>' +
                '</div>' +
                '<div class="matrix-pills">' + compiledChips + missingChips + '</div>' +
              '</div>';
            }).join('') +
          '</div>' +
        '</div>';
    }
    if (cross.length > 0) {
      html +=
        '<div class="panel" style="margin-top:12px;">' +
          '<div class="panel-head">' +
            '<div>' +
              '<h2 class="panel-title">跨仓库 SCIP 符号关联 (' + cross.length + ')</h2>' +
              '<div class="panel-caption">同一编译器符号在多个仓库间的精确定义与引用链路</div>' +
            '</div>' +
          '</div>' +
          '<div class="panel-body" style="gap:8px;">' +
            cross.slice(0, 8).map(c =>
              '<div class="matrix-row">' +
                '<span class="mono" style="font-size:11.5px;color:var(--text);word-break:break-all;">' + esc(c.symbolId) + '</span>' +
                '<div class="matrix-pills">' +
                  (c.definedIn || []).map(r => '<span class="plat-pill compiled">定义: ' + esc(r) + '</span>').join('') +
                  (c.referencedIn || []).map(r => '<span class="meta-chip">引用: ' + esc(r) + '</span>').join('') +
                '</div>' +
              '</div>'
            ).join('') +
          '</div>' +
        '</div>';
    }
    matrixWrap.innerHTML = html;
  } else {
    matrixWrap.classList.add('hidden');
    matrixWrap.innerHTML = '';
  }

  // 2. Results list
  if (hits.length === 0) {
    listEl.innerHTML =
      '<div class="empty-inset">' +
        '未找到与 "' + esc(data.query) + '" 匹配的结果。可尝试切换「全文代码搜索」或放宽平台筛选条件。' +
      '</div>';
    return;
  }

  listEl.innerHTML = hits.map((h, idx) => {
    const isScip = h.source === 'scip';
    const isActive = idx === searchState.activeHitIdx;
    const roleTag = h.role === 'definition'
      ? '<span class="pill-default">定义</span>'
      : (h.role === 'reference' ? '<span class="meta-chip">引用</span>' : '');
    const srcTag = isScip
      ? ('<span class="scip-chip-xs">SCIP L2' + (h.variant && h.variant !== 'default' ? (' · ' + esc(h.variant)) : '') + '</span>')
      : '<span class="meta-chip">' + esc(h.source || 'search') + '</span>';
    const title = h.displayName || h.preview || h.symbolId || (h.path + ':' + h.line);
    return '<div class="search-hit-card' + (isActive ? ' active' : '') + '" data-hit-idx="' + idx + '">' +
      '<div class="search-hit-head">' +
        '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;">' +
          srcTag + roleTag +
          '<span class="mono" style="font-weight:600;color:var(--text);">' + esc(h.repo) + '</span>' +
          (h.branch ? '<span class="mono" style="font-size:11px;color:var(--text-muted);">@' + esc(h.branch) + '</span>' : '') +
        '</div>' +
        '<button type="button" class="btn-xs subtle" data-hit-graph="' + idx + '">图谱</button>' +
      '</div>' +
      '<div class="search-hit-path mono">' + esc(h.path) + ':' + (h.line || 1) + '</div>' +
      '<div class="search-hit-preview mono">' + esc(String(title).slice(0, 180)) + '</div>' +
    '</div>';
  }).join('');
}

async function selectSearchHit(idx) {
  const hits = searchState.data?.hits || [];
  const h = hits[idx];
  if (!h) return;
  searchState.activeHitIdx = idx;
  document.querySelectorAll('.search-hit-card').forEach(el => {
    el.classList.toggle('active', Number(el.dataset.hitIdx) === idx);
  });
  await loadPortalSnippet(h.repo, h.path, h.branch || '', h.line || 1, h.displayName || searchState.query, h.variant || '');
}

async function loadPortalSnippet(repo, relPath, branch, line, focusSymbol, variant) {
  const pane = document.getElementById('searchSnippetPane');
  if (!pane) return;
  pane.innerHTML = '<div class="empty-inset">正在加载源码 ' + esc(relPath) + ':' + line + '...</div>';
  try {
    const qs = new URLSearchParams({
      repo,
      path: relPath,
      line: String(line || 1),
      context: '18'
    });
    if (branch) qs.set('branch', branch);
    const data = await api('/api/portal/snippet?' + qs.toString());
    searchState.snippet = Object.assign({}, data, { focusSymbol, variant });
    renderSnippetPane(searchState.snippet);
  } catch (err) {
    pane.innerHTML =
      '<div class="empty-inset" style="color:var(--text-muted);">' +
        '无法预览源码片段（' + esc(err.message) + '）。请先确保该仓库已同步到本地。' +
      '</div>';
  }
}

function renderSnippetPane(snip) {
  const pane = document.getElementById('searchSnippetPane');
  if (!pane) return;
  if (!snip) {
    pane.innerHTML = '<div class="empty-inset">点击左侧任意搜索命中项或跨平台编译路径，在此实时预览上下文源码并跳转调用图谱。</div>';
    return;
  }
  const codeLines = (snip.lines || []).map(l => {
    const hi = l.num === snip.highlightLine;
    return '<div class="snip-line' + (hi ? ' highlight' : '') + '">' +
      '<span class="snip-ln">' + l.num + '</span>' +
      '<span class="snip-txt">' + esc(l.text) + '</span>' +
    '</div>';
  }).join('');

  pane.innerHTML =
    '<div class="snip-head">' +
      '<div style="min-width:0;">' +
        '<div class="mono" style="font-size:12px;font-weight:600;color:var(--text);word-break:break-all;">' + esc(snip.citation || (snip.repo + ':' + snip.path)) + '</div>' +
        '<div style="font-size:11px;color:var(--text-muted);margin-top:2px;">第 ' + snip.startLine + '–' + snip.endLine + ' 行（共 ' + snip.totalLines + ' 行）</div>' +
      '</div>' +
      '<button type="button" class="btn-xs accent" id="btnSnippetOpenGraph">打开知识图谱</button>' +
    '</div>' +
    '<div class="snip-code">' + codeLines + '</div>';

  const gBtn = document.getElementById('btnSnippetOpenGraph');
  if (gBtn) {
    gBtn.addEventListener('click', () => {
      graphState.repo = snip.repo;
      graphState.branch = snip.branch || '';
      graphState.source = snip.variant ? 'scip' : 'auto';
      graphState.variant = snip.variant || '';
      graphState.focusSymbol = snip.focusSymbol || '';
      document.getElementById('graphSymbolInput').value = graphState.focusSymbol;
      switchView('graph');
      syncGraphSelectors();
      loadGraphData();
    });
  }
}
