/* ==================== VIEW 7: SYSTEM SCHEDULING & BUILD STRATEGY (ADMIN) ==================== */
const settingsState = {
  loaded: false,
  data: null,
  selectedMode: 'daily'
};

async function loadSystemSettings() {
  if (!isAdmin()) return;
  try {
    const data = await api('/admin/api/system-settings');
    settingsState.loaded = true;
    settingsState.data = data;
    settingsState.selectedMode = data.settings?.l1SyncMode === 'interval' ? 'interval' : 'daily';
    if (typeof remoteState !== 'undefined') {
      remoteState.nodes = data.nodes || remoteState.nodes;
      remoteState.bindings = data.bindings || remoteState.bindings;
      remoteState.fullBuilds = data.fullBuilds || remoteState.fullBuilds;
    }
    renderSystemSettingsView();
  } catch (err) {
    showToast('加载调度与构建策略失败：' + err.message, 'error');
  }
}

function syncL1ModeInputs() {
  const mode = settingsState.selectedMode === 'interval' ? 'interval' : 'daily';
  document.querySelectorAll('.seg-btn[data-l1-mode]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.l1Mode === mode);
  });
  const dailyWrap = document.getElementById('cfgL1DailyWrap');
  const intervalWrap = document.getElementById('cfgL1IntervalWrap');
  if (dailyWrap) dailyWrap.classList.toggle('hidden', mode !== 'daily');
  if (intervalWrap) intervalWrap.classList.toggle('hidden', mode !== 'interval');
}

function renderSystemSettingsView() {
  const data = settingsState.data;
  if (!data) return;
  const cfg = data.settings || {};
  const sched = data.schedule || {};
  const rt = data.runtime || {};

  // 1. L1 Sync & Refresh Policy
  settingsState.selectedMode = cfg.l1SyncMode === 'interval' ? 'interval' : 'daily';
  const dailyInput = document.getElementById('cfgL1DailyTime');
  const intervalInput = document.getElementById('cfgL1IntervalMinutes');
  const depthInput = document.getElementById('cfgGitFetchDepth');
  if (dailyInput) dailyInput.value = cfg.l1DailyTime || '02:30';
  if (intervalInput) intervalInput.value = String(cfg.l1IntervalMinutes || 30);
  if (depthInput) depthInput.value = String(cfg.gitFetchDepth || 1);
  syncL1ModeInputs();

  const statusBar = document.getElementById('l1PolicyStatusBar');
  if (statusBar) {
    let policyDesc = '当前模式：仅手动刷新 / 跟随远端 SCIP 入库联动';
    if (sched.mode === 'daily') {
      policyDesc = '当前模式：每日 ' + esc(sched.dailyTime || cfg.l1DailyTime || '02:30') + ' 定点增量同步';
    } else if (sched.mode === 'interval' && sched.intervalMinutes > 0) {
      policyDesc = '当前模式：每 ' + fmtNum(sched.intervalMinutes) + ' 分钟周期同步';
    }
    const nextRunText = sched.nextRunAt
      ? ('下次计划执行：' + new Date(sched.nextRunAt).toLocaleString())
      : '无定时轮询计划（仅在手动或 SCIP 联动时触发）';
    statusBar.innerHTML =
      '<div><b>' + policyDesc + '</b> · Git 浅拉取深度 <code>' + fmtNum(cfg.gitFetchDepth || 1) + '</code>（仅拉已勾选追踪分支，不拉 Tag）</div>' +
      '<div class="mono" style="font-size:11.5px;margin-top:3px;">' + esc(nextRunText) + '</div>';
  }

  // 2. SCIP L2 Daily Pipeline & Schedule Overview
  const autoLinkToggle = document.getElementById('cfgScipAutoRefreshLocal');
  if (autoLinkToggle) autoLinkToggle.checked = cfg.scipAutoRefreshLocalRepo !== false;

  const tbody = document.getElementById('strategyBindingsTbody');
  if (tbody) {
    const fullBuilds = data.fullBuilds || [];
    const bindings = data.bindings || [];
    const nodesById = new Map((data.nodes || []).map(n => [n.id, n]));
    const jobs = data.recentScipJobs || [];

    if (fullBuilds.length === 0 && bindings.length === 0) {
      tbody.innerHTML =
        '<tr><td colspan="5" class="empty-cell">' +
          '尚未配置远端 SCIP 构建任务。请前往「远端编译机」创建全量源码构建组或绑定模块编译任务。' +
        '</td></tr>';
    } else {
      const fullRows = fullBuilds.map(g => {
        const node = nodesById.get(g.nodeId);
        const latestJob = jobs.find(j => j.groupId === g.id);
        let lastStatusHtml = '<span style="color:var(--text-muted);">尚未运行</span>';
        if (latestJob) {
          if (latestJob.state === 'completed') {
            lastStatusHtml =
              '<span class="status-done">成功 · ' + fmtNum(latestJob.symbolCount || 0) + ' 符号</span>' +
              '<div class="mono" style="font-size:11px;color:var(--text-muted);">' + esc(new Date(latestJob.startedAt).toLocaleString()) + '</div>';
          } else if (latestJob.state === 'failed') {
            lastStatusHtml =
              '<span class="status-err">失败</span>' +
              '<div class="mono" style="font-size:11px;color:var(--text-muted);">' + esc(new Date(latestJob.startedAt).toLocaleString()) + '</div>';
          } else {
            lastStatusHtml = '<span class="status-active">执行中 · ' + (latestJob.percent || 0) + '%</span>';
          }
        }
        const stepPills = [];
        if (g.syncCommand) stepPills.push('<span class="pill-default">全量同步</span>');
        stepPills.push('<span class="schedule-pill">全量构建</span>');
        stepPills.push('<span class="scip-chip-xs">批量 SCIP (' + (g.modules || []).length + '库)</span>');
        if (cfg.scipAutoRefreshLocalRepo !== false) stepPills.push('<span class="meta-chip">联动本机</span>');

        return '<tr>' +
          '<td>' +
            '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
              '<span class="schedule-pill">全量</span>' +
              '<span class="mono" style="font-weight:600;">' + esc(g.name) + '</span>' +
              '<span class="scip-chip-xs">' + esc(g.variant) + '</span>' +
            '</div>' +
            '<div class="mono" style="font-size:11px;color:var(--text-muted);margin-top:3px;">编译机: ' + esc(node ? node.name : g.nodeId) + ' · ' + (g.modules || []).length + ' 个仓库</div>' +
          '</td>' +
          '<td>' +
            '<div style="display:flex;align-items:center;gap:6px;">' +
              '<input type="text" class="input mono strategy-time-input" data-full-sched-input="' + esc(g.id) + '" value="' + esc(g.scheduleTime || '') + '" placeholder="如 02:00" />' +
              '<button type="button" class="btn-xs subtle" data-strategy-action="save-full-sched" data-id="' + esc(g.id) + '">保存</button>' +
            '</div>' +
          '</td>' +
          '<td><div style="display:flex;gap:5px;flex-wrap:wrap;">' + stepPills.join('') + '</div></td>' +
          '<td style="font-size:12px;">' + lastStatusHtml + '</td>' +
          '<td class="actions-cell">' +
            '<div class="actions-group">' +
              '<button type="button" class="btn-xs accent" data-strategy-action="run-full-now" data-id="' + esc(g.id) + '">立即运行</button>' +
              '<button type="button" class="btn-xs subtle" data-strategy-action="edit-full-bind" data-id="' + esc(g.id) + '">编辑</button>' +
            '</div>' +
          '</td>' +
        '</tr>';
      });

      const modRows = bindings.map(b => {
        const node = nodesById.get(b.nodeId);
        const latestJob = jobs.find(j => j.bindingId === b.id);
        let lastStatusHtml = '<span style="color:var(--text-muted);">尚未运行</span>';
        if (latestJob) {
          if (latestJob.state === 'completed') {
            const failCnt = (latestJob.failedFiles || []).length;
            lastStatusHtml =
              '<span class="status-done">成功 · ' + fmtNum(latestJob.symbolCount || 0) + ' 符号</span>' +
              (failCnt > 0 ? ('<div class="mono" style="font-size:11px;color:var(--warning);">失败 ' + failCnt + ' 文件</div>') : '') +
              '<div class="mono" style="font-size:11px;color:var(--text-muted);">' + esc(new Date(latestJob.startedAt).toLocaleString()) + '</div>';
          } else if (latestJob.state === 'failed') {
            lastStatusHtml =
              '<span class="status-err">失败</span>' +
              '<div class="mono" style="font-size:11px;color:var(--text-muted);">' + esc(new Date(latestJob.startedAt).toLocaleString()) + '</div>';
          } else {
            lastStatusHtml = '<span class="status-active">执行中 · ' + (latestJob.percent || 0) + '%</span>';
          }
        }

        const stepPills = [];
        if (b.autoGitPull) stepPills.push('<span class="pill-default">拉最新代码</span>');
        if (b.remoteBuildCommand) stepPills.push('<span class="schedule-pill" title="' + esc(b.remoteBuildCommand) + '">模块构建</span>');
        stepPills.push('<span class="scip-chip-xs">SCIP L2</span>');
        if (cfg.scipAutoRefreshLocalRepo !== false) {
          stepPills.push('<span class="meta-chip">联动本机</span>');
        }

        return '<tr>' +
          '<td>' +
            '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
              '<span class="meta-chip">模块</span>' +
              '<span class="mono" style="font-weight:600;">' + esc(b.repoId) + '</span>' +
              '<span class="meta-chip">' + esc(b.branch) + '</span>' +
              '<span class="scip-chip-xs">' + esc(b.variant) + '</span>' +
            '</div>' +
            '<div class="mono" style="font-size:11px;color:var(--text-muted);margin-top:3px;">编译机: ' + esc(node ? node.name : b.nodeId) + '</div>' +
          '</td>' +
          '<td>' +
            '<div style="display:flex;align-items:center;gap:6px;">' +
              '<input type="text" class="input mono strategy-time-input" data-sched-input="' + esc(b.id) + '" value="' + esc(b.scheduleTime || '') + '" placeholder="如 03:00" />' +
              '<button type="button" class="btn-xs subtle" data-strategy-action="save-sched" data-id="' + esc(b.id) + '">保存</button>' +
            '</div>' +
          '</td>' +
          '<td><div style="display:flex;gap:5px;flex-wrap:wrap;">' + stepPills.join('') + '</div></td>' +
          '<td style="font-size:12px;">' + lastStatusHtml + '</td>' +
          '<td class="actions-cell">' +
            '<div class="actions-group">' +
              '<button type="button" class="btn-xs accent" data-strategy-action="run-now" data-id="' + esc(b.id) + '">立即运行</button>' +
              '<button type="button" class="btn-xs subtle" data-strategy-action="edit-bind" data-id="' + esc(b.id) + '">编辑</button>' +
            '</div>' +
          '</td>' +
        '</tr>';
      });

      tbody.innerHTML = fullRows.concat(modRows).join('');
    }
  }

  // 3. Auth Cache & Runtime Maintenance
  if (Array.isArray(data.gitCredentials)) {
    if (typeof credentialsState !== 'undefined') credentialsState.items = data.gitCredentials;
    const cntEl = document.getElementById('navCredsCount');
    if (cntEl) cntEl.textContent = fmtNum(data.gitCredentials.length);
  }
  const rtGrid = document.getElementById('settingsRuntimeCards');
  if (rtGrid) {
    const ttlMin = Math.round((rt.permissionCacheTtlMs || 300000) / 60000);
    const lru = rt.lruCache || { entries: 0, bytes: 0, hits: 0, misses: 0 };
    const mb = (lru.bytes / (1024 * 1024)).toFixed(2);
    const totalReq = (lru.hits || 0) + (lru.misses || 0);
    const hitRate = totalReq > 0 ? Math.round((lru.hits / totalReq) * 100) + '%' : '-';

    rtGrid.innerHTML =
      '<div class="runtime-mini-card">' +
        '<div class="runtime-mini-label">GitLab 鉴权源</div>' +
        '<div class="runtime-mini-val mono" style="font-size:12.5px;word-break:break-all;">' + esc(rt.gitlabUrl || '-') + '</div>' +
        '<div class="runtime-mini-sub">提供方：' + esc((rt.authProviders || []).join(' / ') || 'gitlab') + '</div>' +
      '</div>' +
      '<div class="runtime-mini-card">' +
        '<div class="runtime-mini-label">权限缓存 TTL</div>' +
        '<div class="runtime-mini-val tabular">' + fmtNum(ttlMin) + ' 分钟</div>' +
        '<div class="runtime-mini-sub">Singleflight 并发合并：' + fmtNum(rt.authSingleflightCoalesced || 0) + ' 次</div>' +
      '</div>' +
      '<div class="runtime-mini-card">' +
        '<div class="runtime-mini-label">单用户限流阈值</div>' +
        '<div class="runtime-mini-val tabular">' + (rt.rateLimitRpm > 0 ? (fmtNum(rt.rateLimitRpm) + ' 次/分') : '不限流') + '</div>' +
        '<div class="runtime-mini-sub">按 GitLab 用户维度隔离计数</div>' +
      '</div>' +
      '<div class="runtime-mini-card">' +
        '<div class="runtime-mini-label">LRU 源码内容缓存</div>' +
        '<div class="runtime-mini-val tabular">' + hitRate + ' 命中</div>' +
        '<div class="runtime-mini-sub">' + fmtNum(lru.entries || 0) + ' 项 · ' + mb + ' MB / 64 MB</div>' +
      '</div>';
  }
}

async function saveL1Policy() {
  const mode = settingsState.selectedMode;
  const dailyTime = (document.getElementById('cfgL1DailyTime')?.value || '').trim();
  const intervalMinutes = Number(document.getElementById('cfgL1IntervalMinutes')?.value) || 30;
  const gitFetchDepth = Number(document.getElementById('cfgGitFetchDepth')?.value) || 1;
  const scipAutoRefreshLocalRepo = Boolean(document.getElementById('cfgScipAutoRefreshLocal')?.checked);

  const payload = {
    l1SyncMode: mode,
    l1IntervalMinutes: intervalMinutes,
    gitFetchDepth,
    scipAutoRefreshLocalRepo
  };
  if (mode === 'daily') {
    payload.l1DailyTime = dailyTime;
  }

  try {
    await api('/admin/api/system-settings', {
      method: 'PUT',
      body: JSON.stringify(payload)
    });
    showToast('调度与构建策略已保存并立即生效', 'success');
    await loadSystemSettings();
    loadOverview();
  } catch (err) {
    showToast('保存策略失败：' + err.message, 'error');
  }
}

async function toggleScipAutoLinkage(checked) {
  try {
    await api('/admin/api/system-settings', {
      method: 'PUT',
      body: JSON.stringify({ scipAutoRefreshLocalRepo: Boolean(checked) })
    });
    showToast(checked ? '已开启 SCIP 入库后自动联动刷新本机' : '已关闭 SCIP 入库自动联动', 'success');
    await loadSystemSettings();
  } catch (err) {
    showToast('更新联动开关失败：' + err.message, 'error');
  }
}

async function saveInlineBindingSchedule(bindingId) {
  const inp = document.querySelector('[data-sched-input="' + CSS.escape(bindingId) + '"]');
  const scheduleTime = inp ? inp.value.trim() : '';
  try {
    await api('/admin/api/scip-bindings/schedule', {
      method: 'PATCH',
      body: JSON.stringify({ bindingId, scheduleTime })
    });
    showToast(scheduleTime ? ('已更新每日定时为 ' + scheduleTime) : '已清空定时（改为仅手动触发）', 'success');
    await loadSystemSettings();
    if (typeof loadRemoteNodes === 'function') loadRemoteNodes();
  } catch (err) {
    showToast('保存排程失败：' + err.message, 'error');
  }
}

async function saveInlineFullBuildSchedule(groupId) {
  const inp = document.querySelector('[data-full-sched-input="' + CSS.escape(groupId) + '"]');
  const scheduleTime = inp ? inp.value.trim() : '';
  try {
    await api('/admin/api/full-builds/schedule', {
      method: 'PATCH',
      body: JSON.stringify({ groupId, scheduleTime })
    });
    showToast(scheduleTime ? ('已更新全量构建定时为 ' + scheduleTime) : '已清空定时（改为仅手动触发）', 'success');
    await loadSystemSettings();
    if (typeof loadRemoteNodes === 'function') loadRemoteNodes();
  } catch (err) {
    showToast('保存排程失败：' + err.message, 'error');
  }
}

async function clearSystemCache(target) {
  try {
    await api('/admin/api/cache/clear', {
      method: 'POST',
      body: JSON.stringify({ target })
    });
    const label = target === 'auth' ? 'GitLab 权限缓存已立即刷新' : '源码内容缓存已清空';
    showToast(label, 'success');
    await loadSystemSettings();
    loadOverview();
  } catch (err) {
    showToast('清理缓存失败：' + err.message, 'error');
  }
}
