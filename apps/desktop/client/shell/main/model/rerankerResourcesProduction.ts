import { app } from 'electron';
import path from 'node:path';
import { readRedactedModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { updateModelConfigFromMain } from '../config/modelConfigWriters';
import { RERANK_ARTIFACT_ID } from '@closure/pi-runtime-host/model/localEmbedding/artifactStore';
import type { EmbeddingSettings } from './embeddingSettings';
import { RerankerResources } from './rerankerResources';
import { resolveRuntimeResourcesRoot } from '@closure/pi-runtime-host/model/devRuntimeResourcesRoot';

/** Fixed trusted Main roots shared by the Core bootstrap and resource facade. */
export function productionRerankerRoots(): { packageRoot: string; writableRoot: string } {
  const resourcesRoot = resolveRuntimeResourcesRoot();
  return {
    packageRoot: path.join(resourcesRoot, 'local-embedding', 'reranker'),
    writableRoot: path.join(
      app.getPath('userData'),
      'local-embedding',
      'reranker',
      RERANK_ARTIFACT_ID,
    ),
  };
}
export function createProductionRerankerResources(core: EmbeddingSettings): RerankerResources {
  // Explicit requests may download from the locked catalog. Local inference stays offline.
  const service = new RerankerResources({
    core,
    ...productionRerankerRoots(),
    offline: false,
    autoEnablePort: {
      shouldAutoEnable: () => {
        const cfg = readRedactedModelConfigFromDisk();
        return cfg.rerankBackend === undefined && !cfg.rerankModel;
      },
      isBoundLocal: () => readRedactedModelConfigFromDisk().rerankBackend === 'local',
      bindAutoLocal: () => {
        updateModelConfigFromMain((current) =>
          current.rerankBackend === undefined && !current.rerankModel
            ? { ...current, rerankBackend: 'local' }
            : current,
        );
      },
      clearAutoLocal: () => {
        updateModelConfigFromMain((current) =>
          current.rerankBackend === 'local' && !current.rerankModel
            ? { ...current, rerankBackend: undefined }
            : current,
        );
      },
    },
  });
  core.attachRerankerIdleHook?.({
    isBusy: () => service.isIdleUnloadBlocked(),
    unloadForIdle: () => service.unloadForIdle(),
  });
  core.onAfterStartup(() => service.restoreStartup());
  return service;
}
