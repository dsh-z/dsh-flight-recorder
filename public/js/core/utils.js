/**
 * core/utils.js —— 通用工具：转义 / 时间 / 提示 / 受限 iframe 降级 / 主题 / Token
 * 切片 P1-2A：从 public/app.js 125–298、447–484、1028–1060 行原样搬迁。
 * 依赖方向：仅依赖 core/state.js（dom、isSidecar），不反向依赖 data/ 与 render/。
 */
import { dom, isSidecar } from './state.js';

// ---------- 工具 ----------

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** 转义后把关键词包成 <mark>；q 为空时等价于 esc。 */
export function markHtml(text, q) {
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

export function fmtDuration(ms) {
  ms = Number(ms) || 0;
  if (ms < 1000) return ms + ' ms';
  const s = Math.floor(ms / 1000);
  if (s < 60) return s + ' s';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ' + (s % 60) + 's';
  const h = Math.floor(m / 60);
  return h + 'h ' + (m % 60) + 'm';
}

export function fmtTime(v) {
  if (v == null || v === '') return '—';
  let d;
  if (typeof v === 'number') d = new Date(v < 1e12 ? v * 1000 : v);
  else d = new Date(v);
  if (isNaN(d.getTime())) return String(v);
  const p = (n, l = 2) => String(n).padStart(l, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

export function fmtClock(v) {
  if (v == null || v === '') return '';
  let d;
  if (typeof v === 'number') d = new Date(v < 1e12 ? v * 1000 : v);
  else d = new Date(v);
  if (isNaN(d.getTime())) return String(v);
  return d.toTimeString().slice(0, 8);
}

export function liveDuration(run) {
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
export function toMs(v) {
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
export function toast(msg, bad) {
  const toastEl = dom.toastEl;
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.style.background = bad ? '#8b1f1a' : '#1f6feb';
  toastEl.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600);
}

// ---------- 受限 iframe 安全降级：确认框 / 提示框 ----------
/** 是否被宿主嵌在 iframe 里（Sidecar 面板）。跨域访问 window.top 会抛错，按「受限」处理。 */
export function inRestrictedFrame() {
  try { return window.self !== window.top; } catch { return true; }
}

/** 页内确认弹层（零依赖）：返回 Promise<boolean>，Esc = 取消，Enter = 确定。 */
export function modalConfirm(message) {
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
export async function safeConfirm(message) {
  if (isSidecar() || inRestrictedFrame()) return modalConfirm(message);
  try {
    const r = window.confirm(message);
    if (typeof r === 'boolean') return r;
  } catch {
    return modalConfirm(message);
  }
  return modalConfirm(message);
}

/** 安全提示：alert 被拦截时只落到页内 toast，绝不产生未捕获异常。 */
export function safeAlert(message) {
  toast(message, true);
  if (isSidecar() || inRestrictedFrame()) return;
  try { window.alert(message); } catch { /* 被拦截：已由 toast 提示 */ }
}

export async function copyText(text) {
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

// ---------- 主题切换：Apple 极简白 / 液态玻璃黑 ----------
export const THEME_KEY = 'dsh_theme';

/** 当前主题：以 <html data-theme> 为准，默认 light。 */
export function currentTheme() {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

/** 顶部主题按钮文案：显示「点击后将切换到的主题」。 */
export function renderThemeBtn() {
  const b = document.getElementById('themeBtn');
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
export function applyTheme(theme, persist) {
  const t = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', t);
  if (persist) {
    try { localStorage.setItem(THEME_KEY, t); }
    catch { /* 隐私模式等场景忽略 */ }
  }
  renderThemeBtn();
}

export function toggleTheme() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  applyTheme(next, true);
  toast(next === 'dark' ? '🌙 已切换到液态玻璃深色' : '☀️ 已切换到 Apple 极简浅色');
}

// ---------- Token 统计 ----------
export function fmtTokens(n) {
  n = Number(n) || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}
export const isStalled = (r) => r && r.status === 'running' && r.stalled === true;

// ---------- Token 速率（纯函数：卡片 / 详情 / 导出共用，切片 2 接入 UI） ----------
/** 有效耗时（ms）：优先 durationMs；running 用 now-startTime；已结束用 endTime-startTime；无法确定返回 null。 */
export function elapsedMsOf(run, nowMs = Date.now()) {
  if (!run) return null;
  if (run.durationMs != null && Number.isFinite(Number(run.durationMs)) && Number(run.durationMs) >= 0) {
    return Number(run.durationMs);
  }
  const st = toMs(run.startTime);
  if (run.status === 'running' && st != null) return Math.max(0, nowMs - st);
  if (st != null) {
    const ed = toMs(run.endTime);
    if (ed != null) return Math.max(0, ed - st);
  }
  return null;
}

/** 速率（tok/s）：token 无效 / 耗时不足 500ms 时返回 null，避免短任务毛刺。 */
export function calcTokenRate(tokens, ms) {
  const t = Number(tokens);
  const m = Number(ms);
  if (!Number.isFinite(t) || t <= 0 || !Number.isFinite(m) || m < 500) return null;
  return t / (m / 1000);
}

/** 运行时 Token 速率：优先即时计算；耗时不明确时回退后端预计算的 *TokPerSec 字段。 */
export function liveTokenRate(run, nowMs = Date.now()) {
  const u = run && run.usageSummary;
  if (!u || typeof u !== 'object') return { outputRate: null, totalRate: null };
  const ms = elapsedMsOf(run, nowMs);
  if (ms != null) {
    return {
      outputRate: calcTokenRate(u.outputTokens, ms),
      totalRate: calcTokenRate(u.totalTokens, ms),
    };
  }
  const pick = (v) => {
    const n = Number(v);
    return v != null && Number.isFinite(n) && n > 0 ? n : null;
  };
  return { outputRate: pick(u.outputTokPerSec), totalRate: pick(u.totalTokPerSec) };
}

/** 速率展示：<100 → "4.2 tok/s"；<1000 → "128 tok/s"；>=1000 → "1.5k tok/s"；无效返回 ''。 */
export function fmtTokenRate(rate) {
  if (rate == null || !Number.isFinite(Number(rate)) || Number(rate) <= 0) return '';
  const r = Number(rate);
  if (r >= 1000) return (r / 1000).toFixed(1) + 'k tok/s';
  if (r >= 100) return Math.round(r) + ' tok/s';
  return r.toFixed(1) + ' tok/s';
}

/** 归一化缓存命中率：后端（server.mjs）返回的已是 0–100 整数百分比（如 87），仅兼容 0–1 的小数写法。返回 0–100 数值；无效返回 null。 */
export function pctValue(rate) {
  if (rate == null || rate === '') return null;
  const n = Number(rate);
  if (!Number.isFinite(n)) return null;
  return n > 0 && n <= 1 ? n * 100 : n;
}

/** 统一缓存命中率展示（卡片 / 顶栏胶囊 / 导出 .md / 模型统计表共用）：87 → "87%"，0.87 → "87%"；无效返回 null。 */
export function fmtPct(rate) {
  const v = pctValue(rate);
  return v == null ? null : Math.round(v) + '%';
}

/** 仅当用量里存在真实 Token 时才算有用量；0 Token 的失败任务不展示 Token 块。 */
export function hasUsage(u) {
  return !!(u && typeof u === 'object' && (
    (Number(u.totalTokens) || 0) > 0 ||
    (Number(u.inputTokens) || 0) > 0 ||
    (Number(u.outputTokens) || 0) > 0 ||
    (Number(u.cacheReadTokens) || 0) > 0
  ));
}
