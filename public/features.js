// features.js — DSH 飞行记录仪扩展功能模块
// 仅通过 window.__dshApp 的轻量钩子做增量增强，不侵入 app.js 既有渲染逻辑。
(() => {
  'use strict';
  const app = window.__dshApp;
  if (!app) return;

  // ---------- 预算阈值 ----------
  const BUDGET_MS = 5 * 60 * 1000;      // 5 分钟
  const BUDGET_TOKENS = 2_000_000;      // 2M tokens

  // 重跑命令默认值（与 run-dsh-watch.ps1 的内置默认保持一致）
  const WATCH_SCRIPT = 'd:\\Workspaces\\03-桌面与效率工具\\tools\\dsh-flight-recorder\\run-dsh-watch.ps1';
  const DEFAULT_MODE = 'workspace-write';
  const DEFAULT_PROVIDER = 'magpie';
  const DEFAULT_EFFORT = 'off';
  const DEFAULT_PROMPT = '请补充任务指令';

  // 失败 / 中断 / 超时：重跑按钮加琥珀色提示
  const RERUN_WARN_STATUS = new Set(['error', 'timeout_thinking', 'timeout_idle', 'interrupted']);

  const state = app.state;

  /** 当前选中任务（每次渲染 / 点击时实时取，绝不复用旧引用）。 */
  function currentRun() {
    const runs = state.runs || [];
    return runs.find((x) => x.runId === state.selectedId) || null;
  }

  /** 数字（秒 / 毫秒）或时间字符串 → 毫秒时间戳；非法 / 缺失返回 null。 */
  function toMs(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return null;
      return v < 1e12 ? v * 1000 : v;
    }
    const s = String(v).trim();
    if (!s) return null;
    if (/^\d+(\.\d+)?$/.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : null;
    }
    const t = new Date(s).getTime();
    return Number.isNaN(t) ? null : t;
  }

  /** 任务耗时：endTime 优先，缺失按「进行中」用当前时间；任一端非法返回 0。 */
  function getRunDurationMs(r) {
    if (!r) return 0;
    const start = toMs(r.startTime);
    if (start == null) return 0;
    let end;
    if (r.endTime) {
      end = toMs(r.endTime);
      if (end == null) return 0;
    } else {
      end = Date.now();
    }
    const d = end - start;
    return Number.isFinite(d) && d > 0 ? d : 0;
  }

  /** 预算判定：耗时 ≥ 5 分钟 或 总 Token ≥ 2M。 */
  function getBudgetFlags(r) {
    const durMs = getRunDurationMs(r);
    const totalTok = Number(r && r.usageSummary && r.usageSummary.totalTokens) || 0;
    return {
      overTime: durMs >= BUDGET_MS,
      overTok: totalTok >= BUDGET_TOKENS,
      durMs,
      totalTok,
    };
  }

  /** 超预算说明文案：「⚠ 超预算（耗时 8m 12s · Token 2.41M）」，只列真正超限的项。 */
  function budgetLabel(f) {
    const bits = [];
    if (f.overTime) bits.push('耗时 ' + app.fmtDuration(f.durMs));
    if (f.overTok) bits.push('Token ' + app.fmtTokens(f.totalTok));
    return '⚠ 超预算（' + bits.join(' · ') + '）';
  }

  // ================================================================
  // 功能 1：一键复制同参数重跑命令
  // ================================================================
  /** PowerShell 双引号字符串转义：内部 " → `"（反引号转义）。 */
  function psQuote(v) {
    return String(v == null ? '' : v).replace(/"/g, '`"');
  }

  /** 按当前任务字段组装 run-dsh-watch.ps1 重跑命令。 */
  function buildRerunCommand(r) {
    if (!r) return '';
    const title = (r.title && String(r.title).trim()) || r.model || r.provider || r.runId || '未命名任务';
    const model = (r.model && String(r.model).trim()) || '';
    const project = (r.project && String(r.project).trim()) || '';
    const parts = [
      'powershell -NoProfile -ExecutionPolicy Bypass -File "' + WATCH_SCRIPT + '"',
      '-WorkDir "' + psQuote(r.workDir || '') + '"',
      '-Mode ' + (r.mode || DEFAULT_MODE),
      '-Provider ' + (r.provider || DEFAULT_PROVIDER),
      '-Model "' + psQuote(model) + '"',
      '-ReasoningEffort ' + (r.reasoningEffort || DEFAULT_EFFORT),
      '-TimeoutSec 300',
      '-Title "' + psQuote('重跑：' + title) + '"',
      '-Prompt "' + psQuote(DEFAULT_PROMPT) + '"',
    ];
    if (project) parts.push('-Project "' + psQuote(project) + '"');
    return parts.join(' ');
  }

  /** 写剪贴板：Clipboard API 优先，失败降级隐藏 textarea + execCommand。 */
  async function copyText(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* 权限 / 非安全上下文 → 走降级 */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.left = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, ta.value.length);
      const ok = document.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch {
      return false;
    }
  }

  let rerunBound = false;

  function onRerunClick() {
    const r = currentRun();
    if (!r) return;
    copyText(buildRerunCommand(r)).then((ok) => {
      app.toast(ok ? '已复制同参数重跑命令' : '复制失败，请手动复制', !ok);
    });
  }

  /** 同步重跑按钮：有选中任务才显示，失败 / 中断 / 超时额外高亮。 */
  function refreshRerunBtn() {
    const btn = document.getElementById('rerunCopyBtn');
    if (!btn) return;
    const r = currentRun();
    btn.classList.toggle('hidden', !r);
    btn.classList.toggle('is-warn', !!r && RERUN_WARN_STATUS.has(r.status));
    if (!rerunBound) {
      btn.addEventListener('click', onRerunClick);
      rerunBound = true;
    }
  }

  // ================================================================
  // 功能 2：耗时 / Token 预算标记
  // ================================================================
  /** 清理旧胶囊，保证轮询重绘 / 重复钩子都不叠加。 */
  function clearBudgetPills(root) {
    if (!root) return;
    root.querySelectorAll('.budget-pill').forEach((el) => el.remove());
  }

  /** 左侧任务卡：超预算追加胶囊 + 卡片描边提示。 */
  function paintRunBudgets() {
    const list = document.getElementById('runList');
    if (!list) return;
    const byId = new Map();
    (state.runs || []).forEach((r) => byId.set(r.runId, r));

    list.querySelectorAll('.run[data-id]').forEach((card) => {
      clearBudgetPills(card);
      card.classList.remove('is-over-budget');
      const r = byId.get(card.dataset.id);
      if (!r) return;
      const f = getBudgetFlags(r);
      if (!f.overTime && !f.overTok) return;

      card.classList.add('is-over-budget');
      // 当前卡片没有 .run-foot：落到最后一行容器 .run-mini（再兜底整卡）
      const host = card.querySelector('.run-foot') || card.querySelector('.run-mini') || card;
      let html = '';
      if (f.overTime) {
        html += '<span class="budget-pill is-time" title="耗时超过 5 分钟预算：' +
          app.esc(app.fmtDuration(f.durMs)) + '">⏱ &gt;5m</span>';
      }
      if (f.overTok) {
        html += '<span class="budget-pill is-tok" title="总 Token 超过 2M 预算：' +
          app.esc(app.fmtTokens(f.totalTok)) + '">🔥 &gt;2M</span>';
      }
      host.insertAdjacentHTML('beforeend', html);
    });
  }

  /** 详情指标条：超预算在 #metaMetrics 末尾追加分隔点 + 告警胶囊。 */
  function paintMetaBudget() {
    const metrics = document.getElementById('metaMetrics');
    if (!metrics) return;
    // renderMeta 会整段重建 innerHTML；这里仍幂等清理，避免钩子重复触发时叠加
    metrics.querySelectorAll('.budget-pill.is-meta, [data-budget-sep]').forEach((el) => el.remove());

    const r = currentRun();
    if (!r) return;
    const f = getBudgetFlags(r);
    if (!f.overTime && !f.overTok) return;

    const sep = document.createElement('span');
    sep.className = 'mm-sep';
    sep.dataset.budgetSep = '1';
    sep.textContent = '·';

    const pill = document.createElement('span');
    pill.className = 'budget-pill is-meta';
    pill.textContent = budgetLabel(f);
    pill.title = '耗时或 Token 已超出预算，建议拆分任务或换用更轻的模型';

    metrics.appendChild(sep);
    metrics.appendChild(pill);
  }

  // ================================================================
  // 功能 3：双任务对比（Compare）—— 勾选 A/B → 底部对比条 → 对比面板
  // ================================================================
  const esc = app.esc;
  const CMP_ORDER = ['A', 'B'];
  const CMP_MAX = 2;
  /** 已选对比任务（0–2 条，数组顺序即 A / B）。 */
  let cmpIds = [];
  /** runId → Map(归一化小写路径 → 展示路径)，交换 A/B 时免二次请求。 */
  const cmpFileCache = new Map();
  /** 异步加载序号：交换 / 关闭 / 重开都会让在途请求作废，避免旧结果覆盖新面板。 */
  let cmpLoadSeq = 0;

  let cmpBarEl = null;
  let cmpBarSlotsEl = null;
  let cmpBarHintEl = null;
  let cmpGoBtn = null;
  let cmpModalEl = null;
  let cmpCardsEl = null;
  let cmpTableEl = null;
  let cmpFilesEl = null;

  /** 按 id 实时取任务（数据 1.5s 轮询刷新，绝不复用旧引用）。 */
  function cmpRun(id) {
    const runs = state.runs || [];
    return runs.find((x) => x.runId === id) || null;
  }

  /** 数字字段：缺失 / 非法返回 null（0 视为有效值）。 */
  function cmpNum(v) {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  /** 缓存命中率：后端 0–100，兼容 0–1 小数；无效返回 null。 */
  function cmpPct(rate) {
    const n = cmpNum(rate);
    if (n == null) return null;
    return n > 0 && n <= 1 ? n * 100 : n;
  }

  function cmpTitleOf(r) {
    return (r && r.title && String(r.title).trim()) || (r && (r.model || r.provider || r.runId)) || '未命名任务';
  }

  function cmpShortTitle(r) {
    if (!r) return '未选择';
    const t = String(cmpTitleOf(r));
    return t.length > 22 ? t.slice(0, 21) + '…' : t;
  }

  /** 项目名：优先 projectName，旧后端按 workDir 末级目录兜底。 */
  function cmpProjectName(r) {
    if (!r) return '未分类';
    if (typeof r.projectName === 'string' && r.projectName.trim()) return r.projectName.trim();
    const dir = String(r.workDir || '').trim().replace(/[\\/]+$/, '');
    const parts = dir.split(/[\\/]+/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '未分类';
  }

  /** 指标归一化：耗时（ms，无法判定为 0）+ Token / 缓存 / 事件 / 退出码。 */
  function cmpMetricsOf(r) {
    const u = (r && r.usageSummary && typeof r.usageSummary === 'object') ? r.usageSummary : null;
    return {
      durMs: getRunDurationMs(r),
      total: u ? cmpNum(u.totalTokens) : null,
      input: u ? cmpNum(u.inputTokens) : null,
      output: u ? cmpNum(u.outputTokens) : null,
      cache: u ? cmpPct(u.cacheHitRate) : null,
      events: cmpNum(r && r.eventCount),
      exit: cmpNum(r && r.exitCode),
    };
  }

  /** 带符号差值文案：负数用减号「−」而不是连字符，等宽数字更好对齐。 */
  function cmpSigned(n, fmt) {
    return (n < 0 ? '−' : '+') + fmt(Math.abs(n));
  }

  /** 数值单元格：主值 + 悬浮原始值。 */
  function cmpValCell(text, title, extraCls) {
    return '<span class="cmp-val' + (extraCls ? ' ' + extraCls : '') + '"' +
      (title ? ' title="' + esc(title) + '"' : '') + '>' + esc(text) + '</span>';
  }

  /**
   * 差值胶囊（B − A）。better：'lower' B 更小更好 / 'higher' B 更大更好 / null 不判优劣。
   * 语义色：更优 .cmp-better（绿）、更差 .cmp-worse（红）、持平 / 缺失中性色。
   */
  function cmpDeltaCell(diff, text, better) {
    if (diff == null) return '<span class="cmp-delta is-na" title="缺少可比较的数据">—</span>';
    if (!Number.isFinite(diff) || Math.abs(diff) < 1e-9) {
      return '<span class="cmp-delta is-same">持平</span>';
    }
    let cls = 'is-same';
    if (better === 'lower') cls = diff < 0 ? 'cmp-better' : 'cmp-worse';
    else if (better === 'higher') cls = diff > 0 ? 'cmp-better' : 'cmp-worse';
    return '<span class="cmp-delta ' + cls + '" title="B 相对 A">' + esc(text) + '</span>';
  }

  /** Token 行（总 / 输入 / 输出）：更省为优。 */
  function cmpTokRow(key, a, b) {
    const diff = (a != null && b != null) ? b - a : null;
    return {
      key: key,
      a: cmpValCell(a == null ? '—' : app.fmtTokens(a), a == null ? '' : a + ' tok'),
      b: cmpValCell(b == null ? '—' : app.fmtTokens(b), b == null ? '' : b + ' tok'),
      d: cmpDeltaCell(diff, diff == null ? '' : cmpSigned(diff, (n) => app.fmtTokens(n) + ' tok'), 'lower'),
    };
  }

  /** 核心指标行：A 值 / B 值 / Δ（B − A）。 */
  function cmpMetricRows(ra, rb) {
    const a = cmpMetricsOf(ra);
    const b = cmpMetricsOf(rb);
    const rows = [];

    // 耗时：更短更好（主值人类可读，副值精确 ms，Δ 亦为 ms）
    const durA = a.durMs > 0 ? a.durMs : null;
    const durB = b.durMs > 0 ? b.durMs : null;
    const durDiff = (durA != null && durB != null) ? Math.round(durB - durA) : null;
    const durCell = (ms) => (ms == null
      ? cmpValCell('—')
      : '<span class="cmp-val" title="' + ms + ' ms">' + esc(app.fmtDuration(ms)) +
        '<span class="cmp-sub">' + ms + ' ms</span></span>');
    rows.push({
      key: '耗时',
      a: durCell(durA),
      b: durCell(durB),
      d: cmpDeltaCell(durDiff, durDiff == null ? '' : cmpSigned(durDiff, (n) => Math.round(n) + ' ms'), 'lower'),
    });

    // Token：更省更好
    rows.push(cmpTokRow('总 Token', a.total, b.total));
    rows.push(cmpTokRow('输入 Token', a.input, b.input));
    rows.push(cmpTokRow('输出 Token', a.output, b.output));

    // 缓存命中率：更高更好（差值单位：百分点）
    const cacheDiff = (a.cache != null && b.cache != null)
      ? Math.round((b.cache - a.cache) * 10) / 10
      : null;
    rows.push({
      key: '缓存命中率',
      a: cmpValCell(a.cache == null ? '—' : Math.round(a.cache) + '%', a.cache == null ? '' : a.cache.toFixed(1) + '%'),
      b: cmpValCell(b.cache == null ? '—' : Math.round(b.cache) + '%', b.cache == null ? '' : b.cache.toFixed(1) + '%'),
      d: cmpDeltaCell(cacheDiff, cacheDiff == null ? '' : cmpSigned(cacheDiff, (n) => n.toFixed(1) + '%'), 'higher'),
    });

    // 事件数：仅展示差异，不判优劣
    const evA = a.events;
    const evB = b.events;
    const evDiff = (evA != null && evB != null) ? evB - evA : null;
    rows.push({
      key: '事件数',
      a: cmpValCell(evA == null ? '—' : String(evA)),
      b: cmpValCell(evB == null ? '—' : String(evB)),
      d: cmpDeltaCell(evDiff, evDiff == null ? '' : cmpSigned(evDiff, (n) => String(Math.round(n))), null),
    });

    // 退出码：0 绿 / 非 0 红；Δ 用「一致 / 不一致」表达
    const exitA = a.exit;
    const exitB = b.exit;
    rows.push({
      key: '退出码',
      a: cmpValCell(exitA == null ? '—' : String(exitA), '', exitA == null ? '' : (exitA === 0 ? 'exit-ok' : 'exit-bad')),
      b: cmpValCell(exitB == null ? '—' : String(exitB), '', exitB == null ? '' : (exitB === 0 ? 'exit-ok' : 'exit-bad')),
      d: (exitA == null || exitB == null)
        ? '<span class="cmp-delta is-na">—</span>'
        : (exitA === exitB
          ? '<span class="cmp-delta is-same">一致</span>'
          : '<span class="cmp-delta cmp-worse">不一致</span>'),
    });

    return rows;
  }

  /** 顶部双卡：标题 + 状态徽标 + 模型短名 / 思考强度 / 项目名 + runId。 */
  function cmpCardHtml(r, idx) {
    const side = idx === 0 ? 'a' : 'b';
    const letter = CMP_ORDER[idx];
    if (!r) {
      return '<div class="cmp-card cmp-card-' + side + ' cmp-card-empty">' +
        '<div class="cmp-card-h"><span class="cmp-letter">' + letter + '</span>' +
        '<span class="cmp-card-title">未选择任务</span></div></div>';
    }
    const shortModel = app.modelShortName(r.model) || r.provider || '—';
    const effort = r.reasoningEffort || 'off';
    const status = app.STATUS_LABEL[r.status] || r.status || '未知';
    const title = String(cmpTitleOf(r));
    return '<div class="cmp-card cmp-card-' + side + '">' +
      '<div class="cmp-card-h">' +
        '<span class="cmp-letter">' + letter + '</span>' +
        '<span class="cmp-card-title" title="' + esc(title + ' · ' + (r.runId || '')) + '">' + esc(title) + '</span>' +
        '<span class="badge status-' + esc(r.status || '') + '">' + esc(status) + '</span>' +
      '</div>' +
      '<div class="cmp-card-meta">' +
        '<span class="cmp-chip" title="模型：' + esc(r.model || '—') + '">' + esc(shortModel) + '</span>' +
        '<span class="cmp-chip" title="思考强度">思考 ' + esc(effort) + '</span>' +
        '<span class="cmp-chip" title="项目">' + esc(cmpProjectName(r)) + '</span>' +
      '</div>' +
      '<div class="cmp-card-id" title="' + esc(r.runId || '') + '">' + esc(r.runId || '') + '</div>' +
    '</div>';
  }

  /** 指标表：4 列（指标 / A / B / Δ）。 */
  function cmpTableHtml(ra, rb) {
    const rows = cmpMetricRows(ra, rb);
    const head = '<div class="cmp-trow cmp-thead">' +
      '<span class="cmp-tk">指标</span>' +
      '<span class="cmp-tv cmp-th-a">A</span>' +
      '<span class="cmp-tv cmp-th-b">B</span>' +
      '<span class="cmp-td-d">Δ（B − A）</span>' +
    '</div>';
    return head + rows.map((row) =>
      '<div class="cmp-trow">' +
        '<span class="cmp-tk">' + esc(row.key) + '</span>' +
        '<span class="cmp-tv">' + row.a + '</span>' +
        '<span class="cmp-tv">' + row.b + '</span>' +
        '<span class="cmp-td-d">' + row.d + '</span>' +
      '</div>').join('');
  }

  // ---------- 涉及文件：tool_call 入参解析 ----------
  const CMP_PATH_FIELDS = ['file_path', 'path', 'target_file', 'Path', 'filePath', 'file'];

  /** 入参可能是对象，也可能是 JSON 字符串；非对象返回 null。 */
  function cmpInputOf(d) {
    const v = d.input != null ? d.input
      : (d.arguments != null ? d.arguments : (d.args != null ? d.args : d.parameters));
    if (v == null) return null;
    if (typeof v === 'object') return Array.isArray(v) ? null : v;
    if (typeof v === 'string') {
      const t = v.trim();
      if (!t || (t[0] !== '{' && t[0] !== '[')) return null;
      try {
        const o = JSON.parse(t);
        return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
      } catch { return null; }
    }
    return null;
  }

  /** 事件类型：显式 type / event / kind 优先；有工具名 + 入参兜底判为 tool_call。 */
  function cmpEventType(d) {
    if (!d || typeof d !== 'object') return '';
    const t = d.type || d.event || d.kind || d.event_type;
    if (t) return String(t).toLowerCase();
    const tool = d.tool || d.name || d.toolName || d.tool_name || d.fn;
    if (tool && (d.input != null || d.arguments != null || d.args != null || d.parameters != null)) {
      return 'tool_call';
    }
    return '';
  }

  /**
   * 事件流 → Map(归一化小写路径 → 首次出现的展示路径)。
   * 仅取 tool_call 的常见路径字段，`\` 统一为 `/`，大小写不敏感去重（Windows 同一文件）。
   */
  function cmpFileMapOf(events) {
    const map = new Map();
    for (const ev of events || []) {
      const d = ev && ev.data;
      if (!d || typeof d !== 'object') continue;
      const type = cmpEventType(d);
      if (type !== 'tool_call' && type !== 'tool_use' && type !== 'tool-call') continue;
      const input = cmpInputOf(d);
      if (!input) continue;
      let raw = '';
      for (const k of CMP_PATH_FIELDS) {
        const v = input[k];
        if (typeof v === 'string' && v.trim()) { raw = v.trim(); break; }
      }
      if (!raw) continue;
      const shown = raw.replace(/\\/g, '/');
      const key = shown.toLowerCase();
      if (!map.has(key)) map.set(key, shown);
    }
    return map;
  }

  /** 取单个任务的事件流并解析出涉及文件（404 时回退旧式路由，兼容独立窗口后端）。 */
  async function cmpFetchFiles(id) {
    const res = await app.apiFetch('/api/run/events?id=' + encodeURIComponent(id), { cache: 'no-store' });
    if (res.ok) {
      const j = await res.json();
      return cmpFileMapOf(j && j.events);
    }
    if (res.status === 404) {
      const res2 = await app.apiFetch('/api/runs/' + encodeURIComponent(id) + '/events', { cache: 'no-store' });
      if (res2.ok) {
        const j2 = await res2.json();
        return cmpFileMapOf(j2 && j2.events);
      }
      throw new Error('HTTP ' + res2.status);
    }
    throw new Error('HTTP ' + res.status);
  }

  /** 3 栏差异：仅 A / 共同 / 仅 B（路径按字典序，分组标题带数量）。 */
  function renderCmpFiles(ids) {
    if (!cmpFilesEl) return;
    const aMap = cmpFileCache.get(ids[0]) || new Map();
    const bMap = cmpFileCache.get(ids[1]) || new Map();
    const onlyA = [];
    const both = [];
    const onlyB = [];
    aMap.forEach((p, k) => { (bMap.has(k) ? both : onlyA).push(p); });
    bMap.forEach((p, k) => { if (!aMap.has(k)) onlyB.push(p); });
    const byName = (x, y) => x.localeCompare(y);
    onlyA.sort(byName);
    both.sort(byName);
    onlyB.sort(byName);

    const group = (cls, label, list) =>
      '<div class="cmp-file-col ' + cls + '">' +
        '<div class="cmp-file-head"><span class="cmp-file-dot"></span>' + esc(label) + ' (' + list.length + ')</div>' +
        '<div class="cmp-file-list">' +
          (list.length
            ? list.map((p) => '<div class="cmp-file-row" title="' + esc(p) + '">' + esc(p) + '</div>').join('')
            : '<div class="cmp-file-none">无</div>') +
        '</div>' +
      '</div>';

    cmpFilesEl.innerHTML = '<div class="cmp-file-grid">' +
      group('is-only-a', '仅 A 涉及', onlyA) +
      group('is-both', '共同涉及', both) +
      group('is-only-b', '仅 B 涉及', onlyB) +
    '</div>';
  }

  /** 并发拉取 A / B 事件流；缓存命中则直接渲染，失败优雅降级不抛到控制台。 */
  async function loadCmpFiles() {
    if (!cmpFilesEl || cmpIds.length !== 2) return;
    const ids = cmpIds.slice();
    const missing = ids.filter((id) => !cmpFileCache.has(id));
    if (!missing.length) { renderCmpFiles(ids); return; }

    const seq = ++cmpLoadSeq;
    cmpFilesEl.innerHTML = '<div class="cmp-files-loading"><span class="cmp-spin"></span>正在加载涉及文件…</div>';
    try {
      const sets = await Promise.all(missing.map((id) => cmpFetchFiles(id)));
      if (seq !== cmpLoadSeq) return;         // 已交换 / 关闭 / 重开 → 丢弃旧结果
      missing.forEach((id, i) => cmpFileCache.set(id, sets[i]));
      if (cmpIds.length !== 2) return;
      renderCmpFiles(ids);
    } catch (e) {
      if (seq !== cmpLoadSeq) return;
      cmpFilesEl.innerHTML = '<div class="cmp-files-empty">涉及文件加载失败：' +
        esc(e && e.message ? e.message : e) +
        '<br>可关闭面板后重新打开重试（任务事件流可能尚未落盘）</div>';
    }
  }

  // ---------- 对比面板 ----------
  function ensureCmpModal() {
    if (cmpModalEl) return cmpModalEl;
    const wrap = document.createElement('div');
    wrap.id = 'cmpModal';
    wrap.className = 'cmp-modal hidden';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-label', '双任务对比');
    wrap.innerHTML =
      '<div class="cmp-mask" data-cmp-close="1"></div>' +
      '<div class="cmp-panel" role="document">' +
        '<div class="cmp-head">' +
          '<div class="cmp-head-title"><span class="cmp-ico">⇄</span>双任务对比</div>' +
          '<div class="cmp-head-ops">' +
            '<button type="button" id="cmpSwapBtn" title="交换 A / B 位置">⇄ 交换 A/B</button>' +
            '<button type="button" id="cmpCloseBtn" class="cmp-close" title="关闭（Esc）" aria-label="关闭">✕</button>' +
          '</div>' +
        '</div>' +
        '<div class="cmp-body">' +
          '<div class="cmp-cards" id="cmpCards"></div>' +
          '<div class="cmp-sec-title">核心指标对比</div>' +
          '<div class="cmp-table" id="cmpTable"></div>' +
          '<div class="cmp-sec-title">涉及文件差异</div>' +
          '<div class="cmp-files" id="cmpFiles"></div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(wrap);
    cmpModalEl = wrap;
    cmpCardsEl = wrap.querySelector('#cmpCards');
    cmpTableEl = wrap.querySelector('#cmpTable');
    cmpFilesEl = wrap.querySelector('#cmpFiles');

    wrap.addEventListener('click', (e) => {
      const hit = e.target && e.target.closest ? e.target.closest('[data-cmp-close]') : null;
      if (hit) closeCompare();
    });
    const swap = wrap.querySelector('#cmpSwapBtn');
    if (swap) swap.addEventListener('click', swapCompare);
    const close = wrap.querySelector('#cmpCloseBtn');
    if (close) close.addEventListener('click', closeCompare);
    return wrap;
  }

  /** 卡片 / 指标表按当前 cmpIds 重绘（交换、重开、任务字段更新时复用）。 */
  function paintCompareModal() {
    if (!cmpModalEl) return;
    const a = cmpRun(cmpIds[0]);
    const b = cmpRun(cmpIds[1]);
    cmpModalEl.dataset.sig = cmpIds.join('|');
    if (cmpCardsEl) cmpCardsEl.innerHTML = cmpCardHtml(a, 0) + cmpCardHtml(b, 1);
    if (cmpTableEl) {
      cmpTableEl.innerHTML = (a && b)
        ? cmpTableHtml(a, b)
        : '<div class="cmp-table-empty">任务数据缺失，暂无法对比指标</div>';
    }
    if ((!a || !b) && cmpFilesEl) {
      cmpFilesEl.innerHTML = '<div class="cmp-files-empty">任务数据缺失，无法读取涉及文件</div>';
    }
  }

  async function openCompare() {
    if (cmpIds.length !== 2) { app.toast('请再选 1 条任务进行对比', true); return; }
    ensureCmpModal();
    paintCompareModal();
    cmpModalEl.classList.remove('hidden');
    const close = cmpModalEl.querySelector('#cmpCloseBtn');
    if (close && typeof close.focus === 'function') close.focus({ preventScroll: true });
    await loadCmpFiles();
  }

  function closeCompare() {
    cmpLoadSeq++;                              // 作废在途请求
    if (!cmpModalEl) return;
    cmpModalEl.classList.add('hidden');
    cmpModalEl.dataset.sig = '';
  }

  function swapCompare() {
    if (cmpIds.length !== 2) return;
    cmpIds.reverse();
    paintCompareModal();
    paintCompare();
    loadCmpFiles();
  }

  // ---------- 底部对比条 ----------
  function ensureCmpBar() {
    if (cmpBarEl) return cmpBarEl;
    const el = document.createElement('div');
    el.id = 'cmpBar';
    el.className = 'cmp-bar hidden';
    el.setAttribute('role', 'region');
    el.setAttribute('aria-label', '双任务对比选择');
    el.innerHTML =
      '<div class="cmp-bar-slots" id="cmpBarSlots"></div>' +
      '<div class="cmp-bar-ops">' +
        '<span class="cmp-bar-hint" id="cmpBarHint"></span>' +
        '<button type="button" id="cmpGoBtn" disabled>立即对比</button>' +
        '<button type="button" id="cmpClearBtn">清空</button>' +
      '</div>';
    document.body.appendChild(el);
    cmpBarEl = el;
    cmpBarSlotsEl = el.querySelector('#cmpBarSlots');
    cmpBarHintEl = el.querySelector('#cmpBarHint');
    cmpGoBtn = el.querySelector('#cmpGoBtn');

    if (cmpBarSlotsEl) {
      cmpBarSlotsEl.addEventListener('click', (e) => {
        const hit = e.target && e.target.closest ? e.target.closest('[data-cmp-remove]') : null;
        if (!hit) return;
        const i = Number(hit.getAttribute('data-cmp-remove'));
        if (Number.isInteger(i) && i >= 0) { cmpIds.splice(i, 1); paintCompare(); }
      });
    }
    if (cmpGoBtn) {
      cmpGoBtn.addEventListener('click', () => {
        if (cmpIds.length === 2) openCompare();
      });
    }
    const clear = el.querySelector('#cmpClearBtn');
    if (clear) {
      clear.addEventListener('click', () => { cmpIds = []; paintCompare(); });
    }
    return el;
  }

  /** 单侧槽位：字母 + 短标题 + 单独移除；未选侧显示虚线占位。 */
  function cmpSlotHtml(r, idx) {
    const letter = CMP_ORDER[idx];
    const side = idx === 0 ? 'a' : 'b';
    if (!r) {
      return '<div class="cmp-slot cmp-slot-' + side + ' is-empty">' +
        '<span class="cmp-slot-letter">' + letter + '</span>' +
        '<span class="cmp-slot-title">再选 1 条对比</span>' +
      '</div>';
    }
    return '<div class="cmp-slot cmp-slot-' + side + '">' +
      '<span class="cmp-slot-letter">' + letter + '</span>' +
      '<span class="cmp-slot-title" title="' + esc(cmpTitleOf(r)) + '">' + esc(cmpShortTitle(r)) + '</span>' +
      '<button type="button" class="cmp-slot-x" data-cmp-remove="' + idx + '" title="从对比中移除 ' + letter + '">✕</button>' +
    '</div>';
  }

  function paintCmpBar() {
    const el = ensureCmpBar();
    if (!cmpIds.length) { el.classList.add('hidden'); return; }
    el.classList.remove('hidden');

    const a = cmpRun(cmpIds[0]);
    const b = cmpIds[1] ? cmpRun(cmpIds[1]) : null;
    if (cmpBarSlotsEl) {
      cmpBarSlotsEl.innerHTML =
        cmpSlotHtml(a, 0) +
        '<span class="cmp-bar-sep" aria-hidden="true">⇄</span>' +
        cmpSlotHtml(b, 1);
    }
    const ready = cmpIds.length === 2 && !!(a && b);
    if (cmpGoBtn) {
      cmpGoBtn.disabled = !ready;
      cmpGoBtn.classList.toggle('is-ready', ready);
      cmpGoBtn.title = ready ? '打开双任务对比面板' : '再选 1 条对比';
    }
    if (cmpBarHintEl) {
      cmpBarHintEl.textContent = ready ? '' : '再选 1 条对比';
      cmpBarHintEl.classList.toggle('hidden', ready);
    }
  }

  // ---------- 勾选态 ----------
  /** 卡片内注入勾选按钮：已选显示 A / B，未选显示 ⇄；点击不触发详情选中。 */
  function paintCmpPicks() {
    const list = document.getElementById('runList');
    if (!list) return;
    const pos = new Map(cmpIds.map((id, i) => [id, i]));
    list.querySelectorAll('.run[data-id]').forEach((card) => {
      card.querySelectorAll('.cmp-pick').forEach((old) => old.remove());
      const id = card.dataset.id;
      if (!id) return;
      const idx = pos.has(id) ? pos.get(id) : -1;
      const picked = idx >= 0;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cmp-pick' + (picked ? ' is-picked is-' + CMP_ORDER[idx].toLowerCase() : '');
      btn.dataset.cmpId = id;
      btn.textContent = picked ? CMP_ORDER[idx] : '⇄';
      btn.title = picked ? '从对比中移除（当前 ' + CMP_ORDER[idx] + '）' : '加入双任务对比';
      btn.setAttribute('aria-pressed', picked ? 'true' : 'false');
      btn.addEventListener('click', onPickClick);
      const host = card.querySelector('.run-top') || card;
      host.appendChild(btn);
      card.classList.toggle('cmp-selected', picked);
    });
  }

  function onPickClick(e) {
    e.preventDefault();
    e.stopPropagation();                       // 不触发卡片 selectRun
    const id = e.currentTarget && e.currentTarget.dataset ? e.currentTarget.dataset.cmpId : '';
    if (!id) return;
    const at = cmpIds.indexOf(id);
    if (at >= 0) {
      cmpIds.splice(at, 1);                    // 再次点击已选 id → 取消
    } else {
      if (cmpIds.length >= CMP_MAX) cmpIds.shift();  // 第 3 个 → 移除最早
      cmpIds.push(id);
    }
    paintCompare();
  }

  /** 勾选态 + 底部对比条总刷新；任务被清理后同步剔除失效 id。 */
  function paintCompare() {
    const alive = new Set((state.runs || []).map((r) => r.runId));
    const kept = cmpIds.filter((id) => alive.has(id));
    if (kept.length !== cmpIds.length) cmpIds = kept;

    paintCmpPicks();
    paintCmpBar();

    // 面板开着但数据不足 2 条（任务被清理）→ 主动关闭，不留半空面板
    if (cmpModalEl && !cmpModalEl.classList.contains('hidden') && cmpIds.length !== 2) {
      closeCompare();
    }
  }

  // Escape 关闭：模块级只绑一次，仅在面板可见时生效
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' && e.key !== 'Esc') return;
    if (!cmpModalEl || cmpModalEl.classList.contains('hidden')) return;
    e.stopPropagation();
    closeCompare();
  });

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

        const at = cmpIds.indexOf(id);
        if (at >= 0) {
          cmpIds.splice(at, 1);
          paintCompare();
        }
        if (app.state.selectedId === id) app.state.selectedId = null;
        await app.fetchRuns();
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
  // 挂载钩子 + 启动时主动补一次（首屏可能已在 features.js 加载前渲染完）
  // ================================================================
  app.on('afterRenderRuns', paintRunBudgets);
  app.on('afterRenderRuns', paintCompare);
  app.on('afterRenderMeta', () => {
    refreshRerunBtn();
    refreshDeleteBtn();
    paintMetaBudget();
  });
  // afterRenderRight 兜住「只换选中项、未重绘列表」的场景
  app.on('afterRenderRight', refreshRerunBtn);
  app.on('afterRenderRight', refreshDeleteBtn);
  // 胶囊栏每次重建后补 ✎ / 右键（启动时 refreshAll 里也主动跑一次）
  app.on('afterRenderProjectBar', decorateProjectPills);

  function refreshAll() {
    paintRunBudgets();
    paintCompare();
    refreshRerunBtn();
    refreshDeleteBtn();
    paintMetaBudget();
    decorateProjectPills();
  }

  refreshAll();
  requestAnimationFrame(refreshAll);
})();
