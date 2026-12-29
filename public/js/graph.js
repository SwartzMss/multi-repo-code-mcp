/* ==================== VIEW 3: INTERACTIVE KNOWLEDGE GRAPH ==================== */
function syncGraphSelectors() {
  const repoSel = document.getElementById('graphRepoSelect');
  const branchSel = document.getElementById('graphBranchSelect');
  const repos = state.repos || [];

  if (repos.length === 0) {
    repoSel.innerHTML = '<option value="">暂无仓库</option>';
    branchSel.innerHTML = '<option value="">无分支</option>';
    graphState.repo = '';
    graphState.branch = '';
    renderGraphEmpty('暂无已录入仓库', '请先在「仓库与分支」录入仓库并刷新后，即可探索函数调用关系与依赖图谱。');
    renderInspector();
    return;
  }

  if (!graphState.repo || !repos.some(r => r.id === graphState.repo)) {
    const preferred =
      repos.find(r => r.hasScipIndex) ||
      repos.find(r => (r.indexedBranches || []).length > 0) ||
      repos[0];
    graphState.repo = preferred.id;
  }

  repoSel.innerHTML = repos.map(r => {
    const hasAny = (r.indexedBranches || []).length > 0 || r.hasScipIndex;
    const tag = r.hasScipIndex ? ' [SCIP L2]' : (hasAny ? '' : ' (未索引)');
    return '<option value="' + esc(r.id) + '"' + (r.id === graphState.repo ? ' selected' : '') + '>' +
      esc(r.id) + tag +
    '</option>';
  }).join('');

  const curRepo = repos.find(r => r.id === graphState.repo);
  const scipBranches = (curRepo?.branches || []).filter(b => b.scipIndexed).map(b => b.name);
  const l1Branches = (curRepo?.indexedBranches || []).map(b => b.branch);
  const branches = [...new Set([...scipBranches, ...l1Branches])];
  if (branches.length === 0) {
    const fallback = curRepo?.defaultBranch || 'main';
    branchSel.innerHTML = '<option value="' + esc(fallback) + '">' + esc(fallback) + ' (待刷新)</option>';
    graphState.branch = fallback;
  } else {
    if (!graphState.branch || !branches.includes(graphState.branch)) {
      graphState.branch = branches.includes(curRepo.defaultBranch) ? curRepo.defaultBranch : branches[0];
    }
    branchSel.innerHTML = branches.map(b => {
      const hasScipBr = scipBranches.includes(b);
      return '<option value="' + esc(b) + '"' + (b === graphState.branch ? ' selected' : '') + '>' +
        esc(b) + (hasScipBr ? ' [SCIP]' : '') +
      '</option>';
    }).join('');
  }
}

function renderGraphEmpty(title, desc) {
  const el = document.getElementById('graphEmpty');
  el.innerHTML =
    '<div style="font-size:14px;font-weight:600;color:var(--text);">' + esc(title) + '</div>' +
    '<div style="font-size:12px;max-width:400px;">' + esc(desc) + '</div>' +
    '<button type="button" class="btn btn-primary" id="btnEmptyGoReposInner">前往仓库与分支</button>';
  el.classList.remove('hidden');
  document.getElementById('graphColumnsLayer').innerHTML = '';
  document.getElementById('graphEdgesLayer').innerHTML = '';
  document.getElementById('graphNodesLayer').innerHTML = '';
  const btn = document.getElementById('btnEmptyGoReposInner');
  if (btn) btn.addEventListener('click', () => switchView('repos'));
}

function syncGraphSourceControls(data) {
  const srcGroup = document.getElementById('graphSourceGroup');
  const varSel = document.getElementById('graphVariantSelect');
  const hasScip = Boolean(data?.hasScip);
  const activeSource = data?.source === 'scip' ? 'scip' : 'l1';
  const variants = data?.availableVariants || [];

  if (srcGroup) {
    srcGroup.classList.toggle('hidden', !hasScip);
    srcGroup.querySelectorAll('.seg-btn[data-graph-source]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.graphSource === activeSource);
    });
  }
  if (varSel) {
    const showVariant = hasScip && activeSource === 'scip' && variants.length > 0;
    varSel.classList.toggle('hidden', !showVariant);
    if (showVariant) {
      const curVar = data?.variant || variants[0];
      graphState.variant = curVar;
      varSel.innerHTML = variants.map(v =>
        '<option value="' + esc(v) + '"' + (v === curVar ? ' selected' : '') + '>' +
          '平台: ' + esc(v) +
        '</option>'
      ).join('');
    }
  }
}

async function loadGraphData() {
  if (!graphState.repo) return;
  const pill = document.getElementById('graphStatsPill');
  pill.textContent = '正在加载图谱 ' + graphState.repo + '@' + (graphState.branch || 'main') + '...';
  try {
    const qs = new URLSearchParams({
      repo: graphState.repo,
      branch: graphState.branch || '',
      mode: graphState.mode,
      source: graphState.source || 'auto',
      limit: String(graphState.limit || 24)
    });
    if (graphState.variant) qs.set('variant', graphState.variant);
    if (graphState.focusSymbol) qs.set('symbol', graphState.focusSymbol);
    const data = await api('/admin/api/graph?' + qs.toString());
    graphState.data = data;
    syncGraphSourceControls(data);

    if (!data.indexed || !data.nodes || data.nodes.length === 0) {
      pill.textContent = data.repo + '@' + data.branch + ' · 暂无图谱节点';
      renderGraphEmpty(
        data.indexed ? '未找到匹配的函数或调用关系' : '该分支尚未构建知识图谱',
        data.indexed
          ? '可以尝试清空聚焦词查看全览热点，或切换到「文件依赖图谱」。'
          : '请前往「仓库与分支」对该仓库点击「刷新」，系统将在后台线程自动解析符号与调用边。'
      );
      graphState.nodes = [];
      graphState.edges = [];
      graphState.columns = [];
      graphState.selectedNodeId = null;
      renderInspector();
      return;
    }

    document.getElementById('graphEmpty').classList.add('hidden');
    const sourceBadge = data.source === 'scip'
      ? ('<span class="scip-chip-xs" style="margin-right:6px;">SCIP L2' +
          (data.variant && data.variant !== 'default' ? (' · ' + esc(data.variant)) : '') +
        '</span>')
      : '<span class="meta-chip" style="margin-right:6px;">L1 符号</span>';
    pill.innerHTML =
      sourceBadge +
      esc(data.repo + '@' + data.branch + ' (' + (data.headSha || '-') + ') · 显示 ' +
      data.stats.shownNodes + '/' + data.stats.totalSymbols + ' 节点 · ' +
      data.stats.shownEdges + '/' + data.stats.totalEdges + ' 调用边');

    computeGraphLayout(data.nodes, data.edges);
    if (graphState.focusSymbol) {
      const focusNode = graphState.nodes.find(n => n.isFocus) || graphState.nodes[0];
      graphState.selectedNodeId = focusNode ? focusNode.id : null;
      graphState.inspectorTab = 'detail';
    } else if (!graphState.nodes.some(n => n.id === graphState.selectedNodeId)) {
      graphState.selectedNodeId = null;
      graphState.inspectorTab = 'hubs';
    }

    fitGraphViewport();
    renderGraphSvg();
    renderInspector();
  } catch (err) {
    pill.textContent = '图谱加载失败';
    showToast('加载图谱失败：' + err.message, 'error');
  }
}

const CARD_W = 216;
const CARD_H = 56;

function shortFileContext(n) {
  if (n.isExternal) return '外部 / SDK 调用';
  const raw = String(n.path || '');
  const parts = raw.split('/').filter(Boolean);
  const tail = parts.length > 2 ? (parts[parts.length - 2] + '/' + parts[parts.length - 1]) : raw;
  const loc = n.kind === 'file' ? tail : (tail + ':' + n.line);
  return loc.length > 28 ? ('…' + loc.slice(-27)) : loc;
}

function shortKindTag(kind) {
  const map = { function: 'fn', method: 'mtd', class: 'cls', interface: 'ifc', struct: 'str', enum: 'enm', namespace: 'ns', file: 'file', external: 'ext' };
  return map[kind] || kind.slice(0, 3);
}

/**
 * Clean, zero-overlap layout engine:
 * - "layered" (default): React-Flow / Sugiyama Left -> Right columns with smooth cubic S-curves
 * - "radial": clean dual-arc hub layout around the primary center card
 */
function computeGraphLayout(rawNodes, rawEdges) {
  const nodes = rawNodes.map(n => Object.assign({}, n, { x: 0, y: 0, w: CARD_W, h: CARD_H }));
  const byId = new Map(nodes.map(n => [n.id, n]));
  const edges = rawEdges.filter(e => byId.has(e.source) && byId.has(e.target));

  if (graphState.layout === 'radial') {
    const focusSet = new Set(nodes.filter(n => n.isFocus).map(n => n.id));
    const centerNode =
      nodes.find(n => focusSet.has(n.id)) ||
      [...nodes].sort((a, b) => ((b.inDegree + b.outDegree) - (a.inDegree + a.outDegree)))[0];

    const callers = [];
    const callees = [];
    const others = [];
    const callerIds = new Set(edges.filter(e => e.target === centerNode.id).map(e => e.source));
    const calleeIds = new Set(edges.filter(e => e.source === centerNode.id).map(e => e.target));

    nodes.forEach(n => {
      if (n.id === centerNode.id) return;
      if (callerIds.has(n.id) && !calleeIds.has(n.id)) callers.push(n);
      else if (calleeIds.has(n.id)) callees.push(n);
      else others.push(n);
    });

    centerNode.x = 560;
    centerNode.y = 340;

    const placeArc = (list, sideSign, baseR) => {
      const perRing = 8;
      list.forEach((n, idx) => {
        const ring = Math.floor(idx / perRing);
        const pos = idx % perRing;
        const countInRing = Math.min(perRing, list.length - ring * perRing);
        const span = Math.min(Math.PI * 0.82, Math.max(0.35, (countInRing - 1) * 0.24));
        const angle = countInRing === 1 ? 0 : (-span / 2 + (pos / (countInRing - 1)) * span);
        const rx = baseR + ring * 265;
        const ry = Math.max(210, countInRing * 42) + ring * 90;
        n.x = centerNode.x + sideSign * Math.cos(angle) * rx;
        n.y = centerNode.y + Math.sin(angle) * ry;
      });
    };

    placeArc(callers, -1, 310);
    placeArc(callees, 1, 310);
    // Distribute remaining non-direct nodes neatly into left/right outer rings
    const extraL = others.filter((_, i) => i % 2 === 0);
    const extraR = others.filter((_, i) => i % 2 === 1);
    placeArc(extraL, -1, callers.length > 0 ? 590 : 310);
    placeArc(extraR, 1, callees.length > 0 ? 590 : 310);

    graphState.columns = [];
    graphState.nodes = nodes;
    graphState.edges = edges;
    return;
  }

  // Layered Left -> Right DAG Columns (Zero overlapping cards!)
  const hasFocus = nodes.some(n => n.isFocus);
  const colBuckets = new Map();
  let colMeta = [];

  if (hasFocus) {
    const focusIds = new Set(nodes.filter(n => n.isFocus).map(n => n.id));
    const callerIds = new Set();
    const calleeIds = new Set();
    edges.forEach(e => {
      if (focusIds.has(e.target) && !focusIds.has(e.source)) callerIds.add(e.source);
      if (focusIds.has(e.source) && !focusIds.has(e.target)) calleeIds.add(e.target);
    });
    colBuckets.set(0, []);
    colBuckets.set(1, []);
    colBuckets.set(2, []);
    nodes.forEach(n => {
      if (focusIds.has(n.id)) colBuckets.get(1).push(n);
      else if (callerIds.has(n.id) && !calleeIds.has(n.id)) colBuckets.get(0).push(n);
      else if (calleeIds.has(n.id)) colBuckets.get(2).push(n);
      else colBuckets.get(n.inDegree > n.outDegree ? 2 : 0).push(n);
    });
    colMeta = [
      { col: 0, title: '上游调用方 · Callers', color: '#D97706' },
      { col: 1, title: '当前聚焦 · Focus', color: '#2563EB' },
      { col: 2, title: '下游被调方 · Callees', color: '#059669' }
    ];
  } else {
    // Topological role layering for overview: Col 0 (Entrypoints) -> Col 1 (Orchestrators) -> Col 2 (Core) -> Col 3 (Leaf/External)
    const visIn = new Map();
    const visOut = new Map();
    nodes.forEach(n => { visIn.set(n.id, 0); visOut.set(n.id, 0); });
    edges.forEach(e => {
      visOut.set(e.source, (visOut.get(e.source) || 0) + 1);
      visIn.set(e.target, (visIn.get(e.target) || 0) + 1);
    });

    const layer = new Map();
    nodes.forEach(n => {
      const i = visIn.get(n.id) || 0;
      const o = visOut.get(n.id) || 0;
      if (n.isExternal) layer.set(n.id, 3);
      else if (i === 0 && o > 0) layer.set(n.id, 0);
      else if (o === 0 && i > 0) layer.set(n.id, 2);
      else if (i > 0 && o > 0) layer.set(n.id, 1);
      else layer.set(n.id, 0);
    });

    // Propagate forward up to 3 hops to reflect real call depth (breaks cycles cleanly)
    for (let pass = 0; pass < 3; pass++) {
      edges.forEach(e => {
        const sL = layer.get(e.source) ?? 0;
        const tL = layer.get(e.target) ?? 0;
        const targetNode = byId.get(e.target);
        if (targetNode && !targetNode.isExternal && tL <= sL && sL < 3) {
          layer.set(e.target, Math.min(3, sL + 1));
        }
      });
    }

    for (let c = 0; c <= 3; c++) colBuckets.set(c, []);
    nodes.forEach(n => {
      const c = layer.get(n.id) ?? 0;
      colBuckets.get(c).push(n);
    });

    // If a single column gets too tall (> 9 cards), split overflow neatly into adjacent column or sub-column
    colMeta = [
      { col: 0, title: '入口 / 发起层', color: '#4F46E5' },
      { col: 1, title: '业务编排层', color: '#2563EB' },
      { col: 2, title: '核心实现 / 工具层', color: '#0D9488' },
      { col: 3, title: '底层依赖 / 外部调用', color: '#64748B' }
    ];
  }

  // Filter non-empty columns and sort cards inside each column for minimal edge crossings
  const activeCols = colMeta.filter(m => (colBuckets.get(m.col) || []).length > 0);
  const colGap = 310;
  const rowGap = 76;
  const renderedCols = [];

  // Initial vertical placement
  const maxRows = Math.max(1, ...activeCols.map(m => (colBuckets.get(m.col) || []).length));
  const totalHeight = Math.max(460, maxRows * rowGap);

  activeCols.forEach((meta, colIdx) => {
    const list = colBuckets.get(meta.col) || [];
    list.sort((a, b) => {
      const da = (a.inDegree || 0) + (a.outDegree || 0);
      const db = (b.inDegree || 0) + (b.outDegree || 0);
      return db - da || a.path.localeCompare(b.path) || a.label.localeCompare(b.label);
    });
    const x = 140 + colIdx * colGap;
    const colH = list.length * rowGap;
    const startY = 82 + Math.max(0, (totalHeight - colH) / 2);
    list.forEach((n, rowIdx) => {
      n.x = x;
      n.y = startY + rowIdx * rowGap;
    });
    renderedCols.push({
      x,
      topY: 24,
      height: Math.max(totalHeight + 60, colH + 80),
      title: meta.title + ' (' + list.length + ')',
      color: meta.color
    });
  });

  // One barycenter ordering pass to untangle edges cleanly
  if (activeCols.length > 1) {
    for (let colIdx = 1; colIdx < activeCols.length; colIdx++) {
      const list = colBuckets.get(activeCols[colIdx].col) || [];
      const x = 140 + colIdx * colGap;
      const scored = list.map(n => {
        const prevYs = edges
          .filter(e => e.target === n.id)
          .map(e => byId.get(e.source))
          .filter(Boolean)
          .map(p => p.y);
        const avgY = prevYs.length ? (prevYs.reduce((a, b) => a + b, 0) / prevYs.length) : n.y;
        return { n, avgY };
      });
      scored.sort((a, b) => a.avgY - b.avgY);
      const colH = scored.length * rowGap;
      const startY = 82 + Math.max(0, (totalHeight - colH) / 2);
      scored.forEach((item, rowIdx) => {
        item.n.x = x;
        item.n.y = startY + rowIdx * rowGap;
      });
    }
  }

  graphState.columns = renderedCols;
  graphState.nodes = nodes;
  graphState.edges = edges;
}

function fitGraphViewport() {
  const nodes = graphState.nodes;
  if (!nodes.length) {
    graphState.tx = 0; graphState.ty = 0; graphState.scale = 1;
    applyGraphTransform();
    return;
  }
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  nodes.forEach(n => {
    const hw = (n.w || CARD_W) / 2 + 24;
    const hh = (n.h || CARD_H) / 2 + 24;
    if (n.x - hw < minX) minX = n.x - hw;
    if (n.x + hw > maxX) maxX = n.x + hw;
    if (n.y - hh < minY) minY = n.y - hh;
    if (n.y + hh > maxY) maxY = n.y + hh;
  });
  if (graphState.columns && graphState.columns.length) {
    minY = Math.min(minY, 8);
  }
  const bw = Math.max(320, maxX - minX);
  const bh = Math.max(240, maxY - minY);
  const scale = Math.min(1.08, Math.max(0.32, Math.min(1040 / bw, 610 / bh)));
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;
  graphState.scale = scale;
  graphState.tx = 560 - midX * scale;
  graphState.ty = 345 - midY * scale;
  applyGraphTransform();
}

function applyGraphTransform() {
  const vp = document.getElementById('graphViewport');
  if (vp) {
    vp.setAttribute('transform', 'translate(' + graphState.tx.toFixed(1) + ',' + graphState.ty.toFixed(1) + ') scale(' + graphState.scale.toFixed(3) + ')');
  }
}

function nodePalette(kind) {
  if (kind === 'class' || kind === 'interface') return { accent: '#4F46E5', pillBg: '#EEF2FF', pillText: '#4338CA', border: '#C7D2FE' };
  if (kind === 'struct' || kind === 'enum' || kind === 'namespace') return { accent: '#0D9488', pillBg: '#F0FDFA', pillText: '#0F766E', border: '#99F6E4' };
  if (kind === 'file') return { accent: '#059669', pillBg: '#ECFDF5', pillText: '#047857', border: '#A7F3D0' };
  if (kind === 'external') return { accent: '#94A3B8', pillBg: '#F1F5F9', pillText: '#475569', border: '#CBD5E1' };
  return { accent: '#2563EB', pillBg: '#EFF6FF', pillText: '#1D4ED8', border: '#BFDBFE' };
}

function renderGraphSvg() {
  const nodes = graphState.nodes;
  const edges = graphState.edges;
  const byId = new Map(nodes.map(n => [n.id, n]));
  const activeId = graphState.hoverNodeId || graphState.selectedNodeId;

  const connected = new Set();
  if (activeId) {
    connected.add(activeId);
    edges.forEach(e => {
      if (e.source === activeId) connected.add(e.target);
      if (e.target === activeId) connected.add(e.source);
    });
  }

  // Subtle column backdrops + headers in Layered layout
  const colsHtml = (graphState.columns || []).map(c => {
    const colW = CARD_W + 32;
    return '<g>' +
      '<rect x="' + (c.x - colW / 2).toFixed(1) + '" y="' + c.topY + '" width="' + colW + '" height="' + c.height +
        '" rx="12" fill="#F8FAFC" fill-opacity="0.72" stroke="#E2E8F0" stroke-width="1" stroke-dasharray="4 4"></rect>' +
      '<text x="' + c.x.toFixed(1) + '" y="' + (c.topY + 22) + '" text-anchor="middle" font-size="11.5" font-weight="600" fill="' + c.color + '">' +
        esc(c.title) +
      '</text>' +
    '</g>';
  }).join('');

  // Smooth horizontal cubic Bézier S-curves from right port -> left port
  const edgesHtml = edges.map(e => {
    const s = byId.get(e.source);
    const t = byId.get(e.target);
    if (!s || !t) return '';
    const hwS = (s.w || CARD_W) / 2;
    const hwT = (t.w || CARD_W) / 2;

    let pathD = '';
    if (t.x - hwT >= s.x + hwS - 18) {
      const sx = s.x + hwS;
      const sy = s.y;
      const tx = t.x - hwT - 2;
      const ty = t.y;
      const dx = Math.max(54, (tx - sx) * 0.48);
      pathD = 'M ' + sx.toFixed(1) + ' ' + sy.toFixed(1) + ' C ' + (sx + dx).toFixed(1) + ' ' + sy.toFixed(1) + ', ' + (tx - dx).toFixed(1) + ' ' + ty.toFixed(1) + ', ' + tx.toFixed(1) + ' ' + ty.toFixed(1);
    } else if (Math.abs(s.x - t.x) < 40) {
      // Same-column vertical call: route gently along the right side
      const sx = s.x + hwS;
      const sy = s.y;
      const tx = t.x + hwT + 2;
      const ty = t.y;
      const bow = 48 + Math.min(45, Math.abs(ty - sy) * 0.22);
      pathD = 'M ' + sx.toFixed(1) + ' ' + sy.toFixed(1) + ' C ' + (sx + bow).toFixed(1) + ' ' + sy.toFixed(1) + ', ' + (tx + bow).toFixed(1) + ' ' + ty.toFixed(1) + ', ' + tx.toFixed(1) + ' ' + ty.toFixed(1);
    } else {
      // Back-edge (right -> left): arch smoothly over top
      const sx = s.x - hwS;
      const sy = s.y;
      const tx = t.x + hwT + 2;
      const ty = t.y;
      const lift = 58;
      pathD = 'M ' + sx.toFixed(1) + ' ' + sy.toFixed(1) + ' C ' + (sx - 45).toFixed(1) + ' ' + (sy - lift).toFixed(1) + ', ' + (tx + 45).toFixed(1) + ' ' + (ty - lift).toFixed(1) + ', ' + tx.toFixed(1) + ' ' + ty.toFixed(1);
    }

    let stroke = '#CBD5E1';
    let marker = 'url(#arrow-default)';
    let opacity = 0.85;
    let width = Math.min(2.6, 1.35 + Math.log2(e.weight || 1) * 0.45);

    if (activeId) {
      if (e.source === activeId) {
        stroke = '#2563EB'; marker = 'url(#arrow-out)'; opacity = 1; width = 2.4;
      } else if (e.target === activeId) {
        stroke = '#EA580C'; marker = 'url(#arrow-in)'; opacity = 1; width = 2.4;
      } else {
        opacity = 0.14;
      }
    }

    return '<path d="' + pathD + '" fill="none" stroke="' + stroke + '" stroke-width="' + width.toFixed(2) +
      '" stroke-opacity="' + opacity + '" marker-end="' + marker + '"></path>';
  }).join('');

  // Crisp React-Flow-style Code Cards
  const nodesHtml = nodes.map(n => {
    const pal = nodePalette(n.kind);
    const isSel = n.id === graphState.selectedNodeId;
    const isFocus = Boolean(n.isFocus);
    const isDim = activeId && !connected.has(n.id);
    const opacity = isDim ? 0.25 : 1;
    const w = n.w || CARD_W;
    const h = n.h || CARD_H;
    const hw = w / 2;
    const hh = h / 2;

    const title = n.label.length > 18 ? (n.label.slice(0, 17) + '…') : n.label;
    const sub = shortFileContext(n);
    const tag = shortKindTag(n.kind);
    const borderCol = isSel ? '#2563EB' : (isFocus ? '#4F46E5' : (activeId && connected.has(n.id) ? pal.accent : '#CBD5E1'));
    const strokeW = (isSel || isFocus) ? '2' : '1.2';
    const dash = n.isExternal ? ' stroke-dasharray="4 3"' : '';
    const bgFill = n.isExternal ? '#F8FAFC' : '#FFFFFF';
    const filterRef = (isSel || isFocus) ? 'url(#card-shadow-active)' : 'url(#card-shadow)';
    const degText = (n.inDegree || 0) + '/' + (n.outDegree || 0);

    return '<g class="g-node" data-node-id="' + esc(n.id) + '" transform="translate(' + n.x.toFixed(1) + ',' + n.y.toFixed(1) + ')" style="cursor:pointer;opacity:' + opacity + ';">' +
      '<rect x="' + (-hw) + '" y="' + (-hh) + '" width="' + w + '" height="' + h + '" rx="9" fill="' + bgFill +
        '" stroke="' + borderCol + '" stroke-width="' + strokeW + '"' + dash + ' filter="' + filterRef + '"></rect>' +
      '<rect x="' + (-hw) + '" y="' + (-hh) + '" width="5" height="' + h + '" rx="2.5" fill="' + pal.accent + '"></rect>' +
      // Left & Right Connection Port Dots
      '<circle cx="' + (-hw) + '" cy="0" r="3" fill="#FFFFFF" stroke="' + pal.accent + '" stroke-width="1.5"></circle>' +
      '<circle cx="' + hw + '" cy="0" r="3" fill="#FFFFFF" stroke="' + pal.accent + '" stroke-width="1.5"></circle>' +
      // Kind Tag Pill (top right)
      '<rect x="' + (hw - 42) + '" y="' + (-hh + 8) + '" width="34" height="17" rx="4" fill="' + pal.pillBg + '"></rect>' +
      '<text x="' + (hw - 25) + '" y="' + (-hh + 20) + '" text-anchor="middle" font-size="9.5" font-weight="700" fill="' + pal.pillText + '" font-family="var(--font-mono)">' + esc(tag) + '</text>' +
      // Primary Title (Function / Class Name)
      '<text x="' + (-hw + 14) + '" y="' + (-hh + 21) + '" font-size="12" font-weight="700" fill="#0F172A" font-family="var(--font-mono)">' + esc(title) + '</text>' +
      // Subtitle (File path + line) & compact in/out degree
      '<text x="' + (-hw + 14) + '" y="' + (hh - 11) + '" font-size="10" fill="#64748B" font-family="var(--font-mono)">' + esc(sub) + '</text>' +
      '<text x="' + (hw - 8) + '" y="' + (hh - 11) + '" text-anchor="end" font-size="9.5" fill="#94A3B8" font-family="var(--font-mono)">' + esc(degText) + '</text>' +
    '</g>';
  }).join('');

  document.getElementById('graphColumnsLayer').innerHTML = colsHtml;
  document.getElementById('graphEdgesLayer').innerHTML = edgesHtml;
  document.getElementById('graphNodesLayer').innerHTML = nodesHtml;
}

function selectGraphNode(nodeId) {
  graphState.selectedNodeId = nodeId;
  graphState.inspectorTab = 'detail';
  updateInspectorTabs();
  renderGraphSvg();
  renderInspector();
}

function updateInspectorTabs() {
  document.querySelectorAll('.inspector-tab[data-insp]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.insp === graphState.inspectorTab);
  });
}

function renderInspector() {
  updateInspectorTabs();
  const body = document.getElementById('inspectorBody');
  const data = graphState.data;
  if (!data || !data.indexed) {
    body.innerHTML = '<div class="empty-cell">选择一个已索引的仓库与分支后，可在此查看函数签名、上下游调用链与热点函数榜。</div>';
    return;
  }

  if (graphState.inspectorTab === 'hubs') {
    const hubs = data.topHubs || [];
    if (hubs.length === 0) {
      body.innerHTML = '<div class="empty-cell">该分支暂无热点函数数据</div>';
      return;
    }
    body.innerHTML =
      '<div class="rel-section-title">核心热点函数（按被调用 + 主动调用排序）</div>' +
      '<div class="rel-list">' + hubs.map(h =>
        '<button type="button" class="rel-item" data-focus-symbol="' + esc(h.qualifiedName) + '">' +
          '<div style="min-width:0;flex:1;">' +
            '<div class="rel-name">' + esc(h.name) + '</div>' +
            '<div class="rel-meta" style="overflow:hidden;text-overflow:ellipsis;">' + esc(h.path) + ':' + h.line + '</div>' +
          '</div>' +
          '<span class="rel-meta">入 ' + h.inDegree + ' / 出 ' + h.outDegree + '</span>' +
        '</button>'
      ).join('') + '</div>';
    return;
  }

  if (graphState.inspectorTab === 'symbols') {
    const allSyms = data.symbols || [];
    const q = (graphState.symbolFilter || '').trim().toLowerCase();
    const filtered = allSyms.filter(s => !q || s.name.toLowerCase().includes(q) || s.qualifiedName.toLowerCase().includes(q) || s.path.toLowerCase().includes(q)).slice(0, 80);
    body.innerHTML =
      '<input id="inspSymFilter" class="input mono" placeholder="筛选函数 / 类 / 文件..." value="' + esc(graphState.symbolFilter) + '" />' +
      '<div class="rel-list">' + (filtered.length > 0 ? filtered.map(s =>
        '<button type="button" class="rel-item" data-focus-symbol="' + esc(s.qualifiedName) + '">' +
          '<div style="min-width:0;flex:1;">' +
            '<div class="rel-name">' + esc(s.name) + '</div>' +
            '<div class="rel-meta" style="overflow:hidden;text-overflow:ellipsis;">' + esc(s.path) + ':' + s.line + '</div>' +
          '</div>' +
          '<span class="kind-badge kind-' + esc(s.kind) + '">' + esc(s.kind) + '</span>' +
        '</button>'
      ).join('') : '<div class="empty-cell">无匹配符号</div>') + '</div>';
    const inp = document.getElementById('inspSymFilter');
    if (inp) {
      inp.addEventListener('input', (ev) => {
        graphState.symbolFilter = ev.target.value;
        renderInspector();
        const nextInp = document.getElementById('inspSymFilter');
        if (nextInp) { nextInp.focus(); nextInp.selectionStart = nextInp.selectionEnd = nextInp.value.length; }
      });
    }
    return;
  }

  // Detail tab
  const node = graphState.nodes.find(n => n.id === graphState.selectedNodeId);
  if (!node) {
    body.innerHTML =
      '<div class="empty-cell" style="padding:18px 8px !important;">点击左侧画布中的任意节点，查看函数签名、文件路径与上下游调用链。</div>' +
      '<button type="button" class="btn" id="btnSwitchToHubs">查看热点函数排行榜</button>';
    const b = document.getElementById('btnSwitchToHubs');
    if (b) b.addEventListener('click', () => { graphState.inspectorTab = 'hubs'; renderInspector(); });
    return;
  }

  const byId = new Map(graphState.nodes.map(n => [n.id, n]));
  const callers = graphState.edges.filter(e => e.target === node.id).map(e => byId.get(e.source)).filter(Boolean);
  const callees = graphState.edges.filter(e => e.source === node.id).map(e => byId.get(e.target)).filter(Boolean);

  body.innerHTML =
    '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
      '<span class="kind-badge kind-' + esc(node.kind) + '">' + esc(node.kind) + '</span>' +
      (data.source === 'scip' ? '<span class="scip-chip-xs">SCIP L2' + (data.variant && data.variant !== 'default' ? (' · ' + esc(data.variant)) : '') + '</span>' : '') +
      '<span class="mono" style="font-size:11px;color:var(--text-muted);">入度 ' + (node.inDegree || 0) + ' · 出度 ' + (node.outDegree || 0) + '</span>' +
    '</div>' +
    '<div class="node-card-title">' + esc(node.qualifiedName) + '</div>' +
    '<div class="mono" style="font-size:11px;color:var(--text-muted);word-break:break-all;">' + esc(node.path) + (node.kind === 'file' ? '' : (':' + node.line)) + '</div>' +
    (node.signature ? '<div class="node-sig">' + esc(node.signature) + '</div>' : '') +
    (node.symbolId ? '<div class="mono" style="font-size:10px;color:var(--text-muted);word-break:break-all;background:var(--surface-low);padding:5px 7px;border-radius:4px;border:1px solid var(--border);">SCIP: ' + esc(node.symbolId) + '</div>' : '') +
    (!node.isExternal && node.kind !== 'file' ? (
      '<div style="display:flex;gap:6px;">' +
        '<button type="button" class="btn-xs accent" style="flex:1;" data-focus-symbol="' + esc(node.qualifiedName) + '">以此节点为中心展开</button>' +
        (graphState.focusSymbol ? '<button type="button" class="btn-xs subtle" id="btnInspReset">返回全览</button>' : '') +
      '</div>'
    ) : '') +
    '<div>' +
      '<div class="rel-section-title">调用方 Callers (' + callers.length + ')</div>' +
      '<div class="rel-list">' + (callers.length ? callers.map(c =>
        '<button type="button" class="rel-item" data-select-node="' + esc(c.id) + '">' +
          '<span class="rel-name">' + esc(c.label) + '</span>' +
          '<span class="rel-meta">← 调用</span>' +
        '</button>'
      ).join('') : '<div style="font-size:12px;color:var(--text-muted);">当前视图中无上游调用方</div>') + '</div>' +
    '</div>' +
    '<div>' +
      '<div class="rel-section-title">被调方 Callees (' + callees.length + ')</div>' +
      '<div class="rel-list">' + (callees.length ? callees.map(c =>
        '<button type="button" class="rel-item" data-select-node="' + esc(c.id) + '">' +
          '<span class="rel-name">' + esc(c.label) + '</span>' +
          '<span class="rel-meta">' + (c.isExternal ? '外部' : '→ 跳转') + '</span>' +
        '</button>'
      ).join('') : '<div style="font-size:12px;color:var(--text-muted);">当前视图中无下游调用</div>') + '</div>' +
    '</div>' +
    (node.dependencies && node.dependencies.length ? (
      '<div>' +
        '<div class="rel-section-title">文件依赖 Imports (' + node.dependencies.length + ')</div>' +
        '<div style="display:flex;flex-wrap:wrap;gap:4px;">' + node.dependencies.map(d =>
          '<span class="meta-chip">' + esc(d) + '</span>'
        ).join('') + '</div>' +
      '</div>'
    ) : '');

  const resetBtn = document.getElementById('btnInspReset');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      graphState.focusSymbol = '';
      document.getElementById('graphSymbolInput').value = '';
      loadGraphData();
    });
  }
}
