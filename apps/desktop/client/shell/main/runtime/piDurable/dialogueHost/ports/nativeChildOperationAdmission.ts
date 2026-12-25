import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { ATLAS_STEP_REVISION } from '../../atlasHostProxy';
import { consumeNativeEnhancedAttempt } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedAttempts';
import { readNativeEnhancedResearchReportIntake } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedResearchReport';
import {
  type NativeConfiguredRole,
  type NativeOperationSnapshot,
  OPERATION_CALL_KEY_REVISION,
  OPERATION_LINEAGE_REVISION,
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
  serializeNativeOperationSnapshotWithBlobs,
  VISION_ROLE_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeToolManifest as captureToolManifest } from '../../nativeOperationTool';
import { stagePendingPiBlobs } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import type { DiscussionExecutionBudget } from '@closure/pi-runtime-host/runtime/piDurable/workbenchDiscussionPlans';
import { TURN_CONTROLS_REVISION } from '../types/internalHostState';
import { canonicalizeToolSubset, permitsNativeMode, sessionRefusal } from '../types/ownerGuards';
import type {
  PiNativeChildInput,
  PiNativeOperationRef,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { ProjectHostState } from '../types/internalHostState';
import type { ConfiguredOrigin } from '../types/ownerGuards';

export interface NativeChildConfiguredBinding {
  origin: ConfiguredOrigin;
  block: PiRunBudgetBindingBlock;
  conversationId: string;
  revisions: Record<string, string>;
  selection: NativeConfiguredRole;
  executionBudget?: DiscussionExecutionBudget;
}

export interface NativeChildReplayRoot {
  snapshot: NativeOperationSnapshot;
  revisions: Record<string, string>;
  block: PiRunBudgetBindingBlock;
}

export async function admitNativeChildOperation(params: {
  deps: DomainPortsDeps;
  host: ProjectHostState;
  input: PiNativeChildInput;
  validateBoundedReadonlyLoop: (op?: {
    source: string;
    role: string;
  }) => { status: 'error'; error: string } | undefined;
}) {
  const { deps, host, validateBoundedReadonlyLoop } = params;
  let { input } = params;
  let configured: NativeChildConfiguredBinding | undefined;
  let cap: number | undefined;
  let local: NativeOperationSnapshot | undefined;
  let localRef: PiNativeOperationRef | undefined;
  let replayRoot: NativeChildReplayRoot | undefined;
  const { exactOperationBindingInTx, projectPath } = deps.kernel;
  const {
    captureChapterExecution,
    chapterExecutionRevision,
    configuredRoleCap,
    readConfiguredOriginInTx,
    researchReportInTx,
  } = deps.enhanced;
  const { captureAtlasStepInTx, resolveAtlasBusinessParentInTx } = deps.tools;
  const operation = input.operation;
  if (
    !operation ||
    !operation.source ||
    !operation.invocationKey ||
    !Number.isSafeInteger(operation.attempt) ||
    operation.attempt < 1
  )
    return { status: 'error' as const, error: 'native-child-operation-locator-invalid' };
  let origin: ConfiguredOrigin = {
    kind: 'operation',
    operation: operation.ref,
    role: operation.role,
    ...(operation.enhancedAttempt === undefined
      ? {}
      : {
          enhanced: consumeNativeEnhancedAttempt(
            operation.enhancedAttempt,
            operation.ref,
            operation.role,
          ),
        }),
    ...(operation.toolOccurrence === undefined ? {} : { toolOccurrence: operation.toolOccurrence }),
  };
  try {
    if (
      operation.localRoot === true &&
      operation.ref.sessionId === input.childSessionId &&
      operation.ref.originalRequestId === input.requestId
    ) {
      const original = await host.runtime.adapter.transactionSyncQueued((tx) =>
        exactOperationBindingInTx(host, tx, operation.ref),
      );
      if (
        original.snapshot.rootKind !== 'child' ||
        original.snapshot.rootRole !== operation.role ||
        original.snapshot.parentOperation === undefined
      )
        return { status: 'error' as const, error: 'native-child-local-replay-reference-conflict' };
      replayRoot = {
        snapshot: original.snapshot,
        revisions: original.revisions,
        block: original.rawBlock,
      };
      origin = { kind: 'operation', ...original.snapshot.parentOperation };
      const parent = original.snapshot.parentOperation.operation;
      const placed = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const mappings = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
          projectPath,
          parent.sessionId,
        );
        if (mappings.length !== 1)
          return sessionRefusal('native-child-local-parent-map-unsupported');
        return (
          tx.getSync<{ status: string }>(
            'SELECT status FROM submissions WHERE conversation_id=? AND request_id=?',
            Number(mappings[0].conversation_id),
            parent.originalRequestId,
          )?.status === 'placed'
        );
      });
      if (!placed)
        origin = {
          kind: 'operation',
          operation: parent,
          role: original.snapshot.parentOperation.role,
        };
    }
    const original = await host.runtime.adapter.transactionSyncQueued((tx) =>
      readConfiguredOriginInTx(host, tx, origin),
    );
    const candidates = captureToolManifest(original.selection.toolCandidates ?? []);
    if (JSON.stringify(input.toolCandidates ?? input.tools) !== JSON.stringify(candidates))
      return { status: 'error' as const, error: 'native-child-role-manifest-mismatch' };
    const canonicalOperationTools = canonicalizeToolSubset(candidates, input.tools);
    const rawOperationResolveTools = input.resolveTools;
    input = {
      ...input,
      tools: canonicalOperationTools,
      ...(rawOperationResolveTools === undefined
        ? {}
        : {
            resolveTools: async () =>
              canonicalizeToolSubset(candidates, await rawOperationResolveTools()),
          }),
    };
    const boundedGuardFailure = validateBoundedReadonlyLoop(operation);
    if (boundedGuardFailure) return boundedGuardFailure;
    // Workbench execution is a current host projection, not permission to
    // widen this role's immutable carrier cap captured before its question.
    if (
      operation.source === 'chapter-chain' &&
      operation.role === 'director' &&
      input.permissionMode === 'execution' &&
      original.selection.permissionMode === 'discussion'
    )
      input = { ...input, permissionMode: 'discussion' };
    // Workbench projects an execution face, while this child's native
    // carrier must retain its exact frozen admission cap. The Atlas gate
    // separately proves the current complete inherited business grant.
    if (
      operation.source === 'atlas-authoring' &&
      operation.localRoot === true &&
      (operation.role === 'atlas-authoring' || operation.role === 'atlas-design')
    ) {
      await host.runtime.adapter.transactionSyncQueued((tx) =>
        captureAtlasStepInTx(host, tx, operation, original, {
          sessionId: input.childSessionId,
          requestId: input.requestId,
        }),
      );
      if (original.selection.permissionMode !== undefined)
        input = { ...input, permissionMode: original.selection.permissionMode };
    }
    if (
      original.selection.permissionMode === undefined ||
      !permitsNativeMode([original.selection.permissionMode], input.permissionMode)
    )
      return { status: 'error' as const, error: 'native-child-role-permission-exceeded' };
    const planPreparation = host.gateway.prepareChatgptPlan?.(
      original.selection.modelRef,
      input.abort,
    );
    if (planPreparation) {
      try {
        await planPreparation;
      } catch (error) {
        if (input.abort.aborted) return { status: 'aborted' as const };
        throw error;
      }
      if (input.abort.aborted) return { status: 'aborted' as const };
    }
    cap = configuredRoleCap(host, original.selection);
    const mappings = await host.runtime.adapter.all<{ business_id: string }>(
      "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('session','child','oneshot','card')",
      projectPath,
      original.conversationId,
    );
    if (mappings.length !== 1)
      return { status: 'error' as const, error: 'native-child-parent-map-unsupported' };
    let businessParent = mappings[0].business_id;
    if (
      operation.source === 'atlas-authoring' &&
      (operation.role === 'atlas-authoring' || operation.role === 'atlas-design')
    ) {
      businessParent = await host.runtime.adapter.transactionSyncQueued((tx) =>
        resolveAtlasBusinessParentInTx(host, tx, original, operation.ref),
      );
    } else if (
      input.arcAudit !== undefined ||
      (operation.source === 'enhanced-tvd' &&
        original.revisions.native_chapter_source_basis !== undefined &&
        parseNativeOperationSnapshot(original.revisions[OPERATION_REVISION]).rootKind !==
          'source-update')
    ) {
      // Local chapter oneshots retain native authority/budget ancestry, but
      // Workbench grants follow the original actual business session.
      businessParent = await host.runtime.adapter.transactionSyncQueued((tx) => {
        for (const ref of original.lineage ?? [operation.ref]) {
          const qualified = exactOperationBindingInTx(host, tx, ref, 'history');
          const rows = tx.allSync<{ business_id: string }>(
            "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('session','child')",
            projectPath,
            qualified.conversationId,
          );
          if (rows.length > 1) return sessionRefusal('native-business-parent-map-ambiguous');
          if (rows.length === 1) return rows[0].business_id;
        }
        return sessionRefusal('native-business-parent-session-unavailable');
      });
    }
    configured = { ...original, origin };
    input = {
      ...input,
      parentSessionId: businessParent,
      modelRef: original.selection.modelRef,
      thinkingLevel: original.selection.thinkingLevel,
      fallbacks: original.selection.fallbacks,
      sourceRevisions: {
        ...input.sourceRevisions,
        [OPERATION_ORIGIN_REVISION]: JSON.stringify(origin),
        [OPERATION_CALL_KEY_REVISION]: operation.invocationKey,
        ...(original.lineage === undefined
          ? {}
          : { [OPERATION_LINEAGE_REVISION]: JSON.stringify(original.lineage) }),
        'origin-parent-conversation': original.conversationId,
        'origin-session': operation.ref.sessionId,
        ...(original.revisions[VISION_ROLE_REVISION] === undefined
          ? {}
          : { [VISION_ROLE_REVISION]: original.revisions[VISION_ROLE_REVISION] }),
        ...(original.revisions['closure.enhanced-original-input'] === undefined
          ? {}
          : {
              'closure.enhanced-original-input':
                original.revisions['closure.enhanced-original-input'],
            }),
        ...(operation.validateSource !== undefined ||
        original.revisions['closure.operation-source-validation'] === 'required'
          ? { 'closure.operation-source-validation': 'required' }
          : {}),
      },
    };
    if (operation.localRoot === true) {
      if (
        operation.source === 'research-dispatch' &&
        (operation.role !== 'researcher-agent' ||
          operation.attempt !== 1 ||
          operation.toolOccurrence?.toolName !== 'dispatch_researcher' ||
          operation.invocationKey !== operation.toolOccurrence.callId)
      )
        return { status: 'error' as const, error: 'native-research-dispatch-original-required' };
      if (operation.source === 'research-report-member') {
        if (
          !['search-boost-searcher-agent', 'search-boost-summarizer-agent'].includes(
            operation.role,
          ) ||
          operation.toolOccurrence?.toolName !== 'dispatch_researcher' ||
          !origin.enhanced ||
          !['normal', 'direct', 'tagged'].includes(origin.enhanced.phase)
        )
          return {
            status: 'error' as const,
            error: 'native-research-report-member-original-required',
          };
        const enhanced = origin.enhanced;
        await host.runtime.adapter.transactionSyncQueued((tx) => {
          const intake = readNativeEnhancedResearchReportIntake(tx, enhanced.ref);
          if (
            !intake ||
            nativeSourceHash(intake.ref.operation) !== nativeSourceHash(operation.ref) ||
            nativeSourceHash(intake.occurrence) !== nativeSourceHash(operation.toolOccurrence)
          )
            throw new Error('native-research-report-member-occurrence-mismatch');
          researchReportInTx(host, tx, intake);
        });
      }
      const parent = parseNativeOperationSnapshot(original.revisions[OPERATION_REVISION]);
      const sources = operation.sourceRevisions ?? {};
      if (
        Object.entries(sources).some(
          ([key, value]) =>
            key.startsWith('closure.') || key.startsWith('origin-') || typeof value !== 'string',
        )
      )
        return { status: 'error' as const, error: 'native-operation-source-revisions-invalid' };
      localRef = {
        projectPath,
        sessionId: input.childSessionId,
        originalRequestId: input.requestId,
      };
      local = replayRoot?.snapshot ?? {
        version: 1,
        projectPath,
        planId: parent.planId,
        ceilingTokens: parent.ceilingTokens,
        roles: { ...parent.roles, [operation.role]: original.selection },
        authorPermissionMode: parent.authorPermissionMode,
        ...(parent.modelBilling === undefined ? {} : { modelBilling: parent.modelBilling }),
        ...(parent.multiUnitLimits === undefined
          ? {}
          : { multiUnitLimits: parent.multiUnitLimits }),
        ...(parent.enhancedGeneration === undefined
          ? {}
          : { enhancedGeneration: parent.enhancedGeneration }),
        ...(parent.projectFiles === undefined ? {} : { projectFiles: parent.projectFiles }),
        sessionId: localRef.sessionId,
        originalRequestId: localRef.originalRequestId,
        rootRole: operation.role,
        rootCallKey: `${operation.invocationKey}#${operation.attempt}`,
        rootSource: operation.source,
        rootInvocationKey: operation.invocationKey,
        rootAttempt: operation.attempt,
        rootKind: 'child',
        parentLineage: original.lineage,
        parentOperation: {
          operation: operation.ref,
          role: operation.role,
          ...(operation.toolOccurrence === undefined
            ? {}
            : { toolOccurrence: operation.toolOccurrence }),
        },
      };
      const chapterExecution =
        operation.source === 'chapter-chain' && replayRoot === undefined
          ? await host.runtime.adapter.transactionSyncQueued((tx) => {
              if (operation.toolOccurrence === undefined)
                return sessionRefusal('native-chapter-checkpoint-origin-unavailable');
              return captureChapterExecution(
                tx,
                operation.ref,
                operation.toolOccurrence,
                original.conversationId,
                {
                  sessionId: input.childSessionId,
                  requestId: input.requestId,
                  invocationKey: operation.invocationKey,
                  role: operation.role,
                  attempt: operation.attempt,
                },
              );
            })
          : replayRoot?.revisions[chapterExecutionRevision];
      const serializedLocal = serializeNativeOperationSnapshotWithBlobs(local);
      if (serializedLocal.blobs.length > 0)
        stagePendingPiBlobs(host.runtime.adapter, serializedLocal.blobs);
      input = {
        ...input,
        sourceRevisions: {
          ...sources,
          ...input.sourceRevisions,
          [OPERATION_REVISION]: serializedLocal.json,
          ...(chapterExecution === undefined
            ? {}
            : { [chapterExecutionRevision]: chapterExecution }),
          ...(operation.source !== 'atlas-authoring' ||
          (operation.role !== 'atlas-authoring' && operation.role !== 'atlas-design')
            ? {}
            : {
                [ATLAS_STEP_REVISION]: await host.runtime.adapter.transactionSyncQueued((tx) =>
                  captureAtlasStepInTx(host, tx, operation, original, {
                    sessionId: input.childSessionId,
                    requestId: input.requestId,
                  }),
                ),
              }),
          ...(sources.native_chapter_source_basis === undefined &&
          operation.validateSource === undefined
            ? {}
            : { 'closure.operation-source-validation': 'required' }),
        },
      };
      if (
        operation.source === 'research-dispatch' &&
        replayRoot === undefined &&
        local.enhancedGeneration
      )
        input = {
          ...input,
          sourceRevisions: {
            ...input.sourceRevisions,
            'closure.enhanced-original-input': JSON.stringify({
              systemPrompt: input.systemPrompt,
              content: input.taskPrompt,
              history: [],
            }),
          },
        };
      if (replayRoot !== undefined) {
        const revisions = { ...replayRoot.revisions };
        delete revisions['closure.assignment'];
        delete revisions[TURN_CONTROLS_REVISION];
        input = { ...input, sourceRevisions: revisions };
        configured = { ...configured, block: replayRoot.block };
        await operation.onOperationBound?.(localRef);
      }
    }
  } catch (error) {
    return {
      status: 'error' as const,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return {
    kind: 'ok' as const,
    input,
    configured,
    cap,
    local,
    localRef,
    replayRoot,
  };
}
