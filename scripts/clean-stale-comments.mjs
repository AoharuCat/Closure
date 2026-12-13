#!/usr/bin/env node
/**
 * Closure 0.5.0 — AST-Safe Stale Comment Cleaner (`scripts/clean-stale-comments.mjs`)
 *
 * Uses the installed TypeScript compiler (`ts.createSourceFile` + `ts.createScanner`) —
 * NEVER raw regex over raw source text — so string literals, template literals, JSX text,
 * and regex literals are 100% immune to corruption.
 *
 * Strips ONLY:
 *   1. Stale process-archaeology comments (`Wave N`, `Round N`, `CR-#N`, `P0-N`..`P2-N`, `Story X.Y`, `09-XX` changelog tags)
 *   2. Giant ASCII separator banners (`// ========...`, `// --------...`, `// ════════...`, `// ────────...`)
 *   3. Commented-out dead code blocks
 *   4. Trivial narrating comments (`// increment counter`, `// return result`, etc.)
 *
 * Strictly PRESERVES:
 *   - All JSDoc comments (`/** ... *\/`)
 *   - Compiler / linter / test / bundler directives (`@ts-expect-error`, `@ts-ignore`, `eslint-*`,
 *     `vitest-*`, `@vite-ignore`, `istanbul`, `c8`, `v8 ignore`, `i18n-guard-allow`, `prettier-ignore`)
 *   - URLs (`http://`, `https://`) and license / copyright headers
 *   - Security, Fail-Closed, concurrency, and platform invariant comments
 *
 * Options:
 *   --dry-run          Report removable comments without writing files
 *   --verify-tokens    Re-parse BEFORE & AFTER with TypeScript and assert 100% bit-identical
 *                      non-comment token stream (always enforced before writing; also usable standalone)
 *   --check-diff       Scan ONLY added lines in modified/new prod TS/TSX files via TS scanner and fail
 *                      with exact `file:line` if new `Wave N` / `Round N` / `CR-#N` archaeology comments are added
 *   --staged           With `--check-diff`, inspect staged index diff (pre-commit mode) instead of working tree vs HEAD
 *   --json             Emit JSON report to stdout
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const requireFromAgent = createRequire(
  path.join(REPO_ROOT, 'apps', 'desktop', 'agent', 'package.json'),
);
const ts = requireFromAgent('typescript');

const DEFAULT_FIRST_PASS_FILES = [
  'apps/desktop/agent/src/types.ts',
  'apps/desktop/agent/src/nodes/chapter-nodes.ts',
  'apps/desktop/agent/src/runtime/chainRunner.ts',
  'apps/desktop/client/shell/main/sync/localProjectRepository.ts',
  'apps/desktop/client/shell/main/fs/sourceObserver.ts',
];

const DIRECTIVE_RE =
  /(?:@ts-expect-error|@ts-ignore|@ts-nocheck|@ts-check|eslint-disable|eslint-enable|eslint\b|biome-ignore|prettier-ignore|vitest-environment|@vitest-|@vite-ignore|istanbul\s+ignore|c8\s+ignore|v8\s+ignore|i18n-guard-allow|webpack|NOSONAR|SPDX-License-Identifier|Copyright\b|Licensed under|MIT License|Apache License|https?:\/\/|#region\b|#endregion\b)/i;

const SECURITY_OR_INVARIANT_RE =
  /(?:\bfail[- ]?closed\b|\bfail[- ]?loud\b|\bsecurity\b|\binvariant\b|\bsandbox\b|\b00000\b|\br18\b|\badult_only\b|\bsecret\b|\bvault\b|\bssrf\b|\bcsrf\b|\bxss\b|\bsymlink\b|\bpathGuard\b|\btraversal\b|\btoctou\b|\bdeadlock\b|\batomic\b|\bmutex\b|\bwin32\b|\bdarwin\b|\bmacos\b|\blinux\b|\bntfs\b|\bdo not\b|\bnever\b|\bmust\b|\bwarning\b|\bimportant\b|\bworkaround\b|\bquirk\b|红线|防逃逸|双轨|沙盒|只读|越界|安全|原子|死锁|不变量|竞态|严禁|绝不|防注入|防泄露|防污染|软链)/i;

const GIANT_BANNER_RE = /^[ \t]*(?:\/\/|\/\*)[ \t]*[=\-─═*#~_]{12,}[ \t]*(?:\*\/)?[ \t]*$/;

const ARCHAEOLOGY_RE =
  /(?:\bWave\s+\d+[A-Za-z0-9-]*\b|\bRound\s+\d+\b|\bCR-#?\d+[A-Za-z0-9-]*\b|\bCR-[A-Z0-9][A-Z0-9-]*\b|CR\s*批|\bP[0-2]-\d+\b|\bStory\s+\d+\.\d+\b|\bEpic\s*\d+\b|\bBMad\s+CR\b|\bdogfood\s+T\d+\b|\bMR-\d+\b|\b(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?:\s*子\d+|-[a-z])|\bW\d+[a-z]?\b(?=[^a-zA-Z0-9]|$)|(?:202[5-7]-\d{2}-\d{2})|\bdesign\s*§|\bimplement\.md\b|\bStep\s+\d+\.\d+\b)/;

const DIFF_ARCHAEOLOGY_RE =
  /(?:\bWave\s+\d+[A-Za-z0-9-]*\b|\bRound\s+\d+\b|\bCR-#\d+[A-Za-z0-9-]*\b)/;

const DIFF_SKIP_PATH_RE =
  /(?:^|\/)(?:node_modules|dist|out|release|portable|coverage|\.git|\.turbo|\.vite|\.trellis|tmp-profiles|closure-stable|NovelAIPromptStudio|vendor|test|tests|__tests__|__mocks__|fixtures|__fixtures__|e2e)\//;

const DEAD_CODE_LINE_RE =
  /^[ \t]*\/\/[ \t]*(?:(?:const|let|var|return|throw|await|import|export|function|class|interface|type)\s+\w+|if\s*\(|for\s*\(|while\s*\(|switch\s*\(|console\.(?:log|debug|info|warn|error)\(|[a-zA-Z_$][\w$.]*\([^)]*\)\s*;|\}\s*(?:else|catch|finally)?\s*\{?|\]\s*;|\)\s*;)[ \t]*$/;

const TRIVIAL_NARRATING_RE =
  /^[ \t]*\/\/[ \t]*(?:increment\s+(?:the\s+)?counter|decrement\s+(?:the\s+)?counter|return\s+(?:the\s+)?result|return\s+(?:the\s+)?value|return\s+early|initialize\s+\w+|loop\s+through\s+\w+|iterate\s+over\s+\w+|check\s+if\s+\w+\s+is\s+(?:null|undefined|empty)|set\s+\w+\s+to\s+\w+|update\s+(?:the\s+)?\w+|create\s+(?:a\s+new\s+)?\w+)[.! ]*$/i;

function logProgress(msg) {
  process.stderr.write(`[clean-stale-comments] ${msg}\n`);
}

function scriptKindFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * Extract the complete non-comment, non-whitespace token stream across the entire file
 * using TypeScript's real parser + scanner (template literals, JSX, and regexes are
 * tokenized accurately without premature termination).
 */
export function extractNonCommentTokenStream(sourceText, filePath = 'file.ts') {
  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    scriptKindFor(filePath),
  );
  const tokens = [];
  const visit = (node) => {
    const childCount = node.getChildCount(sf);
    if (childCount === 0) {
      if (node.kind !== ts.SyntaxKind.EndOfFileToken) {
        tokens.push(`${node.kind}:${node.getText(sf)}`);
      }
      return;
    }
    const children = node.getChildren(sf);
    for (let i = 0; i < children.length; i += 1) {
      visit(children[i]);
    }
  };
  visit(sf);
  return tokens;
}

export function verifyTokenStreamIdentical(beforeText, afterText, filePath = 'file.ts') {
  const before = extractNonCommentTokenStream(beforeText, filePath);
  const after = extractNonCommentTokenStream(afterText, filePath);
  if (before.length !== after.length) {
    return {
      ok: false,
      reason: `token count mismatch: before=${before.length} after=${after.length}`,
      beforeCount: before.length,
      afterCount: after.length,
    };
  }
  for (let i = 0; i < before.length; i += 1) {
    if (before[i] !== after[i]) {
      return {
        ok: false,
        reason: `token mismatch at index ${i}: before=${JSON.stringify(before[i])} after=${JSON.stringify(after[i])}`,
        beforeCount: before.length,
        afterCount: after.length,
      };
    }
  }
  return { ok: true, beforeCount: before.length, afterCount: after.length };
}

function collectAstCommentTokens(sourceText, filePath) {
  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    scriptKindFor(filePath),
  );
  const seen = new Map();
  const recordRanges = (ranges) => {
    if (!ranges) return;
    for (const r of ranges) {
      const key = `${r.pos}:${r.end}`;
      if (!seen.has(key)) {
        seen.set(key, {
          kind: r.kind,
          start: r.pos,
          end: r.end,
          text: sourceText.slice(r.pos, r.end),
        });
      }
    }
  };
  const visit = (node) => {
    recordRanges(ts.getLeadingCommentRanges(sourceText, node.pos));
    recordRanges(ts.getTrailingCommentRanges(sourceText, node.end));
    const children = node.getChildren(sf);
    for (let i = 0; i < children.length; i += 1) {
      visit(children[i]);
    }
  };
  visit(sf);

  // Also scan trailing trivia before EOF using ts.createScanner in case trailing file comments exist
  const eofScanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    sourceText,
  );
  eofScanner.setTextPos(sf.endOfFileToken.pos);
  while (eofScanner.getTextPos() < sourceText.length) {
    const k = eofScanner.scan();
    if (k === ts.SyntaxKind.EndOfFileToken) break;
    if (k === ts.SyntaxKind.SingleLineCommentTrivia || k === ts.SyntaxKind.MultiLineCommentTrivia) {
      const start = eofScanner.getTokenPos();
      const end = eofScanner.getTextPos();
      const key = `${start}:${end}`;
      if (!seen.has(key)) {
        seen.set(key, { kind: k, start, end, text: sourceText.slice(start, end) });
      }
    }
  }

  return [...seen.values()].sort((a, b) => a.start - b.start);
}

function isJsDocComment(rawText) {
  return (
    rawText.startsWith('/**') &&
    !/^\/\*{3,}\/$/.test(rawText.trim()) &&
    !/^\/\*{3,}\s*$/.test(rawText.split(/\r?\n/)[0])
  );
}

function shouldPreserveText(rawText) {
  if (isJsDocComment(rawText)) return true;
  if (DIRECTIVE_RE.test(rawText)) return true;
  if (SECURITY_OR_INVARIANT_RE.test(rawText)) return true;
  return false;
}

function classifyBlock(tokens) {
  const combined = tokens.map((t) => t.text).join('\n');
  if (tokens.some((t) => shouldPreserveText(t.text))) return null;

  if (tokens.length === 1) {
    const tok = tokens[0];
    const trimmed = tok.text.trim();
    const isMulti = tok.kind === ts.SyntaxKind.MultiLineCommentTrivia;
    if (GIANT_BANNER_RE.test(trimmed)) return 'banner';
    if (!isMulti && TRIVIAL_NARRATING_RE.test(trimmed)) return 'narrating';
    if (ARCHAEOLOGY_RE.test(trimmed)) return 'archaeology';
    if (isMulti) {
      const innerLines = trimmed
        .replace(/^\/\*/, '')
        .replace(/\*\/$/, '')
        .split(/\r?\n/)
        .map((l) => l.replace(/^[ \t]*\*?[ \t]?/, '').trim())
        .filter(Boolean);
      if (
        innerLines.length >= 2 &&
        innerLines.every((l) =>
          /^(?:(?:const|let|var|return|throw|await|import|export|function|if|for|while)\b|[a-zA-Z_$][\w$.]*\([^)]*\)\s*;?|[{}[\]();,]+)$/.test(
            l,
          ),
        )
      ) {
        return 'dead-code';
      }
    }
    return null;
  }

  // Multi-line contiguous `//` block
  const allBanners = tokens.every((t) => GIANT_BANNER_RE.test(t.text.trim()));
  if (allBanners) return 'banner';

  const nonEmpty = tokens.filter((t) => t.text.trim() !== '//');
  if (nonEmpty.length >= 2 && nonEmpty.every((t) => DEAD_CODE_LINE_RE.test(t.text.trim()))) {
    return 'dead-code';
  }

  // Only strip a multi-line archaeology block when the header (first non-banner line) has an explicit archaeology tag
  const firstContent = nonEmpty.find((t) => !GIANT_BANNER_RE.test(t.text.trim()));
  if (
    firstContent &&
    ARCHAEOLOGY_RE.test(firstContent.text) &&
    !SECURITY_OR_INVARIANT_RE.test(combined)
  ) {
    return 'archaeology';
  }

  return null;
}

/**
 * Group contiguous standalone `//` lines into blocks, classify each block/comment,
 * and return cleanly edited source text.
 */
export function cleanStaleCommentsInSource(sourceText, filePath = 'file.ts') {
  const commentTokens = collectAstCommentTokens(sourceText, filePath);

  const lineStartOf = (pos) => {
    const idx = sourceText.lastIndexOf('\n', pos - 1);
    return idx === -1 ? 0 : idx + 1;
  };
  const lineEndOf = (pos) => {
    const idx = sourceText.indexOf('\n', pos);
    return idx === -1 ? sourceText.length : idx + 1;
  };
  const isStandaloneLine = (tok) => {
    const ls = lineStartOf(tok.start);
    const le = lineEndOf(tok.end);
    return (
      /^[ \t]*$/.test(sourceText.slice(ls, tok.start)) &&
      /^[ \t]*(?:\r?\n)?$/.test(sourceText.slice(tok.end, le))
    );
  };

  // Partition into contiguous standalone `//` blocks vs individual inline/multiline comments
  const groups = [];
  let i = 0;
  while (i < commentTokens.length) {
    const tok = commentTokens[i];
    if (tok.kind === ts.SyntaxKind.SingleLineCommentTrivia && isStandaloneLine(tok)) {
      const block = [tok];
      let j = i + 1;
      while (j < commentTokens.length) {
        const prev = commentTokens[j - 1];
        const curr = commentTokens[j];
        if (
          curr.kind === ts.SyntaxKind.SingleLineCommentTrivia &&
          isStandaloneLine(curr) &&
          /^\r?\n[ \t]*$/.test(sourceText.slice(prev.end, curr.start))
        ) {
          block.push(curr);
          j += 1;
        } else {
          break;
        }
      }
      groups.push({ standalone: true, tokens: block });
      i = j;
    } else {
      groups.push({ standalone: isStandaloneLine(tok), tokens: [tok] });
      i += 1;
    }
  }

  const removals = [];
  const counts = { banner: 0, archaeology: 0, 'dead-code': 0, narrating: 0 };

  for (const group of groups) {
    const category = classifyBlock(group.tokens);
    if (category) {
      counts[category] += group.tokens.length;
      const first = group.tokens[0];
      const last = group.tokens[group.tokens.length - 1];
      if (group.standalone) {
        removals.push({
          start: lineStartOf(first.start),
          end: lineEndOf(last.end),
          commentCount: group.tokens.length,
          category,
        });
      } else if (first.kind === ts.SyntaxKind.SingleLineCommentTrivia) {
        let stripStart = first.start;
        while (
          stripStart > 0 &&
          (sourceText[stripStart - 1] === ' ' || sourceText[stripStart - 1] === '\t')
        ) {
          stripStart -= 1;
        }
        removals.push({
          start: stripStart,
          end: first.end,
          commentCount: 1,
          category,
        });
      }
      continue;
    }

    // Even inside a kept multi-line block, strip pure giant ASCII separator banner lines
    if (group.standalone && group.tokens.length > 1) {
      for (const tok of group.tokens) {
        if (!shouldPreserveText(tok.text) && GIANT_BANNER_RE.test(tok.text.trim())) {
          counts.banner += 1;
          removals.push({
            start: lineStartOf(tok.start),
            end: lineEndOf(tok.end),
            commentCount: 1,
            category: 'banner',
          });
        }
      }
    }
  }

  if (removals.length === 0) {
    return {
      changed: false,
      output: sourceText,
      removedComments: 0,
      removedLines: 0,
      counts,
    };
  }

  removals.sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  let removedComments = 0;
  for (const r of removals) {
    if (r.start < cursor) continue;
    out += sourceText.slice(cursor, r.start);
    cursor = r.end;
    removedComments += r.commentCount;
  }
  out += sourceText.slice(cursor);

  const eol = sourceText.includes('\r\n') ? '\r\n' : '\n';
  const collapsed = out.replace(/(?:\r?\n){3,}/g, `${eol}${eol}`);
  const beforeLines = sourceText.split(/\r?\n/).length;
  const afterLines = collapsed.split(/\r?\n/).length;

  return {
    changed: collapsed !== sourceText,
    output: collapsed,
    removedComments,
    removedLines: Math.max(0, beforeLines - afterLines),
    counts,
  };
}

function isProdTsFileForDiff(relPath) {
  const norm = relPath.replace(/\\/g, '/');
  if (!norm.startsWith('packages/') && !norm.startsWith('apps/')) return false;
  if (!/\.(?:ts|tsx|mts|cts)$/.test(norm) || norm.endsWith('.d.ts')) return false;
  if (DIFF_SKIP_PATH_RE.test(norm) || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(norm)) return false;
  return true;
}

function parseUnifiedDiffAddedLines(diffText) {
  const addedByFile = new Map();
  let currentFile = null;
  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith('+++ ')) {
      const target = rawLine.slice(4).trim();
      if (target === '/dev/null') {
        currentFile = null;
      } else {
        const clean = target.startsWith('b/') ? target.slice(2) : target;
        currentFile = isProdTsFileForDiff(clean) ? clean : null;
      }
      continue;
    }
    if (!currentFile) continue;
    const hunk = rawLine.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (!hunk) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    if (count <= 0) continue;
    let set = addedByFile.get(currentFile);
    if (!set) {
      set = new Set();
      addedByFile.set(currentFile, set);
    }
    for (let ln = start; ln < start + count; ln += 1) {
      set.add(ln);
    }
  }
  return addedByFile;
}

/**
 * Scan ONLY added lines in `sourceText` using TypeScript's real comment AST/scanner
 * (immune to string literals, template literals, JSX text, and regexes) and flag any
 * newly added `Wave N` / `Round N` / `CR-#N` archaeology comments with exact `file:line`.
 */
export function findDiffArchaeologyViolations(relPath, sourceText, addedLineSet) {
  if (!DIFF_ARCHAEOLOGY_RE.test(sourceText)) return [];
  const lines = sourceText.split(/\r?\n/);
  let anyAddedMatches = false;
  for (const ln of addedLineSet) {
    if (DIFF_ARCHAEOLOGY_RE.test(lines[ln - 1] ?? '')) {
      anyAddedMatches = true;
      break;
    }
  }
  if (!anyAddedMatches) return [];

  const sf = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(relPath),
  );
  const comments = collectAstCommentTokens(sourceText, relPath);
  const violations = [];
  const reportedLines = new Set();

  for (const tok of comments) {
    if (!DIFF_ARCHAEOLOGY_RE.test(tok.text)) continue;
    if (DIRECTIVE_RE.test(tok.text)) continue;
    const startLine = sf.getLineAndCharacterOfPosition(tok.start).line + 1;
    const commentLines = tok.text.split(/\r?\n/);
    for (let offset = 0; offset < commentLines.length; offset += 1) {
      const lineNo = startLine + offset;
      if (!addedLineSet.has(lineNo) || reportedLines.has(lineNo)) continue;
      const seg = commentLines[offset];
      const match = seg.match(DIFF_ARCHAEOLOGY_RE);
      if (match) {
        reportedLines.add(lineNo);
        violations.push({
          file: relPath,
          line: lineNo,
          tag: match[0],
          text: seg.trim().slice(0, 140),
        });
      }
    }
  }

  return violations.sort((a, b) => a.line - b.line);
}

function runCheckDiff(opts) {
  const startedAt = Date.now();
  const gitBaseArgs = ['-c', 'core.quotepath=false', '-c', 'core.safecrlf=false'];
  const diffArgs = opts.staged
    ? [
        ...gitBaseArgs,
        'diff',
        '--cached',
        '-w',
        '--unified=0',
        '--diff-filter=ACMR',
        '--',
        'packages',
        'apps',
      ]
    : [
        ...gitBaseArgs,
        'diff',
        'HEAD',
        '-w',
        '--unified=0',
        '--diff-filter=ACMR',
        '--',
        'packages',
        'apps',
      ];

  const diffOut = execFileSync('git', diffArgs, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 128 * 1024 * 1024,
  });
  const addedByFile = parseUnifiedDiffAddedLines(diffOut);

  // In working-tree mode, also include untracked new prod TS/TSX files (all lines count as added)
  if (!opts.staged) {
    const untrackedOut = execFileSync(
      'git',
      [...gitBaseArgs, 'ls-files', '--others', '--exclude-standard', '--', 'packages', 'apps'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    for (const rawRel of untrackedOut.split(/\r?\n/)) {
      const rel = rawRel.trim();
      if (!rel || !isProdTsFileForDiff(rel) || addedByFile.has(rel)) continue;
      addedByFile.set(rel, null); // null signals "all lines are new"
    }
  }

  const violations = [];
  let checkedFiles = 0;
  for (const [relPath, addedSetOrNull] of addedByFile.entries()) {
    let sourceText;
    if (opts.staged) {
      try {
        sourceText = execFileSync('git', [...gitBaseArgs, 'show', `:${relPath}`], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          maxBuffer: 16 * 1024 * 1024,
        });
      } catch {
        continue;
      }
    } else {
      const fullPath = path.join(REPO_ROOT, relPath);
      if (!fs.existsSync(fullPath)) continue;
      sourceText = fs.readFileSync(fullPath, 'utf8');
    }
    checkedFiles += 1;
    let addedSet = addedSetOrNull;
    if (addedSet === null) {
      const lineCount = sourceText.length === 0 ? 0 : sourceText.split(/\r?\n/).length;
      addedSet = new Set();
      for (let ln = 1; ln <= lineCount; ln += 1) addedSet.add(ln);
    }
    violations.push(...findDiffArchaeologyViolations(relPath, sourceText, addedSet));
  }

  const summary = {
    mode: 'check-diff',
    staged: opts.staged,
    ok: violations.length === 0,
    elapsedMs: Date.now() - startedAt,
    checkedFiles,
    violationCount: violations.length,
    violations,
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else if (summary.ok) {
    process.stdout.write(
      `[clean-stale-comments] PASS (--check-diff${opts.staged ? ' --staged' : ''}, ${checkedFiles} file(s) in ${summary.elapsedMs}ms): 0 new archaeology comments.\n`,
    );
  } else {
    process.stderr.write(
      `[clean-stale-comments] FAIL (--check-diff${opts.staged ? ' --staged' : ''}, ${checkedFiles} file(s) in ${summary.elapsedMs}ms): ${violations.length} new archaeology comment(s) added:\n`,
    );
    for (const v of violations) {
      process.stderr.write(`  - ${v.file}:${v.line} [${v.tag}] ${v.text}\n`);
    }
  }

  process.exit(summary.ok ? 0 : 1);
}

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    verifyTokens: false,
    checkDiff: false,
    staged: false,
    json: false,
    files: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--verify-tokens') opts.verifyTokens = true;
    else if (arg === '--check-diff') opts.checkDiff = true;
    else if (arg === '--staged') opts.staged = true;
    else if (arg === '--json') opts.json = true;
    else if (!arg.startsWith('--')) opts.files.push(arg);
  }
  if (!opts.checkDiff && opts.files.length === 0) {
    opts.files = [...DEFAULT_FIRST_PASS_FILES];
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.checkDiff) {
    runCheckDiff(opts);
    return;
  }
  const startedAt = Date.now();
  const reports = [];
  let totalRemovedComments = 0;
  let totalRemovedLines = 0;
  let tokenFailures = 0;

  for (const relOrAbs of opts.files) {
    const fullPath = path.resolve(REPO_ROOT, relOrAbs);
    const relPath = path.relative(REPO_ROOT, fullPath).split(path.sep).join('/');
    if (!fs.existsSync(fullPath)) {
      logProgress(`SKIP missing file: ${relPath}`);
      reports.push({ file: relPath, ok: false, error: 'file-not-found' });
      tokenFailures += 1;
      continue;
    }

    const beforeText = fs.readFileSync(fullPath, 'utf8');
    const cleaned = cleanStaleCommentsInSource(beforeText, fullPath);
    const tokenCheck = verifyTokenStreamIdentical(beforeText, cleaned.output, fullPath);

    if (!tokenCheck.ok) {
      tokenFailures += 1;
      logProgress(`FAIL token-verify ${relPath}: ${tokenCheck.reason}`);
      reports.push({
        file: relPath,
        ok: false,
        tokenVerified: false,
        error: tokenCheck.reason,
      });
      continue;
    }

    if (cleaned.changed && !opts.dryRun) {
      fs.writeFileSync(fullPath, cleaned.output, 'utf8');
    }

    totalRemovedComments += cleaned.removedComments;
    totalRemovedLines += cleaned.removedLines;

    logProgress(
      `${opts.dryRun ? '[dry-run] ' : ''}${relPath}: -${cleaned.removedLines} lines (-${cleaned.removedComments} comments: arch=${cleaned.counts.archaeology}, banner=${cleaned.counts.banner}, dead=${cleaned.counts['dead-code']}, narr=${cleaned.counts.narrating}) | tokens=${tokenCheck.beforeCount} IDENTICAL`,
    );

    reports.push({
      file: relPath,
      ok: true,
      dryRun: opts.dryRun,
      changed: cleaned.changed,
      removedComments: cleaned.removedComments,
      removedLines: cleaned.removedLines,
      counts: cleaned.counts,
      tokenVerified: true,
      tokenCount: tokenCheck.beforeCount,
    });
  }

  const summary = {
    ok: tokenFailures === 0,
    dryRun: opts.dryRun,
    verifyTokens: opts.verifyTokens || true,
    elapsedMs: Date.now() - startedAt,
    filesProcessed: reports.length,
    totalRemovedComments,
    totalRemovedLines,
    tokenFailures,
    reports,
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    process.stdout.write(
      `\n=== clean-stale-comments${opts.dryRun ? ' (--dry-run)' : ''} [${summary.elapsedMs}ms] ===\n` +
        `Files: ${summary.filesProcessed} | Removed: ${summary.totalRemovedComments} comments (-${summary.totalRemovedLines} lines) | Token verification: ${summary.ok ? '100% IDENTICAL' : `FAILED (${tokenFailures})`}\n`,
    );
  }

  process.exit(summary.ok ? 0 : 1);
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isCli) {
  try {
    main();
  } catch (err) {
    process.stderr.write(
      `[clean-stale-comments] ERROR: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }
}
