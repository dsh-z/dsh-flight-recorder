/**
 * data/events.js —— 事件纯数据层：字段兼容提取 / 去噪 / 工具调用成对合并 / 文件操作聚合 / diff
 * 切片 P1-2A：从 public/app.js 485–578（仅纯数据部分，不含 renderFiles）与 1150–1552 行搬迁。
 * 依赖方向：core/state.js、core/utils.js。不导入 data/projects.js（matchRunQuery 仅取
 * title/model/runId/workDir/errorReason，未调用 projectNameOf），也不导入 render/、features/。
 */
import { state, HEARTBEAT_PHASES, errorReasonOf, isErrorStatus } from '../core/state.js';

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
export function normOp(name) {
  if (name == null) return null;
  let s = String(name).trim().toLowerCase();
  if (!s) return null;
  if (s.includes('__')) s = s.slice(s.lastIndexOf('__') + 2);
  return TOOL_OP_ALIAS[s] || null;
}

export function deepGet(obj, path) {
  let cur = obj;
  for (const seg of String(path).split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[seg];
  }
  return cur;
}

/** 字符串形式的 arguments 也能解析；非对象返回 null。 */
export function asObject(v) {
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
export function extractFileOp(ev) {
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
export function collectFileOps(events) {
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

// ---------- 事件字段兼容提取 ----------
export function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) {
      const v = obj[k];
      if (typeof v !== 'object' || Array.isArray(v)) return v;
    }
  }
  return undefined;
}

export function toText(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

const TOOL_KEYS = ['tool', 'name', 'toolName', 'tool_name', 'function.name', 'fn'];

export function extractType(ev) {
  const d = ev.data || {};
  const t = pick(d, ['type', 'event', 'kind', 'event_type', 'role']);
  if (t) return String(t);
  if (pick(d, TOOL_KEYS) && (d.input || d.arguments || d.args || d.parameters)) return 'tool_call';
  if (pick(d, ['output', 'result', 'stdout', 'stderr', 'return']) !== undefined) return 'tool_result';
  if (pick(d, ['text', 'content', 'message']) !== undefined) return 'message';
  return 'raw';
}

export function extractTimestamp(ev) {
  const d = ev.data || {};
  return pick(d, ['timestamp', 'ts', 'time', 'created_at', 'createdAt', 'datetime']);
}

export function contentToText(v) {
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

export function extractSummary(ev) {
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

export function matchTypeFilter(type) {
  const f = state.typeFilter;
  if (f === 'all') return true;
  if (f === 'thinking') return type === 'thinking' || type === 'reasoning';
  if (f === 'tool') return type === 'tool_call' || type === 'tool_result' || type === 'command' || type === 'tool';
  if (f === 'message') return type === 'message' || type === 'assistant' || type === 'user' || type === 'system';
  if (f === 'error') return type === 'error' || type === 'timeout' || type === 'warning';
  return true;
}

/** 事件搜索命中：事件类型 / 摘要 / 原始 JSON 文本。 */
export function matchEventQuery(ev, q) {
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
export function matchRunQuery(r, q) {
  if (!q) return true;
  const hay = [r.title, r.model, r.runId, r.workDir, errorReasonOf(r)]
    .filter((v) => v != null && v !== '').join('\n').toLowerCase();
  return hay.includes(q.toLowerCase());
}

// ---------- edit 工具调用 → 行级 Diff 预览 ----------
const DIFF_PREVIEW_LINES = 40;
const DIFF_MAX_CELLS = 250000;

/** tool_call 且工具名含 edit、入参同时有字符串 old_string / new_string 时返回 { oldStr, newStr, tool }。 */
export function extractEditDiff(ev) {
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
export function lineDiff(aText, bText) {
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

// ---------- 事件去噪 / 工具调用成对合并 ----------
/** 纯生命周期心跳：session 事件，或无错误信息、phase 属于 turn/step 边界的 status 事件。 */
export function isHeartbeatEvent(ev) {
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
export function toolNameOf(ev) {
  const d = (ev && ev.data) || {};
  const t = pick(d, TOOL_KEYS) || deepGet(d, 'input.name') || deepGet(d, 'input.tool');
  return t == null ? '' : String(t);
}

/** 工具入参对象（兼容 input / arguments / args / parameters，字符串 JSON 也解析）。 */
export function toolInputOf(ev) {
  const d = (ev && ev.data) || {};
  return asObject(d.input) || asObject(d.arguments) || asObject(d.args) || asObject(d.parameters) || null;
}

/** callId（兼容 callId / call_id / toolCallId / id）。 */
export function callIdOf(ev) {
  const d = (ev && ev.data) || {};
  const v = pick(d, ['callId', 'call_id', 'toolCallId', 'tool_call_id', 'toolUseId', 'id']);
  return v == null ? '' : String(v).trim();
}

/**
 * 工具分类：终端 / 改文件 / 搜索 / 读文件 / 通用。
 * 按名称切词后整段匹配，避免 "tools_list" 里的 ls、"target" 里的 rg 这类子串误判；
 * todo_write 这类「写列表但不动文件」的工具归为通用。
 */
export function toolKindOf(name) {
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
export function toolSummaryOf(name, input) {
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
export function isFailedResult(ev) {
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
export function buildEventItems(events) {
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
export function itemMatchesType(item) {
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
export function itemMatchesQuery(item, q) {
  if (!q) return true;
  if (item.kind === 'step') {
    return matchEventQuery(item.call, q) || (item.result ? matchEventQuery(item.result, q) : false);
  }
  return matchEventQuery(item.ev, q);
}

/** 条目内的成员事件（用于心跳过滤判定）。 */
export function itemEventList(item) {
  if (item.kind === 'step') return item.result ? [item.call, item.result] : [item.call];
  return [item.ev];
}

/** 模型短名：去掉 workbuddy/ openai/ anthropic/ 这类供应商前缀，保留可辨识尾部。 */
export function modelShortName(m) {
  const raw = String(m || '').trim();
  if (!raw) return '';
  const s = raw.replace(/^[^/]+\//, ''); // 去掉 workbuddy/ 之类前缀
  return s.length > 26 ? s.slice(0, 25) + '…' : s;
}

/** 左侧卡片状态条配色 class（running / done / error / interrupted）。 */
export function runStatusClass(r) {
  const st = String((r && r.status) || '');
  if (st === 'running') return 's-running';
  if (st === 'done') return 's-done';
  if (isErrorStatus(st)) return 's-error';
  if (st === 'interrupted') return 's-interrupted';
  return 's-' + st;
}
