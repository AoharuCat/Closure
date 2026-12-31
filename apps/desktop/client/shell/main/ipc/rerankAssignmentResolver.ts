import { captureRerankAssignmentFromDisk } from '@closure/shell-core/config/modelSidecarConfigs';

/** Main injects the getter of its existing sole resource service; Task11 owns execution. */
export function createRerankAssignmentResolver<P extends { readonly selectionRevision: string }>(
  currentProvider: () => P | undefined,
): <I extends object>(
  identity: I,
) => { provider: P; context: I & { selectionRevision: string } } | null {
  return (identity) => {
    const assignment = captureRerankAssignmentFromDisk();
    if (assignment.backend === 'remote') return null;
    const provider = currentProvider();
    if (!provider) throw new Error('selected-local-reranker-unavailable');
    return { provider, context: { ...identity, selectionRevision: provider.selectionRevision } };
  };
}
