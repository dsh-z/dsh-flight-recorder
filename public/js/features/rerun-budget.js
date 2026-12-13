// features/rerun-budget.js — DSH 飞行记录仪：一键复制同参数重跑命令 + 耗时 / Token 预算标记
// 通过 core/app.js 的单例门面取数据与工具，不再依赖全局 app 变量。
import { app } from '../core/app.js';

// ---------- 预算阈值 ----------
const BUDGET_MS = 5 * 60 * 1000;      // 5 分钟
const BUDGET_TOKENS = 2_000_000;      // 2M tokens

// 重跑命令默认值（与 run-dsh-watch.ps1 的内置默认保持一致）
// 脚本路径不再硬编码：由 /api/config 的 watchScript 动态下发并缓存
let resolvedWatchScript = '';
let configPromise = null;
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

/**
 * 拉取运行期配置（/api/config）并缓存 watchScript。
 * - 已拿到 or 请求中 → 复用同一个 configPromise（不重复打网络）
 * - 失败 → 清空 configPromise 但不抛错，下次点击可重试
 */
function loadRuntimeConfig() {
  if (resolvedWatchScript) return Promise.resolve(resolvedWatchScript);
  if (configPromise) return configPromise;
  configPromise = Promise.resolve()
    .then(() => app.apiFetch('/api/config', { cache: 'no-store' }))
    .then((res) => (res && typeof res.json === 'function' ? res.json() : res))
    .then((j) => {
      if (j && typeof j.watchScript === 'string' && j.watchScript.trim()) {
        resolvedWatchScript = j.watchScript.trim();
      }
      return resolvedWatchScript;
    })
    .catch(() => {
      // 网络 / 解析失败：保持静默，允许后续点击重新请求
      configPromise = null;
      return '';
    });
  return configPromise;
}

/** 按当前任务字段组装 run-dsh-watch.ps1 重跑命令。 */
function buildRerunCommand(r) {
  if (!r) return '';
  const title = (r.title && String(r.title).trim()) || r.model || r.provider || r.runId || '未命名任务';
  const model = (r.model && String(r.model).trim()) || '';
  const project = (r.project && String(r.project).trim()) || '';
  const scriptPath = resolvedWatchScript || 'run-dsh-watch.ps1';
  const parts = [
    'powershell -NoProfile -ExecutionPolicy Bypass -File "' + psQuote(scriptPath) + '"',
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

async function onRerunClick() {
  const r = currentRun();
  if (!r) return;
  let cmd;
  if (resolvedWatchScript) {
    // 已预热：同步构造并复制，保住用户点击手势
    cmd = buildRerunCommand(r);
  } else {
    await loadRuntimeConfig();
    cmd = buildRerunCommand(currentRun() || r);
  }
  const ok = await copyText(cmd);
  app.toast(ok ? '已复制同参数重跑命令' : '复制失败，请手动复制', !ok);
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
// 挂载钩子：预算胶囊 / 重跑按钮跟随既有渲染增量刷新
// ================================================================
/** 注册预算与重跑钩子（幂等调用无副作用，钩子内部均先清理再绘制）。 */
export function registerRerunBudget() {
  app.on('afterRenderRuns', paintRunBudgets);
  app.on('afterRenderMeta', () => {
    refreshRerunBtn();
    paintMetaBudget();
  });
  // afterRenderRight 兜住「只换选中项、未重绘列表」的场景
  app.on('afterRenderRight', refreshRerunBtn);
  // 预热 /api/config，让重跑按钮首次点击即可同步复制
  void loadRuntimeConfig();
}

/** 首屏补一次（页面可能在模块加载前已渲染完）。 */
export function refreshRerunBudget() {
  paintRunBudgets();
  refreshRerunBtn();
  paintMetaBudget();
}


