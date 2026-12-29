/**
 * Self-contained Code MCP Web Service Portal (Clean Light Theme, zero external CDN dependencies):
 *  - Guest Read-Only Portal (default at `/` & `/admin`):
 *      1. 总览大盘 (overview): 6 KPIs + Normalized Repo Scale + Coverage/Health Donuts + SCIP L2 + Symbol Breakdown
 *      2. 仓库与分支 (repos): Read-only multi-branch catalog, live SSE progress, Jump to Knowledge Graph
 *      3. 代码知识图谱 (graph): Interactive Layered Code-Card Call Graph & File Dependency Graph
 *      4. MCP 接入指南 (connect): Self-service IDE/Agent config generator + Live Token ACL Tester + Tool Catalog
 *  - Admin Console (unlocked via HttpOnly Session Cookie login):
 *      - Unlocks repo onboarding/editing/deletion, manual/batch refresh, scheduler, logs
 *      5. MCP 权限审计 (audit): Admin-only security audit analytics & filterable request logs
 */
export function renderAdminUiHtml(_requiresAdminToken = false): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Code MCP 服务台 · 多仓库代码知识与接入平台</title>
  <style>
    :root {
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
      --indigo: #4F46E5;
      --indigo-soft: #EEF2FF;
      --teal: #0D9488;
      --teal-soft: #F0FDFA;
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
    button { appearance: none; -webkit-appearance: none; font-family: inherit; color: inherit; }
    ::selection { background: #DBEAFE; color: #1E3A8A; }
    a { color: var(--primary); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .hidden { display: none !important; }
    .mono { font-family: var(--font-mono); }
    .tabular { font-variant-numeric: tabular-nums; }

    /* Shell Layout */
    .shell { min-height: 100vh; width: 100%; display: flex; background: var(--surface); }

    .rail {
      width: 224px;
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
    .brand-title { font-size: 15px; font-weight: 700; line-height: 20px; color: var(--text); }
    .brand-sub { font-size: 11px; color: var(--text-muted); line-height: 14px; margin-top: 2px; }

    .nav-section-label {
      font-size: 11px; font-weight: 600; color: var(--text-muted);
      padding: 4px 10px 6px; letter-spacing: 0.04em;
    }
    .nav { display: flex; flex-direction: column; gap: 4px; }
    .nav-item {
      display: flex; align-items: center; gap: 10px;
      padding: 9px 10px; border-radius: var(--radius-sm);
      color: var(--text-secondary); font-size: 13px; font-weight: 500;
      cursor: pointer; border: 1px solid transparent; background: transparent;
      width: 100%; text-align: left; transition: background var(--t-fast), color var(--t-fast);
    }
    .nav-item:hover { background: var(--surface-subtle); color: var(--text); }
    .nav-item.active {
      background: var(--surface-active); color: var(--primary);
      font-weight: 600; border-color: var(--primary-border);
    }
    .nav-count {
      margin-left: auto; font-family: var(--font-mono); font-size: 11px; font-weight: 600;
      padding: 1px 6px; border-radius: 9999px;
      background: var(--surface-subtle); color: var(--text-muted);
      font-variant-numeric: tabular-nums;
    }
    .nav-item.active .nav-count { background: var(--primary); color: var(--on-primary); }

    .engine-card {
      padding: 12px; border-radius: var(--radius-md);
      background: var(--surface-low); border: 1px solid var(--border);
      display: flex; flex-direction: column; gap: 6px;
    }
    .role-card {
      padding: 12px; border-radius: var(--radius-md);
      background: var(--surface-low); border: 1px solid var(--border);
      display: flex; flex-direction: column; gap: 8px;
      margin-bottom: 10px;
    }
    .role-card.admin { background: #F4F7FF; border-color: var(--primary-border); }
    .role-head { display: flex; align-items: center; gap: 7px; font-size: 12px; font-weight: 600; color: var(--text); }
    .role-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: #94A3B8; }
    .role-card.admin .role-dot { background: #16A34A; }
    .role-sub { font-size: 11px; color: var(--text-muted); line-height: 16px; }
    .role-warn {
      font-size: 11px; line-height: 15px; color: var(--warning);
      background: var(--warning-bg); border: 1px solid var(--warning-border);
      padding: 5px 8px; border-radius: var(--radius-xs);
    }
    .role-pill {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 3px 10px; border-radius: 9999px;
      font-size: 11px; font-weight: 600;
      background: var(--surface-subtle); border: 1px solid var(--border); color: var(--text-secondary);
    }
    .role-pill.admin {
      background: var(--primary-soft); border-color: var(--primary-border); color: var(--primary);
    }
    .nav-divider { height: 1px; background: var(--border); margin: 12px 4px; }
    .nav-tag {
      margin-left: auto; font-size: 10px; font-weight: 600;
      padding: 1px 6px; border-radius: 9999px;
      background: var(--primary-soft); color: var(--primary); border: 1px solid var(--primary-border);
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

    .topbar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 12px; padding-bottom: 14px; border-bottom: 1px solid var(--border);
    }
    .topbar-left { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
    .page-title { margin: 0; font-size: 20px; font-weight: 700; line-height: 28px; letter-spacing: -0.02em; color: var(--text); }
    .page-desc { font-size: 12px; color: var(--text-muted); }
    .sse-pill {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 3px 10px; border-radius: 9999px;
      background: var(--success-bg); border: 1px solid var(--success-border);
      color: var(--success); font-size: 12px; font-weight: 500;
    }
    .sse-pill.offline { background: var(--warning-bg); border-color: var(--warning-border); color: var(--warning); }
    .sse-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
    .topbar-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }

    /* Buttons */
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
      border: 1px solid var(--border-strong); cursor: pointer;
      transition: background var(--t-fast), border-color var(--t-fast), color var(--t-fast);
      white-space: nowrap;
    }
    .btn-xs:hover { background: var(--surface-subtle); border-color: var(--primary); color: var(--primary); }
    .btn-xs.accent {
      background: var(--primary-soft); color: var(--primary); border-color: var(--primary-border); font-weight: 600;
    }
    .btn-xs.accent:hover { background: var(--primary); color: #FFFFFF; border-color: var(--primary); }
    .btn-xs.subtle { color: var(--text-secondary); }
    .btn-xs.subtle:hover { color: var(--text); border-color: #9CA3AF; }
    .btn-xs.danger { background: var(--surface-card); color: var(--error); border-color: var(--error-border); }
    .btn-xs.danger:hover { background: var(--error-bg); border-color: var(--error); color: var(--error); }
    .btn-danger-solid {
      background: var(--error); border-color: var(--error); color: #FFFFFF; font-weight: 600; padding: 7px 14px;
    }
    .btn-danger-solid:hover { background: #991B1B; border-color: #991B1B; color: #FFFFFF; }

    /* Auth Bar */
    .auth-bar {
      display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
      padding: 10px 14px; border-radius: var(--radius-md);
      background: var(--warning-bg); border: 1px solid var(--warning-border);
      color: var(--warning); font-size: 12px; font-weight: 500;
    }

    /* Views */
    .view-pane { display: flex; flex-direction: column; gap: 18px; }

    /* KPI Strip */
    .metrics-grid { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 12px; }
    .metrics-grid-4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
    @media (max-width: 1180px) { .metrics-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
    @media (max-width: 760px) {
      .metrics-grid, .metrics-grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .rail { display: none; }
    }
    .metric-card {
      background: var(--surface-card); border: 1px solid var(--border);
      border-radius: var(--radius-md); padding: 14px 16px;
      box-shadow: var(--shadow-xs); display: flex; flex-direction: column; gap: 6px;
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
    .metric-val.error { color: var(--error); }
    .metric-sub { font-size: 11px; color: var(--primary); font-weight: 600; }

    /* Panels & Charts Grid */
    .panel {
      background: var(--surface-card); border: 1px solid var(--border);
      border-radius: var(--radius-md); box-shadow: var(--shadow-sm);
      display: flex; flex-direction: column; overflow: hidden;
    }
    .panel-head {
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      padding: 12px 16px; border-bottom: 1px solid var(--border);
    }
    .panel-title { margin: 0; font-size: 14px; font-weight: 600; color: var(--text); }
    .panel-caption { font-size: 11px; color: var(--text-muted); margin-top: 2px; }
    .panel-body { padding: 16px; flex: 1; display: flex; flex-direction: column; }
    .panel-head-right { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
    .inline-legend { display: inline-flex; align-items: center; gap: 10px; font-size: 11px; color: var(--text-secondary); }
    .inline-legend span { display: inline-flex; align-items: center; gap: 5px; }

    .charts-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; align-items: stretch; }
    @media (max-width: 1080px) { .charts-grid { grid-template-columns: 1fr; } }

    /* Overview Bar Chart & Donut Charts */
    .bar-list { display: flex; flex-direction: column; gap: 9px; }
    .repo-rank-list { gap: 6px; max-height: 296px; overflow-y: auto; padding-right: 4px; }
    .bar-item {
      display: flex; flex-direction: column; gap: 5px;
      padding: 7px 10px; border-radius: var(--radius-sm);
      border: 1px solid transparent;
      cursor: pointer; transition: background var(--t-fast), border-color var(--t-fast);
    }
    .bar-item:hover { background: var(--surface-low); border-color: var(--border); }
    .bar-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; }
    .bar-left { display: flex; align-items: center; gap: 7px; min-width: 0; flex: 1; }
    .rank-num {
      width: 20px; height: 20px; border-radius: 5px; flex-shrink: 0;
      display: inline-flex; align-items: center; justify-content: center;
      background: var(--surface-subtle); color: var(--text-muted);
      font-family: var(--font-mono); font-size: 11px; font-weight: 600;
    }
    .rank-num.top { background: var(--primary-soft); color: var(--primary); }
    .bar-name { font-family: var(--font-mono); font-weight: 600; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .bar-nums { font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
    .bar-tracks { display: flex; flex-direction: column; gap: 3px; padding-left: 27px; }
    .bar-track { height: 5px; background: var(--surface-subtle); border-radius: 9999px; overflow: hidden; display: flex; gap: 2px; }
    .bar-seg-sym { background: var(--primary); height: 100%; border-radius: 9999px; transition: width 260ms ease-out; }
    .bar-seg-edge { background: #10B981; height: 100%; border-radius: 9999px; transition: width 260ms ease-out; }
    .scip-chip-xs {
      padding: 0 5px; border-radius: 4px; flex-shrink: 0;
      background: var(--success-bg); border: 1px solid var(--success-border);
      color: var(--success); font-family: var(--font-mono); font-size: 10px; font-weight: 600; line-height: 17px;
    }

    .overview-health-body { display: flex; flex-direction: column; justify-content: space-between; gap: 14px; flex: 1; }
    .donut-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    @media (max-width: 640px) { .donut-grid { grid-template-columns: 1fr; } }
    .donut-card {
      display: flex; align-items: center; gap: 14px;
      padding: 14px 16px; border-radius: var(--radius-sm);
      background: var(--surface-low); border: 1px solid var(--border);
    }
    .donut-svg { width: 88px; height: 88px; flex-shrink: 0; }
    .donut-legend { display: flex; flex-direction: column; gap: 6px; font-size: 12px; flex: 1; min-width: 0; }
    .legend-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--text-secondary); }
    .legend-row-left { display: flex; align-items: center; gap: 6px; min-width: 0; white-space: nowrap; }
    .legend-row b { font-family: var(--font-mono); font-variant-numeric: tabular-nums; color: var(--text); }
    .legend-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }

    .scip-coverage-box {
      padding: 12px 14px; border-radius: var(--radius-sm);
      background: var(--surface-low); border: 1px solid var(--border);
      display: flex; flex-direction: column; gap: 10px;
    }
    .scip-cov-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; }
    .scip-cov-title { font-weight: 600; color: var(--text); }
    .scip-cov-ratio { font-family: var(--font-mono); font-size: 12px; font-weight: 600; color: var(--success); font-variant-numeric: tabular-nums; }
    .seg-bar { display: flex; height: 8px; border-radius: 9999px; overflow: hidden; background: #E2E8F0; gap: 2px; }
    .seg-bar-l2 { background: #16A34A; height: 100%; transition: width 260ms ease-out; }
    .seg-bar-l1 { background: #3B82F6; height: 100%; transition: width 260ms ease-out; }
    .scip-cov-meta { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; font-size: 11px; color: var(--text-muted); }
    .scip-repo-chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .scip-repo-chip {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 2px 8px; border-radius: 9999px;
      background: var(--surface-card); border: 1px solid var(--success-border);
      color: var(--text); font-family: var(--font-mono); font-size: 11px;
      cursor: pointer; transition: border-color var(--t-fast), background var(--t-fast);
    }
    .scip-repo-chip:hover { background: var(--success-bg); border-color: var(--success); color: var(--success); }
    .scip-repo-chip .vtag { color: var(--success); font-weight: 600; }

    .kind-bar-row { display: flex; align-items: center; gap: 10px; font-size: 12px; }
    .kind-label { width: 82px; font-family: var(--font-mono); color: var(--text-secondary); font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .kind-track { flex: 1; height: 8px; background: var(--surface-subtle); border-radius: 9999px; overflow: hidden; }
    .kind-fill { height: 100%; border-radius: 9999px; }
    .kind-val { width: 96px; text-align: right; font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); white-space: nowrap; font-variant-numeric: tabular-nums; }

    .health-kv-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin-bottom: 12px; }
    .health-kv {
      padding: 10px 12px; border-radius: var(--radius-sm);
      background: var(--surface-low); border: 1px solid var(--border);
    }
    .health-k { font-size: 11px; color: var(--text-muted); }
    .health-v { font-family: var(--font-mono); font-size: 15px; font-weight: 700; color: var(--text); margin-top: 2px; font-variant-numeric: tabular-nums; }
    .empty-inset {
      flex: 1; min-height: 112px; display: flex; align-items: center; justify-content: center;
      text-align: center; padding: 14px; border-radius: var(--radius-sm);
      border: 1px dashed var(--border-strong); background: var(--surface-low);
      font-size: 12px; color: var(--text-muted);
    }

    /* Inputs & Tables */
    .toolbar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--border);
      background: var(--surface-card);
    }
    .toolbar-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; flex: 1; min-width: 0; }
    .search-wrap { position: relative; width: 260px; max-width: 100%; }
    .search-icon { position: absolute; left: 10px; top: 50%; transform: translateY(-50%); color: var(--text-muted); pointer-events: none; }
    .input, .select {
      background: var(--surface-card); color: var(--text);
      border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
      padding: 6px 10px; font-family: var(--font-body); font-size: 12px; line-height: 18px;
      transition: border-color var(--t-fast), box-shadow var(--t-fast);
    }
    .input:focus, .select:focus { outline: none; border-color: var(--primary); box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12); }
    .input.with-icon { width: 100%; padding-left: 32px; }
    .input::placeholder { color: #9CA3AF; }

    .toggle-pill {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 5px 11px; border-radius: var(--radius-sm);
      border: 1px solid var(--border-strong); background: var(--surface-card);
      color: var(--text-secondary); font-size: 12px; font-weight: 500; cursor: pointer;
    }
    .toggle-pill.active {
      background: var(--primary-soft); border-color: var(--primary-border); color: var(--primary); font-weight: 600;
    }

    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; text-align: left; }
    thead tr { background: var(--surface-low); border-bottom: 1px solid var(--border); }
    th { padding: 9px 16px; font-size: 12px; font-weight: 600; color: var(--text-secondary); white-space: nowrap; }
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
      background: var(--error-bg); color: var(--error); font-size: 11px; font-weight: 600;
    }
    .branch-toggle {
      display: inline-flex; align-items: center; gap: 6px;
      background: var(--surface-subtle); border: 1px solid var(--border);
      padding: 4px 9px; border-radius: var(--radius-xs);
      color: var(--text); cursor: pointer; font-size: 12px; font-weight: 500;
    }
    .branch-toggle:hover { background: var(--primary-soft); border-color: var(--primary-border); color: var(--primary); }
    .branch-preview { font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); margin-top: 5px; }

    .prog-col { min-width: 220px; width: 250px; }
    .prog-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 5px; font-size: 12px; }
    .status-active { color: var(--primary); font-weight: 600; }
    .status-done { color: var(--success); font-weight: 600; }
    .status-err { color: var(--error); font-weight: 600; }
    .status-idle { color: var(--text-muted); font-weight: 500; }
    .prog-track { width: 100%; height: 6px; border-radius: 9999px; background: #E5E7EB; overflow: hidden; }
    .prog-fill { height: 100%; border-radius: 9999px; background: var(--primary); transition: width 260ms ease-out; }
    .prog-fill.done { background: #22C55E; }
    .prog-fill.err { background: #EF4444; }
    .prog-step { font-size: 11px; color: var(--text-muted); margin-top: 5px; word-break: break-word; }
    .prog-step.err { color: var(--error); }

    .actions-cell { text-align: right; white-space: nowrap; }
    .actions-group { display: inline-flex; align-items: center; gap: 6px; }

    tr.subtable-row { background: var(--surface-low); }
    tr.subtable-row > td { padding: 12px 20px; border-bottom: 1px solid var(--border); }
    .subtable-frame {
      border-radius: var(--radius-sm); border: 1px solid var(--border);
      background: var(--surface-card); overflow: hidden; box-shadow: var(--shadow-xs);
    }
    .subtable-frame thead tr { background: var(--surface-subtle); }
    .subtable-frame th { padding: 7px 12px; font-size: 11px; }
    .subtable-frame td { padding: 8px 12px; font-size: 12px; vertical-align: middle; }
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

    /* Knowledge Graph Workbench (Tab 3) */
    .seg-group {
      display: inline-flex; border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
      overflow: hidden; background: var(--surface-subtle);
    }
    .seg-btn {
      padding: 5px 11px; font-size: 12px; font-weight: 500; border: none;
      background: transparent; color: var(--text-secondary); cursor: pointer;
    }
    .seg-btn.active { background: var(--surface-card); color: var(--primary); font-weight: 600; box-shadow: var(--shadow-xs); }

    .graph-workspace {
      display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 16px;
      align-items: stretch;
    }
    @media (max-width: 1100px) { .graph-workspace { grid-template-columns: 1fr; } }

    .graph-stage {
      position: relative; min-height: 580px; height: calc(100vh - 250px);
      background-color: #FCFDFE;
      background-image: radial-gradient(#DCE2EE 1px, transparent 1px);
      background-size: 18px 18px;
      border: 1px solid var(--border); border-radius: var(--radius-md);
      box-shadow: var(--shadow-sm); overflow: hidden;
      user-select: none;
    }
    .graph-svg { width: 100%; height: 100%; display: block; cursor: grab; }
    .graph-svg.dragging { cursor: grabbing; }
    .graph-controls {
      position: absolute; left: 14px; bottom: 14px;
      display: flex; align-items: center; gap: 6px;
      background: rgba(255, 255, 255, 0.94); border: 1px solid var(--border);
      padding: 5px 7px; border-radius: var(--radius-sm); box-shadow: var(--shadow-sm);
    }
    .graph-legend {
      position: absolute; right: 14px; bottom: 14px;
      display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
      background: rgba(255, 255, 255, 0.94); border: 1px solid var(--border);
      padding: 6px 12px; border-radius: var(--radius-sm); box-shadow: var(--shadow-sm);
      font-size: 11px; color: var(--text-secondary);
    }
    .graph-stats-pill {
      position: absolute; left: 14px; top: 14px;
      background: rgba(255, 255, 255, 0.94); border: 1px solid var(--border);
      padding: 5px 10px; border-radius: var(--radius-sm); box-shadow: var(--shadow-xs);
      font-family: var(--font-mono); font-size: 11px; color: var(--text-secondary);
    }
    .graph-empty {
      position: absolute; inset: 0; display: flex; flex-direction: column;
      align-items: center; justify-content: center; gap: 10px;
      color: var(--text-muted); text-align: center; padding: 24px;
      background: rgba(252, 253, 254, 0.85);
    }

    .inspector {
      display: flex; flex-direction: column;
      min-height: 580px; height: calc(100vh - 250px);
      background: var(--surface-card); border: 1px solid var(--border);
      border-radius: var(--radius-md); box-shadow: var(--shadow-sm); overflow: hidden;
    }
    .inspector-tabs {
      display: flex; border-bottom: 1px solid var(--border); background: var(--surface-low);
    }
    .inspector-tab {
      flex: 1; padding: 10px 8px; font-size: 12px; font-weight: 500;
      border: none; border-bottom: 2px solid transparent; background: transparent;
      color: var(--text-secondary); cursor: pointer;
    }
    .inspector-tab.active {
      color: var(--primary); font-weight: 600; border-bottom-color: var(--primary); background: var(--surface-card);
    }
    .inspector-body { flex: 1; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 12px; }

    .node-card-title { font-family: var(--font-mono); font-size: 14px; font-weight: 700; color: var(--text); word-break: break-all; }
    .node-sig {
      font-family: var(--font-mono); font-size: 11px; line-height: 17px;
      background: var(--surface-low); border: 1px solid var(--border);
      border-radius: var(--radius-xs); padding: 8px 10px; color: var(--text-secondary);
      word-break: break-all;
    }
    .rel-section-title { font-size: 11px; font-weight: 600; color: var(--text-muted); margin-bottom: 6px; text-transform: uppercase; letter-spacing: 0.03em; }
    .rel-list { display: flex; flex-direction: column; gap: 5px; }
    .rel-item {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 7px 9px; border-radius: var(--radius-xs);
      border: 1px solid var(--border); background: var(--surface-card);
      cursor: pointer; text-align: left; width: 100%;
      transition: background var(--t-fast), border-color var(--t-fast);
    }
    .rel-item:hover { background: var(--primary-soft); border-color: var(--primary-border); }
    .rel-name { font-family: var(--font-mono); font-size: 12px; font-weight: 600; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .rel-meta { font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); white-space: nowrap; }

    .kind-badge {
      display: inline-block; padding: 1px 7px; border-radius: var(--radius-xs);
      font-family: var(--font-mono); font-size: 11px; font-weight: 600;
    }
    .kind-class, .kind-interface { background: var(--indigo-soft); color: var(--indigo); }
    .kind-method, .kind-function { background: var(--primary-soft); color: var(--primary); }
    .kind-struct, .kind-enum, .kind-namespace { background: var(--teal-soft); color: var(--teal); }
    .kind-file { background: var(--success-bg); color: var(--success); }
    .kind-external { background: var(--surface-subtle); color: var(--text-muted); }

    /* Audit */
    .audit-ok { padding: 2px 7px; border-radius: var(--radius-xs); background: var(--success-bg); color: var(--success); font-size: 11px; font-weight: 600; }
    .audit-deny { padding: 2px 7px; border-radius: var(--radius-xs); background: var(--error-bg); color: var(--error); font-size: 11px; font-weight: 600; }
    .empty-cell { text-align: center; color: var(--text-muted); padding: 28px 14px !important; }

    /* Modals & Toasts */
    .modal-backdrop {
      position: fixed; inset: 0; background: rgba(15, 23, 42, 0.45);
      display: none; align-items: center; justify-content: center; z-index: 60;
      padding: 16px; backdrop-filter: blur(2px);
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      width: 560px; max-width: 100%; max-height: 90vh; overflow-y: auto;
      background: var(--surface-card); border: 1px solid var(--border);
      border-radius: var(--radius-lg); padding: 22px; box-shadow: var(--shadow-modal);
    }
    .modal-sm { width: 440px; }
    .modal-head {
      display: flex; align-items: center; justify-content: space-between;
      padding-bottom: 12px; border-bottom: 1px solid var(--border); margin-bottom: 16px;
    }
    .modal-title { margin: 0; font-size: 16px; font-weight: 700; color: var(--text); }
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
    .form-error {
      margin-bottom: 12px; padding: 9px 12px; border-radius: var(--radius-sm);
      background: var(--error-bg); border: 1px solid var(--error-border);
      color: var(--error); font-size: 12px; font-weight: 500;
    }
    .inferred-hint {
      margin-top: 6px; font-size: 11px; color: var(--text-muted);
      display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
    }
    .inferred-badge {
      padding: 1px 7px; border-radius: var(--radius-xs);
      background: var(--primary-soft); border: 1px solid var(--primary-border);
      color: var(--primary); font-family: var(--font-mono); font-weight: 600;
    }
    .url-row { display: flex; gap: 8px; align-items: center; }
    .url-row .input { flex: 1; min-width: 0; }
    .detect-msg { font-size: 11px; color: var(--text-muted); }
    .detect-msg.ok { color: var(--success); }
    .detect-msg.err { color: var(--warning); }

    /* Searchable Multi-Select Branch Dropdown */
    .multi-select { position: relative; }
    .multi-trigger {
      min-height: 36px; width: 100%;
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 5px 10px; border-radius: var(--radius-sm);
      border: 1px solid var(--border-strong); background: var(--surface-card);
      cursor: pointer; text-align: left;
      transition: border-color var(--t-fast), box-shadow var(--t-fast);
    }
    .multi-trigger:hover { border-color: #9CA3AF; }
    .multi-trigger.open { border-color: var(--primary); box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12); }
    .multi-chips { display: flex; flex-wrap: wrap; gap: 5px; flex: 1; min-width: 0; align-items: center; }
    .branch-chip {
      display: inline-flex; align-items: center; gap: 4px;
      padding: 2px 7px; border-radius: var(--radius-xs);
      background: var(--primary-soft); border: 1px solid var(--primary-border);
      color: var(--primary); font-family: var(--font-mono); font-size: 11px; font-weight: 600;
    }
    .branch-chip.default-chip {
      background: var(--success-bg); border-color: var(--success-border); color: var(--success);
    }
    .chip-remove {
      border: none; background: transparent; color: inherit; cursor: pointer;
      padding: 0 2px; font-size: 13px; line-height: 1; opacity: 0.75;
    }
    .chip-remove:hover { opacity: 1; }
    .multi-menu {
      margin-top: 6px; border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm); background: var(--surface-card);
      box-shadow: 0 12px 28px rgba(15, 23, 42, 0.12); overflow: hidden;
    }
    .multi-menu-head {
      padding: 8px; border-bottom: 1px solid var(--border); background: var(--surface-low);
      display: flex; flex-direction: column; gap: 7px;
    }
    .multi-quick-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; }
    .multi-list { max-height: 180px; overflow-y: auto; padding: 4px; }
    .multi-opt {
      display: flex; align-items: center; gap: 8px;
      padding: 6px 8px; border-radius: var(--radius-xs);
      cursor: pointer; font-size: 12px; color: var(--text);
    }
    .multi-opt:hover { background: var(--surface-subtle); }
    .multi-opt-name { font-family: var(--font-mono); flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .multi-empty { padding: 14px 10px; text-align: center; font-size: 12px; color: var(--text-muted); }
    .toast-stack {
      position: fixed; top: 18px; right: 20px; z-index: 90;
      display: flex; flex-direction: column; gap: 8px; max-width: 380px; pointer-events: none;
    }
    .toast-card {
      pointer-events: auto; display: flex; align-items: flex-start; gap: 10px;
      padding: 11px 14px; border-radius: var(--radius-md);
      background: var(--surface-card); border: 1px solid var(--border);
      box-shadow: 0 10px 30px rgba(15, 23, 42, 0.14); font-size: 13px; color: var(--text);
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
    .toast-close { background: transparent; border: none; color: var(--text-muted); cursor: pointer; font-size: 15px; line-height: 1; padding: 0 2px; }
    .toast-close:hover { color: var(--text); }
    @keyframes toastIn { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: translateY(0); } }

    /* MCP Self-Service Onboarding View */
    .connect-hero {
      background: linear-gradient(135deg, #FFFFFF 0%, #F4F7FF 100%);
      border: 1px solid var(--primary-border); border-radius: var(--radius-md);
      padding: 16px 20px; box-shadow: var(--shadow-sm);
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 14px;
    }
    .connect-endpoint-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 6px; }
    .endpoint-pill {
      display: inline-flex; align-items: center; gap: 8px;
      padding: 6px 12px; border-radius: var(--radius-sm);
      background: var(--surface-card); border: 1px solid var(--border-strong);
      font-family: var(--font-mono); font-size: 13px; font-weight: 600; color: var(--primary);
    }
    .connect-meta-pills { display: flex; flex-wrap: wrap; gap: 8px; }
    .connect-meta-pill {
      padding: 4px 10px; border-radius: 9999px; font-size: 11px; font-weight: 500;
      background: var(--surface-card); border: 1px solid var(--border); color: var(--text-secondary);
    }
    .connect-grid { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr); gap: 16px; align-items: stretch; }
    @media (max-width: 1080px) { .connect-grid { grid-template-columns: 1fr; } }
    .code-box-wrap { position: relative; margin-top: 10px; }
    .code-box {
      margin: 0; padding: 14px 16px; border-radius: var(--radius-sm);
      background: #0F172A; color: #E2E8F0;
      font-family: var(--font-mono); font-size: 12px; line-height: 19px;
      overflow-x: auto; white-space: pre; min-height: 185px;
      border: 1px solid #1E293B;
    }
    .code-copy-btn {
      position: absolute; top: 10px; right: 10px;
      padding: 4px 10px; border-radius: var(--radius-xs);
      background: rgba(255, 255, 255, 0.12); border: 1px solid rgba(255, 255, 255, 0.22);
      color: #F8FAFC; font-size: 11px; font-weight: 500; cursor: pointer;
    }
    .code-copy-btn:hover { background: rgba(37, 99, 235, 0.85); border-color: #60A5FA; }
    .connect-hint {
      margin-top: 10px; padding: 9px 12px; border-radius: var(--radius-sm);
      background: var(--surface-low); border: 1px solid var(--border);
      font-size: 12px; color: var(--text-secondary);
    }
    .token-test-row { display: flex; gap: 8px; align-items: center; }
    .token-test-row .input { flex: 1; min-width: 0; }
    .token-result-card {
      margin-top: 12px; padding: 14px; border-radius: var(--radius-sm);
      border: 1px solid var(--border); background: var(--surface-low);
      display: flex; flex-direction: column; gap: 10px; flex: 1;
    }
    .token-result-card.ok { background: #F0FDF4; border-color: var(--success-border); }
    .token-result-card.err { background: #FEF2F2; border-color: var(--error-border); }
    .token-stat-row { display: flex; flex-wrap: wrap; gap: 8px; font-size: 12px; }
    .token-stat-pill {
      padding: 3px 9px; border-radius: var(--radius-xs);
      background: var(--surface-card); border: 1px solid var(--border);
      font-family: var(--font-mono); font-size: 11px; color: var(--text);
    }
    .tools-catalog-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
    @media (max-width: 860px) { .tools-catalog-grid { grid-template-columns: 1fr; } }
    .tool-doc-card {
      padding: 10px 12px; border-radius: var(--radius-sm);
      background: var(--surface-low); border: 1px solid var(--border);
      display: flex; flex-direction: column; gap: 4px;
    }
    .tool-doc-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .tool-doc-name { font-family: var(--font-mono); font-size: 12.5px; font-weight: 600; color: var(--primary); }
    .tool-doc-desc { font-size: 12px; color: var(--text-secondary); line-height: 17px; }
    .login-emblem {
      width: 38px; height: 38px; border-radius: 10px;
      background: var(--primary-soft); border: 1px solid var(--primary-border);
      color: var(--primary); display: flex; align-items: center; justify-content: center; flex-shrink: 0;
    }
  </style>
</head>
<body>
  <div class="shell">
    <!-- Left Navigation Rail: Role-Aware Web Service Portal -->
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
            <div class="brand-sub">研发代码知识服务台</div>
          </div>
        </div>

        <div class="nav-section-label">研发服务台</div>
        <nav class="nav" aria-label="主导航">
          <button type="button" class="nav-item active" data-view="overview">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M3 3v18h18"></path><path d="m19 9-5 5-4-4-3 3"></path>
            </svg>
            <span>总览大盘</span>
          </button>
          <button type="button" class="nav-item" data-view="repos">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect width="7" height="7" x="3" y="3" rx="1"></rect><rect width="7" height="7" x="14" y="3" rx="1"></rect><rect width="7" height="7" x="14" y="14" rx="1"></rect><rect width="7" height="7" x="3" y="14" rx="1"></rect>
            </svg>
            <span>仓库与分支</span>
            <span id="navRepoCount" class="nav-count">0</span>
          </button>
          <button type="button" class="nav-item" data-view="graph">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="6" cy="6" r="3"></circle><circle cx="18" cy="6" r="3"></circle><circle cx="12" cy="18" r="3"></circle>
              <line x1="8.5" y1="7.5" x2="10.8" y2="15.3"></line><line x1="15.5" y1="7.5" x2="13.2" y2="15.3"></line><line x1="9" y1="6" x2="15" y2="6"></line>
            </svg>
            <span>代码知识图谱</span>
          </button>
          <button type="button" class="nav-item" data-view="connect">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path>
              <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path>
            </svg>
            <span>MCP 接入指南</span>
            <span class="nav-tag">自助</span>
          </button>
        </nav>

        <div id="adminNavSection" class="hidden">
          <div class="nav-divider"></div>
          <div class="nav-section-label">系统管理</div>
          <nav class="nav" aria-label="管理员导航">
            <button type="button" class="nav-item" data-view="audit">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"></path>
              </svg>
              <span>MCP 权限审计</span>
              <span id="navAuditCount" class="nav-count">0</span>
            </button>
          </nav>
        </div>
      </div>

      <div>
        <div id="roleCard" class="role-card">
          <div class="role-head">
            <span class="role-dot"></span>
            <span id="roleCardTitle">游客视角 · 只读</span>
          </div>
          <div id="roleCardSub" class="role-sub">免登浏览总览、知识图谱与接入指南</div>
          <div id="roleDefaultPwdWarn" class="role-warn hidden">当前使用默认密码，建议在 .env 中设置强密码 ADMIN_PASSWORD</div>
          <button type="button" class="btn-xs accent" id="btnRailLogin" style="width:100%;">管理员登录</button>
          <button type="button" class="btn-xs subtle hidden" id="btnRailLogout" style="width:100%;">退出管理模式</button>
        </div>

        <div class="engine-card">
          <div class="engine-row">
            <span style="color:var(--text-secondary);font-weight:500;">索引引擎</span>
            <span class="engine-ver">v0.1.0</span>
          </div>
          <div id="railRepoCount" style="font-size:12px;color:var(--text);">0 个仓库在线托管 · SQLite WAL</div>
          <div class="engine-links">
            <a href="/healthz" target="_blank" rel="noopener noreferrer">Healthz</a>
            <a href="/metrics" target="_blank" rel="noopener noreferrer">Metrics</a>
          </div>
        </div>
      </div>
    </aside>

    <!-- Main Workspace -->
    <main class="main">
      <!-- Top Header Bar -->
      <header class="topbar">
        <div class="topbar-left">
          <div>
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              <h1 id="viewTitle" class="page-title">Code MCP 服务台 · 总览大盘</h1>
              <div id="ssePill" class="sse-pill">
                <span class="sse-dot"></span>
                <span id="sseText">实时同步已连接</span>
              </div>
              <span id="roleBadge" class="role-pill">游客只读</span>
            </div>
            <div id="viewSubtitle" class="page-desc">多仓库代码知识、调用图谱、索引覆盖率与并发底座实时监控</div>
          </div>
        </div>

        <div class="topbar-actions">
          <!-- Guest Actions -->
          <div id="guestTopActions" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn" id="btnQuickConnect">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path>
                <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path>
              </svg>
              <span>快速接入 MCP</span>
            </button>
            <button type="button" class="btn btn-primary" id="btnTopLogin">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"></path>
              </svg>
              <span>管理员登录</span>
            </button>
          </div>
          <!-- Admin Actions -->
          <div id="adminTopActions" class="hidden" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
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
            <button type="button" class="btn" id="btnTopLogout">退出管理</button>
          </div>
        </div>
      </header>

      <!-- ===================== VIEW 1: 总览大盘 ===================== -->
      <section id="view-overview" class="view-pane">
        <div class="metrics-grid">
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
              <span id="kpiActiveHint" class="metric-sub hidden">解析中</span>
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
        </div>

        <div class="charts-grid">
          <!-- Chart 1: Repo Knowledge Scale Bar Chart -->
          <div class="panel">
            <div class="panel-head">
              <div>
                <h2 class="panel-title">各仓库代码知识规模排行</h2>
                <div class="panel-caption">按符号数与调用边分别归一化展示（点击任意仓库直达知识图谱）</div>
              </div>
              <div class="panel-head-right">
                <div class="inline-legend">
                  <span><i class="legend-dot" style="background:var(--primary);"></i>符号数</span>
                  <span><i class="legend-dot" style="background:#10B981;"></i>调用边</span>
                </div>
                <button type="button" class="btn-xs subtle" id="btnGoReposFromOverview">管理仓库</button>
              </div>
            </div>
            <div id="chartRepoBars" class="panel-body"></div>
          </div>

          <!-- Chart 2: Coverage & Status Donuts -->
          <div class="panel">
            <div class="panel-head">
              <div>
                <h2 class="panel-title">索引覆盖率与健康分布</h2>
                <div class="panel-caption">已追踪分支覆盖度、仓库同步状态与 SCIP L2 精准度总览</div>
              </div>
            </div>
            <div id="chartDonuts" class="panel-body"></div>
          </div>

          <!-- Chart 3: Symbol Kind Breakdown -->
          <div class="panel">
            <div class="panel-head">
              <div>
                <h2 class="panel-title">代码符号类型分布（SQLite WAL 聚合）</h2>
                <div class="panel-caption">跨全部已索引仓库与分支的 Class / Method / Function / Struct 结构分布</div>
              </div>
            </div>
            <div id="chartSymbolKinds" class="panel-body"></div>
          </div>

          <!-- Chart 4: High-Concurrency Runtime & MCP Tool Calls -->
          <div class="panel">
            <div class="panel-head">
              <div>
                <h2 class="panel-title">高并发底座与 MCP 工具调用分布</h2>
                <div class="panel-caption">LRU 内容缓存、Singleflight 鉴权合并与高频工具观测</div>
              </div>
            </div>
            <div id="chartRuntime" class="panel-body"></div>
          </div>
        </div>
      </section>

      <!-- ===================== VIEW 2: 仓库与分支 ===================== -->
      <section id="view-repos" class="view-pane hidden">
        <div class="panel">
          <div class="toolbar">
            <div class="toolbar-filters">
              <div class="search-wrap">
                <svg class="search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.3-4.3"></path>
                </svg>
                <input id="filterInput" class="input with-icon" type="text" placeholder="按仓库 ID 过滤..." />
              </div>
              <select id="filterStatus" class="select" aria-label="状态筛选">
                <option value="">全部状态</option>
                <option value="active">进行中</option>
                <option value="completed">已完成</option>
                <option value="failed">失败</option>
                <option value="idle">未刷新</option>
              </select>
              <button type="button" id="btnScipFilter" class="toggle-pill">仅看 SCIP L2 仓库</button>
            </div>
            <span id="repoCountCaption" class="mono tabular" style="font-size:12px;color:var(--text-muted);">显示 0 / 0 仓库</span>
          </div>

          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">仓库</th>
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
        </div>
      </section>

      <!-- ===================== VIEW 3: 代码知识图谱 ===================== -->
      <section id="view-graph" class="view-pane hidden">
        <div class="panel">
          <div class="toolbar">
            <div class="toolbar-filters">
              <select id="graphRepoSelect" class="select mono" aria-label="选择仓库" style="min-width:190px;"></select>
              <select id="graphBranchSelect" class="select mono" aria-label="选择分支" style="min-width:120px;"></select>
              <div class="seg-group" role="group" aria-label="图谱模式">
                <button type="button" class="seg-btn active" data-graph-mode="call">函数调用图谱</button>
                <button type="button" class="seg-btn" data-graph-mode="file">文件依赖图谱</button>
              </div>
              <div class="seg-group" role="group" aria-label="布局模式">
                <button type="button" class="seg-btn active" data-graph-layout="layered">分层流向</button>
                <button type="button" class="seg-btn" data-graph-layout="radial">星型辐射</button>
              </div>
              <select id="graphLimitSelect" class="select mono" aria-label="显示节点数">
                <option value="24" selected>24 节点</option>
                <option value="40">40 节点</option>
                <option value="60">60 节点</option>
              </select>
              <div class="search-wrap" style="width:200px;">
                <svg class="search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.3-4.3"></path>
                </svg>
                <input id="graphSymbolInput" class="input with-icon mono" type="text" placeholder="聚焦函数或类名..." />
              </div>
              <button type="button" class="btn-xs accent" id="btnGraphFocus">聚焦查询</button>
              <button type="button" class="btn-xs subtle" id="btnGraphResetFocus">全览热点</button>
            </div>
          </div>
        </div>

        <div class="graph-workspace">
          <!-- Interactive Layered Code-Card SVG Canvas -->
          <div class="graph-stage" id="graphStage">
            <div id="graphStatsPill" class="graph-stats-pill">请选择已索引的仓库与分支</div>
            <svg id="graphSvg" class="graph-svg" viewBox="0 0 1120 680">
              <defs>
                <filter id="card-shadow" x="-12%" y="-18%" width="124%" height="142%">
                  <feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="#0F172A" flood-opacity="0.08"></feDropShadow>
                </filter>
                <filter id="card-shadow-active" x="-16%" y="-24%" width="132%" height="156%">
                  <feDropShadow dx="0" dy="4" stdDeviation="6" flood-color="#2563EB" flood-opacity="0.22"></feDropShadow>
                </filter>
                <marker id="arrow-default" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#94A3B8"></path>
                </marker>
                <marker id="arrow-out" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
                  <path d="M 0 1.2 L 9.5 5 L 0 8.8 z" fill="#2563EB"></path>
                </marker>
                <marker id="arrow-in" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
                  <path d="M 0 1.2 L 9.5 5 L 0 8.8 z" fill="#EA580C"></path>
                </marker>
              </defs>
              <g id="graphViewport">
                <g id="graphColumnsLayer"></g>
                <g id="graphEdgesLayer"></g>
                <g id="graphNodesLayer"></g>
              </g>
            </svg>
            <div id="graphEmpty" class="graph-empty">
              <div style="font-size:14px;font-weight:600;color:var(--text);">暂无可展示的代码知识图谱</div>
              <div style="font-size:12px;">请先在「仓库与分支」录入仓库并完成刷新，随后即可可视化查看函数调用关系与文件依赖图谱。</div>
              <button type="button" class="btn btn-primary" id="btnEmptyGoRepos">前往录入 / 刷新仓库</button>
            </div>
            <div class="graph-controls">
              <button type="button" class="btn-xs subtle" id="btnZoomIn" title="放大">+</button>
              <button type="button" class="btn-xs subtle" id="btnZoomOut" title="缩小">-</button>
              <button type="button" class="btn-xs subtle" id="btnZoomFit">适应画布</button>
              <button type="button" class="btn-xs subtle" id="btnRelayout">重新布局</button>
            </div>
            <div class="graph-legend">
              <span><span class="legend-dot" style="display:inline-block;background:#4F46E5;margin-right:4px;"></span>Class/Interface</span>
              <span><span class="legend-dot" style="display:inline-block;background:#2563EB;margin-right:4px;"></span>Method/Function</span>
              <span><span class="legend-dot" style="display:inline-block;background:#0D9488;margin-right:4px;"></span>Struct/Enum</span>
              <span><span class="legend-dot" style="display:inline-block;background:#059669;margin-right:4px;"></span>文件模块</span>
              <span><span class="legend-dot" style="display:inline-block;background:#94A3B8;margin-right:4px;"></span>外部调用</span>
            </div>
          </div>

          <!-- Right Inspector Panel -->
          <aside class="inspector">
            <div class="inspector-tabs">
              <button type="button" class="inspector-tab active" data-insp="detail">节点详情</button>
              <button type="button" class="inspector-tab" data-insp="hubs">热点函数榜</button>
              <button type="button" class="inspector-tab" data-insp="symbols">符号清单</button>
            </div>
            <div id="inspectorBody" class="inspector-body"></div>
          </aside>
        </div>
      </section>

      <!-- ===================== VIEW 4: MCP 权限审计 ===================== -->
      <section id="view-audit" class="view-pane hidden">
        <div class="metrics-grid-4">
          <article class="metric-card">
            <span class="metric-label">最近审计请求总数</span>
            <span id="auditKpiTotal" class="metric-val">0</span>
          </article>
          <article class="metric-card">
            <span class="metric-label">鉴权放行率</span>
            <span id="auditKpiAllowRate" class="metric-val success">-</span>
          </article>
          <article class="metric-card">
            <span class="metric-label">拒绝 / 异常拦截</span>
            <span id="auditKpiDenied" class="metric-val error">0</span>
          </article>
          <article class="metric-card">
            <span class="metric-label">平均工具响应耗时</span>
            <span id="auditKpiAvgMs" class="metric-val primary">0 ms</span>
          </article>
        </div>

        <div class="panel">
          <div class="toolbar">
            <div class="toolbar-filters">
              <div class="search-wrap">
                <svg class="search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.3-4.3"></path>
                </svg>
                <input id="auditSearchInput" class="input with-icon" type="text" placeholder="按用户 / 工具 / 仓库过滤..." />
              </div>
              <select id="auditResultFilter" class="select" aria-label="审计结果筛选">
                <option value="">全部结果</option>
                <option value="allowed">仅看允许</option>
                <option value="denied">仅看拒绝</option>
              </select>
            </div>
            <span id="auditCountCaption" class="mono tabular" style="font-size:12px;color:var(--text-muted);">共 0 条记录</span>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">时间</th>
                  <th scope="col">用户标识</th>
                  <th scope="col">MCP 工具</th>
                  <th scope="col">目标仓库</th>
                  <th scope="col" style="text-align:right;">返回条数</th>
                  <th scope="col" style="text-align:right;">结果 / 耗时</th>
                </tr>
              </thead>
              <tbody id="auditTbody">
                <tr><td colspan="6" class="empty-cell">暂无审计记录</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- ===================== VIEW 5: MCP 接入指南（研发自助门户） ===================== -->
      <section id="view-connect" class="view-pane hidden">
        <div class="connect-hero">
          <div>
            <div style="font-size:14px;font-weight:700;color:var(--text);">统一 MCP 接入端点（Streamable HTTP）</div>
            <div class="connect-endpoint-row">
              <span id="mcpEndpointUrl" class="endpoint-pill">http://127.0.0.1:8071/mcp</span>
              <button type="button" class="btn-xs accent" id="btnCopyEndpoint">复制地址</button>
            </div>
          </div>
          <div class="connect-meta-pills">
            <span class="connect-meta-pill">协议：MCP Streamable HTTP</span>
            <span id="connectAuthProvidersPill" class="connect-meta-pill">鉴权：GitLab / GitHub PAT</span>
            <span class="connect-meta-pill">权限隔离：按本人仓库 ACL 实时过滤</span>
          </div>
        </div>

        <div class="connect-grid">
          <!-- Client Config Generator -->
          <div class="panel">
            <div class="panel-head">
              <div>
                <h2 class="panel-title">IDE / Agent 一键配置生成</h2>
                <div class="panel-caption">选择您的客户端，复制配置即可接入全部有权限的代码仓库</div>
              </div>
              <div class="seg-group" role="group" aria-label="客户端类型">
                <button type="button" class="seg-btn active" data-connect-client="cursor">Cursor</button>
                <button type="button" class="seg-btn" data-connect-client="claude">Claude Code</button>
                <button type="button" class="seg-btn" data-connect-client="vscode">VS Code</button>
                <button type="button" class="seg-btn" data-connect-client="curl">HTTP / Agent</button>
              </div>
            </div>
            <div class="panel-body">
              <div class="token-test-row">
                <input id="snippetTokenInput" class="input mono" type="password" placeholder="可选：临时填入您的个人 Token 自动生成可直接粘贴的配置（仅在浏览器本地拼接，不会保存）" />
                <button type="button" class="btn-xs subtle" id="btnToggleSnippetToken">显示</button>
              </div>
              <div class="code-box-wrap">
                <button type="button" class="code-copy-btn" id="btnCopySnippet">复制配置</button>
                <pre id="connectCodeBlock" class="code-box"></pre>
              </div>
              <div id="connectClientHint" class="connect-hint"></div>
            </div>
          </div>

          <!-- Live Token ACL Tester -->
          <div class="panel">
            <div class="panel-head">
              <div>
                <h2 class="panel-title">在线检测我的 Token 权限</h2>
                <div class="panel-caption">实时走服务端 ACL 校验身份与可见仓库（不落盘、不记录明文）</div>
              </div>
            </div>
            <div class="panel-body">
              <div class="token-test-row">
                <input id="tokenTestInput" class="input mono" type="password" placeholder="粘贴 GitLab PAT / GitHub PAT / 静态 Token..." />
                <button type="button" class="btn-xs subtle" id="btnToggleTestToken">显示</button>
                <button type="button" class="btn btn-primary" id="btnRunTokenTest">检测权限</button>
              </div>
              <div id="tokenTestResult" class="token-result-card">
                <div style="font-size:12.5px;font-weight:600;color:var(--text);">权限隔离机制说明</div>
                <div style="font-size:12px;color:var(--text-secondary);line-height:19px;">
                  1. 研发在 IDE 配置中传入个人访问令牌（例如 GitLab PAT，仅需勾选 <code>read_api</code> 权限）；<br/>
                  2. 每次调用 MCP 工具时，服务端实时核验您对目标仓库的只读权限（5 分钟缓存 + 并发合并）；<br/>
                  3. 无权访问的私有仓库在搜索、文件读取、调用图谱和跨库 SCIP 引用中均彻底不可见。
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- MCP Tools Reference Catalog -->
        <div class="panel">
          <div class="panel-head">
            <div>
              <h2 class="panel-title">已提供的 MCP 代码级工具清单（10 项）</h2>
              <div class="panel-caption">接入后，AI Agent 将按您本人的仓库权限自动调用以下工具完成跨仓检索与调用链分析</div>
            </div>
          </div>
          <div class="panel-body">
            <div class="tools-catalog-grid">
              <div class="tool-doc-card">
                <div class="tool-doc-head"><span class="tool-doc-name">list_repos</span><span class="meta-chip">ACL 过滤</span></div>
                <div class="tool-doc-desc">列出当前用户有权限访问的代码仓库、默认分支、SCIP L2 覆盖状态及编译平台列表。</div>
              </div>
              <div class="tool-doc-card">
                <div class="tool-doc-head"><span class="tool-doc-name">list_branches</span><span class="meta-chip">多分支</span></div>
                <div class="tool-doc-desc">查询指定仓库的追踪分支、HEAD SHA、已索引符号规模与各分支 SCIP 变体信息。</div>
              </div>
              <div class="tool-doc-card">
                <div class="tool-doc-head"><span class="tool-doc-name">search_code</span><span class="meta-chip">Zoekt / rg</span></div>
                <div class="tool-doc-desc">跨多仓库与指定分支进行关键词/正则全文检索，支持路径通配过滤与权限自动裁剪。</div>
              </div>
              <div class="tool-doc-card">
                <div class="tool-doc-head"><span class="tool-doc-name">read_file</span><span class="meta-chip">LRU 缓存</span></div>
                <div class="tool-doc-desc">按分支与行号范围安全读取源码（内置敏感文件拦截、路径穿越防护与 64MB 不可变缓存）。</div>
              </div>
              <div class="tool-doc-card">
                <div class="tool-doc-head"><span class="tool-doc-name">get_repo_tree</span><span class="meta-chip">结构浏览</span></div>
                <div class="tool-doc-desc">直接从指定分支 Git 对象库输出压缩目录树（自动折叠 Java 单链包目录，跳过构建产物）。</div>
              </div>
              <div class="tool-doc-card">
                <div class="tool-doc-head"><span class="tool-doc-name">get_file_outline</span><span class="meta-chip">L1 AST</span></div>
                <div class="tool-doc-desc">快速提取单个 Java / C++ / TS 源文件中的类、结构体、接口与方法大纲，减少上下文消耗。</div>
              </div>
              <div class="tool-doc-card">
                <div class="tool-doc-head"><span class="tool-doc-name">find_symbol</span><span class="scip-chip-xs">SCIP L2 + 跨平台矩阵</span></div>
                <div class="tool-doc-desc">精准定位符号定义与跨库引用；多平台共仓时自动返回 QNX / Android / T-Box 编译差异矩阵。</div>
              </div>
              <div class="tool-doc-card">
                <div class="tool-doc-head"><span class="tool-doc-name">get_call_graph</span><span class="meta-chip">SQLite WAL</span></div>
                <div class="tool-doc-desc">查询任意函数/方法的上游调用者（callers）与下游被调链路（callees），支持按分支对比。</div>
              </div>
              <div class="tool-doc-card">
                <div class="tool-doc-head"><span class="tool-doc-name">get_recent_commits</span><span class="meta-chip">Git 历史</span></div>
                <div class="tool-doc-desc">查看指定仓库或单文件在某分支上的最近提交记录、作者与变更摘要。</div>
              </div>
              <div class="tool-doc-card">
                <div class="tool-doc-head"><span class="tool-doc-name">get_git_blame</span><span class="meta-chip">行级溯源</span></div>
                <div class="tool-doc-desc">查询关键代码片段的逐行作者与提交 SHA，辅助故障定位与变更追溯。</div>
              </div>
            </div>
          </div>
        </div>
      </section>
    </main>
  </div>

  <!-- Admin Login Modal (HttpOnly Session Cookie) -->
  <div class="modal-backdrop" id="loginModal">
    <div class="modal modal-sm" role="dialog" aria-modal="true" aria-labelledby="loginModalTitle">
      <div class="modal-head">
        <div style="display:flex;align-items:center;gap:10px;">
          <div class="login-emblem" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"></path>
            </svg>
          </div>
          <div>
            <h2 id="loginModalTitle" class="modal-title">管理员登录</h2>
            <div style="font-size:11px;color:var(--text-muted);">解锁仓库录入、分支管理、调度与审计日志</div>
          </div>
        </div>
        <button type="button" class="btn-xs subtle" id="btnCloseLoginModal">关闭</button>
      </div>
      <div id="loginFormError" class="form-error hidden"></div>
      <div class="form-grid" style="grid-template-columns:1fr;">
        <div class="field">
          <label for="loginUsername">管理员账号</label>
          <input id="loginUsername" class="input mono" autocomplete="username" value="admin" placeholder="默认 admin" />
        </div>
        <div class="field">
          <label for="loginPassword">管理员密码</label>
          <input id="loginPassword" class="input mono" type="password" autocomplete="current-password" placeholder="请输入 .env 中配置的 ADMIN_PASSWORD" />
        </div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn" id="btnCancelLoginModal">取消</button>
        <button type="button" class="btn btn-primary" id="btnSubmitLogin">登录管理台</button>
      </div>
    </div>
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
          <label for="fRemoteUrl">Git Remote URL（HTTPS / SSH，自动识别仓库与分支）*</label>
          <div class="url-row">
            <input id="fRemoteUrl" class="input mono" placeholder="例如 http://localhost:8929/root/test 或 git@gitlab.corp:team/repo.git" />
            <button type="button" class="btn" id="btnDetectBranches">检测分支</button>
          </div>
          <div id="inferredPreview" class="inferred-hint hidden">
            <span>自动识别：</span>
            <span id="inferredIdBadge" class="inferred-badge"></span>
            <span id="detectBranchStatus" class="detect-msg"></span>
          </div>
        </div>
        <div class="field full">
          <label for="fDefaultBranch">默认分支（自动检测远端 HEAD，可随时手动修改或下拉选择）</label>
          <input id="fDefaultBranch" class="input mono" list="defaultBranchOptions" placeholder="粘贴 Git URL 自动检测，或直接输入分支名" />
          <datalist id="defaultBranchOptions"></datalist>
        </div>
        <div class="field full">
          <label>需要扫描的分支（可自由勾选/取消包括默认分支在内的任意分支，支持输入如 release/*）</label>
          <div class="multi-select" id="trackedPicker">
            <button type="button" class="multi-trigger" id="trackedTrigger">
              <div class="multi-chips" id="trackedChips"></div>
              <span id="trackedSummary" class="mono" style="font-size:11px;color:var(--text-muted);white-space:nowrap;">展开选择 ▾</span>
            </button>
            <div class="multi-menu hidden" id="trackedMenu">
              <div class="multi-menu-head">
                <input id="trackedFilterInput" class="input mono" type="text" placeholder="输入关键字过滤分支，或输入 release/* 回车添加..." />
                <div class="multi-quick-row">
                  <div style="display:flex;gap:6px;flex-wrap:wrap;">
                    <button type="button" class="btn-xs subtle" id="btnTrackedSelectFiltered">全选筛选结果</button>
                    <button type="button" class="btn-xs subtle" id="btnTrackedClearAll">清空已选</button>
                    <button type="button" class="btn-xs accent hidden" id="btnTrackedAddPattern">添加通配规则</button>
                  </div>
                  <button type="button" class="btn-xs subtle" id="btnTrackedClose">完成</button>
                </div>
              </div>
              <div class="multi-list" id="trackedOptionsList"></div>
            </div>
          </div>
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

  <!-- Custom Confirm Card Modal -->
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

  <!-- Floating Toast Stack -->
  <div id="toastStack" class="toast-stack" aria-live="polite"></div>

<script>
const VIEW_META = {
  overview: { title: 'Code MCP 服务台 · 总览大盘', desc: '多仓库代码知识规模、索引覆盖率、符号分布与高并发底座实时监控' },
  repos: { title: 'Code MCP 服务台 · 仓库与分支', desc: '已接入代码仓库目录、追踪分支索引状态与知识图谱快捷入口' },
  graph: { title: 'Code MCP 服务台 · 代码知识图谱', desc: '交互式函数调用关系图谱（Call Graph）与文件模块依赖图谱可视化探索' },
  connect: { title: 'Code MCP 服务台 · MCP 接入指南', desc: 'IDE / AI Agent 一键接入配置生成、个人 Token 权限实时自检与工具能力速查' },
  audit: { title: 'Code MCP 管理台 · MCP 权限审计', desc: '终端用户 Token 鉴权决策、工具调用明细与响应延迟实时追踪（仅管理员可见）' }
};

let activeView = 'overview';
let state = {
  auth: { role: 'guest', authEnabled: true, usingDefaultPassword: false, authProviders: ['gitlab', 'github'] },
  repos: [], jobs: [], audit: [], summary: {}, analytics: {}, schedule: {}
};
let activeConnectClient = 'cursor';
let expandedRepos = new Set();
let editingRepoId = null;
let pendingDeleteRepoId = null;
let scipOnlyFilter = false;
let eventSource = null;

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
  mode: 'call',
  layout: 'layered',
  limit: 24,
  focusSymbol: '',
  data: null,
  nodes: [],
  edges: [],
  columns: [],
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
  setTimeout(() => document.getElementById('loginPassword').focus(), 40);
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
    await loadOverview();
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
    if (activeView === 'audit') switchView('overview');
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

  const roleCard = document.getElementById('roleCard');
  roleCard.classList.toggle('admin', admin);
  document.getElementById('roleCardTitle').textContent = admin
    ? ('管理员 · ' + (auth.username || 'admin'))
    : '游客视角 · 只读';
  document.getElementById('roleCardSub').textContent = admin
    ? '已解锁仓库运维、调度与权限审计'
    : '免登浏览总览、知识图谱与接入指南';
  document.getElementById('roleDefaultPwdWarn').classList.toggle('hidden', !(admin && auth.usingDefaultPassword));
  document.getElementById('btnRailLogin').classList.toggle('hidden', admin || auth.authEnabled === false);
  document.getElementById('btnRailLogout').classList.toggle('hidden', !admin || auth.authEnabled === false);
  document.getElementById('btnTopLogout').classList.toggle('hidden', !admin || auth.authEnabled === false);

  const goBtn = document.getElementById('btnGoReposFromOverview');
  if (goBtn) goBtn.textContent = admin ? '管理仓库' : '浏览仓库';

  if (!admin && activeView === 'audit') {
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
  if (viewName === 'audit' && !isAdmin()) {
    openLoginModal();
    showToast('请先登录管理员账号后查看权限审计', 'info');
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
  document.getElementById('viewSubtitle').textContent = VIEW_META[viewName].desc;

  if (viewName === 'connect') {
    renderConnectGuide();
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
  document.getElementById('railRepoCount').textContent = fmtNum(s.totalRepos ?? 0) + ' 个仓库在线托管 · SQLite WAL';

  renderRoleChrome();
  renderOverviewCharts();
  renderRepos();
  renderAudit();
  renderConnectGuide();
  syncGraphSelectors();
}

/* ==================== VIEW 5: MCP SELF-SERVICE ONBOARDING ==================== */
function getMcpEndpointUrl() {
  return window.location.origin.replace(/\\/+$/, '') + '/mcp';
}

function renderConnectGuide() {
  const endpoint = getMcpEndpointUrl();
  const epEl = document.getElementById('mcpEndpointUrl');
  if (epEl) epEl.textContent = endpoint;

  const providers = (state.auth?.authProviders || ['gitlab', 'github']).join(' / ');
  const pillEl = document.getElementById('connectAuthProvidersPill');
  if (pillEl) pillEl.textContent = '鉴权源：' + providers;

  const rawTok = (document.getElementById('snippetTokenInput')?.value || '').trim();
  const tok = rawTok || '<YOUR_GITLAB_PAT>';

  let code = '';
  let hint = '';
  if (activeConnectClient === 'cursor') {
    code = JSON.stringify({
      mcpServers: {
        'code-mcp': {
          url: endpoint,
          headers: { Authorization: 'Bearer ' + tok }
        }
      }
    }, null, 2);
    hint = 'Cursor 配置路径：全局 ~/.cursor/mcp.json 或项目根 .cursor/mcp.json。保存后在 Cursor Settings → MCP 中刷新即可看到全部 10 个代码工具。';
  } else if (activeConnectClient === 'claude') {
    code = '# 方式 1：一行命令直接注册到 Claude Code\\n' +
      'claude mcp add --transport http code-mcp ' + endpoint + ' \\\\\\n' +
      '  --header "Authorization: Bearer ' + tok + '"\\n\\n' +
      '# 方式 2：写入项目根目录 .mcp.json\\n' +
      JSON.stringify({
        mcpServers: {
          'code-mcp': {
            type: 'http',
            url: endpoint,
            headers: { Authorization: 'Bearer ' + tok }
          }
        }
      }, null, 2);
    hint = '推荐使用 claude mcp add 命令，完成后在对话里运行 /mcp 即可验证工具连通性。';
  } else if (activeConnectClient === 'vscode') {
    code = JSON.stringify({
      servers: {
        'code-mcp': {
          type: 'http',
          url: endpoint,
          headers: { Authorization: 'Bearer ' + tok }
        }
      }
    }, null, 2);
    hint = 'VS Code 配置路径：项目根 .vscode/mcp.json（GitHub Copilot Agent / MCP 扩展将自动加载）。';
  } else {
    code = 'curl -X POST "' + endpoint + '" \\\\\\n' +
      '  -H "Content-Type: application/json" \\\\\\n' +
      '  -H "Accept: application/json, text/event-stream" \\\\\\n' +
      '  -H "Authorization: Bearer ' + tok + '" \\\\\\n' +
      "  -d '" + JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_repos', arguments: {} } }) + "'";
    hint = '自研 Agent 或任何支持 Streamable HTTP 的 MCP Client 均可直接携带个人 Bearer Token 调用。';
  }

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

/* ==================== VIEW 1: OVERVIEW CHARTS ==================== */
function buildDonutSvg(segments, centerTop, centerBottom) {
  const total = segments.reduce((a, b) => a + b.value, 0);
  const r = 34;
  const circ = 2 * Math.PI * r;
  let offset = 0;
  const circles = total > 0
    ? segments.filter(s => s.value > 0).map(seg => {
        const len = (seg.value / total) * circ;
        const el = '<circle cx="46" cy="46" r="' + r + '" fill="none" stroke="' + seg.color +
          '" stroke-width="10" stroke-dasharray="' + len.toFixed(2) + ' ' + circ.toFixed(2) +
          '" stroke-dashoffset="' + (-offset).toFixed(2) + '" transform="rotate(-90 46 46)"></circle>';
        offset += len;
        return el;
      }).join('')
    : '';

  return '<svg class="donut-svg" viewBox="0 0 92 92">' +
    '<circle cx="46" cy="46" r="' + r + '" fill="none" stroke="#E5E7EB" stroke-width="10"></circle>' +
    circles +
    '<text x="46" y="44" text-anchor="middle" font-size="14" font-weight="700" fill="#111827" font-family="var(--font-mono)">' + esc(centerTop) + '</text>' +
    '<text x="46" y="58" text-anchor="middle" font-size="9.5" fill="#6B7280">' + esc(centerBottom) + '</text>' +
  '</svg>';
}

function renderOverviewCharts() {
  const repos = state.repos || [];
  const s = state.summary || {};
  const an = state.analytics || {};

  // 1. Repo scale bar chart (independent normalization for symbols vs call edges, compact scrollable ranking)
  const barsEl = document.getElementById('chartRepoBars');
  if (repos.length === 0) {
    barsEl.innerHTML = '<div class="empty-inset">' +
      (isAdmin()
        ? '暂无已录入仓库，点击右上角「+ 手动录入仓库」开始构建代码知识库'
        : '暂无已录入仓库，请联系管理员登录后台录入代码仓库') +
    '</div>';
  } else {
    const ranked = [...repos]
      .sort((a, b) => ((b.totalSymbols || 0) + (b.totalCallEdges || 0)) - ((a.totalSymbols || 0) + (a.totalCallEdges || 0)));
    const maxSym = Math.max(1, ...ranked.map(r => r.totalSymbols || 0));
    const maxEdg = Math.max(1, ...ranked.map(r => r.totalCallEdges || 0));
    barsEl.innerHTML = '<div class="bar-list repo-rank-list">' + ranked.map((r, i) => {
      const sym = r.totalSymbols || 0;
      const edg = r.totalCallEdges || 0;
      const symPct = sym > 0 ? Math.max(4, Math.round((sym / maxSym) * 100)) : 0;
      const edgPct = edg > 0 ? Math.max(4, Math.round((edg / maxEdg) * 100)) : 0;
      const scipVariants = (r.scipVariants || []).filter(v => v !== 'default');
      const scipTag = r.hasScipIndex
        ? ('<span class="scip-chip-xs">SCIP' + (scipVariants.length ? (' · ' + esc(scipVariants.join('/'))) : ' L2') + '</span>')
        : '';
      return '<div class="bar-item" data-overview-graph="' + esc(r.id) + '">' +
        '<div class="bar-head">' +
          '<div class="bar-left">' +
            '<span class="rank-num' + (i < 3 ? ' top' : '') + '">' + (i + 1) + '</span>' +
            '<span class="bar-name" title="' + esc(r.id) + '">' + esc(r.id) + '</span>' +
            scipTag +
          '</div>' +
          '<span class="bar-nums">' + fmtNum(sym) + ' 符号 · ' + fmtNum(edg) + ' 边</span>' +
        '</div>' +
        '<div class="bar-tracks">' +
          '<div class="bar-track"><div class="bar-seg-sym" style="width:' + symPct + '%;"></div></div>' +
          '<div class="bar-track"><div class="bar-seg-edge" style="width:' + edgPct + '%;"></div></div>' +
        '</div>' +
      '</div>';
    }).join('') + '</div>';
  }

  // 2. Coverage, Health Donuts & SCIP L2 Breakdown (balanced vertical layout, zero dead whitespace)
  const trackedTotal = typeof s.totalTrackedBranches === 'number'
    ? s.totalTrackedBranches
    : (s.totalIndexedBranches || 0);
  const indexed = typeof s.totalTrackedIndexedBranches === 'number'
    ? s.totalTrackedIndexedBranches
    : Math.min(s.totalIndexedBranches || 0, trackedTotal);
  const unindexed = Math.max(0, trackedTotal - indexed);
  const covPct = trackedTotal > 0 ? Math.round((indexed / trackedTotal) * 100) + '%' : '0%';

  const statusCounts = { completed: 0, active: 0, failed: 0, idle: 0 };
  repos.forEach(r => { statusCounts[classifyRepoStatus(r)] += 1; });
  const healthyPct = repos.length > 0 ? Math.round((statusCounts.completed / repos.length) * 100) + '%' : '0%';

  const scipRepos = repos.filter(r => r.hasScipIndex);
  const scipCount = s.scipIndexedRepos || scipRepos.length;
  const l1OnlyCount = Math.max(0, statusCounts.completed - scipCount);
  const scipPct = repos.length > 0 ? Math.round((scipCount / repos.length) * 100) : 0;
  const l1Pct = repos.length > 0 ? Math.round((l1OnlyCount / repos.length) * 100) : 0;

  const scipChipsHtml = scipRepos.length > 0
    ? ('<div class="scip-repo-chips">' +
        scipRepos.slice(0, 6).map(r => {
          const vs = (r.scipVariants || []).filter(v => v !== 'default');
          return '<button type="button" class="scip-repo-chip" data-overview-graph="' + esc(r.id) + '">' +
            '<span>' + esc(r.id) + '</span>' +
            (vs.length ? ('<span class="vtag">' + esc(vs.join('/')) + '</span>') : '<span class="vtag">L2</span>') +
          '</button>';
        }).join('') +
        (scipRepos.length > 6 ? ('<span style="font-size:11px;color:var(--text-muted);align-self:center;">+' + (scipRepos.length - 6) + ' 个仓库</span>') : '') +
      '</div>')
    : '<div style="font-size:11px;color:var(--text-muted);">尚未接入编译器级 .scip 索引 · 当前全部仓库运行在 L1 符号解析模式</div>';

  document.getElementById('chartDonuts').innerHTML =
    '<div class="overview-health-body">' +
      '<div class="donut-grid">' +
        '<div class="donut-card">' +
          buildDonutSvg([
            { value: indexed, color: '#2563EB' },
            { value: unindexed, color: '#E2E8F0' }
          ], covPct, '分支覆盖') +
          '<div class="donut-legend">' +
            '<div class="legend-row"><span class="legend-row-left"><span class="legend-dot" style="background:#2563EB;"></span>已索引分支</span><b>' + fmtNum(indexed) + '</b></div>' +
            '<div class="legend-row"><span class="legend-row-left"><span class="legend-dot" style="background:#CBD5E1;"></span>待索引分支</span><b>' + fmtNum(unindexed) + '</b></div>' +
            '<div class="legend-row"><span class="legend-row-left"><span class="legend-dot" style="background:#64748B;"></span>追踪总计</span><b>' + fmtNum(trackedTotal) + '</b></div>' +
          '</div>' +
        '</div>' +
        '<div class="donut-card">' +
          buildDonutSvg([
            { value: statusCounts.completed, color: '#16A34A' },
            { value: statusCounts.active, color: '#2563EB' },
            { value: statusCounts.failed, color: '#DC2626' },
            { value: statusCounts.idle, color: '#CBD5E1' }
          ], healthyPct, '就绪仓库') +
          '<div class="donut-legend">' +
            '<div class="legend-row"><span class="legend-row-left"><span class="legend-dot" style="background:#16A34A;"></span>已完成</span><b>' + statusCounts.completed + '</b></div>' +
            '<div class="legend-row"><span class="legend-row-left"><span class="legend-dot" style="background:#2563EB;"></span>解析中</span><b>' + statusCounts.active + '</b></div>' +
            '<div class="legend-row"><span class="legend-row-left"><span class="legend-dot" style="background:#DC2626;"></span>失败</span><b>' + statusCounts.failed + '</b></div>' +
            '<div class="legend-row"><span class="legend-row-left"><span class="legend-dot" style="background:#CBD5E1;"></span>未刷新</span><b>' + statusCounts.idle + '</b></div>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="scip-coverage-box">' +
        '<div class="scip-cov-head">' +
          '<span class="scip-cov-title">SCIP L2 编译器级精准覆盖</span>' +
          '<span class="scip-cov-ratio">' + fmtNum(scipCount) + ' / ' + fmtNum(repos.length) + ' 仓库 (' + scipPct + '%)</span>' +
        '</div>' +
        '<div class="seg-bar">' +
          (scipPct > 0 ? '<div class="seg-bar-l2" style="width:' + scipPct + '%;" title="SCIP L2 精准索引"></div>' : '') +
          (l1Pct > 0 ? '<div class="seg-bar-l1" style="width:' + l1Pct + '%;" title="L1 AST 符号索引"></div>' : '') +
        '</div>' +
        '<div class="scip-cov-meta">' +
          '<span><i class="legend-dot" style="display:inline-block;background:#16A34A;margin-right:5px;"></i>SCIP L2：' + fmtNum(scipCount) + ' 库</span>' +
          '<span><i class="legend-dot" style="display:inline-block;background:#3B82F6;margin-right:5px;"></i>L1 符号：' + fmtNum(l1OnlyCount) + ' 库</span>' +
        '</div>' +
        scipChipsHtml +
      '</div>' +
    '</div>';

  // 3. Symbol Kind Breakdown
  const kinds = an.symbolKinds || [];
  const kindColors = {
    method: '#2563EB', function: '#3B82F6', class: '#4F46E5',
    interface: '#7C3AED', struct: '#0D9488', enum: '#059669', namespace: '#0284C7'
  };
  const kindsEl = document.getElementById('chartSymbolKinds');
  if (kinds.length === 0) {
    kindsEl.innerHTML = '<div class="empty-inset">刷新任意仓库后，将在此展示 Class / Method / Function / Struct 类型分布</div>';
  } else {
    const totalSym = Math.max(1, kinds.reduce((acc, k) => acc + k.count, 0));
    kindsEl.innerHTML = '<div class="bar-list">' + kinds.slice(0, 7).map(k => {
      const pct = Math.max(3, Math.round((k.count / totalSym) * 100));
      const color = kindColors[k.kind] || '#64748B';
      return '<div class="kind-bar-row">' +
        '<span class="kind-label">' + esc(k.kind) + '</span>' +
        '<div class="kind-track"><div class="kind-fill" style="width:' + pct + '%;background:' + color + ';"></div></div>' +
        '<span class="kind-val">' + fmtNum(k.count) + ' (' + pct + '%)</span>' +
      '</div>';
    }).join('') + '</div>';
  }

  // 4. High-Concurrency Runtime & Tool Calls
  const cache = an.lruCache || { entries: 0, bytes: 0, hits: 0, misses: 0 };
  const cacheTotal = (cache.hits || 0) + (cache.misses || 0);
  const hitRate = cacheTotal > 0 ? Math.round((cache.hits / cacheTotal) * 100) + '%' : '-';
  const cacheMb = ((cache.bytes || 0) / (1024 * 1024)).toFixed(2) + ' MB';
  const tools = an.toolCalls || [];
  const maxTool = Math.max(1, ...tools.map(t => (t.ok || 0) + (t.error || 0)));

  const toolBars = tools.length === 0
    ? '<div class="empty-inset">暂无 MCP 工具调用记录，IDE 或 Agent 调用 /mcp 后将实时展示高频工具分布</div>'
    : '<div class="bar-list">' + tools.slice(0, 5).map(t => {
        const totalT = (t.ok || 0) + (t.error || 0);
        const pct = Math.max(6, Math.round((totalT / maxTool) * 100));
        return '<div class="kind-bar-row">' +
          '<span class="kind-label" style="width:118px;">' + esc(t.tool) + '</span>' +
          '<div class="kind-track"><div class="kind-fill" style="width:' + pct + '%;background:#2563EB;"></div></div>' +
          '<span class="kind-val" style="width:104px;">' + fmtNum(totalT) + ' 次 · ' + t.avgMs + 'ms</span>' +
        '</div>';
      }).join('') + '</div>';

  document.getElementById('chartRuntime').innerHTML =
    '<div class="health-kv-grid">' +
      '<div class="health-kv"><div class="health-k">LRU 内容缓存命中率</div><div class="health-v">' + esc(hitRate) + ' <span style="font-size:11px;font-weight:500;color:var(--text-muted);">(' + fmtNum(cache.entries) + ' 项 / ' + cacheMb + ')</span></div></div>' +
      '<div class="health-kv"><div class="health-k">Singleflight 鉴权合并</div><div class="health-v">' + fmtNum(an.authSingleflightCoalesced || 0) + ' <span style="font-size:11px;font-weight:500;color:var(--text-muted);">次并发去重</span></div></div>' +
    '</div>' + toolBars;
}

/* ==================== VIEW 2: REPOS & BRANCHES ==================== */
function renderRepos() {
  const q = (document.getElementById('filterInput').value || '').trim().toLowerCase();
  const stFilter = document.getElementById('filterStatus').value;
  const totalCount = (state.repos || []).length;

  const list = (state.repos || []).filter(r => {
    if (scipOnlyFilter && !r.hasScipIndex) return false;
    if (stFilter && classifyRepoStatus(r) !== stFilter) return false;
    if (!q) return true;
    return r.id.toLowerCase().includes(q);
  });

  document.getElementById('repoCountCaption').textContent =
    '显示 ' + list.length + ' / ' + totalCount + ' 仓库' + (scipOnlyFilter ? ' (仅 SCIP L2)' : '');

  const tbody = document.getElementById('reposTbody');
  if (list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">' +
      (totalCount === 0
        ? (isAdmin() ? '暂无仓库，点击右上角「+ 手动录入仓库」开始配置' : '暂无已录入仓库，请联系管理员登录配置')
        : '当前筛选条件下无匹配仓库') +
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

    const trackedPreview = (r.trackedBranches || []).slice(0, 3).join(', ') +
      ((r.trackedBranches || []).length > 3 ? ' ...' : '');
    const hasGraph = (r.indexedBranches || []).length > 0;
    const trackedCount = typeof r.trackedBranchCount === 'number' ? r.trackedBranchCount : r.branchCount;
    const trackedIndexedCount = typeof r.trackedIndexedCount === 'number' ? r.trackedIndexedCount : (r.indexedBranches || []).length;
    const indexedByBranch = new Map((r.indexedBranches || []).map(x => [x.branch, x]));
    const visibleBranches = (r.branches || []).filter(b => b.isTracked || indexedByBranch.has(b.name));

    const branchRows = visibleBranches.map(b => {
      const idx = indexedByBranch.get(b.name);
      const isIndexingThis = statusKind === 'active' && job && job.currentBranch === b.name;
      return '<tr>' +
        '<td>' +
          '<div style="display:flex;align-items:center;gap:6px;">' +
            '<span class="mono" style="font-weight:500;">' + esc(b.name) + '</span>' +
            (b.isDefault ? '<span class="pill-default">default</span>' : '') +
            (b.scipIndexed
              ? ('<span class="scip-chip">SCIP' +
                  ((b.scipVariants && b.scipVariants.some(v => v !== 'default'))
                    ? (' · ' + esc(b.scipVariants.filter(v => v !== 'default').join('/')))
                    : '') +
                  '</span>')
              : '') +
            (isIndexingThis ? '<span class="pill-indexing">索引中</span>' : (b.isTracked && !b.isDefault ? '<span class="pill-tracked">tracked</span>' : '')) +
          '</div>' +
        '</td>' +
        '<td class="mono" style="color:var(--text-muted);">' + esc(b.sha) + '</td>' +
        '<td class="mono tabular">' + (idx ? fmtNum(idx.fileCount) : '-') + '</td>' +
        '<td class="mono tabular">' + (idx ? fmtNum(idx.symbolCount) : '-') + '</td>' +
        '<td class="mono tabular">' + (idx ? fmtNum(idx.callEdgeCount) : '-') + '</td>' +
        '<td class="mono tabular" style="color:' + (isIndexingThis ? 'var(--primary)' : 'var(--text-muted)') + ';">' +
          (isIndexingThis ? ('进行中 (' + pct + '%)') : (idx ? new Date(idx.indexedAt).toLocaleString() : '未索引')) +
        '</td>' +
        '<td style="text-align:right;">' +
          (idx
            ? '<button type="button" class="btn-xs accent" data-action="graph" data-repo-id="' + esc(r.id) + '" data-branch="' + esc(b.name) + '">查看图谱</button>'
            : '<span style="color:var(--text-muted);font-size:11px;">-</span>') +
        '</td>' +
      '</tr>';
    }).join('');

    return '<tr class="repo-row' + (isExpanded ? ' expanded' : '') + '">' +
      '<td>' +
        '<div class="repo-head">' +
          '<span class="repo-id">' + esc(r.id) + '</span>' +
          '<span class="meta-chip">' + esc(r.provider) + '</span>' +
          (r.hasScipIndex
            ? ('<span class="scip-chip">SCIP L2' +
                ((r.scipVariants && r.scipVariants.some(v => v !== 'default'))
                  ? (' · ' + esc(r.scipVariants.filter(v => v !== 'default').join(' / ')))
                  : '') +
                '</span>')
            : '') +
          (r.enabled === false ? '<span class="disabled-chip">已停用</span>' : '') +
        '</div>' +
      '</td>' +
      '<td>' +
        '<button type="button" class="branch-toggle tabular" data-action="toggle" data-repo-id="' + esc(r.id) + '">' +
          '<span>' + trackedCount + ' 个追踪分支 (已索引 ' + trackedIndexedCount + ')</span>' +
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
          (hasGraph ? '<button type="button" class="btn-xs accent" data-action="graph" data-repo-id="' + esc(r.id) + '">知识图谱</button>' : (!isAdmin() ? '<span style="font-size:11px;color:var(--text-muted);">只读</span>' : '')) +
          (isAdmin()
            ? ('<button type="button" class="btn-xs" data-action="refresh" data-repo-id="' + esc(r.id) + '">刷新</button>' +
               (job && job.logs && job.logs.length > 0 ? '<button type="button" class="btn-xs subtle" data-action="logs" data-repo-id="' + esc(r.id) + '">日志</button>' : '') +
               '<button type="button" class="btn-xs subtle" data-action="edit" data-repo-id="' + esc(r.id) + '">编辑</button>' +
               '<button type="button" class="btn-xs danger" data-action="delete" data-repo-id="' + esc(r.id) + '">删除</button>')
            : '') +
        '</div>' +
      '</td>' +
    '</tr>' +
    (isExpanded ? (
      '<tr class="subtable-row"><td colspan="4">' +
        '<div class="subtable-frame">' +
          '<table><thead><tr>' +
            '<th>分支名</th><th>Commit SHA</th><th>文件数</th><th>符号数</th><th>调用边</th><th>最近刷新时间</th><th style="text-align:right;">图谱</th>' +
          '</tr></thead><tbody>' +
            (branchRows || '<tr><td colspan="7" class="empty-cell">暂无分支信息，请先点击「刷新」同步仓库</td></tr>') +
          '</tbody></table>' +
        '</div>' +
      '</td></tr>'
    ) : '');
  }).join('');
}

/* ==================== VIEW 3: INTERACTIVE KNOWLEDGE GRAPH ==================== */
function syncGraphSelectors() {
  const repoSel = document.getElementById('graphRepoSelect');
  const branchSel = document.getElementById('graphBranchSelect');
  const repos = state.repos || [];

  if (repos.length === 0) {
    repoSel.innerHTML = '<option value="">暂无仓库</option>';
    branchSel.innerHTML = '<option value="">无分支</option>';
    graphState.repo = '';
    graphState.branch = '';
    renderGraphEmpty('暂无已录入仓库', '请先在「仓库与分支」录入仓库并刷新后，即可探索函数调用关系与依赖图谱。');
    renderInspector();
    return;
  }

  if (!graphState.repo || !repos.some(r => r.id === graphState.repo)) {
    const preferred = repos.find(r => (r.indexedBranches || []).length > 0) || repos[0];
    graphState.repo = preferred.id;
  }

  repoSel.innerHTML = repos.map(r =>
    '<option value="' + esc(r.id) + '"' + (r.id === graphState.repo ? ' selected' : '') + '>' +
      esc(r.id) + ((r.indexedBranches || []).length > 0 ? '' : ' (未索引)') +
    '</option>'
  ).join('');

  const curRepo = repos.find(r => r.id === graphState.repo);
  const branches = (curRepo?.indexedBranches || []).map(b => b.branch);
  if (branches.length === 0) {
    const fallback = curRepo?.defaultBranch || 'main';
    branchSel.innerHTML = '<option value="' + esc(fallback) + '">' + esc(fallback) + ' (待刷新)</option>';
    graphState.branch = fallback;
  } else {
    if (!graphState.branch || !branches.includes(graphState.branch)) {
      graphState.branch = branches.includes(curRepo.defaultBranch) ? curRepo.defaultBranch : branches[0];
    }
    branchSel.innerHTML = branches.map(b =>
      '<option value="' + esc(b) + '"' + (b === graphState.branch ? ' selected' : '') + '>' + esc(b) + '</option>'
    ).join('');
  }
}

function renderGraphEmpty(title, desc) {
  const el = document.getElementById('graphEmpty');
  el.innerHTML =
    '<div style="font-size:14px;font-weight:600;color:var(--text);">' + esc(title) + '</div>' +
    '<div style="font-size:12px;max-width:400px;">' + esc(desc) + '</div>' +
    '<button type="button" class="btn btn-primary" id="btnEmptyGoReposInner">前往仓库与分支</button>';
  el.classList.remove('hidden');
  document.getElementById('graphColumnsLayer').innerHTML = '';
  document.getElementById('graphEdgesLayer').innerHTML = '';
  document.getElementById('graphNodesLayer').innerHTML = '';
  const btn = document.getElementById('btnEmptyGoReposInner');
  if (btn) btn.addEventListener('click', () => switchView('repos'));
}

async function loadGraphData() {
  if (!graphState.repo) return;
  const pill = document.getElementById('graphStatsPill');
  pill.textContent = '正在加载图谱 ' + graphState.repo + '@' + (graphState.branch || 'main') + '...';
  try {
    const qs = new URLSearchParams({
      repo: graphState.repo,
      branch: graphState.branch || '',
      mode: graphState.mode,
      limit: String(graphState.limit || 24)
    });
    if (graphState.focusSymbol) qs.set('symbol', graphState.focusSymbol);
    const data = await api('/admin/api/graph?' + qs.toString());
    graphState.data = data;

    if (!data.indexed || !data.nodes || data.nodes.length === 0) {
      pill.textContent = data.repo + '@' + data.branch + ' · 暂无图谱节点';
      renderGraphEmpty(
        data.indexed ? '未找到匹配的函数或调用关系' : '该分支尚未构建知识图谱',
        data.indexed
          ? '可以尝试清空聚焦词查看全览热点，或切换到「文件依赖图谱」。'
          : '请前往「仓库与分支」对该仓库点击「刷新」，系统将在后台线程自动解析符号与调用边。'
      );
      graphState.nodes = [];
      graphState.edges = [];
      graphState.columns = [];
      graphState.selectedNodeId = null;
      renderInspector();
      return;
    }

    document.getElementById('graphEmpty').classList.add('hidden');
    pill.textContent =
      data.repo + '@' + data.branch + ' (' + (data.headSha || '-') + ') · 显示 ' +
      data.stats.shownNodes + '/' + data.stats.totalSymbols + ' 节点 · ' +
      data.stats.shownEdges + '/' + data.stats.totalEdges + ' 调用边';

    computeGraphLayout(data.nodes, data.edges);
    if (graphState.focusSymbol) {
      const focusNode = graphState.nodes.find(n => n.isFocus) || graphState.nodes[0];
      graphState.selectedNodeId = focusNode ? focusNode.id : null;
      graphState.inspectorTab = 'detail';
    } else if (!graphState.nodes.some(n => n.id === graphState.selectedNodeId)) {
      graphState.selectedNodeId = null;
      graphState.inspectorTab = 'hubs';
    }

    fitGraphViewport();
    renderGraphSvg();
    renderInspector();
  } catch (err) {
    pill.textContent = '图谱加载失败';
    showToast('加载图谱失败：' + err.message, 'error');
  }
}

const CARD_W = 216;
const CARD_H = 56;

function shortFileContext(n) {
  if (n.isExternal) return '外部 / SDK 调用';
  const raw = String(n.path || '');
  const parts = raw.split('/').filter(Boolean);
  const tail = parts.length > 2 ? (parts[parts.length - 2] + '/' + parts[parts.length - 1]) : raw;
  const loc = n.kind === 'file' ? tail : (tail + ':' + n.line);
  return loc.length > 28 ? ('…' + loc.slice(-27)) : loc;
}

function shortKindTag(kind) {
  const map = { function: 'fn', method: 'mtd', class: 'cls', interface: 'ifc', struct: 'str', enum: 'enm', namespace: 'ns', file: 'file', external: 'ext' };
  return map[kind] || kind.slice(0, 3);
}

/**
 * Clean, zero-overlap layout engine:
 * - "layered" (default): React-Flow / Sugiyama Left -> Right columns with smooth cubic S-curves
 * - "radial": clean dual-arc hub layout around the primary center card
 */
function computeGraphLayout(rawNodes, rawEdges) {
  const nodes = rawNodes.map(n => Object.assign({}, n, { x: 0, y: 0, w: CARD_W, h: CARD_H }));
  const byId = new Map(nodes.map(n => [n.id, n]));
  const edges = rawEdges.filter(e => byId.has(e.source) && byId.has(e.target));

  if (graphState.layout === 'radial') {
    const focusSet = new Set(nodes.filter(n => n.isFocus).map(n => n.id));
    const centerNode =
      nodes.find(n => focusSet.has(n.id)) ||
      [...nodes].sort((a, b) => ((b.inDegree + b.outDegree) - (a.inDegree + a.outDegree)))[0];

    const callers = [];
    const callees = [];
    const others = [];
    const callerIds = new Set(edges.filter(e => e.target === centerNode.id).map(e => e.source));
    const calleeIds = new Set(edges.filter(e => e.source === centerNode.id).map(e => e.target));

    nodes.forEach(n => {
      if (n.id === centerNode.id) return;
      if (callerIds.has(n.id) && !calleeIds.has(n.id)) callers.push(n);
      else if (calleeIds.has(n.id)) callees.push(n);
      else others.push(n);
    });

    centerNode.x = 560;
    centerNode.y = 340;

    const placeArc = (list, sideSign, baseR) => {
      const perRing = 8;
      list.forEach((n, idx) => {
        const ring = Math.floor(idx / perRing);
        const pos = idx % perRing;
        const countInRing = Math.min(perRing, list.length - ring * perRing);
        const span = Math.min(Math.PI * 0.82, Math.max(0.35, (countInRing - 1) * 0.24));
        const angle = countInRing === 1 ? 0 : (-span / 2 + (pos / (countInRing - 1)) * span);
        const rx = baseR + ring * 265;
        const ry = Math.max(210, countInRing * 42) + ring * 90;
        n.x = centerNode.x + sideSign * Math.cos(angle) * rx;
        n.y = centerNode.y + Math.sin(angle) * ry;
      });
    };

    placeArc(callers, -1, 310);
    placeArc(callees, 1, 310);
    // Distribute remaining non-direct nodes neatly into left/right outer rings
    const extraL = others.filter((_, i) => i % 2 === 0);
    const extraR = others.filter((_, i) => i % 2 === 1);
    placeArc(extraL, -1, callers.length > 0 ? 590 : 310);
    placeArc(extraR, 1, callees.length > 0 ? 590 : 310);

    graphState.columns = [];
    graphState.nodes = nodes;
    graphState.edges = edges;
    return;
  }

  // Layered Left -> Right DAG Columns (Zero overlapping cards!)
  const hasFocus = nodes.some(n => n.isFocus);
  const colBuckets = new Map();
  let colMeta = [];

  if (hasFocus) {
    const focusIds = new Set(nodes.filter(n => n.isFocus).map(n => n.id));
    const callerIds = new Set();
    const calleeIds = new Set();
    edges.forEach(e => {
      if (focusIds.has(e.target) && !focusIds.has(e.source)) callerIds.add(e.source);
      if (focusIds.has(e.source) && !focusIds.has(e.target)) calleeIds.add(e.target);
    });
    colBuckets.set(0, []);
    colBuckets.set(1, []);
    colBuckets.set(2, []);
    nodes.forEach(n => {
      if (focusIds.has(n.id)) colBuckets.get(1).push(n);
      else if (callerIds.has(n.id) && !calleeIds.has(n.id)) colBuckets.get(0).push(n);
      else if (calleeIds.has(n.id)) colBuckets.get(2).push(n);
      else colBuckets.get(n.inDegree > n.outDegree ? 2 : 0).push(n);
    });
    colMeta = [
      { col: 0, title: '上游调用方 · Callers', color: '#D97706' },
      { col: 1, title: '当前聚焦 · Focus', color: '#2563EB' },
      { col: 2, title: '下游被调方 · Callees', color: '#059669' }
    ];
  } else {
    // Topological role layering for overview: Col 0 (Entrypoints) -> Col 1 (Orchestrators) -> Col 2 (Core) -> Col 3 (Leaf/External)
    const visIn = new Map();
    const visOut = new Map();
    nodes.forEach(n => { visIn.set(n.id, 0); visOut.set(n.id, 0); });
    edges.forEach(e => {
      visOut.set(e.source, (visOut.get(e.source) || 0) + 1);
      visIn.set(e.target, (visIn.get(e.target) || 0) + 1);
    });

    const layer = new Map();
    nodes.forEach(n => {
      const i = visIn.get(n.id) || 0;
      const o = visOut.get(n.id) || 0;
      if (n.isExternal) layer.set(n.id, 3);
      else if (i === 0 && o > 0) layer.set(n.id, 0);
      else if (o === 0 && i > 0) layer.set(n.id, 2);
      else if (i > 0 && o > 0) layer.set(n.id, 1);
      else layer.set(n.id, 0);
    });

    // Propagate forward up to 3 hops to reflect real call depth (breaks cycles cleanly)
    for (let pass = 0; pass < 3; pass++) {
      edges.forEach(e => {
        const sL = layer.get(e.source) ?? 0;
        const tL = layer.get(e.target) ?? 0;
        const targetNode = byId.get(e.target);
        if (targetNode && !targetNode.isExternal && tL <= sL && sL < 3) {
          layer.set(e.target, Math.min(3, sL + 1));
        }
      });
    }

    for (let c = 0; c <= 3; c++) colBuckets.set(c, []);
    nodes.forEach(n => {
      const c = layer.get(n.id) ?? 0;
      colBuckets.get(c).push(n);
    });

    // If a single column gets too tall (> 9 cards), split overflow neatly into adjacent column or sub-column
    colMeta = [
      { col: 0, title: '入口 / 发起层', color: '#4F46E5' },
      { col: 1, title: '业务编排层', color: '#2563EB' },
      { col: 2, title: '核心实现 / 工具层', color: '#0D9488' },
      { col: 3, title: '底层依赖 / 外部调用', color: '#64748B' }
    ];
  }

  // Filter non-empty columns and sort cards inside each column for minimal edge crossings
  const activeCols = colMeta.filter(m => (colBuckets.get(m.col) || []).length > 0);
  const colGap = 310;
  const rowGap = 76;
  const renderedCols = [];

  // Initial vertical placement
  const maxRows = Math.max(1, ...activeCols.map(m => (colBuckets.get(m.col) || []).length));
  const totalHeight = Math.max(460, maxRows * rowGap);

  activeCols.forEach((meta, colIdx) => {
    const list = colBuckets.get(meta.col) || [];
    list.sort((a, b) => {
      const da = (a.inDegree || 0) + (a.outDegree || 0);
      const db = (b.inDegree || 0) + (b.outDegree || 0);
      return db - da || a.path.localeCompare(b.path) || a.label.localeCompare(b.label);
    });
    const x = 140 + colIdx * colGap;
    const colH = list.length * rowGap;
    const startY = 82 + Math.max(0, (totalHeight - colH) / 2);
    list.forEach((n, rowIdx) => {
      n.x = x;
      n.y = startY + rowIdx * rowGap;
    });
    renderedCols.push({
      x,
      topY: 24,
      height: Math.max(totalHeight + 60, colH + 80),
      title: meta.title + ' (' + list.length + ')',
      color: meta.color
    });
  });

  // One barycenter ordering pass to untangle edges cleanly
  if (activeCols.length > 1) {
    for (let colIdx = 1; colIdx < activeCols.length; colIdx++) {
      const list = colBuckets.get(activeCols[colIdx].col) || [];
      const x = 140 + colIdx * colGap;
      const scored = list.map(n => {
        const prevYs = edges
          .filter(e => e.target === n.id)
          .map(e => byId.get(e.source))
          .filter(Boolean)
          .map(p => p.y);
        const avgY = prevYs.length ? (prevYs.reduce((a, b) => a + b, 0) / prevYs.length) : n.y;
        return { n, avgY };
      });
      scored.sort((a, b) => a.avgY - b.avgY);
      const colH = scored.length * rowGap;
      const startY = 82 + Math.max(0, (totalHeight - colH) / 2);
      scored.forEach((item, rowIdx) => {
        item.n.x = x;
        item.n.y = startY + rowIdx * rowGap;
      });
    }
  }

  graphState.columns = renderedCols;
  graphState.nodes = nodes;
  graphState.edges = edges;
}

function fitGraphViewport() {
  const nodes = graphState.nodes;
  if (!nodes.length) {
    graphState.tx = 0; graphState.ty = 0; graphState.scale = 1;
    applyGraphTransform();
    return;
  }
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  nodes.forEach(n => {
    const hw = (n.w || CARD_W) / 2 + 24;
    const hh = (n.h || CARD_H) / 2 + 24;
    if (n.x - hw < minX) minX = n.x - hw;
    if (n.x + hw > maxX) maxX = n.x + hw;
    if (n.y - hh < minY) minY = n.y - hh;
    if (n.y + hh > maxY) maxY = n.y + hh;
  });
  if (graphState.columns && graphState.columns.length) {
    minY = Math.min(minY, 8);
  }
  const bw = Math.max(320, maxX - minX);
  const bh = Math.max(240, maxY - minY);
  const scale = Math.min(1.08, Math.max(0.32, Math.min(1040 / bw, 610 / bh)));
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;
  graphState.scale = scale;
  graphState.tx = 560 - midX * scale;
  graphState.ty = 345 - midY * scale;
  applyGraphTransform();
}

function applyGraphTransform() {
  const vp = document.getElementById('graphViewport');
  if (vp) {
    vp.setAttribute('transform', 'translate(' + graphState.tx.toFixed(1) + ',' + graphState.ty.toFixed(1) + ') scale(' + graphState.scale.toFixed(3) + ')');
  }
}

function nodePalette(kind) {
  if (kind === 'class' || kind === 'interface') return { accent: '#4F46E5', pillBg: '#EEF2FF', pillText: '#4338CA', border: '#C7D2FE' };
  if (kind === 'struct' || kind === 'enum' || kind === 'namespace') return { accent: '#0D9488', pillBg: '#F0FDFA', pillText: '#0F766E', border: '#99F6E4' };
  if (kind === 'file') return { accent: '#059669', pillBg: '#ECFDF5', pillText: '#047857', border: '#A7F3D0' };
  if (kind === 'external') return { accent: '#94A3B8', pillBg: '#F1F5F9', pillText: '#475569', border: '#CBD5E1' };
  return { accent: '#2563EB', pillBg: '#EFF6FF', pillText: '#1D4ED8', border: '#BFDBFE' };
}

function renderGraphSvg() {
  const nodes = graphState.nodes;
  const edges = graphState.edges;
  const byId = new Map(nodes.map(n => [n.id, n]));
  const activeId = graphState.hoverNodeId || graphState.selectedNodeId;

  const connected = new Set();
  if (activeId) {
    connected.add(activeId);
    edges.forEach(e => {
      if (e.source === activeId) connected.add(e.target);
      if (e.target === activeId) connected.add(e.source);
    });
  }

  // Subtle column backdrops + headers in Layered layout
  const colsHtml = (graphState.columns || []).map(c => {
    const colW = CARD_W + 32;
    return '<g>' +
      '<rect x="' + (c.x - colW / 2).toFixed(1) + '" y="' + c.topY + '" width="' + colW + '" height="' + c.height +
        '" rx="12" fill="#F8FAFC" fill-opacity="0.72" stroke="#E2E8F0" stroke-width="1" stroke-dasharray="4 4"></rect>' +
      '<text x="' + c.x.toFixed(1) + '" y="' + (c.topY + 22) + '" text-anchor="middle" font-size="11.5" font-weight="600" fill="' + c.color + '">' +
        esc(c.title) +
      '</text>' +
    '</g>';
  }).join('');

  // Smooth horizontal cubic Bézier S-curves from right port -> left port
  const edgesHtml = edges.map(e => {
    const s = byId.get(e.source);
    const t = byId.get(e.target);
    if (!s || !t) return '';
    const hwS = (s.w || CARD_W) / 2;
    const hwT = (t.w || CARD_W) / 2;

    let pathD = '';
    if (t.x - hwT >= s.x + hwS - 18) {
      const sx = s.x + hwS;
      const sy = s.y;
      const tx = t.x - hwT - 2;
      const ty = t.y;
      const dx = Math.max(54, (tx - sx) * 0.48);
      pathD = 'M ' + sx.toFixed(1) + ' ' + sy.toFixed(1) + ' C ' + (sx + dx).toFixed(1) + ' ' + sy.toFixed(1) + ', ' + (tx - dx).toFixed(1) + ' ' + ty.toFixed(1) + ', ' + tx.toFixed(1) + ' ' + ty.toFixed(1);
    } else if (Math.abs(s.x - t.x) < 40) {
      // Same-column vertical call: route gently along the right side
      const sx = s.x + hwS;
      const sy = s.y;
      const tx = t.x + hwT + 2;
      const ty = t.y;
      const bow = 48 + Math.min(45, Math.abs(ty - sy) * 0.22);
      pathD = 'M ' + sx.toFixed(1) + ' ' + sy.toFixed(1) + ' C ' + (sx + bow).toFixed(1) + ' ' + sy.toFixed(1) + ', ' + (tx + bow).toFixed(1) + ' ' + ty.toFixed(1) + ', ' + tx.toFixed(1) + ' ' + ty.toFixed(1);
    } else {
      // Back-edge (right -> left): arch smoothly over top
      const sx = s.x - hwS;
      const sy = s.y;
      const tx = t.x + hwT + 2;
      const ty = t.y;
      const lift = 58;
      pathD = 'M ' + sx.toFixed(1) + ' ' + sy.toFixed(1) + ' C ' + (sx - 45).toFixed(1) + ' ' + (sy - lift).toFixed(1) + ', ' + (tx + 45).toFixed(1) + ' ' + (ty - lift).toFixed(1) + ', ' + tx.toFixed(1) + ' ' + ty.toFixed(1);
    }

    let stroke = '#CBD5E1';
    let marker = 'url(#arrow-default)';
    let opacity = 0.85;
    let width = Math.min(2.6, 1.35 + Math.log2(e.weight || 1) * 0.45);

    if (activeId) {
      if (e.source === activeId) {
        stroke = '#2563EB'; marker = 'url(#arrow-out)'; opacity = 1; width = 2.4;
      } else if (e.target === activeId) {
        stroke = '#EA580C'; marker = 'url(#arrow-in)'; opacity = 1; width = 2.4;
      } else {
        opacity = 0.14;
      }
    }

    return '<path d="' + pathD + '" fill="none" stroke="' + stroke + '" stroke-width="' + width.toFixed(2) +
      '" stroke-opacity="' + opacity + '" marker-end="' + marker + '"></path>';
  }).join('');

  // Crisp React-Flow-style Code Cards
  const nodesHtml = nodes.map(n => {
    const pal = nodePalette(n.kind);
    const isSel = n.id === graphState.selectedNodeId;
    const isFocus = Boolean(n.isFocus);
    const isDim = activeId && !connected.has(n.id);
    const opacity = isDim ? 0.25 : 1;
    const w = n.w || CARD_W;
    const h = n.h || CARD_H;
    const hw = w / 2;
    const hh = h / 2;

    const title = n.label.length > 18 ? (n.label.slice(0, 17) + '…') : n.label;
    const sub = shortFileContext(n);
    const tag = shortKindTag(n.kind);
    const borderCol = isSel ? '#2563EB' : (isFocus ? '#4F46E5' : (activeId && connected.has(n.id) ? pal.accent : '#CBD5E1'));
    const strokeW = (isSel || isFocus) ? '2' : '1.2';
    const dash = n.isExternal ? ' stroke-dasharray="4 3"' : '';
    const bgFill = n.isExternal ? '#F8FAFC' : '#FFFFFF';
    const filterRef = (isSel || isFocus) ? 'url(#card-shadow-active)' : 'url(#card-shadow)';
    const degText = (n.inDegree || 0) + '/' + (n.outDegree || 0);

    return '<g class="g-node" data-node-id="' + esc(n.id) + '" transform="translate(' + n.x.toFixed(1) + ',' + n.y.toFixed(1) + ')" style="cursor:pointer;opacity:' + opacity + ';">' +
      '<rect x="' + (-hw) + '" y="' + (-hh) + '" width="' + w + '" height="' + h + '" rx="9" fill="' + bgFill +
        '" stroke="' + borderCol + '" stroke-width="' + strokeW + '"' + dash + ' filter="' + filterRef + '"></rect>' +
      '<rect x="' + (-hw) + '" y="' + (-hh) + '" width="5" height="' + h + '" rx="2.5" fill="' + pal.accent + '"></rect>' +
      // Left & Right Connection Port Dots
      '<circle cx="' + (-hw) + '" cy="0" r="3" fill="#FFFFFF" stroke="' + pal.accent + '" stroke-width="1.5"></circle>' +
      '<circle cx="' + hw + '" cy="0" r="3" fill="#FFFFFF" stroke="' + pal.accent + '" stroke-width="1.5"></circle>' +
      // Kind Tag Pill (top right)
      '<rect x="' + (hw - 42) + '" y="' + (-hh + 8) + '" width="34" height="17" rx="4" fill="' + pal.pillBg + '"></rect>' +
      '<text x="' + (hw - 25) + '" y="' + (-hh + 20) + '" text-anchor="middle" font-size="9.5" font-weight="700" fill="' + pal.pillText + '" font-family="var(--font-mono)">' + esc(tag) + '</text>' +
      // Primary Title (Function / Class Name)
      '<text x="' + (-hw + 14) + '" y="' + (-hh + 21) + '" font-size="12" font-weight="700" fill="#0F172A" font-family="var(--font-mono)">' + esc(title) + '</text>' +
      // Subtitle (File path + line) & compact in/out degree
      '<text x="' + (-hw + 14) + '" y="' + (hh - 11) + '" font-size="10" fill="#64748B" font-family="var(--font-mono)">' + esc(sub) + '</text>' +
      '<text x="' + (hw - 8) + '" y="' + (hh - 11) + '" text-anchor="end" font-size="9.5" fill="#94A3B8" font-family="var(--font-mono)">' + esc(degText) + '</text>' +
    '</g>';
  }).join('');

  document.getElementById('graphColumnsLayer').innerHTML = colsHtml;
  document.getElementById('graphEdgesLayer').innerHTML = edgesHtml;
  document.getElementById('graphNodesLayer').innerHTML = nodesHtml;
}

function selectGraphNode(nodeId) {
  graphState.selectedNodeId = nodeId;
  graphState.inspectorTab = 'detail';
  updateInspectorTabs();
  renderGraphSvg();
  renderInspector();
}

function updateInspectorTabs() {
  document.querySelectorAll('.inspector-tab[data-insp]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.insp === graphState.inspectorTab);
  });
}

function renderInspector() {
  updateInspectorTabs();
  const body = document.getElementById('inspectorBody');
  const data = graphState.data;
  if (!data || !data.indexed) {
    body.innerHTML = '<div class="empty-cell">选择一个已索引的仓库与分支后，可在此查看函数签名、上下游调用链与热点函数榜。</div>';
    return;
  }

  if (graphState.inspectorTab === 'hubs') {
    const hubs = data.topHubs || [];
    if (hubs.length === 0) {
      body.innerHTML = '<div class="empty-cell">该分支暂无热点函数数据</div>';
      return;
    }
    body.innerHTML =
      '<div class="rel-section-title">核心热点函数（按被调用 + 主动调用排序）</div>' +
      '<div class="rel-list">' + hubs.map(h =>
        '<button type="button" class="rel-item" data-focus-symbol="' + esc(h.qualifiedName) + '">' +
          '<div style="min-width:0;flex:1;">' +
            '<div class="rel-name">' + esc(h.name) + '</div>' +
            '<div class="rel-meta" style="overflow:hidden;text-overflow:ellipsis;">' + esc(h.path) + ':' + h.line + '</div>' +
          '</div>' +
          '<span class="rel-meta">入 ' + h.inDegree + ' / 出 ' + h.outDegree + '</span>' +
        '</button>'
      ).join('') + '</div>';
    return;
  }

  if (graphState.inspectorTab === 'symbols') {
    const allSyms = data.symbols || [];
    const q = (graphState.symbolFilter || '').trim().toLowerCase();
    const filtered = allSyms.filter(s => !q || s.name.toLowerCase().includes(q) || s.qualifiedName.toLowerCase().includes(q) || s.path.toLowerCase().includes(q)).slice(0, 80);
    body.innerHTML =
      '<input id="inspSymFilter" class="input mono" placeholder="筛选函数 / 类 / 文件..." value="' + esc(graphState.symbolFilter) + '" />' +
      '<div class="rel-list">' + (filtered.length > 0 ? filtered.map(s =>
        '<button type="button" class="rel-item" data-focus-symbol="' + esc(s.qualifiedName) + '">' +
          '<div style="min-width:0;flex:1;">' +
            '<div class="rel-name">' + esc(s.name) + '</div>' +
            '<div class="rel-meta" style="overflow:hidden;text-overflow:ellipsis;">' + esc(s.path) + ':' + s.line + '</div>' +
          '</div>' +
          '<span class="kind-badge kind-' + esc(s.kind) + '">' + esc(s.kind) + '</span>' +
        '</button>'
      ).join('') : '<div class="empty-cell">无匹配符号</div>') + '</div>';
    const inp = document.getElementById('inspSymFilter');
    if (inp) {
      inp.addEventListener('input', (ev) => {
        graphState.symbolFilter = ev.target.value;
        renderInspector();
        const nextInp = document.getElementById('inspSymFilter');
        if (nextInp) { nextInp.focus(); nextInp.selectionStart = nextInp.selectionEnd = nextInp.value.length; }
      });
    }
    return;
  }

  // Detail tab
  const node = graphState.nodes.find(n => n.id === graphState.selectedNodeId);
  if (!node) {
    body.innerHTML =
      '<div class="empty-cell" style="padding:18px 8px !important;">点击左侧画布中的任意节点，查看函数签名、文件路径与上下游调用链。</div>' +
      '<button type="button" class="btn" id="btnSwitchToHubs">查看热点函数排行榜</button>';
    const b = document.getElementById('btnSwitchToHubs');
    if (b) b.addEventListener('click', () => { graphState.inspectorTab = 'hubs'; renderInspector(); });
    return;
  }

  const byId = new Map(graphState.nodes.map(n => [n.id, n]));
  const callers = graphState.edges.filter(e => e.target === node.id).map(e => byId.get(e.source)).filter(Boolean);
  const callees = graphState.edges.filter(e => e.source === node.id).map(e => byId.get(e.target)).filter(Boolean);

  body.innerHTML =
    '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
      '<span class="kind-badge kind-' + esc(node.kind) + '">' + esc(node.kind) + '</span>' +
      '<span class="mono" style="font-size:11px;color:var(--text-muted);">入度 ' + (node.inDegree || 0) + ' · 出度 ' + (node.outDegree || 0) + '</span>' +
    '</div>' +
    '<div class="node-card-title">' + esc(node.qualifiedName) + '</div>' +
    '<div class="mono" style="font-size:11px;color:var(--text-muted);word-break:break-all;">' + esc(node.path) + (node.kind === 'file' ? '' : (':' + node.line)) + '</div>' +
    (node.signature ? '<div class="node-sig">' + esc(node.signature) + '</div>' : '') +
    (!node.isExternal && node.kind !== 'file' ? (
      '<div style="display:flex;gap:6px;">' +
        '<button type="button" class="btn-xs accent" style="flex:1;" data-focus-symbol="' + esc(node.qualifiedName) + '">以此节点为中心展开</button>' +
        (graphState.focusSymbol ? '<button type="button" class="btn-xs subtle" id="btnInspReset">返回全览</button>' : '') +
      '</div>'
    ) : '') +
    '<div>' +
      '<div class="rel-section-title">调用方 Callers (' + callers.length + ')</div>' +
      '<div class="rel-list">' + (callers.length ? callers.map(c =>
        '<button type="button" class="rel-item" data-select-node="' + esc(c.id) + '">' +
          '<span class="rel-name">' + esc(c.label) + '</span>' +
          '<span class="rel-meta">← 调用</span>' +
        '</button>'
      ).join('') : '<div style="font-size:12px;color:var(--text-muted);">当前视图中无上游调用方</div>') + '</div>' +
    '</div>' +
    '<div>' +
      '<div class="rel-section-title">被调方 Callees (' + callees.length + ')</div>' +
      '<div class="rel-list">' + (callees.length ? callees.map(c =>
        '<button type="button" class="rel-item" data-select-node="' + esc(c.id) + '">' +
          '<span class="rel-name">' + esc(c.label) + '</span>' +
          '<span class="rel-meta">' + (c.isExternal ? '外部' : '→ 跳转') + '</span>' +
        '</button>'
      ).join('') : '<div style="font-size:12px;color:var(--text-muted);">当前视图中无下游调用</div>') + '</div>' +
    '</div>' +
    (node.dependencies && node.dependencies.length ? (
      '<div>' +
        '<div class="rel-section-title">文件依赖 Imports (' + node.dependencies.length + ')</div>' +
        '<div style="display:flex;flex-wrap:wrap;gap:4px;">' + node.dependencies.map(d =>
          '<span class="meta-chip">' + esc(d) + '</span>'
        ).join('') + '</div>' +
      '</div>'
    ) : '');

  const resetBtn = document.getElementById('btnInspReset');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      graphState.focusSymbol = '';
      document.getElementById('graphSymbolInput').value = '';
      loadGraphData();
    });
  }
}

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

/* ==================== MODALS & CRUD ==================== */
function showRepoLogs(repoId) {
  const repo = (state.repos || []).find(r => r.id === repoId);
  const job = repo?.latestJob || (state.jobs || []).find(j => j.repoId === repoId);
  if (!job) { showToast('该仓库暂无刷新日志', 'info'); return; }
  document.getElementById('logModalTitle').textContent = '最近刷新日志 · ' + job.repoId;
  document.getElementById('logModalBody').textContent = (job.logs || []).join('\\n') || '(无日志)';
  document.getElementById('logModal').classList.add('open');
}

function toggleExpand(repoId) {
  if (expandedRepos.has(repoId)) expandedRepos.delete(repoId);
  else expandedRepos.add(repoId);
  renderRepos();
}

function setDetectStatus(text, kind = '') {
  const el = document.getElementById('detectBranchStatus');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'detect-msg' + (kind ? (' ' + kind) : '');
}

function renderBranchFormControls() {
  const defInput = document.getElementById('fDefaultBranch');
  const datalist = document.getElementById('defaultBranchOptions');
  const allBranches = [...new Set([branchForm.defaultBranch, ...branchForm.available].filter(Boolean))];
  datalist.innerHTML = allBranches.map(b => '<option value="' + esc(b) + '"></option>').join('');
  if (document.activeElement !== defInput) {
    defInput.value = branchForm.defaultBranch || '';
  }

  // Render chips on trigger button (default branch is optional and freely removable!)
  const selectedArr = [...branchForm.selected];
  const chipsEl = document.getElementById('trackedChips');
  if (selectedArr.length === 0) {
    chipsEl.innerHTML = '<span style="color:var(--text-muted);font-size:12px;">' +
      (branchForm.detecting ? '正在检测远端分支列表...' : '未指定扫描分支（留空则仅扫描默认分支，可点击展开自由勾选）') +
      '</span>';
  } else {
    chipsEl.innerHTML = selectedArr.map(b => {
      const isDef = b === branchForm.defaultBranch;
      return '<span class="branch-chip' + (isDef ? ' default-chip' : '') + '">' +
        '<span>' + esc(b) + (isDef ? ' · 默认' : '') + '</span>' +
        '<button type="button" class="chip-remove" data-remove-branch="' + esc(b) + '" aria-label="移除">×</button>' +
      '</span>';
    }).join('');
  }

  document.getElementById('trackedSummary').textContent = allBranches.length > 0
    ? ('已选 ' + selectedArr.length + ' / 共 ' + allBranches.length + ' 分支 ' + (branchForm.menuOpen ? '▴' : '▾'))
    : ('已选 ' + selectedArr.length + ' ' + (branchForm.menuOpen ? '▴' : '▾'));
  document.getElementById('trackedTrigger').classList.toggle('open', branchForm.menuOpen);
  document.getElementById('trackedMenu').classList.toggle('hidden', !branchForm.menuOpen);

  // Render filtered options list (every branch including defaultBranch can be freely toggled)
  const q = (branchForm.filter || '').trim().toLowerCase();
  const optionsPool = [...new Set([...allBranches, ...selectedArr])];
  const filtered = optionsPool.filter(b => !q || b.toLowerCase().includes(q));

  const addPatBtn = document.getElementById('btnTrackedAddPattern');
  const rawFilter = (branchForm.filter || '').trim();
  const showAddPat = Boolean(rawFilter && !optionsPool.includes(rawFilter));
  addPatBtn.classList.toggle('hidden', !showAddPat);
  if (showAddPat) addPatBtn.textContent = '+ 添加 "' + rawFilter + '"';

  const listEl = document.getElementById('trackedOptionsList');
  if (filtered.length === 0) {
    listEl.innerHTML = '<div class="multi-empty">' +
      (allBranches.length === 0
        ? '尚未检测到分支，请先填写 Git Remote URL 并点击「检测分支」，或直接输入分支/通配规则（如 release/*）回车添加'
        : '没有匹配的分支，可点击上方按钮添加为通配规则（如 release/*）') +
      '</div>';
  } else {
    listEl.innerHTML = filtered.map(b => {
      const checked = branchForm.selected.has(b);
      const isDef = b === branchForm.defaultBranch;
      return '<label class="multi-opt">' +
        '<input type="checkbox" data-toggle-branch="' + esc(b) + '"' + (checked ? ' checked' : '') + ' />' +
        '<span class="multi-opt-name">' + esc(b) + '</span>' +
        (isDef ? '<span class="pill-default">default</span>' : (b.includes('*') ? '<span class="pill-tracked">通配</span>' : '')) +
      '</label>';
    }).join('');
  }
}

async function detectBranches(silent = false) {
  const remoteUrl = document.getElementById('fRemoteUrl').value.trim();
  if (!remoteUrl && !editingRepoId) {
    if (!silent) setDetectStatus('请先输入 Git Remote URL', 'err');
    return;
  }
  if (branchForm.detecting) return;
  branchForm.detecting = true;
  const btn = document.getElementById('btnDetectBranches');
  btn.textContent = '检测中...';
  btn.disabled = true;
  setDetectStatus('正在检测远端分支...');
  renderBranchFormControls();

  try {
    const res = await api('/admin/api/detect-branches', {
      method: 'POST',
      body: JSON.stringify({
        remoteUrl: remoteUrl || undefined,
        repoId: editingRepoId || undefined
      })
    });
    branchForm.lastDetectedUrl = remoteUrl;
    const detectedList = (res.branches && res.branches.length > 0) ? res.branches : (res.defaultBranch ? [res.defaultBranch] : []);
    branchForm.available = detectedList;

    if (!editingRepoId) {
      if (!branchForm.defaultBranch) {
        branchForm.defaultBranch = res.defaultBranch || detectedList[0] || '';
      }
      // Only pre-select detected default branch if user hasn't picked tracked branches yet
      if (branchForm.selected.size === 0 && branchForm.defaultBranch) {
        branchForm.selected = new Set([branchForm.defaultBranch]);
      }
    } else {
      if (!branchForm.defaultBranch) branchForm.defaultBranch = res.defaultBranch || detectedList[0] || '';
    }

    setDetectStatus('已检测到 ' + detectedList.length + ' 个分支，远端默认 ' + (res.defaultBranch || detectedList[0] || '-'), 'ok');
    renderBranchFormControls();
  } catch (err) {
    setDetectStatus(silent ? '暂未连上远端，可手动填写默认分支或保存后自动识别' : err.message, 'err');
  } finally {
    branchForm.detecting = false;
    btn.textContent = '检测分支';
    btn.disabled = false;
    renderBranchFormControls();
  }
}

function previewRepoIdentity() {
  const wrap = document.getElementById('inferredPreview');
  const badge = document.getElementById('inferredIdBadge');
  const rawUrl = document.getElementById('fRemoteUrl').value.trim();
  let inferredId = '';
  if (rawUrl) {
    let p = '';
    const lower = rawUrl.toLowerCase();
    if (lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('ssh://') || lower.startsWith('git://')) {
      try { p = new URL(rawUrl).pathname; } catch { p = ''; }
    } else if (rawUrl.includes(':')) {
      p = rawUrl.slice(rawUrl.indexOf(':') + 1);
    }
    const dashIdx = p.indexOf('/-/');
    if (dashIdx >= 0) p = p.slice(0, dashIdx);
    p = p.replace(/^\\/+|\\/+$/g, '');
    if (p.toLowerCase().endsWith('.git')) p = p.slice(0, -4);
    inferredId = p.replace(/^\\/+|\\/+$/g, '');
  }
  if (inferredId || editingRepoId) {
    badge.textContent = editingRepoId || inferredId;
    wrap.classList.remove('hidden');
  } else {
    wrap.classList.add('hidden');
  }

  // Debounced auto-detection when a complete remote URL with repo path is pasted/typed
  if (branchForm.debounceTimer) clearTimeout(branchForm.debounceTimer);
  if (inferredId && rawUrl && rawUrl !== branchForm.lastDetectedUrl) {
    branchForm.debounceTimer = setTimeout(() => { detectBranches(true); }, 250);
  }
}

function openRepoModal(repoId = null) {
  editingRepoId = repoId;
  setFormError('');
  const repo = repoId ? (state.repos || []).find(r => r.id === repoId) : null;
  document.getElementById('modalTitle').textContent = repo ? ('编辑仓库 · ' + repo.id) : '手动录入仓库';
  document.getElementById('fRemoteUrl').value = repo ? (repo.remoteUrl || '') : '';
  document.getElementById('fEnabled').checked = repo ? repo.enabled !== false : true;
  document.getElementById('refreshNowWrap').classList.toggle('hidden', Boolean(repo));

  const initDef = repo ? (repo.defaultBranch || '') : '';
  const initKnown = repo && repo.branches && repo.branches.length > 0
    ? repo.branches.map(b => b.name)
    : (initDef ? [initDef] : []);
  const initTracked = repo && repo.trackedBranches && repo.trackedBranches.length > 0
    ? repo.trackedBranches
    : [];

  branchForm.available = [...new Set([initDef, ...initKnown].filter(Boolean))];
  branchForm.defaultBranch = initDef;
  branchForm.selected = new Set(initTracked.filter(Boolean));
  branchForm.menuOpen = false;
  branchForm.filter = '';
  branchForm.lastDetectedUrl = '';
  document.getElementById('trackedFilterInput').value = '';
  setDetectStatus(repo && branchForm.available.length ? ('当前已知 ' + branchForm.available.length + ' 个分支') : '');

  previewRepoIdentity();
  renderBranchFormControls();
  document.getElementById('repoModal').classList.add('open');

  if (repo && (repo.remoteUrl || repo.id)) {
    detectBranches(true);
  }
}

function closeRepoModal() {
  if (branchForm.debounceTimer) clearTimeout(branchForm.debounceTimer);
  branchForm.menuOpen = false;
  setFormError('');
  document.getElementById('repoModal').classList.remove('open');
}
function openDeleteConfirm(repoId) { pendingDeleteRepoId = repoId; document.getElementById('confirmTarget').textContent = repoId; document.getElementById('confirmModal').classList.add('open'); }
function closeDeleteConfirm() { pendingDeleteRepoId = null; document.getElementById('confirmModal').classList.remove('open'); }

async function submitRepoForm() {
  const remoteUrl = document.getElementById('fRemoteUrl').value.trim();
  if (!editingRepoId && !remoteUrl) {
    setFormError('请填写 Git Remote URL（如 http://localhost:8929/root/test）');
    document.getElementById('fRemoteUrl').focus();
    return;
  }
  setFormError('');
  const existing = editingRepoId ? (state.repos || []).find(r => r.id === editingRepoId) : null;
  const chosenDefault = document.getElementById('fDefaultBranch').value.trim() || branchForm.defaultBranch || undefined;
  const trackedArr = [...new Set([...branchForm.selected].filter(Boolean))];
  const payload = {
    id: editingRepoId || undefined,
    remoteUrl: remoteUrl || undefined,
    localPath: existing && existing.localPath ? existing.localPath : undefined,
    visibility: existing && existing.visibility ? existing.visibility : undefined,
    defaultBranch: chosenDefault,
    trackedBranches: trackedArr.length > 0 ? trackedArr : undefined,
    enabled: document.getElementById('fEnabled').checked,
    refreshNow: !editingRepoId && document.getElementById('fRefreshNow').checked,
  };
  try {
    const res = await api('/admin/api/repos', {
      method: editingRepoId ? 'PUT' : 'POST',
      body: JSON.stringify(payload),
    });
    const finalId = (res && res.repo && res.repo.id) ? res.repo.id : (editingRepoId || '');
    closeRepoModal();
    showToast((editingRepoId ? '仓库配置已更新：' : '仓库已录入并开始刷新：') + finalId, 'success');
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

/* ==================== EVENT BINDINGS ==================== */
document.getElementById('btnAddRepo').addEventListener('click', () => openRepoModal());
document.getElementById('btnRefreshAll').addEventListener('click', () => triggerRefreshAll(false));
document.getElementById('btnCloseRepoModal').addEventListener('click', closeRepoModal);
document.getElementById('btnCancelRepoModal').addEventListener('click', closeRepoModal);
document.getElementById('btnSubmitRepo').addEventListener('click', submitRepoForm);
document.getElementById('fRemoteUrl').addEventListener('input', previewRepoIdentity);
document.getElementById('btnDetectBranches').addEventListener('click', () => detectBranches(false));
document.getElementById('fDefaultBranch').addEventListener('input', (ev) => {
  branchForm.defaultBranch = ev.target.value.trim();
  renderBranchFormControls();
});
document.getElementById('trackedTrigger').addEventListener('click', (ev) => {
  const rem = ev.target.closest('[data-remove-branch]');
  if (rem) {
    ev.stopPropagation();
    const br = rem.dataset.removeBranch;
    if (br) {
      branchForm.selected.delete(br);
      renderBranchFormControls();
    }
    return;
  }
  branchForm.menuOpen = !branchForm.menuOpen;
  renderBranchFormControls();
  if (branchForm.menuOpen) document.getElementById('trackedFilterInput').focus();
});
document.getElementById('btnTrackedClose').addEventListener('click', () => {
  branchForm.menuOpen = false;
  renderBranchFormControls();
});
document.getElementById('trackedFilterInput').addEventListener('input', (ev) => {
  branchForm.filter = ev.target.value;
  renderBranchFormControls();
});
document.getElementById('trackedFilterInput').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    const raw = ev.target.value.trim();
    if (raw) {
      branchForm.selected.add(raw);
      branchForm.filter = '';
      ev.target.value = '';
      renderBranchFormControls();
    }
  }
});
document.getElementById('btnTrackedAddPattern').addEventListener('click', () => {
  const raw = (branchForm.filter || '').trim();
  if (raw) {
    branchForm.selected.add(raw);
    branchForm.filter = '';
    document.getElementById('trackedFilterInput').value = '';
    renderBranchFormControls();
  }
});
document.getElementById('btnTrackedSelectFiltered').addEventListener('click', () => {
  const q = (branchForm.filter || '').trim().toLowerCase();
  branchForm.available.filter(b => !q || b.toLowerCase().includes(q)).forEach(b => branchForm.selected.add(b));
  renderBranchFormControls();
});
document.getElementById('btnTrackedClearAll').addEventListener('click', () => {
  branchForm.selected = new Set();
  renderBranchFormControls();
});
document.getElementById('trackedOptionsList').addEventListener('change', (ev) => {
  const cb = ev.target.closest('input[data-toggle-branch]');
  if (!cb) return;
  const br = cb.dataset.toggleBranch;
  if (!br) return;
  if (cb.checked) branchForm.selected.add(br);
  else branchForm.selected.delete(br);
  renderBranchFormControls();
});
document.addEventListener('click', (ev) => {
  if (branchForm.menuOpen && !ev.target.closest('#trackedPicker')) {
    branchForm.menuOpen = false;
    renderBranchFormControls();
  }
});
document.getElementById('btnConfirmCancel').addEventListener('click', closeDeleteConfirm);
document.getElementById('btnConfirmOk').addEventListener('click', executeDeleteRepo);
document.getElementById('btnCloseLogModal').addEventListener('click', () => document.getElementById('logModal').classList.remove('open'));
document.getElementById('btnGoReposFromOverview').addEventListener('click', () => switchView('repos'));
document.getElementById('btnEmptyGoRepos').addEventListener('click', () => switchView('repos'));
document.getElementById('btnQuickConnect').addEventListener('click', () => switchView('connect'));
document.getElementById('btnTopLogin').addEventListener('click', openLoginModal);
document.getElementById('btnRailLogin').addEventListener('click', openLoginModal);
document.getElementById('btnTopLogout').addEventListener('click', performLogout);
document.getElementById('btnRailLogout').addEventListener('click', performLogout);
document.getElementById('btnCloseLoginModal').addEventListener('click', closeLoginModal);
document.getElementById('btnCancelLoginModal').addEventListener('click', closeLoginModal);
document.getElementById('btnSubmitLogin').addEventListener('click', submitLogin);
document.getElementById('loginPassword').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') { ev.preventDefault(); submitLogin(); }
});

// MCP Self-Service Onboarding events
document.querySelectorAll('.seg-btn[data-connect-client]').forEach(btn => {
  btn.addEventListener('click', () => {
    activeConnectClient = btn.dataset.connectClient;
    document.querySelectorAll('.seg-btn[data-connect-client]').forEach(b => b.classList.toggle('active', b === btn));
    renderConnectGuide();
  });
});
document.getElementById('snippetTokenInput').addEventListener('input', renderConnectGuide);
document.getElementById('btnToggleSnippetToken').addEventListener('click', () => {
  const el = document.getElementById('snippetTokenInput');
  const show = el.type === 'password';
  el.type = show ? 'text' : 'password';
  document.getElementById('btnToggleSnippetToken').textContent = show ? '隐藏' : '显示';
});
document.getElementById('btnCopyEndpoint').addEventListener('click', () => copyText(getMcpEndpointUrl(), '已复制 MCP 接入地址'));
document.getElementById('btnCopySnippet').addEventListener('click', () => copyText(document.getElementById('connectCodeBlock').textContent || '', '已复制客户端配置'));
document.getElementById('btnToggleTestToken').addEventListener('click', () => {
  const el = document.getElementById('tokenTestInput');
  const show = el.type === 'password';
  el.type = show ? 'text' : 'password';
  document.getElementById('btnToggleTestToken').textContent = show ? '隐藏' : '显示';
});
document.getElementById('btnRunTokenTest').addEventListener('click', runTokenPermissionTest);
document.getElementById('tokenTestInput').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') { ev.preventDefault(); runTokenPermissionTest(); }
});
document.getElementById('tokenTestResult').addEventListener('click', (ev) => {
  const chip = ev.target.closest('[data-connect-graph]');
  if (chip) openGraphFor(chip.dataset.connectGraph);
});

document.querySelectorAll('.nav-item[data-view]').forEach(btn => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

['repoModal', 'logModal', 'confirmModal', 'loginModal'].forEach(modalId => {
  const el = document.getElementById(modalId);
  el.addEventListener('click', (ev) => {
    if (ev.target === el) {
      if (modalId === 'repoModal') closeRepoModal();
      else if (modalId === 'confirmModal') closeDeleteConfirm();
      else if (modalId === 'loginModal') closeLoginModal();
      else el.classList.remove('open');
    }
  });
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') { closeRepoModal(); closeDeleteConfirm(); closeLoginModal(); document.getElementById('logModal').classList.remove('open'); }
});

// Overview bar or SCIP repo chip click -> open graph directly
document.getElementById('view-overview').addEventListener('click', (ev) => {
  const target = ev.target.closest('[data-overview-graph]');
  if (target) openGraphFor(target.dataset.overviewGraph);
});

// Repos view filters & row actions
document.getElementById('filterInput').addEventListener('input', renderRepos);
document.getElementById('filterStatus').addEventListener('change', renderRepos);
document.getElementById('btnScipFilter').addEventListener('click', () => {
  scipOnlyFilter = !scipOnlyFilter;
  document.getElementById('btnScipFilter').classList.toggle('active', scipOnlyFilter);
  renderRepos();
});
document.getElementById('reposTbody').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-action]');
  if (!btn) return;
  const repoId = btn.dataset.repoId;
  const action = btn.dataset.action;
  if (!repoId) return;
  if (action === 'toggle') toggleExpand(repoId);
  else if (action === 'graph') openGraphFor(repoId, btn.dataset.branch || '');
  else if (action === 'refresh') triggerRefresh(repoId, false);
  else if (action === 'logs') showRepoLogs(repoId);
  else if (action === 'edit') openRepoModal(repoId);
  else if (action === 'delete') openDeleteConfirm(repoId);
});

// Audit view filters
document.getElementById('auditSearchInput').addEventListener('input', renderAudit);
document.getElementById('auditResultFilter').addEventListener('change', renderAudit);

// Knowledge Graph controls
document.getElementById('graphRepoSelect').addEventListener('change', (ev) => {
  graphState.repo = ev.target.value;
  graphState.branch = '';
  graphState.focusSymbol = '';
  document.getElementById('graphSymbolInput').value = '';
  syncGraphSelectors();
  loadGraphData();
});
document.getElementById('graphBranchSelect').addEventListener('change', (ev) => {
  graphState.branch = ev.target.value;
  loadGraphData();
});
document.querySelectorAll('.seg-btn[data-graph-mode]').forEach(btn => {
  btn.addEventListener('click', () => {
    graphState.mode = btn.dataset.graphMode;
    document.querySelectorAll('.seg-btn[data-graph-mode]').forEach(b => b.classList.toggle('active', b === btn));
    loadGraphData();
  });
});
document.querySelectorAll('.seg-btn[data-graph-layout]').forEach(btn => {
  btn.addEventListener('click', () => {
    graphState.layout = btn.dataset.graphLayout;
    document.querySelectorAll('.seg-btn[data-graph-layout]').forEach(b => b.classList.toggle('active', b === btn));
    if (graphState.data && graphState.data.nodes) {
      computeGraphLayout(graphState.data.nodes, graphState.data.edges);
      fitGraphViewport();
      renderGraphSvg();
    }
  });
});
document.getElementById('graphLimitSelect').addEventListener('change', (ev) => {
  graphState.limit = Number(ev.target.value) || 24;
  loadGraphData();
});
document.getElementById('btnGraphFocus').addEventListener('click', () => {
  graphState.focusSymbol = document.getElementById('graphSymbolInput').value.trim();
  loadGraphData();
});
document.getElementById('graphSymbolInput').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    graphState.focusSymbol = ev.target.value.trim();
    loadGraphData();
  }
});
document.getElementById('btnGraphResetFocus').addEventListener('click', () => {
  graphState.focusSymbol = '';
  document.getElementById('graphSymbolInput').value = '';
  loadGraphData();
});
document.getElementById('btnZoomIn').addEventListener('click', () => { graphState.scale = Math.min(2.6, graphState.scale * 1.2); applyGraphTransform(); });
document.getElementById('btnZoomOut').addEventListener('click', () => { graphState.scale = Math.max(0.25, graphState.scale / 1.2); applyGraphTransform(); });
document.getElementById('btnZoomFit').addEventListener('click', fitGraphViewport);
document.getElementById('btnRelayout').addEventListener('click', () => {
  if (graphState.data && graphState.data.nodes) {
    computeGraphLayout(graphState.data.nodes, graphState.data.edges);
    fitGraphViewport();
    renderGraphSvg();
  }
});

// Inspector tabs & item clicks
document.querySelectorAll('.inspector-tab[data-insp]').forEach(btn => {
  btn.addEventListener('click', () => {
    graphState.inspectorTab = btn.dataset.insp;
    renderInspector();
  });
});
document.getElementById('inspectorBody').addEventListener('click', (ev) => {
  const selBtn = ev.target.closest('[data-select-node]');
  if (selBtn) { selectGraphNode(selBtn.dataset.selectNode); return; }
  const focBtn = ev.target.closest('[data-focus-symbol]');
  if (focBtn) {
    const sym = focBtn.dataset.focusSymbol;
    graphState.mode = 'call';
    document.querySelectorAll('.seg-btn[data-graph-mode]').forEach(b => b.classList.toggle('active', b.dataset.graphMode === 'call'));
    graphState.focusSymbol = sym;
    document.getElementById('graphSymbolInput').value = sym;
    loadGraphData();
  }
});

// Interactive SVG pan / zoom / smooth card drag / hover / click
const svgEl = document.getElementById('graphSvg');
function clientToGraph(ev) {
  const rect = svgEl.getBoundingClientRect();
  const vx = ((ev.clientX - rect.left) / rect.width) * 1120;
  const vy = ((ev.clientY - rect.top) / rect.height) * 680;
  return { x: (vx - graphState.tx) / graphState.scale, y: (vy - graphState.ty) / graphState.scale, vx, vy };
}

svgEl.addEventListener('mousedown', (ev) => {
  const nodeEl = ev.target.closest('.g-node');
  if (nodeEl) {
    const id = nodeEl.dataset.nodeId;
    const node = graphState.nodes.find(n => n.id === id);
    if (node) {
      const pt = clientToGraph(ev);
      graphState.draggingNode = node;
      graphState.dragOffX = node.x - pt.x;
      graphState.dragOffY = node.y - pt.y;
      selectGraphNode(id);
    }
    return;
  }
  graphState.panning = true;
  svgEl.classList.add('dragging');
  const pt = clientToGraph(ev);
  graphState.panStartX = pt.vx;
  graphState.panStartY = pt.vy;
  graphState.panOrigTx = graphState.tx;
  graphState.panOrigTy = graphState.ty;
});

window.addEventListener('mousemove', (ev) => {
  if (graphState.draggingNode) {
    const pt = clientToGraph(ev);
    graphState.draggingNode.x = pt.x + graphState.dragOffX;
    graphState.draggingNode.y = pt.y + graphState.dragOffY;
    renderGraphSvg();
    return;
  }
  if (graphState.panning) {
    const pt = clientToGraph(ev);
    graphState.tx = graphState.panOrigTx + (pt.vx - graphState.panStartX);
    graphState.ty = graphState.panOrigTy + (pt.vy - graphState.panStartY);
    applyGraphTransform();
  }
});

window.addEventListener('mouseup', () => {
  graphState.draggingNode = null;
  if (graphState.panning) {
    graphState.panning = false;
    svgEl.classList.remove('dragging');
  }
});

svgEl.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  const pt = clientToGraph(ev);
  const factor = ev.deltaY < 0 ? 1.12 : 0.89;
  const nextScale = Math.min(2.8, Math.max(0.25, graphState.scale * factor));
  graphState.tx = pt.vx - pt.x * nextScale;
  graphState.ty = pt.vy - pt.y * nextScale;
  graphState.scale = nextScale;
  applyGraphTransform();
}, { passive: false });

svgEl.addEventListener('mouseover', (ev) => {
  const nodeEl = ev.target.closest('.g-node');
  const nextHover = nodeEl ? nodeEl.dataset.nodeId : null;
  if (nextHover !== graphState.hoverNodeId) {
    graphState.hoverNodeId = nextHover;
    renderGraphSvg();
  }
});

svgEl.addEventListener('mouseleave', () => {
  if (graphState.hoverNodeId) {
    graphState.hoverNodeId = null;
    renderGraphSvg();
  }
});

loadOverview();
connectSse();
</script>
</body>
</html>`;
}
