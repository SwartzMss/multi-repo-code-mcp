/**
 * Self-contained Admin Web Console (zero external CDN dependencies — works in air-gapped intranets).
 * Served at GET /admin.
 */
export function renderAdminUiHtml(requiresAdminToken: boolean): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Code MCP 管理台 · 多仓库知识与分支中心</title>
  <style>
    :root {
      --bg: #0f172a;
      --panel: #1e293b;
      --panel-2: #162033;
      --border: #334155;
      --text: #e2e8f0;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --accent-2: #0284c7;
      --green: #22c55e;
      --amber: #f59e0b;
      --red: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      background: var(--bg);
      color: var(--text);
      font-size: 14px;
      line-height: 1.5;
    }
    .wrap { max-width: 1380px; margin: 0 auto; padding: 20px 24px 48px; }
    header {
      display: flex; align-items: center; justify-content: space-between;
      gap: 16px; flex-wrap: wrap; margin-bottom: 20px;
      border-bottom: 1px solid var(--border); padding-bottom: 14px;
    }
    h1 { margin: 0; font-size: 20px; font-weight: 600; display: flex; align-items: center; gap: 10px; }
    .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--green); display: inline-block; }
    .dot.offline { background: var(--amber); }
    .muted { color: var(--muted); }
    .row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
    .kpis {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 12px; margin-bottom: 18px;
    }
    .kpi {
      background: var(--panel); border: 1px solid var(--border); border-radius: 10px;
      padding: 14px 16px;
    }
    .kpi-label { font-size: 12px; color: var(--muted); }
    .kpi-val { font-size: 24px; font-weight: 700; margin-top: 4px; }
    .card {
      background: var(--panel); border: 1px solid var(--border); border-radius: 10px;
      padding: 16px; margin-bottom: 16px;
    }
    .toolbar {
      display: flex; justify-content: space-between; align-items: center;
      gap: 12px; flex-wrap: wrap; margin-bottom: 14px;
    }
    input, select, textarea {
      background: #0b1220; color: var(--text); border: 1px solid var(--border);
      border-radius: 6px; padding: 7px 10px; font-size: 13px;
    }
    input:focus, select:focus, textarea:focus { outline: 1px solid var(--accent); border-color: var(--accent); }
    button {
      background: #273549; color: var(--text); border: 1px solid var(--border);
      border-radius: 6px; padding: 7px 12px; font-size: 13px; cursor: pointer;
    }
    button:hover { background: #334155; }
    button.primary { background: var(--accent-2); border-color: var(--accent-2); color: #fff; font-weight: 500; }
    button.primary:hover { background: #0369a1; }
    button.danger { border-color: #7f1d1d; color: #fca5a5; }
    button.danger:hover { background: #7f1d1d; color: #fff; }
    button.sm { padding: 4px 8px; font-size: 12px; }
    table { width: 100%; border-collapse: collapse; }
    th, td { text-align: left; padding: 10px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { font-size: 12px; color: var(--muted); font-weight: 600; background: var(--panel-2); }
    tr.repo-row:hover { background: rgba(56, 189, 248, 0.05); }
    .badge {
      display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px;
      font-weight: 600; border: 1px solid var(--border); background: #0b1220;
    }
    .badge.ready, .badge.completed { color: #86efac; border-color: #166534; background: rgba(34,197,94,.12); }
    .badge.syncing_git, .badge.indexing_branches, .badge.queued { color: #7dd3fc; border-color: #0369a1; background: rgba(56,189,248,.14); }
    .badge.failed { color: #fca5a5; border-color: #991b1b; background: rgba(239,68,68,.15); }
    .badge.idle { color: var(--muted); }
    .tag {
      display: inline-block; font-size: 11px; padding: 1px 6px; border-radius: 4px;
      background: #0b1220; border: 1px solid var(--border); color: #cbd5e1; margin: 2px 4px 2px 0;
    }
    .progress-wrap { width: 190px; }
    .progress-bar {
      height: 7px; background: #0b1220; border-radius: 999px; overflow: hidden;
      border: 1px solid var(--border); margin: 4px 0;
    }
    .progress-fill { height: 100%; background: var(--accent); transition: width 0.25s ease; }
    .progress-fill.done { background: var(--green); }
    .progress-fill.err { background: var(--red); }
    .step-text { font-size: 11px; color: var(--muted); max-width: 240px; word-break: break-word; }
    .branch-subtable { background: #0b1220; border-radius: 8px; padding: 10px 12px; margin-top: 6px; border: 1px solid var(--border); }
    .branch-subtable table th { background: transparent; padding: 5px 8px; }
    .branch-subtable table td { padding: 5px 8px; font-size: 12px; border-bottom: 1px solid #1e293b; }
    .tabs { display: flex; gap: 6px; margin-bottom: 12px; }
    .tab.active { background: var(--accent-2); border-color: var(--accent-2); color: #fff; }
    .logs-box {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px; background: #0b1220; border: 1px solid var(--border);
      border-radius: 6px; padding: 10px; max-height: 260px; overflow: auto; white-space: pre-wrap;
    }
    .modal-backdrop {
      position: fixed; inset: 0; background: rgba(2, 6, 23, 0.72);
      display: none; align-items: center; justify-content: center; z-index: 50;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      width: 560px; max-width: 94vw; background: var(--panel); border: 1px solid var(--border);
      border-radius: 12px; padding: 20px; max-height: 90vh; overflow: auto;
    }
    .form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 12px; }
    .form-grid .full { grid-column: 1 / -1; }
    label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 4px; }
    .form-grid input, .form-grid select, .form-grid textarea { width: 100%; }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .hidden { display: none !important; }
  </style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1><span id="sseDot" class="dot"></span> Multi-Repo Code MCP 管理台</h1>
      <div class="muted" style="font-size:12px;">手动录入仓库 · 多分支代码知识与调用关系定时刷新 · 实时进展监控</div>
    </div>
    <div class="row">
      <div id="authBox" class="${requiresAdminToken ? "" : "hidden"} row">
        <input id="adminTokenInput" type="password" placeholder="输入 ADMIN_TOKEN" style="width:190px;" />
        <button class="primary" onclick="saveToken()">连接</button>
      </div>
      <div class="row" style="background:var(--panel);border:1px solid var(--border);padding:5px 10px;border-radius:8px;">
        <span class="muted" style="font-size:12px;">定时刷新(分钟):</span>
        <input id="scheduleMinutes" type="number" min="0" max="1440" value="0" style="width:72px;" />
        <button class="sm" onclick="saveSchedule()">应用</button>
      </div>
    </div>
  </header>

  <div class="kpis">
    <div class="kpi"><div class="kpi-label">已录入仓库</div><div class="kpi-val" id="kpiRepos">-</div></div>
    <div class="kpi"><div class="kpi-label">已索引分支总数</div><div class="kpi-val" id="kpiBranches">-</div></div>
    <div class="kpi"><div class="kpi-label">正在刷新任务</div><div class="kpi-val" id="kpiActive">-</div></div>
    <div class="kpi"><div class="kpi-label">已解析符号总数</div><div class="kpi-val" id="kpiSymbols">-</div></div>
    <div class="kpi"><div class="kpi-label">调用关系边总数</div><div class="kpi-val" id="kpiEdges">-</div></div>
    <div class="kpi"><div class="kpi-label">SCIP L2 精准库</div><div class="kpi-val" id="kpiScip">-</div></div>
  </div>

  <div class="card">
    <div class="toolbar">
      <div class="row">
        <input id="filterInput" placeholder="搜索仓库 ID / 语言 / 描述..." oninput="renderRepos()" style="width:260px;" />
        <span class="muted" id="nextRunLabel" style="font-size:12px;"></span>
      </div>
      <div class="row">
        <button class="primary" onclick="openRepoModal()">+ 手动录入仓库</button>
        <button onclick="triggerRefreshAll(false)">全量增量刷新</button>
        <button onclick="triggerRefreshAll(true)">全量强制重刷</button>
        <button onclick="loadOverview()">刷新视图</button>
      </div>
    </div>

    <table>
      <thead>
        <tr>
          <th style="width:24%;">仓库 / 元信息</th>
          <th style="width:22%;">分支信息</th>
          <th style="width:24%;">知识与调用关系刷新进展</th>
          <th style="width:14%;">索引规模</th>
          <th style="width:16%;">操作</th>
        </tr>
      </thead>
      <tbody id="reposTbody">
        <tr><td colspan="5" class="muted">加载中...</td></tr>
      </tbody>
    </table>
  </div>

  <div class="card">
    <div class="tabs">
      <button class="tab active" id="tabJobsBtn" onclick="switchTab('jobs')">最近刷新任务与进展日志</button>
      <button class="tab" id="tabAuditBtn" onclick="switchTab('audit')">最近 MCP 权限审计日志</button>
    </div>
    <div id="tabJobs">
      <table>
        <thead>
          <tr><th>任务 ID</th><th>仓库</th><th>触发方式</th><th>状态 / 进度</th><th>分支进度</th><th>时间</th><th>详情日志</th></tr>
        </thead>
        <tbody id="jobsTbody"><tr><td colspan="7" class="muted">暂无刷新记录</td></tr></tbody>
      </table>
    </div>
    <div id="tabAudit" class="hidden">
      <table>
        <thead>
          <tr><th>时间</th><th>用户</th><th>工具</th><th>仓库</th><th>结果</th><th>耗时</th></tr>
        </thead>
        <tbody id="auditTbody"><tr><td colspan="6" class="muted">暂无审计记录</td></tr></tbody>
      </table>
    </div>
  </div>
</div>

<!-- Add / Edit Repo Modal -->
<div class="modal-backdrop" id="repoModal">
  <div class="modal">
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <h2 id="modalTitle" style="margin:0;font-size:16px;">手动录入仓库</h2>
      <button class="sm" onclick="closeRepoModal()">关闭</button>
    </div>
    <div class="form-grid">
      <div class="full">
        <label>仓库唯一 ID (与 Wiki 层对齐，如 trade/order-service) *</label>
        <input id="fId" placeholder="trade/order-service" />
      </div>
      <div>
        <label>代码托管平台</label>
        <select id="fProvider">
          <option value="gitlab">gitlab</option>
          <option value="github">github</option>
          <option value="local">local (本机目录)</option>
        </select>
      </div>
      <div>
        <label>可见性</label>
        <select id="fVisibility">
          <option value="private">private</option>
          <option value="internal">internal</option>
          <option value="public">public</option>
        </select>
      </div>
      <div class="full">
        <label>Git Remote URL (HTTPS/SSH) 或 Local Path</label>
        <input id="fRemoteUrl" placeholder="https://gitlab.example.com/trade/order-service.git" />
      </div>
      <div class="full">
        <label>本地路径覆盖 (仅 local 模式或自定义路径时填写，留空自动管理)</label>
        <input id="fLocalPath" placeholder="可选，例如 /data/repos/trade/order-service" />
      </div>
      <div>
        <label>默认分支</label>
        <input id="fDefaultBranch" value="main" />
      </div>
      <div>
        <label>追踪分支 (逗号分隔，支持通配符如 release/*)</label>
        <input id="fTrackedBranches" placeholder="main, develop, release/*" />
      </div>
      <div>
        <label>主要语言 (逗号分隔)</label>
        <input id="fLanguages" placeholder="java, cpp, proto" />
      </div>
      <div>
        <label>Wiki 链接 (可选)</label>
        <input id="fWikiUrl" placeholder="https://wiki.example.com/..." />
      </div>
      <div class="full">
        <label>仓库说明</label>
        <input id="fDescription" placeholder="订单核心微服务" />
      </div>
      <div class="full row">
        <label style="display:flex;align-items:center;gap:6px;margin:0;color:var(--text);">
          <input type="checkbox" id="fEnabled" checked style="width:auto;" /> 启用定时刷新
        </label>
        <label id="refreshNowWrap" style="display:flex;align-items:center;gap:6px;margin:0;color:var(--text);">
          <input type="checkbox" id="fRefreshNow" checked style="width:auto;" /> 保存后立即触发刷新
        </label>
      </div>
    </div>
    <div class="row" style="justify-content:flex-end;margin-top:16px;">
      <button onclick="closeRepoModal()">取消</button>
      <button class="primary" onclick="submitRepoForm()">保存并热生效</button>
    </div>
  </div>
</div>

<!-- Job Log Modal -->
<div class="modal-backdrop" id="logModal">
  <div class="modal">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
      <h2 id="logModalTitle" style="margin:0;font-size:15px;">刷新日志</h2>
      <button class="sm" onclick="document.getElementById('logModal').classList.remove('open')">关闭</button>
    </div>
    <div id="logModalBody" class="logs-box"></div>
  </div>
</div>

<script>
let state = { repos: [], jobs: [], audit: [], summary: {}, schedule: {} };
let expandedRepos = new Set();
let editingRepoId = null;
let eventSource = null;

function getToken() {
  return sessionStorage.getItem('code_mcp_admin_token') || '';
}

function saveToken() {
  const val = document.getElementById('adminTokenInput').value.trim();
  sessionStorage.setItem('code_mcp_admin_token', val);
  loadOverview();
  connectSse();
}

async function api(path, options = {}) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
  const tok = getToken();
  if (tok) headers['X-Admin-Token'] = tok;
  const res = await fetch(path, Object.assign({}, options, { headers }));
  if (res.status === 401) {
    document.getElementById('authBox').classList.remove('hidden');
    throw new Error('需要有效的 ADMIN_TOKEN 才能访问管理接口');
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function safeHttpUrl(raw) {
  if (!raw) return '';
  const trimmed = String(raw).trim();
  const lower = trimmed.toLowerCase();
  return (lower.startsWith('http://') || lower.startsWith('https://')) ? trimmed : '';
}

async function loadOverview() {
  try {
    state = await api('/admin/api/overview');
    renderAll();
  } catch (err) {
    document.getElementById('reposTbody').innerHTML =
      '<tr><td colspan="5" style="color:#fca5a5;">' + esc(err.message) + '</td></tr>';
  }
}

function connectSse() {
  if (eventSource) eventSource.close();
  const tok = getToken();
  const url = '/admin/api/events' + (tok ? ('?token=' + encodeURIComponent(tok)) : '');
  eventSource = new EventSource(url);
  eventSource.onopen = () => document.getElementById('sseDot').classList.remove('offline');
  eventSource.onerror = () => document.getElementById('sseDot').classList.add('offline');
  eventSource.addEventListener('progress', (ev) => {
    const job = JSON.parse(ev.data);
    const repo = state.repos.find(r => r.id === job.repoId);
    if (repo) repo.latestJob = job;
    const idx = state.jobs.findIndex(j => j.jobId === job.jobId);
    if (idx >= 0) state.jobs[idx] = job; else state.jobs.unshift(job);
    renderRepos();
    renderJobs();
  });
  eventSource.addEventListener('job_finished', () => loadOverview());
  eventSource.addEventListener('repos_changed', () => loadOverview());
}

function renderAll() {
  const s = state.summary || {};
  document.getElementById('kpiRepos').textContent = s.totalRepos ?? 0;
  document.getElementById('kpiBranches').textContent = s.totalIndexedBranches ?? 0;
  document.getElementById('kpiActive').textContent = s.activeJobs ?? 0;
  document.getElementById('kpiSymbols').textContent = s.totalSymbols ?? 0;
  document.getElementById('kpiEdges').textContent = s.totalCallEdges ?? 0;
  document.getElementById('kpiScip').textContent = s.scipIndexedRepos ?? 0;

  document.getElementById('scheduleMinutes').value = state.schedule?.intervalMinutes ?? 0;
  document.getElementById('nextRunLabel').textContent = state.schedule?.nextRunAt
    ? ('下次定时刷新: ' + new Date(state.schedule.nextRunAt).toLocaleString())
    : '定时刷新已关闭 (可右上角开启)';

  renderRepos();
  renderJobs();
  renderAudit();
}

function renderRepos() {
  const q = (document.getElementById('filterInput').value || '').trim().toLowerCase();
  const list = (state.repos || []).filter(r =>
    !q ||
    r.id.toLowerCase().includes(q) ||
    (r.description || '').toLowerCase().includes(q) ||
    (r.languages || []).some(l => l.toLowerCase().includes(q))
  );

  const tbody = document.getElementById('reposTbody');
  if (list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="muted">暂无仓库，点击右上角「+ 手动录入仓库」开始配置</td></tr>';
    return;
  }

  tbody.innerHTML = list.map(r => {
    const job = r.latestJob;
    const jobState = job ? job.state : (r.synced ? 'idle' : 'idle');
    const pct = job ? job.percent : (r.indexedBranches.length > 0 ? 100 : 0);
    const fillClass = jobState === 'failed' ? 'err' : (pct === 100 ? 'done' : '');
    const stepText = job ? job.currentStep : (r.synced ? '尚未执行知识刷新' : '未同步到本地');
    const isExpanded = expandedRepos.has(r.id);

    const totalSyms = r.indexedBranches.reduce((a, b) => a + (b.symbolCount || 0), 0);
    const totalEdges = r.indexedBranches.reduce((a, b) => a + (b.callEdgeCount || 0), 0);

    const branchRows = (r.branches || []).map(b => {
      const idx = r.indexedBranches.find(x => x.branch === b.name);
      return '<tr>' +
        '<td><strong>' + esc(b.name) + '</strong>' + (b.isDefault ? ' <span class="tag">default</span>' : '') + (b.isTracked ? ' <span class="tag">tracked</span>' : '') + '</td>' +
        '<td><code>' + esc(b.sha) + '</code></td>' +
        '<td>' + (idx ? (idx.fileCount + ' 文件 / ' + idx.symbolCount + ' 符号 / ' + idx.callEdgeCount + ' 调用边') : '<span class="muted">未索引</span>') + '</td>' +
        '<td>' + (idx ? new Date(idx.indexedAt).toLocaleString() : '-') + '</td>' +
        '</tr>';
    }).join('');

    const wikiHref = safeHttpUrl(r.wikiUrl);
    return '<tr class="repo-row">' +
      '<td>' +
        '<div style="font-weight:600;">' + esc(r.id) + (r.enabled === false ? ' <span class="badge failed">已停用</span>' : '') + '</div>' +
        '<div style="margin-top:4px;">' +
          '<span class="tag">' + esc(r.provider) + '</span>' +
          '<span class="tag">' + esc(r.visibility || 'private') + '</span>' +
          (r.hasScipIndex ? '<span class="tag" style="color:#86efac;">SCIP L2</span>' : '') +
          (r.languages || []).map(l => '<span class="tag">' + esc(l) + '</span>').join('') +
        '</div>' +
        (r.description ? '<div class="muted" style="font-size:12px;margin-top:4px;">' + esc(r.description) + '</div>' : '') +
        (wikiHref ? '<div style="font-size:12px;margin-top:2px;"><a href="' + esc(wikiHref) + '" target="_blank" rel="noopener noreferrer">Wiki 文档 ↗</a></div>' : '') +
      '</td>' +
      '<td>' +
        '<div><strong>' + r.branchCount + ' 个分支</strong> <span class="muted">(已索引 ' + r.indexedBranches.length + ')</span></div>' +
        '<div style="margin-top:4px;">' +
          (r.trackedBranches || []).slice(0, 4).map(b => '<span class="tag">' + esc(b) + '</span>').join('') +
        '</div>' +
        '<div style="margin-top:4px;"><button class="sm" data-action="toggle" data-repo-id="' + esc(r.id) + '">' + (isExpanded ? '收起分支明细 ▲' : '查看各分支详情 ▼') + '</button></div>' +
      '</td>' +
      '<td>' +
        '<div class="progress-wrap">' +
          '<span class="badge ' + esc(jobState) + '">' + esc(jobState) + ' · ' + pct + '%</span>' +
          '<div class="progress-bar"><div class="progress-fill ' + fillClass + '" style="width:' + pct + '%"></div></div>' +
          '<div class="step-text">' + esc(stepText) + '</div>' +
        '</div>' +
      '</td>' +
      '<td>' +
        '<div>符号: <strong>' + totalSyms + '</strong></div>' +
        '<div>调用边: <strong>' + totalEdges + '</strong></div>' +
        '<div class="muted" style="font-size:11px;">HEAD: <code>' + esc(r.headSha) + '</code></div>' +
      '</td>' +
      '<td>' +
        '<div class="row" style="gap:6px;">' +
          '<button class="sm primary" data-action="refresh" data-repo-id="' + esc(r.id) + '">刷新</button>' +
          '<button class="sm" data-action="force-refresh" data-repo-id="' + esc(r.id) + '">强刷</button>' +
          '<button class="sm" data-action="edit" data-repo-id="' + esc(r.id) + '">编辑</button>' +
          '<button class="sm danger" data-action="delete" data-repo-id="' + esc(r.id) + '">删除</button>' +
        '</div>' +
      '</td>' +
    '</tr>' +
    (isExpanded ? ('<tr><td colspan="5" style="padding-top:0;"><div class="branch-subtable">' +
      '<table><thead><tr><th>分支</th><th>Commit SHA</th><th>知识与调用关系规模</th><th>最近刷新时间</th></tr></thead>' +
      '<tbody>' + (branchRows || '<tr><td colspan="4" class="muted">暂无分支信息，请先点击「刷新」同步仓库</td></tr>') + '</tbody></table>' +
    '</div></td></tr>') : '');
  }).join('');
}

function renderJobs() {
  const tbody = document.getElementById('jobsTbody');
  if (!state.jobs || state.jobs.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="muted">暂无刷新记录</td></tr>';
    return;
  }
  tbody.innerHTML = state.jobs.slice(0, 20).map((j, idx) =>
    '<tr>' +
      '<td><code>' + esc(j.jobId) + '</code></td>' +
      '<td>' + esc(j.repoId) + '</td>' +
      '<td><span class="tag">' + esc(j.trigger) + (j.force ? ':force' : '') + '</span></td>' +
      '<td><span class="badge ' + esc(j.state) + '">' + esc(j.state) + ' ' + j.percent + '%</span></td>' +
      '<td>' + j.completedBranches + '/' + j.totalBranches + (j.currentBranch ? (' (' + esc(j.currentBranch) + ')') : '') + '</td>' +
      '<td class="muted" style="font-size:12px;">' + new Date(j.startedAt).toLocaleTimeString() + '</td>' +
      '<td><button class="sm" onclick="showJobLogs(' + idx + ')">查看日志 (' + (j.logs?.length || 0) + ')</button></td>' +
    '</tr>'
  ).join('');
}

function renderAudit() {
  const tbody = document.getElementById('auditTbody');
  if (!state.audit || state.audit.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="muted">暂无审计记录</td></tr>';
    return;
  }
  tbody.innerHTML = state.audit.slice(0, 30).map(a =>
    '<tr>' +
      '<td class="muted" style="font-size:12px;">' + new Date(a.ts).toLocaleTimeString() + '</td>' +
      '<td>' + esc(a.userId) + '</td>' +
      '<td><code>' + esc(a.tool) + '</code></td>' +
      '<td>' + esc((a.repos || []).join(', ')) + '</td>' +
      '<td><span class="badge ' + (a.allowed ? 'ready' : 'failed') + '">' + (a.allowed ? '允许' : '拒绝') + '</span></td>' +
      '<td>' + a.durationMs + ' ms</td>' +
    '</tr>'
  ).join('');
}

function toggleExpand(repoId) {
  if (expandedRepos.has(repoId)) expandedRepos.delete(repoId);
  else expandedRepos.add(repoId);
  renderRepos();
}

function switchTab(name) {
  document.getElementById('tabJobs').classList.toggle('hidden', name !== 'jobs');
  document.getElementById('tabAudit').classList.toggle('hidden', name !== 'audit');
  document.getElementById('tabJobsBtn').classList.toggle('active', name === 'jobs');
  document.getElementById('tabAuditBtn').classList.toggle('active', name === 'audit');
}

function showJobLogs(idx) {
  const job = state.jobs[idx];
  if (!job) return;
  document.getElementById('logModalTitle').textContent = '任务 ' + job.jobId + ' · ' + job.repoId;
  document.getElementById('logModalBody').textContent = (job.logs || []).join('\\n') || '(无日志)';
  document.getElementById('logModal').classList.add('open');
}

function openRepoModal(repoId = null) {
  editingRepoId = repoId;
  const repo = repoId ? state.repos.find(r => r.id === repoId) : null;
  document.getElementById('modalTitle').textContent = repo ? ('编辑仓库 · ' + repo.id) : '手动录入仓库';
  document.getElementById('fId').value = repo ? repo.id : '';
  document.getElementById('fId').disabled = Boolean(repo);
  document.getElementById('fProvider').value = repo ? repo.provider : 'gitlab';
  document.getElementById('fVisibility').value = repo ? (repo.visibility || 'private') : 'private';
  document.getElementById('fRemoteUrl').value = repo ? (repo.remoteUrl || '') : '';
  document.getElementById('fLocalPath').value = repo ? (repo.localPath || '') : '';
  document.getElementById('fDefaultBranch').value = repo ? (repo.defaultBranch || 'main') : 'main';
  document.getElementById('fTrackedBranches').value = repo ? (repo.trackedBranches || []).join(', ') : 'main';
  document.getElementById('fLanguages').value = repo ? (repo.languages || []).join(', ') : 'java';
  document.getElementById('fWikiUrl').value = repo ? (repo.wikiUrl || '') : '';
  document.getElementById('fDescription').value = repo ? (repo.description || '') : '';
  document.getElementById('fEnabled').checked = repo ? repo.enabled !== false : true;
  document.getElementById('refreshNowWrap').classList.toggle('hidden', Boolean(repo));
  document.getElementById('repoModal').classList.add('open');
}

function closeRepoModal() {
  document.getElementById('repoModal').classList.remove('open');
}

async function submitRepoForm() {
  const id = document.getElementById('fId').value.trim();
  if (!id) return alert('请填写仓库 ID');
  const payload = {
    id,
    provider: document.getElementById('fProvider').value,
    visibility: document.getElementById('fVisibility').value,
    remoteUrl: document.getElementById('fRemoteUrl').value.trim() || undefined,
    localPath: document.getElementById('fLocalPath').value.trim() || undefined,
    defaultBranch: document.getElementById('fDefaultBranch').value.trim() || 'main',
    trackedBranches: document.getElementById('fTrackedBranches').value.split(',').map(s => s.trim()).filter(Boolean),
    languages: document.getElementById('fLanguages').value.split(',').map(s => s.trim()).filter(Boolean),
    wikiUrl: document.getElementById('fWikiUrl').value.trim() || undefined,
    description: document.getElementById('fDescription').value.trim() || undefined,
    enabled: document.getElementById('fEnabled').checked,
    refreshNow: !editingRepoId && document.getElementById('fRefreshNow').checked,
  };

  try {
    await api('/admin/api/repos', {
      method: editingRepoId ? 'PUT' : 'POST',
      body: JSON.stringify(payload),
    });
    closeRepoModal();
    await loadOverview();
  } catch (err) {
    alert(err.message);
  }
}

async function deleteRepo(repoId) {
  if (!confirm('确认删除仓库 ' + repoId + '？')) return;
  try {
    await api('/admin/api/repos?id=' + encodeURIComponent(repoId), { method: 'DELETE' });
    await loadOverview();
  } catch (err) {
    alert(err.message);
  }
}

async function triggerRefresh(repoId, force) {
  try {
    await api('/admin/api/refresh', { method: 'POST', body: JSON.stringify({ repoId, force }) });
    await loadOverview();
  } catch (err) {
    alert(err.message);
  }
}

async function triggerRefreshAll(force) {
  try {
    await api('/admin/api/refresh', { method: 'POST', body: JSON.stringify({ all: true, force }) });
    await loadOverview();
  } catch (err) {
    alert(err.message);
  }
}

async function saveSchedule() {
  const mins = Number(document.getElementById('scheduleMinutes').value || 0);
  try {
    await api('/admin/api/scheduler', { method: 'PUT', body: JSON.stringify({ intervalMinutes: mins }) });
    await loadOverview();
  } catch (err) {
    alert(err.message);
  }
}

// Delegated click handler avoids inline JS attribute interpolation
document.getElementById('reposTbody').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-action]');
  if (!btn) return;
  const repoId = btn.dataset.repoId;
  const action = btn.dataset.action;
  if (!repoId) return;
  if (action === 'toggle') toggleExpand(repoId);
  else if (action === 'refresh') triggerRefresh(repoId, false);
  else if (action === 'force-refresh') triggerRefresh(repoId, true);
  else if (action === 'edit') openRepoModal(repoId);
  else if (action === 'delete') deleteRepo(repoId);
});

loadOverview();
connectSse();
</script>
</body>
</html>`;
}
