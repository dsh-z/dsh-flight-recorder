// server.mjs — DSH 飞行记录仪独立服务端（零第三方依赖，仅用 Node 内置模块）
// 数据与任务控制层已抽离到 ./core.mjs（与 Antigravity Sidecar 共用同一份实现）。
//
// GET /                       前端页面
// GET /preload.js             独立模式占位（// standalone mode），让页面在浏览器中静默
// GET /api/runs               { runs: [...], signature }（按 startTime 倒序，含 eventCount / usageSummary / lastEventTime / stalled / errorReason）
// GET /api/run/events?id=     { meta, events: [{ lineNo, raw, data? }] }（新式，query 传 id）
// GET /api/runs/:id/events    同上（旧式，路径传 id）
// GET /api/stream             SSE：event: snapshot / event: update
// POST /api/run/kill          JSON body { id } 或 query ?id=（新式）
// POST /api/runs/:id/kill     同上（旧式，路径传 id）；强杀运行中任务（Windows：taskkill /PID <pid> /T /F）
// POST /api/runs/cleanup      清理历史日志：{ mode: "completed" } 或 { mode: "keep_latest", keep?: 20 }
// POST /api/run/delete        删除单条非运行中任务：{ id }（运行中 409）
// POST /api/projects/delete   按项目批量删除非运行中任务：{ project }（运行中跳过，清残留别名）
// POST /api/projects/bind-conversation  会话项目绑定/解绑：{ conversationId?, project?, unbind? }
// POST /api/health/blocks/delete  删除一条网关拦截记录：{ ts, model, title }（至少一个）
// POST /api/health/blocks/clear   清空网关拦截记录（幂等）
// POST /api/health/magpie-models  面板模型策略：{ action, model, models, enforce }
// POST /api/health/magpie-autostart  开机自启：{ enabled: true|false }
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = __dirname;
const PUBLIC_DIR = path.join(__dirname, 'public');
const WATCH_SCRIPT = path.join(__dirname, 'run-dsh-watch.ps1');
const CORE_FILE = path.join(__dirname, 'core.mjs');
const POLL_MS = 500;
/** core.mjs 热加载节流窗口：窗口内只复用实例，不做 stat。 */
const CORE_STAT_THROTTLE_MS = 500;

// ---- core.mjs 动态热加载 ------------------------------------------------------
// 顶层不再静态 import core.mjs：进程启动后修改 core.mjs 无需重启即可生效。
// 每次取实例都会按 mtimeMs 判定是否需要换新模块；`?t=<mtimeMs>` 让 ESM 缓存键随文件变化。
let coreModule = null;
let coreMtimeMs = -1;
let coreStatAt = 0;
let corePending = null;

/** 真正执行 stat + import 的一次加载（失败时保留旧实例继续服务）。 */
async function loadCore() {
  let stat;
  try {
    stat = await fs.promises.stat(CORE_FILE);
  } catch (err) {
    coreStatAt = Date.now();
    if (coreModule) {
      console.error('[core] stat 失败，继续使用已加载实例：', err && err.message || err);
      return coreModule;
    }
    throw err;
  }
  coreStatAt = Date.now();
  const mtimeMs = stat.mtimeMs;
  if (coreModule && mtimeMs === coreMtimeMs) return coreModule;
  try {
    const mod = await import(pathToFileURL(CORE_FILE).href + '?t=' + mtimeMs);
    const first = coreModule === null;
    coreModule = mod;
    coreMtimeMs = mtimeMs;
    console.log(`[core] ${first ? '已加载' : '已热加载'} core.mjs（mtime=${mtimeMs}）`);
    return mod;
  } catch (err) {
    // 半保存 / 语法错误：继续用旧实例，等文件修好后（mtime 变化）自动恢复。
    if (coreModule) {
      console.error('[core] 热加载失败，继续使用旧实例：', err && err.message || err);
      return coreModule;
    }
    throw err;
  }
}

/** 取当前 core.mjs 模块实例（500ms stat 节流；并发请求共享同一次加载）。 */
async function getCore() {
  if (coreModule && Date.now() - coreStatAt < CORE_STAT_THROTTLE_MS) return coreModule;
  if (corePending) return corePending;
  corePending = loadCore().finally(() => { corePending = null; });
  return corePending;
}

/** 独立模式的 preload 占位：页面里的 /preload.js 在浏览器下拿到这一行空实现。 */
const PRELOAD_STANDALONE = '// standalone mode\n';

// ---- P2 安全：POST 写接口 Origin / Host 校验 -----------------------------------
// 服务只监听 127.0.0.1，但浏览器里任意站点都能跨站 POST 到本地端口，故所有写请求先验来源：
//   · 带 Origin 头（浏览器）：仅放行 http(s)://127.0.0.1 / localhost / [::1]，忽略大小写；
//   · 不带 Origin 头（本地脚本/curl）：检查 Host 头（若存在）必须是本机名，防 DNS rebinding。
const LOCAL_ORIGIN_PATTERN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** 取 Host 头的裸主机名（去端口，IPv6 保留方括号）；非法或无法解析返回 ''。 */
function hostHeaderName(host) {
  const text = String(host == null ? '' : host).trim().toLowerCase();
  if (!text) return '';
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    if (end === -1) return '';
    const rest = text.slice(end + 1);
    if (rest && !/^:\d+$/.test(rest)) return '';
    return text.slice(0, end + 1);
  }
  const colon = text.indexOf(':');
  if (colon === -1) return text;
  const name = text.slice(0, colon);
  if (!/^\d+$/.test(text.slice(colon + 1))) return '';
  return name;
}

/** POST 写请求来源是否合法：回环 Origin，或无 Origin 且 Host 为本机（无 Host 视为本地脚本）。 */
function isAllowedLocalPost(req) {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    const value = Array.isArray(origin) ? origin.join(',') : String(origin);
    return LOCAL_ORIGIN_PATTERN.test(value.trim());
  }
  const host = req.headers.host;
  if (host === undefined || host === null) return true;
  const value = Array.isArray(host) ? host.join(',') : String(host);
  if (!value.trim()) return true;
  return LOCAL_HOSTNAMES.has(hostHeaderName(value));
}

function resolvePort(argv) {
  const i = argv.indexOf('--port');
  if (i !== -1 && argv[i + 1]) return Number(argv[i + 1]);
  if (argv.find((a) => a.startsWith('--port='))) return Number(argv.find((a) => a.startsWith('--port=')).split('=')[1]);
  if (process.env.PORT) return Number(process.env.PORT);
  return 4399;
}
const port = resolvePort(process.argv.slice(2));
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error('端口无效');
  process.exit(2);
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

const MAX_CLEANUP_BODY = 64 * 1024;

/** 读取 POST JSON 请求体；空 body 返回 undefined。 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = (statusCode, message) => {
      if (done) return;
      done = true;
      reject(Object.assign(new Error(message), { statusCode }));
    };
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_CLEANUP_BODY) { fail(413, '请求体过大'); return; }
      chunks.push(chunk);
    });
    req.on('error', (err) => { if (!done) { done = true; reject(err); } });
    req.on('aborted', () => fail(400, '请求被中断'));
    req.on('end', () => {
      if (done) return;
      done = true;
      const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').trim();
      if (!text) { resolve(undefined); return; }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400 }));
      }
    });
  });
}

/** 目录已变：重置指纹缓存，并向所有 SSE 客户端广播一次 update。 */
function notifyRunsChanged(core) {
  core.invalidateRuns();
  if (clients.size === 0) return;
  let runs, changed;
  try { ({ runs, changed } = core.takeRunsChanges()); } catch (err) { console.error('[cleanup] 刷新列表失败', err.message); return; }
  const payload = `event: update\ndata: ${JSON.stringify({ runs, changedRunIds: changed, ts: Date.now() })}\n\n`;
  for (const c of clients) {
    try { c.res.write(payload); } catch { clients.delete(c); }
  }
}

/** POST /api/runs/cleanup：删除历史任务文件，绝不触碰 status=running 的任务。 */
async function handleCleanup(core, req, res) {
  let payload;
  try {
    payload = await readJsonBody(req);
  } catch (err) {
    const code = Number(err && err.statusCode) || 400;
    sendJson(res, code, { ok: false, error: String(err && err.message || err) });
    return;
  }

  const result = core.cleanupRunsWithStatus(payload === undefined ? {} : payload);
  if (result.status === 200) notifyRunsChanged(core);
  sendJson(res, result.status, result.body);
}

/** POST /api/projects/rename：项目别名持久化（to 为空恢复默认名）。 */
async function handleProjectRename(core, req, res) {
  let payload;
  try {
    payload = await readJsonBody(req);
  } catch (err) {
    const code = Number(err && err.statusCode) || 400;
    sendJson(res, code, { ok: false, error: String(err && err.message || err) });
    return;
  }

  const result = core.renameProjectWithStatus(payload || {});
  if (result.status === 200) notifyRunsChanged(core);
  sendJson(res, result.status, result.body);
}

/** POST /api/projects/bind-conversation：会话 <-> 项目绑定持久化（project 为空或 unbind 即解绑）。 */
async function handleConversationBind(core, req, res) {
  let payload;
  try {
    payload = await readJsonBody(req);
  } catch (err) {
    const code = Number(err && err.statusCode) || 400;
    sendJson(res, code, { ok: false, error: String(err && err.message || err) });
    return;
  }

  const body = payload || {};
  const conversationId = String(body.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  const result = core.bindConversationProjectWithStatus({ ...body, conversationId });
  if (result.status === 200) notifyRunsChanged(core);
  sendJson(res, result.status, result.body);
}

/** POST /api/run/delete：删除单条非运行中任务（运行中返回 409）。 */
async function handleRunDelete(core, req, res) {
  let payload;
  try {
    payload = await readJsonBody(req);
  } catch (err) {
    const code = Number(err && err.statusCode) || 400;
    sendJson(res, code, { ok: false, error: String(err && err.message || err) });
    return;
  }

  const result = core.deleteRunWithStatus(payload || {});
  if (result.status === 200) notifyRunsChanged(core);
  sendJson(res, result.status, result.body);
}

/** POST /api/projects/delete：按项目批量删除非运行中任务（运行中任务一律跳过）。 */
async function handleProjectDelete(core, req, res) {
  let payload;
  try {
    payload = await readJsonBody(req);
  } catch (err) {
    const code = Number(err && err.statusCode) || 400;
    sendJson(res, code, { ok: false, error: String(err && err.message || err) });
    return;
  }

  const result = core.deleteProjectRunsWithStatus(payload || {});
  if (result.status === 200) notifyRunsChanged(core);
  sendJson(res, result.status, result.body);
}

/** POST /api/health/blocks/delete：删除一条网关拦截记录（{ ts, model, title } 至少一个）。 */
async function handleGatewayBlockDelete(core, req, res) {
  let payload;
  try {
    payload = await readJsonBody(req);
  } catch (err) {
    const code = Number(err && err.statusCode) || 400;
    sendJson(res, code, { ok: false, error: String(err && err.message || err) });
    return;
  }

  const result = core.deleteGatewayBlock(payload || {});
  sendJson(res, result.status, result.body);
}

/** POST /api/health/blocks/clear：清空网关拦截记录（幂等，忽略 body）。 */
function handleGatewayBlockClear(core, req, res) {
  req.resume(); // 消费请求体，避免 keep-alive 连接残留未读数据
  const result = core.clearGatewayBlocks();
  sendJson(res, result.status, result.body);
}

/** POST /api/health/magpie-models：更新面板模型策略（add / remove / sync / toggle_enforce）。 */
async function handleMagpieModels(core, req, res) {
  let payload;
  try {
    payload = await readJsonBody(req);
  } catch (err) {
    const code = Number(err && err.statusCode) || 400;
    sendJson(res, code, { ok: false, error: String(err && err.message || err) });
    return;
  }

  const result = core.updateMagpieModelPolicy(payload || {});
  sendJson(res, result.status, result.body);
}

/** POST /api/health/magpie-autostart：启用 / 禁用 Magpie 开机自启（{ enabled }）。 */
async function handleMagpieAutostart(core, req, res) {
  let payload;
  try {
    payload = await readJsonBody(req);
  } catch (err) {
    const code = Number(err && err.statusCode) || 400;
    sendJson(res, code, { ok: false, error: String(err && err.message || err) });
    return;
  }

  const result = await core.updateMagpieAutostart(payload || {});
  sendJson(res, result.status, result.body);
}

/** 强杀入口（新旧路由共用）：核心层返回 { status, body }，原样映射成 HTTP 响应。 */
function handleKill(core, res, id) {
  const result = core.killRun(id);
  sendJson(res, result.status, result.body);
}

/** 读取 POST body 中的 id：支持 JSON body { id } 与 query ?id= 两种传参。 */
async function resolveKillId(req, query) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    const e = Object.assign(new Error(String(err && err.message || err)), { statusCode: Number(err && err.statusCode) || 400 });
    throw e;
  }
  const fromBody = body && typeof body === 'object' && !Array.isArray(body) ? body.id : undefined;
  const raw = fromBody !== undefined && fromBody !== null && String(fromBody).trim()
    ? String(fromBody).trim()
    : String(query.get('id') || '').trim();
  let id = raw;
  try { id = decodeURIComponent(raw); } catch { /* 原样使用 */ }
  return id;
}

async function serveStatic(core, req, res, urlPath) {
  const resolved = core.resolvePublicAsset(PUBLIC_DIR, urlPath);
  if (!resolved.ok) {
    res.writeHead(resolved.status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Timing-Allow-Origin': '*',
    });
    res.end(resolved.error);
    return;
  }
  const stream = fs.createReadStream(resolved.file);
  stream.on('error', (err) => {
    console.error('[static]', resolved.file, err.message);
    if (!res.headersSent) {
      res.writeHead(500, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'Timing-Allow-Origin': '*',
      });
      res.end('Internal Server Error');
    } else {
      res.destroy();
    }
  });
  res.writeHead(200, {
    'Content-Type': resolved.contentType,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Timing-Allow-Origin': '*',
  });
  stream.pipe(res);
}

const clients = new Set();

function handleStream(core, req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  res.write(`event: snapshot\ndata: ${JSON.stringify({ runs: core.listRuns(), ts: Date.now() })}\n\n`);
  const client = { res };
  clients.add(client);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);
  const cleanup = () => { clearInterval(heartbeat); clients.delete(client); };
  req.on('close', cleanup);
  req.on('error', cleanup);
  res.on('error', cleanup);
}

setInterval(async () => {
  if (clients.size === 0) return;
  let core;
  try { core = await getCore(); } catch (err) { console.error('[poll] core 加载失败', err && err.message || err); return; }
  let runs, changed;
  try { ({ runs, changed } = core.takeRunsChanges()); } catch (err) { console.error('[poll]', err.message); return; }
  if (!changed || changed.length === 0) return;
  const payload = `event: update\ndata: ${JSON.stringify({ runs, changedRunIds: changed, ts: Date.now() })}\n\n`;
  for (const c of clients) {
    try { c.res.write(payload); } catch { clients.delete(c); }
  }
}, POLL_MS).unref();

const server = http.createServer(async (req, res) => {
  const rawUrl = req.url || '/';
  const urlPath = rawUrl.split('?')[0];
  const query = new URLSearchParams(rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?') + 1) : '');
  // P2 安全：所有 POST 写请求在路由分发前统一校验来源，拒绝跨站写入与 DNS rebinding。
  // GET 只读接口不受影响，保持前端/冒烟测试的既有行为。
  if (req.method === 'POST' && !isAllowedLocalPost(req)) {
    req.resume(); // 丢弃请求体，保持 keep-alive 连接可复用
    sendJson(res, 403, { error: '禁止跨站写入请求' });
    return;
  }
  let core;
  try {
    // 每个请求先取当前 core 实例（500ms stat 节流 + mtime 变化热加载）。
    // 请求内所有 core 调用都来自同一实例，避免热切换导致跨实例不一致。
    core = await getCore();
  } catch (err) {
    console.error('[core] 加载失败', err && err.message || err);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'core.mjs 加载失败' }); else res.end();
    return;
  }
  try {
    // ---- 强杀：新式 /api/run/kill（JSON body 或 query），旧式 /api/runs/:id/kill ----
    const killMatch = urlPath.match(/^\/api\/runs\/([^/]+)\/kill$/);
    if (killMatch) {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
      let id;
      try { id = decodeURIComponent(killMatch[1]); } catch { sendJson(res, 400, { ok: false, error: 'invalid run id' }); return; }
      handleKill(core, res, id);
      return;
    }
    if (urlPath === '/api/run/kill') {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
      resolveKillId(req, query).then(
        (id) => handleKill(core, res, id),
        (err) => sendJson(res, Number(err && err.statusCode) || 400, { ok: false, error: String(err && err.message || err) }),
      );
      return;
    }
    // ---- 清理：POST /api/runs/cleanup（新旧共用同一入口） ----
    if (urlPath === '/api/runs/cleanup') {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
      handleCleanup(core, req, res).catch((err) => {
        console.error('[cleanup]', err && err.message || err);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: '清理失败' }); else res.end();
      });
      return;
    }
    // ---- 项目重命名：POST /api/projects/rename ----
    if (urlPath === '/api/projects/rename') {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
      handleProjectRename(core, req, res).catch((err) => {
        console.error('[rename]', err && err.message || err);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: '重命名失败' }); else res.end();
      });
      return;
    }
    // ---- 会话项目绑定：POST /api/projects/bind-conversation ----
    if (urlPath === '/api/projects/bind-conversation') {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
      handleConversationBind(core, req, res).catch((err) => {
        console.error('[bind-conversation]', err && err.message || err);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: '绑定失败' }); else res.end();
      });
      return;
    }
    // ---- 删除单条任务：POST /api/run/delete ----
    if (urlPath === '/api/run/delete') {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
      handleRunDelete(core, req, res).catch((err) => {
        console.error('[delete]', err && err.message || err);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: '删除失败' }); else res.end();
      });
      return;
    }
    // ---- 按项目批量删除：POST /api/projects/delete ----
    if (urlPath === '/api/projects/delete') {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
      handleProjectDelete(core, req, res).catch((err) => {
        console.error('[delete]', err && err.message || err);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: '删除失败' }); else res.end();
      });
      return;
    }
    // ---- 网关拦截记录删除 / 清空：POST /api/health/blocks/{delete,clear} ----
    if (urlPath === '/api/health/blocks/delete') {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
      handleGatewayBlockDelete(core, req, res).catch((err) => {
        console.error('[blocks-delete]', err && err.message || err);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: '删除拦截记录失败' }); else res.end();
      });
      return;
    }
    if (urlPath === '/api/health/blocks/clear') {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
      try {
        handleGatewayBlockClear(core, req, res);
      } catch (err) {
        console.error('[blocks-clear]', err && err.message || err);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: '清空拦截记录失败' }); else res.end();
      }
      return;
    }
    // ---- 面板模型策略：POST /api/health/magpie-models ----
    if (urlPath === '/api/health/magpie-models') {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
      handleMagpieModels(core, req, res).catch((err) => {
        console.error('[magpie-models]', err && err.message || err);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: '更新模型策略失败' }); else res.end();
      });
      return;
    }
    // ---- 开机自启：POST /api/health/magpie-autostart ----
    if (urlPath === '/api/health/magpie-autostart') {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
      handleMagpieAutostart(core, req, res).catch((err) => {
        console.error('[magpie-autostart]', err && err.message || err);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: '更新开机自启失败' }); else res.end();
      });
      return;
    }
    if (req.method !== 'GET') { sendJson(res, 405, { error: 'method not allowed' }); return; }
    if (urlPath === '/' || urlPath === '/index.html') { await serveStatic(core, req, res, '/index.html'); return; }
    if (urlPath === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(PRELOAD_STANDALONE);
      return;
    }
    if (urlPath === '/api/runs') { sendJson(res, 200, { runs: core.listRuns(), signature: core.dirSignature() }); return; }
    if (urlPath === '/api/config') {
      // 优先级：请求查询参数 → 宿主环境变量；均缺失时为空串（前端可传 window.sidecar.conversationId）。
      const queryCid = String(query.get('conversationId') || '').trim();
      const conversationId = queryCid || String(process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
      // 绑定配置统一由 core 汇总：conversationId / boundProject / rawBoundProject / bindings。
      const { boundProject, rawBoundProject, bindings } = core.getRuntimeConversationConfig(conversationId);
      sendJson(res, 200, {
        ok: true,
        mode: 'standalone',
        projectRoot: PROJECT_ROOT,
        publicDir: PUBLIC_DIR,
        watchScript: fs.existsSync(WATCH_SCRIPT) ? WATCH_SCRIPT : '',
        runsHealth: core.getRunsReadHealth(),
        conversationId,
        boundProject,
        rawBoundProject,
        bindings,
      });
      return;
    }
    if (urlPath === '/api/health') {
      core.checkSystemHealth().then((data) => {
        sendJson(res, 200, data);
      }).catch((err) => {
        console.error('[health]', err && err.message || err);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: '健康检查失败' }); else res.end();
      });
      return;
    }
    if (urlPath === '/api/stream') { handleStream(core, req, res); return; }
    // ---- 事件：新式 /api/run/events?id=，旧式 /api/runs/:id/events ----
    if (urlPath === '/api/run/events') {
      const raw = String(query.get('id') || '').trim();
      let id = raw;
      try { id = decodeURIComponent(raw); } catch { /* 原样使用 */ }
      if (!core.isValidRunId(id)) { sendJson(res, 400, { error: 'invalid run id' }); return; }
      const result = core.loadEvents(id);
      if (!result) { sendJson(res, 404, { error: 'run not found' }); return; }
      sendJson(res, 200, result);
      return;
    }
    const m = urlPath.match(/^\/api\/runs\/([^/]+)\/events$/);
    if (m) {
      let id;
      try { id = decodeURIComponent(m[1]); } catch { sendJson(res, 400, { error: 'invalid run id' }); return; }
      if (!core.isValidRunId(id)) { sendJson(res, 400, { error: 'invalid run id' }); return; }
      const result = core.loadEvents(id);
      if (!result) { sendJson(res, 404, { error: 'run not found' }); return; }
      sendJson(res, 200, result);
      return;
    }
    if (urlPath.startsWith('/api/')) { sendJson(res, 404, { error: 'not found' }); return; }
    await serveStatic(core, req, res, urlPath);
  } catch (err) {
    console.error('[req]', urlPath, err.message);
    if (!res.headersSent) sendJson(res, 500, { error: String(err && err.message || err) }); else res.end();
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') console.error(`端口 ${port} 已被占用（可能服务已在运行）。`);
  else console.error('服务错误：', err.message);
  process.exit(1);
});

server.listen(port, '127.0.0.1', async () => {
  let core = null;
  try { core = await getCore(); } catch (err) { console.error('[core] 初始加载失败：', err && err.message || err); }
  console.log(`DSH 飞行记录仪服务已启动：http://127.0.0.1:${port}`);
  if (core) console.log(`日志目录：${core.RUNS_DIR}`);
  if (core) {
    core.writeRuntimePointer({
      projectRoot: PROJECT_ROOT,
      publicDir: PUBLIC_DIR,
      watchScript: fs.existsSync(WATCH_SCRIPT) ? WATCH_SCRIPT : '',
    });
  }
  if (!fs.existsSync(path.join(PUBLIC_DIR, 'index.html'))) console.warn('提示：public/index.html 不存在，前端尚未就绪。');
});
