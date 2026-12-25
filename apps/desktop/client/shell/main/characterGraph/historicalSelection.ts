import { z } from 'zod';
import {
  orderedEpisodeWitness,
  resolveChapterIdForEpisode,
  worldSliceSchema,
  type SourceRef,
} from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import { NarrativeReadScope } from '../db/narrativeReadQualification';
import { resolveReadCharacterSubject } from '@closure/storage-engine/db/retrievalIdentity';
import { getWorldSubject, latestPublishedWorldGeneration } from '../db/worldStateRepository';
import { observeSourceLive } from '../fs/sourceObserver';
import type { ToolHandlerContext } from '../ipc/toolHandlers/types';
import type { ReadContextProjectFacts } from '@closure/storage-engine/fs/readContextProjectFacts';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  CharacterGraphBudgetExceeded,
  CharacterGraphUnavailable,
  type GraphWorkBudget,
} from './context';
import type { GraphActualTimeRead, GraphActualTimeWitness } from './actualTime';

const timeRowSchema = worldSliceSchema
  .pick({ id: true, episodeId: true, storyTime: true })
  .extend({ episodeId: z.string().min(1) });

import type { GraphReadSelectionOptions } from '@closure/shared-contracts/contracts/character-graph-bridge';
export type {
  GraphReadSelectionOptions,
  GraphReadSelectionRequest,
} from '@closure/shared-contracts/contracts/character-graph-bridge';

interface LegacyGraphSelectionTimeWitness {
  option: Extract<GraphReadSelectionOptions['times'][number], { kind: 'legacy-record-order' }>;
  row: { id: string; episodeId: string; storyTime: number };
  generation: SourceRef;
}
export type GraphSelectionTimeWitness =
  | LegacyGraphSelectionTimeWitness
  | {
      option: Extract<GraphReadSelectionOptions['times'][number], { kind: 'actual-ordinal' }>;
      witness: GraphActualTimeWitness;
    };

export function graphReadHorizons(
  projectId: string,
  sourceRevision: string,
  facts: ReadContextProjectFacts,
  work: GraphWorkBudget,
) {
  const witness = orderedEpisodeWitness(facts.episodeOutlines, nativeSourceHash);
  if (!witness) throw new CharacterGraphUnavailable('selection-episode-order-unavailable');
  const horizons: GraphReadSelectionOptions['horizons'][number][] = [];
  for (const [ordinal, episodeId] of witness.orderedEpisodeIds.entries()) {
    work.charge('sourceReads');
    const chapterId = resolveChapterIdForEpisode(
      facts.episodeOutlines,
      facts.novelChapters,
      episodeId,
      undefined,
    );
    if (!chapterId) continue;
    const value = { episodeId, chapterId, ordinal, boundary: 'before-episode' as const };
    horizons.push({ id: nativeSourceHash({ projectId, sourceRevision, ...value }), ...value });
    if (work.read(() => latestPublishedWorldGeneration(projectId, episodeId))?.basis) {
      const published = {
        episodeId,
        chapterId,
        ordinal,
        boundary: 'through-published-episode' as const,
      };
      horizons.push({
        id: nativeSourceHash({ projectId, sourceRevision, ...published }),
        ...published,
      });
    }
  }
  return horizons;
}

/** Exact existing source-card bridge. Alias/name similarity supplies no identity. */
export function graphReadCharacters(
  projectId: string,
  facts: ReadContextProjectFacts,
  work: GraphWorkBudget,
) {
  const characters: { cardId: string; subjectId: string }[] = [];
  for (const cardId of facts.characterCardIds) {
    const subjectId = work.read(() => resolveReadCharacterSubject(projectId, cardId));
    if (subjectId && work.read(() => getWorldSubject(projectId, subjectId))?.type === 'character')
      characters.push({ cardId, subjectId });
  }
  return characters;
}

/** The supplied host is the actual committed native H-only author read. T is
 * unknown here: this returns bounded selector metadata, never world facts or a
 * usable data-read scope. The eventual select must commit the exact full choice. */
export async function graphReadTimeOptions(input: {
  projectId: string;
  sourceRevision: string;
  host: ToolHandlerContext;
  work: GraphWorkBudget;
  readActualTimes?: (scope: NarrativeReadScope) => Promise<GraphActualTimeRead>;
}) {
  const { projectId, host, work, sourceRevision } = input;
  const scope = await work.read(() => NarrativeReadScope.open(projectId, host, work));
  const generations: { episodeId: string; source: SourceRef }[] = [];
  for (const chapter of scope.chapters.values()) {
    work.charge('sourceReads');
    if (chapter.targetPreEdit || !(await scope.qualifyEpisode(chapter.episodeId))) continue;
    const observed = work.read(() =>
      observeSourceLive(
        host.projectDir,
        {
          work: { namespace: 'project', registryId: projectId, workId: scope.context.workId },
          domain: 'world-generation',
          sourceId: chapter.episodeId,
        },
        work.signal,
      ),
    );
    if (observed.ok)
      generations.push({ episodeId: chapter.episodeId, source: observed.observation.ref });
  }
  const sql = `SELECT id,episode_id AS episodeId,story_time AS storyTime FROM closure_world_slice
    WHERE project_id=? AND episode_id IN (SELECT value FROM json_each(?)) ORDER BY story_time,id LIMIT ?`;
  const limit = Math.max(1, work.remaining - 2);
  const bindings = [projectId, JSON.stringify(generations.map((item) => item.episodeId)), limit];
  const rows = z.array(timeRowSchema).parse(
    work.read(() =>
      getDb()
        .prepare(sql)
        .all(...bindings),
    ),
  );
  if (rows.length === limit) throw new CharacterGraphBudgetExceeded();
  scope.pinWorldSelection(sql, bindings, rows);
  const times: LegacyGraphSelectionTimeWitness[] = [];
  for (const row of rows) {
    work.charge('sourceReads');
    if (times.some((item) => item.option.ceiling === row.storyTime)) continue;
    const generation = generations.find((item) => item.episodeId === row.episodeId);
    if (!generation) throw new Error('character-graph:selection-generation-membership-changed');
    times.push({
      option: {
        id: nativeSourceHash({
          projectId,
          sourceRevision,
          h: scope.context.h,
          order: scope.context.presentationOrder,
          ceiling: row.storyTime,
        }),
        kind: 'legacy-record-order',
        ceiling: row.storyTime,
      },
      row,
      generation: generation.source,
    });
  }
  await scope.revalidate();
  scope.assertSourcesCurrent();
  const actual = input.readActualTimes ? await input.readActualTimes(scope) : undefined;
  const result: GraphSelectionTimeWitness[] = [...times];
  for (const value of actual?.times ?? []) {
    work.charge('sourceReads');
    const option = {
      id: nativeSourceHash({
        projectId,
        sourceRevision,
        h: scope.context.h,
        order: scope.context.presentationOrder,
        ordinalDomainRef: value.ordinalDomainRef,
        point: value.point,
      }),
      kind: 'actual-ordinal' as const,
      ordinalDomainRef: value.ordinalDomainRef,
      point: value.point,
    };
    if (!result.some((item) => item.option.id === option.id))
      result.push({ option, witness: value.witness });
  }
  work.signal.throwIfAborted();
  return {
    times: result,
    scope,
    actualAvailable: Boolean(actual?.times.length),
    assertCurrent() {
      scope.assertSourcesCurrent();
      actual?.assertCurrent();
    },
  };
}
