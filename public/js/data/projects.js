/**
 * data/projects.js —— 多项目纯数据层：项目名推导 / 稳定配色 / 筛选与分组偏好 / 宿主工作区
 * 切片 P1-2A：从 public/app.js 1553–1733 行搬迁，**不含 renderProjectBar**（渲染留在 render 层）。
 * 依赖方向：core/state.js、core/utils.js；绝不向上导入 render/、features/。
 *
 * 刷新解耦：原 loadProjectPrefs / setHostProjectFromUris 内部会调用 renderProjectBar()。
 * 这里改为接受可选回调 onRefresh / onHostProjectChange（由装配层注入渲染函数），
 * 未注入时只更新 state，由外部钩子（HOOKS.afterRenderProjectBar 等）择机重绘。
 */
import { state, dom } from '../core/state.js';
import { esc, toMs } from '../core/utils.js';

// ---------- 多项目：项目名推导 / 稳定配色 / 筛选与分组 ----------
export const PROJ_FILTER_KEY = 'dsh_project_filter';
export const GROUP_BY_PROJ_KEY = 'dsh_group_by_project';
const UNCLASSIFIED = '未分类';
/** 高对比度项目调色板（蓝 / 紫 / 绿 / 青 / 琥珀 / 玫红），全部走 --dsh- 变量。 */
const PROJECT_PALETTE = [
  'var(--dsh-blue)', 'var(--dsh-purple)', 'var(--dsh-green)',
  'var(--dsh-cyan)', 'var(--dsh-amber)', 'var(--dsh-rose)',
];

/** 目录末级名：兼容 Windows 反斜杠 / POSIX 斜杠 / 末尾分隔符。 */
export function pathTail(p) {
  const s = String(p == null ? '' : p).trim().replace(/[\\/]+$/, '');
  if (!s) return '';
  const parts = s.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/**
 * 项目名：优先取后端新增字段 run.projectName；
 * 旧后端未传时从 run.workDir 末级目录名兜底，前后端解耦、立即可用。
 */
export function projectNameOf(run) {
  if (!run) return UNCLASSIFIED;
  if (typeof run.projectName === 'string' && run.projectName.trim()) return run.projectName.trim();
  return pathTail(run.workDir) || UNCLASSIFIED;
}

/** 稳定项目色：项目名简单哈希 → 调色板固定取色（同名恒同色）。 */
export function projectColor(name) {
  const s = String(name == null ? '' : name);
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 1000003;
  return PROJECT_PALETTE[Math.abs(h) % PROJECT_PALETTE.length];
}

/** 统一取数：projectFilter === 'all' → 全量；否则仅该项目的 runs。 */
export function getProjectScopedRuns() {
  if (state.projectFilter === 'all') return state.runs;
  return state.runs.filter((r) => r && projectNameOf(r) === state.projectFilter);
}

/** 项目聚合：任务数 / 运行中数 / 最近活跃；按任务数、最近活跃排序。 */
export function projectAggregates() {
  const map = new Map();
  for (const r of state.runs) {
    if (!r) continue;
    const name = projectNameOf(r);
    let a = map.get(name);
    if (!a) { a = { name, total: 0, running: 0, last: 0 }; map.set(name, a); }
    a.total++;
    if (r.status === 'running') a.running++;
    const t = Math.max(toMs(r.startTime) || 0, toMs(r.lastEventTime) || 0);
    if (t > a.last) a.last = t;
  }
  return [...map.values()].sort((a, b) => b.total - a.total || b.last - a.last || a.name.localeCompare(b.name));
}

/** 图钉图标：绑定态标识。内联 SVG 跟随文字色，不依赖图标字体。 */
export const PROJ_PIN_SVG =
  '<svg viewBox="0 0 12 12" width="9" height="9" aria-hidden="true" focusable="false">' +
    '<path fill="currentColor" d="M8.2 1.1 10.9 3.8 9.7 4.2 8.2 5.7 8 7.3 7.1 8.2 3.8 4.9 4.7 4 6.3 3.8 7.8 2.3Z"/>' +
    '<path fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" d="M4.6 7.4 2.1 9.9"/>' +
  '</svg>';

/**
 * 单枚项目胶囊：彩点（有 running 则呼吸脉冲）+ 名称 + 计数（+ 当前工作区 ★）。
 * 与 state.boundProject 同名时追加 .is-bound 并渲染图钉徽章；
 * isBound 显式传入时以传入值为准（供渲染层构造占位条目用）。
 */
export function projectPillHtml(value, label, count, running, isHost, isBound) {
  const isAll = value === 'all';
  const bound = isAll
    ? false
    : (typeof isBound === 'boolean' ? isBound : (!!state.boundProject && state.boundProject === label));
  const color = isAll ? 'var(--dsh-muted)' : projectColor(label);
  const title = isAll
    ? '全部项目 · ' + count + ' 个任务'
    : label + ' · ' + count + ' 个任务' + (running ? ' · ' + running + ' 个运行中' : '') + (isHost ? ' · 当前工作区' : '') +
      (bound ? ' · 当前对话已绑定' : '');
  return '<button class="proj-pill' + (state.projectFilter === value ? ' active' : '') + (bound ? ' is-bound' : '') + '" type="button"' +
      ' data-p="' + esc(value) + '" title="' + esc(title) + '">' +
    '<i class="proj-dot' + (running > 0 ? ' is-running' : '') + '" style="background:' + color + '"></i>' +
    '<span class="pp-name">' + esc(label) + '</span>' +
    '<span class="pp-count">' + esc(count) + '</span>' +
    (isHost ? '<span class="pp-star" title="当前工作区">★</span>' : '') +
    (bound
      ? '<span class="pp-pin" title="当前对话已绑定到此看板，未指定 -Project 的任务将自动归入此处">' + PROJ_PIN_SVG + '</span>'
      : '') +
  '</button>';
}

export function saveProjectFilter() {
  try { localStorage.setItem(PROJ_FILTER_KEY, state.projectFilter); } catch { /* 隐私模式忽略 */ }
}

export function saveGroupByProject() {
  try { localStorage.setItem(GROUP_BY_PROJ_KEY, state.groupByProject ? '1' : '0'); } catch { /* 隐私模式忽略 */ }
}

/** 分组按钮文案同步（纯状态回显，不涉及列表重绘）。 */
export function syncGroupBtn() {
  const groupBtnEl = dom.groupBtnEl;
  if (!groupBtnEl) return;
  groupBtnEl.textContent = state.groupByProject ? '按项目' : '平铺';
  groupBtnEl.classList.toggle('active', state.groupByProject);
  groupBtnEl.title = state.groupByProject
    ? '当前：按项目分组（点击切回平铺列表）'
    : '当前：平铺列表（点击按项目分组）';
}

/** 启动时恢复项目筛选 / 分组偏好（localStorage）；onRefresh 由装配层注入以重绘胶囊栏。 */
export function loadProjectPrefs(onRefresh) {
  try {
    const f = localStorage.getItem(PROJ_FILTER_KEY);
    if (f) state.projectFilter = f;
    state.groupByProject = localStorage.getItem(GROUP_BY_PROJ_KEY) === '1';
  } catch { /* 隐私模式忽略 */ }
  syncGroupBtn();
  if (typeof onRefresh === 'function') { try { onRefresh(); } catch { /* 渲染异常不影响启动 */ } }
}

/** 宿主工作区 URI 列表 → 当前工作区目录名（取第一个工作区）。 */
export function setHostProjectFromUris(uris, onHostProjectChange) {
  const list = Array.isArray(uris) ? uris : (typeof uris === 'string' ? [uris] : []);
  const first = list.find((u) => typeof u === 'string' && u.trim());
  const name = pathTail(first);
  if (!name || name === state.hostProject) return;
  state.hostProject = name;
  if (typeof onHostProjectChange === 'function') {
    try { onHostProjectChange(name); } catch { /* 渲染异常不影响宿主探测 */ }
  }
}

/** Antigravity 预加载桥若提供 getWorkspaceUris / getWorkspaceFolders，则启动时主动取一次。
 *  宿主 bridge 为 proxy 时属性读取 / 方法探测可能同步抛错，全部收进 try，
 *  绝不让探测异常逃逸到 boot() 打断首屏启动。 */
export function probeHostWorkspace(onHostProjectChange) {
  try {
    const sc = window.sidecar;
    if (!sc) return;
    let fn = null;
    if (typeof sc.getWorkspaceUris === 'function') fn = () => sc.getWorkspaceUris();
    else if (typeof sc.getWorkspaceFolders === 'function') fn = () => sc.getWorkspaceFolders();
    if (!fn) return;
    const res = fn();
    if (res && typeof res.then === 'function') {
      res.then((uris) => setHostProjectFromUris(uris, onHostProjectChange)).catch(() => {});
    } else setHostProjectFromUris(res, onHostProjectChange);
  } catch { /* 宿主未实现 / proxy 同步抛错：静默忽略 */ }
}
