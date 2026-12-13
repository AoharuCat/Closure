import {
  parseSourceUpdateCatalog,
  type SourceUpdateCatalogWork,
  type SourceUpdateCatalogInput,
  type SourceUpdateCatalogResult,
  type SourceUpdateCatalogRow,
} from '@closure/shared-contracts';
import { resolveEpisodeMetaForChapter } from '../../db/chapterChunkIndexer';
import { observeSourceLive, qualifySource } from '../../fs/sourceObserver';
import { readSourceUpdateStageState } from './sourceUpdateProducer';

/** Bounded live projections only. Does not prepare, claim, replay or cancel a native action. */
export async function inspectSourceUpdateCatalog(
  input: SourceUpdateCatalogInput,
  work: SourceUpdateCatalogWork,
): Promise<SourceUpdateCatalogResult> {
  const items: SourceUpdateCatalogRow[] = [];
  for (const chapterId of input.chapterIds) {
    const absent = { status: 'unavailable' as const, reason: 'episode-unmapped' };
    const observed = observeSourceLive(input.projectPath, {
      work,
      domain: 'chapter-file',
      sourceId: chapterId,
    });
    const row: SourceUpdateCatalogRow = {
      chapterId,
      sourceState: observed.ok
        ? { status: 'current' }
        : {
            status: 'unavailable',
            reason: observed.errorKind,
            detail: observed.message.slice(0, 4096),
          },
      ...(observed.ok ? { source: observed.observation.ref } : {}),
      world: absent,
      summary: absent,
      index: absent,
    };
    try {
      const mapping = await resolveEpisodeMetaForChapter(input.projectPath, chapterId);
      if (mapping.episodeId !== undefined) {
        row.episodeId = mapping.episodeId;
        if (
          mapping.episodeIndex !== null &&
          Number.isSafeInteger(mapping.episodeIndex) &&
          mapping.episodeIndex >= 0
        ) {
          row.episodeIndex = mapping.episodeIndex;
        }
        const stages = await readSourceUpdateStageState(input.projectPath, work.registryId, [
          mapping.episodeId,
        ]);
        const stage = stages[0];
        if (stage?.chapterId === chapterId && stage.episodeId === mapping.episodeId) {
          const boundState = (value: {
            status: SourceUpdateCatalogRow['world']['status'];
            reason?: string;
            detail?: string;
          }) => ({
            status: value.status,
            ...(value.reason !== undefined ? { reason: value.reason.slice(0, 256) } : {}),
            ...(value.detail !== undefined ? { detail: value.detail.slice(0, 4096) } : {}),
          });
          for (const key of ['world', 'summary', 'index'] as const) {
            row[key] = boundState(stage[key]);
          }
          row.promise = boundState(stage.promise);
          row.arc = boundState(stage.arc);
          row.mention = boundState(stage.mention);
          row.storySync = boundState(stage['story-sync']);
          row.atlas = boundState(stage.atlas);
          row.worldSim = boundState(stage['world-sim']);
        }
      }
      if (row.source) {
        const fresh = await qualifySource({ projectPath: input.projectPath, ref: row.source });
        row.sourceState = {
          status: fresh.status,
          ...(fresh.reason ? { reason: fresh.reason } : {}),
          ...(fresh.detail ? { detail: fresh.detail.slice(0, 4096) } : {}),
        };
      }
    } catch (error) {
      const failed = {
        status: 'unavailable' as const,
        reason: 'qualification-failed',
        detail: (error instanceof Error ? error.message : String(error)).slice(0, 4096),
      };
      row.world = failed;
      row.summary = failed;
      row.index = failed;
    }
    items.push(row);
  }
  return parseSourceUpdateCatalog(input, {
    projectPath: input.projectPath,
    work,
    items,
    checkedAtMs: Date.now(),
  });
}
