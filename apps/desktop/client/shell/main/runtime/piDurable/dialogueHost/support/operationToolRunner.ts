import { resolveProjectWorkIdentity } from '../../../../fs/sourceObserver';
import {
  NATIVE_CHAPTER_SOURCE_READ_TOOL_IDS,
  NATIVE_CHAPTER_SOURCE_TOOL_IDS,
} from '../../../nativeChapterSourceReceipt';
import { readAtlasStepInTx } from '../../atlasHostProxy';
import {
  assertNativeChapterLedgerScope,
  readNativeChapterAcceptedInputInTx,
} from '../../nativeChapterAcceptedInput';
import { assertNativeManualChapterCurrentInTx } from '../../nativeManualChapterAction';
import {
  isChapterReadToolId,
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  captureNativeToolManifest as captureToolManifest,
  executeNativeOperationTool,
  isNativeMentionInvocation,
  nativeSourceHash,
  nativeToolSessionId,
  type NativeToolProducer,
} from '../../nativeOperationTool';
import type { NativeLiveToolProducer } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { readTurnControls } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import {
  isPlainObject,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { findCurrentChapterRowInTx } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterCheckpointRecovery';
import {
  isVerifiedFinalReviewAcceptCandidateSnapshot,
  withClaimedFinalReviewResumeProof,
  type ClaimedFinalReviewResumeProof,
} from '../../../../ipc/chapterResumeFinalAcceptHelper';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { DiscussionClaimOrigin } from '@closure/pi-runtime-host/runtime/piDurable/workbenchDiscussionPlans';
import { assertWorkbenchInheritedEffect } from '../../workbenchInheritance';
import {
  type NativeTurnControls,
  originalThinkingControl,
  type ProjectHostState,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import { isNativePermissionMode, permitsNativeMode, sessionRefusal } from '../types/ownerGuards';
import { currentChainNodeScope } from '@closure/desktop-agent';
import {
  type Json,
  type PiNativeLiveToolOccurrence,
  type PiNativeOccurrenceContext,
  type PiNativeOperationRef,
} from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { createConfiguredOriginReader } from './configuredOriginReader';
import type { createOperationToolAutoProfile } from './operationToolAutoProfile';
import type { createManualChapterWorldGuard } from './manualChapterWorldGuard';

export function createOperationToolRunner(
  kernel: HostKernel,
  deps: {
    readConfiguredOriginInTx: ReturnType<
      typeof createConfiguredOriginReader
    >['readConfiguredOriginInTx'];
    runAuthorProfileAutoOperationTool: ReturnType<
      typeof createOperationToolAutoProfile
    >['runAuthorProfileAutoOperationTool'];
    assertManualChapterWorldToolInTx: ReturnType<typeof createManualChapterWorldGuard>;
  },
) {
  const {
    actor,
    chapterParentSourceGuards,
    exactOperationBindingInTx,
    late,
    projectPath,
    readNativeAuthorityChainInTx,
    readOneShotOriginInTx,
    readOperationSourceReceiptsInTx,
    sourceValidators,
    toolOriginalRequests,
    toolSelections,
  } = kernel;
  const {
    readConfiguredOriginInTx,
    runAuthorProfileAutoOperationTool,
    assertManualChapterWorldToolInTx,
  } = deps;
  const runOperationTool = async <T>(
    host: ProjectHostState,
    input: {
      operation: PiNativeOperationRef;
      role: string;
      invocationKey: string;
      toolId: string;
      params: unknown;
      validateSource?: () => void | Promise<void>;
      rootToolOccurrence?: PiNativeLiveToolOccurrence;
      conversationId?: string;
      requestId?: string;
      toolOccurrence?: PiNativeLiveToolOccurrence;
      discussionOrigin?: DiscussionClaimOrigin;
    },
    execute: (context: PiNativeOccurrenceContext) => Promise<T>,
  ): Promise<T> => {
    if (input.role === 'author-profile-auto') {
      return runAuthorProfileAutoOperationTool(host, input, execute);
    }
    if (
      !input.invocationKey ||
      ![
        ...NATIVE_CHAPTER_SOURCE_TOOL_IDS,
        ...NATIVE_CHAPTER_SOURCE_READ_TOOL_IDS,
        'record_episode_mentions',
        'atlas_edit',
        'atlas_operation',
      ].includes(input.toolId)
    )
      return sessionRefusal('native-operation-tool-purpose-unsupported');
    input = {
      ...input,
      operation: Object.freeze({ ...input.operation }),
      params: JSON.parse(JSON.stringify(input.params)),
    };
    const read = (tx: BetterSqliteTransactionContext): NativeToolProducer => {
      if (input.toolId === 'atlas_edit' || input.toolId === 'atlas_operation') {
        const { step } = readAtlasStepInTx(tx, input.operation, actor);
        if (
          step.role !== input.role ||
          (step.role === 'atlas-design' ? 'atlas_edit' : 'atlas_operation') !== input.toolId ||
          !input.toolOccurrence ||
          !input.rootToolOccurrence ||
          nativeSourceHash(input.toolOccurrence) !== nativeSourceHash(input.rootToolOccurrence)
        )
          return sessionRefusal('native-atlas-purpose-required');
      }
      if (input.discussionOrigin && !isChapterReadToolId(input.toolId))
        return sessionRefusal('workbench-discussion-readonly-source-required');
      const original = input.discussionOrigin
        ? late.discussionPlans.qualify(tx, input.discussionOrigin)
        : readConfiguredOriginInTx(
            host,
            tx,
            {
              kind: 'operation',
              operation: input.operation,
              role: input.role,
              toolOccurrence: input.rootToolOccurrence,
            },
            true,
          );
      const spec = captureToolManifest(original.selection.toolCandidates ?? []).find(
        (candidate) => candidate.id === input.toolId,
      );
      if (spec === undefined) return sessionRefusal('native-operation-tool-manifest-unavailable');
      if (
        original.selection.permissionMode === undefined ||
        !isNativePermissionMode(original.selection.permissionMode)
      )
        return sessionRefusal('native-operation-tool-permission-denied');
      const authorityChain = readNativeAuthorityChainInTx(host, tx, original.conversationId);
      const localRootOp = original.revisions[OPERATION_REVISION]
        ? parseNativeOperationSnapshot(original.revisions[OPERATION_REVISION])
        : undefined;
      let permissionChain = authorityChain;
      if (localRootOp?.rootKind === 'child' && localRootOp.rootSource === 'chapter-chain') {
        if (authorityChain.length > 1) {
          permissionChain = authorityChain.slice(1);
        } else if (localRootOp.parentOperation?.operation) {
          const parentMaps = tx.allSync<{ conversation_id: string }>(
            "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
            projectPath,
            localRootOp.parentOperation.operation.sessionId,
          );
          if (parentMaps.length === 1)
            permissionChain = readNativeAuthorityChainInTx(host, tx, parentMaps[0].conversation_id);
        }
      }
      for (const authority of permissionChain)
        if (!permitsNativeMode(authority.permissions, original.selection.permissionMode))
          return sessionRefusal('native-operation-tool-ancestor-permission-denied');
      let live: NativeLiveToolProducer | undefined;
      const conversationId = input.conversationId ?? original.conversationId;
      const requestId = input.requestId ?? input.operation.originalRequestId;
      if (input.toolOccurrence !== undefined) {
        const own = tx.getSync<{ binding_json: string }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          conversationId,
          requestId,
        );
        const binding = JSON.parse(own?.binding_json ?? '') as {
          authority: { revisions: Record<string, string> };
        };
        const controls = readTurnControls<NativeTurnControls>(
          binding.authority.revisions[TURN_CONTROLS_REVISION],
          { projectPath },
        )!;
        const selected =
          host.toolVisibility.get(conversationId)?.selection ?? toolSelections.get(conversationId);
        const specJson = JSON.stringify(spec);
        if (
          toolOriginalRequests.get(conversationId) !== requestId ||
          !selected?.some((c) => JSON.stringify(c) === specJson)
        )
          return sessionRefusal('native-operation-tool-current-selection-denied');
        const mappings = tx.allSync<{ business_id: string }>(
          "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('session','child','oneshot')",
          projectPath,
          conversationId,
        );
        if (mappings.length !== 1)
          return sessionRefusal('native-operation-tool-own-map-unsupported');
        const ownOrigin = readOneShotOriginInTx(host, tx, {
          sessionId: mappings[0].business_id,
          originalRequestId: requestId,
          modelRef: controls.modelRef,
          thinkingLevel: originalThinkingControl(controls),
          fallbacks: controls.fallbacks,
          generation: controls.generation ?? undefined,
          maxOutputTokens: controls.outputCapTokens,
          toolOccurrence: input.toolOccurrence,
          configuredRoleWitness: true,
        });
        if (
          !sameRunBudgetBindingBlock(ownOrigin.block, original.block) ||
          !controls.toolManifest?.some((c) => JSON.stringify(c) === specJson)
        )
          return sessionRefusal('native-operation-tool-own-assignment-mismatch');
        live = ownOrigin.liveProducer;
        if (live === undefined)
          return sessionRefusal('native-operation-tool-live-producer-unavailable');
        if (live.paramsHash !== nativeSourceHash(input.params))
          return sessionRefusal('native-operation-tool-live-params-mismatch');
      }
      const root = exactOperationBindingInTx(
        host,
        tx,
        input.operation,
        false,
        input.rootToolOccurrence,
      );
      if (input.toolId === 'record_episode_mentions') {
        const accepted = readNativeChapterAcceptedInputInTx(tx, {
          operation: input.operation,
          actor,
          readOriginal: () => root,
          readAcceptReceipts: (paramsHash) =>
            readOperationSourceReceiptsInTx(host, tx, input.operation, undefined, { paramsHash }),
        });
        const scope = currentChainNodeScope();
        const snap = accepted.checkpoint.snapshot as { artifacts?: Record<string, unknown> };
        if (
          input.role !== 'chain-mutation' ||
          input.toolOccurrence ||
          input.rootToolOccurrence ||
          conversationId !== root.conversationId ||
          requestId !== input.operation.originalRequestId ||
          !scope ||
          !isPlainObject(input.params) ||
          !isNativeMentionInvocation(accepted.executionKey, input.invocationKey, snap.artifacts)
        )
          return sessionRefusal('native-mention-original-node-required');
        assertNativeChapterLedgerScope(accepted, scope, input.toolId, input.params);
        const parent =
          accepted.original.kind === 'manual-chapter'
            ? accepted.original.author.operation
            : accepted.original.parent;
        const parents = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
          projectPath,
          parent.sessionId,
        );
        if (parents.length !== 1) return sessionRefusal('native-mention-workbench-parent-required');
        const identity = resolveProjectWorkIdentity(projectPath);
        if (!identity.ok) return sessionRefusal('native-mention-work-required');
        assertWorkbenchInheritedEffect(tx, host.runtime.authority, {
          projectPath,
          sessionId: parent.sessionId,
          conversationId: parents[0].conversation_id,
          workId: identity.identity.workId,
          actor,
          originalRequestId: parent.originalRequestId,
          effect: {
            taskId: parent.originalRequestId,
            toolId: input.toolId,
            targets: [{ domain: 'derived', id: accepted.episodeId }],
          },
        });
        const attempt = scope.nativeExecution?.attempt;
        if (
          attempt === undefined ||
          !isNativeMentionInvocation(
            accepted.executionKey,
            input.invocationKey,
            snap.artifacts,
            attempt,
          )
        )
          return sessionRefusal('native-mention-original-attempt-required');
      }
      if (root.snapshot.rootKind === 'manual-chapter' && input.toolId === 'write_world_events')
        assertManualChapterWorldToolInTx(host, tx, input, conversationId, requestId);
      return {
        version: 1,
        ...(input.discussionOrigin
          ? { discussionSource: JSON.parse(JSON.stringify(input.discussionOrigin)) as Json }
          : {}),
        operation: input.operation,
        role: input.role,
        conversationId,
        requestId,
        invocationKey: input.invocationKey,
        toolId: input.toolId,
        paramsHash: nativeSourceHash(input.params),
        params: input.params as Json,
        manifestRevision:
          spec.manifestRevision ?? nativeSourceHash(JSON.parse(JSON.stringify(spec))),
        lineage: root.lineage,
        ...(input.rootToolOccurrence === undefined
          ? {}
          : { rootToolOccurrence: input.rootToolOccurrence }),
        ...(input.toolOccurrence === undefined ? {} : { toolOccurrence: input.toolOccurrence }),
        ...(live === undefined
          ? {}
          : {
              generationTaskId: live.taskId,
              toolTaskId: live.toolTaskId,
              submissionId: live.submissionId,
            }),
      };
    };
    const producer = await host.runtime.adapter.transactionSyncQueued(read);
    const validateSource = input.validateSource ?? sourceValidators.get(producer.conversationId);
    if (validateSource === undefined) {
      const required = await host.runtime.adapter.transactionSyncQueued(
        (tx) =>
          exactOperationBindingInTx(host, tx, input.operation, false, input.rootToolOccurrence)
            .revisions['closure.operation-source-validation'] === 'required',
      );
      if (required) return sessionRefusal('native-operation-source-validator-unavailable');
    }
    let claimedFinalReviewProof: ClaimedFinalReviewResumeProof | undefined;
    let rollbackParentGuard: (() => void) | undefined;
    if (
      input.toolId === 'accept_chapter_candidate' ||
      (input.toolId === 'story_sync_apply' && input.role === 'chain-mutation') ||
      (input.toolId === 'write_world_events' &&
        producer.role === 'chain-mutation' &&
        producer.lineage.length === 1 &&
        producer.operation.sessionId.startsWith('manual-chapter-'))
    ) {
      if (!validateSource)
        return sessionRefusal('native-chapter-parent-source-validator-unavailable');
      const parent = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const bound = exactOperationBindingInTx(
          host,
          tx,
          input.operation,
          false,
          input.rootToolOccurrence,
        );
        const origin = bound.snapshot.parentOperation;
        if (bound.snapshot.rootKind === 'manual-chapter') {
          const manual = assertNativeManualChapterCurrentInTx(tx, input.operation, actor);
          return { conversationId: manual.conversationId, operation: input.operation };
        }
        if (!origin?.toolOccurrence || origin.toolOccurrence.toolName !== 'write_chapter')
          return sessionRefusal('native-chapter-parent-original-unavailable');
        const proof: ClaimedFinalReviewResumeProof | undefined = (() => {
          if (input.toolId !== 'accept_chapter_candidate' || input.role !== 'chain-mutation')
            return undefined;
          try {
            const row = findCurrentChapterRowInTx(tx, projectPath, origin.operation.sessionId);
            if (!row || row.status !== 'consumed' || row.claim_id === null) return undefined;
            const ver = tx.getSync<Record<string, string>>(
              'SELECT snapshot_hash,snapshot_json,operation_json,binding_hash,actor FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=?',
              row.project_path,
              origin.operation.sessionId,
              row.run_id,
              row.revision,
            );
            const binding = tx.getSync<{ binding_json: string }>(
              'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
              bound.conversationId,
              input.operation.originalRequestId,
            );
            if (!ver || !binding || ver.actor !== actor || ver.snapshot_hash !== row.snapshot_hash)
              return undefined;
            if (ver.binding_hash !== nativeSourceHash(JSON.parse(binding.binding_json)))
              return undefined;
            const saved: unknown = JSON.parse(ver.snapshot_json);
            const opHash = nativeSourceHash(input.operation);
            if (
              !isPlainObject(saved) ||
              saved.runId !== row.run_id ||
              nativeSourceHash(saved) !== row.snapshot_hash ||
              nativeSourceHash(JSON.parse(ver.operation_json)) !== opHash ||
              !isVerifiedFinalReviewAcceptCandidateSnapshot(saved)
            )
              return undefined;
            return {
              runId: row.run_id,
              revision: row.revision,
              snapshotHash: row.snapshot_hash,
              operationHash: opHash,
            };
          } catch {
            return undefined;
          }
        })();
        const live = readConfiguredOriginInTx(
          host,
          tx,
          {
            kind: 'operation',
            operation: origin.operation,
            role: origin.role,
            toolOccurrence: origin.toolOccurrence,
          },
          true,
          proof ? bound.snapshot : undefined,
        );
        if (
          !proof &&
          toolOriginalRequests.get(live.conversationId) !== origin.operation.originalRequestId
        )
          return sessionRefusal('native-chapter-parent-turn-inactive');
        return { conversationId: live.conversationId, operation: origin.operation, proof };
      });
      claimedFinalReviewProof = parent.proof;
      if (
        !claimedFinalReviewProof &&
        toolOriginalRequests.get(parent.conversationId) === parent.operation.originalRequestId
      ) {
        const current = chapterParentSourceGuards.get(parent.conversationId);
        if (current && current.requestId !== parent.operation.originalRequestId)
          return sessionRefusal('native-chapter-parent-source-owner-conflict');
        if (!current) {
          const entry = {
            requestId: parent.operation.originalRequestId,
            anchor: input.operation,
            family: parent.operation,
          };
          const prior = sourceValidators.get(parent.conversationId);
          const wrapped = async () => {
            await prior?.();
            await validateSource();
          };
          chapterParentSourceGuards.set(parent.conversationId, entry);
          sourceValidators.set(parent.conversationId, wrapped);
          rollbackParentGuard = () => {
            if (chapterParentSourceGuards.get(parent.conversationId) === entry)
              chapterParentSourceGuards.delete(parent.conversationId);
            if (sourceValidators.get(parent.conversationId) !== wrapped) return;
            if (prior !== undefined) sourceValidators.set(parent.conversationId, prior);
            else sourceValidators.delete(parent.conversationId);
          };
        }
      }
    }
    const runTool = async () => {
      try {
        return await executeNativeOperationTool({
          adapter: host.runtime.adapter,
          authority: host.runtime.authority,
          services: host.runtime.services,
          actor,
          projectPath,
          producer,
          params: input.params as Json,
          validateSource,
          execute,
          qualify: (tx) => {
            if (nativeSourceHash(read(tx)) !== nativeSourceHash(producer))
              return sessionRefusal('native-operation-tool-source-drift');
          },
        });
      } catch (error) {
        if (rollbackParentGuard) {
          const preEffect = await host.runtime.adapter
            .transactionSyncQueued((tx) => {
              const row = tx.getSync<{ status: string; evidence_json: string | null }>(
                'SELECT status,evidence_json FROM closure_pi_occurrences WHERE occurrence_key=?',
                `${nativeToolSessionId(producer)}:leaf`,
              );
              return !row || (row.status === 'failed-no-effect' && row.evidence_json === null);
            })
            .catch(() => false);
          if (preEffect) rollbackParentGuard();
        }
        throw error;
      }
    };
    return claimedFinalReviewProof
      ? withClaimedFinalReviewResumeProof(claimedFinalReviewProof, runTool)
      : runTool();
  };
  return runOperationTool;
}
