import { normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { getDb } from '@closure/storage-engine/db';
import { assertProjectRestoreAdmissionOpen } from '@closure/storage-engine/fs/projectWriteLock';
import {
  assertSdkNwmGenerationActive,
  readSdkNwmGeneration,
} from '@closure/storage-engine/graphRag/generationRepository';
import { captureSdkNwmProjectBasis } from '../../../../graphRag/nativeAuthorityBasis';
import { isCompatibleSupersetBasisContext } from '../../../../graphRag/generation';
import {
  readAtlasOuterRow,
  readAtlasSealedRefusalInTx,
  readCurrentRootAtlasGate,
  requireAtlasOperation,
} from '../../atlasHostProxy';
import { nativeSubmissionBinding } from '@closure/pi-runtime-host/runtime/piDurable/boundary';
import {
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { parseNativeLiveToolOccurrence } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { runSdkNwmNativeIndex } from '../../sdkNwmIndexAction';
import { createSdkNwmNativeAuthority } from '../../sdkNwmNative';
import { createSdkNwmRemoteAdmission } from '@closure/pi-runtime-host/runtime/piDurable/sdkNwmRemote';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  narrowReadContext,
  type PiAuthorityBinding,
  type PiNativeLiveToolOccurrence,
  type PiNativeOperationRef,
  UNIFIED_RETRIEVAL_TOOL_IDS,
} from '@closure/shared-contracts';
import type { ClosureDialogueHost } from '../types/publicContracts';
import type { HostFacadeDeps } from './mcpLaneService';

export function createFacadeSdkNwmAndAtlasMethods(
  deps: HostFacadeDeps,
): Pick<
  ClosureDialogueHost,
  | 'readHeldAtlasOperationSettlement'
  | 'prepareNativeDocSummaryContext'
  | 'routeNativeDocSummary'
  | 'runSdkNwmIndex'
  | 'withSdkNwmQueryAuthority'
> {
  const {
    actor,
    assertProject,
    characterGraphLifetime,
    ensureHost,
    exactOperationBindingInTx,
    mutable,
    options,
    projectPath,
    sdkNwmCleanupErrors,
    trackSdkNwm,
  } = deps.kernel;
  const { captureOriginalRequestBookend, readConfiguredOriginInTx } = deps.enhanced;
  const {
    assertDocumentOwnerCurrent,
    documentWorkIdentity,
    findAtlasOuterForCallInTx,
    heldAtlasInstallation,
    readHeldAtlasOperationSettlementInternal,
  } = deps.tools;
  const { prepareNativeDocSummaryContext, readContextQuestions, routeNativeDocSummary } =
    deps.workflow;
  return {
    readHeldAtlasOperationSettlement: readHeldAtlasOperationSettlementInternal,
    prepareNativeDocSummaryContext,
    routeNativeDocSummary,
    runSdkNwmIndex(input, runPlan, execute) {
      assertProject(input.projectPath);
      return trackSdkNwm(async () => {
        const held = await ensureHost(),
          identity = documentWorkIdentity();
        if (input.projectId !== identity.registryId)
          throw new Error('sdk-nwm/native-index-project-mismatch');
        assertDocumentOwnerCurrent(held, identity, true);
        const assertCurrent = () => {
          characterGraphLifetime.signal.throwIfAborted();
          if (mutable.state !== held || held.closed || mutable.closing || mutable.restoreOwner)
            throw new Error('sdk-nwm/native-owner-closed');
          assertProjectRestoreAdmissionOpen(projectPath);
          assertDocumentOwnerCurrent(held, identity);
        };
        assertCurrent();
        const plans = options.runBudgetPlans;
        if (!plans) throw new Error('sdk-nwm/native-index-plan-store-unavailable');
        try {
          return await runSdkNwmNativeIndex(
            {
              runtime: held.runtime,
              actor,
              context: held.context,
              gateway: held.gateway,
              plans,
              runPlan,
              signal: characterGraphLifetime.signal,
              assertCurrent,
            },
            input,
            execute,
          );
        } catch (error) {
          if (error instanceof Error && error.message === 'sdk-nwm/native-index-close-failed')
            sdkNwmCleanupErrors.push(error);
          throw error;
        }
      });
    },
    withSdkNwmQueryAuthority(input, execute) {
      assertProject(input.scope.host.projectDir);
      input = {
        ...input,
        binding: structuredClone(input.binding),
        embedding: { ...input.embedding },
      };
      return trackSdkNwm(async () => {
        const held = mutable.state;
        if (!held || held.closed || mutable.closing || mutable.restoreOwner)
          throw new Error('sdk-nwm/native-query-held-owner-required');
        const source = input.scope.host.nativeTurnReference;
        const allowedQueryTools = new Set<string>([
          'query_story',
          'query_relations',
          'write_chapter',
          ...UNIFIED_RETRIEVAL_TOOL_IDS,
        ]);
        if (
          !source?.originalRequestId ||
          !source.toolOccurrence ||
          !allowedQueryTools.has(source.toolOccurrence.toolName)
        ) {
          throw new Error('sdk-nwm/native-query-original-occurrence-required');
        }
        const operation = Object.freeze({
          projectPath,
          sessionId: source.sessionId ?? input.scope.host.sessionId,
          originalRequestId: source.originalRequestId,
        });
        const occurrence = parseNativeLiveToolOccurrence(source.toolOccurrence);
        const original = captureOriginalRequestBookend({
          ...operation,
          toolOccurrence: occurrence,
        });
        const identity = documentWorkIdentity();
        if (
          input.scope.projectId !== identity.registryId ||
          input.binding.projectId !== identity.registryId
        ) {
          throw new Error('sdk-nwm/native-query-project-mismatch');
        }
        const graph = readSdkNwmGeneration(getDb(), input.binding.generationId);
        const branch = captureSdkNwmProjectBasis({
          projectId: identity.registryId,
          projectPath,
          embeddingRecipeId: input.embedding.recipeId,
        });
        const graphBasis = graph?.payload.basis;
        const qualifiedBasis = isPlainObject(graphBasis) ? graphBasis.qualification : undefined;
        const graphContext = isPlainObject(qualifiedBasis) ? qualifiedBasis.context : undefined;
        const scopeContext = input.scope.archiveReadBasis().context;
        const normalizedScopeContext = {
          ...scopeContext,
          projectPath: normalizeProjectKey(scopeContext.projectPath),
        };
        const scopeAllowAdult = input.scope.effectiveRatingTrack?.allowAdult ?? false;
        const contextCompatible =
          isPlainObject(graphContext) &&
          (nativeSourceHash(graphContext) === nativeSourceHash(normalizedScopeContext) ||
            isCompatibleSupersetBasisContext(graphContext, input.scope.context, scopeAllowAdult));
        if (
          !graph ||
          !contextCompatible ||
          graph.payload.branchId !== branch.branchId ||
          graph.payload.recipes.extraction !== branch.recipes.extraction ||
          nativeSourceHash(graph.payload.binding) !== nativeSourceHash(input.binding)
        ) {
          throw new Error('sdk-nwm/native-query-view-scope-mismatch');
        }
        const signal = AbortSignal.any([
          characterGraphLifetime.signal,
          input.scope.host.abort,
          ...(input.signal ? [input.signal] : []),
        ]);
        const read = (tx: BetterSqliteTransactionContext) => {
          signal.throwIfAborted();
          held.runtime.owner.guard(tx);
          const maps = tx.allSync<{ conversation_id: string }>(
            "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
            projectPath,
            operation.sessionId,
          );
          if (maps.length !== 1) throw new Error('sdk-nwm/native-query-map-unavailable');
          const row = tx.getSync<{
            binding_json: string;
            payload_hash: string;
            created_at_ms: number;
          }>(
            'SELECT binding_json,payload_hash,created_at_ms FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            maps[0].conversation_id,
            operation.originalRequestId,
          );
          const binding = JSON.parse(row?.binding_json ?? 'null');
          if (
            !row ||
            !isPlainObject(binding) ||
            !isPlainObject(binding.authority) ||
            !isPlainObject(binding.authority.revisions)
          )
            throw new Error('sdk-nwm/native-query-binding-unavailable');
          const expected = binding.authority as unknown as PiAuthorityBinding;
          const verdict = held.runtime.authority.adjudicateInTx(
            tx,
            'conversation',
            maps[0].conversation_id,
            {
              actor,
              expectedProjectPath: projectPath,
              expectedOwnerScope: expected.ownerScope,
              expectedInputRevision: expected.inputRevision,
              expectedRole: expected.role,
              expectedModel: expected.model as { provider: string; modelId: string } | undefined,
              permissions: expected.permissions,
              expectedRevisions: expected.revisions,
            },
          );
          if (
            !verdict.ok ||
            nativeSourceHash(binding.authority) !==
              nativeSourceHash(
                nativeSubmissionBinding(
                  maps[0].conversation_id,
                  operation.originalRequestId,
                  row.payload_hash,
                  verdict.binding,
                  undefined,
                  row.created_at_ms,
                ).authority,
              )
          ) {
            throw new Error('sdk-nwm/native-query-original-authority-changed');
          }
          let rootOperation = operation;
          let rootOccurrence: PiNativeLiveToolOccurrence | undefined = occurrence;
          if (binding.authority.revisions[OPERATION_REVISION] === undefined) {
            const origin: unknown = JSON.parse(
              String(binding.authority.revisions[OPERATION_ORIGIN_REVISION] ?? 'null'),
            );
            if (
              !isPlainObject(origin) ||
              origin.kind !== 'operation' ||
              !isPlainObject(origin.operation)
            )
              throw new Error('sdk-nwm/native-query-operation-unavailable');
            rootOperation = origin.operation as unknown as PiNativeOperationRef;
            rootOccurrence =
              origin.toolOccurrence === undefined
                ? undefined
                : parseNativeLiveToolOccurrence(origin.toolOccurrence);
          }
          const root = exactOperationBindingInTx(held, tx, rootOperation, false, rootOccurrence);
          const queryRole = `sdk-retrieval:${occurrence.toolName}`;
          const isUnifiedFacade = UNIFIED_RETRIEVAL_TOOL_IDS.includes(
            occurrence.toolName as (typeof UNIFIED_RETRIEVAL_TOOL_IDS)[number],
          );
          const role = Object.hasOwn(root.snapshot.roles, queryRole)
            ? queryRole
            : isUnifiedFacade && Object.hasOwn(root.snapshot.roles, 'sdk-retrieval:query_story')
              ? 'sdk-retrieval:query_story'
              : isUnifiedFacade &&
                  Object.hasOwn(root.snapshot.roles, 'sdk-retrieval:query_relations')
                ? 'sdk-retrieval:query_relations'
                : 'writer-selfcheck';
          const configured = readConfiguredOriginInTx(held, tx, {
            kind: 'operation',
            operation: rootOperation,
            role,
            ...(rootOccurrence ? { toolOccurrence: rootOccurrence } : {}),
          });
          return {
            operation: rootOperation,
            toolOccurrence: rootOccurrence,
            role,
            block: configured.block,
            conversationId: maps[0].conversation_id,
            expectedAuthority: verdict.binding,
            bindingHash: nativeSourceHash(binding),
            selectionHash: nativeSourceHash(configured.selection),
          };
        };
        const captured = await held.runtime.adapter.transactionSyncQueued(read);
        const capturedHash = nativeSourceHash(captured);
        const assertCurrent = () => {
          signal.throwIfAborted();
          original.assertCurrent();
          if (mutable.state !== held || held.closed || mutable.closing || mutable.restoreOwner)
            throw new Error('sdk-nwm/native-query-owner-changed');
          if (held.runtime.services.isLatched())
            throw new Error('sdk-nwm/native-query-admission-latched');
          assertSdkNwmGenerationActive(getDb(), graph.id);
          branch.assertCurrent();
          assertProjectRestoreAdmissionOpen(projectPath);
          assertDocumentOwnerCurrent(held, identity);
          held.runtime.adapter.transactionSync((tx) => {
            if (nativeSourceHash(read(tx)) !== capturedHash)
              throw new Error('sdk-nwm/native-query-original-changed');
          });
        };
        const revalidate = async () => {
          assertCurrent();
          const selected = await readContextQuestions.resolve({
            operation,
            toolOccurrence: occurrence,
          });
          if (
            selected.status !== 'qualified' ||
            !narrowReadContext(selected.context, input.scope.context).ok
          ) {
            throw new Error('sdk-nwm/native-query-read-context-unqualified');
          }
          assertCurrent();
        };
        await revalidate();
        const invocationKey = `sdk-query:${nativeSourceHash({ operation, occurrence, binding: input.binding })}`;
        const authority = createSdkNwmNativeAuthority({
          kind: 'query',
          ...input,
          signal,
          assertCurrent,
          revalidate,
          remote:
            input.embedding.provider.descriptor.mode === 'remote'
              ? createSdkNwmRemoteAdmission({
                  services: held.runtime.services,
                  gateway: held.gateway,
                  assertCurrent,
                  revalidate,
                  original: {
                    kind: 'query',
                    conversationId: captured.conversationId,
                    originalRequestId: operation.originalRequestId,
                    operation: captured.operation,
                    nativeTaskId: String(original.original.toolTaskId),
                    role: captured.role,
                    expectedAuthority: captured.expectedAuthority,
                    block: captured.block,
                    view: input.binding,
                    contextSha256: input.scope.context.contextSha256,
                    qualify(tx) {
                      signal.throwIfAborted();
                      original.assertCurrent();
                      branch.assertCurrent();
                      input.scope.assertSourcesCurrent();
                      if (nativeSourceHash(read(tx)) !== capturedHash)
                        throw new Error('sdk-nwm/native-query-original-changed');
                    },
                  },
                })
              : undefined,
          model: {
            operation: captured.operation,
            role: captured.role,
            source: 'sdk-nwm-retrieval',
            invocationKey,
            attempt: 1,
            ...(captured.toolOccurrence ? { toolOccurrence: captured.toolOccurrence } : {}),
            sourceRevisions: {
              sdk_nwm_view: JSON.stringify(input.binding),
              sdk_nwm_context: input.scope.context.contextSha256,
            },
            validateSource: revalidate,
          },
        });
        let outcome: { value: Awaited<ReturnType<typeof execute>> } | { error: unknown };
        try {
          const result = await execute(authority);
          await authority.revalidate();
          authority.assertCurrent();
          outcome = { value: result };
        } catch (error) {
          outcome = { error };
        }
        try {
          await authority.close();
        } catch (error) {
          sdkNwmCleanupErrors.push(error);
          if ('error' in outcome)
            throw new AggregateError(
              [outcome.error, error],
              'sdk-nwm/native-query-and-close-failed',
              { cause: error },
            );
          throw error;
        }
        if ('error' in outcome) throw outcome.error;
        return outcome.value;
      });
    },
  };
}
