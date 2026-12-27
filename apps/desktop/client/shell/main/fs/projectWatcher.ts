/**
 * Project Watcher — watches the active project directory for filesystem changes
 * made outside the app (e.g. files added in Explorer/Finder, or by other tools)
 * and notifies the renderer so the project tree can refresh.
 *
 * A single project is watched at a time: starting a new watch closes the prior
 * one. Recursive `fs.watch` is supported natively on Windows and macOS (the app's
 * target platforms); on Linux it is not, in which case external-change refresh
 * degrades to the manual refresh button.
 */
import path from 'node:path';
import {
  foldPathForDenyOrKey,
  hasMacosSystemJunkSegment,
  normalizeUnicodePath,
} from '@closure/shared-contracts';
import { watchDir, type DirWatcher } from '@closure/storage-engine/fs/watchFactory';
import { projectWriteKey } from '@closure/storage-engine/fs/projectWriteLock';
import { assertSafePath } from '@closure/shell-core/core/pathGuard';
import { invalidateChapterTrackCache } from '@closure/shell-core/core/ratingTrackPolicy';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { getLogger } from '@closure/shell-core/logger';
import { reportExternalChangeObservation } from './sourceObserver';
import {
  invalidateCanonShardSerializationCache,
  isCanonShardFilePath,
  setCanonShardSelfWriteNotifier,
} from '@closure/storage-engine/sync/projectCanonShards';
import {
  PROJECT_FILE,
  invalidateParsedProjectDocumentCache,
} from '@closure/storage-engine/sync/projectDocumentCache';

let activeWatcher: DirWatcher | null = null;
let activeDir: string | null = null;
let debounceTimer: NodeJS.Timeout | null = null;
/** Relative paths (POSIX, leading '/') changed since the last flush. */
const pendingPaths = new Set<string>();

export interface ProjectWatchObserverEvent {
  readonly type: 'watch' | 'unwatch';
  readonly projectPath: string;
}

type ProjectWatchObserver = (event: ProjectWatchObserverEvent) => void;
const watchObservers = new Set<ProjectWatchObserver>();

/** Register a leaf observer notified when the active project watch target starts or stops. */
export function registerProjectWatchObserver(observer: ProjectWatchObserver): () => void {
  watchObservers.add(observer);
  return () => {
    watchObservers.delete(observer);
  };
}

function emitWatchObserverEvent(event: ProjectWatchObserverEvent): void {
  for (const observer of watchObservers) {
    try {
      observer(event);
    } catch {
      // Observer failures must never interrupt filesystem watching.
    }
  }
}

const DEBOUNCE_MS = 300;

/**
 * Absolute paths the app itself just wrote, mapped to an expiry timestamp. The
 * watcher fires for our own saves too; without this every editor autosave would
 * trigger a redundant tree refresh + word-count rescan. `registerSelfWrite` is
 * called right before the app writes; the watcher suppresses matching events
 * throughout the short TTL window (covering atomic temp-write + rename bursts).
 */
const selfWrites = new Map<string, number>();
const SELF_WRITE_WINDOW_MS = 2000;

/** Record that the app is about to write `fullPath`, so the watcher ignores it. */
export function registerSelfWrite(fullPath: string): void {
  const now = Date.now();
  const key = normalizeLexicalKey(fullPath);
  selfWrites.set(key, now + SELF_WRITE_WINDOW_MS);
  // Opportunistic prune so a long session can't leak stale entries.
  if (selfWrites.size > 64) {
    for (const [k, expiry] of selfWrites) if (expiry < now) selfWrites.delete(k);
  }
}

/** True if `fullPath` is within the recent app self-write TTL window. */
function isSelfWrite(fullPath: string): boolean {
  const now = Date.now();
  const key = normalizeLexicalKey(fullPath);
  const expiry = selfWrites.get(key);
  if (expiry === undefined) return false;
  if (expiry < now) {
    selfWrites.delete(key);
    return false;
  }
  return true;
}

/** Directory/file names whose changes should not trigger a tree refresh. */
function isNoise(changedPath: string | null): boolean {
  if (!changedPath) return false;
  if (hasMacosSystemJunkSegment(changedPath)) return true;
  const segments = changedPath.split(/[/\\]/);
  return segments.some((seg) => seg.startsWith('.') || seg === 'node_modules');
}

/** Normalize a watcher-reported filename to a project-relative POSIX path (NFC). */
function toRelPath(filename: string): string {
  const posix = normalizeUnicodePath(filename).replace(/\\/g, '/').replace(/^\/+/, '');
  return `/${posix}`;
}

function scheduleNotify() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    const paths = [...pendingPaths];
    pendingPaths.clear();
    const projectPath = activeDir;
    if (!projectPath) return;
    // task2 source lifecycle（S3）：外改 intake——watcher 面只承载未被自写抑制吞掉的变更
    // （best-effort 输入，不是保证每个事件到达；重开对账兜底）。intake 内部 try/catch，
    // 观察失败永不阻断 UI 刷新主流程。只映射 project.yaml（含 canon/*.yaml 分片）与 chapters/*.md 两个 owned 域。
    let projectDocChanged = false;
    let observedProjectDoc = false;
    let chapterTrackChanged = false;
    for (const rel of paths) {
      const normalized = rel.replace(/\\/g, '/').replace(/^\/+/, '');
      if (normalized === PROJECT_FILE || isCanonShardFilePath(normalized)) {
        projectDocChanged = true;
        if (!observedProjectDoc) {
          observedProjectDoc = true;
          invalidateParsedProjectDocumentCache(path.join(projectPath, PROJECT_FILE));
          invalidateCanonShardSerializationCache(projectPath);
          reportExternalChangeObservation(projectPath, PROJECT_FILE);
        }
        continue;
      }
      if (
        normalized.startsWith('chapters/') ||
        normalized === 'settings/writing-rules.json' ||
        normalized === 'settings/chapter-rule-overrides.json' ||
        normalized === '.closure/writing-rules.json' ||
        normalized === '.closure/chapter-rule-overrides.json' ||
        normalized === '.orison/writing-rules.json' ||
        normalized === '.orison/chapter-rule-overrides.json'
      ) {
        chapterTrackChanged = true;
      }
      reportExternalChangeObservation(projectPath, rel);
    }
    if (chapterTrackChanged) invalidateChapterTrackCache(projectPath);
    if (projectDocChanged) {
      notifyUI({ type: 'outline:changed', projectPath });
    }
    // Emit the concrete changed paths so the renderer can reload exactly the
    // affected open tabs (and detect external edits/deletes). An empty `paths`
    // (filename unavailable on some platforms) still triggers a tree rescan.
    notifyUI({ type: 'file:changed', projectPath, path: paths[0] ?? '', paths });
  }, DEBOUNCE_MS);
}

export function watchProject(projectDir: string): void {
  assertSafePath(projectDir);
  const resolved = path.resolve(projectDir);
  if (activeDir === resolved && activeWatcher) return;

  unwatchProject();
  setCanonShardSelfWriteNotifier(registerSelfWrite);

  try {
    activeWatcher = watchDir(resolved, (_event, filename) => {
      const name = typeof filename === 'string' ? filename : null;
      if (isNoise(name)) return;
      // Skip changes the app itself just made (editor autosave etc.) so our own
      // writes don't trigger a redundant tree refresh + word-count rescan.
      if (name && isSelfWrite(path.resolve(resolved, name))) return;
      if (name) pendingPaths.add(toRelPath(name));
      scheduleNotify();
    });
    activeDir = resolved;
    emitWatchObserverEvent({ type: 'watch', projectPath: resolved });
    activeWatcher.on('error', (err) => {
      getLogger().warn({ projectDir: resolved, err }, 'project watcher error');
      unwatchProject();
    });
  } catch (err) {
    // Recursive watch unsupported (e.g. Linux) or transient failure: degrade to
    // the manual refresh button rather than crashing.
    getLogger().warn({ projectDir: resolved, err }, 'project watcher unavailable');
    activeWatcher = null;
    activeDir = null;
  }
}

function normalizeLexicalKey(targetPath: string): string {
  return foldPathForDenyOrKey(path.resolve(targetPath));
}

function isSameOrInsidePath(candidate: string, targetRoot: string): boolean {
  for (const [cand, root] of [
    [projectWriteKey(candidate), projectWriteKey(targetRoot)],
    [normalizeLexicalKey(candidate), normalizeLexicalKey(targetRoot)],
  ] as const) {
    if (cand === root) return true;
    const prefix = root.endsWith('/') ? root : `${root}/`;
    if (cand.startsWith(prefix)) return true;
  }
  return false;
}

export function unwatchProject(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  pendingPaths.clear();
  if (activeWatcher) {
    try {
      activeWatcher.close();
    } catch {
      // ignore close errors
    }
    activeWatcher = null;
  }
  const previousDir = activeDir;
  activeDir = null;
  if (previousDir) {
    emitWatchObserverEvent({ type: 'unwatch', projectPath: previousDir });
  }
}

/**
 * Stop watching `projectPath` (or any watched directory inside it), comparing
 * normalized/real paths case-insensitively on Windows so OS directory handles
 * are released before `trashItem` / `rename`.
 */
export function unwatchProjectForPath(projectPath: string): boolean {
  for (const writtenPath of [...selfWrites.keys()]) {
    if (isSameOrInsidePath(writtenPath, projectPath)) {
      selfWrites.delete(writtenPath);
    }
  }
  if (activeDir !== null && isSameOrInsidePath(activeDir, projectPath)) {
    unwatchProject();
    return true;
  }
  return false;
}
