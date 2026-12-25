import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { foldPathForDenyOrKey, type BookDistributionProfile } from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { withProjectPersistenceAdmission } from '../../agent/persistence';
import { logger } from '../../logger';
import {
  extractChapterRuleOverrides,
  filterWorldMemoryForTargetChapter,
  loadDualTrackChapterRecordsSync,
  loadProjectWritingRulesSync,
  resolveCrossChapterCanonContext,
  type CrossChapterContextResolution,
  type DualTrackMemoryEntry,
} from '../../writing-rules';

export function applyDualTrackCanonIsolationToArtifacts(params: {
  projectPath: string;
  episodeId: string;
  chapterId?: string;
  initialArtifacts: Record<string, unknown>;
}): CrossChapterContextResolution | null {
  const { projectPath, episodeId, chapterId, initialArtifacts } = params;
  const rulesConfig = loadProjectWritingRulesSync(projectPath, initialArtifacts);
  const chapters = loadDualTrackChapterRecordsSync(projectPath, initialArtifacts, {
    includeBodies: true,
  });
  const targetChapterId = chapterId ?? episodeId;
  const targetOverrides = extractChapterRuleOverrides(initialArtifacts, {
    projectPath,
    chapterId: targetChapterId,
    episodeId,
  });

  const hasDualTrackMetadata = chapters.some(
    (ch) =>
      (ch.chapterKind !== undefined && ch.chapterKind !== 'mainline') ||
      ch.distributionMode === 'internal_unlocked' ||
      (ch.canonMemoryPolicy !== undefined && ch.canonMemoryPolicy !== 'full_canon_merge') ||
      Boolean(ch.sanitizedFactSummary),
  );
  const hasExplicitMemoryOrTail =
    typeof initialArtifacts['previous_chapter_tail'] === 'string' ||
    Array.isArray(initialArtifacts['dual_track_memory_entries']) ||
    (initialArtifacts['writing_memory'] !== undefined &&
      typeof initialArtifacts['writing_memory'] === 'object') ||
    (initialArtifacts['world_memory'] !== undefined &&
      typeof initialArtifacts['world_memory'] === 'object');

  if (
    chapters.length === 0 &&
    !rulesConfig &&
    !hasDualTrackMetadata &&
    !targetOverrides?.distributionPolicy &&
    !hasExplicitMemoryOrTail &&
    typeof initialArtifacts['book_distribution_profile'] !== 'string'
  ) {
    return null;
  }

  const bookDistributionProfile =
    typeof initialArtifacts['book_distribution_profile'] === 'string'
      ? (initialArtifacts['book_distribution_profile'] as BookDistributionProfile)
      : (rulesConfig?.bookDistributionProfile ?? 'public_serialized');

  const effectiveChapters = (() => {
    if (!targetOverrides?.distributionPolicy) return chapters;
    const idx = chapters.findIndex((c) => c.id === targetChapterId);
    if (idx >= 0) {
      const next = [...chapters];
      next[idx] = { ...next[idx]!, ...targetOverrides.distributionPolicy };
      return next;
    }
    return [
      ...chapters,
      {
        id: targetChapterId,
        title: targetChapterId,
        ...targetOverrides.distributionPolicy,
      },
    ];
  })();

  const rawMemoryEntries = Array.isArray(initialArtifacts['dual_track_memory_entries'])
    ? (initialArtifacts['dual_track_memory_entries'] as DualTrackMemoryEntry[])
    : undefined;

  const canonResolution = resolveCrossChapterCanonContext({
    chapters: effectiveChapters,
    targetChapterId,
    bookDistributionProfile,
    ...(rawMemoryEntries ? { memoryEntries: rawMemoryEntries } : {}),
  });

  if (
    canonResolution.previousChapterTail ||
    typeof initialArtifacts['previous_chapter_tail'] === 'string'
  ) {
    initialArtifacts['previous_chapter_tail'] = canonResolution.previousChapterTail;
  }
  if (canonResolution.sanitizedBridgeFacts.length > 0) {
    initialArtifacts['sanitized_bridge_facts'] = canonResolution.sanitizedBridgeFacts;
  }
  if (rawMemoryEntries) {
    initialArtifacts['dual_track_memory_entries'] = canonResolution.allowedMemoryEntries;
  }

  if (
    initialArtifacts['world_memory'] &&
    typeof initialArtifacts['world_memory'] === 'object' &&
    !Array.isArray(initialArtifacts['world_memory'])
  ) {
    initialArtifacts['world_memory'] = filterWorldMemoryForTargetChapter({
      worldMemory: initialArtifacts['world_memory'] as Record<string, unknown>,
      chapters: effectiveChapters,
      targetChapterId,
      bookDistributionProfile,
    });
  }

  if (
    initialArtifacts['writing_memory'] &&
    typeof initialArtifacts['writing_memory'] === 'object' &&
    !Array.isArray(initialArtifacts['writing_memory'])
  ) {
    const wm = initialArtifacts['writing_memory'] as Record<string, unknown>;
    if (wm.actual && typeof wm.actual === 'object' && !Array.isArray(wm.actual)) {
      initialArtifacts['writing_memory'] = {
        ...wm,
        actual: filterWorldMemoryForTargetChapter({
          worldMemory: wm.actual as Record<string, unknown>,
          chapters: effectiveChapters,
          targetChapterId,
          bookDistributionProfile,
        }),
      };
    } else {
      initialArtifacts['writing_memory'] = filterWorldMemoryForTargetChapter({
        worldMemory: wm,
        chapters: effectiveChapters,
        targetChapterId,
        bookDistributionProfile,
      });
    }
  }

  initialArtifacts['dual_track_canon_context'] = {
    bookDistributionProfile,
    targetChapterId,
    tailSourceChapterId: canonResolution.tailSourceChapterId,
    isolatedRawChapterIds: canonResolution.isolatedRawChapterIds,
    sanitizedBridgeFacts: canonResolution.sanitizedBridgeFacts,
    exemptFromPublicAuditRedline: canonResolution.exemptFromPublicAuditRedline,
  };

  return canonResolution;
}

const projectLockChains = new Map<string, Promise<unknown>>();

function canonicalProjectLockKey(projectPath: string): string {
  let resolved = path.resolve(projectPath);
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    // non-existent path retains lexical key
  }
  return foldPathForDenyOrKey(resolved);
}

export async function withProjectLock<T>(projectDir: string, op: () => Promise<T> | T): Promise<T> {
  const key = canonicalProjectLockKey(projectDir);
  const prev = projectLockChains.get(key) ?? Promise.resolve();
  const result = prev.then(
    () => op(),
    () => op(),
  );
  const tail = result.then(
    () => {
      if (projectLockChains.get(key) === tail) projectLockChains.delete(key);
    },
    () => {
      if (projectLockChains.get(key) === tail) projectLockChains.delete(key);
    },
  );
  projectLockChains.set(key, tail);
  return result;
}

export async function persistCandidateTitlesToProjectYaml(
  projectPath: string,
  chapterId: string | undefined,
  candidateTitles: readonly string[] | undefined,
  skillExecutor?: unknown,
): Promise<void> {
  const cleanId = typeof chapterId === 'string' ? chapterId.trim() : '';
  const cleanCandidates = Array.isArray(candidateTitles)
    ? candidateTitles
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    : [];
  if (!projectPath || !cleanId || cleanCandidates.length === 0) return;

  const yamlPath = path.resolve(projectPath, 'project.yaml');
  if (!existsSync(yamlPath)) return;

  const runWrite = async (): Promise<void> => {
    const rawText = readFileSync(yamlPath, 'utf-8');
    const parsed = yaml.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const doc = parsed as Record<string, unknown>;
    const novel = doc.novel as Record<string, unknown> | undefined;
    if (!novel || !Array.isArray(novel.chapters)) return;
    const matched = novel.chapters.find(
      (ch) => ch && typeof ch === 'object' && (ch as Record<string, unknown>).id === cleanId,
    ) as Record<string, unknown> | undefined;
    if (!matched) return;
    if (
      Array.isArray(matched.candidate_titles) &&
      JSON.stringify(matched.candidate_titles) === JSON.stringify(cleanCandidates)
    ) {
      return;
    }
    matched.candidate_titles = cleanCandidates;
    const serialized = yaml.stringify(doc, { lineWidth: 120, aliasDuplicateObjects: false });
    atomicWriteFileSync(yamlPath, serialized, 'utf-8');
  };

  try {
    const externalLock = (
      skillExecutor as
        | { withProjectLock?: <R>(dir: string, fn: () => Promise<R> | R) => Promise<R> }
        | undefined
    )?.withProjectLock;
    await withProjectPersistenceAdmission(projectPath, () =>
      withProjectLock(projectPath, () =>
        typeof externalLock === 'function' ? externalLock(projectPath, runWrite) : runWrite(),
      ),
    );
  } catch (err) {
    logger.warn(
      {
        err: err instanceof Error ? err.message : String(err),
        projectPath,
        chapterId: cleanId,
      },
      'write_chapter: best-effort candidate_titles sync skipped',
    );
  }
}
