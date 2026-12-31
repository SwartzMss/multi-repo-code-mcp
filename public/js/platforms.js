/* ==================== VIEW 9: PLATFORMS / CHIPS MANAGEMENT (ADMIN) ==================== */
const platformsState = {
  editingId: null
};

async function loadPlatforms() {
  try {
    const res = await api('/api/platforms');
    state.platforms = res.platforms || [];
    const cntEl = document.getElementById('navPlatformsCount');
    if (cntEl) cntEl.textContent = fmtNum(state.platforms.length);
    renderPlatformsTable(state.platforms);
  } catch (err) {
    showToast('加载平台列表失败：' + err.message, 'error');
  }
}

function renderPlatformsTable(platforms) {
  const tbody = document.getElementById('platformsTbody');
  if (!tbody) return;
  if (!platforms || platforms.length === 0) {
    tbody.innerHTML =
      '<tr><td colspan="4" class="empty-cell">' +
        '暂无平台配置：点击右上角「新增平台」添加，可配置该平台的默认模块构建命令与全量构建命令，任务绑定时按模式自动继承。' +
      '</td></tr>';
    return;
  }
  tbody.innerHTML = platforms.map(p => {
    const cmds = [];
    if (p.moduleBuildCommand) {
      cmds.push('<div class="mono" style="font-size:11.5px;word-break:break-all;"><span class="meta-chip">模块</span> ' + esc(p.moduleBuildCommand) + '</div>');
    }
    if (p.fullBuildCommand) {
      cmds.push('<div class="mono" style="font-size:11.5px;word-break:break-all;margin-top:3px;"><span class="schedule-pill">全量</span> ' + esc(p.fullBuildCommand) + '</div>');
    }
    return '<tr>' +
      '<td style="font-weight:600;">' + esc(p.name) + '</td>' +
      '<td><span class="scip-chip">' + esc(p.alias) + '</span></td>' +
      '<td style="max-width:420px;">' + (cmds.length ? cmds.join('') : '<span style="font-size:12px;color:var(--text-muted);">未设默认命令（任务中单独填）</span>') + '</td>' +
      '<td class="actions-cell">' +
        '<div class="actions-group">' +
          '<button type="button" class="btn-xs subtle" data-platform-action="edit" data-id="' + esc(p.id) + '">编辑</button>' +
          '<button type="button" class="btn-xs danger" data-platform-action="del" data-id="' + esc(p.id) + '">删除</button>' +
        '</div>' +
      '</td>' +
    '</tr>';
  }).join('');
}

function openPlatformModal(platformId = null) {
  platformsState.editingId = platformId;
  const errEl = document.getElementById('platformFormError');
  errEl.textContent = '';
  errEl.classList.add('hidden');
  const rec = platformId ? (state.platforms || []).find(p => p.id === platformId) : null;

  document.getElementById('platformModalTitle').textContent = rec ? ('编辑平台 · ' + rec.name) : '新增平台';
  document.getElementById('pfName').value = rec ? rec.name : '';
  document.getElementById('pfAlias').value = rec ? rec.alias : '';
  document.getElementById('pfModuleBuildCmd').value = rec ? (rec.moduleBuildCommand || '') : '';
  document.getElementById('pfFullBuildCmd').value = rec ? (rec.fullBuildCommand || '') : '';
  document.getElementById('platformModal').classList.add('open');
}

function closePlatformModal() {
  document.getElementById('platformModal')?.classList.remove('open');
}

async function submitPlatformForm() {
  const errEl = document.getElementById('platformFormError');
  errEl.textContent = '';
  errEl.classList.add('hidden');
  const payload = {
    id: platformsState.editingId || undefined,
    name: document.getElementById('pfName').value.trim(),
    alias: document.getElementById('pfAlias').value.trim(),
    moduleBuildCommand: document.getElementById('pfModuleBuildCmd').value.trim(),
    fullBuildCommand: document.getElementById('pfFullBuildCmd').value.trim()
  };
  try {
    await api('/admin/api/platforms', { method: 'POST', body: JSON.stringify(payload) });
    closePlatformModal();
    showToast('已保存平台：' + payload.name + ' (' + payload.alias + ')', 'success');
    await loadPlatforms();
    if (typeof renderRemoteView === 'function' && remoteState.loaded) renderRemoteView();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
}

function deletePlatform(id) {
  const rec = (state.platforms || []).find(p => p.id === id);
  openConfirmDialog({
    title: '确认删除平台配置',
    desc: '删除后新建任务将无法再选择该平台，依赖该平台默认构建命令的任务需单独填写构建命令。',
    target: rec ? (rec.name + ' (' + rec.alias + ')') : id,
    okText: '确认删除',
    onConfirm: async () => {
      try {
        await api('/admin/api/platforms?id=' + encodeURIComponent(id), { method: 'DELETE' });
        showToast('已删除平台配置', 'info');
        await loadPlatforms();
        if (typeof renderRemoteView === 'function' && remoteState.loaded) renderRemoteView();
      } catch (err) {
        showToast('删除平台失败：' + err.message, 'error');
      }
    }
  });
}
