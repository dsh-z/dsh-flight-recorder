// sidecar-bundle.mjs — Sidecar 单文件前端打包器（零第三方依赖，仅用 node:fs / node:path）
//
// 背景：Antigravity Sidecar 沙盒里 <script type="module"> 恒按 CORS 模式加载，
// 网络 / 缓存 / 网关任一环节拦截都会让整页停在「0/0/0 · 检测中」。
// 这里在服务端把 public/index.html 原地打成单文件 HTML（只在内存生成，不落盘）：
//   1) 6 个 <link rel="stylesheet"> → 单个 <style data-sidecar-bundled="css">（保序合并）
//   2) 17 个 ESM 模块 → 单个隔离作用域经典 IIFE <script data-sidecar-bundled="js">
// 独立版 server.mjs 仍直接下发原始 ESM 静态资源，两条链路互不影响。
import fs from 'node:fs';
import path from 'node:path';

/** 前端唯一入口（相对 publicDir 的 POSIX 路径，同时作为打包后的 __req 键） */
const ENTRY_ID = 'js/main.js';
/** CSS 引用：与 index.html 现状严格同形（6 条 <link rel="stylesheet" href="/css/*.css">） */
const CSS_LINK_RE = /<link\s+rel="stylesheet"\s+href="(\/css\/[^"]+\.css)"\s*\/?>/g;
/** ESM 入口脚本标签（含 onerror 兜底属性），原位替换为打包脚本 */
const MODULE_SCRIPT_RE = /<script\s+type="module"\s+src="\/js\/main\.js"[^>]*><\/script>/;
/** 关键字后允许出现正则字面量的位置（其余 ident 后的 / 一律按除号处理） */
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'case', 'do', 'else', 'yield', 'await', 'throw',
]);

/** 最多缓存 1 个最近 publicDir 结果：签名（mtimeMs + size）未变直接复用 */
let lastBundle = null;

/** 去 UTF-8 BOM 并统一换行，避免 Windows / POSIX 混排影响签名与语法 */
function normalizeText(text) {
  return String(text).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

/** 安全路径：任何待读文件都必须落在 publicDir 内（含 public2 同前缀兄弟目录防护） */
function resolveInside(publicDir, relPath) {
  const abs = path.resolve(publicDir, relPath);
  const base = publicDir.endsWith(path.sep) ? publicDir : publicDir + path.sep;
  if (abs !== publicDir && !abs.startsWith(base)) {
    throw new Error('sidecar-bundle: 拒绝越权读取 ' + relPath);
  }
  return abs;
}

/** 文件指纹：mtimeMs + size，足以识别内容更新 */
function statSignature(file) {
  const st = fs.statSync(file);
  return st.mtimeMs + ':' + st.size;
}

/** 递归收集 public/js 下全部 .js（签名用；顺序固定保证签名稳定） */
function walkJsFiles(dir, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJsFiles(full, out);
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(path.resolve(full));
  }
  return out;
}

// ---------------------------------------------------------------------------
// 轻量 JS 词法状态机：只为定位顶层 import / export 语句与 `</script` 安全转义，
// 必须正确跳过 // 、/* */ 、'…'、"…"、模板串（含 ${...} 嵌套）与正则字面量。
// ---------------------------------------------------------------------------
function tokenize(src) {
  const n = src.length;
  const tokens = [];
  let i = 0;
  const isIdentStart = (c) => /[A-Za-z_$]/.test(c);
  const isIdentPart = (c) => /[A-Za-z0-9_$]/.test(c);

  /** 裸字符串跳过（模板 ${} 内部使用，不产出 token） */
  function rawStringEnd(j) {
    const quote = src[j];
    j += 1;
    while (j < n) {
      const c = src[j];
      if (c === '\\') { j += 2; continue; }
      if (c === quote) return j + 1;
      if (c === '\n') return j;
      j += 1;
    }
    return j;
  }

  /** 裸模板串跳过（含 ${} 表达式，内部字符串 / 模板 / 注释递归跳过） */
  function rawTemplateEnd(j) {
    j += 1;
    while (j < n) {
      const c = src[j];
      if (c === '\\') { j += 2; continue; }
      if (c === '`') return j + 1;
      if (c === '$' && src[j + 1] === '{') { j = rawTemplateExprEnd(j + 2); continue; }
      j += 1;
    }
    return j;
  }

  function rawTemplateExprEnd(j) {
    let depth = 1;
    while (j < n && depth > 0) {
      const c = src[j];
      if (c === "'" || c === '"') { j = rawStringEnd(j); continue; }
      if (c === '`') { j = rawTemplateEnd(j); continue; }
      if (c === '/' && src[j + 1] === '/') {
        const k = src.indexOf('\n', j);
        j = k < 0 ? n : k;
        continue;
      }
      if (c === '/' && src[j + 1] === '*') {
        const k = src.indexOf('*/', j + 2);
        j = k < 0 ? n : k + 2;
        continue;
      }
      if (c === '{') depth += 1;
      else if (c === '}') depth -= 1;
      j += 1;
    }
    return j;
  }

  function push(type, start, end) {
    tokens.push({ type, value: src.slice(start, end), start, end });
  }

  /** 上一个有效 token 是否允许 `/` 开启正则（除号 vs 正则的唯一判据） */
  function canStartRegex() {
    const t = tokens[tokens.length - 1];
    if (!t) return true;
    if (t.type === 'ident') return REGEX_PREFIX_KEYWORDS.has(t.value);
    if (t.type === 'punct') return !(t.value === ')' || t.value === ']' || t.value === '}');
    return false;
  }

  while (i < n) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i += 1; continue; }
    if (c === '/' && src[i + 1] === '/') {
      const k = src.indexOf('\n', i);
      i = k < 0 ? n : k;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const k = src.indexOf('*/', i + 2);
      i = k < 0 ? n : k + 2;
      continue;
    }
    if (c === "'" || c === '"') { const start = i; i = rawStringEnd(i); push('str', start, i); continue; }
    if (c === '`') { const start = i; i = rawTemplateEnd(i); push('tpl', start, i); continue; }
    if (c === '/' && canStartRegex()) {
      const start = i;
      i += 1;
      let inClass = false;
      while (i < n) {
        const ch = src[i];
        if (ch === '\\') { i += 2; continue; }
        if (ch === '[') inClass = true;
        else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) { i += 1; break; }
        else if (ch === '\n') break;
        i += 1;
      }
      while (i < n && /[a-z]/i.test(src[i])) i += 1; // 正则 flags
      push('regex', start, i);
      continue;
    }
    if (isIdentStart(c)) {
      const start = i;
      i += 1;
      while (i < n && isIdentPart(src[i])) i += 1;
      push('ident', start, i);
      continue;
    }
    if (/[0-9]/.test(c)) {
      const start = i;
      i += 1;
      while (i < n && /[0-9A-Za-z_.]/.test(src[i])) i += 1;
      push('num', start, i);
      continue;
    }
    push('punct', i, i + 1);
    i += 1;
  }
  return tokens;
}

/** 语句结束位置：普通语句找顶层 `;`，函数 / 类声明在平衡的 `}` 处收尾 */
function findStatementEnd(tokens, startIdx, keyword) {
  let depth = 0;
  let isFunctionDecl = false;
  if (keyword === 'export') {
    const a = tokens[startIdx + 1];
    const b = tokens[startIdx + 2];
    isFunctionDecl = !!a && a.type === 'ident' && (
      a.value === 'function' || a.value === 'class' ||
      (a.value === 'async' && !!b && b.type === 'ident' && b.value === 'function')
    );
  }
  for (let k = startIdx; k < tokens.length; k += 1) {
    const t = tokens[k];
    if (t.type !== 'punct') continue;
    if (t.value === '{' || t.value === '(' || t.value === '[') { depth += 1; continue; }
    if (t.value === '}' || t.value === ')' || t.value === ']') {
      depth -= 1;
      if (depth === 0 && t.value === '}' && isFunctionDecl) {
        const next = tokens[k + 1];
        if (next && next.type === 'punct' && next.value === ';') return { index: k + 1, end: next.end };
        return { index: k, end: t.end };
      }
      continue;
    }
    if (t.value === ';' && depth === 0) return { index: k, end: t.end };
  }
  const last = tokens[tokens.length - 1];
  return { index: tokens.length - 1, end: last ? last.end : 0 };
}

/** 收集顶层（braceDepth / parenDepth / bracketDepth 均为 0）的 import / export 语句区间 */
function findTopLevelStatements(tokens) {
  const out = [];
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  for (let k = 0; k < tokens.length; k += 1) {
    const t = tokens[k];
    const atTop = brace === 0 && paren === 0 && bracket === 0;
    if (atTop && t.type === 'ident' && (t.value === 'import' || t.value === 'export')) {
      const prev = tokens[k - 1];
      const isProperty = !!prev && prev.type === 'punct' && prev.value === '.';
      if (!isProperty) {
        const stop = findStatementEnd(tokens, k, t.value);
        out.push({ start: t.start, end: stop.end, keyword: t.value });
        k = stop.index; // 语句整体平衡，直接跳过（深度计数不受影响）
        continue;
      }
    }
    if (t.type === 'punct') {
      if (t.value === '{') brace += 1;
      else if (t.value === '}') brace = Math.max(0, brace - 1);
      else if (t.value === '(') paren += 1;
      else if (t.value === ')') paren = Math.max(0, paren - 1);
      else if (t.value === '[') bracket += 1;
      else if (t.value === ']') bracket = Math.max(0, bracket - 1);
    }
  }
  return out;
}

/** 按顶层逗号切分 import / export 名单 */
function splitTopLevelList(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '{' || c === '(' || c === '[') depth += 1;
    else if (c === '}' || c === ')' || c === ']') depth -= 1;
    else if (c === ',' && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  parts.push(text.slice(start));
  return parts.map((s) => s.trim()).filter(Boolean);
}

/** 解析 import 语句：返回子句文本与模块说明符 */
function parseImportStatement(text) {
  const m = text.match(/^import\s*(?:([\s\S]*?)\s+from\s+)?(['"])([^'"]+)\2\s*;?\s*$/);
  if (!m) throw new Error('sidecar-bundle: 无法解析 import 语句：' + text.slice(0, 160));
  return { clause: String(m[1] || '').trim(), spec: m[3] };
}

/** 把 `import { a, b as c } from './x.js';` 等子句改写为 __req 取值语句 */
function buildImportBinding(clause, targetId, rawStatement) {
  const text = String(clause || '').trim();
  const req = '__req(' + JSON.stringify(targetId) + ')';
  if (!text) return req + ';';
  let defName = '';
  let nsName = '';
  let named = null;
  let rest = text;
  const defMatch = rest.match(/^([A-Za-z_$][\w$]*)\s*(?:,|$)/);
  if (defMatch) {
    defName = defMatch[1];
    rest = rest.slice(defMatch[0].length).trim();
  }
  const nsMatch = rest.match(/^\*\s+as\s+([A-Za-z_$][\w$]*)$/);
  if (nsMatch) {
    nsName = nsMatch[1];
    rest = '';
  } else if (rest.startsWith('{')) {
    const close = rest.lastIndexOf('}');
    if (close < 0) throw new Error('sidecar-bundle: import 名单未闭合：' + rawStatement);
    named = rest.slice(1, close);
    rest = rest.slice(close + 1).trim();
  }
  if (rest) throw new Error('sidecar-bundle: 不支持的 import 子句：' + rawStatement);
  const lines = [];
  if (defName) lines.push('const ' + defName + ' = ' + req + '.default;');
  if (nsName) lines.push('const ' + nsName + ' = ' + req + ';');
  if (named != null) {
    const pairs = splitTopLevelList(named).map((token) => {
      const m = token.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
      if (!m) throw new Error('sidecar-bundle: 无法解析 import 名单：' + token);
      return m[2] ? m[1] + ': ' + m[2] : m[1];
    });
    lines.push('const { ' + pairs.join(', ') + ' } = ' + req + ';');
  }
  return lines.join('\n');
}

/**
 * 单模块改写：import → const 解构取值；export 前缀剥离并登记导出名。
 * 返回 { code, imports: [依赖 normId], exports: [{ exported, local }] }。
 */
function transformModule(base, moduleId, source) {
  const src = normalizeText(source);
  const tokens = tokenize(src);
  const statements = findTopLevelStatements(tokens);
  const edits = [];
  const imports = [];
  const exportsList = [];

  for (const st of statements) {
    const raw = src.slice(st.start, st.end);
    if (st.keyword === 'import') {
      const { clause, spec } = parseImportStatement(raw);
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        throw new Error('sidecar-bundle: 不支持非相对导入 ' + spec + '（' + moduleId + '）');
      }
      const targetId = path.posix.normalize(path.posix.join(path.posix.dirname(moduleId), spec));
      resolveInside(base, targetId); // 越界立即失败
      imports.push(targetId);
      edits.push({ start: st.start, end: st.end, text: buildImportBinding(clause, targetId, raw) });
      continue;
    }

    if (/^export\s+default\b/.test(raw)) {
      throw new Error('sidecar-bundle: 不支持 export default（' + moduleId + '）');
    }
    if (/^export\s+\*/.test(raw)) {
      throw new Error('sidecar-bundle: 不支持 export * 再导出（' + moduleId + '）');
    }
    if (/^export\s*\{/.test(raw)) {
      const m = raw.match(/^export\s*\{([\s\S]*?)\}\s*;?\s*$/);
      if (!m) throw new Error('sidecar-bundle: 无法解析 export 名单（' + moduleId + '）');
      for (const token of splitTopLevelList(m[1])) {
        const mm = token.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
        if (!mm) throw new Error('sidecar-bundle: 无法解析 export 名单：' + token);
        exportsList.push({ exported: mm[2] || mm[1], local: mm[1] });
      }
      edits.push({ start: st.start, end: st.end, text: '' });
      continue;
    }
    const decl = raw.match(/^export\s+(async\s+function|function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/);
    if (!decl) throw new Error('sidecar-bundle: 不支持的 export 语法（' + moduleId + '）：' + raw.slice(0, 160));
    exportsList.push({ exported: decl[2], local: decl[2] });
    edits.push({ start: st.start, end: st.end, text: raw.replace(/^export\s+/, '') });
  }

  let code = src;
  for (const e of edits.sort((a, b) => b.start - a.start)) {
    code = code.slice(0, e.start) + e.text + code.slice(e.end);
  }
  return { code, imports, exports: exportsList };
}

/** 后序拓扑：依赖先定义，入口最后执行；顺带检测环 */
function bundleModules(base) {
  const graph = new Map();
  const visiting = new Set();
  const done = new Set();
  const order = [];

  function visit(moduleId) {
    if (done.has(moduleId)) return;
    if (visiting.has(moduleId)) {
      throw new Error('sidecar-bundle: 前端模块依赖存在环（' + moduleId + '）');
    }
    visiting.add(moduleId);
    const abs = resolveInside(base, moduleId);
    const src = fs.readFileSync(abs, 'utf8');
    const mod = transformModule(base, moduleId, src);
    graph.set(moduleId, mod);
    for (const dep of mod.imports) visit(dep);
    visiting.delete(moduleId);
    done.add(moduleId);
    order.push(moduleId);
  }
  visit(ENTRY_ID);

  const head = '(function () {\n' +
    "'use strict';\n" +
    'var __mods = Object.create(null);\n' +
    'var __cache = Object.create(null);\n' +
    'function __def(id, factory) { __mods[id] = factory; }\n' +
    'function __req(id) {\n' +
    '  var hit = __cache[id];\n' +
    '  if (hit) return hit.exports;\n' +
    '  var factory = __mods[id];\n' +
    "  if (typeof factory !== 'function') throw new Error('sidecar-bundle: 模块未打包 ' + id);\n" +
    '  var exp = {};\n' +
    '  __cache[id] = { exports: exp };\n' +
    '  factory(__req, exp);\n' +
    '  return exp;\n' +
    '}\n';

  const parts = [];
  for (const id of order) {
    const mod = graph.get(id);
    const getters = mod.exports.map((e) =>
      JSON.stringify(e.exported) + ': { enumerable: true, get: function () { return ' + e.local + '; } }'
    ).join(',\n');
    parts.push(
      '__def(' + JSON.stringify(id) + ', function (__req, __exp) {\n' +
      mod.code.replace(/\s+$/, '') + '\n' +
      (getters ? 'Object.defineProperties(__exp, {\n' + getters + '\n});\n' : '') +
      '});\n'
    );
  }
  const tail = '__req(' + JSON.stringify(ENTRY_ID) + ');\n})();\n';
  const bundle = head + parts.join('\n') + '\n' + tail;
  // 经典脚本内联进 HTML 前必须切断 `</script` 结束序列（大小写不敏感）
  return bundle.replace(/<\/script/gi, '<\\/script');
}

/**
 * 生成 Sidecar 单文件 HTML 字符串。
 * @param {string} publicDir 静态资源根目录（public/）
 * @returns {string} 已内联 6 个 CSS 与全部 ESM 模块的 HTML
 */
export function buildSidecarHtml(publicDir) {
  const base = path.resolve(publicDir);
  const indexPath = resolveInside(base, 'index.html');
  const rawHtml = normalizeText(fs.readFileSync(indexPath, 'utf8'));

  const cssLinks = [...rawHtml.matchAll(CSS_LINK_RE)];
  if (!cssLinks.length) throw new Error('sidecar-bundle: index.html 未找到 CSS link');

  const cssFiles = cssLinks.map((m) => resolveInside(base, m[1].replace(/^\//, '')));
  const jsFiles = walkJsFiles(resolveInside(base, 'js'), []).sort();

  // 签名缓存：index.html + 6 个 CSS + 全部 JS 模块文件，任一变化即重打包
  const signature = [base, statSignature(indexPath)]
    .concat(cssFiles.map(statSignature), jsFiles.map(statSignature))
    .join('|');
  if (lastBundle && lastBundle.dir === base && lastBundle.signature === signature) {
    return lastBundle.html;
  }

  // ---- CSS：按页面原顺序合并为单个 <style>，其余 link 移除 ----
  const cssText = cssFiles.map((file) => {
    const css = normalizeText(fs.readFileSync(file, 'utf8'));
    return css.replace(/<\/style/gi, '<\\/style');
  }).join('\n');
  const styleTag = '<style data-sidecar-bundled="css">\n' + cssText + '\n</style>';

  const chunks = [];
  let cursor = 0;
  cssLinks.forEach((m, idx) => {
    chunks.push(rawHtml.slice(cursor, m.index));
    if (idx === 0) chunks.push(styleTag);
    cursor = m.index + m[0].length;
  });
  chunks.push(rawHtml.slice(cursor));
  let html = chunks.join('');

  // ---- JS：入口 ESM 依赖图 → 单文件隔离作用域 IIFE ----
  const bundle = bundleModules(base);
  if (!MODULE_SCRIPT_RE.test(html)) {
    throw new Error('sidecar-bundle: index.html 未找到入口 <script type="module" src="/js/main.js">');
  }
  html = html.replace(MODULE_SCRIPT_RE, () => '<script data-sidecar-bundled="js">\n' + bundle + '</script>');

  lastBundle = { dir: base, signature, html };
  return html;
}
