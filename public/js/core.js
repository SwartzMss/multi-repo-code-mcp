const VIEW_META = {
  overview: { title: 'Code MCP 服务台 · 总览大盘' },
  repos: { title: 'Code MCP 服务台 · 仓库与分支' },
  graph: { title: 'Code MCP 服务台 · 代码知识图谱' },
  search: { title: 'Code MCP 服务台 · 代码与符号搜索' },
  connect: { title: 'Code MCP 服务台 · MCP 接入指南' },
  settings: { title: 'Code MCP 管理台 · 调度与构建策略' },
  remote: { title: 'Code MCP 管理台 · 远端编译机' },
  credentials: { title: 'Code MCP 管理台 · Git 拉取凭据' },
  platforms: { title: 'Code MCP 管理台 · 平台管理' },
  email: { title: 'Code MCP 管理台 · 邮件通知' },
  ai: { title: 'Code MCP 管理台 · AI 助手' },
  audit: { title: 'Code MCP 管理台 · MCP 权限审计' }
};

let activeView = 'overview';
let state = {
  auth: { role: 'guest', authEnabled: true, usingDefaultPassword: false, authProviders: ['gitlab'] },
  repos: [], platforms: [], jobs: [], audit: [], summary: {}, analytics: {}, schedule: {}
};

function formatPlatformLabel(alias) {
  const clean = String(alias || '').trim();
  if (!clean) return '-';
  const hit = (state.platforms || []).find(p => (p.alias || '').toLowerCase() === clean.toLowerCase());
  if (!hit) return clean;
  return hit.name === hit.alias ? hit.name : (hit.name + ' (' + hit.alias + ')');
}
let expandedRepos = new Set();
let editingRepoId = null;
let pendingConfirmAction = null;
let scipOnlyFilter = false;
let eventSource = null;

function openConfirmDialog({ title, desc, target, okText = '确认删除', onConfirm }) {
  pendingConfirmAction = onConfirm;
  const tEl = document.getElementById('confirmTitle');
  const dEl = document.getElementById('confirmDesc');
  const tgEl = document.getElementById('confirmTarget');
  const okEl = document.getElementById('btnConfirmOk');
  if (tEl) tEl.textContent = title || '确认删除';
  if (dEl) dEl.textContent = desc || '删除后无法撤销，请确认是否继续。';
  if (tgEl) {
    tgEl.textContent = target || '';
    tgEl.classList.toggle('hidden', !target);
  }
  if (okEl) okEl.textContent = okText;
  document.getElementById('confirmModal')?.classList.add('open');
}

function closeConfirmDialog() {
  pendingConfirmAction = null;
  document.getElementById('confirmModal')?.classList.remove('open');
}

async function runPendingConfirm() {
  const fn = pendingConfirmAction;
  closeConfirmDialog();
  if (typeof fn === 'function') await fn();
}

// Branch Auto-Detect & Multi-Select Picker State inside Repo Modal
let branchForm = {
  available: [],
  defaultBranch: '',
  selected: new Set(),
  menuOpen: false,
  filter: '',
  detecting: false,
  lastDetectedUrl: '',
  debounceTimer: null
};

// Knowledge Graph Interactive State
let graphState = {
  repo: '',
  branch: '',
  source: 'auto',
  variant: '',
  mode: 'call',
  limit: 24,
  focusSymbol: '',
  data: null,
  nodes: [],
  edges: [],
  selectedNodeId: null,
  hoverNodeId: null,
  inspectorTab: 'hubs',
  symbolFilter: '',
  tx: 0,
  ty: 0,
  scale: 1,
  draggingNode: null,
  dragOffX: 0,
  dragOffY: 0,
  panning: false,
  panStartX: 0,
  panStartY: 0,
  panOrigTx: 0,
  panOrigTy: 0
};

function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function showToast(message, type = 'info') {
  const stack = document.getElementById('toastStack');
  const card = document.createElement('div');
  card.className = 'toast-card ' + type;
  card.innerHTML =
    '<span class="toast-dot"></span>' +
    '<div class="toast-msg">' + esc(message) + '</div>' +
    '<button type="button" class="toast-close" aria-label="关闭">×</button>';
  const close = () => { if (card.parentNode) card.parentNode.removeChild(card); };
  card.querySelector('.toast-close').addEventListener('click', close);
  stack.appendChild(card);
  setTimeout(close, type === 'error' ? 5000 : 3200);
}

function setFormError(msg) {
  const el = document.getElementById('repoFormError');
  if (!msg) {
    el.textContent = '';
    el.classList.add('hidden');
  } else {
    el.textContent = msg;
    el.classList.remove('hidden');
  }
}

function isAdmin() {
  return state.auth?.role === 'admin';
}

function openLoginModal() {
  document.getElementById('loginFormError').textContent = '';
  document.getElementById('loginFormError').classList.add('hidden');
  document.getElementById('loginPassword').value = '';
  document.getElementById('loginModal').classList.add('open');
  setTimeout(() => {
    const u = document.getElementById('loginUsername');
    if (u && !u.value.trim()) u.focus();
    else document.getElementById('loginPassword').focus();
  }, 40);
}

function closeLoginModal() {
  document.getElementById('loginModal').classList.remove('open');
}

async function submitLogin() {
  const errEl = document.getElementById('loginFormError');
  const username = document.getElementById('loginUsername').value.trim();
  const password = document.getElementById('loginPassword').value;
  if (!username || !password) {
    errEl.textContent = '请输入管理员账号与密码';
    errEl.classList.remove('hidden');
    return;
  }
  const btn = document.getElementById('btnSubmitLogin');
  btn.disabled = true;
  btn.textContent = '登录中...';
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    const data = await res.json();
    if (!res.ok) {
      errEl.textContent = data.error || '登录失败';
      errEl.classList.remove('hidden');
      return;
    }
    closeLoginModal();
    showToast('已登录管理员账号：' + (data.username || username), 'success');
    connectSse();
    await loadOverview();
    if (typeof loadRemoteNodes === 'function') loadRemoteNodes();
    if (typeof loadGitCredentials === 'function') loadGitCredentials();
  } catch (err) {
    errEl.textContent = err.message || '网络异常，请重试';
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = '登录管理台';
  }
}

async function performLogout() {
  try {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    if (activeView === 'audit' || activeView === 'remote' || activeView === 'settings' || activeView === 'credentials' || activeView === 'platforms' || activeView === 'email' || activeView === 'ai') switchView('overview');
    connectSse();
    await loadOverview();
    showToast('已退出管理模式，当前为游客只读视角', 'info');
  } catch (err) {
    showToast('退出失败：' + err.message, 'error');
  }
}

function renderRoleChrome() {
  const admin = isAdmin();
  const auth = state.auth || {};
  document.getElementById('adminNavSection').classList.toggle('hidden', !admin);
  document.getElementById('guestTopActions').classList.toggle('hidden', admin);
  document.getElementById('adminTopActions').classList.toggle('hidden', !admin);

  const badge = document.getElementById('roleBadge');
  badge.classList.toggle('admin', admin);
  badge.textContent = admin ? ('管理员 · ' + (auth.username || 'admin')) : '游客只读';

  document.getElementById('btnTopLogin').classList.toggle('hidden', admin || auth.authEnabled === false);
  document.getElementById('btnTopLogout').classList.toggle('hidden', !admin || auth.authEnabled === false);

  const goBtn = document.getElementById('btnGoReposFromOverview');
  if (goBtn) goBtn.textContent = admin ? '管理仓库' : '浏览仓库';

  if (!admin && (activeView === 'audit' || activeView === 'remote' || activeView === 'settings' || activeView === 'credentials' || activeView === 'platforms' || activeView === 'email' || activeView === 'ai')) {
    switchView('overview');
  }
}

async function api(urlPath, options = {}) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
  const res = await fetch(urlPath, Object.assign({ credentials: 'same-origin' }, options, { headers }));
  const data = await res.json();
  if (!res.ok) {
    if (res.status === 401 && data.code === 'ADMIN_AUTH_REQUIRED') {
      openLoginModal();
    }
    throw new Error(data.error || '请求失败');
  }
  return data;
}

function switchView(viewName) {
  if (!VIEW_META[viewName]) return;
  if ((viewName === 'audit' || viewName === 'remote' || viewName === 'settings' || viewName === 'credentials' || viewName === 'platforms' || viewName === 'email' || viewName === 'ai') && !isAdmin()) {
    openLoginModal();
    showToast('请先登录管理员账号后访问管理模块', 'info');
    return;
  }
  activeView = viewName;
  document.querySelectorAll('.nav-item[data-view]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  Object.keys(VIEW_META).forEach(k => {
    const el = document.getElementById('view-' + k);
    if (el) el.classList.toggle('hidden', k !== viewName);
  });
  document.getElementById('viewTitle').textContent = VIEW_META[viewName].title;

  if (viewName === 'connect') {
    renderConnectGuide();
  } else if (viewName === 'search') {
    if (typeof syncPortalSearchFilters === 'function') syncPortalSearchFilters();
  } else if (viewName === 'remote') {
    if (typeof loadRemoteNodes === 'function') loadRemoteNodes();
  } else if (viewName === 'settings') {
    if (typeof loadSystemSettings === 'function') loadSystemSettings();
  } else if (viewName === 'credentials') {
    if (typeof loadGitCredentials === 'function') loadGitCredentials();
  } else if (viewName === 'platforms') {
    if (typeof loadPlatforms === 'function') loadPlatforms();
  } else if (viewName === 'email') {
    if (typeof loadEmailSettings === 'function') loadEmailSettings();
  } else if (viewName === 'ai') {
    if (typeof loadAiSettings === 'function') loadAiSettings();
  } else if (viewName === 'graph') {
    syncGraphSelectors();
    if (graphState.repo && (!graphState.data || graphState.data.repo !== graphState.repo || graphState.data.branch !== graphState.branch)) {
      loadGraphData();
    }
  }
}

function openGraphFor(repoId, branchName) {
  graphState.repo = repoId;
  graphState.branch = branchName || '';
  graphState.source = 'auto';
  graphState.variant = '';
  graphState.focusSymbol = '';
  graphState.selectedNodeId = null;
  document.getElementById('graphSymbolInput').value = '';
  switchView('graph');
  syncGraphSelectors();
  loadGraphData();
}

async function loadOverview() {
  try {
    state = await api('/admin/api/overview');
    renderAll();
  } catch (err) {
    const tbody = document.getElementById('reposTbody');
    if (tbody) {
      tbody.innerHTML = '<tr><td colspan="4" class="empty-cell" style="color:var(--error);">' + esc(err.message) + '</td></tr>';
    }
  }
}

function connectSse() {
  if (eventSource) eventSource.close();
  eventSource = new EventSource('/admin/api/events');
  eventSource.onopen = () => {
    document.getElementById('ssePill').classList.remove('offline');
    document.getElementById('sseText').textContent = '实时同步已连接';
  };
  eventSource.onerror = () => {
    document.getElementById('ssePill').classList.add('offline');
    document.getElementById('sseText').textContent = '重连中...';
  };
  eventSource.addEventListener('progress', (ev) => {
    const job = JSON.parse(ev.data);
    const repo = (state.repos || []).find(r => r.id === job.repoId);
    if (repo) repo.latestJob = job;
    renderRepos();
  });
  eventSource.addEventListener('job_finished', (ev) => {
    try {
      const job = JSON.parse(ev.data);
      if (job.state === 'failed') {
        showToast(job.repoId + ' 刷新失败：' + (job.error || '请查看日志'), 'error');
      } else if (job.noChanges) {
        showToast(job.repoId + '：代码无变更，已是最新', 'info');
      } else {
        showToast(job.repoId + '：知识与调用关系已更新', 'success');
      }
    } catch {}
    loadOverview();
  });
  eventSource.addEventListener('repos_changed', () => loadOverview());
  eventSource.addEventListener('scip_job_progress', (ev) => {
    try { if (typeof handleScipJobEvent === 'function') handleScipJobEvent(JSON.parse(ev.data), false); } catch {}
  });
  eventSource.addEventListener('scip_job_finished', (ev) => {
    try { if (typeof handleScipJobEvent === 'function') handleScipJobEvent(JSON.parse(ev.data), true); } catch {}
  });
}

function classifyRepoStatus(r) {
  const st = r.latestJob?.state;
  if (st === 'queued' || st === 'syncing_git' || st === 'indexing_branches') return 'active';
  if (st === 'failed') return 'failed';
  if (st === 'completed' || (r.indexedBranches && r.indexedBranches.length > 0)) return 'completed';
  return 'idle';
}

function renderAll() {
  const s = state.summary || {};
  const activeCount = s.activeJobs ?? 0;
  document.getElementById('kpiRepos').textContent = fmtNum(s.totalRepos ?? 0);
  document.getElementById('kpiBranches').textContent = fmtNum(s.totalIndexedBranches ?? 0);
  document.getElementById('kpiActive').textContent = fmtNum(activeCount);
  document.getElementById('kpiActiveHint').classList.toggle('hidden', activeCount === 0);
  document.getElementById('kpiSymbols').textContent = fmtNum(s.totalSymbols ?? 0);
  document.getElementById('kpiEdges').textContent = fmtNum(s.totalCallEdges ?? 0);
  document.getElementById('kpiScip').textContent = fmtNum(s.scipIndexedRepos ?? 0);

  document.getElementById('navRepoCount').textContent = fmtNum(s.totalRepos ?? 0);
  document.getElementById('navAuditCount').textContent = fmtNum((state.audit || []).length);
  const pfCnt = document.getElementById('navPlatformsCount');
  if (pfCnt) pfCnt.textContent = fmtNum((state.platforms || []).length);
  if (typeof renderPlatformsTable === 'function') renderPlatformsTable(state.platforms || []);

  renderRoleChrome();
  renderOverviewCharts();
  renderRepos();
  renderAudit();
  renderConnectGuide();
  if (typeof syncPortalSearchFilters === 'function') syncPortalSearchFilters();
  syncGraphSelectors();
  if (isAdmin() && typeof remoteState !== 'undefined' && !remoteState.loaded && typeof loadRemoteNodes === 'function') {
    loadRemoteNodes();
  }
  if (isAdmin() && typeof credentialsState !== 'undefined' && !credentialsState.loaded && typeof loadGitCredentials === 'function') {
    loadGitCredentials();
  }
  if (isAdmin() && activeView === 'settings' && typeof loadSystemSettings === 'function') {
    loadSystemSettings();
  }
}
