<#
.SYNOPSIS
  纯原生（零 Docker）在 Windows 上运行 Zoekt 全文代码搜索引擎（zoekt-git-index + zoekt-webserver）。

.DESCRIPTION
  前置安装（需 Go 1.22+，安装后确保 %USERPROFILE%\go\bin 在 PATH 中）：
    go install github.com/sourcegraph/zoekt/cmd/zoekt-git-index@latest
    go install github.com/sourcegraph/zoekt/cmd/zoekt-webserver@latest

  启动后请在 .env 中配置：
    SEARCH_BACKEND=auto
    ZOEKT_URL=http://127.0.0.1:6070
#>
param(
  [string]$ReposDir = (Join-Path $PSScriptRoot "..\data\repos"),
  [string]$IndexDir = (Join-Path $PSScriptRoot "..\data\zoekt-index"),
  [string]$ListenAddr = "127.0.0.1:6070",
  [string]$Branches = "HEAD,main,master,develop",
  [switch]$IndexOnly
)

$ErrorActionPreference = "Stop"

foreach ($bin in @("zoekt-git-index", "zoekt-webserver")) {
  if (-not (Get-Command $bin -ErrorAction SilentlyContinue)) {
    Write-Error "未找到命令 '$bin'。请先执行:`n  go install github.com/sourcegraph/zoekt/cmd/zoekt-git-index@latest`n  go install github.com/sourcegraph/zoekt/cmd/zoekt-webserver@latest"
    exit 1
  }
}

$ReposAbs = [System.IO.Path]::GetFullPath($ReposDir)
$IndexAbs = [System.IO.Path]::GetFullPath($IndexDir)
New-Item -ItemType Directory -Force -Path $ReposAbs, $IndexAbs | Out-Null

Write-Host "[zoekt] 正在扫描并索引 Git 仓库: $ReposAbs -> $IndexAbs" -ForegroundColor Cyan

$gitDirs = Get-ChildItem -Path $ReposAbs -Directory -Recurse -Depth 4 -Force -Filter ".git" -ErrorAction SilentlyContinue
$count = 0
foreach ($gd in $gitDirs) {
  $repoDir = Split-Path -Parent $gd.FullName
  $relId = $repoDir.Substring($ReposAbs.Length).TrimStart('\', '/').Replace('\', '/')
  if (-not $relId) { continue }

  Write-Host "  -> 索引仓库 $relId (branches=$Branches)"
  & zoekt-git-index -index $IndexAbs -name $relId -branches $Branches $repoDir
  if ($LASTEXITCODE -ne 0) {
    Write-Warning "[zoekt] 索引失败（已跳过）: $relId"
  } else {
    $count++
  }
}

Write-Host "[zoekt] 已完成 $count 个仓库的多分支索引。" -ForegroundColor Green

if ($IndexOnly) {
  exit 0
}

Write-Host "[zoekt] 启动 zoekt-webserver: http://$ListenAddr" -ForegroundColor Cyan
Write-Host "[zoekt] 请确保 .env 中已配置 ZOEKT_URL=http://$ListenAddr 与 SEARCH_BACKEND=auto" -ForegroundColor DarkGray
& zoekt-webserver -index $IndexAbs -listen $ListenAddr -rpc
