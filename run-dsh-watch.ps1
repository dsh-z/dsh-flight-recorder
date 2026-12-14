# run-dsh-watch.ps1 — DSH 飞行记录仪采集包装脚本（PowerShell 5.1 兼容）
# 包装 run-dsh-agent.ps1（强制 -Json），逐行实时录制 stdout 到 %USERPROFILE%\.dsh-runs\<runId>.jsonl，
# 并写入 <runId>.meta.json；控制台输出保持原样，退出码与子脚本一致。
# 稳定保护：① 派发前 Magpie 网关健康闸门（/v1/models，超时 2s，失败 exit 53，不落任何记录）；
#           ② 收到 final 事件后 10s 仍未退出则清理残留句柄并按 final 结果收尾。
[CmdletBinding(DefaultParameterSetName = "Inline")]
param(
    [Parameter(Mandatory = $true, ParameterSetName = "File")]
    [string]$PromptFile,
    [Parameter(Mandatory = $true, ParameterSetName = "Inline")]
    [string]$Prompt,
    [string]$WorkDir = (Get-Location).Path,
    [ValidateSet("read-only", "workspace-write")]
    [string]$Mode,
    [ValidateNotNullOrEmpty()]
    [string]$Provider,
    [ValidateNotNullOrEmpty()]
    [string]$Model,
    [ValidateSet("off", "minimal", "low", "medium", "high", "xhigh", "max")]
    [string]$ReasoningEffort,
    [ValidateRange(1, 2147483647)]
    [int]$TimeoutSec,
    [ValidateRange(-1, 2147483647)]
    [int]$MaxThinkingSec = -1,
    [string]$SessionId,
    [string]$OutputFile,
    [string]$Title = "",
    [string]$Project = "",
    [switch]$BindConversation,
    # 可选：升级派发标记（仅写入 meta，绝不透传给 run-dsh-agent.ps1）
    [switch]$Escalated,
    # 可选：任务键（同 -Escalated，仅用于 meta 溯源，空 / 全空白视为未传）
    [string]$TaskKey = ""
)

$ErrorActionPreference = "Stop"
$agentScript = Join-Path $env:USERPROFILE ".gemini\config\plugins\antigravity-codex-dsh-desk\scripts\run-dsh-agent.ps1"
$runsDir = Join-Path $env:USERPROFILE ".dsh-runs"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

# 当前 Antigravity 会话 ID（用于 .meta.json 溯源与项目绑定记忆）
$conversationId = if ($env:ANTIGRAVITY_CONVERSATION_ID) { [string]$env:ANTIGRAVITY_CONVERSATION_ID.Trim() } else { "" }
$convProjectsFile = Join-Path $runsDir "conversation-projects.json"

# 读取会话 -> 项目绑定表；文件缺失 / BOM / 解析异常一律返回空表，绝不阻断派发
function Read-ConversationProjects {
    try {
        if (-not (Test-Path -LiteralPath $convProjectsFile -PathType Leaf)) { return @{} }
        $raw = [System.IO.File]::ReadAllText($convProjectsFile, [System.Text.Encoding]::UTF8)
        if ($null -eq $raw) { return @{} }
        $raw = $raw.TrimStart([char]0xFEFF)
        if ([string]::IsNullOrWhiteSpace($raw)) { return @{} }
        $obj = $raw | ConvertFrom-Json
        if ($null -eq $obj) { return @{} }
        $map = @{}
        foreach ($prop in $obj.PSObject.Properties) {
            if ($null -ne $prop.Value) { $map[[string]$prop.Name] = [string]$prop.Value }
        }
        return $map
    } catch { return @{} }
}

# 临时文件 + 原子覆盖写回（无 BOM UTF-8，2 空格缩进）；失败仅吞掉，不影响主任务
function Write-ConversationProjects([hashtable]$Map) {
    $tmp = $convProjectsFile + ".tmp-" + ([Guid]::NewGuid().ToString("N").Substring(0, 8))
    try {
        $lines = New-Object System.Collections.Generic.List[string]
        foreach ($k in @($Map.Keys | Sort-Object)) {
            $lines.Add('  ' + (JsonStr ([string]$k)) + ': ' + (JsonStr ([string]$Map[$k])))
        }
        $text = if ($lines.Count -eq 0) { "{}`n" } else { "{`n" + ($lines -join ",`n") + "`n}`n" }
        [System.IO.File]::WriteAllText($tmp, $text, $utf8NoBom)
        if ([System.IO.File]::Exists($convProjectsFile)) {
            [System.IO.File]::Replace($tmp, $convProjectsFile, $null)
        } else {
            [System.IO.File]::Move($tmp, $convProjectsFile)
        }
    } catch {
        try { if ([System.IO.File]::Exists($tmp)) { [System.IO.File]::Delete($tmp) } } catch {}
    }
}

function Format-WinArg([string]$Argument) {
    if ($Argument -notmatch '[\s"]') { return $Argument }
    $escaped = $Argument -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1'
    return '"' + $escaped + '"'
}

function JsonStr($V) {
    if ($null -eq $V) { return "null" }
    $s = [string]$V
    $s = $s -replace '\\', '\\' -replace '"', '\"' -replace "`r", '\r' -replace "`n", '\n' -replace "`t", '\t'
    return '"' + $s + '"'
}

# Magpie 网关闸门拦截诊断：仅在 exit 53 前追加一行 JSON 到 gateway-blocks.jsonl，
# 绝不创建 .meta.json / .jsonl 假任务；任何失败静默忽略，不影响退出码。
function Write-GatewayBlock([string]$Reason) {
    try {
        [void][System.IO.Directory]::CreateDirectory($runsDir)
        $blockModel = if ($Model -and $Model.Trim()) { $Model.Trim() } else { $effectiveModel }
        $json = "{"
        $json += '"ts":' + (JsonStr (Get-UtcIso (Get-Date)))
        $json += ',"kind":"gateway_blocked"'
        $json += ',"reason":' + (JsonStr $Reason)
        $json += ',"provider":' + (JsonStr $effectiveProvider)
        $json += ',"model":' + (JsonStr $blockModel)
        $json += ',"title":' + (JsonStr $Title)
        $json += ',"project":' + (JsonStr $Project)
        $json += ',"exitCode":53'
        $json += "}`n"
        [System.IO.File]::AppendAllText((Join-Path $runsDir "gateway-blocks.jsonl"), $json, $utf8NoBom)
    } catch { }
}

# 手工序列化，保证字段顺序在 PS 5.1 下稳定（ConvertTo-Json 会按字母序重排）
function Write-Meta([hashtable]$Meta) {
    $json = New-Object System.Collections.Generic.List[string]
    $json.Add('  "runId": ' + (JsonStr $Meta.runId))
    $json.Add('  "title": ' + (JsonStr $Meta.title))
    $json.Add('  "provider": ' + (JsonStr $Meta.provider))
    $json.Add('  "model": ' + (JsonStr $Meta.model))
    $json.Add('  "reasoningEffort": ' + (JsonStr $Meta.reasoningEffort))
    $json.Add('  "mode": ' + (JsonStr $Meta.mode))
    $json.Add('  "workDir": ' + (JsonStr $Meta.workDir))
    $json.Add('  "project": ' + (JsonStr $Meta.project))
    $json.Add('  "conversationId": ' + (JsonStr $(if ($Meta.conversationId) { [string]$Meta.conversationId } else { "" })))
    $json.Add('  "pid": ' + $(if ($null -eq $Meta.pid) { "null" } else { [string]$Meta.pid }))
    $json.Add('  "status": ' + (JsonStr $Meta.status))
    $json.Add('  "exitCode": ' + $(if ($null -eq $Meta.exitCode) { "null" } else { [string]$Meta.exitCode }))
    $json.Add('  "startTime": ' + (JsonStr $Meta.startTime))
    $json.Add('  "endTime": ' + (JsonStr $Meta.endTime))
    $json.Add('  "durationMs": ' + $(if ($null -eq $Meta.durationMs) { "null" } else { [string]$Meta.durationMs }))
    # 可选字段：仅当调用方显式传入才落盘，旧调用方产出的 meta 结构与字节完全不变（100% 向后兼容）
    if ($Meta["escalated"] -eq $true) {
        $json.Add('  "escalated": true')
    }
    $taskKeyText = [string]$Meta["taskKey"]
    if (-not [string]::IsNullOrWhiteSpace($taskKeyText)) {
        $json.Add('  "taskKey": ' + (JsonStr $taskKeyText.Trim()))
    }
    $jsonText = $json -join ",`n"
    [System.IO.File]::WriteAllText((Join-Path $runsDir ($runId + ".meta.json")), "{`n$jsonText`n}`n", $utf8NoBom)
}

function Get-UtcIso([datetime]$T) {
    return $T.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ", [System.Globalization.CultureInfo]::InvariantCulture)
}

# ---- 组装子脚本参数 ----
$agentArgs = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", (Format-WinArg $agentScript), "-Json")
if ($PSCmdlet.ParameterSetName -eq "File") {
    $agentArgs += @("-PromptFile", (Format-WinArg $PromptFile))
} else {
    $agentArgs += @("-Prompt", (Format-WinArg $Prompt))
}
$agentArgs += @("-WorkDir", (Format-WinArg $WorkDir))
if ($Mode) { $agentArgs += @("-Mode", $Mode) }
if ($Provider) { $agentArgs += @("-Provider", (Format-WinArg $Provider)) }
if ($Model) { $agentArgs += @("-Model", (Format-WinArg $Model)) }
if ($PSBoundParameters.ContainsKey("ReasoningEffort")) { $agentArgs += @("-ReasoningEffort", $ReasoningEffort) }
if ($PSBoundParameters.ContainsKey("TimeoutSec")) { $agentArgs += @("-TimeoutSec", "$TimeoutSec") }
if ($PSBoundParameters.ContainsKey("MaxThinkingSec")) { $agentArgs += @("-MaxThinkingSec", "$MaxThinkingSec") }
if ($SessionId) { $agentArgs += @("-SessionId", (Format-WinArg $SessionId)) }
if ($OutputFile) { $agentArgs += @("-OutputFile", (Format-WinArg $OutputFile)) }

# ---- 派前快速自检：Magpie 网关健康闸门（必须在创建 .meta.json / .jsonl 之前）----
# 与 run-dsh-agent.ps1 读取同一份子代理控制台配置，未显式传参时 meta 记录实际生效值
function Get-DshSettings {
    $settingsPath = Join-Path (Split-Path -Parent (Split-Path -Parent $agentScript)) "data\settings.json"
    if (Test-Path -LiteralPath $settingsPath -PathType Leaf) {
        try {
            $deskCfg = (Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json).dsh
            if ($null -ne $deskCfg) { return $deskCfg }
        } catch {}
    }
    return $null
}

$desk = Get-DshSettings

# 生效渠道解析顺序与 run-dsh-agent.ps1 对齐：-Provider > settings.json(.dsh.provider) > deepseek-official
function Get-EffectiveProvider {
    if ($Provider -and $Provider.Trim()) { return $Provider.Trim() }
    if ($desk.provider -is [string] -and $desk.provider.Trim()) { return $desk.provider.Trim() }
    return "deepseek-official"
}

$effectiveProvider = Get-EffectiveProvider
$effectiveModel = if ($Model -and $Model.Trim()) { $Model.Trim() } elseif ($desk.model -is [string] -and $desk.model.Trim()) { $desk.model.Trim() } else { "deepseek-flash" }
$officialEfforts = @("off", "low", "high", "max")
$allowedEfforts = if ($effectiveProvider -cin @("deepseek-official", "deepseek-account")) { $officialEfforts } else { @("off", "minimal", "low", "medium", "high", "xhigh", "max") }
$effectiveReasoningEffort = "off"
if ($PSBoundParameters.ContainsKey("ReasoningEffort")) {
    $effectiveReasoningEffort = $ReasoningEffort.ToLowerInvariant()
} elseif ($desk.reasoningEffort -is [string] -and $desk.reasoningEffort.Trim() -cin $allowedEfforts) {
    $effectiveReasoningEffort = $desk.reasoningEffort.Trim().ToLowerInvariant()
}

if ($effectiveProvider -eq "magpie") {
    $gwUri = "http://127.0.0.1:3425/v1/models"
    $gwBody = $null
    try {
        $gwReq = [System.Net.HttpWebRequest]::Create($gwUri)
        $gwReq.Method = "GET"
        $gwReq.Timeout = 2000
        $gwReq.ReadWriteTimeout = 2000
        $gwReq.Proxy = $null
        $gwReq.KeepAlive = $false
        $gwResp = $gwReq.GetResponse()
        try {
            $gwReader = New-Object System.IO.StreamReader($gwResp.GetResponseStream(), [System.Text.Encoding]::UTF8)
            $gwBody = $gwReader.ReadToEnd()
        } finally {
            $gwResp.Close()
        }
    } catch {
        [Console]::Error.WriteLine("Magpie 本地网关 (127.0.0.1:3425) 未启动或不可达，已拦截本次派发。")
        Write-GatewayBlock "connect_failed"
        exit 53
    }
    $gwData = $null
    if (-not [string]::IsNullOrWhiteSpace($gwBody)) {
        try { $gwData = $gwBody | ConvertFrom-Json } catch { $gwData = $null }
    }
    if ($null -eq $gwData) {
        [Console]::Error.WriteLine("Magpie 本地网关 (127.0.0.1:3425) 未启动或不可达，已拦截本次派发。")
        Write-GatewayBlock "invalid_response"
        exit 53
    }
    # 面板模型策略：magpie-models.json 存在、enforce=true 且 models 非空时以面板列表为准。
    # 模型在面板列表中即放行（网关 /v1/models 尚未同步手动添加的模型也不拦截）；否则 exit 53。
    $panelEnforce = $false
    $panelModels = @()
    $panelPolicyFile = Join-Path $runsDir "magpie-models.json"
    if (Test-Path -LiteralPath $panelPolicyFile -PathType Leaf) {
        try {
            $panelRaw = [System.IO.File]::ReadAllText($panelPolicyFile, [System.Text.Encoding]::UTF8)
            if ($null -ne $panelRaw) { $panelRaw = $panelRaw.TrimStart([char]0xFEFF) }
            if (-not [string]::IsNullOrWhiteSpace($panelRaw)) {
                $panelData = $panelRaw | ConvertFrom-Json
                if ($null -ne $panelData -and $panelData.enforce -eq $true -and $null -ne $panelData.models) {
                    $panelModels = @($panelData.models | Where-Object {
                        $null -ne $_ -and -not [string]::IsNullOrWhiteSpace([string]$_)
                    } | ForEach-Object { ([string]$_).Trim() })
                    if ($panelModels.Count -gt 0) { $panelEnforce = $true }
                }
            }
        } catch {
            # 策略文件损坏时退回网关列表校验，绝不因读策略失败而误放行 / 误拦截
            $panelEnforce = $false
            $panelModels = @()
        }
    }
    if ($panelEnforce) {
        if (-not ($panelModels -contains $effectiveModel)) {
            [Console]::Error.WriteLine("模型 '$effectiveModel' 不在 Magpie 面板模型策略中，已拦截本次派发。")
            Write-GatewayBlock "model_not_in_panel"
            exit 53
        }
    } elseif ($Model -and $Model.Trim()) {
        $gwModels = @()
        if ($null -ne $gwData.data) { $gwModels = @($gwData.data | ForEach-Object { [string]$_.id }) }
        if (-not ($gwModels -contains $Model.Trim())) {
            [Console]::Error.WriteLine("模型 '$Model' 不在当前 Magpie 网关可用列表中，已拦截本次派发。")
            Write-GatewayBlock "model_not_listed"
            exit 53
        }
    }
}

# ---- 初始化运行记录 ----
[void][System.IO.Directory]::CreateDirectory($runsDir)

# ---- 首次显式 -Project 时记忆会话绑定（已存在绑定且未传 -BindConversation 时不覆盖）----
try {
    if ($conversationId) {
        $explicitProject = if ($PSBoundParameters.ContainsKey("Project")) { ([string]$Project).Trim() } else { "" }
        if ($explicitProject -and $explicitProject -ne "all") {
            $convMap = Read-ConversationProjects
            if ($null -ne $convMap -and (-not $convMap.ContainsKey($conversationId) -or $BindConversation)) {
                $convMap[$conversationId] = $explicitProject
                Write-ConversationProjects $convMap
            }
        }
    }
} catch { }

# ---- 同步 runtime.json 指针（供 /api/config 等外部消费者定位项目路径）----
# 容错写：任何异常仅吞掉，绝不阻塞任务派发；内容一致时跳过以免并发重复写。
try {
    $runtimePath = Join-Path $runsDir "runtime.json"
    $watchPath = if ($PSCommandPath) { $PSCommandPath } else { Join-Path $PSScriptRoot "run-dsh-watch.ps1" }
    $publicPath = Join-Path $PSScriptRoot "public"
    $needWrite = $true
    if (Test-Path -LiteralPath $runtimePath -PathType Leaf) {
        $needWrite = $false
        try {
            $existingRt = [System.IO.File]::ReadAllText($runtimePath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
            if ([string]$existingRt.projectRoot -ne [string]$PSScriptRoot) { $needWrite = $true }
            if ([string]$existingRt.watchScript -ne [string]$watchPath) { $needWrite = $true }
        } catch {
            $needWrite = $true
        }
    }
    if ($needWrite) {
        $rtLines = New-Object System.Collections.Generic.List[string]
        $rtLines.Add('  "projectRoot": ' + (JsonStr $PSScriptRoot))
        $rtLines.Add('  "publicDir": ' + (JsonStr $publicPath))
        $rtLines.Add('  "watchScript": ' + (JsonStr $watchPath))
        $rtLines.Add('  "updatedAt": ' + (JsonStr (Get-UtcIso (Get-Date))))
        $rtText = "{`n" + ($rtLines -join ",`n") + "`n}`n"
        [System.IO.File]::WriteAllText($runtimePath, $rtText, $utf8NoBom)
    }
} catch { }

$runId = (Get-Date -Format "yyyyMMdd-HHmmss") + "-" + ([Guid]::NewGuid().ToString("N").Substring(0, 4))
$jsonlPath = Join-Path $runsDir ($runId + ".jsonl")
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$meta = [ordered]@{
    runId            = $runId
    title            = $Title
    provider         = $effectiveProvider
    model            = $effectiveModel
    reasoningEffort  = $effectiveReasoningEffort
    mode             = $(if ($Mode) { $Mode.ToLowerInvariant() } else { "workspace-write" })
    workDir          = $(try { $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($WorkDir) } catch { [string]$WorkDir })
    project          = $(if ($Project) { $Project.Trim() } else { "" })
    conversationId   = $conversationId
    pid              = $null
    status           = "running"
    exitCode         = $null
    startTime        = Get-UtcIso (Get-Date)
    endTime          = $null
    durationMs       = $null
}
# 可选升级标记 / 任务键：只在显式传入时进入 meta，未传时字典里连键都不存在
if ($Escalated.IsPresent) { $meta.escalated = $true }
$taskKeyValue = if ($null -ne $TaskKey) { $TaskKey.Trim() } else { "" }
if ($taskKeyValue) { $meta.taskKey = $taskKeyValue }
Write-Meta $meta

function Complete-Run([string]$Status, $ExitCode) {
    # 看板 /kill 会并发改写同一份 meta：先读盘，保留外部写入的 interrupted（含其退出码）
    $interrupted = $false
    $metaPath = Join-Path $runsDir ($script:meta.runId + ".meta.json")
    if (Test-Path -LiteralPath $metaPath -PathType Leaf) {
        try {
            $existing = Get-Content -LiteralPath $metaPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($existing.status -eq "interrupted") {
                $interrupted = $true
                if ($null -ne $existing.exitCode) { $ExitCode = $existing.exitCode }
            }
        } catch {}
    }
    $script:meta.status = if ($interrupted) { "interrupted" } else { $Status }
    $script:meta.exitCode = $ExitCode
    $script:meta.endTime = Get-UtcIso (Get-Date)
    $script:meta.durationMs = [long][Math]::Round($sw.Elapsed.TotalMilliseconds)
    Write-Meta $script:meta
}

if (-not (Test-Path -LiteralPath $agentScript -PathType Leaf)) {
    [Console]::Error.WriteLine("未找到 run-dsh-agent.ps1：$agentScript")
    Complete-Run "error" 127
    exit 127
}

# ---- 启动子进程 ----
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = (Get-Process -Id $PID).Path   # 当前宿主（powershell.exe 或 pwsh）
$psi.Arguments = ($agentArgs -join " ")
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.CreateNoWindow = $true
$psi.StandardOutputEncoding = $utf8NoBom
$psi.StandardErrorEncoding = $utf8NoBom
try { [Console]::OutputEncoding = $utf8NoBom } catch {}

$proc = New-Object System.Diagnostics.Process
$proc.StartInfo = $psi
$writer = $null
$finalized = $false
try {
    if (-not $proc.Start()) { throw "无法启动 run-dsh-agent.ps1。" }
    $meta.pid = $proc.Id
    Write-Meta $meta

    $writer = New-Object System.IO.StreamWriter($jsonlPath, $false, $utf8NoBom)
    $writer.AutoFlush = $true

    $stdout = $proc.StandardOutput
    $stderr = $proc.StandardError
    $errTask = $stderr.ReadLineAsync()
    $outTask = $stdout.ReadLineAsync()
    $outOpen = $true
    $errOpen = $true
    $finalSeenAt = $null
    $finalOk = $false
    $orphanTimeout = $false
    while ($outOpen -or $errOpen) {
        # final 事件之后若进程迟迟不退出（孤儿后台子进程句柄拖住管道），超时自愈收尾
        if ($null -ne $finalSeenAt -and -not $proc.HasExited -and ((Get-Date) - $finalSeenAt).TotalSeconds -ge 10) {
            $orphanTimeout = $true
            break
        }
        if ($outOpen -and $outTask.IsCompleted) {
            $line = $outTask.Result
            if ($null -eq $line) { $outOpen = $false } else {
                $outTask = $stdout.ReadLineAsync()
                # 以对象形式开头结尾的行视为 JSON 原样保留，其余包装为 raw 记录
                $t = $line.Trim()
                if ($t.StartsWith("{") -and $t.EndsWith("}")) { $record = $line } else { $record = $null }
                if ($null -eq $record) {
                    if ($t.Length -eq 0) { continue }
                    $record = '{"ts":' + (JsonStr (Get-UtcIso (Get-Date))) + ',"type":"raw","text":' + (JsonStr $line) + '}'
                } else {
                    # 记录 final 事件的时间与结果，作为防挂死收尾时的状态判定依据
                    try {
                        $obj = $record | ConvertFrom-Json
                        if ($obj.type -eq "final") {
                            $finalSeenAt = Get-Date
                            $finalOk = ($null -ne $obj.reason -and $obj.reason.kind -eq "completed")
                        }
                    } catch {}
                }
                $writer.WriteLine($record)
                [Console]::Out.WriteLine($line)
            }
        }
        if ($errOpen -and $errTask.IsCompleted) {
            $line = $errTask.Result
            if ($null -eq $line) { $errOpen = $false } else {
                $errTask = $stderr.ReadLineAsync()
                [Console]::Error.WriteLine($line)
            }
        }
        if (($outOpen -and -not $outTask.IsCompleted) -or ($errOpen -and -not $errTask.IsCompleted)) {
            Start-Sleep -Milliseconds 20
        }
    }
    if (-not $orphanTimeout -and $null -ne $finalSeenAt -and -not $proc.HasExited) {
        # 流已读完但进程未退：给到 final 后 10s 的剩余窗口，仍未退出则按挂死处理
        $remainMs = [int][Math]::Max(0, 10000 - ((Get-Date) - $finalSeenAt).TotalMilliseconds)
        if (-not $proc.WaitForExit($remainMs)) { $orphanTimeout = $true }
    }
    if ($orphanTimeout) {
        [Console]::Error.WriteLine("[run-dsh-watch] 检测到 final 事件后进程未在 10s 内退出，自动清理残留句柄并收尾。")
        try { & taskkill.exe /PID $proc.Id /T /F 2>&1 | Out-Null } catch {}
        if ($finalOk) { $code = 0; $status = "done" } else { $code = 1; $status = "error" }
        Complete-Run $status $code
        $finalized = $true
    } else {
        $proc.WaitForExit()
        $code = $proc.ExitCode
        $status = switch ($code) { 0 { "done" } 125 { "timeout_thinking" } 124 { "timeout_idle" } default { "error" } }
        Complete-Run $status $code
        $finalized = $true
    }
} catch {
    [Console]::Error.WriteLine("run-dsh-watch 发生异常：$($_.Exception.Message)")
    $code = 1
    Complete-Run "error" $code
    $finalized = $true
} finally {
    if ($writer) { $writer.Dispose() }
    if ($proc.Id -and -not $proc.HasExited) {
        try { & taskkill.exe /T /F /PID $proc.Id 2>&1 | Out-Null } catch { try { $proc.Kill() } catch {} }
    }
    if (-not $finalized) { try { Complete-Run "error" 1 } catch {} ; $code = 1 }
    $proc.Dispose()
}
exit $code
