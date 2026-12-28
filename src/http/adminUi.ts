/**
 * Self-contained Admin Web Console implementing the Stitch DESIGN.md Clean Light Theme
 * with Option 1's left-rail workbench layout, pure inline CSS + inline SVG icons
 * (zero external CDN dependencies — works 100% offline in enterprise intranets).
 * Served at GET /admin.
 */
export function renderAdminUiHtml(requiresAdminToken: boolean): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Code MCP 管理台 · 研发知识工作台</title>
  <style>
    :root {
      /* Stitch DESIGN.md — Clean Light Developer Console tokens */
      --surface: #F6F7FB;
      --surface-card: #FFFFFF;
      --surface-low: #FAFBFD;
      --surface-subtle: #F1F3F9;
      --surface-hover: #EDF0F8;
      --surface-active: #E8EEFF;
      --border: #E2E6F0;
      --border-strong: #CBD2E1;
      --text: #111827;
      --text-secondary: #4B5563;
      --text-muted: #6B7280;
      --primary: #2563EB;
      --primary-hover: #1D4ED8;
      --primary-soft: #EFF6FF;
      --primary-border: #BFDBFE;
      --on-primary: #FFFFFF;
      --success: #15803D;
      --success-bg: #DCFCE7;
      --success-border: #BBF7D0;
      --warning: #B45309;
      --warning-bg: #FEF3C7;
      --warning-border: #FDE68A;
      --error: #B91C1C;
      --error-bg: #FEE2E2;
      --error-border: #FECACA;
      --shadow-xs: 0 1px 2px rgba(15, 23, 42, 0.04);
      --shadow-sm: 0 1px 3px rgba(15, 23, 42, 0.06), 0 1px 2px rgba(15, 23, 42, 0.03);
      --shadow-modal: 0 20px 50px rgba(15, 23, 42, 0.18);
      --font-headline: "PingFang SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      --font-body: "PingFang SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --radius-xs: 5px;
      --radius-sm: 6px;
      --radius-md: 10px;
      --radius-lg: 12px;
      --t-fast: 120ms ease-out;
    }

    *, *::before, *::after { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; }
    body {
      background: var(--surface);
      color: var(--text);
      font-family: var(--font-body);
      font-size: 13px;
      line-height: 20px;
      -webkit-font-smoothing: antialiased;
    }
    button {
      appearance: none;
      -webkit-appearance: none;
      font-family: inherit;
      color: inherit;
    }
    ::selection { background: #DBEAFE; color: #1E3A8A; }
    a { color: var(--primary); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .hidden { display: none !important; }
    .mono { font-family: var(--font-mono); }
    .tabular { font-variant-numeric: tabular-nums; }

    /* Shell layout: Left Rail + Main Workspace */
    .shell { min-height: 100vh; width: 100%; display: flex; background: var(--surface); }

    .rail {
      width: 216px;
      flex-shrink: 0;
      background: var(--surface-card);
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      padding: 18px 14px;
      position: sticky;
      top: 0;
      height: 100vh;
    }
    .brand { display: flex; align-items: center; gap: 10px; padding: 2px 6px; margin-bottom: 22px; }
    .brand-icon {
      width: 32px; height: 32px; border-radius: var(--radius-sm);
      background: var(--primary); color: var(--on-primary);
      display: flex; align-items: center; justify-content: center; flex-shrink: 0;
      box-shadow: 0 2px 6px rgba(37, 99, 235, 0.28);
    }
    .brand-title { font-family: var(--font-headline); font-size: 15px; font-weight: 700; line-height: 20px; color: var(--text); }
    .brand-sub { font-size: 11px; color: var(--text-muted); line-height: 14px; margin-top: 2px; }

    .nav { display: flex; flex-direction: column; gap: 3px; }
    .nav-item {
      display: flex; align-items: center; gap: 10px;
      padding: 8px 10px; border-radius: var(--radius-sm);
      color: var(--text-secondary); font-size: 13px; font-weight: 500;
      cursor: pointer; border: 1px solid transparent; background: transparent;
      width: 100%; text-align: left; transition: background var(--t-fast), color var(--t-fast);
    }
    .nav-item:hover { background: var(--surface-subtle); color: var(--text); }
    .nav-item.active {
      background: var(--surface-active); color: var(--primary);
      font-weight: 600; border-color: var(--primary-border);
    }
    .nav-badge {
      margin-left: auto; font-family: var(--font-mono); font-size: 11px; font-weight: 600;
      padding: 1px 6px; border-radius: 9999px;
      background: var(--primary); color: var(--on-primary);
      font-variant-numeric: tabular-nums;
    }
    .nav-badge.subtle { background: var(--surface-subtle); color: var(--text-muted); }

    .engine-card {
      padding: 12px; border-radius: var(--radius-md);
      background: var(--surface-low); border: 1px solid var(--border);
      display: flex; flex-direction: column; gap: 6px;
    }
    .engine-row { display: flex; align-items: center; justify-content: space-between; font-size: 12px; }
    .engine-ver {
      font-family: var(--font-mono); font-size: 11px; font-weight: 600;
      color: var(--success); background: var(--success-bg); padding: 1px 6px; border-radius: var(--radius-xs);
    }
    .engine-links { display: flex; gap: 12px; padding-top: 8px; border-top: 1px solid var(--border); font-size: 12px; }

    /* Main Workspace */
    .main {
      flex: 1; min-width: 0;
      display: flex; flex-direction: column; gap: 18px;
      padding: 20px 26px 36px;
    }

    /* Top Header Bar (clean, zero redundant schedule chrome) */
    .topbar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 12px; padding-bottom: 14px; border-bottom: 1px solid var(--border);
    }
    .topbar-left { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
    .page-title {
      margin: 0; font-family: var(--font-headline); font-size: 21px; font-weight: 700;
      line-height: 28px; letter-spacing: -0.02em; color: var(--text);
    }
    .sse-pill {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 3px 10px; border-radius: 9999px;
      background: var(--success-bg); border: 1px solid var(--success-border);
      color: var(--success); font-size: 12px; font-weight: 500;
    }
    .sse-pill.offline {
      background: var(--warning-bg); border-color: var(--warning-border); color: var(--warning);
    }
    .sse-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }

    .topbar-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }

    /* Explicit high-contrast button system */
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      padding: 7px 13px; border-radius: var(--radius-sm);
      font-size: 12px; font-weight: 500; line-height: 16px;
      cursor: pointer; border: 1px solid var(--border-strong);
      background: var(--surface-card); color: var(--text);
      box-shadow: var(--shadow-xs);
      transition: background var(--t-fast), border-color var(--t-fast), color var(--t-fast);
      white-space: nowrap;
    }
    .btn:hover { background: var(--surface-subtle); border-color: #9CA3AF; }
    .btn-primary {
      background: var(--primary); border-color: var(--primary);
      color: var(--on-primary); font-weight: 600; padding: 7px 14px;
      box-shadow: 0 1px 2px rgba(37, 99, 235, 0.25);
    }
    .btn-primary:hover { background: var(--primary-hover); border-color: var(--primary-hover); color: var(--on-primary); }

    .btn-xs {
      display: inline-flex; align-items: center; justify-content: center; gap: 4px;
      padding: 4px 10px; font-size: 12px; font-weight: 500; line-height: 16px;
      border-radius: var(--radius-xs);
      background: var(--surface-card); color: var(--text);
      border: 1px solid var(--border-strong);
      cursor: pointer;
      transition: background var(--t-fast), border-color var(--t-fast), color var(--t-fast);
      white-space: nowrap;
    }
    .btn-xs:hover { background: var(--surface-subtle); border-color: var(--primary); color: var(--primary); }
    .btn-xs.subtle { color: var(--text-secondary); }
    .btn-xs.subtle:hover { color: var(--text); border-color: #9CA3AF; }
    .btn-xs.danger {
      background: var(--surface-card); color: var(--error); border-color: var(--error-border);
    }
    .btn-xs.danger:hover { background: var(--error-bg); border-color: var(--error); color: var(--error); }

    .btn-link {
      background: transparent; border: none; padding: 0; color: var(--primary);
      font-size: 12px; font-weight: 500; cursor: pointer;
    }
    .btn-link:hover { text-decoration: underline; }

    /* Auth Bar */
    .auth-bar {
      display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
      padding: 10px 14px; border-radius: var(--radius-md);
      background: var(--warning-bg); border: 1px solid var(--warning-border);
      color: var(--warning); font-size: 12px; font-weight: 500;
    }

    /* 6 Core Metrics Strip */
    .metrics-grid {
      display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 12px;
    }
    @media (max-width: 1180px) { .metrics-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
    @media (max-width: 720px) { .metrics-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } .rail { display: none; } }

    .metric-card {
      background: var(--surface-card); border: 1px solid var(--border);
      border-radius: var(--radius-md); padding: 14px 16px;
      box-shadow: var(--shadow-xs);
      display: flex; flex-direction: column; gap: 6px;
    }
    .metric-label { font-size: 12px; font-weight: 500; color: var(--text-muted); line-height: 16px; }
    .metric-row { display: flex; align-items: baseline; gap: 8px; }
    .metric-val {
      font-family: var(--font-mono); font-size: 22px; font-weight: 700;
      line-height: 28px; letter-spacing: -0.02em; color: var(--text);
      font-variant-numeric: tabular-nums;
    }
    .metric-val.primary { color: var(--primary); }
    .metric-val.success { color: var(--success); }
    .metric-sub { font-size: 11px; color: var(--primary); font-weight: 600; }

    /* Surface Cards & Tables */
    .panel {
      background: var(--surface-card); border: 1px solid var(--border);
      border-radius: var(--radius-md); box-shadow: var(--shadow-sm);
      display: flex; flex-direction: column; overflow: hidden;
    }
    .toolbar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--border);
      background: var(--surface-card);
    }
    .toolbar-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; flex: 1; min-width: 0; }

    .search-wrap { position: relative; width: 280px; max-width: 100%; }
    .search-icon {
      position: absolute; left: 10px; top: 50%; transform: translateY(-50%);
      color: var(--text-muted); pointer-events: none;
    }
    .input, .select {
      background: var(--surface-card); color: var(--text);
      border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
      padding: 6px 10px; font-family: var(--font-body); font-size: 12px; line-height: 18px;
      transition: border-color var(--t-fast), box-shadow var(--t-fast);
    }
    .input:focus, .select:focus {
      outline: none; border-color: var(--primary);
      box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12);
    }
    .input.with-icon { width: 100%; padding-left: 32px; }
    .input::placeholder { color: #9CA3AF; }

    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; text-align: left; }
    thead tr { background: var(--surface-low); border-bottom: 1px solid var(--border); }
    th {
      padding: 9px 16px; font-size: 12px; font-weight: 600;
      color: var(--text-secondary); white-space: nowrap;
    }
    td { padding: 12px 16px; border-bottom: 1px solid var(--border); vertical-align: top; color: var(--text); }
    tbody tr:last-child td { border-bottom: none; }
    tr.repo-row { transition: background var(--t-fast); }
    tr.repo-row:hover { background: var(--surface-low); }
    tr.repo-row.expanded { background: #F4F7FF; }

    .repo-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .repo-id { font-family: var(--font-mono); font-size: 13px; font-weight: 600; color: var(--text); }
    .meta-chip {
      padding: 1px 7px; border-radius: var(--radius-xs);
      background: var(--surface-subtle); border: 1px solid var(--border);
      font-family: var(--font-mono); font-size: 11px; color: var(--text-secondary);
    }
    .scip-chip {
      padding: 1px 7px; border-radius: var(--radius-xs);
      background: var(--primary-soft); border: 1px solid var(--primary-border);
      color: var(--primary); font-family: var(--font-mono); font-size: 11px; font-weight: 600;
    }
    .disabled-chip {
      padding: 1px 7px; border-radius: var(--radius-xs);
      background: var(--error-bg); color: var(--error);
      font-size: 11px; font-weight: 600;
    }
    .wiki-link {
      display: inline-flex; align-items: center; gap: 3px;
      font-size: 12px; color: var(--primary); font-weight: 500;
    }
    .repo-desc { font-size: 12px; color: var(--text-muted); margin-top: 4px; }

    /* Branch toggle cell */
    .branch-toggle {
      display: inline-flex; align-items: center; gap: 6px;
      background: var(--surface-subtle); border: 1px solid var(--border);
      padding: 4px 9px; border-radius: var(--radius-xs);
      color: var(--text); cursor: pointer;
      font-size: 12px; font-weight: 500;
      transition: background var(--t-fast), border-color var(--t-fast), color var(--t-fast);
    }
    .branch-toggle:hover { background: var(--primary-soft); border-color: var(--primary-border); color: var(--primary); }
    .branch-preview { font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); margin-top: 5px; }

    /* Progress bar cell */
    .prog-col { min-width: 240px; width: 270px; }
    .prog-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 5px; font-size: 12px; }
    .status-active { color: var(--primary); font-weight: 600; }
    .status-done { color: var(--success); font-weight: 600; }
    .status-err { color: var(--error); font-weight: 600; }
    .status-idle { color: var(--text-muted); font-weight: 500; }
    .prog-track {
      width: 100%; height: 6px; border-radius: 9999px;
      background: #E5E7EB; overflow: hidden;
    }
    .prog-fill {
      height: 100%; border-radius: 9999px; background: var(--primary);
      transition: width 260ms ease-out;
    }
    .prog-fill.done { background: #22C55E; }
    .prog-fill.err { background: #EF4444; }
    .prog-step { font-size: 11px; color: var(--text-muted); margin-top: 5px; word-break: break-word; }
    .prog-step.err { color: var(--error); }

    .actions-cell { text-align: right; white-space: nowrap; }
    .actions-group { display: inline-flex; align-items: center; gap: 6px; }

    /* Expanded Recessed Branch Sub-table */
    tr.subtable-row { background: var(--surface-low); }
    tr.subtable-row > td { padding: 12px 20px; border-bottom: 1px solid var(--border); }
    .subtable-frame {
      border-radius: var(--radius-sm); border: 1px solid var(--border);
      background: var(--surface-card); overflow: hidden; box-shadow: var(--shadow-xs);
    }
    .subtable-frame thead tr { background: var(--surface-subtle); }
    .subtable-frame th { padding: 7px 12px; font-size: 11px; }
    .subtable-frame td { padding: 8px 12px; font-size: 12px; }
    .pill-default {
      padding: 1px 6px; border-radius: var(--radius-xs);
      background: var(--success-bg); border: 1px solid var(--success-border);
      color: var(--success); font-family: var(--font-mono); font-size: 11px; font-weight: 500;
    }
    .pill-tracked {
      padding: 1px 6px; border-radius: var(--radius-xs);
      background: var(--surface-subtle); border: 1px solid var(--border);
      color: var(--text-secondary); font-family: var(--font-mono); font-size: 11px;
    }
    .pill-indexing {
      padding: 1px 6px; border-radius: var(--radius-xs);
      background: var(--primary-soft); border: 1px solid var(--primary-border);
      color: var(--primary); font-family: var(--font-mono); font-size: 11px; font-weight: 500;
    }

    /* Bottom Dual Panels */
    .bottom-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
    @media (max-width: 1080px) { .bottom-grid { grid-template-columns: 1fr; } }

    .panel-head {
      display: flex; align-items: center; justify-content: space-between;
      padding: 11px 16px; border-bottom: 1px solid var(--border);
    }
    .panel-title { margin: 0; font-family: var(--font-headline); font-size: 14px; font-weight: 600; color: var(--text); }
    .panel-caption { font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); }
    .compact-table th { padding: 7px 14px; font-size: 11px; }
    .compact-table td { padding: 9px 14px; font-size: 12px; }
    .audit-ok {
      padding: 2px 7px; border-radius: var(--radius-xs);
      background: var(--success-bg); color: var(--success); font-size: 11px; font-weight: 600;
    }
    .audit-deny {
      padding: 2px 7px; border-radius: var(--radius-xs);
      background: var(--error-bg); color: var(--error); font-size: 11px; font-weight: 600;
    }

    /* Modals */
    .modal-backdrop {
      position: fixed; inset: 0; background: rgba(15, 23, 42, 0.45);
      display: none; align-items: center; justify-content: center; z-index: 60;
      padding: 16px; backdrop-filter: blur(2px);
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      width: 580px; max-width: 100%; max-height: 90vh; overflow-y: auto;
      background: var(--surface-card); border: 1px solid var(--border);
      border-radius: var(--radius-lg); padding: 22px; box-shadow: var(--shadow-modal);
    }
    .modal-head {
      display: flex; align-items: center; justify-content: space-between;
      padding-bottom: 12px; border-bottom: 1px solid var(--border); margin-bottom: 16px;
    }
    .modal-title { margin: 0; font-family: var(--font-headline); font-size: 16px; font-weight: 700; color: var(--text); }
    .form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    .form-grid .full { grid-column: 1 / -1; }
    .field label { display: block; font-size: 12px; color: var(--text-secondary); margin-bottom: 5px; font-weight: 500; }
    .field .input, .field .select { width: 100%; }
    .check-row { display: flex; align-items: center; gap: 18px; flex-wrap: wrap; padding-top: 4px; }
    .check-label { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text); cursor: pointer; }
    .modal-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--border); }

    .logs-box {
      font-family: var(--font-mono); font-size: 12px; line-height: 19px;
      background: #0F172A; color: #E2E8F0; border: 1px solid var(--border);
      border-radius: var(--radius-sm); padding: 12px 14px;
      max-height: 320px; overflow: auto; white-space: pre-wrap;
    }
    .empty-cell { text-align: center; color: var(--text-muted); padding: 26px 14px !important; }

    /* Custom Confirm Dialog & Inline Error Banner */
    .modal-sm { width: 440px; }
    .confirm-body { display: flex; gap: 14px; align-items: flex-start; }
    .confirm-icon {
      width: 38px; height: 38px; border-radius: 50%; flex-shrink: 0;
      background: var(--error-bg); border: 1px solid var(--error-border); color: var(--error);
      display: flex; align-items: center; justify-content: center;
    }
    .confirm-title { margin: 0 0 6px; font-size: 15px; font-weight: 700; color: var(--text); }
    .confirm-desc { margin: 0; font-size: 13px; color: var(--text-secondary); line-height: 20px; }
    .confirm-target {
      display: inline-block; margin-top: 8px; padding: 3px 8px; border-radius: var(--radius-xs);
      background: var(--surface-subtle); border: 1px solid var(--border);
      font-family: var(--font-mono); font-size: 12px; font-weight: 600; color: var(--text);
    }
    .btn-danger-solid {
      background: var(--error); border-color: var(--error); color: #FFFFFF; font-weight: 600;
      padding: 7px 14px;
    }
    .btn-danger-solid:hover { background: #991B1B; border-color: #991B1B; color: #FFFFFF; }
    .form-error {
      margin-bottom: 12px; padding: 9px 12px; border-radius: var(--radius-sm);
      background: var(--error-bg); border: 1px solid var(--error-border);
      color: var(--error); font-size: 12px; font-weight: 500;
    }

    /* Custom Floating Toast Notification Cards */
    .toast-stack {
      position: fixed; top: 18px; right: 20px; z-index: 90;
      display: flex; flex-direction: column; gap: 8px; max-width: 380px;
      pointer-events: none;
    }
    .toast-card {
      pointer-events: auto;
      display: flex; align-items: flex-start; gap: 10px;
      padding: 11px 14px; border-radius: var(--radius-md);
      background: var(--surface-card); border: 1px solid var(--border);
      box-shadow: 0 10px 30px rgba(15, 23, 42, 0.14);
      font-size: 13px; color: var(--text);
      animation: toastIn 160ms ease-out;
    }
    .toast-card.success { border-left: 3px solid var(--success); }
    .toast-card.error { border-left: 3px solid var(--error); }
    .toast-card.info { border-left: 3px solid var(--primary); }
    .toast-dot { width: 8px; height: 8px; border-radius: 50%; margin-top: 6px; flex-shrink: 0; }
    .toast-card.success .toast-dot { background: var(--success); }
    .toast-card.error .toast-dot { background: var(--error); }
    .toast-card.info .toast-dot { background: var(--primary); }
    .toast-msg { flex: 1; min-width: 0; word-break: break-word; }
    .toast-close {
      background: transparent; border: none; color: var(--text-muted);
      cursor: pointer; font-size: 15px; line-height: 1; padding: 0 2px;
    }
    .toast-close:hover { color: var(--text); }
    @keyframes toastIn {
      from { opacity: 0; transform: translateY(-6px); }
      to { opacity: 1; transform: translateY(0); }
    }
  </style>
</head>
<body>
  <div class="shell">
    <!-- Left Navigation Rail -->
    <aside class="rail" aria-label="侧边导航栏">
      <div>
        <div class="brand">
          <div class="brand-icon" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="16 18 22 12 16 6"></polyline>
              <polyline points="8 6 2 12 8 18"></polyline>
            </svg>
          </div>
          <div>
            <div class="brand-title">Code MCP</div>
            <div class="brand-sub">研发知识工作台</div>
          </div>
        </div>

        <nav class="nav" aria-label="主导航">
          <button type="button" class="nav-item active" data-nav="repos">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect width="7" height="7" x="3" y="3" rx="1"></rect><rect width="7" height="7" x="14" y="3" rx="1"></rect><rect width="7" height="7" x="14" y="14" rx="1"></rect><rect width="7" height="7" x="3" y="14" rx="1"></rect>
            </svg>
            <span>仓库与分支</span>
          </button>
          <button type="button" class="nav-item" data-nav="tasks">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path><path d="M3 3v5h5"></path><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"></path><path d="M16 16h5v5"></path>
            </svg>
            <span>刷新任务</span>
            <span id="navActiveBadge" class="nav-badge subtle">0</span>
          </button>
          <button type="button" class="nav-item" data-nav="audit">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"></path>
            </svg>
            <span>MCP 权限审计</span>
          </button>
          <button type="button" class="nav-item" data-nav="scip">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3"></circle>
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09c-.66 0-1.25.4-1.51 1z"></path>
            </svg>
            <span>SCIP L2 筛选</span>
          </button>
        </nav>
      </div>

      <div class="engine-card">
        <div class="engine-row">
          <span style="color:var(--text-secondary);font-weight:500;">索引引擎</span>
          <span class="engine-ver">v0.2.0</span>
        </div>
        <div id="railRepoCount" style="font-size:12px;color:var(--text);">0 个仓库在线托管</div>
        <div class="engine-links">
          <a href="/healthz" target="_blank" rel="noopener noreferrer">Healthz</a>
          <a href="/metrics" target="_blank" rel="noopener noreferrer">Metrics</a>
        </div>
      </div>
    </aside>

    <!-- Main Workspace -->
    <main class="main">
      <!-- Top Header Bar -->
      <header class="topbar">
        <div class="topbar-left">
          <h1 class="page-title">Code MCP 管理台</h1>
          <div id="ssePill" class="sse-pill">
            <span class="sse-dot"></span>
            <span id="sseText">实时同步已连接</span>
          </div>
        </div>

        <div class="topbar-actions">
          <button type="button" class="btn" id="btnRefreshAll">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path><path d="M3 3v5h5"></path>
            </svg>
            <span>全部刷新</span>
          </button>
          <button type="button" class="btn btn-primary" id="btnAddRepo">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 5v14"></path><path d="M5 12h14"></path>
            </svg>
            <span>手动录入仓库</span>
          </button>
        </div>
      </header>

      <!-- Admin Token Unlock Bar (shown only when ADMIN_TOKEN is required) -->
      <div id="authBox" class="auth-bar ${requiresAdminToken ? "" : "hidden"}">
        <span>当前服务端已启用 ADMIN_TOKEN 鉴权，请输入管理密钥后继续操作：</span>
        <input id="adminTokenInput" class="input" type="password" placeholder="输入 ADMIN_TOKEN" style="width:220px;" />
        <button type="button" class="btn btn-primary" id="btnSaveToken">连接管理台</button>
      </div>

      <!-- 6 Core Metrics Strip -->
      <section aria-label="核心指标概览" class="metrics-grid">
        <article class="metric-card">
          <span class="metric-label">已录入仓库</span>
          <span id="kpiRepos" class="metric-val">-</span>
        </article>
        <article class="metric-card">
          <span class="metric-label">已索引分支总数</span>
          <span id="kpiBranches" class="metric-val">-</span>
        </article>
        <article class="metric-card">
          <span class="metric-label">正在刷新任务</span>
          <div class="metric-row">
            <span id="kpiActive" class="metric-val primary">-</span>
            <span id="kpiActiveHint" class="metric-sub hidden">实时解析中</span>
          </div>
        </article>
        <article class="metric-card">
          <span class="metric-label">已解析符号总数</span>
          <span id="kpiSymbols" class="metric-val">-</span>
        </article>
        <article class="metric-card">
          <span class="metric-label">调用关系边总数</span>
          <span id="kpiEdges" class="metric-val">-</span>
        </article>
        <article class="metric-card">
          <span class="metric-label">SCIP L2 精准库</span>
          <span id="kpiScip" class="metric-val success">-</span>
        </article>
      </section>

      <!-- Repository Table Section -->
      <section id="reposSection" aria-label="代码仓库列表" class="panel">
        <div class="toolbar">
          <div class="toolbar-filters">
            <div class="search-wrap">
              <svg class="search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.3-4.3"></path>
              </svg>
              <input id="filterInput" class="input with-icon" type="text" placeholder="按仓库 ID / 语言 / 说明过滤..." />
            </div>
            <select id="filterProvider" class="select" aria-label="平台筛选">
              <option value="">全部平台</option>
              <option value="gitlab">GitLab</option>
              <option value="github">GitHub</option>
              <option value="local">Local</option>
            </select>
            <select id="filterLang" class="select" aria-label="语言筛选">
              <option value="">全部语言</option>
            </select>
            <select id="filterStatus" class="select" aria-label="状态筛选">
              <option value="">全部状态</option>
              <option value="active">进行中</option>
              <option value="completed">已完成</option>
              <option value="failed">失败</option>
              <option value="idle">未刷新</option>
            </select>
          </div>
          <span id="repoCountCaption" class="mono tabular" style="font-size:12px;color:var(--text-muted);">显示 0 / 0 仓库</span>
        </div>

        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">仓库 / 标签与说明</th>
                <th scope="col">分支概览</th>
                <th scope="col" class="prog-col">实时刷新进度</th>
                <th scope="col" style="text-align:right;">操作</th>
              </tr>
            </thead>
            <tbody id="reposTbody">
              <tr><td colspan="4" class="empty-cell">加载中...</td></tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- Bottom Split: Refresh Tasks & MCP Permission Audit -->
      <section aria-label="任务与权限审计" class="bottom-grid">
        <div id="tasksSection" class="panel">
          <div class="panel-head">
            <h2 class="panel-title">最近刷新任务与进展日志</h2>
            <span class="panel-caption">SSE 实时推送</span>
          </div>
          <div class="table-wrap">
            <table class="compact-table">
              <thead>
                <tr>
                  <th scope="col">任务 ID / 仓库</th>
                  <th scope="col">触发方式</th>
                  <th scope="col">状态 / 分支</th>
                  <th scope="col" style="text-align:right;">日志</th>
                </tr>
              </thead>
              <tbody id="jobsTbody">
                <tr><td colspan="4" class="empty-cell">暂无刷新记录</td></tr>
              </tbody>
            </table>
          </div>
        </div>

        <div id="auditSection" class="panel">
          <div class="panel-head">
            <h2 class="panel-title">最近 MCP 权限审计日志</h2>
            <span class="panel-caption">实时请求记录</span>
          </div>
          <div class="table-wrap">
            <table class="compact-table">
              <thead>
                <tr>
                  <th scope="col">时间</th>
                  <th scope="col">用户</th>
                  <th scope="col">工具 / 仓库</th>
                  <th scope="col" style="text-align:right;">结果 / 耗时</th>
                </tr>
              </thead>
              <tbody id="auditTbody">
                <tr><td colspan="4" class="empty-cell">暂无审计记录</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </main>
  </div>

  <!-- Add / Edit Repo Modal -->
  <div class="modal-backdrop" id="repoModal">
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="modalTitle">
      <div class="modal-head">
        <h2 id="modalTitle" class="modal-title">手动录入仓库</h2>
        <button type="button" class="btn-xs subtle" id="btnCloseRepoModal">关闭</button>
      </div>
      <div id="repoFormError" class="form-error hidden"></div>
      <div class="form-grid">
        <div class="field full">
          <label for="fId">仓库唯一 ID（与 Wiki 层对齐，如 trade/order-service）*</label>
          <input id="fId" class="input mono" placeholder="trade/order-service" />
        </div>
        <div class="field">
          <label for="fProvider">代码托管平台</label>
          <select id="fProvider" class="select">
            <option value="gitlab">gitlab</option>
            <option value="github">github</option>
            <option value="local">local（本机目录）</option>
          </select>
        </div>
        <div class="field">
          <label for="fVisibility">可见性</label>
          <select id="fVisibility" class="select">
            <option value="private">private</option>
            <option value="internal">internal</option>
            <option value="public">public</option>
          </select>
        </div>
        <div class="field full">
          <label for="fRemoteUrl">Git Remote URL（HTTPS / SSH）</label>
          <input id="fRemoteUrl" class="input mono" placeholder="https://gitlab.example.com/trade/order-service.git" />
        </div>
        <div class="field full">
          <label for="fLocalPath">本地路径覆盖（仅 local 模式或自定义路径时填写，留空自动管理）</label>
          <input id="fLocalPath" class="input mono" placeholder="可选，例如 C:/repos/trade/order-service" />
        </div>
        <div class="field">
          <label for="fDefaultBranch">默认分支</label>
          <input id="fDefaultBranch" class="input mono" value="main" />
        </div>
        <div class="field">
          <label for="fTrackedBranches">追踪分支（逗号分隔，支持 release/*）</label>
          <input id="fTrackedBranches" class="input mono" placeholder="main, develop, release/*" />
        </div>
        <div class="field">
          <label for="fLanguages">主要语言（逗号分隔）</label>
          <input id="fLanguages" class="input mono" placeholder="java, cpp, proto" />
        </div>
        <div class="field">
          <label for="fWikiUrl">Wiki 链接（仅 http/https，可选）</label>
          <input id="fWikiUrl" class="input" placeholder="https://wiki.example.com/..." />
        </div>
        <div class="field full">
          <label for="fDescription">仓库说明</label>
          <input id="fDescription" class="input" placeholder="订单生命周期核心微服务（Spring Boot）" />
        </div>
        <div class="full check-row">
          <label class="check-label"><input type="checkbox" id="fEnabled" checked /> 启用后台自动刷新</label>
          <label id="refreshNowWrap" class="check-label"><input type="checkbox" id="fRefreshNow" checked /> 保存后立即触发刷新</label>
        </div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn" id="btnCancelRepoModal">取消</button>
        <button type="button" class="btn btn-primary" id="btnSubmitRepo">保存并热生效</button>
      </div>
    </div>
  </div>

  <!-- Job Detail Log Modal -->
  <div class="modal-backdrop" id="logModal">
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="logModalTitle">
      <div class="modal-head">
        <h2 id="logModalTitle" class="modal-title">刷新详细日志</h2>
        <button type="button" class="btn-xs subtle" id="btnCloseLogModal">关闭</button>
      </div>
      <div id="logModalBody" class="logs-box"></div>
    </div>
  </div>

  <!-- Custom Confirm Card Modal (replaces browser native confirm) -->
  <div class="modal-backdrop" id="confirmModal">
    <div class="modal modal-sm" role="dialog" aria-modal="true" aria-labelledby="confirmTitle">
      <div class="confirm-body">
        <div class="confirm-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 6h18"></path><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"></path>
            <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"></path>
          </svg>
        </div>
        <div style="flex:1;min-width:0;">
          <h3 id="confirmTitle" class="confirm-title">确认删除仓库</h3>
          <p id="confirmDesc" class="confirm-desc">删除后将移除该仓库的配置、已构建的分支调用图与 SCIP 索引（不会删除磁盘上的源码目录）。</p>
          <div id="confirmTarget" class="confirm-target"></div>
        </div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn" id="btnConfirmCancel">取消</button>
        <button type="button" class="btn btn-danger-solid" id="btnConfirmOk">确认删除</button>
      </div>
    </div>
  </div>

  <!-- Floating Toast Stack (replaces browser native alert) -->
  <div id="toastStack" class="toast-stack" aria-live="polite"></div>

<script>
let state = { repos: [], jobs: [], audit: [], summary: {}, schedule: {} };
let expandedRepos = new Set();
let editingRepoId = null;
let pendingDeleteRepoId = null;
let scipOnlyFilter = false;
let eventSource = null;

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

function fmtNum(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function getToken() {
  return sessionStorage.getItem('code_mcp_admin_token') || '';
}

function saveToken() {
  const val = document.getElementById('adminTokenInput').value.trim();
  sessionStorage.setItem('code_mcp_admin_token', val);
  loadOverview();
  connectSse();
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

async function api(urlPath, options = {}) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
  const tok = getToken();
  if (tok) headers['X-Admin-Token'] = tok;
  const res = await fetch(urlPath, Object.assign({}, options, { headers }));
  if (res.status === 401) {
    document.getElementById('authBox').classList.remove('hidden');
    throw new Error('需要有效的 ADMIN_TOKEN 才能访问管理接口');
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || '请求失败');
  document.getElementById('authBox').classList.add('hidden');
  return data;
}

async function loadOverview() {
  try {
    state = await api('/admin/api/overview');
    syncLangOptions();
    renderAll();
  } catch (err) {
    document.getElementById('reposTbody').innerHTML =
      '<tr><td colspan="4" class="empty-cell" style="color:var(--error);">' + esc(err.message) + '</td></tr>';
  }
}

function connectSse() {
  if (eventSource) eventSource.close();
  const tok = getToken();
  const url = '/admin/api/events' + (tok ? ('?token=' + encodeURIComponent(tok)) : '');
  eventSource = new EventSource(url);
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
    const idx = (state.jobs || []).findIndex(j => j.repoId === job.repoId);
    if (idx >= 0) state.jobs[idx] = job; else state.jobs.unshift(job);
    renderRepos();
    renderJobs();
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
}

function syncLangOptions() {
  const select = document.getElementById('filterLang');
  const prev = select.value;
  const langs = new Set();
  for (const r of state.repos || []) {
    for (const l of r.languages || []) langs.add(l);
  }
  const sorted = [...langs].sort();
  select.innerHTML = '<option value="">全部语言</option>' +
    sorted.map(l => '<option value="' + esc(l) + '">' + esc(l) + '</option>').join('');
  if (sorted.includes(prev)) select.value = prev;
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

  document.getElementById('railRepoCount').textContent = fmtNum(s.totalRepos ?? 0) + ' 个仓库在线托管';
  const navBadge = document.getElementById('navActiveBadge');
  navBadge.textContent = String(activeCount);
  navBadge.classList.toggle('subtle', activeCount === 0);

  renderRepos();
  renderJobs();
  renderAudit();
}

function renderRepos() {
  const q = (document.getElementById('filterInput').value || '').trim().toLowerCase();
  const prov = document.getElementById('filterProvider').value;
  const lang = document.getElementById('filterLang').value;
  const stFilter = document.getElementById('filterStatus').value;
  const totalCount = (state.repos || []).length;

  const list = (state.repos || []).filter(r => {
    if (scipOnlyFilter && !r.hasScipIndex) return false;
    if (prov && r.provider !== prov) return false;
    if (lang && !(r.languages || []).includes(lang)) return false;
    if (stFilter && classifyRepoStatus(r) !== stFilter) return false;
    if (!q) return true;
    return (
      r.id.toLowerCase().includes(q) ||
      (r.description || '').toLowerCase().includes(q) ||
      (r.languages || []).some(l => l.toLowerCase().includes(q))
    );
  });

  document.getElementById('repoCountCaption').textContent =
    '显示 ' + list.length + ' / ' + totalCount + ' 仓库' + (scipOnlyFilter ? ' (仅 SCIP L2)' : '');

  const tbody = document.getElementById('reposTbody');
  if (list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">' +
      (totalCount === 0 ? '暂无仓库，点击右上角「+ 手动录入仓库」开始配置' : '当前筛选条件下无匹配仓库') +
      '</td></tr>';
    return;
  }

  tbody.innerHTML = list.map(r => {
    const job = r.latestJob;
    const statusKind = classifyRepoStatus(r);
    const pct = job ? job.percent : (statusKind === 'completed' ? 100 : 0);
    const isExpanded = expandedRepos.has(r.id);

    const statusLabel = statusKind === 'active'
      ? ('进行中 · ' + pct + '%')
      : statusKind === 'failed'
        ? ('失败 · ' + pct + '%')
        : (job && job.noChanges)
          ? '无变更 · 已跳过'
          : statusKind === 'completed'
            ? ('已完成 · ' + pct + '%')
            : '未刷新 · 0%';
    const statusClass = statusKind === 'active'
      ? 'status-active'
      : statusKind === 'failed'
        ? 'status-err'
        : statusKind === 'completed'
          ? 'status-done'
          : 'status-idle';
    const fillClass = statusKind === 'failed' ? 'err' : (statusKind === 'completed' ? 'done' : '');

    const stepText = job
      ? job.currentStep
      : (statusKind === 'completed'
        ? ('全部 ' + r.indexedBranches.length + ' 个分支已索引')
        : (r.synced ? '尚未执行知识刷新' : '尚未同步到本地'));

    const rightCounter = (job && job.totalFiles > 0 && statusKind === 'active')
      ? (job.processedFiles + '/' + job.totalFiles + ' 文件')
      : ('HEAD ' + (r.headSha || '-'));

    const metaParts = [r.provider, r.visibility || 'private'].concat(r.languages || []).join(' · ');
    const wikiHref = safeHttpUrl(r.wikiUrl);
    const trackedPreview = (r.trackedBranches || []).slice(0, 3).join(', ') +
      ((r.trackedBranches || []).length > 3 ? ' ...' : '');

    const branchRows = (r.branches || []).map(b => {
      const idx = (r.indexedBranches || []).find(x => x.branch === b.name);
      const isIndexingThis = statusKind === 'active' && job && job.currentBranch === b.name;
      return '<tr>' +
        '<td>' +
          '<div style="display:flex;align-items:center;gap:6px;">' +
            '<span class="mono" style="font-weight:500;">' + esc(b.name) + '</span>' +
            (b.isDefault ? '<span class="pill-default">default</span>' : '') +
            (isIndexingThis ? '<span class="pill-indexing">tracked · 索引中</span>' : (b.isTracked && !b.isDefault ? '<span class="pill-tracked">tracked</span>' : '')) +
          '</div>' +
        '</td>' +
        '<td class="mono" style="color:var(--text-muted);">' + esc(b.sha) + '</td>' +
        '<td class="mono tabular">' + (idx ? fmtNum(idx.fileCount) : '-') + '</td>' +
        '<td class="mono tabular">' + (idx ? fmtNum(idx.symbolCount) : '-') + '</td>' +
        '<td class="mono tabular">' + (idx ? fmtNum(idx.callEdgeCount) : '-') + '</td>' +
        '<td class="mono tabular" style="color:' + (isIndexingThis ? 'var(--primary)' : 'var(--text-muted)') + ';">' +
          (isIndexingThis ? ('进行中 (' + pct + '%)') : (idx ? new Date(idx.indexedAt).toLocaleString() : '未索引')) +
        '</td>' +
      '</tr>';
    }).join('');

    return '<tr class="repo-row' + (isExpanded ? ' expanded' : '') + '">' +
      '<td>' +
        '<div class="repo-head">' +
          '<span class="repo-id">' + esc(r.id) + '</span>' +
          '<span class="meta-chip">' + esc(metaParts) + '</span>' +
          (r.hasScipIndex ? '<span class="scip-chip">SCIP L2</span>' : '') +
          (r.enabled === false ? '<span class="disabled-chip">已停用</span>' : '') +
          (wikiHref ? ('<a class="wiki-link" href="' + esc(wikiHref) + '" target="_blank" rel="noopener noreferrer"><span>Wiki</span><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" x2="21" y1="14" y2="3"></line></svg></a>') : '') +
        '</div>' +
        (r.description ? '<div class="repo-desc">' + esc(r.description) + '</div>' : '') +
      '</td>' +
      '<td>' +
        '<button type="button" class="branch-toggle tabular" data-action="toggle" data-repo-id="' + esc(r.id) + '">' +
          '<span>' + r.branchCount + ' 个分支 (已索引 ' + (r.indexedBranches || []).length + ')</span>' +
          '<span style="color:var(--text-muted);font-size:10px;">' + (isExpanded ? '▲' : '▼') + '</span>' +
        '</button>' +
        (trackedPreview ? '<div class="branch-preview">' + esc(trackedPreview) + '</div>' : '') +
      '</td>' +
      '<td class="prog-col">' +
        '<div class="prog-head">' +
          '<span class="' + statusClass + ' tabular">' + esc(statusLabel) + '</span>' +
          '<span class="mono tabular" style="font-size:11px;color:var(--text-muted);">' + esc(rightCounter) + '</span>' +
        '</div>' +
        '<div class="prog-track"><div class="prog-fill ' + fillClass + '" style="width:' + pct + '%;"></div></div>' +
        '<div class="prog-step' + (statusKind === 'failed' ? ' err' : '') + '">' + esc(stepText) + '</div>' +
      '</td>' +
      '<td class="actions-cell">' +
        '<div class="actions-group">' +
          '<button type="button" class="btn-xs" data-action="refresh" data-repo-id="' + esc(r.id) + '">刷新</button>' +
          '<button type="button" class="btn-xs subtle" data-action="edit" data-repo-id="' + esc(r.id) + '">编辑</button>' +
          '<button type="button" class="btn-xs danger" data-action="delete" data-repo-id="' + esc(r.id) + '">删除</button>' +
        '</div>' +
      '</td>' +
    '</tr>' +
    (isExpanded ? (
      '<tr class="subtable-row"><td colspan="4">' +
        '<div class="subtable-frame">' +
          '<table><thead><tr>' +
            '<th>分支名</th><th>Commit SHA</th><th>文件数</th><th>符号数</th><th>调用边</th><th>最近刷新时间</th>' +
          '</tr></thead><tbody>' +
            (branchRows || '<tr><td colspan="6" class="empty-cell">暂无分支信息，请先点击「刷新」同步仓库</td></tr>') +
          '</tbody></table>' +
        '</div>' +
      '</td></tr>'
    ) : '');
  }).join('');
}

function renderJobs() {
  const tbody = document.getElementById('jobsTbody');
  if (!state.jobs || state.jobs.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">暂无刷新记录</td></tr>';
    return;
  }
  tbody.innerHTML = state.jobs.slice(0, 12).map((j, idx) => {
    const isSkipped = j.state === 'completed' && j.noChanges;
    const cls = j.state === 'failed'
      ? 'status-err'
      : isSkipped
        ? 'status-idle'
        : (j.state === 'completed' ? 'status-done' : 'status-active');
    const stText = j.state === 'failed'
      ? ('失败 ' + j.percent + '%')
      : isSkipped
        ? '无变更(已跳过)'
        : (j.state === 'completed' ? '已更新 100%' : ('进行中 ' + j.percent + '%'));
    const timeStr = j.finishedAt ? new Date(j.finishedAt).toLocaleTimeString() : new Date(j.startedAt).toLocaleTimeString();
    return '<tr>' +
      '<td class="mono">' + esc(j.repoId) + ' <span style="color:var(--text-muted);font-size:11px;">' + esc(timeStr) + '</span></td>' +
      '<td class="mono" style="color:var(--text-muted);">' + esc(j.trigger) + (j.force ? ':force' : '') + '</td>' +
      '<td class="' + cls + ' tabular">' + stText + ' (' + j.completedBranches + '/' + j.totalBranches + ')</td>' +
      '<td style="text-align:right;"><button type="button" class="btn-link" data-job-idx="' + idx + '">查看详细日志 (' + (j.logs?.length || 0) + ')</button></td>' +
    '</tr>';
  }).join('');
}

function renderAudit() {
  const tbody = document.getElementById('auditTbody');
  if (!state.audit || state.audit.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">暂无审计记录</td></tr>';
    return;
  }
  tbody.innerHTML = state.audit.slice(0, 15).map(a =>
    '<tr>' +
      '<td class="mono tabular" style="color:var(--text-muted);">' + new Date(a.ts).toLocaleTimeString() + '</td>' +
      '<td class="mono">' + esc(a.userId) + '</td>' +
      '<td class="mono">' + esc(a.tool) + (a.repos && a.repos.length ? (' · ' + esc(a.repos.join(', '))) : '') + '</td>' +
      '<td style="text-align:right;white-space:nowrap;">' +
        '<span class="' + (a.allowed ? 'audit-ok' : 'audit-deny') + '">' + (a.allowed ? '允许' : '拒绝') + '</span>' +
        '<span class="mono tabular" style="margin-left:6px;color:var(--text-muted);">' + a.durationMs + ' ms</span>' +
      '</td>' +
    '</tr>'
  ).join('');
}

function toggleExpand(repoId) {
  if (expandedRepos.has(repoId)) expandedRepos.delete(repoId);
  else expandedRepos.add(repoId);
  renderRepos();
}

function showJobLogs(idx) {
  const job = (state.jobs || [])[idx];
  if (!job) return;
  document.getElementById('logModalTitle').textContent = '刷新详细日志 · #' + job.jobId + ' · ' + job.repoId;
  document.getElementById('logModalBody').textContent = (job.logs || []).join('\\n') || '(无日志)';
  document.getElementById('logModal').classList.add('open');
}

function openRepoModal(repoId = null) {
  editingRepoId = repoId;
  setFormError('');
  const repo = repoId ? (state.repos || []).find(r => r.id === repoId) : null;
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
  setFormError('');
  document.getElementById('repoModal').classList.remove('open');
}

function openDeleteConfirm(repoId) {
  pendingDeleteRepoId = repoId;
  document.getElementById('confirmTarget').textContent = repoId;
  document.getElementById('confirmModal').classList.add('open');
}

function closeDeleteConfirm() {
  pendingDeleteRepoId = null;
  document.getElementById('confirmModal').classList.remove('open');
}

async function submitRepoForm() {
  const id = document.getElementById('fId').value.trim();
  if (!id) {
    setFormError('请填写仓库唯一 ID（例如 trade/order-service）');
    document.getElementById('fId').focus();
    return;
  }
  setFormError('');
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
    const label = editingRepoId ? '仓库配置已更新并热生效' : '仓库已录入并热生效';
    closeRepoModal();
    showToast(label + '：' + id, 'success');
    await loadOverview();
  } catch (err) {
    setFormError(err.message);
  }
}

async function executeDeleteRepo() {
  const repoId = pendingDeleteRepoId;
  if (!repoId) return;
  closeDeleteConfirm();
  try {
    await api('/admin/api/repos?id=' + encodeURIComponent(repoId), { method: 'DELETE' });
    showToast('已删除仓库：' + repoId, 'success');
    await loadOverview();
  } catch (err) {
    showToast('删除失败：' + err.message, 'error');
  }
}

async function triggerRefresh(repoId, force) {
  try {
    await api('/admin/api/refresh', { method: 'POST', body: JSON.stringify({ repoId, force }) });
    await loadOverview();
  } catch (err) {
    showToast('触发刷新失败：' + err.message, 'error');
  }
}

async function triggerRefreshAll(force) {
  try {
    await api('/admin/api/refresh', { method: 'POST', body: JSON.stringify({ all: true, force }) });
    await loadOverview();
  } catch (err) {
    showToast('全量刷新失败：' + err.message, 'error');
  }
}

// Event bindings (no inline JS attribute interpolation, zero native alert/confirm)
document.getElementById('btnSaveToken').addEventListener('click', saveToken);
document.getElementById('btnAddRepo').addEventListener('click', () => openRepoModal());
document.getElementById('btnRefreshAll').addEventListener('click', () => triggerRefreshAll(false));
document.getElementById('btnCloseRepoModal').addEventListener('click', closeRepoModal);
document.getElementById('btnCancelRepoModal').addEventListener('click', closeRepoModal);
document.getElementById('btnSubmitRepo').addEventListener('click', submitRepoForm);
document.getElementById('btnConfirmCancel').addEventListener('click', closeDeleteConfirm);
document.getElementById('btnConfirmOk').addEventListener('click', executeDeleteRepo);
document.getElementById('btnCloseLogModal').addEventListener('click', () => {
  document.getElementById('logModal').classList.remove('open');
});

// Close custom modal cards when clicking backdrop or pressing Escape
['repoModal', 'logModal', 'confirmModal'].forEach((modalId) => {
  const el = document.getElementById(modalId);
  el.addEventListener('click', (ev) => {
    if (ev.target === el) {
      if (modalId === 'repoModal') closeRepoModal();
      else if (modalId === 'confirmModal') closeDeleteConfirm();
      else el.classList.remove('open');
    }
  });
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    closeRepoModal();
    closeDeleteConfirm();
    document.getElementById('logModal').classList.remove('open');
  }
});

document.getElementById('filterInput').addEventListener('input', renderRepos);
document.getElementById('filterProvider').addEventListener('change', renderRepos);
document.getElementById('filterLang').addEventListener('change', renderRepos);
document.getElementById('filterStatus').addEventListener('change', renderRepos);

document.querySelectorAll('.nav-item[data-nav]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.nav;
    document.querySelectorAll('.nav-item[data-nav]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    if (target === 'scip') {
      scipOnlyFilter = !scipOnlyFilter;
      if (!scipOnlyFilter) {
        btn.classList.remove('active');
        document.querySelector('.nav-item[data-nav="repos"]').classList.add('active');
      }
      renderRepos();
      document.getElementById('reposSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      scipOnlyFilter = false;
      renderRepos();
      const map = { repos: 'reposSection', tasks: 'tasksSection', audit: 'auditSection' };
      const el = document.getElementById(map[target]);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });
});

document.getElementById('reposTbody').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-action]');
  if (!btn) return;
  const repoId = btn.dataset.repoId;
  const action = btn.dataset.action;
  if (!repoId) return;
  if (action === 'toggle') toggleExpand(repoId);
  else if (action === 'refresh') triggerRefresh(repoId, false);
  else if (action === 'edit') openRepoModal(repoId);
  else if (action === 'delete') openDeleteConfirm(repoId);
});

document.getElementById('jobsTbody').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-job-idx]');
  if (!btn) return;
  showJobLogs(Number(btn.dataset.jobIdx));
});

loadOverview();
connectSse();
</script>
</body>
</html>`;
}
