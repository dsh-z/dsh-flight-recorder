/**
 * render/detail.js —— 右侧详情渲染层：涉及文件 / 文件操作常量 / Diff 预览 / 详情头 / 事件时间线
 * 切片 P1-2B：从 public/app.js 485–510（仅 OP_ORDER / OP_META）、579–610（renderFiles）、
 * 1295–1354（diffRowHtml / buildDiffBlock）、1937–2333（renderMeta / renderTimeline）搬迁。
 * 依赖方向：core/state.js、core/utils.js、core/notify.js、data/events.js、data/projects.js。
 *
 * 说明：OP_ORDER / OP_META 属于「涉及文件」渲染的私有常量，但导出 .md 导出层需要同一份
 * 操作顺序与中文标签；为避免 data/events.js 重复定义与循环依赖，这里额外导出这两个常量，
 * 由 data/store.js 单向导入（store → render/detail，仍为 DAG）。
 */
import {
  state, dom, $, STATUS_LABEL, isErrorStatus, errorReasonOf, REASON_AMBER_STATUS, reasonToneClass, emitHook,
} from '../core/state.js';
import {
  esc, markHtml, fmtTokens, fmtTime, fmtClock, liveDuration, isStalled, pctValue, hasUsage,
} from '../core/utils.js';
import { runDurationMs } from '../core/notify.js';
import {
  collectFileOps, buildEventItems, itemMatchesType, itemMatchesQuery, itemEventList, isHeartbeatEvent,
  toolNameOf, toolKindOf, toolInputOf, toolSummaryOf, isFailedResult, extractEditDiff, extractTimestamp,
  extractSummary, extractType, contentToText, modelShortName, lineDiff, pick, toText,
} from '../data/events.js';
// projectNameOf：按分层契约与 renderMeta 的数据来源一并导入（详情头部项目名复用点）。
import { projectNameOf } from '../data/projects.js';

// ---------- 涉及文件：从 tool_call 事件自动汇总 ----------
export const OP_ORDER = ['read', 'edit', 'write'];
export const OP_META = {
  read: { cls: 'read', label: '读' },
  edit: { cls: 'edit', label: '改' },
  write: { cls: 'write', label: '写' },
};

export function renderFiles() {
  const fileListEl = dom.fileListEl;
  const evCountEl = dom.evCountEl;
  const r = state.runs.find((x) => x.runId === state.selectedId);
  if (!r) { if (fileListEl) fileListEl.innerHTML = ''; if (evCountEl) evCountEl.textContent = ''; return; }
  if (state.eventsError) {
    if (fileListEl) fileListEl.innerHTML = '<div class="empty" style="font-size:12px">' + esc(state.eventsError) + '</div>';
    if (evCountEl) evCountEl.textContent = '';
    return;
  }
  const rows = collectFileOps(state.events);
  if (evCountEl) evCountEl.textContent = rows.length ? rows.length + ' 个文件' : '';
  if (!rows.length) {
    if (fileListEl) {
      fileListEl.innerHTML = '<div class="empty" style="font-size:12px">' +
        (state.events.length
          ? '当前任务的工具调用中没有可识别的文件操作'
          : (r.status === 'running' ? '等待事件…' : '该任务没有记录事件')) + '</div>';
    }
    return;
  }
  const totalCalls = rows.reduce((n, x) => n + x.count, 0);
  if (fileListEl) {
    fileListEl.innerHTML =
      '<div class="file-head">' + rows.length + ' 个文件 · 共 ' + totalCalls + ' 次调用 · 点击任一行复制路径</div>' +
      rows.map((x) => {
        const ops = OP_ORDER.filter((op) => x.ops.has(op))
          .map((op) => '<span class="op ' + OP_META[op].cls + '">' + OP_META[op].label + '</span>')
          .join('');
        return '<div class="file-row" data-path="' + esc(x.path) + '" title="' + esc(x.path) + '">' +
          '<span class="ops">' + ops + '</span>' +
          '<span class="file-path">' + esc(x.path) + '</span>' +
          '<span class="file-count"><b>' + esc(x.count) + '</b> 次</span>' +
          '</div>';
      }).join('');
  }
}

// ---------- edit 工具调用 → 行级 Diff 预览 ----------
const DIFF_PREVIEW_LINES = 40;

export function diffRowHtml(row) {
  const sign = row.k === 'add' ? '+' : (row.k === 'del' ? '-' : ' ');
  return '<div class="dl ' + row.k + '">' +
    '<span class="dl-m">' + sign + '</span>' +
    '<span class="dl-t">' + esc(row.t) + '</span>' +
    '</div>';
}

/** 把 diff 预览块挂到事件卡片上（默认最多展示前 40 行，可展开全部 / 折叠）。 */
export function buildDiffBlock(diff) {
  const rows = lineDiff(diff.oldStr, diff.newStr);
  const addN = rows.filter((r) => r.k === 'add').length;
  const delN = rows.filter((r) => r.k === 'del').length;
  const html = rows.map(diffRowHtml);

  const wrap = document.createElement('div');
  wrap.className = 'diff';
  wrap.innerHTML =
    '<div class="diff-head">' +
      '<span class="dchev">▾</span>' +
      '<span class="dtag">✎ ' + esc(diff.tool) + ' 变更预览</span>' +
      '<span class="dstat"><span class="del">-' + delN + '</span> <span class="add">+' + addN + '</span></span>' +
      '<span class="dspacer"></span>' +
      '<span class="dnote"></span>' +
      '<button type="button" class="dmore hidden">展开全部</button>' +
    '</div>' +
    '<div class="diff-body"></div>';

  const body = wrap.querySelector('.diff-body');
  const moreBtn = wrap.querySelector('.dmore');
  const noteEl = wrap.querySelector('.dnote');
  let showAll = rows.length <= DIFF_PREVIEW_LINES;
  const paint = () => {
    body.innerHTML = (showAll ? html : html.slice(0, DIFF_PREVIEW_LINES)).join('');
    noteEl.textContent = showAll
      ? '共 ' + rows.length + ' 行'
      : '前 ' + DIFF_PREVIEW_LINES + ' / ' + rows.length + ' 行';
    moreBtn.classList.toggle('hidden', showAll);
  };
  paint();
  moreBtn.addEventListener('click', (e) => { e.stopPropagation(); showAll = true; paint(); });
  wrap.querySelector('.diff-head').addEventListener('click', () => wrap.classList.toggle('collapsed'));
  return wrap;
}

// ---------- 渲染：右侧 ----------
/** 选中任务的异常原因横幅：有内容则完整展示（自动换行），无内容隐藏。 */
export function renderMetaError(r) {
  const metaErrEl = dom.metaErrEl;
  if (!metaErrEl) return;
  const reason = errorReasonOf(r);
  if (!reason) {
    metaErrEl.className = 'meta-err hidden';
    metaErrEl.innerHTML = '';
    metaErrEl.removeAttribute('title');
    return;
  }
  metaErrEl.className = 'meta-err' + reasonToneClass(r);
  metaErrEl.title = reason;
  metaErrEl.innerHTML = '<span class="tag">⚠ 异常原因</span>' +
    '<span class="txt">' + esc(reason) + '</span>';
}

export function renderMeta() {
  const metaEl = dom.metaEl;
  const r = state.runs.find((x) => x.runId === state.selectedId);
  renderMetaError(r);
  const mt = $('mobileDetailTitle');
  if (mt) mt.textContent = r
    ? ((r.title && String(r.title).trim()) || r.model || r.provider || r.runId || '')
    : '';
  if (!r) {
    // 空态只做「软清空」：保留 #metaTitle / #rerunCopyBtn / #killBtn / #metaMetrics 等静态子节点，
    // 仅隐藏整块并抹掉可变文本，避免下一次选中任务时节点已不存在导致按钮 / 指标永久消失。
    if (metaEl) metaEl.classList.add('is-empty');
    const titleEl = $('metaTitle'); if (titleEl) titleEl.textContent = '';
    const metricsEl = $('metaMetrics'); if (metricsEl) metricsEl.innerHTML = '';
    const killBtn = $('killBtn'); if (killBtn) killBtn.classList.add('hidden');
    syncMetaDrawer();
    return;
  }
  if (metaEl) metaEl.classList.remove('is-empty');

  const title = (r.title && String(r.title).trim()) || r.model || r.provider || r.runId;
  const reason = errorReasonOf(r);
  const isErr = isErrorStatus(r.status) || r.status === 'interrupted';
  const exit = r.exitCode;
  const exitHtml = exit == null ? '—'
    : '<span class="' + (exit === 0 ? 'exit-ok' : 'exit-bad') + '">' + esc(exit) + '</span>';

  // --- 第 1 行：标题 + 状态胶囊 + 异常标记 + 右侧操作组 ---
  const titleEl = $('metaTitle');
  if (titleEl) titleEl.textContent = title;
  if (titleEl) titleEl.title = title + ' · ' + r.runId;
  const flagEl = $('metaFlag');
  if (flagEl) {
    if (reason || isErr) {
      const label = reason ? '✖ 异常' : (r.status === 'interrupted' ? '■ 已中断' : '⚠ 异常');
      flagEl.className = 'meta-flag' + (REASON_AMBER_STATUS.has(r.status) ? ' is-timeout' : '');
      flagEl.textContent = label;
      flagEl.title = reason || (STATUS_LABEL[r.status] || r.status);
      flagEl.classList.remove('hidden');
    } else {
      flagEl.className = 'meta-flag hidden';
      flagEl.textContent = '';
      flagEl.removeAttribute('title');
    }
  }
  const killBtn = $('killBtn');
  if (killBtn) killBtn.classList.toggle('hidden', r.status !== 'running');

  // --- 第 2 行：单行指标条 ---
  const u = r.usageSummary;
  const hasU = hasUsage(u);
  const cachePct = hasU ? pctValue(u.cacheHitRate) : null;
  const parts = [];
  const shortModel = modelShortName(r.model);
  if (shortModel) {
    parts.push('<span class="mm-model" title="' + esc(r.model) + '">' + esc(shortModel) + '</span>');
  } else if (r.provider) {
    parts.push('<span class="mm-model">' + esc(r.provider) + '</span>');
  }
  if (r.reasoningEffort) parts.push('<span class="mm-effort">思考 ' + esc(r.reasoningEffort) + '</span>');
  parts.push('<span class="mm-item"><span class="mm-val" data-dur-strong="' + esc(r.runId) + '">' + esc(liveDuration(r)) + '</span></span>');
  if (hasU) {
    parts.push('<span class="mm-item"><span class="mm-val">' + esc(fmtTokens(u.totalTokens)) + '</span> tok</span>');
    if (cachePct != null) {
      parts.push('<span class="mm-item mm-cache">缓存<span class="mm-cache-bar"><i style="width:' +
        Math.max(0, Math.min(100, cachePct)).toFixed(1) + '%"></i></span><span class="mm-val">' +
        esc(Math.round(cachePct) + '%') + '</span></span>');
    }
  }
  if (isStalled(r)) parts.push('<span class="mm-item" style="color:var(--dsh-amber-ink)">⚠ 疑似卡住</span>');
  const metricsEl = $('metaMetrics');
  if (metricsEl) metricsEl.innerHTML = parts.join('<span class="mm-sep">·</span>');

  // --- 折叠抽屉：runId / workDir / PID / 起止 / 退出码 / Token 明细 ---
  const rows = [
    ['runId', esc(r.runId), 'mono wrap'],
    ['workDir', esc(r.workDir || '—'), 'mono wrap'],
    ['PID', esc(r.pid ?? '—'), 'mono'],
    ['状态', esc(STATUS_LABEL[r.status] || r.status), ''],
    ['开始', esc(fmtTime(r.startTime)), 'mono'],
    ['结束', esc(fmtTime(r.endTime)), 'mono'],
    ['退出码', exitHtml, 'mono'],
    ['最后事件', esc(r.lastEventTime ? fmtClock(r.lastEventTime) : '—'), 'mono'],
    ['输入 Token', esc(hasU ? fmtTokens(u.inputTokens) : '—'), 'mono'],
    ['输出 Token', esc(hasU ? fmtTokens(u.outputTokens) : '—'), 'mono'],
    ['缓存读取', esc(hasU ? fmtTokens(u.cacheReadTokens) : '—'), 'mono'],
    ['总计 Token', esc(hasU ? fmtTokens(u.totalTokens) : '—'), 'mono'],
  ];
  const grid = $('metaDrawerGrid');
  if (grid) {
    grid.innerHTML = rows.map(([k, v, cls]) =>
      '<div class="md-row"><span class="md-k">' + esc(k) + '</span><span class="md-v' + (cls ? ' ' + cls : '') + '">' + v + '</span></div>'
    ).join('');
  }
  syncMetaDrawer();

  emitHook('afterRenderMeta');
}

/** 同步详情抽屉展开状态（按钮箭头 + aria + 面板 open）。 */
export function syncMetaDrawer() {
  const btn = $('metaMoreBtn');
  const drawer = $('metaDrawer');
  if (btn) {
    btn.classList.toggle('open', state.metaDrawerOpen);
    btn.setAttribute('aria-expanded', state.metaDrawerOpen ? 'true' : 'false');
  }
  if (drawer) drawer.classList.toggle('open', state.metaDrawerOpen);
}

/** 切换详情抽屉。 */
export function toggleMetaDrawer() {
  state.metaDrawerOpen = !state.metaDrawerOpen;
  syncMetaDrawer();
}

// ---------- 渲染：事件条目（步骤卡 / 思考块 / 回复块 / 原始事件） ----------
/** 步骤卡：tool_call + 同 callId 的 tool_result 合并为单卡，可展开看入参与输出。 */
export function buildStepCard(item, q) {
  const name = toolNameOf(item.call) || '(未知工具)';
  const kind = toolKindOf(name);
  const input = toolInputOf(item.call);
  const sum = toolSummaryOf(name, input);
  const failed = item.result ? isFailedResult(item.result) : false;
  const pending = !item.result;
  const stCls = pending ? 'st-running' : (failed ? 'st-failed' : 'st-done');
  const stTxt = pending ? '执行中' : (failed ? '失败' : '完成');
  const key = item.callId || ('ln' + (item.call.lineNo ?? ''));
  const open = state.openSteps.has(key);

  const div = document.createElement('div');
  div.className = 'step ' + (pending ? 'pending' : (failed ? 'failed' : 'done')) + (open ? ' open' : '');
  div.dataset.key = key;

  // ---- 折叠态单行 ----
  const headHtml =
    '<div class="step-head" role="button" tabindex="0" aria-expanded="' + (open ? 'true' : 'false') + '">' +
      '<span class="step-chev">▶</span>' +
      '<span class="step-ico ' + esc(kind.cls) + '">' + esc(kind.ico) + '</span>' +
      '<span class="step-name" title="' + esc(name) + '">' + esc(name) + '</span>' +
      (sum.text
        ? '<span class="step-sum" title="' + esc(sum.full || sum.text) + '">' +
          (sum.mono ? '<span class="sum-mono">' : '') + markHtml(sum.text, q) + (sum.mono ? '</span>' : '') + '</span>'
        : '<span class="step-sum"></span>') +
      '<span class="step-status ' + stCls + '">' + esc(stTxt) + '</span>' +
    '</div>';
  div.innerHTML = headHtml + '<div class="step-body"></div>';

  // ---- 展开态：输入参数 + 执行输出（+ edit 类工具 Diff） ----
  const body = div.querySelector('.step-body');
  const inputText = input == null ? '(无入参)' : toText(input);
  const outRaw = item.result
    ? (toText(pick(item.result.data || {}, ['result', 'output', 'stdout', 'stderr', 'content', 'error']) ) ||
      toText(item.result.data != null ? item.result.data : item.result.raw))
    : '';
  let outText = outRaw;
  const OUT_LIMIT = 8000;
  if (outText.length > OUT_LIMIT) outText = outText.slice(0, OUT_LIMIT) + '\n…（已截断，共 ' + outRaw.length + ' 字符）';
  let html =
    '<div class="step-sec"><div class="step-sec-k">输入参数</div>' +
    '<pre>' + markHtml(inputText, q) + '</pre></div>';
  if (item.result) {
    html += '<div class="step-sec"><div class="step-sec-k">执行输出</div>' +
      '<pre' + (failed ? ' class="is-err"' : '') + '>' + markHtml(outText || '(无输出)', q) + '</pre></div>';
  } else {
    html += '<div class="step-sec"><div class="step-sec-k">执行输出</div>' +
      '<pre style="opacity:.72">等待工具返回结果…</pre></div>';
  }
  body.innerHTML = html;
  const editDiff = item.call ? extractEditDiff(item.call) : null;
  if (editDiff) body.appendChild(buildDiffBlock(editDiff));

  // 折叠/展开（内容已一次性构建，切换只改 class，避免重排闪烁）
  const toggle = () => {
    const willOpen = !div.classList.contains('open');
    div.classList.toggle('open', willOpen);
    div.querySelector('.step-head').setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    if (willOpen) state.openSteps.add(key); else state.openSteps.delete(key);
  };
  const headEl = div.querySelector('.step-head');
  headEl.addEventListener('click', toggle);
  headEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
  });
  return div;
}

/** 思考块：淡紫竖线 + 2 行折叠预览 + 字符数。 */
export function buildThinkCard(item, q) {
  const d = item.ev.data || {};
  const text = contentToText(pick(d, ['text', 'thinking', 'reasoning', 'content', 'message'])) || '(空思考)';
  const key = 'ln' + (item.ev.lineNo ?? '');
  const open = state.openThinks.has(key);
  const ts = extractTimestamp(item.ev);
  const div = document.createElement('div');
  div.className = 'think' + (open ? ' open' : '');
  div.innerHTML =
    '<div class="think-head" role="button" tabindex="0" aria-expanded="' + (open ? 'true' : 'false') + '">' +
      '<span class="think-chev">▶</span>' +
      '<span class="think-tag">思考</span>' +
      '<span class="think-chars">' + esc(text.length + ' 字') + '</span>' +
      '<span class="think-no">#' + esc(item.ev.lineNo ?? '') + '</span>' +
      '<span class="think-time">' + esc(ts != null ? fmtClock(ts) : '') + '</span>' +
    '</div>' +
    '<div class="think-body">' + markHtml(text, q) + '</div>';
  const toggle = () => {
    const willOpen = !div.classList.contains('open');
    div.classList.toggle('open', willOpen);
    div.querySelector('.think-head').setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    if (willOpen) state.openThinks.add(key); else state.openThinks.delete(key);
  };
  const headEl = div.querySelector('.think-head');
  headEl.addEventListener('click', toggle);
  headEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
  });
  return div;
}

/** 文本 / 最终回复块：与工具步骤视觉区分（蓝/绿左边条 + 干净白卡）。 */
export function buildSayCard(item, q) {
  const d = item.ev.data || {};
  const text = contentToText(pick(d, ['text', 'content', 'message', 'output', 'delta'])) || '(空内容)';
  const ts = extractTimestamp(item.ev);
  const isFinal = item.final;
  const longText = text.length > 420;
  const div = document.createElement('div');
  div.className = 'say' + (isFinal ? ' t-final' : '') + (longText ? ' clamp' : '');
  div.innerHTML =
    '<div class="say-head">' +
      '<span class="say-tag">' + (isFinal ? '最终回复' : '消息') + '</span>' +
      '<span class="say-no">#' + esc(item.ev.lineNo ?? '') + '</span>' +
      '<span class="say-time">' + esc(ts != null ? fmtClock(ts) : '') + '</span>' +
    '</div>' +
    '<div class="say-body">' + markHtml(text, q) + '</div>' +
    (longText ? '<span class="say-more">展开全文 ▾</span>' : '');
  const moreEl = div.querySelector('.say-more');
  if (moreEl) {
    const toggle = (e) => {
      if (e) e.stopPropagation();
      div.classList.toggle('clamp');
      moreEl.textContent = div.classList.contains('clamp') ? '展开全文 ▾' : '收起 ▴';
    };
    moreEl.addEventListener('click', toggle);
    const headEl = div.querySelector('.say-head');
    headEl.style.cursor = 'pointer';
    headEl.addEventListener('click', toggle);
  }
  return div;
}

/** 未合并的其它事件：保留原有「摘要 + 原始 JSON」交互。 */
export function buildRawCard(item, q) {
  const ev = item.ev;
  const type = extractType(ev);
  const ts = extractTimestamp(ev);
  const summary = extractSummary(ev);
  const div = document.createElement('div');
  div.className = 'ev-card t-' + esc(type);
  const hasRaw = ev.data != null;
  div.innerHTML =
    '<div class="ev-head">' +
      '<span class="ev-no">#' + esc(ev.lineNo ?? '') + '</span>' +
      (hasRaw ? '<span class="chev">▶</span>' : '') +
      '<span class="type-badge">' + esc(type) + '</span>' +
      '<span class="ev-time">' + esc(ts != null ? fmtClock(ts) : '') + '</span>' +
    '</div>' +
    '<div class="ev-summary' + (summary ? '' : ' muted') + '">' + markHtml(summary || '(无内容)', q) + '</div>' +
    '<pre class="raw"></pre>';
  const rawEl = div.querySelector('pre.raw');
  let rawText;
  if (hasRaw) {
    try { rawText = JSON.stringify(ev.data, null, 2); }
    catch { rawText = toText(ev.data); }
  } else {
    rawText = ev.raw ?? '';
  }
  rawEl.innerHTML = markHtml(rawText, q);
  const editDiff = extractEditDiff(ev);
  if (editDiff) div.insertBefore(buildDiffBlock(editDiff), rawEl);
  const head = div.querySelector('.ev-head');
  head.addEventListener('click', () => { div.classList.toggle('raw-open'); });
  return div;
}

/** 事件条目的稳定去重键：步骤卡按 callId，思考/消息/原始按行号（缺失时退回下标）。 */
export function itemAnimKey(item, idx) {
  if (!item) return 'raw:' + idx;
  if (item.kind === 'step') return 'step:' + (item.callId || item.type + ':' + idx);
  const lineNo = item.ev && item.ev.lineNo != null ? item.ev.lineNo : idx;
  return (item.kind || 'raw') + ':' + lineNo;
}

export function renderTimeline() {
  const timelineEl = dom.timelineEl;
  const emptyRunEl = dom.emptyRunEl;
  const evCountEl = dom.evCountEl;
  const r = state.runs.find((x) => x.runId === state.selectedId);
  const has = !!r;
  if (emptyRunEl) emptyRunEl.classList.toggle('hidden', has || state.runs.length === 0);
  if (timelineEl) timelineEl.classList.toggle('hidden', !has);
  if (!has) { if (timelineEl) timelineEl.innerHTML = ''; if (evCountEl) evCountEl.textContent = ''; return; }
  if (!timelineEl) return;

  if (state.eventsError) {
    timelineEl.innerHTML = '<div class="empty" style="font-size:12px">' + esc(state.eventsError) + '</div>';
    if (evCountEl) evCountEl.textContent = '';
    return;
  }

  const all = state.events;
  const q = state.evQuery;
  const items = buildEventItems(all);

  // —— 事件去重：切换任务首屏只播种（不逐条闪烁），同任务追加新事件才挂 .dsh-enter ——
  const keyByItem = new Map();
  items.forEach((it, i) => { keyByItem.set(it, itemAnimKey(it, i)); });
  const freshEventKeys = new Set();
  if (state.seenEventRunId !== r.runId) {
    // 刚选中任务、事件仍在路上（all 为空）→ 不提前锁定，等首批事件到达再做一次播种
    if (all.length > 0) {
      state.seenEventKeys = new Set(items.map((it) => keyByItem.get(it)));
      state.seenEventRunId = r.runId;
    }
  } else {
    items.forEach((it) => {
      const k = keyByItem.get(it);
      if (!k || state.seenEventKeys.has(k)) return;
      state.seenEventKeys.add(k);
      freshEventKeys.add(k);
    });
  }

  // 1) 纯心跳过滤（默认关闭）→ 2) 类型筛选 → 3) 关键词
  const hbOff = !state.showHeartbeat;
  const nonHb = hbOff
    ? items.filter((it) => !itemEventList(it).every((ev) => isHeartbeatEvent(ev)))
    : items;
  const shown = nonHb.filter((it) => itemMatchesType(it) && itemMatchesQuery(it, q));

  // 计数：过滤心跳时给出「显示 N / M」；否则按条数
  const rawCount = all.length;
  const shownCount = shown.reduce((n, it) => n + itemEventList(it).length, 0);
  if (evCountEl) {
    if (hbOff && nonHb.length !== items.length) {
      evCountEl.textContent = '已过滤纯心跳 · 显示 ' + shownCount + ' / ' + rawCount + ' 条';
    } else {
      evCountEl.textContent = shownCount === rawCount ? rawCount + ' 条事件' : shownCount + ' / ' + rawCount + ' 条事件';
    }
    evCountEl.title = hbOff
      ? '已隐藏 session 与 turn/step 边界心跳，可在类型筛选栏勾选「显示心跳」查看'
      : '正在显示全部生命周期心跳事件';
  }

  if (!shown.length) {
    const hbCount = items.length - nonHb.length;
    timelineEl.innerHTML = '<div class="empty" style="font-size:12px">' +
      (items.length
        ? (q ? '没有匹配「' + esc(q) + '」的事件'
          : (hbOff && hbCount > 0 && shownCount === 0
            ? '已隐藏 ' + hbCount + ' 条纯心跳事件 · 勾选「显示心跳」可查看'
            : '当前类型筛选下没有事件'))
        : (r.status === 'running' ? '等待事件…' : '该任务没有记录事件')) + '</div>';
    return;
  }

  const frag = document.createDocumentFragment();
  shown.forEach((item) => {
    let el;
    if (item.kind === 'step') el = buildStepCard(item, q);
    else if (item.kind === 'think') el = buildThinkCard(item, q);
    else if (item.kind === 'say') el = buildSayCard(item, q);
    else el = buildRawCard(item, q);
    if (el) {
      const k = keyByItem.get(item);
      if (k && freshEventKeys.has(k)) el.classList.add('dsh-enter');
      frag.appendChild(el);
    }
  });
  timelineEl.innerHTML = '';
  timelineEl.appendChild(frag);

  const asEl = $('autoScroll');
  if (asEl && asEl.checked) timelineEl.scrollTop = timelineEl.scrollHeight;
}
