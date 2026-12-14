#requires -Version 5.1
<#
.SYNOPSIS
    Guards Windows PowerShell 5.1 compatibility for this repository.

.DESCRIPTION
    Two checks over every *.ps1 in the repo (run-dsh-watch.ps1 included):
      1. The file starts with a UTF-8 BOM (EF BB BF). Without it, PowerShell
         5.1 decodes the file as ANSI and mangles non-ASCII text.
      2. The file parses without syntax errors using the PowerShell AST parser.

    Prints [PASS] and exits 0 only when both checks pass for all files;
    otherwise prints [FAIL] per problem and exits 1.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\check-watch-ps51.ps1
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$script:failures = 0
$script:checked = 0

function Add-Failure {
    param([string]$Message)
    Write-Host ('[FAIL] ' + $Message) -ForegroundColor Red
    $script:failures++
}

function Get-RelativePath {
    param([string]$Base, [string]$Path)
    if ($Path.Length -le $Base.Length) { return $Path }
    return $Path.Substring($Base.Length).TrimStart([char[]]@('\', '/'))
}

$scriptDir = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($scriptDir)) {
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}
$root = Split-Path -Parent $scriptDir

$hostVersion = $PSVersionTable.PSVersion
if ($hostVersion.Major -lt 5) {
    Write-Host ('[FAIL] Windows PowerShell 5.1+ required, host is ' + $hostVersion.ToString()) -ForegroundColor Red
    exit 1
}

Write-Host ('Host: PowerShell ' + $hostVersion.ToString())
Write-Host ('Repo: ' + $root)

$rootScript = Join-Path -Path $root -ChildPath 'run-dsh-watch.ps1'
if (-not (Test-Path -LiteralPath $rootScript -PathType Leaf)) {
    Add-Failure ('root script not found: ' + (Get-RelativePath -Base $root -Path $rootScript))
}

$files = @(Get-ChildItem -LiteralPath $root -Filter '*.ps1' -Recurse -File -ErrorAction Stop |
    Where-Object { $_.FullName -notmatch '[\\/](\.git|node_modules|\.dsh-runs)[\\/]' } |
    Sort-Object -Property FullName)

if ($files.Count -eq 0) {
    Add-Failure 'no *.ps1 files found under the repository root'
}

foreach ($file in $files) {
    $script:checked++
    $rel = Get-RelativePath -Base $root -Path $file.FullName
    $bytes = [System.IO.File]::ReadAllBytes($file.FullName)

    $hasUtf8Bom = ($bytes.Length -ge 3 -and
        $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
    if (-not $hasUtf8Bom) {
        $kind = 'no BOM'
        if ($bytes.Length -ge 2 -and $bytes[0] -eq 0xFF -and $bytes[1] -eq 0xFE) {
            $kind = 'UTF-16 LE BOM'
        }
        elseif ($bytes.Length -ge 2 -and $bytes[0] -eq 0xFE -and $bytes[1] -eq 0xFF) {
            $kind = 'UTF-16 BE BOM'
        }
        Add-Failure ('UTF-8 BOM missing (' + $kind + '): ' + $rel)
    }

    $tokens = $null
    $parseErrors = $null
    try {
        [void][System.Management.Automation.Language.Parser]::ParseFile(
            $file.FullName, [ref]$tokens, [ref]$parseErrors)
    }
    catch {
        Add-Failure ('parser failed on ' + $rel + ': ' + $_.Exception.Message)
        continue
    }

    if ($null -ne $parseErrors -and $parseErrors.Count -gt 0) {
        $first = $parseErrors[0]
        $message = [string]$first.Message
        if ($message.Length -gt 160) { $message = $message.Substring(0, 160) }
        $location = ''
        if ($null -ne $first.Extent) {
            $location = ' at line ' + $first.Extent.StartLineNumber + ', col ' + $first.Extent.StartColumnNumber
        }
        Add-Failure ('syntax error' + $location + ' in ' + $rel + ': ' + $message +
            ' (total ' + $parseErrors.Count + ' error(s))')
    }
}

if ($script:failures -gt 0) {
    Write-Host ('[FAIL] ' + $script:failures + ' problem(s) across ' + $script:checked +
        ' file(s); all *.ps1 need UTF-8 BOM and a clean PS 5.1 parse') -ForegroundColor Red
    exit 1
}

Write-Host ('[PASS] ' + $script:checked + ' *.ps1 file(s): UTF-8 BOM present, PS 5.1 parse clean') -ForegroundColor Green
exit 0
