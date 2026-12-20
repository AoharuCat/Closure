#!/usr/bin/env node
// check-sanitized.mjs — 公开仓静态脱敏与防私仓回流扫描器。
//
// 用法：
//   node scripts/check-sanitized.mjs                # 扫描当前工作树全部 Git 跟踪及未忽略文件
//   node scripts/check-sanitized.mjs --staged       # 仅扫描 Git 暂存区（供 .githooks/pre-commit 调用）
//   node scripts/check-sanitized.mjs --ref HEAD     # 扫描指定 Git ref 的全部跟踪对象（支持 --ref=<ref>）
//
// 说明：
//   - 零真实个人用户名/私称硬编码：全部采用通用结构化特征规则；
//   - 若本地存在 `<gitCommonDir>/info/sanitize-local.txt`，自动加载私有补充词表做全仓扫描（纯净 CI 缺失时静默跳过）；
//   - 对符号链接（`lstatSync.isSymbolicLink()` / Git mode `120000`）跳过读取目标文件内容，但始终校验其路径与链接目标。

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// core.quotepath=false：防止中文路径被八进制转义，统一配合 -z NUL 分隔输出。
const GIT_COMMON = ['-c', 'core.quotepath=false'];

export const ALLOWED_LOCAL_CONFIG_REF_FILES = new Set([
  '.gitignore',
  'apps/desktop/client/shell/electron.vite.config.ts',
  'scripts/check-sanitized.mjs',
  'scripts/release-preflight.mjs',
]);

// 允许引用私有仓名/环境名的反回归测试与本检查器自身。
export const ALLOWED_PRIVATE_MARKER_REF_FILES = new Set([
  'scripts/check-sanitized.mjs',
  'scripts/check-docs-hygiene.mjs',
  'scripts/tests/build-mineru-runtime.test.mjs',
  'scripts/tests/release-workflow.test.mjs',
  'apps/desktop/client/shell/test/p1m3SecProtoPack.test.ts',
  'apps/desktop/client/shell/test/polishWaveA1InfraSec.test.ts',
]);

// 允许包含结构化路径示例正则的文件（不含任何真实用户名）。
export const ALLOWED_STRUCTURED_PATH_REF_FILES = new Set([
  'scripts/check-sanitized.mjs',
  'apps/desktop/client/shell/test/p1m3SecProtoPack.test.ts',
]);

export const FORBIDDEN_PATH_PATTERNS = [
  {
    label: '私密观测配置文件 (.observability.local.json)',
    re: /(?:^|\/)\.?observability\.local\.json$/i,
  },
  {
    label: '本地 Wrangler 配置文件 (wrangler.local.jsonc)',
    re: /(?:^|\/)wrangler\.local\.jsonc$/i,
  },
  { label: '本地 .wrangler 目录产物', re: /(?:^|\/)\.wrangler(?:\/|$)/i },
  { label: '私有工作流目录 (.trellis/)', re: /(?:^|\/)\.trellis(?:\/|$)/i },
  { label: '私有规划目录 (_bmad/)', re: /(?:^|\/)_bmad(?:\/|$)/i },
  { label: '私有规划产物目录 (_bmad-output/)', re: /(?:^|\/)_bmad-output(?:\/|$)/i },
  { label: '私有代理配置目录 (.claude/)', re: /(?:^|\/)\.claude(?:\/|$)/i },
  { label: '私有技能目录 (.agents/)', re: /(?:^|\/)\.agents(?:\/|$)/i },
  { label: '私有代理配置目录 (.codex/)', re: /(?:^|\/)\.codex(?:\/|$)/i },
  { label: '本地 CodeGraph 索引目录 (.codegraph/)', re: /(?:^|\/)\.codegraph(?:\/|$)/i },
  { label: '本地代理运行状态目录 (.agy-staff/)', re: /(?:^|\/)\.agy-staff(?:\/|$)/i },
  { label: '本地草稿目录 (.scratch/)', re: /(?:^|\/)\.scratch(?:\/|$)/i },
  { label: '本地浏览器目检目录 (.playwright-mcp/)', re: /(?:^|\/)\.playwright-mcp(?:\/|$)/i },
  { label: '私有根目录代理指令 (AGENTS.md)', re: /^AGENTS\.md$/i },
  { label: '私有根目录架构指令 (CLAUDE.md)', re: /^CLAUDE\.md$/i },
  { label: '私有 CodeGraph 配置 (codegraph.json)', re: /^codegraph\.json$/i },
  { label: '私有 MCP 本地配置 (.mcp.json)', re: /^\.mcp\.json$/i },
  { label: '私有验收文档目录 (docs/acceptance/)', re: /^docs\/acceptance(?:\/|$)/i },
  { label: '私有归档文档目录 (docs/archive/)', re: /^docs\/archive(?:\/|$)/i },
  { label: '私有调研文档目录 (docs/research/)', re: /^docs\/research(?:\/|$)/i },
  {
    label: '私有拆书参考目录 (docs/neuro-book-reference/)',
    re: /^docs\/neuro-book-reference(?:\/|$)/i,
  },
  { label: '私有蒸馏资料目录 (docs/sansheng-distill/)', re: /^docs\/sansheng-distill(?:\/|$)/i },
  { label: '私有工作流文档 (docs/closure-workflow.md)', re: /^docs\/closure-workflow\.md$/i },
  {
    label: '私有参考原文 (docs/【重要文件】写作思维原理.txt)',
    re: /^docs\/【重要文件】写作思维原理\.txt$/,
  },
];

export const FORBIDDEN_CONTENT_PATTERNS = [
  { label: 'Cloudflare Workers 真实子域', re: /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.workers\.dev\b/i },
  {
    label: 'Cloudflare D1 真实 database_id UUID',
    re: /(?:["']database_id["']\s*:\s*["']|\bdatabase_id\s*=\s*["'])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}["']/i,
  },
  {
    label: 'Cloudflare 真实 account_id',
    re: /(?:["']account_id["']\s*:\s*["']|\baccount_id\s*=\s*["'])[0-9a-f]{32}["']/i,
  },
  {
    label: '硬编码 ingestKey 密钥字面量',
    re: /["']ingestKey["']\s*:\s*["'][a-f0-9]{32,}["']/i,
  },
];

// 全局禁止回流的私仓/私有环境标识（排除合法的 `closure-private-profile` 运行时前缀与 ALLOWED_PRIVATE_MARKER_REF_FILES）。
export const FORBIDDEN_PRIVATE_MARKER_PATTERNS = [
  { label: '私仓名称残留 (Closure-private)', re: /\bClosure-private(?!-profile)\b/i },
  { label: '私有测试环境名残留 (closure-stable)', re: /\bclosure-stable\b/i },
  { label: '私有规划产物路径残留 (_bmad-output/)', re: /_bmad-output[\\/]/i },
];

// 通用占位 OS 用户名（文档与合成脱敏单测允许使用的虚构占位名，严禁含任何真实个人用户名）。
const SAFE_OS_USER_PLACEHOLDERS = new Set([
  'a',
  't',
  'u',
  'x',
  'user',
  'username',
  'yourname',
  'your-name',
  'you',
  'me',
  'alice',
  'bob',
  'carol',
  'charlie',
  'test',
  'testuser',
  'dev',
  'developer',
  'example',
  'sample',
  'demo',
  'runner',
  'ubuntu',
  'linuxbrew',
  'admin',
  'administrator',
  'public',
  'default',
  'guest',
  'owner',
  'author',
  'writer',
  'closure',
  'orison',
  'foo',
  'bar',
  'baz',
  'private',
  'private-user',
  'privateauthor',
  'secret.yaml',
  'secret.md',
  'secretuser',
  'hostuser',
  'reader',
  'book',
  'cafe',
  'caf',
  'zhang',
  'stale',
  'other',
  'victim',
  'name~1',
  'userna~1',
  'usernam~1',
  'user~1',
  'testus~1',
  'test~1',
  'example~1',
]);

const WIN_USER_PATH_RE = /[A-Za-z]:[\\/]+Users[\\/]+([A-Za-z0-9._~-]+)/gi;
const POSIX_USER_PATH_RE = /(?:^|[\s"'`(,=])\/(?:Users|home)\/([A-Za-z0-9._-]+)/g;
const LOCAL_DEV_AI_ROOT_RE = /(?<![A-Za-z0-9_+-])[A-Za-z]:[\\/]+AI[\\/]+/i;

// 在公开文档/配置/LICENSES 及 --staged 增量提交中额外禁止内部 .trellis 子路径。
export const STRICT_LOCAL_DEV_PATTERNS = [
  {
    label: '内部工作流路径残留 (.trellis/tasks|research|workspace|test-environments)',
    re: /\.trellis[\\/]+(?:tasks|research|workspace|test-environments)/i,
  },
];

const PUBLIC_CONFIG_EXT_RE = /\.(?:md|mdx|txt|json|jsonc|yml|yaml|toml|mjs|cjs|js|bat|sh|ps1)$/i;

function isPublicDocOrConfigPath(normalized) {
  if (
    normalized.startsWith('docs/') ||
    normalized.startsWith('.github/') ||
    normalized.startsWith('LICENSES/')
  ) {
    return true;
  }
  if (/\.md$/i.test(normalized)) return true;
  if (!normalized.includes('/') && PUBLIC_CONFIG_EXT_RE.test(normalized)) return true;
  return false;
}

function isSafeOsUserToken(token) {
  if (!token || /^\.+$/.test(token)) return true;
  if (token.startsWith('<') || token.startsWith('%') || token.startsWith('$')) return true;
  return SAFE_OS_USER_PLACEHOLDERS.has(token.toLowerCase());
}

function findPersonalOsPathViolations(text) {
  const hits = [];

  WIN_USER_PATH_RE.lastIndex = 0;
  let match;
  while ((match = WIN_USER_PATH_RE.exec(text)) !== null) {
    const user = match[1];
    if (!isSafeOsUserToken(user)) {
      const isShort = /~[1-9]$/.test(user);
      hits.push(
        isShort
          ? `Windows 8.3 短用户路径残留 (${match[0]})`
          : `Windows 本机用户路径残留 (${match[0]})`,
      );
      break;
    }
  }

  POSIX_USER_PATH_RE.lastIndex = 0;
  while ((match = POSIX_USER_PATH_RE.exec(text)) !== null) {
    const user = match[1];
    if (!isSafeOsUserToken(user)) {
      hits.push(`POSIX 本机用户路径残留 (${match[0].trim()})`);
      break;
    }
  }

  if (LOCAL_DEV_AI_ROOT_RE.test(text)) {
    hits.push('本机开发根路径残留 ([A-Z]:/AI/)');
  }

  return hits;
}

export function resolveGitCommonDir(repoRoot = REPO_ROOT) {
  const dotGit = path.join(repoRoot, '.git');
  let stat;
  try {
    stat = lstatSync(dotGit);
  } catch {
    return null;
  }
  let gitDir = dotGit;
  if (stat.isFile()) {
    const content = readFileSync(dotGit, 'utf8');
    const m = content.match(/^gitdir:\s*(.+?)\s*$/m);
    if (!m) return null;
    gitDir = path.resolve(repoRoot, m[1]);
  }
  const commonDirFile = path.join(gitDir, 'commondir');
  try {
    if (lstatSync(commonDirFile).isFile()) {
      const rel = readFileSync(commonDirFile, 'utf8').trim();
      if (rel) gitDir = path.resolve(gitDir, rel);
    }
  } catch {
    // Standard repository without commondir file.
  }
  return gitDir;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseLocalSanitizePatterns(rawText) {
  const patterns = [];
  const lines = rawText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const regexMatch = trimmed.match(/^\/(.+)\/([a-z]*)$/i);
    if (regexMatch) {
      const flags = regexMatch[2].replace(/g/g, '');
      try {
        patterns.push({
          label: `本地私有脱敏词表规则 #${i + 1}`,
          re: new RegExp(regexMatch[1], flags),
        });
      } catch (err) {
        console.warn(
          `[check-sanitized] 跳过无效私有词表正则第 ${i + 1} 行 (${trimmed}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    } else {
      patterns.push({
        label: `本地私有脱敏词表关键词 #${i + 1}`,
        re: new RegExp(escapeRegExp(trimmed), 'i'),
      });
    }
  }
  return patterns;
}

export function loadLocalSanitizePatterns(repoRoot = REPO_ROOT) {
  const gitCommonDir = resolveGitCommonDir(repoRoot);
  if (!gitCommonDir) return [];
  const localFile = path.join(gitCommonDir, 'info', 'sanitize-local.txt');
  if (!existsSync(localFile)) return [];
  try {
    return parseLocalSanitizePatterns(readFileSync(localFile, 'utf8'));
  } catch {
    return [];
  }
}

export function parseLsTreeBlobs(output, nulDelimited = false) {
  const blobs = new Map();
  const entries = nulDelimited ? output.split('\0') : output.split(/\r?\n/);
  for (const entry of entries) {
    if (!entry) continue;
    const tabIdx = entry.indexOf('\t');
    if (tabIdx === -1) continue;
    const parts = entry.slice(0, tabIdx).split(' ');
    const hash = parts[2];
    const file = entry.slice(tabIdx + 1);
    if (hash && file) blobs.set(file, hash);
  }
  return blobs;
}

function checkForbiddenPath(normalized, findings) {
  for (const rule of FORBIDDEN_PATH_PATTERNS) {
    if (rule.re.test(normalized)) {
      findings.push(`${normalized}: 禁止提交受保护路径 — ${rule.label}`);
    }
  }
}

/**
 * 对一组 { file, isSymlink?, linkTarget?, readBytes: () => Buffer | null } 执行公开仓防泄漏与防私仓回流静态扫描。
 * 任何命中返回具体问题列表（空数组表示全部通过）。
 */
export function scanEntries(entries, options = {}) {
  const { extraPatterns = [], strictLocalDev = false } = options;
  const findings = [];
  for (const entry of entries) {
    const { file, readBytes, isSymlink = false, linkTarget = null } = entry;
    const normalized = file.replace(/\\/g, '/');
    checkForbiddenPath(normalized, findings);

    if (isSymlink) {
      if (typeof linkTarget === 'string' && linkTarget.length > 0) {
        const normalizedTarget = linkTarget.replace(/\\/g, '/');
        if (/\bClosure-private(?!-profile)\b/i.test(normalizedTarget)) {
          findings.push(`${normalized}: 禁止提交指向私有仓的符号链接 (${linkTarget})`);
        }
        for (const rule of extraPatterns) {
          if (rule.re.test(normalizedTarget)) {
            findings.push(`${normalized}: 符号链接目标命中敏感词 — ${rule.label}`);
          }
        }
      }
      continue; // 符号链接仅校验路径与链接目标，不越界读取目标文件内容
    }

    const raw = readBytes();
    if (!raw || raw.includes(0)) continue; // 跳过已删除或二进制文件
    const text = raw.toString('utf8');

    for (const rule of FORBIDDEN_CONTENT_PATTERNS) {
      if (rule.re.test(text)) {
        findings.push(`${normalized}: 命中敏感标识 — ${rule.label}`);
      }
    }
    if (
      !ALLOWED_LOCAL_CONFIG_REF_FILES.has(normalized) &&
      /observability\.local\.json/i.test(text)
    ) {
      findings.push(`${normalized}: 命中非授权 observability.local.json 引用`);
    }
    if (!ALLOWED_PRIVATE_MARKER_REF_FILES.has(normalized)) {
      for (const rule of FORBIDDEN_PRIVATE_MARKER_PATTERNS) {
        if (rule.re.test(text)) {
          findings.push(`${normalized}: 命中私有仓/环境标识 — ${rule.label}`);
        }
      }
    }
    if (!ALLOWED_STRUCTURED_PATH_REF_FILES.has(normalized)) {
      for (const hit of findPersonalOsPathViolations(text)) {
        findings.push(`${normalized}: 命中个人/本机敏感特征 — ${hit}`);
      }
      if (strictLocalDev || isPublicDocOrConfigPath(normalized)) {
        for (const rule of STRICT_LOCAL_DEV_PATTERNS) {
          if (rule.re.test(text)) {
            findings.push(`${normalized}: 命中本机/内部路径特征 — ${rule.label}`);
          }
        }
      }
    }
    // 本地私有词表全仓零豁免生效（永不放过任何公开仓文件）
    for (const rule of extraPatterns) {
      if (rule.re.test(text)) {
        findings.push(`${normalized}: 命中敏感词 — ${rule.label}`);
      }
    }
  }
  return findings;
}

function readGitBlobsBatch(repoRoot, shas) {
  const blobContents = new Map();
  if (shas.length === 0) return blobContents;
  const uniqueShas = [...new Set(shas)];
  const batchBuf = execFileSync('git', [...GIT_COMMON, 'cat-file', '--batch'], {
    cwd: repoRoot,
    input: `${uniqueShas.join('\n')}\n`,
    maxBuffer: 512 * 1024 * 1024,
  });
  let offset = 0;
  for (const sha of uniqueShas) {
    const nl = batchBuf.indexOf(10, offset);
    if (nl === -1) break;
    const header = batchBuf.subarray(offset, nl).toString('utf8').trim();
    const parts = header.split(' ');
    if (parts[1] !== 'blob') {
      // missing / non-blob object: advance to next line only
      offset = nl + 1;
      continue;
    }
    const size = Number(parts[2] ?? 0);
    const start = nl + 1;
    const end = start + size;
    blobContents.set(sha, batchBuf.subarray(start, end));
    offset = end + 1;
  }
  return blobContents;
}

/**
 * 扫描当前工作树全部 Git 跟踪及未忽略文件（自动排除 `.git/info/exclude` 挂载的私仓软链；
 * 若已跟踪或未忽略条目本身为符号链接，仍校验其路径与链接目标）。
 */
export function scanWorktree(repoRoot = REPO_ROOT, options = {}) {
  const extraPatterns = options.extraPatterns ?? loadLocalSanitizePatterns(repoRoot);
  const raw = execFileSync(
    'git',
    [...GIT_COMMON, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const candidates = [...new Set(raw.split('\0').filter(Boolean))];
  const entries = [];
  for (const file of candidates) {
    const abs = path.join(repoRoot, file);
    try {
      const stat = lstatSync(abs);
      if (stat.isSymbolicLink()) {
        let linkTarget = null;
        try {
          linkTarget = readlinkSync(abs);
        } catch {
          linkTarget = null;
        }
        entries.push({ file, isSymlink: true, linkTarget, readBytes: () => null });
        continue;
      }
      if (!stat.isFile()) continue;
    } catch {
      continue; // 工作树中已删除但尚未 git rm 的条目
    }
    entries.push({
      file,
      isSymlink: false,
      readBytes: () => {
        try {
          return readFileSync(abs);
        } catch {
          return null;
        }
      },
    });
  }
  const findings = scanEntries(entries, { extraPatterns, strictLocalDev: false });
  return { fileCount: entries.length, findings };
}

/**
 * 仅扫描 Git 暂存区（`git diff --cached --name-only --diff-filter=ACMR`）中的精确索引对象，
 * 含符号链接（mode 120000）路径/目标校验与增量严格规则，供 `.githooks/pre-commit` 高速拦截。
 */
export function scanStaged(repoRoot = REPO_ROOT, options = {}) {
  const extraPatterns = options.extraPatterns ?? loadLocalSanitizePatterns(repoRoot);
  const diffRaw = execFileSync(
    'git',
    [...GIT_COMMON, 'diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const stagedFiles = [...new Set(diffRaw.split('\0').filter(Boolean))];
  if (stagedFiles.length === 0) return { fileCount: 0, findings: [] };

  const stagedSet = new Set(stagedFiles);
  const indexRaw = execFileSync('git', [...GIT_COMMON, 'ls-files', '-s', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });

  const objects = [];
  for (const rec of indexRaw.split('\0')) {
    if (!rec) continue;
    const tabIdx = rec.indexOf('\t');
    if (tabIdx === -1) continue;
    const file = rec.slice(tabIdx + 1);
    if (!stagedSet.has(file)) continue;
    const meta = rec.slice(0, tabIdx).trim().split(/\s+/);
    const mode = meta[0];
    const sha = meta[1];
    if (!sha) continue;
    objects.push({ mode, sha, file });
  }

  const blobContents = readGitBlobsBatch(
    repoRoot,
    objects.map((o) => o.sha),
  );
  const entries = objects.map(({ mode, sha, file }) => {
    const buf = blobContents.get(sha) ?? null;
    if (mode === '120000') {
      return {
        file,
        isSymlink: true,
        linkTarget: buf ? buf.toString('utf8').trim() : null,
        readBytes: () => null,
      };
    }
    return {
      file,
      isSymlink: false,
      readBytes: () => buf,
    };
  });

  const findings = scanEntries(entries, { extraPatterns, strictLocalDev: true });
  return { fileCount: entries.length, findings };
}

/**
 * 扫描指定 Git ref（如 HEAD）中的全部跟踪对象（单次 cat-file --batch 批处理，含符号链接路径/目标检查）。
 */
export function scanRefTree(repoRoot = REPO_ROOT, ref = 'HEAD', options = {}) {
  const extraPatterns = options.extraPatterns ?? loadLocalSanitizePatterns(repoRoot);
  const treeOut = execFileSync('git', [...GIT_COMMON, 'ls-tree', '-r', '-z', ref], {
    cwd: repoRoot,
    maxBuffer: 64 * 1024 * 1024,
  });
  const records = treeOut.toString('utf8').split('\0').filter(Boolean);
  const objects = [];
  for (const rec of records) {
    const tabIdx = rec.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = rec.slice(0, tabIdx).trim().split(/\s+/);
    const file = rec.slice(tabIdx + 1);
    if (meta[1] === 'blob' && meta[2]) {
      objects.push({ mode: meta[0], sha: meta[2], file });
    }
  }
  if (objects.length === 0) return { fileCount: 0, findings: [] };

  const blobContents = readGitBlobsBatch(
    repoRoot,
    objects.map((o) => o.sha),
  );
  const entries = objects.map(({ mode, sha, file }) => {
    const buf = blobContents.get(sha) ?? null;
    if (mode === '120000') {
      return {
        file,
        isSymlink: true,
        linkTarget: buf ? buf.toString('utf8').trim() : null,
        readBytes: () => null,
      };
    }
    return {
      file,
      isSymlink: false,
      readBytes: () => buf,
    };
  });

  const findings = scanEntries(entries, { extraPatterns, strictLocalDev: false });
  return { fileCount: entries.length, findings };
}

export function parseCliArgs(args) {
  let ref = null;
  let staged = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--staged') {
      staged = true;
    } else if (arg === '--ref') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--ref 需要指定 Git ref 参数（例如 --ref HEAD）');
      }
      ref = next;
      i += 1;
    } else if (arg.startsWith('--ref=')) {
      const val = arg.slice('--ref='.length);
      if (!val || val.startsWith('-')) {
        throw new Error('--ref= 需要指定非空 Git ref 参数（例如 --ref=HEAD）');
      }
      ref = val;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  if (staged && ref) {
    throw new Error('--staged 与 --ref 不能同时使用');
  }
  return { staged, ref };
}

function runCli() {
  const args = process.argv.slice(2);
  let parsed;
  try {
    parsed = parseCliArgs(args);
  } catch (err) {
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const result = parsed.staged
    ? scanStaged(REPO_ROOT)
    : parsed.ref
      ? scanRefTree(REPO_ROOT, parsed.ref)
      : scanWorktree(REPO_ROOT);
  const scopeLabel = parsed.staged ? '暂存区' : parsed.ref ? `ref ${parsed.ref}` : '工作树';
  if (result.findings.length > 0) {
    console.error(`✗ 公开仓脱敏扫描失败（${scopeLabel}，共 ${result.findings.length} 处违规）：`);
    for (const item of result.findings) console.error(`  - ${item}`);
    process.exit(1);
  }
  console.log(
    `✓ 公开仓脱敏扫描通过（${scopeLabel}已扫描 ${result.fileCount} 个文件，0 处敏感或私有标识残留）`,
  );
}

const isMainModule = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
})();

if (isMainModule) {
  runCli();
}
