import { stableStringify } from '@closure/shared-contracts/atlas';
import type { ToolHandlerContext, ToolExecuteResponse } from '../ipc/toolHandlers/types';
import { effectApplied } from '../ipc/toolHandlers/effectEvidence';
import { resolveProjectWorkIdentity } from '../fs/sourceObserver';
import {
  captureNativeOriginalRequestBookendForProject,
  ensureDialogueHost,
  nativeDialoguePorts,
  readHeldAtlasToolOperationForProject,
  readHeldAtlasCapabilitiesForProject,
} from '../runtime/piDurable/dialogueHostRegistry';
import { nativeSourceHash, nativeSourceJson } from '@closure/shell-core/core/storeRuntimeCore';
import { atlasBootstrapWorkspaceParamsSchema, bootstrapAtlasWorkspace } from './agentActions';
import { hasCurrentRootAtlasStep, readCurrentRootAtlasGate } from './agentOperationProof';

/** Stored result is read before current-parent admission; the held S reader owns
 * current owner/source/map proof. No ensure/open/renew is allowed on this path. */
export function readAtlasAgentOperationResult(
  ctx: ToolHandlerContext,
): Promise<ToolExecuteResponse | undefined> {
  ctx.abort.throwIfAborted();
  return readHeldAtlasToolOperationForProject(ctx);
}
export async function captureAtlasAgentOperationParent(ctx: ToolHandlerContext) {
  ctx.abort.throwIfAborted();
  const ref = ctx.nativeTurnReference;
  if (
    !ref?.originalRequestId ||
    !ref.toolOccurrence ||
    !['atlas_edit', 'atlas_operation'].includes(ref.toolOccurrence.toolName)
  )
    throw new Error('native-atlas-current-tool-required');
  const parent = await captureNativeOriginalRequestBookendForProject({
    projectPath: ctx.projectDir,
    sessionId: ref.sessionId ?? ctx.sessionId,
    originalRequestId: ref.originalRequestId,
    toolOccurrence: ref.toolOccurrence,
  });
  parent.assertCurrent();
  ctx.abort.throwIfAborted();
  if (!readCurrentRootAtlasGate(ctx)) throw new Error('atlas-operation-root-gate-required');
  return parent;
}

/**
 * Safe 0-to-1 bootstrap execution when `maps/atlas.json` does not yet exist.
 * When invoked under a native turn, enforces EITHER a valid armed root Atlas gate
 * OR a live native parent bookend plus explicit Workbench execution authorization for
 * `maps/atlas.json` (never swallows gate errors and strictly rejects discussion mode);
 * rejects overwriting an existing valid workspace (`already-exists`).
 */
export async function handleAtlasBootstrapOperation(
  ctx: ToolHandlerContext,
): Promise<ToolExecuteResponse> {
  const parsed = atlasBootstrapWorkspaceParamsSchema.parse(ctx.params);
  ctx.abort.throwIfAborted();
  if (ctx.nativeTurnReference) {
    const ref = ctx.nativeTurnReference;
    if (
      !ref.originalRequestId ||
      !ref.toolOccurrence ||
      ref.toolOccurrence.toolName !== 'atlas_operation'
    ) {
      throw new Error('native-atlas-current-tool-required');
    }
    const rootGate = readCurrentRootAtlasGate(ctx);
    if (rootGate !== undefined) {
      const parent = await captureAtlasAgentOperationParent(ctx);
      parent.assertCurrent();
    } else {
      const parent = await captureNativeOriginalRequestBookendForProject({
        projectPath: ctx.projectDir,
        sessionId: ref.sessionId ?? ctx.sessionId,
        originalRequestId: ref.originalRequestId,
        toolOccurrence: ref.toolOccurrence,
      });
      parent.assertCurrent();
      ctx.abort.throwIfAborted();
      if (!nativeDialoguePorts.assertNativeWorkbenchEffect) {
        throw new Error('atlas-operation-root-gate-required');
      }
      await nativeDialoguePorts.assertNativeWorkbenchEffect({
        projectPath: ctx.projectDir,
        sessionId: ref.sessionId ?? ctx.sessionId,
        originalRequestId: ref.originalRequestId,
        effect: {
          taskId: ref.originalRequestId,
          toolId: 'atlas_operation',
          targets: [{ domain: 'file', id: 'maps/atlas.json' }],
        },
      });
      parent.assertCurrent();
    }
  }
  ctx.abort.throwIfAborted();
  const identity = resolveProjectWorkIdentity(ctx.projectDir);
  if (!identity.ok) {
    throw new Error(`atlas-bootstrap:work-${identity.errorKind}`);
  }
  const operationId =
    parsed.operationId ??
    (ctx.nativeTurnReference?.originalRequestId
      ? `atlas-bootstrap:${nativeSourceHash({ requestId: ctx.nativeTurnReference.originalRequestId, sessionId: ctx.sessionId })}`
      : 'op-bootstrap-workspace');
  const actorId = ctx.sessionId || 'atlas-agent';
  const result = await bootstrapAtlasWorkspace({
    projectPath: ctx.projectDir,
    projectId: identity.identity.registryId,
    actorId,
    actorKind: 'ai',
    operationId,
    title: parsed.title,
    domainId: parsed.domainId,
    frameId: parsed.frameId,
    mapId: parsed.mapId,
    layerId: parsed.layerId,
  });
  return {
    title: 'Atlas Bootstrap',
    output: stableStringify({
      status: result.status,
      revision: result.workspace.revision,
      projectId: result.workspace.projectId,
      domains: Object.keys(result.workspace.domains),
      maps: Object.keys(result.workspace.maps),
    }),
    metadata: {
      type: 'atlas-bootstrap-workspace',
      bootstrapStatus: result.status,
      revision: result.workspace.revision,
      ...(result.receipt ? { receipt: nativeSourceJson(result.receipt) } : {}),
    },
    ...(result.status === 'bootstrapped'
      ? effectApplied(ctx.nativeTurnReference?.toolOccurrence?.toolName ?? 'atlas_operation')
      : {}),
  };
}

export async function handleAtlasAgentOperation(
  ctx: ToolHandlerContext,
): Promise<ToolExecuteResponse> {
  const bootstrapParsed = atlasBootstrapWorkspaceParamsSchema.safeParse(ctx.params);
  if (bootstrapParsed.success) {
    if (ctx.nativeTurnReference && hasCurrentRootAtlasStep(ctx)) {
      const retained = await readAtlasAgentOperationResult(ctx);
      if (retained !== undefined) return retained;
    }
    return handleAtlasBootstrapOperation(ctx);
  }
  const retained = await readAtlasAgentOperationResult(ctx);
  if (retained !== undefined) return retained;
  const parent = await captureAtlasAgentOperationParent(ctx);
  const held = await ensureDialogueHost(ctx.projectDir);
  parent.assertCurrent();
  ctx.abort.throwIfAborted();
  return (await held.executeAtlasToolOperation(ctx)).response;
}
export function readAtlasAgentCapabilities(ctx: ToolHandlerContext) {
  return readHeldAtlasCapabilitiesForProject(ctx);
}
