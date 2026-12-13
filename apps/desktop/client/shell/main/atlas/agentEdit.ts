import type { ToolHandlerContext, ToolExecuteResponse } from '../ipc/toolHandlers/types';
import {
  captureNativeOriginalRequestBookendForProject,
  ensureDialogueHost,
  readHeldAtlasToolChangeForProject,
} from '../runtime/piDurable/dialogueHostRegistry';
import { atlasAgentParamsSchema, atlasBootstrapWorkspaceParamsSchema } from './agentActions';

/** A stored result is evidence, not admission for another write. */
export async function readAtlasAgentEditResult(
  ctx: ToolHandlerContext,
): Promise<ToolExecuteResponse | undefined> {
  ctx.abort.throwIfAborted();
  const ref = ctx.nativeTurnReference;
  if (!ref?.originalRequestId || ref.toolOccurrence?.toolName !== 'atlas_edit')
    throw new Error('atlas-edit-current-native-tool-required');
  const result = await readHeldAtlasToolChangeForProject(ctx);
  return result?.response;
}

/** Held-only preflight, before the generic workbench path can open an owner. */
export async function captureAtlasAgentEditParent(ctx: ToolHandlerContext) {
  ctx.abort.throwIfAborted();
  const ref = ctx.nativeTurnReference;
  if (!ref?.originalRequestId || ref.toolOccurrence?.toolName !== 'atlas_edit')
    throw new Error('atlas-edit-current-native-tool-required');
  const parent = await captureNativeOriginalRequestBookendForProject({
    projectPath: ctx.projectDir,
    sessionId: ref.sessionId ?? ctx.sessionId,
    originalRequestId: ref.originalRequestId,
    toolOccurrence: ref.toolOccurrence,
  });
  ctx.abort.throwIfAborted();
  parent.assertCurrent();
  return parent;
}

/** The actual Host/writer owns approval, replacement, receipt and uncertainty (supports both `design_revision` and `story_change`). */
export async function handleAtlasAgentEdit(ctx: ToolHandlerContext): Promise<ToolExecuteResponse> {
  if (atlasBootstrapWorkspaceParamsSchema.safeParse(ctx.params).success) {
    throw new Error('atlas-edit-use-atlas-operation-for-bootstrap');
  }
  atlasAgentParamsSchema.parse(ctx.params);
  const parent = await captureAtlasAgentEditParent(ctx);
  const heldHost = await ensureDialogueHost(ctx.projectDir);
  ctx.abort.throwIfAborted();
  parent.assertCurrent();
  const result = await heldHost.executeAtlasToolChange(ctx);
  return result.response;
}
