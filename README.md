# DSH 飞行记录仪（dsh-flight-recorder）

把 `run-dsh-agent.ps1`（DSH 子代理）的每次运行实时录制成 JSONL 日志，并用本地网页回放查看事件流。零第三方依赖，只需要 Node.js 20+ 与 PowerShell 5.1+。

## 文件说明

| 文件 | 作用 |
| --- | --- |
| `run-dsh-watch.ps1` | 采集包装脚本：包装 `run-dsh-agent.ps1`（强制 `-Json`），派发前做 Magpie 健康闸门，逐行录制并原样输出 |
| `core.mjs` | 数据与任务控制层（供独立服务端与 Antigravity Sidecar 共用）：运行列表指纹缓存、事件读取、强杀、清理 / 删除 / 项目重命名、`resolvePublicAsset` 安全静态资源解析（目录穿越防护 + MIME 白名单）、`getRunsReadHealth` 与 `checkSystemHealth`（运行目录 + Magpie 网关探测 + 网关拦截记录 + 模型策略 + 开机自启）、网关拦截记录删除 / 清空、`scanJsonl` 逐事件累加 Token 用量与缓存命中率、`computeUsageRates` 派生 `outputTokPerSec` / `totalTokPerSec`；文件变更由 `server.mjs` / Sidecar 按 mtime 热加载，无需重启进程 |
| `server.mjs` | 零依赖 Node.js HTTP 传输层：复用 `core.mjs`，提供 REST + SSE 接口与静态页面，仅监听 `127.0.0.1` |
| `package.json` | 零依赖工程清单：`type: module`、`engines.node >= 20`，脚本 `npm start` / `npm test` |
| `tests/recorder.test.mjs` | `node:test` 零依赖回归测试（15 项）：Test 1–9 覆盖静态资源清单与安全边界、前端 ESM 依赖图与 HTML 一致性、核心数据层隔离闭环、双端路由表一致性、`checkSystemHealth` 容错与假网关、`server.mjs` 真实 HTTP 冒烟、会话绑定与 5 级归类闭环（含 `.dsh-project` 锚点）、Sidecar 单文件打包与接口 CORS 约束、Token 用量聚合与速率计算；**Test 10** 网关拦截记录删除 / 清空、面板模型策略与开机自启（mock 注册表，不碰真实 HKCU）；**Test 11** 项目名规范化自动合并（含迭代后缀）、主目录假项目过滤、子仓库防误吸 + 路由 / 脚本静态契约；**Test 12** `core.mjs` 动态热加载（改写后无需重启进程，pid 不变）；**Test 13** `maxTokens` 截断标记（`final.reason.kind=max-tokens`）与 `escalated` / `taskKey` 透传；**Test 14** `run-dsh-watch.ps1` 新参数 `-Escalated` / `-TaskKey` 的真实双场景（旧调用零新增键、显式传参精确落盘、空白键视为未传、绝不透传给子代理）；**Test 15** P2 安全与并发加固：`server.mjs` 对全部 POST 写请求做 Origin / Host 校验（跨站 Origin、`Origin: null`、DNS rebinding Host 一律 403 `{ error: 禁止跨站写入请求 }` 且无写副作用，回环 `127.0.0.1` / `localhost` / `[::1]` 与无 Origin 的本地脚本放行，只读 GET 不受影响）+ `gateway-blocks.jsonl` 并发追加防丢行（删除「读 → 改 → 原子写回」窗口期被外部追加的行必须合并保留，`clearGatewayBlocks` 与删除共用串行队列） |
| `scripts/check-watch-ps51.ps1` | Windows PowerShell 5.1 兼容闸门：遍历仓库内全部 `*.ps1`，校验 UTF-8 BOM（前三字节 `EF BB BF`）并用 AST 解析器检查语法；全部通过打印 `[PASS]` 并 `exit 0`，否则逐项 `[FAIL]` 并 `exit 1` |
| `start-monitor.ps1` | 一键启动服务端（静默后台进程）并用默认浏览器打开看板 |
| `dsh-launcher.exe` | 原生 GUI 启动器：探测 4399，未监听则静默拉起服务端，再用 Edge 应用窗口打开看板 |
| `launcher.cs` | `dsh-launcher.exe` 的 C# 源码，可用系统自带 `csc.exe` 重新编译 |
| `create-desktop-shortcut.ps1` | 在当前用户桌面创建指向 `dsh-launcher.exe` 的快捷方式 |
| `public/index.html` | 前端唯一页面骨架：主题预置（避免浅/深色闪烁）、顶栏 / 任务列表 / 详情 / 泳道 / 统计容器；按序引入 6 层样式表，末尾以 `<script type="module" src="/js/main.js">` 加载 ESM 入口 |
| `public/css/` | 6 层样式表，按加载顺序分层：`tokens.css`（设计令牌与双主题变量）→ `shell.css`（骨架与顶栏）→ `detail.css`（详情与事件时间线）→ `views.css`（泳道与统计视图）→ `responsive-motion.css`（窄屏适配与动效）→ `features.css`（项目胶囊、对比、健康诊断、弹层等扩展功能） |
| `public/js/` | 原生 ES Modules 分层架构，无打包器：`main.js` 为入口与启动编排；`core/`（单例门面 `app`、状态、工具、桌面通知）；`data/`（事件 / 项目纯数据层 + `store` 业务装配与 SSE）；`render/`（侧栏 / 详情 / 分析视图渲染）；`features/`（健康诊断、项目重命名与删除、重跑命令与预算、双任务对比，由 `features/index.js` 统一注册） |

> 仓库内所有 `.ps1`（含 `scripts/check-watch-ps51.ps1`）必须保存为 **UTF-8 with BOM**（前 3 字节 `EF BB BF`）。Windows PowerShell 5.1 会按 ANSI 解码无 BOM 文件，中文注释与字符串会导致语法错误；`scripts/check-watch-ps51.ps1` 会一次性校验 BOM 与 PS 5.1 语法。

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

# 首次带 -Project 派发即把当前对话记忆到该看板，之后同一对话的任务自动归类
powershell -ExecutionPolicy Bypass -File .\run-dsh-watch.ps1 -WorkDir "d:\Workspaces\demo" -Project "看板示例" -Prompt "总结这个仓库的结构"
```

浏览器打开 `http://127.0.0.1:4399`，页面通过 SSE 自动刷新运行列表与事件流。

## 日志目录

`%USERPROFILE%\.dsh-runs\`，每个任务生成两个文件：

- `<runId>.meta.json`：元信息（`title` / provider / model / reasoningEffort / mode / workDir / project / conversationId / pid / status / exitCode / 起止时间 / durationMs）
- `<runId>.jsonl`：逐行实时追加（UTF-8 无 BOM），保留 `run-dsh-agent.ps1 -Json` 的原始 stdout 行；非 JSON 行包装为 `{"ts":"...","type":"raw","text":"..."}`

目录内另有五个非任务文件：

- `runtime.json`：路径指针（`projectRoot` / `publicDir` / `watchScript` / `updatedAt`）。服务端启动时写入，`run-dsh-watch.ps1` 每次派发前同步更新（内容一致则跳过），供 `GET /api/config` 与外部消费者定位项目路径。
- `gateway-blocks.jsonl`：Magpie 网关健康闸门的拦截诊断记录。每次派发前探测 `/v1/models`（超时 2s），连接失败 / 响应非法 / 模型未列出，或面板模型策略已启用且实际模型不在策略列表内（`model_not_in_panel`）时追加一行 JSON 并 `exit 53`。该记录独立于任务日志，不生成 `.meta.json`，因此不会污染看板任务列表与统计；可通过 `POST /api/health/blocks/delete` 逐条删除、`POST /api/health/blocks/clear` 一键清空。
- `project-aliases.json`：项目显示名别名映射（看板重命名持久化）。
- `conversation-projects.json`：Antigravity 会话 ID → 看板名绑定表（`{ "<conversationId>": "<看板名>" }`，无 BOM UTF-8、2 空格缩进、原子写回）。`run-dsh-watch.ps1` 首次显式 `-Project` 时自动记忆，看板内绑定弹窗亦可写入；文件缺失 / 带 BOM / JSON 损坏一律按空表处理，绝不阻断任务派发。
- `magpie-models.json`：面板模型策略（`{ "enforce": boolean, "models": string[] }`，原子写回）。`enforce` 为 `true` 时派发前校验实际模型必须在 `models` 中，否则按 `model_not_in_panel` 拦截；文件缺失按默认放行（`enforce: true` + 空列表 → 闸门不生效）。由 `POST /api/health/magpie-models` 维护。

`status` 取值：`running` | `done` | `timeout_thinking` | `timeout_idle` | `error` | `interrupted`。

- 退出码映射：`0→done`、`125→timeout_thinking`、`124→timeout_idle`、其余→`error`；网关闸门 `53` 在创建任务记录前即退出，不产生 `.meta.json`。
- `interrupted`：看板 `/kill` 手动终止，或服务端自愈发现进程已消失。
- `-Title` 写入 meta 的 `title` 字段，用于看板列表与桌面通知。

未显式传 `-Provider` / `-Model` / `-ReasoningEffort` 时，包装脚本从 `…\antigravity-codex-dsh-desk\data\settings.json` 的 `.dsh` 读取与 `run-dsh-agent.ps1` 相同的实际配置并写入 meta；读取失败才回退 `deepseek-official` / `deepseek-flash` / `off`，不再硬编码失真值。包装脚本退出码与子脚本一致，可直接替换原有调用。

`/kill` 会先改写 meta 为 `interrupted`（`exitCode = -1`），包装脚本收尾前会重读 meta，保留该状态，避免竞态覆写成 `error`。

## 服务端

```powershell
node .\server.mjs                 # 默认 4399（等价 npm start）
node .\server.mjs --port 4500     # 指定端口
$env:PORT=4500; node .\server.mjs # 或用环境变量

npm test                          # 运行 15 项 node:test 回归测试
```

| 接口 | 说明 |
| --- | --- |
| `GET /`、`GET /index.html` | 前端页面 |
| `GET /preload.js` | 独立模式占位（`// standalone mode`），让页面在浏览器中静默降级 |
| `GET /api/runs` | `{ runs: [...], signature }`，按 `startTime` 倒序，每项为 meta 字段 + `eventCount` / `usageSummary`（含 `outputTokPerSec` / `totalTokPerSec` 速率）/ `lastEventTime` / `stalled` / `errorReason` |
| `GET /api/config` | `{ ok, mode: "standalone", projectRoot, publicDir, watchScript, runsHealth, conversationId, boundProject, rawBoundProject }`：服务端路径与运行目录读取健康状态；`conversationId` 取 `ANTIGRAVITY_CONVERSATION_ID`，`boundProject` 为该会话当前绑定的看板名（未绑定为空串），`rawBoundProject` 为未叠别名映射的原始值 |
| `GET /api/health` | 系统健康诊断：`{ ok, ts, runs: { dir, exists, metaCount, latestWriteAt, lastError }, magpie: { url, reachable, statusCode, latencyMs, modelCount, models, error }, gatewayBlocks: { total, recent }, modelPolicy: { enforce, models, file, exists, error }, magpieAutostart: { supported, enabled, exeExists, command } }`；网关探测默认 1500ms 超时，各步骤独立容错 |
| `POST /api/health/blocks/delete` | 删除一条网关拦截记录：body `{ ts?, model?, title? }` 至少提供一个，多字段按 AND 精确匹配，只删最新一条命中行；成功 `{ ok, removed: 1, remaining, total }`，无定位字段 400，未命中 / 文件缺失 404，其余行（含损坏行）原样保留并原子重写 |
| `POST /api/health/blocks/clear` | 清空网关拦截记录：忽略 body，直接删除 `gateway-blocks.jsonl`，返回 `{ ok, cleared, existed }`；文件不存在时 `cleared: 0`，可重复调用（幂等） |
| `POST /api/health/magpie-models` | 面板模型策略：body `{ action, model?, models?, enforce? }`，`action` 为 `add` / `remove` / `sync` / `toggle_enforce`；`enforce` 可解析 `true`/`false`/`1`/`0`/`yes`/`no`/`on`/`off` 且优先于翻转；返回 `{ ok, action, added, removed, enforce, models, modelPolicy }`，持久化到 `~/.dsh-runs/magpie-models.json` 的 `{ enforce, models }`；模型名大小写不敏感去重，上限 200 个（单个 ≤ 200 字符），非法 action / 空 model / `sync` 缺数组 / 非法 enforce 返回 400 |
| `POST /api/health/magpie-autostart` | Magpie 开机自启：body `{ enabled: true\|false }`，通过 `reg.exe` 写入 / 删除 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\MagpieGateway`，命令行为 `"<magpie.exe>" tray`；返回 `{ ok, enabled, magpieAutostart }`；缺少 `enabled`、非 Windows 或找不到可执行文件返回 400，注册表操作失败返回 500 |
| `GET /api/run/events?id=` | `{ meta, events: [{ lineNo, raw, data? }] }`（新式，query 传 id） |
| `GET /api/runs/:id/events` | 同上（旧式，路径传 id，保留兼容） |
| `GET /api/stream` | SSE：连接时推送 `event: snapshot`（`{ runs }`）；之后每 500ms 检测目录变化，有变化时推送 `event: update`（`{ runs, changedRunIds }`），15s 心跳 |
| `POST /api/run/kill` | JSON body `{ id }` 或 query `?id=`；仅允许 `status=running` 且 `pid` 合法的任务，Windows 用 `taskkill /PID <pid> /T /F`，成功后 meta 置为 `interrupted`、`exitCode=-1`。未在运行或缺少 pid 返回 409 |
| `POST /api/runs/:id/kill` | 同上（旧式，路径传 id，保留兼容） |
| `POST /api/runs/cleanup` | 清理历史日志：`{"mode":"completed"}`（默认，删除全部非 running 任务）或 `{"mode":"keep_latest","keep":20}`（保留最近 N 条）；绝不删除 `status=running` 的任务，返回 `{ ok, deletedCount, remainingCount }` |
| `POST /api/projects/rename` | `{ from, to }`：项目显示名别名持久化，`to` 为空恢复默认名；名称上限 60 字，`all` 为保留名 |
| `POST /api/projects/bind-conversation` | `{ conversationId?, project?, unbind? }`：会话 ↔ 看板绑定持久化到 `conversation-projects.json`，返回 `{ ok, conversationId, project, rawProject, unbound, bindings }`；`project` 为空或 `unbind: true` 即解绑；`conversationId` 缺省时取 `ANTIGRAVITY_CONVERSATION_ID`，缺失 / 非法 / 超 128 字返回 400，`all` 为保留名 |
| `POST /api/run/delete` | `{ id }`：删除单条非运行中任务的 `.meta.json` 与 `.jsonl`；任务不存在 404，运行中 409 |
| `POST /api/projects/delete` | `{ project }`：批量删除该项目下非运行中任务，运行中任务一律跳过（返回 `skippedRunning`），无运行中残留时清理别名 |

所有 POST 写接口在路由分发前统一校验来源：带 `Origin` 头时仅放行 `http(s)://127.0.0.1`、`localhost`、`[::1]`（忽略大小写与端口），不带 `Origin` 时校验 `Host` 必须为本机名（防 DNS rebinding），否则返回 403 `{ error: '禁止跨站写入请求' }` 且不产生写副作用；只读 GET 不受影响。

服务仅监听 `127.0.0.1`。停止服务时只结束监听 4399 的进程，避免误杀其他 node：

```powershell
Get-NetTCPConnection -LocalPort 4399 -State Listen |
    ForEach-Object { Stop-Process -Id $_.OwningProcess }
```

## core.mjs 热加载（免重启）

- **`server.mjs`**：不再顶层静态 `import './core.mjs'`，改为按 `mtimeMs` 动态 `import(pathToFileURL(CORE_FILE) + '?t=<mtimeMs>')`。每个请求经 `getCore()` 取当前实例，500ms stat 节流：mtime 未变直接复用内存实例，变化才重新加载。改完 `core.mjs` 保存即生效，**无需重启 node 进程**，pid 保持不变。
- **Sidecar（插件内 `sidecars/monitor/sidecar.mjs`，复用本仓库 `core.mjs`）**：`core.mjs` 与 `sidecar-bundle.mjs` 各自按 mtimeMs 指纹动态加载（同样 500ms stat 节流），路由内一律 `const core = await getCore()`，绝不闭包启动时的旧引用；改前端 `public/` 后刷新页面即生效。改 `sidecar.mjs` 自身会主动退出，由 `sidecar.json` 的 `restart_policy` 拉起新代码。
- **失败兜底**：热加载遇到半保存 / 语法错误时，两端都保留上一个可用实例继续服务，仅在日志打印 `[core] 热加载失败`；文件修好后下一次 mtime 变化自动恢复，不会把服务卡死。

## 看板

- **Apple 极简浅色**：SF 字体栈、系统蓝、克制留白；**液态玻璃深色**：半透明层次与柔和描边。右上角按钮切换，选择存于 `localStorage`（`dsh_theme`）。
- 三种视图：详情视图、并发时间轴（泳道）、模型统计；支持搜索、状态筛选、自动跟随最新、事件时间线自动滚动、纯生命周期心跳过滤。
- 顶栏健康胶囊：点击展开 `/api/health` 诊断弹层（运行目录、Magpie 网关、最近网关拦截记录），空态给出真实原因；弹层内可逐条删除或一键清空网关拦截记录、增删面板模型策略并切换拦截开关、启用 / 禁用 Magpie 开机自启。
- 任务操作：停止运行中任务、复制同参数 PowerShell 重跑命令、删除单条历史任务、导出 Markdown 复盘报告、A/B 双任务对比。
- 项目管理：项目胶囊重命名（持久化）与按项目批量删除；支持平铺 / 分组视图。
- 对话绑定：项目胶囊栏尾部 `+ 绑定对话`（已绑定时为 `换绑`）胶囊打开独立绑定弹窗，选已有看板或直接输入新名称；已绑定看板哪怕 0 任务也保留一枚占位胶囊（详见下文「新会话自动归类看板」）。
- 桌面通知：任务从运行中结束（完成 / 异常 / 超时 / 中断）时弹窗提醒。
- 「清理历史」按钮等价于 `keep_latest`，默认保留最近 20 条。

## Token 用量与速率（tok/s）

- **后端聚合**：`core.mjs` 的 `scanJsonl` 逐事件累加 `inputTokens` / `outputTokens` / `cacheReadTokens` / `totalTokens`，缓存命中率仍为 `round(cacheReadTokens / (inputTokens + cacheReadTokens) × 100)`（0–100 整数）。原有 `totalTokens` 与缓存命中率的累加口径不变，速率只是派生字段，不反向影响聚合值。
- **后端速率**：`computeUsageRates` 会在 `usageSummary` 中输出 `outputTokPerSec` 与 `totalTokPerSec`（保留 1 位小数）。有效耗时的优先级为 `meta.durationMs` → 已结束任务的 `endTime - startTime` → 运行中任务的最近事件时间（缺失则取当前时间）减去 `startTime`；耗时不足 **500ms** 或没有有效用量时返回 `null`，避免短时毛刺与 `0 / Infinity` 展示。
- **卡片徽标**：任务卡第 3 行在缓存百分比之后新增 `.mini-rate` 输出速率徽标；`running` 态带 `is-live` 高亮，并随 1s 计时器（`tickTimers`）每秒重算刷新，速率无效时隐藏徽标而非写死 `0 tok/s`。展示格式：`<100` 保留 1 位小数、`100–999` 取整、`≥1000` 缩写为 `1.5k tok/s`。
- **详情与导出**：详情抽屉的「输出速率」行与指标条同步展示输出速率（有总吞吐时以括号附带「总吞吐」），Markdown 复盘报告也附带 `- 输出速率：…（总吞吐 …）` 一行。

## 新会话自动归类看板

新开一个 Antigravity 对话后，不必额外传参，任务就会自动落进指定看板。归类由 `core.mjs` 的 `resolveProjectInfo` / `deriveProjectEntry` 按 **5 级优先级**判定：

1. **显式 `-Project`**：写入 meta 的 `project`，最高优先；
2. **Antigravity 会话绑定**：按 meta 的 `conversationId` 查 `~/.dsh-runs/conversation-projects.json`，命中即归属该看板；
3. **目录锚点 `.dsh-project`**：从 `workDir` 起向上最多 4 层找该普通文件，取首行非空文本（去 BOM，≤ 60 字符）；
4. **`.git` / `.ai-memory` 标记根**：同样向上 ≤ 4 层，取最近标记目录名；
5. **`workDir` 末段目录名**，仍无结果则归入 `未分类`。

同批任务还会按「最短祖先路径」做子目录二次归并；第 2 / 3 级命中后按显式归类处理，不会被父工作区路径吞并。

两种零心智绑定方式（只需做一次，之后自动记住）：

- **看板内点选（推荐）**：Sidecar 看板项目胶囊栏尾部的 `+ 绑定对话` / `换绑` 胶囊 → 独立绑定弹窗，选已有看板或直接输入新名称保存；也可在项目胶囊 `✎` 重命名弹窗里点「绑定当前对话到此看板」，同一按钮再点一次即解绑。
- **首次带参调用**：首次以 `run-dsh-watch.ps1 -Project "<看板名>"` 派发时，脚本把当前 `ANTIGRAVITY_CONVERSATION_ID` → 看板名记入 `conversation-projects.json`；已有绑定默认不覆盖，需改绑时加 `-BindConversation`。

两处入口都只在能取到 `conversationId` 时出现，拿不到会话 ID 时给出明确提示而非静默失败。

## run-dsh-watch.ps1 参数

| 参数 | 说明 |
| --- | --- |
| `-WorkDir` | 任务工作目录，缺省为当前目录。 |
| `-Mode` | `read-only` / `workspace-write`。 |
| `-Provider` | 模型提供方；缺省从 `settings.json` 的 `.dsh` 读取。 |
| `-Model` | 模型名；缺省同上。 |
| `-ReasoningEffort` | `off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`；缺省同上。 |
| `-PromptFile` / `-Prompt` | 二选一，必填。 |
| `-TimeoutSec` | 空闲超时秒数，命中映射退出码 124。 |
| `-MaxThinkingSec` | 思考阶段超时秒数，命中映射退出码 125。 |
| `-SessionId` | 透传给 `run-dsh-agent.ps1` 的会话 ID。 |
| `-OutputFile` | 子脚本输出文件路径。 |
| `-Title` | 看板显示名，缺省为空字符串。 |
| `-Project` | 项目归属名，缺省空串即走上述 5 级自动归类；非空时写入 meta 的 `project`。看板侧校验 ≤ 60 字（超长返回 400），`all` 为保留名。若当前 `ANTIGRAVITY_CONVERSATION_ID` 尚无绑定，则同时把该会话记忆到 `conversation-projects.json`。 |
| `-BindConversation` | switch，缺省关闭。仅用于强制改绑：带上它即使会话已绑定，也会被覆盖为本次 `-Project`。 |
| `-Escalated` | 可选 switch，缺省关闭。仅在 meta 写入 `"escalated": true` 作为升级派发溯源标记，**绝不透传给 `run-dsh-agent.ps1`**，不传时 meta 连该键都不出现（完全向后兼容）。 |
| `-TaskKey` | 可选字符串，缺省空串。同样只写入 meta 的 `taskKey`（去首尾空白）；空 / 全空白视为未传，不写该键。适合与 `-Escalated` 搭配做任务级熔断 / 溯源，不参与子代理参数绑定。 |

会话 ID 由 `ANTIGRAVITY_CONVERSATION_ID` 自动注入 meta 的 `conversationId`，无需手工传参。

只改 `core.mjs`、`server.mjs` 链路或前端资源时无需重启服务（见上文「core.mjs 热加载」）。改动任意 `.ps1` 后建议先跑兼容闸门：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\check-watch-ps51.ps1
```

## 重新编译启动器

```powershell
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /target:winexe /optimize+ /nologo `
  /reference:System.Windows.Forms.dll `
  /out:"d:\Workspaces\03-桌面与效率工具\tools\dsh-flight-recorder\dsh-launcher.exe" `
  "d:\Workspaces\03-桌面与效率工具\tools\dsh-flight-recorder\launcher.cs"
```

`launcher.cs` 为子进程显式设置 `StandardOutputEncoding` / `StandardErrorEncoding` 为 UTF-8，`server.log` / `server.log.err` 中的中文不再乱码；每次启动结果追加到 `launcher.log`。启动器为 `winexe` 子系统，不会弹出控制台黑框。
