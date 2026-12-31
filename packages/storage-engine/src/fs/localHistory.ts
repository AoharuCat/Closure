/**
 * Local history — a last-resort safety net under `<project>/.orison/history/`.
 *
 * Before a manuscript file is overwritten or deleted, its current on-disk
 * content is copied to `.orison/history/<relative-path>/<timestamp>.<ext>`,
 * keeping the most recent KEEP_PER_FILE snapshots per file. This exists so a
 * bad overwrite (agent patch, restore, editor bug, dual-pane race) is
 * recoverable by hand even before a proper backup center ships. It is not a
 * backup system: snapshots are throttled, size-capped, and pruned.
 *
 * Everything here is best effort — history must never block or fail a save.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { isMacosSystemJunkName, MACOS_GITIGNORE_JUNK_ENTRIES } from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';

const ORISON_DIR = WORKSPACE_DIRECTORY_NAME;
const HISTORY_DIR = 'history';
const KEEP_PER_FILE = 20;
/** Manuscript-like text files worth snapshotting. */
const TEXT_EXT_RE = /\.(md|txt|text|ya?ml)$/i;
/** Protected Atlas JSON path (POSIX relative to project root) eligible for ring snapshots. */
export const LOCAL_HISTORY_ATLAS_REL_PATH = 'maps/atlas.json';
/** History is a safety net, not a backup system — skip huge files. */
const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;
/** Bounded JSON size limit for `maps/atlas.json` ring snapshots (matches auto-reflow safety cap). */
export const MAX_ATLAS_JSON_SNAPSHOT_BYTES = 5 * 1024 * 1024;
/** Minimum previous size for ratio-based shrink protection on structured Atlas JSON. */
const ATLAS_SHRINK_FORCE_MIN_BYTES = 128;
/**
 * Autosave fires every ~1.5s; snapshotting each save would cycle the whole
 * ring in 30 seconds. Same-file snapshots are throttled to this interval,
 * EXCEPT when the incoming write shrinks the file sharply (the dangerous
 * pattern: agent rewrite, lossy conversion, accidental clobber) or the file
 * is being deleted — those always snapshot.
 */
const MIN_INTERVAL_MS = 10 * 60 * 1000;
const SHRINK_FORCE_MIN_CHARS = 2000;
const SHRINK_FORCE_RATIO = 0.2;
/** Marker files that identify a project root (for walk-up detection). */
const ROOT_MARKERS = ['project.yaml', 'project.json'];
/** Cap for directory-delete snapshots so a huge tree can't stall the delete. */
const MAX_TREE_SNAPSHOT_FILES = 200;

/** Locate the project root for an absolute file path, or null when outside any project. */
export function findProjectRootFor(fullPath: string): string | null {
  let dir = path.dirname(path.resolve(fullPath));
  for (let hops = 0; hops < 40; hops++) {
    if (ROOT_MARKERS.some((m) => existsSync(path.join(dir, m)))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

/**
 * Single-source default `.gitignore` template written at project root for newly created
 * or Git-initialized projects. Covers runtime/derived workspaces, crash/quarantine backups,
 * local secrets, and OS metadata.
 */
export const DEFAULT_PROJECT_GITIGNORE = [
  '# Closure local history, index & derived caches',
  '.orison/',
  '.closure/',
  '.closure/sync-state.json',
  '.closure/tavern-binding.json',
  'materials/.derived/',
  '*.tmp',
  '*.bak',
  '*~',
  '*.corrupt-*',
  '*.pre-nwm-*',
  '',
  '# Local secrets & environment files',
  '.env',
  '.env.*',
  '',
  '# OS metadata',
  ...MACOS_GITIGNORE_JUNK_ENTRIES,
  'Thumbs.db',
  'desktop.ini',
  '',
].join('\n');

function ensureWildcardGitIgnoreInDir(dirPath: string, createDirIfMissing: boolean): void {
  const ignorePath = path.join(dirPath, '.gitignore');
  if (existsSync(ignorePath)) {
    const content = readFileSync(ignorePath, 'utf-8');
    if (content.split(/\r?\n/).some((line) => line.trim() === '*')) return;
    const joined =
      content.length > 0 && !content.endsWith('\n') ? `${content}\n*\n` : `${content}*\n`;
    atomicWriteFileSync(ignorePath, joined, 'utf-8');
    return;
  }
  if (!existsSync(dirPath)) {
    if (!createDirIfMissing) return;
    mkdirSync(dirPath, { recursive: true });
  } else if (!statSync(dirPath).isDirectory()) {
    return;
  }
  atomicWriteFileSync(ignorePath, '*\n', 'utf-8');
}

/**
 * Best-effort idempotent sync of `<ws>/.gitignore` (`*\n`) ONLY for workspace runtime
 * directories (`.closure/`, legacy `.orison/`) that already exist on disk. Never creates
 * a `.orison/` directory (which would trigger legacy-identity migration guards) or an
 * unneeded `.closure/` directory in bare repos.
 */
export function ensureExistingWorkspaceGitIgnores(projectRoot: string): void {
  if (isShowcaseSandboxTarget({ projectPath: projectRoot })) return;
  for (const wsDir of [WORKSPACE_DIRECTORY_NAME, LEGACY_WORKSPACE_DIRECTORY_NAME]) {
    try {
      ensureWildcardGitIgnoreInDir(path.join(projectRoot, wsDir), false);
    } catch {
      // Best-effort — ignore errors must not break project open / git paths.
    }
  }
}

/**
 * C4.2 W2（design §2.1 / D3 覆盖面对齐）：确保 `.closure/.gitignore` 内容使 `*` 生效（幂等），
 * 并在磁盘存在历史 `.orison/` 目录时同步维护 `.orison/.gitignore`（不凭空创建 `.orison/`）。
 * 三态：无文件 → 写 `*\n`；已有 `*` 行 → 不动（不改 mtime——重复调用零副作用）；有其它
 * 内容 → 尾部追加 `*` 行（gitignore 末位匹配优先，追加保 `*` 生效——即使原文带 `!` 反选）。
 *
 * 消费面两口：① 本文件首快照懒建（ensureHistoryBase——原语义升级为共享单源）；②
 * backupScheduler.noteProjectOpened（项目打开期确保——research 实测三真机项目
 * 「两无一有」的不一致由打开期幂等确保统一修复，防 sessions jsonl 被收进版本树，
 * R2 #26 事故形态）。best-effort：失败不阻塞调用方（下个挂点/下次打开重试）。
 */
export function ensureOrisonGitIgnore(projectRoot: string): void {
  if (isShowcaseSandboxTarget({ projectPath: projectRoot })) return;
  try {
    ensureWildcardGitIgnoreInDir(path.join(projectRoot, ORISON_DIR), true);
  } catch {
    // Best-effort — the ignore file must never break project open / snapshot paths.
  }
  try {
    ensureWildcardGitIgnoreInDir(path.join(projectRoot, LEGACY_WORKSPACE_DIRECTORY_NAME), false);
  } catch {
    // Best-effort — legacy .orison ignore sync must never break project open / snapshot paths.
  }
}

function ensureHistoryBase(projectRoot: string): string {
  const base = path.join(projectRoot, ORISON_DIR, HISTORY_DIR);
  mkdirSync(base, { recursive: true });
  // Keep app metadata (and these snapshots) out of the user's version timeline:
  // without the ignore, every autosave would dirty `git status`, trip the
  // unsaved-changes warnings, and embed the history tree in every version node.
  ensureOrisonGitIgnore(projectRoot);
  return base;
}

function classifySnapshotTarget(
  relPosix: string,
  resolvedPath: string,
): 'text' | 'atlas-json' | null {
  if (TEXT_EXT_RE.test(resolvedPath)) return 'text';
  if (relPosix.toLowerCase() === LOCAL_HISTORY_ATLAS_REL_PATH) return 'atlas-json';
  return null;
}

export interface SnapshotLocalHistoryOptions {
  /** Optional override for bounded snapshot byte limit (clamped positive). */
  maxBytes?: number;
  /** Bypass throttle window (e.g. before destructive Atlas mutations). */
  force?: boolean;
}

/**
 * Snapshot `fullPath`'s current content before it is overwritten or deleted.
 * Pass `nextContent` for overwrites (enables the shrink heuristic and the
 * throttle); omit it for deletes, which always snapshot.
 *
 * Covers manuscript text/YAML files (`TEXT_EXT_RE`) and explicitly protects
 * `maps/atlas.json` under a bounded JSON size cap (`MAX_ATLAS_JSON_SNAPSHOT_BYTES`).
 */
export function snapshotToLocalHistory(
  projectRoot: string,
  fullPath: string,
  nextContent?: string,
  options?: SnapshotLocalHistoryOptions,
): void {
  if (isShowcaseSandboxTarget({ projectPath: projectRoot })) return;
  try {
    const resolved = path.resolve(fullPath);
    if (!existsSync(resolved)) return; // brand-new file — nothing to preserve
    const rel = path.relative(path.resolve(projectRoot), resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
    const firstSeg = rel.split(path.sep)[0];
    if (firstSeg === ORISON_DIR || firstSeg === LEGACY_WORKSPACE_DIRECTORY_NAME) return; // never snapshot our own metadata
    const relPosix = rel.split(path.sep).join('/');
    const targetKind = classifySnapshotTarget(relPosix, resolved);
    if (!targetKind) return;

    const stat = statSync(resolved);
    const maxBytes =
      typeof options?.maxBytes === 'number' &&
      Number.isFinite(options.maxBytes) &&
      options.maxBytes > 0
        ? options.maxBytes
        : targetKind === 'atlas-json'
          ? MAX_ATLAS_JSON_SNAPSHOT_BYTES
          : MAX_SNAPSHOT_BYTES;
    if (!stat.isFile() || stat.size > maxBytes) return;

    const destDir = path.join(ensureHistoryBase(projectRoot), rel);
    const existing = existsSync(destDir)
      ? readdirSync(destDir)
          .filter((n) => !isMacosSystemJunkName(n))
          .sort()
      : [];

    if (!options?.force && nextContent !== undefined && existing.length > 0) {
      const newestAge =
        Date.now() - statSync(path.join(destDir, existing[existing.length - 1])).mtimeMs;
      const prevSize = stat.size;
      const shrink = prevSize - Buffer.byteLength(nextContent, 'utf-8');
      const dangerousShrink =
        targetKind === 'atlas-json'
          ? prevSize >= ATLAS_SHRINK_FORCE_MIN_BYTES && shrink > prevSize * SHRINK_FORCE_RATIO
          : shrink > Math.max(SHRINK_FORCE_MIN_CHARS, prevSize * SHRINK_FORCE_RATIO);
      if (newestAge < MIN_INTERVAL_MS && !dangerousShrink) return;
    }

    mkdirSync(destDir, { recursive: true });
    const baseStamp = new Date().toISOString().replace(/[:.]/g, '-'); // Windows-safe filename
    const ext = path.extname(resolved);
    let destPath = path.join(destDir, `${baseStamp}${ext}`);
    let suffix = 2;
    while (existsSync(destPath) && suffix <= 999) {
      destPath = path.join(destDir, `${baseStamp}-${suffix}${ext}`);
      suffix += 1;
    }
    atomicWriteFileSync(destPath, readFileSync(resolved));

    // Ring cleanup — ISO stamps sort chronologically.
    const all = readdirSync(destDir)
      .filter((n) => !isMacosSystemJunkName(n))
      .sort();
    for (const name of all.slice(0, Math.max(0, all.length - KEEP_PER_FILE))) {
      try {
        unlinkSync(path.join(destDir, name));
      } catch {
        /* best effort */
      }
    }
  } catch {
    // Best-effort insurance: never let history break the write/delete path.
  }
}

/** Snapshot every eligible text file and `maps/atlas.json` under `dirPath` (bounded) before the tree is deleted. */
export function snapshotTreeToLocalHistory(projectRoot: string, dirPath: string): void {
  if (isShowcaseSandboxTarget({ projectPath: projectRoot })) return;
  try {
    const resolvedRoot = path.resolve(projectRoot);
    let budget = MAX_TREE_SNAPSHOT_FILES;
    const walk = (dir: string) => {
      if (budget <= 0) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (budget <= 0) return;
        if (
          entry.name.startsWith('.') ||
          entry.name === 'node_modules' ||
          isMacosSystemJunkName(entry.name)
        )
          continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else {
          const relPosix = path.relative(resolvedRoot, full).split(path.sep).join('/');
          if (classifySnapshotTarget(relPosix, full) !== null) {
            budget--;
            snapshotToLocalHistory(projectRoot, full);
          }
        }
      }
    };
    walk(path.resolve(dirPath));
  } catch {
    // Best effort.
  }
}
