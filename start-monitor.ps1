# start-monitor.ps1 — 一键启动 DSH 飞行记录仪监控服务并打开浏览器
[CmdletBinding()]
param(
    [int]$Port = 4399
)

$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$serverPath = Join-Path $scriptDir "server.mjs"
$url = "http://127.0.0.1:$Port"

function Test-PortListening([int]$P) {
    try {
        $conn = Get-NetTCPConnection -LocalPort $P -State Listen -ErrorAction Stop | Where-Object { $_.LocalAddress -in @("127.0.0.1", "0.0.0.0", "::", "::1") }
        return ($null -ne $conn)
    } catch {
        $client = New-Object System.Net.Sockets.TcpClient
        try { $client.Connect("127.0.0.1", $P); return $true } catch { return $false } finally { $client.Close() }
    }
}

if (-not (Test-Path -LiteralPath $serverPath -PathType Leaf)) {
    Write-Error "未找到 server.mjs：$serverPath"
    exit 1
}

if (Test-PortListening $Port) {
    Write-Host "端口 $Port 已在监听，监控服务可能已在运行。" -ForegroundColor Yellow
} else {
    $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $node) {
        Write-Error "未找到 node，请先安装 Node.js 并加入 PATH。"
        exit 1
    }
    Write-Host "启动监控服务（端口 $Port）..." -ForegroundColor Cyan
    # 使用 Process + CreateNoWindow 静默启动，避免弹终端黑框
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $node.Source
    $psi.Arguments = '"' + $serverPath + '" --port ' + $Port
    $psi.WorkingDirectory = $scriptDir
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $false
    $psi.RedirectStandardError = $false
    $proc = [System.Diagnostics.Process]::Start($psi)
    $deadline = (Get-Date).AddSeconds(10)
    while ((Get-Date) -lt $deadline -and -not (Test-PortListening $Port)) { Start-Sleep -Milliseconds 200 }
    if (-not (Test-PortListening $Port)) {
        Write-Error "服务未在 10 秒内监听端口 $Port。"
        exit 1
    }
    Write-Host "监控服务已启动。" -ForegroundColor Green
}

Start-Process $url
Write-Host "已打开浏览器：$url" -ForegroundColor Green
