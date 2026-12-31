/* ==================== EVENT BINDINGS ==================== */
document.getElementById('btnAddRepo').addEventListener('click', () => openRepoModal());
document.getElementById('btnCloseRepoModal').addEventListener('click', closeRepoModal);
document.getElementById('btnCancelRepoModal').addEventListener('click', closeRepoModal);
document.getElementById('btnSubmitRepo').addEventListener('click', submitRepoForm);
document.getElementById('fRemoteUrl').addEventListener('input', previewRepoIdentity);
document.getElementById('btnDetectBranches').addEventListener('click', () => detectBranches(false));
document.getElementById('trackedTrigger').addEventListener('click', (ev) => {
  const rem = ev.target.closest('[data-remove-branch]');
  if (rem) {
    ev.stopPropagation();
    const br = rem.dataset.removeBranch;
    if (br) {
      branchForm.selected.delete(br);
      renderBranchFormControls();
    }
    return;
  }
  branchForm.menuOpen = !branchForm.menuOpen;
  renderBranchFormControls();
  if (branchForm.menuOpen) document.getElementById('trackedFilterInput').focus();
});
document.getElementById('btnTrackedClose').addEventListener('click', () => {
  branchForm.menuOpen = false;
  renderBranchFormControls();
});
document.getElementById('trackedFilterInput').addEventListener('input', (ev) => {
  branchForm.filter = ev.target.value;
  renderBranchFormControls();
});
document.getElementById('trackedFilterInput').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    const raw = ev.target.value.trim();
    if (raw) {
      branchForm.selected.add(raw);
      branchForm.filter = '';
      ev.target.value = '';
      renderBranchFormControls();
    }
  }
});
document.getElementById('btnTrackedAddPattern').addEventListener('click', () => {
  const raw = (branchForm.filter || '').trim();
  if (raw) {
    branchForm.selected.add(raw);
    branchForm.filter = '';
    document.getElementById('trackedFilterInput').value = '';
    renderBranchFormControls();
  }
});
document.getElementById('btnTrackedSelectFiltered').addEventListener('click', () => {
  const q = (branchForm.filter || '').trim().toLowerCase();
  branchForm.available.filter(b => !q || b.toLowerCase().includes(q)).forEach(b => branchForm.selected.add(b));
  renderBranchFormControls();
});
document.getElementById('btnTrackedClearAll').addEventListener('click', () => {
  branchForm.selected = new Set();
  renderBranchFormControls();
});
document.getElementById('trackedOptionsList').addEventListener('change', (ev) => {
  const cb = ev.target.closest('input[data-toggle-branch]');
  if (!cb) return;
  const br = cb.dataset.toggleBranch;
  if (!br) return;
  if (cb.checked) branchForm.selected.add(br);
  else branchForm.selected.delete(br);
  renderBranchFormControls();
});
document.addEventListener('click', (ev) => {
  if (branchForm.menuOpen && !ev.target.closest('#trackedPicker')) {
    branchForm.menuOpen = false;
    renderBranchFormControls();
  }
});
document.getElementById('btnConfirmCancel').addEventListener('click', closeConfirmDialog);
document.getElementById('btnConfirmOk').addEventListener('click', runPendingConfirm);
document.getElementById('btnCloseLogModal').addEventListener('click', () => document.getElementById('logModal').classList.remove('open'));
document.getElementById('btnGoReposFromOverview').addEventListener('click', () => switchView('repos'));
document.getElementById('btnEmptyGoRepos').addEventListener('click', () => switchView('repos'));
document.getElementById('btnQuickConnect').addEventListener('click', () => switchView('connect'));
document.getElementById('btnTopLogin').addEventListener('click', openLoginModal);
document.getElementById('btnTopLogout').addEventListener('click', performLogout);
document.getElementById('btnCloseLoginModal').addEventListener('click', closeLoginModal);
document.getElementById('btnCancelLoginModal').addEventListener('click', closeLoginModal);
document.getElementById('btnSubmitLogin').addEventListener('click', submitLogin);
document.getElementById('loginPassword').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') { ev.preventDefault(); submitLogin(); }
});

// MCP Self-Service Onboarding events
document.getElementById('snippetTokenInput').addEventListener('input', renderConnectGuide);
document.getElementById('btnToggleSnippetToken').addEventListener('click', () => {
  const el = document.getElementById('snippetTokenInput');
  const show = el.type === 'password';
  el.type = show ? 'text' : 'password';
  document.getElementById('btnToggleSnippetToken').textContent = show ? '隐藏' : '显示';
});
document.getElementById('btnCopyEndpoint').addEventListener('click', () => copyText(getMcpEndpointUrl(), '已复制 MCP 接入地址'));
document.getElementById('btnCopySnippet').addEventListener('click', () => copyText(document.getElementById('connectCodeBlock').textContent || '', '已复制客户端配置'));
document.getElementById('btnToggleTestToken').addEventListener('click', () => {
  const el = document.getElementById('tokenTestInput');
  const show = el.type === 'password';
  el.type = show ? 'text' : 'password';
  document.getElementById('btnToggleTestToken').textContent = show ? '隐藏' : '显示';
});
document.getElementById('btnRunTokenTest').addEventListener('click', runTokenPermissionTest);
document.getElementById('tokenTestInput').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') { ev.preventDefault(); runTokenPermissionTest(); }
});
document.getElementById('tokenTestResult').addEventListener('click', (ev) => {
  const chip = ev.target.closest('[data-connect-graph]');
  if (chip) openGraphFor(chip.dataset.connectGraph);
});

document.querySelectorAll('.nav-item[data-view]').forEach(btn => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

['repoModal', 'logModal', 'confirmModal', 'loginModal', 'remoteNodeModal', 'scipBindingModal', 'gitCredModal', 'platformModal'].forEach(modalId => {
  const el = document.getElementById(modalId);
  if (!el) return;
  el.addEventListener('click', (ev) => {
    if (ev.target === el) {
      if (modalId === 'repoModal') closeRepoModal();
      else if (modalId === 'confirmModal') closeDeleteConfirm();
      else if (modalId === 'loginModal') closeLoginModal();
      else if (modalId === 'remoteNodeModal') closeRemoteNodeModal();
      else if (modalId === 'scipBindingModal') closeScipBindingModal();
      else if (modalId === 'gitCredModal') closeGitCredModal();
      else if (modalId === 'platformModal') closePlatformModal();
      else el.classList.remove('open');
    }
  });
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    closeRepoModal();
    closeDeleteConfirm();
    closeLoginModal();
    closeRemoteNodeModal();
    closeScipBindingModal();
    closeFullBuildModal();
    closeDeployScipModal();
    closeDiagModal();
    closeGitCredModal();
    closePlatformModal();
    document.getElementById('logModal').classList.remove('open');
  }
});

// Remote Build Nodes & SCIP Job controls
document.getElementById('btnAddRemoteNode').addEventListener('click', () => openRemoteNodeModal(null));
document.getElementById('btnCloseRemoteNodeModal').addEventListener('click', closeRemoteNodeModal);
document.getElementById('btnCancelRemoteNodeModal').addEventListener('click', closeRemoteNodeModal);
document.getElementById('btnSubmitRemoteNode').addEventListener('click', submitRemoteNodeForm);
document.getElementById('rnAuthType').addEventListener('change', syncNodeAuthFields);

document.getElementById('btnAddScipBinding').addEventListener('click', () => openScipBindingModal(null));
document.getElementById('btnCloseScipBindingModal').addEventListener('click', closeScipBindingModal);
document.getElementById('btnCancelScipBindingModal').addEventListener('click', closeScipBindingModal);
document.getElementById('btnSubmitScipBinding').addEventListener('click', submitScipBindingForm);

document.querySelectorAll('.seg-btn[data-remote-tab]').forEach(btn => {
  btn.addEventListener('click', () => setRemoteBuildTab(btn.dataset.remoteTab));
});
document.getElementById('btnAddFullBuild').addEventListener('click', () => openFullBuildModal(null));
document.getElementById('btnCloseFullBuildModal').addEventListener('click', closeFullBuildModal);
document.getElementById('btnCancelFullBuildModal').addEventListener('click', closeFullBuildModal);
document.getElementById('btnSubmitFullBuild').addEventListener('click', submitFullBuildForm);
document.getElementById('fbModulesList').addEventListener('change', (ev) => {
  const cb = ev.target.closest('.fb-mod-cb');
  if (!cb) return;
  cb.closest('.fb-mod-row')?.classList.toggle('checked', cb.checked);
});
document.getElementById('btnFbSelectAllRepos').addEventListener('click', () => {
  document.querySelectorAll('#fbModulesList .fb-mod-cb').forEach(cb => {
    cb.checked = true;
    cb.closest('.fb-mod-row')?.classList.add('checked');
  });
});
document.getElementById('btnFbClearRepos').addEventListener('click', () => {
  document.querySelectorAll('#fbModulesList .fb-mod-cb').forEach(cb => {
    cb.checked = false;
    cb.closest('.fb-mod-row')?.classList.remove('checked');
  });
});

document.getElementById('btnCloseDeployScipModal').addEventListener('click', closeDeployScipModal);
document.getElementById('btnCancelDeployScipModal').addEventListener('click', closeDeployScipModal);
document.getElementById('btnSubmitDeployScip').addEventListener('click', submitDeployScip);
document.getElementById('deployBinarySelect').addEventListener('change', syncDeployBinaryHint);

document.getElementById('btnCloseDiagModal').addEventListener('click', closeDiagModal);
document.getElementById('btnOkDiagModal').addEventListener('click', closeDiagModal);
document.getElementById('btnDiagOpenBinding').addEventListener('click', () => {
  const bid = remoteState.diagBindingId;
  const gid = remoteState.diagGroupId;
  closeDiagModal();
  if (bid) openScipBindingModal(bid);
  else if (gid) openFullBuildModal(gid);
});
document.getElementById('sbRepoId').addEventListener('change', (ev) => {
  syncScipBindingBranchOptions(ev.target.value, '');
});
document.getElementById('sbVariant').addEventListener('change', syncBindingBuildCmdHint);
document.getElementById('fbVariant').addEventListener('change', syncFullBuildCmdHint);

document.getElementById('view-remote').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-remote-action]');
  if (!btn) return;
  const act = btn.dataset.remoteAction;
  const id = btn.dataset.id;
  if (act === 'test-node') testRemoteNode(id);
  else if (act === 'open-add-node') openRemoteNodeModal(null);
  else if (act === 'open-add-binding') openScipBindingModal(null);
  else if (act === 'open-add-full') openFullBuildModal(null);
  else if (act === 'deploy-scip') openDeployScipModal(id);
  else if (act === 'edit-node') openRemoteNodeModal(id);
  else if (act === 'del-node') deleteRemoteNode(id);
  else if (act === 'run-binding') runRemoteScipBinding(id);
  else if (act === 'run-binding-skip') runRemoteScipBinding(id, undefined, true);
  else if (act === 'sample-binding') runRemoteScipBinding(id, 10);
  else if (act === 'edit-binding') openScipBindingModal(id);
  else if (act === 'del-binding') deleteScipBinding(id);
  else if (act === 'run-full') runFullBuildGroup(id);
  else if (act === 'run-full-skip') runFullBuildGroup(id, { skipBuild: true });
  else if (act === 'run-full-one') runFullBuildGroup(id, { skipBuild: true, onlyRepoId: btn.dataset.repoId });
  else if (act === 'edit-full') openFullBuildModal(id);
  else if (act === 'del-full') deleteFullBuild(id);
  else if (act === 'job-cancel') cancelRemoteScipJob(id);
  else if (act === 'job-logs') openScipJobLogs(id);
  else if (act === 'job-diag') openScipDiagModal(id);
  else if (act === 'job-graph') {
    graphState.repo = btn.dataset.repoId;
    graphState.branch = btn.dataset.branch || '';
    graphState.source = 'scip';
    graphState.variant = btn.dataset.variant || '';
    graphState.focusSymbol = '';
    switchView('graph');
    syncGraphSelectors();
    loadGraphData();
  }
});

// Overview bar or SCIP repo chip click -> open graph directly
document.getElementById('view-overview').addEventListener('click', (ev) => {
  const target = ev.target.closest('[data-overview-graph]');
  if (target) openGraphFor(target.dataset.overviewGraph);
});

// Repos view filters & row actions
document.getElementById('filterInput').addEventListener('input', renderRepos);
document.getElementById('filterStatus').addEventListener('change', renderRepos);
document.getElementById('btnScipFilter').addEventListener('click', () => {
  scipOnlyFilter = !scipOnlyFilter;
  document.getElementById('btnScipFilter').classList.toggle('active', scipOnlyFilter);
  renderRepos();
});
document.getElementById('reposTbody').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-action]');
  if (!btn) return;
  const repoId = btn.dataset.repoId;
  const action = btn.dataset.action;
  if (!repoId) return;
  if (action === 'toggle') toggleExpand(repoId);
  else if (action === 'graph') openGraphFor(repoId, btn.dataset.branch || '');
  else if (action === 'logs') showRepoLogs(repoId);
  else if (action === 'edit') openRepoModal(repoId);
  else if (action === 'delete') openDeleteConfirm(repoId);
});

// Audit view filters
document.getElementById('auditSearchInput').addEventListener('input', renderAudit);
document.getElementById('auditResultFilter').addEventListener('change', renderAudit);

// System Scheduling & Build Strategy controls
document.querySelectorAll('.seg-btn[data-l1-mode]').forEach(btn => {
  btn.addEventListener('click', () => {
    settingsState.selectedMode = btn.dataset.l1Mode;
    syncL1ModeInputs();
  });
});
document.getElementById('btnSaveL1Policy').addEventListener('click', saveL1Policy);
document.getElementById('btnSettingsSyncAllNow').addEventListener('click', () => triggerRefreshAll(false));
document.getElementById('btnGoRemoteFromSettings').addEventListener('click', () => switchView('remote'));
document.getElementById('cfgScipAutoRefreshLocal').addEventListener('change', (ev) => {
  toggleScipAutoLinkage(ev.target.checked);
});
document.getElementById('btnClearAuthCache').addEventListener('click', () => clearSystemCache('auth'));
document.getElementById('btnClearContentCache').addEventListener('click', () => clearSystemCache('content'));
document.getElementById('btnAddPlatform').addEventListener('click', () => openPlatformModal(null));
document.getElementById('btnClosePlatformModal').addEventListener('click', closePlatformModal);
document.getElementById('btnCancelPlatformModal').addEventListener('click', closePlatformModal);
document.getElementById('btnSubmitPlatform').addEventListener('click', submitPlatformForm);
document.getElementById('btnSaveEmail').addEventListener('click', () => saveEmailSettings(false));
document.getElementById('btnTestEmail').addEventListener('click', sendTestEmailAction);
document.getElementById('btnSaveAi').addEventListener('click', () => saveAiSettings(false));
document.getElementById('btnTestAi').addEventListener('click', testAiConnectionAction);
document.getElementById('btnClearAiKey').addEventListener('click', () => saveAiSettings(false, { clearApiKey: true }));
document.getElementById('btnAiDiscoverBinding').addEventListener('click', runAiDiscoverForBinding);
document.getElementById('btnAiDiscoverFull').addEventListener('click', runAiDiscoverForFullBuild);
document.getElementById('btnDiagAiAnalyze').addEventListener('click', runAiDiagnoseCurrentJob);
document.getElementById('emAuthEnabled').addEventListener('change', syncEmailAuthFields);
document.getElementById('emSecurity').addEventListener('change', (ev) => {
  const portEl = document.getElementById('emPort');
  if (!portEl) return;
  const cur = Number(portEl.value);
  if (!cur || cur === 25 || cur === 465 || cur === 587) {
    const mode = ev.target.value;
    portEl.value = mode === 'ssl' ? '465' : (mode === 'starttls' ? '587' : '25');
  }
});
document.getElementById('platformsTbody').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-platform-action]');
  if (!btn) return;
  const act = btn.dataset.platformAction;
  const id = btn.dataset.id;
  if (act === 'edit') openPlatformModal(id);
  else if (act === 'del') deletePlatform(id);
});
document.getElementById('btnAddGitCred').addEventListener('click', () => openGitCredModal(null));
document.getElementById('btnCloseGitCredModal').addEventListener('click', closeGitCredModal);
document.getElementById('btnCancelGitCredModal').addEventListener('click', closeGitCredModal);
document.getElementById('btnSubmitGitCred').addEventListener('click', submitGitCredForm);
document.getElementById('gitCredsTbody').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-cred-action]');
  if (!btn) return;
  const act = btn.dataset.credAction;
  const id = btn.dataset.id;
  if (act === 'verify') verifyGitCred(id);
  else if (act === 'edit') openGitCredModal(id);
  else if (act === 'del') deleteGitCred(id);
});
document.getElementById('strategyBindingsTbody').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-strategy-action]');
  if (!btn) return;
  const act = btn.dataset.strategyAction;
  const id = btn.dataset.id;
  if (act === 'save-sched') saveInlineBindingSchedule(id);
  else if (act === 'save-full-sched') saveInlineFullBuildSchedule(id);
  else if (act === 'run-now') {
    runRemoteScipBinding(id);
    switchView('remote');
  } else if (act === 'run-full-now') {
    runFullBuildGroup(id);
    switchView('remote');
  } else if (act === 'edit-bind') {
    openScipBindingModal(id);
  } else if (act === 'edit-full-bind') {
    openFullBuildModal(id);
  }
});

// Portal Code & Symbol Search controls
document.getElementById('btnRunPortalSearch').addEventListener('click', runPortalSearch);
document.getElementById('portalSearchInput').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') { ev.preventDefault(); runPortalSearch(); }
});
document.querySelectorAll('.seg-btn[data-search-mode]').forEach(btn => {
  btn.addEventListener('click', () => {
    searchState.mode = btn.dataset.searchMode;
    document.querySelectorAll('.seg-btn[data-search-mode]').forEach(b => b.classList.toggle('active', b === btn));
    syncPortalSearchFilters();
    if (searchState.query) runPortalSearch();
  });
});
document.getElementById('portalSearchRepo').addEventListener('change', (ev) => {
  searchState.repo = ev.target.value;
  if (searchState.query) runPortalSearch();
});
document.getElementById('portalSearchVariant').addEventListener('change', (ev) => {
  searchState.variant = ev.target.value;
  if (searchState.query) runPortalSearch();
});
document.getElementById('portalSearchSymMode').addEventListener('change', (ev) => {
  searchState.symbolMode = ev.target.value;
  if (searchState.query) runPortalSearch();
});
document.getElementById('searchResultsList').addEventListener('click', (ev) => {
  const gBtn = ev.target.closest('[data-hit-graph]');
  if (gBtn) {
    ev.stopPropagation();
    const h = (searchState.data?.hits || [])[Number(gBtn.dataset.hitGraph)];
    if (h) {
      graphState.repo = h.repo;
      graphState.branch = h.branch || '';
      graphState.source = h.source === 'scip' ? 'scip' : 'auto';
      graphState.variant = h.variant || '';
      graphState.focusSymbol = h.displayName || searchState.query || '';
      document.getElementById('graphSymbolInput').value = graphState.focusSymbol;
      switchView('graph');
      syncGraphSelectors();
      loadGraphData();
    }
    return;
  }
  const card = ev.target.closest('.search-hit-card[data-hit-idx]');
  if (card) selectSearchHit(Number(card.dataset.hitIdx));
});
document.getElementById('searchPlatformMatrix').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-preview-repo]');
  if (!btn) return;
  loadPortalSnippet(
    btn.dataset.previewRepo,
    btn.dataset.previewPath,
    btn.dataset.previewBranch || '',
    Number(btn.dataset.previewLine) || 1,
    searchState.query,
    ''
  );
});

// Knowledge Graph controls
document.getElementById('graphRepoSelect').addEventListener('change', (ev) => {
  graphState.repo = ev.target.value;
  graphState.branch = '';
  graphState.source = 'auto';
  graphState.variant = '';
  graphState.focusSymbol = '';
  document.getElementById('graphSymbolInput').value = '';
  syncGraphSelectors();
  loadGraphData();
});
document.getElementById('graphBranchSelect').addEventListener('change', (ev) => {
  graphState.branch = ev.target.value;
  graphState.source = 'auto';
  graphState.variant = '';
  loadGraphData();
});
document.querySelectorAll('.seg-btn[data-graph-source]').forEach(btn => {
  btn.addEventListener('click', () => {
    graphState.source = btn.dataset.graphSource;
    document.querySelectorAll('.seg-btn[data-graph-source]').forEach(b => b.classList.toggle('active', b === btn));
    loadGraphData();
  });
});
document.getElementById('graphVariantSelect').addEventListener('change', (ev) => {
  graphState.variant = ev.target.value;
  if (graphState.mode !== 'deps') graphState.source = 'scip';
  loadGraphData();
});
document.querySelectorAll('.seg-btn[data-graph-mode]').forEach(btn => {
  btn.addEventListener('click', () => {
    graphState.mode = btn.dataset.graphMode;
    document.querySelectorAll('.seg-btn[data-graph-mode]').forEach(b => b.classList.toggle('active', b === btn));
    loadGraphData();
  });
});
document.getElementById('graphLimitSelect').addEventListener('change', (ev) => {
  graphState.limit = Number(ev.target.value) || 24;
  loadGraphData();
});
document.getElementById('btnGraphFocus').addEventListener('click', () => {
  graphState.focusSymbol = document.getElementById('graphSymbolInput').value.trim();
  loadGraphData();
});
document.getElementById('graphSymbolInput').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    graphState.focusSymbol = ev.target.value.trim();
    loadGraphData();
  }
});
document.getElementById('btnGraphResetFocus').addEventListener('click', () => {
  graphState.focusSymbol = '';
  document.getElementById('graphSymbolInput').value = '';
  loadGraphData();
});
document.getElementById('btnZoomIn').addEventListener('click', () => { graphState.scale = Math.min(2.6, graphState.scale * 1.2); applyGraphTransform(); });
document.getElementById('btnZoomOut').addEventListener('click', () => { graphState.scale = Math.max(0.25, graphState.scale / 1.2); applyGraphTransform(); });
document.getElementById('btnZoomFit').addEventListener('click', fitGraphViewport);
document.getElementById('btnRelayout').addEventListener('click', () => {
  if (graphState.data && graphState.data.nodes) {
    computeGraphLayout(graphState.data.nodes, graphState.data.edges);
    fitGraphViewport();
    renderGraphSvg();
  }
});

// Inspector tabs & item clicks
document.querySelectorAll('.inspector-tab[data-insp]').forEach(btn => {
  btn.addEventListener('click', () => {
    graphState.inspectorTab = btn.dataset.insp;
    renderInspector();
  });
});
document.getElementById('inspectorBody').addEventListener('click', (ev) => {
  const selBtn = ev.target.closest('[data-select-node]');
  if (selBtn) { selectGraphNode(selBtn.dataset.selectNode); return; }
  const focBtn = ev.target.closest('[data-focus-symbol]');
  if (focBtn) {
    const sym = focBtn.dataset.focusSymbol;
    if (graphState.mode === 'file') {
      graphState.mode = 'call';
      document.querySelectorAll('.seg-btn[data-graph-mode]').forEach(b => b.classList.toggle('active', b.dataset.graphMode === 'call'));
    }
    graphState.focusSymbol = sym;
    document.getElementById('graphSymbolInput').value = sym;
    loadGraphData();
  }
});

// Interactive SVG pan / zoom / smooth card drag / hover / click
const svgEl = document.getElementById('graphSvg');
function clientToGraph(ev) {
  const rect = svgEl.getBoundingClientRect();
  const vx = ((ev.clientX - rect.left) / rect.width) * 1120;
  const vy = ((ev.clientY - rect.top) / rect.height) * 680;
  return { x: (vx - graphState.tx) / graphState.scale, y: (vy - graphState.ty) / graphState.scale, vx, vy };
}

svgEl.addEventListener('mousedown', (ev) => {
  const nodeEl = ev.target.closest('.g-node');
  if (nodeEl) {
    const id = nodeEl.dataset.nodeId;
    const node = graphState.nodes.find(n => n.id === id);
    if (node) {
      const pt = clientToGraph(ev);
      graphState.draggingNode = node;
      graphState.dragOffX = node.x - pt.x;
      graphState.dragOffY = node.y - pt.y;
      selectGraphNode(id);
    }
    return;
  }
  graphState.panning = true;
  svgEl.classList.add('dragging');
  const pt = clientToGraph(ev);
  graphState.panStartX = pt.vx;
  graphState.panStartY = pt.vy;
  graphState.panOrigTx = graphState.tx;
  graphState.panOrigTy = graphState.ty;
});

window.addEventListener('mousemove', (ev) => {
  if (graphState.draggingNode) {
    const pt = clientToGraph(ev);
    graphState.draggingNode.x = pt.x + graphState.dragOffX;
    graphState.draggingNode.y = pt.y + graphState.dragOffY;
    renderGraphSvg();
    return;
  }
  if (graphState.panning) {
    const pt = clientToGraph(ev);
    graphState.tx = graphState.panOrigTx + (pt.vx - graphState.panStartX);
    graphState.ty = graphState.panOrigTy + (pt.vy - graphState.panStartY);
    applyGraphTransform();
  }
});

window.addEventListener('mouseup', () => {
  graphState.draggingNode = null;
  if (graphState.panning) {
    graphState.panning = false;
    svgEl.classList.remove('dragging');
  }
});

svgEl.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  const pt = clientToGraph(ev);
  const factor = ev.deltaY < 0 ? 1.12 : 0.89;
  const nextScale = Math.min(2.8, Math.max(0.25, graphState.scale * factor));
  graphState.tx = pt.vx - pt.x * nextScale;
  graphState.ty = pt.vy - pt.y * nextScale;
  graphState.scale = nextScale;
  applyGraphTransform();
}, { passive: false });

svgEl.addEventListener('mouseover', (ev) => {
  const nodeEl = ev.target.closest('.g-node');
  const nextHover = nodeEl ? nodeEl.dataset.nodeId : null;
  if (nextHover !== graphState.hoverNodeId) {
    graphState.hoverNodeId = nextHover;
    renderGraphSvg();
  }
});

svgEl.addEventListener('mouseleave', () => {
  if (graphState.hoverNodeId) {
    graphState.hoverNodeId = null;
    renderGraphSvg();
  }
});

loadOverview();
connectSse();
