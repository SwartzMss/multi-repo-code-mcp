/* ==================== VIEW 5: MCP SELF-SERVICE ONBOARDING ==================== */
function getMcpEndpointUrl() {
  return window.location.origin.replace(/\/+$/, '') + '/mcp';
}

function renderConnectGuide() {
  const endpoint = getMcpEndpointUrl();
  const epEl = document.getElementById('mcpEndpointUrl');
  if (epEl) epEl.textContent = endpoint;

  const providers = (state.auth?.authProviders || ['gitlab']).join(' / ');
  const pillEl = document.getElementById('connectAuthProvidersPill');
  if (pillEl) pillEl.textContent = '鉴权源：' + providers + ' PAT';

  const gitlabUrl = (state.auth?.gitlabUrl || '').replace(/\/+$/, '');
  const patLink = document.getElementById('gitlabPatLink');
  if (patLink) {
    if (gitlabUrl && /^https?:\/\//i.test(gitlabUrl)) {
      patLink.href = gitlabUrl + '/-/user_settings/personal_access_tokens';
      patLink.classList.remove('hidden');
    } else {
      patLink.classList.add('hidden');
    }
  }

  const rawTok = (document.getElementById('snippetTokenInput')?.value || '').trim();
  const tok = rawTok || '<YOUR_GITLAB_PAT>';

  const code = JSON.stringify({
    mcpServers: {
      'code-mcp': {
        url: endpoint,
        headers: { Authorization: 'Bearer ' + tok }
      }
    }
  }, null, 2);
  const hint = '提示：Authorization 中的 "Bearer " 只是 HTTP 标准头格式，后面直接填你的 GitLab Personal Access Token（如 glpat-xxxx，仅需勾选 read_api）；若个别客户端要求显式声明协议，补充 "type": "http" 即可。';

  const codeEl = document.getElementById('connectCodeBlock');
  const hintEl = document.getElementById('connectClientHint');
  if (codeEl) codeEl.textContent = code;
  if (hintEl) hintEl.textContent = hint;
}

async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(okMsg, 'success');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    showToast(okMsg, 'success');
  }
}

async function runTokenPermissionTest() {
  const input = document.getElementById('tokenTestInput');
  const box = document.getElementById('tokenTestResult');
  const btn = document.getElementById('btnRunTokenTest');
  const token = (input.value || '').trim();
  if (!token) {
    box.className = 'token-result-card err';
    box.innerHTML = '<div style="font-weight:600;color:var(--error);">请先粘贴个人访问令牌</div><div style="font-size:12px;color:var(--text-secondary);">支持 GitLab PAT（read_api）、GitHub PAT 或管理员下发的静态 Token。</div>';
    return;
  }
  btn.disabled = true;
  btn.textContent = '检测中...';
  try {
    const res = await fetch('/api/mcp/test-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      box.className = 'token-result-card err';
      box.innerHTML =
        '<div style="font-weight:600;color:var(--error);">鉴权未通过</div>' +
        '<div style="font-size:12px;color:var(--text-secondary);line-height:18px;">' + esc(data.error || 'Token 无效') + '</div>';
      return;
    }
    const repoChips = (data.allowedRepos || []).length > 0
      ? ('<div class="scip-repo-chips">' +
          data.allowedRepos.map(id =>
            '<button type="button" class="scip-repo-chip" data-connect-graph="' + esc(id) + '">' + esc(id) + '</button>'
          ).join('') +
        '</div>')
      : '<div style="font-size:12px;color:var(--text-muted);">当前账号对已录入的仓库暂无可读权限（或尚未录入仓库）。</div>';
    box.className = 'token-result-card ok';
    box.innerHTML =
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">' +
        '<span style="font-weight:700;color:var(--success);">鉴权通过 · 可以正常接入 MCP</span>' +
        '<span class="token-stat-pill">' + esc(data.provider) + ' · ' + esc(data.username || data.userId) + '</span>' +
      '</div>' +
      '<div class="token-stat-row">' +
        '<span class="token-stat-pill">可见仓库：<b>' + fmtNum(data.allowedCount) + ' / ' + fmtNum(data.totalRepos) + '</b></span>' +
        '<span class="token-stat-pill">已隔离无权仓库：<b>' + fmtNum(data.deniedCount) + '</b></span>' +
      '</div>' +
      '<div style="font-size:11px;color:var(--text-secondary);font-weight:600;">您通过 MCP 可访问的仓库列表（点击直达图谱）：</div>' +
      repoChips;
  } catch (err) {
    box.className = 'token-result-card err';
    box.innerHTML = '<div style="font-weight:600;color:var(--error);">检测失败</div><div style="font-size:12px;color:var(--text-secondary);">' + esc(err.message) + '</div>';
  } finally {
    btn.disabled = false;
    btn.textContent = '检测权限';
  }
}
