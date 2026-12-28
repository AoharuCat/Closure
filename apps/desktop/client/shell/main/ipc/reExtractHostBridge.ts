import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  stripChapterFrontmatter,
  type CastDeclaration,
  type MentionSignal,
  type ReExtractChapterResult,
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

interface ReExtractHostBridge {
  forProject(
    projectPath: string,
    chapterId: string,
    episodeId: string,
  ): {
    loadEpisodeWorldPatches(episodeId: string): Promise<readonly WorldPatch[] | undefined>;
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
  if (resolvedEpisodeId && !isShowcaseSandboxTarget(path.resolve(projectPath))) {
    try {
      const resolvedProject = path.resolve(projectPath);
      const projectId = getProject(resolvedProject)?.projectId;
      if (
        projectId &&
        !isEpisodeBlockedByTrack(resolvedProject, resolvedChapterId, resolvedEpisodeId)
      ) {
        const hasSummaryRow = listChapterSummaries(projectId).some(
          (row) => row.episodeId === resolvedEpisodeId,
        );
        if (!hasSummaryRow) {
          await materializeChapterSummaryCore(projectId, resolvedProject, resolvedEpisodeId);
        }
      }
    } catch (summaryErr) {
      getLogger().warn(
        {
          err: summaryErr instanceof Error ? summaryErr.message : String(summaryErr),
          projectPath,
          chapterId: resolvedChapterId,
          episodeId: resolvedEpisodeId,
        },
        `${logLabel ?? refreshPrefix}: fallback materializeChapterSummaryCore failed (best-effort)`,
      );
    }
  }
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
