import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { ResolvedModel } from '@closure/shared-contracts';
import { rerank } from '@closure/model-protocols';
import { getLogger } from '@closure/shell-core/logger';
import { emitRuntimeIncident } from '@closure/shell-core/observability/incidentSink';
import type { LocalRerankerProvider } from '@closure/pi-runtime-host/model/localReranker/provider';
import {
  GTE_RECIPE,
  waitForRerank,
  type RerankEvidence,
  type RerankIdentity,
  type RerankRequestIdentity,
  type RerankReason,
  type RerankTrace,
} from '@closure/shell-core/model/localReranker/types';
import {
  buildEvidenceWindow,
  RERANK_QUERY_LIMIT,
  RERANK_QUERY_CHAR_LIMIT,
  RERANK_SOURCE_CHAR_LIMIT,
} from '@closure/shell-core/model/localReranker/windows';
import { LocalEmbeddingError } from '@closure/pi-runtime-host/model/localEmbedding/types';
import {
  isProjectIdLocalOnly,
  isProjectLocalOnly,
} from '@closure/storage-engine/sync/projectLocalOnlyPolicy';
import { requireModelResolutionPort } from '@closure/shell-core/core/modelResolutionPort';
import type { resolveRerankModel as ResolveRerankModel } from '../ipc/modelGatewayIpc';

export type RerankStatus =
  | 'called'
  | 'succeeded'
  | 'model-unavailable'
  | 'model-resolution-failed'
  | 'invalid-scores'
  | 'endpoint-failed';
export type LocalRerankSelection = { provider: LocalRerankerProvider; context: RerankIdentity };
const SAFE_RERANK_RESOLUTION_ERROR_CODES = new Set<string>([
  'selected-local-needs-local-resolver',
  'selected-local-reranker-unavailable',
  'rerank-assignment-invalid',
]);
let warnedLocalRerankerUnavailable = false;
function extractSafeRerankErrorCode(error: unknown): string {
  if (error instanceof LocalEmbeddingError && typeof error.code === 'string' && error.code) {
    return error.code;
  }
  const rawMessage = error instanceof Error ? error.message.trim() : '';
  if (SAFE_RERANK_RESOLUTION_ERROR_CODES.has(rawMessage)) return rawMessage;
  const rawCode =
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code.trim()
      : '';
  if (rawCode && /^[A-Za-z0-9_-]{2,64}$/.test(rawCode)) return rawCode;
  return 'rerank-target-resolution-error';
}
/** @internal Reset in-process local reranker unavailable warning dedupe state for tests. */
export function resetRerankResolutionWarningDedupeForTests(): void {
  warnedLocalRerankerUnavailable = false;
}
let resolveLocal: ((identity: RerankRequestIdentity) => LocalRerankSelection | null) | undefined;
/** Main reads the existing single model assignment. An unavailable selected local target throws. */
export function setLocalRerankResolver(
  resolve: (identity: RerankRequestIdentity) => LocalRerankSelection | null,
): void {
  resolveLocal = resolve;
  warnedLocalRerankerUnavailable = false;
}
/** Synchronous request capture. Only Main's single assignment owner supplies selectionRevision. */
export function captureRerankTarget(identity: RerankRequestIdentity): LocalRerankSelection | null {
  return resolveLocal?.(identity) ?? null;
}
export type RerankDeps = {
  resolveModel?: () => ResolvedModel | null;
  rerank?: (
    model: ResolvedModel,
    query: string,
    docs: string[],
    signal?: AbortSignal,
  ) => Promise<number[]>;
  taskType?: string;
  signal?: AbortSignal;
  onStatus?: (status: RerankStatus) => void;
  identity?: RerankRequestIdentity;
  /** Input-order snapshot from qualified retrieval, with OCR reliability and primary evidence span. */
  evidence?: readonly RerankEvidence[];
  windowSize?: number;
  local?: LocalRerankSelection;
  onTrace?: (trace: RerankTrace) => void;
  onArchiveStage?: (basis: unknown, assertCurrent: () => void) => void;
  revalidate?: (signal?: AbortSignal) => Promise<boolean>;
  /** When set, the project prohibits every remote rerank fallback. */
  projectPath?: string;
  localOnly?: boolean;
};
export function buildRerankDoc(h: {
  name?: string;
  summaryText?: string;
  bodyText: string;
}): string {
  const head = `${h.name ? `【${h.name}】` : ''}${h.summaryText ?? ''}`.trim();
  return head ? `${head}\n${h.bodyText}` : h.bodyText;
}
async function defaultRerank(
  model: ResolvedModel,
  query: string,
  docs: string[],
  taskType?: string,
  signal?: AbortSignal,
): Promise<number[]> {
  return (await rerank(model, { query, documents: docs }, { signal, taskType })).scores;
}
/** Shared project/craft stage: text moves only within its original slots; failure restores all RRF slots. */
export async function rerankCandidates<
  T extends {
    bodyText: string;
    rerankScore?: number;
    name?: string;
    summaryText?: string;
    vectorKind?: string | null;
  },
>(query: string, hits: T[], k: number, deps?: RerankDeps): Promise<T[]> {
  deps?.signal?.throwIfAborted();
  deps?.identity?.signal?.throwIfAborted();
  deps?.local?.context.signal?.throwIfAborted();
  const original = hits.slice(0, k);
  const trace: RerankTrace = {
    recipe: GTE_RECIPE,
    model: null,
    state: 'not-run',
    candidateCount: hits.length,
    windowSlots: 0,
    eligibleCount: 0,
    submittedPairs: 0,
    returnedScores: 0,
    windows: [],
    skipped: [],
    ...(deps?.identity
      ? {
          projectId: deps.identity.projectId,
          requestId: deps.identity.requestId,
          logicalQueryId: deps.identity.logicalQueryId,
        }
      : {}),
  };
  let local: LocalRerankSelection | undefined;
  let model: ResolvedModel | null = null;
  let defaultResolveRerankModel: (() => ResolvedModel | null) | undefined;
  let targetResolved = false;
  const modelRecipe = (value: ResolvedModel | null) => {
    if (!value) return null;
    const { apiKey: _key, ...recipe } = value;
    return canonicalJsonHash(JSON.parse(JSON.stringify(recipe)));
  };
  const submitted = new Set<number>();
  const publish = () => {
    const reasons = new Map(trace.skipped.map((item) => [item.index, item.reason]));
    trace.skipped = hits.flatMap((_, index) =>
      submitted.has(index)
        ? []
        : [
            {
              index,
              reason:
                reasons.get(index) ??
                (trace.windowSlots > 0 && index >= trace.windowSlots
                  ? 'outside-window'
                  : 'not-dispatched'),
            },
          ],
    );
    deps?.onTrace?.(structuredClone(trace));
    if (
      deps?.onArchiveStage &&
      !['model-resolution-failed', 'endpoint-failed', 'invalid-scores', 'cancelled'].includes(
        trace.reason ?? '',
      )
    ) {
      const recipe = modelRecipe(model),
        selection = local?.context.selectionRevision;
      // Persist recipe identity only. The live resolver and original cancellation
      // context, not this hash, establish whether that target remains current.
      const assertCurrent = () => {
        deps.signal?.throwIfAborted();
        local?.context.signal?.throwIfAborted();
        if (!targetResolved) return;
        const current = deps.identity ? captureRerankTarget(deps.identity) : null;
        if (local) {
          if (
            current?.provider !== local.provider ||
            current.context.selectionRevision !== selection
          )
            throw new Error('archive-rerank-target-changed');
        } else if (
          current ||
          modelRecipe((deps.resolveModel ?? defaultResolveRerankModel)?.() ?? null) !== recipe
        )
          throw new Error('archive-rerank-target-changed');
      };
      // An explicitly injected local target has no current Main resolver contract.
      if (!deps.local)
        deps.onArchiveStage(
          {
            recipe: trace.recipe,
            model: trace.model,
            selectionRevision: selection,
            target: recipe,
            state: trace.state,
            reason: trace.reason,
          },
          assertCurrent,
        );
    }
  };
  const finish = (reason?: RerankReason, state: RerankTrace['state'] = 'not-run') => {
    trace.state = state;
    if (reason) trace.reason = reason;
    publish();
    return original;
  };
  if (query.length > RERANK_QUERY_CHAR_LIMIT) return finish('query-over-budget');
  if (!query.trim()) return finish('empty-query');
  if (!hits.length) return finish('no-eligible-text');
  if (deps?.identity && !deps.evidence) return finish('evidence-window-unavailable', 'fallback');
  if (deps?.evidence && deps.evidence.length !== hits.length)
    return finish('evidence-window-unavailable', 'fallback');
  const evidence = deps?.evidence?.map((item) => ({
    ...item,
    primarySpan: item.primarySpan ? { ...item.primarySpan } : undefined,
  }));
  const collectSlots = (size: number, localOnly: boolean): number[] => {
    trace.windowSlots = Math.min(size, hits.length);
    trace.skipped = [];
    const slots: number[] = [];
    for (let index = 0; index < trace.windowSlots; index++) {
      const item = evidence?.[index];
      const reliable = item
        ? item.textKind === 'text' || item.textKind === 'reliable-ocr'
        : !localOnly && hits[index].vectorKind !== 'image';
      const body = item?.body ?? hits[index].bodyText;
      if (!reliable || !(body.length > RERANK_SOURCE_CHAR_LIMIT || body.trim())) {
        trace.skipped.push({ index, reason: 'no-reliable-text' });
        continue;
      }
      slots.push(index);
    }
    trace.eligibleCount = slots.length;
    return slots;
  };
  // Eligibility that needs no model must not depend on the current assignment's availability.
  const initialSize = deps?.windowSize ?? (deps?.local ? 20 : hits.length);
  if (!Number.isSafeInteger(initialSize) || initialSize < 1)
    return finish('evidence-window-unavailable', 'fallback');
  let slots = collectSlots(initialSize, !!deps?.local);
  if (slots.length < 2) return finish(slots.length ? 'single-eligible' : 'no-eligible-text');
  const deadline = AbortSignal.timeout(30_000);
  let signal = AbortSignal.any([
    deadline,
    ...(deps?.signal ? [deps.signal] : []),
    ...(deps?.identity?.signal ? [deps.identity.signal] : []),
  ]);
  try {
    local =
      deps?.local ??
      (deps?.identity ? (captureRerankTarget(deps.identity) ?? undefined) : undefined);
    if (local?.context.signal) signal = AbortSignal.any([signal, local.context.signal]);
    signal.throwIfAborted();
    if (!local) {
      const localOnly =
        deps?.localOnly === true ||
        isProjectLocalOnly(deps?.projectPath) ||
        isProjectIdLocalOnly(deps?.identity?.projectId);
      // Local-only still admits configured local HTTP (loopback/localService) rerank keys; an
      // injected resolver is not local-only aware, so local-only projects skip it.
      if (!localOnly || !deps?.resolveModel) {
        if (!deps?.resolveModel) {
          defaultResolveRerankModel = requireModelResolutionPort(
            'resolveRerankModel',
          ) as () => ResolvedModel | null;
          const resolveRerank = defaultResolveRerankModel as typeof ResolveRerankModel;
          if (localOnly) defaultResolveRerankModel = () => resolveRerank(undefined, { localOnly });
        }
        model = (deps?.resolveModel ?? defaultResolveRerankModel!)();
        targetResolved = true;
      }
    } else {
      targetResolved = true;
    }
    warnedLocalRerankerUnavailable = false;
  } catch (error) {
    if (signal.aborted) {
      finish('cancelled', 'cancelled');
      throw error;
    }
    deps?.signal?.throwIfAborted();
    deps?.identity?.signal?.throwIfAborted();
    deps?.onStatus?.('model-resolution-failed');
    const errorCode = extractSafeRerankErrorCode(error);
    if (errorCode === 'selected-local-reranker-unavailable') {
      if (!warnedLocalRerankerUnavailable) {
        warnedLocalRerankerUnavailable = true;
        getLogger().warn({ errorCode }, 'rerank target resolution failed');
      }
    } else {
      warnedLocalRerankerUnavailable = false;
      getLogger().warn({ errorCode }, 'rerank target resolution failed');
    }
    emitRuntimeIncident({
      subsystem: 'reranker',
      category: 'degraded',
      tier: 'C',
      errorCode,
      dedupeKey: `reranker:model-resolution:${errorCode}`,
      title: '重排模型解析失败（已回退 RRF）',
      summary: `重排目标不可用（${errorCode}），检索已保留原始 RRF 排序。`,
    });
    return finish('model-resolution-failed', 'fallback');
  }
  if (!local && !model) {
    deps?.onStatus?.('model-unavailable');
    return finish('model-unavailable');
  }
  trace.model = local ? null : model!.modelId;
  if (local) trace.selectionRevision = local.context.selectionRevision;
  trace.recipe = local ? GTE_RECIPE : 'remote:input-order:stable-text-slots:v1';
  const size = deps?.windowSize ?? (local ? 20 : hits.length);
  if (!Number.isSafeInteger(size) || size < 1 || (local && size > 100))
    return finish('evidence-window-unavailable', 'fallback');
  slots = collectSlots(size, !!local);
  let documents: string[];
  if (slots.length < 2) return finish(slots.length ? 'single-eligible' : 'no-eligible-text');
  try {
    const context = local ? { ...local.context, signal } : undefined;
    if (local) {
      const built = await local.provider.withSession(context!, async (session, ownedSignal) => {
        trace.model = session.fingerprint;
        if ((await session.tokenizer.count(query, ownedSignal)) > RERANK_QUERY_LIMIT) return null;
        const windows = [];
        for (const index of slots) {
          const window = await buildEvidenceWindow(
            query,
            evidence![index],
            session.tokenizer,
            session.fingerprint,
            ownedSignal,
          );
          if (window) windows.push({ index, window });
          else trace.skipped.push({ index, reason: 'evidence-window-unavailable' });
        }
        return windows;
      });
      signal.throwIfAborted();
      if (!built) return finish('query-over-budget');
      slots.splice(0, slots.length, ...built.map((item) => item.index));
      trace.windows = built.map((item) => item.window);
      documents = trace.windows.map((w) => (w.metadata ? `${w.metadata}\n${w.text}` : w.text));
    } else {
      if (evidence)
        trace.windows = slots.map((index) => {
          const item = evidence[index];
          const start = item.sourceStart ?? 0;
          return {
            candidateId: item.candidateId,
            sourceRevision: item.sourceRevision,
            start,
            end: start + item.body.length,
            text: item.body,
            metadata: item.metadata?.trim() ?? '',
          };
        });
      documents = slots.map((index) =>
        evidence
          ? buildRerankDoc({
              bodyText: evidence[index].body,
              summaryText: evidence[index].metadata,
            })
          : buildRerankDoc(hits[index]),
      );
    }
    trace.eligibleCount = slots.length;
    if (slots.length < 2) return finish(slots.length ? 'single-eligible' : 'no-eligible-text');
    const scores: number[] = [];
    const batchSize = local ? 4 : documents.length;
    for (let offset = 0; offset < documents.length; offset += batchSize) {
      signal.throwIfAborted();
      const batch = documents.slice(offset, offset + batchSize);
      const dispatched = () => {
        deps?.onStatus?.('called');
        trace.submittedPairs += batch.length;
        for (let i = 0; i < batch.length; i++) submitted.add(slots[offset + i]);
      };
      if (!local) dispatched();
      const values = local
        ? await local.provider.score(context!, query, batch, dispatched, (count) => {
            trace.returnedScores += count;
          })
        : await (deps?.rerank ?? ((m, q, d, s) => defaultRerank(m, q, d, deps?.taskType, s)))(
            model!,
            query,
            batch,
            signal,
          );
      if (!local) trace.returnedScores += values.length;
      signal.throwIfAborted();
      if (values.length !== batch.length || values.some((value) => !Number.isFinite(value))) {
        deps?.onStatus?.('invalid-scores');
        return finish('invalid-scores', 'fallback');
      }
      scores.push(...values);
    }
    if (deps?.revalidate) {
      const valid = await waitForRerank(deps.revalidate(signal), signal);
      signal.throwIfAborted();
      if (!valid) return finish('source-changed', 'fallback');
    }
    signal.throwIfAborted();
    if (evidence)
      trace.scores = slots.map((originalIndex, inputIndex) => ({
        candidateId: evidence[originalIndex].candidateId,
        sourceRevision: evidence[originalIndex].sourceRevision,
        originalIndex,
        inputIndex,
        score: scores[inputIndex],
      }));
    const ranked = slots
      .map((index, i) => ({ index, score: scores[i] }))
      .sort((a, b) => b.score - a.score || a.index - b.index);
    const result = [...hits];
    slots.forEach((slot, i) => {
      result[slot] = { ...hits[ranked[i].index], rerankScore: ranked[i].score };
    });
    deps?.onStatus?.('succeeded');
    trace.state = 'succeeded';
    publish();
    return result.slice(0, k);
  } catch (error) {
    if (
      deps?.signal?.aborted ||
      deps?.identity?.signal?.aborted ||
      local?.context.signal?.aborted
    ) {
      finish('cancelled', 'cancelled');
      throw error;
    }
    if (error instanceof LocalEmbeddingError && error.code === 'invalid-vector') {
      deps?.onStatus?.('invalid-scores');
      return finish('invalid-scores', 'fallback');
    }
    deps?.onStatus?.('endpoint-failed');
    getLogger().warn(
      { err: String(error), model: trace.model },
      'rerank failed; original RRF retained',
    );
    emitRuntimeIncident({
      subsystem: 'reranker',
      category: deadline.aborted ? 'timeout' : 'degraded',
      tier: 'C',
      errorCode: deadline.aborted ? 'timeout' : 'endpoint-failed',
      dedupeKey: 'reranker:endpoint-failed',
      title: '重排服务调用失败（已回退 RRF）',
      summary: String(error),
      errorMessage: String(error),
    });
    return finish(deadline.aborted ? 'timeout' : 'endpoint-failed', 'fallback');
  }
}
