import { readContextQuestionRefSchema, type NativeReadContext } from '@closure/shared-contracts';

/** An exact original locator, never an authority or serialized read scope. */
export interface GraphSelectionOriginalLocator {
  conversationId: string;
  actionEntryId: string;
  contextSha256: string;
}

export const GRAPH_SELECTION_REQUEST_PREFIX = 'graph-selection:';
export const GRAPH_SELECTION_PROJECTION_PREFIX = 'graph-selected-original:';

export function graphSelectionProjection(context: NativeReadContext): string | undefined {
  if (
    context.provenance.source !== 'character-graph' ||
    !context.originalRequestId.startsWith(GRAPH_SELECTION_REQUEST_PREFIX)
  )
    return undefined;
  return `${GRAPH_SELECTION_PROJECTION_PREFIX}${context.provenance.conversationId}:${context.provenance.actionEntryId}:${context.contextSha256}`;
}

export function parseGraphSelectionProjection(value: string): GraphSelectionOriginalLocator {
  const match = /^graph-selected-original:([0-9]+):([0-9]+):([a-f0-9]{64})$/.exec(value);
  if (!match) throw new Error('character-graph:selection-original-locator-invalid');
  return {
    conversationId: readContextQuestionRefSchema.shape.conversationId.parse(match[1]),
    actionEntryId: readContextQuestionRefSchema.shape.entryId.parse(match[2]),
    contextSha256: match[3],
  };
}
