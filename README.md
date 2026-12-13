# DSH 飞行记录仪（dsh-flight-recorder）

把 `run-dsh-agent.ps1`（DSH 子代理）的每次运行实时录制成 JSONL 日志，并用本地网页回放查看事件流。零第三方依赖，只需要 Node.js 与 PowerShell 5.1+。

## 文件说明

| 文件 | 作用 |
| --- | --- |
| `run-dsh-watch.ps1` | 采集包装脚本：包装 `run-dsh-agent.ps1`（强制 `-Json`），逐行录制并原样输出 |
| `server.mjs` | 零依赖 Node.js 服务端：读取日志目录，提供 REST + SSE 接口与前端静态页面 |
| `start-monitor.ps1` | 一键启动服务端（静默后台进程）并用默认浏览器打开看板 |
| `dsh-launcher.exe` | 原生 GUI 启动器：探测 4399，未监听则静默拉起服务端，再用 Edge 应用窗口打开看板 |
| `launcher.cs` | `dsh-launcher.exe` 的 C# 源码，可用系统自带 `csc.exe` 重新编译 |
| `create-desktop-shortcut.ps1` | 在当前用户桌面创建指向 `dsh-launcher.exe` 的快捷方式 |
| `public/index.html` | 前端页面（Apple 极简浅色 / 液态玻璃深色双主题） |

> 三个 `.ps1` 必须保存为 **UTF-8 with BOM**（前 3 字节 `EF BB BF`）。Windows PowerShell 5.1 会按 ANSI 解码无 BOM 文件，中文注释与字符串会导致语法错误。

## 快速开始

```powershell
# 方式一：桌面快捷方式（推荐，双击后无控制台窗口）
powershell -ExecutionPolicy Bypass -File .\create-desktop-shortcut.ps1
# 桌面生成「DSH 飞行记录仪看板.lnk」，默认图标 shell32.dll,21

# 方式二：直接运行启动器
.\dsh-launcher.exe

# 方式三：命令行启动并打开浏览器（服务默认监听 127.0.0.1:4399）
powershell -ExecutionPolicy Bypass -File .\start-monitor.ps1
```

用包装脚本运行一个 DSH 任务（参数与 `run-dsh-agent.ps1` 常用参数一致）：

```powershell
powershell -ExecutionPolicy Bypass -File .\run-dsh-watch.ps1 `
    -WorkDir "d:\Workspaces\demo" -Mode read-only `
    -Provider magpie -Model "workbuddy/deepseek-v4.1-flash" -ReasoningEffort off `
    -TimeoutSec 300 -MaxThinkingSec 60 `
    -Title "仓库结构速览" `
    -Prompt "总结这个仓库的结构"

# 也可以用文件传入提示词
powershell -ExecutionPolicy Bypass -File .\run-dsh-watch.ps1 -WorkDir "d:\Workspaces\demo" -PromptFile .\task.md
```

浏览器打开 `http://127.0.0.1:4399`，页面通过 SSE 自动刷新运行列表与事件流。

## 日志目录

`%USERPROFILE%\.dsh-runs\`，每个任务生成两个文件：

- `<runId>.meta.json`：元信息（`title` / provider / model / reasoningEffort / mode / workDir / pid / status / exitCode / 起止时间 / durationMs）
- `<runId>.jsonl`：逐行实时追加（UTF-8 无 BOM），保留 `run-dsh-agent.ps1 -Json` 的原始 stdout 行；非 JSON 行包装为 `{"ts":"...","type":"raw","text":"..."}`

`status` 取值：`running` | `done` | `timeout_thinking` | `timeout_idle` | `error` | `interrupted`。

- 退出码映射：`0→done`、`125→timeout_thinking`、`124→timeout_idle`、其余→`error`。
- `interrupted`：看板 `/kill` 手动终止，或服务端自愈发现进程已消失。
- `-Title` 写入 meta 的 `title` 字段，用于看板列表与桌面通知。

未显式传 `-Provider` / `-Model` / `-ReasoningEffort` 时，包装脚本从 `…\antigravity-codex-dsh-desk\data\settings.json` 的 `.dsh` 读取与 `run-dsh-agent.ps1` 相同的实际配置并写入 meta；读取失败才回退 `deepseek-official` / `deepseek-flash` / `off`，不再硬编码失真值。包装脚本退出码与子脚本一致，可直接替换原有调用。

`/kill` 会先改写 meta 为 `interrupted`（`exitCode = -1`），包装脚本收尾前会重读 meta，保留该状态，避免竞态覆写成 `error`。

## 服务端

```powershell
node .\server.mjs                 # 默认 4399
node .\server.mjs --port 4500     # 指定端口
$env:PORT=4500; node .\server.mjs # 或用环境变量
```

| 接口 | 说明 |
| --- | --- |
| `GET /`、`GET /index.html` | 前端页面 |
| `GET /api/runs` | `{ runs: [...] }`，按 `startTime` 倒序，每项为 meta 字段 + `eventCount` / `usageSummary` / `lastEventTime` / `stalled` / `errorReason` |
| `GET /api/runs/:id/events` | `{ meta, events: [{ lineNo, raw, data? }] }` |
| `GET /api/stream` | SSE：连接时推送 `event: snapshot`（`{ runs }`）；之后每 500ms 检测目录变化，有变化时推送 `event: update`（`{ runs, changedRunIds }`） |
| `POST /api/runs/:id/kill` | 仅允许 `status=running` 且 `pid` 合法的任务；Windows 用 `taskkill /PID <pid> /T /F`，成功后 meta 置为 `interrupted`、`exitCode=-1`。未在运行或缺少 pid 返回 409 |
| `POST /api/runs/cleanup` | 清理历史日志：`{"mode":"completed"}`（默认，删除全部非 running 任务）或 `{"mode":"keep_latest","keep":20}`（保留最近 N 条）；绝不删除 `status=running` 的任务，返回 `{ ok, deletedCount, remainingCount }` |

服务仅监听 `127.0.0.1`。停止服务时只结束监听 4399 的进程，避免误杀其他 node：

```powershell
Get-NetTCPConnection -LocalPort 4399 -State Listen |
    ForEach-Object { Stop-Process -Id $_.OwningProcess }
```

## 看板

- **Apple 极简浅色**：SF 字体栈、系统蓝、克制留白；**液态玻璃深色**：半透明层次与柔和描边。右上角按钮切换，选择存于 `localStorage`（`dsh_theme`）。
- 三种视图：详情视图、并发时间轴、模型统计；支持搜索、状态筛选、自动跟随最新、事件时间线自动滚动。
- 桌面通知：任务从运行中结束（完成 / 异常 / 超时 / 中断）时弹窗提醒。
- 「清理历史」按钮等价于 `keep_latest`，默认保留最近 20 条。

## run-dsh-watch.ps1 参数

`-WorkDir` `-Mode`（read-only / workspace-write）`-Provider` `-Model` `-ReasoningEffort`（off / minimal / low / medium / high / xhigh / max）`-PromptFile` 或 `-Prompt`（二选一，必填）`-TimeoutSec` `-MaxThinkingSec` `-SessionId` `-OutputFile` `-Title`

`-Title` 为看板显示名，缺省为空字符串。

## 重新编译启动器

```powershell
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /target:winexe /optimize+ /nologo `
  /reference:System.Windows.Forms.dll `
  /out:"d:\Workspaces\03-桌面与效率工具\tools\dsh-flight-recorder\dsh-launcher.exe" `
  "d:\Workspaces\03-桌面与效率工具\tools\dsh-flight-recorder\launcher.cs"
```

`launcher.cs` 为子进程显式设置 `StandardOutputEncoding` / `StandardErrorEncoding` 为 UTF-8，`server.log` / `server.log.err` 中的中文不再乱码；每次启动结果追加到 `launcher.log`。启动器为 `winexe` 子系统，不会弹出控制台黑框。
