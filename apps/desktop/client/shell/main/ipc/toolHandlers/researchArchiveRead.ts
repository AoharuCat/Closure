import { currentNativeChapterOperation } from '@closure/desktop-agent';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { bindNativeResearchQueryResult } from '@closure/pi-runtime-host/runtime/piDurable/nativeResearchManifest';
import type { ToolHandlerContext, ToolExecuteResponse } from './types';

/** Called only by the actual qualified read producer, with its real synchronous
 * final guard. Metadata is a locator; only this callback supplies a live guard. */
export function researchArchiveRead(
  ctx: ToolHandlerContext,
  toolId: string,
  result: ToolExecuteResponse,
  recipe: string,
  basis: unknown,
  assertCurrent: () => void,
  canDeliver?: (response: ToolExecuteResponse) => boolean,
): ToolExecuteResponse {
  assertCurrent();
  const previous = ctx.assertSourceOccurrenceDelivery;
  ctx.assertSourceOccurrenceDelivery = () => {
    previous?.();
    assertCurrent();
  };
  const hash = (value: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(value)));
  const proof = {
    version: 1 as const,
    toolId,
    recipe,
    paramsSha256: hash(ctx.params),
    basisSha256: hash(basis),
    responseSha256: hash(result.output),
  };
  const metadata = { ...result.metadata };
  if (metadata.budget && typeof metadata.budget === 'object' && !Array.isArray(metadata.budget))
    metadata.budget = { ...metadata.budget };
  const response = { ...result, metadata: { ...metadata, researchArchiveRead: proof } };
  if (canDeliver && !canDeliver(response)) {
    currentNativeChapterOperation()?.recordUnqualifiedResearchArchiveInput();
    return result;
  }
  bindNativeResearchQueryResult(toolId, ctx.params, response, assertCurrent);
  currentNativeChapterOperation()?.recordResearchArchiveRead(
    { toolId, params: ctx.params, proof },
    assertCurrent,
    response,
  );
  return response;
}
