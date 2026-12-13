// features/project-actions.js — DSH 飞行记录仪：项目胶囊持久化重命名 + 安全删除与确认 Modal
// 通过 core/app.js 的单例门面取数据与工具，不再依赖全局 app 变量。
import { app } from '../core/app.js';
// 删除任务后同步对比勾选态：复用 compare 面板的失效剔除 / 重绘逻辑
import { paintCompare } from './compare.js';

const state = app.state;

/** 当前选中任务（每次渲染 / 点击时实时取，绝不复用旧引用）。 */
function currentRun() {
  const runs = state.runs || [];
  return runs.find((x) => x.runId === state.selectedId) || null;
}

// ================================================================
// 功能 4：项目胶囊重命名（右键 / 悬停 ✎ → 轻量自定义磨砂弹窗）
// 禁用 window.prompt（Sidecar WebView 会拦截），全部走页内弹层。
// ================================================================
let renameModalEl = null;
let renameSubEl = null;
let renameInputEl = null;
let renameResetBtn = null;
let renameSaveBtn = null;
let renameDeleteBtn = null;
let renameCtx = { currentName: '', rawProject: '' };
let renameBusy = false;

/** 与 app.js projectNameOf 同规则：projectName 优先，缺失时 workDir 末级目录名兜底。 */
function renameProjectOf(r) {
  if (!r) return '未分类';
  if (typeof r.projectName === 'string' && r.projectName.trim()) return r.projectName.trim();
  return renamePathTail(r.workDir) || '未分类';
}

/** 目录末级名：兼容 Windows 反斜杠 / POSIX 斜杠 / 末尾分隔符。 */
function renamePathTail(p) {
  const s = String(p == null ? '' : p).trim().replace(/[\\/]+$/, '');
  if (!s) return '';
  const parts = s.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/**
 * 取项目的「原始目录名」：后端若下发 rawProject 优先；
 * 旧后端无该字段时，用 workDir 末级目录名兜底（仅在它与显示名不同时才算别名）。
 */
function rawProjectOf(name) {
  const runs = state.runs || [];
  for (const r of runs) {
    if (!r || renameProjectOf(r) !== name) continue;
    const direct = r.rawProject || r.rawProjectName || r.projectRaw;
    if (typeof direct === 'string' && direct.trim() && direct.trim() !== name) return direct.trim();
  }
  for (const r of runs) {
    if (!r || renameProjectOf(r) !== name) continue;
    const tail = renamePathTail(r.workDir);
    if (tail && tail !== name) return tail;
  }
  return '';
}

/** 动态创建弹窗（只建一次），挂到 body 避免被侧栏 overflow 裁切。 */
function ensureRenameModal() {
  if (renameModalEl) return renameModalEl;
  const wrap = document.createElement('div');
  wrap.id = 'renameProjModal';
  wrap.className = 'hidden';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  wrap.setAttribute('aria-label', '重命名项目');
  wrap.setAttribute('aria-hidden', 'true');
  wrap.innerHTML =
    '<div class="rename-mask" data-rename-close="1"></div>' +
    '<div class="rename-panel" role="document">' +
      '<div class="rename-head">' +
        '<div class="rename-head-title"><span class="rename-ico">✎</span>重命名项目</div>' +
        '<button type="button" id="renameCloseBtn" class="rename-close" title="关闭（Esc）" aria-label="关闭">✕</button>' +
      '</div>' +
      '<div class="rename-body">' +
        '<div class="rename-sub" id="renameProjSub"></div>' +
        '<input id="renameProjInput" type="text" maxlength="60" autocomplete="off" spellcheck="false"' +
          ' placeholder="输入新的项目显示名称（留空恢复默认）">' +
      '</div>' +
      '<div class="rename-ops">' +
        '<button type="button" id="renameProjDeleteBtn" class="rn-btn is-danger">🗑 删除该项目</button>' +
        '<button type="button" id="renameResetBtn" class="rename-btn rename-reset hidden" title="恢复为原始目录名">恢复默认名</button>' +
        '<button type="button" id="renameCancelBtn" class="rename-btn">取消</button>' +
        '<button type="button" id="renameSaveBtn" class="rename-btn rename-primary">保存</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(wrap);
  renameModalEl = wrap;
  renameSubEl = wrap.querySelector('#renameProjSub');
  renameInputEl = wrap.querySelector('#renameProjInput');
  renameResetBtn = wrap.querySelector('#renameResetBtn');
  renameSaveBtn = wrap.querySelector('#renameSaveBtn');
  renameDeleteBtn = wrap.querySelector('#renameProjDeleteBtn');

  wrap.addEventListener('click', (e) => {
    const hit = e.target && e.target.closest ? e.target.closest('[data-rename-close]') : null;
    if (hit) closeRenameModal();
  });
  const closeBtn = wrap.querySelector('#renameCloseBtn');
  if (closeBtn) closeBtn.addEventListener('click', closeRenameModal);
  const cancelBtn = wrap.querySelector('#renameCancelBtn');
  if (cancelBtn) cancelBtn.addEventListener('click', closeRenameModal);
  if (renameSaveBtn) renameSaveBtn.addEventListener('click', () => submitRename());
  if (renameResetBtn) renameResetBtn.addEventListener('click', () => submitRename(''));
  if (renameDeleteBtn) renameDeleteBtn.addEventListener('click', onDeleteProjectClick);
  wrap.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || e.key === 'Esc') {
      e.preventDefault();
      e.stopPropagation();
      closeRenameModal();
      return;
    }
    if (e.key === 'Enter' && e.target === renameInputEl) {
      e.preventDefault();
      e.stopPropagation();
      submitRename();
    }
  });
  return wrap;
}

/** 请求在途时锁住输入与按钮，避免重复提交。 */
function setRenameBusy(busy) {
  renameBusy = !!busy;
  if (renameInputEl) renameInputEl.disabled = !!busy;
  if (renameSaveBtn) renameSaveBtn.disabled = !!busy;
  if (renameResetBtn) renameResetBtn.disabled = !!busy;
  if (renameDeleteBtn) renameDeleteBtn.disabled = !!busy;
}

function openRenameModal(projName) {
  const currentName = String(projName == null ? '' : projName).trim();
  if (!currentName || currentName === 'all') return;
  ensureRenameModal();
  const rawProject = rawProjectOf(currentName);
  const hasRaw = !!rawProject && rawProject !== currentName;
  renameCtx = { currentName, rawProject };
  if (renameSubEl) {
    renameSubEl.innerHTML = '当前名称：<b>' + app.esc(currentName) + '</b>' +
      (hasRaw ? '<span class="rename-raw">原始目录名：' + app.esc(rawProject) + '</span>' : '');
  }
  if (renameInputEl) {
    renameInputEl.value = currentName;
    renameInputEl.disabled = false;
  }
  if (renameResetBtn) {
    renameResetBtn.classList.toggle('hidden', !hasRaw);
    renameResetBtn.disabled = false;
    renameResetBtn.title = hasRaw ? '恢复为原始目录名「' + rawProject + '」' : '无原始目录名可恢复';
  }
  if (renameSaveBtn) renameSaveBtn.disabled = false;
  if (renameModalEl) {
    renameModalEl.classList.remove('hidden');
    renameModalEl.setAttribute('aria-hidden', 'false');
  }
  requestAnimationFrame(() => {
    if (!renameModalEl || renameModalEl.classList.contains('hidden') || !renameInputEl) return;
    try { renameInputEl.focus({ preventScroll: true }); renameInputEl.select(); }
    catch { try { renameInputEl.focus(); } catch { /* 忽略 */ } }
  });
}

function closeRenameModal() {
  if (!renameModalEl) return;
  renameModalEl.classList.add('hidden');
  renameModalEl.setAttribute('aria-hidden', 'true');
  renameCtx = { currentName: '', rawProject: '' };
}

/**
 * 提交重命名：nextName 为空 → 恢复默认目录名。
 * 成功后同步当前筛选并立即重新拉取 runs（胶囊 / 列表 / 泳道 / 统计一起刷新）。
 */
async function submitRename(overrideTo) {
  if (renameBusy) return;
  const currentName = renameCtx.currentName;
  if (!currentName || currentName === 'all') return;
  const nextName = String(overrideTo != null
    ? overrideTo
    : (renameInputEl ? renameInputEl.value : '')).trim();
  setRenameBusy(true);
  try {
    const res = await app.apiFetch('/api/projects/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: currentName, to: nextName }),
    });
    let j = null;
    try { j = await res.json(); } catch { j = null; }
    if (!res.ok) {
      const msg = (j && (j.message || j.error)) || ('HTTP ' + res.status);
      throw new Error(msg);
    }
    const resultName = (j && (j.project || j.name)) || nextName || renameCtx.rawProject || currentName;
    const alias = j && typeof j.alias === 'boolean' ? j.alias : !!nextName;
    const wasFiltered = app.state.projectFilter === currentName;
    closeRenameModal();
    if (wasFiltered) {
      app.setProjectFilter(resultName || 'all');
    }
    await app.fetchRuns();
    // 旧 runs 里还没有新名称时 renderProjectBar 会把筛选回退成 all，这里按新数据补回
    if (wasFiltered && resultName && app.state.projectFilter !== resultName &&
        (state.runs || []).some((r) => renameProjectOf(r) === resultName)) {
      app.setProjectFilter(resultName);
    }
    app.toast(alias
      ? '已重命名为「' + resultName + '」'
      : '已恢复默认名称「' + resultName + '」');
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    app.toast('重命名失败：' + msg, true);
  } finally {
    setRenameBusy(false);
  }
}

/** 给每枚项目胶囊补悬停 ✎ 与右键重命名；胶囊重绘后由钩子反复调用（幂等）。 */
function decorateProjectPills() {
  const bar = document.getElementById('projectBar');
  if (!bar) return;
  bar.querySelectorAll('.proj-pill').forEach((pill) => {
    pill.querySelectorAll('.proj-edit').forEach((old) => old.remove());
  });
  bar.querySelectorAll('.proj-pill[data-p]').forEach((pill) => {
    const projName = pill.dataset.p || '';
    if (!projName || projName === 'all' || pill.classList.contains('proj-more')) return;

    const edit = document.createElement('span');
    edit.className = 'proj-edit';
    edit.setAttribute('role', 'button');
    edit.setAttribute('tabindex', '0');
    edit.title = '重命名该项目（也可右键点击）';
    edit.setAttribute('aria-label', '重命名项目 ' + projName);
    edit.textContent = '✎';
    edit.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();                   // 绝不触发胶囊的项目筛选切换
      openRenameModal(projName);
    });
    edit.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      e.stopPropagation();
      openRenameModal(projName);
    });
    pill.appendChild(edit);

    if (pill.dataset.renameCtx !== '1') {
      pill.dataset.renameCtx = '1';
      pill.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openRenameModal(projName);
      });
    }
  });
}

// ================================================================
// 功能 5：安全删除（自定义磨砂确认框；禁用 window.confirm）
// ================================================================
let confirmDelEl = null;
let confirmDelBusy = false;
let confirmDelOnConfirm = null;
let confirmDelLastFocus = null;

function runTitleOf(r) {
  const raw = r && r.title != null ? String(r.title).trim() : '';
  if (raw) return raw;
  if (r && r.model) return String(r.model);
  if (r && r.provider) return String(r.provider);
  return (r && r.runId) || '未命名任务';
}

function httpErrText(j, res) {
  return (j && (j.message || j.error)) || ('HTTP ' + res.status);
}

/** 动态创建确认框（只建一次），挂到 body 避免被侧栏 overflow 裁切。 */
function ensureDeleteConfirm() {
  if (confirmDelEl) return confirmDelEl;
  const wrap = document.createElement('div');
  wrap.id = 'confirmDelModal';
  wrap.className = 'hidden';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  wrap.setAttribute('aria-label', '确认删除');
  wrap.setAttribute('aria-hidden', 'true');
  wrap.innerHTML =
    '<div class="del-mask" data-del-close="1"></div>' +
    '<div class="del-panel" role="document">' +
      '<div class="del-head">' +
        '<div class="del-head-title"><span class="del-ico">🗑</span><span id="confirmDelTitle"></span></div>' +
        '<button type="button" id="confirmDelCloseBtn" class="del-close" title="关闭（Esc）" aria-label="关闭">✕</button>' +
      '</div>' +
      '<div class="del-body">' +
        '<div class="del-msg" id="confirmDelMsg"></div>' +
      '</div>' +
      '<div class="del-ops">' +
        '<button type="button" id="confirmDelCancelBtn" class="del-btn">取消</button>' +
        '<button type="button" id="confirmDelOkBtn" class="del-btn is-danger">确认删除</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(wrap);
  confirmDelEl = wrap;

  wrap.addEventListener('click', (e) => {
    if (confirmDelBusy) return;
    const hit = e.target && e.target.closest ? e.target.closest('[data-del-close]') : null;
    if (hit) closeDeleteConfirm();
  });
  const closeBtn = wrap.querySelector('#confirmDelCloseBtn');
  if (closeBtn) closeBtn.addEventListener('click', closeDeleteConfirm);
  const cancelBtn = wrap.querySelector('#confirmDelCancelBtn');
  if (cancelBtn) cancelBtn.addEventListener('click', closeDeleteConfirm);
  const okBtn = wrap.querySelector('#confirmDelOkBtn');
  if (okBtn) okBtn.addEventListener('click', submitDeleteConfirm);
  return wrap;
}

function setDeleteConfirmBusy(busy) {
  confirmDelBusy = !!busy;
  if (!confirmDelEl) return;
  confirmDelEl.classList.toggle('is-busy', confirmDelBusy);
  ['#confirmDelOkBtn', '#confirmDelCancelBtn', '#confirmDelCloseBtn'].forEach((sel) => {
    const btn = confirmDelEl.querySelector(sel);
    if (btn) btn.disabled = confirmDelBusy;
  });
}

function openDeleteConfirm(opts) {
  const o = opts || {};
  ensureDeleteConfirm();
  confirmDelLastFocus = document.activeElement;
  const titleEl = confirmDelEl.querySelector('#confirmDelTitle');
  const msgEl = confirmDelEl.querySelector('#confirmDelMsg');
  const okBtn = confirmDelEl.querySelector('#confirmDelOkBtn');
  if (titleEl) titleEl.textContent = String(o.title || '确认删除');
  if (msgEl) msgEl.textContent = String(o.message || '');
  if (okBtn) {
    okBtn.textContent = String(o.confirmLabel || '确认删除');
    okBtn.disabled = false;
  }
  confirmDelOnConfirm = typeof o.onConfirm === 'function' ? o.onConfirm : null;
  setDeleteConfirmBusy(false);
  confirmDelEl.classList.remove('hidden');
  confirmDelEl.setAttribute('aria-hidden', 'false');
  requestAnimationFrame(() => {
    if (!confirmDelEl || confirmDelEl.classList.contains('hidden')) return;
    const cancelBtn = confirmDelEl.querySelector('#confirmDelCancelBtn');
    const target = cancelBtn || confirmDelEl.querySelector('#confirmDelOkBtn');
    if (target) { try { target.focus({ preventScroll: true }); } catch { /* 忽略 */ } }
  });
}

function closeDeleteConfirm() {
  if (!confirmDelEl || confirmDelBusy) return;
  confirmDelEl.classList.add('hidden');
  confirmDelEl.setAttribute('aria-hidden', 'true');
  confirmDelOnConfirm = null;
  const back = confirmDelLastFocus;
  confirmDelLastFocus = null;
  if (back && typeof back.focus === 'function') {
    try { back.focus({ preventScroll: true }); } catch { /* 忽略 */ }
  }
}

async function submitDeleteConfirm() {
  if (confirmDelBusy) return;
  const fn = confirmDelOnConfirm;
  if (!fn) { closeDeleteConfirm(); return; }
  setDeleteConfirmBusy(true);
  try {
    await fn();
    setDeleteConfirmBusy(false);
    closeDeleteConfirm();
  } catch (e) {
    setDeleteConfirmBusy(false);
    const msg = e && e.message ? e.message : String(e);
    app.toast('删除失败：' + msg, true);
  }
}

// Escape 关闭：仅在确认框可见时生效（提交中不响应）
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' && e.key !== 'Esc') return;
  if (!confirmDelEl || confirmDelEl.classList.contains('hidden')) return;
  e.preventDefault();
  e.stopPropagation();
  closeDeleteConfirm();
});

// ---------- 单任务删除 ----------
let deleteRunBound = false;

/** 同步删除按钮：有选中任务且不在运行中才显示。 */
function refreshDeleteBtn() {
  const btn = document.getElementById('deleteRunBtn');
  if (!btn) return;
  if (!deleteRunBound) {
    btn.addEventListener('click', onDeleteRunClick);
    deleteRunBound = true;
  }
  const r = currentRun();
  btn.classList.toggle('hidden', !r || r.status === 'running');
}

function onDeleteRunClick() {
  const r = currentRun();
  if (!r || r.status === 'running') return;
  const id = r.runId;
  openDeleteConfirm({
    title: '删除任务记录',
    message: '确认删除任务「' + runTitleOf(r) + '」的历史记录？此操作不可撤销。',
    confirmLabel: '确认删除',
    onConfirm: async () => {
      const res = await app.apiFetch('/api/run/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      let j = null;
      try { j = await res.json(); } catch { j = null; }
      if (!res.ok) throw new Error(httpErrText(j, res));

      if (app.state.selectedId === id) app.state.selectedId = null;
      await app.fetchRuns();
      // 对比勾选态：任务已不存在，paintCompare 会剔除失效 id 并按新数据重绘
      paintCompare();
      app.toast('已删除任务记录');
    },
  });
}

// ---------- 项目批量删除（入口在重命名弹窗左下） ----------
function onDeleteProjectClick() {
  const projName = renameCtx.currentName;
  if (!projName || projName === 'all') return;
  const runs = (state.runs || []).filter((r) => renameProjectOf(r) === projName);
  const total = runs.length;
  const running = runs.filter((r) => r && r.status === 'running').length;
  closeRenameModal();
  openDeleteConfirm({
    title: '删除项目',
    message: '确认删除项目「' + projName + '」下的全部历史记录（共 ' + total + ' 条' +
      (running ? '，其中 ' + running + ' 条运行中将自动跳过' : '') + '）？此操作不可撤销。',
    confirmLabel: '确认删除',
    onConfirm: async () => {
      const res = await app.apiFetch('/api/projects/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: projName }),
      });
      let j = null;
      try { j = await res.json(); } catch { j = null; }
      if (!res.ok) throw new Error(httpErrText(j, res));

      const deleted = Number(j && j.deletedRuns) || 0;
      const skipped = Number(j && j.skippedRunning) || 0;
      if (app.state.projectFilter === projName) app.setProjectFilter('all');
      await app.fetchRuns();
      app.toast('已删除 ' + deleted + ' 条历史记录，跳过 ' + skipped + ' 条运行中任务');
    },
  });
}

// ================================================================
// 挂载钩子
// ================================================================
/** 注册项目操作钩子：删除按钮跟随选中项刷新，胶囊重绘后补 ✎ / 右键（幂等）。 */
export function registerProjectActions() {
  app.on('afterRenderMeta', refreshDeleteBtn);
  app.on('afterRenderRight', refreshDeleteBtn);
  // 胶囊栏每次重建后补 ✎ / 右键
  app.on('afterRenderProjectBar', decorateProjectPills);
}

/** 首屏补一次（页面可能在模块加载前已渲染完）。 */
export function refreshProjectActions() {
  refreshDeleteBtn();
  decorateProjectPills();
}


