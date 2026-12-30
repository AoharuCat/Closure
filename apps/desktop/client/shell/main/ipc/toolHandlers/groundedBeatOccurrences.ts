import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  applyPromiseActions,
  promiseActionSchema,
  promiseRegistrySchema,
  estimateTextTokens,
  stripChapterFrontmatter,
  type SourceRef,
} from '@closure/shared-contracts';
import {
  groundedBeatOccurrenceProjectionSchema,
  groundedBeatReferenceSchema,
  groundedBeatSourceHintSchema,
  type GroundedBeatReference,
} from '@closure/shared-contracts';
import { readEvidenceBudgetSchema } from '@closure/shared-contracts/agent-tools';
import { chapterFinalSourceText } from '@closure/shared-contracts/server';
import { NarrativeReadScope } from '../../db/narrativeReadQualification';
import { qualifySource, resolveProjectWorkIdentity } from '../../fs/sourceObserver';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { readChapterSourceChecked } from '../../db/chapterChunkIndexer';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { readNativeManualChapterDetached } from '../../runtime/piDurable/nativeManualChapterRead';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import {
  assertNativeChapterSourceCurrent,
  readNativeChapterProjectDocumentWithShaReadonly,
} from '../../runtime/nativeChapterSourceReceipt';
import type { ToolHandler, ToolHandlerContext, ToolExecuteResponse } from './types';

type RecordValue = Record<string, unknown>;
function record(value: unknown): RecordValue {
  if (!value || typeof value !== 'object') return {};
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null ? (value as RecordValue) : {};
}
const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');

/** Reopen the actual native acceptance, not the model's landing marker. */
async function acceptedSource(
  projectDir: string,
  operation: GroundedBeatReference['author']['operation'],
  hint: unknown,
  signal: AbortSignal,
  expectedAuthor?: GroundedBeatReference['author'],
) {
  signal.throwIfAborted();
  const candidateHint = groundedBeatSourceHintSchema.parse(hint);
  const { nativeDialoguePorts } = await import('../../runtime/piDurable/dialogueHostRegistry');
  signal.throwIfAborted();
  if (path.resolve(operation.projectPath) !== path.resolve(projectDir))
    throw new Error('grounding-other-project');
  if (
    !nativeDialoguePorts.readNativeManualChapter ||
    !nativeDialoguePorts.readNativeManualChapterLanding
  )
    throw new Error('grounding-native-proof-unavailable');
  const view = await nativeDialoguePorts.readNativeManualChapter({ operation });
  signal.throwIfAborted();
  if (
    view.cancelled ||
    (expectedAuthor && nativeSourceHash(view.author) !== nativeSourceHash(expectedAuthor))
  )
    throw new Error('grounding-author-changed');
  const snapshot = record(view.checkpoint?.snapshot);
  const artifacts = record(snapshot.artifacts);
  const candidate = record(artifacts.chapter_accept);
  if (
    snapshot.runId !== candidateHint.runId ||
    candidate.runId !== candidateHint.runId ||
    candidate.chapterId !== candidateHint.chapterId ||
    view.chapterId !== candidateHint.chapterId ||
    nativeSourceHash(candidate) !== candidateHint.candidateSha256
  )
    throw new Error('grounding-candidate-changed');
  const body = chapterFinalSourceText(artifacts);
  const marker = record(artifacts.native_manual_pre_extraction_landing);
  const metadata = record(record(marker.result).metadata);
  if (
    body === undefined ||
    metadata.type !== 'workbench-chapter-landed' ||
    metadata.applied !== true
  )
    throw new Error('grounding-landing-unverified');
  const params = {
    chapterId: candidate.chapterId,
    runId: candidate.runId,
    candidate: candidate.candidate,
    ...(Array.isArray(candidate.storyDecisions) && candidate.storyDecisions.length
      ? { storyDecisions: candidate.storyDecisions }
      : {}),
    ...(view.createPlan ? { createPlan: view.createPlan, episodeId: view.request.episodeId } : {}),
  };
  const receipt = await nativeDialoguePorts.readNativeManualChapterLanding({
    author: view.author,
    params,
  });
  signal.throwIfAborted();
  if (!receipt || receipt.paramsHash !== nativeSourceHash(params))
    throw new Error('grounding-acceptance-unverified');
  const target = receipt.mutation.targets.find(
    (t) => t.kind === 'chapter-source' && t.chapterId === candidateHint.chapterId,
  );
  if (!target || target.kind !== 'chapter-source' || !target.after.fileSha256)
    throw new Error('grounding-accepted-source-missing');
  let rawSha: string | undefined;
  const source = readChapterSourceChecked(
    projectDir,
    candidateHint.chapterId,
    (bytes) => {
      rawSha = sha(bytes);
    },
    signal,
  );
  if (source.kind !== 'text' || rawSha !== target.after.fileSha256)
    throw new Error('grounding-source-changed');
  const currentBody = stripChapterFrontmatter(source.text);
  if (currentBody !== body) throw new Error('grounding-body-changed');
  const refs = Array.isArray(metadata.sourceObservations) ? metadata.sourceObservations : [];
  const sourceRef = refs
    .map((ref) => groundedBeatReferenceSchema.shape.sourceRef.safeParse(ref))
    .find(
      (ref) =>
        ref.success &&
        ref.data.domain === 'chapter-file' &&
        ref.data.sourceId === candidateHint.chapterId &&
        ref.data.revision === rawSha,
    );
  if (!sourceRef?.success) throw new Error('grounding-observation-missing');
  const identity = resolveProjectWorkIdentity(projectDir);
  if (
    !identity.ok ||
    sourceRef.data.work.namespace !== 'project' ||
    sourceRef.data.work.registryId !== identity.identity.registryId ||
    sourceRef.data.work.workId !== identity.identity.workId
  )
    throw new Error('grounding-work-mismatch');
  if (
    (await qualifySource({ projectPath: projectDir, ref: sourceRef.data, signal })).status !==
    'current'
  )
    throw new Error('grounding-source-unverified');
  signal.throwIfAborted();
  return {
    author: view.author,
    candidate: candidateHint,
    episodeId: view.request.episodeId,
    sourceRef: sourceRef.data,
    landing: { occurrenceKey: receipt.occurrenceKey, paramsHash: receipt.paramsHash },
    body: currentBody,
    bodyOffset: source.text.length - currentBody.length,
  };
}

async function bindQuote(
  projectDir: string,
  operation: GroundedBeatReference['author']['operation'],
  hint: unknown,
  beat: RecordValue,
  signal: AbortSignal,
): Promise<GroundedBeatReference> {
  const source = await acceptedSource(projectDir, operation, hint, signal);
  if (
    (beat.episodeId !== undefined && beat.episodeId !== source.episodeId) ||
    typeof beat.grounding !== 'string'
  )
    throw new Error('grounding-beat-source-mismatch');
  const quote = beat.grounding.replace(/\r\n/g, '\n');
  const start = source.body.indexOf(quote);
  if (!quote.length || start < 0 || source.body.indexOf(quote, start + 1) >= 0)
    throw new Error('grounding-span-missing-or-ambiguous');
  return groundedBeatReferenceSchema.parse({
    version: 1,
    sourceRef: source.sourceRef,
    episodeId: source.episodeId,
    author: source.author,
    candidate: source.candidate,
    landing: source.landing,
    span: {
      coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
      bodyStart: start,
      bodyEnd: start + quote.length,
      fullStart: start + source.bodyOffset,
      fullEnd: start + quote.length + source.bodyOffset,
      spanSha256: sha(quote),
    },
  });
}

/** Supplied proof is never accepted. Only the current native same-candidate acceptance can mint a locator. */
export async function bindGroundedBeatActions(
  ctx: Pick<ToolHandlerContext, 'projectDir' | 'abort'>,
  actions: readonly unknown[],
  hint: unknown,
  autoApply: boolean,
): Promise<unknown[]> {
  const native = autoApply ? await assertNativeChapterSourceCurrent(ctx.projectDir) : undefined;
  const output: unknown[] = [];
  for (const raw of actions) {
    ctx.abort.throwIfAborted();
    const action = { ...record(raw) };
    for (const key of ['beat', 'firstBeat', 'patch']) {
      if (!action[key]) continue;
      const beat = { ...record(action[key]) };
      delete beat.groundingRef;
      // A grounding-changing update must invalidate the existing persisted locator.
      if (key === 'patch' && Object.hasOwn(beat, 'grounding')) beat.groundingRef = undefined;
      if (native && hint !== undefined && typeof beat.grounding === 'string') {
        let target = beat;
        if (key === 'patch') {
          const current = promiseRegistrySchema.parse(
            readNativeChapterProjectDocumentWithShaReadonly(ctx.projectDir).doc.promise_registry ??
              {},
          );
          const registry = applyPromiseActions(
            current,
            output
              .filter(
                (a) => !['set_arrangement', 'author_control'].includes(String(record(a).type)),
              )
              .map((a) => promiseActionSchema.parse(a)),
          );
          const matches = registry.beats.filter((b) => b.id === action.beatId);
          if (matches.length !== 1) throw new Error('grounding-beat-identity-missing-or-ambiguous');
          target = { ...matches[0], ...beat };
        }
        const ref = await bindQuote(ctx.projectDir, native.operation, hint, target, ctx.abort);
        beat.groundingRef = ref;
        // The exact accepted request supplies episode identity when an optional Promise episode is absent.
        beat.episodeId = ref.episodeId;
      }
      action[key] = beat;
    }
    output.push(action);
  }
  await native?.assertCurrent();
  return output;
}

async function verifyQuote(ctx: ToolHandlerContext, ref: GroundedBeatReference, quote: string) {
  const actual = await acceptedSource(
    ctx.projectDir,
    ref.author.operation,
    ref.candidate,
    ctx.abort,
    ref.author,
  );
  if (
    nativeSourceHash(actual.landing) !== nativeSourceHash(ref.landing) ||
    nativeSourceHash(actual.sourceRef) !== nativeSourceHash(ref.sourceRef) ||
    actual.episodeId !== ref.episodeId
  )
    throw new Error('grounding-proof-changed');
  const normalized = quote.replace(/\r\n/g, '\n');
  if (
    actual.body.slice(ref.span.bodyStart, ref.span.bodyEnd) !== normalized ||
    sha(normalized) !== ref.span.spanSha256 ||
    actual.body.indexOf(normalized) !== ref.span.bodyStart ||
    actual.body.indexOf(normalized, ref.span.bodyStart + 1) >= 0 ||
    ref.span.fullStart !== actual.bodyOffset + ref.span.bodyStart ||
    ref.span.fullEnd !== actual.bodyOffset + ref.span.bodyEnd
  )
    throw new Error('grounding-anchor-changed');
  return actual.body.slice(ref.span.bodyStart, ref.span.bodyEnd);
}

class OccurrenceWireBudgetError extends Error {
  constructor() {
    super('source-occurrences-wire-budget-too-small');
  }
}

function sourceOccurrenceOutputBudget(toolId: string, params: Record<string, unknown>) {
  const budget = readEvidenceBudgetSchema.parse(params.budget ?? {});
  const available = budget.total_tokens - budget.output_reserve;
  const minimal: ToolExecuteResponse = {
    title: toolId,
    output: '',
    metadata: { ok: false, reason: 'wire-budget-too-small' },
  };
  const fits = (result: ToolExecuteResponse) =>
    estimateTextTokens(JSON.stringify(result)) <= available;
  return {
    budget,
    available,
    fits,
    assertMinimumFits() {
      if (!fits(minimal)) throw new OccurrenceWireBudgetError();
    },
    fit(result: ToolExecuteResponse): ToolExecuteResponse {
      if (fits(result)) return result;
      if (fits(minimal)) return minimal;
      throw new OccurrenceWireBudgetError();
    },
  };
}

/** Apply the same source-occurrence envelope allowance to a caller-side replacement. */
export function fitSourceOccurrenceOutputBudget(
  toolId: string,
  params: Record<string, unknown>,
  result: ToolExecuteResponse,
): ToolExecuteResponse {
  return sourceOccurrenceOutputBudget(toolId, params).fit(result);
}

/** Only qualified textual occurrences; current aggregate labels/notes never enter this projection. */
export function sourceBeatOccurrences(
  toolId: string,
  field: 'promise_registry' | 'arc_registry',
): ToolHandler {
  return async (ctx) => {
    let outputBudget!: ReturnType<typeof sourceOccurrenceOutputBudget>;
    const finish = (result: ToolExecuteResponse): ToolExecuteResponse =>
      outputBudget?.fit(result) ?? result;
    const fail = (reason: string): ToolExecuteResponse => ({
      title: toolId,
      output: 'Beat source unavailable.',
      metadata: {
        ok: false,
        projection: 'source-occurrences',
        domain: 'textual-grounding',
        reason,
        semanticVerification: 'unverified',
        gaps: ['actual-event-time-unverified'],
      },
    });
    try {
      ctx.abort.throwIfAborted();
      outputBudget = sourceOccurrenceOutputBudget(toolId, ctx.params);
      outputBudget.assertMinimumFits();
      const projectId = getProject(path.resolve(ctx.projectDir))?.projectId;
      if (!projectId) return finish(fail('project-not-registered'));
      const scope = await NarrativeReadScope.open(projectId, ctx);
      if (scope.context.pov.kind === 'character')
        return finish(fail('character-disclosure-span-unverified'));
      const snapshot = readNativeChapterProjectDocumentWithShaReadonly(ctx.projectDir);
      const fieldValue = snapshot.doc[field];
      const raw = record(fieldValue);
      const beats = Array.isArray(raw.beats) ? raw.beats : [];
      const occurrences: {
        occurrenceId: string;
        sourceRef: SourceRef;
        episodeId: string;
        quote: string;
        span: GroundedBeatReference['span'];
      }[] = [];
      const gaps = new Set(['actual-event-time-unverified']);
      if (fieldValue !== undefined && (fieldValue !== raw || !Array.isArray(raw.beats)))
        gaps.add('ledger-envelope-unverified');
      const checks: { ref: GroundedBeatReference; quote: string }[] = [];
      const response = (): ToolExecuteResponse => ({
        title: toolId,
        output: occurrences.length
          ? `Textual source only; actual event time is unverified.\n${occurrences.map((o) => o.quote).join('\n')}`
          : 'No qualified textual occurrence is available. Missing proof does not establish historical absence.',
        metadata: groundedBeatOccurrenceProjectionSchema.parse({
          ok: true,
          projection: 'source-occurrences',
          domain: 'textual-grounding',
          coverage:
            gaps.size > 1
              ? 'incomplete'
              : occurrences.length
                ? 'supported'
                : 'no-qualified-occurrences',
          semanticVerification: 'unverified',
          temporalEventQualification: 'unverified',
          scope: {
            version: scope.context.version,
            workId: scope.context.workId,
            contextSha256: scope.context.contextSha256,
            h: scope.context.h,
            t: scope.context.t,
            pov: scope.context.pov,
            target: scope.context.target,
          },
          occurrences,
          gaps: [...gaps],
          budget: outputBudget.budget,
        }),
      });
      const eligibleEpisodes = new Set(
        [...scope.chapters.values()].filter((c) => !c.targetPreEdit).map((c) => c.episodeId),
      );
      let examined = 0;
      for (const item of beats) {
        ctx.abort.throwIfAborted();
        const beat = record(item);
        if (ctx.params.episodeId !== undefined && beat.episodeId !== ctx.params.episodeId) continue;
        if (ctx.params.sceneId !== undefined && beat.sceneRef !== ctx.params.sceneId) continue;
        if (ctx.params.arcRef !== undefined && beat.arcRef !== ctx.params.arcRef) continue;
        if (
          typeof beat.episodeId === 'string' &&
          scope.context.presentationOrder.orderedEpisodeIds.includes(beat.episodeId) &&
          !eligibleEpisodes.has(beat.episodeId)
        )
          continue;
        if (++examined > 512) {
          gaps.add('source-work-limit');
          break;
        }
        const parsed = groundedBeatReferenceSchema.safeParse(beat.groundingRef);
        if (!parsed.success || typeof beat.grounding !== 'string') {
          gaps.add('grounding-proof-missing');
          continue;
        }
        const ref = parsed.data;
        if (
          beat.episodeId !== ref.episodeId ||
          scope.chapters.get(ref.sourceRef.sourceId)?.episodeId !== ref.episodeId ||
          !(await scope.qualifyRefs([ref.sourceRef]))
        ) {
          gaps.add('source-outside-scope-or-unverified');
          continue;
        }
        try {
          const quote = await verifyQuote(ctx, ref, beat.grounding);
          const occurrence = {
            occurrenceId: nativeSourceHash({ source: ref.sourceRef, span: ref.span }),
            sourceRef: ref.sourceRef,
            episodeId: ref.episodeId,
            quote,
            span: ref.span,
          };
          if (occurrences.some((o) => o.occurrenceId === occurrence.occurrenceId)) continue;
          occurrences.push(occurrence);
          checks.push({ ref, quote });
          // Include diagnostics before measuring the entire transport envelope.
          gaps.add('wire-budget-exhausted');
          if (!outputBudget.fits(response())) {
            occurrences.pop();
            break;
          }
          gaps.delete('wire-budget-exhausted');
        } catch {
          ctx.abort.throwIfAborted();
          gaps.add('grounding-source-or-anchor-changed');
        }
      }
      // Presentation/text order only; this makes no claim about actual event time.
      occurrences.sort(
        (a, b) =>
          scope.chapters.get(a.sourceRef.sourceId)!.ordinal -
            scope.chapters.get(b.sourceRef.sourceId)!.ordinal ||
          a.span.bodyStart - b.span.bodyStart ||
          a.span.bodyEnd - b.span.bodyEnd,
      );
      await scope.revalidate();
      for (const check of checks) await verifyQuote(ctx, check.ref, check.quote);
      await scope.revalidate();
      const result = response();
      const authors = new Map(checks.map(({ ref }) => [nativeSourceHash(ref.author), ref.author]));
      const assertSourceOccurrenceDelivery = () => {
        for (const author of authors.values()) {
          if (
            readNativeManualChapterDetached(author.operation, DEFAULT_NATIVE_DIALOGUE_ACTOR, author)
              ?.cancelled !== false
          )
            throw new Error('grounding-author-changed');
        }
        if (
          readNativeChapterProjectDocumentWithShaReadonly(ctx.projectDir).sha256 !== snapshot.sha256
        )
          throw new Error('ledger-changed');
        scope.assertSourcesCurrent();
      };
      assertSourceOccurrenceDelivery();
      const finished = finish(result);
      ctx.assertSourceOccurrenceDelivery = assertSourceOccurrenceDelivery;
      return finished;
    } catch (error) {
      ctx.abort.throwIfAborted();
      if (error instanceof OccurrenceWireBudgetError) throw error;
      return finish(
        fail(
          error instanceof Error && error.message === 'ledger-changed'
            ? 'ledger-changed'
            : 'source-qualification-unavailable',
        ),
      );
    }
  };
}
