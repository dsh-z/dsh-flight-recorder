# create-desktop-shortcut.ps1 — 在当前用户桌面创建 “DSH 飞行记录仪看板” 快捷方式
# 快捷方式直接指向同目录下的原生 GUI 启动器 dsh-launcher.exe（/target:winexe 编译，无控制台窗口），
# 避免 wscript/VBS 调用 powershell.exe 被 Windows Terminal 接管而弹出空白黑框。
# 工作目录为本目录，图标使用系统内置的 shell32.dll,21（监控/终端风格图标）。
[CmdletBinding()]
param(
    [string]$ShortcutName = "DSH 飞行记录仪看板.lnk",
    [string]$IconLocation = "$env:SystemRoot\System32\shell32.dll,21"
)

$ErrorActionPreference = "Stop"

# 本脚本所在目录（兼容 PowerShell 5.1 / 7+）
$scriptDir = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($scriptDir)) {
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}
$scriptDir = (Resolve-Path -LiteralPath $scriptDir).Path

$exePath = Join-Path $scriptDir "dsh-launcher.exe"
if (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) {
    throw "未找到启动器：$exePath（请先用 csc.exe /target:winexe 编译 launcher.cs）"
}

# 确定当前用户桌面目录
$desktop = [Environment]::GetFolderPath("Desktop")
if ([string]::IsNullOrWhiteSpace($desktop) -or -not (Test-Path -LiteralPath $desktop -PathType Container)) {
    $desktop = Join-Path $env:USERPROFILE "Desktop"
}
if (-not (Test-Path -LiteralPath $desktop -PathType Container)) {
    throw "未找到桌面目录：$desktop"
}

$lnkPath = Join-Path $desktop $ShortcutName

$shell = New-Object -ComObject WScript.Shell
try {
    $shortcut = $shell.CreateShortcut($lnkPath)
    $shortcut.TargetPath = $exePath
    $shortcut.Arguments = ""
    $shortcut.WorkingDirectory = $scriptDir
    $shortcut.IconLocation = $IconLocation
    $shortcut.Description = "启动 DSH 飞行记录仪看板（静默启动监控服务并打开浏览器）"
    $shortcut.WindowStyle = 1
    $shortcut.Save()
} finally {
    if ($shortcut) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($shortcut) }
    [void][Runtime.InteropServices.Marshal]::ReleaseComObject($shell)
    [GC]::Collect()
}

if (-not (Test-Path -LiteralPath $lnkPath -PathType Leaf)) {
    throw "快捷方式创建失败：$lnkPath"
}

Write-Host "已创建桌面快捷方式：$lnkPath" -ForegroundColor Green
Write-Host "  目标    ：$exePath" -ForegroundColor DarkGray
Write-Host "  工作目录：$scriptDir" -ForegroundColor DarkGray
Write-Host "  图标    ：$IconLocation" -ForegroundColor DarkGray
