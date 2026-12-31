import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { assertQualifiedSourceReadsCurrent } from '../../../../fs/sourceObserver';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { assertNativeChapterSourceReceiptsCurrent } from '../../../nativeChapterSourceReceipt';
import {
  captureNativeToolManifest as captureToolManifest,
  nativeSourceHash,
} from '../../nativeOperationTool';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import {
  NativeResearchManifestCapture,
  readNativeResearchManifest as reopenNativeResearchManifest,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeResearchManifest';
import { preparePiTextOperands } from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';
import { readWorkbenchRecallIdentityFactsInTx } from '../../workbenchRecallRead';
import { exactToolSubset } from '../types/ownerGuards';
import type { RecallReadSetItem, SynchronousRecallConsumer } from '../types/publicContracts';
import {
  type Json,
  narrowReadContext,
  type NativeReadContext,
  nativeReadContextSchema,
  type PiNativeOperationRef,
  type PiNativeResearchManifestCapture,
  type PiNativeResearchManifestCaptureInput,
  type PiNativeResearchManifestLocator,
  type PiNativeToolCall,
  type PiNativeToolExecutionResult,
  workbenchRecallBasisSchema,
} from '@closure/shared-contracts';
import { resolve } from 'node:path';
import { isAsyncFunction } from 'node:util/types';
import type { NativeChapterAuthorContinuation } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterAuthorContinuation';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { createHostReadContextQuestions } from './readContextQuestions';

export function createResearchManifestAndRecall(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
  deps: {
    readContextQuestions: ReturnType<typeof createHostReadContextQuestions>;
  },
) {
  const {
    actor,
    assertProject,
    ensureHost,
    exactOperationBindingInTx,
    late,
    mutable,
    now,
    options,
    projectPath,
    readOperationSourceReceiptsInTx,
    researchWriterScope,
  } = kernel;
  const {
    captureOriginalRequestBookend,
    chapterAuthorActive,
    chapterOperationKey,
    configuredRoleCap,
    readConfiguredOriginInTx,
  } = enhanced;
  const { readContextQuestions } = deps;
  const assertResearchContextCurrent = (context: NativeReadContext) => {
    assertProject(context.projectPath);
    const current = withNativeReadonlySnapshot(projectPath, (tx) =>
      readContextQuestions.resolveInTx(tx, {
        operation: {
          projectPath,
          sessionId: context.sessionId,
          originalRequestId: context.originalRequestId,
        },
        episodeId: context.target.episodeId,
        expectedContextSha256: context.contextSha256,
      }),
    );
    if (current.status !== 'qualified')
      throw new Error(`native-research-context-${current.reason}`);
  };
  const researchReadGuards = {
    captureOriginal: captureOriginalRequestBookend,
    assertContextCurrent: assertResearchContextCurrent,
  };
  async function captureResearchManifest(
    input: PiNativeResearchManifestCaptureInput,
  ): Promise<PiNativeResearchManifestCapture> {
    assertProject(input.operation.projectPath);
    const writer = researchWriterScope.getStore(),
      host = mutable.state;
    if (!writer?.active || !host || host.closed)
      throw new Error('native-research-writer-unavailable');
    writer.original.assertCurrent();
    await host.runtime.adapter.transactionSyncQueued((tx) => {
      const actual = exactOperationBindingInTx(host, tx, input.operation, 'history');
      const writerOpHash = nativeSourceHash(writer.operation);
      const directMatch = actual.lineage.some(
        (operation) => nativeSourceHash(operation) === writerOpHash,
      );
      if (directMatch) return;
      const writerOccHash = nativeSourceHash(writer.occurrence);
      let continuationVerified = false;
      const checkedProofs = new Set<NativeChapterAuthorContinuation>();
      for (const operation of actual.lineage) {
        const proof = chapterAuthorActive.get(chapterOperationKey(operation));
        if (!proof || checkedProofs.has(proof)) continue;
        checkedProofs.add(proof);
        if (nativeSourceHash(proof.operation) !== nativeSourceHash(operation)) continue;
        const parentOp = actual.lineage.find(
          (candidate) => nativeSourceHash(candidate) === nativeSourceHash(proof.parent),
        );
        if (!parentOp) continue;
        const proofAuthorOp: PiNativeOperationRef = {
          ...proof.parent,
          originalRequestId: proof.author.originalRequestId,
        };
        if (
          nativeSourceHash(proofAuthorOp) !== writerOpHash ||
          nativeSourceHash(proof.author.toolOccurrence) !== writerOccHash
        ) {
          continue;
        }
        try {
          const witness = late.inChapterAuthorScope(proof, () =>
            late.chapterAuthorWitnessInTx(host, tx, parentOp.sessionId, parentOp.originalRequestId),
          );
          if (witness !== undefined) {
            continuationVerified = true;
            break;
          }
        } catch {
          // Fail-closed: any witness verification error falls through to original-mismatch.
        }
      }
      if (!continuationVerified) throw new Error('native-research-writer-original-mismatch');
    });
    const read = {
      operation: writer.operation,
      toolOccurrence: writer.occurrence,
      ...(writer.episodeId ? { episodeId: writer.episodeId } : {}),
      expectedContextSha256: input.expectedContextSha256,
    };
    const selected = await readContextQuestions.resolve(read);
    if (selected.status !== 'qualified')
      throw new Error(`native-research-context-${selected.reason}`);
    const sameOriginal = nativeSourceHash(input.operation) === nativeSourceHash(writer.operation);
    const original = captureOriginalRequestBookend({
      ...input.operation,
      ...(sameOriginal ? { toolOccurrence: writer.occurrence } : {}),
    });
    const assertCurrent = () => {
      if (!writer.active || mutable.state !== host || host.closed)
        throw new Error('native-research-writer-unavailable');
      writer.original.assertCurrent();
      const current = withNativeReadonlySnapshot(projectPath, (tx) =>
        readContextQuestions.resolveInTx(tx, read),
      );
      if (current.status !== 'qualified')
        throw new Error(`native-research-context-${current.reason}`);
    };
    const capture = new NativeResearchManifestCapture(original, selected.context, assertCurrent);
    const preparedModels = new WeakMap<
      import('@closure/shared-contracts').PiNativeResearchPreparedOperands,
      import('@closure/shared-contracts').PiNativePhysicalModelOperands
    >();
    const handle: PiNativeResearchManifestCapture = {
      run: <T>(execute: () => Promise<T>) => capture.run(execute),
      reset: () => capture.reset(),
      async prepareModelOperands(suppliedTools) {
        const tools = captureToolManifest(suppliedTools);
        const read = () => {
          assertCurrent();
          const selection = withNativeReadonlySnapshot(
            projectPath,
            (tx) =>
              readConfiguredOriginInTx(host, tx, {
                kind: 'operation',
                operation: input.operation,
                role: 'writer-selfcheck',
              }).selection,
          );
          exactToolSubset(captureToolManifest(selection.toolCandidates ?? []), tools);
          const resolved = (options.resolveExternalModel ?? resolveModel)(selection.modelRef);
          const cap = configuredRoleCap(host, selection);
          const generation = selection.generation;
          const request: import('@closure/shared-contracts').TextGenerationRequest = {
            model: resolved.modelId,
            messages: [],
            ...(generation.temperature === undefined
              ? {}
              : { temperature: generation.temperature }),
            ...(cap === undefined ? {} : { maxTokens: cap }),
            ...(generation.thinking === undefined
              ? selection.thinkingLevel === 'off'
                ? {}
                : { thinking: { level: selection.thinkingLevel } }
              : { thinking: generation.thinking }),
            ...(generation.cacheControl === undefined
              ? {}
              : { cacheControl: generation.cacheControl }),
          };
          const operands = preparePiTextOperands(
            resolved,
            request,
            {
              messages: [],
              tools: tools.map((tool) => ({
                name: tool.id,
                description: tool.description,
                parameters: tool.parametersJson as never,
              })),
            },
            generation.responseMode ?? 'stream',
          );
          if (!operands) throw new Error('native-research-physical-operands-unsupported');
          return { operands, selection };
        };
        const pinned = read();
        const publicOperands = structuredClone(pinned.operands);
        const preparedModel = Object.freeze({
          operands: publicOperands,
          assertCurrent() {
            if (nativeSourceHash(publicOperands) !== nativeSourceHash(pinned.operands))
              throw new Error('native-research-current-model-projection-changed');
            if (nativeSourceHash(read()) !== nativeSourceHash(pinned))
              throw new Error('native-research-current-model-operands-changed');
          },
        });
        preparedModels.set(preparedModel, pinned.operands);
        return preparedModel;
      },
      query: <T extends PiNativeToolExecutionResult>(
        toolId: string,
        params: unknown,
        execute: () => Promise<T>,
        call?: Pick<PiNativeToolCall, 'sourceMessageId' | 'callIndex' | 'callId'>,
      ) => capture.query(toolId, params, execute, call),
      prepare: <T>(input: unknown, execute: () => Promise<T>) => capture.prepare(input, execute),
      bindPreparedPrefix: (ammo: object, prefix: readonly { content: string }[]) =>
        capture.bindPreparedPrefix(ammo, prefix),
      resumeResearch: (
        locator: PiNativeResearchManifestLocator,
        preparations?: readonly import('@closure/shared-contracts').PiNativeResearchPreparedOperands[],
      ) => {
        const prior = reopenNativeResearchManifest(locator, researchReadGuards);
        if (
          !narrowReadContext(prior.context, selected.context).ok ||
          !narrowReadContext(selected.context, prior.context).ok ||
          nativeSourceHash(prior.context.target) !== nativeSourceHash(selected.context.target)
        )
          throw new Error('native-research-context-incompatible');
        if (!preparations?.length || preparations.some((prepared) => !preparedModels.has(prepared)))
          throw new Error('native-research-current-model-preparation-required');
        for (const prepared of preparations) prepared.assertCurrent();
        const retained = prior.modelInputs.flatMap((input) => {
          if (!input.physicalOperands?.length)
            throw new Error('native-research-model-operands-incompatible');
          return input.physicalOperands;
        });
        const matches = (
          operands: import('@closure/shared-contracts').PiNativePhysicalModelOperands,
        ) =>
          preparations.some(
            (prepared) =>
              nativeSourceHash(operands) === nativeSourceHash(preparedModels.get(prepared)),
          );
        if (!retained.length || retained.some((operands) => !matches(operands)))
          throw new Error('native-research-model-operands-incompatible');
        capture.resumeResearch(locator, researchReadGuards);
      },
      sealResearch: (brief) =>
        host.runtime.adapter.transactionSyncQueued((tx) => capture.sealResearchInTx(tx, brief)),
      sealVerification: (outcome) =>
        host.runtime.adapter.transactionSyncQueued((tx) =>
          capture.sealVerificationInTx(tx, outcome),
        ),
    };
    return Object.freeze(handle);
  }
  /** Main-only whole-set recall admission (2026-10-24 collective host macro):
   * ONE queued native transaction re-derives every item's committed reply proof
   * (the same extractor the retained snapshot uses) and re-runs the exact
   * Questions resolve guards for the whole set — ancestor chain, scope narrowing,
   * context hash pinning — then runs the caller's consume synchronously inside
   * that transaction. The callback is trusted main synchronous code. Known async
   * functions are refused before invocation; returned thenables are also refused.
   * These guards cannot prove arbitrary callback purity. Physical source and owner
   * witnesses are rechecked for the whole set immediately before consume. */
  async function withCurrentRecallReadSet<T>(
    items: readonly RecallReadSetItem[],
    consume: SynchronousRecallConsumer<T>,
  ): Promise<T> {
    if (isAsyncFunction(consume)) throw new Error('recall-collective-consume-async-refused');
    if (!items.length) throw new Error('recall-collective-read-set-empty');
    if (items.length > 200) throw new Error('recall-collective-read-set-budget');
    const projectPathOf = items[0].identity.projectPath;
    if (items.some((item) => item.identity.projectPath !== projectPathOf))
      throw new Error('recall-collective-project-mismatch');
    assertProject(projectPathOf);
    const host = await ensureHost();
    return host.runtime.adapter.transactionSyncQueued((tx) => {
      for (const item of items) {
        const basis = workbenchRecallBasisSchema.parse({
          projectPath: item.identity.projectPath,
          sessionId: item.identity.sessionId,
          entryId: item.identity.entryId,
        });
        const derived = readWorkbenchRecallIdentityFactsInTx(tx, basis);
        if (
          derived.status !== 'ok' ||
          canonicalJsonHash(derived.identity as Json) !== canonicalJsonHash(item.identity as Json)
        )
          throw new Error('recall-collective-identity-drift');
        let resolved: ReturnType<typeof readContextQuestions.resolveInTx>;
        try {
          resolved = readContextQuestions.resolveInTx(tx, {
            operation: item.identity.operation,
            expectedContextSha256: item.context.contextSha256,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(
            `recall-collective-context-${message.includes('source-changed') ? 'source-changed' : message.includes('original-input-changed') ? 'original-input-changed' : message.includes('scope-widened') ? 'scope-widened' : 'producer-unavailable'}`,
            { cause: error },
          );
        }
        if (resolved.status !== 'qualified')
          throw new Error(`recall-collective-context-${resolved.reason}`);
        const current = nativeReadContextSchema.parse(resolved.context);
        if (current.projectPath !== item.identity.operation.projectPath)
          throw new Error('recall-collective-context-foreign');
        // Own-context items re-check the committed input binding; inherited ancestor
        // contexts keep their own chain proof (the resolve walk above) — a sibling or
        // foreign reply identity cannot appear here because the identity extractor
        // already re-derived this basis's own committed reply in the same transaction.
        const own =
          current.sessionId === item.identity.operation.sessionId &&
          current.originalRequestId === item.identity.operation.originalRequestId;
        if (own) {
          const binding = current.binding;
          if (
            !binding ||
            binding.inputEntryId !== derived.identity.inputEntryId ||
            binding.inputSha256 !== derived.identity.inputSha256
          )
            throw new Error('recall-collective-original-input-mismatch');
        }
        if (!narrowReadContext(current, item.context).ok)
          throw new Error('recall-collective-context-changed');
      }
      for (const item of items) {
        const original = exactOperationBindingInTx(host, tx, item.identity.operation, 'history');
        for (const operation of original.lineage) {
          const source = exactOperationBindingInTx(host, tx, operation, 'history');
          if (source.revisions.native_chapter_source_basis !== undefined) {
            const receipts = readOperationSourceReceiptsInTx(host, tx, operation, source.revisions);
            assertNativeChapterSourceReceiptsCurrent(projectPathOf, source.revisions, receipts);
          } else if (source.revisions['closure.operation-source-validation'] === 'required') {
            throw new Error('recall-collective-synchronous-source-validator-unavailable');
          }
        }
      }
      for (const item of items) assertQualifiedSourceReadsCurrent(item.sourceQualifications);
      const outcome = consume();
      if (
        outcome !== null &&
        (typeof outcome === 'object' || typeof outcome === 'function') &&
        typeof (outcome as { then?: unknown }).then === 'function'
      ) {
        // Refuse the thenable — object or callable — without awaiting it; attach a no-op continuation so
        // the caller's already-created (possibly rejected) promise cannot surface
        // as a process-level unhandled rejection after our typed refusal.
        void (
          outcome as unknown as { then(onFulfilled: () => void, onRejected: () => void): unknown }
        ).then(
          () => {},
          () => {},
        );
        throw new Error('recall-collective-consume-async-refused');
      }
      return outcome;
    });
  }
  /** Main-only collective-seam owner derivation (2026-10-24): the ROOT ancestor
   * operation whose ordinary completed-root resolve validates this basis's source
   * basis. Own root bases are their own owner (lineage of one); child-consumer
   * bases reuse the exact binding lineage walk — the ordinary post-hoc resolve
   * cannot validate a completed child conversation directly. Read-only: no grant,
   * no second authority; the final whole-set transaction still re-derives the
   * consumer chain from the actual basis. */
  async function currentRecallReadSetOwner(
    rawBasis: import('@closure/shared-contracts').WorkbenchRecallBasis,
  ): Promise<PiNativeOperationRef> {
    const basis = workbenchRecallBasisSchema.parse(rawBasis);
    assertProject(basis.projectPath);
    const host = await ensureHost();
    return host.runtime.adapter.transactionSyncQueued((tx) => {
      const derived = readWorkbenchRecallIdentityFactsInTx(tx, basis);
      if (derived.status !== 'ok') throw new Error(`recall-collective-owner-${derived.reason}`);
      const original = exactOperationBindingInTx(
        host,
        tx,
        derived.identity.operation,
        'history',
        undefined,
      );
      const owner = original.lineage.at(-1);
      if (owner === undefined || owner.projectPath !== basis.projectPath)
        throw new Error('recall-collective-owner-unavailable');
      return owner;
    });
  }
  return {
    researchReadGuards,
    captureResearchManifest,
    withCurrentRecallReadSet,
    currentRecallReadSetOwner,
  };
}
