#!/usr/bin/env node
/**
 * Closeout Docs-Sync Guard (`scripts/quality/check-closeout-sync.mjs`)
 *
 * Lightweight, zero-dependency check ensuring structural changes are accompanied
 * by matching architecture/inventory doc updates or a local tree-bound ack.
 *
 * Usage:
 *   node scripts/quality/check-closeout-sync.mjs --mode commit-msg --msg-file <path> [--json]
 *   node scripts/quality/check-closeout-sync.mjs --mode status [--json]
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(__filename), '../..');
const GIT_COMMON = ['-c', 'core.quotepath=false'];
const SMALL_DIFF_LINE_LIMIT = 15;
const MIN_ACK_REASON_CHARS = 6;
const CLOSEOUT_ACK_FILENAME = 'wf-closeout-ack.json';
const CLOSEOUT_ACK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DOCS_SYNC_ENV_VAR = 'CLOSURE_DOCS_SYNC_NA';

const TEST_PATH_RE = /(?:^|\/)(?:test|tests|fixtures)(?:\/|$)|\.test\.[^/]+$/i;
const DOC_OR_TWEAK_PATH_RE =
  /^(?:docs\/|\.trellis\/|changelog(?:[-.].+)?$)|(?:^|\/)locales\/|^apps\/desktop\/client\/ui\/src\/shared\/i18n\/|\.(?:md|mdx|txt|log|css)$/i;
const FEATURE_MAIN_VIEW_RE =
  /^apps\/desktop\/client\/ui\/src\/features\/(?:[^/]+\/[^/]+\.tsx|.+\/[^/]*(?:Page|View|Panel|Pane|Drawer|Modal|Dialog|Workbench|Arena|Studio|Editor)\.tsx)$/i;
const MERGE_OR_REVERT_RE = /^(?:Merge\b|Revert\b)/i;
const SCISSORS_LINE_RE = /^#\s*-+\s*>8\s*-+\s*$/;

const toPosix = (p) => p.replace(/\\/g, '/');

const isTestFile = (filePath) => TEST_PATH_RE.test(toPosix(filePath));
const isDocOrTweakFile = (filePath) => DOC_OR_TWEAK_PATH_RE.test(toPosix(filePath));

function getChangePaths(change) {
  const current = toPosix(change.path);
  if (change.code === 'R' && change.oldPath) {
    return [current, toPosix(change.oldPath)];
  }
  return [current];
}

function isFeatureMainView(change) {
  if (!change.isAddOrDeleteOrRename) return false;
  return getChangePaths(change).some((filePath) => {
    if (isTestFile(filePath) || /\.(?:spec|stories)\.tsx$/i.test(filePath)) return false;
    return FEATURE_MAIN_VIEW_RE.test(filePath);
  });
}

const CAPABILITY_PATHS_RE = [
  /^packages\/shared-contracts\/src\/ipc\/manifests\/[^/]+\.manifest\.ts$/,
  /^packages\/shared-contracts\/src\/ipc\/channelRegistry\.ts$/,
  /^apps\/desktop\/client\/shell\/main\/bootstrap\/mainFeatureModules\.ts$/,
  /^apps\/desktop\/agent\/src\/tool\/.+\.ts$/,
];

const ARCH_SPEC_PATHS_RE = [
  /^packages\/shared-contracts\/src\/contracts\/.+/,
  /^apps\/desktop\/client\/shell\/main\/db\/.+/,
  /^packages\/storage-engine\/src\/db\/.+/,
  /^apps\/desktop\/client\/shell\/main\/security\/.+/,
  /^packages\/shell-core\/src\/security\/.+/,
  /^apps\/desktop\/client\/shell\/main\/runtime\/deepInquiry\/.+/,
  /^packages\/creative-domains\/src\/runtime\/deepInquiry\/.+/,
  /^apps\/desktop\/agent\/src\/nodes\/.+/,
  /^apps\/desktop\/agent\/prompts\/[^/]+\.ya?ml$/,
];

export const SYNC_RULES = [
  {
    id: 'capability-inventory',
    label: '能力总账同步 (Capability Inventory)',
    recommendedDocs: ['docs/architecture/capability-inventory.md'],
    matchesTargetDoc: (filePath) =>
      toPosix(filePath) === 'docs/architecture/capability-inventory.md',
    matchesChange: (change) =>
      isFeatureMainView(change) ||
      getChangePaths(change).some(
        (p) => !isTestFile(p) && CAPABILITY_PATHS_RE.some((re) => re.test(p)),
      ),
  },
  {
    id: 'architecture-spec',
    label: '架构与契约文档同步 (Architecture / Spec)',
    recommendedDocs: [
      'docs/architecture/architecture-map.md',
      'docs/architecture/modules/0*.md',
      '.trellis/spec/**',
    ],
    matchesTargetDoc: (filePath) => {
      const p = toPosix(filePath);
      return (
        p === 'docs/architecture/architecture-map.md' ||
        /^docs\/architecture\/modules\/0[^/]*\.md$/.test(p) ||
        /^\.trellis\/spec\/.+/.test(p)
      );
    },
    matchesChange: (change) =>
      getChangePaths(change).some(
        (p) => !isTestFile(p) && ARCH_SPEC_PATHS_RE.some((re) => re.test(p)),
      ),
  },
];

function defaultRunGit(args, cwd) {
  return execFileSync('git', [...GIT_COMMON, ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function parseNameStatusZ(raw) {
  if (!raw) return [];
  const tokens = raw.split('\0');
  const changes = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];
    if (!status) continue;
    const code = status[0];
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i + 1] ?? '';
      const newPath = tokens[i + 2] ?? '';
      i += 2;
      if (newPath) {
        changes.push({
          status,
          code,
          oldPath: toPosix(oldPath),
          path: toPosix(newPath),
          isAddOrDelete: code === 'C',
          isAddOrDeleteOrRename: true,
        });
      }
      continue;
    }
    const filePath = tokens[i + 1] ?? '';
    i += 1;
    if (filePath) {
      changes.push({
        status,
        code,
        oldPath: null,
        path: toPosix(filePath),
        isAddOrDelete: code === 'A' || code === 'D',
        isAddOrDeleteOrRename: code === 'A' || code === 'D',
      });
    }
  }
  return changes;
}

export function parseNumstatZ(raw) {
  let added = 0;
  let deleted = 0;
  if (!raw) return { added, deleted, total: 0 };
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const rec = tokens[i];
    if (!rec) continue;
    const parts = rec.split('\t');
    if (parts.length < 3) continue;
    const addStr = parts[0];
    const delStr = parts[1];
    if (addStr !== '-' && Number.isFinite(Number(addStr))) added += Number(addStr);
    if (delStr !== '-' && Number.isFinite(Number(delStr))) deleted += Number(delStr);
    // Rename/copy records use an empty third field followed by oldPath and newPath tokens.
    if (parts[2] === '') {
      i += 2;
    }
  }
  return { added, deleted, total: added + deleted };
}

export function stripCommitComments(rawMessage) {
  if (!rawMessage) return '';
  const kept = [];
  for (const line of rawMessage.split(/\r?\n/)) {
    if (SCISSORS_LINE_RE.test(line)) break;
    if (line.startsWith('#')) continue;
    kept.push(line);
  }
  return kept.join('\n').trim();
}

const countNonWhitespaceChars = (t) => Array.from(String(t ?? '').replace(/\s+/g, '')).length;
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const makeAckResult = (overrides = {}) => ({
  valid: false,
  invalidAttempt: false,
  source: null,
  treeHash: '',
  reason: null,
  reasonLength: 0,
  error: null,
  ...overrides,
});

export function readLocalDocsSyncAck({
  repoRoot,
  treeHash = '',
  env = process.env,
  runGit = defaultRunGit,
  nowMs = Date.now(),
}) {
  let envErr = null;
  const rawEnv = typeof env?.[DOCS_SYNC_ENV_VAR] === 'string' ? env[DOCS_SYNC_ENV_VAR].trim() : '';
  if (rawEnv) {
    const len = countNonWhitespaceChars(rawEnv);
    if (len >= MIN_ACK_REASON_CHARS) {
      return makeAckResult({ valid: true, source: 'env', reason: rawEnv, reasonLength: len });
    }
    envErr = {
      invalidAttempt: true,
      source: 'env',
      reasonLength: len,
      error: 'env-reason-too-short',
    };
  }
  let gitCommonDir = '';
  let resolvedTree = treeHash;
  try {
    const rawDir = String(runGit(['rev-parse', '--git-common-dir'], repoRoot) ?? '').trim();
    if (rawDir) gitCommonDir = path.isAbsolute(rawDir) ? rawDir : path.resolve(repoRoot, rawDir);
    if (gitCommonDir && !resolvedTree) {
      resolvedTree = String(runGit(['write-tree'], repoRoot) ?? '').trim();
    }
  } catch {
    return makeAckResult(envErr ?? { error: 'git-probe-failed' });
  }
  if (!gitCommonDir || !resolvedTree) {
    return makeAckResult(envErr ?? { error: 'missing-git-metadata' });
  }
  const ackPath = path.join(gitCommonDir, CLOSEOUT_ACK_FILENAME);
  if (!existsSync(ackPath)) {
    return makeAckResult(envErr ?? { treeHash: resolvedTree, error: 'missing-ack-file' });
  }
  const fail = (error, reasonLength = 0) =>
    makeAckResult({
      invalidAttempt: true,
      source: 'ack-file',
      treeHash: resolvedTree,
      reasonLength,
      error,
    });
  let parsed;
  try {
    const raw = readFileSync(ackPath, 'utf8');
    parsed = raw.trim() ? JSON.parse(raw) : null;
  } catch {
    return fail('corrupted-ack');
  }
  if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed.entries)) {
    return fail('corrupted-ack');
  }
  if (!Object.hasOwn(parsed.entries, resolvedTree)) {
    return makeAckResult(envErr ?? { treeHash: resolvedTree, error: 'tree-mismatch' });
  }
  const rec = parsed.entries[resolvedTree];
  const item = isPlainObject(rec) ? rec.docsSync : null;
  if (!isPlainObject(item)) {
    return makeAckResult(envErr ?? { treeHash: resolvedTree, error: 'missing-docs-sync-entry' });
  }
  const reason = typeof item.reason === 'string' ? item.reason.trim() : '';
  const len = countNonWhitespaceChars(reason);
  const atMs = typeof item.at === 'string' ? Date.parse(item.at) : Number.NaN;
  if (!Number.isFinite(atMs) || nowMs - atMs > CLOSEOUT_ACK_MAX_AGE_MS) {
    return fail('ack-expired', len);
  }
  if (len < MIN_ACK_REASON_CHARS) return fail('ack-reason-too-short', len);
  return makeAckResult({
    valid: true,
    source: 'ack-file',
    treeHash: resolvedTree,
    reason,
    reasonLength: len,
  });
}

function getCommitSubject(rawMessage) {
  const clean = stripCommitComments(rawMessage);
  return clean ? clean.split(/\r?\n/, 1)[0].trim() : '';
}

export function evaluateCloseoutSync({
  changes,
  numstat = null,
  message = '',
  mode = 'status',
  localAck = null,
}) {
  const startedAt = Date.now();
  const safeChanges = Array.isArray(changes) ? changes : [];
  const totalLines = numstat ? numstat.total : 0;
  const addOrDeleteCount = safeChanges.filter((c) => c.isAddOrDelete).length;
  const subject = getCommitSubject(message);
  const resolvedAck = localAck ? makeAckResult(localAck) : makeAckResult();

  const buildResult = (overrides) => ({
    mode,
    ok: true,
    exempt: false,
    exemptReason: null,
    localAck: resolvedAck,
    triggeredRules: [],
    missingRules: [],
    stats: {
      stagedFiles: safeChanges.length,
      addOrDeleteFiles: addOrDeleteCount,
      addedLines: numstat ? numstat.added : 0,
      deletedLines: numstat ? numstat.deleted : 0,
      totalLines,
    },
    elapsedMs: Date.now() - startedAt,
    ...overrides,
  });

  if (safeChanges.length === 0) return buildResult({ exempt: true, exemptReason: 'empty-staging' });
  if (mode === 'commit-msg' && MERGE_OR_REVERT_RE.test(subject))
    return buildResult({ exempt: true, exemptReason: 'merge-or-revert' });
  if (safeChanges.every((c) => getChangePaths(c).every(isTestFile)))
    return buildResult({ exempt: true, exemptReason: 'tests-only' });
  if (safeChanges.every((c) => getChangePaths(c).every(isDocOrTweakFile)))
    return buildResult({ exempt: true, exemptReason: 'docs-or-tweaks-only' });

  const triggeredRules = [];
  const missingRules = [];
  const stagedPaths = safeChanges.map((c) => c.path);

  for (const rule of SYNC_RULES) {
    const matchedFiles = safeChanges.filter((c) => rule.matchesChange(c)).map((c) => c.path);
    if (matchedFiles.length === 0) continue;
    const syncedDocs = stagedPaths.filter((p) => rule.matchesTargetDoc(p));
    const entry = {
      id: rule.id,
      label: rule.label,
      matchedFiles,
      syncedDocs,
      recommendedDocs: rule.recommendedDocs,
    };
    triggeredRules.push(entry);
    if (syncedDocs.length === 0) missingRules.push(entry);
  }
  const isSmallDiff =
    triggeredRules.length === 0 &&
    numstat !== null &&
    totalLines <= SMALL_DIFF_LINE_LIMIT &&
    addOrDeleteCount === 0;
  if (isSmallDiff) return buildResult({ exempt: true, exemptReason: 'small-non-structural-diff' });
  if (missingRules.length === 0) return buildResult({ ok: true, triggeredRules, missingRules: [] });
  if (resolvedAck.valid) {
    const exemptReason = resolvedAck.source === 'env' ? 'local-env-ack' : 'local-tree-ack';
    return buildResult({ ok: true, exempt: true, exemptReason, triggeredRules, missingRules: [] });
  }
  return buildResult({ ok: false, triggeredRules, missingRules });
}

export function probeSiblingPrivateRepo(repoRoot, options = {}) {
  const runGit = options.runGit ?? defaultRunGit;
  const dirName = `${path.basename(repoRoot)}-private`;
  const siblingDir = path.resolve(repoRoot, '..', dirName);
  if (!existsSync(path.join(siblingDir, '.git'))) {
    return { exists: false, dirName, dirtyCount: 0 };
  }
  try {
    const out = runGit(['status', '--porcelain'], siblingDir);
    const dirtyCount = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean).length;
    return { exists: true, dirName, dirtyCount };
  } catch {
    return { exists: true, dirName, dirtyCount: 0 };
  }
}

export function parseCliArgs(args) {
  let mode = 'status';
  let msgFile = null;
  let json = false;
  let repoRoot = DEFAULT_REPO_ROOT;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const readVal = (flag) => (arg === flag ? (args[(i += 1)] ?? '') : arg.slice(flag.length + 1));
    if (arg === '--mode' || arg.startsWith('--mode=')) mode = readVal('--mode');
    else if (arg === '--msg-file' || arg.startsWith('--msg-file=')) msgFile = readVal('--msg-file');
    else if (arg === '--repo-root' || arg.startsWith('--repo-root='))
      repoRoot = path.resolve(readVal('--repo-root') || DEFAULT_REPO_ROOT);
    else if (arg === '--json') json = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  if (mode !== 'commit-msg' && mode !== 'status') {
    throw new Error(`无效 --mode: ${mode}（仅支持 commit-msg | status）`);
  }
  if (mode === 'commit-msg' && !msgFile) {
    throw new Error('--mode commit-msg 需要指定 --msg-file <path>');
  }
  return { mode, msgFile, json, repoRoot };
}

function formatFailure(result) {
  const lines = ['[closeout-sync] 结构性改动缺少对应文档同步：'];
  for (const rule of result.missingRules) {
    const sample = rule.matchedFiles.slice(0, 5).join(', ');
    const more = rule.matchedFiles.length > 5 ? ` 等 ${rule.matchedFiles.length} 个文件` : '';
    lines.push(`  - 规则 [${rule.id}] ${rule.label}`);
    lines.push(`    触发文件：${sample}${more}`);
    lines.push(`    请暂存任一目标文档：${rule.recommendedDocs.join(' | ')}`);
  }
  const ack = result.localAck;
  if (ack?.error === 'corrupted-ack') {
    lines.push(`  - 本地 ${CLOSEOUT_ACK_FILENAME} 损坏或格式无效，已按 fail-closed 拦截。`);
  } else if (ack?.error === 'ack-expired') {
    lines.push(`  - 本地 ${CLOSEOUT_ACK_FILENAME} 对应记录已过期或时间戳无效，请重新确认。`);
  } else if (ack?.error === 'ack-reason-too-short' || ack?.error === 'env-reason-too-short') {
    lines.push(
      `  - 本地免检确认理由去空白后仅 ${ack.reasonLength} 字符，要求 >= ${MIN_ACK_REASON_CHARS} 字符。`,
    );
  }
  lines.push(
    '  若确属无需同步文档的内部调整，请在本地执行免检确认（禁在公开提交说明中写入内部尾巴，勿使用 --no-verify）：',
    `    wf closeout-ack --docs-sync "<>=${MIN_ACK_REASON_CHARS}个非空白字符具体理由>"`,
    `  或在本地/CI 环境中设置 ${DOCS_SYNC_ENV_VAR}="<>=${MIN_ACK_REASON_CHARS}个非空白字符具体理由>"`,
  );
  return lines.join('\n');
}

export function runCli(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(`[closeout-sync] ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const rawNameStatus = defaultRunGit(['diff', '--cached', '--name-status', '-z'], opts.repoRoot);
  const changes = parseNameStatusZ(rawNameStatus);
  const numstat =
    changes.length > 0
      ? parseNumstatZ(defaultRunGit(['diff', '--cached', '--numstat', '-z'], opts.repoRoot))
      : { added: 0, deleted: 0, total: 0 };
  const message =
    opts.mode === 'commit-msg' && opts.msgFile && existsSync(opts.msgFile)
      ? readFileSync(opts.msgFile, 'utf8')
      : '';

  let result = evaluateCloseoutSync({ changes, numstat, message, mode: opts.mode });
  if (!result.ok) {
    const localAck = readLocalDocsSyncAck({ repoRoot: opts.repoRoot });
    result = evaluateCloseoutSync({ changes, numstat, message, mode: opts.mode, localAck });
  }
  const siblingRepo = probeSiblingPrivateRepo(opts.repoRoot);
  const payload = { ...result, siblingRepo };

  if (siblingRepo.exists && siblingRepo.dirtyCount > 0) {
    console.error(
      `[closeout-sync] note: sibling repo "${siblingRepo.dirName}" has ${siblingRepo.dirtyCount} uncommitted change(s) (non-blocking).`,
    );
  }

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else if (!result.ok) {
    console.error(formatFailure(result));
  } else if (opts.mode === 'status') {
    const tag = result.exempt ? `exempt:${result.exemptReason}` : 'synced';
    console.log(
      `[closeout-sync] PASS (${tag}, staged=${result.stats.stagedFiles}, ${result.elapsedMs}ms)`,
    );
  }

  return result.ok ? 0 : 1;
}

const isMainEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === __filename;
  }
})();

if (isMainEntry) {
  process.exitCode = runCli();
}
