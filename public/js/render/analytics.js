/**
 * render/analytics.js —— 右侧分析视图：并发时间轴（泳道）与模型性能统计
 * 切片 P1-2B：从 public/app.js 611–1027 行搬迁（不含 applyModelFilter 的外部视图跳转部分，
 * 该方法归属 render/views.js）。
 * 依赖方向：core/state.js、core/utils.js、core/notify.js、data/events.js、data/projects.js。
 *
 * 解耦：原代码里泳道点击调用 gotoRun()、模型行点击调用 applyModelFilter()，二者都跨到
 * store / views 层。这里改为 setAnalyticsHandlers 注入 onSelectRun / onFilterByModel，
 * 本模块绝不导入 views.js 或 store.js。
 */
import { state, dom, STATUS_LABEL, isErrorStatus, errorReasonOf, reasonToneClass } from '../core/state.js';
import { esc, fmtDuration, fmtClock, fmtTokens, toMs, pctValue, hasUsage } from '../core/utils.js';
import { runDurationMs } from '../core/notify.js';
import { modelShortName } from '../data/events.js';
import { getProjectScopedRuns } from '../data/projects.js';

// ---------- 泳道点击跳任务 / 模型行点击过滤的注入点 ----------
let _handlers = { onSelectRun: null, onFilterByModel: null };
export function setAnalyticsHandlers(h) {
  _handlers = { ..._handlers, ...(h || {}) };
}

// ---------- 范围提示（泳道 / 统计共用，仅本模块内部复用） ----------
const scopeName = () => (state.projectFilter === 'all' ? '全部项目' : state.projectFilter);
const scopeHintHtml = () => '<span class="scope-hint">范围：' + esc(scopeName()) + '</span>';

// ---------- 并发时间轴（泳道） ----------
const SWIM_MAX = 15;

/** 最近 15 次任务，附带 [start, end] 毫秒区间；running 的 end 跟随当前时间。 */
export function swimRows() {
  const now = Date.now();
  const rows = getProjectScopedRuns()
    .map((r) => ({ r, start: toMs(r.startTime) }))
    .filter((x) => x.start !== null)
    .sort((a, b) => b.start - a.start)
    .slice(0, SWIM_MAX)
    .map(({ r, start }) => {
      const live = r.status === 'running';
      const endRaw = toMs(r.endTime);
      const dur = Number(r.durationMs);
      let end = live
        ? Math.max(now, start)
        : (endRaw != null ? Math.max(endRaw, start) : start + (Number.isFinite(dur) && dur > 0 ? dur : 0));
      return { r, start, end, live };
    });
  // 按耗时排序只影响展示顺序，取样始终是最近 15 次任务。
  if (state.swimSort === 'dur') {
    rows.sort((a, b) => (b.end - b.start) - (a.end - a.start) || b.start - a.start);
  }
  return rows;
}

/** 扫描线算法：rows 在 [start, end] 区间内的最大重叠并发数。 */
export function maxConcurrencyOf(rows) {
  const ev = [];
  for (const x of rows) {
    ev.push([x.start, 1]);
    ev.push([Math.max(x.end, x.start), -1]);
  }
  ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let cur = 0;
  let max = 0;
  for (const e of ev) {
    cur += e[1];
    if (cur > max) max = cur;
  }
  return max;
}

export function renderSwimlane() {
  const swimlaneEl = dom.swimlaneEl;
  const emptyAllEl = dom.emptyAllEl;
  if (!swimlaneEl) return;
  if (emptyAllEl) emptyAllEl.classList.add('hidden');
  const rows = swimRows();
  if (!rows.length) {
    swimlaneEl.innerHTML = '<div class="empty" style="font-size:12px">' + scopeHintHtml() +
      '暂无可用于并发时间轴的任务（缺少 startTime）</div>';
    return;
  }
  const minStart = Math.min(...rows.map((x) => x.start));
  const maxEnd = Math.max(...rows.map((x) => x.end), minStart + 1000);
  const span = Math.max(maxEnd - minStart, 1000);
  const pct = (t) => Math.max(0, Math.min(100, ((t - minStart) / span) * 100));

  const maxConcurrency = maxConcurrencyOf(rows);
  const durSum = rows.reduce((n, x) => n + Math.max(0, x.end - x.start), 0);
  const avgDur = durSum / rows.length;
  const maxDur = rows.reduce((n, x) => Math.max(n, Math.max(0, x.end - x.start)), 0);
  // 轨道平均占用率：总耗时 / 时间跨度，>1 说明有并行重叠。
  const occupancy = span > 0 ? durSum / span : 0;
  const liveAny = rows.some((x) => x.live);
  const nowLine = liveAny
    ? '<i class="sw-now-line" style="left:' + pct(Date.now()).toFixed(3) + '%"></i>'
    : '';

  const ticks = [0, 25, 50, 75, 100].map((p) =>
    '<span style="left:' + p + '%">' + esc(fmtClock(minStart + (span * p) / 100)) + '</span>').join('');

  const body = rows.map(({ r, start, end, live }, i) => {
    const left = pct(start);
    const width = Math.max(pct(end) - left, 0.4);
    const title = (r.title && String(r.title).trim()) || (r.model || r.provider || '(未知模型)');
    const modelName = r.model || r.provider || '—';
    const modelShort = msSplitModel(modelName).short || modelShortName(modelName) || modelName;
    const status = STATUS_LABEL[r.status] || r.status || '—';
    const elapsed = Math.max(0, end - start);
    const dur = live ? fmtDuration(Math.max(0, Date.now() - start)) + ' ▲' : fmtDuration(elapsed);
    const range = fmtClock(start) + ' → ' + (live ? '进行中' : fmtClock(end));
    const reason = errorReasonOf(r);
    const tip = title + '  ' + range + '  ' + dur + '  ' + status + (reason ? '  ✖ ' + reason : '');
    // 与另外的任务 [start, end] 有交叠 → 显示迷你并发标志
    const overlap = rows.reduce((n, y, j) =>
      (j !== i && y.start < end && start < y.end) ? n + 1 : n, 0);
    const durCls = width >= 14 ? 'in' : (left + width > 80 ? 'out-l' : 'out-r');
    // running 条右侧呼吸光点：只做装饰，不参与命中区域
    const dot = live ? '<i class="sw-bar-dot" aria-hidden="true"></i>' : '';
    return '<div class="sw-row' + (r.runId === state.selectedId ? ' selected' : '') +
        '" style="--sw-i:' + i + '" data-id="' + esc(r.runId) + '">' +
      '<div class="sw-label">' +
        '<div class="sw-l1">' +
          '<span class="sw-sdot s-' + esc(r.status) + '"></span>' +
          '<span class="sw-title" title="' + esc(title) + '">' + esc(title) + '</span>' +
          (overlap ? '<span class="sw-badge" title="与 ' + overlap + ' 个任务时间重叠">⚡</span>' : '') +
          (reason ? '<span class="sw-x' + reasonToneClass(r) + '" title="' + esc(reason) + '">✖</span>' : '') +
        '</div>' +
        '<div class="sw-l2">' +
          '<span class="sw-model" title="' + esc(modelName) + '">' + esc(modelShort) + '</span>' +
          '<span class="sw-range" title="' + esc(range + ' · ' + status) + '">' + esc(range) + '</span>' +
        '</div>' +
      '</div>' +
      '<div class="sw-track">' + nowLine +
        '<div class="sw-bar s-' + esc(r.status) + '" style="left:' + left.toFixed(3) + '%;width:' + width.toFixed(3) + '%" ' +
          'title="' + esc(tip) + '">' + dot +
          '<span class="sw-bar-dur ' + durCls + '">' + esc(dur) + '</span>' +
        '</div>' +
      '</div>' +
    '</div>';
  }).join('');

  const legend = '<span class="sw-legend">' +
    '<span class="sw-lg sw-lg--run"><i></i>运行中</span>' +
    '<span class="sw-lg sw-lg--done"><i></i>完成</span>' +
    '<span class="sw-lg sw-lg--int"><i></i>中断</span>' +
    '<span class="sw-lg sw-lg--err"><i></i>异常</span>' +
  '</span>';

  const kpi = '<div class="sw-summary-grid">' +
    '<div class="sw-kpi sw-kpi--blue" style="--sw-i:0"><div class="sw-kpi-label"><i></i>展示任务</div>' +
      '<div class="sw-kpi-value">' + rows.length + '<span>个</span></div>' +
      '<div class="sw-kpi-sub">最近 ' + rows.length + ' 次运行</div></div>' +
    '<div class="sw-kpi sw-kpi--green" style="--sw-i:1"><div class="sw-kpi-label"><i></i>时间跨度</div>' +
      '<div class="sw-kpi-value">' + esc(fmtDuration(span)) + '</div>' +
      '<div class="sw-kpi-sub">' + esc(fmtClock(minStart) + ' → ' + fmtClock(maxEnd)) + '</div></div>' +
    '<div class="sw-kpi sw-kpi--amber" style="--sw-i:2"><div class="sw-kpi-label"><i></i>峰值并发</div>' +
      '<div class="sw-kpi-value">' + (maxConcurrency > 1 ? '⚡ ' + maxConcurrency + '<span>路并发</span>' : maxConcurrency + '<span>路</span>') + '</div>' +
      '<div class="sw-kpi-sub">平均 ' + (Math.round(occupancy * 10) / 10) + ' 路在跑</div></div>' +
    '<div class="sw-kpi sw-kpi--purple" style="--sw-i:3"><div class="sw-kpi-label"><i></i>平均耗时</div>' +
      '<div class="sw-kpi-value">' + esc(fmtDuration(avgDur)) + '</div>' +
      '<div class="sw-kpi-sub">最长 ' + esc(fmtDuration(maxDur)) + '</div></div>' +
  '</div>';

  swimlaneEl.innerHTML = '<div class="sw-inner">' +
    '<div class="sw-head">' +
      '<b>并发时间轴</b>' +
      '<span class="sw-head-hint">' + scopeHintHtml() +
        '最近 ' + rows.length + ' 次任务 · 点击时间条跳到该任务详情</span>' +
      legend +
      '<button type="button" id="swimSortBtn" title="切换排序：按时间 / 按耗时">' +
        (state.swimSort === 'dur' ? '按耗时 ↓' : '按时间 ↓') + '</button>' +
    '</div>' +
    kpi +
    '<div class="sw-card">' +
      '<div class="sw-axis">' +
        '<div class="sw-axis-l">任务 / 耗时</div>' +
        '<div class="sw-ticks">' + ticks + '</div>' +
      '</div>' + body +
    '</div>' +
  '</div>';

  const sortBtn = swimlaneEl.querySelector('#swimSortBtn');
  if (sortBtn) {
    sortBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      state.swimSort = state.swimSort === 'dur' ? 'time' : 'dur';
      renderSwimlane();
    });
  }
  swimlaneEl.querySelectorAll('.sw-row').forEach((el) => {
    el.addEventListener('click', () => { if (_handlers.onSelectRun) _handlers.onSelectRun(el.dataset.id); });
  });
}

// ---------- 模型性能统计 ----------
/** 按 model 聚合：运行次数 / 成功 / 异常 / 平均耗时 / 总 Token / 平均缓存命中率。 */
export function modelAggregates() {
  const map = new Map();
  for (const r of getProjectScopedRuns()) {
    if (!r) continue;
    const name = (typeof r.model === 'string' && r.model.trim()) || r.provider || '(未知模型)';
    let a = map.get(name);
    if (!a) {
      a = { model: name, runs: 0, ok: 0, err: 0, durSum: 0, durN: 0, tokens: 0, cacheSum: 0, cacheN: 0 };
      map.set(name, a);
    }
    a.runs++;
    if (r.status === 'done') a.ok++;
    else if (isErrorStatus(r.status)) a.err++;
    if (r.status !== 'running') {
      const ms = runDurationMs(r);
      if (ms != null) { a.durSum += ms; a.durN++; }
    }
    const u = r.usageSummary;
    if (hasUsage(u)) {
      a.tokens += Number(u.totalTokens) || 0;
      const rate = pctValue(u.cacheHitRate);
      // 只用有真实用量的运行参与平均，0 Token 的失败任务不计入命中率均值。
      if (rate != null) { a.cacheSum += rate / 100; a.cacheN++; }
    }
  }
  return [...map.values()].sort((x, y) => y.runs - x.runs || x.model.localeCompare(y.model));
}

// Token 分布彩条 / 图例循环调色板（全部复用已有 --dsh- 语义色）
const MS_PALETTE = [
  'var(--dsh-blue)', 'var(--dsh-purple)', 'var(--dsh-cyan)',
  'var(--dsh-green)', 'var(--dsh-amber)', 'var(--dsh-rose)',
];

/** 模型名含 `/`（如 workbuddy/deepseek-v4.1-flash）→ { prov:'workbuddy', short:'deepseek-v4.1-flash' }；不含则 prov 为空。 */
function msSplitModel(name) {
  const s = String(name == null ? '' : name);
  const i = s.lastIndexOf('/');
  if (i > 0 && i < s.length - 1) return { prov: s.slice(0, i), short: s.slice(i + 1) };
  return { prov: '', short: s };
}

/** 排序取值：无有效数据的指标返回 -1（不论升降序都沉底）。 */
function msSortValue(x, key) {
  if (key === 'rate') return x.runs ? x.ok / x.runs : 0;
  if (key === 'err') return x.err;
  if (key === 'dur') return x.durN ? x.durSum / x.durN : -1;
  if (key === 'tokens') return x.tokens;
  if (key === 'cache') return x.cacheN ? x.cacheSum / x.cacheN : -1;
  return x.runs;
}

/** Token 占比文案：≥10% 取整，以下保留 1 位小数。 */
function msPctText(tokens, total) {
  const p = total ? (tokens / total) * 100 : 0;
  return (p >= 10 || p <= 0 ? Math.round(p) : p.toFixed(1)) + '%';
}

/** 满宽堆叠比例条：绿段 = 成功率、红段 = 异常率，余下为进度槽灰（中断/进行中），1 次运行也能铺满。 */
function msRatioBar(x) {
  const okPct = x.runs ? (x.ok / x.runs) * 100 : 0;
  const errPct = x.runs ? (x.err / x.runs) * 100 : 0;
  return '<span class="ms-ratio-bar" title="成功 ' + x.ok + ' 次 · 异常 ' + x.err +
    ' 次 · 其他 ' + (x.runs - x.ok - x.err) + ' 次">' +
    '<i class="b-ok" style="width:' + okPct.toFixed(2) + '%"></i>' +
    '<i class="b-err" style="width:' + errPct.toFixed(2) + '%"></i>' +
    '</span>';
}

/** 迷你缓存命中条（38px）；无有效缓存记录不渲染。 */
function msCacheBar(x) {
  if (!x.cacheN) return '';
  const val = Math.round((x.cacheSum / x.cacheN) * 100);
  const color = val >= 70 ? 'var(--dsh-green)' : 'var(--dsh-cyan)';
  return '<span class="ms-cache-bar"><i style="width:' + val + '%;background:' + color + '"></i></span>';
}

export function renderModelStats() {
  const modelStatsEl = dom.modelStatsEl;
  if (!modelStatsEl) return;
  const rows = modelAggregates();
  if (!rows.length) {
    modelStatsEl.innerHTML = '<div class="empty" style="font-size:12px">' + scopeHintHtml() + '暂无可统计的任务</div>';
    return;
  }

  const totalRuns = rows.reduce((n, x) => n + x.runs, 0);
  const totalOk = rows.reduce((n, x) => n + x.ok, 0);
  const totalErr = rows.reduce((n, x) => n + x.err, 0);
  const totalTokens = rows.reduce((n, x) => n + x.tokens, 0);
  const overallRate = totalRuns ? Math.round((totalOk / totalRuns) * 100) : 0;
  const cacheN = rows.reduce((n, x) => n + x.cacheN, 0);
  const cacheAvg = cacheN ? Math.round((rows.reduce((n, x) => n + x.cacheSum, 0) / cacheN) * 100) : null;

  // —— 1) 顶部 4 张 Bento KPI 概览卡 ——
  const kpi = '<div class="ms-kpi-grid">' +
    '<div class="ms-kpi ms-kpi--blue">' +
      '<div class="ms-kpi-label"><i></i>总运行次数</div>' +
      '<div class="ms-kpi-value">' + totalRuns + '<span class="ms-kpi-unit">次</span></div>' +
      '<div class="ms-kpi-sub"><span class="ms-ok">' + totalOk + ' 成功</span> / <span class="ms-err">' + totalErr + ' 异常</span></div>' +
    '</div>' +
    '<div class="ms-kpi ms-kpi--green">' +
      '<div class="ms-kpi-label"><i></i>整体成功率</div>' +
      '<div class="ms-kpi-value">' + overallRate + '<span class="ms-kpi-unit">%</span></div>' +
      '<div class="ms-kpi-track"><i class="ms-kpi-fill" style="width:' + overallRate + '%;background:var(--dsh-green)"></i></div>' +
    '</div>' +
    '<div class="ms-kpi ms-kpi--purple">' +
      '<div class="ms-kpi-label"><i></i>累计 Token</div>' +
      '<div class="ms-kpi-value">' + esc(fmtTokens(totalTokens)) + '</div>' +
      '<div class="ms-kpi-sub">' + rows.length + ' 个模型</div>' +
    '</div>' +
    '<div class="ms-kpi ms-kpi--cyan">' +
      '<div class="ms-kpi-label"><i></i>平均缓存命中</div>' +
      '<div class="ms-kpi-value">' + (cacheAvg == null ? '—' : cacheAvg + '<span class="ms-kpi-unit">%</span>') + '</div>' +
      '<div class="ms-kpi-track"><i class="ms-kpi-fill" style="width:' + (cacheAvg || 0) + '%;background:var(--dsh-cyan)"></i></div>' +
    '</div>' +
  '</div>';

  // —— 2) Token 分布横向彩条（仅有 Token 时展示） ——
  let share = '';
  if (totalTokens > 0) {
    const byTok = rows.filter((x) => x.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model));
    let bar = byTok.slice(0, 6).map((x, i) => '<i style="width:' +
      ((x.tokens / totalTokens) * 100).toFixed(2) + '%;background:' + MS_PALETTE[i % MS_PALETTE.length] +
      '" title="' + esc(x.model + ' · ' + fmtTokens(x.tokens) + ' Token · ' + msPctText(x.tokens, totalTokens)) + '"></i>').join('');
    const restTokens = byTok.slice(6).reduce((n, x) => n + x.tokens, 0);
    if (restTokens > 0) {
      bar += '<i style="width:' + ((restTokens / totalTokens) * 100).toFixed(2) +
        '%;background:var(--dsh-ms-rest)" title="其他 · ' + esc(fmtTokens(restTokens) + ' Token') + '"></i>';
    }
    let legend = '';
    byTok.slice(0, 4).forEach((x, i) => {
      legend += '<span class="ms-share-lg"><i class="ms-share-dot" style="background:' + MS_PALETTE[i % MS_PALETTE.length] + '"></i>' +
        '<span class="ms-share-name" title="' + esc(x.model) + '">' + esc(msSplitModel(x.model).short) + '</span>' +
        '<span class="ms-share-pct">' + msPctText(x.tokens, totalTokens) + '</span></span>';
    });
    if (byTok.length > 4) {
      legend += '<span class="ms-share-lg"><i class="ms-share-dot" style="background:var(--dsh-ms-rest)"></i>' +
        '<span class="ms-share-name">其他</span>' +
        '<span class="ms-share-pct">' + msPctText(byTok.slice(4).reduce((n, x) => n + x.tokens, 0), totalTokens) + '</span></span>';
    }
    share = '<div class="ms-share-card">' +
      '<div class="ms-share-head"><b>Token 分布</b><span>' + byTok.length + ' 个模型有用量</span>' +
        '<span class="ms-share-total">' + esc(fmtTokens(totalTokens)) + ' Token</span></div>' +
      '<div class="ms-share-bar">' + bar + '</div>' +
      '<div class="ms-share-legend">' + legend + '</div>' +
    '</div>';
  }

  // —— 3) 排序后的表格行 / 窄屏卡片 ——
  const sortKey = state.modelSortKey;
  const dir = state.modelSortDir === 'asc' ? 1 : -1;
  const sorted = rows.slice().sort((a, b) => {
    const va = msSortValue(a, sortKey);
    const vb = msSortValue(b, sortKey);
    const na = va < 0;
    const nb = vb < 0;
    if (na !== nb) return na ? 1 : -1;   // 缺数据行始终沉底
    return (va - vb) * dir || (b.runs - a.runs) || a.model.localeCompare(b.model);
  });

  const cols = [
    ['model', '模型', ''],
    ['runs', '运行次数', 'runs'],
    ['ok', '成功', ''],
    ['err', '异常', 'err'],
    ['rate', '成功率', 'rate'],
    ['dur', '平均耗时', 'dur'],
    ['tokens', 'Token', 'tokens'],
    ['cache', '缓存命中', 'cache'],
  ];
  const thead = '<tr>' + cols.map((col) => {
    const label = col[1];
    const k = col[2];
    if (!k) return '<th>' + label + '</th>';
    const on = sortKey === k;
    const ico = on ? (state.modelSortDir === 'desc' ? '↓' : '↑') : '↕';
    return '<th data-sort="' + k + '"' + (on ? ' class="sorted"' : '') +
      ' title="点击按「' + label + '」排序">' + label +
      '<span class="ms-sort-ico">' + ico + '</span></th>';
  }).join('') + '</tr>';

  const tbody = sorted.map((x, i) => {
    const parts = msSplitModel(x.model);
    const rate = x.runs ? Math.round((x.ok / x.runs) * 100) + '%' : '—';
    const cacheTxt = x.cacheN ? Math.round((x.cacheSum / x.cacheN) * 100) + '%' : '—';
    return '<tr data-model="' + esc(x.model) + '" style="--ms-i:' + i + '" title="点击按该模型过滤左侧列表">' +
      '<td class="ms-model-cell"><div class="ms-model-in">' +
        (parts.prov ? '<span class="ms-prov" title="' + esc(parts.prov) + '">' + esc(parts.prov) + '</span>' : '') +
        '<span class="ms-name" title="' + esc(x.model) + '">' + esc(parts.short) + '</span>' +
      '</div></td>' +
      '<td>' + x.runs + '</td>' +
      '<td class="ms-ok">' + x.ok + '</td>' +
      '<td class="ms-err">' + x.err + '</td>' +
      '<td><div class="ms-ratio-wrap"><span class="ms-ratio-val">' + rate + '</span>' + msRatioBar(x) + '</div></td>' +
      '<td>' + esc(x.durN ? fmtDuration(x.durSum / x.durN) : '—') + '</td>' +
      '<td>' + esc(fmtTokens(x.tokens)) + '</td>' +
      '<td><div class="ms-cache-wrap"><span>' + cacheTxt + '</span>' + msCacheBar(x) + '</div></td>' +
    '</tr>';
  }).join('');

  const cards = sorted.map((x, i) => {
    const parts = msSplitModel(x.model);
    const rate = x.runs ? Math.round((x.ok / x.runs) * 100) + '%' : '—';
    const cacheTxt = x.cacheN ? Math.round((x.cacheSum / x.cacheN) * 100) + '%' : '—';
    return '<div class="ms-card" data-model="' + esc(x.model) + '" style="--ms-i:' + i +
      '" title="点击按该模型过滤左侧列表">' +
      '<div class="ms-card-r1">' +
        (parts.prov ? '<span class="ms-prov">' + esc(parts.prov) + '</span>' : '') +
        '<span class="ms-card-name" title="' + esc(x.model) + '">' + esc(parts.short) + '</span>' +
        '<span class="ms-card-runs">' + x.runs + ' 次</span>' +
      '</div>' +
      '<div class="ms-card-r2">' + msRatioBar(x) +
        '<span class="ms-card-rate">' + rate + '</span>' +
        '<span class="ms-card-dur">' + esc(x.durN ? fmtDuration(x.durSum / x.durN) : '—') + '</span>' +
      '</div>' +
      '<div class="ms-card-r3">' +
        '<span class="ms-card-tok">' + esc(fmtTokens(x.tokens)) + ' Token</span>' +
        '<span class="ms-card-cache">缓存 ' + cacheTxt + msCacheBar(x) + '</span>' +
      '</div>' +
    '</div>';
  }).join('');

  modelStatsEl.innerHTML =
    '<div class="ms-head"><b>模型性能统计</b>' + scopeHintHtml() +
      '<span>' + rows.length + ' 个模型 · ' + totalRuns + ' 次运行 · 点击表头排序，点击表格行 / 卡片按该模型过滤左侧列表</span></div>' +
    kpi + share +
    '<div class="ms-table-card"><div class="ms-table-scroll">' +
      '<table class="ms-table"><thead>' + thead + '</thead><tbody>' + tbody + '</tbody></table>' +
    '</div></div>' +
    '<div class="ms-cards">' + cards + '</div>';

  modelStatsEl.querySelectorAll('.ms-table th[data-sort]').forEach((th) => {
    th.addEventListener('click', () => {
      const k = th.dataset.sort;
      if (state.modelSortKey === k) state.modelSortDir = state.modelSortDir === 'desc' ? 'asc' : 'desc';
      else { state.modelSortKey = k; state.modelSortDir = 'desc'; }
      renderModelStats();
    });
  });
  modelStatsEl.querySelectorAll('[data-model]').forEach((el) => {
    el.addEventListener('click', () => { if (_handlers.onFilterByModel) _handlers.onFilterByModel(el.dataset.model); });
  });
}
