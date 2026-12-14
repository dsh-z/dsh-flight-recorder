// features/health.js — DSH 飞行记录仪：顶栏健康诊断胶囊 + 磨砂诊断弹层 + 空态真实原因
// 数据来自 GET /api/health（runs / magpie / gatewayBlocks 三块），接口缺失时静默降级为「未接健康接口」。
import { app } from '../core/app.js';

const esc = (v) => app.esc(v);
const HEALTH_URL = '/api/health';
const HEALTH_BLOCKS_DELETE_URL = '/api/health/blocks/delete';
const HEALTH_BLOCKS_CLEAR_URL = '/api/health/blocks/clear';
const HEALTH_MAGPIE_MODELS_URL = '/api/health/magpie-models';
const HEALTH_MAGPIE_AUTOSTART_URL = '/api/health/magpie-autostart';
const HEALTH_POLL_MS = 30000;

/** 模块级单例状态：最后一次健康快照 + 定时器 / 事件绑定幂等标记。 */
const hs = {
  data: null,          // 最近一次成功的 /api/health 响应体
  supported: null,     // null 未知 / true 已接入 / false 未接入（404 或请求失败）
  errorText: '',       // 接口缺失或刷新失败的原因（仅展示，不抛错）
  fetchedAt: 0,        // 最近一次成功拉取的时间戳
  seq: 0,              // 请求序号：只认最后一次响应，避免慢响应覆盖新结果
  busy: false,         // 写操作（删除 / 清空 / 模型策略 / 自启）进行中，按钮统一禁用
  timer: null,
  bound: false,        // 点击 / Esc / 可见性监听是否已绑定
};

// ================================================================
// 通用取值与格式化
// ================================================================
const PILL_MODES = ['is-ok', 'is-warn', 'is-err', 'is-loading'];
const BADGE_LIMIT = 99;

/** 任意值 → 去空白字符串（对象取 message/error 等常见字段，避免出现 [object Object]）。 */
function textOf(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'object') {
    const inner = v.message || v.error || v.reason || v.msg || v.detail;
    if (inner) return textOf(inner);
    try { return JSON.stringify(v); } catch { return String(v); }
  }
  return String(v).trim();
}

/** 按候选键从对象里取第一个非空值（后端字段命名可能有历史差异）。 */
function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (let i = 0; i < keys.length; i += 1) {
    const v = obj[keys[i]];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

function toNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 时间戳 / ISO 字符串 / 秒级数字 → MM-DD HH:mm:ss；无法识别时原样返回。 */
function fmtTime(v) {
  if (v === undefined || v === null || v === '') return '—';
  let t = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(t)) {
    t = Date.parse(String(v));
    if (!Number.isFinite(t)) return String(v);
  }
  if (t > 1e9 && t < 1e11) t *= 1000;   // 秒级时间戳
  if (t <= 0) return '—';               // 0 / 负数视为「无记录」
  const d = new Date(t);
  if (!Number.isFinite(d.getTime())) return String(v);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

/** 延迟：<1000ms 显示整数毫秒，更大值折算成秒。 */
function fmtLatency(ms) {
  const n = toNumber(ms);
  if (n === null || n < 0) return '—';
  if (n < 1000) return Math.round(n) + ' ms';
  return (n / 1000).toFixed(n < 10000 ? 1 : 0) + ' s';
}

/** 模型列表归一：支持字符串 / 逗号分隔串 / [{ model | name | id }]。 */
function normModels(v) {
  if (v === undefined || v === null || v === '') return [];
  const arr = Array.isArray(v) ? v : (typeof v === 'string' ? v.split(/[,;|]/) : [v]);
  const out = [];
  arr.forEach((x) => {
    const name = x && typeof x === 'object'
      ? textOf(x.model || x.name || x.id || x.modelId || x.slug)
      : textOf(x);
    if (name && out.indexOf(name) === -1) out.push(name);
  });
  return out;
}

// ================================================================
// 写操作：POST JSON（兼容独立窗口与 Sidecar）
// ================================================================
/** 统一写请求：非 2xx / { ok:false } / 非 JSON 一律转成可展示错误，绝不吞掉后端原因。 */
async function postHealthJson(url, payload) {
  const res = await app.apiFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload && typeof payload === 'object' ? payload : {}),
  });
  if (!res) throw new Error('无响应');
  let json = null;
  try { json = await res.json(); } catch { json = null; }
  const httpOk = res.ok !== false && !(typeof res.status === 'number' && res.status >= 400);
  if (!httpOk || (json && json.ok === false)) {
    const err = new Error(textOf(json && json.error) || ('HTTP ' + (res.status || '?')));
    err.status = res.status;
    throw err;
  }
  if (!json || typeof json !== 'object') throw new Error('响应为空');
  return json;
}

/** 写操作统一外壳：进入 busy → POST → 静默刷新健康快照 → 成功提示；失败也刷新真实状态。 */
async function runHealthAction(url, payload, successText, afterSuccess) {
  if (hs.busy) return null;
  hs.busy = true;
  renderHealthModal();   // 立即进入禁用态，防止重复提交
  let json = null;
  try {
    json = await postHealthJson(url, payload);
  } catch (e) {
    hs.busy = false;
    app.toast('操作失败：' + (e && e.message ? e.message : String(e)), true);
    await fetchHealth(false);   // 记录可能已被外部删除 / 策略已变，刷新到真实状态
    return null;
  }
  try {
    await fetchHealth(false);
  } finally {
    hs.busy = false;
    renderHealthModal();        // fetchHealth 渲染时仍处于 busy 禁用态，这里恢复可点
  }
  if (typeof afterSuccess === 'function') afterSuccess(json);
  const text = typeof successText === 'function' ? successText(json) : successText;
  if (text) app.toast(text);
  return json;
}

// ================================================================
// 胶囊 / 空态渲染
// ================================================================
function paintPill(mode, label, tip) {
  const pill = document.getElementById('healthPill');
  if (!pill) return;
  PILL_MODES.forEach((c) => pill.classList.remove(c));
  pill.classList.add('is-' + mode);
  const textEl = pill.querySelector('.hp-text');
  if (textEl && label) textEl.textContent = label;
  if (tip) pill.title = tip;
  if (label) pill.setAttribute('aria-label', '健康诊断：' + label + '（点击查看详情）');
}

/** 拦截徽标：>0 才显示，超过 99 折叠为 99+。 */
function paintBadge(count) {
  const badge = document.getElementById('healthBadge');
  if (!badge) return;
  const n = Math.max(0, Math.floor(toNumber(count) || 0));
  if (n > 0) {
    badge.textContent = n > BADGE_LIMIT ? BADGE_LIMIT + '+' : String(n);
    badge.classList.remove('hidden');
    badge.title = '最近 ' + n + ' 次 exit 53 网关拦截';
  } else {
    badge.textContent = '';
    badge.classList.add('hidden');
    badge.removeAttribute('title');
  }
}

/** 目录异常判定：exists === false 或 lastError 有实际内容。 */
function runsBroken(runs) {
  const r = runs && typeof runs === 'object' ? runs : {};
  if (r.exists === false) return true;
  const err = r.lastError;
  if (err === undefined || err === null || err === false) return false;
  if (typeof err === 'string') return err.trim().length > 0;
  if (typeof err === 'object') return Object.keys(err).length > 0;
  return !!err;
}

function blockCount(blocks) {
  const g = blocks && typeof blocks === 'object' ? blocks : {};
  const recent = Array.isArray(g.recent) ? g.recent : [];
  const total = toNumber(g.total);
  return Math.max(recent.length, total === null ? 0 : total);
}

/** 汇总一次胶囊文案 + 悬浮完整诊断，再刷新空态提示。 */
function applyHealthView() {
  const emptyHint = document.getElementById('emptyHealthHint');

  if (!hs.data) {
    paintPill(
      'warn',
      '未接健康接口',
      '无法获取 /api/health 健康数据' + (hs.errorText ? '：' + hs.errorText : '') +
      '\n诊断弹层仍可打开查看说明；点击立即重检',
    );
    paintBadge(0);
    if (emptyHint) {
      emptyHint.classList.add('hidden');
      emptyHint.innerHTML = '';
    }
    renderHealthModal();
    return;
  }

  const d = hs.data;
  const runs = d.runs && typeof d.runs === 'object' ? d.runs : {};
  const magpie = d.magpie && typeof d.magpie === 'object' ? d.magpie : {};
  const blocks = d.gatewayBlocks && typeof d.gatewayBlocks === 'object' ? d.gatewayBlocks : {};
  const recent = Array.isArray(blocks.recent) ? blocks.recent : [];
  const broken = runsBroken(runs);
  const models = normModels(magpie.models);
  const modelCount = toNumber(magpie.modelCount);
  const count = modelCount === null ? models.length : modelCount;
  const recentCount = recent.length;
  const blocksTotal = blockCount(blocks);

  let mode = 'warn';
  let label = '网关离线';
  if (broken) {
    mode = 'err';
    label = '目录异常';
  } else if (magpie.reachable === true) {
    mode = 'ok';
    label = '网关在线 · ' + count + '模型';
  }

  const tip = [
    '日志目录：' + (textOf(runs.dir) || '未知') +
      (broken ? '（不可用：' + (textOf(runs.lastError) || '目录不存在') + '）' : '（可读）'),
    'Magpie：' + (textOf(magpie.url) || '未知地址') + ' · ' +
      (magpie.reachable === true ? '在线 ' + fmtLatency(magpie.latencyMs) + ' · ' + count + ' 模型' : '离线') +
      (textOf(magpie.error) ? '（' + textOf(magpie.error) + '）' : ''),
    '最近拦截：' + (recentCount > 0
      ? recentCount + ' 条（exit 53，累计 ' + blocksTotal + '）'
      : '无'),
    '更新于 ' + fmtTime(hs.fetchedAt) + ' · 每 ' + (HEALTH_POLL_MS / 1000) + 's 自动检测 · 点击查看诊断',
  ].join('\n');

  paintPill(mode, label, tip);
  paintBadge(recentCount);
  paintEmptyHint(broken, runs, recentCount);
  renderHealthModal();
}

/** 全局空态区：只展示真实异常（目录不可读 / 近期网关拦截），正常时整块隐藏。 */
function paintEmptyHint(broken, runs, recentCount) {
  const el = document.getElementById('emptyHealthHint');
  if (!el) return;
  const lines = [];
  if (broken) {
    const dir = textOf(runs && runs.dir);
    const err = textOf(runs && runs.lastError);
    lines.push('<b>日志目录异常</b>' + (dir ? '：<code>' + esc(dir) + '</code>' : ''));
    lines.push(esc(err || '目录不存在或不可读，后端无法写入新的任务记录'));
  }
  if (recentCount > 0) {
    lines.push('<b>Magpie 网关拦截</b>：最近 ' + recentCount + ' 次 <code>exit 53</code>' +
      '（可点击左上角健康胶囊查看详情）');
  }
  if (!lines.length) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  el.classList.toggle('is-err', !!broken);
  el.innerHTML = lines.map((x) => '<div class="ehh-line">' + x + '</div>').join('');
  el.classList.remove('hidden');
}

// ================================================================
// 诊断弹层
// ================================================================
function cardHead(ico, title, extra) {
  return '<div class="hm-card-head"><span class="hm-card-ico">' + ico + '</span>' +
    '<span>' + esc(title) + '</span>' + (extra || '') + '</div>';
}

function kv(k, valueHtml) {
  return '<span class="hm-k">' + esc(k) + '</span><span class="hm-v">' + valueHtml + '</span>';
}

function tag(mode, text) {
  return '<span class="hm-tag is-' + mode + '">' + esc(text) + '</span>';
}

/** 卡片 1：日志目录 —— 路径 / 存在性 / 任务数 / 最近写入 / 读报错。 */
function cardRuns(d) {
  const r = d.runs && typeof d.runs === 'object' ? d.runs : {};
  const broken = runsBroken(r);
  const exists = r.exists !== false;
  const err = textOf(r.lastError);
  const metaCount = toNumber(r.metaCount);
  const rows = [
    kv('目录', '<code class="hm-path">' + esc(textOf(r.dir) || '未知') + '</code>'),
    kv('状态', broken
      ? tag('bad', exists ? '读取失败' : '目录不可用')
      : tag('ok', '目录可读')),
    kv('任务总数', esc(metaCount === null ? '—' : String(metaCount))),
    kv('最近写入', esc(fmtTime(r.latestWriteAt))),
  ];
  if (err) rows.push(kv('读报错', '<span class="hm-err">' + esc(err) + '</span>'));
  return '<div class="hm-card' + (broken ? ' is-bad' : '') + '">' +
    cardHead('📁', '日志目录') +
    '<div class="hm-kv">' + rows.join('') + '</div>' +
  '</div>';
}

/**
 * 面板模型策略视图：渲染与写操作（删除基线 / 同步）共用同一口径。
 * 优先面板列表；未落盘（exists=false）且为空时回退网关在线模型（仅展示，任一写操作后落盘）。
 */
function modelPolicyView(d) {
  const gwModels = gatewayModelsOf(d);
  const policy = d && d.modelPolicy && typeof d.modelPolicy === 'object' ? d.modelPolicy : null;
  const policyModels = policy ? normModels(policy.models) : [];
  const exists = !!policy && policy.exists === true;
  const fallback = !!policy && policyModels.length === 0 && !exists && gwModels.length > 0;
  return {
    policy,
    exists,
    policyModels,
    gwModels,
    fallback,
    enforce: !policy || policy.enforce !== false,
    shown: fallback ? gwModels.slice() : policyModels.slice(),
  };
}

/** 卡片 2：Magpie 网关 —— 地址 / 在线 / 延迟 / 面板模型策略 / 开机自启。 */
function cardMagpie(d) {
  const m = d.magpie && typeof d.magpie === 'object' ? d.magpie : {};
  const online = m.reachable === true;
  const mc = toNumber(m.modelCount);

  const view = modelPolicyView(d);
  const { policy, enforce, fallback, gwModels, policyModels } = view;
  const shownModels = view.shown;
  const count = mc === null ? gwModels.length : mc;
  const policyError = policy ? textOf(policy.error) : '';
  const busyAttr = hs.busy ? ' disabled' : '';

  // 开机自启：平台不支持 / 未找到 magpie.exe 时禁用，并给出可见提示
  const auto = d.magpieAutostart && typeof d.magpieAutostart === 'object' ? d.magpieAutostart : null;
  const autoOn = !!auto && auto.enabled === true;
  const autoUnsupported = !!auto && auto.supported === false;
  const autoNoExe = !!auto && auto.exeExists === false;
  let autoTip = '健康接口未返回开机自启状态';
  if (auto) {
    if (autoUnsupported) autoTip = '当前平台不支持开机自启';
    else if (autoNoExe) autoTip = '未找到 magpie.exe，无法启用开机自启';
    else {
      autoTip = (autoOn ? '点击关闭 Magpie 开机自启' : '点击开启 Magpie 开机自启') +
        (textOf(auto.command) ? '\n自启命令：' + textOf(auto.command) : '');
    }
  }
  const autoBtn = '<button type="button" class="hm-toggle' + (autoOn ? ' is-on' : '') + '"' +
    ' data-hm-act="autostart-toggle" aria-pressed="' + (autoOn ? 'true' : 'false') + '"' +
    ' title="' + esc(autoTip) + '"' +
    (!auto || autoUnsupported || autoNoExe || hs.busy ? ' disabled' : '') + '>' +
    '开机自启：' + (autoOn ? '已开启' : '未开启') + '</button>';

  const policyTag = !policy
    ? tag('warn', '未返回策略')
    : fallback
      ? tag('warn', '未锁定 · 沿用网关 ' + shownModels.length + ' 模型')
      : policyModels.length
        ? tag(enforce ? 'ok' : 'warn', (enforce ? '已锁定 ' : '未强制 ') + policyModels.length + ' 模型')
        : tag('warn', '未锁定 · 列表为空');

  const rows = [
    kv('地址', '<code class="hm-path">' + esc(textOf(m.url) || '未配置') + '</code>'),
    kv('状态', online
      ? tag('ok', '在线' + (m.statusCode ? ' · HTTP ' + m.statusCode : ''))
      : tag('warn', '离线' + (m.statusCode ? ' · HTTP ' + m.statusCode : ''))),
    kv('延迟', esc(online ? fmtLatency(m.latencyMs) : '—')),
    kv('可用模型', esc(String(count))),
    kv('面板策略', policyTag),
  ];
  if (policyError) rows.push(kv('策略异常', '<span class="hm-err">' + esc(policyError) + '</span>'));
  if (textOf(m.error)) rows.push(kv('错误', '<span class="hm-err">' + esc(textOf(m.error)) + '</span>'));

  // —— 模型胶囊：右侧 × 调 remove 接口（未锁定回退态同样可删，操作即落盘） ——
  const shown = shownModels.slice(0, 40);
  const modelsHtml = shown.length
    ? '<div class="hm-models">' + shown.map((x) => {
        const name = esc(x);
        const remove = policy
          ? '<button type="button" class="hm-model-x" data-hm-act="model-remove"' +
            ' data-model="' + name + '" title="从面板模型移除 ' + name + '"' +
            ' aria-label="从面板模型移除 ' + name + '"' + busyAttr + '>×</button>'
          : '';
        return '<span class="hm-model" title="' + name + '">' +
          '<span class="hm-model-name">' + name + '</span>' + remove + '</span>';
      }).join('') +
      (shownModels.length > shown.length
        ? '<span class="hm-model is-more">+' + (shownModels.length - shown.length) + '</span>'
        : '') +
    '</div>'
    : '<div class="hm-note' + (policy ? '' : ' is-warn') + '">' +
      (policy ? '面板模型策略为空（不限制网关模型）' : '后端未返回面板模型策略') + '</div>';

  // —— 输入栏：添加 / 从网关同步 / 强制策略开关 ——
  const opsHtml = policy
    ? '<div class="hm-model-ops">' +
        '<span class="hm-model-addbar">' +
          '<input id="hmModelInput" class="hm-model-input" type="text" placeholder="输入模型名后添加"' +
            ' maxlength="200" autocomplete="off" spellcheck="false" aria-label="添加面板模型">' +
          '<button type="button" class="hm-mini is-primary" data-hm-act="model-add"' + busyAttr + '>添加</button>' +
        '</span>' +
        '<button type="button" class="hm-mini" data-hm-act="model-sync" title="' +
          esc(gwModels.length ? '把网关当前 ' + gwModels.length + ' 个模型写入面板策略' : '网关未返回模型，暂无法同步') + '"' +
          (gwModels.length && !hs.busy ? '' : ' disabled') + '>从网关同步</button>' +
        '<button type="button" class="hm-toggle is-switch' + (enforce ? ' is-on' : '') + '"' +
          ' data-hm-act="model-enforce" aria-pressed="' + (enforce ? 'true' : 'false') + '" title="' +
          esc(enforce ? '点击关闭：改按网关在线模型列表校验' : '点击开启：仅放行面板列表中的模型') + '"' +
          busyAttr + '>仅允许面板模型：' + (enforce ? '已开启' : '已关闭') + '</button>' +
      '</div>'
    : '<div class="hm-note is-warn">后端未返回面板模型策略，前端暂不能管理模型。</div>';

  const notes = [];
  if (fallback) {
    notes.push({ warn: true, text: '当前未锁定面板策略，展示的是网关在线模型；添加 / 删除 / 同步任一操作都会写入面板策略。' });
  } else if (policy && !policyModels.length) {
    notes.push({ warn: true, text: '面板策略为空：不会限制网关模型，添加模型或从网关同步后生效。' });
  } else if (policy && policyModels.length && !enforce) {
    notes.push({ warn: true, text: '「仅允许面板模型」已关闭：派发按网关在线模型列表校验。' });
  }
  if (autoUnsupported) notes.push({ warn: true, text: '当前平台不支持开机自启。' });
  else if (autoNoExe) notes.push({ warn: true, text: '未找到 magpie.exe，开机自启不可启用。' });
  const notesHtml = notes.map((n) =>
    '<div class="hm-note' + (n.warn ? ' is-warn' : '') + '">' + esc(n.text) + '</div>').join('');

  return '<div class="hm-card' + (online && !policyError ? '' : ' is-warn') + '">' +
    cardHead('🛰', 'Magpie 网关', autoBtn) +
    '<div class="hm-kv">' + rows.join('') + '</div>' +
    modelsHtml + opsHtml + notesHtml +
  '</div>';
}

/** 卡片 3（通栏）：最近 exit 53 网关拦截 —— 标题栏清空 + 逐条删除 / 时间 / 原因 / 尝试模型。 */
function cardBlocks(d) {
  const g = d.gatewayBlocks && typeof d.gatewayBlocks === 'object' ? d.gatewayBlocks : {};
  const recent = Array.isArray(g.recent) ? g.recent : [];
  const total = blockCount(g);
  const head = cardHead('⛔', '最近 exit 53 网关拦截',
    '<span class="hm-head-ops">' +
      (total > 0 ? '<span class="hm-count">' + (total > BADGE_LIMIT ? BADGE_LIMIT + '+' : total) + '</span>' : '') +
      '<button type="button" class="hm-mini is-danger" data-hm-act="blocks-clear" title="' +
        esc(total > 0 ? '清空全部 ' + total + ' 条网关拦截记录' : '暂无网关拦截记录') + '"' +
        (total > 0 && !hs.busy ? '' : ' disabled') + '>清空</button>' +
    '</span>');
  if (!recent.length) {
    return '<div class="hm-card is-wide">' + head +
      '<div class="hm-empty">近期无拦截记录</div></div>';
  }
  const shown = recent.slice(0, 8);
  const items = shown.map((raw) => {
    const b = raw && typeof raw === 'object' ? raw : {};
    const rawText = typeof raw === 'string' ? textOf(raw) : '';
    const time = fmtTime(pick(b, ['ts', 'time', 'at', 'createdAt', 'timestamp']));
    const reason = textOf(pick(b, ['reason', 'error', 'message', 'detail'])) || rawText || 'exit 53 · 网关拦截';
    const models = normModels(pick(b, ['models', 'attemptedModels', 'attempts', 'tried', 'model']));
    const title = textOf(pick(b, ['title', 'runTitle', 'task', 'taskTitle', 'project']));
    // 删除选择器必须用后端原始字段（精确匹配），展示文案允许做兼容取值
    const delTs = textOf(b.ts);
    const delModel = textOf(b.model);
    const delTitle = textOf(b.title);
    const canDelete = !!(delTs || delModel || delTitle);
    const meta = [];
    if (models.length) meta.push('尝试模型：<b>' + esc(models.join(' / ')) + '</b>');
    if (title) meta.push('标题：<b>' + esc(title) + '</b>');
    return '<div class="hm-block">' +
      '<div class="hm-block-top">' +
        '<span class="hm-block-reason" title="' + esc(reason) + '">' + esc(reason) + '</span>' +
        '<span class="hm-block-time">' + esc(time) + '</span>' +
        '<button type="button" class="hm-block-x" data-hm-act="block-delete"' +
          ' data-ts="' + esc(delTs) + '" data-model="' + esc(delModel) + '" data-title="' + esc(delTitle) + '"' +
          ' title="' + esc(canDelete ? '删除这条网关拦截记录' : '该记录缺少可定位字段，无法删除') + '"' +
          ' aria-label="删除这条网关拦截记录"' +
          (canDelete && !hs.busy ? '' : ' disabled') + '>×</button>' +
      '</div>' +
      (meta.length ? '<div class="hm-block-meta">' + meta.join(' · ') + '</div>' : '') +
    '</div>';
  }).join('');
  const more = recent.length > shown.length
    ? '<div class="hm-note">仅展示最近 ' + shown.length + ' 条，共 ' + recent.length + ' 条</div>'
    : '';
  return '<div class="hm-card is-wide">' + head +
    '<div class="hm-blocks">' + items + '</div>' + more + '</div>';
}

/** 重绘后还原模型输入框的未提交文本 / 焦点 / 选区（30s 轮询不打断输入）。 */
function restoreModelInput(grid, state) {
  if (!state) return;
  const input = grid.querySelector('#hmModelInput');
  if (!input) return;
  input.value = state.value;
  if (!state.focused) return;
  input.focus();
  if (typeof state.start === 'number' && typeof state.end === 'number') {
    try { input.setSelectionRange(state.start, state.end); } catch { /* 输入类型不支持选区时忽略 */ }
  }
}

function renderHealthModal() {
  const grid = document.getElementById('hmGrid');
  if (!grid) return;
  const stamp = document.getElementById('hmStamp');
  if (stamp) {
    stamp.textContent = hs.fetchedAt
      ? '更新于 ' + fmtTime(hs.fetchedAt) + (hs.errorText ? ' · 刷新失败' : '')
      : '等待首次检测';
  }
  const prevInput = grid.querySelector('#hmModelInput');
  const inputState = prevInput ? {
    value: prevInput.value,
    focused: document.activeElement === prevInput,
    start: prevInput.selectionStart,
    end: prevInput.selectionEnd,
  } : null;
  if (!hs.data) {
    grid.innerHTML = '<div class="hm-card is-wide">' +
      cardHead('🔌', '健康接口') +
      '<div class="hm-empty is-bad">未接健康接口：' +
        esc(hs.errorText || '后端未提供 /api/health') + '</div>' +
      '<div class="hm-note">该看板仍可正常浏览任务记录；接入 /api/health 后此处将显示日志目录、网关与拦截详情。</div>' +
    '</div>';
    return;
  }
  const d = hs.data;
  grid.innerHTML = cardRuns(d) + cardMagpie(d) + cardBlocks(d);
  restoreModelInput(grid, inputState);
}

/** 网关在线模型列表（sync 的数据源）。 */
function gatewayModelsOf(data) {
  const m = data && data.magpie && typeof data.magpie === 'object' ? data.magpie : null;
  return m ? normModels(m.models) : [];
}

/** 诊断弹层内的写操作统一入口：按 data-hm-act 分发到 4 个健康写接口。 */
function onHealthGridAction(btn) {
  const act = btn && btn.dataset ? btn.dataset.hmAct : '';
  if (!act || hs.busy) return;

  if (act === 'blocks-clear') {
    runHealthAction(HEALTH_BLOCKS_CLEAR_URL, {}, (j) => {
      const cleared = Number(j && j.cleared) || 0;
      return cleared > 0 ? '已清空 ' + cleared + ' 条网关拦截记录' : '网关拦截记录已是空的';
    });
    return;
  }

  if (act === 'block-delete') {
    const payload = {};
    ['ts', 'model', 'title'].forEach((k) => {
      const v = btn.dataset[k] ? String(btn.dataset[k]).trim() : '';
      if (v) payload[k] = v;
    });
    if (!Object.keys(payload).length) {
      app.toast('该记录缺少可定位字段，无法删除', true);
      return;
    }
    runHealthAction(HEALTH_BLOCKS_DELETE_URL, payload, (j) => {
      const remaining = Number(j && j.remaining);
      return '已删除 1 条网关拦截记录' + (Number.isFinite(remaining) ? '（剩余 ' + remaining + ' 条）' : '');
    });
    return;
  }

  if (act === 'autostart-toggle') {
    const auto = hs.data && hs.data.magpieAutostart;
    if (!auto || typeof auto !== 'object') {
      app.toast('健康接口未返回开机自启状态', true);
      return;
    }
    if (auto.supported === false) {
      app.toast('当前平台不支持开机自启', true);
      return;
    }
    if (auto.exeExists === false) {
      app.toast('未找到 magpie.exe，无法调整开机自启', true);
      return;
    }
    const next = auto.enabled !== true;
    runHealthAction(HEALTH_MAGPIE_AUTOSTART_URL, { enabled: next },
      () => next ? '已开启 Magpie 开机自启' : '已关闭 Magpie 开机自启');
    return;
  }

  if (act === 'model-add') {
    const input = document.getElementById('hmModelInput');
    const model = input ? String(input.value || '').trim() : '';
    if (!model) {
      if (input) input.focus();
      app.toast('请输入要添加的模型名', true);
      return;
    }
    runHealthAction(HEALTH_MAGPIE_MODELS_URL, { action: 'add', model },
      (j) => j && j.added === false ? '模型「' + model + '」已在面板列表中' : '已添加面板模型「' + model + '」',
      () => {
        const next = document.getElementById('hmModelInput');
        if (next) next.value = '';
      });
    return;
  }

  if (act === 'model-remove') {
    const model = btn.dataset.model ? String(btn.dataset.model).trim() : '';
    if (!model) return;
    const view = modelPolicyView(hs.data);
    const payload = { action: 'remove', model };
    // 首次删除（策略文件尚不存在，面板展示的是网关回退列表）：把当前展示的完整列表
    // 作为基线一并提交，后端据此剔除目标模型后立即落盘锁定，避免写成「列表为空」。
    if (!view.exists && view.shown.length) payload.models = view.shown;
    runHealthAction(HEALTH_MAGPIE_MODELS_URL, payload, (j) => {
      const left = normModels(j && j.models).length;
      if (j && j.removed) {
        return '已从面板模型移除「' + model + '」' +
          (left ? '（剩余 ' + left + ' 个，已锁定生效）' : '');
      }
      return '「' + model + '」不在面板策略中';
    });
    return;
  }

  if (act === 'model-sync') {
    const gwModels = modelPolicyView(hs.data).gwModels;
    if (!gwModels.length) {
      app.toast('网关未返回可用模型，暂无法同步', true);
      return;
    }
    runHealthAction(HEALTH_MAGPIE_MODELS_URL, { action: 'sync', models: gwModels },
      () => '已同步 ' + gwModels.length + ' 个网关模型到面板策略');
    return;
  }

  if (act === 'model-enforce') {
    const policy = hs.data && hs.data.modelPolicy;
    if (!policy || typeof policy !== 'object') {
      app.toast('健康接口未返回面板模型策略', true);
      return;
    }
    const next = policy.enforce === false;   // 当前关闭 → 开启
    runHealthAction(HEALTH_MAGPIE_MODELS_URL, { action: 'toggle_enforce', enforce: next },
      () => next ? '已开启「仅允许面板模型」' : '已关闭「仅允许面板模型」');
  }
}

function setRecheckBusy(busy) {
  const btn = document.getElementById('hmRecheckBtn');
  if (!btn) return;
  btn.disabled = !!busy;
  btn.textContent = busy ? '检测中…' : '立即重检';
}

function ensureHealthModal() {
  const existed = document.getElementById('healthModalMask');
  if (existed) return existed;
  const wrap = document.createElement('div');
  wrap.id = 'healthModalMask';
  wrap.className = 'health-modal-mask hidden';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  wrap.setAttribute('aria-label', '健康诊断');
  wrap.setAttribute('aria-hidden', 'true');
  wrap.innerHTML =
    '<div class="health-modal" role="document">' +
      '<div class="hm-head">' +
        '<div class="hm-title"><span class="hm-pulse"></span>健康诊断</div>' +
        '<span class="hm-sub" id="hmStamp"></span>' +
        '<div class="hm-ops">' +
          '<button type="button" id="hmRecheckBtn" class="hm-btn is-primary">立即重检</button>' +
          '<button type="button" id="hmCloseBtn" class="hm-close" title="关闭（Esc）" aria-label="关闭">✕</button>' +
        '</div>' +
      '</div>' +
      '<div class="hm-body"><div class="hm-grid" id="hmGrid"></div></div>' +
    '</div>';
  document.body.appendChild(wrap);

  // 遮罩空白处点击关闭（面板内部点击不关）
  wrap.addEventListener('click', (e) => {
    if (e.target === wrap) closeHealthModal();
  });
  const closeBtn = wrap.querySelector('#hmCloseBtn');
  if (closeBtn) closeBtn.addEventListener('click', closeHealthModal);
  const recheckBtn = wrap.querySelector('#hmRecheckBtn');
  if (recheckBtn) {
    recheckBtn.addEventListener('click', async () => {
      if (recheckBtn.disabled) return;
      setRecheckBusy(true);
      try { await fetchHealth(true); } finally { setRecheckBusy(false); }
    });
  }
  // 卡片内写操作走事件委托：弹层重绘后无需重复绑定
  const grid = wrap.querySelector('#hmGrid');
  if (grid) {
    grid.addEventListener('click', (e) => {
      const el = e.target && e.target.closest ? e.target.closest('[data-hm-act]') : null;
      if (!el || !grid.contains(el) || el.disabled) return;
      e.preventDefault();
      onHealthGridAction(el);
    });
    grid.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || !e.target || e.target.id !== 'hmModelInput') return;
      e.preventDefault();
      const addBtn = grid.querySelector('[data-hm-act="model-add"]');
      if (addBtn && !addBtn.disabled) onHealthGridAction(addBtn);
    });
  }
  return wrap;
}

function openHealthModal() {
  const wrap = ensureHealthModal();
  renderHealthModal();
  wrap.classList.remove('hidden');
  wrap.setAttribute('aria-hidden', 'false');
  // 数据缺失或已过期 15s 以上：静默补拉一次（不弹提示、不显示 loading 文案）
  const stale = !hs.fetchedAt || Date.now() - hs.fetchedAt > 15000;
  if (!hs.data || stale) fetchHealth(false);
}

function closeHealthModal() {
  const wrap = document.getElementById('healthModalMask');
  if (!wrap || wrap.classList.contains('hidden')) return;
  wrap.classList.add('hidden');
  wrap.setAttribute('aria-hidden', 'true');
}

// ================================================================
// 拉取与定时
// ================================================================
/**
 * 拉取 /api/health 并刷新胶囊 / 空态 / 弹层。
 * 404、非 2xx、非 JSON、网络异常一律降级为「未接健康接口」，绝不抛出、绝不打扰用户。
 */
async function fetchHealth(manual) {
  const seq = ++hs.seq;
  const first = !hs.data;
  if (first || manual) paintPill('loading', '检测中');

  let json = null;
  let failText = '';

  try {
    const res = await app.apiFetch(HEALTH_URL, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (!res) {
      failText = '无响应';
    } else if (res.status === 404) {
      failText = '后端未提供 /api/health';
    } else if (res.ok === false) {
      failText = 'HTTP ' + res.status;
    } else {
      try {
        json = await res.json();
      } catch {
        failText = '响应不是合法 JSON';
      }
      if (!failText && (!json || typeof json !== 'object')) {
        failText = '响应为空';
        json = null;
      }
    }
  } catch (e) {
    failText = (e && e.message) ? e.message : String(e);
  }

  // 竞态保护：期间又发起了新请求，本次结果直接丢弃
  if (seq !== hs.seq) return;

  if (json) {
    hs.data = json;
    hs.supported = true;
    hs.errorText = '';
    hs.fetchedAt = Date.now();
  } else if (hs.data) {
    // 已有历史数据：保留展示，仅标记本次刷新失败
    hs.errorText = failText || '刷新失败';
  } else {
    hs.supported = false;
    hs.errorText = failText || '未返回健康数据';
    hs.fetchedAt = Date.now();
  }

  applyHealthView();
  if (manual && !hs.data) {
    app.toast('未接健康接口：' + (hs.errorText || '无法获取 /api/health'));
  }
}

// ================================================================
// 对外导出
// ================================================================
/** 注册健康诊断：绑定胶囊点击 / Esc / 回前台补拉，并启动 30s 定时轮询（幂等）。 */
export function registerHealth() {
  const pill = document.getElementById('healthPill');
  if (pill && pill.dataset.healthBound !== '1') {
    pill.dataset.healthBound = '1';
    pill.addEventListener('click', openHealthModal);
  }
  if (!hs.bound) {
    hs.bound = true;
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) fetchHealth(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' && e.key !== 'Esc') return;
      const wrap = document.getElementById('healthModalMask');
      if (!wrap || wrap.classList.contains('hidden')) return;
      e.preventDefault();
      e.stopPropagation();
      closeHealthModal();
    });
  }
  if (!hs.timer) {
    hs.timer = setInterval(() => {
      if (document.hidden) return;      // 页面不可见不探测，回前台由 visibilitychange 补拉
      fetchHealth(false);
    }, HEALTH_POLL_MS);
  }
  fetchHealth(false);
}

/** 全量刷新一次健康状态（首屏 / 手动刷新时调用）。 */
export function refreshHealth() {
  fetchHealth(false);
}
