import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Json, PiNativeEnhancedGoalRunResult, ResolvedModel } from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import { getDocSummaryNativeRouter } from './docSummaryNativeRoute';
import type {
  DocSummaryIndexBaseline,
  DocSummaryIndexPublication,
  DocSummaryNativeContext,
  DocSummaryTarget,
} from './docSummaryNativeRoute';

/**
 * Index-time one-line summary fallback (Story 8.7 §3.1, shared by
 * `settingMdIndexer` + `closureCraftIndexer` — the two LONG-DOC indexers).
 *
 * Three states, resolved in priority order:
 *   1. **curated** — a frontmatter `summary:` value (user / agent authored via
 *      setting_md_update update_meta) wins outright. DERIVED never writes back
 *      to the user's file, so curation is the explicit channel.
 *   2. **cached generated** — fingerprint cache: a previously GENERATED summary
 *      whose `summary_hash === sha256(body)` is reused verbatim (no LLM call).
 *      Only `summary_source='generated'` rows are reused — a REMOVED curated
 *      summary is a deliberate removal, not a cache hit.
 *   3. **generated** — one admitted native summary call under the originating
 *      run and its finite plan. Ordinary single shots have a 30s timeout;
 *      enhanced goals retain the original parent signal and host scheduling.
 *      Missing context / model / empty body / ordinary provider failure → columns
 *      stay empty (graceful: retrieval unaffected, mirror pending_embed
 *      philosophy).
 *
 * Like the embed call, the summary generate is best-effort OUTSIDE any SQLite
 * transaction (crash-consistency gate G3 contract unchanged: a crash mid-call
 * writes nothing).
 *
 * `summary_hash` is recorded for curated values too (unified change detection —
 * design §1.2), so the cache fingerprint is always the current body hash.
 */

/** The existing row's summary columns (fetched alongside content_hash by the
 *  indexer's existing-row lookup). */
export type ExistingDocSummaryRow = {
  summary_text: string | null;
  summary_source: string | null;
  summary_hash: string | null;
};

export type ResolvedDocSummary = {
  text: string | null;
  source: 'curated' | 'generated' | null;
  hash: string | null;
  /** The host has already published this result through the original indexer. */
  publication?: PiNativeEnhancedGoalRunResult;
};

export class DocSummaryEnhancedPendingError extends Error {
  constructor(readonly result: PiNativeEnhancedGoalRunResult) {
    super('doc-summary:enhanced-not-completed');
  }
}

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const normalizeSummary = (text: string) => text.replace(/\s*\n+\s*/g, ' ').trim();

/** Adapt only the two original index writers; no generation, authority or retry. */
export function createDocSummaryIndexPublication(input: {
  target: DocSummaryTarget;
  assertSourceCurrent(): void;
  readBaseline(): DocSummaryIndexBaseline;
  readSummary():
    | { body: string; text: string | null; source: string | null; hash: string | null }
    | undefined;
  write(summary: ResolvedDocSummary, baseline: DocSummaryIndexBaseline): Promise<boolean>;
  qualifyReadback(): Promise<boolean>;
}): DocSummaryIndexPublication {
  const targetSha256 = digest(JSON.stringify(input.target));
  let expected = JSON.stringify(input.target.baseline);
  let receipt: Json | undefined;
  let canPublish = true;
  const summaryText = (data: Readonly<Record<string, Json>>) =>
    Object.keys(data).length === 1 &&
    typeof data.summary === 'string' &&
    data.summary.length > 0 &&
    normalizeSummary(data.summary) === data.summary
      ? data.summary
      : undefined;
  const assertCurrent = () => {
    input.assertSourceCurrent();
    if (JSON.stringify(input.readBaseline()) !== expected)
      throw new Error('doc-summary:index-baseline-changed');
  };
  const validatePublished: DocSummaryIndexPublication['validatePublished'] = async ({
    data,
    receipt: proof,
  }) => {
    const text = summaryText(data);
    if (
      text === undefined ||
      !proof ||
      typeof proof !== 'object' ||
      Array.isArray(proof) ||
      proof.kind !== 'doc-summary-index' ||
      proof.version !== 1 ||
      proof.targetSha256 !== targetSha256 ||
      proof.summary !== text ||
      typeof proof.snapshot !== 'string' ||
      typeof proof.candidateSha256 !== 'string'
    )
      return false;
    input.assertSourceCurrent();
    if (!(await input.qualifyReadback())) return false;
    input.assertSourceCurrent();
    const row = input.readSummary();
    return (
      !!row &&
      row.text === text &&
      row.source === 'generated' &&
      row.hash === input.target.bodySha256 &&
      digest(row.body) === input.target.bodySha256 &&
      JSON.stringify(input.readBaseline()) === proof.snapshot
    );
  };
  return {
    assertCurrent,
    async publish({ data, candidateSha256 }) {
      const text = summaryText(data);
      if (text === undefined) throw new Error('doc-summary:invalid-candidate');
      assertCurrent();
      if (!canPublish) throw new Error('doc-summary:publication-revision-required');
      canPublish = false;
      if (
        !(await input.write(
          { text, source: 'generated', hash: input.target.bodySha256 },
          input.readBaseline(),
        ))
      )
        throw new Error('doc-summary:index-cas-not-published');
      input.assertSourceCurrent();
      expected = JSON.stringify(input.readBaseline());
      receipt = {
        kind: 'doc-summary-index',
        version: 1,
        targetSha256,
        candidateSha256,
        summary: text,
        snapshot: expected,
      };
      if (!(await validatePublished({ data, receipt })))
        throw new Error('doc-summary:index-readback-unconfirmed');
      return receipt;
    },
    validatePublished,
    async reconcilePublication({ data, candidateSha256 }) {
      // Without a retained actual commit receipt, matching prose cannot prove
      // which dispatch wrote it. Cold unknown effects therefore remain unknown.
      if (
        receipt &&
        typeof receipt === 'object' &&
        !Array.isArray(receipt) &&
        receipt.candidateSha256 === candidateSha256 &&
        (await validatePublished({ data, receipt }))
      )
        return { status: 'confirmed', receipt };
      return { status: 'unknown' };
    },
    async preparePublishedRevision({ data, candidateSha256, receipt: proof }) {
      if (
        !proof ||
        typeof proof !== 'object' ||
        Array.isArray(proof) ||
        proof.candidateSha256 !== candidateSha256 ||
        !(await validatePublished({ data, receipt: proof }))
      )
        return false;
      expected = JSON.stringify(input.readBaseline());
      canPublish = true;
      return true;
    },
  };
}

/**
 * Ordinary generation is best-effort: provider failures leave empty columns,
 * so the entry still indexes. Parent cancellation and native budget/authority
 * control propagate. Armed goals must complete and prove their publication.
 */
export async function resolveDocSummary(input: {
  /** Curated frontmatter `summary` (already trim-normalized by the parser). */
  curated: string | undefined;
  /** The doc body (markdown prose) — the fingerprint + generate input. */
  body: string;
  /** The existing derived row (undefined on first index). */
  existing: ExistingDocSummaryRow | undefined;
  /** Resolve the summary model; null → skip generation (graceful). */
  resolveModel: () => ResolvedModel | null;
  /** Document association plus the actual caller's original native context.
   *  Paths identify the source; they never grant model/budget authority. */
  nativeRoute?: {
    projectPath: string;
    docKey: string;
    context?: DocSummaryNativeContext;
    target: DocSummaryTarget;
    indexPublication: DocSummaryIndexPublication;
  };
  /** Log label prefix (e.g. 'setting_md reindex'). */
  logLabel: string;
}): Promise<ResolvedDocSummary> {
  const bodyHash = createHash('sha256').update(input.body).digest('hex');
  const armed = input.nativeRoute?.context?.enhancedArmed === true;

  // State 1: curated frontmatter value wins outright.
  if (input.curated !== undefined) {
    return { text: input.curated, source: 'curated', hash: bodyHash };
  }

  // State 2: fingerprint cache — reuse a generated summary for an unchanged
  // body (e.g. a type-only frontmatter edit must NOT re-run the LLM). Curated
  // rows are deliberately excluded: removing the frontmatter summary is a
  // removal, and the stale value must not be resurrected as "generated".
  const cachedText =
    input.existing?.summary_source === 'generated' &&
    input.existing.summary_hash === bodyHash &&
    input.existing.summary_text
      ? input.existing.summary_text
      : undefined;
  if (cachedText && !armed) return { text: cachedText, source: 'generated', hash: bodyHash };

  // State 3: LLM fallback — needs a non-empty body + a configured text model.
  if (!input.body.trim()) {
    if (armed) throw new Error('doc-summary:empty-original-body');
    return { text: null, source: null, hash: null };
  }
  let model: ResolvedModel | null = null;
  let routedSignal: AbortSignal | undefined;
  try {
    model = input.resolveModel();
    if (!model) {
      if (armed) throw new Error('doc-summary:model-unavailable');
      return { text: null, source: null, hash: null };
    }
    const route = input.nativeRoute;
    const context = route?.context;
    if (!route || !context) return { text: null, source: null, hash: null };
    if (
      !route.docKey.trim() ||
      !route.projectPath.trim() ||
      !context.projectPath.trim() ||
      path.resolve(route.projectPath) !== path.resolve(context.projectPath)
    ) {
      throw new Error('doc-summary:project-association-mismatch');
    }
    if (
      !context.originalRequestId?.trim() ||
      !context.origin?.sessionId?.trim() ||
      context.origin.requireNativeParent !== true ||
      !context.runPlan?.planId?.trim() ||
      !context.abortSignal
    )
      throw new Error('doc-summary:original-context-unavailable');
    if (
      context.maxOutputTokens !== undefined &&
      (!Number.isSafeInteger(context.maxOutputTokens) || context.maxOutputTokens <= 0)
    ) {
      throw new Error('doc-summary:invalid-output-cap');
    }
    context.abortSignal.throwIfAborted();
    const router = getDocSummaryNativeRouter();
    if (!router) throw new Error('doc-summary:native-router-unavailable');
    const abortSignal = armed
      ? context.abortSignal
      : AbortSignal.any([context.abortSignal, AbortSignal.timeout(30_000)]);
    routedSignal = abortSignal;
    await route.indexPublication.assertCurrent();
    abortSignal.throwIfAborted();
    const routed = await router({
      ...context,
      projectPath: route.projectPath,
      docKey: route.docKey,
      model,
      body: input.body,
      abortSignal,
      target: route.target,
      indexPublication: route.indexPublication,
      ...(cachedText ? { cachedText } : {}),
    });
    abortSignal.throwIfAborted();
    if (routed === undefined) throw new Error('doc-summary:native-route-unavailable');
    if (routed.kind === 'enhanced') {
      const result = routed.result;
      const text = result.data?.summary;
      if (
        !result.view.completed ||
        result.view.publication !== 'confirmed' ||
        typeof text !== 'string' ||
        !text ||
        result.receipt === undefined ||
        !result.data ||
        !(await route.indexPublication.validatePublished({
          data: result.data,
          receipt: result.receipt,
        }))
      )
        throw new DocSummaryEnhancedPendingError(result);
      abortSignal.throwIfAborted();
      return { text, source: 'generated', hash: bodyHash, publication: result };
    }
    if (armed) throw new Error('doc-summary:armed-result-not-enhanced');
    const text = normalizeSummary(routed.text);
    if (!text) {
      getLogger().warn(
        {
          err: new Error('doc-summary:empty-response'),
          model: model.modelId,
          source: input.logLabel,
        },
        'doc-summary-failed',
      );
      return { text: null, source: null, hash: null };
    }
    return { text, source: 'generated', hash: bodyHash };
  } catch (err) {
    input.nativeRoute?.context?.abortSignal.throwIfAborted();
    // Native one-shot reports both timer and parent aborts as this same error.
    // Only the ordinary local deadline is best-effort; budget denials still win.
    const singleShotTimeout =
      !armed &&
      routedSignal?.aborted &&
      routedSignal.reason instanceof Error &&
      routedSignal.reason.name === 'TimeoutError' &&
      err instanceof Error &&
      err.message === 'pi one-shot: aborted';
    if (
      armed ||
      err instanceof DocSummaryEnhancedPendingError ||
      (isNativeSummaryControlError(err) && !singleShotTimeout)
    )
      throw err;
    getLogger().warn(
      {
        err: err instanceof Error ? err : new Error(String(err)),
        model: model?.modelId,
        source: input.logLabel,
      },
      'doc-summary-failed',
    );
    return { text: null, source: null, hash: null };
  }
}

/** Native one-shot currently surfaces these control denials as error messages.
 * Keep that exact boundary distinct from an ordinary provider failure. */
export function isNativeSummaryControlError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const reason = error.message
    .replace(/^pi one-shot: /, '')
    .replace(/^model request admission denied: /, '');
  return (
    reason.startsWith('run-budget-') ||
    reason.startsWith('native-model-budget-') ||
    reason.startsWith('turn-parent-') ||
    reason === 'aborted' ||
    reason === 'native-budget-original-cancelled' ||
    reason === 'native-original-request-cancelled' ||
    reason === 'turn-conversation-cancelled' ||
    reason === 'turn-cancel-generation-mismatch' ||
    reason === 'cli-observed-budget-policy-mismatch'
  );
}

/**
 * Materialize the identity-vector composition for a long doc (design §1.3:
 * name + type + summary_text; without a summary it degrades to name + type —
 * a weak identity vector is still built, never skipped). Pure + exported for
 * unit testing / the dual-vector composition assertions.
 */
export function buildIdentityText(
  name: string,
  entryType: string,
  summaryText: string | null,
): string {
  return [name, entryType, summaryText]
    .filter((s): s is string => Boolean(s && s.trim()))
    .join('\n');
}

/** One-line summary instruction (Chinese, ~50-100 字 target). Plain-language
 *  phrasing; the model gets NO project context beyond the doc body. */
/**
 * Prompt body for generated summaries. MR-3 D5：export 供 docSummary native 路由
 * 生产装配（main/index.ts）镜像同一 user 载荷形状（prompt 单源）。
 */
export const DOC_SUMMARY_PROMPT = [
  '请阅读下面这份写作参考资料文档，然后用中文写一句 50-100 字的简述，',
  '概括它是什么、核心内容讲什么，让读者不用读全文就能判断这份文档是否与自己的需求相关。',
  '直接输出简述文字本身：不要标题、不要引号、不要任何前后缀，保持一行。',
].join('');
