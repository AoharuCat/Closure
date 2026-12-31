import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import {
  UNIFIED_RETRIEVAL_TOOL_IDS,
  researchBriefSchema,
  requiredToolCheckSpecSchema,
  verificationVerdictSchema,
  type Json,
  type NativeReadContext,
  type PiNativeChildInput,
  type PiNativeChildResult,
  type PiNativeOperationRef,
  type PiNativePhysicalModelOperands,
  type PiNativeResearchPhaseAttempt,
  type PiNativeToolCall,
  type PiNativeToolExecutionResult,
  type ResearchBrief,
  type VerificationVerdict,
} from '@closure/shared-contracts';
import { researchArchiveReadProofSchema } from '@closure/shared-contracts/server';
import {
  extractJson,
  mapVerdictToOutcome,
  researchArchiveDependencySchema,
  ARCHIVE_QUERY_TOOLS,
  isUnqualifiedArchiveSourceCall,
  researchArchiveDispatchSource,
  currentResearchArchiveAttempt,
  type ResearchArchiveDependency,
  type WriterVerifyInput,
} from '@closure/desktop-agent';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  captureNativeOriginalRequestBookend,
  type NativeOriginalRequestBookend,
} from './nativeOriginalRequestBookend';
import { readNativeForkPoint } from './nativeBranchOrigin';
import {
  qualifyNativeOriginalAnswer,
  qualifyNativeOriginalConsumedSystem,
} from './nativeOriginalRequestWitness';
import { withNativeReadonlySnapshot } from './nativeReadonlySnapshot';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { readNativePhysicalOperandsInTx } from './nativePreparationWitness';
import { isPlainObject } from './runBudget';

export const NATIVE_RESEARCH_MANIFEST_MEMO = 'closure.research-manifest';
export interface NativeResearchManifestLocator {
  operation: PiNativeOperationRef;
  phaseOperation: PiNativeOperationRef;
}
export type NativeResearchDisposition =
  | { coverage: 'research-only' }
  | { coverage: 'verified'; outcome: 'pass' | 'gaps' | 'escalate'; verdict: VerificationVerdict };
export type NativeResearchVerificationOutcome = {
  kind: 'pass' | 'gaps' | 'escalate';
  degraded?: boolean;
  verdict?: VerificationVerdict;
};
type Call = Pick<PiNativeToolCall, 'sourceMessageId' | 'callIndex' | 'callId'>;
type CompletedChild = Extract<PiNativeChildResult, { status: 'completed' }>;
export const FACADE_COMPOSITE_ARCHIVE_RECIPE = 'unified-facade-composite:v1';
const UNIFIED_FACADE_TOOLS = new Set<string>(UNIFIED_RETRIEVAL_TOOL_IDS);
export interface FacadeSubReadReceipt {
  dependency: ResearchArchiveDependency;
  assertCurrent: () => void;
}
interface FacadeCollectedSubRead extends FacadeSubReadReceipt {
  rawResult: PiNativeToolExecutionResult;
}
interface Read {
  dependency: ResearchArchiveDependency;
  subDependencies?: ResearchArchiveDependency[];
  call?: Call;
}
interface Delivery {
  operation: PiNativeOperationRef;
  invocationKey: string;
  inputEntryId: number;
  answerEntryId: number;
  taskId: number;
  inputSha256: string;
  answerSha256: string;
  bindingSha256: string;
  systemSha256: string;
  attemptsSha256: string;
  contextSha256: string;
  attempt?: PiNativeResearchPhaseAttempt;
}
interface Memo {
  version: 1;
  locator: NativeResearchManifestLocator;
  context: NativeReadContext;
  disposition: NativeResearchDisposition;
  research?: NativeResearchManifestLocator;
  originalSha256: string;
  deliveries: Delivery[];
  reads: Read[];
  prepared: {
    input: Json;
    result: Json;
    directReads: number[];
    inputEntryId?: number;
    research?: NativeResearchManifestLocator;
  }[];
}
export interface NativeResearchManifestProjection {
  locator: NativeResearchManifestLocator;
  context: NativeReadContext;
  disposition: NativeResearchDisposition;
  readonly brief: ResearchBrief;
  dependencies: ResearchArchiveDependency[];
  prepared: Memo['prepared'];
  modelInputs: NativeResearchModelInput[];
  assertCurrent(): void;
}
export interface NativeResearchModelInput {
  phaseOperation: PiNativeOperationRef;
  invocationKey: string;
  purpose: 'research' | 'verification';
  /** Actual retained native operands, not an editable archive recipe. Controls
   * include provenance fields; callers compare the model/generation/tool inputs,
   * never originRequestId, budgetRef or nativeParents as reuse equality. */
  userContent: Json;
  systems: Json[];
  model: Json;
  controls: Json;
  physicalOperands: PiNativePhysicalModelOperands[] | null;
  inputEntryId: number;
  answerText: string;
  attempt?: PiNativeResearchPhaseAttempt;
}
const phaseAttemptSchema = z
  .object({
    purpose: z.enum(['research', 'verification']),
    kind: z.enum(['initial', 'followup']),
    parseAttempt: z.union([z.literal(1), z.literal(2)]),
    retryRound: z.union([z.literal(1), z.literal(2)]).optional(),
    missingSpecs: z.array(requiredToolCheckSpecSchema).min(1).optional(),
  })
  .strict();
const refuse = (reason: string, cause?: unknown): never => {
  throw new Error(`native-research-manifest-${reason}`, { cause });
};
const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;
const same = (a: unknown, b: unknown) => canonicalJsonHash(json(a)) === canonicalJsonHash(json(b));
const scope = new AsyncLocalStorage<NativeResearchManifestCapture>();
const facadeCollector = new AsyncLocalStorage<{
  capture: NativeResearchManifestCapture;
  subReads: FacadeCollectedSubRead[];
}>();
const producers = new WeakMap<
  object,
  {
    capture: NativeResearchManifestCapture;
    dependency: ResearchArchiveDependency;
    result: Json;
    assertCurrent: () => void;
  }
>();
const facadeProducers = new WeakMap<
  object,
  {
    capture: NativeResearchManifestCapture;
    dependency: ResearchArchiveDependency;
    subDependencies: ResearchArchiveDependency[];
    result: Json;
    assertCurrent: () => void;
  }
>();
const projectionMemos = new WeakMap<NativeResearchManifestProjection, Memo>();
const projectionBriefs = new WeakMap<NativeResearchManifestProjection, ResearchBrief>();
type ReadGuards = {
  assertContextCurrent(context: NativeReadContext): void;
  captureOriginal?: (operation: PiNativeOperationRef) => NativeOriginalRequestBookend;
};
const parseCallArguments = (raw: unknown): unknown => {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

export function isArchiveProofExpectedForFacadeCall(toolId: string, params: unknown): boolean {
  if (!UNIFIED_FACADE_TOOLS.has(toolId)) return false;
  if (!isPlainObject(params)) return true;
  const mode = typeof params.mode === 'string' ? params.mode : undefined;
  switch (toolId) {
    case 'recall_story':
      return mode !== 'memory';
    case 'read_chapters':
      return mode !== 'list' && mode !== 'full_text';
    case 'inspect_world':
      return (
        mode !== 'snapshot' &&
        mode !== 'refs' &&
        mode !== 'cognition' &&
        mode !== 'info_release' &&
        mode !== 'impacts'
      );
    case 'inspect_plot':
      return (
        mode !== 'outline' &&
        mode !== 'scene_graph' &&
        mode !== 'emotion_curve' &&
        mode !== 'growth_curve' &&
        mode !== 'pacing_curve' &&
        mode !== 'feedback_ledger'
      );
    case 'inspect_atlas':
      return !(
        mode === 'capabilities' ||
        mode === 'read' ||
        mode === 'scene_readback' ||
        mode === 'route' ||
        mode === 'check'
      );
    case 'search_craft':
      return mode !== 'terms' && mode !== 'canon';
    default:
      return true;
  }
}

export function buildUnifiedFacadeArchiveProof(
  toolId: string,
  params: unknown,
  output: string,
  subDependencies: readonly ResearchArchiveDependency[],
) {
  if (!UNIFIED_FACADE_TOOLS.has(toolId) || subDependencies.length === 0)
    return refuse('producer-mismatch');
  const parsedSubs = subDependencies.map((dep) => researchArchiveDependencySchema.parse(dep));
  return researchArchiveReadProofSchema.parse({
    version: 1 as const,
    toolId,
    recipe: FACADE_COMPOSITE_ARCHIVE_RECIPE,
    paramsSha256: canonicalJsonHash(json(params)),
    basisSha256: canonicalJsonHash(json(parsedSubs.map((dep) => dep.proof))),
    responseSha256: canonicalJsonHash(json(output)),
  });
}

function hasMissingArchiveSubCall(
  result: PiNativeToolExecutionResult,
  subDependencies: readonly ResearchArchiveDependency[],
): boolean {
  if (!isPlainObject(result.metadata)) return false;
  if (result.metadata.ok === false) return true;
  const delegated = Array.isArray(result.metadata.delegatedToolIds)
    ? result.metadata.delegatedToolIds
    : undefined;
  if (!delegated) return false;
  const expected = new Map<string, number>();
  for (const rawId of delegated) {
    const id = String(rawId);
    if (ARCHIVE_QUERY_TOOLS.has(id)) expected.set(id, (expected.get(id) ?? 0) + 1);
  }
  const actual = new Map<string, number>();
  for (const dep of subDependencies) actual.set(dep.toolId, (actual.get(dep.toolId) ?? 0) + 1);
  for (const [id, count] of expected) {
    if ((actual.get(id) ?? 0) < count) return true;
  }
  return false;
}

/** Actual qualified producer only: bind its ONE final returned response object. */
export function bindNativeResearchQueryResult(
  toolId: string,
  params: Record<string, unknown>,
  result: PiNativeToolExecutionResult,
  assertCurrent: () => void,
): void {
  const activeCapture = scope.getStore();
  if (!activeCapture || !ARCHIVE_QUERY_TOOLS.has(toolId)) return;
  assertCurrent();
  const dependency = researchArchiveDependencySchema.parse({
    toolId,
    params,
    proof: result.metadata?.researchArchiveRead,
  });
  if (
    dependency.proof.toolId !== toolId ||
    dependency.proof.paramsSha256 !== canonicalJsonHash(json(params)) ||
    dependency.proof.responseSha256 !== canonicalJsonHash(json(result.output))
  )
    return refuse('producer-mismatch');
  producers.set(result, {
    capture: activeCapture,
    dependency,
    result: json(result),
    assertCurrent,
  });
  const facade = facadeCollector.getStore();
  if (facade && facade.capture === activeCapture) {
    facade.subReads.push({
      dependency: structuredClone(dependency),
      assertCurrent,
      rawResult: result,
    });
  }
}

export function bindNativeResearchFacadeResult<T extends PiNativeToolExecutionResult>(
  toolId: string,
  params: unknown,
  result: T,
  subReads?: readonly FacadeSubReadReceipt[],
): T {
  const activeCapture = scope.getStore();
  const collector = facadeCollector.getStore();
  const resolvedSubs =
    subReads ?? (collector && collector.capture === activeCapture ? collector.subReads : undefined);
  if (!UNIFIED_FACADE_TOOLS.has(toolId) || !resolvedSubs || resolvedSubs.length === 0)
    return result;
  for (const sub of resolvedSubs) sub.assertCurrent();
  const subDependencies = resolvedSubs.map((sub) =>
    researchArchiveDependencySchema.parse(sub.dependency),
  );
  const compositeProof = buildUnifiedFacadeArchiveProof(
    toolId,
    params,
    result.output,
    subDependencies,
  );
  const existingProof = isPlainObject(result.metadata)
    ? result.metadata.researchArchiveRead
    : undefined;
  const boundResult =
    existingProof && same(existingProof, compositeProof)
      ? result
      : ({
          ...result,
          metadata: {
            ...(isPlainObject(result.metadata) ? result.metadata : {}),
            researchArchiveRead: compositeProof,
          },
        } as T);
  if (activeCapture) {
    const dependency = researchArchiveDependencySchema.parse({
      toolId,
      params: json(params),
      proof: compositeProof,
    });
    const assertAllCurrent = () => {
      for (const sub of resolvedSubs) sub.assertCurrent();
    };
    facadeProducers.set(boundResult, {
      capture: activeCapture,
      dependency,
      subDependencies: structuredClone(subDependencies),
      result: json(boundResult),
      assertCurrent: assertAllCurrent,
    });
  }
  return boundResult;
}

export type FacadeSubSourceInput =
  | PiNativeToolExecutionResult
  | { toolId: string; params: unknown; result: PiNativeToolExecutionResult };

export function linkResearchArchiveFacadeResult<T extends PiNativeToolExecutionResult>(
  toolId: string,
  params: unknown,
  sources: readonly FacadeSubSourceInput[],
  result: T,
): T {
  const activeCapture = scope.getStore();
  if (!activeCapture || !UNIFIED_FACADE_TOOLS.has(toolId) || sources.length === 0) return result;
  const subReads: FacadeSubReadReceipt[] = [];
  for (const entry of sources) {
    const isTagged = 'toolId' in entry && 'result' in entry;
    const rawSource = isTagged ? entry.result : entry;
    const candidate = producers.get(rawSource);
    const resolved =
      candidate ??
      (isTagged
        ? (() => {
            const adapted = researchArchiveDispatchSource(entry.toolId, entry.params, rawSource);
            return adapted ? producers.get(adapted) : undefined;
          })()
        : undefined);
    const hasProofMeta =
      isPlainObject(rawSource.metadata) && rawSource.metadata.researchArchiveRead !== undefined;
    if (!resolved) {
      if (hasProofMeta || (isTagged && ARCHIVE_QUERY_TOOLS.has(entry.toolId)))
        return refuse('producer-unavailable');
      continue;
    }
    if (resolved.capture !== activeCapture) return refuse('producer-unavailable');
    resolved.assertCurrent();
    subReads.push({
      dependency: structuredClone(resolved.dependency),
      assertCurrent: resolved.assertCurrent,
    });
  }
  return bindNativeResearchFacadeResult(toolId, params, result, subReads);
}

const delegatedReadChaptersParams = new WeakMap<object, unknown>();
const delegatedReadChaptersScope = new AsyncLocalStorage<{ occurrence: object; params: unknown }>();

export function withDelegatedReadChaptersOccurrence<T>(
  occurrence: object,
  params: unknown,
  execute: () => T,
): T {
  const cloned = params === undefined ? undefined : structuredClone(params);
  delegatedReadChaptersParams.set(occurrence, cloned);
  return delegatedReadChaptersScope.run({ occurrence, params: cloned }, execute);
}

export function resolveDelegatedReadChaptersParams(occurrence: {
  toolId: string;
  paramsHash: string;
}): unknown {
  if (occurrence.toolId !== 'read_chapters') return undefined;
  const scoped = delegatedReadChaptersScope.getStore();
  const candidate =
    scoped && scoped.occurrence === occurrence
      ? scoped.params
      : delegatedReadChaptersParams.get(occurrence);
  if (candidate === undefined) return undefined;
  if (canonicalJsonHash(json(candidate)) !== occurrence.paramsHash) return undefined;
  return candidate;
}

/** Observe the existing dispatch before its first await. No new tool authority. */
export async function observeNativeResearchQuery<T extends PiNativeToolExecutionResult>(
  toolId: string,
  params: unknown,
  execute: () => Promise<T>,
  call?: Call,
): Promise<T> {
  const capture = scope.getStore();
  if (capture && capture.isUnqualifiedSourceCall(toolId, params)) capture.unqualifiedRead();
  return capture && (ARCHIVE_QUERY_TOOLS.has(toolId) || UNIFIED_FACADE_TOOLS.has(toolId))
    ? capture.query(toolId, params, execute, call)
    : execute();
}
/** Wrap only default fetchAmmoViaTools, never a custom supplier. */
export async function observeNativeResearchPreparedAmmo<T>(
  input: unknown,
  execute: () => Promise<T>,
): Promise<T> {
  const capture = scope.getStore();
  return capture ? capture.prepare(input, execute) : execute();
}
/** Existing host runNativeChild actual input/accepted-result boundary. */
export function observeNativeResearchDelivery(
  input: PiNativeChildInput,
  result: PiNativeChildResult,
): void {
  scope.getStore()?.delivery(input, result);
}

export class NativeResearchManifestCapture {
  private readonly reads: Read[] = [];
  private readonly guards: (() => void)[] = [];
  private readonly prepared: Memo['prepared'] = [];
  private readonly children: {
    input: PiNativeChildInput;
    result: CompletedChild;
    attempt?: PiNativeResearchPhaseAttempt;
  }[] = [];
  private readonly preparedBindings: {
    result: object;
    prefix?: string;
    childStart: number;
    inputEntryId?: number;
  }[] = [];
  private pending = 0;
  private preparing = false;
  private preparationReads?: number[];
  private incomplete = false;
  private failure?: unknown;
  private research?: { count: number; memo: Memo };
  /** The local operation and author's read-context original may differ. The
   * host supplies existing qualification of both, not a caller-made context. */
  constructor(
    private readonly original: NativeOriginalRequestBookend,
    private readonly context: NativeReadContext,
    private readonly assertContextCurrent: () => void,
  ) {
    if (context.projectPath !== original.original.projectPath || !context.binding)
      return refuse('context-unavailable');
    this.context = structuredClone(context);
    this.assertCurrent();
  }
  run<T>(execute: () => Promise<T>): Promise<T> {
    this.assertCurrent();
    if (scope.getStore()) return refuse('nested-capture');
    return scope.run(this, execute);
  }
  /** Existing beginResearchArchiveCapture reset, before any new phase work. */
  reset(): void {
    this.assertCurrent();
    if (this.pending || this.preparing) return refuse('reset-while-pending');
    this.reads.length = 0;
    this.guards.length = 0;
    this.prepared.length = 0;
    this.children.length = 0;
    this.preparedBindings.length = 0;
    this.incomplete = false;
    this.failure = undefined;
    this.research = undefined;
  }
  /** Brief-only resume consumes genuine retained research, then permits a NEW
   * verifier under this collector's own original. Inputs remain native locators. */
  resumeResearch(locator: NativeResearchManifestLocator, guards: ReadGuards): void {
    this.assertSealable();
    let proof = readNativeResearchManifest(locator, guards),
      memo = projectionMemos.get(proof)!;
    if (memo.disposition.coverage === 'verified') {
      if (!memo.research) return refuse('research-reference-unavailable');
      proof = readNativeResearchManifest(memo.research, guards);
      memo = projectionMemos.get(proof)!;
    }
    if (memo.disposition.coverage !== 'research-only')
      return refuse('research-reference-unavailable');
    this.guards.push(proof.assertCurrent);
    this.research = { count: this.children.length, memo };
  }
  private operation(): PiNativeOperationRef {
    const { projectPath, sessionId, originalRequestId } = this.original.original;
    return { projectPath, sessionId, originalRequestId };
  }
  private assertCurrent(): void {
    this.original.assertCurrent();
    this.assertContextCurrent();
    for (const guard of this.guards) guard();
  }
  isUnqualifiedSourceCall(toolId: string, params: unknown): boolean {
    return isUnqualifiedArchiveSourceCall(toolId, params, this.context);
  }
  unqualifiedRead(): void {
    this.incomplete = true;
  }
  async query<T extends PiNativeToolExecutionResult>(
    toolId: string,
    params: unknown,
    execute: () => Promise<T>,
    call?: Call,
  ): Promise<T> {
    if (UNIFIED_FACADE_TOOLS.has(toolId)) return this.queryFacade(toolId, params, execute, call);
    this.assertCurrent();
    if (!call && !this.preparing) return refuse('direct-read-outside-preparation');
    const input = json(params),
      direct = call ? undefined : this.preparationReads;
    this.pending++;
    try {
      const result = await execute();
      this.assertCurrent();
      const source = producers.has(result)
        ? result
        : researchArchiveDispatchSource(toolId, params, result);
      const producer = source && producers.get(source);
      // Archive eligibility is optional. An otherwise qualified read must not
      // turn into a tool error merely because its inline proof did not fit.
      if (!producer) {
        this.incomplete = true;
        return result;
      }
      if (
        producer.capture !== this ||
        producer.dependency.toolId !== toolId ||
        !same(producer.dependency.params, input) ||
        !same(producer.result, source)
      )
        return refuse('producer-unavailable');
      producer.assertCurrent();
      this.guards.push(producer.assertCurrent);
      const index =
        this.reads.push({
          dependency: structuredClone(producer.dependency),
          ...(call ? { call: { ...call } } : {}),
        }) - 1;
      direct?.push(index);
      return result;
    } catch (error) {
      this.incomplete = true;
      this.failure = error;
      throw error;
    } finally {
      this.pending--;
    }
  }
  private async queryFacade<T extends PiNativeToolExecutionResult>(
    toolId: string,
    params: unknown,
    execute: () => Promise<T>,
    call?: Call,
  ): Promise<T> {
    this.assertCurrent();
    if (!call && !this.preparing) return refuse('direct-read-outside-preparation');
    const input = json(params),
      direct = call ? undefined : this.preparationReads;
    this.pending++;
    const collector = { capture: this, subReads: [] as FacadeCollectedSubRead[] };
    try {
      const result = await facadeCollector.run(collector, execute);
      this.assertCurrent();
      const adaptedSource = facadeProducers.has(result)
        ? result
        : researchArchiveDispatchSource(toolId, params, result);
      const boundProducer = adaptedSource ? facadeProducers.get(adaptedSource) : undefined;
      if (boundProducer) {
        if (
          boundProducer.capture !== this ||
          boundProducer.dependency.toolId !== toolId ||
          !same(boundProducer.dependency.params, input) ||
          !same(boundProducer.result, adaptedSource)
        )
          return refuse('producer-unavailable');
        boundProducer.assertCurrent();
        if (hasMissingArchiveSubCall(result, boundProducer.subDependencies)) {
          this.incomplete = true;
          return result;
        }
        this.guards.push(boundProducer.assertCurrent);
        const index =
          this.reads.push({
            dependency: structuredClone(boundProducer.dependency),
            subDependencies: structuredClone(boundProducer.subDependencies),
            ...(call ? { call: { ...call } } : {}),
          }) - 1;
        direct?.push(index);
        return result;
      }
      if (collector.subReads.length === 0) {
        if (isArchiveProofExpectedForFacadeCall(toolId, params)) this.incomplete = true;
        return result;
      }
      if (
        hasMissingArchiveSubCall(
          result,
          collector.subReads.map((sub) => sub.dependency),
        )
      ) {
        this.incomplete = true;
        return result;
      }
      const boundResult = bindNativeResearchFacadeResult(
        toolId,
        params,
        result,
        collector.subReads,
      );
      const autoProducer = facadeProducers.get(boundResult);
      if (
        !autoProducer ||
        autoProducer.capture !== this ||
        !same(autoProducer.dependency.params, input)
      )
        return refuse('producer-unavailable');
      autoProducer.assertCurrent();
      this.guards.push(autoProducer.assertCurrent);
      const index =
        this.reads.push({
          dependency: structuredClone(autoProducer.dependency),
          subDependencies: structuredClone(autoProducer.subDependencies),
          ...(call ? { call: { ...call } } : {}),
        }) - 1;
      direct?.push(index);
      return boundResult;
    } catch (error) {
      this.incomplete = true;
      this.failure = error;
      throw error;
    } finally {
      this.pending--;
    }
  }
  async prepare<T>(input: unknown, execute: () => Promise<T>): Promise<T> {
    this.assertCurrent();
    if (this.preparing || this.pending) return refuse('prepared-boundary-unavailable');
    if (!this.research) this.incomplete = true;
    const raw = json(input),
      directReads: number[] = [];
    this.preparing = true;
    this.preparationReads = directReads;
    try {
      const result = await execute();
      this.assertCurrent();
      if (this.pending) return refuse('prepared-query-pending');
      if (!result || typeof result !== 'object') return refuse('prepared-result-unavailable');
      this.prepared.push({
        input: raw,
        result: json(result),
        directReads,
        ...(this.research ? { research: structuredClone(this.research.memo.locator) } : {}),
      });
      this.preparedBindings.push({ result, childStart: this.children.length });
      return result;
    } catch (error) {
      this.incomplete = true;
      this.failure = error;
      throw error;
    } finally {
      this.preparing = false;
      this.preparationReads = undefined;
    }
  }
  /** Exact createResearchVerifier stablePrefix producer boundary. The real ammo
   * object must be the one returned by default preparation, not an archive copy. */
  bindPreparedPrefix(ammo: object, prefix: readonly { content: string }[]): void {
    this.assertCurrent();
    const index = this.preparedBindings.findIndex((binding) => binding.result === ammo);
    if (index < 0 || !same(this.prepared[index].result, ammo) || !prefix.length)
      return refuse('prepared-producer-unavailable');
    this.preparedBindings[index].prefix =
      prefix.map((message) => message.content).join('\n\n') + '\n\n';
  }
  delivery(input: PiNativeChildInput, result: PiNativeChildResult): void {
    if (input.operation?.role !== 'writer-selfcheck') return;
    this.assertCurrent();
    if (
      !same(input.operation.ref, this.operation()) ||
      input.operation.source !== 'chapter-chain' ||
      result.status !== 'completed' ||
      result.stopReason !== 'stop'
    ) {
      this.incomplete = true;
      return;
    }
    const attempt = currentResearchArchiveAttempt();
    this.children.push({
      input,
      result: structuredClone(result),
      ...(attempt ? { attempt: phaseAttemptSchema.parse(attempt) } : {}),
    });
  }
  /** After successful phase1 domain parse. Reparse the actual native answer;
   * no verifier permission is inferred from this research-only outcome. */
  sealResearchInTx(
    tx: BetterSqliteTransactionContext,
    brief: ResearchBrief,
  ): NativeResearchManifestLocator {
    this.assertSealable();
    const children = this.qualifyChildren(tx),
      last = children.at(-1) ?? refuse('delivery-unavailable');
    if (!same(researchBriefSchema.parse(JSON.parse(extractJson(last.text))), brief))
      return refuse('research-result-mismatch');
    const memo = this.memo(
      tx,
      children.map((value) => value.delivery),
      { coverage: 'research-only' },
    );
    this.write(tx, last.task, memo);
    this.research = { count: this.children.length, memo };
    return structuredClone(memo.locator);
  }
  /** After default ammo AND trusted verdict parsing. Degraded/failed paths
   * retain only the previously sealed brief. They cannot mint verified proof. */
  sealVerificationInTx(
    tx: BetterSqliteTransactionContext,
    outcome: NativeResearchVerificationOutcome,
  ): NativeResearchManifestLocator {
    this.assertCurrent();
    if (!this.research) return refuse('research-unavailable');
    if (outcome.degraded || !outcome.verdict) return structuredClone(this.research.memo.locator);
    this.assertSealable();
    if (!this.prepared.length || this.children.length <= this.research.count)
      return refuse('verification-incomplete');
    const children = this.qualifyChildren(tx),
      last = children.at(-1)!;
    const verdict = verificationVerdictSchema.parse(JSON.parse(extractJson(last.text)));
    const prior = this.research.memo.deliveries.at(-1)!;
    const research = qualifyDelivery(
      tx,
      this.research.memo.locator.operation,
      prior.operation,
      prior.invocationKey,
    );
    const brief = researchBriefSchema.parse(JSON.parse(extractJson(research.text)));
    for (let index = 0; index < this.prepared.length; index++) {
      const binding = this.preparedBindings[index],
        prepared = this.prepared[index];
      const consumed = children
        .slice(binding.childStart, this.preparedBindings[index + 1]?.childStart)
        .find((child) => {
          const native = (child.inputEntry.model as { content: unknown }[])[0];
          return (
            binding.prefix !== undefined &&
            typeof native.content === 'string' &&
            native.content.startsWith(binding.prefix) &&
            consumesInput(child.contexts, child.delivery.inputEntryId) &&
            (index !== this.prepared.length - 1 ||
              consumesInput(last.contexts, child.delivery.inputEntryId))
          );
        });
      const researchLocator = prepared.research;
      const researchRecord =
        researchLocator &&
        children.find((child) => same(child.delivery.operation, researchLocator.phaseOperation));
      const preparedBrief = researchRecord
        ? researchBriefSchema.parse(JSON.parse(extractJson(researchRecord.text)))
        : brief;
      if (!consumed || !isPlainObject(prepared.input) || !same(prepared.input.brief, preparedBrief))
        return refuse('prepared-input-unmatched');
      binding.inputEntryId = consumed.delivery.inputEntryId;
    }
    const input = this.prepared.at(-1)!.input as unknown as WriterVerifyInput;
    const mapped = mapVerdictToOutcome(brief, verdict, input.approvedDeviations);
    if (!same(verdict, outcome.verdict) || mapped.kind !== outcome.kind)
      return refuse('verification-result-mismatch');
    const memo = this.memo(
      tx,
      children.map((value) => value.delivery),
      { coverage: 'verified', outcome: mapped.kind, verdict },
    );
    this.write(tx, last.task, memo);
    return structuredClone(memo.locator);
  }
  private assertSealable(): void {
    this.assertCurrent();
    if (this.incomplete || this.pending || this.preparing)
      return refuse('incomplete', this.failure);
  }
  private memo(
    tx: BetterSqliteTransactionContext,
    deliveries: Delivery[],
    disposition: NativeResearchDisposition,
  ): Memo {
    return {
      version: 1,
      locator: { operation: this.operation(), phaseOperation: deliveries.at(-1)!.operation },
      context: structuredClone(this.context),
      disposition,
      ...(disposition.coverage === 'verified'
        ? { research: structuredClone(this.research!.memo.locator) }
        : {}),
      originalSha256: originalStamp(tx, this.original),
      deliveries,
      reads: structuredClone(this.reads),
      prepared: this.prepared.map((value, index) => {
        const { brief: _brief, ...input } = value.input as Record<string, Json>;
        return {
          input: json(input),
          result: structuredClone(value.result),
          directReads: [...value.directReads],
          inputEntryId: this.preparedBindings[index].inputEntryId,
          ...(value.research ? { research: structuredClone(value.research) } : {}),
        };
      }),
    };
  }
  private write(
    tx: BetterSqliteTransactionContext,
    task: Record<string, unknown>,
    memo: Memo,
  ): void {
    const memos = isPlainObject(task.memos) ? task.memos : {};
    if (
      memos[NATIVE_RESEARCH_MANIFEST_MEMO] !== undefined &&
      !same(memos[NATIVE_RESEARCH_MANIFEST_MEMO], memo)
    )
      return refuse('memo-conflict');
    tx.runSync(
      'UPDATE tasks SET record=? WHERE id=?',
      JSON.stringify({ ...task, memos: { ...memos, [NATIVE_RESEARCH_MANIFEST_MEMO]: memo } }),
      Number(task.id),
    );
  }
  private qualifyChildren(tx: BetterSqliteTransactionContext) {
    const children = this.children.map(({ input, result, attempt }) => {
      const operation = {
        projectPath: input.projectPath,
        sessionId: input.childSessionId,
        originalRequestId: input.requestId,
      };
      const found = qualifyDelivery(
        tx,
        this.operation(),
        operation,
        input.operation!.invocationKey,
      );
      if (found.conversationId !== result.nativeConversationId || found.text !== result.content)
        return refuse('accepted-answer-mismatch');
      const message = (found.inputEntry.model as { content: unknown }[])[0];
      if (!same(message.content, input.taskPrompt)) return refuse('actual-input-mismatch');
      return {
        ...found,
        delivery: { ...found.delivery, ...(attempt ? { attempt: structuredClone(attempt) } : {}) },
      };
    });
    qualifyQuerySet(
      tx,
      children.map((value) => value.delivery),
      this.reads,
      this.context,
    );
    qualifyPreparedReads(this.prepared, this.reads);
    return children;
  }
}
function record(
  tx: BetterSqliteTransactionContext,
  table: 'entries' | 'tasks',
  id: unknown,
): Record<string, unknown> {
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1)
    return refuse('record-id-unavailable');
  const value: unknown = JSON.parse(
    tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id)?.record ?? 'null',
  );
  return isPlainObject(value) ? value : refuse('record-unavailable');
}
function originalStamp(
  tx: BetterSqliteTransactionContext,
  bookend: NativeOriginalRequestBookend,
): string {
  const original = bookend.original;
  const binding = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    original.conversationId,
    original.originalRequestId,
  );
  return canonicalJsonHash(
    json({ binding: binding?.binding_json, input: record(tx, 'entries', original.inputEntryId) }),
  );
}
interface ConsumedContext {
  entries: Record<string, unknown>[];
  ancestry: { conversationId: string; cutoff: number }[];
}
/** Read the same immutable native fork cutoffs used by contextContinuation.
 * Heads/edits are refused below; an inherited input must remain a real operand. */
function consumedContext(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  cutoff: number,
): ConsumedContext {
  const entries: Record<string, unknown>[] = [],
    ancestry: ConsumedContext['ancestry'] = [],
    seen = new Set<string>();
  let owner = conversationId,
    at = cutoff;
  for (;;) {
    if (seen.has(owner) || seen.size >= 64) return refuse('native-context-ancestry-unavailable');
    seen.add(owner);
    ancestry.push({ conversationId: owner, cutoff: at });
    const rows = tx.allSync<{ id: number; record: string }>(
      'SELECT id,record FROM entries WHERE conversation_id=? AND id<=? ORDER BY id LIMIT 129',
      Number(owner),
      at,
    );
    const own = rows.map((row) => {
      const value: unknown = JSON.parse(row.record);
      if (!isPlainObject(value) || value.id !== row.id || String(value.conversationId) !== owner)
        return refuse('native-context-record-unavailable');
      return value;
    });
    entries.unshift(...own);
    if (entries.length > 128) return refuse('native-input-context-unsupported');
    const parent = readNativeForkPoint(tx, owner);
    if (!parent) return { entries, ancestry };
    owner = parent.conversationId;
    at = Math.min(at, Number(parent.entryId));
  }
}
function consumesInput(contexts: ConsumedContext[], inputEntryId: unknown): boolean {
  return contexts.every((context) =>
    context.entries.some((entry) => entry.id === inputEntryId && entry.kind === 'pi.user'),
  );
}
/** Each closed preparation records its actual direct producer occurrence slots.
 * This is a relation inside the existing producer memo, not another receipt. */
function qualifyPreparedReads(prepared: Memo['prepared'], reads: Read[]): void {
  const covered = new Set<number>();
  for (const value of prepared) {
    if (!isPlainObject(value) || !Array.isArray(value.directReads))
      return refuse('prepared-reads-incomplete');
    for (const index of value.directReads) {
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= reads.length ||
        reads[index].call ||
        covered.has(index)
      )
        return refuse('prepared-reads-incomplete');
      covered.add(index);
    }
  }
  if (reads.some((read, index) => !read.call && !covered.has(index)))
    return refuse('prepared-reads-incomplete');
}
function qualifyDelivery(
  tx: BetterSqliteTransactionContext,
  original: PiNativeOperationRef,
  phase: PiNativeOperationRef,
  invocationKey: string,
) {
  const maps = tx.allSync<{ conversation_id: string }>(
    "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='child'",
    phase.projectPath,
    phase.sessionId,
  );
  if (phase.projectPath !== original.projectPath || maps.length !== 1)
    return refuse('phase-unavailable');
  const conversationId = maps[0].conversation_id;
  const binding: unknown = JSON.parse(
    tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      conversationId,
      phase.originalRequestId,
    )?.binding_json ?? 'null',
  );
  if (
    !isPlainObject(binding) ||
    !isPlainObject(binding.authority) ||
    !isPlainObject(binding.authority.revisions)
  )
    return refuse('binding-unavailable');
  const refs = binding.authority.revisions,
    origin: unknown = JSON.parse(String(refs['closure.operation-origin'] ?? 'null'));
  if (
    !isPlainObject(origin) ||
    origin.kind !== 'operation' ||
    origin.role !== 'writer-selfcheck' ||
    !same(origin.operation, original) ||
    refs['closure.operation-call-key'] !== invocationKey
  )
    return refuse('phase-origin-mismatch');
  const submission: unknown = JSON.parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(conversationId),
      phase.originalRequestId,
    )?.record ?? 'null',
  );
  if (!isPlainObject(submission)) return refuse('submission-unavailable');
  const inputEntry = record(tx, 'entries', submission.entry),
    answer = record(tx, 'entries', submission.answer),
    task = record(tx, 'tasks', answer.byTaskId);
  qualifyNativeOriginalAnswer({
    conversationId,
    originalRequestId: phase.originalRequestId,
    submission,
    answer,
    task,
  });
  const message =
    Array.isArray(answer.model) && answer.model.length === 1 ? answer.model[0] : undefined;
  if (!isPlainObject(message) || message.stopReason !== 'stop' || !Array.isArray(message.content))
    return refuse('answer-incomplete');
  const text = message.content
    .filter(isPlainObject)
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
  const attempts = tx.allSync<{
    attempt_id: string;
    phase: string;
    task_id: string;
    cutoff: string | null;
    model_provider: string;
    model_id: string;
  }>(
    "SELECT attempt_id,phase,task_id,cutoff,model_provider,model_id FROM closure_pi_attempts WHERE conversation_id=? AND phase='generation' AND status!='denied' ORDER BY rowid",
    conversationId,
  );
  if (!attempts.length) return refuse('native-input-consumption-unavailable');
  const observedOperands = attempts.map((attempt) =>
    readNativePhysicalOperandsInTx(tx, attempt.attempt_id),
  );
  const physicalOperands = observedOperands.every((value) => value !== undefined)
    ? observedOperands
    : null;
  const contexts = attempts.map((attempt) => {
    const cutoff = Number(attempt.cutoff);
    if (
      attempt.cutoff === null ||
      !Number.isSafeInteger(cutoff) ||
      cutoff < Number(submission.entry) ||
      cutoff >= Number(answer.id)
    )
      return refuse('native-input-consumption-unavailable');
    const context = consumedContext(tx, conversationId, cutoff);
    if (
      !consumesInput([context], submission.entry) ||
      context.entries.some(
        (entry) =>
          entry.head !== undefined ||
          (entry.edits !== undefined &&
            (!Array.isArray(entry.edits) || entry.edits.length !== 0)) ||
          (entry.model !== undefined &&
            !['pi.system', 'pi.user', 'pi.assistant', 'pi.tool-result'].includes(
              String(entry.kind),
            )),
      )
    )
      return refuse('native-input-context-unsupported');
    return context;
  });
  const systems = contexts[0].entries.filter((entry) => entry.kind === 'pi.system');
  const systemModel =
    systems.length === 1 && Array.isArray(systems[0].model) && systems[0].model.length === 1
      ? systems[0].model[0]
      : undefined;
  const instructions =
    isPlainObject(systemModel) && isPlainObject(systemModel.sections)
      ? systemModel.sections.instructions
      : undefined;
  if (
    !isPlainObject(systemModel) ||
    systemModel.role !== 'system' ||
    systemModel.content !== '' ||
    !isPlainObject(systemModel.sections) ||
    Object.keys(systemModel.sections).length !== 1 ||
    (systemModel.toolsAdded !== undefined && !Array.isArray(systemModel.toolsAdded)) ||
    typeof instructions !== 'string' ||
    !instructions.startsWith('<instructions>\n') ||
    !instructions.endsWith('\n</instructions>') ||
    contexts.some(
      (context) =>
        !same(
          context.entries.filter((entry) => entry.kind === 'pi.system'),
          systems,
        ),
    )
  )
    return refuse('native-system-unavailable');
  if (contexts[0].ancestry.length === 1)
    qualifyNativeOriginalConsumedSystem(tx, {
      conversationId,
      submission: { entry: Number(submission.entry) },
      answer: { id: Number(answer.id), byTaskId: Number(answer.byTaskId) },
      systemSha256: createHash('sha256')
        .update(instructions.slice('<instructions>\n'.length, -'\n</instructions>'.length))
        .digest('hex'),
      toolContext: true,
      attempts,
    });
  const delivery = {
    operation: phase,
    invocationKey,
    inputEntryId: Number(submission.entry),
    answerEntryId: Number(submission.answer),
    taskId: Number(task.id),
    inputSha256: canonicalJsonHash(json(inputEntry)),
    answerSha256: canonicalJsonHash(json(answer)),
    bindingSha256: canonicalJsonHash(json(binding)),
    systemSha256: canonicalJsonHash(json(systems)),
    attemptsSha256: canonicalJsonHash(json([attempts, physicalOperands])),
    contextSha256: canonicalJsonHash(json(contexts)),
  };
  const input = (inputEntry.model as { content: Json }[])[0];
  const modelInput = {
    phaseOperation: phase,
    invocationKey,
    userContent: input.content,
    systems: systems.flatMap((system) => system.model as Json[]),
    model: json(binding.authority.model),
    controls: json(JSON.parse(String(refs['closure.turn-controls']))),
    physicalOperands,
    inputEntryId: Number(submission.entry),
    answerText: text,
  };
  return {
    conversationId,
    delivery,
    binding,
    inputEntry,
    answer,
    task,
    text,
    systems,
    modelInput,
    contexts,
  };
}
function qualifyQuerySet(
  tx: BetterSqliteTransactionContext,
  deliveries: Delivery[],
  reads: Read[],
  context?: NativeReadContext,
): void {
  let matched = 0;
  for (const delivery of deliveries) {
    const answer = record(tx, 'entries', delivery.answerEntryId);
    const tasks = tx.allSync<{ record: string }>(
      "SELECT record FROM tasks WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.tool' AND json_extract(record,'$.input.assistant')>? AND json_extract(record,'$.input.assistant')<? ORDER BY id",
      Number(answer.conversationId),
      delivery.inputEntryId,
      delivery.answerEntryId,
    );
    for (const row of tasks) {
      const tool: unknown = JSON.parse(row.record);
      if (!isPlainObject(tool) || !isPlainObject(tool.input) || tool.input.kind !== 'model')
        return refuse('tool-shape-unavailable');
      const toolInput = tool.input,
        assistant = record(tx, 'entries', toolInput.assistant),
        model = Array.isArray(assistant.model) ? assistant.model[0] : undefined;
      const calls =
        isPlainObject(model) && Array.isArray(model.content)
          ? model.content.filter(isPlainObject).filter((part) => part.type === 'toolCall')
          : [];
      const index = calls.findIndex((call) => call.id === toolInput.callId),
        call = calls[index];
      const parsedArgs = call ? parseCallArguments(call.arguments) : undefined;
      if (
        call &&
        isUnqualifiedArchiveSourceCall(String(call.name), parsedArgs ?? call.arguments, context)
      )
        return refuse('unqualified-source-read');
      const toolName = call ? String(call.name) : '';
      const matching = call
        ? reads.filter(
            (read) =>
              read.call?.sourceMessageId === `pi@${assistant.id}` &&
              read.call.callId === call.id &&
              read.call.callIndex === index,
          )
        : [];
      const isSingleArchive = ARCHIVE_QUERY_TOOLS.has(toolName);
      const isFacadeCall = UNIFIED_FACADE_TOOLS.has(toolName);
      const expectFacadeArchive =
        isFacadeCall &&
        (isArchiveProofExpectedForFacadeCall(toolName, parsedArgs ?? call?.arguments) ||
          matching.length > 0);
      if (!call || (!isSingleArchive && !expectFacadeArchive)) continue;
      const state = isPlainObject(tool.state) ? tool.state : undefined,
        outcome = state && isPlainObject(state.outcome) ? state.outcome : undefined;
      if (
        matching.length !== 1 ||
        tool.abortRequested !== false ||
        state?.status !== 'terminal' ||
        outcome?.status !== 'completed' ||
        !isPlainObject(outcome.result) ||
        matching[0].dependency.toolId !== toolName ||
        matching[0].dependency.proof.paramsSha256 !==
          canonicalJsonHash(json(matching[0].dependency.params))
      )
        return refuse('query-set-incomplete');
      if (isFacadeCall) {
        const subDeps = matching[0].subDependencies;
        if (
          !Array.isArray(subDeps) ||
          subDeps.length === 0 ||
          matching[0].dependency.proof.recipe !== FACADE_COMPOSITE_ARCHIVE_RECIPE
        )
          return refuse('query-set-incomplete');
        for (const sub of subDeps) {
          if (
            !ARCHIVE_QUERY_TOOLS.has(sub.toolId) ||
            sub.proof.toolId !== sub.toolId ||
            sub.proof.paramsSha256 !== canonicalJsonHash(json(sub.params))
          )
            return refuse('query-set-incomplete');
        }
        if (
          matching[0].dependency.proof.basisSha256 !==
          canonicalJsonHash(json(subDeps.map((dep) => dep.proof)))
        )
          return refuse('query-set-incomplete');
      }
      const result = record(tx, 'entries', outcome.result.entryId),
        message = Array.isArray(result.model) ? result.model[0] : undefined;
      if (
        result.byTaskId !== tool.id ||
        !isPlainObject(message) ||
        message.isError !== false ||
        message.toolCallId !== call.id ||
        message.toolName !== call.name ||
        !isPlainObject(message.details) ||
        !same(message.details.researchArchiveRead, matching[0].dependency.proof)
      )
        return refuse('query-result-unavailable');
      matched++;
    }
  }
  if (matched !== reads.filter((read) => read.call).length) return refuse('query-set-incomplete');
}

/** Input is locators only. Host supplies existing current read-context guard. */
export function readNativeResearchManifest(
  locator: NativeResearchManifestLocator,
  guards: ReadGuards,
): NativeResearchManifestProjection {
  const pinned = structuredClone(locator),
    capture = guards.captureOriginal ?? captureNativeOriginalRequestBookend,
    original = capture(pinned.operation),
    phase = capture(pinned.phaseOperation);
  const read = () => {
    original.assertCurrent();
    phase.assertCurrent();
    const value = withNativeReadonlySnapshot(pinned.operation.projectPath, (tx) => {
      const task = record(tx, 'tasks', phase.original.taskId),
        raw = isPlainObject(task.memos) ? task.memos[NATIVE_RESEARCH_MANIFEST_MEMO] : undefined;
      if (
        !isPlainObject(raw) ||
        raw.version !== 1 ||
        !same(raw.locator, pinned) ||
        !isPlainObject(raw.context) ||
        !isPlainObject(raw.disposition) ||
        !Array.isArray(raw.deliveries) ||
        !raw.deliveries.length ||
        !Array.isArray(raw.reads) ||
        !Array.isArray(raw.prepared)
      )
        return refuse('retained-completeness-unavailable');
      const memo = raw as unknown as Memo;
      if (!same(memo.deliveries.at(-1)!.operation, pinned.phaseOperation))
        return refuse('phase-mismatch');
      if (memo.originalSha256 !== originalStamp(tx, original)) return refuse('original-changed');
      for (const read of memo.reads) {
        researchArchiveDependencySchema.parse(read.dependency);
        if (read.subDependencies !== undefined) {
          if (!Array.isArray(read.subDependencies))
            return refuse('retained-completeness-unavailable');
          for (const sub of read.subDependencies) researchArchiveDependencySchema.parse(sub);
        }
      }
      const records = memo.deliveries.map((delivery) => {
        const { attempt, ...stamp } = delivery;
        const current = qualifyDelivery(
          tx,
          pinned.operation,
          delivery.operation,
          delivery.invocationKey,
        );
        if (!same(current.delivery, stamp)) return refuse('delivery-changed');
        return {
          ...current,
          modelInput: {
            ...current.modelInput,
            ...(attempt ? { attempt: phaseAttemptSchema.parse(attempt) } : {}),
          },
        };
      });
      qualifyQuerySet(tx, memo.deliveries, memo.reads, memo.context);
      qualifyPreparedReads(memo.prepared, memo.reads);
      const last = records.at(-1)!;
      if (memo.disposition.coverage === 'research-only' && memo.research === undefined)
        researchBriefSchema.parse(JSON.parse(extractJson(last.text)));
      else if (
        memo.disposition.coverage === 'verified' &&
        memo.prepared.length &&
        memo.research &&
        !same(memo.research, memo.locator)
      ) {
        const actual = verificationVerdictSchema.parse(JSON.parse(extractJson(last.text)));
        if (
          !same(actual, memo.disposition.verdict) ||
          (memo.disposition.outcome === 'pass' && (!actual.pass || actual.escalate))
        )
          return refuse('disposition-mismatch');
        if (
          !consumesInput(last.contexts, memo.prepared.at(-1)!.inputEntryId) ||
          memo.prepared.some(
            (value) =>
              !records.some(
                (record) =>
                  record.delivery.inputEntryId === value.inputEntryId &&
                  consumesInput(record.contexts, value.inputEntryId),
              ),
          )
        )
          return refuse('prepared-input-unmatched');
      } else return refuse('coverage-unavailable');
      return { memo: structuredClone(memo), records };
    });
    guards.assertContextCurrent(value.memo.context);
    original.assertCurrent();
    phase.assertCurrent();
    return value;
  };
  const captured = read();
  // A verifier may reference precisely one genuine research-only memo. Check
  // coverage before recursion so malformed native references cannot form a loop.
  let inherited: NativeResearchManifestProjection | undefined;
  if (captured.memo.research) {
    const prior = captured.memo.research,
      priorPhase = capture(prior.phaseOperation);
    withNativeReadonlySnapshot(prior.operation.projectPath, (tx) => {
      const task = record(tx, 'tasks', priorPhase.original.taskId),
        memo = isPlainObject(task.memos) ? task.memos[NATIVE_RESEARCH_MANIFEST_MEMO] : undefined;
      if (
        !isPlainObject(memo) ||
        !isPlainObject(memo.disposition) ||
        memo.disposition.coverage !== 'research-only' ||
        memo.research !== undefined
      )
        return refuse('research-reference-unavailable');
    });
    inherited = readNativeResearchManifest(prior, guards);
  }
  const last = captured.records.at(-1)!;
  const researchBrief = inherited
    ? projectionBriefs.get(inherited)!
    : researchBriefSchema.parse(JSON.parse(extractJson(last.text)));
  if (captured.memo.disposition.coverage === 'verified') {
    const input = captured.memo.prepared.at(-1)!.input as unknown as WriterVerifyInput;
    const actual = mapVerdictToOutcome(
      researchBrief,
      captured.memo.disposition.verdict,
      input.approvedDeviations,
    );
    if (actual.kind !== captured.memo.disposition.outcome) return refuse('disposition-mismatch');
  }
  const dependencies = [
    ...(inherited?.dependencies ?? []),
    ...captured.memo.reads.flatMap((read) => {
      if (read.subDependencies?.length) {
        return read.subDependencies.filter((sub) => ARCHIVE_QUERY_TOOLS.has(sub.toolId));
      }
      return ARCHIVE_QUERY_TOOLS.has(read.dependency.toolId) ? [read.dependency] : [];
    }),
  ];
  const unique = new Map(
    dependencies.map((dependency) => [
      canonicalJsonHash(json([dependency.toolId, dependency.params])),
      dependency,
    ]),
  );
  const modelInputs = new Map<string, NativeResearchModelInput>();
  for (const input of inherited?.modelInputs ?? [])
    modelInputs.set(canonicalJsonHash(json([input.phaseOperation, input.invocationKey])), input);
  for (const current of captured.records) {
    const key = canonicalJsonHash(
      json([current.modelInput.phaseOperation, current.modelInput.invocationKey]),
    );
    if (!modelInputs.has(key))
      modelInputs.set(key, {
        ...current.modelInput,
        purpose:
          current.modelInput.attempt?.purpose ??
          (captured.memo.disposition.coverage === 'research-only' ? 'research' : 'verification'),
      });
  }
  const projection = Object.freeze({
    locator: pinned,
    context: captured.memo.context,
    disposition: captured.memo.disposition,
    brief: structuredClone(researchBrief),
    dependencies: structuredClone([...unique.values()]),
    prepared: captured.memo.prepared,
    modelInputs: structuredClone([...modelInputs.values()]),
    assertCurrent() {
      inherited?.assertCurrent();
      if (!same(read(), captured)) return refuse('retained-records-changed');
    },
  });
  projectionMemos.set(projection, captured.memo);
  projectionBriefs.set(projection, researchBrief);
  return projection;
}
