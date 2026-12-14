// tests/recorder.test.mjs — DSH 飞行记录仪端到端回归测试（零第三方依赖，仅 Node 内置模块）
// 覆盖：静态资源安全边界 / 前端 ESM 依赖图 / core 数据层隔离闭环 / 双端路由一致性 /
//       健康检查容错与假网关 / server.mjs 真实 HTTP 冒烟 / Sidecar 单文件打包与接口 CORS 约束。
// 铁律：Test 3 与 Test 6 一律把 USERPROFILE、HOME 指向临时目录，绝不读写用户真实 ~/.dsh-runs。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  listPublicAssets,
  resolvePublicAsset,
  readPublicAsset,
  checkSystemHealth,
  buildSidecarHtml,
} from '../core.mjs';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(TESTS_DIR);
const PUBLIC_DIR = path.join(ROOT, 'public');
const CORE_FILE = path.join(ROOT, 'core.mjs');
const SERVER_FILE = path.join(ROOT, 'server.mjs');
const PLUGIN_SIDECAR = 'C:\\Users\\30201\\.gemini\\config\\plugins\\dsh-flight-recorder\\sidecars\\monitor\\sidecar.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function rmrf(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch { /* 临时目录清理失败不影响断言 */ }
}

/** 隔离 HOME / USERPROFILE 的子进程环境：Linux 看 HOME，Windows 看 USERPROFILE。 */
function isolatedEnv(homeDir) {
  return { ...process.env, USERPROFILE: homeDir, HOME: homeDir };
}

/** 收集子进程 stdout/stderr 并等待退出；超时则强杀，避免残留。 */
function collectChild(child, timeoutMs) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      if (settled) return;
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    }, timeoutMs);
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: null, signal: null, stdout, stderr: stderr + '\n' + err.message });
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

/** 干净关闭子进程：先 SIGKILL；Windows 下兜底 taskkill /T /F 清进程树。 */
async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
  const exited = await Promise.race([
    new Promise((resolve) => child.once('exit', () => resolve(true))),
    delay(3000).then(() => false),
  ]);
  if (!exited && process.platform === 'win32' && child.pid) {
    spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  }
}

function listenOnRandomPort(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server || !server.listening) { resolve(); return; }
    server.close(() => resolve());
  });
}

async function getFreePort() {
  const probe = http.createServer();
  const port = await listenOnRandomPort(probe);
  await closeServer(probe);
  return port;
}

async function httpGet(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  const body = await res.text();
  return { status: res.status, contentType: String(res.headers.get('content-type') || ''), body, headers: res.headers };
}

async function httpPostJson(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  const body = await res.text();
  return { status: res.status, contentType: String(res.headers.get('content-type') || ''), body };
}

/** 原始 HTTP 请求：fetch 不允许覆写 Host，这里用 node:http 精确控制 Host / Origin 头。 */
function rawHttpRequest({ port, method = 'GET', urlPath = '/', headers = {}, body = undefined }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text, headers: res.headers }));
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('raw HTTP 请求超时')));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Test 1：静态资源清单与安全边界
// ---------------------------------------------------------------------------
test('Test 1：静态资源清单与安全边界', () => {
  const assets = listPublicAssets(PUBLIC_DIR);
  for (const expected of ['/index.html', '/css/tokens.css', '/js/main.js', '/js/features/health.js']) {
    assert.ok(assets.includes(expected), `静态清单缺少 ${expected}`);
  }

  const rootAsset = resolvePublicAsset(PUBLIC_DIR, '/');
  assert.equal(rootAsset.ok, true, '根路径应命中 index.html');
  assert.equal(path.basename(rootAsset.file), 'index.html');

  const malformed = resolvePublicAsset(PUBLIC_DIR, '/%E0%A4%A');
  assert.equal(malformed.status, 400, '非法百分号编码应返回 400');

  const traversal = resolvePublicAsset(PUBLIC_DIR, '/../core.mjs');
  assert.equal(traversal.status, 403, '目录穿越必须被拒绝为 403');

  // 同前缀兄弟目录：public2 不能被 startsWith(base) 误判为 public 的子路径。
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recorder-static-'));
  try {
    const publicA = path.join(tempRoot, 'public');
    const publicB = path.join(tempRoot, 'public2');
    fs.mkdirSync(publicA, { recursive: true });
    fs.mkdirSync(publicB, { recursive: true });
    fs.writeFileSync(path.join(publicA, 'index.html'), '<html></html>');
    fs.writeFileSync(path.join(publicB, 'secret.js'), 'secret');
    const sibling = resolvePublicAsset(publicA, '/../public2/secret.js');
    assert.equal(sibling.ok, false);
    assert.equal(sibling.status, 403, '同前缀兄弟目录越权必须返回 403');
  } finally {
    rmrf(tempRoot);
  }

  const missing = readPublicAsset(PUBLIC_DIR, '/missing-file.js');
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 404);
});

// ---------------------------------------------------------------------------
// Test 2：前端 ESM 依赖图与 HTML 一致性
// ---------------------------------------------------------------------------
function walkJsFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJsFiles(full, out);
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(path.resolve(full));
  }
  return out;
}

/** 解析单文件 import / export：只识别行首声明，避免注释与字符串误报。 */
function parseModule(absFile) {
  const src = fs.readFileSync(absFile, 'utf8');
  const exports = new Set();
  const imports = [];

  for (const m of src.matchAll(/^[ \t]*export\s+(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/gm)) {
    exports.add(m[1]);
  }
  for (const m of src.matchAll(/^[ \t]*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) {
    exports.add(m[1]);
  }
  for (const m of src.matchAll(/^[ \t]*export\s*\{([\s\S]*?)\}\s*;?/gm)) {
    for (const part of m[1].split(',')) {
      const token = part.trim();
      if (!token) continue;
      const alias = token.match(/^[A-Za-z_$][\w$]*\s+as\s+([A-Za-z_$][\w$]*)$/);
      exports.add(alias ? alias[1] : token);
    }
  }
  if (/^[ \t]*export\s+default\b/m.test(src)) exports.add('default');

  const importRe = /^[ \t]*import\s+([\s\S]*?)\s+from\s+(['"])([^'"]+)\2\s*;?/gm;
  for (const m of src.matchAll(importRe)) {
    imports.push({ spec: m[3], names: parseImportNames(m[1]), line: lineOf(src, m.index) });
  }
  const sideEffectRe = /^[ \t]*import\s+(['"])([^'"]+)\1\s*;?/gm;
  for (const m of src.matchAll(sideEffectRe)) {
    imports.push({ spec: m[2], names: [], line: lineOf(src, m.index) });
  }

  return { absFile, exports, imports };
}

function lineOf(src, index) {
  return src.slice(0, index).split('\n').length;
}

function parseImportNames(clause) {
  let rest = clause.trim();
  const names = [];
  const defaultMatch = rest.match(/^([A-Za-z_$][\w$]*)(?:\s*,\s*|\s*$)/);
  if (defaultMatch) {
    names.push('default');
    rest = rest.slice(defaultMatch[0].length).trim();
  }
  if (/^\*\s+as\s+[A-Za-z_$][\w$]*/.test(rest)) names.push('*');
  const braces = rest.match(/\{([\s\S]*?)\}/);
  if (!braces) return names;
  for (const part of braces[1].split(',')) {
    const token = part.trim();
    if (!token) continue;
    const m = token.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+[A-Za-z_$][\w$]*)?$/);
    if (m) names.push(m[1]);
  }
  return names;
}

test('Test 2：前端 ESM 依赖图与 HTML 一致性', () => {
  const files = walkJsFiles(path.join(PUBLIC_DIR, 'js'));
  assert.ok(files.length > 0, 'public/js 下应存在 JS 文件');

  const modules = new Map();
  for (const file of files) modules.set(file, parseModule(file));
  assert.equal(modules.size, files.length);

  const unresolved = [];
  const missingExports = [];
  const graph = new Map();

  for (const [absFile, mod] of modules) {
    const deps = [];
    for (const imp of mod.imports) {
      const where = `${path.relative(ROOT, absFile)}:${imp.line}`;
      if (!imp.spec.startsWith('./') && !imp.spec.startsWith('../')) {
        unresolved.push(`${where} 非相对导入：${imp.spec}`);
        continue;
      }
      const target = path.resolve(path.dirname(absFile), imp.spec);
      const targetModule = modules.get(target);
      if (!targetModule) {
        unresolved.push(`${where} 未解析：${imp.spec}`);
        continue;
      }
      for (const name of imp.names) {
        if (name === '*') continue;
        if (!targetModule.exports.has(name)) {
          missingExports.push(`${where} 从 ${imp.spec} 导入不存在的导出：${name}`);
        }
      }
      if (!deps.includes(target)) deps.push(target);
    }
    graph.set(absFile, deps);
  }

  assert.deepEqual(unresolved, [], `存在未解析导入路径：\n${unresolved.join('\n')}`);
  assert.deepEqual(missingExports, [], `存在缺失导出：\n${missingExports.join('\n')}`);

  const color = new Map();
  const stack = [];
  const cycles = [];
  const rel = (file) => path.relative(ROOT, file).replace(/\\/g, '/');
  function dfs(node) {
    color.set(node, 1);
    stack.push(node);
    for (const dep of graph.get(node) || []) {
      const state = color.get(dep) || 0;
      if (state === 1) {
        const start = stack.indexOf(dep);
        cycles.push([...stack.slice(start), dep].map(rel).join(' -> '));
      } else if (state === 0) {
        dfs(dep);
      }
    }
    stack.pop();
    color.set(node, 2);
  }
  for (const file of graph.keys()) if (!color.has(file)) dfs(file);
  assert.equal(cycles.length, 0, `依赖图存在环：\n${cycles.join('\n')}`);

  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const cssRefs = [];
  for (const m of html.matchAll(/<link\b[^>]*>/g)) {
    if (!/\brel=["']stylesheet["']/.test(m[0])) continue;
    const href = m[0].match(/\bhref=["']([^"']+)["']/);
    if (href && href[1].endsWith('.css')) cssRefs.push(href[1]);
  }
  assert.deepEqual(cssRefs, [
    '/css/tokens.css',
    '/css/shell.css',
    '/css/detail.css',
    '/css/views.css',
    '/css/responsive-motion.css',
    '/css/features.css',
  ], 'index.html 必须按序引入 6 个样式表且 tokens.css 在首');
  assert.equal(cssRefs.length, 6);
  assert.equal(cssRefs[0], '/css/tokens.css');

  const moduleScript = /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']\/js\/main\.js["'][^>]*>/.test(html);
  assert.equal(moduleScript, true, 'index.html 必须引入 <script type="module" src="/js/main.js">');
  for (const forbidden of ['/styles.css', '/app.js', '/features.js']) {
    assert.equal(html.includes(forbidden), false, `index.html 不得引用旧路径 ${forbidden}`);
  }
});

// ---------------------------------------------------------------------------
// Test 3：核心数据层隔离闭环（子进程隔离 USERPROFILE / HOME）
// ---------------------------------------------------------------------------
const CORE_CHILD_CODE = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const core = await import(pathToFileURL(process.env.DSH_CORE_FILE).href);
const RUNS_DIR = core.RUNS_DIR;
assert.equal(RUNS_DIR, process.env.DSH_EXPECTED_RUNS_DIR, 'RUNS_DIR 必须隔离到临时目录');

const runs = core.listRuns();
assert.equal(runs.length, 2, 'listRuns 应读取 2 条夹具');
const doneRun = runs.find((r) => r.runId === 'run-done-001');
const runningRun = runs.find((r) => r.runId === 'run-running-001');
assert.ok(doneRun, '缺少 done 夹具');
assert.ok(runningRun, '缺少 running 夹具');
assert.equal(doneRun.status, 'done');
assert.equal(runningRun.status, 'running');

const renamed = core.renameProjectWithStatus({ from: 'FixtureProj', to: 'RenamedProj' });
assert.equal(renamed.status, 200, 'rename 应返回 200');
assert.equal(renamed.body.project, 'RenamedProj');
assert.equal(core.listRuns().every((r) => r.project === 'RenamedProj'), true, '重命名应生效');

const runningMeta = path.join(RUNS_DIR, 'run-running-001.meta.json');
const runningJsonl = path.join(RUNS_DIR, 'run-running-001.jsonl');
const doneMeta = path.join(RUNS_DIR, 'run-done-001.meta.json');
const doneJsonl = path.join(RUNS_DIR, 'run-done-001.jsonl');

const refused = core.deleteRunWithStatus({ id: 'run-running-001' });
assert.equal(refused.status, 409, 'running 删除应返回 409');
assert.ok(fs.existsSync(runningMeta) && fs.existsSync(runningJsonl), '409 后 running 文件必须保留');

const deleted = core.deleteRunWithStatus({ id: 'run-done-001' });
assert.equal(deleted.status, 200, 'done 删除应返回 200');
assert.equal(deleted.body.deletedFiles, 2, 'done 应双删 meta 与 jsonl');
assert.equal(fs.existsSync(doneMeta), false);
assert.equal(fs.existsSync(doneJsonl), false);

const cleaned = core.cleanupRunsWithStatus({ mode: 'keep_latest', keep: 0 });
assert.equal(cleaned.status, 200, 'cleanup 应返回 200');
assert.equal(cleaned.body.remainingCount, 1, 'cleanup 后只剩 running');
assert.equal(cleaned.meta.deletedCount, 0, 'keep_latest 不得删除 running');
assert.ok(fs.existsSync(runningMeta) && fs.existsSync(runningJsonl), 'cleanup 后 running 文件必须保留');

const blocks = core.readRecentGatewayBlocks(5);
assert.equal(blocks.length, 3, '应读取 3 条网关拦截');
assert.deepEqual(blocks.map((b) => b.ts), [
  '2026-01-01T00:00:03.000Z',
  '2026-01-01T00:00:02.000Z',
  '2026-01-01T00:00:01.000Z',
], '网关拦截必须逆序（最新在前）');
assert.deepEqual(blocks.map((b) => b.reason), ['third', 'second', 'first']);

console.log('__RESULT__' + JSON.stringify({
  runsDir: RUNS_DIR,
  listed: runs.map((r) => ({ runId: r.runId, status: r.status })),
  renameStatus: renamed.status,
  refusedStatus: refused.status,
  deletedStatus: deleted.status,
  deletedFiles: deleted.body.deletedFiles,
  cleanupStatus: cleaned.status,
  cleanupDeleted: cleaned.meta.deletedCount,
  remainingCount: cleaned.body.remainingCount,
  gatewayOrder: blocks.map((b) => b.ts),
  runningStillPresent: fs.existsSync(runningMeta) && fs.existsSync(runningJsonl),
}));
`;

test('Test 3：核心数据层隔离闭环', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recorder-core-'));
  const runsDir = path.join(tempRoot, '.dsh-runs');
  let child = null;
  try {
    fs.mkdirSync(runsDir, { recursive: true });
    const now = Date.now();
    const doneMeta = {
      runId: 'run-done-001',
      status: 'done',
      startTime: new Date(now - 120000).toISOString(),
      endTime: new Date(now - 60000).toISOString(),
      durationMs: 60000,
      exitCode: 0,
      project: 'FixtureProj',
      workDir: path.join(tempRoot, 'workspace'),
      model: 'deepseek-v4.1-flash',
      title: 'Done fixture',
    };
    const runningMeta = {
      runId: 'run-running-001',
      status: 'running',
      startTime: new Date(now - 2000).toISOString(),
      pid: process.pid,
      project: 'FixtureProj',
      workDir: path.join(tempRoot, 'workspace'),
      model: 'deepseek-v4.1-flash',
      title: 'Running fixture',
    };
    fs.writeFileSync(path.join(runsDir, 'run-done-001.meta.json'), JSON.stringify(doneMeta, null, 2));
    fs.writeFileSync(
      path.join(runsDir, 'run-done-001.jsonl'),
      JSON.stringify({ type: 'turn_start', ts: new Date(now - 70000).toISOString() }) + '\n' +
      JSON.stringify({ type: 'turn_end', ts: new Date(now - 61000).toISOString() }) + '\n',
    );
    fs.writeFileSync(path.join(runsDir, 'run-running-001.meta.json'), JSON.stringify(runningMeta, null, 2));
    fs.writeFileSync(
      path.join(runsDir, 'run-running-001.jsonl'),
      JSON.stringify({ type: 'turn_start', ts: new Date(now - 1000).toISOString() }) + '\n',
    );
    const gatewayBlocks = [
      { ts: '2026-01-01T00:00:01.000Z', kind: 'gateway_block', reason: 'first', model: 'm1', provider: 'magpie' },
      { ts: '2026-01-01T00:00:02.000Z', kind: 'gateway_block', reason: 'second', model: 'm2', provider: 'magpie' },
      { ts: '2026-01-01T00:00:03.000Z', kind: 'gateway_block', reason: 'third', model: 'm3', provider: 'magpie' },
    ];
    fs.writeFileSync(
      path.join(runsDir, 'gateway-blocks.jsonl'),
      gatewayBlocks.map((b) => JSON.stringify(b)).join('\n') + '\n',
    );

    child = spawn(process.execPath, ['--input-type=module', '-e', CORE_CHILD_CODE], {
      cwd: ROOT,
      env: {
        ...isolatedEnv(tempRoot),
        DSH_CORE_FILE: CORE_FILE,
        DSH_EXPECTED_RUNS_DIR: runsDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const run = await collectChild(child, 60000);
    assert.equal(run.code, 0, `core 子进程失败 code=${run.code} signal=${run.signal}\n${run.stderr}`);
    assert.equal(run.stderr.includes('AssertionError'), false, `core 子进程断言失败：\n${run.stderr}`);

    const marker = run.stdout.split(/\r?\n/).find((line) => line.startsWith('__RESULT__'));
    assert.ok(marker, `未找到子进程结果标记，stdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    const result = JSON.parse(marker.slice('__RESULT__'.length));
    assert.equal(result.runsDir, runsDir, 'RUNS_DIR 必须落在临时目录');
    assert.equal(result.runsDir.startsWith(os.tmpdir()), true);
    // listRuns 按 startTime 倒序：running 夹具更新，因此排在 done 之前。
    assert.deepEqual(result.listed, [
      { runId: 'run-running-001', status: 'running' },
      { runId: 'run-done-001', status: 'done' },
    ]);
    assert.equal(result.renameStatus, 200);
    assert.equal(result.refusedStatus, 409);
    assert.equal(result.deletedStatus, 200);
    assert.equal(result.deletedFiles, 2);
    assert.equal(result.cleanupStatus, 200);
    assert.equal(result.cleanupDeleted, 0);
    assert.equal(result.remainingCount, 1);
    assert.equal(result.runningStillPresent, true);
    assert.deepEqual(result.gatewayOrder, [
      '2026-01-01T00:00:03.000Z',
      '2026-01-01T00:00:02.000Z',
      '2026-01-01T00:00:01.000Z',
    ]);
  } finally {
    await stopChild(child);
    rmrf(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// Test 4：双端路由表一致性
// ---------------------------------------------------------------------------
test('Test 4：双端路由表一致性', () => {
  const routes = [
    '/api/runs',
    '/api/run/events',
    '/api/run/kill',
    '/api/runs/cleanup',
    '/api/projects/rename',
    '/api/run/delete',
    '/api/projects/delete',
    '/api/projects/bind-conversation',
    '/api/config',
    '/api/health',
  ];
  const serverSrc = fs.readFileSync(SERVER_FILE, 'utf8');
  for (const route of routes) {
    assert.ok(serverSrc.includes(route), `server.mjs 缺少路由 ${route}`);
  }
  for (const field of ['conversationId', 'boundProject']) {
    assert.ok(serverSrc.includes(field), `server.mjs 缺少 /api/config 字段 ${field}`);
  }

  // 切片 B：core.mjs 必须动态热加载 —— 顶层禁止静态 import，改由 getCore() 按 mtime 换实例。
  assert.equal(
    /^[ \t]*import\s+[\s\S]*?from\s+['"]\.\/core\.mjs['"]/m.test(serverSrc),
    false,
    'server.mjs 不得静态 import ./core.mjs（热加载必须走 getCore 的动态 import）',
  );
  for (const needle of ['async function getCore()', 'CORE_STAT_THROTTLE_MS', "pathToFileURL(CORE_FILE).href + '?t='", 'mtimeMs']) {
    assert.ok(serverSrc.includes(needle), `server.mjs 缺少 core 热加载契约片段 ${needle}`);
  }
  // 静态资源与 API 必须统一 no-store，禁止浏览器复用旧页面。
  assert.equal(
    /['"]Cache-Control['"]\s*:\s*['"]no-cache['"]/.test(serverSrc),
    false,
    'server.mjs 不得再下发 Cache-Control: no-cache（静态资源必须 no-store）',
  );
  assert.ok(serverSrc.includes("'Cache-Control': 'no-store'"), 'server.mjs 静态资源 / API 必须下发 no-store');

  if (fs.existsSync(PLUGIN_SIDECAR)) {
    const sidecarSrc = fs.readFileSync(PLUGIN_SIDECAR, 'utf8');
    for (const route of routes) {
      assert.ok(sidecarSrc.includes(route), `sidecar.mjs 缺少路由 ${route}`);
    }
    for (const field of ['conversationId', 'boundProject']) {
      assert.ok(sidecarSrc.includes(field), `sidecar.mjs 缺少 /api/config 字段 ${field}`);
    }
    // 跨域沙盒宿主下 <script type="module"> 恒为 CORS 模式：静态资源必须自带 ACAO，
    // 否则 Chromium 直接拦截，前端只会退化成「模块未就绪」。
    assert.ok(
      sidecarSrc.includes('Access-Control-Allow-Origin'),
      'sidecar.mjs 静态资源必须下发 Access-Control-Allow-Origin（ESM 模块 CORS 拦截根因）',
    );
  }
});

// ---------------------------------------------------------------------------
// Test 5：checkSystemHealth 容错与本地假网关模拟
// ---------------------------------------------------------------------------
test('Test 5：checkSystemHealth 容错与假网关', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recorder-health-probe-'));
  // 开机自启探测必须注入 fake regExec + 临时 exe 路径，绝不读写真实注册表。
  const fakeRegExec = async () => ({ code: 1, stdout: '', stderr: 'ERROR: unable to find the specified registry key or value' });
  const healthOptions = {
    magpieExePath: path.join(tempRoot, 'magpie.exe'),
    regExec: fakeRegExec,
  };
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ data: [{ id: 'mock-flash' }] }));
  });
  const deadProbe = http.createServer();
  try {
    const port = await listenOnRandomPort(server);
    const health = await checkSystemHealth({
      ...healthOptions,
      magpieUrl: `http://127.0.0.1:${port}/v1/models`,
      timeoutMs: 2000,
    });
    assert.equal(health.magpie.reachable, true, '假网关应可达');
    assert.equal(health.magpie.modelCount, 1);
    assert.deepEqual(health.magpie.models, ['mock-flash']);
    assert.equal(health.magpie.models[0], 'mock-flash');
    assert.equal(health.magpie.error, '');
    assert.equal(typeof health.modelPolicy, 'object', '健康检查必须返回 modelPolicy');
    assert.equal(Array.isArray(health.modelPolicy.models), true);
    assert.equal(typeof health.modelPolicy.enforce, 'boolean');
    assert.deepEqual(
      { supported: health.magpieAutostart.supported, enabled: health.magpieAutostart.enabled, exeExists: health.magpieAutostart.exeExists },
      { supported: true, enabled: false, exeExists: false },
      '注入 fake regExec 后自启状态必须完全隔离',
    );
    assert.match(health.magpieAutostart.command, /tray$/, '自启命令行必须以 tray 结尾');

    const deadPort = await listenOnRandomPort(deadProbe);
    await closeServer(deadProbe);
    let unreachable;
    await assert.doesNotReject(async () => {
      unreachable = await checkSystemHealth({
        ...healthOptions,
        magpieUrl: `http://127.0.0.1:${deadPort}/v1/models`,
        timeoutMs: 500,
      });
    }, '无服务端口不得抛异常');
    assert.equal(unreachable.magpie.reachable, false);
    assert.equal(typeof unreachable.magpie.error, 'string');
    assert.equal(unreachable.ok, true);
  } finally {
    await closeServer(server);
    await closeServer(deadProbe);
    rmrf(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// Test 6：server.mjs 真实 HTTP 端到端冒烟（隔离 USERPROFILE / HOME）
// ---------------------------------------------------------------------------
function waitForServerReady(child, port, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const needle = `http://127.0.0.1:${port}`;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`服务未在 ${timeoutMs}ms 内就绪\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    const onData = (chunk) => {
      stdout += chunk;
      if (stdout.includes(needle)) {
        cleanup();
        resolve();
      }
    };
    const onErr = (chunk) => { stderr += chunk; };
    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(`服务提前退出 code=${code} signal=${signal}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    };
    function cleanup() {
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onErr);
      child.off('exit', onExit);
    }
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onErr);
    child.once('exit', onExit);
  });
}

test('Test 6：server.mjs 真实 HTTP 冒烟', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recorder-server-'));
  const runsDir = path.join(tempRoot, '.dsh-runs');
  let child = null;
  try {
    const port = await getFreePort();
    assert.ok(Number.isInteger(port) && port > 0);
    child = spawn(process.execPath, [SERVER_FILE, '--port', String(port)], {
      cwd: ROOT,
      env: isolatedEnv(tempRoot),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    await waitForServerReady(child, port);
    const base = `http://127.0.0.1:${port}`;

    const index = await httpGet(`${base}/`);
    assert.equal(index.status, 200);
    assert.match(index.contentType, /text\/html/);
    assert.ok(index.body.includes('DSH 飞行记录仪'));
    assert.ok(index.body.includes('/js/main.js'));
    assert.equal(index.headers.get('cache-control'), 'no-store', 'GET / 必须 no-store，避免浏览器缓存旧页面');

    const css = await httpGet(`${base}/css/tokens.css`);
    assert.equal(css.status, 200);
    assert.match(css.contentType, /text\/css/);
    assert.ok(css.body.includes(':root'));
    assert.equal(css.headers.get('cache-control'), 'no-store', 'GET /css/tokens.css 必须 no-store');

    const js = await httpGet(`${base}/js/main.js`);
    assert.equal(js.status, 200);
    assert.match(js.contentType, /javascript/);
    assert.ok(js.body.includes('import'));
    assert.equal(js.headers.get('cache-control'), 'no-store', 'GET /js/main.js 必须 no-store');
    // 与 sidecar.mjs 双端对齐：ESM 入口必须带 ACAO，否则跨域沙盒下被 CORS 拦截。
    assert.equal(js.headers.get('access-control-allow-origin'), '*', 'GET /js/main.js 必须下发 Access-Control-Allow-Origin: *');
    assert.equal(js.headers.get('timing-allow-origin'), '*', 'GET /js/main.js 必须下发 Timing-Allow-Origin: *');

    const config = await httpGet(`${base}/api/config`);
    assert.equal(config.status, 200);
    assert.equal(config.headers.get('cache-control'), 'no-store', 'GET /api/config 必须 no-store');

    const preload = await httpGet(`${base}/preload.js`);
    assert.equal(preload.status, 200);
    assert.equal(preload.headers.get('cache-control'), 'no-store', 'GET /preload.js 必须 no-store');
    const configJson = JSON.parse(config.body);
    assert.equal(configJson.ok, true);
    assert.equal(configJson.mode, 'standalone');
    assert.equal(configJson.projectRoot, ROOT);
    assert.equal(configJson.runsHealth.runsDir, runsDir, '/api/config 必须指向隔离运行目录');

    const health = await httpGet(`${base}/api/health`);
    assert.equal(health.status, 200);
    const healthJson = JSON.parse(health.body);
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.runs.dir, runsDir, '/api/health 必须指向隔离运行目录');

    // ---- 面板模型策略：默认放行 + add / sync / toggle_enforce 全链路 ----
    assert.equal(healthJson.modelPolicy && typeof healthJson.modelPolicy === 'object', true, '/api/health 必须返回 modelPolicy');
    assert.equal(healthJson.modelPolicy.enforce, true, '默认策略应启用 enforce');
    assert.deepEqual(healthJson.modelPolicy.models, [], '默认策略模型列表应为空');
    assert.equal(healthJson.modelPolicy.exists, false, '初始不应存在 magpie-models.json');

    const addModel = await httpPostJson(`${base}/api/health/magpie-models`, { action: 'add', model: 'panel-only-model' });
    assert.equal(addModel.status, 200, `新增模型必须返回 200，实际：${addModel.body}`);
    const addJson = JSON.parse(addModel.body);
    assert.equal(addJson.ok, true);
    assert.deepEqual(addJson.models, ['panel-only-model']);
    assert.equal(fs.existsSync(path.join(runsDir, 'magpie-models.json')), true, '策略必须持久化到隔离目录');

    const healthAfterAdd = JSON.parse((await httpGet(`${base}/api/health`)).body);
    assert.deepEqual(healthAfterAdd.modelPolicy.models, ['panel-only-model'], '/api/health 必须反映最新策略');

    const syncRes = await httpPostJson(`${base}/api/health/magpie-models`, {
      action: 'sync',
      models: ['alpha', 'beta', 'alpha'],
      enforce: false,
    });
    assert.equal(syncRes.status, 200, `sync 必须返回 200，实际：${syncRes.body}`);
    const syncJson = JSON.parse(syncRes.body);
    assert.deepEqual(syncJson.models, ['alpha', 'beta'], 'sync 必须去重');
    assert.equal(syncJson.enforce, false, 'sync 必须支持显式 enforce');

    const toggleRes = await httpPostJson(`${base}/api/health/magpie-models`, { action: 'toggle_enforce' });
    assert.equal(toggleRes.status, 200);
    assert.equal(JSON.parse(toggleRes.body).enforce, true, 'toggle_enforce 必须翻转 enforce');

    const badAction = await httpPostJson(`${base}/api/health/magpie-models`, { action: 'nope' });
    assert.equal(badAction.status, 400, '未知 action 必须返回 400');

    // ---- 网关拦截记录：删除单条 + 清空 ----
    const blockFile = path.join(runsDir, 'gateway-blocks.jsonl');
    const blockRecords = [
      { ts: '2026-03-01T00:00:01.000Z', kind: 'gateway_blocked', reason: 'first', model: 'm1', title: 't1', provider: 'magpie' },
      { ts: '2026-03-01T00:00:02.000Z', kind: 'gateway_blocked', reason: 'second', model: 'm2', title: 't2', provider: 'magpie' },
    ];
    fs.writeFileSync(blockFile, blockRecords.map((b) => JSON.stringify(b)).join('\n') + '\n', 'utf8');

    const delRes = await httpPostJson(`${base}/api/health/blocks/delete`, {
      ts: blockRecords[0].ts,
      model: blockRecords[0].model,
      title: blockRecords[0].title,
    });
    assert.equal(delRes.status, 200, `删除拦截记录必须返回 200，实际：${delRes.body}`);
    const delJson = JSON.parse(delRes.body);
    assert.equal(delJson.removed, 1);
    assert.equal(delJson.remaining, 1);
    assert.equal(fs.readFileSync(blockFile, 'utf8').includes(blockRecords[0].ts), false, '已删除记录不得残留');
    assert.equal(fs.readFileSync(blockFile, 'utf8').includes(blockRecords[1].ts), true, '未匹配记录必须保留');

    const delMissing = await httpPostJson(`${base}/api/health/blocks/delete`, { ts: 'not-exist' });
    assert.equal(delMissing.status, 404, '未命中记录必须返回 404');
    const delNoSelector = await httpPostJson(`${base}/api/health/blocks/delete`, {});
    assert.equal(delNoSelector.status, 400, '缺少定位字段必须返回 400');

    const clearRes = await httpPostJson(`${base}/api/health/blocks/clear`, {});
    assert.equal(clearRes.status, 200, `清空必须返回 200，实际：${clearRes.body}`);
    assert.equal(JSON.parse(clearRes.body).cleared, 1);
    assert.equal(fs.existsSync(blockFile), false, '清空后 gateway-blocks.jsonl 必须被移除');

    const methodGuard = await httpGet(`${base}/api/health/blocks/clear`);
    assert.equal(methodGuard.status, 405, 'GET 清空接口必须返回 405');

    // ---- 开机自启：仅验证参数校验（成功路径写真实注册表，走 core 注入 mock 测试）----
    const autostartInvalid = await httpPostJson(`${base}/api/health/magpie-autostart`, {});
    assert.equal(autostartInvalid.status, 400, '缺少 enabled 必须返回 400');

    const missing = await httpGet(`${base}/nonexistent.js`);
    assert.equal(missing.status, 404);
  } finally {
    await stopChild(child);
    rmrf(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// Test 7：会话绑定、.dsh-project 锚点与 5 级归类闭环（全隔离）
// 子部分 A：core.mjs 五级优先级 + 动态改绑/解绑（隔离子进程）
// 子部分 B：server.mjs 真实 HTTP + ANTIGRAVITY_CONVERSATION_ID 自动识别
// 子部分 C：run-dsh-watch.ps1 静态契约（UTF-8 BOM 与关键片段）
// 所有读写都落在 os.tmpdir() 下，绝不触碰用户真实 ~/.dsh-runs。
// ---------------------------------------------------------------------------
const CONV_CORE_CHILD_CODE = `
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const core = await import(pathToFileURL(process.env.DSH_CORE_FILE).href);
const RUNS_DIR = core.RUNS_DIR;
assert.equal(path.resolve(RUNS_DIR), path.resolve(process.env.DSH_EXPECTED_RUNS_DIR), 'RUNS_DIR 必须隔离到临时目录');
assert.equal(path.resolve(core.CONV_PROJECTS_FILE), path.resolve(RUNS_DIR, 'conversation-projects.json'), '绑定文件必须位于隔离运行目录');

const snapshot = () => Object.fromEntries(core.listRuns().map((r) => [r.runId, {
  project: r.project,
  rawProject: r.rawProject,
  projectName: r.projectName,
  projectKey: r.projectKey,
  conversationId: r.conversationId,
}]));

const initial = snapshot();
assert.equal(initial['run-explicit'].project, 'ExplicitProj', '① meta.project 必须最高优先');
assert.equal(initial['run-conv'].project, 'workspace', '无绑定时应回退到 .ai-memory 标记目录名');
assert.equal(initial['run-anchor'].project, 'AnchorProj', '.dsh-project 锚点必须去 BOM 且优先于 .ai-memory');
assert.equal(initial['run-anchor'].projectKey, 'anchorproj');
assert.equal(initial['run-anchor'].conversationId, '');
assert.equal(initial['run-plain'].project, 'workspace', '无标记子目录应归并到含 .ai-memory 的祖先');
assert.equal(initial['run-reserved'].project, 'workspace', '.dsh-project 仅含保留字 all 时必须被过滤并回退到 .ai-memory 标记');
assert.notEqual(initial['run-reserved'].project.toLowerCase(), 'all', '绝不允许产生名为 all 的项目');
assert.equal(initial['run-reserved'].projectKey, 'workspace', '保留字锚点不得进入 projectKey');

const bound = core.bindConversationProjectWithStatus({ conversationId: 'conv-1', project: 'ConvProj' });
assert.equal(bound.status, 200, '合法绑定应返回 200');
assert.equal(bound.body.ok, true);
assert.equal(bound.body.conversationId, 'conv-1');
assert.equal(bound.body.project, 'ConvProj');
assert.equal(bound.body.rawProject, 'ConvProj');
assert.equal(bound.body.unbound, false);

const afterBind = snapshot();
assert.equal(afterBind['run-conv'].project, 'ConvProj', '会话绑定应接管无显式项目的运行');
assert.equal(afterBind['run-explicit'].project, 'ExplicitProj', '① 显式项目不得被会话绑定覆盖');
assert.equal(core.getConversationBinding('conv-1').project, 'ConvProj');
assert.equal(core.getConversationBinding('conv-1').rawProject, 'ConvProj');

const missingConv = core.bindConversationProjectWithStatus({ conversationId: '', project: 'X' });
assert.equal(missingConv.status, 400, '空 conversationId 必须返回 400');
const allProject = core.bindConversationProjectWithStatus({ conversationId: 'conv-1', project: 'all' });
assert.equal(allProject.status, 400, 'project=all 必须返回 400');

const unbound = core.bindConversationProjectWithStatus({ conversationId: 'conv-1', unbind: true });
assert.equal(unbound.status, 200, '解绑应返回 200');
assert.equal(unbound.body.unbound, true);
assert.deepEqual(core.getConversationBinding('conv-1'), { rawProject: '', project: '' });
const afterUnbind = snapshot();
assert.equal(afterUnbind['run-conv'].project, 'workspace', '解绑后应回退到 .ai-memory 标记项目');

console.log('__RESULT__' + JSON.stringify({
  runsDir: RUNS_DIR,
  convFile: core.CONV_PROJECTS_FILE,
  initial,
  afterBind,
  afterUnbind,
  binding: core.getConversationBinding('conv-1').project,
  boundProject: bound.body.project,
  missingConvStatus: missingConv.status,
  allProjectStatus: allProject.status,
  unbindStatus: unbound.status,
}));
`;

test('Test 7：会话绑定、.dsh-project 锚点与 5 级归类闭环', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recorder-conv-'));
  const runsDir = path.join(tempRoot, '.dsh-runs');
  const workspace = path.join(tempRoot, 'workspace');
  const subAnchor = path.join(workspace, 'sub-anchor');
  const subPlain = path.join(workspace, 'sub-plain');
  const subReserved = path.join(workspace, 'sub-reserved');
  let coreChild = null;
  let serverChild = null;
  try {
    // ---- 夹具：父级 .ai-memory 标记 / 子级 .dsh-project 锚点（BOM + 空行）/ 普通子目录 ----
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(path.join(workspace, '.ai-memory'), { recursive: true });
    fs.mkdirSync(subAnchor, { recursive: true });
    fs.mkdirSync(subPlain, { recursive: true });
    fs.mkdirSync(subReserved, { recursive: true });
    fs.writeFileSync(path.join(subAnchor, '.dsh-project'), '\uFEFF\n  AnchorProj  \nignored', 'utf8');
    // 保留字锚点：all（含不同大小写）+ 未分类 + 空行，全部必须被过滤。
    fs.writeFileSync(path.join(subReserved, '.dsh-project'), 'all\n  ALL  \n未分类\n', 'utf8');

    const now = Date.now();
    const fixtures = [
      { runId: 'run-explicit', project: 'ExplicitProj', conversationId: 'conv-1', workDir: subAnchor, offset: -40000 },
      { runId: 'run-conv', project: '', conversationId: 'conv-1', workDir: workspace, offset: -30000 },
      { runId: 'run-anchor', project: '', conversationId: '', workDir: subAnchor, offset: -20000 },
      { runId: 'run-plain', project: '', conversationId: '', workDir: subPlain, offset: -10000 },
      { runId: 'run-reserved', project: '', conversationId: '', workDir: subReserved, offset: -5000 },
    ];
    for (const f of fixtures) {
      fs.writeFileSync(path.join(runsDir, `${f.runId}.meta.json`), JSON.stringify({
        runId: f.runId,
        status: 'done',
        startTime: new Date(now + f.offset).toISOString(),
        endTime: new Date(now + f.offset + 1000).toISOString(),
        durationMs: 1000,
        exitCode: 0,
        project: f.project,
        conversationId: f.conversationId,
        workDir: f.workDir,
        model: 'deepseek-v4.1-flash',
        title: f.runId,
      }, null, 2), 'utf8');
    }

    // ---- 子部分 A：core.mjs 隔离闭环（5 级优先级 + 动态改绑/解绑）----
    coreChild = spawn(process.execPath, ['--input-type=module', '-e', CONV_CORE_CHILD_CODE], {
      cwd: ROOT,
      env: {
        ...isolatedEnv(tempRoot),
        DSH_CORE_FILE: CORE_FILE,
        DSH_EXPECTED_RUNS_DIR: runsDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const coreRun = await collectChild(coreChild, 60000);
    assert.equal(coreRun.code, 0, `绑定 core 子进程失败 code=${coreRun.code} signal=${coreRun.signal}\n${coreRun.stderr}`);
    assert.equal(coreRun.stderr.includes('AssertionError'), false, `绑定 core 子进程断言失败：\n${coreRun.stderr}`);

    const marker = coreRun.stdout.split(/\r?\n/).find((line) => line.startsWith('__RESULT__'));
    assert.ok(marker, `未找到绑定子进程结果标记，stdout:\n${coreRun.stdout}\nstderr:\n${coreRun.stderr}`);
    const result = JSON.parse(marker.slice('__RESULT__'.length));
    assert.equal(path.resolve(result.runsDir), path.resolve(runsDir), 'RUNS_DIR 必须落在隔离临时目录');
    assert.equal(result.runsDir.startsWith(os.tmpdir()), true);
    assert.equal(path.resolve(result.convFile), path.resolve(runsDir, 'conversation-projects.json'));
    assert.equal(result.initial['run-explicit'].project, 'ExplicitProj');
    assert.equal(result.initial['run-conv'].project, 'workspace');
    assert.equal(result.initial['run-anchor'].project, 'AnchorProj');
    assert.equal(result.initial['run-plain'].project, 'workspace');
    assert.equal(result.initial['run-reserved'].project, 'workspace', '.dsh-project 保留字 all 必须被过滤并回退到上级 .ai-memory 标记');
    assert.notEqual(result.initial['run-reserved'].project.toLowerCase(), 'all', '不得产生名为 all 的项目');
    assert.equal(result.initial['run-reserved'].projectKey, 'workspace');
    assert.equal(result.boundProject, 'ConvProj');
    assert.equal(result.afterBind['run-conv'].project, 'ConvProj');
    assert.equal(result.afterBind['run-explicit'].project, 'ExplicitProj');
    assert.equal(result.missingConvStatus, 400);
    assert.equal(result.allProjectStatus, 400);
    assert.equal(result.unbindStatus, 200);
    assert.equal(result.binding, '');
    assert.equal(result.afterUnbind['run-conv'].project, 'workspace');

    await stopChild(coreChild);
    coreChild = null;

    // ---- 子部分 B：server.mjs 真实 HTTP + 环境变量自动识别会话 ----
    const port = await getFreePort();
    assert.ok(Number.isInteger(port) && port > 0);
    serverChild = spawn(process.execPath, [SERVER_FILE, '--port', String(port)], {
      cwd: ROOT,
      env: { ...isolatedEnv(tempRoot), ANTIGRAVITY_CONVERSATION_ID: 'conv-http-1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    await waitForServerReady(serverChild, port);
    const base = `http://127.0.0.1:${port}`;

    const config0 = await httpGet(`${base}/api/config`);
    assert.equal(config0.status, 200);
    const cfg0 = JSON.parse(config0.body);
    assert.equal(cfg0.conversationId, 'conv-http-1', '/api/config 必须透出环境变量会话 ID');
    assert.equal(cfg0.boundProject, '');
    assert.equal(cfg0.rawBoundProject, '');

    // 不传 conversationId，验证服务端从 ANTIGRAVITY_CONVERSATION_ID 自动识别。
    const bindRes = await httpPostJson(`${base}/api/projects/bind-conversation`, { project: 'HttpBoundProj' });
    assert.equal(bindRes.status, 200, `绑定必须返回 200，实际响应：${bindRes.body}`);
    const bindJson = JSON.parse(bindRes.body);
    assert.equal(bindJson.ok, true);
    assert.equal(bindJson.conversationId, 'conv-http-1');
    assert.equal(bindJson.project, 'HttpBoundProj');
    assert.equal(bindJson.rawProject, 'HttpBoundProj');
    assert.equal(bindJson.unbound, false);
    assert.equal(bindJson.bindings['conv-http-1'], 'HttpBoundProj');

    const config1 = await httpGet(`${base}/api/config`);
    assert.equal(config1.status, 200);
    const cfg1 = JSON.parse(config1.body);
    assert.equal(cfg1.boundProject, 'HttpBoundProj', '/api/config 必须反映最新绑定');
    assert.equal(cfg1.rawBoundProject, 'HttpBoundProj');
    assert.ok(cfg1.bindings && typeof cfg1.bindings === 'object', '/api/config 必须下发全量 bindings 表');
    assert.equal(cfg1.bindings['conv-http-1'], 'HttpBoundProj', 'bindings 必须包含当前会话的绑定');

    // 全局模式（宿主未注入会话）：查询参数自带 conversationId，未绑也必须原样透出。
    const q1 = await httpGet(`${base}/api/config?conversationId=conv-http-query`);
    assert.equal(q1.status, 200);
    const cfgQ1 = JSON.parse(q1.body);
    assert.equal(cfgQ1.conversationId, 'conv-http-query', '查询参数会话 ID 必须优先于环境变量并原样透出');
    assert.equal(cfgQ1.boundProject, '', '未绑定的临时会话不得被环境变量绑定污染');
    assert.equal(cfgQ1.rawBoundProject, '');
    assert.equal(Object.prototype.hasOwnProperty.call(cfgQ1.bindings || {}, 'conv-http-query'), false,
      '未绑定的会话不得出现在 bindings 中');

    // 显式绑定临时会话后，同样的 query 必须解析出对应 boundProject。
    const bindQueryRes = await httpPostJson(`${base}/api/projects/bind-conversation`, {
      conversationId: 'conv-http-query',
      project: 'HttpQueryProj',
    });
    assert.equal(bindQueryRes.status, 200, `临时会话绑定必须返回 200，实际响应：${bindQueryRes.body}`);
    const bindQueryJson = JSON.parse(bindQueryRes.body);
    assert.equal(bindQueryJson.conversationId, 'conv-http-query');
    assert.equal(bindQueryJson.project, 'HttpQueryProj');

    const q2 = await httpGet(`${base}/api/config?conversationId=conv-http-query`);
    assert.equal(q2.status, 200);
    const cfgQ2 = JSON.parse(q2.body);
    assert.equal(cfgQ2.conversationId, 'conv-http-query');
    assert.equal(cfgQ2.boundProject, 'HttpQueryProj', '绑定后 query 会话必须返回对应看板');
    assert.equal(cfgQ2.rawBoundProject, 'HttpQueryProj');
    assert.equal(cfgQ2.bindings['conv-http-query'], 'HttpQueryProj');

    // 解绑后：查询仍透出会话 ID，bindings 中对应键必须被移除。
    const unbindQueryRes = await httpPostJson(`${base}/api/projects/bind-conversation`, {
      conversationId: 'conv-http-query',
      unbind: true,
    });
    assert.equal(unbindQueryRes.status, 200, `临时会话解绑必须返回 200，实际响应：${unbindQueryRes.body}`);
    const unbindQueryJson = JSON.parse(unbindQueryRes.body);
    assert.equal(unbindQueryJson.unbound, true);
    assert.equal(Object.prototype.hasOwnProperty.call(unbindQueryJson.bindings || {}, 'conv-http-query'), false,
      '解绑响应不得残留该会话绑定');

    const q3 = await httpGet(`${base}/api/config?conversationId=conv-http-query`);
    assert.equal(q3.status, 200);
    const cfgQ3 = JSON.parse(q3.body);
    assert.equal(cfgQ3.conversationId, 'conv-http-query');
    assert.equal(cfgQ3.boundProject, '', '解绑后 query 会话 boundProject 必须清空');
    assert.equal(Object.prototype.hasOwnProperty.call(cfgQ3.bindings || {}, 'conv-http-query'), false,
      '解绑后 bindings 中该会话键必须被移除');
    assert.equal(cfgQ3.bindings['conv-http-1'], 'HttpBoundProj', '其他会话绑定不得被误删');

    const unbindRes = await httpPostJson(`${base}/api/projects/bind-conversation`, { unbind: true });
    assert.equal(unbindRes.status, 200, `解绑必须返回 200，实际响应：${unbindRes.body}`);
    const unbindJson = JSON.parse(unbindRes.body);
    assert.equal(unbindJson.ok, true);
    assert.equal(unbindJson.unbound, true);
    assert.equal(unbindJson.project, '');

    const config2 = await httpGet(`${base}/api/config`);
    assert.equal(config2.status, 200);
    const cfg2 = JSON.parse(config2.body);
    assert.equal(cfg2.boundProject, '', '解绑后 /api/config 的 boundProject 必须为空');
    assert.equal(cfg2.rawBoundProject, '');
    assert.equal(cfg2.conversationId, 'conv-http-1');

    await stopChild(serverChild);
    serverChild = null;

    // ---- 子部分 C：run-dsh-watch.ps1 静态契约 ----
    const watchScript = path.join(ROOT, 'run-dsh-watch.ps1');
    const watchBytes = fs.readFileSync(watchScript);
    assert.ok(watchBytes.length > 3, 'run-dsh-watch.ps1 不得为空');
    assert.deepEqual(
      Array.from(watchBytes.subarray(0, 3)),
      [0xEF, 0xBB, 0xBF],
      'run-dsh-watch.ps1 首 3 字节必须为 UTF-8 BOM',
    );
    const watchSrc = watchBytes.toString('utf8');
    for (const needle of ['-BindConversation', 'ANTIGRAVITY_CONVERSATION_ID', 'conversation-projects.json', '"conversationId"']) {
      assert.ok(watchSrc.includes(needle), `run-dsh-watch.ps1 缺少契约片段 ${needle}`);
    }
  } finally {
    await stopChild(coreChild);
    await stopChild(serverChild);
    rmrf(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// Test 8：Sidecar 单文件打包输出与接口 CORS 约束
// 目标：把 sidecar-bundle.mjs 的打包契约锁进 CI —— 零外部 CSS / 零 ESM 模块图、
//       唯一内联 <style>/<script>、合并保序（tokens.css 在 features.css 之前）、
//       打包 JS 语法零错误、缓存稳定；并静态审计插件侧所有 app.api 出口必须走
//       jsonOk / jsonError（裸对象出口拿不到响应头 → API 响应丢失 CORS）。
// 铁律：本测试纯内存 / 纯文件读取，零子进程、零浏览器、零网络，绝不落盘。
// ---------------------------------------------------------------------------
test('Test 8：Sidecar 单文件打包输出与接口 CORS 约束', () => {
  // ---- 1) 打包页整体形态：单文件 HTML，外部样式表与 ESM 模块图必须完全消除 ----
  const html = buildSidecarHtml(PUBLIC_DIR);
  assert.equal(typeof html, 'string', 'buildSidecarHtml 必须返回字符串');
  assert.ok(html.startsWith('<!DOCTYPE html>'), '打包页必须以 <!DOCTYPE html> 开头');
  assert.ok(html.includes('DSH 飞行记录仪'), '打包页必须保留看板标题');
  assert.equal(html.includes('<link rel="stylesheet"'), false, '打包页不得残留任何外部样式表 <link rel="stylesheet"');
  assert.equal(
    /<script\b[^>]*\btype=["']module["']/.test(html),
    false,
    '打包页不得残留 <script type="module">（ESM 模块图已被 IIFE 打包取代）',
  );

  // ---- 2) 预加载桥与原生启动兜底脚本必须原样保留 ----
  for (const needle of ['/preload.js', 'window.__dshBooted', 'bootDiag', 'unhandledrejection']) {
    assert.ok(html.includes(needle), `打包页必须保留启动兜底契约片段 ${needle}`);
  }

  // ---- 3) CSS：唯一 <style> 内联块，按页面原顺序合并（tokens.css 必须先于 features.css）----
  const styleOpen = '<style data-sidecar-bundled="css">';
  assert.equal(html.split(styleOpen).length - 1, 1, `打包页必须且只能有 1 个 ${styleOpen}`);
  const cssStart = html.indexOf(styleOpen) + styleOpen.length;
  const cssEnd = html.indexOf('</style>', cssStart);
  assert.ok(cssStart > styleOpen.length && cssEnd > cssStart, '未找到内联 CSS 的闭合 </style>');
  const cssText = html.slice(cssStart, cssEnd);
  assert.ok(cssText.includes(':root'), '内联 CSS 必须包含 tokens.css 的 :root 主题变量块');
  for (const token of ['--dsh-bg:', '--dsh-card:', '--dsh-text:']) {
    assert.ok(cssText.includes(token), `内联 CSS 缺少 tokens.css 变量 ${token}`);
  }
  const tokenIdx = cssText.indexOf('--dsh-bg:');
  // .cmp-slot-title 仅存在于 features.css（其余 5 个样式表零命中），可作合并顺序的稳定哨兵。
  const featuresIdx = cssText.indexOf('.cmp-slot-title');
  assert.ok(featuresIdx > 0, '内联 CSS 缺少 features.css 专属样式（.cmp-slot-title）');
  assert.ok(
    tokenIdx >= 0 && tokenIdx < featuresIdx,
    `CSS 合并顺序错误：tokens.css 变量（index=${tokenIdx}）必须早于 features.css 样式（index=${featuresIdx}）`,
  );

  // ---- 4) JS：唯一 <script> 内联块，提取内部代码做真实语法校验（零 SyntaxError）----
  const scriptOpen = '<script data-sidecar-bundled="js">';
  assert.equal(html.split(scriptOpen).length - 1, 1, `打包页必须且只能有 1 个 ${scriptOpen}`);
  const jsStart = html.indexOf(scriptOpen) + scriptOpen.length;
  const jsEnd = html.indexOf('</script>', jsStart);
  assert.ok(jsStart > scriptOpen.length && jsEnd > jsStart, '未找到内联 JS 的闭合 </script>');
  const bundledJs = html.slice(jsStart, jsEnd);
  assert.ok(bundledJs.length > 1000, `打包 JS 体积异常（${bundledJs.length} 字节）`);
  assert.ok(bundledJs.trimStart().startsWith('(function ()'), '打包 JS 必须是隔离作用域经典 IIFE');
  assert.ok(bundledJs.trimEnd().endsWith('})();'), '打包 JS 必须有 IIFE 自执行收尾');
  assert.doesNotThrow(
    () => new vm.Script(bundledJs, { filename: 'sidecar-bundle.js' }),
    '打包 JS 必须通过 vm.Script 语法校验（零 SyntaxError）',
  );

  // ---- 5) 模块改写：入口以 __req 键注册并被调用，顶层 import / export 声明零残留 ----
  assert.ok(bundledJs.includes('__req("js/main.js")'), '打包 JS 必须通过 __req("js/main.js") 调用入口');
  assert.ok(bundledJs.includes('__def("js/main.js"'), '打包 JS 必须通过 __def("js/main.js") 注册入口模块');
  assert.equal(/^\s*import\s/m.test(bundledJs), false, '打包 JS 不得残留顶层 import 声明');
  assert.equal(/^\s*export\s/m.test(bundledJs), false, '打包 JS 不得残留顶层 export 声明');

  // ---- 6) 缓存稳定：签名未变时重复调用必须逐字节一致 ----
  assert.equal(buildSidecarHtml(PUBLIC_DIR), html, '连续两次 buildSidecarHtml 结果必须一致（缓存稳定）');

  // ---- 7) 插件侧静态审计：所有 app.api 出口必须走 jsonOk / jsonError，禁止裸对象 ----
  if (fs.existsSync(PLUGIN_SIDECAR)) {
    const sidecarSrc = fs.readFileSync(PLUGIN_SIDECAR, 'utf8');
    for (const needle of ['buildSidecarHtml', 'serveBundledIndex', 'API_CORS_HEADERS', 'jsonOk(', 'X-Sidecar-Token']) {
      assert.ok(sidecarSrc.includes(needle), `sidecar.mjs 缺少 CORS / 打包契约片段 ${needle}`);
    }
    const apiHeadRe = /app\.api\(\s*(['"])([^'"]+)\1/g;
    const blocks = [];
    for (const m of sidecarSrc.matchAll(apiHeadRe)) {
      blocks.push({ route: m[2], start: m.index });
    }
    assert.ok(blocks.length >= 10, `sidecar.mjs 的 app.api 注册块数量异常：${blocks.length}`);
    const routesTail = sidecarSrc.indexOf('await app.run()');
    blocks.forEach((block, i) => {
      const stop = i + 1 < blocks.length
        ? blocks[i + 1].start
        : (routesTail > block.start ? routesTail : sidecarSrc.length);
      const body = sidecarSrc.slice(block.start, stop);
      assert.equal(
        /\breturn\s*\{/.test(body),
        false,
        `sidecar.mjs ${block.route} 出现裸对象 return {...}：拿不到响应头会丢失 CORS，必须改用 jsonOk/jsonError`,
      );
      assert.match(
        body,
        /json(?:Ok|Error)\(/,
        `sidecar.mjs ${block.route} 出口未走 jsonOk / jsonError 包装`,
      );
    });
  }
});

// ---------------------------------------------------------------------------
// Test 9：Token 用量聚合与速率计算（后端 + 前端纯函数）
// 目标：锁定「累加口径不变 + 速率字段派生」契约：
//       后端 scanJsonl 逐条累加 input/output/cacheRead/total 与 cacheHitRate；
//       loadRuns 用 computeUsageRates 派生 outputTokPerSec / totalTokPerSec（<500ms 给 null）；
//       前端 elapsedMsOf / calcTokenRate / liveTokenRate / fmtTokenRate 纯函数边界。
// 铁律：后端部分沿用 Test 3 的临时 USERPROFILE / HOME 子进程隔离，绝不碰真实 ~/.dsh-runs。
// ---------------------------------------------------------------------------
const RATE_CHILD_CODE = `
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const core = await import(pathToFileURL(process.env.DSH_CORE_FILE).href);
assert.equal(core.RUNS_DIR, process.env.DSH_EXPECTED_RUNS_DIR, 'RUNS_DIR 必须隔离到临时目录');

const runs = core.listRuns();
assert.equal(runs.length, 3, '应读取 3 条速率夹具');
const byId = new Map(runs.map((r) => [r.runId, r]));
const done = byId.get('run-rate-done');
const short = byId.get('run-rate-short');
const noUsage = byId.get('run-rate-nousage');
assert.ok(done && short && noUsage, '缺少速率夹具');

// —— 累加口径：3 条 step_end 的 usage 必须逐条相加（totalTokens 缺失时以 input+output+cacheRead 兜底）——
assert.equal(done.usageSummary.inputTokens, 1400, 'inputTokens 累加错误');
assert.equal(done.usageSummary.outputTokens, 505, 'outputTokens 累加错误');
assert.equal(done.usageSummary.cacheReadTokens, 2600, 'cacheReadTokens 累加错误');
assert.equal(done.usageSummary.totalTokens, 4505, 'totalTokens 累加错误（含缺失字段兜底）');
assert.equal(done.usageSummary.cacheHitRate, 65, 'cacheHitRate 必须为 2600/(1400+2600) 四舍五入整数');

// —— 速率：durationMs 10000 → sec=10，505/10=50.5、4505/10=450.5（1 位小数）——
assert.equal(done.usageSummary.outputTokPerSec, 50.5);
assert.equal(done.usageSummary.totalTokPerSec, 450.5);

// —— 防短时毛刺：durationMs 300 < 500ms → 速率一律 null，但累加值照常 ——
assert.equal(short.usageSummary.outputTokens, 500);
assert.equal(short.usageSummary.totalTokens, 1000);
assert.equal(short.usageSummary.cacheHitRate, 80);
assert.equal(short.usageSummary.outputTokPerSec, null, '短任务 outputTokPerSec 必须为 null');
assert.equal(short.usageSummary.totalTokPerSec, null, '短任务 totalTokPerSec 必须为 null');

// —— 无 usage：全 0 且速率为 null（不得出现 0 tok/s 或 Infinity）——
assert.equal(noUsage.usageSummary.outputTokens, 0);
assert.equal(noUsage.usageSummary.totalTokens, 0);
assert.equal(noUsage.usageSummary.cacheHitRate, 0);
assert.equal(noUsage.usageSummary.outputTokPerSec, null);
assert.equal(noUsage.usageSummary.totalTokPerSec, null);

console.log('__RESULT__' + JSON.stringify({
  runsDir: core.RUNS_DIR,
  done: { ...done.usageSummary, status: done.status },
  short: { ...short.usageSummary, status: short.status },
  noUsage: { ...noUsage.usageSummary, status: noUsage.status },
}));
`;

/** 在最小 DOM 桩下加载前端 utils.js（state.js 顶层会读 document/window，stub 后立即还原，绝不改文件）。 */
async function importUtilsWithDomStub() {
  const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;
  globalThis.document = { getElementById: () => null, documentElement: { setAttribute() {} } };
  globalThis.window = {};
  try {
    return await import(pathToFileURL(path.join(PUBLIC_DIR, 'js', 'core', 'utils.js')).href);
  } finally {
    if (hadDocument) globalThis.document = prevDocument; else delete globalThis.document;
    if (hadWindow) globalThis.window = prevWindow; else delete globalThis.window;
  }
}

test('Test 9：Token 用量聚合与速率计算（后端 + 前端纯函数）', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recorder-rate-'));
  const runsDir = path.join(tempRoot, '.dsh-runs');
  let child = null;
  try {
    // ---- 1) 后端：3 条隔离夹具（done 多步累加 / 极短任务 / 无 usage） ----
    fs.mkdirSync(runsDir, { recursive: true });
    const steps = [
      { input: 1000, output: 300, cacheRead: 2000, total: 3300 },
      { input: 400, output: 150, cacheRead: 600 }, // 省略 totalTokens → 走 input+output+cacheRead 兜底
      { input: 0, output: 55, cacheRead: 0, total: 55 },
    ];
    const baseTs = Date.parse('2026-01-01T00:00:00.000Z');
    const stepLines = steps.map((s, i) => {
      const usage = { inputTokens: s.input, outputTokens: s.output, cacheReadTokens: s.cacheRead };
      if (s.total !== undefined) usage.totalTokens = s.total;
      return JSON.stringify({ type: 'step_end', callId: 'c' + i, ts: new Date(baseTs + (i + 1) * 1000).toISOString(), usage });
    }).join('\n');

    fs.writeFileSync(path.join(runsDir, 'run-rate-done.meta.json'), JSON.stringify({
      runId: 'run-rate-done',
      status: 'done',
      startTime: new Date(baseTs).toISOString(),
      endTime: new Date(baseTs + 10000).toISOString(),
      durationMs: 10000,
      exitCode: 0,
      project: 'RateProj',
      workDir: path.join(tempRoot, 'workspace'),
      model: 'deepseek-v4.1-flash',
      title: 'Rate done fixture',
    }, null, 2));
    fs.writeFileSync(
      path.join(runsDir, 'run-rate-done.jsonl'),
      JSON.stringify({ type: 'turn_start', ts: new Date(baseTs).toISOString() }) + '\n' + stepLines + '\n',
    );

    fs.writeFileSync(path.join(runsDir, 'run-rate-short.meta.json'), JSON.stringify({
      runId: 'run-rate-short',
      status: 'done',
      startTime: new Date(baseTs).toISOString(),
      endTime: new Date(baseTs + 300).toISOString(),
      durationMs: 300,
      exitCode: 0,
      project: 'RateProj',
      workDir: path.join(tempRoot, 'workspace'),
      model: 'deepseek-v4.1-flash',
      title: 'Rate short fixture',
    }, null, 2));
    fs.writeFileSync(
      path.join(runsDir, 'run-rate-short.jsonl'),
      JSON.stringify({
        type: 'step_end',
        ts: new Date(baseTs + 300).toISOString(),
        usage: { inputTokens: 100, outputTokens: 500, cacheReadTokens: 400, totalTokens: 1000 },
      }) + '\n',
    );

    fs.writeFileSync(path.join(runsDir, 'run-rate-nousage.meta.json'), JSON.stringify({
      runId: 'run-rate-nousage',
      status: 'done',
      startTime: new Date(baseTs).toISOString(),
      endTime: new Date(baseTs + 10000).toISOString(),
      durationMs: 10000,
      exitCode: 0,
      project: 'RateProj',
      workDir: path.join(tempRoot, 'workspace'),
      model: 'deepseek-v4.1-flash',
      title: 'No usage fixture',
    }, null, 2));
    fs.writeFileSync(
      path.join(runsDir, 'run-rate-nousage.jsonl'),
      JSON.stringify({ type: 'turn_start', ts: new Date(baseTs).toISOString() }) + '\n' +
      JSON.stringify({ type: 'step_start', ts: new Date(baseTs + 1000).toISOString() }) + '\n',
    );

    child = spawn(process.execPath, ['--input-type=module', '-e', RATE_CHILD_CODE], {
      cwd: ROOT,
      env: {
        ...isolatedEnv(tempRoot),
        DSH_CORE_FILE: CORE_FILE,
        DSH_EXPECTED_RUNS_DIR: runsDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const run = await collectChild(child, 60000);
    assert.equal(run.code, 0, `rate 子进程失败 code=${run.code} signal=${run.signal}\n${run.stderr}`);
    assert.equal(run.stderr.includes('AssertionError'), false, `rate 子进程断言失败：\n${run.stderr}`);
    const marker = run.stdout.split(/\r?\n/).find((line) => line.startsWith('__RESULT__'));
    assert.ok(marker, `未找到子进程结果标记，stdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    const result = JSON.parse(marker.slice('__RESULT__'.length));
    assert.equal(result.runsDir, runsDir, 'RUNS_DIR 必须落在临时目录');
    assert.equal(result.runsDir.startsWith(os.tmpdir()), true);
    assert.deepEqual(
      result.done,
      {
        inputTokens: 1400,
        outputTokens: 505,
        cacheReadTokens: 2600,
        totalTokens: 4505,
        cacheHitRate: 65,
        outputTokPerSec: 50.5,
        totalTokPerSec: 450.5,
        status: 'done',
      },
    );
    assert.equal(result.short.outputTokPerSec, null);
    assert.equal(result.short.totalTokPerSec, null);
    assert.equal(result.short.outputTokens, 500);
    assert.equal(result.short.totalTokens, 1000);
    assert.equal(result.short.cacheHitRate, 80);
    assert.equal(result.noUsage.outputTokens, 0);
    assert.equal(result.noUsage.totalTokens, 0);
    assert.equal(result.noUsage.cacheHitRate, 0);
    assert.equal(result.noUsage.outputTokPerSec, null);
    assert.equal(result.noUsage.totalTokPerSec, null);

    // ---- 2) 前端：纯函数边界（最小 DOM 桩，加载后立即还原） ----
    const utils = await importUtilsWithDomStub();
    for (const name of ['elapsedMsOf', 'calcTokenRate', 'liveTokenRate', 'fmtTokenRate']) {
      assert.equal(typeof utils[name], 'function', `utils.js 必须导出 ${name}`);
    }
    const { elapsedMsOf, calcTokenRate, liveTokenRate, fmtTokenRate } = utils;

    // elapsedMsOf：null / durationMs 优先 / 0 / running / 已结束 / 缺 endTime / 非法 durationMs
    assert.equal(elapsedMsOf(null), null);
    assert.equal(elapsedMsOf({}), null);
    assert.equal(elapsedMsOf({ durationMs: 10000 }), 10000);
    assert.equal(elapsedMsOf({ durationMs: 0 }), 0);
    assert.equal(elapsedMsOf({ durationMs: 'oops', status: 'done' }), null);
    const t0 = Date.parse('2026-01-01T00:00:00.000Z');
    assert.equal(
      elapsedMsOf({ status: 'done', startTime: '2026-01-01T00:00:00.000Z', endTime: '2026-01-01T00:00:05.000Z' }),
      5000,
    );
    assert.equal(elapsedMsOf({ status: 'running', startTime: '2026-01-01T00:00:00.000Z' }, t0 + 2000), 2000);
    assert.equal(elapsedMsOf({ status: 'running', startTime: '2026-01-01T00:00:00.000Z' }, t0 - 2000), 0);
    assert.equal(elapsedMsOf({ status: 'done', startTime: '2026-01-01T00:00:00.000Z' }), null);

    // calcTokenRate：0 / 负数 / 非数字 / <500ms 全 null；正常为 tok/s
    assert.equal(calcTokenRate(0, 1000), null);
    assert.equal(calcTokenRate(-5, 1000), null);
    assert.equal(calcTokenRate('nope', 1000), null);
    assert.equal(calcTokenRate(100, NaN), null);
    assert.equal(calcTokenRate(100, 499), null);
    assert.equal(calcTokenRate(100, 500), 200);
    assert.equal(calcTokenRate(505, 10000), 50.5);
    assert.equal(calcTokenRate(4505, 10000), 450.5);

    // liveTokenRate：无 usageSummary / 即时计算 / 短任务 / 回退后端字段
    assert.deepEqual(liveTokenRate(null), { outputRate: null, totalRate: null });
    assert.deepEqual(liveTokenRate({ durationMs: 10000 }), { outputRate: null, totalRate: null });
    assert.deepEqual(liveTokenRate({ usageSummary: null }), { outputRate: null, totalRate: null });
    assert.deepEqual(
      liveTokenRate({ status: 'done', durationMs: 10000, usageSummary: { outputTokens: 505, totalTokens: 4505 } }),
      { outputRate: 50.5, totalRate: 450.5 },
    );
    assert.deepEqual(
      liveTokenRate({ status: 'done', durationMs: 300, usageSummary: { outputTokens: 500, totalTokens: 1000 } }),
      { outputRate: null, totalRate: null },
      '短任务必须被 500ms 阈值拦下',
    );
    assert.deepEqual(
      liveTokenRate({ status: 'done', usageSummary: { outputTokPerSec: 50.5, totalTokPerSec: 450.5 } }),
      { outputRate: 50.5, totalRate: 450.5 },
      '耗时不可知时必须回退后端预计算速率',
    );
    assert.deepEqual(
      liveTokenRate({ status: 'done', usageSummary: { outputTokPerSec: 0, totalTokPerSec: -1 } }),
      { outputRate: null, totalRate: null },
      '回退字段非正数时必须归 null',
    );

    // fmtTokenRate：无效 → ''；<100 一位小数；<1000 取整；>=1000 转 k
    assert.equal(fmtTokenRate(null), '');
    assert.equal(fmtTokenRate(undefined), '');
    assert.equal(fmtTokenRate(0), '');
    assert.equal(fmtTokenRate(-3), '');
    assert.equal(fmtTokenRate('abc'), '');
    assert.equal(fmtTokenRate(NaN), '');
    assert.equal(fmtTokenRate(4.2), '4.2 tok/s');
    assert.equal(fmtTokenRate(58.4), '58.4 tok/s');
    assert.equal(fmtTokenRate(99.94), '99.9 tok/s');
    assert.equal(fmtTokenRate(100), '100 tok/s');
    assert.equal(fmtTokenRate(128), '128 tok/s');
    assert.equal(fmtTokenRate(1000), '1.0k tok/s');
    assert.equal(fmtTokenRate(1540), '1.5k tok/s');

    // ---- 3) 门面契约：core/app.js 必须把 4 个纯函数挂到 app 对象上 ----
    const appSrc = fs.readFileSync(path.join(PUBLIC_DIR, 'js', 'core', 'app.js'), 'utf8');
    for (const name of ['elapsedMsOf', 'calcTokenRate', 'liveTokenRate', 'fmtTokenRate']) {
      assert.ok(new RegExp(`\\b${name}\\b`).test(appSrc), `core/app.js 门面缺少 ${name}`);
    }
  } finally {
    await stopChild(child);
    rmrf(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// Test 10：网关拦截记录删除 / 清空、面板模型策略、开机自启（全隔离 + mock 注册表）
// 目标：锁定 core.mjs 新能力：
//       ① deleteGatewayBlock / clearGatewayBlocks 只动隔离目录的 gateway-blocks.jsonl；
//       ② magpie-models.json 持久化 add / remove / sync / toggle_enforce 与非法入参；
//       ③ readMagpieAutostart / updateMagpieAutostart 走注入的 regExec（绝不碰真实注册表）；
//       ④ checkSystemHealth 额外返回 modelPolicy / magpieAutostart。
// 铁律：整个子进程 USERPROFILE / HOME 指向临时目录，注册表读写全部用 fake regExec。
// ---------------------------------------------------------------------------
const HEALTH_CORE_CHILD_CODE = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const core = await import(pathToFileURL(process.env.DSH_CORE_FILE).href);
const runsDir = core.RUNS_DIR;
assert.equal(runsDir, process.env.DSH_EXPECTED_RUNS_DIR, 'RUNS_DIR 必须隔离到临时目录');
assert.equal(path.resolve(core.MAGPIE_MODELS_FILE), path.resolve(runsDir, 'magpie-models.json'), '策略文件必须位于隔离运行目录');

// ---- ① 面板模型策略：默认值 + add / remove / sync / toggle_enforce ----
const emptyPolicy = core.readMagpieModelPolicy();
assert.equal(emptyPolicy.exists, false, '初始不应存在 magpie-models.json');
assert.equal(emptyPolicy.enforce, true, '默认 enforce 应为 true');
assert.deepEqual(emptyPolicy.models, [], '默认模型列表为空');

// ---- 边界：策略文件不存在时 remove 携带基线 models ----
// 期望：先用基线初始化，再剔除目标模型后落盘；绝不写成 { enforce: true, models: [] }
let res = core.updateMagpieModelPolicy({
  action: 'remove',
  model: 'baseline-b',
  models: ['baseline-a', 'Baseline-B', 'baseline-c', 'baseline-a', ''],
});
assert.equal(res.status, 200, '首次 remove 携带基线应返回 200');
assert.equal(res.body.removed, true, '首次 remove 必须命中基线中的目标模型');
assert.deepEqual(res.body.models, ['baseline-a', 'baseline-c'], '首次 remove 必须保留基线中除目标外的模型（清洗去重）');
assert.equal(res.body.modelPolicy.exists, true, '首次 remove 必须落盘策略文件');
const baselineOnDisk = JSON.parse(fs.readFileSync(core.MAGPIE_MODELS_FILE, 'utf8'));
assert.deepEqual(baselineOnDisk, { enforce: true, models: ['baseline-a', 'baseline-c'] }, '首次 remove 落盘必须是清理后的非空基线');

// 复位到"文件不存在"起点，后续 add 用例沿用原始前置条件
fs.rmSync(core.MAGPIE_MODELS_FILE, { force: true });
assert.equal(core.readMagpieModelPolicy().exists, false, '复位后策略文件必须不存在');

res = core.updateMagpieModelPolicy({ action: 'add', model: 'deepseek-v4.1-flash' });
assert.equal(res.status, 200, 'add 应返回 200');
assert.equal(res.body.added, true);
assert.deepEqual(res.body.models, ['deepseek-v4.1-flash']);

res = core.updateMagpieModelPolicy({ action: 'add', model: '  deepseek-v4.1-flash  ' });
assert.equal(res.status, 200);
assert.equal(res.body.added, false, '重复模型不得重复添加');
assert.equal(res.body.models.length, 1);

res = core.updateMagpieModelPolicy({ action: 'add', model: 'DeepSeek-V4.1-Pro' });
assert.equal(res.body.models.length, 2);

const onDisk = JSON.parse(fs.readFileSync(core.MAGPIE_MODELS_FILE, 'utf8'));
assert.deepEqual(onDisk, { enforce: true, models: ['deepseek-v4.1-flash', 'DeepSeek-V4.1-Pro'] }, '落盘必须严格为 { enforce, models }');

res = core.updateMagpieModelPolicy({ action: 'remove', model: 'deepseek-v4.1-flash' });
assert.equal(res.status, 200);
assert.equal(res.body.removed, true);
assert.deepEqual(res.body.models, ['DeepSeek-V4.1-Pro']);

res = core.updateMagpieModelPolicy({ action: 'sync', models: ['alpha', 'beta', 'alpha', '', '  beta  '], enforce: false });
assert.equal(res.status, 200);
assert.deepEqual(res.body.models, ['alpha', 'beta'], 'sync 必须清洗并去重');
assert.equal(res.body.enforce, false, 'sync 必须支持显式 enforce');

res = core.updateMagpieModelPolicy({ action: 'toggle_enforce' });
assert.equal(res.status, 200);
assert.equal(res.body.enforce, true, 'toggle_enforce 必须翻转');
res = core.updateMagpieModelPolicy({ action: 'toggle_enforce', enforce: false });
assert.equal(res.body.enforce, false, '显式 enforce 优先于翻转');

assert.equal(core.updateMagpieModelPolicy({ action: 'add' }).status, 400, 'add 缺少 model 必须 400');
assert.equal(core.updateMagpieModelPolicy({ action: 'remove', model: '   ' }).status, 400, 'remove 空 model 必须 400');
assert.equal(core.updateMagpieModelPolicy({ action: 'sync' }).status, 400, 'sync 缺少 models 数组必须 400');
assert.equal(core.updateMagpieModelPolicy({ action: 'nope' }).status, 400, '未知 action 必须 400');
assert.equal(core.updateMagpieModelPolicy({ action: 'add', model: 'x', enforce: 'maybe' }).status, 400, '非法 enforce 必须 400');

const policy = core.readMagpieModelPolicy();
assert.equal(policy.exists, true);
assert.equal(policy.enforce, false);
assert.deepEqual(policy.models, ['alpha', 'beta']);

// ---- ② 网关拦截记录：按 ts/model/title AND 匹配删除单条，再清空 ----
const blockFile = path.join(runsDir, 'gateway-blocks.jsonl');
const blocks = [
  { ts: '2026-02-01T00:00:01.000Z', kind: 'gateway_blocked', reason: 'first', model: 'm1', title: 't1', provider: 'magpie' },
  { ts: '2026-02-01T00:00:02.000Z', kind: 'gateway_blocked', reason: 'second', model: 'm2', title: 't2', provider: 'magpie' },
  { ts: '2026-02-01T00:00:03.000Z', kind: 'gateway_blocked', reason: 'third', model: 'm3', title: 't3', provider: 'magpie' },
  { ts: '2026-02-01T00:00:04.000Z', kind: 'gateway_blocked', reason: 'fourth', model: 'm4', title: 't4', provider: 'magpie' },
];
fs.writeFileSync(blockFile, blocks.map((b) => JSON.stringify(b)).join('\\n') + '\\n', 'utf8');
assert.equal(core.readRecentGatewayBlocks(10).length, 4);

let del = core.deleteGatewayBlock({ ts: blocks[1].ts, model: blocks[1].model, title: blocks[1].title });
assert.equal(del.status, 200, '精确匹配删除应返回 200');
assert.equal(del.body.removed, 1);
assert.equal(del.body.remaining, 3);
assert.deepEqual(core.readRecentGatewayBlocks(10).map((b) => b.ts), [blocks[3].ts, blocks[2].ts, blocks[0].ts], '删除后剩余记录顺序必须稳定');

del = core.deleteGatewayBlock({ ts: blocks[2].ts, model: 'wrong-model' });
assert.equal(del.status, 404, 'AND 匹配任一字段不符必须 404');
assert.equal(core.readRecentGatewayBlocks(10).length, 3, '未命中不得改写文件');

del = core.deleteGatewayBlock({});
assert.equal(del.status, 400, '无定位字段必须 400');

del = core.deleteGatewayBlock({ model: 'm4' });
assert.equal(del.status, 200, '支持仅按 model 匹配');
assert.equal(core.readRecentGatewayBlocks(10).length, 2);

const cleared = core.clearGatewayBlocks();
assert.equal(cleared.status, 200);
assert.equal(cleared.body.cleared, 2);
assert.equal(cleared.body.existed, true);
assert.equal(fs.existsSync(blockFile), false, '清空后文件必须移除');
assert.equal(core.clearGatewayBlocks().body.cleared, 0, '重复清空必须幂等');
assert.equal(core.deleteGatewayBlock({ ts: 'missing' }).status, 404, '文件缺失时删除必须 404');

// ---- ③ 开机自启：fake regExec 模拟 HKCU Run 值，不触碰真实注册表 ----
const exePath = path.join(process.env.DSH_TEMP_ROOT, 'magpie.exe');
fs.writeFileSync(exePath, 'MZ');
let regValue = null;
const regCalls = [];
const regExec = async (args) => {
  regCalls.push(args.slice());
  if (args[0] === 'query') {
    if (regValue === null) return { code: 1, stdout: '', stderr: 'ERROR: unable to find the specified registry key or value' };
    return { code: 0, stdout: 'HKEY_CURRENT_USER\\\\Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Run\\r\\n    MagpieGateway    REG_SZ    ' + regValue + '\\r\\n', stderr: '' };
  }
  if (args[0] === 'add') {
    regValue = args[args.indexOf('/d') + 1];
    return { code: 0, stdout: '', stderr: '' };
  }
  if (args[0] === 'delete') {
    regValue = null;
    return { code: 0, stdout: '', stderr: '' };
  }
  return { code: 1, stdout: '', stderr: 'unsupported' };
};

let autostart = await core.readMagpieAutostart({ magpieExePath: exePath, regExec });
assert.equal(autostart.supported, true);
assert.equal(autostart.enabled, false, '注册表无值时应为未启用');
assert.equal(autostart.exeExists, true);
assert.equal(autostart.command, '"' + exePath + '" tray', '命令行必须为 "<exe>" tray');

let upd = await core.updateMagpieAutostart({ enabled: true }, { magpieExePath: exePath, regExec });
assert.equal(upd.status, 200, '启用自启应返回 200');
assert.equal(upd.body.enabled, true);
const addCall = regCalls.find((a) => a[0] === 'add');
assert.ok(addCall, '启用必须调用 reg add');
assert.equal(addCall[1], 'HKCU\\\\Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Run');
assert.equal(addCall[2], '/v');
assert.equal(addCall[3], 'MagpieGateway');
assert.equal(addCall[addCall.indexOf('/t') + 1], 'REG_SZ');
assert.equal(addCall[addCall.indexOf('/d') + 1], '"' + exePath + '" tray');
assert.equal(addCall[addCall.length - 1], '/f');

autostart = await core.readMagpieAutostart({ magpieExePath: exePath, regExec });
assert.equal(autostart.enabled, true, '写入后状态必须变为已启用');

upd = await core.updateMagpieAutostart({ enabled: false }, { magpieExePath: exePath, regExec });
assert.equal(upd.status, 200);
assert.equal(upd.body.enabled, false);
const delCall = regCalls.find((a) => a[0] === 'delete');
assert.ok(delCall, '禁用必须调用 reg delete');
assert.equal(delCall[3], 'MagpieGateway');

upd = await core.updateMagpieAutostart({ enabled: true }, { magpieExePath: path.join(process.env.DSH_TEMP_ROOT, 'missing.exe'), regExec });
assert.equal(upd.status, 400, '可执行文件不存在时启用必须 400');
assert.equal(await core.updateMagpieAutostart({}, { magpieExePath: exePath, regExec }).then((r) => r.status), 400, '缺少 enabled 必须 400');

// ---- ④ checkSystemHealth：额外返回 modelPolicy / magpieAutostart ----
const health = await core.checkSystemHealth({
  magpieUrl: 'http://127.0.0.1:1/v1/models',
  timeoutMs: 300,
  magpieExePath: exePath,
  regExec,
});
assert.equal(health.ok, true);
assert.equal(health.modelPolicy.enforce, false);
assert.deepEqual(health.modelPolicy.models, ['alpha', 'beta']);
assert.equal(health.magpieAutostart.supported, true);
assert.equal(health.magpieAutostart.enabled, false);
assert.equal(health.magpieAutostart.exeExists, true);
assert.equal(health.magpieAutostart.command, '"' + exePath + '" tray');
assert.equal(typeof health.gatewayBlocks.total, 'number');

console.log('__RESULT__' + JSON.stringify({
  runsDir,
  policyFile: core.MAGPIE_MODELS_FILE,
  policy,
  blockRemaining: core.readRecentGatewayBlocks(10).length,
  autostart: health.magpieAutostart,
}));
`;

test('Test 10：网关拦截删除清空、模型策略与开机自启（mock 注册表）', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recorder-health-'));
  const runsDir = path.join(tempRoot, '.dsh-runs');
  let child = null;
  try {
    fs.mkdirSync(runsDir, { recursive: true });
    child = spawn(process.execPath, ['--input-type=module', '-e', HEALTH_CORE_CHILD_CODE], {
      cwd: ROOT,
      env: {
        ...isolatedEnv(tempRoot),
        DSH_CORE_FILE: CORE_FILE,
        DSH_EXPECTED_RUNS_DIR: runsDir,
        DSH_TEMP_ROOT: tempRoot,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const run = await collectChild(child, 60000);
    assert.equal(run.code, 0, `health core 子进程失败 code=${run.code} signal=${run.signal}\n${run.stderr}`);
    assert.equal(run.stderr.includes('AssertionError'), false, `health core 子进程断言失败：\n${run.stderr}`);

    const marker = run.stdout.split(/\r?\n/).find((line) => line.startsWith('__RESULT__'));
    assert.ok(marker, `未找到子进程结果标记，stdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    const result = JSON.parse(marker.slice('__RESULT__'.length));
    assert.equal(path.resolve(result.runsDir), path.resolve(runsDir), 'RUNS_DIR 必须落在隔离临时目录');
    assert.equal(result.runsDir.startsWith(os.tmpdir()), true);
    assert.equal(path.resolve(result.policyFile), path.resolve(runsDir, 'magpie-models.json'));
    assert.equal(result.policy.exists, true);
    assert.equal(result.policy.enforce, false);
    assert.deepEqual(result.policy.models, ['alpha', 'beta']);
    assert.equal(result.blockRemaining, 0);
    assert.equal(result.autostart.supported, true);
    assert.equal(result.autostart.enabled, false);
  } finally {
    await stopChild(child);
    rmrf(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// Test 11：项目名称规范化自动合并 + 主目录假项目过滤 + 双端静态契约
// 子部分 A：core.mjs 隔离夹具（同一规范键合并、计数/大小写主名、home skip）
// 子部分 B：server.mjs 路由 + run-dsh-watch.ps1 面板闸门静态契约（含 BOM）
// 铁律：所有运行目录 / workDir 均落在 os.tmpdir() 下，绝不触碰真实 ~/.dsh-runs。
// ---------------------------------------------------------------------------
const MERGE_CORE_CHILD_CODE = `
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const core = await import(pathToFileURL(process.env.DSH_CORE_FILE).href);
assert.equal(core.RUNS_DIR, process.env.DSH_EXPECTED_RUNS_DIR, 'RUNS_DIR 必须隔离到临时目录');
assert.equal(core.normalizeProjectNameKey('feiyuapi-widget'), 'feiyuapiwidget');
assert.equal(core.normalizeProjectNameKey('FeiYuApiWidget'), 'feiyuapiwidget');
assert.equal(core.normalizeProjectNameKey('feiyu_ api - widget'), 'feiyuapiwidget');
// 迭代 / 版本后缀剥离：Eta 与 Eta二改 必须同键（前后端 normalizeProjectNameKey 逐字一致）。
assert.equal(core.normalizeProjectNameKey('Eta'), 'eta');
assert.equal(core.normalizeProjectNameKey('Eta二改'), 'eta', '「二改」后缀必须剥离');
assert.equal(core.normalizeProjectNameKey('Eta 三改'), 'eta', '空格 + 中文数字后缀必须剥离');
assert.equal(core.normalizeProjectNameKey('Eta-改版 v2'), 'eta', '叠加后缀必须循环剥离');
assert.equal(core.normalizeProjectNameKey('ToolKit-copy'), 'toolkit');
assert.equal(core.normalizeProjectNameKey('toolkit_备份'), 'toolkit');
assert.equal(core.normalizeProjectNameKey('v2'), 'v2', '剥离后剩余长度 < 2 时必须原样保留');
assert.equal(core.normalizeProjectNameKey('二改'), '二改', '纯后缀短名不得被剥空');
assert.equal(core.normalizeProjectNameKey('bk'), 'bk', '非后缀短名不受影响');

const runs = core.listRuns();
const byId = new Map(runs.map((r) => [r.runId, r]));
const projectOf = (id) => byId.get(id).projectName;
const keyOf = (id) => byId.get(id).projectKey;

assert.equal(projectOf('run-widget-1'), 'feiyuapi-widget', '同规范键必须合并到计数最多的写法');
assert.equal(projectOf('run-widget-2'), 'feiyuapi-widget');
assert.equal(projectOf('run-widget-3'), 'feiyuapi-widget', '不同写法必须归并到主项目名');
assert.equal(keyOf('run-widget-3'), 'feiyuapiwidget');

assert.equal(projectOf('run-tool-1'), 'ToolKit', '计数相同优先含大写的更规范写法');
assert.equal(projectOf('run-tool-2'), 'ToolKit');
assert.equal(keyOf('run-tool-1'), 'toolkit');

assert.equal(projectOf('run-data-1'), 'DataApi', '下划线写法与驼峰写法必须同键合并');
assert.equal(projectOf('run-data-2'), 'DataApi');

assert.equal(projectOf('run-home'), '未分类', '用户主目录不得成为项目根');
assert.equal(keyOf('run-home'), 'uncategorized');
assert.notEqual(projectOf('run-home'), process.env.DSH_HOME_BASENAME, '绝不允许产生 <用户名> 假项目');
assert.equal(projectOf('run-sub'), 'sub-no-marker', '无标记子目录仍按末段命名');

// ---- 迭代名合并：Eta（2 条）与 Eta二改 归一化同键 → 主名称 Eta ----
assert.equal(projectOf('run-eta-1'), 'Eta');
assert.equal(projectOf('run-eta-2'), 'Eta', 'Eta 项目内子目录也必须归入 Eta');
assert.equal(projectOf('run-eta-3'), 'Eta', 'Eta二改 必须自动合并到主名称 Eta');
assert.equal(keyOf('run-eta-1'), 'eta');
assert.equal(keyOf('run-eta-3'), 'eta', 'Eta二改 的规范键必须是 eta');

// ---- 子仓库防误吸：workDir 自身有 .git 时不再被父目录最短祖先吸走 ----
assert.equal(projectOf('run-parent-1'), 'parentProj');
assert.equal(projectOf('run-subrepo'), 'dsh-flight-recorder', '子 .git 仓库不得被父目录吸走');
assert.equal(keyOf('run-subrepo'), 'dshflightrecorder');
assert.equal(projectOf('run-subrepo-deep'), 'dsh-flight-recorder', '子仓库内子目录归入最近的仓库根');
// 同 workDir 已有显式项目名：该目录的无标记记录保留自身派生命名，不被父目录最短祖先吸走。
assert.equal(projectOf('run-markerless-1'), 'markerless-root');
assert.equal(projectOf('run-owner-explicit'), 'OwnerProj');
assert.equal(projectOf('run-owner-plain'), 'owner-dir', '同 workDir 已有显式项目名时不得被父目录吸走');

assert.equal(runs.some((r) => r.projectName === process.env.DSH_HOME_BASENAME), false, '列表中不得出现主目录名项目');

const info = core.resolveProjectInfo({ workDir: process.env.DSH_WIDGET_DIR });
assert.equal(info.projectName, 'feiyuapi-widget', 'resolveProjectInfo 必须与标记目录名一致');

console.log('__RESULT__' + JSON.stringify({
  runsDir: core.RUNS_DIR,
  projects: runs.map((r) => ({ id: r.runId, project: r.projectName, key: r.projectKey })),
  info,
}));
`;

test('Test 11：项目名称自动合并与主目录过滤 + 路由/脚本契约', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recorder-merge-'));
  const runsDir = path.join(tempRoot, '.dsh-runs');
  const widgetDir = path.join(tempRoot, 'feiyuapi-widget');
  const widgetAltDir = path.join(tempRoot, 'FeiYuApiWidget');
  const toolDir = path.join(tempRoot, 'tool-kit');
  const toolAltDir = path.join(tempRoot, 'ToolKit');
  const dataDir = path.join(tempRoot, 'data_api');
  const dataAltDir = path.join(tempRoot, 'DataApi');
  const subDir = path.join(tempRoot, 'sub-no-marker');
  // 迭代名合并夹具：Eta（含子目录）与 Eta二改 同键 → 主名称 Eta。
  const etaDir = path.join(tempRoot, 'Eta');
  const etaAltDir = path.join(tempRoot, 'Eta二改');
  // 子仓库防误吸夹具：父目录 parentProj 之下再放一个自带 .git 的 dsh-flight-recorder。
  const parentDir = path.join(tempRoot, 'parentProj');
  const subRepoDir = path.join(parentDir, 'tools', 'dsh-flight-recorder');
  // 同 workDir 显式项目名夹具：整棵树无任何项目标记，才能观察到「父目录最短祖先吞并」。
  const markerlessRoot = path.join(tempRoot, 'markerless-root');
  const ownerDir = path.join(markerlessRoot, 'owner-dir');
  let child = null;
  try {
    // 主目录本身也放 .git：必须被跳过，不能把 tempRoot 当成项目根。
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(path.join(tempRoot, '.git'), { recursive: true });
    for (const dir of [widgetDir, widgetAltDir, toolDir, toolAltDir, dataDir, dataAltDir, etaDir, etaAltDir, parentDir, subRepoDir]) {
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    }
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(ownerDir, { recursive: true });
    const now = Date.now();
    const fixtures = [
      { id: 'run-widget-1', dir: widgetDir, offset: -13000 },
      { id: 'run-widget-2', dir: path.join(widgetDir, 'packages', 'core'), offset: -12000 },
      { id: 'run-widget-3', dir: widgetAltDir, offset: -11000 },
      { id: 'run-tool-1', dir: toolDir, offset: -10000 },
      { id: 'run-tool-2', dir: toolAltDir, offset: -9000 },
      { id: 'run-data-1', dir: dataDir, offset: -8000 },
      { id: 'run-data-2', dir: dataAltDir, offset: -7000 },
      { id: 'run-home', dir: tempRoot, offset: -6000 },
      { id: 'run-sub', dir: subDir, offset: -5000 },
      // Eta 2 条 vs Eta二改 1 条：主名称应取计数最多的 Eta。
      { id: 'run-eta-1', dir: etaDir, offset: -4000 },
      { id: 'run-eta-2', dir: path.join(etaDir, 'src'), offset: -3500 },
      { id: 'run-eta-3', dir: etaAltDir, offset: -3000 },
      // 子 .git 仓库 + 仓库内子目录 + 同 workDir 的显式项目名。
      { id: 'run-parent-1', dir: parentDir, offset: -2500 },
      { id: 'run-subrepo', dir: subRepoDir, offset: -2000 },
      { id: 'run-subrepo-deep', dir: path.join(subRepoDir, 'src'), offset: -1500 },
      { id: 'run-markerless-1', dir: markerlessRoot, offset: -1300 },
      { id: 'run-owner-explicit', dir: ownerDir, offset: -1200, project: 'OwnerProj' },
      { id: 'run-owner-plain', dir: ownerDir, offset: -1000 },
    ];
    // 项目内子目录 workDir 先建出来。
    fs.mkdirSync(path.join(widgetDir, 'packages', 'core'), { recursive: true });
    fs.mkdirSync(path.join(etaDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(subRepoDir, 'src'), { recursive: true });
    for (const f of fixtures) {
      fs.writeFileSync(path.join(runsDir, `${f.id}.meta.json`), JSON.stringify({
        runId: f.id,
        status: 'done',
        startTime: new Date(now + f.offset).toISOString(),
        endTime: new Date(now + f.offset + 1000).toISOString(),
        durationMs: 1000,
        exitCode: 0,
        project: f.project || '',
        conversationId: '',
        workDir: f.dir,
        model: 'deepseek-v4.1-flash',
        title: f.id,
      }, null, 2));
    }

    child = spawn(process.execPath, ['--input-type=module', '-e', MERGE_CORE_CHILD_CODE], {
      cwd: ROOT,
      env: {
        ...isolatedEnv(tempRoot),
        DSH_CORE_FILE: CORE_FILE,
        DSH_EXPECTED_RUNS_DIR: runsDir,
        DSH_HOME_BASENAME: path.basename(tempRoot),
        DSH_WIDGET_DIR: widgetDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const run = await collectChild(child, 60000);
    assert.equal(run.code, 0, `merge core 子进程失败 code=${run.code} signal=${run.signal}\n${run.stderr}`);
    assert.equal(run.stderr.includes('AssertionError'), false, `merge core 子进程断言失败：\n${run.stderr}`);
    const marker = run.stdout.split(/\r?\n/).find((line) => line.startsWith('__RESULT__'));
    assert.ok(marker, `未找到合并子进程结果标记，stdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    const result = JSON.parse(marker.slice('__RESULT__'.length));
    const projectMap = Object.fromEntries(result.projects.map((p) => [p.id, p.project]));
    assert.equal(projectMap['run-widget-1'], 'feiyuapi-widget');
    assert.equal(projectMap['run-widget-2'], 'feiyuapi-widget');
    assert.equal(projectMap['run-widget-3'], 'feiyuapi-widget');
    assert.equal(projectMap['run-tool-1'], 'ToolKit');
    assert.equal(projectMap['run-data-2'], 'DataApi');
    assert.equal(projectMap['run-home'], '未分类');
    assert.equal(projectMap['run-sub'], 'sub-no-marker');
    // 同源迭代名称合并：Eta / Eta二改 → Eta（主名称取计数最多者）。
    assert.equal(projectMap['run-eta-1'], 'Eta');
    assert.equal(projectMap['run-eta-3'], 'Eta');
    // 子仓库防误吸：子 .git 仓库及其子目录都不得回归父目录 parentProj。
    assert.equal(projectMap['run-parent-1'], 'parentProj');
    assert.equal(projectMap['run-subrepo'], 'dsh-flight-recorder');
    assert.equal(projectMap['run-subrepo-deep'], 'dsh-flight-recorder');
    assert.equal(projectMap['run-markerless-1'], 'markerless-root');
    assert.equal(projectMap['run-owner-explicit'], 'OwnerProj');
    assert.equal(projectMap['run-owner-plain'], 'owner-dir');
    assert.equal(result.info.projectName, 'feiyuapi-widget');

    await stopChild(child);
    child = null;

    // ---- 子部分 B：server.mjs 新的健康写接口必须存在 ----
    const serverSrc = fs.readFileSync(SERVER_FILE, 'utf8');
    for (const route of [
      '/api/health/blocks/delete',
      '/api/health/blocks/clear',
      '/api/health/magpie-models',
      '/api/health/magpie-autostart',
    ]) {
      assert.ok(serverSrc.includes(route), `server.mjs 缺少路由 ${route}`);
    }
    for (const name of ['deleteGatewayBlock', 'clearGatewayBlocks', 'updateMagpieModelPolicy', 'updateMagpieAutostart']) {
      assert.ok(serverSrc.includes(name), `server.mjs 缺少 core 能力 ${name}`);
    }

    // ---- 子部分 B2：前后端 normalizeProjectNameKey / 后缀白名单必须逐字一致 ----
    const projSrc = fs.readFileSync(path.join(PUBLIC_DIR, 'js', 'data', 'projects.js'), 'utf8');
    const grabFn = (src, file) => {
      const m = src.match(/export function normalizeProjectNameKey\(name\) \{[\s\S]*?\n\}/);
      assert.ok(m, `${file} 缺少 normalizeProjectNameKey 导出函数`);
      return m[0].replace(/^export /, '');
    };
    assert.equal(
      grabFn(projSrc, 'public/js/data/projects.js'),
      grabFn(fs.readFileSync(CORE_FILE, 'utf8'), 'core.mjs'),
      '前后端 normalizeProjectNameKey 实现必须逐字一致（含迭代后缀剥离）',
    );
    const grabSuffix = (src, file) => {
      const m = src.match(/const PROJECT_NAME_SUFFIX_RE = (\/.*\/);/);
      assert.ok(m, `${file} 缺少 PROJECT_NAME_SUFFIX_RE`);
      return m[1];
    };
    assert.equal(
      grabSuffix(projSrc, 'public/js/data/projects.js'),
      grabSuffix(fs.readFileSync(CORE_FILE, 'utf8'), 'core.mjs'),
      '前后端迭代 / 版本后缀白名单必须逐字一致',
    );

    // ---- 子部分 C：run-dsh-watch.ps1 面板模型闸门契约（BOM 必须保留）----
    const watchBytes = fs.readFileSync(path.join(ROOT, 'run-dsh-watch.ps1'));
    assert.deepEqual(Array.from(watchBytes.subarray(0, 3)), [0xEF, 0xBB, 0xBF], 'run-dsh-watch.ps1 必须保持 UTF-8 BOM');
    const watchSrc = watchBytes.toString('utf8');
    for (const needle of ['magpie-models.json', 'model_not_in_panel', '$effectiveModel', '$panelModels', '$panelEnforce']) {
      assert.ok(watchSrc.includes(needle), `run-dsh-watch.ps1 缺少面板策略片段 ${needle}`);
    }
    // 面板策略必须位于网关在线闸门之后、旧 model_not_listed 之前。
    const onlineIdx = watchSrc.indexOf('$gwData');
    const panelIdx = watchSrc.indexOf('magpie-models.json');
    const legacyIdx = watchSrc.indexOf('model_not_listed');
    assert.ok(panelIdx > onlineIdx && legacyIdx > panelIdx, '面板策略校验必须晚于网关探测且先于旧网关模型校验');
  } finally {
    await stopChild(child);
    rmrf(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// Test 12：core.mjs 动态热加载（无需重启进程）
// 目标：进程存活期间改写 core.mjs，mtime 变化后新导出必须自动生效。
// 铁律：把 server.mjs 复制到临时目录、用桩 core.mjs 顶替真实实现；
//       仓库里的 core.mjs / server.mjs 只读不写，绝不污染真实代码。
// ---------------------------------------------------------------------------
/** 桩 core：只导出 server.mjs 启动与 /api/runs 路径所需的最小接口，version 用于区分实例。 */
function coreStubSource(version) {
  return [
    "export const RUNS_DIR = 'stub-runs';",
    'export function writeRuntimePointer() {}',
    `export function listRuns() { return [{ runId: 'stub-${version}', status: 'done' }]; }`,
    `export function dirSignature() { return 'sig-${version}'; }`,
    '',
  ].join('\n');
}

test('Test 12：core.mjs 动态热加载（无需重启进程）', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recorder-hot-'));
  const appDir = path.join(tempRoot, 'app');
  let child = null;
  try {
    fs.mkdirSync(path.join(appDir, 'public'), { recursive: true });
    fs.copyFileSync(SERVER_FILE, path.join(appDir, 'server.mjs'));
    fs.writeFileSync(path.join(appDir, 'core.mjs'), coreStubSource('v1'), 'utf8');
    fs.writeFileSync(path.join(appDir, 'public', 'index.html'), '<!DOCTYPE html><title>DSH 飞行记录仪</title>', 'utf8');

    const port = await getFreePort();
    child = spawn(process.execPath, [path.join(appDir, 'server.mjs'), '--port', String(port)], {
      cwd: appDir,
      env: isolatedEnv(tempRoot),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    await waitForServerReady(child, port);
    const base = `http://127.0.0.1:${port}`;
    const pidBefore = child.pid;

    const v1 = JSON.parse((await httpGet(`${base}/api/runs`)).body);
    assert.deepEqual(v1.runs, [{ runId: 'stub-v1', status: 'done' }], '初始应加载桩 core v1');
    assert.equal(v1.signature, 'sig-v1');

    // 跨过 500ms stat 节流窗口后改写 core.mjs：mtime 变化必须触发热加载。
    await delay(600);
    fs.writeFileSync(path.join(appDir, 'core.mjs'), coreStubSource('v2'), 'utf8');

    let latest = null;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      latest = JSON.parse((await httpGet(`${base}/api/runs`)).body);
      if (latest.signature === 'sig-v2') break;
      await delay(150);
    }
    assert.equal(latest.signature, 'sig-v2', '修改 core.mjs 后必须热加载新实例（无需重启进程）');
    assert.deepEqual(latest.runs, [{ runId: 'stub-v2', status: 'done' }], '新实例的导出必须立即生效');
    assert.equal(child.pid, pidBefore, '热加载不得更换进程');
    assert.equal(child.exitCode, null, '热加载期间进程必须保持存活');
  } finally {
    await stopChild(child);
    rmrf(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// Test 13：maxTokens 收尾判定 + escalated / taskKey 元数据透传
// 目标：锁定三条契约：
//       ① type === 'final' 且 reason.kind === 'max-tokens' 时，即使 status=done / exitCode=0 也必须 maxTokens=true
//          （截断是靠 final 事件收尾的，退出码本身毫无异常，只看退出码必然漏判）；
//       ② completed 收尾 / 无 final 事件一律不得标记；
//       ③ loadRuns 的 ...meta 透传必须原样带出 escalated / taskKey，旧 meta 也不得凭空生成这两个字段。
// 铁律：沿用临时 USERPROFILE / HOME 子进程隔离，绝不读写用户真实 ~/.dsh-runs。
// ---------------------------------------------------------------------------
const MAXTOK_CHILD_CODE = `
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const core = await import(pathToFileURL(process.env.DSH_CORE_FILE).href);
assert.equal(core.RUNS_DIR, process.env.DSH_EXPECTED_RUNS_DIR, 'RUNS_DIR 必须隔离到临时目录');

const runs = core.listRuns();
assert.equal(runs.length, 4, '应读取 4 条夹具');
const byId = new Map(runs.map((r) => [r.runId, r]));

// —— 1) final 命中 max-tokens：退出码 0 / status=done 也必须标记 ——
const hit = byId.get('run-maxtok-hit');
assert.ok(hit, '缺少 max-tokens 夹具');
assert.equal(hit.status, 'done', 'max-tokens 截断任务的 status 仍是 done');
assert.equal(hit.exitCode, 0, 'max-tokens 截断任务的退出码仍是 0');
assert.equal(hit.maxTokens, true, 'final.reason.kind=max-tokens 必须标记 maxTokens=true');
assert.equal(hit.errorReason, '', 'done 状态不得凭空产生 errorReason');

// —— 2) 正常 completed 收尾 / 无 final：一律不得标记 ——
const completed = byId.get('run-maxtok-completed');
assert.equal(completed.maxTokens, false, 'completed 收尾不得标记 maxTokens');
const noFinal = byId.get('run-maxtok-nofinal');
assert.equal(noFinal.maxTokens, false, '无 final 事件不得标记 maxTokens');

// —— 3) ...meta 透传：escalated / taskKey 必须原样出现在 run 摘要对象中 ——
const escalated = byId.get('run-escalated');
assert.equal(escalated.escalated, true, 'meta.escalated 必须透传到 run 摘要');
assert.equal(escalated.taskKey, 'demo-key', 'meta.taskKey 必须透传到 run 摘要');

// —— 4) 旧 meta 未写这两个字段时，摘要对象里也不得凭空出现 ——
assert.equal('escalated' in completed, false, '旧 meta 不得凭空生成 escalated');
assert.equal('taskKey' in completed, false, '旧 meta 不得凭空生成 taskKey');

console.log('__RESULT__' + JSON.stringify({
  runsDir: core.RUNS_DIR,
  flags: runs.map((r) => [r.runId, r.maxTokens]),
  escalatedKeys: runs.filter((r) => 'escalated' in r).map((r) => r.runId),
}));
`;

test('Test 13：maxTokens 截断标记与 escalated/taskKey 透传', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recorder-maxtok-'));
  const runsDir = path.join(tempRoot, '.dsh-runs');
  const workDir = path.join(tempRoot, 'workspace');
  let child = null;
  try {
    fs.mkdirSync(runsDir, { recursive: true });
    const baseTs = Date.parse('2026-02-01T00:00:00.000Z');
    const iso = (offset) => new Date(baseTs + offset).toISOString();
    const writeRun = (id, metaExtra, events) => {
      fs.writeFileSync(path.join(runsDir, `${id}.meta.json`), JSON.stringify({
        runId: id,
        status: 'done',
        startTime: iso(0),
        endTime: iso(2000),
        durationMs: 2000,
        exitCode: 0,
        project: 'Slice1Proj',
        workDir,
        model: 'deepseek-v4.1-flash',
        title: id,
        ...metaExtra,
      }, null, 2));
      fs.writeFileSync(
        path.join(runsDir, `${id}.jsonl`),
        events.map((e) => JSON.stringify(e)).join('\n') + '\n',
      );
    };

    // 截断收尾：final 报 max-tokens，进程依旧退出码 0（最容易被漏判的形态）
    writeRun('run-maxtok-hit', {}, [
      { type: 'turn_start', ts: iso(0) },
      { type: 'step_end', ts: iso(1000), usage: { inputTokens: 10, outputTokens: 9000, cacheReadTokens: 0, totalTokens: 9010 } },
      { type: 'final', ts: iso(2000), reason: { kind: 'max-tokens', message: '输出达到 max_tokens 上限' } },
    ]);
    // 正常收尾
    writeRun('run-maxtok-completed', {}, [
      { type: 'turn_start', ts: iso(0) },
      { type: 'final', ts: iso(2000), reason: { kind: 'completed' } },
    ]);
    // 连 final 都没有（崩溃 / 中断）
    writeRun('run-maxtok-nofinal', {}, [
      { type: 'turn_start', ts: iso(0) },
    ]);
    // 二线升级 + 熔断键：用于验证 ...meta 透传
    writeRun('run-escalated', { escalated: true, taskKey: 'demo-key' }, [
      { type: 'turn_start', ts: iso(0) },
      { type: 'final', ts: iso(2000), reason: { kind: 'completed' } },
    ]);

    child = spawn(process.execPath, ['--input-type=module', '-e', MAXTOK_CHILD_CODE], {
      cwd: ROOT,
      env: {
        ...isolatedEnv(tempRoot),
        DSH_CORE_FILE: CORE_FILE,
        DSH_EXPECTED_RUNS_DIR: runsDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const run = await collectChild(child, 60000);
    assert.equal(run.code, 0, `maxtok 子进程失败 code=${run.code} signal=${run.signal}\n${run.stderr}`);
    assert.equal(run.stderr.includes('AssertionError'), false, `maxtok 子进程断言失败：\n${run.stderr}`);
    const marker = run.stdout.split(/\r?\n/).find((line) => line.startsWith('__RESULT__'));
    assert.ok(marker, `未找到子进程结果标记，stdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    const result = JSON.parse(marker.slice('__RESULT__'.length));
    assert.equal(result.runsDir, runsDir, 'RUNS_DIR 必须落在临时目录');
    assert.deepEqual(
      Object.fromEntries(result.flags),
      {
        'run-maxtok-hit': true,
        'run-maxtok-completed': false,
        'run-maxtok-nofinal': false,
        'run-escalated': false,
      },
      'maxTokens 判定矩阵不符',
    );
    assert.deepEqual(result.escalatedKeys, ['run-escalated'], '只有带 escalated 的 meta 才应透传该字段');
  } finally {
    await stopChild(child);
    rmrf(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// Test 14：run-dsh-watch.ps1 新增可选参数 -Escalated / -TaskKey 的真实双场景
// 目标：用真实 PowerShell 跑通包装脚本，锁定四条契约：
//       ① 旧调用（不传新参数）：.meta.json 里连 escalated / taskKey 的键都不存在，基础字段集合不变；
//       ② 显式 -Escalated -TaskKey "demo-key"：精确落盘 escalated=true 与 taskKey="demo-key"；
//       ③ 全空白 -TaskKey 视为未传，且不影响 -Escalated 单独生效；
//       ④ 新参数只写 meta，绝不透传给 run-dsh-agent.ps1（假 agent 不声明它们，透传必然绑定失败 → exit != 0）。
// 铁律：USERPROFILE 与假 run-dsh-agent.ps1 全部落在临时目录，结束整棵临时树删除，绝不污染真实 ~/.dsh-runs。
// ---------------------------------------------------------------------------
const WATCH_SCRIPT = path.join(ROOT, 'run-dsh-watch.ps1');

/** 优先 Windows PowerShell 5.1（脚本目标宿主），缺失时退回 pwsh；都没有返回 null。 */
function resolvePowershellHost() {
  if (process.platform !== 'win32') return null;
  for (const exe of ['powershell.exe', 'pwsh.exe']) {
    const probe = spawnSync(exe, ['-NoProfile', '-Command', 'exit 0'], { windowsHide: true, stdio: 'ignore', timeout: 30000 });
    if (!probe.error && probe.status === 0) return exe;
  }
  return null;
}

/** 在临时 home 下铺一个假 run-dsh-agent.ps1：只声明包装脚本会透传的参数，输出一条 final 后 exit 0。 */
function writeFakeAgent(homeDir) {
  const scriptDir = path.join(homeDir, '.gemini', 'config', 'plugins', 'antigravity-codex-dsh-desk', 'scripts');
  fs.mkdirSync(scriptDir, { recursive: true });
  const lines = [
    '# 假 run-dsh-agent.ps1：故意不声明 -Escalated / -TaskKey，一旦被包装脚本透传就会参数绑定失败。',
    'param(',
    '    [switch]$Json,',
    '    [string]$Prompt,',
    '    [string]$PromptFile,',
    '    [string]$WorkDir,',
    '    [string]$Mode,',
    '    [string]$Provider,',
    '    [string]$Model,',
    '    [string]$ReasoningEffort,',
    '    [int]$TimeoutSec,',
    '    [int]$MaxThinkingSec,',
    '    [string]$SessionId,',
    '    [string]$OutputFile',
    ')',
    "Write-Output '{\"ts\":\"2026-03-01T00:00:00.000Z\",\"type\":\"final\",\"reason\":{\"kind\":\"completed\"}}'",
    'exit 0',
    '',
  ];
  const file = path.join(scriptDir, 'run-dsh-agent.ps1');
  fs.writeFileSync(file, '\uFEFF' + lines.join('\r\n'), 'utf8');
  return file;
}

/** 用独立临时 home 跑一次 run-dsh-watch.ps1，返回退出信息、meta 文本与 jsonl 文本。 */
function runWatchScenario(homeDir, extraArgs) {
  const runsDir = path.join(homeDir, '.dsh-runs');
  const workDir = path.join(homeDir, 'workspace');
  fs.mkdirSync(workDir, { recursive: true });
  writeFakeAgent(homeDir);
  const res = spawnSync(psHost, [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WATCH_SCRIPT,
    '-Prompt', 'fixture prompt',
    '-WorkDir', workDir,
    ...extraArgs,
  ], {
    cwd: ROOT,
    env: { ...isolatedEnv(homeDir), ANTIGRAVITY_CONVERSATION_ID: '' },
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
  });
  const metas = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).filter((n) => n.endsWith('.meta.json')) : [];
  const metaText = metas.length === 1 ? fs.readFileSync(path.join(runsDir, metas[0]), 'utf8') : '';
  let jsonlText = '';
  if (metas.length === 1) {
    try { jsonlText = fs.readFileSync(path.join(runsDir, metas[0].replace(/\.meta\.json$/, '.jsonl')), 'utf8'); } catch { /* 记录缺失由断言兜底 */ }
  }
  return { res, runsDir, metas, metaText, jsonlText };
}

let psHost = null;

test('Test 14：run-dsh-watch.ps1 可选参数 -Escalated / -TaskKey 双场景', async (t) => {
  psHost = resolvePowershellHost();
  if (!psHost) {
    t.skip('非 Windows 或缺少 PowerShell 宿主，无法执行 run-dsh-watch.ps1');
    return;
  }
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recorder-watch-'));
  try {
    // ---- 契约 0：最终参数签名 + 必须保持 UTF-8 BOM（PS 5.1 无 BOM 会按 ANSI 解码中文）----
    const watchBytes = fs.readFileSync(WATCH_SCRIPT);
    assert.deepEqual(Array.from(watchBytes.subarray(0, 3)), [0xEF, 0xBB, 0xBF], 'run-dsh-watch.ps1 必须保存为 UTF-8 with BOM');
    const watchSrc = watchBytes.toString('utf8');
    assert.match(watchSrc, /\[switch\]\$Escalated/, 'param 块必须声明 [switch]$Escalated');
    assert.match(watchSrc, /\[string\]\$TaskKey\s*=\s*""/, 'param 块必须声明 [string]$TaskKey = ""');

    // ---- 场景 1：旧调用兼容（不传任何新参数）----
    const legacy = runWatchScenario(path.join(tempRoot, 'home-legacy'), []);
    assert.equal(legacy.res.error, undefined, `旧调用场景 spawn 失败：${legacy.res.error && legacy.res.error.message}`);
    assert.equal(legacy.res.status, 0, `旧调用场景应 exit 0，实际 ${legacy.res.status}\nstdout:\n${legacy.res.stdout}\nstderr:\n${legacy.res.stderr}`);
    assert.equal(legacy.metas.length, 1, `旧调用场景应恰好产出 1 份 meta：${legacy.metas.join(',') || '(无)'}`);
    assert.equal(path.resolve(legacy.runsDir).startsWith(path.resolve(os.tmpdir())), true, '运行目录必须落在临时目录');
    const legacyMeta = JSON.parse(legacy.metaText.replace(/^\uFEFF/, ''));
    assert.equal(legacyMeta.status, 'done', '旧调用场景 status 应为 done');
    assert.equal(legacyMeta.exitCode, 0, '旧调用场景 exitCode 应为 0');
    assert.equal(Object.hasOwn(legacyMeta, 'escalated'), false, '不传 -Escalated 时 meta 不得出现 escalated 键');
    assert.equal(Object.hasOwn(legacyMeta, 'taskKey'), false, '不传 -TaskKey 时 meta 不得出现 taskKey 键');
    // 旧字段集合必须原样保留（100% 向后兼容）
    for (const key of [
      'runId', 'title', 'provider', 'model', 'reasoningEffort', 'mode', 'workDir', 'project',
      'conversationId', 'pid', 'status', 'exitCode', 'startTime', 'endTime', 'durationMs',
    ]) {
      assert.equal(Object.hasOwn(legacyMeta, key), true, `meta 缺少基础字段 ${key}`);
    }
    assert.ok(legacy.jsonlText.includes('"type":"final"'), 'jsonl 应原样记录子代理的 final 事件');

    // ---- 场景 2：显式传入 -Escalated -TaskKey "demo-key" ----
    const upgraded = runWatchScenario(path.join(tempRoot, 'home-upgraded'), ['-Escalated', '-TaskKey', 'demo-key']);
    assert.equal(upgraded.res.error, undefined, `升级场景 spawn 失败：${upgraded.res.error && upgraded.res.error.message}`);
    assert.equal(upgraded.res.status, 0, `升级场景应 exit 0，实际 ${upgraded.res.status}\nstdout:\n${upgraded.res.stdout}\nstderr:\n${upgraded.res.stderr}`);
    assert.equal(upgraded.metas.length, 1, `升级场景应恰好产出 1 份 meta：${upgraded.metas.join(',') || '(无)'}`);
    const upgradedMeta = JSON.parse(upgraded.metaText.replace(/^\uFEFF/, ''));
    assert.equal(upgradedMeta.escalated, true, '显式 -Escalated 时必须写入 escalated=true');
    assert.equal(upgradedMeta.taskKey, 'demo-key', '显式 -TaskKey 时必须原样写入 taskKey');
    assert.equal(upgradedMeta.status, 'done', '升级场景 status 应为 done（新参数不得干扰任务收尾）');

    // ---- 场景 3：-Escalated 单独生效 + 全空白 -TaskKey 视为未传 ----
    const blank = runWatchScenario(path.join(tempRoot, 'home-blank'), ['-Escalated', '-TaskKey', '   ']);
    assert.equal(blank.res.error, undefined, `空白键场景 spawn 失败：${blank.res.error && blank.res.error.message}`);
    assert.equal(blank.res.status, 0, `空白键场景应 exit 0，实际 ${blank.res.status}\nstdout:\n${blank.res.stdout}\nstderr:\n${blank.res.stderr}`);
    assert.equal(blank.metas.length, 1, `空白键场景应恰好产出 1 份 meta：${blank.metas.join(',') || '(无)'}`);
    const blankMeta = JSON.parse(blank.metaText.replace(/^\uFEFF/, ''));
    assert.equal(blankMeta.escalated, true, '-Escalated 必须独立于 -TaskKey 生效');
    assert.equal(Object.hasOwn(blankMeta, 'taskKey'), false, '全空白 -TaskKey 必须视为未传，不得写入 taskKey');
  } finally {
    rmrf(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// Test 15：P2 安全与并发加固
// 目标：
//       ① server.mjs 对所有 POST 写请求做 Origin / Host 校验：恶意跨站 Origin（含 null）
//          与 DNS rebinding Host 一律 403，本地回环 Origin / 无 Origin 本地脚本放行；
//       ② deleteGatewayBlock 在「读取之后、原子写回之前」被外部 AppendAllText 追加新行时，
//          必须合并新增行写回，绝不丢失窗口期记录；clearGatewayBlocks 共用串行队列。
// 铁律：服务端与 core 子进程的 USERPROFILE / HOME 全部指向临时目录，绝不触碰真实 ~/.dsh-runs。
// ---------------------------------------------------------------------------
const GATEWAY_MERGE_CHILD_CODE = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const core = await import(pathToFileURL(process.env.DSH_CORE_FILE).href);
const runsDir = core.RUNS_DIR;
assert.equal(path.resolve(runsDir), path.resolve(process.env.DSH_EXPECTED_RUNS_DIR), 'RUNS_DIR 必须隔离到临时目录');
const blockFile = path.join(runsDir, 'gateway-blocks.jsonl');

const makeBlock = (n) => ({
  ts: '2026-04-01T00:00:0' + n + '.000Z',
  kind: 'gateway_blocked',
  reason: 'reason-' + n,
  model: 'model-' + n,
  title: 'title-' + n,
  provider: 'magpie',
});
const writeBlocks = (blocks) => fs.writeFileSync(blockFile, blocks.map((b) => JSON.stringify(b)).join('\\n') + '\\n', 'utf8');
const readBlocks = () => fs.readFileSync(blockFile, 'utf8')
  .split(/\\r?\\n/)
  .filter((line) => line.trim())
  .map((line) => JSON.parse(line));

// ---- ① 窗口期外部追加 1 行：命中行删除，追加行必须原样保留 ----
const base = [makeBlock(1), makeBlock(2), makeBlock(3)];
writeBlocks(base);
const appendedOne = makeBlock(9);
let hookCalls = 0;
let result = core.deleteGatewayBlock({ ts: base[1].ts }, {
  beforeWrite: () => { hookCalls++; fs.appendFileSync(blockFile, JSON.stringify(appendedOne) + '\\n', 'utf8'); },
});
assert.equal(hookCalls, 1, 'beforeWrite 测试钩子必须被调用一次');
assert.equal(result.status, 200, '窗口期追加场景删除必须返回 200');
assert.equal(result.body.removed, 1);
assert.equal(result.body.remaining, 3, 'remaining 必须计入窗口期追加的新行');
assert.deepEqual(readBlocks().map((b) => b.ts), [base[0].ts, base[2].ts, appendedOne.ts], '保留行在前、追加行在尾部，且不得丢行');

// ---- ② 窗口期一次追加多行（末行无换行）：全部保留，remaining 准确 ----
const base2 = [makeBlock(4), makeBlock(5)];
writeBlocks(base2);
const appendedMany = [makeBlock(6), makeBlock(7)];
result = core.deleteGatewayBlock({ ts: base2[0].ts }, {
  beforeWrite: () => { fs.appendFileSync(blockFile, appendedMany.map((b) => JSON.stringify(b)).join('\\n'), 'utf8'); },
});
assert.equal(result.status, 200);
assert.equal(result.body.remaining, 3, '多行追加后 remaining 必须为 3');
assert.deepEqual(readBlocks().map((b) => b.ts), [base2[1].ts, appendedMany[0].ts, appendedMany[1].ts], '多行追加必须逐行保留');

// ---- ③ 连续删除 + 每次窗口期追加：两次写入之间不留丢行窗口 ----
writeBlocks([makeBlock(1), makeBlock(2), makeBlock(3), makeBlock(4), makeBlock(5)]);
const appendedSeq = [];
for (let i = 0; i < 4; i++) {
  const target = makeBlock(i + 1);
  const extra = Object.assign(makeBlock(8), { ts: '2026-04-02T00:00:0' + i + '.000Z', model: 'seq-' + i });
  appendedSeq.push(extra);
  result = core.deleteGatewayBlock({ ts: target.ts }, {
    beforeWrite: () => { fs.appendFileSync(blockFile, JSON.stringify(extra) + '\\n', 'utf8'); },
  });
  assert.equal(result.status, 200, '第 ' + (i + 1) + ' 次连续删除必须返回 200');
  assert.equal(result.body.remaining, 5, '每次删除 +1 追加后总行数必须保持 5');
}
assert.deepEqual(
  readBlocks().map((b) => b.ts),
  [makeBlock(5).ts, ...appendedSeq.map((b) => b.ts)],
  '连续删除不得丢失任何窗口期追加行',
);

// ---- ④ 未命中不得写回、也不得触发写回钩子 ----
const snapshotBeforeMiss = fs.readFileSync(blockFile, 'utf8');
result = core.deleteGatewayBlock({ ts: 'no-such-ts' }, { beforeWrite: () => { throw new Error('未命中也写回'); } });
assert.equal(result.status, 404, '未命中必须返回 404');
assert.equal(fs.readFileSync(blockFile, 'utf8'), snapshotBeforeMiss, '未命中时文件必须字节级不变');

// ---- ⑤ 清空：与删除共用队列，计数准确且幂等 ----
const cleared = core.clearGatewayBlocks();
assert.equal(cleared.status, 200);
assert.equal(cleared.body.cleared, 5, '清空必须统计到全部 5 行');
assert.equal(cleared.body.existed, true);
assert.equal(fs.existsSync(blockFile), false, '清空后文件必须移除');
assert.equal(core.clearGatewayBlocks().body.cleared, 0, '重复清空必须幂等');

console.log('__RESULT__' + JSON.stringify({ ok: true }));
`;

test('Test 15：POST Origin/Host 校验与 gateway-blocks 窗口期追加不丢行', async () => {
  // ---- A. server.mjs 真实 HTTP：恶意 Origin / DNS rebinding 一律 403，本地请求放行 ----
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recorder-p2-'));
  const runsDir = path.join(tempRoot, '.dsh-runs');
  let child = null;
  try {
    fs.mkdirSync(runsDir, { recursive: true });
    const port = await getFreePort();
    child = spawn(process.execPath, [SERVER_FILE, '--port', String(port)], {
      cwd: ROOT,
      env: isolatedEnv(tempRoot),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    await waitForServerReady(child, port);

    const blockFile = path.join(runsDir, 'gateway-blocks.jsonl');
    const jsonHeaders = { 'Content-Type': 'application/json; charset=utf-8' };
    let seq = 0;
    const seedBlock = () => {
      seq++;
      const record = {
        ts: `2026-05-01T00:00:0${seq}.000Z`,
        kind: 'gateway_blocked',
        reason: `seed-${seq}`,
        model: `seed-model-${seq}`,
        title: `seed-title-${seq}`,
        provider: 'magpie',
      };
      fs.writeFileSync(blockFile, JSON.stringify(record) + '\n', 'utf8');
      return record;
    };
    const deleteVia = (record, headers) => rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/health/blocks/delete',
      headers: { ...jsonHeaders, ...headers },
      body: JSON.stringify({ ts: record.ts, model: record.model, title: record.title }),
    });

    // ① 恶意跨站 Origin：403 且无写副作用
    const seed1 = seedBlock();
    const evilOrigin = await deleteVia(seed1, { Origin: 'https://evil.example' });
    assert.equal(evilOrigin.status, 403, '跨站 Origin 的 POST 必须返回 403');
    assert.deepEqual(JSON.parse(evilOrigin.body), { error: '禁止跨站写入请求' }, '403 响应体必须为 { error: 禁止跨站写入请求 }');
    assert.equal(fs.readFileSync(blockFile, 'utf8').includes(seed1.ts), true, '被拒绝的跨站请求不得产生写副作用');

    // ② Origin: null（file:// / 沙箱 iframe 场景）：403
    const seed2 = seedBlock();
    const nullOrigin = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/health/blocks/clear',
      headers: { ...jsonHeaders, Origin: 'null' },
      body: '{}',
    });
    assert.equal(nullOrigin.status, 403, 'Origin: null 的清空请求必须返回 403');
    assert.equal(fs.existsSync(blockFile), true, 'Origin: null 的清空请求不得生效');

    // ③ 校验发生在路由分发前：其他写路由同样被拦
    const cleanupEvil = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/runs/cleanup',
      headers: { ...jsonHeaders, Origin: 'https://evil.example' },
      body: JSON.stringify({ mode: 'completed' }),
    });
    assert.equal(cleanupEvil.status, 403, '跨站 Origin 打其他写接口同样必须 403');

    // ④ 同源浏览器请求：http://127.0.0.1:<port> 放行
    const seed3 = seedBlock();
    const sameOrigin = await deleteVia(seed3, { Origin: `http://127.0.0.1:${port}` });
    assert.equal(sameOrigin.status, 200, `同源 Origin 必须放行，实际：${sameOrigin.body}`);
    assert.equal(JSON.parse(sameOrigin.body).removed, 1);
    assert.equal(fs.readFileSync(blockFile, 'utf8').includes(seed3.ts), false, '同源请求必须真实生效');

    // ⑤ 回环 localhost Origin（忽略大小写）放行
    const seed4 = seedBlock();
    const localhostOrigin = await deleteVia(seed4, { Origin: `HTTP://LocalHost:${port}` });
    assert.equal(localhostOrigin.status, 200, `localhost 回环 Origin 必须放行，实际：${localhostOrigin.body}`);

    // ⑥ 无 Origin 的本地脚本 POST：Host 默认 127.0.0.1:<port> 放行
    const seed5 = seedBlock();
    const scriptPost = await deleteVia(seed5, {});
    assert.equal(scriptPost.status, 200, `无 Origin 的本地脚本 POST 必须放行，实际：${scriptPost.body}`);

    // ⑦ DNS rebinding：无 Origin 但 Host 非本机 → 403
    const seed6 = seedBlock();
    const rebind = await deleteVia(seed6, { Host: 'evil.example' });
    assert.equal(rebind.status, 403, 'Host 非本机必须 403（DNS rebinding 防护）');
    assert.deepEqual(JSON.parse(rebind.body), { error: '禁止跨站写入请求' });
    assert.equal(fs.readFileSync(blockFile, 'utf8').includes(seed6.ts), true, 'Host 校验失败不得产生写副作用');

    // ⑧ 无 Origin + 显式本机 Host：放行
    const seed7 = seedBlock();
    const explicitHost = await deleteVia(seed7, { Host: `127.0.0.1:${port}` });
    assert.equal(explicitHost.status, 200, `显式本机 Host 必须放行，实际：${explicitHost.body}`);

    // ⑨ 无 Origin + localhost / IPv6 字面量 Host：同样放行（连接目标仍是 127.0.0.1）
    const seed8 = seedBlock();
    const localhostHost = await deleteVia(seed8, { Host: `localhost:${port}` });
    assert.equal(localhostHost.status, 200, `localhost Host 必须放行，实际：${localhostHost.body}`);
    const seed9 = seedBlock();
    const ipv6Host = await deleteVia(seed9, { Host: `[::1]:${port}` });
    assert.equal(ipv6Host.status, 200, `[::1] Host 必须放行，实际：${ipv6Host.body}`);

    // ⑩ 只读 GET 不受 Origin 校验影响（校验只针对写请求）
    const readOnly = await rawHttpRequest({ port, method: 'GET', urlPath: '/api/runs', headers: { Origin: 'https://evil.example' } });
    assert.equal(readOnly.status, 200, '只读 GET 不应被 Origin 校验阻断');
  } finally {
    await stopChild(child);
    rmrf(tempRoot);
  }

  // ---- B. deleteGatewayBlock：窗口期外部追加不丢行（隔离子进程，绝不误写真实目录）----
  const mergeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recorder-merge-'));
  const mergeRunsDir = path.join(mergeRoot, '.dsh-runs');
  let mergeChild = null;
  try {
    fs.mkdirSync(mergeRunsDir, { recursive: true });
    mergeChild = spawn(process.execPath, ['--input-type=module', '-e', GATEWAY_MERGE_CHILD_CODE], {
      cwd: ROOT,
      env: {
        ...isolatedEnv(mergeRoot),
        DSH_CORE_FILE: CORE_FILE,
        DSH_EXPECTED_RUNS_DIR: mergeRunsDir,
        DSH_TEMP_ROOT: mergeRoot,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const mergeRes = await collectChild(mergeChild, 60000);
    assert.equal(
      mergeRes.code,
      0,
      `gateway-blocks 合并子进程失败 code=${mergeRes.code}\nstdout:\n${mergeRes.stdout}\nstderr:\n${mergeRes.stderr}`,
    );
    assert.ok(mergeRes.stdout.includes('__RESULT__'), '合并子进程必须完成全部断言');
  } finally {
    await stopChild(mergeChild);
    rmrf(mergeRoot);
  }
});
