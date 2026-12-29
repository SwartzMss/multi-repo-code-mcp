/* ==================== VIEW 2: REPOS & BRANCHES ==================== */
function renderRepos() {
  const q = (document.getElementById('filterInput').value || '').trim().toLowerCase();
  const stFilter = document.getElementById('filterStatus').value;
  const totalCount = (state.repos || []).length;

  const list = (state.repos || []).filter(r => {
    if (scipOnlyFilter && !r.hasScipIndex) return false;
    if (stFilter && classifyRepoStatus(r) !== stFilter) return false;
    if (!q) return true;
    return r.id.toLowerCase().includes(q);
  });

  document.getElementById('repoCountCaption').textContent =
    '显示 ' + list.length + ' / ' + totalCount + ' 仓库' + (scipOnlyFilter ? ' (仅 SCIP L2)' : '');

  const tbody = document.getElementById('reposTbody');
  if (list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">' +
      (totalCount === 0
        ? (isAdmin() ? '暂无仓库，点击右上角「+ 手动录入仓库」开始配置' : '暂无已录入仓库，请联系管理员登录配置')
        : '当前筛选条件下无匹配仓库') +
      '</td></tr>';
    return;
  }

  tbody.innerHTML = list.map(r => {
    const job = r.latestJob;
    const statusKind = classifyRepoStatus(r);
    const pct = job ? job.percent : (statusKind === 'completed' ? 100 : 0);
    const isExpanded = expandedRepos.has(r.id);

    const statusLabel = statusKind === 'active'
      ? ('进行中 · ' + pct + '%')
      : statusKind === 'failed'
        ? ('失败 · ' + pct + '%')
        : (job && job.noChanges)
          ? '无变更 · 已跳过'
          : statusKind === 'completed'
            ? ('已完成 · ' + pct + '%')
            : '未刷新 · 0%';
    const statusClass = statusKind === 'active'
      ? 'status-active'
      : statusKind === 'failed'
        ? 'status-err'
        : statusKind === 'completed'
          ? 'status-done'
          : 'status-idle';
    const fillClass = statusKind === 'failed' ? 'err' : (statusKind === 'completed' ? 'done' : '');

    const stepText = job
      ? job.currentStep
      : (statusKind === 'completed'
        ? ('全部 ' + r.indexedBranches.length + ' 个分支已索引')
        : (r.synced ? '尚未执行知识刷新' : '尚未同步到本地'));

    const rightCounter = (job && job.totalFiles > 0 && statusKind === 'active')
      ? (job.processedFiles + '/' + job.totalFiles + ' 文件')
      : ('HEAD ' + (r.headSha || '-'));

    const trackedPreview = (r.trackedBranches || []).slice(0, 3).join(', ') +
      ((r.trackedBranches || []).length > 3 ? ' ...' : '');
    const hasGraph = (r.indexedBranches || []).length > 0 || Boolean(r.hasScipIndex);
    const trackedCount = typeof r.trackedBranchCount === 'number' ? r.trackedBranchCount : r.branchCount;
    const trackedIndexedCount = typeof r.trackedIndexedCount === 'number' ? r.trackedIndexedCount : (r.indexedBranches || []).length;
    const indexedByBranch = new Map((r.indexedBranches || []).map(x => [x.branch, x]));
    const visibleBranches = (r.branches || []).filter(b => b.isTracked || indexedByBranch.has(b.name));

    const branchRows = visibleBranches.map(b => {
      const idx = indexedByBranch.get(b.name);
      const isIndexingThis = statusKind === 'active' && job && job.currentBranch === b.name;
      return '<tr>' +
        '<td>' +
          '<div style="display:flex;align-items:center;gap:6px;">' +
            '<span class="mono" style="font-weight:500;">' + esc(b.name) + '</span>' +
            (b.isDefault ? '<span class="pill-default">default</span>' : '') +
            (b.scipIndexed
              ? ('<span class="scip-chip">SCIP' +
                  ((b.scipVariants && b.scipVariants.some(v => v !== 'default'))
                    ? (' · ' + esc(b.scipVariants.filter(v => v !== 'default').join('/')))
                    : '') +
                  '</span>')
              : '') +
            (isIndexingThis ? '<span class="pill-indexing">索引中</span>' : (b.isTracked && !b.isDefault ? '<span class="pill-tracked">tracked</span>' : '')) +
          '</div>' +
        '</td>' +
        '<td class="mono" style="color:var(--text-muted);">' + esc(b.sha) + '</td>' +
        '<td class="mono tabular">' + (idx ? fmtNum(idx.fileCount) : '-') + '</td>' +
        '<td class="mono tabular">' + (idx ? fmtNum(idx.symbolCount) : '-') + '</td>' +
        '<td class="mono tabular">' + (idx ? fmtNum(idx.callEdgeCount) : '-') + '</td>' +
        '<td class="mono tabular" style="color:' + (isIndexingThis ? 'var(--primary)' : 'var(--text-muted)') + ';">' +
          (isIndexingThis ? ('进行中 (' + pct + '%)') : (idx ? new Date(idx.indexedAt).toLocaleString() : '未索引')) +
        '</td>' +
        '<td style="text-align:right;">' +
          ((idx || b.scipIndexed)
            ? '<button type="button" class="btn-xs accent" data-action="graph" data-repo-id="' + esc(r.id) + '" data-branch="' + esc(b.name) + '">查看图谱</button>'
            : '<span style="color:var(--text-muted);font-size:11px;">-</span>') +
        '</td>' +
      '</tr>';
    }).join('');

    return '<tr class="repo-row' + (isExpanded ? ' expanded' : '') + '">' +
      '<td>' +
        '<div class="repo-head">' +
          '<span class="repo-id">' + esc(r.id) + '</span>' +
          '<span class="meta-chip">' + esc(r.provider) + '</span>' +
          (r.hasScipIndex
            ? ('<span class="scip-chip">SCIP L2' +
                ((r.scipVariants && r.scipVariants.some(v => v !== 'default'))
                  ? (' · ' + esc(r.scipVariants.filter(v => v !== 'default').join(' / ')))
                  : '') +
                '</span>')
            : '') +
          (r.enabled === false ? '<span class="disabled-chip">已停用</span>' : '') +
        '</div>' +
      '</td>' +
      '<td>' +
        '<button type="button" class="branch-toggle tabular" data-action="toggle" data-repo-id="' + esc(r.id) + '">' +
          '<span>' + trackedCount + ' 个追踪分支 (已索引 ' + trackedIndexedCount + ')</span>' +
          '<span style="color:var(--text-muted);font-size:10px;">' + (isExpanded ? '▲' : '▼') + '</span>' +
        '</button>' +
        (trackedPreview ? '<div class="branch-preview">' + esc(trackedPreview) + '</div>' : '') +
      '</td>' +
      '<td class="prog-col">' +
        '<div class="prog-head">' +
          '<span class="' + statusClass + ' tabular">' + esc(statusLabel) + '</span>' +
          '<span class="mono tabular" style="font-size:11px;color:var(--text-muted);">' + esc(rightCounter) + '</span>' +
        '</div>' +
        '<div class="prog-track"><div class="prog-fill ' + fillClass + '" style="width:' + pct + '%;"></div></div>' +
        '<div class="prog-step' + (statusKind === 'failed' ? ' err' : '') + '">' + esc(stepText) + '</div>' +
      '</td>' +
      '<td class="actions-cell">' +
        '<div class="actions-group">' +
          (hasGraph ? '<button type="button" class="btn-xs accent" data-action="graph" data-repo-id="' + esc(r.id) + '">知识图谱</button>' : (!isAdmin() ? '<span style="font-size:11px;color:var(--text-muted);">只读</span>' : '')) +
          (isAdmin()
            ? ('<button type="button" class="btn-xs" data-action="refresh" data-repo-id="' + esc(r.id) + '">刷新</button>' +
               (job && job.logs && job.logs.length > 0 ? '<button type="button" class="btn-xs subtle" data-action="logs" data-repo-id="' + esc(r.id) + '">日志</button>' : '') +
               '<button type="button" class="btn-xs subtle" data-action="edit" data-repo-id="' + esc(r.id) + '">编辑</button>' +
               '<button type="button" class="btn-xs danger" data-action="delete" data-repo-id="' + esc(r.id) + '">删除</button>')
            : '') +
        '</div>' +
      '</td>' +
    '</tr>' +
    (isExpanded ? (
      '<tr class="subtable-row"><td colspan="4">' +
        '<div class="subtable-frame">' +
          '<table><thead><tr>' +
            '<th>分支名</th><th>Commit SHA</th><th>文件数</th><th>符号数</th><th>调用边</th><th>最近刷新时间</th><th style="text-align:right;">图谱</th>' +
          '</tr></thead><tbody>' +
            (branchRows || '<tr><td colspan="7" class="empty-cell">暂无分支信息，请先点击「刷新」同步仓库</td></tr>') +
          '</tbody></table>' +
        '</div>' +
      '</td></tr>'
    ) : '');
  }).join('');
}


/* ==================== MODALS & CRUD ==================== */
function showRepoLogs(repoId) {
  const repo = (state.repos || []).find(r => r.id === repoId);
  const job = repo?.latestJob || (state.jobs || []).find(j => j.repoId === repoId);
  if (!job) { showToast('该仓库暂无刷新日志', 'info'); return; }
  document.getElementById('logModalTitle').textContent = '最近刷新日志 · ' + job.repoId;
  document.getElementById('logModalBody').textContent = (job.logs || []).join('\n') || '(无日志)';
  document.getElementById('logModal').classList.add('open');
}

function toggleExpand(repoId) {
  if (expandedRepos.has(repoId)) expandedRepos.delete(repoId);
  else expandedRepos.add(repoId);
  renderRepos();
}

function setDetectStatus(text, kind = '') {
  const el = document.getElementById('detectBranchStatus');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'detect-msg' + (kind ? (' ' + kind) : '');
}

function renderBranchFormControls() {
  const defInput = document.getElementById('fDefaultBranch');
  const datalist = document.getElementById('defaultBranchOptions');
  const allBranches = [...new Set([branchForm.defaultBranch, ...branchForm.available].filter(Boolean))];
  datalist.innerHTML = allBranches.map(b => '<option value="' + esc(b) + '"></option>').join('');
  if (document.activeElement !== defInput) {
    defInput.value = branchForm.defaultBranch || '';
  }

  // Render chips on trigger button (default branch is optional and freely removable!)
  const selectedArr = [...branchForm.selected];
  const chipsEl = document.getElementById('trackedChips');
  if (selectedArr.length === 0) {
    chipsEl.innerHTML = '<span style="color:var(--text-muted);font-size:12px;">' +
      (branchForm.detecting ? '正在检测远端分支列表...' : '未指定扫描分支（留空则仅扫描默认分支，可点击展开自由勾选）') +
      '</span>';
  } else {
    chipsEl.innerHTML = selectedArr.map(b => {
      const isDef = b === branchForm.defaultBranch;
      return '<span class="branch-chip' + (isDef ? ' default-chip' : '') + '">' +
        '<span>' + esc(b) + (isDef ? ' · 默认' : '') + '</span>' +
        '<button type="button" class="chip-remove" data-remove-branch="' + esc(b) + '" aria-label="移除">×</button>' +
      '</span>';
    }).join('');
  }

  document.getElementById('trackedSummary').textContent = allBranches.length > 0
    ? ('已选 ' + selectedArr.length + ' / 共 ' + allBranches.length + ' 分支 ' + (branchForm.menuOpen ? '▴' : '▾'))
    : ('已选 ' + selectedArr.length + ' ' + (branchForm.menuOpen ? '▴' : '▾'));
  document.getElementById('trackedTrigger').classList.toggle('open', branchForm.menuOpen);
  document.getElementById('trackedMenu').classList.toggle('hidden', !branchForm.menuOpen);

  // Render filtered options list (every branch including defaultBranch can be freely toggled)
  const q = (branchForm.filter || '').trim().toLowerCase();
  const optionsPool = [...new Set([...allBranches, ...selectedArr])];
  const filtered = optionsPool.filter(b => !q || b.toLowerCase().includes(q));

  const addPatBtn = document.getElementById('btnTrackedAddPattern');
  const rawFilter = (branchForm.filter || '').trim();
  const showAddPat = Boolean(rawFilter && !optionsPool.includes(rawFilter));
  addPatBtn.classList.toggle('hidden', !showAddPat);
  if (showAddPat) addPatBtn.textContent = '+ 添加 "' + rawFilter + '"';

  const listEl = document.getElementById('trackedOptionsList');
  if (filtered.length === 0) {
    listEl.innerHTML = '<div class="multi-empty">' +
      (allBranches.length === 0
        ? '尚未检测到分支，请先填写 Git Remote URL 并点击「检测分支」，或直接输入分支/通配规则（如 release/*）回车添加'
        : '没有匹配的分支，可点击上方按钮添加为通配规则（如 release/*）') +
      '</div>';
  } else {
    listEl.innerHTML = filtered.map(b => {
      const checked = branchForm.selected.has(b);
      const isDef = b === branchForm.defaultBranch;
      return '<label class="multi-opt">' +
        '<input type="checkbox" data-toggle-branch="' + esc(b) + '"' + (checked ? ' checked' : '') + ' />' +
        '<span class="multi-opt-name">' + esc(b) + '</span>' +
        (isDef ? '<span class="pill-default">default</span>' : (b.includes('*') ? '<span class="pill-tracked">通配</span>' : '')) +
      '</label>';
    }).join('');
  }
}

async function detectBranches(silent = false) {
  const remoteUrl = document.getElementById('fRemoteUrl').value.trim();
  if (!remoteUrl && !editingRepoId) {
    if (!silent) setDetectStatus('请先输入 Git Remote URL', 'err');
    return;
  }
  if (branchForm.detecting) return;
  branchForm.detecting = true;
  const btn = document.getElementById('btnDetectBranches');
  btn.textContent = '检测中...';
  btn.disabled = true;
  setDetectStatus('正在检测远端分支...');
  renderBranchFormControls();

  try {
    const res = await api('/admin/api/detect-branches', {
      method: 'POST',
      body: JSON.stringify({
        remoteUrl: remoteUrl || undefined,
        repoId: editingRepoId || undefined
      })
    });
    branchForm.lastDetectedUrl = remoteUrl;
    const detectedList = (res.branches && res.branches.length > 0) ? res.branches : (res.defaultBranch ? [res.defaultBranch] : []);
    branchForm.available = detectedList;

    if (!editingRepoId) {
      if (!branchForm.defaultBranch) {
        branchForm.defaultBranch = res.defaultBranch || detectedList[0] || '';
      }
      // Only pre-select detected default branch if user hasn't picked tracked branches yet
      if (branchForm.selected.size === 0 && branchForm.defaultBranch) {
        branchForm.selected = new Set([branchForm.defaultBranch]);
      }
    } else {
      if (!branchForm.defaultBranch) branchForm.defaultBranch = res.defaultBranch || detectedList[0] || '';
    }

    setDetectStatus('已检测到 ' + detectedList.length + ' 个分支，远端默认 ' + (res.defaultBranch || detectedList[0] || '-'), 'ok');
    renderBranchFormControls();
  } catch (err) {
    setDetectStatus(silent ? '暂未连上远端，可手动填写默认分支或保存后自动识别' : err.message, 'err');
  } finally {
    branchForm.detecting = false;
    btn.textContent = '检测分支';
    btn.disabled = false;
    renderBranchFormControls();
  }
}

function previewRepoIdentity() {
  const wrap = document.getElementById('inferredPreview');
  const badge = document.getElementById('inferredIdBadge');
  const rawUrl = document.getElementById('fRemoteUrl').value.trim();
  let inferredId = '';
  if (rawUrl) {
    let p = '';
    const lower = rawUrl.toLowerCase();
    if (lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('ssh://') || lower.startsWith('git://')) {
      try { p = new URL(rawUrl).pathname; } catch { p = ''; }
    } else if (rawUrl.includes(':')) {
      p = rawUrl.slice(rawUrl.indexOf(':') + 1);
    }
    const dashIdx = p.indexOf('/-/');
    if (dashIdx >= 0) p = p.slice(0, dashIdx);
    p = p.replace(/^\/+|\/+$/g, '');
    if (p.toLowerCase().endsWith('.git')) p = p.slice(0, -4);
    inferredId = p.replace(/^\/+|\/+$/g, '');
  }
  if (inferredId || editingRepoId) {
    badge.textContent = editingRepoId || inferredId;
    wrap.classList.remove('hidden');
  } else {
    wrap.classList.add('hidden');
  }

  // Debounced auto-detection when a complete remote URL with repo path is pasted/typed
  if (branchForm.debounceTimer) clearTimeout(branchForm.debounceTimer);
  if (inferredId && rawUrl && rawUrl !== branchForm.lastDetectedUrl) {
    branchForm.debounceTimer = setTimeout(() => { detectBranches(true); }, 250);
  }
}

function openRepoModal(repoId = null) {
  editingRepoId = repoId;
  setFormError('');
  const repo = repoId ? (state.repos || []).find(r => r.id === repoId) : null;
  document.getElementById('modalTitle').textContent = repo ? ('编辑仓库 · ' + repo.id) : '手动录入仓库';
  document.getElementById('fRemoteUrl').value = repo ? (repo.remoteUrl || '') : '';
  document.getElementById('fEnabled').checked = repo ? repo.enabled !== false : true;
  document.getElementById('refreshNowWrap').classList.toggle('hidden', Boolean(repo));

  const initDef = repo ? (repo.defaultBranch || '') : '';
  const initKnown = repo && repo.branches && repo.branches.length > 0
    ? repo.branches.map(b => b.name)
    : (initDef ? [initDef] : []);
  const initTracked = repo && repo.trackedBranches && repo.trackedBranches.length > 0
    ? repo.trackedBranches
    : [];

  branchForm.available = [...new Set([initDef, ...initKnown].filter(Boolean))];
  branchForm.defaultBranch = initDef;
  branchForm.selected = new Set(initTracked.filter(Boolean));
  branchForm.menuOpen = false;
  branchForm.filter = '';
  branchForm.lastDetectedUrl = '';
  document.getElementById('trackedFilterInput').value = '';
  setDetectStatus(repo && branchForm.available.length ? ('当前已知 ' + branchForm.available.length + ' 个分支') : '');

  previewRepoIdentity();
  renderBranchFormControls();
  document.getElementById('repoModal').classList.add('open');

  if (repo && (repo.remoteUrl || repo.id)) {
    detectBranches(true);
  }
}

function closeRepoModal() {
  if (branchForm.debounceTimer) clearTimeout(branchForm.debounceTimer);
  branchForm.menuOpen = false;
  setFormError('');
  document.getElementById('repoModal').classList.remove('open');
}
function openDeleteConfirm(repoId) { pendingDeleteRepoId = repoId; document.getElementById('confirmTarget').textContent = repoId; document.getElementById('confirmModal').classList.add('open'); }
function closeDeleteConfirm() { pendingDeleteRepoId = null; document.getElementById('confirmModal').classList.remove('open'); }

async function submitRepoForm() {
  const remoteUrl = document.getElementById('fRemoteUrl').value.trim();
  if (!editingRepoId && !remoteUrl) {
    setFormError('请填写 Git Remote URL（如 http://localhost:8929/root/test）');
    document.getElementById('fRemoteUrl').focus();
    return;
  }
  setFormError('');
  const existing = editingRepoId ? (state.repos || []).find(r => r.id === editingRepoId) : null;
  const chosenDefault = document.getElementById('fDefaultBranch').value.trim() || branchForm.defaultBranch || undefined;
  const trackedArr = [...new Set([...branchForm.selected].filter(Boolean))];
  const payload = {
    id: editingRepoId || undefined,
    remoteUrl: remoteUrl || undefined,
    localPath: existing && existing.localPath ? existing.localPath : undefined,
    visibility: existing && existing.visibility ? existing.visibility : undefined,
    defaultBranch: chosenDefault,
    trackedBranches: trackedArr.length > 0 ? trackedArr : undefined,
    enabled: document.getElementById('fEnabled').checked,
    refreshNow: !editingRepoId && document.getElementById('fRefreshNow').checked,
  };
  try {
    const res = await api('/admin/api/repos', {
      method: editingRepoId ? 'PUT' : 'POST',
      body: JSON.stringify(payload),
    });
    const finalId = (res && res.repo && res.repo.id) ? res.repo.id : (editingRepoId || '');
    closeRepoModal();
    showToast((editingRepoId ? '仓库配置已更新：' : '仓库已录入并开始刷新：') + finalId, 'success');
    await loadOverview();
  } catch (err) {
    setFormError(err.message);
  }
}

async function executeDeleteRepo() {
  const repoId = pendingDeleteRepoId;
  if (!repoId) return;
  closeDeleteConfirm();
  try {
    await api('/admin/api/repos?id=' + encodeURIComponent(repoId), { method: 'DELETE' });
    showToast('已删除仓库：' + repoId, 'success');
    await loadOverview();
  } catch (err) {
    showToast('删除失败：' + err.message, 'error');
  }
}

async function triggerRefresh(repoId, force) {
  try {
    await api('/admin/api/refresh', { method: 'POST', body: JSON.stringify({ repoId, force }) });
    await loadOverview();
  } catch (err) {
    showToast('触发刷新失败：' + err.message, 'error');
  }
}

async function triggerRefreshAll(force) {
  try {
    await api('/admin/api/refresh', { method: 'POST', body: JSON.stringify({ all: true, force }) });
    await loadOverview();
  } catch (err) {
    showToast('全量刷新失败：' + err.message, 'error');
  }
}
