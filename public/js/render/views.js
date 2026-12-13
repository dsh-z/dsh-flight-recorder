/**
 * render/views.js —— 视图编排层：胶囊滑块 / 顶栏视图切换 / 详情主体 / 窄屏单栏 / 模型过滤
 * 切片 P1-2B：从 public/app.js 2334–2458（视图切换 + 详情主体）、2701–2727（窄屏单栏）搬迁，
 * 并把原 1009–1026 的 applyModelFilter 实现在本层（它要调用 setTopView / renderRuns 等视图编排）。
 * 依赖方向：core/state.js、core/utils.js、data/projects.js，以及同级 sidebar.js / detail.js / analytics.js。
 *
 * 单向契约：本模块是 render 层的编排者，绝不导入 data/store.js；数据层需要视图动作时，
 * 由 store 单向调用这里导出的函数。
 */
import { state, dom, $ } from '../core/state.js';
import { toast } from '../core/utils.js';
import { saveProjectFilter } from '../data/projects.js';
import { renderProjectBar, renderRuns, renderStats } from './sidebar.js';
import { renderFiles, renderMeta, renderTimeline } from './detail.js';
import { renderModelStats, renderSwimlane } from './analytics.js';

// ---------- 视图切换 ----------
/* —— Vercel 滑动胶囊滑块：只初始化单行的三个容器（#typeFilters 窄屏可折行，刻意不加） —— */
const GLIDER_HOSTS = ['viewSwitch', 'detailSwitch', 'statusFilters'];

/** 幂等注入：容器挂 .has-glider + 首位插入唯一 .seg-glider（绝不重复插入）。 */
export function ensureGlider(container) {
  if (!container) return null;
  container.classList.add('has-glider');
  let glider = null;
  for (const child of container.children) {
    if (child.classList && child.classList.contains('seg-glider')) { glider = child; break; }
  }
  if (!glider) {
    glider = document.createElement('span');
    glider.className = 'seg-glider';
    glider.setAttribute('aria-hidden', 'true');
    container.insertBefore(glider, container.firstChild);
  }
  return glider;
}

/** 把滑片对齐到当前 button.active：位置只认 offsetWidth / offsetLeft，隐藏态（宽 0）跳过。 */
export function syncGlider(container) {
  if (!container) return;
  const glider = ensureGlider(container);
  const btn = container.querySelector('button.active');
  if (!glider || !btn) return;
  if (!(btn.offsetWidth > 0)) return;
  glider.style.width = btn.offsetWidth + 'px';
  glider.style.transform = 'translateX(' + btn.offsetLeft + 'px)';
  if (container.id === 'statusFilters') {
    const f = btn.dataset.f;
    glider.classList.toggle('tone-run', f === 'running');
    glider.classList.toggle('tone-err', f === 'error');
  }
}

export function syncAllGliders() {
  GLIDER_HOSTS.forEach((id) => syncGlider($(id)));
}

/** 容器刚从 hidden 显出时坐标才算得准 → 统一走一帧 rAF。 */
export function syncAllGlidersSoon() { requestAnimationFrame(syncAllGliders); }

/**
 * 视图入场（含 Bento KPI 45ms 错位）：仅用户主动切页时调用一次；
 * .dsh-anim 播完即摘除，保证后续轮询重建 KPI 时绝不再逐秒闪烁。
 */
export function replayViewAnim(el) {
  if (!el) return;
  el.classList.remove('dsh-view-in', 'dsh-anim');
  void el.offsetWidth;
  el.classList.add('dsh-view-in');
  el.classList.add('dsh-anim');
  clearTimeout(el._dshAnimTimer);
  el._dshAnimTimer = setTimeout(() => el.classList.remove('dsh-anim'), 600);
}

function viewAnimTarget() {
  if (state.view === 'models') return dom.modelStatsEl;
  if (state.view === 'swimlane') return dom.swimlaneEl;
  return dom.detailPaneEl;
}

export function syncViewChrome() {
  const top = state.view;
  const viewSwitch = $('viewSwitch');
  if (viewSwitch) viewSwitch.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.v === top));
  if (dom.detailPaneEl) dom.detailPaneEl.classList.toggle('hidden', top !== 'detail');
  if (dom.swimlaneEl) dom.swimlaneEl.classList.toggle('hidden', top !== 'swimlane');
  if (dom.modelStatsEl) dom.modelStatsEl.classList.toggle('hidden', top !== 'models');
  // 全局空态只在「详情视图 + 无任务」时出现，泳道 / 统计视图有自己的空态
  if (dom.emptyAllEl) dom.emptyAllEl.classList.toggle('hidden', !(state.runs.length === 0 && top === 'detail'));
  const isFiles = state.detailView === 'files';
  const detailSwitch = $('detailSwitch');
  if (detailSwitch) detailSwitch.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.d === state.detailView));
  const typeFilterLabel = $('typeFilterLabel');
  if (typeFilterLabel) typeFilterLabel.classList.toggle('hidden', isFiles);
  const typeFilters = $('typeFilters');
  if (typeFilters) typeFilters.classList.toggle('hidden', isFiles);
  if (dom.evSearchEl) dom.evSearchEl.classList.toggle('hidden', isFiles);
  // 显隐 / 选中态变化后重算滑片（rAF 保证 hidden → visible 时坐标已就绪）
  syncAllGlidersSoon();
}

/** 详情区主体：事件时间线 或 涉及文件。 */
export function renderDetailBody() {
  const r = state.runs.find((x) => x.runId === state.selectedId);
  const has = !!r;
  const isFiles = state.detailView === 'files';
  if (dom.emptyRunEl) dom.emptyRunEl.classList.toggle('hidden', has || state.runs.length === 0);
  if (dom.timelineEl) dom.timelineEl.classList.toggle('hidden', !has || isFiles);
  if (dom.fileListEl) dom.fileListEl.classList.toggle('hidden', !has || !isFiles);
  if (!has) {
    if (dom.timelineEl) dom.timelineEl.innerHTML = '';
    if (dom.fileListEl) dom.fileListEl.innerHTML = '';
    if (dom.evCountEl) dom.evCountEl.textContent = '';
    return;
  }
  if (isFiles) renderFiles(); else renderTimeline();
}

/** 右侧主区渲染入口。 */
export function renderRight() {
  syncViewChrome();
  if (state.view === 'models') { renderModelStats(); return; }
  renderMeta();
  if (state.view === 'swimlane') renderSwimlane(); else renderDetailBody();
}

export function renderAll() {
  renderStats();
  renderRuns();
  renderRight();
}

export function setTopView(v) {
  state.view = (v === 'swimlane' || v === 'models') ? v : 'detail';
  // 窄屏：切到泳道/统计也必须进入单栏详情页，否则列表被隐藏后用户无从返回
  if (state.view !== 'detail') openDetail();
  renderRight();
  // 仅用户主动切页时播一次视图入场；轮询 renderSwimlane / renderModelStats 绝不触发
  replayViewAnim(viewAnimTarget());
  syncAllGlidersSoon();
}

export function setDetailView(v) {
  state.detailView = v === 'files' ? 'files' : 'timeline';
  renderRight();
  replayViewAnim(state.detailView === 'files' ? dom.fileListEl : dom.timelineEl);
  syncAllGlidersSoon();
}

// ---------- 窄屏单栏：列表 ↔ 详情 ----------
export const isNarrow = () => (window.matchMedia
  ? window.matchMedia('(max-width: 720px)').matches
  : window.innerWidth <= 720);

export function openDetail() {
  state.detailOpen = true;
  document.body.classList.add('mobile-detail-open');
  syncAllGlidersSoon();
}

export function closeDetail() {
  state.detailOpen = false;
  document.body.classList.remove('mobile-detail-open');
  const back = $('backToListBtn');
  if (back) back.blur();
  syncAllGlidersSoon();
}

/** 详情头部「← 返回列表」：仅窄屏可见（样式层控制）。 */
export function wireMobileDetail() {
  const back = $('backToListBtn');
  if (back) back.addEventListener('click', () => { closeDetail(); renderRuns(); });
  // 宽屏下 .mobile-detail-open 的规则都在 @media (max-width:720px) 内，不会影响双栏布局，
  // 因此无需在 resize 时清理（清理反而会造成 state.detailOpen 与 DOM 不一致）。
}

// ---------- 模型行点击 → 过滤左侧列表 ----------
/** 模型行点击 → 回详情视图，并把模型名填入左侧搜索框过滤。 */
export function applyModelFilter(model) {
  if (!model) return;
  state.runQuery = model;
  if (dom.runSearchEl) dom.runSearchEl.value = model;
  state.statusFilter = 'all';
  // 模型过滤是全局行为 → 顺带解除项目筛选，避免「项目内无该模型」造成空列表
  if (state.projectFilter !== 'all') {
    state.projectFilter = 'all';
    saveProjectFilter();
    renderProjectBar();
  }
  const sf = $('statusFilters');
  if (sf) sf.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.f === 'all'));
  setTopView('detail');
  renderRuns();
  syncAllGlidersSoon();
  toast('已按模型过滤：' + model);
}
