/**
 * core/notify.js —— 桌面通知：偏好持久化 / 权限申请 / 运行状态跃迁追踪
 * 切片 P1-2A：从 public/app.js 299–446 行原样搬迁。
 * 依赖方向：仅依赖 core/state.js 与 core/utils.js。
 *
 * 说明：原 showRunNotification 里点击通知会调用渲染层的 gotoRun()。
 * 为守住「不得向上依赖 render/」的单向契约，这里改为可注入的导航回调
 * （setRunNavigator），由入口装配层在启动时注入；未注入时只聚焦窗口，不报错。
 */
import { $, state, errorReasonOf } from './state.js';
import { toast, fmtDuration, toMs } from './utils.js';

// ---------- 桌面通知 ----------
const NOTIFY_KEY = 'dsh_notify_enabled';
const NOTIFY_TERMINAL = new Set(['done', 'error', 'timeout_thinking', 'timeout_idle', 'interrupted']);
const TIMEOUT_EXIT_CODE = { timeout_thinking: 125, timeout_idle: 124 };

/** 点击通知后的跳转实现（由装配层注入，避免 notify → render 的反向依赖）。 */
let _runNavigator = null;
export function setRunNavigator(fn) {
  _runNavigator = typeof fn === 'function' ? fn : null;
}

export function notifySupported() {
  return typeof window !== 'undefined' && 'Notification' in window;
}

export function loadNotifyPref() {
  try { state.notifyEnabled = localStorage.getItem(NOTIFY_KEY) === '1'; }
  catch { state.notifyEnabled = false; }
}

export function saveNotifyPref() {
  try { localStorage.setItem(NOTIFY_KEY, state.notifyEnabled ? '1' : '0'); }
  catch { /* 隐私模式等场景忽略 */ }
}

export function renderNotifyBtn() {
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
export async function requestNotifyPermission() {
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

export async function toggleNotify() {
  if (state.notifyEnabled) {
    state.notifyEnabled = false;
    saveNotifyPref();
    renderNotifyBtn();
    toast('🔕 已关闭桌面通知');
    return;
  }
  const granted = await requestNotifyPermission();
  state.notifyEnabled = granted;
  saveNotifyPref();
  renderNotifyBtn();
  if (granted) toast('🔔 已开启桌面通知：任务结束时会提醒');
}

/** 优先用 durationMs，其次 endTime - startTime，最后 running 的实时耗时。 */
export function runDurationMs(r) {
  if (!r) return null;
  const d = Number(r.durationMs);
  if (r.durationMs != null && Number.isFinite(d)) return Math.max(0, d);
  const st = toMs(r.startTime);
  const en = toMs(r.endTime);
  if (st != null && en != null && en >= st) return en - st;
  if (st != null && r.status === 'running') return Math.max(0, Date.now() - st);
  return null;
}

export function notifyTitleFor(r) {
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

export function notifyBodyFor(r) {
  const name = (r.title && String(r.title).trim()) || r.model || r.provider || r.runId || '未命名任务';
  const ms = runDurationMs(r);
  let body = name + (ms != null ? ' · 耗时 ' + fmtDuration(ms) : '');
  // P2：异常/超时/中断时把后端返回的 errorReason 追加到通知正文末尾
  const reason = errorReasonOf(r);
  if (reason) body += '\n原因：' + reason;
  return body;
}

export function showRunNotification(r) {
  if (!r || !r.runId || !state.notifyEnabled) return;
  if (!notifySupported() || Notification.permission !== 'granted') return;
  const title = notifyTitleFor(r);
  if (!title) return;
  try {
    const n = new Notification(title, { body: notifyBodyFor(r), tag: 'dsh-run-' + r.runId });
    n.onclick = () => {
      try { window.focus(); } catch { /* 忽略 */ }
      try { n.close(); } catch { /* 忽略 */ }
      if (_runNavigator) { try { _runNavigator(r.runId); } catch { /* 跳转失败不影响通知 */ } }
    };
  } catch (e) {
    console.warn('[notify] 桌面通知创建失败：', e);
  }
}

/** 对比 runId → status 快照：首次仅记录基线；running → 终态 才提醒。 */
export function trackRunStatuses(runs) {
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
