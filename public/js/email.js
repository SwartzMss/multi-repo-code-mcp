/* ==================== VIEW 10: SMTP EMAIL NOTIFICATION (ADMIN) ==================== */
function syncEmailAuthFields() {
  const checked = Boolean(document.getElementById('emAuthEnabled')?.checked);
  document.getElementById('emAuthFieldsWrap')?.classList.toggle('hidden', !checked);
}

function renderEmailDeliveryStatus(lastDelivery) {
  const bar = document.getElementById('emailLastDeliveryBar');
  if (!bar) return;
  if (!lastDelivery) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden', 'info', 'ok', 'err');
  bar.classList.add(lastDelivery.ok ? 'ok' : 'err');
  const timeStr = lastDelivery.at ? new Date(lastDelivery.at).toLocaleString() : '';
  const rcptStr = (lastDelivery.recipients || []).join(', ');
  if (lastDelivery.ok) {
    bar.innerHTML = '<b>最近一次发送成功</b>（' + esc(timeStr) + '）· 收件人：<code>' + esc(rcptStr) + '</code> · 主题：' + esc(lastDelivery.subject || '');
  } else {
    bar.innerHTML = '<b>最近一次发送失败</b>（' + esc(timeStr) + '）：' + esc(lastDelivery.error || '未知错误');
  }
}

async function loadEmailSettings() {
  if (!isAdmin()) return;
  const errEl = document.getElementById('emailFormError');
  if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
  try {
    const res = await api('/admin/api/email-config');
    const c = res.config || {};
    document.getElementById('emEnabled').checked = Boolean(c.enabled);
    document.getElementById('emHost').value = c.smtpHost || '';
    document.getElementById('emPort').value = String(c.smtpPort || 25);
    document.getElementById('emSecurity').value = c.security || 'none';
    document.getElementById('emPrefix').value = c.subjectPrefix || '[Code MCP]';
    document.getElementById('emFrom').value = c.from || '';
    document.getElementById('emTo').value = c.to || '';
    document.getElementById('emAuthEnabled').checked = Boolean(c.authEnabled);
    document.getElementById('emAuthUser').value = c.authUser || '';
    document.getElementById('emAuthPass').value = '';
    const passLabel = document.getElementById('emAuthPassLabel');
    if (passLabel) {
      passLabel.textContent = c.hasAuth
        ? 'SMTP 密码（已配置加密密码，留空保留原值）'
        : 'SMTP 密码（AES-256 加密存储）';
    }
    document.getElementById('emNotifyScip').checked = c.notifyOnScipFail !== false;
    document.getElementById('emNotifySync').checked = c.notifyOnSyncFail !== false;
    syncEmailAuthFields();
    renderEmailDeliveryStatus(res.lastDelivery);
  } catch (err) {
    showToast('加载邮件配置失败：' + err.message, 'error');
  }
}

function collectEmailFormPayload() {
  const authEnabled = Boolean(document.getElementById('emAuthEnabled')?.checked);
  const authPass = document.getElementById('emAuthPass')?.value || '';
  return {
    enabled: Boolean(document.getElementById('emEnabled')?.checked),
    smtpHost: (document.getElementById('emHost')?.value || '').trim(),
    smtpPort: Number(document.getElementById('emPort')?.value) || 25,
    security: document.getElementById('emSecurity')?.value || 'none',
    subjectPrefix: (document.getElementById('emPrefix')?.value || '').trim() || '[Code MCP]',
    from: (document.getElementById('emFrom')?.value || '').trim(),
    to: (document.getElementById('emTo')?.value || '').trim(),
    authEnabled,
    authUser: authEnabled ? (document.getElementById('emAuthUser')?.value || '').trim() : '',
    authPass: authEnabled && authPass ? authPass : undefined,
    notifyOnScipFail: Boolean(document.getElementById('emNotifyScip')?.checked),
    notifyOnSyncFail: Boolean(document.getElementById('emNotifySync')?.checked)
  };
}

async function saveEmailSettings(silent = false) {
  const errEl = document.getElementById('emailFormError');
  if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
  try {
    const res = await api('/admin/api/email-config', {
      method: 'POST',
      body: JSON.stringify(collectEmailFormPayload())
    });
    document.getElementById('emAuthPass').value = '';
    const passLabel = document.getElementById('emAuthPassLabel');
    if (passLabel && res.config) {
      passLabel.textContent = res.config.hasAuth
        ? 'SMTP 密码（已配置加密密码，留空保留原值）'
        : 'SMTP 密码（AES-256 加密存储）';
    }
    if (!silent) showToast('邮件通知配置已保存并生效', 'success');
    return true;
  } catch (err) {
    if (errEl) { errEl.textContent = err.message; errEl.classList.remove('hidden'); }
    return false;
  }
}

async function sendTestEmailAction() {
  const btn = document.getElementById('btnTestEmail');
  const errEl = document.getElementById('emailFormError');
  if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
  const saved = await saveEmailSettings(true);
  if (!saved) return;
  btn.disabled = true;
  btn.textContent = '发送中...';
  try {
    const res = await fetch('/admin/api/email/test', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }
    });
    const data = await res.json();
    if (data.lastDelivery) renderEmailDeliveryStatus(data.lastDelivery);
    if (!res.ok || !data.ok) {
      const msg = data.error || '测试邮件发送失败';
      if (errEl) { errEl.textContent = msg; errEl.classList.remove('hidden'); }
      showToast('测试邮件发送失败：' + msg, 'error');
      return;
    }
    showToast('测试邮件已发送至：' + (data.recipients || []).join(', '), 'success');
  } catch (err) {
    if (errEl) { errEl.textContent = err.message; errEl.classList.remove('hidden'); }
    showToast('测试邮件发送失败：' + err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '发送测试邮件';
  }
}
