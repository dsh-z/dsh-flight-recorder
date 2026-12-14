/**
 * render/sidebar.js —— 左侧渲染层：项目胶囊栏 / 任务卡 / 任务列表 / 计时与计数
 * 切片 P1-2B：从 public/app.js 1630–1936 行搬迁（renderProjectBar、runCardHtml、renderRuns、
 * tickTimers、bumpNumber、renderStats），保留原注释与逻辑。
 * 依赖方向：core/state.js、core/utils.js、data/events.js、data/projects.js。
 *
 * 解耦：原 renderRuns 点击卡片直接调用 store 的 selectRun()。为守住「render 不得向上依赖
 * data/store.js 或 render/views.js」的单向契约，这里改为可注入的 onSelectRun 回调
 * （setOnSelectRun），由装配层（data/store.js）在加载时注入；未注入时点击不报错。
 */
import { state, dom, $, STATUS_LABEL, isErrorStatus, errorReasonOf, reasonToneClass, emitHook } from '../core/state.js';
import { esc, liveDuration, fmtTokens, isStalled, pctValue, hasUsage, liveTokenRate, fmtTokenRate } from '../core/utils.js';
import { matchRunQuery, modelShortName, runStatusClass } from '../data/events.js';
import { getProjectScopedRuns, projectNameOf, projectColor, projectAggregates, projectPillHtml, PROJ_PIN_SVG } from '../data/projects.js';

// ---------- 点击选任务的注入点（避免 render → store 的反向依赖） ----------
let _onSelectRun = null;
export function setOnSelectRun(fn) {
  _onSelectRun = typeof fn === 'function' ? fn : null;
}

// ---------- 渲染：项目胶囊栏 ----------
/** 项目胶囊栏：全部 (N) + 各项目；宿主当前工作区命中的项目加 ★ 并紧跟「全部」。
 *  项目数 > 4 时默认只显示前 3 个 + 「+N 更多」，点击原地展开/收起（不跳页）。
 *  当前对话绑定的看板即使 0 任务也占一枚胶囊，并优先留在默认可见区。 */
const PROJ_COLLAPSED_COUNT = 3;
export function renderProjectBar() {
  const projectBarEl = dom.projectBarEl;
  if (!projectBarEl) return;
  const aggs = projectAggregates();
  const bound = state.boundProject;
  // 刚绑定 / 新建的看板可能还没有任何任务 → 构造 0 任务占位条目，保证绑定态可见
  if (bound && !aggs.some((a) => a.name === bound)) {
    aggs.push({ name: bound, total: 0, running: 0, last: 0, isBoundZero: true });
  }
  // 持久化筛选项对应的项目已不存在（历史被清理）→ 回退「全部」
  if (state.projectFilter !== 'all' && !aggs.some((a) => a.name === state.projectFilter)) {
    state.projectFilter = 'all';
  }
  const ordered = aggs.slice();
  if (state.hostProject) {
    const i = ordered.findIndex((a) => a.name === state.hostProject);
    if (i > 0) ordered.unshift(ordered.splice(i, 1)[0]);
  }
  // 当前对话绑定项默认留在可见区，绝不被折进「+N 更多」
  if (bound) {
    const bi = ordered.findIndex((a) => a.name === bound);
    if (bi >= PROJ_COLLAPSED_COUNT) ordered.unshift(ordered.splice(bi, 1)[0]);
  }
  // 已选项目不在前 3 时提前到可见区，避免被折进「更多」里看不见
  if (state.projectFilter !== 'all') {
    const fi = ordered.findIndex((a) => a.name === state.projectFilter);
    if (fi >= PROJ_COLLAPSED_COUNT) ordered.unshift(ordered.splice(fi, 1)[0]);
  }
  const collapsible = ordered.length > 4;
  const visible = (collapsible && !state.projExpanded) ? ordered.slice(0, PROJ_COLLAPSED_COUNT) : ordered;
  let html = projectPillHtml('all', '全部', state.runs.length, state.runs.filter((r) => r.status === 'running').length, false);
  for (const a of visible) html += projectPillHtml(a.name, a.name, a.total, a.running, a.name === state.hostProject);
  if (collapsible) {
    html += '<button class="proj-pill proj-more" type="button" data-more="1">' +
      (state.projExpanded ? '收起' : '+' + (ordered.length - PROJ_COLLAPSED_COUNT) + ' 更多') +
      '</button>';
  }
  // 「绑定 / 换绑对话」动作胶囊（排在「+N 更多」之后）：
  // 宿主注入了会话 ID、或存在任何近期任务会话 / 已保存绑定时都显示，
  // 保证 Antigravity 全局右侧边栏与独立浏览器 4399 下用户随时能找到入口。
  const hasAnyConv = !!state.conversationId ||
    (state.runs || []).some((r) => r && r.conversationId) ||
    Object.keys(state.conversationBindings || {}).length > 0;
  if (hasAnyConv) {
    const isHostConv = !!state.conversationId;
    const tip = isHostConv
      ? (bound
          ? '当前对话已绑定到「' + bound + '」，点击换绑或解绑'
          : '将当前对话派发的任务自动归类到指定看板')
      : '从最近任务选择对话或输入会话 ID 进行看板绑定';
    const pillCls = isHostConv && bound ? 'is-bound-conv' : 'is-unbound';
    const pillTxt = isHostConv && bound ? '换绑' : '+ 绑定对话';
    html += '<button type="button" class="proj-pill proj-bind-btn ' + pillCls + '"' +
        ' data-bind-conv="1" title="' + esc(tip) + '" aria-label="' + esc(tip) + '">' +
      '<span class="pb-ico" aria-hidden="true">' + PROJ_PIN_SVG + '</span>' +
      '<span class="pb-txt">' + pillTxt + '</span>' +
    '</button>';
  }
  projectBarEl.innerHTML = html;
  emitHook('afterRenderProjectBar');
}

// ---------- 渲染：左侧列表 ----------
/** 速率徽标悬浮说明：输出速率 + 输出量（有总吞吐时追加），无有效速率返回 ''。 */
function formatRateTooltip(u, rate) {
  const outTxt = fmtTokenRate(rate && rate.outputRate);
  const totTxt = fmtTokenRate(rate && rate.totalRate);
  if (!outTxt) return '';
  return '输出速率 ' + outTxt + '（输出 ' + fmtTokens(u.outputTokens) + '）' + (totTxt ? ' · 总吞吐 ' + totTxt : '');
}

/**
 * 单条任务卡（紧凑 3 行）。
 * showProj=true（选中「全部」且平铺模式）时，第 2 行模型名前加迷你彩色项目角标。
 */
export function runCardHtml(r, showProj) {
  const sel = r.runId === state.selectedId ? ' selected' : '';
  const effort = r.reasoningEffort || 'off';
  const stalled = isStalled(r);
  const title = (r.title && String(r.title).trim()) || (r.model || r.provider || '(未知模型)');
  const reason = errorReasonOf(r);
  const u = r.usageSummary;
  const hasU = hasUsage(u);
  const cachePct = hasU ? pctValue(u.cacheHitRate) : null;
  const shortModel = modelShortName(r.model);
  const statusBar = runStatusClass(r);
  const projName = projectNameOf(r);
  // 熔断键：仅非空时挂到卡片 title（不占 3 行主干），与卡住提示共存
  const taskKey = r.taskKey == null ? '' : String(r.taskKey).trim();
  const projBadge = showProj
    ? '<span class="run-proj" title="项目：' + esc(projName) + '" style="color:' + projectColor(projName) + '">' +
        '<i class="proj-dot" style="background:currentColor"></i>' + esc(projName) + '</span>'
    : '';
  // 第 3 行：迷你 Token / 缓存微条 + 速率徽标 + 右对齐事件数
  let miniToks = '<span class="mini-tok" style="opacity:.7">无用量</span>';
  let miniRate = '';
  if (hasU) {
    miniToks = '<span class="mini-tok"><b>' + esc(fmtTokens(u.totalTokens)) + '</b> tok</span>';
    if (cachePct != null) {
      miniToks += '<span class="mini-cache" title="缓存命中率 ' + esc(Math.round(cachePct) + '%') + '"><i style="width:' +
        Math.max(0, Math.min(100, cachePct)).toFixed(1) + '%"></i></span>' +
        '<span class="mini-tok">' + esc(Math.round(cachePct) + '%') + '</span>';
    }
    // 速率徽标：有有效速率才显示；运行中刚起步（耗时 < 500ms）先占位，等 tickTimers 点亮。
    const rate = liveTokenRate(r);
    const rateTxt = fmtTokenRate(rate.outputRate);
    if (rateTxt) {
      miniRate = '<span class="mini-rate' + (r.status === 'running' ? ' is-live' : '') +
        '" data-rate="' + esc(r.runId) + '" title="' + esc(formatRateTooltip(u, rate)) + '">' + esc(rateTxt) + '</span>';
    } else if (r.status === 'running' && u.outputTokens > 0) {
      miniRate = '<span class="mini-rate is-live" data-rate="' + esc(r.runId) + '" hidden></span>';
    }
  }
  // 卡片容器 title：疑似卡住 + 熔断键（换行拼接，悬浮即可看到完整信息）
  const cardTips = [];
  if (stalled) cardTips.push('疑似卡住（>60s 无新事件）');
  if (taskKey) cardTips.push('熔断键：' + taskKey);
  const miniRow =
    '<div class="run-mini">' + miniToks + miniRate +
      '<span class="mini-ev">' + esc((r.eventCount ?? '—') + ' 事件') + '</span>' +
    '</div>';
  return '<div class="run ' + esc(statusBar) + sel + (stalled ? ' stalled' : '') + '" data-id="' + esc(r.runId) + '"' +
      (cardTips.length ? ' title="' + esc(cardTips.join('\n')) + '"' : '') + '>' +
    // 第 1 行：标题 + 右侧迷你状态徽标（标题悬浮同样附带熔断键，避免被内层 title 挡住）
    '<div class="run-top">' +
      '<div class="run-title" title="' + esc(title + ' · ' + r.runId + (taskKey ? '\n熔断键：' + taskKey : '')) + '">' + esc(title) + '</div>' +
      '<span class="badge status-' + esc(r.status) + '">' + esc(STATUS_LABEL[r.status] || r.status) + '</span>' +
    '</div>' +
    // 第 2 行：项目角标（可选）+ 模型短名 + 思考强度 + 右对齐耗时
    '<div class="run-row2">' +
      projBadge +
      '<span class="run-model" title="' + esc(r.model || '') + '">' + esc(shortModel || r.provider || '—') + '</span>' +
      (effort && effort !== 'off' ? '<span class="badge effort">' + esc(effort) + '</span>' : '') +
      (r.escalated ? '<span class="badge escalated" title="二线升级">二线</span>' : '') +
      (r.maxTokens ? '<span class="badge max-tokens" title="输出触及 max-tokens 上限">截断</span>' : '') +
      '<span class="run-dur" data-dur="' + esc(r.runId) + '">' + esc(liveDuration(r)) + '</span>' +
    '</div>' +
    // 第 3 行：Token / 缓存微条 + 事件数
    miniRow +
    (stalled ? '<div class="run-err is-timeout" style="background:none;color:var(--dsh-amber-ink)">⚠ 疑似卡住（&gt;60s 无新事件）</div>' : '') +
    (reason ? '<div class="run-err' + reasonToneClass(r) + '" title="' + esc(reason) + '">✖ ' + esc(reason) + '</div>' : '') +
  '</div>';
}

export function renderRuns() {
  const runListEl = dom.runListEl;
  const emptyAllEl = dom.emptyAllEl;
  renderProjectBar();
  const runs = getProjectScopedRuns();
  const q = state.runQuery;
  // 搜索额外纳入熔断键（不区分大小写）：matchRunQuery 的字段集不含 taskKey，
  // 在 render 层补一条判定，避免为此改动 data/events.js 的通用匹配契约。
  const ql = q ? String(q).toLowerCase() : '';
  const taskKeyHit = (r) => ql !== '' && r.taskKey != null && String(r.taskKey).toLowerCase().includes(ql);
  const filtered = runs.filter((r) => {
    if (state.onlyFailed && !isErrorStatus(r.status) && r.status !== 'interrupted') return false;
    if (!matchRunQuery(r, q) && !taskKeyHit(r)) return false;
    if (state.statusFilter === 'running') return r.status === 'running';
    if (state.statusFilter === 'error') return isErrorStatus(r.status);
    return true;
  });

  const sortKey = (r) => {
    const st = typeof r.startTime === 'number' ? r.startTime : new Date(r.startTime || 0).getTime();
    return isNaN(st) ? 0 : st;
  };
  filtered.sort((a, b) => sortKey(b) - sortKey(a));

  if (emptyAllEl) emptyAllEl.classList.toggle('hidden', state.runs.length > 0);

  // —— 新增任务去重：首屏只播种（历史卡片绝不重播），之后仅「本次新增」的 runId 播一次滑入 ——
  if (!state.runsSeeded && state.runs.length > 0) {
    state.runs.forEach((r) => state.seenRunIds.add(r.runId));
    state.runsSeeded = true;
  }
  const freshIds = new Set();
  state.runs.forEach((r) => {
    if (state.seenRunIds.has(r.runId)) return;
    state.seenRunIds.add(r.runId);
    freshIds.add(r.runId);
  });

  if (!runListEl) return;
  if (!filtered.length) {
    const why = q ? '没有匹配「' + esc(q) + '」的任务'
      : (state.projectFilter !== 'all'
        ? '项目「' + esc(state.projectFilter) + '」下暂无' + (state.onlyFailed ? '异常 / 失败' : '') + '任务'
        : (state.onlyFailed ? '当前没有异常 / 失败的任务' : '当前筛选下没有任务'));
    runListEl.innerHTML = '<div class="empty" style="font-size:12px;padding:24px">' + why + '</div>';
    return;
  }

  // 平铺模式：「全部」项目下才显示项目角标（单项目 / 分组模式自动隐藏减少冗余）
  const showProj = state.projectFilter === 'all' && !state.groupByProject;

  if (state.groupByProject) {
    const groups = new Map();
    for (const r of filtered) {
      const name = projectNameOf(r);
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(r);
    }
    const order = [...groups.keys()].sort((a, b) => {
      if (state.hostProject && a === state.hostProject) return -1;
      if (state.hostProject && b === state.hostProject) return 1;
      return groups.get(b).length - groups.get(a).length || a.localeCompare(b);
    });
    runListEl.innerHTML = order.map((name) => {
      const list = groups.get(name);
      const running = list.filter((r) => r.status === 'running').length;
      const collapsed = state.collapsedProjects.has(name);
      return '<div class="proj-group-head' + (collapsed ? ' collapsed' : '') + '" data-p="' + esc(name) + '"' +
          ' title="' + esc((collapsed ? '展开' : '折叠') + '项目「' + name + '」') + '">' +
        '<span class="pg-chev">' + (collapsed ? '▸' : '▾') + '</span>' +
        '<i class="proj-dot' + (running > 0 ? ' is-running' : '') + '" style="background:' + projectColor(name) + '"></i>' +
        '<span class="pg-name">' + esc(name) + '</span>' +
        '<span class="pg-count">' + esc(running + ' / ' + list.length) + '</span>' +
      '</div>' +
      (collapsed ? '' : list.map((r) => runCardHtml(r, showProj)).join(''));
    }).join('');
  } else {
    runListEl.innerHTML = filtered.map((r) => runCardHtml(r, showProj)).join('');
  }

  runListEl.querySelectorAll('.run').forEach((el) => {
    el.addEventListener('click', () => { if (_onSelectRun) _onSelectRun(el.dataset.id); });
  });
  // 分组头折叠 / 展开（状态存 state.collapsedProjects）
  runListEl.querySelectorAll('.proj-group-head').forEach((el) => {
    el.addEventListener('click', () => {
      const name = el.dataset.p;
      if (state.collapsedProjects.has(name)) state.collapsedProjects.delete(name);
      else state.collapsedProjects.add(name);
      renderRuns();
    });
  });

  // 仅给本次新增的任务卡挂一次滑入高亮（最多前 5 条，避免批量导入刷屏）
  if (freshIds.size) {
    let n = 0;
    runListEl.querySelectorAll('.run').forEach((el) => {
      if (n >= 5 || !freshIds.has(el.dataset.id)) return;
      el.classList.add('dsh-enter');
      n++;
    });
  }

  emitHook('afterRenderRuns');
}

export function tickTimers() {
  const runListEl = dom.runListEl;
  if (runListEl) {
    runListEl.querySelectorAll('[data-dur]').forEach((el) => {
      const r = state.runs.find((x) => x.runId === el.dataset.dur);
      if (r) el.textContent = liveDuration(r);
    });
  }
  // 详情瘦身头部的耗时同步刷新（避免与秒级计时脱节）
  const strong = document.querySelectorAll('[data-dur-strong]');
  strong.forEach((el) => {
    const r = state.runs.find((x) => x.runId === el.dataset.durStrong);
    if (r) el.textContent = liveDuration(r);
  });
  // 卡片速率徽标：只对运行中任务重算，空速率隐藏（不写死 0 tok/s）
  document.querySelectorAll('[data-rate]').forEach((el) => {
    const r = state.runs.find((x) => x.runId === el.getAttribute('data-rate'));
    if (!r || r.status !== 'running' || !hasUsage(r.usageSummary)) return;
    const u = r.usageSummary;
    const rate = liveTokenRate(r);
    const txt = fmtTokenRate(rate.outputRate);
    if (txt) {
      if (el.hidden) el.hidden = false;
      if (el.textContent !== txt) el.textContent = txt;
      el.title = formatRateTooltip(u, rate);
    } else if (!el.hidden) {
      el.hidden = true;
    }
  });
  // 详情指标条速率：source 同上（data-rate-strong）
  document.querySelectorAll('[data-rate-strong]').forEach((el) => {
    const r = state.runs.find((x) => x.runId === el.getAttribute('data-rate-strong'));
    if (!r || r.status !== 'running' || !hasUsage(r.usageSummary)) return;
    const u = r.usageSummary;
    const rate = liveTokenRate(r);
    const outTxt = fmtTokenRate(rate.outputRate);
    if (outTxt) {
      if (el.hidden) el.hidden = false;
      if (el.textContent !== outTxt) el.textContent = outTxt;
      el.title = formatRateTooltip(u, rate);
    } else if (!el.hidden) {
      el.hidden = true;
    }
  });
}

/** 计数微弹跳：移除 → 强制重排 → 重新挂类，animationend 后卸下，避免下一次轮询叠加。 */
export function bumpNumber(el) {
  if (!el) return;
  el.classList.remove('dsh-bump');
  void el.offsetWidth;
  el.classList.add('dsh-bump');
  const done = () => {
    el.classList.remove('dsh-bump');
    el.removeEventListener('animationend', done);
  };
  el.addEventListener('animationend', done);
  clearTimeout(el._dshBumpTimer);
  el._dshBumpTimer = setTimeout(done, 600);
}

export function renderStats() {
  const runs = state.runs;
  const counts = {
    running: runs.filter((r) => r.status === 'running').length,
    done: runs.filter((r) => r.status === 'done').length,
    error: runs.filter((r) => isErrorStatus(r.status)).length,
  };
  const prev = state.prevStats;
  const paint = (id, key) => {
    const el = $(id);
    if (!el) return;
    el.textContent = counts[key];
    // 仅「前值非空 + 数字确实变化」时弹跳一次；首屏播种与数字持平时保持静止
    if (prev && prev[key] !== counts[key]) bumpNumber(el);
  };
  paint('cntRunning', 'running');
  paint('cntDone', 'done');
  paint('cntError', 'error');
  state.prevStats = counts;
}
