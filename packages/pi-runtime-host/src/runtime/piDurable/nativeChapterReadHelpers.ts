import type { NativeChapterSourceOccurrenceRowLike as NativeChapterSourceOccurrenceRow } from '@closure/shell-core/core/l3RuntimePorts';
import { isPlainObject } from './runBudget';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';

export function hasWholeChapterReadMetadata(resultJson: string | null | undefined): boolean {
  const rawResult = JSON.parse(resultJson ?? 'null') as {
    metadata?: { sliced?: unknown; deduplicatedRead?: unknown };
  } | null;
  return rawResult?.metadata?.sliced !== true && rawResult?.metadata?.deduplicatedRead !== true;
}

export function isFailedNoEffectOperationSettlement(params: {
  readonly toolId: string;
  readonly disposition: { readonly status?: unknown; readonly evidence?: unknown } | undefined;
  readonly profile: unknown;
  readonly uncertain: boolean;
  readonly progress:
    | { readonly targets: ReadonlyArray<{ readonly before: unknown; readonly after: unknown }> }
    | undefined;
  readonly mention: unknown;
  readonly result: unknown;
  readonly metadata: Record<string, unknown> | undefined;
  readonly hashFn: (value: unknown) => string;
  readonly expectedNoEffectAdapter?: string;
}): boolean {
  const {
    toolId,
    disposition,
    profile,
    uncertain,
    progress,
    mention,
    result,
    metadata,
    hashFn,
    expectedNoEffectAdapter,
  } = params;
  const noEffectErrorReturn =
    disposition === undefined &&
    profile === undefined &&
    !uncertain &&
    progress === undefined &&
    mention === undefined &&
    metadata?.nativeChapterSourceMutationUncertain !== true &&
    metadata?.possiblePartialEffect !== true &&
    isPlainObject(result) &&
    (result.isError === true ||
      (typeof result.output === 'string' && result.output.startsWith('Error:')) ||
      (metadata?.applied === false && metadata?.reason === 'no_change') ||
      (metadata?.ok === false && metadata?.applied === false) ||
      (toolId === 'read_chapters' &&
        (metadata?.ok === false || metadata?.nativeChapterSourceRead === undefined)));
  const effectEvidence =
    isPlainObject(result) && isPlainObject(result.effectEvidence)
      ? result.effectEvidence
      : undefined;
  // First-party idempotent no-op (`ok: true`, `applied: false` or `changed: false`, zero disk
  // writes, signed `effectNoOp`): gateway dispatch marks `applied=true` on `firstPartyNoOp` and
  // falls back to `{ status: 'unknown' }` when no source mutation exists; settle cleanly here
  // only when the live occurrence proves zero started/recorded effects.
  const cleanFirstPartyIdempotentNoOp =
    profile === undefined &&
    !uncertain &&
    progress === undefined &&
    mention === undefined &&
    metadata?.ok === true &&
    (metadata?.applied === false || metadata?.changed === false) &&
    metadata?.nativeChapterSourceMutation === undefined &&
    metadata?.nativeChapterSourceMutationUncertain !== true &&
    metadata?.possiblePartialEffect !== true &&
    effectEvidence?.applied === false &&
    effectEvidence?.noEffect === true &&
    (expectedNoEffectAdapter === undefined ||
      effectEvidence?.adapter === expectedNoEffectAdapter) &&
    (disposition === undefined ||
      disposition.status === 'failed-no-effect' ||
      (disposition.status === 'unknown' && disposition.evidence === undefined));
  return (
    (disposition?.status === 'failed-no-effect' ||
      noEffectErrorReturn ||
      cleanFirstPartyIdempotentNoOp) &&
    !uncertain &&
    (progress === undefined ||
      progress.targets.every((target) => hashFn(target.before) === hashFn(target.after)))
  );
}

export function isChapterReadEvidenceDisposition(
  toolId: string,
  disposition: { readonly evidence?: unknown },
): boolean {
  return (
    toolId === 'chapter_read' ||
    (toolId === 'read_chapters' &&
      isPlainObject(disposition.evidence) &&
      disposition.evidence.kind === 'native-chapter-source-read')
  );
}

export function buildManualCreatedFactsHash(
  facts: {
    readonly novelChapters?: ReadonlyArray<{ readonly id: string; readonly sort_order?: number }>;
    readonly episodeOutlines?: ReadonlyArray<{ readonly id: string; readonly index?: number }>;
  },
  chapterId: string,
  episodeIndex: number,
  requestEpisodeId: unknown,
  hashFn: (value: unknown) => string,
): string {
  const matchedEpisodeId =
    (typeof requestEpisodeId === 'string' && requestEpisodeId.trim()) ||
    facts.episodeOutlines?.find((ep) => ep.index === episodeIndex)?.id;
  return hashFn({
    ...facts,
    novelChapters: [
      ...(facts.novelChapters ?? []),
      {
        id: chapterId,
        sort_order: episodeIndex,
        ...(matchedEpisodeId ? { episodeRefs: [matchedEpisodeId] } : {}),
      },
    ].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)),
  });
}

export function queryRoleChapterReadOccurrences(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  requestId: string,
  role: 'review-judge' | 'atlas-sync-review-agent',
): NativeChapterSourceOccurrenceRow[] {
  const legacyPrefix = `native-operation-tool:${conversationId}:${requestId}:${role}:chapter_read:`;
  const facadePrefix = `native-operation-tool:${conversationId}:${requestId}:${role}:read_chapters:`;
  if (role === 'atlas-sync-review-agent') {
    return tx.allSync<NativeChapterSourceOccurrenceRow>(
      `SELECT occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,authority_json,evidence_json,result_json
      FROM closure_pi_occurrences WHERE origin='native-operation-tool' AND tool_id IN ('chapter_read','read_chapters')
      AND json_extract(authority_json,'$.revisions."closure.native-tool-producer"') IS NOT NULL
      AND (session_id LIKE ? OR session_id LIKE ?) LIMIT 129`,
      `${legacyPrefix}%`,
      `${facadePrefix}%`,
    );
  }
  return tx.allSync<NativeChapterSourceOccurrenceRow>(
    `SELECT occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,authority_json,evidence_json,result_json
    FROM closure_pi_occurrences WHERE origin='native-operation-tool' AND tool_id IN ('chapter_read','read_chapters')
    AND (substr(session_id,1,length(?))=? OR substr(session_id,1,length(?))=?)`,
    legacyPrefix,
    legacyPrefix,
    facadePrefix,
    facadePrefix,
  );
}
