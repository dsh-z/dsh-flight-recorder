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
/** 与后端 core.mjs 一致的未分类规范键（不参与同类型合并）。 */
const UNCATEGORIZED_KEY = 'uncategorized';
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
 * 迭代 / 版本后缀白名单（在规范化键尾部匹配）：
 * 二改 / 三改 … 十改、改版、备份、副本、v2 / v3…、copy、bak。
 * 必须与 core.mjs 的 PROJECT_NAME_SUFFIX_RE 逐字一致。
 */
const PROJECT_NAME_SUFFIX_RE = /(?:[二三四五六七八九十]改|改版|备份|副本|v\d{1,2}|copy|bak)$/;

/**
 * 项目名称规范化键：去空格 / `-` / `_` 并转小写，再剥离末尾迭代 / 版本后缀。
 * 与后端 core.mjs 的 normalizeProjectNameKey 逐字一致。
 * 例：feiyuapi-widget、FeiYuApiWidget、feiyu_api_widget → feiyuapiwidget。
 * 迭代名合并：Eta二改 / Eta-改版 / Eta v2 / Eta副本 → eta（与 Eta 同组自动合并）。
 * 安全阀：仅当剥离后剩余长度 >= 2 时生效，`v2` / `二改` 这类纯后缀短名原样保留；
 * 循环剥离以支持叠加后缀（如 `Eta二改备份` → eta）。
 */
export function normalizeProjectNameKey(name) {
  let key = String(name == null ? '' : name).replace(/[\s\-_]+/g, '').toLowerCase();
  for (;;) {
    if (!PROJECT_NAME_SUFFIX_RE.test(key)) break;
    const stripped = key.replace(PROJECT_NAME_SUFFIX_RE, '');
    if (stripped.length < 2) break;
    if (stripped === key) break;
    key = stripped;
  }
  return key;
}

/** 语义化别名：前端「项目规范键」与后端同名实现共用一套规则。 */
export const normalizeProjectKey = normalizeProjectNameKey;

/** 原始显示名（保留大小写与分隔符）：projectName 优先，旧后端缺字段时 workDir 末级名兜底。 */
function rawProjectNameOf(run) {
  if (!run) return UNCLASSIFIED;
  if (typeof run.projectName === 'string' && run.projectName.trim()) return run.projectName.trim();
  return pathTail(run.workDir) || UNCLASSIFIED;
}

/** 名称是否为保留的「未分类」。未分类绝不参与同类型自动合并。 */
function isUncategorizedName(name) {
  const s = String(name == null ? '' : name).trim();
  return s === UNCLASSIFIED || normalizeProjectNameKey(s) === normalizeProjectNameKey(UNCLASSIFIED);
}

/** 名称「更规范」判定（与后端一致）：含大写字母或中文的名称优先作为主项目名。 */
function isPrettierProjectName(name) {
  return /[A-Z\u4e00-\u9fff]/.test(String(name || ''));
}

/**
 * 单条 run 的规范键：优先使用后端下发的 run.projectKey（再规范化一次以兼容旧后端），
 * 缺失时对项目显示名做同等规范化。未分类统一为 'uncategorized'。
 */
export function projectKeyOf(run) {
  if (!run) return UNCATEGORIZED_KEY;
  const name = rawProjectNameOf(run);
  if (isUncategorizedName(name)) return UNCATEGORIZED_KEY;
  const declared = typeof run.projectKey === 'string' ? run.projectKey.trim() : '';
  if (declared) {
    const key = normalizeProjectNameKey(declared);
    // 后端保留键不得把有真实名称的项目误标成未分类。
    if (key && key !== UNCATEGORIZED_KEY && key !== normalizeProjectNameKey(UNCLASSIFIED)) return key;
  }
  return normalizeProjectNameKey(name);
}

/**
 * 规范键 → 主项目名：同一键下统计各写法出现次数，取次数最多者；
 * 次数相同优先含大写 / 中文的更规范写法（与后端 mergeProjectNamesByName 同规则）。
 */
function computeCanonicalNameMap(runs) {
  const groups = new Map(); // 规范键 -> Map<原名称, 次数>
  for (const r of Array.isArray(runs) ? runs : []) {
    if (!r) continue;
    const key = projectKeyOf(r);
    if (key === UNCATEGORIZED_KEY) continue;
    const name = rawProjectNameOf(r);
    if (!name || isUncategorizedName(name)) continue;
    let counts = groups.get(key);
    if (!counts) {
      counts = new Map();
      groups.set(key, counts);
    }
    counts.set(name, (counts.get(name) || 0) + 1);
  }

  const canonical = new Map();
  for (const [key, counts] of groups) {
    let bestName = '';
    let bestCount = -1;
    let bestPrettier = false;
    for (const [name, count] of counts) {
      const prettier = isPrettierProjectName(name);
      if (count > bestCount || (count === bestCount && prettier && !bestPrettier)) {
        bestName = name;
        bestCount = count;
        bestPrettier = prettier;
      }
    }
    if (bestName) canonical.set(key, bestName);
  }
  return canonical;
}

// 规范主名缓存：state.runs 每次拉取 / SSE 更新都会整体换新数组，按引用 + 长度失效即可。
let canonicalCache = { runs: null, length: -1, map: null };
function canonicalNameMapFor(runs) {
  const arr = Array.isArray(runs) ? runs : [];
  if (canonicalCache.runs === arr && canonicalCache.length === arr.length) return canonicalCache.map;
  const map = computeCanonicalNameMap(arr);
  canonicalCache = { runs: arr, length: arr.length, map };
  return map;
}

/**
 * 项目显示名：优先取后端 projectName；同规范键（projectKey）下的不同写法
 * 自动合并为「数量最多的主项目名称」，旧后端未传字段时仍用 workDir 末级名兜底。
 */
export function projectNameOf(run) {
  if (!run) return UNCLASSIFIED;
  const name = rawProjectNameOf(run);
  const key = projectKeyOf(run);
  if (key === UNCATEGORIZED_KEY || isUncategorizedName(name)) return UNCLASSIFIED;
  return canonicalNameMapFor(state.runs).get(key) || name;
}

/** 稳定项目色：项目名简单哈希 → 调色板固定取色（同名恒同色）。 */
export function projectColor(name) {
  const s = String(name == null ? '' : name);
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 1000003;
  return PROJECT_PALETTE[Math.abs(h) % PROJECT_PALETTE.length];
}

/** 项目筛选值 → 规范键：「未分类」映射到保留键；其余走与后端一致的名称规范化。 */
function filterProjectKey(value) {
  const s = String(value == null ? '' : value).trim();
  if (s === UNCLASSIFIED || s.toLowerCase() === UNCATEGORIZED_KEY) return UNCATEGORIZED_KEY;
  return normalizeProjectNameKey(s);
}

/** 两个项目名是否属于同一规范组（用于绑定态等按名称比较的展示逻辑）。 */
function sameProjectKey(a, b) {
  const ka = filterProjectKey(a);
  const kb = filterProjectKey(b);
  return !!ka && ka === kb;
}

/** 统一取数：projectFilter === 'all' → 全量；否则取该规范组下的全部 runs（含不同写法）。 */
export function getProjectScopedRuns() {
  if (state.projectFilter === 'all') return state.runs;
  const targetKey = filterProjectKey(state.projectFilter);
  return state.runs.filter((r) => r && projectKeyOf(r) === targetKey);
}

/**
 * 项目列表构建：按规范键（projectKey）聚合，同类型项目自动合并为一枚胶囊。
 * 显示名取该组内数量最多的写法的「主项目名」，任务数 / 运行中数累加；
 * 未分类单独成组，全部 / 未分类的筛选语义保持不变。
 */
export function buildProjectList(runs) {
  const list = Array.isArray(runs) ? runs : state.runs;
  const all = Array.isArray(list) ? list : [];
  const canonical = canonicalNameMapFor(all);
  const map = new Map();
  for (const r of all) {
    if (!r) continue;
    const key = projectKeyOf(r);
    const name = key === UNCATEGORIZED_KEY
      ? UNCLASSIFIED
      : (canonical.get(key) || rawProjectNameOf(r) || UNCLASSIFIED);
    let a = map.get(key);
    if (!a) { a = { key, name, total: 0, running: 0, last: 0 }; map.set(key, a); }
    a.total++;
    if (r.status === 'running') a.running++;
    const t = Math.max(toMs(r.startTime) || 0, toMs(r.lastEventTime) || 0);
    if (t > a.last) a.last = t;
  }
  return [...map.values()].sort((a, b) => b.total - a.total || b.last - a.last || a.name.localeCompare(b.name));
}

/** 项目聚合：任务数 / 运行中数 / 最近活跃；按任务数、最近活跃排序（保持原调用面）。 */
export function projectAggregates() {
  return buildProjectList(state.runs);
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
    : (typeof isBound === 'boolean' ? isBound : (!!state.boundProject && sameProjectKey(state.boundProject, label)));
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
