import { createHash } from 'node:crypto';
import path from 'node:path';
import { stripChapterFrontmatter, sameSourceRevision } from '@closure/shared-contracts';
import { groundedBeatReferenceSchema } from '@closure/shared-contracts';
import { chapterFinalSourceText } from '@closure/shared-contracts/server';
import { readChapterSourceChecked } from '../db/chapterChunkIndexer';
import { resolveProjectWorkIdentity } from '../fs/sourceObserver';
import type { projectNativeManualChapterInTx as ProjectManualChapterFn } from '../runtime/piDurable/nativeManualChapterRead';
import type { readNativeManualChapterLandingInTx as ReadManualLandingFn } from '../runtime/piDurable/nativeManualChapterLanding';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import {
  DEFAULT_NATIVE_DIALOGUE_ACTOR,
  projectNativeManualChapterInTx,
  readNativeManualChapterLandingInTx,
} from '@closure/shell-core/core/nativeDialoguePorts';
import { isPlainObject } from '@closure/shell-core/core/piDurableLeafErrors';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const record = (value: unknown): Record<string, unknown> => (isPlainObject(value) ? value : {});

/** Only locally established absence/verification refusals may become a source
 * gap. SQL/native-reader/parser/programming exceptions retain their identity. */
export class GroundingSourceUnavailable extends Error {
  override name = 'GroundingSourceUnavailable';
}

/** A locator is untrusted. Reopen the original author, checkpoint and acceptance in
 * one existing readonly native snapshot. Acceptance here means prose landing only. */
export function readAcceptedGroundingSource(
  projectPath: string,
  raw: unknown,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const ref = groundedBeatReferenceSchema.parse(raw);
  if (path.resolve(ref.author.operation.projectPath) !== path.resolve(projectPath))
    throw new GroundingSourceUnavailable('capture-grounding-project-mismatch');
  const work = resolveProjectWorkIdentity(projectPath);
  if (
    !work.ok ||
    ref.sourceRef.work.namespace !== 'project' ||
    ref.sourceRef.work.registryId !== work.identity.registryId ||
    ref.sourceRef.work.workId !== work.identity.workId
  )
    throw new GroundingSourceUnavailable('capture-grounding-work-mismatch');
  return withNativeReadonlySnapshot(projectPath, (tx) => {
    const view = projectNativeManualChapterInTx(
      tx,
      ref.author.operation,
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
      ref.author,
    ) as ReturnType<typeof ProjectManualChapterFn>;
    if (view.cancelled || nativeSourceHash(view.author) !== nativeSourceHash(ref.author))
      throw new GroundingSourceUnavailable('capture-grounding-author-changed');
    const snapshot = record(view.checkpoint?.snapshot),
      artifacts = record(snapshot.artifacts);
    const candidate = record(artifacts.chapter_accept);
    if (
      snapshot.runId !== ref.candidate.runId ||
      candidate.runId !== ref.candidate.runId ||
      candidate.chapterId !== ref.candidate.chapterId ||
      view.chapterId !== ref.candidate.chapterId ||
      view.request.episodeId !== ref.episodeId ||
      nativeSourceHash(candidate) !== ref.candidate.candidateSha256
    )
      throw new GroundingSourceUnavailable('capture-grounding-candidate-changed');
    const finalBody = chapterFinalSourceText(artifacts);
    const metadata = record(
      record(record(artifacts.native_manual_pre_extraction_landing).result).metadata,
    );
    if (
      finalBody === undefined ||
      metadata.type !== 'workbench-chapter-landed' ||
      metadata.applied !== true
    )
      throw new GroundingSourceUnavailable('capture-grounding-landing-unverified');
    const params = {
      chapterId: candidate.chapterId,
      runId: candidate.runId,
      candidate: candidate.candidate,
      ...(Array.isArray(candidate.storyDecisions) && candidate.storyDecisions.length
        ? { storyDecisions: candidate.storyDecisions }
        : {}),
      ...(view.createPlan
        ? { createPlan: view.createPlan, episodeId: view.request.episodeId }
        : {}),
    };
    const receipt = readNativeManualChapterLandingInTx(
      tx,
      { author: view.author, params },
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
    ) as ReturnType<typeof ReadManualLandingFn>;
    if (
      !receipt ||
      receipt.paramsHash !== nativeSourceHash(params) ||
      receipt.occurrenceKey !== ref.landing.occurrenceKey ||
      receipt.paramsHash !== ref.landing.paramsHash
    )
      throw new GroundingSourceUnavailable('capture-grounding-original-receipt-unavailable');
    const targets = receipt.mutation.targets.filter(
      (target) => target.kind === 'chapter-source' && target.chapterId === ref.sourceRef.sourceId,
    );
    if (
      targets.length !== 1 ||
      targets[0].kind !== 'chapter-source' ||
      !targets[0].after.fileSha256
    )
      throw new GroundingSourceUnavailable('capture-grounding-original-source-unavailable');
    let rawSha: string | undefined;
    const source = readChapterSourceChecked(
      projectPath,
      ref.sourceRef.sourceId,
      (bytes) => {
        rawSha = sha(bytes);
      },
      signal,
    );
    if (
      source.kind !== 'text' ||
      rawSha !== targets[0].after.fileSha256 ||
      rawSha !== ref.sourceRef.revision
    )
      throw new GroundingSourceUnavailable('capture-grounding-source-changed');
    const body = stripChapterFrontmatter(source.text),
      offset = source.text.length - body.length;
    if (body !== finalBody) throw new GroundingSourceUnavailable('capture-grounding-body-changed');
    const observations = Array.isArray(metadata.sourceObservations)
      ? metadata.sourceObservations
      : [];
    if (
      !observations.some((value) => {
        const parsed = groundedBeatReferenceSchema.shape.sourceRef.safeParse(value);
        return parsed.success && sameSourceRevision(parsed.data, ref.sourceRef);
      })
    )
      throw new GroundingSourceUnavailable('capture-grounding-observation-missing');
    const quote = body.slice(ref.span.bodyStart, ref.span.bodyEnd);
    if (
      !quote ||
      quote.length !== ref.span.bodyEnd - ref.span.bodyStart ||
      sha(quote) !== ref.span.spanSha256 ||
      body.indexOf(quote) !== ref.span.bodyStart ||
      body.indexOf(quote, ref.span.bodyStart + 1) !== -1 ||
      ref.span.fullStart !== offset + ref.span.bodyStart ||
      ref.span.fullEnd !== offset + ref.span.bodyEnd
    )
      throw new GroundingSourceUnavailable('capture-grounding-anchor-changed');
    signal.throwIfAborted();
    return {
      ref,
      quote,
      receipt,
      checkpoint: view.checkpoint!.ref,
      semanticVerification: 'unverified' as const,
      acceptedRole: 'unverified' as const,
      disclosure: 'unknown' as const,
      cognition: 'unknown' as const,
      eventTime: 'unknown' as const,
    };
  });
}
export type AcceptedGroundingSource = ReturnType<typeof readAcceptedGroundingSource>;
