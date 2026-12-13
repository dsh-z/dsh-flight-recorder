// core.mjs — DSH 飞行记录仪 · 数据与任务控制层（零第三方依赖，仅用 Node 内置模块）
// 单一数据源：独立服务端（server.mjs，127.0.0.1:4399）与 Antigravity Sidecar（sidecar.mjs）
// 共用本模块的运行列表、事件读取、强杀与清理逻辑，业务语义与原 server.mjs 100% 一致。
//
// 导出：RUNS_DIR / ID_RE / dirSignature() / listRuns() / loadEvents(runId) /
//       killRun(runId) / cleanupRuns(payload) / isValidRunId(id) / resolveProjectInfo(meta)
// 另导出给 HTTP 传输层复用的辅助面：getRuns()（指纹缓存）/ takeRunsChanges() /
//       invalidateRuns() / cleanupRunsWithStatus(payload)
//       deleteRunWithStatus(payload) / deleteProjectRunsWithStatus(payload)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

/** 运行日志根目录：~/.dsh-runs */
export const RUNS_DIR = path.join(os.homedir(), '.dsh-runs');
/** 项目别名映射文件：rawProject -> 自定义项目名 */
const ALIASES_FILE = path.join(RUNS_DIR, 'project-aliases.json');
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
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, cacheHitRate: 0 };
}

function listMetaFiles() {
  let names = [];
  try { names = fs.readdirSync(RUNS_DIR); } catch { return []; }
  return names.filter((n) => META_RE.test(n) && ID_RE.test(n) && !n.includes('..'));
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
 */
function scanJsonl(file) {
  const result = {
    eventCount: 0,
    usageSummary: emptyUsageSummary(),
    lastEventMs: null,
    mtimeMs: null,
    errorReason: '',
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
// 判定优先级：① meta.project → ② workDir 向上最多 4 层寻找含 .git / .ai-memory 的目录
// → ③ workDir 末段目录名 → ④ 未分类。同批任务再按「最短祖先路径」做子目录二次归并。
// 标记探测结果按目录缓存，避免同一祖先被反复 statSync。
// ---------------------------------------------------------------------------
const PROJECT_MARKERS = ['.git', '.ai-memory'];
const PROJECT_ASCEND_LIMIT = 4;
const PROJECT_PROBE_CACHE_MAX = 1024;
const PROJECT_UNCATEGORIZED_NAME = '未分类';
const PROJECT_UNCATEGORIZED_KEY = 'uncategorized';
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
    if (probeProjectDir(cur).marker) return cur;
    const parent = projectParentDir(cur);
    if (!parent || parent === cur) return '';
    cur = parent;
  }
  return '';
}

/** 单条 run 的归类推导结果（含内部 path/explicit，供同批二次归并使用）。 */
function deriveProjectEntry(meta) {
  const explicit = meta && typeof meta.project === 'string' ? meta.project.trim() : '';
  if (explicit) {
    return { explicit: true, path: '', projectName: explicit, projectKey: explicit.toLowerCase() };
  }
  const dir = normalizeProjectDir(meta && meta.workDir);
  if (!dir) {
    return { explicit: false, path: '', projectName: PROJECT_UNCATEGORIZED_NAME, projectKey: PROJECT_UNCATEGORIZED_KEY };
  }
  const root = findProjectMarkerRoot(dir);
  const name = dirBaseName(root || dir);
  return { explicit: false, path: dir, projectName: name, projectKey: name.toLowerCase() };
}

/** 子目录二次归并：路径 B 若在路径 A 之下，统一归到更短的祖先 A 的项目。 */
function mergeProjectEntries(entries) {
  const byPath = new Map();
  for (const e of entries) {
    if (e.explicit || !e.path) continue;
    const key = e.path.toLowerCase();
    if (!byPath.has(key)) byPath.set(key, e);
  }
  const ancestors = [...byPath.keys()].sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
  for (const e of entries) {
    if (e.explicit || !e.path) continue;
    const lower = e.path.toLowerCase();
    let hit = null;
    for (const cand of ancestors) {
      if (cand === lower) continue;
      if (cand.length >= lower.length) break; // 已按长度升序：更长的路径不可能是祖先
      if (lower.startsWith(cand.endsWith('/') ? cand : cand + '/')) { hit = byPath.get(cand); break; }
    }
    if (hit) {
      e.projectName = hit.projectName;
      e.projectKey = hit.projectKey;
    }
  }
  return entries;
}

/**
 * 单条 run 的项目归类（meta.project → workDir 标记目录 → workDir 末段 → 未分类）。
 * @returns {{projectName: string, projectKey: string}}
 */
export function resolveProjectInfo(meta) {
  const entry = deriveProjectEntry(meta);
  return { projectName: entry.projectName, projectKey: entry.projectKey };
}

/** 全量扫描 .dsh-runs（含僵尸自愈与 stalled 判定），返回按 startTime 倒序的运行数组。 */
function loadRuns() {
  const runs = [];
  const projectEntries = [];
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
    const project = deriveProjectEntry(meta);
    projectEntries.push(project);
    runs.push({
      ...meta,
      projectName: project.projectName,
      projectKey: project.projectKey,
      eventCount: scan.eventCount,
      usageSummary: scan.usageSummary,
      lastEventTime,
      errorReason: resolveErrorReason(meta, scan),
      stalled: meta.status === 'running' && lastMs !== null && Date.now() - lastMs > STALL_MS,
    });
  }
  mergeProjectEntries(projectEntries);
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
  let removed = 0;
  if (unlinkRunFile(item.runId, '.meta.json')) removed++;
  if (unlinkRunFile(item.runId, '.jsonl')) removed++;
  return removed > 0;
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
