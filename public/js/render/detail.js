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
  liveTokenRate, fmtTokenRate, copyText, toast,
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
  // 熔断键：非空才进抽屉；点击整行文本即可复制，兼顾长键完整展示（mono wrap）
  const taskKey = r.taskKey == null ? '' : String(r.taskKey).trim();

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
  // 速率文案在指标条与抽屉行间复用，先声明再在 hasU 分支里派生
  let outRateTxt = '';
  let totRateTxt = '';
  let rateTip = '';
  const shortModel = modelShortName(r.model);
  if (shortModel) {
    parts.push('<span class="mm-model" title="' + esc(r.model) + '">' + esc(shortModel) + '</span>');
  } else if (r.provider) {
    parts.push('<span class="mm-model">' + esc(r.provider) + '</span>');
  }
  if (r.reasoningEffort) parts.push('<span class="mm-effort">思考 ' + esc(r.reasoningEffort) + '</span>');
  // 二线升级 / 输出截断：复用卡片同款紧凑徽标，在详情指标条同样可见
  if (r.escalated) parts.push('<span class="badge escalated" title="二线升级">二线</span>');
  if (r.maxTokens) parts.push('<span class="badge max-tokens" title="输出触及 max-tokens 上限">截断</span>');
  parts.push('<span class="mm-item"><span class="mm-val" data-dur-strong="' + esc(r.runId) + '">' + esc(liveDuration(r)) + '</span></span>');
  if (hasU) {
    parts.push('<span class="mm-item"><span class="mm-val">' + esc(fmtTokens(u.totalTokens)) + '</span> tok</span>');
    if (cachePct != null) {
      parts.push('<span class="mm-item mm-cache">缓存<span class="mm-cache-bar"><i style="width:' +
        Math.max(0, Math.min(100, cachePct)).toFixed(1) + '%"></i></span><span class="mm-val">' +
        esc(Math.round(cachePct) + '%') + '</span></span>');
    }
    // 速率项紧随缓存命中率之后，与左侧任务卡第 3 行顺序一致
    const rate = liveTokenRate(r);
    outRateTxt = fmtTokenRate(rate.outputRate);
    totRateTxt = fmtTokenRate(rate.totalRate);
    if (outRateTxt) {
      rateTip = '输出速率 ' + outRateTxt + '（输出 ' + fmtTokens(u.outputTokens) + '）' +
        (totRateTxt ? ' · 总吞吐 ' + totRateTxt : '');
      parts.push('<span class="mm-item mm-rate' + (r.status === 'running' ? ' is-live' : '') +
        '" data-rate-strong="' + esc(r.runId) + '" title="' + esc(rateTip) + '">' + esc(outRateTxt) + '</span>');
    }
  }
  if (isStalled(r)) parts.push('<span class="mm-item" style="color:var(--dsh-amber-ink)">⚠ 疑似卡住</span>');
  const metricsEl = $('metaMetrics');
  if (metricsEl) metricsEl.innerHTML = parts.join('<span class="mm-sep">·</span>');

  // --- 折叠抽屉：runId / 熔断键 / workDir / PID / 起止 / 退出码 / Token 明细 ---
  const rows = [
    ['runId', esc(r.runId), 'mono wrap'],
    ...(taskKey
      ? [['熔断键', '<span class="md-copy" data-copy="' + esc(taskKey) + '" title="点击复制熔断键" style="cursor:pointer">' +
          esc(taskKey) + '</span>', 'mono wrap']]
      : []),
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
    ['输出速率', esc(outRateTxt ? (totRateTxt ? outRateTxt + '（总吞吐 ' + totRateTxt + '）' : outRateTxt) : '—'), 'mono'],
  ];
  const grid = $('metaDrawerGrid');
  if (grid) {
    grid.innerHTML = rows.map(([k, v, cls]) =>
      '<div class="md-row"><span class="md-k">' + esc(k) + '</span><span class="md-v' + (cls ? ' ' + cls : '') + '">' + v + '</span></div>'
    ).join('');
    // 熔断键点击复制（节点随每次渲染重建，直接绑在当次节点上即可）
    grid.querySelectorAll('[data-copy]').forEach((el) => {
      el.addEventListener('click', async (e) => {
        e.stopPropagation();
        const ok = await copyText(el.dataset.copy || '');
        toast(ok ? '✓ 已复制熔断键' : '复制失败，请手动选择文本', !ok);
      });
    });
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
// ---------- 折叠动效：CSS Grid 类驱动 + 长文单次高度过渡 ----------
// 设计约束（对齐 Radix UI Collapsible / Linear 的成熟做法）：
// 1) 步骤卡 .step-body 用 CSS Grid `0fr → 1fr` + opacity 过渡承载开合，JS 只切换 .open 类，
//    全程不读 getBoundingClientRect；连点由 CSS 过渡在当前位置反向衔接，天然无缝且不残留内联样式；
// 2) 思考 / 回复的固定行高预览（max-height + 底部渐隐遮罩）在展开时需要落位到真实高度，
//    这里只做「单次」起止高度测量（每次点击 2 次读值，不逐帧同步量高）；
// 3) reduced-motion 或无 WAAPI 内核：直接落位，不做任何高度动画。
const CLAMP_OPEN_MS = 260;
const CLAMP_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const clampAnims = new WeakMap();   // el -> Animation（当前高度过渡）
const clampTokens = new WeakMap();  // el -> number（打断令牌，旧回调据此失效）

/** 是否启用「减少动态效果」：启用时不做高度动画，直接落位（与 detail.css 的 @media 降级同源）。 */
function motionReduced() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** 清掉高度过渡期间的内联冻结样式，把 max-height / 遮罩规则交还 CSS。 */
function clearClampStyles(el) {
  el.style.height = '';
  el.style.maxHeight = '';
  el.style.overflow = '';
}

/**
 * 思考 / 回复块：固定行高预览 ↔ 真实高度 的单次高度过渡。
 * - 点击瞬间读一次当前可见高度（含正在播放的动画插值），取消旧动画后从该高度起跑；
 * - paint() 先切换类（.open / .clamp），再读一次目标自然高度；两次读值之间不产生绘制；
 * - 动画结束清理内联 height / max-height，展开态交还 height:auto（流式长文不被像素上限截断），
 *   收起态交还 CSS 的固定 max-height + 底部渐隐遮罩，末帧零跳行。
 * @param {HTMLElement|null} el 折叠容器（.think-body / .say-body）
 * @param {boolean} willOpen 目标是否为展开态
 * @param {() => void} paint 同步切换卡片类、aria 与 state 记忆（只执行一次）
 */
function animateClamp(el, willOpen, paint) {
  if (!el) { paint(); return; }
  const token = (clampTokens.get(el) || 0) + 1;
  clampTokens.set(el, token);

  let startH = 0;
  try { startH = el.getBoundingClientRect().height; } catch { paint(); return; }
  const prev = clampAnims.get(el);
  if (prev) {
    clampAnims.delete(el);
    try { prev.cancel(); } catch { /* 已自然结束 */ }
  }
  clearClampStyles(el);

  if (motionReduced() || typeof el.animate !== 'function') { paint(); return; }

  // 先切目标态再量一次目标高度；期间无绘制，不会出现「先闪一下终态」。
  paint();
  let targetH = startH;
  try { targetH = el.getBoundingClientRect().height; } catch { targetH = startH; }
  if (Math.abs(targetH - startH) < 0.5) return;

  // 过渡期间解除 max-height 限制，否则收起时 height 会被 3.2em / 9.4em 直接夹住。
  el.style.overflow = 'hidden';
  el.style.maxHeight = 'none';
  el.style.height = Math.max(0, startH) + 'px';

  let anim;
  try {
    anim = el.animate(
      [{ height: Math.max(0, startH) + 'px' }, { height: targetH + 'px' }],
      { duration: CLAMP_OPEN_MS, easing: CLAMP_EASE, fill: 'both' },
    );
  } catch { clearClampStyles(el); return; }
  clampAnims.set(el, anim);

  let done = false;
  let timer = 0;
  const finish = () => {
    if (done || clampTokens.get(el) !== token) return; // 已被新一轮过渡接管
    done = true;
    anim.removeEventListener('finish', finish);
    anim.removeEventListener('cancel', finish);
    clearTimeout(timer);
    if (clampAnims.get(el) === anim) clampAnims.delete(el);
    clearClampStyles(el); // 先交还 CSS 规则，再取消动画，末帧零跳动
    try { anim.cancel(); } catch { /* 已结束 */ }
  };
  anim.addEventListener('finish', finish);
  anim.addEventListener('cancel', () => { if (clampTokens.get(el) === token) finish(); });
  // 兜底：页面被挂起 / 动画帧被浏览器节流时也能收尾，绝不留死内联高度
  timer = setTimeout(finish, CLAMP_OPEN_MS + 160);
}

// ---------- 卡片元数据（增量复用的核心） ----------
// 每张卡片记住「稳定 key / 卡片种类 / 渲染签名 / 就地补丁函数」：
// 同一任务流式刷新时，签名不变的卡片连一个子节点都不碰；签名变化只改对应子区域。
const CARD_META = new WeakMap();

/** 轻量文本指纹：长度 + 均匀抽样字符，用于判断「内容是否增长 / 改变」而不序列化全文。 */
function textSig(v) {
  const s = v == null ? '' : String(v);
  let h = s.length;
  if (!s.length) return '0';
  const step = Math.max(1, s.length >> 4);
  for (let i = 0; i < s.length; i += step) h = ((h * 33) + s.charCodeAt(i)) | 0;
  return s.length + ':' + h;
}

const STEP_OUT_LIMIT = 8000;

/** 事件行指纹：core 下发的 raw 行就是原文，用它判断变化可避免每次刷新都序列化大对象。 */
function eventFp(ev) {
  if (!ev) return '';
  if (ev.raw != null) return textSig(ev.raw);
  try { return textSig(JSON.stringify(ev.data)); } catch { return ''; }
}

/** 步骤卡渲染模型：只做轻量字段推导 + 指纹；大段输入 / 输出文本延迟到真正需要重绘时再抽取。 */
function stepModel(item, q) {
  const name = toolNameOf(item.call) || '(未知工具)';
  const kind = toolKindOf(name);
  const input = toolInputOf(item.call);
  const sum = toolSummaryOf(name, input);
  const failed = item.result ? isFailedResult(item.result) : false;
  const pending = !item.result;
  const stCls = pending ? 'st-running' : (failed ? 'st-failed' : 'st-done');
  const stTxt = pending ? '执行中' : (failed ? '失败' : '完成');
  const diff = item.call ? extractEditDiff(item.call) : null;
  return {
    name, kind, input, sum, failed, pending, stCls, stTxt, diff,
    sig: [
      pending ? 'p' : (failed ? 'f' : 'd'),
      name,
      sum.text,
      sum.mono ? '1' : '0',
      textSig(sum.full || ''),
      eventFp(item.call),
      eventFp(item.result),
      pending ? 'wait' : 'res',
    ].join('\u0001'),
  };
}

/** 抽取步骤卡的大段文本（仅在构建或签名变化时调用）。 */
function stepTexts(item, m) {
  const inputText = m.input == null ? '(无入参)' : toText(m.input);
  const outRaw = item.result
    ? (toText(pick(item.result.data || {}, ['result', 'output', 'stdout', 'stderr', 'content', 'error'])) ||
      toText(item.result.data != null ? item.result.data : item.result.raw))
    : '';
  const outText = outRaw.length > STEP_OUT_LIMIT
    ? outRaw.slice(0, STEP_OUT_LIMIT) + '\n…（已截断，共 ' + outRaw.length + ' 字符）'
    : outRaw;
  return { inputText, outText };
}

/** 折叠态摘要行：文本 + 高亮 + title（增量补丁复用）。 */
function paintStepSum(sumEl, m, q) {
  if (!sumEl) return;
  sumEl.innerHTML = m.sum.text
    ? (m.sum.mono ? '<span class="sum-mono">' : '') + markHtml(m.sum.text, q) + (m.sum.mono ? '</span>' : '')
    : '';
  if (m.sum.text) sumEl.title = m.sum.full || m.sum.text;
  else sumEl.removeAttribute('title');
}

/** 执行输出区：等待态 / 结果态 / 失败态共用同一个 <pre>，只换内容与类。 */
function paintStepOut(pre, m, outText, q) {
  if (!pre) return;
  pre.className = m.pending ? '' : (m.failed ? 'is-err' : '');
  pre.style.opacity = m.pending ? '.72' : '';
  pre.innerHTML = markHtml(m.pending ? '等待工具返回结果…' : (outText || '(无输出)'), q);
}

/** 步骤卡：tool_call + 同 callId 的 tool_result 合并为单卡，可展开看入参与输出。 */
export function buildStepCard(item, q) {
  const m = stepModel(item, q);
  const texts = stepTexts(item, m);
  const key = item.callId || ('ln' + (item.call.lineNo ?? ''));
  const open = state.openSteps.has(key);

  const div = document.createElement('div');
  // pending 步骤额外挂 .is-running：detail.css 用它做呼吸描边 + 内侧微光脉冲（与状态胶囊同步）
  div.className = 'step ' + (m.pending ? 'pending is-running' : (m.failed ? 'failed' : 'done')) + (open ? ' open' : '');
  div.dataset.key = 'step:' + key;

  // ---- 折叠态单行 ----
  const headHtml =
    '<div class="step-head" role="button" tabindex="0" aria-expanded="' + (open ? 'true' : 'false') + '">' +
      '<span class="step-chev">▶</span>' +
      '<span class="step-ico ' + esc(m.kind.cls) + '">' + esc(m.kind.ico) + '</span>' +
      '<span class="step-name" title="' + esc(m.name) + '">' + esc(m.name) + '</span>' +
      '<span class="step-sum"></span>' +
      '<span class="step-status ' + m.stCls + '">' + esc(m.stTxt) + '</span>' +
    '</div>';
  // Grid 折叠契约：.step-body 只做 0fr → 1fr 的行轨过渡，.step-body-inner 负责 min-height:0 裁切。
  div.innerHTML = headHtml + '<div class="step-body"><div class="step-body-inner"></div></div>';

  const sumEl = div.querySelector('.step-sum');
  paintStepSum(sumEl, m, q);

  // ---- 展开态：输入参数 + 执行输出（+ edit 类工具 Diff） ----
  const inner = div.querySelector('.step-body-inner');
  inner.innerHTML =
    '<div class="step-sec"><div class="step-sec-k">输入参数</div><pre></pre></div>' +
    '<div class="step-sec"><div class="step-sec-k">执行输出</div><pre></pre></div>';
  const secs = inner.querySelectorAll('.step-sec');
  const inputPre = secs[0].querySelector('pre');
  const outPre = secs[1].querySelector('pre');
  inputPre.innerHTML = markHtml(texts.inputText, q);
  paintStepOut(outPre, m, texts.outText, q);
  if (m.diff) inner.appendChild(buildDiffBlock(m.diff));

  const body = div.querySelector('.step-body');
  // 折叠态内容不再 display:none，用 inert 保留原有键盘路径（不可 Tab 进看不见的「展开全部」）
  if (!open) body.toggleAttribute('inert', true);

  // 折叠/展开：只切 .open 类，高度交给 CSS Grid 过渡（不读任何布局几何），连点自动反向衔接。
  const headEl = div.querySelector('.step-head');
  const toggle = () => {
    const willOpen = !div.classList.contains('open');
    div.classList.toggle('open', willOpen);
    headEl.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    body.toggleAttribute('inert', !willOpen);
    if (willOpen) state.openSteps.add(key); else state.openSteps.delete(key);
  };
  headEl.addEventListener('click', toggle);
  headEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
  });

  CARD_META.set(div, {
    kind: 'step',
    type: 'step',
    sig: m.sig,
    inputText: texts.inputText,
    outText: texts.outText,
    pending: m.pending,
    failed: m.failed,
    hasDiff: !!m.diff,
    patch: (nextItem, nextQ) => patchStepCard(div, nextItem, nextQ),
    refs: { inner, inputPre, outPre },
  });
  return div;
}

/** 步骤卡就地补丁：状态胶囊 / 摘要 / 输出区按需更新，展开态与 inert 一律保留。 */
function patchStepCard(div, item, q) {
  const meta = CARD_META.get(div);
  if (!meta) return true;
  const m = stepModel(item, q);
  if (m.sig === meta.sig) return false;
  meta.sig = m.sig;

  // 逐项 toggle 而不是重写 className：正在播放的 .dsh-enter 入场动画不能被顺手摘掉
  div.classList.toggle('pending', m.pending);
  div.classList.toggle('is-running', m.pending);
  div.classList.toggle('done', !m.pending && !m.failed);
  div.classList.toggle('failed', !m.pending && m.failed);

  const stEl = div.querySelector('.step-status');
  if (stEl) { stEl.className = 'step-status ' + m.stCls; stEl.textContent = m.stTxt; }
  paintStepSum(div.querySelector('.step-sum'), m, q);

  const refs = meta.refs;
  if (refs) {
    // 签名已变才抽取大段文本：未变化的卡片连 JSON 序列化都不会发生。
    const texts = stepTexts(item, m);
    if (texts.inputText !== meta.inputText) {
      refs.inputPre.innerHTML = markHtml(texts.inputText, q);
      meta.inputText = texts.inputText;
    }
    if (m.pending !== meta.pending || m.failed !== meta.failed || texts.outText !== meta.outText) {
      paintStepOut(refs.outPre, m, texts.outText, q);
      meta.pending = m.pending;
      meta.failed = m.failed;
      meta.outText = texts.outText;
    }
    if (m.diff && !meta.hasDiff) {
      refs.inner.appendChild(buildDiffBlock(m.diff));
      meta.hasDiff = true;
    }
  }
  return true;
}

/** 思考块渲染模型：文本 / 字符数 / 时间 / 签名。 */
function thinkModel(item) {
  const d = item.ev.data || {};
  const text = contentToText(pick(d, ['text', 'thinking', 'reasoning', 'content', 'message'])) || '(空思考)';
  const key = 'ln' + (item.ev.lineNo ?? '');
  const ts = extractTimestamp(item.ev);
  const textFp = textSig(text);
  return {
    text, key, ts, textFp,
    sig: [key, textFp, ts == null ? '' : String(ts)].join('\u0001'),
  };
}

/** 思考块：淡紫竖线 + 2 行折叠预览 + 字符数。 */
export function buildThinkCard(item, q) {
  const m = thinkModel(item);
  const open = state.openThinks.has(m.key);
  const div = document.createElement('div');
  div.className = 'think' + (open ? ' open' : '');
  div.dataset.key = 'think:' + (item.ev.lineNo ?? '');
  div.innerHTML =
    '<div class="think-head" role="button" tabindex="0" aria-expanded="' + (open ? 'true' : 'false') + '">' +
      '<span class="think-chev">▶</span>' +
      '<span class="think-tag">思考</span>' +
      '<span class="think-chars">' + esc(m.text.length + ' 字') + '</span>' +
      '<span class="think-no">#' + esc(item.ev.lineNo ?? '') + '</span>' +
      '<span class="think-time">' + esc(m.ts != null ? fmtClock(m.ts) : '') + '</span>' +
    '</div>' +
    '<div class="think-body">' + markHtml(m.text, q) + '</div>';

  const body = div.querySelector('.think-body');
  const headEl = div.querySelector('.think-head');
  // 开合只切 .open 类；固定 3.2em 预览 + 底部渐隐由 CSS 承载，展开时做一次高度过渡。
  const toggle = () => {
    const willOpen = !div.classList.contains('open');
    animateClamp(body, willOpen, () => {
      div.classList.toggle('open', willOpen);
      headEl.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      if (willOpen) state.openThinks.add(m.key); else state.openThinks.delete(m.key);
    });
  };
  headEl.addEventListener('click', toggle);
  headEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
  });

  CARD_META.set(div, {
    kind: 'think', type: 'think', sig: m.sig, textFp: m.textFp,
    patch: (nextItem, nextQ) => patchThinkCard(div, nextItem, nextQ),
  });
  return div;
}

/** 思考块就地补丁：只替换增长的正文与字符数，展开态由 .open 独立保留。 */
function patchThinkCard(div, item, q) {
  const meta = CARD_META.get(div);
  if (!meta) return true;
  const m = thinkModel(item);
  if (m.sig === meta.sig) return false;
  meta.sig = m.sig;
  if (m.textFp !== meta.textFp) {
    const body = div.querySelector('.think-body');
    if (body) body.innerHTML = markHtml(m.text, q);
    meta.textFp = m.textFp;
  }
  const chars = div.querySelector('.think-chars');
  if (chars) chars.textContent = m.text.length + ' 字';
  const time = div.querySelector('.think-time');
  if (time) time.textContent = m.ts != null ? fmtClock(m.ts) : '';
  return true;
}

/** 文本 / 最终回复渲染模型：正文、时间、是否长文、签名。 */
function sayModel(item) {
  const d = item.ev.data || {};
  const text = contentToText(pick(d, ['text', 'content', 'message', 'output', 'delta'])) || '(空内容)';
  const ts = extractTimestamp(item.ev);
  const isFinal = !!item.final;
  const longText = text.length > 420;
  const textFp = textSig(text);
  return {
    text, ts, isFinal, longText, textFp,
    sig: [isFinal ? 'f' : 'm', textFp, ts == null ? '' : String(ts)].join('\u0001'),
  };
}

/** 确保长文回复有「展开全文 / 收起」入口；同一节点只绑一次事件。 */
function ensureSayMore(div, body) {
  let moreEl = div.querySelector('.say-more');
  if (moreEl) return moreEl;
  moreEl = document.createElement('span');
  moreEl.className = 'say-more';
  moreEl.textContent = div.classList.contains('clamp') ? '展开全文 ▾' : '收起 ▴';
  body.insertAdjacentElement('afterend', moreEl);
  const toggle = (e) => {
    if (e) e.stopPropagation();
    const willClamp = !div.classList.contains('clamp');
    animateClamp(body, !willClamp, () => {
      div.classList.toggle('clamp', willClamp);
      moreEl.textContent = willClamp ? '展开全文 ▾' : '收起 ▴';
    });
  };
  moreEl.addEventListener('click', toggle);
  const headEl = div.querySelector('.say-head');
  if (headEl && !headEl.dataset.sayToggle) {
    headEl.dataset.sayToggle = '1';
    headEl.style.cursor = 'pointer';
    headEl.addEventListener('click', toggle);
  }
  return moreEl;
}

/** 文本 / 最终回复块：与工具步骤视觉区分（蓝/绿左边条 + 干净白卡）。 */
export function buildSayCard(item, q) {
  const m = sayModel(item);
  const div = document.createElement('div');
  div.className = 'say' + (m.isFinal ? ' t-final' : '') + (m.longText ? ' clamp' : '');
  div.dataset.key = 'say:' + (item.ev.lineNo ?? '');
  div.innerHTML =
    '<div class="say-head">' +
      '<span class="say-tag">' + (m.isFinal ? '最终回复' : '消息') + '</span>' +
      '<span class="say-no">#' + esc(item.ev.lineNo ?? '') + '</span>' +
      '<span class="say-time">' + esc(m.ts != null ? fmtClock(m.ts) : '') + '</span>' +
    '</div>' +
    '<div class="say-body">' + markHtml(m.text, q) + '</div>';
  const body = div.querySelector('.say-body');
  if (m.longText) ensureSayMore(div, body);

  CARD_META.set(div, {
    kind: 'say', type: 'say', sig: m.sig, textFp: m.textFp,
    patch: (nextItem, nextQ) => patchSayCard(div, nextItem, nextQ),
  });
  return div;
}

/** 回复块就地补丁：正文增长只换文本，clamp（收起预览）状态绝不被刷新重置。 */
function patchSayCard(div, item, q) {
  const meta = CARD_META.get(div);
  if (!meta) return true;
  const m = sayModel(item);
  if (m.sig === meta.sig) return false;
  meta.sig = m.sig;
  div.classList.toggle('t-final', m.isFinal);
  const body = div.querySelector('.say-body');
  if (body && m.textFp !== meta.textFp) {
    body.innerHTML = markHtml(m.text, q);
    meta.textFp = m.textFp;
  }
  // 短文本增长为长文：补出入口但不强行收起，保留用户当前展开态。
  if (m.longText && body && !div.querySelector('.say-more')) ensureSayMore(div, body);
  return true;
}

/** 原始事件渲染模型：类型 / 摘要 / 原始 JSON 签名（签名用 ev.raw，避免每次重排都做一次大对象序列化）。 */
function rawModel(item) {
  const ev = item.ev;
  const type = extractType(ev);
  const ts = extractTimestamp(ev);
  const summary = extractSummary(ev);
  const hasRaw = ev.data != null;
  return {
    type, ts, summary, hasRaw,
    sig: [type, textSig(summary), textSig(ev.raw != null ? ev.raw : ''), hasRaw ? '1' : '0',
      ts == null ? '' : String(ts)].join('\u0001'),
  };
}

/** 原始事件的展示文本：优先美化 JSON，非 JSON 行回退 raw。 */
function rawTextOf(ev) {
  if (ev.data != null) {
    try { return JSON.stringify(ev.data, null, 2); } catch { return toText(ev.data); }
  }
  return ev.raw ?? '';
}

/** 未合并的其它事件：保留原有「摘要 + 原始 JSON」交互。 */
export function buildRawCard(item, q) {
  const m = rawModel(item);
  const ev = item.ev;
  const div = document.createElement('div');
  div.className = 'ev-card t-' + esc(m.type);
  div.dataset.key = 'raw:' + (ev.lineNo ?? '');
  div.innerHTML =
    '<div class="ev-head">' +
      '<span class="ev-no">#' + esc(ev.lineNo ?? '') + '</span>' +
      (m.hasRaw ? '<span class="chev">▶</span>' : '') +
      '<span class="type-badge">' + esc(m.type) + '</span>' +
      '<span class="ev-time">' + esc(m.ts != null ? fmtClock(m.ts) : '') + '</span>' +
    '</div>' +
    '<div class="ev-summary' + (m.summary ? '' : ' muted') + '"></div>' +
    '<pre class="raw"></pre>';
  paintRawSummary(div, m, q);
  const rawEl = div.querySelector('pre.raw');
  rawEl.innerHTML = markHtml(rawTextOf(ev), q);
  const editDiff = extractEditDiff(ev);
  if (editDiff) div.insertBefore(buildDiffBlock(editDiff), rawEl);
  const head = div.querySelector('.ev-head');
  head.addEventListener('click', () => { div.classList.toggle('raw-open'); });

  CARD_META.set(div, {
    kind: 'raw', type: m.type, sig: m.sig,
    patch: (nextItem, nextQ) => patchRawCard(div, nextItem, nextQ),
  });
  return div;
}

function paintRawSummary(div, m, q) {
  const sumEl = div.querySelector('.ev-summary');
  if (!sumEl) return;
  sumEl.className = 'ev-summary' + (m.summary ? '' : ' muted');
  sumEl.innerHTML = markHtml(m.summary || '(无内容)', q);
}

/** 原始事件就地补丁：摘要 / 时间 / JSON 只在真正变化时重写，raw-open 展开态保留。 */
function patchRawCard(div, item, q) {
  const meta = CARD_META.get(div);
  if (!meta) return true;
  const m = rawModel(item);
  if (m.sig === meta.sig) return false;
  meta.sig = m.sig;
  paintRawSummary(div, m, q);
  const time = div.querySelector('.ev-time');
  if (time) time.textContent = m.ts != null ? fmtClock(m.ts) : '';
  const rawEl = div.querySelector('pre.raw');
  if (rawEl) rawEl.innerHTML = markHtml(rawTextOf(item.ev), q);
  return true;
}

/**
 * 新增卡片入场：只给「真正新增」的事件挂 .dsh-enter（transform + opacity 走合成层），
 * 动画结束立即摘类，避免 will-change 长期占层与后续轮询重建时的重复播放。
 */
function markCardEnter(el) {
  if (!el || motionReduced()) return;
  el.classList.add('dsh-enter');
  let timer = 0;
  const drop = () => {
    el.removeEventListener('animationend', onEnd);
    clearTimeout(timer);
    el.classList.remove('dsh-enter');
  };
  const onEnd = (e) => {
    if (e.target === el && e.animationName === 'detailCardEnter') drop();
  };
  el.addEventListener('animationend', onEnd);
  // 兜底：入场动画被浏览器降级 / 打断时也能按时摘类（260ms + 余量）
  timer = setTimeout(drop, 420);
}

/** 事件条目的稳定去重键：步骤卡按 callId，思考/消息/原始按行号（缺失时退回下标）。 */
export function itemAnimKey(item, idx) {
  if (!item) return 'raw:' + idx;
  if (item.kind === 'step') return 'step:' + (item.callId || item.type + ':' + idx);
  const lineNo = item.ev && item.ev.lineNo != null ? item.ev.lineNo : idx;
  return (item.kind || 'raw') + ':' + lineNo;
}

// ---------- 时间线容器签名：只有这些条件变化才允许整体重建 ----------
// runId 变化 = 切换任务；typeFilter / evQuery / showHeartbeat 变化 = 筛选条件变化。
// 同一任务流式刷新时签名不变，走下面的 keyed 增量路径，绝不 innerHTML = ''。
const timelineModel = { runId: null, typeFilter: null, evQuery: null, showHeartbeat: null };

function resetTimelineModel() {
  timelineModel.runId = null;
  timelineModel.typeFilter = null;
  timelineModel.evQuery = null;
  timelineModel.showHeartbeat = null;
}

/** 按条目种类创建卡片（构建函数同时写入 CARD_META 的签名与补丁）。 */
function createCard(item, q) {
  if (item.kind === 'step') return buildStepCard(item, q);
  if (item.kind === 'think') return buildThinkCard(item, q);
  if (item.kind === 'say') return buildSayCard(item, q);
  return buildRawCard(item, q);
}

/** 已有节点能否原地复用：种类一致（原始事件还要求类型一致）即可，内容差异交给 patch。 */
function cardReusable(el, item) {
  const meta = CARD_META.get(el);
  if (!meta) return false;
  if (meta.kind !== item.kind) return false;
  if (meta.kind === 'raw') return meta.type === String(extractType(item.ev));
  return true;
}

export function renderTimeline() {
  const timelineEl = dom.timelineEl;
  const emptyRunEl = dom.emptyRunEl;
  const evCountEl = dom.evCountEl;
  const r = state.runs.find((x) => x.runId === state.selectedId);
  const has = !!r;
  if (emptyRunEl) emptyRunEl.classList.toggle('hidden', has || state.runs.length === 0);
  if (timelineEl) timelineEl.classList.toggle('hidden', !has);
  if (!has) {
    resetTimelineModel();
    if (timelineEl) timelineEl.innerHTML = '';
    if (evCountEl) evCountEl.textContent = '';
    return;
  }
  if (!timelineEl) return;

  if (state.eventsError) {
    resetTimelineModel();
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
    resetTimelineModel();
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

  const asEl = $('autoScroll');
  const autoScrollOn = !!(asEl && asEl.checked);

  // —— 整体重建：切换任务 / 筛选条件 / 搜索词 / 心跳开关，或容器被外部清空 ——
  const modelChanged = timelineModel.runId !== r.runId
    || timelineModel.typeFilter !== state.typeFilter
    || timelineModel.evQuery !== q
    || timelineModel.showHeartbeat !== !!state.showHeartbeat;
  const runChanged = timelineModel.runId !== r.runId;
  const domCleared = timelineEl.childElementCount === 0;

  if (modelChanged || domCleared) {
    const frag = document.createDocumentFragment();
    shown.forEach((item) => {
      const el = createCard(item, q);
      if (!el) return;
      el.dataset.key = keyByItem.get(item) || itemAnimKey(item, 0);
      frag.appendChild(el);
    });
    timelineEl.innerHTML = '';
    timelineEl.appendChild(frag);
    timelineModel.runId = r.runId;
    timelineModel.typeFilter = state.typeFilter;
    timelineModel.evQuery = q;
    timelineModel.showHeartbeat = !!state.showHeartbeat;
    // 任务切换（含首屏）才回到底部；筛选 / 搜索变化保留用户当前位置。
    if (runChanged && autoScrollOn) timelineEl.scrollTop = timelineEl.scrollHeight;
    return;
  }

  // —— Keyed 增量：按稳定 dataset.key 复用节点，未变化的卡片（含正在播放入场动画的）绝不销毁 ——
  const existing = new Map();
  for (const child of Array.from(timelineEl.children)) {
    const k = child.dataset ? child.dataset.key : '';
    if (k) existing.set(k, child);
    else child.remove(); // 空态占位等非卡片节点
  }

  let grew = false;
  const nodes = [];
  shown.forEach((item) => {
    const k = keyByItem.get(item);
    let el = k ? existing.get(k) : null;
    if (el && cardReusable(el, item)) {
      existing.delete(k);
      const meta = CARD_META.get(el);
      if (meta && typeof meta.patch === 'function' && meta.patch(item, q)) grew = true;
    } else {
      if (el) { el.remove(); existing.delete(k); }
      el = createCard(item, q);
      if (!el) return;
      if (k) el.dataset.key = k;
      // 只有真正新到达的 key 才播入场；已有卡片即使内容变化也不重播。
      if (k && freshEventKeys.has(k)) markCardEnter(el);
      grew = true;
    }
    nodes.push(el);
  });
  for (const el of existing.values()) el.remove();

  // 保序：追加场景零移动；只有筛选后重新命中时才插入到对应位置。
  let cursor = timelineEl.firstElementChild;
  for (const el of nodes) {
    if (el === cursor) { cursor = cursor.nextElementSibling; continue; }
    timelineEl.insertBefore(el, cursor);
  }

  // 只有「新事件 / 内容增长」且开启自动滚动时才回到底部，其余刷新绝不重置滚动位置。
  if (grew && autoScrollOn) timelineEl.scrollTop = timelineEl.scrollHeight;
}
