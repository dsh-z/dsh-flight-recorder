(() => {
  'use strict';

  // ---------- 状态 ----------
  const state = {
    runs: [],
    selectedId: null,
    statusFilter: 'all',
    typeFilter: 'all',
    events: [],
    eventsError: '',
    loadingEvents: false,
    runQuery: '',          // 左侧列表关键词
    evQuery: '',           // 时间线关键词
    view: 'detail',        // detail | swimlane | models
    detailView: 'timeline', // timeline | files
    cleanupKeep: 20,
    sse: null,
    retry: 0,
    timer: null,
    notifyEnabled: false,      // 桌面通知开关（持久化到 localStorage）
    statusSnapshot: new Map(), // runId -> 上一次状态
    statusSnapshotReady: false,
    signature: '',             // /api/runs 摘要签名（Sidecar 轮询据此判断是否需要刷新）
    pollTimer: null,           // Sidecar 轮询定时器
    polling: false,            // 轮询重入保护
    detailOpen: false,         // 窄屏单栏模式：是否已进入详情
    showHeartbeat: false,      // 事件流「显示心跳」开关（默认关闭，持久化）
    onlyFailed: false,         // 溢出菜单「仅看异常/失败」开关
    metaDrawerOpen: false,     // 详情头部折叠抽屉是否展开
    menuOpen: false,           // 顶栏 ··· 溢出菜单是否展开
    openSteps: new Set(),      // 已展开的步骤卡 key（callId）
    openThinks: new Set(),     // 已展开的思考块 key（lineNo）
    projectFilter: 'all',      // 项目筛选：'all' | 项目名（持久化 dsh_project_filter）
    groupByProject: false,     // 左侧列表：平铺 / 按项目分组（持久化 dsh_group_by_project）
    hostProject: '',           // 宿主（Antigravity）当前工作区目录名
    projExpanded: false,       // 项目胶囊栏：超过 4 个项目时是否展开全部
    collapsedProjects: new Set(), // 按项目分组时已折叠的项目名
    modelSortKey: 'runs',      // 模型统计排序键：runs | rate | err | dur | tokens | cache
    modelSortDir: 'desc',      // 模型统计排序方向：desc | asc
    swimSort: 'time',          // 并发时间轴排序：time（按开始时间）| dur（按耗时）
    // —— 切片 2 · 动效去重标记：只有「真正新增」的条目才播一次入场，轮询 / SSE 重绘绝不重播 ——
    seenRunIds: new Set(),     // 已见过的 runId（首屏播种，之后仅新增项播滑入）
    runsSeeded: false,         // 任务列表是否已完成首屏播种
    seenEventRunId: null,      // 事件去重键当前归属的 runId
    seenEventKeys: new Set(),  // 当前任务已见过的事件稳定键
    prevStats: null,           // 上一次顶栏计数 { running, done, error }
  };

  // ---------- 扩展钩子：供 features.js 等增量脚本挂载，异常绝不影响主流程 ----------
  const HOOKS = { afterRenderRuns: [], afterRenderMeta: [], afterRenderRight: [], afterRenderProjectBar: [] };
  function emitHook(name) {
    const list = HOOKS[name];
    if (!list) return;
    for (const fn of list) { try { fn(); } catch (e) { console.error('[dsh-hook]', name, e); } }
  }

  const HEARTBEAT_KEY = 'dsh_show_heartbeat';
  const HEARTBEAT_PHASES = new Set(['turn_start', 'step_start', 'step_end', 'turn_end']);

  const $ = (id) => document.getElementById(id);
  const runListEl = $('runList');
  const timelineEl = $('timeline');
  const fileListEl = $('fileList');
  const swimlaneEl = $('swimlane');
  const metaEl = $('meta');
  const metaErrEl = $('metaErr');
  const emptyRunEl = $('emptyRun');
  const emptyAllEl = $('emptyAll');
  const evCountEl = $('evCount');
  const detailPaneEl = $('detailPane');
  const toastEl = $('toast');
  const modelStatsEl = $('modelStats');
  const runSearchEl = $('runSearch');
  const evSearchEl = $('evSearch');
  const projectBarEl = $('projectBar');
  const groupBtnEl = $('groupBtn');

  const STATUS_LABEL = {
    running: '运行中',
    done: '已完成',
    timeout_thinking: '思考超时',
    timeout_idle: '空闲超时',
    error: '错误',
    interrupted: '已中断',
  };
  const isErrorStatus = (s) => s === 'error' || s === 'timeout_thinking' || s === 'timeout_idle';

  /** run.errorReason → 去首尾空白的字符串；非字符串或空串统一返回 ''。 */
  function errorReasonOf(r) {
    const v = r ? r.errorReason : null;
    return typeof v === 'string' ? v.trim() : '';
  }

  /** 超时/中断用琥珀色，错误用红色。 */
  const REASON_AMBER_STATUS = new Set(['timeout_thinking', 'timeout_idle', 'interrupted']);
  const reasonToneClass = (r) => (r && REASON_AMBER_STATUS.has(r.status) ? ' is-timeout' : '');

  // ---------- 运行模式：Sidecar 右侧栏 vs 独立浏览器窗口 ----------
  /**
   * Sidecar 面板：存在预加载注入的 window.sidecar.fetch（POST 自动带 x-sidecar-token），
   * 且无 SSE 可用 → 用 1500ms 轮询。独立窗口 → 保留 EventSource 500ms 推流。
   * 延迟到启动时求值：预加载脚本可能晚于主脚本加载完成。
   */
  const detectSidecar = () => Boolean(window.sidecar && typeof window.sidecar.fetch === 'function');
  let IS_SIDECAR = detectSidecar();
  const POLL_MS = 1500;

  /** 统一请求：Sidecar 走 window.sidecar.fetch（鉴权注入），否则回退原生 fetch。 */
  async function apiFetch(url, options = {}) {
    const s = window.sidecar;
    if (s && typeof s.fetch === 'function') {
      try { return await s.fetch(url, options); }
      catch (e) { throw e instanceof Error ? e : new Error(String(e && e.message || e)); }
    }
    return fetch(url, options);
  }

  const API_RUNS = '/api/runs';
  const apiRunEvents = (id) => '/api/run/events?id=' + encodeURIComponent(id);
  const apiRunKill = () => '/api/run/kill';
  const apiRunKillLegacy = (id) => '/api/runs/' + encodeURIComponent(id) + '/kill';
  const apiRunsCleanup = () => '/api/runs/cleanup';

  // ---------- 工具 ----------

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /** 转义后把关键词包成 <mark>；q 为空时等价于 esc。 */
  function markHtml(text, q) {
    const s = String(text ?? '');
    const needle = String(q || '').toLowerCase();
    if (!needle) return esc(s);
    const low = s.toLowerCase();
    let out = '';
    let i = 0;
    for (;;) {
      const idx = low.indexOf(needle, i);
      if (idx < 0) break;
      out += esc(s.slice(i, idx)) + '<mark>' + esc(s.slice(idx, idx + needle.length)) + '</mark>';
      i = idx + needle.length;
    }
    return out + esc(s.slice(i));
  }

  function fmtDuration(ms) {
    ms = Number(ms) || 0;
    if (ms < 1000) return ms + ' ms';
    const s = Math.floor(ms / 1000);
    if (s < 60) return s + ' s';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm ' + (s % 60) + 's';
    const h = Math.floor(m / 60);
    return h + 'h ' + (m % 60) + 'm';
  }

  function fmtTime(v) {
    if (v == null || v === '') return '—';
    let d;
    if (typeof v === 'number') d = new Date(v < 1e12 ? v * 1000 : v);
    else d = new Date(v);
    if (isNaN(d.getTime())) return String(v);
    const p = (n, l = 2) => String(n).padStart(l, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function fmtClock(v) {
    if (v == null || v === '') return '';
    let d;
    if (typeof v === 'number') d = new Date(v < 1e12 ? v * 1000 : v);
    else d = new Date(v);
    if (isNaN(d.getTime())) return String(v);
    return d.toTimeString().slice(0, 8);
  }

  function liveDuration(run) {
    if (!run) return '—';
    if (run.durationMs != null) return fmtDuration(run.durationMs);
    if (run.status === 'running' && run.startTime) {
      const st = typeof run.startTime === 'number'
        ? (run.startTime < 1e12 ? run.startTime * 1000 : run.startTime)
        : new Date(run.startTime).getTime();
      if (!isNaN(st)) return fmtDuration(Date.now() - st) + ' ▲';
    }
    return '—';
  }

  // ---------- 通用时间/提示/复制 ----------
  /** 统一时间解析：数字（秒或毫秒）或 ISO 字符串 → 毫秒时间戳；无法解析返回 null。 */
  function toMs(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return Number.isFinite(v) ? (v < 1e12 ? v * 1000 : v) : null;
    const s = String(v).trim();
    if (!s) return null;
    if (/^\d+(\.\d+)?$/.test(s)) {
      const n = Number(s);
      return n < 1e12 ? n * 1000 : n;
    }
    const t = new Date(s).getTime();
    return isNaN(t) ? null : t;
  }

  let toastTimer = null;
  function toast(msg, bad) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.style.background = bad ? '#8b1f1a' : '#1f6feb';
    toastEl.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600);
  }

  // ---------- 受限 iframe 安全降级：确认框 / 提示框 ----------
  /** 是否被宿主嵌在 iframe 里（Sidecar 面板）。跨域访问 window.top 会抛错，按「受限」处理。 */
  function inRestrictedFrame() {
    try { return window.self !== window.top; } catch { return true; }
  }

  /** 页内确认弹层（零依赖）：返回 Promise<boolean>，Esc = 取消，Enter = 确定。 */
  function modalConfirm(message) {
    return new Promise((resolve) => {
      const mask = document.createElement('div');
      mask.className = 'modal-mask';
      mask.innerHTML =
        '<div class="modal" role="dialog" aria-modal="true" aria-label="请确认">' +
          '<div class="modal-title">请确认</div>' +
          '<div class="modal-body"></div>' +
          '<div class="modal-ops">' +
            '<button type="button" class="modal-cancel">取消</button>' +
            '<button type="button" class="modal-ok">确定</button>' +
          '</div>' +
        '</div>';
      mask.querySelector('.modal-body').textContent = message;
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        document.removeEventListener('keydown', onKey, true);
        mask.remove();
        resolve(v);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); finish(false); }
        else if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      };
      mask.querySelector('.modal-ok').addEventListener('click', () => finish(true));
      mask.querySelector('.modal-cancel').addEventListener('click', () => finish(false));
      mask.addEventListener('click', (e) => { if (e.target === mask) finish(false); });
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(mask);
      mask.querySelector('.modal-ok').focus();
    });
  }

  /**
   * 安全确认：受限 iframe / Sidecar 面板里 confirm() 常被宿主静默拦截，
   * 此时改用页内弹层；原生 confirm 抛错也降级，绝不产生未捕获异常。
   */
  async function safeConfirm(message) {
    if (IS_SIDECAR || inRestrictedFrame()) return modalConfirm(message);
    try {
      const r = window.confirm(message);
      if (typeof r === 'boolean') return r;
    } catch {
      return modalConfirm(message);
    }
    return modalConfirm(message);
  }

  /** 安全提示：alert 被拦截时只落到页内 toast，绝不产生未捕获异常。 */
  function safeAlert(message) {
    toast(message, true);
    if (IS_SIDECAR || inRestrictedFrame()) return;
    try { window.alert(message); } catch { /* 被拦截：已由 toast 提示 */ }
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* 回退到 execCommand */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand && document.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch { return false; }
  }

  // ---------- 桌面通知 ----------
  const NOTIFY_KEY = 'dsh_notify_enabled';
  const NOTIFY_TERMINAL = new Set(['done', 'error', 'timeout_thinking', 'timeout_idle', 'interrupted']);
  const TIMEOUT_EXIT_CODE = { timeout_thinking: 125, timeout_idle: 124 };

  function notifySupported() {
    return typeof window !== 'undefined' && 'Notification' in window;
  }

  function loadNotifyPref() {
    try { state.notifyEnabled = localStorage.getItem(NOTIFY_KEY) === '1'; }
    catch { state.notifyEnabled = false; }
  }

  function saveNotifyPref() {
    try { localStorage.setItem(NOTIFY_KEY, state.notifyEnabled ? '1' : '0'); }
    catch { /* 隐私模式等场景忽略 */ }
  }

  function renderNotifyBtn() {
    const b = $('notifyBtn');
    if (!b) return;
    const on = !!state.notifyEnabled;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    const sw = b.querySelector('.mi-switch');
    if (sw) sw.classList.toggle('on', on);
    const label = b.querySelector('.mi-label');
    if (label) label.textContent = on ? '桌面通知 · 已开启' : '桌面通知';
    b.title = on
      ? '桌面通知已开启：任务从运行中结束（完成/异常/超时/中断）时弹窗提醒（点击关闭）'
      : '桌面通知未开启：点击开启，任务从运行中结束（完成/异常/超时/中断）时弹窗提醒';
  }

  /** 开启通知前确认浏览器权限；授予返回 true。 */
  async function ensureNotifyPermission() {
    if (!notifySupported()) {
      toast('当前浏览器不支持桌面通知', true);
      return false;
    }
    if (Notification.permission === 'granted') return true;
    if (Notification.permission === 'denied') {
      toast('浏览器已禁止本站通知，请在浏览器站点设置中允许通知', true);
      return false;
    }
    try {
      const res = await Notification.requestPermission();
      if (res === 'granted') return true;
      if (res === 'denied') {
        toast('通知权限已被拒绝，请在浏览器站点设置中允许通知', true);
      } else {
        toast('未授予通知权限，任务结束时不会弹窗', true);
      }
      return false;
    } catch (e) {
      toast('请求通知权限失败：' + e.message, true);
      return false;
    }
  }

  async function toggleNotify() {
    if (state.notifyEnabled) {
      state.notifyEnabled = false;
      saveNotifyPref();
      renderNotifyBtn();
      toast('🔕 已关闭桌面通知');
      return;
    }
    const granted = await ensureNotifyPermission();
    state.notifyEnabled = granted;
    saveNotifyPref();
    renderNotifyBtn();
    if (granted) toast('🔔 已开启桌面通知：任务结束时会提醒');
  }

  /** 优先用 durationMs，其次 endTime - startTime，最后 running 的实时耗时。 */
  function runDurationMs(r) {
    if (!r) return null;
    const d = Number(r.durationMs);
    if (r.durationMs != null && Number.isFinite(d)) return Math.max(0, d);
    const st = toMs(r.startTime);
    const en = toMs(r.endTime);
    if (st != null && en != null && en >= st) return en - st;
    if (st != null && r.status === 'running') return Math.max(0, Date.now() - st);
    return null;
  }

  function notifyTitleFor(r) {
    switch (r.status) {
      case 'done': return 'DSH 任务已完成';
      case 'error': return 'DSH 任务异常';
      case 'interrupted': return 'DSH 任务已中断';
      case 'timeout_thinking':
      case 'timeout_idle': {
        const base = r.status === 'timeout_thinking' ? 'DSH 思考超时' : 'DSH 空闲超时';
        const raw = r.exitCode != null ? Number(r.exitCode) : TIMEOUT_EXIT_CODE[r.status];
        return Number.isFinite(raw) ? base + '(' + raw + ')' : base;
      }
      default: return '';
    }
  }

  function notifyBodyFor(r) {
    const name = (r.title && String(r.title).trim()) || r.model || r.provider || r.runId || '未命名任务';
    const ms = runDurationMs(r);
    let body = name + (ms != null ? ' · 耗时 ' + fmtDuration(ms) : '');
    // P2：异常/超时/中断时把后端返回的 errorReason 追加到通知正文末尾
    const reason = errorReasonOf(r);
    if (reason) body += '\n原因：' + reason;
    return body;
  }

  function showRunNotification(r) {
    if (!r || !r.runId || !state.notifyEnabled) return;
    if (!notifySupported() || Notification.permission !== 'granted') return;
    const title = notifyTitleFor(r);
    if (!title) return;
    try {
      const n = new Notification(title, { body: notifyBodyFor(r), tag: 'dsh-run-' + r.runId });
      n.onclick = () => {
        try { window.focus(); } catch { /* 忽略 */ }
        try { n.close(); } catch { /* 忽略 */ }
        gotoRun(r.runId);
      };
    } catch (e) {
      console.warn('[notify] 桌面通知创建失败：', e);
    }
  }

  /** 对比 runId → status 快照：首次仅记录基线；running → 终态 才提醒。 */
  function trackRunStatuses(runs) {
    const list = Array.isArray(runs) ? runs : [];
    const initial = !state.statusSnapshotReady;
    const transitions = [];
    for (const r of list) {
      if (!r || !r.runId) continue;
      const prev = state.statusSnapshot.get(r.runId);
      if (!initial && prev === 'running' && NOTIFY_TERMINAL.has(r.status)) transitions.push(r);
      state.statusSnapshot.set(r.runId, r.status);
    }
    const present = new Set(list.map((r) => r && r.runId).filter(Boolean));
    for (const id of [...state.statusSnapshot.keys()]) {
      if (!present.has(id)) state.statusSnapshot.delete(id);
    }
    state.statusSnapshotReady = true;
    if (!initial) transitions.forEach(showRunNotification);
  }

  // ---------- 主题切换：Apple 极简白 / 液态玻璃黑 ----------
  const THEME_KEY = 'dsh_theme';

  /** 当前主题：以 <html data-theme> 为准，默认 light。 */
  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  }

  /** 顶部主题按钮文案：显示「点击后将切换到的主题」。 */
  function renderThemeBtn() {
    const b = $('themeBtn');
    if (!b) return;
    const dark = currentTheme() === 'dark';
    b.textContent = dark ? '☀' : '☾';
    b.title = dark
      ? '当前：Apple Pro 液态玻璃深色 · 点击切换到极简白'
      : '当前：Apple 极简浅色 · 点击切换到液态玻璃深色';
    b.setAttribute('aria-label', b.title);
    b.setAttribute('aria-pressed', dark ? 'true' : 'false');
  }

  /** 应用主题；persist=true 时写入 localStorage（切换按钮用）。 */
  function applyTheme(theme, persist) {
    const t = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', t);
    if (persist) {
      try { localStorage.setItem(THEME_KEY, t); }
      catch { /* 隐私模式等场景忽略 */ }
    }
    renderThemeBtn();
  }

  function toggleTheme() {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    applyTheme(next, true);
    toast(next === 'dark' ? '🌙 已切换到液态玻璃深色' : '☀️ 已切换到 Apple 极简浅色');
  }

  // ---------- 涉及文件：从 tool_call 事件自动汇总 ----------
  const OP_ORDER = ['read', 'edit', 'write'];
  const OP_META = {
    read: { cls: 'read', label: '读' },
    edit: { cls: 'edit', label: '改' },
    write: { cls: 'write', label: '写' },
  };
  const TOOL_OP_ALIAS = {
    read: 'read', read_file: 'read', readfile: 'read', read_file_content: 'read',
    edit: 'edit', edit_file: 'edit', editfile: 'edit', multi_edit: 'edit', multiedit: 'edit', apply_patch: 'edit', str_replace_editor: 'edit',
    write: 'write', write_file: 'write', writefile: 'write', create_file: 'write',
  };
  const PATH_KEYS = ['input.file_path', 'input.filePath', 'input.path', 'input.file', 'file_path', 'filePath', 'path', 'file'];

  /** 工具名 → 读 / 改 / 写（大小写不敏感，兼容 read|Read|read_file|mcp__fs__read 等写法）。 */
  function normOp(name) {
    if (name == null) return null;
    let s = String(name).trim().toLowerCase();
    if (!s) return null;
    if (s.includes('__')) s = s.slice(s.lastIndexOf('__') + 2);
    return TOOL_OP_ALIAS[s] || null;
  }

  function deepGet(obj, path) {
    let cur = obj;
    for (const seg of String(path).split('.')) {
      if (cur == null || typeof cur !== 'object') return undefined;
      cur = cur[seg];
    }
    return cur;
  }

  /** 字符串形式的 arguments 也能解析；非对象返回 null。 */
  function asObject(v) {
    if (v == null) return null;
    if (typeof v === 'object') return v;
    if (typeof v === 'string') {
      const t = v.trim();
      if (!t || (t[0] !== '{' && t[0] !== '[')) return null;
      try {
        const o = JSON.parse(t);
        return o && typeof o === 'object' ? o : null;
      } catch { return null; }
    }
    return null;
  }

  /** 单条事件 → { op, path }；非工具调用或没有路径时返回 null。 */
  function extractFileOp(ev) {
    const d = ev && ev.data;
    if (!d || typeof d !== 'object') return null;
    const type = extractType(ev);
    if (type !== 'tool_call' && type !== 'tool_use' && type !== 'tool-call') return null;
    const op = normOp(pick(d, TOOL_KEYS)) || normOp(deepGet(d, 'input.name')) || normOp(deepGet(d, 'input.tool'));
    if (!op) return null;

    let file = null;
    for (const k of PATH_KEYS) {
      const v = deepGet(d, k);
      if (typeof v === 'string' && v.trim()) { file = v.trim(); break; }
    }
    if (!file) {
      const input = asObject(d.input) || asObject(d.arguments) || asObject(d.args) || asObject(d.parameters);
      if (input) {
        for (const k of ['file_path', 'filePath', 'path', 'file']) {
          const v = input[k];
          if (typeof v === 'string' && v.trim()) { file = v.trim(); break; }
        }
      }
    }
    if (!file) return null;
    return { op, path: file };
  }

  /** 按路径聚合去重（Windows 路径大小写不敏感），返回按调用次数倒序的列表。 */
  function collectFileOps(events) {
    const map = new Map();
    for (const ev of events || []) {
      const hit = extractFileOp(ev);
      if (!hit) continue;
      const key = hit.path.replace(/\\/g, '/').toLowerCase();
      let entry = map.get(key);
      if (!entry) {
        entry = { path: hit.path, ops: new Set(), count: 0 };
        map.set(key, entry);
      }
      entry.ops.add(hit.op);
      entry.count += 1;
    }
    const rank = (e) => OP_ORDER.reduce((acc, op, i) => (e.ops.has(op) ? Math.min(acc, i) : acc), 9);
    return [...map.values()].sort((a, b) =>
      b.count - a.count || rank(a) - rank(b) || a.path.localeCompare(b.path));
  }

  function renderFiles() {
    const r = state.runs.find((x) => x.runId === state.selectedId);
    if (!r) { fileListEl.innerHTML = ''; evCountEl.textContent = ''; return; }
    if (state.eventsError) {
      fileListEl.innerHTML = '<div class="empty" style="font-size:12px">' + esc(state.eventsError) + '</div>';
      evCountEl.textContent = '';
      return;
    }
    const rows = collectFileOps(state.events);
    evCountEl.textContent = rows.length ? rows.length + ' 个文件' : '';
    if (!rows.length) {
      fileListEl.innerHTML = '<div class="empty" style="font-size:12px">' +
        (state.events.length
          ? '当前任务的工具调用中没有可识别的文件操作'
          : (r.status === 'running' ? '等待事件…' : '该任务没有记录事件')) + '</div>';
      return;
    }
    const totalCalls = rows.reduce((n, x) => n + x.count, 0);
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

  // ---------- 并发时间轴（泳道） ----------
  const SWIM_MAX = 15;

  /** 最近 15 次任务，附带 [start, end] 毫秒区间；running 的 end 跟随当前时间。 */
  function swimRows() {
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
  function maxConcurrencyOf(rows) {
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

  function renderSwimlane() {
    emptyAllEl.classList.add('hidden');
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
    const avgDur = rows.reduce((n, x) => n + Math.max(0, x.end - x.start), 0) / rows.length;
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
      const modelShort = msSplitModel(modelName).short || modelName;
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
      return '<div class="sw-row' + (r.runId === state.selectedId ? ' selected' : '') + '" data-id="' + esc(r.runId) + '">' +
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
            'title="' + esc(tip) + '">' +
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
      '<div class="sw-kpi sw-kpi--blue"><div class="sw-kpi-label"><i></i>展示任务</div>' +
        '<div class="sw-kpi-value">' + rows.length + '<span>个</span></div></div>' +
      '<div class="sw-kpi sw-kpi--green"><div class="sw-kpi-label"><i></i>时间跨度</div>' +
        '<div class="sw-kpi-value">' + esc(fmtDuration(span)) + '</div></div>' +
      '<div class="sw-kpi sw-kpi--amber"><div class="sw-kpi-label"><i></i>峰值并发</div>' +
        '<div class="sw-kpi-value">' + (maxConcurrency > 1 ? '⚡ ' + maxConcurrency + '<span>路并发</span>' : maxConcurrency + '<span>路</span>') + '</div></div>' +
      '<div class="sw-kpi sw-kpi--purple"><div class="sw-kpi-label"><i></i>平均耗时</div>' +
        '<div class="sw-kpi-value">' + esc(fmtDuration(avgDur)) + '</div></div>' +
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
      el.addEventListener('click', () => { gotoRun(el.dataset.id); });
    });
  }

  // ---------- 模型性能统计 ----------
  /** 按 model 聚合：运行次数 / 成功 / 异常 / 平均耗时 / 总 Token / 平均缓存命中率。 */
  function modelAggregates() {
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

  function renderModelStats() {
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

    const tbody = sorted.map((x) => {
      const parts = msSplitModel(x.model);
      const rate = x.runs ? Math.round((x.ok / x.runs) * 100) + '%' : '—';
      const cacheTxt = x.cacheN ? Math.round((x.cacheSum / x.cacheN) * 100) + '%' : '—';
      return '<tr data-model="' + esc(x.model) + '" title="点击按该模型过滤左侧列表">' +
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

    const cards = sorted.map((x) => {
      const parts = msSplitModel(x.model);
      const rate = x.runs ? Math.round((x.ok / x.runs) * 100) + '%' : '—';
      const cacheTxt = x.cacheN ? Math.round((x.cacheSum / x.cacheN) * 100) + '%' : '—';
      return '<div class="ms-card" data-model="' + esc(x.model) + '" title="点击按该模型过滤左侧列表">' +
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
      '<div class="ms-table-card"><table class="ms-table"><thead>' + thead + '</thead><tbody>' + tbody + '</tbody></table></div>' +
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
      el.addEventListener('click', () => applyModelFilter(el.dataset.model));
    });
  }

  /** 模型行点击 → 回详情视图，并把模型名填入左侧搜索框过滤。 */
  function applyModelFilter(model) {
    if (!model) return;
    state.runQuery = model;
    if (runSearchEl) runSearchEl.value = model;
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

  // ---------- Token 统计 ----------
  function fmtTokens(n) {
    n = Number(n) || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
    return String(n);
  }
  const isStalled = (r) => r && r.status === 'running' && r.stalled === true;

  /** 归一化缓存命中率：后端（server.mjs）返回的已是 0–100 整数百分比（如 87），仅兼容 0–1 的小数写法。返回 0–100 数值；无效返回 null。 */
  function pctValue(rate) {
    if (rate == null || rate === '') return null;
    const n = Number(rate);
    if (!Number.isFinite(n)) return null;
    return n > 0 && n <= 1 ? n * 100 : n;
  }

  /** 统一缓存命中率展示（卡片 / 顶栏胶囊 / 导出 .md / 模型统计表共用）：87 → "87%"，0.87 → "87%"；无效返回 null。 */
  function fmtPct(rate) {
    const v = pctValue(rate);
    return v == null ? null : Math.round(v) + '%';
  }

  /** 仅当用量里存在真实 Token 时才算有用量；0 Token 的失败任务不展示 Token 块。 */
  function hasUsage(u) {
    return !!(u && typeof u === 'object' && (
      (Number(u.totalTokens) || 0) > 0 ||
      (Number(u.inputTokens) || 0) > 0 ||
      (Number(u.outputTokens) || 0) > 0 ||
      (Number(u.cacheReadTokens) || 0) > 0
    ));
  }

  // ---------- Kill Switch ----------
  async function killRun(id, skipConfirm) {
    if (!id) return;
    if (!skipConfirm) {
      const ok = await safeConfirm('确定要停止任务 ' + id + ' 吗？该进程将被终止，状态标记为「已中断」。');
      if (!ok) return;
    }
    const btn = $('killBtn');
    btn.disabled = true;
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
      btn.disabled = false;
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

  async function cleanupHistory(skipConfirm) {
    const keep = state.cleanupKeep;
    if (!skipConfirm) {
      const ok = await safeConfirm(
        '确定清理历史记录？\n\n将只保留最近 ' + keep + ' 条任务，其余记录将被永久删除（不可恢复）。');
      if (!ok) return;
    }
    const btn = $('cleanupBtn');
    btn.disabled = true;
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
      btn.disabled = false;
    }
  }

  // ---------- 事件字段兼容提取 ----------
  function pick(obj, keys) {
    if (!obj || typeof obj !== 'object') return undefined;
    for (const k of keys) {
      if (obj[k] !== undefined && obj[k] !== null) {
        const v = obj[k];
        if (typeof v !== 'object' || Array.isArray(v)) return v;
      }
    }
    return undefined;
  }

  function toText(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    try { return JSON.stringify(v, null, 2); } catch { return String(v); }
  }

  const TOOL_KEYS = ['tool', 'name', 'toolName', 'tool_name', 'function.name', 'fn'];

  function extractType(ev) {
    const d = ev.data || {};
    const t = pick(d, ['type', 'event', 'kind', 'event_type', 'role']);
    if (t) return String(t);
    if (pick(d, TOOL_KEYS) && (d.input || d.arguments || d.args || d.parameters)) return 'tool_call';
    if (pick(d, ['output', 'result', 'stdout', 'stderr', 'return']) !== undefined) return 'tool_result';
    if (pick(d, ['text', 'content', 'message']) !== undefined) return 'message';
    return 'raw';
  }

  function extractTimestamp(ev) {
    const d = ev.data || {};
    return pick(d, ['timestamp', 'ts', 'time', 'created_at', 'createdAt', 'datetime']);
  }

  function contentToText(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (Array.isArray(v)) return v.map(contentToText).filter(Boolean).join('\n');
    if (typeof v === 'object') {
      const inner = pick(v, ['text', 'content', 'message', 'value', 'output']);
      if (inner !== undefined) return contentToText(inner);
      try { return JSON.stringify(v); } catch { return String(v); }
    }
    return String(v);
  }

  function extractSummary(ev) {
    const d = ev.data || {};
    const type = extractType(ev);
    const text = contentToText(pick(d, ['text', 'content', 'message', 'summary', 'delta', 'thinking', 'reasoning']));
    const tool = pick(d, TOOL_KEYS);
    const cmd = pick(d, ['command', 'cmd', 'input.command', 'path', 'file_path', 'filePath', 'pattern', 'description']);

    switch (type) {
      case 'thinking':
        return text || contentToText(d) || '(空思考)';
      case 'tool_call':
        if (tool) {
          const arg = pick(d, ['arguments', 'args', 'input', 'parameters']);
          const argText = arg == null ? '' : (typeof arg === 'string' ? arg : toText(arg));
          return '⚙ ' + tool + (argText ? '  ' + argText : '');
        }
        return text || cmd || contentToText(d);
      case 'tool_result':
        if (tool) return '↳ ' + tool + '  ' + (text || contentToText(pick(d, ['output', 'result'])) || '');
        return text || contentToText(pick(d, ['output', 'result', 'stdout', 'stderr'])) || contentToText(d);
      case 'error':
        return '✖ ' + (text || contentToText(pick(d, ['error', 'message', 'err'])) || contentToText(d));
      case 'message':
      case 'assistant':
        return text || contentToText(d);
      default:
        return text || contentToText(d) || '(无摘要)';
    }
  }

  function matchTypeFilter(type) {
    const f = state.typeFilter;
    if (f === 'all') return true;
    if (f === 'thinking') return type === 'thinking' || type === 'reasoning';
    if (f === 'tool') return type === 'tool_call' || type === 'tool_result' || type === 'command' || type === 'tool';
    if (f === 'message') return type === 'message' || type === 'assistant' || type === 'user' || type === 'system';
    if (f === 'error') return type === 'error' || type === 'timeout' || type === 'warning';
    return true;
  }

  /** 事件搜索命中：事件类型 / 摘要 / 原始 JSON 文本。 */
  function matchEventQuery(ev, q) {
    if (!q) return true;
    const needle = q.toLowerCase();
    if (String(extractType(ev)).toLowerCase().includes(needle)) return true;
    if (String(extractSummary(ev)).toLowerCase().includes(needle)) return true;
    let raw;
    try { raw = ev.data != null ? JSON.stringify(ev.data) : String(ev.raw ?? ''); }
    catch { raw = toText(ev.data); }
    return String(raw).toLowerCase().includes(needle);
  }

  /** 左侧列表命中：标题 / 模型 / runId / 工作目录 / 异常原因。 */
  function matchRunQuery(r, q) {
    if (!q) return true;
    const hay = [r.title, r.model, r.runId, r.workDir, errorReasonOf(r)]
      .filter((v) => v != null && v !== '').join('\n').toLowerCase();
    return hay.includes(q.toLowerCase());
  }

  // ---------- edit 工具调用 → 行级 Diff 预览 ----------
  const DIFF_PREVIEW_LINES = 40;
  const DIFF_MAX_CELLS = 250000;

  /** tool_call 且工具名含 edit、入参同时有字符串 old_string / new_string 时返回 { oldStr, newStr, tool }。 */
  function extractEditDiff(ev) {
    const d = ev && ev.data;
    if (!d || typeof d !== 'object') return null;
    const type = extractType(ev);
    if (type !== 'tool_call' && type !== 'tool_use' && type !== 'tool-call') return null;
    const tool = pick(d, TOOL_KEYS) || deepGet(d, 'input.name') || deepGet(d, 'input.tool');
    if (!tool || !String(tool).toLowerCase().includes('edit')) return null;
    const input = asObject(d.input) || asObject(d.arguments) || asObject(d.args) || asObject(d.parameters) || d;
    const oldStr = input.old_string;
    const newStr = input.new_string;
    if (typeof oldStr !== 'string' || typeof newStr !== 'string') return null;
    return { oldStr, newStr, tool: String(tool) };
  }

  /** 行级 LCS diff → [{ k: 'ctx'|'add'|'del', t }]；超长时退化为「全删 + 全增」避免卡顿。 */
  function lineDiff(aText, bText) {
    const A = String(aText ?? '').split('\n');
    const B = String(bText ?? '').split('\n');
    const n = A.length;
    const m = B.length;
    const out = [];
    if (n * m > DIFF_MAX_CELLS) {
      for (const t of A) out.push({ k: 'del', t });
      for (const t of B) out.push({ k: 'add', t });
      return out;
    }
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] = A[i] === B[j]
          ? dp[(i + 1) * w + j + 1] + 1
          : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (A[i] === B[j]) { out.push({ k: 'ctx', t: A[i] }); i++; j++; }
      else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { out.push({ k: 'del', t: A[i] }); i++; }
      else { out.push({ k: 'add', t: B[j] }); j++; }
    }
    while (i < n) out.push({ k: 'del', t: A[i++] });
    while (j < m) out.push({ k: 'add', t: B[j++] });
    return out;
  }

  function diffRowHtml(row) {
    const sign = row.k === 'add' ? '+' : (row.k === 'del' ? '-' : ' ');
    return '<div class="dl ' + row.k + '">' +
      '<span class="dl-m">' + sign + '</span>' +
      '<span class="dl-t">' + esc(row.t) + '</span>' +
      '</div>';
  }

  /** 把 diff 预览块挂到事件卡片上（默认最多展示前 40 行，可展开全部 / 折叠）。 */
  function buildDiffBlock(diff) {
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

  // ---------- 事件去噪 / 工具调用成对合并 ----------
  /** 纯生命周期心跳：session 事件，或无错误信息、phase 属于 turn/step 边界的 status 事件。 */
  function isHeartbeatEvent(ev) {
    const d = (ev && ev.data) || {};
    const type = String(pick(d, ['type', 'event', 'kind', 'event_type']) || '').toLowerCase();
    if (type === 'session') return true;
    if (type === 'status') {
      const phase = String(pick(d, ['phase']) || '');
      if (!HEARTBEAT_PHASES.has(phase)) return false;
      // 带错误 / 异常信息的 status 不算纯心跳
      const errish = pick(d, ['error', 'errorReason', 'err', 'message', 'reason']);
      return errish == null || !String(errish).trim();
    }
    return false;
  }

  /** 工具名（兼容 tool / name / tool_name / function.name）。 */
  function toolNameOf(ev) {
    const d = (ev && ev.data) || {};
    const t = pick(d, TOOL_KEYS) || deepGet(d, 'input.name') || deepGet(d, 'input.tool');
    return t == null ? '' : String(t);
  }

  /** 工具入参对象（兼容 input / arguments / args / parameters，字符串 JSON 也解析）。 */
  function toolInputOf(ev) {
    const d = (ev && ev.data) || {};
    return asObject(d.input) || asObject(d.arguments) || asObject(d.args) || asObject(d.parameters) || null;
  }

  /** callId（兼容 callId / call_id / toolCallId / id）。 */
  function callIdOf(ev) {
    const d = (ev && ev.data) || {};
    const v = pick(d, ['callId', 'call_id', 'toolCallId', 'tool_call_id', 'toolUseId', 'id']);
    return v == null ? '' : String(v).trim();
  }

  /**
   * 工具分类：终端 / 改文件 / 搜索 / 读文件 / 通用。
   * 按名称切词后整段匹配，避免 "tools_list" 里的 ls、"target" 里的 rg 这类子串误判；
   * todo_write 这类「写列表但不动文件」的工具归为通用。
   */
  function toolKindOf(name) {
    const segs = String(name || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const has = (...keys) => segs.some((sg) => keys.includes(sg));
    if (has('pwsh', 'powershell', 'bash', 'sh', 'shell', 'zsh', 'cmd', 'terminal', 'exec', 'command', 'run', 'execute')) {
      return { key: 'terminal', ico: '⌘', cls: '' };
    }
    if (has('todo', 'plan', 'task', 'job', 'agent', 'skill', 'notify')) {
      return { key: 'generic', ico: '⚙', cls: '' };
    }
    if (has('edit', 'write', 'patch', 'replace', 'update', 'multiedit', 'insert', 'apply', 'create', 'mkdir')) {
      return { key: 'edit', ico: '✎', cls: 'i-edit' };
    }
    if (has('grep', 'search', 'find', 'glob', 'ripgrep', 'rg', 'query', 'scan', 'lookup')) {
      return { key: 'search', ico: '⌕', cls: 'i-search' };
    }
    if (has('read', 'cat', 'view', 'open', 'head', 'tail', 'file', 'files', 'notebook', 'image')) {
      return { key: 'read', ico: '📄', cls: 'i-file' };
    }
    return { key: 'generic', ico: '⚙', cls: '' };
  }

  /** 卡片折叠态摘要：命令前 60 字 / 目标文件名 / 搜索 pattern。 */
  function toolSummaryOf(name, input) {
    const kind = toolKindOf(name).key;
    const o = input || {};
    const cut = (v, n) => {
      let s = typeof v === 'string' ? v : toText(v);
      s = s.replace(/\r?\n/g, ' ⏎ ').replace(/\s+/g, ' ').trim();
      return s.length > n ? s.slice(0, n) + '…' : s;
    };
    if (kind === 'terminal') {
      const cmd = o.command || o.cmd || o.script || o.input || o.description;
      if (cmd) return { text: cut(cmd, 60), mono: true };
      return { text: '', mono: true };
    }
    if (kind === 'search') {
      const p = o.pattern || o.query || o.glob || o.regex || o.search;
      if (p) return { text: cut(p, 60), mono: true };
      return { text: '', mono: true };
    }
    const file = o.file_path || o.filePath || o.path || o.file || o.notebook_path;
    if (file) {
      const base = String(file).replace(/\\/g, '/').split('/').filter(Boolean);
      return { text: cut(base.slice(-2).join('/'), 60), mono: true, full: String(file) };
    }
    const p = o.pattern || o.query || o.url || o.description;
    if (p) return { text: cut(p, 60), mono: false };
    const first = Object.keys(o)[0];
    if (first) return { text: cut(first + ': ' + toText(o[first]), 60), mono: false };
    return { text: '', mono: false };
  }

  /** tool_result 是否失败：status 非 completed，或带 error 字段 / 文本以 Error 开头。 */
  function isFailedResult(ev) {
    const d = (ev && ev.data) || {};
    const st = pick(d, ['status', 'state']);
    if (st != null && String(st).toLowerCase() !== 'completed' && String(st).toLowerCase() !== 'ok' && String(st).toLowerCase() !== 'success') return true;
    if (d.error) return true;
    const out = toText(pick(d, ['result', 'output', 'stdout', 'stderr', 'content'])).trim();
    return /^(error|exception|failed|fatal)/i.test(out);
  }

  /**
   * 把事件流聚合为可渲染条目：
   * - 同 callId 的 tool_call + tool_result → { kind:'step' }
   * - 未配对的 tool_call → { kind:'step', result:null }（执行中）
   * - thinking → { kind:'think' }；text/final/message → { kind:'say' }
   * - 其它 → { kind:'raw' }
   */
  function buildEventItems(events) {
    const list = Array.isArray(events) ? events : [];
    const resultByCall = new Map();
    for (const ev of list) {
      const type = extractType(ev).toLowerCase();
      if (type === 'tool_result' || type === 'tool-result' || type === 'toolresult') {
        const cid = callIdOf(ev);
        if (cid && !resultByCall.has(cid)) resultByCall.set(cid, ev);
      }
    }
    const usedResults = new Set();
    const items = [];
    for (const ev of list) {
      const type = extractType(ev).toLowerCase();
      const isCall = type === 'tool_call' || type === 'tool-call' || type === 'tool_use' || type === 'tool-use';
      const isResult = type === 'tool_result' || type === 'toolresult';
      if (isCall) {
        const cid = callIdOf(ev);
        const res = cid ? (resultByCall.get(cid) || null) : null;
        if (res) usedResults.add(cid);
        items.push({ kind: 'step', call: ev, result: res, callId: cid, type: 'tool_call' });
        continue;
      }
      if (isResult) {
        const cid = callIdOf(ev);
        if (cid && usedResults.has(cid)) continue; // 已并入步骤卡
        items.push({ kind: 'raw', ev, type });
        continue;
      }
      if (type === 'thinking' || type === 'reasoning') {
        items.push({ kind: 'think', ev, type: 'thinking' });
        continue;
      }
      if (type === 'text' || type === 'final' || type === 'message' || type === 'assistant') {
        items.push({ kind: 'say', ev, type, final: type === 'final' });
        continue;
      }
      items.push({ kind: 'raw', ev, type });
    }
    return items;
  }

  /** 条目是否被「类型筛选」命中。 */
  function itemMatchesType(item) {
    const f = state.typeFilter;
    if (f === 'all') return true;
    if (item.kind === 'step') return f === 'tool';
    if (item.kind === 'think') return f === 'thinking';
    if (item.kind === 'say') {
      if (f === 'message') return true;
      return item.type === 'error';
    }
    return matchTypeFilter(item.type);
  }

  /** 条目是否被「关键词」命中（任一成员命中即算）。 */
  function itemMatchesQuery(item, q) {
    if (!q) return true;
    if (item.kind === 'step') {
      return matchEventQuery(item.call, q) || (item.result ? matchEventQuery(item.result, q) : false);
    }
    return matchEventQuery(item.ev, q);
  }

  /** 条目内的成员事件（用于心跳过滤判定）。 */
  function itemEventList(item) {
    if (item.kind === 'step') return item.result ? [item.call, item.result] : [item.call];
    return [item.ev];
  }

  /** 模型短名：去掉 workbuddy/ openai/ anthropic/ 这类供应商前缀，保留可辨识尾部。 */
  function modelShortName(m) {
    const raw = String(m || '').trim();
    if (!raw) return '';
    const s = raw.replace(/^[^/]+\//, ''); // 去掉 workbuddy/ 之类前缀
    return s.length > 26 ? s.slice(0, 25) + '…' : s;
  }

  /** 左侧卡片状态条配色 class（running / done / error / interrupted）。 */
  function runStatusClass(r) {
    const st = String((r && r.status) || '');
    if (st === 'running') return 's-running';
    if (st === 'done') return 's-done';
    if (isErrorStatus(st)) return 's-error';
    if (st === 'interrupted') return 's-interrupted';
    return 's-' + st;
  }

  // ---------- 多项目：项目名推导 / 稳定配色 / 筛选与分组 ----------
  const PROJECT_FILTER_KEY = 'dsh_project_filter';
  const GROUP_BY_PROJECT_KEY = 'dsh_group_by_project';
  const UNCLASSIFIED = '未分类';
  /** 高对比度项目调色板（蓝 / 紫 / 绿 / 青 / 琥珀 / 玫红），全部走 --dsh- 变量。 */
  const PROJECT_PALETTE = [
    'var(--dsh-blue)', 'var(--dsh-purple)', 'var(--dsh-green)',
    'var(--dsh-cyan)', 'var(--dsh-amber)', 'var(--dsh-rose)',
  ];

  /** 目录末级名：兼容 Windows 反斜杠 / POSIX 斜杠 / 末尾分隔符。 */
  function pathTail(p) {
    const s = String(p == null ? '' : p).trim().replace(/[\\/]+$/, '');
    if (!s) return '';
    const parts = s.split(/[\\/]+/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }

  /**
   * 项目名：优先取后端新增字段 run.projectName；
   * 旧后端未传时从 run.workDir 末级目录名兜底，前后端解耦、立即可用。
   */
  function projectNameOf(run) {
    if (!run) return UNCLASSIFIED;
    if (typeof run.projectName === 'string' && run.projectName.trim()) return run.projectName.trim();
    return pathTail(run.workDir) || UNCLASSIFIED;
  }

  /** 稳定项目色：项目名简单哈希 → 调色板固定取色（同名恒同色）。 */
  function projectColor(name) {
    const s = String(name == null ? '' : name);
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 1000003;
    return PROJECT_PALETTE[Math.abs(h) % PROJECT_PALETTE.length];
  }

  /** 统一取数：projectFilter === 'all' → 全量；否则仅该项目的 runs。 */
  function getProjectScopedRuns() {
    if (state.projectFilter === 'all') return state.runs;
    return state.runs.filter((r) => r && projectNameOf(r) === state.projectFilter);
  }

  const scopeName = () => (state.projectFilter === 'all' ? '全部项目' : state.projectFilter);
  const scopeHintHtml = () => '<span class="scope-hint">范围：' + esc(scopeName()) + '</span>';

  /** 项目聚合：任务数 / 运行中数 / 最近活跃；按任务数、最近活跃排序。 */
  function projectAggregates() {
    const map = new Map();
    for (const r of state.runs) {
      if (!r) continue;
      const name = projectNameOf(r);
      let a = map.get(name);
      if (!a) { a = { name, total: 0, running: 0, last: 0 }; map.set(name, a); }
      a.total++;
      if (r.status === 'running') a.running++;
      const t = Math.max(toMs(r.startTime) || 0, toMs(r.lastEventTime) || 0);
      if (t > a.last) a.last = t;
    }
    return [...map.values()].sort((a, b) => b.total - a.total || b.last - a.last || a.name.localeCompare(b.name));
  }

  /** 单枚项目胶囊：彩点（有 running 则呼吸脉冲）+ 名称 + 计数（+ 当前工作区 ★）。 */
  function projectPillHtml(value, label, count, running, isHost) {
    const isAll = value === 'all';
    const color = isAll ? 'var(--dsh-muted)' : projectColor(label);
    const title = isAll
      ? '全部项目 · ' + count + ' 个任务'
      : label + ' · ' + count + ' 个任务' + (running ? ' · ' + running + ' 个运行中' : '') + (isHost ? ' · 当前工作区' : '');
    return '<button class="proj-pill' + (state.projectFilter === value ? ' active' : '') + '" type="button"' +
        ' data-p="' + esc(value) + '" title="' + esc(title) + '">' +
      '<i class="proj-dot' + (running > 0 ? ' is-running' : '') + '" style="background:' + color + '"></i>' +
      '<span class="pp-name">' + esc(label) + '</span>' +
      '<span class="pp-count">' + esc(count) + '</span>' +
      (isHost ? '<span class="pp-star" title="当前工作区">★</span>' : '') +
    '</button>';
  }

  /** 项目胶囊栏：全部 (N) + 各项目；宿主当前工作区命中的项目加 ★ 并紧跟「全部」。
   *  项目数 > 4 时默认只显示前 3 个 + 「+N 更多」，点击原地展开/收起（不跳页）。 */
  const PROJ_COLLAPSED_COUNT = 3;
  function renderProjectBar() {
    if (!projectBarEl) return;
    const aggs = projectAggregates();
    // 持久化筛选项对应的项目已不存在（历史被清理）→ 回退「全部」
    if (state.projectFilter !== 'all' && !aggs.some((a) => a.name === state.projectFilter)) {
      state.projectFilter = 'all';
    }
    const ordered = aggs.slice();
    if (state.hostProject) {
      const i = ordered.findIndex((a) => a.name === state.hostProject);
      if (i > 0) ordered.unshift(ordered.splice(i, 1)[0]);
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
    projectBarEl.innerHTML = html;
    emitHook('afterRenderProjectBar');
  }

  function saveProjectFilter() {
    try { localStorage.setItem(PROJECT_FILTER_KEY, state.projectFilter); } catch { /* 隐私模式忽略 */ }
  }

  /** 切换项目筛选 → 刷新胶囊栏、列表、泳道与统计。 */
  function setProjectFilter(value) {
    state.projectFilter = value || 'all';
    saveProjectFilter();
    renderProjectBar();
    renderRuns();
    if (state.view === 'swimlane') renderSwimlane();
    else if (state.view === 'models') renderModelStats();
  }

  function saveGroupPref() {
    try { localStorage.setItem(GROUP_BY_PROJECT_KEY, state.groupByProject ? '1' : '0'); } catch { /* 隐私模式忽略 */ }
  }

  function syncGroupBtn() {
    if (!groupBtnEl) return;
    groupBtnEl.textContent = state.groupByProject ? '按项目' : '平铺';
    groupBtnEl.classList.toggle('active', state.groupByProject);
    groupBtnEl.title = state.groupByProject
      ? '当前：按项目分组（点击切回平铺列表）'
      : '当前：平铺列表（点击按项目分组）';
  }

  function toggleGroupByProject() {
    state.groupByProject = !state.groupByProject;
    saveGroupPref();
    syncGroupBtn();
    renderRuns();
    toast(state.groupByProject ? '已切换：按项目分组' : '已切换：平铺列表');
  }

  /** 启动时恢复项目筛选 / 分组偏好（localStorage）。 */
  function loadProjectPrefs() {
    try {
      const f = localStorage.getItem(PROJECT_FILTER_KEY);
      if (f) state.projectFilter = f;
      state.groupByProject = localStorage.getItem(GROUP_BY_PROJECT_KEY) === '1';
    } catch { /* 隐私模式忽略 */ }
    syncGroupBtn();
    renderProjectBar();
  }

  /** 宿主工作区 URI 列表 → 当前工作区目录名（取第一个工作区）。 */
  function setHostProjectFromUris(uris) {
    const list = Array.isArray(uris) ? uris : (typeof uris === 'string' ? [uris] : []);
    const first = list.find((u) => typeof u === 'string' && u.trim());
    const name = pathTail(first);
    if (!name || name === state.hostProject) return;
    state.hostProject = name;
    renderProjectBar();
  }

  /** Antigravity 预加载桥若提供 getWorkspaceUris / getWorkspaceFolders，则启动时主动取一次。 */
  function probeHostWorkspace() {
    const sc = window.sidecar;
    if (!sc) return;
    let fn = null;
    if (typeof sc.getWorkspaceUris === 'function') fn = () => sc.getWorkspaceUris();
    else if (typeof sc.getWorkspaceFolders === 'function') fn = () => sc.getWorkspaceFolders();
    if (!fn) return;
    try {
      const res = fn();
      if (res && typeof res.then === 'function') res.then((uris) => setHostProjectFromUris(uris)).catch(() => {});
      else setHostProjectFromUris(res);
    } catch { /* 宿主未实现，静默忽略 */ }
  }

  // ---------- 渲染：左侧列表 ----------
  /**
   * 单条任务卡（紧凑 3 行）。
   * showProj=true（选中「全部」且平铺模式）时，第 2 行模型名前加迷你彩色项目角标。
   */
  function runCardHtml(r, showProj) {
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
    const projBadge = showProj
      ? '<span class="run-proj" title="项目：' + esc(projName) + '" style="color:' + projectColor(projName) + '">' +
          '<i class="proj-dot" style="background:currentColor"></i>' + esc(projName) + '</span>'
      : '';
    // 第 3 行：迷你 Token / 缓存微条 + 右对齐事件数
    const miniRow =
      '<div class="run-mini">' +
        (hasU
          ? '<span class="mini-tok"><b>' + esc(fmtTokens(u.totalTokens)) + '</b> tok</span>' +
            (cachePct != null
              ? '<span class="mini-cache" title="缓存命中率 ' + esc(Math.round(cachePct) + '%') + '"><i style="width:' +
                Math.max(0, Math.min(100, cachePct)).toFixed(1) + '%"></i></span>' +
                '<span class="mini-tok">' + esc(Math.round(cachePct) + '%') + '</span>'
              : '')
          : '<span class="mini-tok" style="opacity:.7">无用量</span>') +
        '<span class="mini-ev">' + esc((r.eventCount ?? '—') + ' 事件') + '</span>' +
      '</div>';
    return '<div class="run ' + esc(statusBar) + sel + (stalled ? ' stalled' : '') + '" data-id="' + esc(r.runId) + '"' +
        (stalled ? ' title="疑似卡住（>60s 无新事件）"' : '') + '>' +
      // 第 1 行：标题 + 右侧迷你状态徽标
      '<div class="run-top">' +
        '<div class="run-title" title="' + esc(title + ' · ' + r.runId) + '">' + esc(title) + '</div>' +
        '<span class="badge status-' + esc(r.status) + '">' + esc(STATUS_LABEL[r.status] || r.status) + '</span>' +
      '</div>' +
      // 第 2 行：项目角标（可选）+ 模型短名 + 思考强度 + 右对齐耗时
      '<div class="run-row2">' +
        projBadge +
        '<span class="run-model" title="' + esc(r.model || '') + '">' + esc(shortModel || r.provider || '—') + '</span>' +
        (effort && effort !== 'off' ? '<span class="badge effort">' + esc(effort) + '</span>' : '') +
        '<span class="run-dur" data-dur="' + esc(r.runId) + '">' + esc(liveDuration(r)) + '</span>' +
      '</div>' +
      // 第 3 行：Token / 缓存微条 + 事件数
      miniRow +
      (stalled ? '<div class="run-err is-timeout" style="background:none;color:var(--dsh-amber-ink)">⚠ 疑似卡住（&gt;60s 无新事件）</div>' : '') +
      (reason ? '<div class="run-err' + reasonToneClass(r) + '" title="' + esc(reason) + '">✖ ' + esc(reason) + '</div>' : '') +
    '</div>';
  }

  function renderRuns() {
    renderProjectBar();
    const runs = getProjectScopedRuns();
    const q = state.runQuery;
    const filtered = runs.filter((r) => {
      if (state.onlyFailed && !isErrorStatus(r.status) && r.status !== 'interrupted') return false;
      if (!matchRunQuery(r, q)) return false;
      if (state.statusFilter === 'running') return r.status === 'running';
      if (state.statusFilter === 'error') return isErrorStatus(r.status);
      return true;
    });

    const sortKey = (r) => {
      const st = typeof r.startTime === 'number' ? r.startTime : new Date(r.startTime || 0).getTime();
      return isNaN(st) ? 0 : st;
    };
    filtered.sort((a, b) => sortKey(b) - sortKey(a));

    emptyAllEl.classList.toggle('hidden', state.runs.length > 0);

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
      el.addEventListener('click', () => selectRun(el.dataset.id));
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

  function tickTimers() {
    runListEl.querySelectorAll('[data-dur]').forEach((el) => {
      const r = state.runs.find((x) => x.runId === el.dataset.dur);
      if (r) el.textContent = liveDuration(r);
    });
    // 详情瘦身头部的耗时同步刷新（避免与秒级计时脱节）
    const strong = document.querySelectorAll('[data-dur-strong]');
    strong.forEach((el) => {
      const r = state.runs.find((x) => x.runId === el.dataset.durStrong);
      if (r) el.textContent = liveDuration(r);
    });
  }

  /** 计数微弹跳：移除 → 强制重排 → 重新挂类，animationend 后卸下，避免下一次轮询叠加。 */
  function bumpNumber(el) {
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

  function renderStats() {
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

  // ---------- 渲染：右侧 ----------
  /** 选中任务的异常原因横幅：有内容则完整展示（自动换行），无内容隐藏。 */
  function renderMetaError(r) {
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

  function renderMeta() {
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
  function syncMetaDrawer() {
    const btn = $('metaMoreBtn');
    const drawer = $('metaDrawer');
    if (btn) {
      btn.classList.toggle('open', state.metaDrawerOpen);
      btn.setAttribute('aria-expanded', state.metaDrawerOpen ? 'true' : 'false');
    }
    if (drawer) drawer.classList.toggle('open', state.metaDrawerOpen);
  }

  /** 切换详情抽屉。 */
  function toggleMetaDrawer() {
    state.metaDrawerOpen = !state.metaDrawerOpen;
    syncMetaDrawer();
  }

  // ---------- 渲染：事件条目（步骤卡 / 思考块 / 回复块 / 原始事件） ----------
  /** 步骤卡：tool_call + 同 callId 的 tool_result 合并为单卡，可展开看入参与输出。 */
  function buildStepCard(item, q) {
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
    const ts = extractTimestamp(item.call);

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
  function buildThinkCard(item, q) {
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
  function buildSayCard(item, q) {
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
  function buildRawCard(item, q) {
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
  function itemAnimKey(item, idx) {
    if (!item) return 'raw:' + idx;
    if (item.kind === 'step') return 'step:' + (item.callId || item.type + ':' + idx);
    const lineNo = item.ev && item.ev.lineNo != null ? item.ev.lineNo : idx;
    return (item.kind || 'raw') + ':' + lineNo;
  }

  function renderTimeline() {
    const r = state.runs.find((x) => x.runId === state.selectedId);
    const has = !!r;
    emptyRunEl.classList.toggle('hidden', has || state.runs.length === 0);
    timelineEl.classList.toggle('hidden', !has);
    if (!has) { timelineEl.innerHTML = ''; evCountEl.textContent = ''; return; }

    if (state.eventsError) {
      timelineEl.innerHTML = '<div class="empty" style="font-size:12px">' + esc(state.eventsError) + '</div>';
      evCountEl.textContent = '';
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
    if (hbOff && nonHb.length !== items.length) {
      evCountEl.textContent = '已过滤纯心跳 · 显示 ' + shownCount + ' / ' + rawCount + ' 条';
    } else {
      evCountEl.textContent = shownCount === rawCount ? rawCount + ' 条事件' : shownCount + ' / ' + rawCount + ' 条事件';
    }
    evCountEl.title = hbOff
      ? '已隐藏 session 与 turn/step 边界心跳，可在类型筛选栏勾选「显示心跳」查看'
      : '正在显示全部生命周期心跳事件';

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

  // ---------- 视图切换 ----------
  /* —— Vercel 滑动胶囊滑块：只初始化单行的三个容器（#typeFilters 窄屏可折行，刻意不加） —— */
  const GLIDER_HOSTS = ['viewSwitch', 'detailSwitch', 'statusFilters'];

  /** 幂等注入：容器挂 .has-glider + 首位插入唯一 .seg-glider（绝不重复插入）。 */
  function ensureGlider(container) {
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
  function syncGlider(container) {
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

  function syncAllGliders() {
    GLIDER_HOSTS.forEach((id) => syncGlider($(id)));
  }

  /** 容器刚从 hidden 显出时坐标才算得准 → 统一走一帧 rAF。 */
  function syncAllGlidersSoon() { requestAnimationFrame(syncAllGliders); }

  /**
   * 视图入场（含 Bento KPI 45ms 错位）：仅用户主动切页时调用一次；
   * .dsh-anim 播完即摘除，保证后续轮询重建 KPI 时绝不再逐秒闪烁。
   */
  function replayViewAnim(el) {
    if (!el) return;
    el.classList.remove('dsh-view-in', 'dsh-anim');
    void el.offsetWidth;
    el.classList.add('dsh-view-in');
    el.classList.add('dsh-anim');
    clearTimeout(el._dshAnimTimer);
    el._dshAnimTimer = setTimeout(() => el.classList.remove('dsh-anim'), 600);
  }

  function viewAnimTarget() {
    if (state.view === 'models') return modelStatsEl;
    if (state.view === 'swimlane') return swimlaneEl;
    return detailPaneEl;
  }

  function syncViewChrome() {
    const top = state.view;
    $('viewSwitch').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.v === top));
    detailPaneEl.classList.toggle('hidden', top !== 'detail');
    swimlaneEl.classList.toggle('hidden', top !== 'swimlane');
    modelStatsEl.classList.toggle('hidden', top !== 'models');
    // 全局空态只在「详情视图 + 无任务」时出现，泳道 / 统计视图有自己的空态
    emptyAllEl.classList.toggle('hidden', !(state.runs.length === 0 && top === 'detail'));
    const isFiles = state.detailView === 'files';
    $('detailSwitch').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.d === state.detailView));
    $('typeFilterLabel').classList.toggle('hidden', isFiles);
    $('typeFilters').classList.toggle('hidden', isFiles);
    if (evSearchEl) evSearchEl.classList.toggle('hidden', isFiles);
    // 显隐 / 选中态变化后重算滑片（rAF 保证 hidden → visible 时坐标已就绪）
    syncAllGlidersSoon();
  }

  /** 详情区主体：事件时间线 或 涉及文件。 */
  function renderDetailBody() {
    const r = state.runs.find((x) => x.runId === state.selectedId);
    const has = !!r;
    const isFiles = state.detailView === 'files';
    emptyRunEl.classList.toggle('hidden', has || state.runs.length === 0);
    timelineEl.classList.toggle('hidden', !has || isFiles);
    fileListEl.classList.toggle('hidden', !has || !isFiles);
    if (!has) {
      timelineEl.innerHTML = '';
      fileListEl.innerHTML = '';
      evCountEl.textContent = '';
      return;
    }
    if (isFiles) renderFiles(); else renderTimeline();
  }

  /** 右侧主区渲染入口。 */
  function renderRight() {
    syncViewChrome();
    if (state.view === 'models') { renderModelStats(); return; }
    renderMeta();
    if (state.view === 'swimlane') renderSwimlane(); else renderDetailBody();

    emitHook('afterRenderRight');
  }

  function setTopView(v) {
    state.view = (v === 'swimlane' || v === 'models') ? v : 'detail';
    // 窄屏：切到泳道/统计也必须进入单栏详情页，否则列表被隐藏后用户无从返回
    if (state.view !== 'detail') openDetail();
    renderRight();
    // 仅用户主动切页时播一次视图入场；轮询 renderSwimlane / renderModelStats 绝不触发
    replayViewAnim(viewAnimTarget());
    syncAllGlidersSoon();
  }

  function setDetailView(v) {
    state.detailView = v === 'files' ? 'files' : 'timeline';
    renderRight();
    replayViewAnim(state.detailView === 'files' ? fileListEl : timelineEl);
    syncAllGlidersSoon();
  }

  /** 泳道点击 → 跳回该任务详情视图。 */
  async function gotoRun(id) {
    if (!id) return;
    state.view = 'detail';
    if (state.selectedId !== id) {
      // 显式跳转后不再被「自动跟随最新」抢走选中项
      if ($('followLatest').checked) $('followLatest').checked = false;
      state.selectedId = id;
      state.events = [];
      state.eventsError = '';
      renderRuns();
      await loadEvents();
      openDetail();
      replayViewAnim(detailPaneEl);
      return;
    }
    openDetail();
    renderRight();
    replayViewAnim(detailPaneEl);
  }

  // ---------- 数据 ----------
  /** runs 摘要签名：runId + status + eventCount + lastEventTime，用于 Sidecar 轮询时判断是否变化。 */
  function runsSignature(runs) {
    if (!Array.isArray(runs) || !runs.length) return 'empty';
    return runs.map((r) => [r.runId, r.status, r.eventCount, r.lastEventTime, r.durationMs, r.projectName]
      .map((v) => String(v == null ? '' : v)).join('~')).join('|');
  }

  async function fetchRuns() {
    try {
      const res = await apiFetch(API_RUNS, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      state.runs = Array.isArray(j.runs) ? j.runs : [];
      state.signature = runsSignature(state.runs);
      trackRunStatuses(state.runs);
      // 自动跟随最新运行
      if ($('followLatest').checked) {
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
      if (IS_SIDECAR) setConn('ok', '实时同步');
    } catch (e) {
      setConn('off', IS_SIDECAR ? '同步失败：' + e.message : '拉取失败：' + e.message);
    }
  }

  const sortDesc = (r) => {
    const st = typeof r.startTime === 'number' ? r.startTime : new Date(r.startTime || 0).getTime();
    return isNaN(st) ? 0 : st;
  };

  /**
   * 事件加载：Sidecar 走 /api/run/events?id=...（sidecar.mjs 路由）；
   * 独立窗口（server.mjs）无该路由 → 404 时自动回退 /api/runs/:id/events。
   * 两者字段一致（{ meta, events }），前端解析逻辑共用。
   */
  async function fetchEventsPayload(id) {
    const r1 = await apiFetch(apiRunEvents(id), { cache: 'no-store' });
    if (r1.ok) return r1.json();
    if (r1.status === 404) {
      const r2 = await apiFetch('/api/runs/' + encodeURIComponent(id) + '/events', { cache: 'no-store' });
      if (r2.ok) return r2.json();
      throw new Error('HTTP ' + r2.status);
    }
    throw new Error('HTTP ' + r1.status);
  }

  async function loadEvents() {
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

  async function selectRun(id) {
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

  function renderAll() {
    renderStats();
    renderRuns();
    renderRight();
  }

  // ---------- SSE ----------
  function setConn(cls, text) {
    $('connLamp').className = 'lamp ' + cls;
    $('connText').textContent = text;
  }

  function connectSSE() {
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
        if (!state.selectedId && $('followLatest').checked && state.runs.length) {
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
        if ($('followLatest').checked) {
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

  function scheduleReconnect(msg) {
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
  async function pollTick() {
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
      if ($('followLatest').checked) {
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

  function startPolling() {
    stopPolling();
    setConn('ok', '实时同步');
    pollTick();
    state.pollTimer = setInterval(pollTick, POLL_MS);
  }

  function stopPolling() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
  }

  // ---------- 窄屏单栏：列表 ↔ 详情 ----------
  const isNarrow = () => (window.matchMedia
    ? window.matchMedia('(max-width: 720px)').matches
    : window.innerWidth <= 720);

  function openDetail() {
    state.detailOpen = true;
    document.body.classList.add('mobile-detail-open');
    syncAllGlidersSoon();
  }

  function closeDetail() {
    state.detailOpen = false;
    document.body.classList.remove('mobile-detail-open');
    const back = $('backToListBtn');
    if (back) back.blur();
    syncAllGlidersSoon();
  }

  /** 详情头部「← 返回列表」：仅窄屏可见（样式层控制）。 */
  function wireMobileDetail() {
    const back = $('backToListBtn');
    if (back) back.addEventListener('click', () => { closeDetail(); renderRuns(); });
    // 宽屏下 .mobile-detail-open 的规则都在 @media (max-width:720px) 内，不会影响双栏布局，
    // 因此无需在 resize 时清理（清理反而会造成 state.detailOpen 与 DOM 不一致）。
  }

  // ---------- 导出 Markdown 复盘报告 ----------
  const mdCell = (v) => String(v ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim() || '—';
  const mdStep = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
  const safeFileName = (s) => String(s || 'run').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) || 'run';

  /** 当前选中任务 → { name, text }；无选中返回 null。 */
  function buildMarkdownReport() {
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

  function downloadText(filename, text) {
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

  function exportMarkdown() {
    const report = buildMarkdownReport();
    if (!report) { toast('请先在左侧选择一个任务', true); return; }
    downloadText(report.name, report.text);
    toast('✓ 已导出 ' + report.name);
  }

  /** 全局 `/` 快捷聚焦事件搜索框：必要时先切回详情时间线视图。 */
  function focusEventSearch() {
    if (state.view !== 'detail' || state.detailView !== 'timeline') {
      state.view = 'detail';
      state.detailView = 'timeline';
      renderRight();
    }
    if (evSearchEl) { evSearchEl.focus(); evSearchEl.select(); }
  }

  // ---------- 交互绑定 ----------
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
  function saveHeartbeatPref(v) {
    try { localStorage.setItem(HEARTBEAT_KEY, v ? '1' : '0'); } catch { /* 隐私模式忽略 */ }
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
  if (projectBarEl) {
    projectBarEl.addEventListener('click', (e) => {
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
  if (groupBtnEl) groupBtnEl.addEventListener('click', toggleGroupByProject);

  // Antigravity 宿主「当前工作区」自动联动：workspace-change 消息 → state.hostProject（★ 标记）
  window.addEventListener('message', (e) => {
    const d = e && e.data;
    if (!d || d.type !== 'workspace-change') return;
    const uris = d.workspaceUris || d.workspaceFolders ||
      (typeof d.workspaceUri === 'string' ? [d.workspaceUri] : null) ||
      (typeof d.path === 'string' ? [d.path] : null);
    setHostProjectFromUris(uris);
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
  fileListEl.addEventListener('click', async (e) => {
    const row = e.target.closest('.file-row'); if (!row) return;
    const p = row.dataset.path || '';
    if (!p) return;
    const ok = await copyText(p);
    toast(ok ? '✓ 已复制路径：' + p : '复制失败，请手动选择路径', !ok);
  });
  $('cleanupBtn').addEventListener('click', () => cleanupHistory());
  $('notifyBtn').addEventListener('click', toggleNotify);
  $('themeBtn').addEventListener('click', toggleTheme);
  $('refreshBtn').addEventListener('click', async () => {
    await fetchRuns();
    await loadEvents();
  });
  $('followLatest').addEventListener('change', () => { if ($('followLatest').checked) fetchRuns(); });
  $('killBtn').addEventListener('click', () => killRun(state.selectedId));
  $('autoScroll').addEventListener('change', () => { if (state.detailView === 'timeline') renderTimeline(); });
  $('exportMdBtn').addEventListener('click', exportMarkdown);
  runSearchEl.addEventListener('input', () => {
    state.runQuery = runSearchEl.value.trim();
    renderRuns();
  });
  evSearchEl.addEventListener('input', () => {
    state.evQuery = evSearchEl.value.trim();
    if (state.detailView === 'timeline') renderTimeline();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    const tag = t && t.tagName ? t.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
    e.preventDefault();
    focusEventSearch();
  });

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

  loadNotifyPref();
  renderNotifyBtn();
  loadProjectPrefs();
  probeHostWorkspace();
  applyTheme(currentTheme(), false);
  wireMobileDetail();
  window.addEventListener('theme-change', onThemeChange);
  // 窗口尺寸变化：重新对齐三个滑动胶囊（隐藏容器内部会自行跳过宽 0 的按钮）
  window.addEventListener('resize', syncAllGliders);

  state.timer = setInterval(() => {
    tickTimers();
    renderMeta();
    // running 任务的泳道条需要随时间向右延伸
    if (state.view === 'swimlane' && state.runs.some((r) => r.status === 'running')) renderSwimlane();
  }, 1000);

  // 面板重新可见时立刻补一次同步（隐藏期间轮询暂停）
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && IS_SIDECAR) pollTick();
  });

  // 双模启动：Sidecar 无 SSE → 1500ms 轮询；独立窗口 → 保留 EventSource 实时推流
  IS_SIDECAR = detectSidecar();
  if (IS_SIDECAR) {
    startPolling();
  } else {
    connectSSE();
    fetchRuns();
  }
  renderRight();

  // ---------- 对外扩展入口：features.js 等增量脚本只通过此对象读状态 / 复用渲染 ----------
  window.__dshApp = {
    state,
    apiFetch,
    toast,
    esc,
    fmtDuration,
    fmtTokens,
    liveDuration,
    modelShortName,
    STATUS_LABEL,
    renderRuns,
    renderMeta,
    renderRight,
    fetchRuns,
    setProjectFilter,
    on(name, fn) { if (HOOKS[name] && typeof fn === 'function') HOOKS[name].push(fn); },
  };

  // 初始化末尾：注入 / 对齐三个滑动胶囊滑块（rAF 再补一次，等首帧布局稳定）
  syncAllGliders();
  requestAnimationFrame(syncAllGliders);
})();
