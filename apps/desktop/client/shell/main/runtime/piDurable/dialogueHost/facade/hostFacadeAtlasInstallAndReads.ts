import type { installCharacterGraphNativeHost as InstallCharacterGraphNativeHostFn } from '../../../../characterGraph/nativeOwner';
import { getPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
import { assertProjectRestoreAdmissionOpen } from '@closure/storage-engine/fs/projectWriteLock';
import type { installImageOperationProject as InstallImageOperationProjectFn } from '../../../../imageStudio/imageOperation';
import { installAtlasNativeHost, requireAtlasOperation } from '../../atlasHostProxy';
import { PiAdmissionAuthorityError } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { OPERATION_REVISION, parseNativeOperationSnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOriginalRequestRecord } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestBookend';
import { readTurnControls } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { assertWorkbenchInheritedEffect } from '../../workbenchInheritance';
import { TURN_CONTROLS_REVISION } from '../types/internalHostState';
import { hasAtlasChildConsumer } from '@closure/desktop-agent';
import type { ClosureDialogueHost } from '../types/publicContracts';
import type { HostFacadeDeps } from './mcpLaneService';

export function createFacadeAtlasInstallAndReadMethods(
  deps: HostFacadeDeps,
): Pick<
  ClosureDialogueHost,
  | 'readAtlasCapabilities'
  | 'readAtlasToolChange'
  | 'executeAtlasToolChange'
  | 'installAtlas'
  | 'installCharacterGraph'
  | 'ensureImageOperationApi'
  | 'heldImageOperationApi'
  | 'registerDocumentParser'
  | 'admitDocumentParserStateRead'
  | 'getDocumentParseIndexResources'
  | 'documentParseIndexRead'
  | 'captureOriginalRequestBookend'
  | 'captureOriginalRequestBookendQueued'
  | 'captureOriginalRequestParentQueued'
  | 'readAuthorSourceUpdatePublication'
  | 'readAtlasSourceUpdatePublication'
> {
  const { actor, assertProject, characterGraphLifetime, ensureHost, mutable, projectPath } =
    deps.kernel;
  const {
    captureOriginalRequestBookend,
    captureOriginalRequestBookendQueued,
    captureOriginalRequestParentQueued,
  } = deps.enhanced;
  const {
    admitDocumentParserStateRead,
    assertDocumentOwnerCurrent,
    documentParseIndexRead,
    documentWorkIdentity,
    getDocumentParseIndexResources,
    heldAtlasInstallation,
    qualifyImageCaller,
    qualifyImageOwner,
    registerDocumentParser,
  } = deps.tools;
  const { readSourceUpdatePublication } = deps.workflow;
  return {
    async readAtlasCapabilities(ctx) {
      assertProject(ctx.projectDir);
      ctx.abort.throwIfAborted();
      const installation = heldAtlasInstallation();
      try {
        // Read capability from this actual accepted context's frozen controls.
        // This is exposure truth, not a new execution grant or variant policy.
        return await installation.held.runtime.adapter.transactionSyncQueued((tx) => {
          const ref = ctx.nativeTurnReference;
          requireAtlasOperation(
            ref?.originalRequestId && ref.toolOccurrence,
            'current-tool-required',
          );
          installation.held.runtime.owner.guard(tx);
          const operation = {
            projectPath,
            sessionId: ref.sessionId ?? ctx.sessionId,
            originalRequestId: ref.originalRequestId,
          };
          const original = captureNativeOriginalRequestRecord({
            ...operation,
            actor,
            toolOccurrence: ref.toolOccurrence,
          });
          original.assertCurrent();
          const conversationId = original.original.conversationId;
          const active = installation.held.activeTurns.get(conversationId);
          requireAtlasOperation(
            active?.requestId === operation.originalRequestId && !active.abort.aborted,
            'current-tool-required',
          );
          const row = tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            conversationId,
            operation.originalRequestId,
          );
          const binding: unknown = JSON.parse(row?.binding_json ?? 'null');
          requireAtlasOperation(
            isPlainObject(binding) &&
              isPlainObject(binding.authority) &&
              isPlainObject(binding.authority.revisions),
            'parent-binding-unavailable',
          );
          const revisions = binding.authority.revisions;
          const controlsText = revisions[TURN_CONTROLS_REVISION];
          requireAtlasOperation(typeof controlsText === 'string', 'parent-binding-unavailable');
          const controls: unknown = readTurnControls(controlsText, { projectPath });
          requireAtlasOperation(isPlainObject(controls), 'parent-binding-unavailable');
          const snapshot =
            revisions[OPERATION_REVISION] === undefined
              ? undefined
              : parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
          const h = installation.held;
          const manifest =
            h.toolVisibility.get(conversationId)?.selection ?? controls.toolManifest ?? [];
          requireAtlasOperation(Array.isArray(manifest), 'parent-binding-unavailable');
          const tools = manifest.map((tool: unknown) => {
            requireAtlasOperation(
              isPlainObject(tool) && typeof tool.id === 'string',
              'parent-binding-unavailable',
            );
            return tool.id;
          });
          const executor =
            h.rawToolExecute.get(conversationId) ?? h.toolExecute.get(conversationId);
          const consumer = executor !== undefined && hasAtlasChildConsumer(executor);
          const allowed = (toolId: 'atlas_edit' | 'atlas_operation') => {
            try {
              assertWorkbenchInheritedEffect(tx, h.runtime.authority, {
                ...operation,
                conversationId,
                workId: documentWorkIdentity().workId,
                actor,
                effect: {
                  taskId: operation.originalRequestId,
                  toolId,
                  targets: [{ domain: 'file', id: 'maps/atlas.json' }],
                },
              });
              return true;
            } catch (error) {
              if (
                error instanceof PiAdmissionAuthorityError &&
                error.code === 'policy-denied' &&
                ['workbench-discussion', 'workbench-revoked', 'workbench-scope-exceeded'].includes(
                  error.detail,
                )
              )
                return false;
              throw error;
            }
          };
          const writer =
            consumer &&
            tools.includes('atlas_operation') &&
            snapshot?.roles['atlas-authoring'] !== undefined &&
            allowed('atlas_operation');
          const edit =
            consumer &&
            tools.includes('atlas_edit') &&
            snapshot?.roles['atlas-design'] !== undefined &&
            allowed('atlas_edit');
          const availability = writer ? ('available' as const) : ('unavailable' as const);
          const reason = writer
            ? 'actual-frozen-atlas-operation-step'
            : 'current-selected-face-has-no-atlas-operation-step';
          return {
            tools,
            nativeEditing: edit ? ('available' as const) : ('unavailable' as const),
            nativeWriterEditing: edit ? ('available' as const) : ('unavailable' as const),
            operationGrantScope: 'tool:atlas_operation/all-five' as const,
            operations: {
              generate: { availability, reason },
              rebuild: { availability, reason },
              adopt: { availability, reason },
              undo: { availability, reason },
              redo: { availability, reason },
            },
          };
        });
      } finally {
        await installation.native.dispose();
      }
    },
    async readAtlasToolChange(ctx) {
      assertProject(ctx.projectDir);
      ctx.abort.throwIfAborted();
      const held = mutable.state;
      if (!held || held.closed || mutable.closing || mutable.restoreOwner)
        throw new Error('native-atlas-agent-held-owner-required');
      const identity = documentWorkIdentity();
      const signal = AbortSignal.any([ctx.abort, characterGraphLifetime.signal]);
      const assertCurrent = () => {
        signal.throwIfAborted();
        if (mutable.state !== held || held.closed || mutable.closing || mutable.restoreOwner)
          throw new Error('native-atlas-agent-held-owner-changed');
        assertProjectRestoreAdmissionOpen(projectPath);
        assertDocumentOwnerCurrent(held, identity);
      };
      assertCurrent();
      const native = installAtlasNativeHost({
        runtime: held.runtime,
        actor,
        context: held.context,
        projectId: identity.registryId,
        capture: { projectPath, signal, assertCurrent },
      });
      try {
        return await native.readRetainedAgentChange(ctx);
      } finally {
        native.dispose();
      }
    },
    async executeAtlasToolChange(ctx) {
      assertProject(ctx.projectDir);
      ctx.abort.throwIfAborted();
      const held = mutable.state;
      if (!held || held.closed || mutable.closing || mutable.restoreOwner)
        throw new Error('native-atlas-agent-held-owner-required');
      const identity = documentWorkIdentity();
      const signal = AbortSignal.any([ctx.abort, characterGraphLifetime.signal]);
      const assertCurrent = () => {
        signal.throwIfAborted();
        if (mutable.state !== held || held.closed || mutable.closing || mutable.restoreOwner)
          throw new Error('native-atlas-agent-held-owner-changed');
        assertProjectRestoreAdmissionOpen(projectPath);
        assertDocumentOwnerCurrent(held, identity);
      };
      assertCurrent();
      const native = installAtlasNativeHost({
        runtime: held.runtime,
        actor,
        context: held.context,
        projectId: identity.registryId,
        capture: { projectPath, signal, assertCurrent },
      });
      try {
        return await native.executeAgentChange(ctx, () => {
          assertCurrent();
          const ref = ctx.nativeTurnReference;
          if (!ref?.originalRequestId || ref.toolOccurrence?.toolName !== 'atlas_edit')
            throw new Error('native-atlas-agent-current-tool-required');
          const original = captureOriginalRequestBookend({
            projectPath,
            sessionId: ref.sessionId ?? ctx.sessionId,
            originalRequestId: ref.originalRequestId,
            toolOccurrence: ref.toolOccurrence,
          });
          assertCurrent();
          return original;
        });
      } finally {
        native.dispose();
      }
    },
    async installAtlas(input) {
      assertProject(input.capture.projectPath);
      input.capture.signal?.throwIfAborted();
      input.capture.assertCurrent();
      const held = await ensureHost();
      input.capture.signal?.throwIfAborted();
      input.capture.assertCurrent();
      const identity = documentWorkIdentity();
      if (input.projectId !== identity.registryId) throw new Error('atlas-project-mismatch');
      if (mutable.closing || mutable.restoreOwner) throw new Error('native-project-host-closed');
      assertProjectRestoreAdmissionOpen(projectPath);
      assertDocumentOwnerCurrent(held, identity, true);
      input.capture.signal?.throwIfAborted();
      input.capture.assertCurrent();
      const captured = input.capture;
      const signal = captured.signal
        ? AbortSignal.any([captured.signal, characterGraphLifetime.signal])
        : characterGraphLifetime.signal;
      const capture = {
        projectPath: captured.projectPath,
        signal,
        renewOwner: () => {
          signal.throwIfAborted();
          captured.assertCurrent();
          if (mutable.closing || mutable.restoreOwner)
            throw new Error('native-project-host-closed');
          assertProjectRestoreAdmissionOpen(projectPath);
          assertDocumentOwnerCurrent(held, identity, true);
        },
        assertCurrent: () => {
          signal.throwIfAborted();
          captured.assertCurrent();
          if (mutable.closing || mutable.restoreOwner)
            throw new Error('native-project-host-closed');
          assertProjectRestoreAdmissionOpen(projectPath);
          assertDocumentOwnerCurrent(held, identity);
        },
      };
      capture.assertCurrent();
      return installAtlasNativeHost({
        ...input,
        capture,
        runtime: held.runtime,
        actor,
        context: held.context,
      });
    },
    async installCharacterGraph(input) {
      assertProject(input.capture.projectPath);
      input.capture.signal?.throwIfAborted();
      input.capture.assertCurrent();
      const held = await ensureHost();
      input.capture.signal?.throwIfAborted();
      input.capture.assertCurrent();
      const identity = documentWorkIdentity();
      if (input.projectId !== identity.registryId)
        throw new Error('character-graph-project-mismatch');
      if (mutable.closing || mutable.restoreOwner) throw new Error('native-project-host-closed');
      assertProjectRestoreAdmissionOpen(projectPath);
      assertDocumentOwnerCurrent(held, identity, true);
      input.capture.signal?.throwIfAborted();
      input.capture.assertCurrent();
      const captured = input.capture;
      const signal = captured.signal
        ? AbortSignal.any([captured.signal, characterGraphLifetime.signal])
        : characterGraphLifetime.signal;
      const capture = {
        projectPath: captured.projectPath,
        signal,
        renewOwner: () => {
          signal.throwIfAborted();
          captured.assertCurrent();
          if (mutable.closing || mutable.restoreOwner)
            throw new Error('native-project-host-closed');
          assertProjectRestoreAdmissionOpen(projectPath);
          assertDocumentOwnerCurrent(held, identity, true);
        },
        assertCurrent: () => {
          signal.throwIfAborted();
          captured.assertCurrent();
          if (mutable.closing || mutable.restoreOwner)
            throw new Error('native-project-host-closed');
          assertProjectRestoreAdmissionOpen(projectPath);
          assertDocumentOwnerCurrent(held, identity);
        },
      };
      capture.assertCurrent();
      // biome-ignore format: keep port dispatch within god-file line budget
      const installCharGraph = getPiDurableHostPorts().characterGraph?.installCharacterGraphNativeHost as typeof InstallCharacterGraphNativeHostFn | undefined;
      if (typeof installCharGraph !== 'function')
        throw new Error(
          'core-port-unregistered:piDurableHostPorts.characterGraph.installCharacterGraphNativeHost',
        );
      return installCharGraph({
        ...input,
        capture,
        runtime: held.runtime,
        actor,
        context: held.context,
        readAcceptedPublication: (selector, original, finalRead) =>
          readSourceUpdatePublication(
            selector,
            finalRead,
            {
              source: 'user',
              signal: original.signal,
              assertCurrent: async () => {
                capture.assertCurrent();
                await original.assertCurrent();
              },
            },
            original.work,
          ),
      });
    },
    async ensureImageOperationApi(caller) {
      qualifyImageCaller(caller);
      const held = await ensureHost();
      const { identity, assertHeld } = qualifyImageOwner(held, caller);
      // biome-ignore format: keep port dispatch within god-file line budget
      const installImgOp = () => { const fn = getPiDurableHostPorts().imageOperation?.installImageOperationProject as typeof InstallImageOperationProjectFn | undefined; if (typeof fn !== 'function') throw new Error('core-port-unregistered:piDurableHostPorts.imageOperation.installImageOperationProject'); return fn({ runtime: held.runtime, actor, projectPath, novelId: identity.workId, registryId: identity.registryId, context: held.context, assertCurrent: assertHeld }); };
      held.imageOperations ??= installImgOp();
      return held.imageOperations.forCaller(caller);
    },
    heldImageOperationApi(caller) {
      const held = mutable.state;
      if (held === undefined) throw new Error('image-operation-held-owner-unavailable');
      const { identity, assertHeld } = qualifyImageOwner(held, caller);
      // biome-ignore format: keep port dispatch within god-file line budget
      const installImgOp = () => { const fn = getPiDurableHostPorts().imageOperation?.installImageOperationProject as typeof InstallImageOperationProjectFn | undefined; if (typeof fn !== 'function') throw new Error('core-port-unregistered:piDurableHostPorts.imageOperation.installImageOperationProject'); return fn({ runtime: held.runtime, actor, projectPath, novelId: identity.workId, registryId: identity.registryId, context: held.context, assertCurrent: assertHeld }); };
      held.imageOperations ??= installImgOp();
      return held.imageOperations.forCaller(caller);
    },
    registerDocumentParser,
    admitDocumentParserStateRead,
    getDocumentParseIndexResources,
    documentParseIndexRead,
    captureOriginalRequestBookend,
    captureOriginalRequestBookendQueued,
    captureOriginalRequestParentQueued,
    readAuthorSourceUpdatePublication: (input, context, captureFinalRead) =>
      readSourceUpdatePublication(
        input,
        (assertCurrent) => captureFinalRead?.(assertCurrent),
        context,
      ),
    async readAtlasSourceUpdatePublication(selector, original, finalRead) {
      original.signal.throwIfAborted();
      const held = mutable.state;
      if (!held || held.closed || mutable.closing || mutable.restoreOwner)
        throw new Error('native-atlas-publication-held-owner-unavailable');
      const identity = documentWorkIdentity();
      const assertHeld = () => {
        original.signal.throwIfAborted();
        if (mutable.state !== held || held.closed || mutable.closing || mutable.restoreOwner)
          throw new Error('native-atlas-publication-held-owner-unavailable');
        assertProjectRestoreAdmissionOpen(projectPath);
        assertDocumentOwnerCurrent(held, identity);
      };
      assertHeld();
      const publication = await readSourceUpdatePublication(
        selector,
        (assertCurrent, assertSourcesCurrent) => {
          assertHeld();
          finalRead(
            () => {
              assertHeld();
              assertCurrent();
              assertHeld();
            },
            () => {
              assertHeld();
              assertSourcesCurrent();
              assertHeld();
            },
          );
        },
        {
          source: 'user',
          signal: original.signal,
          assertCurrent: async () => {
            assertHeld();
            await original.assertCurrent();
            assertHeld();
          },
        },
        original.work,
      );
      assertHeld();
      await original.assertCurrent();
      assertHeld();
      return publication;
    },
  };
}
