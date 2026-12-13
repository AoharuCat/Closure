#!/usr/bin/env node
/**
 * Closure 0.5.0+ — Active Docs Hygiene & Spec Budget Gate (`scripts/check-docs-hygiene.mjs`)
 * Enforces active spec line/byte budgets & 0 broken relative Markdown links across active docs.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');

const INDEX_MAX_BYTES = 16 * 1024;
const ARCH_MAP_MAX_LINES = 180;
const MODULE_SPEC_MAX_LINES = 130;
const COMMON_SPEC_MAX_LINES = 110;

const IGNORED_TARGET_RE =
  /^(?:https?:|mailto:|file:|closure-ref:|sidecar:|conversation:|data:|tel:|\/?[A-Za-z]:\/)/i;
const MD_LINK_RE = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;

const toPosix = (p) => p.replace(/\\/g, '/');

function countLines(text) {
  if (!text.length) return 0;
  let n = 1;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n += 1;
  return n;
}

function listMarkdownFiles(relDir, recursive = true) {
  const absDir = path.join(ROOT, relDir);
  if (!fs.existsSync(absDir)) return [];
  const out = [];
  (function walk(dir, prefix) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (recursive && ent.name !== 'archive' && ent.name !== 'node_modules')
          walk(path.join(dir, ent.name), rel);
      } else if (ent.isFile() && ent.name.endsWith('.md')) out.push(rel);
    }
  })(absDir, toPosix(relDir));
  return out.sort();
}

function collectActiveDocFiles() {
  const set = new Set();
  for (const f of ['AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md', '.trellis/research/README.md']) {
    if (fs.existsSync(path.join(ROOT, f))) set.add(f);
  }
  for (const d of ['.trellis/spec', '_bmad-output/planning-artifacts']) {
    for (const f of listMarkdownFiles(d, true)) set.add(f);
  }
  for (const d of ['docs', 'docs/acceptance', 'docs/architecture']) {
    for (const f of listMarkdownFiles(d, false)) set.add(f);
  }
  return [...set].sort();
}

function checkSpecBudgets() {
  const issues = [];
  const metrics = {};
  const checkLines = (rel, maxLines) => {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) return;
    const lines = countLines(fs.readFileSync(abs, 'utf8'));
    metrics[rel] = { lines, maxLines };
    if (lines > maxLines) issues.push(`${rel}: ${lines} lines > ${maxLines} line budget`);
  };
  checkLines('.trellis/spec/architecture-map.md', ARCH_MAP_MAX_LINES);
  for (const rel of listMarkdownFiles('.trellis/spec/modules', false))
    checkLines(rel, MODULE_SPEC_MAX_LINES);
  for (const rel of listMarkdownFiles('.trellis/spec/common', false))
    checkLines(rel, COMMON_SPEC_MAX_LINES);
  const indexRel = '.trellis/spec/index.md';
  const indexAbs = path.join(ROOT, indexRel);
  if (fs.existsSync(indexAbs)) {
    const bytes = fs.statSync(indexAbs).size;
    metrics[indexRel] = { bytes, maxBytes: INDEX_MAX_BYTES };
    if (bytes > INDEX_MAX_BYTES)
      issues.push(`${indexRel}: ${(bytes / 1024).toFixed(1)} KiB > 16.0 KiB budget`);
  }
  return { issues, metrics };
}

function checkMarkdownLinks(relFile, existsCache) {
  const absFile = path.join(ROOT, relFile);
  const dir = path.dirname(absFile);
  const text = fs.readFileSync(absFile, 'utf8');
  if (!text.includes('](')) return [];
  const lines = text.split(/\r?\n/);
  const broken = [];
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
      if (!target || target.startsWith('#') || IGNORED_TARGET_RE.test(target)) continue;
      const cleanPath = target.split('#')[0].split('?')[0];
      if (!cleanPath) continue;
      let decoded = cleanPath;
      try {
        decoded = decodeURIComponent(cleanPath);
      } catch {
        /* keep raw */
      }
      const resolved = decoded.startsWith('/')
        ? path.join(ROOT, decoded.slice(1))
        : path.resolve(dir, decoded);
      let ok = existsCache.get(resolved);
      if (ok === undefined) {
        ok = fs.existsSync(resolved);
        existsCache.set(resolved, ok);
      }
      if (!ok) broken.push({ file: relFile, line: i + 1, target });
    }
  }
  return broken;
}

export function runDocsHygiene() {
  const startedAt = Date.now();
  const budgets = checkSpecBudgets();
  const activeFiles = collectActiveDocFiles();
  const existsCache = new Map();
  const brokenLinks = [];
  for (const rel of activeFiles) brokenLinks.push(...checkMarkdownLinks(rel, existsCache));
  return {
    passed: budgets.issues.length === 0 && brokenLinks.length === 0,
    elapsedMs: Date.now() - startedAt,
    scannedFiles: activeFiles.length,
    budgetIssues: budgets.issues,
    metrics: budgets.metrics,
    brokenLinks,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const res = runDocsHygiene();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.passed) {
    console.log(
      `[docs-hygiene] PASS (${res.scannedFiles} active docs in ${res.elapsedMs}ms): 0 budget violations, 0 broken links.`,
    );
  } else {
    console.error(`[docs-hygiene] FAIL (${res.scannedFiles} active docs in ${res.elapsedMs}ms):`);
    for (const b of res.budgetIssues) console.error(`  - [budget] ${b}`);
    for (const l of res.brokenLinks)
      console.error(`  - [broken-link] ${l.file}:${l.line} -> ${l.target}`);
  }
  process.exitCode = res.passed ? 0 : 1;
}
