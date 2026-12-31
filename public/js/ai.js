/* ==================== VIEW 11: AI ASSISTANT CONFIG & DISCOVER / DIAGNOSE (ADMIN) ==================== */
function renderAiTestStatus(result) {
  const bar = document.getElementById('aiTestResultBar');
  if (!bar) return;
  if (!result) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden', 'info', 'ok', 'err');
  bar.classList.add(result.ok ? 'ok' : 'err');
  if (result.ok) {
    bar.innerHTML =
      '<b>模型连通正常</b> · <code>' + esc(result.model || '') + '</code> · 耗时 ' + fmtNum(result.latencyMs || 0) + 'ms' +
      (result.reply ? (' · 回复：' + esc(result.reply)) : '');
  } else {
    bar.innerHTML = '<b>模型连通失败</b>：' + esc(result.error || '未知错误');
  }
}

async function loadAiSettings() {
  if (!isAdmin()) return;
  const errEl = document.getElementById('aiFormError');
  if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
  try {
    const res = await api('/admin/api/ai-config');
    const c = res.config || {};
    document.getElementById('aiEnabled').checked = Boolean(c.enabled);
    document.getElementById('aiBaseUrl').value = c.baseUrl || '';
    document.getElementById('aiModel').value = c.model || '';
    document.getElementById('aiApiKey').value = '';
    document.getElementById('aiMaxSteps').value = String(c.maxSteps || 6);
    document.getElementById('aiTimeoutSec').value = String(Math.round((c.timeoutMs || 45000) / 1000));
    const keyLabel = document.getElementById('aiApiKeyLabel');
    if (keyLabel) {
      keyLabel.textContent = c.hasApiKey
        ? ('API Key（已加密保存 ' + (c.apiKeyMask || '****') + '，留空保留原值）')
        : '可选：API Key（AES-256 加密存储；本地 Ollama / 内网免鉴权网关可留空）';
    }
    const clearBtn = document.getElementById('btnClearAiKey');
    if (clearBtn) clearBtn.classList.toggle('hidden', !c.hasApiKey);
  } catch (err) {
    showToast('加载 AI 助手配置失败：' + err.message, 'error');
  }
}

function collectAiFormPayload(extra = {}) {
  const apiKey = (document.getElementById('aiApiKey')?.value || '').trim();
  const timeoutSec = Math.max(5, Math.min(180, Number(document.getElementById('aiTimeoutSec')?.value) || 45));
  const maxSteps = Math.max(1, Math.min(12, Number(document.getElementById('aiMaxSteps')?.value) || 6));
  return Object.assign({
    enabled: Boolean(document.getElementById('aiEnabled')?.checked),
    baseUrl: (document.getElementById('aiBaseUrl')?.value || '').trim(),
    model: (document.getElementById('aiModel')?.value || '').trim(),
    apiKey: apiKey || undefined,
    timeoutMs: timeoutSec * 1000,
    maxSteps
  }, extra);
}

async function saveAiSettings(silent = false, extra = {}) {
  const errEl = document.getElementById('aiFormError');
  if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
  try {
    const res = await api('/admin/api/ai-config', {
      method: 'POST',
      body: JSON.stringify(collectAiFormPayload(extra))
    });
    document.getElementById('aiApiKey').value = '';
    const c = res.config || {};
    const keyLabel = document.getElementById('aiApiKeyLabel');
    if (keyLabel) {
      keyLabel.textContent = c.hasApiKey
        ? ('API Key（已加密保存 ' + (c.apiKeyMask || '****') + '，留空保留原值）')
        : '可选：API Key（AES-256 加密存储；本地 Ollama / 内网免鉴权网关可留空）';
    }
    const clearBtn = document.getElementById('btnClearAiKey');
    if (clearBtn) clearBtn.classList.toggle('hidden', !c.hasApiKey);
    if (!silent) showToast('AI 助手配置已保存并生效', 'success');
    return true;
  } catch (err) {
    if (errEl) { errEl.textContent = err.message; errEl.classList.remove('hidden'); }
    return false;
  }
}

async function testAiConnectionAction() {
  const btn = document.getElementById('btnTestAi');
  const errEl = document.getElementById('aiFormError');
  if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
  const saved = await saveAiSettings(true);
  if (!saved) return;
  btn.disabled = true;
  btn.textContent = '检测中...';
  try {
    const res = await fetch('/admin/api/ai/test', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }
    });
    const data = await res.json();
    renderAiTestStatus(data);
    if (!res.ok || !data.ok) {
      showToast('模型连通测试失败：' + (data.error || ''), 'error');
      return;
    }
    showToast('模型接口连通正常（' + (data.latencyMs || 0) + 'ms）', 'success');
  } catch (err) {
    renderAiTestStatus({ ok: false, error: err.message });
    showToast('模型连通测试失败：' + err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '测试模型连通性';
  }
}

function renderDiscoverBox(boxId, res) {
  const box = document.getElementById(boxId);
  if (!box) return;
  box.classList.remove('hidden', 'info', 'ok', 'err');
  if (!res.ok) {
    box.classList.add('err');
    box.innerHTML = '<b>AI 探测失败：</b>' + esc(res.error || '未知错误');
    return;
  }
  const p = res.proposal || {};
  const confMap = { high: '高置信度', medium: '中等置信度', low: '低置信度（请人工核对）' };
  const evHtml = (p.evidence || []).length
    ? '<div style="margin-top:4px;font-size:11.5px;color:var(--text-secondary);">依据：' + p.evidence.map(esc).join(' · ') + '</div>'
    : '';
  const traceHtml = (res.toolTrace || []).length
    ? '<div class="mono" style="margin-top:4px;font-size:11px;color:var(--text-muted);">只读探测 ' + res.stepsUsed + ' 步（' + fmtNum(res.durationMs || 0) + 'ms）：' +
      res.toolTrace.map(t => esc(t.tool)).join(' → ') + '</div>'
    : '';
  box.classList.add('ok');
  box.innerHTML =
    '<div><b>AI 探测完成（' + esc(confMap[p.confidence] || p.confidence) + '）</b>：' + esc(p.summary || '已自动填充建议配置，请核对后保存') + '</div>' +
    evHtml + traceHtml;
}

async function runAiDiscoverForBinding() {
  const btn = document.getElementById('btnAiDiscoverBinding');
  const box = document.getElementById('sbAiDiscoverBox');
  const nodeId = document.getElementById('sbNodeId')?.value || '';
  const repoId = document.getElementById('sbRepoId')?.value || '';
  const variant = document.getElementById('sbVariant')?.value || '';
  const hintDir = (document.getElementById('sbProjectRoot')?.value || '').trim();
  if (!nodeId) {
    showToast('请先选择远端编译机', 'error');
    return;
  }
  btn.disabled = true;
  btn.textContent = 'AI 探测中...';
  if (box) {
    box.classList.remove('hidden', 'ok', 'err');
    box.classList.add('info');
    box.textContent = '正在以只读模式探测远端目录与构建脚本（最多 45 秒）...';
  }
  try {
    const res = await fetch('/admin/api/ai/discover', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'module', nodeId, repoId, variant, hintDir: hintDir || undefined })
    });
    const data = await res.json();
    renderDiscoverBox('sbAiDiscoverBox', data);
    if (res.ok && data.ok && data.proposal) {
      const p = data.proposal;
      if (p.projectRoot) document.getElementById('sbProjectRoot').value = p.projectRoot;
      if (p.buildCommand) document.getElementById('sbBuildCmd').value = p.buildCommand;
      if (p.compdbPath) document.getElementById('sbCompdbPath').value = p.compdbPath;
      showToast('AI 已自动填入探测配置，请核对后点击保存', 'success');
    }
  } catch (err) {
    renderDiscoverBox('sbAiDiscoverBox', { ok: false, error: err.message });
  } finally {
    btn.disabled = false;
    btn.textContent = 'AI 探测配置';
  }
}

async function runAiDiscoverForFullBuild() {
  const btn = document.getElementById('btnAiDiscoverFull');
  const box = document.getElementById('fbAiDiscoverBox');
  const nodeId = document.getElementById('fbNodeId')?.value || '';
  const groupName = (document.getElementById('fbName')?.value || '').trim();
  const variant = document.getElementById('fbVariant')?.value || '';
  const hintDir = (document.getElementById('fbWorkspaceRoot')?.value || '').trim();
  if (!nodeId) {
    showToast('请先选择远端编译机', 'error');
    return;
  }
  btn.disabled = true;
  btn.textContent = 'AI 探测中...';
  if (box) {
    box.classList.remove('hidden', 'ok', 'err');
    box.classList.add('info');
    box.textContent = '正在以只读模式探测远端全量源码目录与构建脚本...';
  }
  try {
    const res = await fetch('/admin/api/ai/discover', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'full', nodeId, groupName, variant, hintDir: hintDir || undefined })
    });
    const data = await res.json();
    renderDiscoverBox('fbAiDiscoverBox', data);
    if (res.ok && data.ok && data.proposal) {
      const p = data.proposal;
      if (p.workspaceRoot) document.getElementById('fbWorkspaceRoot').value = p.workspaceRoot;
      if (p.syncCommand) document.getElementById('fbSyncCmd').value = p.syncCommand;
      if (p.buildCommand) document.getElementById('fbBuildCmd').value = p.buildCommand;
      showToast('AI 已自动填入探测配置，请核对后点击保存', 'success');
    }
  } catch (err) {
    renderDiscoverBox('fbAiDiscoverBox', { ok: false, error: err.message });
  } finally {
    btn.disabled = false;
    btn.textContent = 'AI 探测配置';
  }
}

async function runAiDiagnoseCurrentJob() {
  const jobId = remoteState.diagJobId;
  if (!jobId) return;
  const btn = document.getElementById('btnDiagAiAnalyze');
  const box = document.getElementById('diagAiBox');
  btn.disabled = true;
  btn.textContent = 'AI 分析中...';
  if (box) {
    box.classList.remove('hidden', 'ok', 'err');
    box.classList.add('info');
    box.textContent = '正在结合失败日志与缺失头文件分析根因...';
  }
  try {
    const res = await fetch('/admin/api/ai/diagnose-job', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId })
    });
    const data = await res.json();
    if (!res.ok || !data.ok || !data.diagnosis) {
      if (box) {
        box.classList.remove('info', 'ok');
        box.classList.add('err');
        box.innerHTML = '<b>AI 分析失败：</b>' + esc(data.error || '未知错误');
      }
      return;
    }
    const d = data.diagnosis;
    const fixesHtml = (d.suggestedFixes || []).length
      ? '<ol style="margin:6px 0 0;padding-left:18px;font-size:12px;">' +
        d.suggestedFixes.map(f => '<li>' + esc(f) + '</li>').join('') + '</ol>'
      : '';
    const cmdHtml = d.suggestedCommand
      ? '<div class="mono" style="margin-top:6px;padding:6px 8px;background:#0F172A;color:#E2E8F0;border-radius:6px;font-size:11.5px;word-break:break-all;">建议命令：' + esc(d.suggestedCommand) + '</div>'
      : '';
    if (box) {
      box.classList.remove('info', 'err');
      box.classList.add('ok');
      box.innerHTML =
        '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px;">' +
          '<span class="schedule-pill">' + esc(d.category || '诊断结论') + '</span>' +
          '<b>' + esc(d.summary || '根因分析结果') + '</b>' +
        '</div>' +
        '<div style="font-size:12.5px;"><b>根因：</b>' + esc(d.rootCause || '') + '</div>' +
        fixesHtml + cmdHtml;
    }
  } catch (err) {
    if (box) {
      box.classList.remove('info', 'ok');
      box.classList.add('err');
      box.innerHTML = '<b>AI 分析失败：</b>' + esc(err.message);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = 'AI 分析根因';
  }
}
