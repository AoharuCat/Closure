import { reconcileVectorPayloads } from './vectorIntegration';
import { rebuildRegisteredVectorSources } from './vectorRebuild';
import {
  runWithEmbeddingSweepGate,
  isEmbeddingSweepInflight,
} from '@closure/storage-engine/db/embeddingSweepGate';
import { getLogger } from '@closure/shell-core/logger';
export { isEmbeddingSweepInflight };
/** Startup reuses the existing sweep owner and the same complete original-source boundary as a model/recipe change. */
export async function reconcileEmbeddingIndexOnStartup(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || isEmbeddingSweepInflight()) return;
  await runWithEmbeddingSweepGate(async () => {
    if (signal?.aborted) return;
    const deletion = await reconcileVectorPayloads();
    if (signal?.aborted) return;
    const report = await rebuildRegisteredVectorSources({ force: false, signal });
    getLogger().info(
      { report, deletion },
      'embedding reconcile completed its observations; gaps remain pending',
    );
  });
}
