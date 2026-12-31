/* ==================== VIEW 6: REMOTE BUILD NODES & ONE-CLICK SCIP L2 ==================== */
const remoteState = {
  loaded: false,
  nodes: [],
  bindings: [],
  fullBuilds: [],
  jobs: [],
  activeTab: 'full', // 'full' | 'module'
  probeResults: {}, // nodeId -> NodeProbeResult
  localBinaries: [],
  deployNodeId: null,
  diagBindingId: null,
  diagGroupId: null,
  editingNodeId: null,
  editingBindingId: null,
  editingFullBuildId: null,
  activeLogJobId: null
};

async function loadRemoteNodes() {
  if (!isAdmin()) return;
  try {
    const data = await api('/admin/api/remote-nodes');
    remoteState.loaded = true;
    remoteState.nodes = data.nodes || [];
    remoteState.bindings = data.bindings || [];
    remoteState.fullBuilds = data.fullBuilds || [];
    remoteState.jobs = data.jobs || [];
    // If user only has module bindings and no full builds yet, default tab cleanly to whichever has data
    if (remoteState.fullBuilds.length === 0 && remoteState.bindings.length > 0 && !remoteState._tabTouched) {
      remoteState.activeTab = 'module';
    }
    const navCnt = document.getElementById('navRemoteCount');
    if (navCnt) navCnt.textContent = fmtNum(remoteState.nodes.length);
    renderRemoteView();
  } catch (err) {
    showToast('加载远端编译机失败：' + err.message, 'error');
  }
}

function setRemoteBuildTab(tab) {
  remoteState.activeTab = tab === 'module' ? 'module' : 'full';
  remoteState._tabTouched = true;
  syncRemoteBuildTabUi();
}

function syncRemoteBuildTabUi() {
  const isFull = remoteState.activeTab === 'full';
  const fullCnt = document.getElementById('remoteFullCount');
  const modCnt = document.getElementById('remoteModuleCount');
  if (fullCnt) fullCnt.textContent = fmtNum((remoteState.fullBuilds || []).length);
  if (modCnt) modCnt.textContent = fmtNum((remoteState.bindings || []).length);
  document.getElementById('tabRemoteFull')?.classList.toggle('active', isFull);
  document.getElementById('tabRemoteModule')?.classList.toggle('active', !isFull);
  document.getElementById('remoteFullBuildsPane')?.classList.toggle('hidden', !isFull);
  document.getElementById('remoteModuleBindingsPane')?.classList.toggle('hidden', isFull);
  document.getElementById('btnAddFullBuild')?.classList.toggle('hidden', !isFull);
  document.getElementById('btnAddScipBinding')?.classList.toggle('hidden', isFull);
}

function handleScipJobEvent(job, finished) {
  if (!job || !job.jobId) return;
  const idx = remoteState.jobs.findIndex(j => j.jobId === job.jobId);
  if (idx >= 0) remoteState.jobs[idx] = job;
  else remoteState.jobs.unshift(job);
  if (remoteState.jobs.length > 30) remoteState.jobs.pop();

  renderRemoteJobs();
  renderFullBuildsList();
  renderRemoteBindingsList();

  // If log modal is open and watching this exact SCIP job, stream logs live
  if (remoteState.activeLogJobId === job.jobId && document.getElementById('logModal').classList.contains('open')) {
    const body = document.getElementById('logModalBody');
    body.textContent = (job.logs || []).join('\n') || '等待远端输出...';
    body.scrollTop = body.scrollHeight;
  }

  if (finished) {
    if (job.state === 'completed') {
      showToast(job.repoId + ' (' + job.variant + ') 远程 SCIP L2 入库完成：' + fmtNum(job.symbolCount) + ' 符号', 'success');
      loadOverview();
      if (typeof loadSystemSettings === 'function' && activeView === 'settings') loadSystemSettings();
    } else if (job.state === 'failed') {
      showToast(job.repoId + ' 远程 SCIP 索引失败：' + (job.error || '请查看日志'), 'error');
      if (typeof loadSystemSettings === 'function' && activeView === 'settings') loadSystemSettings();
    }
  }
}

function renderRemoteView() {
  syncRemoteBuildTabUi();
  renderRemoteNodesList();
  renderFullBuildsList();
  renderRemoteBindingsList();
  renderRemoteJobs();
}

function renderRemoteNodesList() {
  const wrap = document.getElementById('remoteNodesGrid');
  if (!wrap) return;
  const nodes = remoteState.nodes || [];
  if (nodes.length === 0) {
    wrap.innerHTML =
      '<div class="empty-inset" style="grid-column:1 / -1;">' +
        '尚未配置远端 Linux 编译机。点击右上角「新增编译机」接入 QNX / Android / T-Box 编译服务器，即可在网页一键触发 SCIP L2 索引并自动回传。' +
      '</div>';
    return;
  }

  wrap.innerHTML = nodes.map(n => {
    const probe = remoteState.probeResults[n.id];
    let probeHtml = '';
    if (probe) {
      if (probe.loading) {
        probeHtml = '<div class="probe-strip info">正在 SSH 探测编译机环境（OS / glibc / Node / scip-clang）...</div>';
      } else if (probe.ok) {
        const issues = [];
        if (probe.workDirWritable === false) {
          issues.push('工作区目录无法创建或无写权限：' + (probe.resolvedWorkDir || n.workDir || '~/code-mcp-workspace'));
        }
        if (probe.scipClangPath && !probe.scipClangFound) {
          issues.push('指定的 scip-clang 路径不可用：' + probe.scipClangPath);
        }
        if (probe.glibc) {
          const m = /(\d+)\.(\d+)\s*$/.exec(probe.glibc.trim()) || /GLIBC[^\d]*(\d+)\.(\d+)/i.exec(probe.glibc);
          if (m) {
            const major = Number(m[1]);
            const minor = Number(m[2]);
            if (major < 2 || (major === 2 && minor < 31)) {
              issues.push('GLIBC 版本偏低（' + major + '.' + minor + '，需 >= 2.31）');
            }
          }
        }
        if (probe.sysrootFound === false) {
          issues.push('配置的 Sysroot 目录不存在');
        }
        if (issues.length === 0) {
          probeHtml = '<div class="probe-strip ok"><b>SSH 连通，环境正常</b></div>';
        } else {
          probeHtml =
            '<div class="probe-strip warn">' +
              '<div><b>SSH 连通，检测到异常：</b></div>' +
              '<div style="font-size:11.5px;margin-top:3px;">' +
                issues.map(i => '<div>· ' + esc(i) + '</div>').join('') +
              '</div>' +
            '</div>';
        }
      } else {
        probeHtml = '<div class="probe-strip err"><b>连接失败：</b>' + esc(probe.error || 'SSH 无法到达') + '</div>';
      }
    }

    const bindCount =
      (remoteState.bindings || []).filter(b => b.nodeId === n.id).length +
      (remoteState.fullBuilds || []).filter(g => g.nodeId === n.id).length;
    return '<div class="remote-node-card">' +
      '<div class="remote-node-head">' +
        '<div style="display:flex;align-items:center;gap:7px;min-width:0;flex-wrap:wrap;">' +
          '<span class="remote-node-name">' + esc(n.name) + '</span>' +
          '<span class="meta-chip">' + (n.authType === 'password' ? 'SSH 密码' : 'SSH 密钥') + '</span>' +
        '</div>' +
        '<div class="actions-group">' +
          '<button type="button" class="btn-xs accent" data-remote-action="test-node" data-id="' + esc(n.id) + '">测试连通</button>' +
          '<button type="button" class="btn-xs subtle" data-remote-action="deploy-scip" data-id="' + esc(n.id) + '">分发 scip-clang</button>' +
          '<button type="button" class="btn-xs subtle" data-remote-action="edit-node" data-id="' + esc(n.id) + '">编辑</button>' +
          '<button type="button" class="btn-xs danger" data-remote-action="del-node" data-id="' + esc(n.id) + '">删除</button>' +
        '</div>' +
      '</div>' +
      '<div class="remote-node-meta mono">' +
        '<div>SSH：<b>' + esc(n.username + '@' + n.host + ':' + n.port) + '</b> · 已绑 ' + bindCount + ' 个任务</div>' +
        '<div>工作区：' + esc(n.workDir || '~/code-mcp-workspace') + '</div>' +
        '<div>scip-clang：' + (n.scipClangPath ? esc(n.scipClangPath) : '<span style="color:var(--primary);">自动分发（首次执行自动安装内置 glibc 2.31 兼容包）</span>') + '</div>' +
      '</div>' +
      probeHtml +
    '</div>';
  }).join('');
}

function renderFullBuildsList() {
  const tbody = document.getElementById('fullBuildsTbody');
  if (!tbody) return;
  const groups = remoteState.fullBuilds || [];
  const nodeById = new Map((remoteState.nodes || []).map(n => [n.id, n]));

  if (groups.length === 0) {
    const hasNodes = (remoteState.nodes || []).length > 0;
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">' +
      '<div style="display:flex;flex-direction:column;align-items:center;gap:10px;padding:8px 0;">' +
        '<div>' +
          (hasNodes
            ? '暂无全量源码构建组：一次全量构建可批量为勾选的多个子仓库分别生成并导入 SCIP L2。'
            : '请先在上方新增一台远端编译机，再创建全量源码构建组或模块独立编译任务。') +
        '</div>' +
        (hasNodes
          ? '<button type="button" class="btn btn-primary" data-remote-action="open-add-full">新建全量源码构建组</button>'
          : '<button type="button" class="btn btn-primary" data-remote-action="open-add-node">先新增一台远端编译机</button>') +
      '</div>' +
    '</td></tr>';
    return;
  }

  tbody.innerHTML = groups.map(g => {
    const node = nodeById.get(g.nodeId);
    const activeJob = (remoteState.jobs || []).find(
      j => j.groupId === g.id && j.state !== 'completed' && j.state !== 'failed'
    );
    const mods = g.modules || [];
    const modChips = mods.map(m =>
      '<button type="button" class="fb-mod-chip" title="点击仅重跑该模块 SCIP（跳过全量构建）" ' +
        'data-remote-action="run-full-one" data-id="' + esc(g.id) + '" data-repo-id="' + esc(m.repoId) + '"' + (activeJob ? ' disabled' : '') + '>' +
        esc(m.repoId) + ' <span style="opacity:0.7;">@' + esc(m.branch) + '</span>' +
      '</button>'
    ).join('');
    return '<tr>' +
      '<td>' +
        '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
          '<span class="mono" style="font-weight:700;">' + esc(g.name) + '</span>' +
          '<span class="scip-chip">' + esc(formatPlatformLabel(g.variant)) + '</span>' +
          '<span class="meta-chip">' + mods.length + ' 个仓库</span>' +
          (g.scheduleTime ? '<span class="schedule-pill">每日 ' + esc(g.scheduleTime) + ' 自动</span>' : '') +
        '</div>' +
        '<div class="fb-mod-chips">' + modChips + '</div>' +
      '</td>' +
      '<td>' +
        '<div class="mono" style="font-size:12px;font-weight:500;">' + esc(node ? node.name : g.nodeId) + '</div>' +
        '<div class="mono" style="font-size:11px;color:var(--text-muted);">' + esc(node ? (node.username + '@' + node.host) : '节点已删除') + '</div>' +
      '</td>' +
      '<td style="max-width:340px;">' +
        '<div class="mono" style="font-size:11.5px;color:var(--text);word-break:break-all;">工作区: ' + esc(g.workspaceRoot || ((node?.workDir || '~/code-mcp-workspace').replace(/\/+$/, '') + '/full/' + g.id)) + '</div>' +
        '<div class="mono" style="font-size:11px;color:var(--text-muted);word-break:break-all;">Cmd: ' +
          esc(g.buildCommand || ((findPlatformByAlias(g.variant)?.fullBuildCommand) ? ('[平台默认] ' + findPlatformByAlias(g.variant).fullBuildCommand) : '-')) +
        '</div>' +
      '</td>' +
      '<td class="actions-cell">' +
        '<div class="actions-group">' +
          '<button type="button" class="btn-xs primary-solid" data-remote-action="run-full" data-id="' + esc(g.id) + '"' + (activeJob ? ' disabled' : '') + '>' +
            (activeJob ? ('执行中 ' + activeJob.percent + '%') : '全量构建并生成 SCIP') +
          '</button>' +
          '<button type="button" class="btn-xs subtle" data-remote-action="run-full-skip" data-id="' + esc(g.id) + '"' + (activeJob ? ' disabled' : '') + '>仅重跑 SCIP</button>' +
          '<button type="button" class="btn-xs subtle" data-remote-action="edit-full" data-id="' + esc(g.id) + '">编辑</button>' +
          '<button type="button" class="btn-xs danger" data-remote-action="del-full" data-id="' + esc(g.id) + '">删除</button>' +
        '</div>' +
      '</td>' +
    '</tr>';
  }).join('');
}

function renderRemoteBindingsList() {
  const tbody = document.getElementById('scipBindingsTbody');
  if (!tbody) return;
  const bindings = remoteState.bindings || [];
  const nodeById = new Map((remoteState.nodes || []).map(n => [n.id, n]));

  if (bindings.length === 0) {
    const hasNodes = (remoteState.nodes || []).length > 0;
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">' +
      '<div style="display:flex;flex-direction:column;align-items:center;gap:10px;padding:8px 0;">' +
        '<div>' +
          (hasNodes
            ? '还差最后一步：点击下方按钮绑定模块编译任务（自动托管于编译机工作区 modules/ 目录，无需手填路径）。'
            : '请按顺序操作：第 1 步在上方「新增编译机」 → 第 2 步「绑定模块编译任务」 → 第 3 步点击任务行的蓝色触发按钮。') +
        '</div>' +
        (hasNodes
          ? '<button type="button" class="btn btn-primary" data-remote-action="open-add-binding">立即绑定仓库构建任务</button>'
          : '<button type="button" class="btn btn-primary" data-remote-action="open-add-node">先新增一台远端编译机</button>') +
      '</div>' +
    '</td></tr>';
    return;
  }

  tbody.innerHTML = bindings.map(b => {
    const node = nodeById.get(b.nodeId);
    const activeJob = (remoteState.jobs || []).find(
      j => j.bindingId === b.id && j.state !== 'completed' && j.state !== 'failed'
    );
    return '<tr>' +
      '<td>' +
        '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
          '<span class="mono" style="font-weight:600;">' + esc(b.repoId) + '</span>' +
          '<span class="pill-default">' + esc(b.branch) + '</span>' +
          '<span class="scip-chip">' + esc(formatPlatformLabel(b.variant)) + '</span>' +
          (b.scheduleTime ? '<span class="schedule-pill">每日 ' + esc(b.scheduleTime) + ' 自动</span>' : '') +
        '</div>' +
      '</td>' +
      '<td>' +
        '<div class="mono" style="font-size:12px;font-weight:500;">' + esc(node ? node.name : b.nodeId) + '</div>' +
        '<div class="mono" style="font-size:11px;color:var(--text-muted);">' + esc(node ? (node.username + '@' + node.host) : '节点已删除') + '</div>' +
      '</td>' +
      '<td style="max-width:340px;">' +
        '<div class="mono" style="font-size:11.5px;color:var(--text);word-break:break-all;">工作区: ' + esc(b.remoteProjectRoot || ((node?.workDir || '~/code-mcp-workspace').replace(/\/+$/, '') + '/modules/' + b.repoId)) + '</div>' +
        '<div class="mono" style="font-size:11px;color:var(--text-muted);word-break:break-all;">Cmd: ' +
          esc(b.remoteBuildCommand || ((findPlatformByAlias(b.variant)?.moduleBuildCommand) ? ('[平台默认] ' + findPlatformByAlias(b.variant).moduleBuildCommand) : '-')) +
        '</div>' +
        (b.remoteCompdbPath ? ('<div class="mono" style="font-size:11px;color:var(--text-muted);word-break:break-all;">CompDB: ' + esc(b.remoteCompdbPath) + '</div>') : '') +
      '</td>' +
      '<td class="actions-cell">' +
        '<div class="actions-group">' +
          '<button type="button" class="btn-xs primary-solid" data-remote-action="run-binding" data-id="' + esc(b.id) + '"' + (activeJob ? ' disabled' : '') + '>' +
            (activeJob ? ('执行中 ' + activeJob.percent + '%') : '构建并生成 SCIP') +
          '</button>' +
          '<button type="button" class="btn-xs subtle" data-remote-action="run-binding-skip" data-id="' + esc(b.id) + '"' + (activeJob ? ' disabled' : '') + '>仅重跑 SCIP</button>' +
          '<button type="button" class="btn-xs subtle" data-remote-action="sample-binding" data-id="' + esc(b.id) + '"' + (activeJob ? ' disabled' : '') + '>抽样试跑(10)</button>' +
          '<button type="button" class="btn-xs subtle" data-remote-action="edit-binding" data-id="' + esc(b.id) + '">编辑</button>' +
          '<button type="button" class="btn-xs danger" data-remote-action="del-binding" data-id="' + esc(b.id) + '">删除</button>' +
        '</div>' +
      '</td>' +
    '</tr>';
  }).join('');
}

function renderRemoteJobs() {
  const tbody = document.getElementById('scipJobsTbody');
  if (!tbody) return;
  const jobs = remoteState.jobs || [];
  if (jobs.length === 0) {
    const hasNodes = (remoteState.nodes || []).length > 0;
    const hasTasks = (remoteState.bindings || []).length > 0 || (remoteState.fullBuilds || []).length > 0;
    const emptyMsg = !hasNodes
      ? '暂无远程 SCIP 任务：请先在上方第 1 块新增远端编译机，再创建全量构建组或模块编译任务。'
      : (!hasTasks
          ? '暂无远程 SCIP 任务：请在上方新建「全量源码构建组」或绑定「模块独立编译任务」，保存后即可一键触发。'
          : '暂无执行记录：点击上方任务行中的蓝色触发按钮即可开始远程构建并在此查看实时进度。');
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">' + emptyMsg + '</td></tr>';
    return;
  }

  tbody.innerHTML = jobs.map(j => {
    const isDone = j.state === 'completed';
    const isErr = j.state === 'failed';
    const isFull = j.kind === 'full_build';
    const modResults = j.moduleResults || [];
    const okMods = modResults.filter(m => m.state === 'completed');
    const failMods = modResults.filter(m => m.state === 'failed');
    const statusClass = isErr ? 'status-err' : (isDone ? 'status-done' : 'status-active');
    const fillClass = isErr ? 'err' : (isDone ? 'done' : '');
    const statusText = isErr ? '失败' : (isDone ? '已完成 · 100%' : ('执行中 · ' + (j.percent || 0) + '%'));
    const failCount = (j.failedFiles || []).length;
    const hdrCount = (j.missingHeaders || []).length;
    const hasDiag = isErr || failCount > 0 || hdrCount > 0 || modResults.length > 0;
    const diagLabel = modResults.length > 0
      ? ('模块明细 (' + okMods.length + '/' + modResults.length + ')')
      : ((failCount || hdrCount) ? ('失败摘要 (' + (failCount || hdrCount) + ')') : '失败诊断');
    const graphTarget = isFull
      ? (okMods[0] ? { repoId: okMods[0].repoId, branch: okMods[0].branch } : null)
      : (isDone ? { repoId: j.repoId, branch: j.branch } : null);
    const passSummary = (j.totalCompileEntries && failCount > 0)
      ? (' · 失败 ' + failCount + '/' + j.totalCompileEntries + ' 文件')
      : (failCount > 0 ? (' · 失败 ' + failCount + ' 文件') : '');
    return '<tr>' +
      '<td>' +
        '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
          (isFull ? '<span class="schedule-pill">全量</span>' : '') +
          '<span class="mono" style="font-weight:600;">' + esc(j.repoId) + '</span>' +
          '<span class="meta-chip">' + esc(j.branch) + '</span>' +
          '<span class="scip-chip-xs">' + esc(formatPlatformLabel(j.variant)) + '</span>' +
          (j.trigger === 'scheduled' ? '<span class="schedule-pill">定时触发</span>' : '') +
        '</div>' +
        '<div class="mono" style="font-size:11px;color:var(--text-muted);margin-top:3px;">编译机: ' + esc(j.nodeName) + ' · ' + esc(new Date(j.startedAt).toLocaleString()) + '</div>' +
      '</td>' +
      '<td class="prog-col">' +
        '<div class="prog-head">' +
          '<span class="' + statusClass + ' tabular">' + esc(statusText) + '</span>' +
          '<span class="mono tabular" style="font-size:11px;color:var(--text-muted);">' +
            (isDone ? (fmtNum(j.symbolCount || 0) + ' 符号' + passSummary) : ('HEAD ' + esc(j.commitSha || '-'))) +
          '</span>' +
        '</div>' +
        '<div class="prog-track"><div class="prog-fill ' + fillClass + '" style="width:' + (j.percent || 0) + '%;"></div></div>' +
        '<div class="prog-step' + (isErr ? ' err' : '') + '">' + esc(j.currentStep || '') + '</div>' +
      '</td>' +
      '<td class="mono tabular" style="font-size:12px;color:var(--text-secondary);">' +
        (isDone
          ? (fmtNum(j.symbolCount || 0) + ' 符号 / ' + fmtNum(j.occurrenceCount || 0) + ' 引用' +
            (failMods.length > 0 ? ('<div style="font-size:11px;color:var(--warning);margin-top:2px;">模块成功 ' + okMods.length + '/' + modResults.length + '（失败 ' + failMods.length + '）</div>') : '') +
            ((failCount > 0 || hdrCount > 0) ? ('<div style="font-size:11px;color:var(--warning);margin-top:2px;">失败 ' + failCount + ' 文件' + (hdrCount > 0 ? (' · 缺 ' + hdrCount + ' 头文件') : '') + '</div>') : ''))
          : ((failCount > 0 || hdrCount > 0) ? ('<span style="font-size:11px;color:var(--error);">失败 ' + failCount + ' 文件' + (hdrCount > 0 ? (' · 缺 ' + hdrCount + ' 头文件') : '') + '</span>') : '-')) +
      '</td>' +
      '<td class="actions-cell">' +
        '<div class="actions-group">' +
          (!isDone && !isErr ? '<button type="button" class="btn-xs danger" data-remote-action="job-cancel" data-id="' + esc(j.jobId) + '">中止</button>' : '') +
          (hasDiag ? '<button type="button" class="btn-xs ' + (failMods.length > 0 || failCount > 0 || hdrCount > 0 ? 'warn' : 'subtle') + '" data-remote-action="job-diag" data-id="' + esc(j.jobId) + '">' + diagLabel + '</button>' : '') +
          '<button type="button" class="btn-xs subtle" data-remote-action="job-logs" data-id="' + esc(j.jobId) + '">实时日志</button>' +
          (graphTarget ? '<button type="button" class="btn-xs accent" data-remote-action="job-graph" data-repo-id="' + esc(graphTarget.repoId) + '" data-branch="' + esc(graphTarget.branch) + '" data-variant="' + esc(j.variant) + '">查看 L2 图谱</button>' : '') +
        '</div>' +
      '</td>' +
    '</tr>';
  }).join('');
}

/* --- Remote Node Modal --- */
function syncNodeAuthFields() {
  const isPassword = document.getElementById('rnAuthType').value === 'password';
  document.getElementById('rnSecretWrap').classList.toggle('hidden', !isPassword);
  document.getElementById('rnKeyPathWrap').classList.toggle('hidden', isPassword);
  document.getElementById('rnPassphraseWrap').classList.toggle('hidden', isPassword);
}

function openRemoteNodeModal(nodeId = null) {
  remoteState.editingNodeId = nodeId;
  const errEl = document.getElementById('remoteNodeFormError');
  errEl.textContent = '';
  errEl.classList.add('hidden');
  const node = nodeId ? remoteState.nodes.find(n => n.id === nodeId) : null;

  document.getElementById('remoteNodeModalTitle').textContent = node ? ('编辑远端编译机 · ' + node.name) : '新增远端 Linux 编译机';
  document.getElementById('rnName').value = node ? node.name : '';
  document.getElementById('rnHost').value = node ? node.host : '';
  document.getElementById('rnPort').value = node ? String(node.port || 22) : '22';
  document.getElementById('rnUsername').value = node ? node.username : '';
  document.getElementById('rnAuthType').value = node ? node.authType : 'password';
  document.getElementById('rnKeyPath').value = node ? (node.privateKeyPath || '') : '~/.ssh/id_rsa';
  document.getElementById('rnSecret').value = '';
  document.getElementById('rnPassphrase').value = '';
  document.getElementById('rnScipClangPath').value = node ? (node.scipClangPath || '') : '';
  document.getElementById('rnWorkDir').value = node ? (node.workDir || '~/code-mcp-workspace') : '~/code-mcp-workspace';
  syncNodeAuthFields();
  document.getElementById('remoteNodeModal').classList.add('open');
}

function closeRemoteNodeModal() {
  document.getElementById('remoteNodeModal').classList.remove('open');
}

async function submitRemoteNodeForm() {
  const errEl = document.getElementById('remoteNodeFormError');
  errEl.textContent = '';
  errEl.classList.add('hidden');
  const authType = document.getElementById('rnAuthType').value;
  const isPassword = authType === 'password';
  const payload = {
    id: remoteState.editingNodeId || undefined,
    name: document.getElementById('rnName').value.trim(),
    host: document.getElementById('rnHost').value.trim(),
    port: Number(document.getElementById('rnPort').value) || 22,
    username: document.getElementById('rnUsername').value.trim(),
    authType,
    privateKeyPath: isPassword ? undefined : (document.getElementById('rnKeyPath').value.trim() || undefined),
    secret: isPassword ? (document.getElementById('rnSecret').value || undefined) : undefined,
    passphrase: isPassword ? undefined : (document.getElementById('rnPassphrase').value || undefined),
    scipClangPath: document.getElementById('rnScipClangPath').value.trim(),
    workDir: document.getElementById('rnWorkDir').value.trim() || '~/code-mcp-workspace'
  };
  try {
    await api('/admin/api/remote-nodes', { method: 'POST', body: JSON.stringify(payload) });
    closeRemoteNodeModal();
    showToast('已保存远端编译机：' + payload.name, 'success');
    await loadRemoteNodes();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
}

/* --- SCIP Binding Modal --- */
function getRepoTrackedBranchOptions(repo, extraBranch) {
  const list = [];
  const pushUnique = (name) => {
    const clean = (name || '').trim();
    if (clean && !clean.includes('*') && !list.includes(clean)) list.push(clean);
  };
  if (repo) {
    (repo.branches || []).filter(b => b.isTracked).forEach(b => pushUnique(b.name));
    (repo.trackedBranches || []).forEach(pushUnique);
    (repo.indexedBranches || []).forEach(x => pushUnique(x.branch));
    if (list.length === 0) pushUnique(repo.defaultBranch);
  }
  if (extraBranch) pushUnique(extraBranch);
  if (list.length === 0) list.push('main');
  return list;
}

function syncScipBindingBranchOptions(repoId, preferredBranch) {
  const sel = document.getElementById('sbBranch');
  if (!sel) return;
  const repo = (state.repos || []).find(r => r.id === repoId);
  const options = getRepoTrackedBranchOptions(repo, preferredBranch);
  sel.innerHTML = options
    .map(b => '<option value="' + esc(b) + '">' + esc(b) + '</option>')
    .join('');
  if (preferredBranch && options.includes(preferredBranch)) {
    sel.value = preferredBranch;
  } else {
    sel.value = options[0] || '';
  }
}

function findPlatformByAlias(alias) {
  const clean = String(alias || '').trim().toLowerCase();
  if (!clean) return null;
  return (state.platforms || []).find(p => (p.alias || '').toLowerCase() === clean) || null;
}

function syncBindingBuildCmdHint() {
  const variant = document.getElementById('sbVariant')?.value || '';
  const plat = findPlatformByAlias(variant);
  const label = document.getElementById('sbBuildCmdLabel');
  const input = document.getElementById('sbBuildCmd');
  if (!label || !input) return;
  if (plat && plat.moduleBuildCommand) {
    label.textContent = '可选：自定义模块构建命令（留空自动继承该平台默认模块命令）';
    input.placeholder = '留空默认执行：' + plat.moduleBuildCommand;
  } else {
    label.textContent = '模块构建命令 *（当前平台未配默认模块命令，请填写；可用 $PLATFORM_ALIAS）';
    input.placeholder = '如 ./build.sh $PLATFORM_ALIAS';
  }
}

function syncFullBuildCmdHint() {
  const variant = document.getElementById('fbVariant')?.value || '';
  const plat = findPlatformByAlias(variant);
  const label = document.getElementById('fbBuildCmdLabel');
  const input = document.getElementById('fbBuildCmd');
  if (!label || !input) return;
  if (plat && plat.fullBuildCommand) {
    label.textContent = '可选：自定义全量构建命令（留空自动继承该平台默认全量命令）';
    input.placeholder = '留空默认执行：' + plat.fullBuildCommand;
  } else {
    label.textContent = '全量源码构建命令 *（当前平台未配默认全量命令，请填写；可用 $PLATFORM_ALIAS）';
    input.placeholder = '如 ./build_all.sh $PLATFORM_ALIAS';
  }
}

function populatePlatformSelect(selectId, selectedAlias) {
  const sel = document.getElementById(selectId);
  if (!sel) return;
  const platforms = state.platforms || [];
  const opts = platforms.map(p => ({
    value: p.alias,
    label: p.name === p.alias ? p.name : (p.name + ' (' + p.alias + ')')
  }));
  const cleanSel = (selectedAlias || '').trim();
  if (cleanSel && !opts.some(o => o.value.toLowerCase() === cleanSel.toLowerCase())) {
    opts.push({ value: cleanSel, label: cleanSel + '（未在平台管理中登记）' });
  }
  if (opts.length === 0) {
    sel.innerHTML = '<option value="">请先在「平台管理」添加平台</option>';
    sel.value = '';
    return;
  }
  sel.innerHTML = opts
    .map(o => '<option value="' + esc(o.value) + '">' + esc(o.label) + '</option>')
    .join('');
  if (cleanSel) {
    const matched = opts.find(o => o.value.toLowerCase() === cleanSel.toLowerCase());
    sel.value = matched ? matched.value : opts[0].value;
  } else {
    sel.value = opts[0].value;
  }
}

function openScipBindingModal(bindingId = null) {
  remoteState.editingBindingId = bindingId;
  const errEl = document.getElementById('scipBindingFormError');
  errEl.textContent = '';
  errEl.classList.add('hidden');

  const binding = bindingId ? remoteState.bindings.find(b => b.id === bindingId) : null;
  const repos = state.repos || [];
  const nodes = remoteState.nodes || [];

  const repoSel = document.getElementById('sbRepoId');
  repoSel.innerHTML = repos.length
    ? repos.map(r => '<option value="' + esc(r.id) + '">' + esc(r.id) + '</option>').join('')
    : '<option value="">请先录入仓库</option>';

  const nodeSel = document.getElementById('sbNodeId');
  nodeSel.innerHTML = nodes.length
    ? nodes.map(n => '<option value="' + esc(n.id) + '">' + esc(n.name + ' (' + n.host + ')') + '</option>').join('')
    : '<option value="">请先新增远端编译机</option>';

  document.getElementById('scipBindingModalTitle').textContent = binding ? '编辑模块编译任务' : '绑定模块编译任务';
  document.getElementById('sbAiDiscoverBox')?.classList.add('hidden');
  if (binding) {
    repoSel.value = binding.repoId;
    nodeSel.value = binding.nodeId;
    syncScipBindingBranchOptions(binding.repoId, binding.branch);
    populatePlatformSelect('sbVariant', binding.variant);
    document.getElementById('sbProjectRoot').value = binding.remoteProjectRoot || '';
    document.getElementById('sbCompdbPath').value = binding.remoteCompdbPath || '';
    document.getElementById('sbBuildCmd').value = binding.remoteBuildCommand || '';
  } else {
    const firstRepo = repos[0];
    syncScipBindingBranchOptions(firstRepo ? firstRepo.id : '', '');
    populatePlatformSelect('sbVariant', '');
    document.getElementById('sbProjectRoot').value = '';
    document.getElementById('sbCompdbPath').value = '';
    document.getElementById('sbBuildCmd').value = '';
  }

  syncBindingBuildCmdHint();
  document.getElementById('scipBindingModal').classList.add('open');
}

function closeScipBindingModal() {
  document.getElementById('scipBindingModal').classList.remove('open');
}

async function submitScipBindingForm() {
  const errEl = document.getElementById('scipBindingFormError');
  errEl.textContent = '';
  errEl.classList.add('hidden');
  const selectedVariant = (document.getElementById('sbVariant').value || '').trim();
  if (!selectedVariant) {
    errEl.textContent = '请先在左侧「平台管理」中添加并选择目标平台';
    errEl.classList.remove('hidden');
    return;
  }
  const payload = {
    id: remoteState.editingBindingId || undefined,
    repoId: document.getElementById('sbRepoId').value,
    nodeId: document.getElementById('sbNodeId').value,
    branch: document.getElementById('sbBranch').value.trim(),
    variant: selectedVariant,
    remoteProjectRoot: document.getElementById('sbProjectRoot').value.trim(),
    remoteCompdbPath: document.getElementById('sbCompdbPath').value.trim(),
    autoGitPull: true,
    remoteBuildCommand: document.getElementById('sbBuildCmd').value.trim()
  };
  try {
    await api('/admin/api/scip-bindings', { method: 'POST', body: JSON.stringify(payload) });
    closeScipBindingModal();
    showToast('已保存 SCIP 远程任务绑定：' + payload.repoId + ' (' + payload.variant + ')', 'success');
    await loadRemoteNodes();
    if (typeof loadSystemSettings === 'function' && activeView === 'settings') loadSystemSettings();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
}

async function testRemoteNode(nodeId) {
  remoteState.probeResults[nodeId] = { loading: true };
  renderRemoteNodesList();
  try {
    const res = await api('/admin/api/remote-nodes/test', {
      method: 'POST',
      body: JSON.stringify({ id: nodeId })
    });
    remoteState.probeResults[nodeId] = res;
    renderRemoteNodesList();
    showToast(res.ok ? 'SSH 连通性检测通过' : ('连通性检测失败：' + (res.error || '')), res.ok ? 'success' : 'error');
  } catch (err) {
    remoteState.probeResults[nodeId] = { ok: false, error: err.message };
    renderRemoteNodesList();
  }
}

function deleteRemoteNode(nodeId) {
  const node = (remoteState.nodes || []).find(n => n.id === nodeId);
  openConfirmDialog({
    title: '确认删除远端编译机',
    desc: '删除后将移除该编译机配置，并连带解绑其下的模块编译任务与全量构建组（不会删除远端磁盘文件）。',
    target: node ? (node.name + ' (' + node.host + ')') : nodeId,
    okText: '确认删除',
    onConfirm: async () => {
      try {
        await api('/admin/api/remote-nodes?id=' + encodeURIComponent(nodeId), { method: 'DELETE' });
        showToast('已删除远端编译机', 'info');
        await loadRemoteNodes();
      } catch (err) {
        showToast('删除失败：' + err.message, 'error');
      }
    }
  });
}

function deleteScipBinding(bindingId) {
  const b = (remoteState.bindings || []).find(x => x.id === bindingId);
  openConfirmDialog({
    title: '确认删除模块编译任务',
    desc: '删除后将停止该任务的定时调度与远程触发配置（已入库的 SCIP 索引不受影响）。',
    target: b ? (b.repoId + '@' + b.branch + ' [' + b.variant + ']') : bindingId,
    okText: '确认删除',
    onConfirm: async () => {
      try {
        await api('/admin/api/scip-bindings?id=' + encodeURIComponent(bindingId), { method: 'DELETE' });
        showToast('已删除 SCIP 远程任务绑定', 'info');
        await loadRemoteNodes();
      } catch (err) {
        showToast('删除失败：' + err.message, 'error');
      }
    }
  });
}

function cancelRemoteScipJob(jobId) {
  const job = (remoteState.jobs || []).find(j => j.jobId === jobId);
  openConfirmDialog({
    title: '确认中止远程 SCIP 任务',
    desc: '将立即断开本次构建的 SSH 会话并终止后续索引入库步骤。',
    target: job ? (job.repoId + ' [' + job.variant + ']') : jobId,
    okText: '确认中止',
    onConfirm: async () => {
      try {
        await api('/admin/api/scip-jobs/cancel', {
          method: 'POST',
          body: JSON.stringify({ jobId })
        });
        showToast('已发送中止指令', 'info');
        await loadRemoteNodes();
      } catch (err) {
        showToast('中止任务失败：' + err.message, 'error');
      }
    }
  });
}

async function runRemoteScipBinding(bindingId, sample, skipBuild) {
  try {
    await api('/admin/api/scip-jobs/run', {
      method: 'POST',
      body: JSON.stringify({
        bindingId,
        sample: sample || undefined,
        skipBuild: Boolean(skipBuild)
      })
    });
    const msg = sample
      ? ('已启动抽样试跑（前 ' + sample + ' 个文件）')
      : (skipBuild ? '已跳过构建，直接复用现有 compile_commands.json 重跑 SCIP' : '已触发远程构建与 SCIP 索引任务，实时日志同步中');
    showToast(msg, 'info');
    await loadRemoteNodes();
  } catch (err) {
    showToast('触发远程索引失败：' + err.message, 'error');
  }
}

/* --- Full-Source Build Group Modal & Actions --- */
function renderFullBuildModulesPicker(existingModules) {
  const wrap = document.getElementById('fbModulesList');
  if (!wrap) return;
  const repos = state.repos || [];
  if (repos.length === 0) {
    wrap.innerHTML = '<div class="empty-inset">请先在「仓库与分支」录入仓库后再创建全量构建组。</div>';
    return;
  }
  const byRepo = new Map((existingModules || []).map(m => [m.repoId, m]));
  wrap.innerHTML = repos.map(r => {
    const saved = byRepo.get(r.id);
    const checked = Boolean(saved);
    const branchOptions = getRepoTrackedBranchOptions(r, saved ? saved.branch : '');
    const branchVal = saved ? saved.branch : branchOptions[0];
    const modPathVal = saved ? (saved.modulePath || '') : '';
    const compdbVal = saved ? (saved.compdbPath || '') : '';
    const branchOptsHtml = branchOptions
      .map(b => '<option value="' + esc(b) + '"' + (b === branchVal ? ' selected' : '') + '>' + esc(b) + '</option>')
      .join('');
    return '<div class="fb-mod-row' + (checked ? ' checked' : '') + '" data-fb-repo="' + esc(r.id) + '">' +
      '<label class="fb-mod-check">' +
        '<input type="checkbox" class="fb-mod-cb" data-fb-cb="' + esc(r.id) + '"' + (checked ? ' checked' : '') + ' />' +
        '<span class="mono" style="font-weight:600;font-size:12px;">' + esc(r.id) + '</span>' +
      '</label>' +
      '<div class="fb-mod-inputs">' +
        '<select class="select mono fb-in-branch" title="目标分支（联动该仓库已扫描分支）">' + branchOptsHtml + '</select>' +
        '<input type="text" class="input mono fb-in-path" value="' + esc(modPathVal) + '" placeholder="可选：子目录（留空自动查找）" title="子模块相对目录（留空自动查找）" />' +
        '<input type="text" class="input mono fb-in-compdb" value="' + esc(compdbVal) + '" placeholder="可选：compdb 路径（留空自动查找）" title="可选覆盖 compile_commands.json 路径（留空自动查找）" />' +
      '</div>' +
    '</div>';
  }).join('');
}

function openFullBuildModal(groupId = null) {
  remoteState.editingFullBuildId = groupId;
  const errEl = document.getElementById('fullBuildFormError');
  errEl.textContent = '';
  errEl.classList.add('hidden');

  const group = groupId ? (remoteState.fullBuilds || []).find(g => g.id === groupId) : null;
  const nodes = remoteState.nodes || [];
  const nodeSel = document.getElementById('fbNodeId');
  nodeSel.innerHTML = nodes.length
    ? nodes.map(n => '<option value="' + esc(n.id) + '">' + esc(n.name + ' (' + n.host + ')') + '</option>').join('')
    : '<option value="">请先新增远端编译机</option>';

  document.getElementById('fbAiDiscoverBox')?.classList.add('hidden');
  document.getElementById('fullBuildModalTitle').textContent = group ? ('编辑全量源码构建组 · ' + group.name) : '新建全量源码构建组';
  if (group) {
    document.getElementById('fbName').value = group.name;
    nodeSel.value = group.nodeId;
    populatePlatformSelect('fbVariant', group.variant);
    document.getElementById('fbWorkspaceRoot').value = group.workspaceRoot || '';
    document.getElementById('fbSyncCmd').value = group.syncCommand || '';
    document.getElementById('fbBuildCmd').value = group.buildCommand;
    renderFullBuildModulesPicker(group.modules);
  } else {
    document.getElementById('fbName').value = '';
    populatePlatformSelect('fbVariant', '');
    document.getElementById('fbWorkspaceRoot').value = '';
    document.getElementById('fbSyncCmd').value = '';
    document.getElementById('fbBuildCmd').value = '';
    renderFullBuildModulesPicker([]);
  }
  syncFullBuildCmdHint();
  document.getElementById('fullBuildModal').classList.add('open');
}

function closeFullBuildModal() {
  document.getElementById('fullBuildModal').classList.remove('open');
}

async function submitFullBuildForm() {
  const errEl = document.getElementById('fullBuildFormError');
  errEl.textContent = '';
  errEl.classList.add('hidden');

  const modules = [];
  document.querySelectorAll('#fbModulesList .fb-mod-row').forEach(row => {
    const cb = row.querySelector('.fb-mod-cb');
    if (!cb || !cb.checked) return;
    modules.push({
      repoId: row.dataset.fbRepo,
      branch: (row.querySelector('.fb-in-branch')?.value || '').trim() || 'main',
      modulePath: (row.querySelector('.fb-in-path')?.value || '').trim(),
      compdbPath: (row.querySelector('.fb-in-compdb')?.value || '').trim()
    });
  });

  if (modules.length === 0) {
    errEl.textContent = '请至少勾选 1 个模块仓库';
    errEl.classList.remove('hidden');
    return;
  }

  const selectedVariant = (document.getElementById('fbVariant').value || '').trim();
  if (!selectedVariant) {
    errEl.textContent = '请先在左侧「平台管理」中添加并选择目标平台';
    errEl.classList.remove('hidden');
    return;
  }

  const payload = {
    id: remoteState.editingFullBuildId || undefined,
    name: document.getElementById('fbName').value.trim(),
    nodeId: document.getElementById('fbNodeId').value,
    variant: selectedVariant,
    workspaceRoot: document.getElementById('fbWorkspaceRoot').value.trim(),
    syncCommand: document.getElementById('fbSyncCmd').value.trim() || undefined,
    buildCommand: document.getElementById('fbBuildCmd').value.trim(),
    modules
  };

  try {
    await api('/admin/api/full-builds', { method: 'POST', body: JSON.stringify(payload) });
    closeFullBuildModal();
    showToast('已保存全量源码构建组：' + payload.name + '（' + modules.length + ' 个仓库）', 'success');
    await loadRemoteNodes();
    if (typeof loadSystemSettings === 'function' && activeView === 'settings') loadSystemSettings();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
}

function deleteFullBuild(groupId) {
  const g = (remoteState.fullBuilds || []).find(x => x.id === groupId);
  openConfirmDialog({
    title: '确认删除全量源码构建组',
    desc: '删除后将移除该全量构建组及定时排程（已入库的 SCIP 索引和远端源码目录不受影响）。',
    target: g ? (g.name + ' [' + g.variant + ']') : groupId,
    okText: '确认删除',
    onConfirm: async () => {
      try {
        await api('/admin/api/full-builds?id=' + encodeURIComponent(groupId), { method: 'DELETE' });
        showToast('已删除全量源码构建组', 'info');
        await loadRemoteNodes();
        if (typeof loadSystemSettings === 'function' && activeView === 'settings') loadSystemSettings();
      } catch (err) {
        showToast('删除失败：' + err.message, 'error');
      }
    }
  });
}

async function runFullBuildGroup(groupId, options = {}) {
  try {
    await api('/admin/api/full-builds/run', {
      method: 'POST',
      body: JSON.stringify({
        groupId,
        skipBuild: Boolean(options.skipBuild),
        onlyRepoId: options.onlyRepoId || undefined
      })
    });
    const msg = options.onlyRepoId
      ? ('已跳过全量构建，仅重跑模块 ' + options.onlyRepoId + ' 的 SCIP 索引')
      : (options.skipBuild
          ? '已跳过全量构建，开始批量重跑全部勾选模块的 SCIP 索引'
          : '已启动全量源码构建并批量生成 SCIP 任务，可在下方查看实时日志');
    showToast(msg, 'info');
    await loadRemoteNodes();
  } catch (err) {
    showToast('触发全量构建失败：' + err.message, 'error');
  }
}

function openScipJobLogs(jobId) {
  const job = remoteState.jobs.find(j => j.jobId === jobId);
  if (!job) return;
  remoteState.activeLogJobId = jobId;
  document.getElementById('logModalTitle').textContent =
    '远程 SCIP 日志 · ' + job.repoId + '@' + job.branch + ' (' + job.variant + ')';
  const body = document.getElementById('logModalBody');
  body.textContent = (job.logs || []).join('\n') || '等待远端输出...';
  document.getElementById('logModal').classList.add('open');
  body.scrollTop = body.scrollHeight;
}

/* --- Failure & Missing Headers Diagnostics Modal --- */
function openScipDiagModal(jobId) {
  const job = remoteState.jobs.find(j => j.jobId === jobId);
  if (!job) return;
  remoteState.diagJobId = jobId;
  remoteState.diagBindingId = job.bindingId || null;
  remoteState.diagGroupId = job.groupId || null;
  document.getElementById('diagAiBox')?.classList.add('hidden');
  document.getElementById('diagModalTitle').textContent =
    (job.moduleResults && job.moduleResults.length > 0 ? '模块执行明细与诊断 · ' : '失败诊断与头文件摘要 · ') +
    job.repoId + ' (' + job.variant + ')';

  const openBindBtn = document.getElementById('btnDiagOpenBinding');
  if (openBindBtn) openBindBtn.classList.toggle('hidden', !job.bindingId && !job.groupId);

  const modResults = job.moduleResults || [];
  const missing = job.missingHeaders || [];
  const failed = job.failedFiles || [];
  const parts = [];

  if (modResults.length > 0) {
    parts.push(
      '<div class="diag-section">' +
        '<div class="diag-sec-title">全量构建各模块入库结果（共 ' + modResults.length + ' 个）</div>' +
        '<div class="table-wrap" style="max-height:220px;overflow-y:auto;border:1px solid var(--border);border-radius:var(--radius-sm);">' +
          '<table><thead><tr><th>仓库 / 分支</th><th>状态</th><th style="text-align:right;">符号 / 引用</th><th>说明</th></tr></thead><tbody>' +
            modResults.map(m =>
              '<tr>' +
                '<td class="mono" style="font-size:11.5px;font-weight:600;">' + esc(m.repoId) + ' <span style="color:var(--text-muted);font-weight:400;">@' + esc(m.branch) + '</span></td>' +
                '<td><span class="' + (m.state === 'completed' ? 'status-done' : 'status-err') + '">' + (m.state === 'completed' ? '成功' : '失败') + '</span></td>' +
                '<td class="mono tabular" style="text-align:right;font-size:11.5px;">' + (m.state === 'completed' ? (fmtNum(m.symbolCount || 0) + ' / ' + fmtNum(m.occurrenceCount || 0)) : '-') + '</td>' +
                '<td class="mono" style="font-size:11.5px;color:' + (m.error ? 'var(--error)' : 'var(--text-muted)') + ';word-break:break-word;">' + esc(m.error || (m.failedFileCount ? ('部分失败 ' + m.failedFileCount + ' 文件') : '正常入库')) + '</td>' +
              '</tr>'
            ).join('') +
          '</tbody></table>' +
        '</div>' +
      '</div>'
    );
  }

  if (job.totalCompileEntries) {
    const passed = Math.max(0, job.totalCompileEntries - failed.length);
    const rate = Math.round((passed / Math.max(1, job.totalCompileEntries)) * 100);
    parts.push(
      '<div class="probe-strip ' + (rate >= 85 ? 'ok' : 'warn') + '">' +
        '<div><b>编译通过统计：</b>预计通过 <b>' + passed + ' / ' + job.totalCompileEntries + '</b> 条（' + rate + '%），失败文件 <b>' + failed.length + '</b> 个，缺失头文件 <b>' + missing.length + '</b> 项。</div>' +
      '</div>'
    );
  }

  if (missing.length > 0) {
    parts.push(
      '<div class="diag-section">' +
        '<div class="diag-sec-title">缺失头文件（请检查构建命令或 compile_commands.json 包含路径）</div>' +
        '<div class="diag-chip-list">' +
          missing.map(m =>
            '<span class="diag-hdr-pill mono">' +
              esc(m.header) + ' <span class="diag-cnt">x' + m.count + '</span>' +
            '</span>'
          ).join('') +
        '</div>' +
      '</div>'
    );
  }

  if (failed.length > 0) {
    parts.push(
      '<div class="diag-section">' +
        '<div class="diag-sec-title">失败文件清单（共 ' + failed.length + ' 个，按报错数排序）</div>' +
        '<div class="table-wrap" style="max-height:280px;overflow-y:auto;border:1px solid var(--border);border-radius:var(--radius-sm);">' +
          '<table><thead><tr><th>文件与行号</th><th style="text-align:right;">错误数</th><th>首个编译错误</th></tr></thead><tbody>' +
            failed.map(f =>
              '<tr>' +
                '<td class="mono" style="font-size:11.5px;word-break:break-all;">' + esc(f.file) + (f.line ? (':' + f.line) : '') + '</td>' +
                '<td class="mono tabular" style="text-align:right;">' + f.count + '</td>' +
                '<td class="mono" style="font-size:11.5px;color:var(--error);word-break:break-word;">' + esc(f.reason) + '</td>' +
              '</tr>'
            ).join('') +
          '</tbody></table>' +
        '</div>' +
      '</div>'
    );
  }

  if (job.error) {
    parts.push(
      '<div class="probe-strip err"><div><b>任务失败原因：</b>' + esc(job.error) + '</div></div>'
    );
  }

  if (parts.length === 0) {
    parts.push('<div class="empty-inset">未检测到 Clang 文件级编译错误，可点击左下角「AI 分析根因」结合完整日志排查。</div>');
  }

  document.getElementById('diagModalBody').innerHTML = parts.join('');
  document.getElementById('diagModal').classList.add('open');
}

function closeDiagModal() {
  document.getElementById('diagModal').classList.remove('open');
}

/* --- One-Click SFTP Deploy scip-clang Modal --- */
function syncDeployBinaryHint() {
  const sel = document.getElementById('deployBinarySelect');
  const hint = document.getElementById('deployBinaryHint');
  const targetInput = document.getElementById('deployTargetPath');
  const chosen = (remoteState.localBinaries || []).find(b => b.name === sel.value);
  hint.textContent = chosen ? (chosen.sizeMb + ' MB · ' + chosen.hint) : '';
  const node = (remoteState.nodes || []).find(n => n.id === remoteState.deployNodeId);
  if (chosen && node && targetInput) {
    const baseWork = (node.workDir || '/tmp/code-mcp-scip').replace(/\/+$/, '');
    if (chosen.isBundle) {
      targetInput.value = baseWork + '/tools';
    } else {
      targetInput.value = (node.scipClangPath && node.scipClangPath.includes('/') && !node.scipClangPath.endsWith('/run-scip-clang'))
        ? node.scipClangPath
        : (baseWork + '/bin/' + chosen.name);
    }
  }
}

async function openDeployScipModal(nodeId) {
  const node = (remoteState.nodes || []).find(n => n.id === nodeId);
  if (!node) return;
  remoteState.deployNodeId = nodeId;
  document.getElementById('deployScipModalTitle').textContent = '分发 scip-clang 到 · ' + node.name + ' (' + node.host + ')';
  const errEl = document.getElementById('deployScipFormError');
  errEl.textContent = '';
  errEl.classList.add('hidden');
  const resBox = document.getElementById('deployResultBox');
  resBox.textContent = '';
  resBox.classList.add('hidden');

  const defaultDir = (node.workDir || '/tmp/code-mcp-scip').replace(/\/+$/, '') + '/tools';
  document.getElementById('deployTargetPath').value = defaultDir;

  const sel = document.getElementById('deployBinarySelect');
  sel.innerHTML = '<option value="">正在读取服务端 tools/bin/...</option>';
  document.getElementById('deployScipModal').classList.add('open');

  try {
    const data = await api('/admin/api/remote-nodes/local-binaries');
    remoteState.localBinaries = data.binaries || [];
    if (remoteState.localBinaries.length === 0) {
      sel.innerHTML = '<option value="">tools/bin/ 目录下未找到 scip-clang 安装包</option>';
      document.getElementById('deployBinaryHint').textContent = '请确认服务端 tools/bin/ 目录下包含 scip-clang 安装包。';
    } else {
      sel.innerHTML = remoteState.localBinaries
        .map(b => '<option value="' + esc(b.name) + '">' + esc(b.name + ' (' + b.sizeMb + ' MB)') + '</option>')
        .join('');
      syncDeployBinaryHint();
    }
  } catch (err) {
    errEl.textContent = '读取本地二进制列表失败：' + err.message;
    errEl.classList.remove('hidden');
  }
}

function closeDeployScipModal() {
  document.getElementById('deployScipModal').classList.remove('open');
}

async function submitDeployScip() {
  const errEl = document.getElementById('deployScipFormError');
  const resBox = document.getElementById('deployResultBox');
  const btn = document.getElementById('btnSubmitDeployScip');
  errEl.textContent = '';
  errEl.classList.add('hidden');

  const nodeId = remoteState.deployNodeId;
  const binaryName = document.getElementById('deployBinarySelect').value;
  const targetPath = document.getElementById('deployTargetPath').value.trim();
  if (!nodeId || !binaryName) {
    errEl.textContent = '请选择本地 scip-clang 安装包';
    errEl.classList.remove('hidden');
    return;
  }

  btn.disabled = true;
  btn.textContent = 'SFTP 分发解压中...';
  resBox.className = 'probe-strip info';
  resBox.textContent = '正在经 SFTP 流式上传 ' + binaryName + ' 并在远端安装校验，请稍候...';
  resBox.classList.remove('hidden');

  try {
    const res = await api('/admin/api/remote-nodes/deploy-scip-clang', {
      method: 'POST',
      body: JSON.stringify({ nodeId, binaryName, targetPath: targetPath || undefined })
    });
    if (res.executableOk) {
      resBox.className = 'probe-strip ok';
      resBox.innerHTML =
        '<div><b>分发成功且远端可执行</b>（已自动更新编译机 scipClangPath）</div>' +
        '<div class="mono" style="font-size:11px;margin-top:3px;">入口：' + esc(res.remotePath) +
        (res.installDir ? (' · 保留目录：' + esc(res.installDir)) : '') +
        (res.versionOutput ? (' · 输出：' + esc(res.versionOutput)) : '') + '</div>';
      showToast('已分发 scip-clang 到远端编译机', 'success');
      await loadRemoteNodes();
    } else {
      resBox.className = 'probe-strip warn';
      resBox.innerHTML =
        '<div><b>文件已上传，但远端执行校验未通过</b></div>' +
        '<div class="mono" style="font-size:11px;margin-top:3px;">' +
          esc(res.glibcWarning || res.versionOutput || '请检查远端架构或 GLIBC 版本') +
        '</div>';
    }
  } catch (err) {
    resBox.className = 'probe-strip err';
    resBox.textContent = '分发失败：' + err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = '开始分发';
  }
}
