// core.mjs — DSH 飞行记录仪 · 数据与任务控制层（零第三方依赖，仅用 Node 内置模块）
// 单一数据源：独立服务端（server.mjs，127.0.0.1:4399）与 Antigravity Sidecar（sidecar.mjs）
// 共用本模块的运行列表、事件读取、强杀与清理逻辑，业务语义与原 server.mjs 100% 一致。
//
// 导出：RUNS_DIR / ID_RE / dirSignature() / listRuns() / loadEvents(runId) /
//       killRun(runId) / cleanupRuns(payload) / isValidRunId(id) / resolveProjectInfo(meta)
//       CONV_PROJECTS_FILE / loadConversationProjects() / saveConversationProjects(map) /
//       getConversationBinding(conversationId) / getRuntimeConversationConfig(conversationId) /
//       bindConversationProjectWithStatus(payload)
// 另导出给 HTTP 传输层复用的辅助面：getRuns()（指纹缓存）/ takeRunsChanges() /
//       invalidateRuns() / cleanupRunsWithStatus(payload)
//       deleteRunWithStatus(payload) / deleteProjectRunsWithStatus(payload)
//       readRecentGatewayBlocks() / deleteGatewayBlock(payload) / clearGatewayBlocks() /
//       readMagpieModelPolicy() / updateMagpieModelPolicy(payload) /
//       readMagpieAutostart() / updateMagpieAutostart(payload) /
//       resolveMagpieExePath() / buildMagpieAutostartCommand() /
//       normalizeProjectNameKey(name)
// 末尾再导出 buildSidecarHtml(publicDir)：Sidecar 单文件前端打包（内联 6 CSS + 17 ESM IIFE）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { execFile, spawnSync } from 'node:child_process';

/** 运行日志根目录：~/.dsh-runs */
export const RUNS_DIR = path.join(os.homedir(), '.dsh-runs');
/** 运行时指针文件：记录当前服务端的 projectRoot / publicDir / watchScript */
export const RUNTIME_FILE = path.join(RUNS_DIR, 'runtime.json');
/** 静态资源扩展名 -> Content-Type（静态清单与安全读取共用唯一映射） */
export const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};
/** 静态资源中按文本（utf8）读取的扩展名 */
const TEXT_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg']);
/** 最近一次 listMetaFiles() 读目录失败的健康信息；成功时清零 */
let lastRunsReadError = null;
/** 项目别名映射文件：rawProject -> 自定义项目名 */
const ALIASES_FILE = path.join(RUNS_DIR, 'project-aliases.json');
/** 会话项目绑定文件：conversationId -> rawProject */
export const CONV_PROJECTS_FILE = path.join(RUNS_DIR, 'conversation-projects.json');
/** 无新事件超过该时长即判定 stalled（前端黄灯预警） */
export const STALL_MS = 60 * 1000;
/** pid 缺失的 running 任务：距 startTime 与最后事件均超该时长才自愈 */
export const MISSING_PID_STALE_MS = 5 * 60 * 1000;
/** runId 合法字符集（同时用于目录穿越防护） */
export const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const META_RE = /^(.+)\.meta\.json$/;

function readText(file) {
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
}

function parseTimeMs(value) {
  if (typeof value !== 'string' || !value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function toIso(ms) {
  return new Date(ms).toISOString();
}

function tokenCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function emptyUsageSummary() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    cacheHitRate: 0,
    outputTokPerSec: null,
    totalTokPerSec: null,
  };
}

/** 防短时毛刺：有效耗时低于 500ms 时速率无统计意义，一律给 null（不展示 0/Infinity）。 */
const MIN_RATE_MS = 500;

/**
 * 由 usage 汇总 + meta 推导 Token 速率（tok/s），保留 1 位小数。
 * 有效耗时优先级：meta.durationMs > (done) endTime-startTime > (running) lastEventMs/now-startTime。
 * @returns {{outputTokPerSec: number|null, totalTokPerSec: number|null}}
 */
function computeUsageRates(usageSummary, meta, lastEventMs) {
  const out = { outputTokPerSec: null, totalTokPerSec: null };
  if (!usageSummary || typeof usageSummary !== 'object') return out;
  const m = meta && typeof meta === 'object' ? meta : {};

  let elapsedMs = null;
  const durationMs = Number(m.durationMs);
  if (Number.isFinite(durationMs) && durationMs > 0) {
    elapsedMs = durationMs;
  } else {
    const startMs = parseTimeMs(m.startTime);
    if (startMs !== null) {
      if (m.status !== 'running') {
        const endMs = parseTimeMs(m.endTime);
        if (endMs !== null && endMs > startMs) elapsedMs = endMs - startMs;
      } else {
        const refMs = lastEventMs != null && lastEventMs > startMs ? lastEventMs : Date.now();
        elapsedMs = refMs - startMs;
      }
    }
  }

  if (!Number.isFinite(elapsedMs) || elapsedMs < MIN_RATE_MS) return out;
  const sec = elapsedMs / 1000;
  const outputTokens = Number(usageSummary.outputTokens);
  const totalTokens = Number(usageSummary.totalTokens);
  if (Number.isFinite(outputTokens) && outputTokens > 0) {
    out.outputTokPerSec = Math.round((outputTokens / sec) * 10) / 10;
  }
  if (Number.isFinite(totalTokens) && totalTokens > 0) {
    out.totalTokPerSec = Math.round((totalTokens / sec) * 10) / 10;
  }
  return out;
}

function listMetaFiles() {
  let names = [];
  try {
    names = fs.readdirSync(RUNS_DIR);
    lastRunsReadError = null;
  } catch (err) {
    lastRunsReadError = {
      code: (err && err.code) || 'ERR',
      message: (err && err.message) || String(err),
      at: new Date().toISOString(),
    };
    return [];
  }
  return names.filter((n) => META_RE.test(n) && ID_RE.test(n) && !n.includes('..'));
}

/** 运行目录读取健康状态（供 /api/config 等诊断面暴露）。 */
export function getRunsReadHealth() {
  return {
    runsDir: RUNS_DIR,
    exists: fs.existsSync(RUNS_DIR),
    lastError: lastRunsReadError,
  };
}

/** 写入运行时指针文件；失败仅记录日志，绝不中断服务启动。 */
export function writeRuntimePointer(info) {
  const payload = info && typeof info === 'object' ? info : {};
  try {
    fs.mkdirSync(RUNS_DIR, { recursive: true });
    fs.writeFileSync(
      RUNTIME_FILE,
      JSON.stringify({
        projectRoot: String(payload.projectRoot || ''),
        publicDir: String(payload.publicDir || ''),
        watchScript: String(payload.watchScript || ''),
        updatedAt: new Date().toISOString(),
      }, null, 2),
      { encoding: 'utf8' },
    );
    return true;
  } catch (err) {
    console.error('[runtime]', RUNTIME_FILE, (err && err.message) || String(err));
    return false;
  }
}

/** 递归列出 public 目录下的静态资源（跳过点开头目录与 node_modules），返回 POSIX URL 数组。 */
export function listPublicAssets(publicDir) {
  const base = path.resolve(publicDir);
  const out = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { console.error('[static-list]', dir, (err && err.message) || String(err)); return; }
    for (const ent of entries) {
      const name = ent.name;
      if (name.startsWith('.') || name === 'node_modules') continue;
      const full = path.join(dir, name);
      if (ent.isDirectory()) { walk(full); continue; }
      if (!ent.isFile()) continue;
      const ext = path.extname(name).toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(STATIC_MIME, ext)) continue;
      out.push('/' + path.relative(base, full).split(path.sep).join('/'));
    }
  };
  walk(base);
  return out.sort();
}

/** 安全解析 public 下的 URL 路径：边界校验 + 存在性/文件类型判定。 */
export function resolvePublicAsset(publicDir, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(String(urlPath ?? ''));
  } catch {
    return { ok: false, status: 400, error: 'bad request' };
  }
  const rel = !decoded || decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const base = path.resolve(publicDir);
  const file = path.resolve(base, rel);
  if (file !== base && !file.startsWith(base + path.sep)) {
    return { ok: false, status: 403, error: 'forbidden' };
  }
  let st;
  try {
    st = fs.statSync(file);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: false, status: 404, error: 'not found' };
    return { ok: false, status: 500, error: 'internal error' };
  }
  if (!st.isFile()) return { ok: false, status: 404, error: 'not found' };
  const ext = path.extname(file).toLowerCase();
  return { ok: true, file, ext, contentType: STATIC_MIME[ext] || 'application/octet-stream' };
}

/** 读取静态资源：文本类返回字符串，其它返回 Buffer；失败带状态码与纯文本。 */
export function readPublicAsset(publicDir, urlPath) {
  const res = resolvePublicAsset(publicDir, urlPath);
  if (!res.ok) {
    return { ok: false, status: res.status, contentType: 'text/plain; charset=utf-8', body: res.error };
  }
  try {
    const isText = TEXT_EXTS.has(res.ext);
    const body = fs.readFileSync(res.file, isText ? 'utf8' : null);
    return { ok: true, status: 200, contentType: res.contentType, body, file: res.file };
  } catch (err) {
    console.error('[static-read]', res.file, (err && err.message) || String(err));
    return { ok: false, status: 500, contentType: 'text/plain; charset=utf-8', body: 'internal error' };
  }
}

function metaFileOf(runId) {
  return path.join(RUNS_DIR, runId + '.meta.json');
}

function jsonlFileOf(runId) {
  return path.join(RUNS_DIR, runId + '.jsonl');
}

/** 读取项目别名映射：文件缺失/损坏返回 {}；仅保留非空字符串键值。 */
export function loadProjectAliases() {
  let data;
  try { data = JSON.parse(readText(ALIASES_FILE)); } catch { return {}; }
  const aliases = {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) return aliases;
  for (const [key, value] of Object.entries(data)) {
    if (typeof key === 'string' && key && typeof value === 'string' && value) aliases[key] = value;
  }
  return aliases;
}

/** 写入项目别名映射（UTF-8、2 空格缩进；确保运行目录存在）。 */
export function saveProjectAliases(map) {
  const aliases = map && typeof map === 'object' && !Array.isArray(map) ? map : {};
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  fs.writeFileSync(ALIASES_FILE, JSON.stringify(aliases, null, 2), { encoding: 'utf8' });
}

/** 读取会话 -> 项目绑定：文件缺失/损坏返回 {}；仅保留非空字符串键与 trim 后非空值。 */
export function loadConversationProjects() {
  let data;
  try { data = JSON.parse(readText(CONV_PROJECTS_FILE)); } catch { return {}; }
  const bindings = {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) return bindings;
  for (const [key, value] of Object.entries(data)) {
    if (typeof key !== 'string' || !key) continue;
    if (typeof value !== 'string') continue;
    const project = value.trim();
    if (project) bindings[key] = project;
  }
  return bindings;
}

/** 写入会话 -> 项目绑定（UTF-8、2 空格缩进；确保运行目录存在）。 */
export function saveConversationProjects(map) {
  const bindings = map && typeof map === 'object' && !Array.isArray(map) ? map : {};
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  fs.writeFileSync(CONV_PROJECTS_FILE, JSON.stringify(bindings, null, 2), { encoding: 'utf8' });
}

/** 查询单个会话的项目绑定：{ rawProject, project }（未绑定均为空串，project 已应用别名）。 */
export function getConversationBinding(conversationId) {
  const id = String(conversationId || '').trim();
  const raw = id ? String(loadConversationProjects()[id] || '').trim() : '';
  if (!raw) return { rawProject: '', project: '' };
  const aliases = loadProjectAliases();
  return { rawProject: raw, project: aliases[raw] || raw };
}

/** 汇总运行时对话绑定配置：返回指定对话当前绑定及全部绑定表（含别名映射后的显示名）。 */
export function getRuntimeConversationConfig(conversationId) {
  const id = String(conversationId || '').trim();
  const bindingsMap = loadConversationProjects();
  const aliases = loadProjectAliases();
  const raw = id ? String(bindingsMap[id] || '').trim() : '';
  const boundProject = raw ? (aliases[raw] || raw) : '';
  const bindings = {};
  for (const [cid, rawProj] of Object.entries(bindingsMap)) {
    bindings[cid] = aliases[rawProj] || rawProj;
  }
  return {
    conversationId: id,
    boundProject,
    rawBoundProject: raw,
    bindings,
  };
}

/**
 * 会话项目绑定/解绑（持久化到 conversation-projects.json）。
 * payload：{ conversationId, project, unbind? }；project 为空或 unbind=true 即解绑。
 * @returns {{status:number, body:object}}
 */
export function bindConversationProjectWithStatus(payload = {}) {
  const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const conversationId = String(p.conversationId || '').trim();
  if (!conversationId || /[\s\u0000-\u001F\u007F]/.test(conversationId) || conversationId.length > 128) {
    return { status: 400, body: { error: 'invalid_conversation_id', message: '缺少或无效的 conversationId' } };
  }

  const map = loadConversationProjects();
  const project = String(p.project ?? '').trim();
  if (p.unbind === true || project === '') {
    if (Object.prototype.hasOwnProperty.call(map, conversationId)) {
      delete map[conversationId];
      saveConversationProjects(map);
      invalidateRuns();
    }
    return {
      status: 200,
      body: { ok: true, conversationId, project: '', rawProject: '', unbound: true, bindings: map },
    };
  }

  if (project === 'all' || project.length > 60) {
    return { status: 400, body: { error: 'invalid_project', message: '项目名称不能为空、all 或超过 60 字符' } };
  }
  map[conversationId] = project;
  saveConversationProjects(map);
  const aliases = loadProjectAliases();
  const displayProject = aliases[project] || project;
  invalidateRuns();
  return {
    status: 200,
    body: { ok: true, conversationId, project: displayProject, rawProject: project, unbound: false, bindings: map },
  };
}

/** runId 合法性判定（独立服务端与 Sidecar 共用的唯一入口）。 */
export function isValidRunId(id) {
  return typeof id === 'string' && ID_RE.test(id) && !id.includes('..');
}

/** 目录指纹：文件名 + 大小 + mtime */
export function dirSignature() {
  const parts = [];
  for (const name of listMetaFiles()) {
    for (const f of [name, name.replace(META_RE, '$1.jsonl')]) {
      try { const s = fs.statSync(path.join(RUNS_DIR, f)); parts.push(f + ':' + s.size + ':' + s.mtimeMs); } catch { /* 缺失 */ }
    }
  }
  try { const s = fs.statSync(ALIASES_FILE); parts.push('project-aliases.json:' + s.size + ':' + s.mtimeMs); } catch { /* 未配置 */ }
  try { const s = fs.statSync(CONV_PROJECTS_FILE); parts.push('conversation-projects.json:' + s.size + ':' + s.mtimeMs); } catch { parts.push('conversation-projects.json:missing'); }
  return parts.join('|');
}

const ERROR_REASON_MAX = 160;

/** 压缩多余换行/空白并截断到 160 字符，用于精简的 errorReason。 */
function clipErrorText(value) {
  if (typeof value !== 'string') return '';
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > ERROR_REASON_MAX ? flat.slice(0, ERROR_REASON_MAX) : flat;
}

/**
 * 从单条事件中提取异常文本（已压缩换行、截断至 160 字符）；无异常返回 ''。
 * 1. reason.kind === 'error' 或存在 reason.error：取 reason.error.message，带 code 时拼为 "[code] message"
 * 2. type === 'error'：取 message / error.message / text
 * 3. type === 'raw' 且文本以 dsh:/Error:/Fatal/Exception 开头：取该行文本
 */
function extractErrorText(data) {
  if (!data || typeof data !== 'object') return '';

  const reason = data.reason;
  if (reason && typeof reason === 'object' && (reason.kind === 'error' || reason.error)) {
    const err = reason.error;
    const message = typeof err === 'string'
      ? err
      : (err && typeof err === 'object' ? (err.message || err.text || '') : '');
    const body = message || (typeof reason.message === 'string' ? reason.message : '');
    const code = err && typeof err === 'object' && err.code ? String(err.code) : '';
    if (body) return clipErrorText(code ? `[${code}] ${body}` : body);
    if (code) return clipErrorText(`[${code}]`);
  }

  if (data.type === 'error') {
    const clipped = clipErrorText(data.message || (data.error && data.error.message) || data.text);
    if (clipped) return clipped;
  }

  if (data.type === 'raw' && typeof data.text === 'string' && /^(dsh:|Error:|Fatal|Exception)/i.test(data.text.trim())) {
    const clipped = clipErrorText(data.text);
    if (clipped) return clipped;
  }

  return '';
}

/**
 * 扫描 .jsonl：统计事件数、聚合 usage、计算最后事件时间、记录最后一条异常文本。
 * usage 可能出现在 status/step_end，也可能出现在任意带 usage 对象的事件中，逐条累加。
 * maxTokens：命中 type === 'final' 且 reason.kind === 'max-tokens' 即置 true——
 *            这正是「模型把输出写到上限被截断」的收尾方式，进程仍可能以退出码 0 / status=done 结束，
 *            因此绝不能只靠退出码判定，必须在事件流里单独识别。
 */
function scanJsonl(file) {
  const result = {
    eventCount: 0,
    usageSummary: emptyUsageSummary(),
    lastEventMs: null,
    mtimeMs: null,
    errorReason: '',
    maxTokens: false,
  };
  try {
    const st = fs.statSync(file);
    if (st.isFile()) {
      result.mtimeMs = st.mtimeMs;
      result.lastEventMs = st.mtimeMs;
    }
  } catch { /* 尚无 jsonl */ }

  let text = '';
  try { text = readText(file); } catch { /* 尚无事件 */ }

  const sum = result.usageSummary;
  let lastTs = null;
  for (const line of text.split('\n')) {
    const raw = line.trim();
    if (!raw) continue;
    result.eventCount++;

    let data;
    try { data = JSON.parse(raw); } catch { continue; }
    if (!data || typeof data !== 'object') continue;

    const usage = data.usage;
    if (usage && typeof usage === 'object') {
      const input = tokenCount(usage.inputTokens);
      const output = tokenCount(usage.outputTokens);
      const cacheRead = tokenCount(usage.cacheReadTokens);
      sum.inputTokens += input;
      sum.outputTokens += output;
      sum.cacheReadTokens += cacheRead;
      if (usage.totalTokens === undefined || usage.totalTokens === null) {
        sum.totalTokens += input + output + cacheRead;
      } else {
        sum.totalTokens += tokenCount(usage.totalTokens);
      }
    }

    const ts = parseTimeMs(data.ts);
    if (ts !== null && (lastTs === null || ts > lastTs)) lastTs = ts;

    const errorText = extractErrorText(data);
    if (errorText) result.errorReason = errorText;

    if (data.type === 'final' && data.reason && typeof data.reason === 'object' && data.reason.kind === 'max-tokens') {
      result.maxTokens = true;
    }
  }

  if (lastTs !== null && (result.lastEventMs === null || lastTs > result.lastEventMs)) result.lastEventMs = lastTs;

  const denom = sum.inputTokens + sum.cacheReadTokens;
  sum.cacheHitRate = denom > 0 ? Math.round((sum.cacheReadTokens / denom) * 100) : 0;
  return result;
}

/**
 * 按状态给出 errorReason：done/running 返回 ""；
 * 异常状态优先用 jsonl 中最后一条异常文本，为空时按状态兜底。
 */
function resolveErrorReason(meta, scan) {
  const status = meta && typeof meta.status === 'string' ? meta.status : '';
  if (status === 'done' || status === 'running') return '';
  if (status !== 'error' && status !== 'timeout_thinking' && status !== 'timeout_idle' && status !== 'interrupted') return '';

  const fromLog = scan && typeof scan.errorReason === 'string' ? scan.errorReason : '';
  if (fromLog) return fromLog;

  if (status === 'timeout_thinking') return '思考超时熔断（退出码 125）';
  if (status === 'timeout_idle') return '输出静默或总时长超时（退出码 124）';
  if (status === 'interrupted') return '任务被手动终止或进程意外中断';

  const exitCode = meta.exitCode;
  return exitCode !== null && exitCode !== undefined && exitCode !== ''
    ? `进程异常退出（退出码 ${exitCode}）`
    : '任务执行异常';
}

/** 最后一条事件时间（含 jsonl mtime）；没有事件时回退到 meta 的 endTime/startTime。 */
function resolveLastEventTime(scan, meta) {
  if (scan.lastEventMs !== null) return toIso(scan.lastEventMs);
  const endMs = parseTimeMs(meta.endTime);
  if (endMs !== null) return toIso(endMs);
  const startMs = parseTimeMs(meta.startTime);
  if (startMs !== null) return toIso(startMs);
  return null;
}

/** pid 存活探测：ESRCH 才算不存在；EPERM 等一律保守视为仍存活，避免误杀。 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'ESRCH') return false;
    return true;
  }
}

function writeMetaFile(runId, meta) {
  const file = metaFileOf(runId);
  const body = JSON.stringify(meta, null, 2) + '\n';
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  try {
    fs.writeFileSync(tmp, body, { encoding: 'utf8' });
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* 清理临时文件 */ }
    fs.writeFileSync(file, body, { encoding: 'utf8' });
  }
}

/** 僵尸 running 自愈：pid 已不存在，或 pid 缺失且距 startTime 超 5 分钟且无新事件。 */
function maybeHealRun(meta, runId, scan) {
  if (!meta || meta.status !== 'running') return false;

  const pid = Number(meta.pid);
  const hasPid = Number.isInteger(pid) && pid > 0;
  const now = Date.now();
  const startMs = parseTimeMs(meta.startTime);
  let shouldHeal = false;

  if (hasPid) {
    shouldHeal = !isPidAlive(pid);
  } else {
    const referenceMs = scan.eventCount > 0 && scan.lastEventMs !== null ? scan.lastEventMs : startMs;
    shouldHeal = startMs !== null
      && now - startMs > MISSING_PID_STALE_MS
      && referenceMs !== null
      && now - referenceMs > MISSING_PID_STALE_MS;
  }
  if (!shouldHeal) return false;

  const endMs = scan.eventCount > 0 && scan.lastEventMs !== null ? scan.lastEventMs : now;
  meta.status = 'interrupted';
  meta.endTime = toIso(endMs);
  meta.durationMs = startMs !== null ? Math.round(Math.max(0, endMs - startMs)) : null;
  try {
    writeMetaFile(runId, meta);
    console.warn(`[heal] ${runId}: running -> interrupted（pid=${hasPid ? pid : '缺失'}，已确认进程不存在或状态过期）`);
  } catch (err) {
    console.error('[heal]', runId, err.message);
  }
  return true;
}

function computeStalled(run, now) {
  if (!run || run.status !== 'running' || !run.lastEventTime) return false;
  const t = parseTimeMs(run.lastEventTime);
  return t !== null && now - t > STALL_MS;
}

// ---------------------------------------------------------------------------
// 项目归类（projectName / projectKey）
// 判定优先级：① meta.project → ② 会话绑定（conversation-projects.json）
// → ③ workDir 向上最多 4 层查找 .dsh-project 锚点文件
// → ④ workDir 向上最多 4 层寻找含 .git / .ai-memory 的目录
// → ⑤ workDir 末段目录名 → 未分类。同批任务再按「最短祖先路径」做子目录二次归并。
// 防误吸：workDir 自身已是独立仓库根（含 .git / .ai-memory）或同 workDir 已有显式项目名时，
// 不再被父目录（如 03-桌面与效率工具）的最短祖先吸走。
// 标记探测结果按目录缓存，避免同一祖先被反复 statSync。
// ---------------------------------------------------------------------------
const PROJECT_MARKERS = ['.git', '.ai-memory'];
const PROJECT_ASCEND_LIMIT = 4;
const PROJECT_PROBE_CACHE_MAX = 1024;
const PROJECT_UNCATEGORIZED_NAME = '未分类';
const PROJECT_UNCATEGORIZED_KEY = 'uncategorized';
/** 用户主目录：绝不被认作项目根（否则 C:\Users\30201 会变成名为 30201 的假项目）。 */
const PROJECT_HOME_DIR = normalizeProjectDir(os.homedir()).toLowerCase();
const projectProbeCache = new Map();

/** 统一分隔符为 `/`、去掉末尾多余的 `/`（保留盘符根 `C:/` 与 UNC 前缀 `//`）。 */
function normalizeProjectDir(value) {
  if (typeof value !== 'string') return '';
  let dir = value.trim().replace(/\\/g, '/');
  if (!dir) return '';
  dir = dir.startsWith('//') ? '//' + dir.slice(2).replace(/\/{2,}/g, '/') : dir.replace(/\/{2,}/g, '/');
  while (dir.length > 1 && dir.endsWith('/') && !/^[A-Za-z]:\/$/.test(dir)) dir = dir.slice(0, -1);
  return dir;
}

function dirBaseName(dir) {
  const idx = dir.lastIndexOf('/');
  if (idx < 0) return dir;
  return dir.slice(idx + 1) || dir;
}

function joinProbePath(dir, name) {
  return dir.endsWith('/') ? dir + name : dir + '/' + name;
}

/** 目录探测（存在性 + 是否含项目标记），结果按目录缓存。 */
function probeProjectDir(dir) {
  const cached = projectProbeCache.get(dir);
  if (cached) return cached;
  const probe = { isDir: false, marker: false };
  try { probe.isDir = fs.statSync(dir).isDirectory(); } catch { probe.isDir = false; }
  if (probe.isDir) {
    for (const marker of PROJECT_MARKERS) {
      try { fs.statSync(joinProbePath(dir, marker)); probe.marker = true; break; } catch { /* 无该标记 */ }
    }
  }
  if (projectProbeCache.size >= PROJECT_PROBE_CACHE_MAX) projectProbeCache.clear();
  projectProbeCache.set(dir, probe);
  return probe;
}

function projectParentDir(dir) {
  if (dir === '/' || /^[A-Za-z]:\/$/.test(dir)) return '';
  const idx = dir.lastIndexOf('/');
  if (idx < 0) return '';
  if (idx === 0) return '/';
  const parent = dir.slice(0, idx);
  return /^[A-Za-z]:$/.test(parent) ? parent + '/' : parent;
}

/** 从 dir 起向上最多 PROJECT_ASCEND_LIMIT 层找含标记的目录，未找到返回 ''。 */
function findProjectMarkerRoot(dir) {
  let cur = dir;
  for (let depth = 0; depth <= PROJECT_ASCEND_LIMIT; depth++) {
    // 主目录即使含 .git / .ai-memory 也不是项目根：跳过并继续向上找。
    if (!PROJECT_HOME_DIR || cur.toLowerCase() !== PROJECT_HOME_DIR) {
      if (probeProjectDir(cur).marker) return cur;
    }
    const parent = projectParentDir(cur);
    if (!parent || parent === cur) return '';
    cur = parent;
  }
  return '';
}

/** 从 dir 起向上最多 PROJECT_ASCEND_LIMIT 层查找 `.dsh-project` 普通文件，取首行非空文本（≤ 60 字符）。 */
function findDshProjectAnchor(dir) {
  let cur = dir;
  for (let depth = 0; depth <= PROJECT_ASCEND_LIMIT; depth++) {
    const file = joinProbePath(cur, '.dsh-project');
    try {
      if (fs.statSync(file).isFile()) {
        const lines = readText(file).split(/\r?\n/);
        for (const raw of lines) {
          const line = raw.trim();
          if (!line) continue;
          // 保留字（看板筛选关键字 all / 中文「未分类」）绝不能作为项目名，否则会与筛选冲突。
          if (line.toLowerCase() === 'all' || line === PROJECT_UNCATEGORIZED_NAME) continue;
          return line.length > 60 ? line.slice(0, 60).trim() : line;
        }
        return '';
      }
    } catch { /* 该层无锚点文件 */ }
    const parent = projectParentDir(cur);
    if (!parent || parent === cur) return '';
    cur = parent;
  }
  return '';
}

/**
 * 单条 run 的归类推导结果（含内部 path/explicit，供同批二次归并使用）。
 * 5 级优先级：meta.project → 会话绑定 → .dsh-project 锚点 → .git/.ai-memory → workDir 末段。
 * @param {object} meta 运行元数据
 * @param {object} [convMap] 会话绑定映射（缺省时按需读取）
 */
function deriveProjectEntry(meta, convMap) {
  const dir = normalizeProjectDir(meta && meta.workDir);
  const explicit = meta && typeof meta.project === 'string' ? meta.project.trim() : '';
  if (explicit) {
    return {
      explicit: true,
      path: '',
      workDir: dir,
      projectName: explicit,
      projectKey: normalizeProjectNameKey(explicit),
    };
  }

  const conversationId = String((meta && meta.conversationId) || '').trim();
  if (conversationId) {
    const bindings = convMap && typeof convMap === 'object' ? convMap : loadConversationProjects();
    const bound = bindings && typeof bindings[conversationId] === 'string' ? bindings[conversationId].trim() : '';
    if (bound) {
      // explicit: true — 防止 mergeProjectEntries 把它按 workDir 吞并回父工作区。
      return {
        explicit: true,
        path: '',
        workDir: dir,
        projectName: bound,
        projectKey: normalizeProjectNameKey(bound),
      };
    }
  }

  if (!dir) {
    return {
      explicit: false,
      path: '',
      workDir: '',
      ownRoot: false,
      projectName: PROJECT_UNCATEGORIZED_NAME,
      projectKey: PROJECT_UNCATEGORIZED_KEY,
    };
  }
  const anchorName = findDshProjectAnchor(dir);
  if (anchorName) {
    return {
      explicit: true,
      path: '',
      workDir: dir,
      projectName: anchorName,
      projectKey: normalizeProjectNameKey(anchorName),
    };
  }
  // workDir 就是用户主目录：不产生 <用户名> 假项目，直接归入未分类。
  if (PROJECT_HOME_DIR && dir.toLowerCase() === PROJECT_HOME_DIR) {
    return {
      explicit: false,
      path: '',
      workDir: dir,
      ownRoot: false,
      projectName: PROJECT_UNCATEGORIZED_NAME,
      projectKey: PROJECT_UNCATEGORIZED_KEY,
    };
  }
  const root = findProjectMarkerRoot(dir);
  const name = dirBaseName(root || dir);
  // ownRoot：workDir 自身就是独立仓库根（含 .git / .ai-memory），子仓库不再被父目录最短祖先吸走。
  return {
    explicit: false,
    path: dir,
    workDir: dir,
    ownRoot: probeProjectDir(dir).marker,
    projectName: name,
    projectKey: normalizeProjectNameKey(name),
  };
}

/**
 * 子目录二次归并：路径 B 若在路径 A 之下，统一归到祖先 A 的项目。
 * 防误吸规则（v1.2）：
 * ① 同 workDir 已有显式项目名（meta.project / 会话绑定 / .dsh-project）时，该目录的
 *   无标记记录保留自身派生名，不再被父目录最短祖先吞并（显式名只属于该条记录，不向下传染）；
 * ② workDir 自身就是独立仓库根（含 .git / .ai-memory）的条目，绝不被父目录最短祖先吞并
 *   —— 典型：03-桌面与效率工具/tools/dsh-flight-recorder 自身是仓库，不再回归父目录；
 * ③ 其余条目优先归入「最近的」独立仓库根祖先，没有仓库根祖先时才退回最短祖先。
 */
function mergeProjectEntries(entries) {
  const byPath = new Map();
  for (const e of entries) {
    if (e.explicit || !e.path) continue;
    const key = e.path.toLowerCase();
    if (!byPath.has(key)) byPath.set(key, e);
  }
  const explicitByWorkDir = new Map();
  for (const e of entries) {
    if (!e.explicit || !e.workDir) continue;
    const key = e.workDir.toLowerCase();
    if (!explicitByWorkDir.has(key)) explicitByWorkDir.set(key, e);
  }
  const ancestors = [...byPath.keys()].sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
  const isAncestorOf = (cand, lower) => lower.startsWith(cand.endsWith('/') ? cand : cand + '/');
  for (const e of entries) {
    if (e.explicit || !e.path) continue;
    const lower = e.path.toLowerCase();
    // ① 同 workDir 已有显式项目名：该目录已被显式项目声明，保留自身派生命名即可。
    if (explicitByWorkDir.has(lower)) continue;
    let shortest = null;
    let nearestRoot = null;
    let nearestRootLen = -1;
    for (const cand of ancestors) {
      if (cand === lower) continue;
      if (cand.length >= lower.length) break; // 已按长度升序：更长的路径不可能是祖先
      if (!isAncestorOf(cand, lower)) continue;
      const candEntry = byPath.get(cand);
      if (!shortest) shortest = candEntry;
      if (candEntry && candEntry.ownRoot && cand.length > nearestRootLen) {
        nearestRoot = candEntry;
        nearestRootLen = cand.length;
      }
    }
    // ② 自身是独立仓库根：任何祖先都不得接管；③ 否则优先最近的仓库根祖先。
    const hit = e.ownRoot ? null : (nearestRoot || shortest);
    if (hit) {
      e.projectName = hit.projectName;
      e.projectKey = hit.projectKey;
    }
  }
  return entries;
}

/**
 * 迭代 / 版本后缀白名单（在规范化键尾部匹配）：
 * 二改 / 三改 … 十改、改版、备份、副本、v2 / v3…、copy、bak。
 */
const PROJECT_NAME_SUFFIX_RE = /(?:[二三四五六七八九十]改|改版|备份|副本|v\d{1,2}|copy|bak)$/;

/**
 * 项目名称规范化键：去空格 / `-` / `_` 并转小写，再剥离末尾迭代 / 版本后缀。
 * 例：feiyuapi-widget、FeiYuApiWidget、feiyu_api_widget → feiyuapiwidget。
 * 迭代名合并：Eta二改 / Eta-改版 / Eta v2 / Eta副本 → eta（后端与 public/js/data/projects.js 必须逐字一致）。
 * 安全阀：仅当剥离后剩余长度 >= 2 时生效，`v2` / `二改` 这类纯后缀短名原样保留；
 * 循环剥离以支持叠加后缀（如 `Eta二改备份` → eta）。
 */
export function normalizeProjectNameKey(name) {
  let key = String(name == null ? '' : name).replace(/[\s\-_]+/g, '').toLowerCase();
  for (;;) {
    if (!PROJECT_NAME_SUFFIX_RE.test(key)) break;
    const stripped = key.replace(PROJECT_NAME_SUFFIX_RE, '');
    if (stripped.length < 2) break;
    if (stripped === key) break;
    key = stripped;
  }
  return key;
}

/** 名称「更规范」判定：含大写字母或中文的名称优先作为主项目名。 */
function isPrettierProjectName(name) {
  return /[A-Z\u4e00-\u9fff]/.test(String(name || ''));
}

/**
 * 同一规范化键下的自动合并（以项目名称为主）：
 * 统计每种写法出现次数，取次数最多者为主项目名；次数相同优先含大写/中文的更规范写法。
 * 未分类不参与合并。
 */
function mergeProjectNamesByName(entries) {
  const groups = new Map(); // 规范键 -> Map<原名称, 次数>
  for (const e of entries) {
    if (!e || !e.projectName || e.projectKey === PROJECT_UNCATEGORIZED_KEY) continue;
    const key = normalizeProjectNameKey(e.projectName);
    if (!key) continue;
    let counts = groups.get(key);
    if (!counts) {
      counts = new Map();
      groups.set(key, counts);
    }
    counts.set(e.projectName, (counts.get(e.projectName) || 0) + 1);
  }

  const canonical = new Map(); // 规范键 -> 主项目名
  for (const [key, counts] of groups) {
    let bestName = '';
    let bestCount = -1;
    let bestPrettier = false;
    for (const [name, count] of counts) {
      const prettier = isPrettierProjectName(name);
      if (count > bestCount || (count === bestCount && prettier && !bestPrettier)) {
        bestName = name;
        bestCount = count;
        bestPrettier = prettier;
      }
    }
    canonical.set(key, bestName);
  }

  for (const e of entries) {
    if (!e || !e.projectName || e.projectKey === PROJECT_UNCATEGORIZED_KEY) continue;
    const hit = canonical.get(normalizeProjectNameKey(e.projectName));
    if (!hit) continue;
    e.projectName = hit;
    e.projectKey = normalizeProjectNameKey(hit);
  }
  return entries;
}

/**
 * 单条 run 的项目归类（meta.project → 会话绑定 → .dsh-project 锚点 → workDir 标记目录 → 末段 → 未分类）。
 * @param {object} meta 运行元数据
 * @param {object} [convMap] 会话绑定映射；缺省时内部按需读取 conversation-projects.json
 * @returns {{projectName: string, projectKey: string}}
 */
export function resolveProjectInfo(meta, convMap) {
  const entry = deriveProjectEntry(meta, convMap);
  return { projectName: entry.projectName, projectKey: entry.projectKey };
}

/** 全量扫描 .dsh-runs（含僵尸自愈与 stalled 判定），返回按 startTime 倒序的运行数组。 */
function loadRuns() {
  const runs = [];
  const projectEntries = [];
  const convMap = loadConversationProjects();
  for (const name of listMetaFiles()) {
    const file = path.join(RUNS_DIR, name);
    let meta;
    try { meta = JSON.parse(readText(file)); } catch { continue; }
    if (!meta || typeof meta !== 'object') continue;
    const runId = name.replace(META_RE, '$1');
    if (!meta.runId) meta.runId = runId;
    const scan = scanJsonl(jsonlFileOf(runId));
    maybeHealRun(meta, runId, scan);
    const lastEventTime = resolveLastEventTime(scan, meta);
    const lastMs = parseTimeMs(lastEventTime);
    const rates = computeUsageRates(scan.usageSummary, meta, lastMs);
    scan.usageSummary.outputTokPerSec = rates.outputTokPerSec;
    scan.usageSummary.totalTokPerSec = rates.totalTokPerSec;
    const project = deriveProjectEntry(meta, convMap);
    projectEntries.push(project);
    runs.push({
      ...meta,
      conversationId: String(meta.conversationId || '').trim(),
      projectName: project.projectName,
      projectKey: project.projectKey,
      eventCount: scan.eventCount,
      usageSummary: scan.usageSummary,
      lastEventTime,
      errorReason: resolveErrorReason(meta, scan),
      maxTokens: scan.maxTokens === true,
      stalled: meta.status === 'running' && lastMs !== null && Date.now() - lastMs > STALL_MS,
    });
  }
  mergeProjectEntries(projectEntries);
  mergeProjectNamesByName(projectEntries);
  for (let i = 0; i < runs.length; i++) {
    runs[i].projectName = projectEntries[i].projectName;
    runs[i].projectKey = projectEntries[i].projectKey;
    runs[i].project = projectEntries[i].projectName;
  }
  const aliases = loadProjectAliases();
  for (const r of runs) {
    r.rawProject = r.project;
    if (aliases[r.rawProject]) {
      r.project = aliases[r.rawProject];
      r.projectName = aliases[r.rawProject];
    }
  }
  runs.sort((a, b) => String(b.startTime || '').localeCompare(String(a.startTime || '')) || String(b.runId).localeCompare(String(a.runId)));
  return runs;
}

// 指纹缓存：目录未变化时不重复读取解析；stalled 随时间变化，因此每次访问都刷新。
let cache = { sig: null, runs: [], changed: [] };

/** 指纹缓存访问：目录变化 → 重算并给出变更 runId 集合；否则只刷新 stalled。 */
export function getRuns() {
  const sig = dirSignature();
  const now = Date.now();
  if (sig !== cache.sig) {
    const prev = new Map(cache.runs.map((r) => [r.runId, r]));
    const runs = loadRuns();
    const changed = runs.filter((r) => JSON.stringify(prev.get(r.runId)) !== JSON.stringify(r)).map((r) => r.runId);
    for (const id of prev.keys()) if (!runs.some((r) => r.runId === id)) changed.push(id);
    cache = { sig, runs, changed };
  } else {
    const changed = [];
    for (const r of cache.runs) {
      const stalled = computeStalled(r, now);
      if (r.stalled !== stalled) {
        r.stalled = stalled;
        changed.push(r.runId);
      }
    }
    if (changed.length) cache.changed = [...new Set([...(cache.changed || []), ...changed])];
  }
  return cache;
}

/** 运行列表（走指纹缓存，与 dirSignature() 配套）。 */
export function listRuns() {
  return getRuns().runs;
}

/** 强制下次访问重算列表（文件夹被外部改动后调用）；同时丢弃项目标记探测缓存。 */
export function invalidateRuns() {
  cache.sig = null;
  projectProbeCache.clear();
}

/** 取出变更集合并清空（供 SSE 广播使用）：{ runs, changed }。 */
export function takeRunsChanges() {
  const { runs, changed } = getRuns();
  const changedRunIds = Array.isArray(changed) ? [...changed] : [];
  cache.changed = [];
  return { runs, changed: changedRunIds };
}

/**
 * 读取单个 run 的 meta 与全部事件。
 * @returns {{meta: object, events: Array<{lineNo:number, raw:string, data?:object}>}|null}} 不存在返回 null
 */
export function loadEvents(runId) {
  const id = typeof runId === 'string' ? runId : '';
  if (!isValidRunId(id)) return null;
  const metaFile = metaFileOf(id);
  const jsonlFile = jsonlFileOf(id);
  if (!fs.existsSync(metaFile)) return null;
  const meta = JSON.parse(readText(metaFile));
  const events = [];
  let text = '';
  try { text = readText(jsonlFile); } catch { /* 尚无事件 */ }
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/\r$/, '');
    if (!raw.trim()) continue;
    const ev = { lineNo: i + 1, raw };
    try {
      const data = JSON.parse(raw);
      if (data && typeof data === 'object') ev.data = data;
    } catch { /* 非 JSON 行 */ }
    events.push(ev);
  }
  return { meta, events };
}

/**
 * 强杀运行中任务（Windows：taskkill /PID <pid> /T /F；其他平台 SIGKILL）。
 * 仅允许强杀 status=running 且 pid 合法的任务，随后把 meta 落成 interrupted。
 * @returns {{status:number, body:object}} 与原 server.mjs 状态码/响应体完全一致
 */
export function killRun(runId) {
  const id = typeof runId === 'string' ? runId : '';
  if (!isValidRunId(id)) {
    return { status: 400, body: { ok: false, error: 'invalid run id' } };
  }
  const metaFile = metaFileOf(id);
  let meta;
  try { meta = JSON.parse(readText(metaFile)); } catch { meta = null; }
  if (!meta || typeof meta !== 'object') {
    return { status: 409, body: { ok: false, error: 'run 未在运行或不存在' } };
  }
  if (meta.status !== 'running') {
    return { status: 409, body: { ok: false, error: `run 未在运行（status=${meta.status}）` } };
  }
  const pid = Number(meta.pid);
  if (!Number.isInteger(pid) || pid <= 0) {
    return { status: 409, body: { ok: false, error: 'run 缺少有效 pid，无法强杀' } };
  }

  let killError = null;
  if (process.platform === 'win32') {
    // /T 清理进程树，/F 强制结束；不使用管道，避免受限环境下 stdio 创建失败。
    const r = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    if (r.error) killError = r.error.message;
    else if (r.status !== 0 && isPidAlive(pid)) killError = `taskkill 退出码 ${r.status}`;
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch (err) { if (!err || err.code !== 'ESRCH') killError = err ? err.message : String(err); }
  }
  if (killError) {
    console.error('[kill]', id, pid, killError);
    return { status: 500, body: { ok: false, error: `终止进程失败：${killError}` } };
  }

  const endMs = Date.now();
  meta.status = 'interrupted';
  meta.exitCode = -1;
  meta.endTime = toIso(endMs);
  const startMs = parseTimeMs(meta.startTime);
  meta.durationMs = startMs !== null ? Math.round(Math.max(0, endMs - startMs)) : null;
  try {
    writeMetaFile(id, meta);
  } catch (err) {
    console.error('[kill] 写入 meta 失败', id, err.message);
    return { status: 500, body: { ok: false, error: `进程已终止，但写入 meta 失败：${err.message}` } };
  }
  invalidateRuns();
  return { status: 200, body: { ok: true, runId: id, status: 'interrupted' } };
}

/**
 * 扫描清理候选：只读 meta，不做自愈（避免清理过程改动状态）。
 * meta 缺失/损坏的条目一律跳过，不参与删除。
 */
function listCleanupCandidates() {
  const items = [];
  const base = path.resolve(RUNS_DIR);
  for (const name of listMetaFiles()) {
    const runId = name.replace(META_RE, '$1');
    if (!ID_RE.test(runId) || runId.includes('..')) continue;
    const metaFile = metaFileOf(runId);
    const jsonlFile = jsonlFileOf(runId);
    if (path.dirname(path.resolve(metaFile)) !== base || path.dirname(path.resolve(jsonlFile)) !== base) continue;
    let meta = null;
    try { meta = JSON.parse(readText(metaFile)); } catch { meta = null; }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) continue;
    const status = typeof meta.status === 'string' ? meta.status : '';
    items.push({
      runId,
      metaFile,
      jsonlFile,
      status,
      running: status === 'running',
      startMs: parseTimeMs(meta.startTime),
    });
  }
  return items;
}

/** 按 startTime 倒序（时间缺失的排最后），挑出要删除的非运行任务。 */
function selectCleanupTargets(items, mode, keep) {
  const idle = items.filter((it) => !it.running);
  idle.sort((a, b) => {
    const at = a.startMs;
    const bt = b.startMs;
    if (at === null && bt === null) return String(b.runId).localeCompare(String(a.runId));
    if (at === null) return 1;
    if (bt === null) return -1;
    if (bt !== at) return bt > at ? 1 : -1;
    return String(b.runId).localeCompare(String(a.runId));
  });
  if (mode === 'completed') return idle;
  if (mode === 'keep_latest') return idle.slice(Math.min(keep, idle.length));
  return [];
}

/** 仅允许删除 .dsh-runs 目录内的 <runId>.meta.json / <runId>.jsonl。 */
function unlinkRunFile(runId, suffix) {
  if (!ID_RE.test(runId) || runId.includes('..')) return false;
  if (suffix !== '.meta.json' && suffix !== '.jsonl') return false;
  const base = path.resolve(RUNS_DIR);
  const file = path.resolve(RUNS_DIR, runId + suffix);
  if (path.dirname(file) !== base || path.basename(file) !== runId + suffix) return false;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() && !st.isSymbolicLink()) return false;
    fs.unlinkSync(file);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

/** 删除指定 runId 的 meta/jsonl 两个文件（忽略 ENOENT），返回实际删除的文件数。 */
function removeRunFiles(runId) {
  let deletedFiles = 0;
  for (const file of [metaFileOf(runId), jsonlFileOf(runId)]) {
    try {
      fs.unlinkSync(file);
      deletedFiles++;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') console.error('[delete]', runId, err && err.message);
    }
  }
  return deletedFiles;
}

/** 删除单个非运行任务的两个文件；删除前重读 meta 二次确认不是 running。 */
function deleteRunFiles(item) {
  if (item.running) return false;
  let fresh;
  try { fresh = JSON.parse(readText(item.metaFile)); } catch { return false; }
  if (!fresh || typeof fresh !== 'object' || Array.isArray(fresh)) return false;
  if (fresh.status === 'running') return false;
  // 先删 meta：抛错则保留 jsonl 并返回 false，避免留下“孤儿 jsonl”而无从察觉。
  try {
    unlinkRunFile(item.runId, '.meta.json');
  } catch (err) {
    console.error('[cleanup]', item.runId, '.meta.json', (err && err.message) || String(err));
    return false;
  }
  // meta 已删除或本就不存在，再删 jsonl；其失败只记录，不影响单任务成功语义。
  try {
    unlinkRunFile(item.runId, '.jsonl');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') console.error('[cleanup]', item.runId, '.jsonl', (err && err.message) || String(err));
  }
  return true;
}

/**
 * 清理历史任务文件，绝不触碰 status=running 的任务。
 * payload：{ mode?: 'completed'|'keep_latest', keep?: number }
 * @returns {{status:number, body:object, meta:{mode:string, keep:number|null, deletedCount:number, remainingCount:number}}}
 */
export function cleanupRunsWithStatus(payload) {
  const options = payload === undefined || payload === null ? {} : payload;
  if (typeof options !== 'object' || Array.isArray(options)) {
    return { status: 400, body: { ok: false, error: '请求体必须是 JSON 对象' }, meta: {} };
  }

  const mode = options.mode === undefined || options.mode === null ? 'completed' : options.mode;
  if (mode !== 'completed' && mode !== 'keep_latest') {
    return { status: 400, body: { ok: false, error: `不支持的 mode：${String(mode)}` }, meta: {} };
  }
  let keep = 20;
  if (mode === 'keep_latest' && options.keep !== undefined && options.keep !== null) {
    const n = Number(options.keep);
    if (!Number.isFinite(n) || n < 0) {
      return { status: 400, body: { ok: false, error: 'keep 必须是非负数字' }, meta: {} };
    }
    keep = Math.floor(n);
  }

  let deletedCount = 0;
  try {
    const targets = selectCleanupTargets(listCleanupCandidates(), mode, keep);
    for (const item of targets) {
      try {
        if (deleteRunFiles(item)) deletedCount++;
      } catch (err) {
        console.error('[cleanup]', item.runId, err.message);
      }
    }
  } catch (err) {
    console.error('[cleanup]', err.message);
    return { status: 500, body: { ok: false, error: `清理失败：${err.message}` }, meta: {} };
  }

  const remainingCount = listMetaFiles().length;
  invalidateRuns();
  console.log(`[cleanup] mode=${mode}${mode === 'keep_latest' ? ` keep=${keep}` : ''} deleted=${deletedCount} remaining=${remainingCount}`);
  return {
    status: 200,
    body: { ok: true, deletedCount, remainingCount },
    meta: { mode, keep: mode === 'keep_latest' ? keep : null, deletedCount, remainingCount },
  };
}

/**
 * 清理历史日志（Sidecar 直达用：侧车宿主对裸对象返回 200 JSON，失败以 body.ok=false 表达）。
 * @returns {{ok:boolean, deletedCount?:number, remainingCount?:number, error?:string}}
 */
export function cleanupRuns(payload) {
  return cleanupRunsWithStatus(payload).body;
}

/**
 * 项目重命名（别名映射持久化）：payload = { from, to }。
 * from 可以是当前显示名或已有别名；to 为空或等于原始项目名时删除别名（恢复默认名）。
 * @returns {{status:number, body:object}}
 */
export function renameProjectWithStatus(payload) {
  const from = String(payload?.from || '').trim();
  const to = String(payload?.to ?? '').trim();
  if (!from || from === 'all') {
    return { status: 400, body: { ok: false, error: '无效的原项目名' } };
  }
  if (to.length > 60) {
    return { status: 400, body: { ok: false, error: '项目名称过长（最多 60 字）' } };
  }
  if (to === 'all') {
    return { status: 400, body: { ok: false, error: '无效的项目名称' } };
  }

  const aliases = loadProjectAliases();
  let rawProject = '';
  for (const [key, value] of Object.entries(aliases)) {
    if (value === from) { rawProject = key; break; }
  }
  if (!rawProject) {
    const hit = listRuns().find((r) => r.project === from);
    rawProject = hit ? (hit.rawProject || from) : from;
  }

  if (!to || to === rawProject) delete aliases[rawProject];
  else aliases[rawProject] = to;
  saveProjectAliases(aliases);
  invalidateRuns();

  return {
    status: 200,
    body: {
      ok: true,
      rawProject,
      project: aliases[rawProject] || rawProject,
      alias: aliases[rawProject] || '',
      aliases,
    },
  };
}

/**
 * 删除单条非运行中任务的 .meta.json 与 .jsonl（运行中一律拒绝）。
 * payload：{ id }
 * @returns {{status:number, body:object}}
 */
export function deleteRunWithStatus(payload) {
  const id = String(payload?.id || '').trim();
  if (!isValidRunId(id)) {
    return { status: 400, body: { ok: false, error: 'invalid run id' } };
  }

  const run = listRuns().find((r) => r.runId === id);
  if (!run && !fs.existsSync(metaFileOf(id))) {
    return { status: 404, body: { ok: false, error: '任务不存在' } };
  }
  if (run && run.status === 'running') {
    return { status: 409, body: { ok: false, error: '任务正在运行中，请先停止后再删除' } };
  }

  const deletedFiles = removeRunFiles(id);
  invalidateRuns();
  return { status: 200, body: { ok: true, id, deletedFiles } };
}

/**
 * 删除指定项目下所有非运行中任务，并在无运行中任务残留时清理空项目的别名。
 * payload：{ project }
 * @returns {{status:number, body:object}}
 */
export function deleteProjectRunsWithStatus(payload) {
  const proj = String(payload?.project || '').trim();
  if (!proj || proj === 'all') {
    return { status: 400, body: { ok: false, error: '无效的项目名称' } };
  }

  const targets = listRuns().filter((r) => r.projectName === proj || r.project === proj || r.rawProject === proj);
  let deletedRuns = 0;
  let skippedRunning = 0;
  const rawProjects = new Set();

  for (const r of targets) {
    if (r.status === 'running') {
      skippedRunning++;
      continue;
    }
    removeRunFiles(r.runId);
    deletedRuns++;
    if (r.rawProject) rawProjects.add(r.rawProject);
  }

  if (skippedRunning === 0 && rawProjects.size > 0) {
    const aliases = loadProjectAliases();
    let mutated = false;
    for (const rawProject of rawProjects) {
      if (Object.prototype.hasOwnProperty.call(aliases, rawProject)) {
        delete aliases[rawProject];
        mutated = true;
      }
      for (const [key, value] of Object.entries(aliases)) {
        if (value === proj || value === rawProject) {
          delete aliases[key];
          mutated = true;
        }
      }
    }
    if (mutated) saveProjectAliases(aliases);
  }

  invalidateRuns();
  return { status: 200, body: { ok: true, project: proj, deletedRuns, skippedRunning } };
}

/** Magpie 网关拦截诊断日志：run-dsh-watch.ps1 每次 exit 53 追加一行 JSON（无 .meta.json 假任务）。 */
export const GATEWAY_BLOCKS_FILE = path.join(RUNS_DIR, 'gateway-blocks.jsonl');

/**
 * 读取最近的网关拦截记录（逆序，最新在前）。
 * 文件不存在 / 读取失败 / 单行 JSON 非法时静默跳过，绝不抛异常。
 */
export function readRecentGatewayBlocks(limit = 5) {
  const n = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 5;
  let text = '';
  try {
    if (!fs.existsSync(GATEWAY_BLOCKS_FILE)) return [];
    text = readText(GATEWAY_BLOCKS_FILE);
  } catch (err) {
    return [];
  }
  const lines = text.split(/\r?\n/);
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < n; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    out.push({
      ts: String(obj.ts || ''),
      kind: String(obj.kind || ''),
      reason: String(obj.reason || ''),
      model: String(obj.model || ''),
      provider: String(obj.provider || ''),
      title: String(obj.title || ''),
      project: String(obj.project || ''),
      exitCode: typeof obj.exitCode === 'number' ? obj.exitCode : 53,
    });
  }
  return out;
}

/** 统计 gateway-blocks.jsonl 的非空行数；文件缺失或失败返回 0。 */
function countGatewayBlocks() {
  try {
    if (!fs.existsSync(GATEWAY_BLOCKS_FILE)) return 0;
    return readText(GATEWAY_BLOCKS_FILE)
      .split(/\r?\n/)
      .filter((line) => line.trim()).length;
  } catch (err) {
    return 0;
  }
}

/** 原子写文本：同目录临时文件 + rename，避免读到半截 JSON。 */
function writeTextAtomic(file, text) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 清理临时文件失败忽略 */ }
    throw err;
  }
}

// ---- gateway-blocks.jsonl 写操作：进程内串行队列 + 窗口期追加合并 ------------------
// 删除/清空都是「读 → 改 → 原子写回」。同进程内的并发请求由同步 drain 队列串行化；
// 跨进程（run-dsh-watch.ps1 的 AppendAllText）在读取之后追加的新行，则在写回前按字节
// 快照比对并合并，避免旧快照覆盖新记录（丢行）。
const gatewayWriteQueue = [];
let gatewayWriteDraining = false;

/** 把一次同步写任务放进串行队列执行，返回任务结果（任务内部自行把 IO 异常转成 {status}）。 */
function runGatewayWriteSerialized(task) {
  const box = { value: undefined };
  gatewayWriteQueue.push(() => { box.value = task(); });
  if (gatewayWriteDraining) return box.value; // 理论不可达：任务全同步，不会重入
  gatewayWriteDraining = true;
  try {
    while (gatewayWriteQueue.length) gatewayWriteQueue.shift()();
  } catch (err) {
    gatewayWriteQueue.length = 0; // 异常后丢弃残留任务，避免队列长期卡死
    throw err;
  } finally {
    gatewayWriteDraining = false;
  }
  return box.value;
}

/** 把窗口期外部追加的文本拼回 kept 结果，补齐换行边界（追加内容原样保留在尾部）。 */
function appendGatewayBlocksTail(base, appended) {
  if (!appended) return base;
  if (!base) return appended;
  const sep = base.endsWith('\n') || appended.startsWith('\n') ? '' : '\n';
  return base + sep + appended;
}

/**
 * 删除一条网关拦截记录（按 ts / model / title 精确匹配；至少提供一个字段，多个字段取 AND）。
 * 只移除最新一条匹配行，其余行（含无法解析的历史行）原样保留并原子重写。
 * @param {{ts?: string, model?: string, title?: string}} payload
 * @param {{beforeWrite?: () => void}} [options] 测试钩子：原子写回前调用，用于注入窗口期外部追加。
 * @returns {{status:number, body:object}}
 */
export function deleteGatewayBlock(payload = {}, options = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const ts = String(p.ts == null ? '' : p.ts).trim();
  const model = String(p.model == null ? '' : p.model).trim();
  const title = String(p.title == null ? '' : p.title).trim();
  if (!ts && !model && !title) {
    return { status: 400, body: { ok: false, error: '至少需要提供 ts / model / title 之一' } };
  }
  const beforeWrite = options && typeof options.beforeWrite === 'function' ? options.beforeWrite : null;
  return runGatewayWriteSerialized(() => {
    let snapshot;
    let text = '';
    try {
      if (!fs.existsSync(GATEWAY_BLOCKS_FILE)) {
        return { status: 404, body: { ok: false, error: '未找到匹配的网关拦截记录' } };
      }
      snapshot = fs.readFileSync(GATEWAY_BLOCKS_FILE); // 保留原始字节，供写回前比对窗口期追加
      text = snapshot.toString('utf8').replace(/^\uFEFF/, '');
    } catch (err) {
      return { status: 500, body: { ok: false, error: '读取网关拦截记录失败' } };
    }

    const lines = text.split(/\r?\n/);
    let hitIndex = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.trim()) continue;
      let obj = null;
      try { obj = JSON.parse(line); } catch { obj = null; }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      const hit = (!ts || String(obj.ts || '').trim() === ts)
        && (!model || String(obj.model || '').trim() === model)
        && (!title || String(obj.title || '').trim() === title);
      if (hit) {
        hitIndex = i;
        break; // 只删最新一条匹配记录（从文件尾部向前找）
      }
    }

    if (hitIndex < 0) {
      return { status: 404, body: { ok: false, error: '未找到匹配的网关拦截记录' } };
    }

    const kept = lines.filter((line, index) => index !== hitIndex);
    let output = kept.join('\n');

    // 测试钩子：模拟跨进程 AppendAllText 恰好落在「读取之后、写回之前」的窗口期。
    if (beforeWrite) {
      try { beforeWrite(); } catch { /* 钩子异常不影响删除流程 */ }
    }

    // 窗口期合并：文件字节变长且前缀未变 → 说明尾部被外部追加，保留新增行一并写回。
    try {
      const current = fs.readFileSync(GATEWAY_BLOCKS_FILE);
      if (current.length > snapshot.length && current.subarray(0, snapshot.length).equals(snapshot)) {
        output = appendGatewayBlocksTail(output, current.subarray(snapshot.length).toString('utf8'));
      }
    } catch { /* 文件被外部删除/读失败：按快照结果写回，保持原有语义 */ }

    try {
      writeTextAtomic(GATEWAY_BLOCKS_FILE, output);
    } catch (err) {
      return { status: 500, body: { ok: false, error: '写入网关拦截记录失败' } };
    }
    const remaining = output.split(/\r?\n/).filter((line) => line.trim()).length;
    return { status: 200, body: { ok: true, removed: 1, remaining, total: remaining } };
  });
}

/**
 * 清空网关拦截记录（直接删除 gateway-blocks.jsonl，幂等）。
 * 与 deleteGatewayBlock 共用同一串行队列，避免「删除写回」与「清空」互相覆盖。
 * @returns {{status:number, body:object}}
 */
export function clearGatewayBlocks() {
  return runGatewayWriteSerialized(() => {
    let cleared = 0;
    let existed = false;
    try {
      if (fs.existsSync(GATEWAY_BLOCKS_FILE)) {
        existed = true;
        cleared = countGatewayBlocks();
        fs.rmSync(GATEWAY_BLOCKS_FILE, { force: true });
      }
    } catch (err) {
      return { status: 500, body: { ok: false, error: '清空网关拦截记录失败' } };
    }
    return { status: 200, body: { ok: true, cleared, existed } };
  });
}

/** Magpie 面板模型策略文件：{ enforce: boolean, models: string[] } */
export const MAGPIE_MODELS_FILE = path.join(RUNS_DIR, 'magpie-models.json');
/** Magpie 面板模型策略默认值：未配置时放行（models 为空 → 闸门不生效）。 */
const MAGPIE_POLICY_DEFAULT_ENFORCE = true;
const MAGPIE_POLICY_MAX_MODELS = 200;
const MAGPIE_MODEL_MAX_LEN = 200;

/** 宽松布尔解析：true/false、1/0、yes/no、on/off；无法识别返回 null。 */
function parsePolicyBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value !== 0 : null;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
    if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  }
  return null;
}

/** 模型列表清洗：字符串、去首尾空白、去空、按大小写不敏感去重、限量截断。 */
function sanitizeModelList(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  const seen = new Set();
  for (const item of input) {
    if (typeof item !== 'string') continue;
    let name = item.trim();
    if (!name) continue;
    if (name.length > MAGPIE_MODEL_MAX_LEN) name = name.slice(0, MAGPIE_MODEL_MAX_LEN).trim();
    const key = name.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= MAGPIE_POLICY_MAX_MODELS) break;
  }
  return out;
}

/**
 * 读取 Magpie 面板模型策略；文件缺失 / 损坏一律回退默认值，绝不抛异常。
 * @returns {{enforce:boolean, models:string[], file:string, exists:boolean, error:string}}
 */
export function readMagpieModelPolicy() {
  const policy = {
    enforce: MAGPIE_POLICY_DEFAULT_ENFORCE,
    models: [],
    file: MAGPIE_MODELS_FILE,
    exists: false,
    error: '',
  };
  try {
    if (!fs.existsSync(MAGPIE_MODELS_FILE)) return policy;
    policy.exists = true;
    let obj;
    try {
      obj = JSON.parse(readText(MAGPIE_MODELS_FILE));
    } catch (err) {
      policy.error = 'invalid json';
      return policy;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      policy.error = 'invalid format';
      return policy;
    }
    if (obj.enforce !== undefined) {
      const enforce = parsePolicyBoolean(obj.enforce);
      if (enforce !== null) policy.enforce = enforce;
    }
    policy.models = sanitizeModelList(obj.models);
    return policy;
  } catch (err) {
    policy.error = (err && err.message) || String(err);
    return policy;
  }
}

/** 持久化模型策略（UTF-8 无 BOM，2 空格缩进，原子覆盖）。 */
function saveMagpieModelPolicy(policy) {
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  const text = JSON.stringify({ enforce: !!policy.enforce, models: policy.models }, null, 2) + '\n';
  writeTextAtomic(MAGPIE_MODELS_FILE, text);
}

/**
 * 更新 Magpie 面板模型策略。
 * action：add / remove / sync / toggle_enforce；add/remove 需 model，sync 需 models（数组）。
 * 任意 action 都可附带 enforce 显式覆盖开关状态。
 * @param {{action?:string, model?:string, models?:string[], enforce?:boolean|string|number}} payload
 * @returns {{status:number, body:object}}
 */
export function updateMagpieModelPolicy(payload = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const action = String(p.action || '').trim().toLowerCase();
  if (!['add', 'remove', 'sync', 'toggle_enforce'].includes(action)) {
    return { status: 400, body: { ok: false, error: 'action 必须为 add / remove / sync / toggle_enforce 之一' } };
  }

  // 显式 enforce 优先（任一 action 均可附带）；非法值直接拒绝，不落盘。
  let enforceOverride;
  if (p.enforce !== undefined) {
    const parsed = parsePolicyBoolean(p.enforce);
    if (parsed === null) {
      return { status: 400, body: { ok: false, error: 'enforce 必须为布尔值' } };
    }
    enforceOverride = parsed;
  }

  const current = readMagpieModelPolicy();
  const models = current.models.slice();
  let enforce = enforceOverride === undefined ? current.enforce : enforceOverride;
  let added = false;
  let removed = false;

  if (action === 'add') {
    const model = String(p.model == null ? '' : p.model).trim();
    if (!model) return { status: 400, body: { ok: false, error: 'model 不能为空' } };
    const key = model.toLowerCase();
    if (!models.some((m) => m.toLowerCase() === key)) {
      if (models.length >= MAGPIE_POLICY_MAX_MODELS) {
        return { status: 400, body: { ok: false, error: `模型数量不能超过 ${MAGPIE_POLICY_MAX_MODELS}` } };
      }
      models.push(model.length > MAGPIE_MODEL_MAX_LEN ? model.slice(0, MAGPIE_MODEL_MAX_LEN) : model);
      added = true;
    }
  } else if (action === 'remove') {
    const model = String(p.model == null ? '' : p.model).trim();
    if (!model) return { status: 400, body: { ok: false, error: 'model 不能为空' } };
    // 首次删除兜底：策略文件尚不存在（或列表为空且文件缺失）时，若入参携带基线
    // models 数组，先用基线初始化再剔除目标模型，避免落盘 { enforce: true, models: [] }
    // 导致面板显示"列表为空"。
    if (!current.exists && models.length === 0 && Array.isArray(p.models)) {
      models.push(...sanitizeModelList(p.models));
    }
    const key = model.toLowerCase();
    for (let i = models.length - 1; i >= 0; i--) {
      if (models[i].toLowerCase() === key) {
        models.splice(i, 1);
        removed = true;
      }
    }
  } else if (action === 'sync') {
    if (!Array.isArray(p.models)) {
      return { status: 400, body: { ok: false, error: 'sync 需要 models 数组' } };
    }
    models.length = 0;
    models.push(...sanitizeModelList(p.models));
  } else if (action === 'toggle_enforce') {
    if (enforceOverride === undefined) enforce = !current.enforce;
  }

  try {
    saveMagpieModelPolicy({ enforce, models });
  } catch (err) {
    return { status: 500, body: { ok: false, error: '保存模型策略失败' } };
  }
  const modelPolicy = readMagpieModelPolicy();
  return {
    status: 200,
    body: {
      ok: true,
      action,
      added,
      removed,
      enforce: modelPolicy.enforce,
      models: modelPolicy.models,
      modelPolicy,
    },
  };
}

// ---------------------------------------------------------------------------
// Magpie 开机自启：HKCU\Software\Microsoft\Windows\CurrentVersion\Run\MagpieGateway
// 全部读写走 reg.exe（execFile，参数数组，绝不拼接 shell 字符串）。
// ---------------------------------------------------------------------------
const MAGPIE_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const MAGPIE_RUN_VALUE = 'MagpieGateway';
const MAGPIE_DEFAULT_EXE = 'C:\\Users\\30201\\.dsh\\magpie\\backend\\current\\magpie.exe';

/** 默认 reg.exe 执行器：返回 { code, stdout, stderr, error }，不抛异常。 */
function defaultRegExec(args) {
  return new Promise((resolve) => {
    const done = (err, stdout, stderr) => {
      let code = 0;
      let error = '';
      if (err) {
        if (typeof err.code === 'string') error = err.code; // ENOENT / EACCES ...
        code = typeof err.code === 'number' ? err.code : 1;
      }
      resolve({ code, error, stdout: String(stdout || ''), stderr: String(stderr || '') });
    };
    try {
      execFile('reg.exe', args, { windowsHide: true, timeout: 5000, encoding: 'utf8' }, done);
    } catch (err) {
      resolve({ code: 1, error: (err && err.code) || 'ERR', stdout: '', stderr: (err && err.message) || String(err) });
    }
  });
}

/** 解析 reg query 输出中的 MagpieGateway 值数据（REG_SZ / REG_EXPAND_SZ）。 */
function parseRegQueryCommand(stdout) {
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const idx = line.indexOf(MAGPIE_RUN_VALUE);
    if (idx < 0) continue;
    const m = line.slice(idx + MAGPIE_RUN_VALUE.length).match(/^\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/);
    if (m) return m[1].trim();
  }
  return '';
}

/**
 * 探测 Magpie 可执行文件路径：优先显式 options.magpieExePath，其次历史固定路径，
 * 最后 os.homedir() 下的标准安装路径；均不存在时返回 homedir 路径（exeExists=false）。
 */
export function resolveMagpieExePath(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const override = typeof opts.magpieExePath === 'string' ? opts.magpieExePath.trim() : '';
  if (override) return override;
  const homePath = path.join(os.homedir(), '.dsh', 'magpie', 'backend', 'current', 'magpie.exe');
  const candidates = [MAGPIE_DEFAULT_EXE, homePath];
  for (const candidate of candidates) {
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* 该候选不存在 */ }
  }
  return homePath;
}

/** 自启命令行：`"<magpieExePath>" tray`（路径始终加引号，避免空格被截断）。 */
export function buildMagpieAutostartCommand(exePath) {
  return '"' + String(exePath || '').trim() + '" tray';
}

/**
 * 读取开机自启状态。options.regExec 为测试注入的执行器（避免触碰真实注册表）。
 * @returns {Promise<{supported:boolean, enabled:boolean, exeExists:boolean, command:string}>}
 */
export async function readMagpieAutostart(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const exePath = resolveMagpieExePath(opts);
  const command = buildMagpieAutostartCommand(exePath);
  let exeExists = false;
  try { exeExists = fs.statSync(exePath).isFile(); } catch { exeExists = false; }

  const injected = typeof opts.regExec === 'function';
  const status = { supported: injected || process.platform === 'win32', enabled: false, exeExists, command };
  if (!status.supported) return status;

  const regExec = injected ? opts.regExec : defaultRegExec;
  try {
    const res = await regExec(['query', MAGPIE_RUN_KEY, '/v', MAGPIE_RUN_VALUE]);
    if (res && res.error === 'ENOENT') {
      status.supported = false; // 系统无 reg.exe（非 Windows / 精简环境）
      return status;
    }
    if (res && res.code === 0) {
      const current = parseRegQueryCommand(res.stdout);
      status.enabled = !!current && current.toLowerCase() === command.toLowerCase();
    }
  } catch (err) {
    // 查询失败按未启用处理（自启状态不是派发阻断项）
  }
  return status;
}

/**
 * 启用 / 禁用 Magpie 开机自启。payload { enabled: boolean }。
 * @returns {Promise<{status:number, body:object}>}
 */
export async function updateMagpieAutostart(payload = {}, options = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const enabled = parsePolicyBoolean(p.enabled);
  if (enabled === null) {
    return { status: 400, body: { ok: false, error: 'enabled 必须为布尔值' } };
  }

  const opts = options && typeof options === 'object' ? options : {};
  const current = await readMagpieAutostart(opts);
  if (!current.supported) {
    return { status: 400, body: { ok: false, error: '当前平台不支持开机自启', magpieAutostart: current } };
  }
  if (enabled && !current.exeExists) {
    return {
      status: 400,
      body: { ok: false, error: '未找到 Magpie 可执行文件，无法启用开机自启', magpieAutostart: current },
    };
  }

  const regExec = typeof opts.regExec === 'function' ? opts.regExec : defaultRegExec;
  try {
    if (enabled) {
      const res = await regExec([
        'add', MAGPIE_RUN_KEY, '/v', MAGPIE_RUN_VALUE, '/t', 'REG_SZ', '/d', current.command, '/f',
      ]);
      if (!res || res.code !== 0) {
        return { status: 500, body: { ok: false, error: '写入开机自启注册表失败', magpieAutostart: current } };
      }
    } else {
      const res = await regExec(['delete', MAGPIE_RUN_KEY, '/v', MAGPIE_RUN_VALUE, '/f']);
      // 值本就不存在（reg 返回 1 且提示 unable to find）视为成功，保证幂等。
      const notFound = res && res.code !== 0 && /unable to find|找不到/i.test(String(res.stderr || ''));
      if (res && res.code !== 0 && !notFound) {
        return { status: 500, body: { ok: false, error: '删除开机自启注册表失败', magpieAutostart: current } };
      }
    }
  } catch (err) {
    return {
      status: 500,
      body: { ok: false, error: (err && err.message) || String(err), magpieAutostart: current },
    };
  }

  const after = await readMagpieAutostart(opts);
  return {
    status: 200,
    body: { ok: true, enabled: after.enabled, magpieAutostart: after },
  };
}

/**
 * 系统健康诊断（GET /api/health 唯一数据源）：运行目录、Magpie 网关探测、网关拦截记录。
 * 内部每一步均自带容错，整体绝不抛异常；网络探测默认 1500ms 超时。
 */
export async function checkSystemHealth(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const ts = new Date().toISOString();

  let runsHealth;
  try {
    runsHealth = getRunsReadHealth();
  } catch (err) {
    runsHealth = {
      runsDir: RUNS_DIR,
      exists: false,
      lastError: { code: (err && err.code) || 'ERR', message: (err && err.message) || String(err), at: ts },
    };
  }

  let metaCount = 0;
  let latestWriteAt = null;
  try {
    const metaFiles = listMetaFiles();
    metaCount = metaFiles.length;
    let latestMs = 0;
    for (const name of metaFiles) {
      try {
        const st = fs.statSync(path.join(RUNS_DIR, name));
        if (Number.isFinite(st.mtimeMs) && st.mtimeMs > latestMs) latestMs = st.mtimeMs;
      } catch { /* 单文件失败跳过 */ }
    }
    latestWriteAt = latestMs > 0 ? toIso(latestMs) : null;
  } catch (err) {
    latestWriteAt = null;
  }

  let recentBlocks = [];
  try { recentBlocks = readRecentGatewayBlocks(5); } catch { recentBlocks = []; }
  const totalBlocks = countGatewayBlocks();

  const magpieUrl = (typeof opts.magpieUrl === 'string' && opts.magpieUrl.trim())
    ? opts.magpieUrl.trim()
    : 'http://127.0.0.1:3425/v1/models';
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0
    ? Number(opts.timeoutMs)
    : 1500;
  const magpie = {
    url: magpieUrl,
    reachable: false,
    statusCode: null,
    latencyMs: 0,
    modelCount: 0,
    models: [],
    error: '',
  };
  const startedAt = Date.now();
  try {
    const probe = await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      let req;
      try {
        req = http.get(magpieUrl, { timeout: timeoutMs }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
            if (body.length > 2 * 1024 * 1024) {
              try { req.destroy(); } catch { /* ignore */ }
              finish({ statusCode: res.statusCode || 0, body, error: 'response too large' });
            }
          });
          res.on('end', () => finish({ statusCode: res.statusCode || 0, body, error: '' }));
          res.on('error', (err) => finish({
            statusCode: res.statusCode || 0,
            body,
            error: (err && err.message) || String(err),
          }));
        });
      } catch (err) {
        finish({ statusCode: null, body: '', error: (err && err.message) || String(err) });
        return;
      }
      req.on('timeout', () => {
        try { req.destroy(); } catch { /* ignore */ }
        finish({ statusCode: null, body: '', error: `timeout after ${timeoutMs}ms` });
      });
      req.on('error', (err) => finish({
        statusCode: null,
        body: '',
        error: (err && err.message) || String(err),
      }));
    });

    magpie.statusCode = typeof probe.statusCode === 'number' ? probe.statusCode : null;
    if (probe.statusCode === 200) {
      let payload = null;
      try { payload = JSON.parse(probe.body); } catch { payload = null; }
      if (payload && Array.isArray(payload.data)) {
        const models = payload.data
          .map((m) => (m && typeof m.id === 'string' ? m.id : ''))
          .filter(Boolean)
          .slice(0, 40);
        magpie.reachable = true;
        magpie.modelCount = models.length;
        magpie.models = models;
        magpie.error = '';
      } else {
        magpie.error = 'invalid response: data[] missing';
      }
    } else {
      magpie.error = probe.error || `HTTP ${probe.statusCode}`;
    }
  } catch (err) {
    magpie.error = (err && err.message) || String(err);
  }
  magpie.latencyMs = Math.max(0, Date.now() - startedAt);

  let modelPolicy;
  try {
    modelPolicy = readMagpieModelPolicy();
  } catch (err) {
    modelPolicy = {
      enforce: MAGPIE_POLICY_DEFAULT_ENFORCE,
      models: [],
      file: MAGPIE_MODELS_FILE,
      exists: false,
      error: (err && err.message) || String(err),
    };
  }

  let magpieAutostart;
  try {
    magpieAutostart = await readMagpieAutostart(opts);
  } catch (err) {
    magpieAutostart = {
      supported: process.platform === 'win32',
      enabled: false,
      exeExists: false,
      command: buildMagpieAutostartCommand(resolveMagpieExePath(opts)),
    };
  }

  return {
    ok: true,
    ts,
    runs: {
      dir: runsHealth.runsDir,
      exists: !!runsHealth.exists,
      metaCount,
      latestWriteAt,
      lastError: runsHealth.lastError || null,
    },
    magpie,
    gatewayBlocks: { total: totalBlocks, recent: recentBlocks },
    modelPolicy,
    magpieAutostart,
  };
}

// Sidecar 单文件前端打包（零依赖，仅内存生成）：见 sidecar-bundle.mjs。
export { buildSidecarHtml } from './sidecar-bundle.mjs';
