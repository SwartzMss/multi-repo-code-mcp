/* ==================== VIEW 6: REMOTE BUILD NODES & ONE-CLICK SCIP L2 ==================== */
const remoteState = {
  loaded: false,
  nodes: [],
  bindings: [],
  jobs: [],
  probeResults: {}, // nodeId -> NodeProbeResult
  localBinaries: [],
  deployNodeId: null,
  diagBindingId: null,
  editingNodeId: null,
  editingBindingId: null,
  activeLogJobId: null
};

async function loadRemoteNodes() {
  if (!isAdmin()) return;
  try {
    const data = await api('/admin/api/remote-nodes');
    remoteState.loaded = true;
    remoteState.nodes = data.nodes || [];
    remoteState.bindings = data.bindings || [];
    remoteState.jobs = data.jobs || [];
    const navCnt = document.getElementById('navRemoteCount');
    if (navCnt) navCnt.textContent = fmtNum(remoteState.nodes.length);
    renderRemoteView();
  } catch (err) {
    showToast('加载远端编译机失败：' + err.message, 'error');
  }
}

function handleScipJobEvent(job, finished) {
  if (!job || !job.jobId) return;
  const idx = remoteState.jobs.findIndex(j => j.jobId === job.jobId);
  if (idx >= 0) remoteState.jobs[idx] = job;
  else remoteState.jobs.unshift(job);
  if (remoteState.jobs.length > 30) remoteState.jobs.pop();

  renderRemoteJobs();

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
    } else if (job.state === 'failed') {
      showToast(job.repoId + ' 远程 SCIP 索引失败：' + (job.error || '请查看日志'), 'error');
    }
  }
}

function renderRemoteView() {
  renderRemoteNodesList();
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
        const scipOk = probe.scipClangFound;
        probeHtml =
          '<div class="probe-strip ' + (scipOk ? 'ok' : 'warn') + '">' +
            '<div><b>SSH 连通</b> · ' + esc(probe.os || '-') + '</div>' +
            '<div class="mono" style="font-size:11px;margin-top:3px;">' +
              'Node: ' + esc(probe.nodeVersion || '未找到') +
              ' · scip-clang: ' + (scipOk ? '就绪' : '未安装（首次执行自动分发内置包）') +
              (probe.glibc ? (' · ' + esc(probe.glibc)) : '') +
              (probe.sysrootFound !== undefined ? (' · Sysroot: ' + (probe.sysrootFound ? '存在' : '缺失')) : '') +
            '</div>' +
          '</div>';
      } else {
        probeHtml = '<div class="probe-strip err"><b>连接失败：</b>' + esc(probe.error || 'SSH 无法到达') + '</div>';
      }
    }

    const bindCount = (remoteState.bindings || []).filter(b => b.nodeId === n.id).length;
    return '<div class="remote-node-card">' +
      '<div class="remote-node-head">' +
        '<div style="display:flex;align-items:center;gap:7px;min-width:0;flex-wrap:wrap;">' +
          '<span class="remote-node-name">' + esc(n.name) + '</span>' +
          '<span class="scip-chip-xs">' + esc(n.platform) + '</span>' +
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
        '<div>scip-clang：' + (n.scipClangPath ? esc(n.scipClangPath) : '<span style="color:var(--primary);">自动分发（首次执行自动安装内置 glibc 2.31 兼容包）</span>') + '</div>' +
        (n.defaultTarget ? ('<div>默认 Target：' + esc(n.defaultTarget) + '</div>') : '') +
        (n.defaultSysroot ? ('<div>默认 Sysroot：' + esc(n.defaultSysroot) + '</div>') : '') +
      '</div>' +
      probeHtml +
    '</div>';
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
            ? '还差最后一步：请先绑定「仓库 + 编译机 + compile_commands.json 路径」，保存后该行右侧即会出现「一键生成 SCIP」按钮。'
            : '请按顺序操作：第 1 步在上方「新增编译机」 → 第 2 步「绑定仓库构建任务」 → 第 3 步点击绑定行的「一键生成 SCIP」。') +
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
          '<span class="scip-chip">' + esc(b.variant) + '</span>' +
          (b.scheduleTime ? '<span class="schedule-pill">每日 ' + esc(b.scheduleTime) + ' 自动</span>' : '') +
          (b.autoGitPull ? '<span class="meta-chip">自动拉代码</span>' : '') +
          (b.remoteBuildCommand ? '<span class="meta-chip">前置构建</span>' : '') +
        '</div>' +
      '</td>' +
      '<td>' +
        '<div class="mono" style="font-size:12px;font-weight:500;">' + esc(node ? node.name : b.nodeId) + '</div>' +
        '<div class="mono" style="font-size:11px;color:var(--text-muted);">' + esc(node ? (node.username + '@' + node.host) : '节点已删除') + '</div>' +
      '</td>' +
      '<td style="max-width:340px;">' +
        '<div class="mono" style="font-size:11.5px;color:var(--text);word-break:break-all;">Root: ' + esc(b.remoteProjectRoot) + '</div>' +
        '<div class="mono" style="font-size:11px;color:var(--text-muted);word-break:break-all;">CompDB: ' + esc(b.remoteCompdbPath) + '</div>' +
      '</td>' +
      '<td class="actions-cell">' +
        '<div class="actions-group">' +
          '<button type="button" class="btn-xs primary-solid" data-remote-action="run-binding" data-id="' + esc(b.id) + '"' + (activeJob ? ' disabled' : '') + '>' +
            (activeJob ? ('执行中 ' + activeJob.percent + '%') : '一键生成 SCIP') +
          '</button>' +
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
    const hasBindings = (remoteState.bindings || []).length > 0;
    const emptyMsg = !hasNodes
      ? '暂无远程 SCIP 任务：请先在上方第 1 块新增远端编译机，再绑定仓库构建任务。'
      : (!hasBindings
          ? '暂无远程 SCIP 任务：请先在上方第 2 块点击「绑定仓库构建任务」，保存后即可点击该行的「一键生成 SCIP」。'
          : '暂无执行记录：点击上方绑定列表中的蓝色「一键生成 SCIP」按钮即可开始远程索引并在此查看实时进度。');
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">' + emptyMsg + '</td></tr>';
    return;
  }

  tbody.innerHTML = jobs.map(j => {
    const isDone = j.state === 'completed';
    const isErr = j.state === 'failed';
    const statusClass = isErr ? 'status-err' : (isDone ? 'status-done' : 'status-active');
    const fillClass = isErr ? 'err' : (isDone ? 'done' : '');
    const statusText = isErr ? '失败' : (isDone ? '已完成 · 100%' : ('执行中 · ' + (j.percent || 0) + '%'));
    const failCount = (j.failedFiles || []).length;
    const hdrCount = (j.missingHeaders || []).length;
    const hasDiag = failCount > 0 || hdrCount > 0;
    const passSummary = (j.totalCompileEntries && failCount > 0)
      ? (' · 失败 ' + failCount + '/' + j.totalCompileEntries + ' 文件')
      : (failCount > 0 ? (' · 失败 ' + failCount + ' 文件') : '');
    return '<tr>' +
      '<td>' +
        '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
          '<span class="mono" style="font-weight:600;">' + esc(j.repoId) + '</span>' +
          '<span class="meta-chip">' + esc(j.branch) + '</span>' +
          '<span class="scip-chip-xs">' + esc(j.variant) + '</span>' +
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
            (hasDiag ? ('<div style="font-size:11px;color:var(--warning);margin-top:2px;">失败 ' + failCount + ' 文件' + (hdrCount > 0 ? (' · 缺 ' + hdrCount + ' 头文件') : '') + '</div>') : ''))
          : (hasDiag ? ('<span style="font-size:11px;color:var(--error);">失败 ' + failCount + ' 文件' + (hdrCount > 0 ? (' · 缺 ' + hdrCount + ' 头文件') : '') + '</span>') : '-')) +
      '</td>' +
      '<td class="actions-cell">' +
        '<div class="actions-group">' +
          (hasDiag ? '<button type="button" class="btn-xs warn" data-remote-action="job-diag" data-id="' + esc(j.jobId) + '">失败摘要 (' + (failCount || hdrCount) + ')</button>' : '') +
          '<button type="button" class="btn-xs subtle" data-remote-action="job-logs" data-id="' + esc(j.jobId) + '">实时日志</button>' +
          (isDone ? '<button type="button" class="btn-xs accent" data-remote-action="job-graph" data-repo-id="' + esc(j.repoId) + '" data-branch="' + esc(j.branch) + '" data-variant="' + esc(j.variant) + '">查看 L2 图谱</button>' : '') +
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
  document.getElementById('rnPlatform').value = node ? node.platform : 'qnx';
  document.getElementById('rnHost').value = node ? node.host : '';
  document.getElementById('rnPort').value = node ? String(node.port || 22) : '22';
  document.getElementById('rnUsername').value = node ? node.username : '';
  document.getElementById('rnAuthType').value = node ? node.authType : 'password';
  document.getElementById('rnKeyPath').value = node ? (node.privateKeyPath || '') : '~/.ssh/id_rsa';
  document.getElementById('rnSecret').value = '';
  document.getElementById('rnPassphrase').value = '';
  document.getElementById('rnScipClangPath').value = node ? (node.scipClangPath || '') : '';
  document.getElementById('rnNodePath').value = node ? (node.nodePath || 'node') : 'node';
  document.getElementById('rnWorkDir').value = node ? (node.workDir || '/tmp/code-mcp-scip') : '/tmp/code-mcp-scip';
  document.getElementById('rnDefaultTarget').value = node ? (node.defaultTarget || '') : '';
  document.getElementById('rnDefaultSysroot').value = node ? (node.defaultSysroot || '') : '';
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
    platform: document.getElementById('rnPlatform').value.trim() || 'qnx',
    host: document.getElementById('rnHost').value.trim(),
    port: Number(document.getElementById('rnPort').value) || 22,
    username: document.getElementById('rnUsername').value.trim(),
    authType,
    privateKeyPath: isPassword ? undefined : (document.getElementById('rnKeyPath').value.trim() || undefined),
    secret: isPassword ? (document.getElementById('rnSecret').value || undefined) : undefined,
    passphrase: isPassword ? undefined : (document.getElementById('rnPassphrase').value || undefined),
    scipClangPath: document.getElementById('rnScipClangPath').value.trim(),
    nodePath: document.getElementById('rnNodePath').value.trim() || 'node',
    workDir: document.getElementById('rnWorkDir').value.trim() || '/tmp/code-mcp-scip',
    defaultTarget: document.getElementById('rnDefaultTarget').value.trim() || undefined,
    defaultSysroot: document.getElementById('rnDefaultSysroot').value.trim() || undefined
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
    ? nodes.map(n => '<option value="' + esc(n.id) + '">' + esc(n.name + ' (' + n.platform + ' · ' + n.host + ')') + '</option>').join('')
    : '<option value="">请先新增远端编译机</option>';

  document.getElementById('scipBindingModalTitle').textContent = binding ? '编辑 SCIP 远程构建任务' : '绑定仓库 SCIP 远程构建任务';
  if (binding) {
    repoSel.value = binding.repoId;
    nodeSel.value = binding.nodeId;
    document.getElementById('sbBranch').value = binding.branch;
    document.getElementById('sbVariant').value = binding.variant;
    document.getElementById('sbProjectRoot').value = binding.remoteProjectRoot;
    document.getElementById('sbCompdbPath').value = binding.remoteCompdbPath;
    document.getElementById('sbTarget').value = binding.targetTriple || '';
    document.getElementById('sbSysroot').value = binding.sysroot || '';
    document.getElementById('sbJobs').value = binding.jobs ? String(binding.jobs) : '';
    document.getElementById('sbScheduleTime').value = binding.scheduleTime || '';
    document.getElementById('sbExtraArgs').value = (binding.extraArgs || []).join(', ');
    document.getElementById('sbAutoGitPull').checked = Boolean(binding.autoGitPull);
    document.getElementById('sbBuildCmd').value = binding.remoteBuildCommand || '';
  } else {
    const firstRepo = repos[0];
    const firstNode = nodes[0];
    document.getElementById('sbBranch').value = firstRepo?.defaultBranch || 'main';
    document.getElementById('sbVariant').value = firstNode?.platform || 'qnx';
    document.getElementById('sbProjectRoot').value = '';
    document.getElementById('sbCompdbPath').value = '';
    document.getElementById('sbTarget').value = '';
    document.getElementById('sbSysroot').value = '';
    document.getElementById('sbJobs').value = '';
    document.getElementById('sbScheduleTime').value = '';
    document.getElementById('sbExtraArgs').value = '';
    document.getElementById('sbAutoGitPull').checked = false;
    document.getElementById('sbBuildCmd').value = '';
  }

  document.getElementById('scipBindingModal').classList.add('open');
}

function closeScipBindingModal() {
  document.getElementById('scipBindingModal').classList.remove('open');
}

async function submitScipBindingForm() {
  const errEl = document.getElementById('scipBindingFormError');
  errEl.textContent = '';
  errEl.classList.add('hidden');
  const jobsRaw = Number(document.getElementById('sbJobs').value);
  const extraRaw = document.getElementById('sbExtraArgs').value
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const payload = {
    id: remoteState.editingBindingId || undefined,
    repoId: document.getElementById('sbRepoId').value,
    nodeId: document.getElementById('sbNodeId').value,
    branch: document.getElementById('sbBranch').value.trim(),
    variant: document.getElementById('sbVariant').value.trim() || 'qnx',
    remoteProjectRoot: document.getElementById('sbProjectRoot').value.trim(),
    remoteCompdbPath: document.getElementById('sbCompdbPath').value.trim(),
    targetTriple: document.getElementById('sbTarget').value.trim() || undefined,
    sysroot: document.getElementById('sbSysroot').value.trim() || undefined,
    jobs: Number.isFinite(jobsRaw) && jobsRaw > 0 ? jobsRaw : undefined,
    scheduleTime: document.getElementById('sbScheduleTime').value.trim(),
    extraArgs: extraRaw.length > 0 ? extraRaw : undefined,
    autoGitPull: Boolean(document.getElementById('sbAutoGitPull').checked),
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

async function deleteRemoteNode(nodeId) {
  try {
    await api('/admin/api/remote-nodes?id=' + encodeURIComponent(nodeId), { method: 'DELETE' });
    showToast('已删除远端编译机', 'info');
    await loadRemoteNodes();
  } catch (err) {
    showToast('删除失败：' + err.message, 'error');
  }
}

async function deleteScipBinding(bindingId) {
  try {
    await api('/admin/api/scip-bindings?id=' + encodeURIComponent(bindingId), { method: 'DELETE' });
    showToast('已删除 SCIP 远程任务绑定', 'info');
    await loadRemoteNodes();
  } catch (err) {
    showToast('删除失败：' + err.message, 'error');
  }
}

async function runRemoteScipBinding(bindingId, sample) {
  try {
    await api('/admin/api/scip-jobs/run', {
      method: 'POST',
      body: JSON.stringify({ bindingId, sample: sample || undefined })
    });
    showToast(sample ? ('已启动抽样试跑（前 ' + sample + ' 个文件）') : '已触发远程 SCIP L2 索引任务，实时日志同步中', 'info');
    await loadRemoteNodes();
  } catch (err) {
    showToast('触发远程索引失败：' + err.message, 'error');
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
  remoteState.diagBindingId = job.bindingId || null;
  document.getElementById('diagModalTitle').textContent =
    '失败文件摘要 · ' + job.repoId + '@' + job.branch + ' (' + job.variant + ')';

  const openBindBtn = document.getElementById('btnDiagOpenBinding');
  if (openBindBtn) openBindBtn.classList.toggle('hidden', !job.bindingId);

  const missing = job.missingHeaders || [];
  const failed = job.failedFiles || [];
  const parts = [];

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
        '<div class="diag-sec-title">缺失头文件（优先在任务绑定 extraArgs 中补充对应 -I 目录）</div>' +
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

  if (parts.length === 0) {
    parts.push('<div class="empty-inset">未检测到 Clang 文件级编译错误。</div>');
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
