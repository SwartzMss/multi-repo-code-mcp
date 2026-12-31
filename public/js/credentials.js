/* ==================== VIEW 8: GIT PULL CREDENTIALS (ADMIN) ==================== */
const credentialsState = {
  loaded: false,
  editingId: null,
  items: []
};

async function loadGitCredentials() {
  if (!isAdmin()) return;
  try {
    const res = await api('/admin/api/git-credentials');
    credentialsState.loaded = true;
    credentialsState.items = res.credentials || [];
    const cntEl = document.getElementById('navCredsCount');
    if (cntEl) cntEl.textContent = fmtNum(credentialsState.items.length);
    renderGitCredentialsTable(credentialsState.items);
  } catch (err) {
    showToast('加载 Git 拉取凭据失败：' + err.message, 'error');
  }
}

function renderGitCredentialsTable(creds) {
  const tbody = document.getElementById('gitCredsTbody');
  if (!tbody) return;
  if (!creds || creds.length === 0) {
    tbody.innerHTML =
      '<tr><td colspan="4" class="empty-cell">' +
        '暂无凭据：点击右上角「新增凭据」录入各项目组的只读 GitLab PAT，后续录入仓库、同步与远端构建会自动匹配可用凭据。' +
      '</td></tr>';
    return;
  }
  tbody.innerHTML = creds.map(c => {
    const verifyBadge = c.verifiedUser
      ? '<span class="status-done">已校验 · ' + esc(c.verifiedUser) + '</span>'
      : '<span style="color:var(--text-muted);">未校验</span>';
    return '<tr>' +
      '<td class="mono" style="font-weight:600;">' + esc(c.name) + '</td>' +
      '<td style="font-size:12px;">' +
        '<span class="mono">' + esc(c.tokenMask) + '</span> · ' + verifyBadge +
      '</td>' +
      '<td class="mono tabular" style="font-size:12px;color:var(--text-secondary);">' + fmtNum(c.boundRepoCount || 0) + ' 个仓库</td>' +
      '<td class="actions-cell">' +
        '<div class="actions-group">' +
          '<button type="button" class="btn-xs accent" data-cred-action="verify" data-id="' + esc(c.id) + '">校验</button>' +
          '<button type="button" class="btn-xs subtle" data-cred-action="edit" data-id="' + esc(c.id) + '">编辑</button>' +
          '<button type="button" class="btn-xs danger" data-cred-action="del" data-id="' + esc(c.id) + '">删除</button>' +
        '</div>' +
      '</td>' +
    '</tr>';
  }).join('');
}

function openGitCredModal(credId = null) {
  credentialsState.editingId = credId;
  const errEl = document.getElementById('gitCredFormError');
  errEl.textContent = '';
  errEl.classList.add('hidden');
  const creds = credentialsState.items || [];
  const rec = credId ? creds.find(c => c.id === credId) : null;

  document.getElementById('gitCredModalTitle').textContent = rec ? ('编辑 Git 拉取凭据 · ' + rec.name) : '新增 Git 拉取凭据';
  document.getElementById('gcName').value = rec ? rec.name : '';
  document.getElementById('gcToken').value = '';
  document.getElementById('gitCredModal').classList.add('open');
}

function closeGitCredModal() {
  document.getElementById('gitCredModal')?.classList.remove('open');
}

async function submitGitCredForm() {
  const errEl = document.getElementById('gitCredFormError');
  errEl.textContent = '';
  errEl.classList.add('hidden');
  const payload = {
    id: credentialsState.editingId || undefined,
    name: document.getElementById('gcName').value.trim(),
    provider: 'gitlab',
    token: document.getElementById('gcToken').value.trim() || undefined
  };
  try {
    await api('/admin/api/git-credentials', { method: 'POST', body: JSON.stringify(payload) });
    closeGitCredModal();
    showToast('已保存 Git 拉取凭据：' + payload.name, 'success');
    await loadGitCredentials();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
}

async function verifyGitCred(id) {
  try {
    const res = await api('/admin/api/git-credentials/verify', {
      method: 'POST',
      body: JSON.stringify({ id })
    });
    if (res.ok) {
      showToast('凭据有效，对应账号：' + (res.username || 'verified'), 'success');
    } else {
      showToast(res.error || '凭据校验失败', 'error');
    }
    await loadGitCredentials();
  } catch (err) {
    showToast('凭据校验失败：' + err.message, 'error');
  }
}

function deleteGitCred(id) {
  const rec = (credentialsState.items || []).find(c => c.id === id);
  openConfirmDialog({
    title: '确认删除 Git 拉取凭据',
    desc: '删除后将清除该加密 PAT 及其仓库自动命中缓存，后续拉取私有仓库时需确保仍有其他可用凭据。',
    target: rec ? (rec.name + ' (' + rec.tokenMask + ')') : id,
    okText: '确认删除',
    onConfirm: async () => {
      try {
        await api('/admin/api/git-credentials?id=' + encodeURIComponent(id), { method: 'DELETE' });
        showToast('已删除 Git 拉取凭据', 'info');
        await loadGitCredentials();
      } catch (err) {
        showToast('删除凭据失败：' + err.message, 'error');
      }
    }
  });
}
