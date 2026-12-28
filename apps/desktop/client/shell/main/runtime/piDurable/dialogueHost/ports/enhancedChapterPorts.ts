import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { resolveEnhancedConfigForSessionTrack } from '../../../../ipc/dualTrackShellHelpers';
import { assertNativeChapterSourceReceiptsCurrent } from '../../../nativeChapterSourceReceipt';
import { createNativeContentRatingStore } from '@closure/pi-runtime-host/runtime/piDurable/nativeContentRatingStore';
import { issueNativeEnhancedAttempt } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedAttempts';
import {
  nativeEnhancedGeneratorAvailable,
  selectNativeDirectAssignments,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCapture';
import { OPERATION_ORIGIN_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  isPlainObject,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  chapterGoalLocator,
  prepareNativeEnhancedChapter,
  readNativeEnhancedChapterMaterial,
  readNativeEnhancedChapterPublication,
} from '../../nativeEnhancedChapter';
import { evaluateNativePreflightSources } from '../../nativeEnhancedClassification';
import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { nativeSourceHash, withCurrentNativeToolSourceGuard } from '../../nativeOperationTool';
import type { Json, PiNativeOperationRef } from '@closure/shared-contracts';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { ProjectHostState } from '../types/internalHostState';
import type { ConfiguredOrigin } from '../types/ownerGuards';
import type { DialogueHostAllPorts } from '../types/publicContracts';

function checkpointChapterIdOf(snapshot: unknown): string | undefined {
  const artifacts = (snapshot as { artifacts?: Record<string, unknown> } | undefined)?.artifacts;
  const candidate = artifacts?.chapter_accept as { chapterId?: unknown } | undefined;
  if (typeof candidate?.chapterId === 'string' && candidate.chapterId) return candidate.chapterId;
  const target = artifacts?.native_enhanced_chapter_target as { chapterId?: unknown } | undefined;
  if (typeof target?.chapterId === 'string' && target.chapterId) return target.chapterId;
  return undefined;
}

export function createEnhancedChapterPorts(
  deps: DomainPortsDeps,
): Pick<
  DialogueHostAllPorts,
  | 'prepareNativeEnhancedChapter'
  | 'readNativeEnhancedChapterMaterial'
  | 'qualifyNativeEnhancedChapterCandidate'
  | 'readNativeEnhancedChapterPublication'
> {
  const {
    actor,
    assertProject,
    ensureHost,
    exactOperationBindingInTx,
    projectPath,
    readOperationSourceReceiptsInTx,
  } = deps.kernel;
  const { chapterCheckpoints, collectNativeProjectPreflightContext, readReadonlyFallbackInTx } =
    deps.enhanced;

  const resolveOwnedChapterCheckpointOperationInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    inputOperation: PiNativeOperationRef,
    root: ReturnType<typeof exactOperationBindingInTx>,
    checkpointOperation: PiNativeOperationRef,
    locatorSessionId: string,
  ): PiNativeOperationRef | undefined => {
    if (nativeSourceHash(checkpointOperation) === nativeSourceHash(inputOperation)) {
      return checkpointOperation;
    }
    try {
      const cpRoot = exactOperationBindingInTx(host, tx, checkpointOperation, 'history');
      if (
        cpRoot.snapshot.rootSource !== 'chapter-chain' ||
        !sameRunBudgetBindingBlock(cpRoot.block, root.block)
      ) {
        return undefined;
      }
      // Parent session -> its cryptographically bound chapter-chain localRoot child (e.g. director).
      const parentOp = cpRoot.snapshot.parentOperation?.operation;
      if (
        parentOp &&
        parentOp.sessionId === locatorSessionId &&
        nativeSourceHash(parentOp) === nativeSourceHash(inputOperation) &&
        Boolean(cpRoot.snapshot.enhancedGeneration)
      ) {
        return checkpointOperation;
      }
      // Qualified readonly-fallback successor -> previous checkpoint operation of the same run.
      const origin = JSON.parse(
        root.revisions[OPERATION_ORIGIN_REVISION] ?? 'null',
      ) as ConfiguredOrigin;
      if (
        root.snapshot.rootSource === 'chapter-chain' &&
        isPlainObject(origin) &&
        origin.kind === 'operation' &&
        origin.readonlyFallback !== undefined
      ) {
        const captured = readReadonlyFallbackInTx(
          host,
          tx,
          origin.readonlyFallback.failed,
          origin.readonlyFallback.target,
          root.snapshot,
          true,
          checkpointOperation,
        );
        if (
          nativeSourceHash(captured.facts) === nativeSourceHash(origin.readonlyFallback.facts) &&
          Boolean(cpRoot.snapshot.enhancedGeneration)
        ) {
          return checkpointOperation;
        }
      }
    } catch {
      return undefined;
    }
    return undefined;
  };
  return {
    async prepareNativeEnhancedChapter(input) {
      assertProject(input.operation.projectPath);
      const host = await ensureHost();
      if (input.preChainDirectCheck) {
        // P0 B-01: preChainDirectCheck runs during the live parent turn (before submission
        // reaches 'done'), so use 'history' binding + explicit authority adjudication.
        const capture = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const root = exactOperationBindingInTx(host, tx, input.operation, 'history');
          const authority = host.runtime.authority.adjudicateInTx(
            tx,
            'conversation',
            root.conversationId,
            { actor, expectedProjectPath: projectPath },
          );
          if (!authority.ok) throw new Error(`native-enhanced-${authority.code}`);
          return root.snapshot.enhancedGeneration;
        });
        if (!capture) return undefined;
        const targetChapterForTrack = input.chapterId || input.preChainDirectCheck.episodeId;
        const preflightContext = await collectNativeProjectPreflightContext({
          ...(targetChapterForTrack ? { targetChapterId: targetChapterForTrack } : {}),
          ...(input.preChainDirectCheck.promptText
            ? { promptText: input.preChainDirectCheck.promptText }
            : {}),
        });
        const { config: effectiveConfig } = resolveEnhancedConfigForSessionTrack(
          projectPath,
          capture.config,
          {
            sessionId: input.operation.sessionId,
            ...(targetChapterForTrack ? { targetChapterId: targetChapterForTrack } : {}),
            writingRulesR18: preflightContext.writingRulesR18 === true,
          },
        );
        if (!effectiveConfig.r18TagDirectTrigger) return undefined;
        const directAssignments = selectNativeDirectAssignments(effectiveConfig);
        const currentConfig = readModelConfigFromDisk();
        const availableDirect = directAssignments.find((assignment) =>
          nativeEnhancedGeneratorAvailable(capture, assignment, currentConfig),
        );
        if (!availableDirect) return undefined;
        const store = createNativeContentRatingStore((fn) =>
          host.runtime.adapter.transactionSyncQueued(fn),
        );
        const r18CheckConfig = {
          ...effectiveConfig,
          manualEnabled: false,
          sexAuto: { ...effectiveConfig.sexAuto, enabled: false },
          violenceAuto: { ...effectiveConfig.violenceAuto, enabled: false },
        };
        const preflight = await evaluateNativePreflightSources({
          config: r18CheckConfig,
          ...preflightContext,
          materials: [],
          store,
        });
        const promptTagsMatched =
          typeof input.preChainDirectCheck.promptText === 'string' &&
          /(?:^|[\s#\[,"'])(?:r18|r-18|18\+|18禁)(?:$|[\s\]"',:;])/i.test(
            input.preChainDirectCheck.promptText,
          );
        if (!preflight.shortCircuitEffective && !promptTagsMatched) return undefined;
        const directIndex = directAssignments.indexOf(availableDirect);
        const directAttempt = issueNativeEnhancedAttempt({
          version: 1,
          ref: { operation: input.operation, goalKey: input.goalKey },
          role: 'writer-draft',
          phase: 'direct',
          ...(directIndex >= 0 ? { directIndex } : { directIndex: 0 }),
        });
        return {
          ref: { operation: { ...input.operation }, goalKey: input.goalKey },
          materials: [],
          directTrigger: true,
          directModelRef: { keyId: availableDirect.keyId, modelId: availableDirect.modelId },
          directAttempt,
        };
      }
      const locator = chapterGoalLocator(input.goalKey);
      if (locator.runId !== input.runId) throw new Error('native-enhanced-chapter-run-mismatch');
      const canonicalOperation = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const root = exactOperationBindingInTx(host, tx, input.operation);
        if (!root.snapshot.enhancedGeneration) return undefined;
        const checkpoint = chapterCheckpoints.read(tx, {
          projectPath,
          parentSessionId: locator.sessionId,
          expectedRunId: input.runId,
          forCancellation: true,
        });
        const ownedOperation = checkpoint
          ? resolveOwnedChapterCheckpointOperationInTx(
              host,
              tx,
              input.operation,
              root,
              checkpoint.operation,
              locator.sessionId,
            )
          : undefined;
        const checkpointChapterId = checkpointChapterIdOf(checkpoint?.snapshot);
        if (!checkpoint || !ownedOperation || checkpointChapterId !== input.chapterId)
          throw new Error('native-enhanced-chapter-original-mismatch');
        return ownedOperation;
      });
      return canonicalOperation
        ? prepareNativeEnhancedChapter({ ...input, operation: canonicalOperation })
        : undefined;
    },
    async readNativeEnhancedChapterMaterial(input) {
      assertProject(input.ref.operation.projectPath);
      const host = await ensureHost();
      const descriptor = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const root = exactOperationBindingInTx(host, tx, input.ref.operation);
        if (!root.snapshot.enhancedGeneration)
          throw new Error('native-enhanced-operation-not-armed');
        const saved = readNativeEnhancedGoalState(tx, input.ref);
        if (saved) {
          if (
            !saved.state.input?.materials.some(
              (material) => nativeSourceHash(material.source) === nativeSourceHash(input.source),
            )
          )
            throw new Error('native-enhanced-chapter-source-outside-goal');
          return undefined;
        }
        const locator = chapterGoalLocator(input.ref.goalKey);
        const checkpoint = chapterCheckpoints.read(tx, {
          projectPath,
          parentSessionId: locator.sessionId,
          expectedRunId: locator.runId,
          forCancellation: true,
        });
        const ownedOperation = checkpoint
          ? resolveOwnedChapterCheckpointOperationInTx(
              host,
              tx,
              input.ref.operation,
              root,
              checkpoint.operation,
              locator.sessionId,
            )
          : undefined;
        const checkpointChapterId = checkpointChapterIdOf(checkpoint?.snapshot);
        if (!checkpoint || !ownedOperation || !checkpointChapterId)
          throw new Error('native-enhanced-chapter-original-mismatch');
        return {
          operation: ownedOperation,
          goalKey: input.ref.goalKey,
          family: 'write' as const,
          chapterId: checkpointChapterId,
          runId: locator.runId,
        };
      });
      if (descriptor) {
        const prepared = await prepareNativeEnhancedChapter(descriptor);
        if (
          !prepared.materials.some(
            (material) => nativeSourceHash(material.source) === nativeSourceHash(input.source),
          )
        )
          throw new Error('native-enhanced-chapter-source-outside-original');
      }
      return readNativeEnhancedChapterMaterial(input);
    },
    async qualifyNativeEnhancedChapterCandidate(input) {
      assertProject(input.ref.operation.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) =>
        withCurrentNativeToolSourceGuard(() => {
          const saved = readNativeEnhancedGoalState(tx, input.ref);
          const previous = saved?.state.publicationHistory?.at(-1);
          const root = exactOperationBindingInTx(
            host,
            tx,
            input.ref.operation,
            previous ? 'history' : false,
          );
          const authority = host.runtime.authority.adjudicateInTx(
            tx,
            'conversation',
            root.conversationId,
            { actor, expectedProjectPath: projectPath },
          );
          if (!authority.ok) throw new Error(`native-enhanced-${authority.code}`);
          if (previous)
            assertNativeChapterSourceReceiptsCurrent(
              projectPath,
              root.revisions,
              readOperationSourceReceiptsInTx(host, tx, input.ref.operation),
            );
          if (
            !saved ||
            !['write', 'revise'].includes(saved.state.family) ||
            saved.state.completed ||
            saved.state.stage === 'cancelled' ||
            saved.state.publication.status !== 'dispatching' ||
            saved.state.candidate?.hash !== input.candidateSha256
          )
            throw new Error('native-enhanced-chapter-candidate-not-dispatching');
          return {
            data: structuredClone(saved.state.candidate.data) as Readonly<Record<string, Json>>,
            ...(previous
              ? {
                  previousPublication: {
                    candidateSha256: previous.candidate.hash,
                    receipt: structuredClone(previous.receipt),
                  },
                }
              : {}),
          };
        }),
      );
    },
    async readNativeEnhancedChapterPublication(input) {
      assertProject(input.ref.operation.projectPath);
      const host = await ensureHost();
      const confirmedReceipt = await host.runtime.adapter.transactionSyncQueued((tx) =>
        withCurrentNativeToolSourceGuard(() => {
          exactOperationBindingInTx(host, tx, input.ref.operation, 'history');
          const saved = readNativeEnhancedGoalState(tx, input.ref);
          if (
            !saved ||
            !['write', 'revise'].includes(saved.state.family) ||
            (saved.state.candidate?.hash !== input.candidateSha256 &&
              !saved.state.publicationHistory?.some(
                (publication) => publication.candidate.hash === input.candidateSha256,
              ))
          )
            throw new Error('native-enhanced-chapter-candidate-unavailable');
          for (const receipt of readOperationSourceReceiptsInTx(host, tx, input.ref.operation)) {
            if (
              receipt.kind !== 'native-chapter-source-mutation' ||
              receipt.toolId !== 'accept_chapter_candidate'
            )
              continue;
            const row = tx.getSync<{ result_json: string }>(
              "SELECT result_json FROM closure_pi_occurrences WHERE occurrence_key=? AND status='confirmed'",
              receipt.occurrenceKey,
            );
            if (!row) continue;
            const result = JSON.parse(row.result_json) as {
              metadata?: { nativeEnhancedChapter?: { ref: unknown; candidateSha256?: string } };
            };
            const binding = result.metadata?.nativeEnhancedChapter;
            if (
              binding?.candidateSha256 === input.candidateSha256 &&
              nativeSourceHash(binding.ref) === nativeSourceHash(input.ref)
            )
              return result as Json;
          }
          return undefined;
        }),
      );
      return readNativeEnhancedChapterPublication(input, { confirmedReceipt });
    },
  };
}
