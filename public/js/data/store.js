/**
 * data/store.js —— 业务装配层：数据拉取 / 选择任务 / SSE 与轮询 / 停止与清理 / Markdown 导出
 * 切片 P1-2B：从 public/app.js 1061–1149（Kill Switch / 清理历史）、2459–2700（gotoRun / 数据 /
 * SSE / 轮询）、2728–2834（Markdown 导出 / 聚焦搜索）搬迁，并按契约在本层实现
 * setProjectFilter / toggleGroupByProject（原 1668–1696，它们要驱动 render 层重绘）。
 * 依赖方向：core/*、data/{events,projects}.js、render/{sidebar,detail,analytics,views}.js。
 * 这是依赖图的最上层：绝不允许任何 render/* 反向导入本文件（注入点见文件末尾）。
 *
 * 副作用边界：本文件只定义函数并在加载时「注册回调」，不启动 fetch / SSE / 定时器；
 * 首屏拉取与轮询 / 推流的启动一律留在入口 main.js。
 */
import {
  state, $, dom, API_RUNS, apiRunEvents, apiRunKill, apiRunKillLegacy, apiRunsCleanup, apiFetch,
  isSidecar, POLL_MS, STATUS_LABEL, errorReasonOf,
} from '../core/state.js';
import { toast, safeConfirm, safeAlert, fmtTime, fmtTokens, fmtPct, liveDuration, hasUsage, liveTokenRate, fmtTokenRate } from '../core/utils.js';
import { trackRunStatuses, setRunNavigator } from '../core/notify.js';
import { collectFileOps, extractSummary, extractType } from '../data/events.js';
import { saveProjectFilter, saveGroupByProject, syncGroupBtn } from '../data/projects.js';
import { renderProjectBar, renderRuns, renderStats, setOnSelectRun } from '../render/sidebar.js';
import { renderMeta, OP_ORDER, OP_META } from '../render/detail.js';
import { renderSwimlane, renderModelStats, setAnalyticsHandlers } from '../render/analytics.js';
import {
  renderRight, renderAll, renderDetailBody, openDetail, closeDetail, replayViewAnim,
  applyModelFilter,
} from '../render/views.js';

// ---------- Kill Switch ----------
export async function killRun(id, skipConfirm) {
  if (!id) return;
  if (!skipConfirm) {
    const ok = await safeConfirm('确定要停止任务 ' + id + ' 吗？该进程将被终止，状态标记为「已中断」。');
    if (!ok) return;
  }
  const btn = $('killBtn');
  if (btn) btn.disabled = true;
  try {
    // 主路径按 Sidecar 契约走 POST /api/run/kill { id }；
    // 未升级的本地后端只认旧式 /api/runs/:id/kill（405/404 时回退），保证两种后端都能停任务。
    let res = await apiFetch(apiRunKill(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    if (res.status === 404 || res.status === 405) {
      res = await apiFetch(apiRunKillLegacy(id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
    }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json().catch(() => ({}));
    if (!j || j.ok !== true) throw new Error(j && j.error ? String(j.error) : '后端返回失败');
    const r = state.runs.find((x) => x.runId === id);
    if (r) { r.status = 'interrupted'; r.stalled = false; r.endTime = r.endTime || new Date().toISOString(); }
  } catch (e) {
    safeAlert('停止失败：' + e.message);
  } finally {
    if (btn) btn.disabled = false;
    renderAll();
    await fetchRuns();
    await loadEvents();
  }
}

// ---------- 清理历史 ----------
function firstNum(...vals) {
  for (const v of vals) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export async function cleanupHistory(skipConfirm) {
  const keep = state.cleanupKeep;
  if (!skipConfirm) {
    const ok = await safeConfirm(
      '确定清理历史记录？\n\n将只保留最近 ' + keep + ' 条任务，其余记录将被永久删除（不可恢复）。');
    if (!ok) return;
  }
  const btn = $('cleanupBtn');
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch(apiRunsCleanup(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({ mode: 'keep_latest', keep }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      const hint = (res.status === 404 || res.status === 405)
        ? '（后端尚未提供 POST /api/runs/cleanup）'
        : '';
      throw new Error(((j && j.error) ? j.error + ' ' : '') + 'HTTP ' + res.status + hint);
    }
    const removed = firstNum(j.removed, j.deleted, j.removedCount, j.deletedCount, j.count, j.cleaned);
    // 清理后刷新整个列表与当前任务事件
    await fetchRuns();
    if (state.selectedId && !state.runs.some((r) => r.runId === state.selectedId)) {
      state.selectedId = null;
      state.events = [];
      state.eventsError = '';
    }
    renderAll();
    await loadEvents();
    toast('✓ 已清理 ' + (removed != null ? removed : '—') + ' 条历史任务（保留最近 ' + keep + ' 条）');
  } catch (e) {
    safeAlert('清理失败：' + e.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------- 泳道点击 → 跳回该任务详情视图 ----------
export async function gotoRun(id) {
  if (!id) return;
  state.view = 'detail';
  if (state.selectedId !== id) {
    // 显式跳转后不再被「自动跟随最新」抢走选中项
    const follow = $('followLatest');
    if (follow && follow.checked) follow.checked = false;
    state.selectedId = id;
    state.events = [];
    state.eventsError = '';
    renderRuns();
    await loadEvents();
    openDetail();
    replayViewAnim(dom.detailPaneEl);
    return;
  }
  openDetail();
  renderRight();
  replayViewAnim(dom.detailPaneEl);
}

// ---------- 项目筛选 / 分组（需驱动 render 层重绘，故落在装配层） ----------
/** 切换项目筛选 → 刷新胶囊栏、列表、右侧（泳道 / 统计 / 详情）。 */
export function setProjectFilter(value) {
  state.projectFilter = value || 'all';
  saveProjectFilter();
  renderProjectBar();
  renderRuns();
  renderRight();
}

/** 平铺 / 按项目分组一键切换（持久化）。 */
export function toggleGroupByProject() {
  state.groupByProject = !state.groupByProject;
  saveGroupByProject();
  syncGroupBtn();
  renderRuns();
  toast(state.groupByProject ? '已切换：按项目分组' : '已切换：平铺列表');
}

// ---------- 数据 ----------
/** runs 摘要签名：runId + status + eventCount + lastEventTime，用于 Sidecar 轮询时判断是否变化。 */
export function runsSignature(runs) {
  if (!Array.isArray(runs) || !runs.length) return 'empty';
  return runs.map((r) => [r.runId, r.status, r.eventCount, r.lastEventTime, r.durationMs, r.projectName]
    .map((v) => String(v == null ? '' : v)).join('~')).join('|');
}

export const sortDesc = (r) => {
  const st = typeof r.startTime === 'number' ? r.startTime : new Date(r.startTime || 0).getTime();
  return isNaN(st) ? 0 : st;
};

/** 上次 /api/config 同步（含失败尝试）的时间戳，用于轮询时的 8s 节流。 */
let lastConfigSyncAt = 0;

export async function fetchRuns() {
  try {
    const res = await apiFetch(API_RUNS, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    state.runs = Array.isArray(j.runs) ? j.runs : [];
    const prevSignature = state.signature;
    state.signature = runsSignature(state.runs);
    const sigChanged = prevSignature !== state.signature;
    trackRunStatuses(state.runs);
    // 自动跟随最新运行
    const follow = $('followLatest');
    if (follow && follow.checked) {
      const newest = [...state.runs].sort((a, b) => sortDesc(b) - sortDesc(a))[0];
      if (newest && (!state.selectedId || !state.runs.some((r) => r.runId === state.selectedId))) {
        state.selectedId = newest.runId;
        state.events = [];
        await loadEvents();
      } else if (newest && newest.runId !== state.selectedId && newest.status === 'running' && state.runs.find((r) => r.runId === state.selectedId)?.status !== 'running') {
        state.selectedId = newest.runId;
        state.events = [];
        await loadEvents();
      }
    }
    renderAll();
    if (isSidecar()) setConn('ok', '实时同步');
    // 静默按需同步绑定态：runs 变化（首次记忆 / 切换会话）或距上次同步 ≥8s 才异步补拉 /api/config。
    // 不 await、不参与本次渲染，避免阻塞列表更新或造成胶囊栏闪烁。
    if (sigChanged || Date.now() - lastConfigSyncAt >= 8000) {
      void fetchRuntimeConfig({ onlyWhenChanged: true });
    }
  } catch (e) {
    setConn('off', isSidecar() ? '同步失败：' + e.message : '拉取失败：' + e.message);
  }
}

/**
 * 运行期配置：GET /api/config → 模式 / 当前对话 ID / 对话绑定看板 / 全量绑定表。
 * 请求时透传宿主 window.sidecar.conversationId（非空），让服务端按当前对话解析绑定。
 * 失败静默（旧后端无该字段时保持 state 默认值），成功后仅在绑定态变化时重绘胶囊栏，
 * 避免轮询静默同步导致的无意义重绘抖动。
 * @param {{ onlyWhenChanged?: boolean }} [opts] onlyWhenChanged=true 时仅字段变化才重绘
 */
export async function fetchRuntimeConfig(opts = {}) {
  try {
    lastConfigSyncAt = Date.now();
    // 宿主透出的前端会话 ID：Sidecar 下由预加载桥注入，空串 / 非字符串时不拼查询参数。
    let hostCid = '';
    try {
      const sc = window.sidecar;
      if (sc && typeof sc.conversationId === 'string') hostCid = sc.conversationId.trim();
    } catch { hostCid = ''; }
    const res = await apiFetch(hostCid ? '/api/config?conversationId=' + encodeURIComponent(hostCid) : '/api/config', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json().catch(() => null);
    if (!j || typeof j !== 'object') throw new Error('响应不是 JSON 对象');
    const str = (v) => (typeof v === 'string' ? v.trim() : '');
    const before = [state.mode, state.conversationId, state.boundProject, state.rawBoundProject, JSON.stringify(state.conversationBindings)].join('\u0001');
    state.mode = str(j.mode) || 'standalone';
    state.conversationId = str(j.conversationId) || hostCid;
    state.boundProject = str(j.boundProject);
    state.rawBoundProject = str(j.rawBoundProject);
    state.conversationBindings = (j.bindings && typeof j.bindings === 'object' && !Array.isArray(j.bindings)) ? j.bindings : {};
    const after = [state.mode, state.conversationId, state.boundProject, state.rawBoundProject, JSON.stringify(state.conversationBindings)].join('\u0001');
    lastConfigSyncAt = Date.now();
    if (!opts.onlyWhenChanged || before !== after) renderProjectBar();
    return j;
  } catch (e) {
    console.warn('[dsh-config]', e && e.message ? e.message : e);
    return null;
  }
}

/**
 * 事件加载：Sidecar 走 /api/run/events?id=...（sidecar.mjs 路由）；
 * 独立窗口（server.mjs）无该路由 → 404 时自动回退 /api/runs/:id/events。
 * 两者字段一致（{ meta, events }），前端解析逻辑共用。
 */
export async function fetchEventsPayload(id) {
  const r1 = await apiFetch(apiRunEvents(id), { cache: 'no-store' });
  if (r1.ok) return r1.json();
  if (r1.status === 404) {
    const r2 = await apiFetch('/api/runs/' + encodeURIComponent(id) + '/events', { cache: 'no-store' });
    if (r2.ok) return r2.json();
    throw new Error('HTTP ' + r2.status);
  }
  throw new Error('HTTP ' + r1.status);
}

export async function loadEvents() {
  if (!state.selectedId) { state.events = []; state.eventsError = ''; renderDetailBody(); return; }
  const id = state.selectedId;
  state.loadingEvents = true;
  try {
    const j = await fetchEventsPayload(id);
    if (id !== state.selectedId) return;
    state.events = Array.isArray(j && j.events) ? j.events : [];
    state.eventsError = '';
  } catch (e) {
    state.events = [];
    state.eventsError = '加载事件失败：' + e.message;
  } finally {
    state.loadingEvents = false;
    renderRight();
  }
}

export async function selectRun(id) {
  if (state.selectedId !== id) {
    state.selectedId = id;
    state.events = [];
    state.eventsError = '';
    renderRuns();
    await loadEvents();
  }
  // 窄屏：选中即进入单栏详情（宽屏该 class 不影响布局）
  openDetail();
}

// ---------- SSE ----------
export function setConn(cls, text) {
  const lamp = $('connLamp');
  const txt = $('connText');
  if (lamp) lamp.className = 'lamp ' + cls;
  if (txt) txt.textContent = text;
}

export function connectSSE() {
  if (state.sse) { try { state.sse.close(); } catch {} state.sse = null; }
  setConn('connecting', '连接中…');
  let es;
  try { es = new EventSource('/api/stream'); }
  catch (e) { scheduleReconnect('SSE 不可用：' + e.message); return; }
  state.sse = es;

  es.onopen = () => { state.retry = 0; setConn('ok', '已连接'); };

  es.addEventListener('snapshot', (e) => {
    try {
      const j = JSON.parse(e.data);
      state.runs = Array.isArray(j.runs) ? j.runs : [];
      trackRunStatuses(state.runs);
      renderAll();
      const follow = $('followLatest');
      if (!state.selectedId && follow && follow.checked && state.runs.length) {
        const newest = [...state.runs].sort((a, b) => sortDesc(b) - sortDesc(a))[0];
        selectRun(newest.runId);
      }
    } catch (err) { console.error(err); }
  });

  es.addEventListener('update', async (e) => {
    try {
      const j = JSON.parse(e.data);
      if (Array.isArray(j.runs)) {
        state.runs = j.runs;
        trackRunStatuses(state.runs);
      }
      renderStats();
      renderRuns();
      renderMeta();
      if (state.view === 'models') renderModelStats();
      else if (state.view === 'swimlane') renderSwimlane();
      if (Array.isArray(j.changedRunIds) && j.changedRunIds.includes(state.selectedId)) {
        if (!state.loadingEvents) {
          state.loadingEvents = true;
          try { await loadEvents(); } finally { state.loadingEvents = false; }
        }
      }
      const follow = $('followLatest');
      if (follow && follow.checked) {
        const newest = [...state.runs].sort((a, b) => sortDesc(b) - sortDesc(a))[0];
        const cur = state.runs.find((r) => r.runId === state.selectedId);
        if (newest && newest.runId !== state.selectedId && newest.status === 'running' && (!cur || cur.status !== 'running')) {
          selectRun(newest.runId);
        }
      }
    } catch (err) { console.error(err); }
  });

  es.onerror = () => {
    try { es.close(); } catch {}
    state.sse = null;
    scheduleReconnect('连接断开，正在重连…');
  };
}

export function scheduleReconnect(msg) {
  setConn('off', msg);
  const delay = Math.min(1000 * Math.pow(2, state.retry), 15000);
  state.retry++;
  setTimeout(() => { if (!state.sse) connectSSE(); }, delay);
}

// ---------- Sidecar 轮询实时同步（无 SSE 时的替代方案） ----------
/**
 * 每 1500ms 拉 /api/runs；只有摘要签名变化时才刷新列表与当前选中任务的事件，
 * 避免无谓重绘。连接圆点固定绿色「实时同步」。
 */
export async function pollTick() {
  if (state.polling) return;
  // 面板/标签页不可见时不空转（回到前台由 visibilitychange 立即补一次）
  if (document.hidden) return;
  state.polling = true;
  try {
    const res = await apiFetch(API_RUNS, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    const runs = Array.isArray(j.runs) ? j.runs : [];
    const sig = runsSignature(runs);
    if (sig === state.signature) { setConn('ok', '实时同步'); return; }

    state.runs = runs;
    state.signature = sig;
    trackRunStatuses(state.runs);
    // 选中任务被清理：退回列表
    if (state.selectedId && !state.runs.some((r) => r.runId === state.selectedId)) {
      state.selectedId = null;
      state.events = [];
      state.eventsError = '';
      closeDetail();
    }
    const follow = $('followLatest');
    if (follow && follow.checked) {
      const newest = [...state.runs].sort((a, b) => sortDesc(b) - sortDesc(a))[0];
      const cur = state.runs.find((r) => r.runId === state.selectedId);
      if (newest && (!state.selectedId || (newest.runId !== state.selectedId && newest.status === 'running' && (!cur || cur.status !== 'running')))) {
        state.selectedId = newest.runId;
        state.events = [];
      }
    }
    renderAll();
    if (!state.loadingEvents && state.selectedId) await loadEvents();
    setConn('ok', '实时同步');
  } catch (e) {
    setConn('off', '同步失败：' + e.message);
  } finally {
    state.polling = false;
  }
}

export function startPolling() {
  stopPolling();
  setConn('ok', '实时同步');
  pollTick();
  state.pollTimer = setInterval(pollTick, POLL_MS);
}

export function stopPolling() {
  if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
}

// ---------- 导出 Markdown 复盘报告 ----------
const mdCell = (v) => String(v ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim() || '—';
const mdStep = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const safeFileName = (s) => String(s || 'run').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) || 'run';

/** 当前选中任务 → { name, text }；无选中返回 null。 */
export function buildMarkdownReport() {
  const r = state.runs.find((x) => x.runId === state.selectedId);
  if (!r) return null;
  const title = (r.title && String(r.title).trim()) || r.model || r.provider || r.runId || '未命名任务';
  const reason = errorReasonOf(r);
  const u0 = r.usageSummary;
  const u = hasUsage(u0) ? u0 : null;
  const rate = u ? (fmtPct(u.cacheHitRate) || '—') : '—';
  const out = [];
  const p = (s) => out.push(s);

  p('# ' + mdStep(title) + ' · 复盘报告');
  p('');
  p('> 由 DSH 飞行记录仪导出 · ' + new Date().toLocaleString('zh-CN'));
  p('');
  p('## 任务概览');
  p('');
  p('| 字段 | 值 |');
  p('| --- | --- |');
  p('| 任务标题 | ' + mdCell(title) + ' |');
  p('| runId | `' + mdCell(r.runId) + '` |');
  p('| 模型 | ' + mdCell(r.model || '—') + (r.provider ? ' / ' + mdCell(r.provider) : '') + ' |');
  p('| 思考强度 | ' + mdCell(r.reasoningEffort || 'off') + ' |');
  p('| 状态 | ' + mdCell(STATUS_LABEL[r.status] || r.status) + ' |');
  p('| 耗时 | ' + mdCell(liveDuration(r)) + ' |');
  p('| 开始 / 结束 | ' + mdCell(fmtTime(r.startTime)) + ' / ' + mdCell(fmtTime(r.endTime)) + ' |');
  p('| 退出码 | ' + mdCell(r.exitCode ?? '—') + ' |');
  p('| 工作目录 | `' + mdCell(r.workDir || '—') + '` |');
  if (reason) p('| 异常原因 | ' + mdCell(reason) + ' |');
  p('');
  p('## Token 与缓存');
  p('');
  if (u) {
    p('- 输入：' + fmtTokens(u.inputTokens));
    p('- 输出：' + fmtTokens(u.outputTokens));
    p('- 缓存读取：' + fmtTokens(u.cacheReadTokens));
    p('- 总计：' + fmtTokens(u.totalTokens));
    const tokRate = liveTokenRate(r);
    const outRateTxt = fmtTokenRate(tokRate.outputRate);
    const totRateTxt = fmtTokenRate(tokRate.totalRate);
    if (outRateTxt) p('- 输出速率：' + outRateTxt + (totRateTxt ? '（总吞吐 ' + totRateTxt + '）' : ''));
    p('- 缓存命中率：' + rate);
  } else {
    p('_该任务没有 Token 统计_');
  }
  p('');
  p('## 涉及文件');
  p('');
  const files = collectFileOps(state.events);
  if (!files.length) {
    p('_未识别到文件操作_');
  } else {
    files.forEach((f) => {
      const ops = OP_ORDER.filter((op) => f.ops.has(op)).map((op) => OP_META[op].label).join('/');
      p('- [' + ops + '] `' + f.path + '` — ' + f.count + ' 次');
    });
  }
  p('');
  p('## 主要时间线步骤');
  p('');
  const events = state.events || [];
  if (!events.length) {
    p('_没有记录事件_');
  } else {
    events.slice(0, 200).forEach((ev) => {
      const no = ev.lineNo != null ? '#' + ev.lineNo + ' ' : '';
      const summary = mdStep(extractSummary(ev)).slice(0, 300);
      p('- ' + no + '`' + extractType(ev) + '` ' + (summary || '(无内容)'));
    });
    if (events.length > 200) p('- …其余 ' + (events.length - 200) + ' 条事件省略');
  }
  p('');
  return { name: safeFileName(r.runId) + '.md', text: out.join('\n') + '\n' };
}

export function downloadText(filename, text) {
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function exportMarkdown() {
  const report = buildMarkdownReport();
  if (!report) { toast('请先在左侧选择一个任务', true); return; }
  downloadText(report.name, report.text);
  toast('✓ 已导出 ' + report.name);
}

/** 全局 `/` 快捷聚焦事件搜索框：必要时先切回详情时间线视图。 */
export function focusEventSearch() {
  if (state.view !== 'detail' || state.detailView !== 'timeline') {
    state.view = 'detail';
    state.detailView = 'timeline';
    renderRight();
  }
  if (dom.evSearchEl) { dom.evSearchEl.focus(); dom.evSearchEl.select(); }
}

// ---------- 注入点装配：把 render 层的「点击行为」接到本层实现 ----------
// 仅注册函数引用，无网络 / 定时器副作用（启动仍由 main.js 负责）。
setOnSelectRun(selectRun);
setAnalyticsHandlers({ onSelectRun: gotoRun, onFilterByModel: applyModelFilter });
setRunNavigator(gotoRun);
