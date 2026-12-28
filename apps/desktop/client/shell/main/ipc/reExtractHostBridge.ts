import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  resolveEpisodeIdForChapter,
  stripChapterFrontmatter,
  type CastDeclaration,
  type MentionSignal,
  type ReExtractChapterResult,
  type ResolvableChapter,
  type ResolvableEpisode,
  type WorldPatch,
} from '@closure/shared-contracts';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { assertWithinProject, assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import { getLogger } from '@closure/shell-core/logger';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import {
  queryMentionLedger,
  readMentionBasisJson,
} from '@closure/storage-engine/db/mentionLedgerRepository';
import {
  settleChapterProseAndEvolution,
  writeLintChapterLedger,
  type PostWriteSelfEvolutionCallbackResult,
  type PostWriteSelfEvolutionRecordInput,
} from '@closure/desktop-agent';
import { recordEpisodeMentionsCore } from '../db/mentionLedgerMaterialize';
import { materializeChapterSummaryCore, worldSliceEpisodeId } from '../db/worldStateMaterialize';
import {
  collectAdultProjectEpisodeIds,
  listChapterSummaries,
  listWorldSlices,
} from '../db/worldStateRepository';
import { runWithActiveReExtractChapterScope } from '../runtime/piDurable/syncChapterStateParentScope';
import { settleStorySyncSettingMdPatches } from './toolHandlers/settingMdSurgicalGuardBridge';
import { captureStorySyncBaselinesFromDisk } from './toolHandlers/storySyncAuthorPreserve';

const RE_EXTRACT_HOST_BRIDGE_SYMBOL = Symbol.for('closure.reExtractChapterHostBridge');

interface ReExtractMentionInput {
  readonly episodeId: string;
  readonly draftText: string;
  readonly declaration?: CastDeclaration;
  readonly plannedAssetRefs?: readonly string[];
}

interface ReExtractMentionResult {
  readonly ok: boolean;
  readonly rowCount?: number;
  readonly signals?: readonly MentionSignal[];
  readonly synopsis?: string;
  readonly degradedReasons?: readonly string[];
  readonly rows?: readonly Record<string, unknown>[];
  readonly reason?: string;
}

export interface PublishedEpisodeWorldEventsArtifact {
  readonly writes: ReadonlyArray<{
    readonly sliceId: string;
    readonly episodeId: string;
    readonly storyTime: number;
    readonly title: string;
    readonly patchCount: number;
    readonly subjectCount: number;
    readonly patches: readonly WorldPatch[];
  }>;
  readonly totalPatches: number;
  readonly totalSubjects: number;
  readonly writeErrors: readonly string[];
  readonly backfilledFromPublished?: true;
}

interface ReExtractHostBridge {
  forProject(
    projectPath: string,
    chapterId: string,
    episodeId: string,
  ): {
    loadEpisodeWorldPatches(episodeId: string): Promise<readonly WorldPatch[] | undefined>;
    loadEpisodeWorldEvents(
      episodeId: string,
    ): Promise<PublishedEpisodeWorldEventsArtifact | undefined>;
    recordReExtractedMentions(input: ReExtractMentionInput): Promise<ReExtractMentionResult>;
  };
}

let registered = false;

function isEpisodeBlockedByTrack(
  projectPath: string,
  chapterId: string,
  episodeId: string,
): boolean {
  const track = resolveProjectEffectiveRatingTrack(projectPath, {
    targetChapterId: chapterId,
    targetEpisodeId: episodeId,
  });
  if (track.allowAdult) return false;
  return collectAdultProjectEpisodeIds(projectPath).has(episodeId);
}

function readScopedMentionLedgerRows(
  projectPath: string,
  chapterId: string,
  episodeId: string,
  projectId: string,
): Record<string, unknown>[] {
  const allRows = queryMentionLedger(projectId) as unknown as Record<string, unknown>[];
  const track = resolveProjectEffectiveRatingTrack(projectPath, {
    targetChapterId: chapterId,
    targetEpisodeId: episodeId,
  });
  if (track.allowAdult) return allRows;
  const adultEpisodeIds = collectAdultProjectEpisodeIds(projectPath);
  return allRows.filter(
    (row) => typeof row.episodeId !== 'string' || !adultEpisodeIds.has(row.episodeId),
  );
}

/**
 * Read-only projection of an episode's already-published world slices into the
 * `world_state.events` artifact shape so `skipWorldExtraction` re-extract runs
 * supply downstream `promise-emergence-node` / `storytime-drift-node` and stats
 * without mutating DB or leaking restricted adult slices.
 */
export function loadPublishedEpisodeWorldEventsArtifact(
  projectPath: string,
  chapterId: string,
  episodeId: string | undefined,
): PublishedEpisodeWorldEventsArtifact | undefined {
  const resolvedProject = path.resolve(projectPath);
  if (isShowcaseSandboxTarget(resolvedProject) || !episodeId) return undefined;
  if (isEpisodeBlockedByTrack(resolvedProject, chapterId, episodeId)) {
    return { writes: [], totalPatches: 0, totalSubjects: 0, writeErrors: [] };
  }
  const projectId = getProject(resolvedProject)?.projectId;
  if (!projectId) return undefined;
  const slices = listWorldSlices(projectId, { withPatches: true }).filter(
    (slice) => worldSliceEpisodeId(slice) === episodeId,
  );
  if (slices.length === 0) return undefined;
  const allSubjects = new Set<string>();
  let totalPatches = 0;
  const writes = slices.map((slice) => {
    const patches = slice.patches ?? [];
    const sliceSubjects = new Set<string>();
    for (const p of patches) {
      if (typeof p.subjectId === 'string' && p.subjectId.length > 0) {
        sliceSubjects.add(p.subjectId);
        allSubjects.add(p.subjectId);
      }
    }
    totalPatches += patches.length;
    return {
      sliceId: slice.id,
      episodeId,
      storyTime: slice.storyTime,
      title: slice.title,
      patchCount: patches.length,
      subjectCount: sliceSubjects.size,
      patches,
    };
  });
  return {
    writes,
    totalPatches,
    totalSubjects: allSubjects.size,
    writeErrors: [],
    backfilledFromPublished: true,
  };
}

export function backfillSkipWorldExtractionStats(
  projectPath: string,
  chapterId: string,
  episodeId: string | undefined,
  result: ReExtractChapterResult,
): void {
  if (!result.ok || !result.stats || result.stats.worldWrites > 0 || result.stats.worldPatches > 0)
    return;
  const published = loadPublishedEpisodeWorldEventsArtifact(
    projectPath,
    result.chapterId ?? chapterId,
    result.episodeId ?? episodeId,
  );
  if (!published) return;
  result.stats.worldWrites = published.writes.length;
  result.stats.worldPatches = published.totalPatches;
}

export function parseSqliteOrIsoTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const trimmed = raw.trim();
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
      ? `${trimmed.replace(' ', 'T')}Z`
      : trimmed;
    const parsed = Date.parse(normalized);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return 0;
}

export function createShellReExtractChapterHostBridge(): ReExtractHostBridge {
  return {
    forProject(projectPath, chapterId, expectedEpisodeId) {
      const resolvedProject = path.resolve(projectPath);
      return {
        async loadEpisodeWorldPatches(episodeId) {
          if (isShowcaseSandboxTarget(resolvedProject)) return undefined;
          const targetEpisode = episodeId || expectedEpisodeId;
          if (!targetEpisode) return undefined;
          if (isEpisodeBlockedByTrack(resolvedProject, chapterId, targetEpisode)) return [];
          const projectId = getProject(resolvedProject)?.projectId;
          if (!projectId) return undefined;
          const slices = listWorldSlices(projectId, { withPatches: true }).filter(
            (slice) => worldSliceEpisodeId(slice) === targetEpisode,
          );
          return slices.flatMap((slice) => slice.patches ?? []);
        },
        async loadEpisodeWorldEvents(episodeId) {
          return loadPublishedEpisodeWorldEventsArtifact(
            resolvedProject,
            chapterId,
            episodeId || expectedEpisodeId,
          );
        },
        async recordReExtractedMentions(input) {
          if (isShowcaseSandboxTarget(resolvedProject)) {
            return { ok: false, reason: 'showcase-sandbox-readonly' };
          }
          assertWritableSafePath(resolvedProject);
          if (input.episodeId !== expectedEpisodeId) {
            return { ok: false, reason: 'reextract-episode-mismatch' };
          }
          if (isEpisodeBlockedByTrack(resolvedProject, chapterId, input.episodeId)) {
            return { ok: false, reason: 'rating-track-blocked' };
          }
          const projectId = getProject(resolvedProject)?.projectId;
          if (!projectId) {
            return { ok: false, reason: 'project_not_registered' };
          }
          // Preserve an intact native write_chapter byte-assembly receipt without downgrading.
          if (readMentionBasisJson(projectId, input.episodeId) !== null) {
            const rows = readScopedMentionLedgerRows(
              resolvedProject,
              chapterId,
              input.episodeId,
              projectId,
            );
            const epRowCount = rows.filter((r) => r.episodeId === input.episodeId).length;
            return {
              ok: true,
              rowCount: epRowCount,
              signals: [],
              synopsis: 'no_declaration',
              degradedReasons: ['native-mention-basis-preserved'],
              rows,
            };
          }
          try {
            const res = await recordEpisodeMentionsCore(
              projectId,
              resolvedProject,
              input.episodeId,
              {
                ...(input.declaration !== undefined ? { declaration: input.declaration } : {}),
                draftText: input.draftText,
                ...(input.plannedAssetRefs !== undefined
                  ? { plannedAssetRefs: input.plannedAssetRefs }
                  : {}),
              },
            );
            const rows = readScopedMentionLedgerRows(
              resolvedProject,
              chapterId,
              input.episodeId,
              projectId,
            );
            return {
              ok: true,
              rowCount: res.rowCount,
              signals: res.signals,
              synopsis: res.synopsis,
              degradedReasons: res.degradedReasons,
              rows,
            };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            getLogger().warn(
              { err: msg, projectId, episodeId: input.episodeId },
              'reExtractHostBridge: recordReExtractedMentions failed',
            );
            return { ok: false, reason: msg };
          }
        },
      };
    },
  };
}

export function ensureReExtractChapterHostBridgeRegistered(): void {
  if (registered) return;
  (globalThis as Record<symbol, ReExtractHostBridge | undefined>)[RE_EXTRACT_HOST_BRIDGE_SYMBOL] =
    createShellReExtractChapterHostBridge();
  registered = true;
}

/**
 * Runs `runtime.reExtractChapter` under an authorized per-project re-extract scope
 * so internal derived-write tools (including `materialize_chapter_summary`) are
 * admitted for this exact project while external callers stay fail-closed.
 */
export function runScopedReExtractChapter(
  projectPath: string,
  sessionId: string,
  run: () => Promise<ReExtractChapterResult>,
): Promise<ReExtractChapterResult> {
  ensureReExtractChapterHostBridgeRegistered();
  captureStorySyncBaselinesFromDisk(projectPath);
  return runWithActiveReExtractChapterScope(
    { projectPath, sessionId, source: 're-extract-chapter' },
    run,
  );
}

export async function ensureEpisodeSummaryMaterializedBestEffort(input: {
  readonly projectPath: string;
  readonly chapterId: string;
  readonly episodeId?: string;
  readonly logLabel?: string;
}): Promise<boolean> {
  const resolvedProject = path.resolve(input.projectPath);
  if (isShowcaseSandboxTarget(resolvedProject)) return false;
  let targetEpisodeId = input.episodeId?.trim() || undefined;
  if (!targetEpisodeId) {
    try {
      const { loadProject } = await import('../sync');
      const doc = loadProject(resolvedProject) as Record<string, unknown> | null;
      const rawEpisodes = Array.isArray(doc?.episode_outlines)
        ? (doc.episode_outlines as Array<{ id?: unknown; index?: unknown }>).filter(
            (ep): ep is ResolvableEpisode =>
              typeof ep?.id === 'string' && typeof ep?.index === 'number',
          )
        : [];
      const rawChapters = Array.isArray(
        (doc?.novel as { chapters?: unknown } | undefined)?.chapters,
      )
        ? (
            doc!.novel as { chapters: Array<{ id?: unknown; sort_order?: unknown }> }
          ).chapters.filter((ch): ch is ResolvableChapter => typeof ch?.id === 'string')
        : [];
      targetEpisodeId = resolveEpisodeIdForChapter(rawEpisodes, rawChapters, input.chapterId);
    } catch {
      targetEpisodeId = undefined;
    }
  }
  if (!targetEpisodeId) return false;
  try {
    const projectId = getProject(resolvedProject)?.projectId;
    if (!projectId || isEpisodeBlockedByTrack(resolvedProject, input.chapterId, targetEpisodeId)) {
      return false;
    }
    const hasSummaryRow = listChapterSummaries(projectId).some(
      (row) => row.episodeId === targetEpisodeId,
    );
    if (!hasSummaryRow) {
      await materializeChapterSummaryCore(projectId, resolvedProject, targetEpisodeId);
      return true;
    }
    return false;
  } catch (summaryErr) {
    getLogger().warn(
      {
        err: summaryErr instanceof Error ? summaryErr.message : String(summaryErr),
        projectPath: input.projectPath,
        chapterId: input.chapterId,
        episodeId: targetEpisodeId,
      },
      `${input.logLabel ?? 're_extract'}: fallback materializeChapterSummaryCore failed (best-effort)`,
    );
    return false;
  }
}

export async function finalizeReExtractedChapterPostWriteHelper(input: {
  projectPath: string;
  chapterId: string;
  episodeId?: string;
  autonomy: 'readonly' | 'suggest' | 'auto';
  result: ReExtractChapterResult;
  refreshPrefix: 're_extract' | 'sync_chapter_state';
  logLabel?: string;
  onRecordSelfEvolution: (
    payload: PostWriteSelfEvolutionRecordInput,
  ) => PostWriteSelfEvolutionCallbackResult;
  clearChapterStale: (projectPath: string, chapterId: string) => Promise<void>;
}): Promise<void> {
  const {
    projectPath,
    chapterId,
    episodeId,
    autonomy,
    result,
    refreshPrefix,
    logLabel,
    onRecordSelfEvolution,
    clearChapterStale,
  } = input;
  const resolvedChapterId = result.chapterId ?? chapterId;
  const resolvedEpisodeId = result.episodeId ?? episodeId;
  try {
    const chapterPath = path.join(projectPath, 'chapters', `${resolvedChapterId}.md`);
    assertWithinProject(projectPath, chapterPath);
    const raw = await readFile(chapterPath, 'utf-8').catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (raw !== null) {
      const bodyText = stripChapterFrontmatter(raw);
      if (bodyText.trim().length > 0) {
        await writeLintChapterLedger({ projectPath, chapterId: resolvedChapterId, text: bodyText });
        await settleChapterProseAndEvolution({
          projectPath,
          chapterId: resolvedChapterId,
          ...(resolvedEpisodeId ? { episodeId: resolvedEpisodeId } : {}),
          text: bodyText,
          permissionMode: autonomy,
          onRecordSelfEvolution,
        });
      }
    }
  } catch (lintErr) {
    if (logLabel) {
      getLogger().warn(
        {
          err: lintErr instanceof Error ? lintErr.message : String(lintErr),
          projectPath,
          chapterId: resolvedChapterId,
        },
        `${logLabel}: lint/evolution settlement skipped (best-effort)`,
      );
    }
  }
  const settled = await settleStorySyncSettingMdPatches(projectPath, resolvedChapterId, result);
  await ensureEpisodeSummaryMaterializedBestEffort({
    projectPath,
    chapterId: resolvedChapterId,
    ...(resolvedEpisodeId ? { episodeId: resolvedEpisodeId } : {}),
    logLabel: logLabel ?? refreshPrefix,
  });
  if (!settled.blocked) {
    await clearChapterStale(projectPath, resolvedChapterId);
  }
  void import('../graphRag/applicationProduction')
    .then((m) =>
      m.scheduleBestEffortSdkNwmPostWriteRefresh({
        projectPath,
        reason: `${refreshPrefix}:${resolvedChapterId}`,
      }),
    )
    .catch(() => undefined);
}
