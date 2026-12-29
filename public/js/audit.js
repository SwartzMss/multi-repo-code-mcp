/* ==================== VIEW 4: AUDIT ==================== */
function renderAudit() {
  const all = state.audit || [];
  const total = all.length;
  const allowedCount = all.filter(a => a.allowed).length;
  const deniedCount = total - allowedCount;
  const avgMs = total > 0 ? Math.round(all.reduce((sum, a) => sum + (a.durationMs || 0), 0) / total) : 0;

  document.getElementById('auditKpiTotal').textContent = fmtNum(total);
  document.getElementById('auditKpiAllowRate').textContent = total > 0 ? Math.round((allowedCount / total) * 100) + '%' : '-';
  document.getElementById('auditKpiDenied').textContent = fmtNum(deniedCount);
  document.getElementById('auditKpiAvgMs').textContent = avgMs + ' ms';

  const q = (document.getElementById('auditSearchInput').value || '').trim().toLowerCase();
  const resFilter = document.getElementById('auditResultFilter').value;
  const filtered = all.filter(a => {
    if (resFilter === 'allowed' && !a.allowed) return false;
    if (resFilter === 'denied' && a.allowed) return false;
    if (!q) return true;
    const blob = ((a.userId || '') + ' ' + (a.tool || '') + ' ' + (a.repos || []).join(' ')).toLowerCase();
    return blob.includes(q);
  });

  document.getElementById('auditCountCaption').textContent = '显示 ' + filtered.length + ' / ' + total + ' 条记录';
  const tbody = document.getElementById('auditTbody');
  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">' + (total === 0 ? '暂无 MCP 权限审计记录' : '无匹配审计记录') + '</td></tr>';
    return;
  }

  tbody.innerHTML = filtered.map(a =>
    '<tr>' +
      '<td class="mono tabular" style="color:var(--text-muted);white-space:nowrap;">' + new Date(a.ts).toLocaleString() + '</td>' +
      '<td class="mono">' + esc(a.userId) + '</td>' +
      '<td class="mono" style="font-weight:600;">' + esc(a.tool) + '</td>' +
      '<td class="mono" style="color:var(--text-secondary);">' + esc((a.repos || []).join(', ') || '-') + '</td>' +
      '<td class="mono tabular" style="text-align:right;">' + fmtNum(a.resultCount || 0) + '</td>' +
      '<td style="text-align:right;white-space:nowrap;">' +
        '<span class="' + (a.allowed ? 'audit-ok' : 'audit-deny') + '">' + (a.allowed ? '允许' : '拒绝') + '</span>' +
        '<span class="mono tabular" style="margin-left:6px;color:var(--text-muted);">' + a.durationMs + ' ms</span>' +
      '</td>' +
    '</tr>'
  ).join('');
}
