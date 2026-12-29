import { readAtlasAgentCapabilities } from './agentOperation';
import {
  collectionNames,
  jsonDiagnostics,
  type CollectionName,
  type JsonValue,
  type ReadOptions,
  type AtlasBeliefField,
} from '@closure/shared-contracts/atlas';
import {
  atlasAgentReadSchemas,
  type AtlasAgentView,
  type AtlasReadToolId,
} from '@closure/desktop-agent';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import { resolveProjectWorkIdentity } from '../fs/sourceObserver';
import type { ToolHandlerContext, ToolExecuteResponse } from '../ipc/toolHandlers/types';
import {
  captureNativeOriginalRequestBookendForProject,
  ensureDialogueHost,
} from '../runtime/piDurable/dialogueHostRegistry';
import { openAtlasNativeRead } from './nativeRead';
import { readAcceptedCognition } from '../narrativeTime/acceptedCognition';

/** A normal native tool occurrence, not an author GUI command or a new turn. */
export async function openAtlasAgentRead(
  toolId: AtlasReadToolId,
  ctx: ToolHandlerContext,
  view: AtlasAgentView = {},
) {
  ctx.abort.throwIfAborted();
  const ref = ctx.nativeTurnReference;
  if (
    !ref?.originalRequestId ||
    (ref.toolOccurrence?.toolName !== toolId && ref.toolOccurrence?.toolName !== 'inspect_atlas') ||
    !ctx.validateReadContext
  )
    throw new Error('atlas-agent-current-native-tool-and-reading-scope-required');
  // With a live occurrence, this registry call refuses a missing held owner.
  // It must precede ensureDialogueHost, which can otherwise open a new owner.
  const parent = await captureNativeOriginalRequestBookendForProject({
    projectPath: ctx.projectDir,
    sessionId: ref.sessionId ?? ctx.sessionId,
    originalRequestId: ref.originalRequestId,
    toolOccurrence: ref.toolOccurrence,
  });
  const parentGuard = () => {
    ctx.abort.throwIfAborted();
    parent.assertCurrent();
  };
  parentGuard();
  const heldHost = await ensureDialogueHost(ctx.projectDir);
  parentGuard();
  const identity = resolveProjectWorkIdentity(ctx.projectDir);
  if (!identity.ok) throw new Error('atlas-agent-project-identity-unavailable');
  const projectId = identity.identity.registryId,
    registration = getProjectById(projectId);
  if (
    !registration ||
    registration.deletedAt ||
    registration.identityBackfillPending ||
    registration.path !== ctx.projectDir
  )
    throw new Error('atlas-agent-project-registration-mismatch');
  await ctx.validateReadContext();
  parentGuard();
  const native = await heldHost.installAtlas({
    projectId,
    capture: { projectPath: ctx.projectDir, signal: ctx.abort, assertCurrent: parentGuard },
  });
  try {
    parentGuard();
    if (
      native.projectId !== projectId ||
      native.projectPath !== ctx.projectDir ||
      native.actorId !== parent.original.actor
    )
      throw new Error('atlas-agent-native-owner-mismatch');
    const authored = await native.openAuthoredRead();
    parentGuard();
    const read = await openAtlasNativeRead({
      projectId,
      host: ctx,
      bindingRead: authored,
      selection: view,
      readAcceptedPublication: heldHost.readAtlasSourceUpdatePublication.bind(heldHost),
    });
    const service = native.readService(read.qualification);
    let cognition: Awaited<ReturnType<typeof readAcceptedCognition>> | undefined;
    const assertCurrent = async () => {
      parentGuard();
      await authored.assertCurrent();
      if (cognition) await cognition.assertCurrent();
      else await read.assertCurrent();
      authored.assertSourcesCurrent();
      read.actual?.assertCurrent();
      read.actual?.assertSourcesCurrent();
      read.native.assertSourcesCurrent();
      parentGuard();
    };
    const assertOpenSyncCurrent = () => {
      parentGuard();
      authored.assertSourcesCurrent();
      read.actual?.assertCurrent();
      read.actual?.assertSourcesCurrent();
      read.native.assertSourcesCurrent();
      parentGuard();
    };
    const previousDeliveryGuard = ctx.assertSourceOccurrenceDelivery;
    ctx.assertSourceOccurrenceDelivery = () => {
      previousDeliveryGuard?.();
      assertOpenSyncCurrent();
    };
    assertOpenSyncCurrent();
    return {
      scope: read.scope,
      async read<K extends CollectionName>(collection: K, options?: ReadOptions) {
        const value = await service.read(collection, read.scope, options);
        await assertCurrent();
        return value;
      },
      async sceneReadback(options?: ReadOptions) {
        const value = await service.sceneReadback(read.scope, options);
        let beliefFields: AtlasBeliefField[] = [];
        if (read.native.context.pov.kind === 'character' && read.actual) {
          cognition ??= await readAcceptedCognition({
            scope: read.native,
            work: read.work,
            actual: read.actual,
            assertOriginal: read.assertCurrent,
          });
          const projection = await read.qualification.projectStory(authored.workspace, read.scope);
          beliefFields = await cognition.fields(projection.workspace, read.scope);
          await projection.assertCurrent();
        }
        await assertCurrent();
        return { ...value, beliefFields };
      },
      async query(kind: 'route' | 'check', input: JsonValue) {
        const value = await service.query(kind, read.scope, input, ctx.abort);
        await assertCurrent();
        return value;
      },
      assertCurrent,
    };
  } finally {
    native.dispose();
  }
}

function result(toolId: AtlasReadToolId, value: unknown): ToolExecuteResponse {
  const output = JSON.stringify(value);
  // Never slice a page, cursor or qualified result into a misleading success.
  if (output.length > 262_144)
    throw new Error(
      'atlas-agent-result-too-large: narrow the view or reduce limit and read every nextCursor',
    );
  return { title: toolId, output, metadata: { type: 'atlas-read', value } };
}

/** Registered by toolExecution; actual values enter native tool-result messages. */
export async function handleAtlasAgentRead(
  toolId: AtlasReadToolId,
  ctx: ToolHandlerContext,
): Promise<ToolExecuteResponse> {
  switch (toolId) {
    case 'atlas_capabilities': {
      const p = atlasAgentReadSchemas[toolId].parse(ctx.params);
      const capabilities = await readAtlasAgentCapabilities(ctx);
      if (ctx.readContext !== undefined && ctx.validateReadContext !== undefined) {
        const read = await openAtlasAgentRead(toolId, ctx, p.view);
        const domains = await read.read('domains', { limit: p.limit, cursor: p.cursor });
        return result(toolId, {
          collections: collectionNames,
          tools: capabilities.tools,
          nativeEditing: capabilities.nativeEditing,
          nativeWriterEditing: capabilities.nativeWriterEditing,
          operationGrantScope: capabilities.operationGrantScope,
          operations: capabilities.operations,
          domains,
        });
      }
      // BUG-P1-02: Before story-time readContext is bound, report structural atlas capabilities
      // without leaking story-time domain entries or failing with read-context-unavailable.
      return result(toolId, {
        collections: collectionNames,
        tools: capabilities.tools,
        nativeEditing: capabilities.nativeEditing,
        nativeWriterEditing: capabilities.nativeWriterEditing,
        operationGrantScope: capabilities.operationGrantScope,
        operations: capabilities.operations,
        domains: { items: [], readContextRequired: true },
      });
    }
    case 'atlas_read': {
      const p = atlasAgentReadSchemas[toolId].parse(ctx.params),
        read = await openAtlasAgentRead(toolId, ctx, p.view);
      return result(toolId, await read.read(p.collection, { limit: p.limit, cursor: p.cursor }));
    }
    case 'atlas_scene_readback': {
      const p = atlasAgentReadSchemas[toolId].parse(ctx.params),
        read = await openAtlasAgentRead(toolId, ctx, p.view);
      return result(toolId, await read.sceneReadback({ limit: p.limit, cursor: p.cursor }));
    }
    case 'atlas_route': {
      const p = atlasAgentReadSchemas[toolId].parse(ctx.params),
        read = await openAtlasAgentRead(toolId, ctx, p.view);
      return result(toolId, await read.query('route', p.input));
    }
    case 'atlas_check': {
      const p = atlasAgentReadSchemas[toolId].parse(ctx.params);
      if (jsonDiagnostics(p.input).length || JSON.stringify(p.input).length > 65_536)
        throw new Error('atlas-agent-check-input-must-be-bounded-json');
      const read = await openAtlasAgentRead(toolId, ctx, p.view);
      return result(toolId, await read.query('check', p.input as JsonValue));
    }
  }
}
