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
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ data: [{ id: 'mock-flash' }] }));
  });
  const deadProbe = http.createServer();
  try {
    const port = await listenOnRandomPort(server);
    const health = await checkSystemHealth({
      magpieUrl: `http://127.0.0.1:${port}/v1/models`,
      timeoutMs: 2000,
    });
    assert.equal(health.magpie.reachable, true, '假网关应可达');
    assert.equal(health.magpie.modelCount, 1);
    assert.deepEqual(health.magpie.models, ['mock-flash']);
    assert.equal(health.magpie.models[0], 'mock-flash');
    assert.equal(health.magpie.error, '');

    const deadPort = await listenOnRandomPort(deadProbe);
    await closeServer(deadProbe);
    let unreachable;
    await assert.doesNotReject(async () => {
      unreachable = await checkSystemHealth({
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

    const css = await httpGet(`${base}/css/tokens.css`);
    assert.equal(css.status, 200);
    assert.match(css.contentType, /text\/css/);
    assert.ok(css.body.includes(':root'));

    const js = await httpGet(`${base}/js/main.js`);
    assert.equal(js.status, 200);
    assert.match(js.contentType, /javascript/);
    assert.ok(js.body.includes('import'));
    // 与 sidecar.mjs 双端对齐：ESM 入口必须带 ACAO，否则跨域沙盒下被 CORS 拦截。
    assert.equal(js.headers.get('access-control-allow-origin'), '*', 'GET /js/main.js 必须下发 Access-Control-Allow-Origin: *');
    assert.equal(js.headers.get('timing-allow-origin'), '*', 'GET /js/main.js 必须下发 Timing-Allow-Origin: *');

    const config = await httpGet(`${base}/api/config`);
    assert.equal(config.status, 200);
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
