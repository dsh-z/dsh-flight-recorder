/**
 * core/state.js —— 全局状态 / DOM 引用 / 扩展钩子 / 运行模式 / API 端点
 * 切片 P1-2A：从 public/app.js 4–124 行原样搬迁（保留原注释与逻辑）。
 * 依赖方向：本模块为 DAG 最底层，不导入任何其他业务模块。
 */

// ---------- 状态 ----------
export const state = {
  runs: [],
  selectedId: null,
  statusFilter: 'all',
  typeFilter: 'all',
  events: [],
  eventsError: '',
  loadingEvents: false,
  runQuery: '',          // 左侧列表关键词
  evQuery: '',           // 时间线关键词
  view: 'detail',        // detail | swimlane | models
  detailView: 'timeline', // timeline | files
  cleanupKeep: 20,
  sse: null,
  retry: 0,
  timer: null,
  notifyEnabled: false,      // 桌面通知开关（持久化到 localStorage）
  statusSnapshot: new Map(), // runId -> 上一次状态
  statusSnapshotReady: false,
  signature: '',             // /api/runs 摘要签名（Sidecar 轮询据此判断是否需要刷新）
  pollTimer: null,           // Sidecar 轮询定时器
  polling: false,            // 轮询重入保护
  detailOpen: false,         // 窄屏单栏模式：是否已进入详情
  showHeartbeat: false,      // 事件流「显示心跳」开关（默认关闭，持久化）
  onlyFailed: false,         // 溢出菜单「仅看异常/失败」开关
  metaDrawerOpen: false,     // 详情头部折叠抽屉是否展开
  menuOpen: false,           // 顶栏 ··· 溢出菜单是否展开
  openSteps: new Set(),      // 已展开的步骤卡 key（callId）
  openThinks: new Set(),     // 已展开的思考块 key（lineNo）
  projectFilter: 'all',      // 项目筛选：'all' | 项目名（持久化 dsh_project_filter）
  groupByProject: false,     // 左侧列表：平铺 / 按项目分组（持久化 dsh_group_by_project）
  hostProject: '',           // 宿主（Antigravity）当前工作区目录名
  mode: 'standalone',        // 运行模式（/api/config）：sidecar | standalone
  conversationId: '',        // 宿主当前对话 ID（/api/config），空串表示拿不到会话
  boundProject: '',          // 当前对话已绑定的看板名（未指定 -Project 的任务自动归入此处）
  rawBoundProject: '',       // 绑定看板对应的原始目录名（rename 复用）
  conversationBindings: {},  // 全量会话绑定表：conversationId -> 看板显示名
  projExpanded: false,       // 项目胶囊栏：超过 4 个项目时是否展开全部
  collapsedProjects: new Set(), // 按项目分组时已折叠的项目名
  modelSortKey: 'runs',      // 模型统计排序键：runs | rate | err | dur | tokens | cache
  modelSortDir: 'desc',      // 模型统计排序方向：desc | asc
  swimSort: 'time',          // 并发时间轴排序：time（按开始时间）| dur（按耗时）
  // —— 切片 2 · 动效去重标记：只有「真正新增」的条目才播一次入场，轮询 / SSE 重绘绝不重播 ——
  seenRunIds: new Set(),     // 已见过的 runId（首屏播种，之后仅新增项播滑入）
  runsSeeded: false,         // 任务列表是否已完成首屏播种
  seenEventRunId: null,      // 事件去重键当前归属的 runId
  seenEventKeys: new Set(),  // 当前任务已见过的事件稳定键
  prevStats: null,           // 上一次顶栏计数 { running, done, error }
};

// ---------- 扩展钩子：供 features.js 等增量脚本挂载，异常绝不影响主流程 ----------
export const HOOKS = { afterRenderRuns: [], afterRenderMeta: [], afterRenderRight: [], afterRenderProjectBar: [] };
export function emitHook(name) {
  const list = HOOKS[name];
  if (!list) return;
  for (const fn of list) { try { fn(); } catch (e) { console.error('[dsh-hook]', name, e); } }
}

/** 注册钩子；返回注销函数，便于渲染层按需解绑。 */
export function on(name, fn) {
  if (!HOOKS[name] || typeof fn !== 'function') return () => {};
  HOOKS[name].push(fn);
  return () => {
    const i = HOOKS[name].indexOf(fn);
    if (i >= 0) HOOKS[name].splice(i, 1);
  };
}

export const HEARTBEAT_KEY = 'dsh_show_heartbeat';
export const HEARTBEAT_PHASES = new Set(['turn_start', 'step_start', 'step_end', 'turn_end']);

export const $ = (id) => document.getElementById(id);

/** 原 16 个 DOM 引用（模块加载即求值；ESM 为 defer，此时 DOM 已就绪）。 */
export const dom = {
  runListEl: $('runList'),
  timelineEl: $('timeline'),
  fileListEl: $('fileList'),
  swimlaneEl: $('swimlane'),
  metaEl: $('meta'),
  metaErrEl: $('metaErr'),
  emptyRunEl: $('emptyRun'),
  emptyAllEl: $('emptyAll'),
  evCountEl: $('evCount'),
  detailPaneEl: $('detailPane'),
  toastEl: $('toast'),
  modelStatsEl: $('modelStats'),
  runSearchEl: $('runSearch'),
  evSearchEl: $('evSearch'),
  projectBarEl: $('projectBar'),
  groupBtnEl: $('groupBtn'),
};

export const STATUS_LABEL = {
  running: '运行中',
  done: '已完成',
  timeout_thinking: '思考超时',
  timeout_idle: '空闲超时',
  error: '错误',
  interrupted: '已中断',
};
export const isErrorStatus = (s) => s === 'error' || s === 'timeout_thinking' || s === 'timeout_idle';

/** run.errorReason → 去首尾空白的字符串；非字符串或空串统一返回 ''。 */
export function errorReasonOf(r) {
  const v = r ? r.errorReason : null;
  return typeof v === 'string' ? v.trim() : '';
}

/** 超时/中断用琥珀色，错误用红色。 */
export const REASON_AMBER_STATUS = new Set(['timeout_thinking', 'timeout_idle', 'interrupted']);
export const reasonToneClass = (r) => (r && REASON_AMBER_STATUS.has(r.status) ? ' is-timeout' : '');

// ---------- 运行模式：Sidecar 右侧栏 vs 独立浏览器窗口 ----------
/**
 * Sidecar 面板：存在预加载注入的 window.sidecar.fetch（POST 自动带 x-sidecar-token），
 * 且无 SSE 可用 → 用 1500ms 轮询。独立窗口 → 保留 EventSource 500ms 推流。
 * 延迟到启动时求值：预加载脚本可能晚于主脚本加载完成。
 */
export const detectSidecar = () => Boolean(window.sidecar && typeof window.sidecar.fetch === 'function');
// 可变运行模式跨模块共享：模块内用 _isSidecar，外部一律走 isSidecar() / setSidecar()。
let _isSidecar = detectSidecar();
export const isSidecar = () => _isSidecar;
export const setSidecar = (v) => { _isSidecar = !!v; };
export const POLL_MS = 1500;

/** 统一请求：Sidecar 走 window.sidecar.fetch（鉴权注入），否则回退原生 fetch。 */
export async function apiFetch(url, options = {}) {
  const s = window.sidecar;
  if (s && typeof s.fetch === 'function') {
    try { return await s.fetch(url, options); }
    catch (e) { throw e instanceof Error ? e : new Error(String(e && e.message || e)); }
  }
  return fetch(url, options);
}

export const API_RUNS = '/api/runs';
export const apiRunEvents = (id) => '/api/run/events?id=' + encodeURIComponent(id);
export const apiRunKill = () => '/api/run/kill';
export const apiRunKillLegacy = (id) => '/api/runs/' + encodeURIComponent(id) + '/kill';
export const apiRunsCleanup = () => '/api/runs/cleanup';
