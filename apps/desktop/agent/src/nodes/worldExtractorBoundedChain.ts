import type { WorldPatchAxis } from '@closure/shared-contracts';
import type { AgentNode, ChainNodeDef, NodeResult } from '../contracts/run';
import { isAbortError, type LlmNodeDeps } from './llm-node';
import { currentNativeChapterOperation } from './native-chapter-operation';
import { createWorldExtractorNode, runWorldExtractorsBounded } from './world-extractor-node';

export const WORLD_EXTRACTION_AXES: readonly WorldPatchAxis[] = [
  'physical',
  'cognitive',
  'emotional',
  'relational',
  'factional',
];

export const BOUNDED_WORLD_EXTRACTOR_CONCURRENCY = 3;

export function buildBoundedWorldExtractorChainNodes(input: {
  readonly llmDeps: LlmNodeDeps;
  readonly streamWrap: (nodeId: string, role: string, deps: LlmNodeDeps) => LlmNodeDeps;
  readonly maxConcurrency?: number;
}): ChainNodeDef[] {
  const { llmDeps, streamWrap, maxConcurrency = BOUNDED_WORLD_EXTRACTOR_CONCURRENCY } = input;
  const rawAxisNodes = WORLD_EXTRACTION_AXES.map((axis) => {
    const id = `world-extractor-${axis}`;
    return {
      axis,
      id,
      node: createWorldExtractorNode(axis, streamWrap(id, `event-extractor-${axis}`, llmDeps)),
    };
  });
  const prefetchedByRun = new Map<
    string,
    Map<WorldPatchAxis, { result?: NodeResult; error?: unknown }>
  >();

  return rawAxisNodes.map(({ axis, id, node }, idx) => ({
    id,
    node: {
      contract: node.contract,
      async run(runInput) {
        if (currentNativeChapterOperation()) return node.run(runInput);
        const runId = runInput.run.runId;
        if (idx === 0) {
          const batchMap = new Map<WorldPatchAxis, { result?: NodeResult; error?: unknown }>();
          prefetchedByRun.set(runId, batchMap);
          try {
            const safeNodes = rawAxisNodes.map((entry) => ({
              axis: entry.axis,
              node: {
                contract: entry.node.contract,
                run: async (nodeInput: Parameters<AgentNode['run']>[0]): Promise<NodeResult> => {
                  try {
                    const res = await entry.node.run(nodeInput);
                    batchMap.set(entry.axis, { result: res });
                    return res;
                  } catch (err) {
                    if (isAbortError(err)) throw err;
                    batchMap.set(entry.axis, { error: err });
                    return { stateKey: `world_events.${entry.axis}`, artifact: null };
                  }
                },
              },
            }));
            await runWorldExtractorsBounded(safeNodes, runInput, {
              maxConcurrency,
              signal: llmDeps.signal,
            });
          } catch (err) {
            prefetchedByRun.delete(runId);
            throw err;
          }
        }
        const batchMap = prefetchedByRun.get(runId);
        const entry = batchMap?.get(axis);
        if (entry && batchMap) {
          batchMap.delete(axis);
          if (batchMap.size === 0) prefetchedByRun.delete(runId);
          if ('error' in entry) {
            prefetchedByRun.delete(runId);
            throw entry.error;
          }
          return entry.result!;
        }
        return node.run(runInput);
      },
    },
  }));
}
