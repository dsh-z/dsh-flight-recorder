// features/project-actions.js — DSH 飞行记录仪：项目胶囊持久化重命名 + 安全删除与确认 Modal
// 通过 core/app.js 的单例门面取数据与工具，不再依赖全局 app 变量。
import { app } from '../core/app.js';
// 删除任务后同步对比勾选态：复用 compare 面板的失效剔除 / 重绘逻辑
import { paintCompare } from './compare.js';
import { projectAggregates, PROJ_PIN_SVG } from '../data/projects.js';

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
let renameBindBtn = null;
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
        '<button type="button" id="renameProjBindBtn" class="rename-bind hidden"></button>' +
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
  renameBindBtn = wrap.querySelector('#renameProjBindBtn');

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
  if (renameBindBtn) renameBindBtn.addEventListener('click', onRenameBindClick);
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
  if (renameBindBtn) renameBindBtn.disabled = !!busy;
}

// ================================================================
// 功能 4.5：Antigravity 当前对话 ↔ 看板绑定（/api/projects/bind-conversation）
// 双入口：重命名弹窗内的快捷按钮 + 胶囊栏尾部的独立绑定弹窗。
// ================================================================
const shortConvId = (id) => {
  const s = String(id == null ? '' : id);
  return s.length > 8 ? s.slice(0, 8) + '…' : s;
};

/**
 * 近期可绑定对话：先按 state.runs 顺序去重收集（最多 20 条），
 * 再把 state.conversationBindings 里尚未出现过的会话补到末尾。
 * 全局模式（宿主没注入 conversationId）下靠它让用户从最近任务里挑会话。
 */
function collectBindableConversations() {
  const bindings = state.conversationBindings || {};
  const list = [];
  const seen = new Set();
  for (const r of state.runs || []) {
    if (!r) continue;
    const id = String(r.conversationId == null ? '' : r.conversationId).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    list.push({ id, title: r.title || r.model || r.runId, bound: bindings[id] || '' });
    if (list.length >= 20) break;
  }
  for (const cid of Object.keys(bindings)) {
    const id = String(cid == null ? '' : cid).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    list.push({ id, title: '已保存绑定', bound: bindings[cid] || '' });
  }
  return list;
}

/** 兜底目标会话：优先当前选中任务，其次最近一条可绑定对话。 */
function resolveFallbackConvId() {
  const sel = currentRun();
  const selCid = sel && sel.conversationId ? String(sel.conversationId).trim() : '';
  if (selCid) return selCid;
  return collectBindableConversations()[0]?.id || '';
}

/** 指定会话已绑定的看板名：宿主当前会话走 state.boundProject，其余查全量绑定表。 */
function getBoundForConv(cid) {
  const id = String(cid == null ? '' : cid).trim();
  if (!id) return '';
  if (id === state.conversationId) return state.boundProject || '';
  return String((state.conversationBindings || {})[id] || '').trim();
}

/** 提交绑定 / 解绑，返回 200 响应体；非 2xx 抛带后端 message 的 Error。 */
async function postBindConversation(payload) {
  const res = await app.apiFetch('/api/projects/bind-conversation', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  let j = null;
  try { j = await res.json(); } catch { j = null; }
  if (!res.ok) throw new Error(httpErrText(j, res));
  return j || {};
}

/**
 * 200 响应 → 同步 state（unbound=true 时清空绑定），返回最终绑定的看板名。
 * 双模安全阀：只有「宿主当前会话」（expectedCid 缺省或等于 state.conversationId）
 * 才允许改写 state.boundProject / rawBoundProject；全局模式下给别的会话绑定
 * 绝不把它的 ID 写死成 state.conversationId，也绝不污染当前对话的绑定态。
 */
function applyBindResult(j, fallbackProject, expectedCid) {
  const unbound = !!(j && j.unbound === true);
  const proj = unbound ? '' : String((j && j.project) || fallbackProject || '');
  const expect = String(expectedCid == null ? '' : expectedCid).trim();
  const isHostConv = !!state.conversationId && (!expect || expect === state.conversationId);
  if (isHostConv) {
    state.boundProject = proj;
    state.rawBoundProject = proj ? String((j && j.rawProject) || '') : '';
  }
  // 后端返回的全量绑定表（已按别名映射）先暂存，供全局模式读取任意会话的绑定态
  if (j && j.bindings && typeof j.bindings === 'object' && !Array.isArray(j.bindings)) {
    state.conversationBindings = j.bindings;
  }
  return proj;
}

/** 绑定态变化后统一刷新：/api/config（拿后端别名映射后的 bindings）+ runs + 胶囊栏。 */
async function refreshAfterBind() {
  await app.fetchRuntimeConfig();
  await app.fetchRuns();
  app.renderProjectBar();
}

/** 重命名弹窗快捷绑定按钮当前指向的会话（全局模式 = 最近任务会话）。 */
let renameBindCid = '';

/**
 * 重命名弹窗内的快捷绑定按钮：文案随「当前打开的项目是否已绑定目标会话」变化。
 * 目标会话 = 宿主当前会话，缺失时回退到最近任务会话（全局模式）。
 */
function syncRenameBindBtn() {
  if (!renameBindBtn) return;
  const targetCid = state.conversationId || resolveFallbackConvId();
  renameBindCid = targetCid;
  if (!targetCid) {
    renameBindBtn.classList.add('hidden');
    return;
  }
  const name = renameCtx.currentName;
  const isHost = !!state.conversationId && targetCid === state.conversationId;
  const boundHere = !!name && getBoundForConv(targetCid) === name;
  renameBindBtn.classList.remove('hidden');
  renameBindBtn.classList.toggle('is-unbind', boundHere);
  renameBindBtn.textContent = isHost
    ? (boundHere ? '取消当前对话绑定' : '绑定当前对话到此看板')
    : (boundHere
        ? '解绑最近对话 (' + shortConvId(targetCid) + ')'
        : '绑定最近对话 (' + shortConvId(targetCid) + ') 到此看板');
  renameBindBtn.title = boundHere
    ? '解除该对话与「' + name + '」的绑定'
    : '把该对话派发的任务自动归入「' + name + '」';
  renameBindBtn.disabled = false;
}

async function onRenameBindClick() {
  const name = renameCtx.currentName;
  if (!name || name === 'all' || renameBusy) return;
  const targetCid = renameBindCid || state.conversationId || resolveFallbackConvId();
  if (!targetCid) { app.toast('当前没有可用的会话 ID，无法绑定对话', true); return; }
  const isHost = !!state.conversationId && targetCid === state.conversationId;
  const unbind = getBoundForConv(targetCid) === name;
  setRenameBusy(true);
  try {
    const j = await postBindConversation(unbind
      ? { unbind: true, conversationId: targetCid }
      : { project: name, conversationId: targetCid });
    const proj = applyBindResult(j, unbind ? '' : name, targetCid);
    closeRenameModal();
    await refreshAfterBind();
    if (proj) {
      app.toast(isHost
        ? '已绑定当前对话 → 「' + proj + '」'
        : '已绑定对话 ' + shortConvId(targetCid) + ' → 「' + proj + '」');
    } else {
      app.toast(isHost
        ? '已解除当前对话绑定'
        : '已解除对话 ' + shortConvId(targetCid) + ' 的绑定');
    }
  } catch (e) {
    app.toast('绑定失败：' + (e && e.message ? e.message : String(e)), true);
  } finally {
    setRenameBusy(false);
  }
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
  syncRenameBindBtn();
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
  renameBindCid = '';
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
    const wasBound = !!state.boundProject && state.boundProject === currentName;
    closeRenameModal();
    // 重命名的是当前对话绑定项 → 绑定名跟随新名称，避免胶囊栏出现已失效的占位
    if (wasBound) state.boundProject = resultName || '';
    if (wasFiltered) {
      app.setProjectFilter(resultName || 'all');
    }
    await app.fetchRuns();
    // 旧 runs 里还没有新名称时 renderProjectBar 会把筛选回退成 all，这里按新数据补回
    if (wasFiltered && resultName && app.state.projectFilter !== resultName &&
        (state.runs || []).some((r) => renameProjectOf(r) === resultName)) {
      app.setProjectFilter(resultName);
    }
    if (wasBound) app.renderProjectBar();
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
    // 0 任务占位胶囊（刚绑定的空看板）没有可改写的 run 记录，不挂重命名入口
    if (!(state.runs || []).some((r) => r && renameProjectOf(r) === projName)) return;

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
// 功能 4.6：独立绑定弹窗（#bindConvModal）—— 胶囊栏尾部「绑定 / 换绑对话」
// 样式复用 .rename-mask / .rename-panel，保证与重命名弹窗同款磨砂质感。
// ================================================================
let bindModalEl = null;
let bindSubEl = null;
let bindQuickEl = null;
let bindTargetRowEl = null;
let bindSelectEl = null;
let bindCidInputEl = null;
let bindInputEl = null;
let bindSaveBtn = null;
let bindUnbindBtn = null;
let bindBusy = false;
/** 当前弹窗指向的会话 ID（全局模式下随下拉 / 手动输入实时变化）。 */
let bindTargetCid = '';
const BIND_CUSTOM = '__custom__';

function ensureBindModal() {
  if (bindModalEl) return bindModalEl;
  const wrap = document.createElement('div');
  wrap.id = 'bindConvModal';
  wrap.className = 'hidden';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  wrap.setAttribute('aria-label', '绑定当前对话到看板');
  wrap.setAttribute('aria-hidden', 'true');
  wrap.innerHTML =
    '<div class="rename-mask" data-bind-close="1"></div>' +
    '<div class="rename-panel bind-panel" role="document">' +
      '<div class="rename-head">' +
        '<div class="rename-head-title"><span class="rename-ico bind-ico">' + PROJ_PIN_SVG + '</span>绑定当前对话到看板</div>' +
        '<button type="button" id="bindConvCloseBtn" class="rename-close" title="关闭（Esc）" aria-label="关闭">✕</button>' +
      '</div>' +
      '<div class="rename-body">' +
        '<div class="rename-sub" id="bindConvSub"></div>' +
        '<div class="bind-target-row hidden" id="bindConvTargetRow">' +
          '<span class="bind-target-lb">目标对话：</span>' +
          '<select id="bindConvSelect" class="bind-select" aria-label="选择要绑定的对话"></select>' +
          '<input id="bindConvCidInput" type="text" maxlength="128" autocomplete="off" spellcheck="false" class="hidden"' +
            ' placeholder="粘贴 Antigravity 对话 ID（如 a7364c0e-...）">' +
        '</div>' +
        '<div class="bind-quick-list" id="bindConvQuick" role="group" aria-label="快速选择看板"></div>' +
        '<input id="bindConvInput" type="text" maxlength="60" autocomplete="off" spellcheck="false"' +
          ' placeholder="输入看板名（可新建），或从上方快速选择">' +
      '</div>' +
      '<div class="rename-ops">' +
        '<button type="button" id="bindConvUnbindBtn" class="rn-btn is-danger hidden">解绑对话</button>' +
        '<button type="button" id="bindConvCancelBtn" class="rename-btn">取消</button>' +
        '<button type="button" id="bindConvSaveBtn" class="rename-btn rename-primary">保存绑定</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(wrap);
  bindModalEl = wrap;
  bindSubEl = wrap.querySelector('#bindConvSub');
  bindQuickEl = wrap.querySelector('#bindConvQuick');
  bindTargetRowEl = wrap.querySelector('#bindConvTargetRow');
  bindSelectEl = wrap.querySelector('#bindConvSelect');
  bindCidInputEl = wrap.querySelector('#bindConvCidInput');
  bindInputEl = wrap.querySelector('#bindConvInput');
  bindSaveBtn = wrap.querySelector('#bindConvSaveBtn');
  bindUnbindBtn = wrap.querySelector('#bindConvUnbindBtn');

  wrap.addEventListener('click', (e) => {
    if (bindBusy) return;
    if (e.target && e.target.closest && e.target.closest('[data-bind-close]')) { closeBindModal(); return; }
    const q = e.target && e.target.closest ? e.target.closest('.bind-quick') : null;
    if (!q) return;
    if (bindInputEl) bindInputEl.value = q.dataset.q || '';
    renderBindQuick();
    if (bindInputEl) { try { bindInputEl.focus({ preventScroll: true }); } catch { /* 忽略 */ } }
  });
  const closeBtn = wrap.querySelector('#bindConvCloseBtn');
  if (closeBtn) closeBtn.addEventListener('click', closeBindModal);
  const cancelBtn = wrap.querySelector('#bindConvCancelBtn');
  if (cancelBtn) cancelBtn.addEventListener('click', closeBindModal);
  if (bindSaveBtn) bindSaveBtn.addEventListener('click', () => submitBind(false));
  if (bindUnbindBtn) bindUnbindBtn.addEventListener('click', () => submitBind(true));
  if (bindInputEl) bindInputEl.addEventListener('input', renderBindQuick);
  if (bindSelectEl) bindSelectEl.addEventListener('change', () => syncBindTargetUI({ force: true }));
  if (bindCidInputEl) bindCidInputEl.addEventListener('input', () => syncBindTargetUI());
  wrap.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || e.key === 'Esc') {
      e.preventDefault();
      e.stopPropagation();
      closeBindModal();
      return;
    }
    if (e.key === 'Enter' && (e.target === bindInputEl || e.target === bindCidInputEl)) {
      e.preventDefault();
      e.stopPropagation();
      submitBind(false);
    }
  });
  return wrap;
}

function setBindBusy(busy) {
  bindBusy = !!busy;
  if (!bindModalEl) return;
  bindModalEl.classList.toggle('is-busy', bindBusy);
  ['#bindConvSaveBtn', '#bindConvUnbindBtn', '#bindConvCancelBtn', '#bindConvCloseBtn'].forEach((sel) => {
    const btn = bindModalEl.querySelector(sel);
    if (btn) btn.disabled = bindBusy;
  });
  if (bindInputEl) bindInputEl.disabled = bindBusy;
  if (bindSelectEl) bindSelectEl.disabled = bindBusy;
  if (bindCidInputEl) bindCidInputEl.disabled = bindBusy;
}

/** 全局模式：把最近任务会话（+ 已保存绑定）灌进目标对话下拉，末项固定为手动输入。 */
function fillBindSelect(preferredCid) {
  if (!bindSelectEl) return;
  const list = collectBindableConversations();
  const want = String(preferredCid == null ? '' : preferredCid).trim();
  const opts = list.map((c) => {
    const title = String(c.title == null ? '' : c.title).trim();
    const label = shortConvId(c.id) + ' · ' + title + (c.bound ? ' [已绑: ' + c.bound + ']' : '');
    return '<option value="' + app.esc(c.id) + '">' + app.esc(label) + '</option>';
  });
  opts.push('<option value="' + BIND_CUSTOM + '">＋ 手动输入对话 ID…</option>');
  bindSelectEl.innerHTML = opts.join('');
  const hasWant = !!want && list.some((c) => c.id === want);
  bindSelectEl.value = hasWant ? want : BIND_CUSTOM;
  if (!hasWant && bindCidInputEl) bindCidInputEl.value = '';
}

/**
 * 同步目标会话 UI（副标题 / 看板输入回填 / 解绑按钮显隐 / 快速选择高亮）。
 * 仅「切换目标会话」时把看板输入重填为该会话当前绑定，避免覆盖用户正在键入的看板名。
 */
function syncBindTargetUI(opts = {}) {
  const hostCid = String(state.conversationId || '').trim();
  const picked = bindSelectEl ? String(bindSelectEl.value || '') : '';
  const isCustom = !hostCid && picked === BIND_CUSTOM;
  if (bindCidInputEl) {
    bindCidInputEl.classList.toggle('hidden', !isCustom);
    bindCidInputEl.disabled = bindBusy;
  }
  const cid = hostCid || (isCustom
    ? String(bindCidInputEl ? bindCidInputEl.value : '').trim()
    : picked);
  const switched = cid !== bindTargetCid;
  bindTargetCid = cid;
  if (bindInputEl && !bindBusy && (switched || opts.force)) {
    bindInputEl.value = getBoundForConv(cid) || '';
  }
  const bound = getBoundForConv(cid);
  if (bindSubEl) {
    const head = hostCid
      ? '会话 <b>' + app.esc(shortConvId(hostCid)) + '</b>'
      : (cid
          ? '目标对话 <b>' + app.esc(shortConvId(cid)) + '</b>' +
            (isCustom
              ? '<span class="rename-raw">手动输入</span>'
              : '<span class="rename-raw">最近任务，可切换</span>')
          : '目标对话 <b>未选择</b>');
    const note = bound
      ? '<span class="rename-raw">已绑定：' + app.esc(bound) + '</span>'
      : '<span class="rename-raw">未绑定 · 未指定 -Project 的任务将自动归入所选看板</span>';
    bindSubEl.innerHTML = head + note;
  }
  if (bindUnbindBtn) bindUnbindBtn.classList.toggle('hidden', !bound);
  renderBindQuick();
}

/** 快速选择区：目标会话当前绑定的看板项置顶高亮，其余按任务数排序；输入框有值时以输入框为准。 */
function renderBindQuick() {
  if (!bindQuickEl) return;
  const bound = getBoundForConv(state.conversationId || bindTargetCid);
  const names = [];
  const seen = new Set();
  if (bound) { names.push(bound); seen.add(bound); }
  for (const a of projectAggregates()) {
    if (!a || !a.name || seen.has(a.name)) continue;
    seen.add(a.name);
    names.push(a.name);
  }
  if (!names.length) {
    bindQuickEl.innerHTML = '<span class="bind-quick-empty">还没有任何看板，直接输入名称即可新建</span>';
    return;
  }
  const picked = String(bindInputEl ? bindInputEl.value : '').trim() || bound;
  bindQuickEl.innerHTML = names.slice(0, 24).map((n) =>
    '<button type="button" class="bind-quick' + (n === picked ? ' active' : '') + (n === bound ? ' is-current' : '') + '"' +
      ' data-q="' + app.esc(n) + '" title="' + app.esc(n === bound ? n + '（当前绑定）' : n) + '">' +
      '<span class="bq-name">' + app.esc(n) + '</span>' +
      (n === bound ? '<span class="bq-pin" aria-hidden="true">' + PROJ_PIN_SVG + '</span>' : '') +
    '</button>').join('');
}

export function openBindConvModal() {
  ensureBindModal();
  const hostCid = String(state.conversationId || '').trim();
  // 宿主已知会话 → 原单会话界面；否则进入「全局模式」：下拉选最近任务会话 / 手动输入 ID。
  if (bindTargetRowEl) bindTargetRowEl.classList.toggle('hidden', !!hostCid);
  if (!hostCid) {
    fillBindSelect(resolveFallbackConvId());
  } else {
    if (bindSelectEl) bindSelectEl.innerHTML = '';
    if (bindCidInputEl) { bindCidInputEl.value = ''; bindCidInputEl.classList.add('hidden'); }
  }
  if (bindSaveBtn) bindSaveBtn.disabled = false;
  bindTargetCid = '';
  syncBindTargetUI({ force: true });
  bindModalEl.classList.remove('hidden');
  bindModalEl.setAttribute('aria-hidden', 'false');
  requestAnimationFrame(() => {
    if (!bindModalEl || bindModalEl.classList.contains('hidden')) return;
    let target = bindInputEl;
    if (!hostCid && bindTargetRowEl && !bindTargetRowEl.classList.contains('hidden')) {
      target = (bindSelectEl && bindSelectEl.value === BIND_CUSTOM) ? bindCidInputEl : bindSelectEl;
    }
    if (!target) return;
    try {
      target.focus({ preventScroll: true });
      if (target === bindInputEl || target === bindCidInputEl) target.select();
    } catch { try { target.focus(); } catch { /* 忽略 */ } }
  });
}

function closeBindModal() {
  if (!bindModalEl) return;
  bindModalEl.classList.add('hidden');
  bindModalEl.setAttribute('aria-hidden', 'true');
}

/** 保存绑定 / 解绑对话：成功后写回 state、刷新 config + runs + 胶囊栏并 toast。 */
async function submitBind(unbind) {
  if (bindBusy) return;
  const hostCid = String(state.conversationId || '').trim();
  const picked = bindSelectEl ? String(bindSelectEl.value || '') : '';
  const targetCid = hostCid || (picked === BIND_CUSTOM
    ? String(bindCidInputEl ? bindCidInputEl.value : '').trim()
    : picked);
  if (!targetCid) {
    app.toast('请选择或输入要绑定的对话 ID', true);
    if (!hostCid) {
      const focusEl = picked === BIND_CUSTOM ? bindCidInputEl : bindSelectEl;
      if (focusEl) { try { focusEl.focus({ preventScroll: true }); } catch { /* 忽略 */ } }
    }
    return;
  }
  const next = String(bindInputEl ? bindInputEl.value : '').trim();
  if (!unbind && !next) {
    app.toast('请选择或输入要绑定的看板名称', true);
    if (bindInputEl) { try { bindInputEl.focus({ preventScroll: true }); } catch { /* 忽略 */ } }
    return;
  }
  const isHost = !!hostCid && targetCid === hostCid;
  const prevBound = getBoundForConv(targetCid);
  setBindBusy(true);
  try {
    const j = await postBindConversation(unbind
      ? { unbind: true, conversationId: targetCid }
      : { project: next, conversationId: targetCid });
    const proj = applyBindResult(j, unbind ? '' : next, targetCid);
    closeBindModal();
    await refreshAfterBind();
    // 解绑后原 0 任务占位看板消失且筛选正停在它上面 → 回退「全部」
    if (!proj && prevBound && state.projectFilter === prevBound &&
        !(state.runs || []).some((r) => renameProjectOf(r) === prevBound)) {
      app.setProjectFilter('all');
    }
    if (proj) {
      app.toast(isHost
        ? '已绑定当前对话 → 「' + proj + '」'
        : '已绑定对话 ' + shortConvId(targetCid) + ' → 「' + proj + '」');
    } else {
      app.toast(isHost
        ? '已解除当前对话绑定'
        : '已解除对话 ' + shortConvId(targetCid) + ' 的绑定');
    }
  } catch (e) {
    app.toast('绑定失败：' + (e && e.message ? e.message : String(e)), true);
  } finally {
    setBindBusy(false);
  }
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


