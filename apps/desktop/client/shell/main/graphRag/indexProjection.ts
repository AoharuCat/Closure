import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  sameSourceIdentity,
  sameSourceRevision,
  type Json,
  type NarrativeAssertion,
  type SdkNwmChunk,
  type SdkNwmProjection,
} from '@closure/shared-contracts';
import { narrativeAssertionOutsideTime } from '@closure/shared-contracts/agent-tools';
import type { NarrativeReadScope } from '../db/narrativeReadQualification';
import {
  latestPublishedWorldGeneration,
  listWorldPatches,
  listWorldSubjects,
} from '../db/worldStateRepository';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { narrativeAssertionsFromGeneration } from './narrativePublication';
import { buildNarrativeSdkProjection } from '@closure/storage-engine/graphRag/narrativeProjection';
import { captureSdkNwmScopeView, type SdkNwmScopeCapture, type SdkNwmScopeGap } from './scopeView';

function supported(assertion: NarrativeAssertion, chunks: readonly SdkNwmChunk[]): boolean {
  const { sourceRef, span } = assertion.evidence;
  return chunks.some(
    (chunk) =>
      sameSourceIdentity(chunk.source, sourceRef) &&
      sameSourceRevision(chunk.source, sourceRef) &&
      chunk.span.start <= span.fullStart &&
      chunk.span.end >= span.fullEnd &&
      createHash('sha256')
        .update(
          chunk.text.slice(span.fullStart - chunk.span.start, span.fullEnd - chunk.span.start),
        )
        .digest('hex') === span.spanSha256,
  );
}

/** The same producer prepares build and read availability. Only existing
 * source qualification admits text/claims; this never extracts or writes canon. */
export async function prepareSdkNwmIndexView(input: {
  db: Database.Database;
  scope: NarrativeReadScope;
  branchId: string;
}): Promise<{ capture: SdkNwmScopeCapture; projection: SdkNwmProjection; evidenceOnly: string[] }> {
  const { db, scope } = input;
  await scope.prepareEntries();
  await scope.revalidate();
  scope.assertSourcesCurrent();
  const gaps: SdkNwmScopeGap[] = [];
  const episodes = new Set<string>();
  const pov = scope.context.pov;
  if (pov.kind === 'unavailable') throw new Error('sdk-nwm/pov-unavailable');
  if (pov.kind === 'character') {
    // These exact publications were reopened by the existing accepted-disclosure
    // path. Whole-generation author dependencies do not grant character access.
    for (const entry of scope.coveredEntries.values())
      for (const fact of entry.basis.supportingFacts) {
        if (
          fact.characterSubjectId === pov.subjectId &&
          fact.publication.domain === 'world-generation'
        )
          episodes.add(fact.publication.sourceId);
      }
  } else {
    for (const chapter of scope.chapters.values()) {
      scope.host.abort.throwIfAborted();
      if (chapter.targetPreEdit || episodes.has(chapter.episodeId)) continue;
      if (await scope.qualifyEpisode(chapter.episodeId)) episodes.add(chapter.episodeId);
      else
        gaps.push({
          entryId: `world-generation:${chapter.episodeId}`,
          reason: 'generation-unqualified',
        });
    }
    await scope.revalidate();
    scope.assertSourcesCurrent();
  }
  // Retain the exact publication/patch/subject selection across SDK/model awaits.
  // No authored name, identity description or unqualified patch enters the graph.
  for (const table of [
    'closure_world_subject',
    'closure_world_slice',
    'closure_world_patch',
    'closure_world_generation',
  ]) {
    const sql = `SELECT * FROM ${table} WHERE project_id=? ORDER BY rowid`;
    scope.pinWorldSelection(sql, [scope.projectId], db.prepare(sql).all(scope.projectId));
  }
  const patches = listWorldPatches(scope.projectId),
    subjects = listWorldSubjects(scope.projectId);
  const assertions: NarrativeAssertion[] = [];
  for (const episodeId of [...episodes].sort()) {
    const generation = latestPublishedWorldGeneration(scope.projectId, episodeId);
    if (!generation) throw new Error('sdk-nwm/qualified-generation-disappeared');
    const rows = narrativeAssertionsFromGeneration({ generation, patches, subjects });
    for (const row of rows) {
      if (narrativeAssertionOutsideTime(row, scope.context.t)) continue;
      if (row.domain === 'author-plan' && !scope.planning) continue;
      if (
        row.domain === 'character-belief' &&
        pov.kind === 'character' &&
        row.perspectiveSubjectId !== pov.subjectId
      )
        continue;
      if (pov.kind === 'character') {
        const claimId = `claim:${canonicalJsonHash(JSON.parse(JSON.stringify({ subjectId: row.subjectId, path: row.patch.path, value: row.patch.value })) as Json)}`;
        const admitted =
          row.domain === 'character-belief' &&
          row.perspectiveSubjectId === pov.subjectId &&
          [...scope.coveredEntries.values()].some((entry) =>
            entry.basis.supportingFacts.some(
              (fact) =>
                fact.characterSubjectId === pov.subjectId &&
                fact.claimId === claimId &&
                fact.publication.sourceId === episodeId &&
                fact.publication.revision === `${generation.generation}:published`,
            ),
          );
        if (!admitted) {
          gaps.push({ entryId: row.id, reason: 'assertion-pov-unqualified' });
          continue;
        }
      }
      assertions.push(row);
    }
  }
  const capture = await captureSdkNwmScopeView(input);
  await scope.revalidate();
  capture.assertCurrent();
  const qualified: NarrativeAssertion[] = [];
  for (const row of assertions) {
    if (supported(row, capture.chunks)) qualified.push(row);
    else gaps.push({ entryId: row.id, reason: 'assertion-evidence-unavailable' });
  }
  const result = buildNarrativeSdkProjection({
    chunks: capture.chunks,
    assertions: qualified,
    time: scope.context.t,
  });
  // Complete semantic projection witness is part of the cache basis, never a
  // display-token subset and never this request's contextSha256/session IDs.
  capture.gaps.push(...gaps);
  capture.basis = JSON.parse(
    JSON.stringify({
      qualification: capture.basis,
      assertions: qualified,
      evidenceOnly: result.evidenceOnly,
      gaps: capture.gaps,
    }),
  ) as Json;
  capture.sourceSetSha256 = canonicalJsonHash(capture.basis);
  capture.assertCurrent();
  return { capture, ...result };
}
