import fs from 'node:fs';
import path from 'node:path';
import git from 'isomorphic-git';
import {
  ensureOrisonGitIgnore,
  snapshotToLocalHistory,
} from '@closure/storage-engine/fs/localHistory';
import {
  isProjectLockHeld,
  projectWriteKey,
  withProjectLock,
} from '@closure/storage-engine/fs/projectWriteLock';
import { getLogger } from '@closure/shell-core/logger';
import { noteSemanticCheckpointCommitted } from './backupScheduler';
import { currentBranch, getGitRoot, isGitRepo, stageChangedFiles, statusCount } from './gitIpc';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { registerCheckpointPorts } from '@closure/shell-core/core/checkpointPort';
export type MilestoneCheckpointCategory =
  | 'milestone'
  | 'safety-anchor'
  | 'atlas-auto-reflow'
  | 'surgical-op'
  | 'chapter-settle'
  | 'deep-inquiry'
  | 'batch'
  | 'manual';
export interface AtlasSafetyAnchorMarker {
  anchorKey: string;
  projectPath: string;
  headOid: string | null;
  committed: boolean;
  atlasRevision?: number;
  chapterId?: string;
  episodeId?: string;
  runId?: string;
  label: string;
  createdAt: string;
  reentrantHit: boolean;
}
export interface CreateMilestoneCheckpointInput {
  projectPath: string;
  category: MilestoneCheckpointCategory;
  label: string;
  /** Explicit commit message override; when omitted, formatted from `category` + `label`. */
  message?: string;
  /** Optional Git tag base name (e.g. `ch/12`). Collisions auto-resolve (`ch/12-r2`, ...). */
  tag?: string;
  episodeId?: string;
  chapterId?: string;
  runId?: string;
  /** Optional Atlas revision recorded on reentrant Atlas safety-anchor markers. */
  atlasRevision?: number;
  /** Optional deterministic anchor key for reentrant Atlas auto-landing protection. */
  anchorKey?: string;
  allowEmpty?: boolean;
  author?: { name: string; email: string };
}
export interface MilestoneCheckpointResult {
  committed: boolean;
  skipped: boolean;
  oid?: string;
  headOid?: string | null;
  message?: string;
  tag?: string;
  stagedFilesCount?: number;
  changedFiles?: string[];
  atlasAnchorMarker?: AtlasSafetyAnchorMarker;
  reason?: 'not-git-repo' | 'clean-worktree' | 'invalid-path' | 'error';
  error?: string;
}
export interface TimelineRadarSummary {
  isRepo: boolean;
  currentBranch: string;
  isParallelBranch: boolean;
  latestCommit: {
    oid: string;
    shortOid: string;
    message: string;
    timestamp: number;
    tag?: string;
  } | null;
  dirtyCount: number;
  summaryLine: string;
}

const DEFAULT_CHECKPOINT_AUTHOR = { name: 'Closure', email: 'user@closure.local' };
const MAX_ATLAS_ANCHOR_ENTRIES = 256;
const latestAtlasAnchorByProject = new Map<string, AtlasSafetyAnchorMarker>();
const atlasAnchorsByCompositeKey = new Map<string, AtlasSafetyAnchorMarker>();
const inFlightAtlasAnchorKeys = new Set<string>();

function isAtlasSafetyAnchorRequest(input: CreateMilestoneCheckpointInput): boolean {
  return (
    input.category === 'atlas-auto-reflow' ||
    input.anchorKey !== undefined ||
    input.atlasRevision !== undefined
  );
}

function resolveAtlasAnchorKey(input: CreateMilestoneCheckpointInput): string {
  const explicit = input.anchorKey?.trim();
  if (explicit) return explicit;
  const scope = input.chapterId ?? input.episodeId ?? input.runId ?? 'auto';
  const rev = input.atlasRevision !== undefined ? `rev-${input.atlasRevision}` : 'live';
  return `atlas-anchor:${scope}:${rev}`;
}

function recordAtlasAnchorMarker(projectKey: string, marker: AtlasSafetyAnchorMarker): void {
  const compositeKey = `${projectKey}::${marker.anchorKey}`;
  latestAtlasAnchorByProject.set(projectKey, marker);
  atlasAnchorsByCompositeKey.set(compositeKey, marker);
  if (atlasAnchorsByCompositeKey.size > MAX_ATLAS_ANCHOR_ENTRIES) {
    const oldestKey = atlasAnchorsByCompositeKey.keys().next().value;
    if (oldestKey !== undefined) {
      atlasAnchorsByCompositeKey.delete(oldestKey);
    }
  }
}

export function getLatestAtlasSafetyAnchorMarker(
  projectPath: string,
): AtlasSafetyAnchorMarker | null {
  if (typeof projectPath !== 'string' || projectPath.trim() === '') return null;
  return latestAtlasAnchorByProject.get(projectWriteKey(projectPath)) ?? null;
}

export function clearAtlasSafetyAnchorMarkers(projectPath?: string): void {
  if (!projectPath) {
    latestAtlasAnchorByProject.clear();
    atlasAnchorsByCompositeKey.clear();
    inFlightAtlasAnchorKeys.clear();
    return;
  }
  const key = projectWriteKey(projectPath);
  latestAtlasAnchorByProject.delete(key);
  const prefix = `${key}::`;
  for (const k of [...atlasAnchorsByCompositeKey.keys()]) {
    if (k.startsWith(prefix)) atlasAnchorsByCompositeKey.delete(k);
  }
  for (const k of [...inFlightAtlasAnchorKeys]) {
    if (k.startsWith(prefix)) inFlightAtlasAnchorKeys.delete(k);
  }
}

function formatCheckpointMessage(input: CreateMilestoneCheckpointInput): string {
  const explicit = input.message?.trim();
  if (explicit) return explicit;
  const trimmedLabel = input.label.trim() || '未命名存档点';
  if (trimmedLabel.startsWith('[')) return trimmedLabel;
  switch (input.category) {
    case 'safety-anchor':
      return `[安全锚点] ${trimmedLabel}`;
    case 'atlas-auto-reflow':
      return `[安全锚点·地图] ${trimmedLabel}`;
    case 'surgical-op':
      return `[外科清理] ${trimmedLabel}`;
    case 'manual':
      return trimmedLabel;
    case 'milestone':
    case 'chapter-settle':
    case 'deep-inquiry':
    case 'batch':
    default:
      return `[里程碑] ${trimmedLabel}`;
  }
}

function sanitizeGitTag(rawTag: string): string {
  return rawTag
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[~^:?*\[\\\]@{]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-./]+|[-./]+$/g, '');
}

async function allocateNonCollidingTag(root: string, rawTag: string): Promise<string | undefined> {
  const clean = sanitizeGitTag(rawTag);
  if (!clean) return undefined;
  let existingTags: Set<string>;
  try {
    existingTags = new Set(await git.listTags({ fs, dir: root }));
  } catch {
    return clean;
  }
  if (!existingTags.has(clean)) return clean;
  for (let rev = 2; rev <= 999; rev += 1) {
    const candidate = `${clean}-r${rev}`;
    if (!existingTags.has(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Wave 7 M9: Best-effort semantic milestone / safety-anchor checkpoint service.
 *
 * - Checks `isGitRepo(projectPath)`; returns `{ committed: false, skipped: true, reason: 'not-git-repo' }` if false.
 * - Reentrancy-safe on `withProjectLock` (`isProjectLockHeld` check avoids FIFO self-deadlock when called inside an existing project write lock).
 * - Stages all non-runtime files (`stageChangedFiles` handles deletions via `git.remove` and skips `.closure/`, `.orison/`, `node_modules/`).
 * - Skips empty commits unless `allowEmpty: true`.
 * - Resets `BackupScheduler` debounce window (`noteSemanticCheckpointCommitted`) and notifies `git:changed`.
 * - Never throws fatal errors to best-effort callers.
 */
export async function createMilestoneCheckpoint(
  input: CreateMilestoneCheckpointInput,
): Promise<MilestoneCheckpointResult> {
  if (typeof input.projectPath !== 'string' || input.projectPath.trim() === '') {
    return { committed: false, skipped: true, reason: 'invalid-path' };
  }
  const projectRoot = path.resolve(input.projectPath);
  const trackAtlasAnchor = isAtlasSafetyAnchorRequest(input);
  const projectKey = projectWriteKey(projectRoot);
  const anchorKey = trackAtlasAnchor ? resolveAtlasAnchorKey(input) : '';
  const compositeKey = trackAtlasAnchor ? `${projectKey}::${anchorKey}` : '';

  if (trackAtlasAnchor && inFlightAtlasAnchorKeys.has(compositeKey)) {
    const existing =
      atlasAnchorsByCompositeKey.get(compositeKey) ?? latestAtlasAnchorByProject.get(projectKey);
    const reentrantMarker: AtlasSafetyAnchorMarker = {
      anchorKey,
      projectPath: projectRoot,
      headOid: existing?.headOid ?? null,
      committed: false,
      ...(input.atlasRevision !== undefined ? { atlasRevision: input.atlasRevision } : {}),
      ...(input.chapterId ? { chapterId: input.chapterId } : {}),
      ...(input.episodeId ? { episodeId: input.episodeId } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      label: input.label,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      reentrantHit: true,
    };
    return {
      committed: false,
      skipped: true,
      headOid: reentrantMarker.headOid,
      message: formatCheckpointMessage(input),
      atlasAnchorMarker: reentrantMarker,
      reason: 'clean-worktree',
    };
  }

  if (trackAtlasAnchor) {
    inFlightAtlasAnchorKeys.add(compositeKey);
  }
  try {
    if (!fs.existsSync(projectRoot)) {
      return { committed: false, skipped: true, reason: 'invalid-path' };
    }
    ensureOrisonGitIgnore(projectRoot);
    if (trackAtlasAnchor) {
      snapshotToLocalHistory(projectRoot, path.join(projectRoot, 'maps', 'atlas.json'), undefined, {
        force: true,
      });
    }
    if (!(await isGitRepo(projectRoot))) {
      if (trackAtlasAnchor) {
        const marker: AtlasSafetyAnchorMarker = {
          anchorKey,
          projectPath: projectRoot,
          headOid: null,
          committed: false,
          ...(input.atlasRevision !== undefined ? { atlasRevision: input.atlasRevision } : {}),
          ...(input.chapterId ? { chapterId: input.chapterId } : {}),
          ...(input.episodeId ? { episodeId: input.episodeId } : {}),
          ...(input.runId ? { runId: input.runId } : {}),
          label: input.label,
          createdAt: new Date().toISOString(),
          reentrantHit: false,
        };
        recordAtlasAnchorMarker(projectKey, marker);
        return {
          committed: false,
          skipped: true,
          reason: 'not-git-repo',
          atlasAnchorMarker: marker,
        };
      }
      return { committed: false, skipped: true, reason: 'not-git-repo' };
    }

    const runInLock = async (): Promise<MilestoneCheckpointResult> => {
      const root = await getGitRoot(projectRoot);
      const commitMessage = formatCheckpointMessage(input);

      if (trackAtlasAnchor) {
        const existing = atlasAnchorsByCompositeKey.get(compositeKey);
        if (existing && existing.headOid) {
          try {
            const [curHead, dirty] = await Promise.all([
              git.resolveRef({ fs, dir: root, ref: 'HEAD' }),
              statusCount(root),
            ]);
            if (curHead === existing.headOid && dirty === 0 && !input.allowEmpty) {
              const reusedMarker: AtlasSafetyAnchorMarker = {
                ...existing,
                reentrantHit: true,
              };
              latestAtlasAnchorByProject.set(projectKey, reusedMarker);
              return {
                committed: false,
                skipped: true,
                headOid: curHead,
                message: commitMessage,
                stagedFilesCount: 0,
                changedFiles: [],
                atlasAnchorMarker: reusedMarker,
                reason: 'clean-worktree',
              };
            }
          } catch {
            // Fall through to fresh staging check if HEAD lookup fails.
          }
        }
      }

      const staged = await stageChangedFiles(root);

      if (staged.changedCount === 0 && !input.allowEmpty) {
        let resolvedHead = staged.headOid ?? null;
        if (!resolvedHead) {
          try {
            resolvedHead = await git.resolveRef({ fs, dir: root, ref: 'HEAD' });
          } catch {
            resolvedHead = null;
          }
        }
        let atlasAnchorMarker: AtlasSafetyAnchorMarker | undefined;
        if (trackAtlasAnchor) {
          atlasAnchorMarker = {
            anchorKey,
            projectPath: projectRoot,
            headOid: resolvedHead,
            committed: false,
            ...(input.atlasRevision !== undefined ? { atlasRevision: input.atlasRevision } : {}),
            ...(input.chapterId ? { chapterId: input.chapterId } : {}),
            ...(input.episodeId ? { episodeId: input.episodeId } : {}),
            ...(input.runId ? { runId: input.runId } : {}),
            label: input.label,
            createdAt: new Date().toISOString(),
            reentrantHit: false,
          };
          recordAtlasAnchorMarker(projectKey, atlasAnchorMarker);
        }
        return {
          committed: false,
          skipped: true,
          headOid: resolvedHead,
          message: commitMessage,
          stagedFilesCount: 0,
          changedFiles: [],
          ...(atlasAnchorMarker ? { atlasAnchorMarker } : {}),
          reason: 'clean-worktree',
        };
      }

      const oid = await git.commit({
        fs,
        dir: root,
        message: commitMessage,
        author: input.author ?? DEFAULT_CHECKPOINT_AUTHOR,
      });

      let appliedTag: string | undefined;
      if (input.tag) {
        const tagCandidate = await allocateNonCollidingTag(root, input.tag);
        if (tagCandidate) {
          try {
            await git.tag({ fs, dir: root, ref: tagCandidate, object: oid });
            appliedTag = tagCandidate;
          } catch (tagErr) {
            getLogger().warn(
              { projectPath: root, tag: tagCandidate, err: tagErr },
              'milestoneCheckpointService: tag creation skipped',
            );
          }
        }
      }

      noteSemanticCheckpointCommitted(root);
      try {
        notifyUI({ type: 'git:changed', projectPath: root });
      } catch {
        // Best-effort UI broadcast.
      }

      let atlasAnchorMarker: AtlasSafetyAnchorMarker | undefined;
      if (trackAtlasAnchor) {
        atlasAnchorMarker = {
          anchorKey,
          projectPath: projectRoot,
          headOid: oid,
          committed: true,
          ...(input.atlasRevision !== undefined ? { atlasRevision: input.atlasRevision } : {}),
          ...(input.chapterId ? { chapterId: input.chapterId } : {}),
          ...(input.episodeId ? { episodeId: input.episodeId } : {}),
          ...(input.runId ? { runId: input.runId } : {}),
          label: input.label,
          createdAt: new Date().toISOString(),
          reentrantHit: false,
        };
        recordAtlasAnchorMarker(projectKey, atlasAnchorMarker);
      }

      return {
        committed: true,
        skipped: false,
        oid,
        headOid: oid,
        message: commitMessage,
        ...(appliedTag ? { tag: appliedTag } : {}),
        stagedFilesCount: staged.changedCount,
        changedFiles: staged.changedFiles,
        ...(atlasAnchorMarker ? { atlasAnchorMarker } : {}),
      };
    };

    return isProjectLockHeld(projectRoot)
      ? await runInLock()
      : await withProjectLock(projectRoot, runInLock);
  } catch (err) {
    const errMessage = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      {
        projectPath: projectRoot,
        category: input.category,
        label: input.label,
        episodeId: input.episodeId,
        chapterId: input.chapterId,
        runId: input.runId,
        err: errMessage,
      },
      'milestoneCheckpointService: checkpoint failed (non-fatal)',
    );
    return {
      committed: false,
      skipped: false,
      reason: 'error',
      error: errMessage,
    };
  } finally {
    if (trackAtlasAnchor) {
      inFlightAtlasAnchorKeys.delete(compositeKey);
    }
  }
}

/**
 * Wave 8B: Reentrant safety-anchor checkpoint for Atlas auto-landing critical nodes.
 * Captures both `.closure/history/maps/atlas.json/` local ring snapshot and a Git
 * safety-anchor marker (idempotent/reentrant when called repeatedly on the same clean node).
 */
export async function createAtlasSafetyAnchorCheckpoint(input: {
  projectPath: string;
  label?: string;
  anchorKey?: string;
  atlasRevision?: number;
  episodeId?: string;
  chapterId?: string;
  runId?: string;
  tag?: string;
}): Promise<MilestoneCheckpointResult> {
  const scope = input.chapterId ?? input.episodeId;
  const label =
    input.label?.trim() ||
    (scope ? `地图自动落盘前安全锚点（${scope}）` : '地图自动落盘前安全锚点');
  return createMilestoneCheckpoint({
    projectPath: input.projectPath,
    category: 'atlas-auto-reflow',
    label,
    anchorKey: input.anchorKey,
    atlasRevision: input.atlasRevision,
    episodeId: input.episodeId,
    chapterId: input.chapterId,
    runId: input.runId,
    tag: input.tag,
  });
}

/**
 * Convenience helper for chapter settle / Batch 3 callers: records `[里程碑] 第N章《标题》定稿`
 * with collision-safe `ch/<N>` tag.
 */
export async function createChapterSettleCheckpoint(input: {
  projectPath: string;
  chapterId: string;
  chapterNumber?: number;
  chapterTitle?: string;
  wordCount?: number;
  episodeId?: string;
  runId?: string;
}): Promise<MilestoneCheckpointResult> {
  const numPart =
    typeof input.chapterNumber === 'number' &&
    Number.isFinite(input.chapterNumber) &&
    input.chapterNumber > 0
      ? `第${Math.floor(input.chapterNumber)}章`
      : input.chapterId;
  const titlePart = input.chapterTitle?.trim() ? `《${input.chapterTitle.trim()}》` : '';
  const wcPart =
    typeof input.wordCount === 'number' && Number.isFinite(input.wordCount) && input.wordCount > 0
      ? `（${Math.floor(input.wordCount).toLocaleString('en-US')}字）`
      : '';
  const tag =
    typeof input.chapterNumber === 'number' &&
    Number.isFinite(input.chapterNumber) &&
    input.chapterNumber > 0
      ? `ch/${Math.floor(input.chapterNumber)}`
      : `ch/${input.chapterId}`;

  return createMilestoneCheckpoint({
    projectPath: input.projectPath,
    category: 'chapter-settle',
    label: `${numPart}${titlePart}定稿${wcPart}`,
    tag,
    chapterId: input.chapterId,
    episodeId: input.episodeId,
    runId: input.runId,
  });
}

/**
 * Wave 7 M1/M9: Lightweight pure-code summary of the project's Git timeline state for
 * `L1 LiveStoryRadar` injection (branch, latest milestone commit, and dirty file count).
 */
export async function getTimelineRadarSummary(projectPath: string): Promise<TimelineRadarSummary> {
  if (typeof projectPath !== 'string' || projectPath.trim() === '') {
    return {
      isRepo: false,
      currentBranch: 'HEAD',
      isParallelBranch: false,
      latestCommit: null,
      dirtyCount: 0,
      summaryLine: '[Timeline] 版本管理未开启',
    };
  }
  const projectRoot = path.resolve(projectPath);
  try {
    if (!(await isGitRepo(projectRoot))) {
      return {
        isRepo: false,
        currentBranch: 'HEAD',
        isParallelBranch: false,
        latestCommit: null,
        dirtyCount: 0,
        summaryLine: '[Timeline] 版本管理未开启',
      };
    }
    const root = await getGitRoot(projectRoot);
    const [branch, dirty] = await Promise.all([currentBranch(root), statusCount(root)]);
    let latestCommit: TimelineRadarSummary['latestCommit'] = null;
    try {
      const logs = await git.log({ fs, dir: root, depth: 1 });
      if (logs[0]) {
        const entry = logs[0];
        let matchedTag: string | undefined;
        try {
          const tags = await git.listTags({ fs, dir: root });
          for (const t of tags) {
            const resolved = await git.resolveRef({ fs, dir: root, ref: `refs/tags/${t}` });
            if (resolved === entry.oid) {
              matchedTag = t;
              break;
            }
          }
        } catch {
          // ignore tag lookup error
        }
        latestCommit = {
          oid: entry.oid,
          shortOid: entry.oid.slice(0, 7),
          message: entry.commit.message.trim().split('\n')[0] ?? '',
          timestamp: entry.commit.author.timestamp,
          ...(matchedTag ? { tag: matchedTag } : {}),
        };
      }
    } catch {
      latestCommit = null;
    }

    const isParallelBranch = branch !== 'main' && branch !== 'master' && branch !== 'HEAD';
    const branchDesc = isParallelBranch ? `平行支线 ${branch}` : branch;
    const commitDesc = latestCommit
      ? `${latestCommit.shortOid}「${latestCommit.message}」`
      : '尚无存档节点';
    const summaryLine = `[Timeline] 当前剧情线: ${branchDesc} | 最近存档: ${commitDesc} | 未存档改动: ${dirty} 个文件`;

    return {
      isRepo: true,
      currentBranch: branch,
      isParallelBranch,
      latestCommit,
      dirtyCount: dirty,
      summaryLine,
    };
  } catch {
    return {
      isRepo: false,
      currentBranch: 'HEAD',
      isParallelBranch: false,
      latestCommit: null,
      dirtyCount: 0,
      summaryLine: '[Timeline] 版本状态暂不可读',
    };
  }
}
registerCheckpointPorts({
  createMilestoneCheckpoint: createMilestoneCheckpoint as never,
  createAtlasSafetyAnchorCheckpoint: createAtlasSafetyAnchorCheckpoint as never,
});
