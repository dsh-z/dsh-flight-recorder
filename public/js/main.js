/**
 * main.js —— 入口：事件绑定 + 启动编排
 * 切片 P1-3：从 public/app.js 2835–3052（交互绑定 / 启动流程）搬迁，
 * 全部业务行为改由各模块导入，不再有全局 app 单例与 IIFE 包裹。
 *
 * 职责边界：只做「把 DOM 事件接到模块函数」与「按顺序启动」，不实现任何业务逻辑。
 * 依赖方向：本文件是依赖图唯一入口，可被任意层导入之外，绝不被任何模块反向导入。
 */
import { state, $, dom, HEARTBEAT_KEY, detectSidecar, isSidecar, setSidecar } from './core/state.js';
import { toast, copyText, THEME_KEY, currentTheme, applyTheme, toggleTheme } from './core/utils.js';
import { loadNotifyPref, renderNotifyBtn, toggleNotify } from './core/notify.js';
import { app } from './core/app.js';
import { loadProjectPrefs, probeHostWorkspace, setHostProjectFromUris } from './data/projects.js';
import { renderProjectBar, renderRuns, tickTimers } from './render/sidebar.js';
import { renderMeta, toggleMetaDrawer, renderTimeline } from './render/detail.js';
import {
  syncGlider, syncAllGliders, syncAllGlidersSoon, wireMobileDetail, renderRight, setTopView, setDetailView,
} from './render/views.js';
import { renderSwimlane } from './render/analytics.js';
import {
  fetchRuns, fetchRuntimeConfig, loadEvents, setProjectFilter, toggleGroupByProject, killRun, cleanupHistory,
  connectSSE, pollTick, startPolling, exportMarkdown, focusEventSearch,
} from './data/store.js';
import { registerFeatures, refreshAllFeatures } from './features/index.js';
import { openBindConvModal } from './features/project-actions.js';

// ---------- 交互绑定 ----------
function bindEvents() {
  // 溢出菜单：点 ··· 开合，点外部 / Esc 关闭
  const moreBtnEl = $('moreBtn');
  const overflowEl = $('overflowMenu');
  function setMenuOpen(open) {
    if (!overflowEl || !moreBtnEl) return;
    state.menuOpen = !!open;
    overflowEl.classList.toggle('hidden', !state.menuOpen);
    moreBtnEl.setAttribute('aria-expanded', state.menuOpen ? 'true' : 'false');
    moreBtnEl.classList.toggle('active', state.menuOpen);
  }
  if (moreBtnEl && overflowEl) {
    moreBtnEl.addEventListener('click', (e) => {
      e.stopPropagation();
      setMenuOpen(!state.menuOpen);
    });
    overflowEl.addEventListener('click', (e) => e.stopPropagation());
    document.addEventListener('click', () => { if (state.menuOpen) setMenuOpen(false); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.menuOpen) {
        setMenuOpen(false);
        moreBtnEl.focus();
      }
    });
  }

  // 事件流「显示心跳」：持久化到 localStorage，默认关闭
  const hbToggleEl = $('heartbeatToggle');
  const hbInputEl = $('showHeartbeat');
  function syncHeartbeatToggle() {
    if (hbInputEl) hbInputEl.checked = state.showHeartbeat;
    if (hbToggleEl) hbToggleEl.classList.toggle('on', state.showHeartbeat);
  }
  function saveHeartbeatPref(v) {
    try { localStorage.setItem(HEARTBEAT_KEY, v ? '1' : '0'); } catch { /* 隐私模式忽略 */ }
  }
  if (hbInputEl) {
    try { state.showHeartbeat = localStorage.getItem(HEARTBEAT_KEY) === '1'; } catch { /* 忽略 */ }
    syncHeartbeatToggle();
    hbInputEl.addEventListener('change', () => {
      state.showHeartbeat = hbInputEl.checked;
      saveHeartbeatPref(state.showHeartbeat);
      syncHeartbeatToggle();
      if (state.detailView === 'timeline') renderTimeline();
    });
  }

  // 仅看异常 / 失败
  const onlyFailedEl = $('onlyFailed');
  if (onlyFailedEl) {
    onlyFailedEl.addEventListener('change', () => {
      state.onlyFailed = onlyFailedEl.checked;
      renderRuns();
      toast(state.onlyFailed ? '已开启：仅显示异常 / 失败任务' : '已关闭：显示全部任务');
    });
  }

  // 详情抽屉开合
  const metaMoreEl = $('metaMoreBtn');
  if (metaMoreEl) metaMoreEl.addEventListener('click', (e) => { e.stopPropagation(); toggleMetaDrawer(); });

  // 项目胶囊栏：点击切换项目筛选（联动列表 / 泳道 / 统计）
  if (dom.projectBarEl) {
    dom.projectBarEl.addEventListener('click', (e) => {
      // 「绑定 / 换绑对话」动作胶囊：先拦截，绝不能落入下方的项目筛选逻辑
      if (e.target.closest('[data-bind-conv]')) {
        e.preventDefault();
        e.stopPropagation();
        openBindConvModal();
        return;
      }
      const b = e.target.closest('.proj-pill');
      if (!b) return;
      // 「+N 更多 / 收起」：原地展开或收起，不改变当前项目筛选
      if (b.dataset.more === '1') {
        state.projExpanded = !state.projExpanded;
        renderProjectBar();
        return;
      }
      setProjectFilter(b.dataset.p || 'all');
    });
  }
  // 平铺 / 按项目分组一键切换（持久化）
  if (dom.groupBtnEl) dom.groupBtnEl.addEventListener('click', toggleGroupByProject);

  // Antigravity 宿主「当前工作区」自动联动：workspace-change 消息 → state.hostProject（★ 标记）
  window.addEventListener('message', (e) => {
    const d = e && e.data;
    if (!d || d.type !== 'workspace-change') return;
    const uris = d.workspaceUris || d.workspaceFolders ||
      (typeof d.workspaceUri === 'string' ? [d.workspaceUri] : null) ||
      (typeof d.path === 'string' ? [d.path] : null);
    setHostProjectFromUris(uris, () => renderProjectBar());
  });

  $('statusFilters').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    state.statusFilter = b.dataset.f;
    $('statusFilters').querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
    renderRuns();
    syncGlider($('statusFilters'));
    syncAllGlidersSoon();
  });
  $('typeFilters').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    state.typeFilter = b.dataset.t;
    $('typeFilters').querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
    if (state.detailView === 'timeline') renderTimeline();
  });
  $('viewSwitch').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    setTopView(b.dataset.v);
  });
  $('detailSwitch').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    setDetailView(b.dataset.d);
  });
  if (dom.fileListEl) {
    dom.fileListEl.addEventListener('click', async (e) => {
      const row = e.target.closest('.file-row'); if (!row) return;
      const p = row.dataset.path || '';
      if (!p) return;
      const ok = await copyText(p);
      toast(ok ? '✓ 已复制路径：' + p : '复制失败，请手动选择路径', !ok);
    });
  }
  $('cleanupBtn').addEventListener('click', () => cleanupHistory());
  $('notifyBtn').addEventListener('click', toggleNotify);
  $('themeBtn').addEventListener('click', toggleTheme);
  $('refreshBtn').addEventListener('click', async () => {
    // 启动尚未完成（含 boot 中途失败）时，交给原生兜底直接重载，避免点了没反应
    if (window.__dshBooted !== true) { location.reload(); return; }
    try {
      await fetchRuns();
      await loadEvents();
    } catch (err) {
      console.error('[dsh] 刷新失败：', err);
      toast('刷新失败：' + (err && err.message ? err.message : String(err)), true);
      if (typeof window.__dshShowBootError === 'function') {
        window.__dshShowBootError('前端刷新失败：' + (err && err.message ? err.message : String(err)));
      }
    }
  });
  $('followLatest').addEventListener('change', () => { if ($('followLatest').checked) fetchRuns(); });
  $('killBtn').addEventListener('click', () => killRun(state.selectedId));
  $('autoScroll').addEventListener('change', () => { if (state.detailView === 'timeline') renderTimeline(); });
  $('exportMdBtn').addEventListener('click', exportMarkdown);
  if (dom.runSearchEl) {
    dom.runSearchEl.addEventListener('input', () => {
      state.runQuery = dom.runSearchEl.value.trim();
      renderRuns();
    });
  }
  if (dom.evSearchEl) {
    dom.evSearchEl.addEventListener('input', () => {
      state.evQuery = dom.evSearchEl.value.trim();
      if (state.detailView === 'timeline') renderTimeline();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    const tag = t && t.tagName ? t.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
    e.preventDefault();
    focusEventSearch();
  });
}

// ---------- 启动 ----------
/** 宿主（Antigravity）主题联动：用户未手动固定主题时跟随宿主明暗。 */
function onThemeChange(ev) {
  let manual = null;
  try { manual = localStorage.getItem(THEME_KEY); } catch { manual = null; }
  // 用户点过主题按钮（localStorage 已有值）→ 尊重手动选择，忽略宿主主题
  if (manual === 'light' || manual === 'dark') return;
  const d = ev && ev.detail;
  let next = null;
  if (typeof d === 'string') next = d;
  else if (d && typeof d === 'object') {
    const v = d.theme || d.mode || d.colorScheme || d.isDark;
    if (typeof v === 'boolean') next = v ? 'dark' : 'light';
    else if (typeof v === 'string') next = v;
  }
  if (next === 'dark' || next === 'light') applyTheme(next, false);
}

function boot() {
  // 1) 首屏钩子必须在任何渲染之前全部就绪
  registerFeatures();
  // 2) 调试入口（可选）
  window.__dshApp = app;
  // 3) 交互绑定
  bindEvents();

  // 4) 首屏偏好 / 主题 / 窄屏单栏
  loadNotifyPref();
  renderNotifyBtn();
  loadProjectPrefs(renderProjectBar);
  // 运行期配置（模式 / 当前对话 ID / 绑定看板）：与首屏拉取并发，失败不影响启动
  fetchRuntimeConfig();
  probeHostWorkspace(() => { renderProjectBar(); renderRuns(); renderRight(); });
  applyTheme(currentTheme(), false);
  wireMobileDetail();

  // 5) 宿主主题联动 + 窗口尺寸变化重对齐滑动胶囊
  window.addEventListener('theme-change', onThemeChange);
  // 窗口尺寸变化：重新对齐三个滑动胶囊（隐藏容器内部会自行跳过宽 0 的按钮）
  window.addEventListener('resize', syncAllGliders);

  // 6) 秒级时钟：耗时 + 详情头部 + 运行中泳道条
  state.timer = setInterval(() => {
    tickTimers();
    renderMeta();
    // running 任务的泳道条需要随时间向右延伸
    if (state.view === 'swimlane' && state.runs.some((r) => r.status === 'running')) renderSwimlane();
  }, 1000);

  // 7) 面板重新可见时立刻补一次同步（隐藏期间轮询暂停）
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && isSidecar()) pollTick();
  });

  // 8) 双模启动：Sidecar 无 SSE → 1500ms 轮询；独立窗口 → 保留 EventSource 实时推流
  setSidecar(detectSidecar());
  if (isSidecar()) {
    startPolling();
  } else {
    connectSSE();
    fetchRuns();
  }
  renderRight();
  refreshAllFeatures();

  // 9) 初始化末尾：注入 / 对齐三个滑动胶囊滑块（rAF 再补一次，等首帧布局稳定）
  syncAllGliders();
  requestAnimationFrame(syncAllGliders);
}

// 启动编排：任何同步 / 异步异常都必须在页面留下可操作痕迹，
// 而不是让「0/0/0 · 检测中 · 暂无任务记录」继续静态伪装。
// 正常路径下 boot() 同步跑完，微任务里即置 __dshBooted = true，
// index.html 的 3.5s 超时自检与按钮兜底监听随之全量空转。
Promise.resolve()
  .then(() => boot())
  .then(() => {
    window.__dshBooted = true;
  })
  .catch((err) => {
    window.__dshBooted = false;
    console.error('[dsh] 前端启动失败：', err);
    if (typeof window.__dshShowBootError === 'function') {
      window.__dshShowBootError('前端启动失败：' + (err && err.message ? err.message : String(err)));
    }
  });
