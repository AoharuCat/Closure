#!/usr/bin/env node
/**
 * Closure 0.5.0+ — Active Docs Hygiene & Spec Budget Gate (`scripts/check-docs-hygiene.mjs`)
 * Enforces active doc line/byte budgets, 0 broken relative Markdown links, and public→private
 * realpath boundary isolation (dual-mode: pure public CI and local private-workspace mount).
 *
 * Flags:
 *   --public-only  Skip private-repo checks even when `.trellis/spec/index.md` is mounted locally.
 *   --json         Print structured JSON report.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');

const INDEX_MAX_BYTES = 16 * 1024;
const ARCH_MAP_MAX_LINES = 180;
const CAPABILITY_INVENTORY_MAX_LINES = 260;
const MODULE_SPEC_MAX_LINES = 130;
const CODE_STANDARDS_MAX_LINES = 110;
const COMMON_SPEC_MAX_LINES = 110;

const PUBLIC_ROOT_DOCS = ['README.md', 'README.en.md', 'CONTRIBUTING.md', 'SECURITY.md'];
const PUBLIC_DOC_DIRS = [
  'docs/architecture',
  'docs/guides',
  'docs/deployment',
  'docs/knowledge-base',
];

const PRIVATE_MARKER = '.trellis/spec/index.md';
const PRIVATE_ROOT_DOCS = ['AGENTS.md', 'CLAUDE.md', 'docs/closure-workflow.md'];
const PRIVATE_RECURSIVE_DIRS = ['.trellis/spec', '_bmad-output/planning-artifacts'];
const PRIVATE_FLAT_DIRS = ['docs/acceptance'];

const PUBLIC_IGNORED_TARGET_RE =
  /^(?:https?:|mailto:|closure-ref:|sidecar:|conversation:|data:|tel:)/i;
const PRIVATE_IGNORED_TARGET_RE =
  /^(?:https?:|mailto:|file:|closure-ref:|sidecar:|conversation:|data:|tel:|\/?[A-Za-z]:\/)/i;
const LOCAL_ABSOLUTE_LINK_RE = /^(?:file:|\/?[A-Za-z]:[\\/])/i;
const MD_LINK_RE = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;

const toPosix = (p) => p.replace(/\\/g, '/');

function countLines(text) {
  if (!text.length) return 0;
  let n = 1;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n += 1;
  return n;
}

function lstatSafe(absPath) {
  try {
    return fs.lstatSync(absPath);
  } catch {
    return null;
  }
}

function statSafe(absPath) {
  try {
    return fs.statSync(absPath);
  } catch {
    return null;
  }
}

function isRegularNonSymlinkFile(absPath) {
  const st = lstatSafe(absPath);
  return Boolean(st && st.isFile() && !st.isSymbolicLink());
}

function isInsideRealRoot(realTarget, realRoot) {
  const cmpTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const cmpRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const trimmedRoot = cmpRoot.endsWith(path.sep) ? cmpRoot.slice(0, -1) : cmpRoot;
  return cmpTarget === trimmedRoot || cmpTarget.startsWith(`${trimmedRoot}${path.sep}`);
}

function listMarkdownFiles(root, relDir, { recursive = true, skipRootSymlink = true } = {}) {
  const absDir = path.join(root, relDir);
  if (skipRootSymlink) {
    const lst = lstatSafe(absDir);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return [];
  } else {
    const st = statSafe(absDir);
    if (!st || !st.isDirectory()) return [];
  }
  const out = [];
  (function walk(dir, prefix) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (recursive && ent.name !== 'archive' && ent.name !== 'node_modules') {
          walk(path.join(dir, ent.name), rel);
        }
      } else if (ent.isFile() && ent.name.endsWith('.md')) {
        out.push(rel);
      }
    }
  })(absDir, toPosix(relDir));
  return out.sort();
}

function collectPublicDocFiles(root) {
  const set = new Set();
  for (const f of PUBLIC_ROOT_DOCS) {
    if (isRegularNonSymlinkFile(path.join(root, f))) set.add(f);
  }
  for (const d of PUBLIC_DOC_DIRS) {
    for (const f of listMarkdownFiles(root, d, { recursive: true, skipRootSymlink: true })) {
      set.add(f);
    }
  }
  return [...set].sort();
}

function collectPrivateDocFiles(root) {
  const set = new Set();
  for (const f of PRIVATE_ROOT_DOCS) {
    const st = statSafe(path.join(root, f));
    if (st && st.isFile()) set.add(f);
  }
  for (const d of PRIVATE_RECURSIVE_DIRS) {
    for (const f of listMarkdownFiles(root, d, { recursive: true, skipRootSymlink: false })) {
      set.add(f);
    }
  }
  for (const d of PRIVATE_FLAT_DIRS) {
    for (const f of listMarkdownFiles(root, d, { recursive: false, skipRootSymlink: false })) {
      set.add(f);
    }
  }
  return [...set].sort();
}

function checkSpecBudgets(root, includePrivate) {
  const issues = [];
  const metrics = {};

  const checkLines = (rel, maxLines, { skipSymlink = true } = {}) => {
    const abs = path.join(root, rel);
    if (skipSymlink) {
      if (!isRegularNonSymlinkFile(abs)) return;
    } else {
      const st = statSafe(abs);
      if (!st || !st.isFile()) return;
    }
    const lines = countLines(fs.readFileSync(abs, 'utf8'));
    metrics[rel] = { lines, maxLines };
    if (lines > maxLines) issues.push(`${rel}: ${lines} lines > ${maxLines} line budget`);
  };

  const checkBytes = (rel, maxBytes, { skipSymlink = true } = {}) => {
    const abs = path.join(root, rel);
    let size;
    if (skipSymlink) {
      const lst = lstatSafe(abs);
      if (!lst || lst.isSymbolicLink() || !lst.isFile()) return;
      size = lst.size;
    } else {
      const st = statSafe(abs);
      if (!st || !st.isFile()) return;
      size = st.size;
    }
    metrics[rel] = { bytes: size, maxBytes };
    if (size > maxBytes) {
      issues.push(
        `${rel}: ${(size / 1024).toFixed(1)} KiB > ${(maxBytes / 1024).toFixed(1)} KiB budget`,
      );
    }
  };

  // Public architecture budgets (always enforced)
  checkLines('docs/architecture/architecture-map.md', ARCH_MAP_MAX_LINES, { skipSymlink: true });
  checkLines('docs/architecture/capability-inventory.md', CAPABILITY_INVENTORY_MAX_LINES, {
    skipSymlink: true,
  });
  for (const rel of listMarkdownFiles(root, 'docs/architecture/modules', {
    recursive: false,
    skipRootSymlink: true,
  })) {
    checkLines(rel, MODULE_SPEC_MAX_LINES, { skipSymlink: true });
  }
  checkLines('docs/architecture/code-standards.md', CODE_STANDARDS_MAX_LINES, {
    skipSymlink: true,
  });
  checkBytes('docs/architecture/README.md', INDEX_MAX_BYTES, { skipSymlink: true });

  // Private workspace budgets (only when mounted and not --public-only)
  if (includePrivate) {
    for (const rel of listMarkdownFiles(root, '.trellis/spec/common', {
      recursive: false,
      skipRootSymlink: false,
    })) {
      checkLines(rel, COMMON_SPEC_MAX_LINES, { skipSymlink: false });
    }
    checkBytes(PRIVATE_MARKER, INDEX_MAX_BYTES, { skipSymlink: false });
  }

  return { issues, metrics };
}

function resolveTarget(resolved, realRoot, resolveCache) {
  let cached = resolveCache.get(resolved);
  if (cached !== undefined) return cached;
  if (!fs.existsSync(resolved)) {
    cached = { exists: false, insideRoot: false };
    resolveCache.set(resolved, cached);
    return cached;
  }
  try {
    const realTarget = fs.realpathSync(resolved);
    cached = { exists: true, insideRoot: isInsideRealRoot(realTarget, realRoot) };
  } catch {
    cached = { exists: false, insideRoot: false };
  }
  resolveCache.set(resolved, cached);
  return cached;
}

function checkMarkdownLinks(root, realRoot, relFile, resolveCache, enforceBoundary) {
  const absFile = path.join(root, relFile);
  const dir = path.dirname(absFile);
  const text = fs.readFileSync(absFile, 'utf8');
  if (!text.includes('](')) return { broken: [], boundary: [] };

  const lines = text.split(/\r?\n/);
  const broken = [];
  const boundary = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (/^\s*(?:```|~~~)/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !raw.includes('](')) continue;
    const line = raw.replace(/`[^`]*`/g, '');
    MD_LINK_RE.lastIndex = 0;
    let m;
    while ((m = MD_LINK_RE.exec(line)) !== null) {
      let target = m[1].trim();
      target =
        target.startsWith('<') && target.endsWith('>')
          ? target.slice(1, -1).trim()
          : target.split(/\s+/)[0];
      const ignoredRe = enforceBoundary ? PUBLIC_IGNORED_TARGET_RE : PRIVATE_IGNORED_TARGET_RE;
      if (!target || target.startsWith('#') || ignoredRe.test(target)) continue;
      if (enforceBoundary && LOCAL_ABSOLUTE_LINK_RE.test(target)) {
        boundary.push({ file: relFile, line: i + 1, target });
        continue;
      }
      const cleanPath = target.split('#')[0].split('?')[0];
      if (!cleanPath) continue;
      let decoded = cleanPath;
      try {
        decoded = decodeURIComponent(cleanPath);
      } catch {
        /* keep raw */
      }
      const resolved = decoded.startsWith('/')
        ? path.join(root, decoded.slice(1))
        : path.resolve(dir, decoded);
      const status = resolveTarget(resolved, realRoot, resolveCache);
      if (!status.exists) {
        broken.push({ file: relFile, line: i + 1, target });
      } else if (enforceBoundary && !status.insideRoot) {
        boundary.push({ file: relFile, line: i + 1, target });
      }
    }
  }
  return { broken, boundary };
}

export function runDocsHygiene(options = {}) {
  const startedAt = Date.now();
  const root = options.root ? path.resolve(options.root) : ROOT;
  const realRoot = fs.realpathSync(root);
  const publicOnly = Boolean(options.publicOnly);
  const hasPrivateMount = fs.existsSync(path.join(root, PRIVATE_MARKER));
  const includePrivate = !publicOnly && hasPrivateMount;

  const budgets = checkSpecBudgets(root, includePrivate);
  const publicFiles = collectPublicDocFiles(root);
  const privateFiles = includePrivate ? collectPrivateDocFiles(root) : [];
  const resolveCache = new Map();
  const brokenLinks = [];
  const boundaryViolations = [];

  for (const rel of publicFiles) {
    const res = checkMarkdownLinks(root, realRoot, rel, resolveCache, true);
    brokenLinks.push(...res.broken);
    boundaryViolations.push(...res.boundary);
  }
  for (const rel of privateFiles) {
    const res = checkMarkdownLinks(root, realRoot, rel, resolveCache, false);
    brokenLinks.push(...res.broken);
  }

  return {
    passed:
      budgets.issues.length === 0 && brokenLinks.length === 0 && boundaryViolations.length === 0,
    mode: includePrivate ? 'public+private' : 'public-only',
    elapsedMs: Date.now() - startedAt,
    scannedFiles: publicFiles.length + privateFiles.length,
    publicFiles: publicFiles.length,
    privateFiles: privateFiles.length,
    budgetIssues: budgets.issues,
    metrics: budgets.metrics,
    brokenLinks,
    boundaryViolations,
  };
}

const isMainEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === __filename;
  }
})();

if (isMainEntry) {
  const publicOnly = process.argv.includes('--public-only');
  const res = runDocsHygiene({ publicOnly });
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.passed) {
    console.log(
      `[docs-hygiene] PASS (${res.scannedFiles} active docs [${res.mode}] in ${res.elapsedMs}ms): 0 budget violations, 0 broken links, 0 boundary violations.`,
    );
  } else {
    console.error(
      `[docs-hygiene] FAIL (${res.scannedFiles} active docs [${res.mode}] in ${res.elapsedMs}ms):`,
    );
    for (const b of res.budgetIssues) console.error(`  - [budget] ${b}`);
    for (const l of res.brokenLinks) {
      console.error(`  - [broken-link] ${l.file}:${l.line} -> ${l.target}`);
    }
    for (const v of res.boundaryViolations) {
      console.error(`  - [private-boundary-link] ${v.file}:${v.line} -> ${v.target}`);
    }
  }
  process.exitCode = res.passed ? 0 : 1;
}
