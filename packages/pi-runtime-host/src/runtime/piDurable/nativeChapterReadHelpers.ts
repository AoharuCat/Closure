import type { NativeChapterSourceOccurrenceRowLike as NativeChapterSourceOccurrenceRow } from '@closure/shell-core/core/l3RuntimePorts';
import { isPlainObject } from './runBudget';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';

export function hasWholeChapterReadMetadata(resultJson: string | null | undefined): boolean {
  const rawResult = JSON.parse(resultJson ?? 'null') as {
    metadata?: { sliced?: unknown; deduplicatedRead?: unknown };
  } | null;
  return rawResult?.metadata?.sliced !== true && rawResult?.metadata?.deduplicatedRead !== true;
}

export interface ExpectedNativeNoEffectEvidence {
  readonly kind: 'native-tool-no-effect';
  readonly operation: {
    readonly projectPath: string;
    readonly sessionId: string;
    readonly originalRequestId: string;
  };
  readonly occurrenceKey: string;
  readonly toolId: string;
  readonly paramsHash: string;
  readonly manifestRevision: string;
}

function isValidSignedNoEffectEvidence(
  evidence: unknown,
  toolId: string,
  expectedNoEffect: ExpectedNativeNoEffectEvidence | undefined,
  hashFn: (value: unknown) => string,
): boolean {
  if (!isPlainObject(evidence) || Object.keys(evidence).length !== 6) return false;
  if (evidence.kind !== 'native-tool-no-effect' || evidence.toolId !== toolId) return false;
  if (typeof evidence.occurrenceKey !== 'string' || evidence.occurrenceKey.length === 0)
    return false;
  if (typeof evidence.paramsHash !== 'string' || !/^[a-f0-9]{64}$/.test(evidence.paramsHash))
    return false;
  if (typeof evidence.manifestRevision !== 'string' || evidence.manifestRevision.length === 0)
    return false;
  if (!isPlainObject(evidence.operation) || Object.keys(evidence.operation).length !== 3)
    return false;
  const op = evidence.operation;
  if (
    typeof op.projectPath !== 'string' ||
    op.projectPath.length === 0 ||
    typeof op.sessionId !== 'string' ||
    op.sessionId.length === 0 ||
    typeof op.originalRequestId !== 'string' ||
    op.originalRequestId.length === 0
  )
    return false;
  if (expectedNoEffect === undefined) return true;
  return (
    evidence.kind === expectedNoEffect.kind &&
    evidence.toolId === expectedNoEffect.toolId &&
    evidence.occurrenceKey === expectedNoEffect.occurrenceKey &&
    evidence.paramsHash === expectedNoEffect.paramsHash &&
    evidence.manifestRevision === expectedNoEffect.manifestRevision &&
    op.projectPath === expectedNoEffect.operation.projectPath &&
    op.sessionId === expectedNoEffect.operation.sessionId &&
    op.originalRequestId === expectedNoEffect.operation.originalRequestId &&
    hashFn(evidence) === hashFn(expectedNoEffect)
  );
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
  readonly expectedNoEffect?: ExpectedNativeNoEffectEvidence;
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
    expectedNoEffect,
  } = params;
  const cleanNoEffectInvariants =
    !uncertain &&
    mention === undefined &&
    metadata?.nativeChapterSourceMutation === undefined &&
    metadata?.nativeChapterSourceMutationUncertain !== true &&
    metadata?.possiblePartialEffect !== true &&
    metadata?.applied !== true &&
    metadata?.changed !== true &&
    (progress === undefined ||
      progress.targets.every((target) => hashFn(target.before) === hashFn(target.after)));
  if (!cleanNoEffectInvariants) return false;

  const isExplicitFailureResult =
    metadata?.ok === false ||
    (isPlainObject(result) &&
      (result.isError === true ||
        result.ok === false ||
        (typeof result.output === 'string' && result.output.startsWith('Error:'))));
  const isInternalNonToolResult = !isPlainObject(result) || typeof result.output !== 'string';
  const isUnchangedAutoCreateChapter =
    toolId === 'accept_chapter_candidate' &&
    metadata?.ok === undefined &&
    metadata?.existedBefore === true &&
    typeof metadata?.previousContent === 'string';

  // Require gateway-signed `native-tool-no-effect` evidence bound to the live occurrence for
  // `ok !== false` tool results so forged/replayed/unsigned metadata cannot bypass fail-closed
  // settlement when the tool bridge strips `effectEvidence`.
  const certifiedNoEffectDisposition =
    disposition?.status === 'failed-no-effect' &&
    (disposition.evidence !== undefined
      ? isValidSignedNoEffectEvidence(disposition.evidence, toolId, expectedNoEffect, hashFn)
      : isExplicitFailureResult || isInternalNonToolResult || isUnchangedAutoCreateChapter);

  const noEffectErrorReturn =
    disposition === undefined &&
    profile === undefined &&
    progress === undefined &&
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
  const cleanFirstPartyIdempotentNoOp =
    profile === undefined &&
    progress === undefined &&
    metadata?.ok === true &&
    (metadata?.applied === false || metadata?.changed === false) &&
    effectEvidence?.applied === false &&
    effectEvidence?.noEffect === true &&
    (expectedNoEffectAdapter === undefined ||
      effectEvidence?.adapter === expectedNoEffectAdapter) &&
    (disposition === undefined ||
      (disposition.status === 'failed-no-effect' &&
        (disposition.evidence === undefined ||
          isValidSignedNoEffectEvidence(disposition.evidence, toolId, expectedNoEffect, hashFn))) ||
      (disposition.status === 'unknown' && disposition.evidence === undefined));
  return certifiedNoEffectDisposition || noEffectErrorReturn || cleanFirstPartyIdempotentNoOp;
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
