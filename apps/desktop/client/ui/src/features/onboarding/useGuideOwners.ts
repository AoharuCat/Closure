import { useEffect, useState } from 'react';
import type {
  CliDiscoveryResult,
  GuideOwnerRead,
  LocalLlamaResourceStatus,
  ModelConfig,
} from '@closure/shared-contracts';
import {
  readGuideImageTargets,
  readGuideLocalLlama,
  readGuideModelConfig,
  readGuideParser,
  readGuideProjectCount,
} from '../../shared/api/onboarding';
import { discoverCliProvider } from '../../shared/api/cliBridge';
import { readEmbeddingSettings, onEmbeddingSettingsChanged } from '../../shared/api/localEmbedding';
import {
  readRerankerResources,
  onRerankerResourcesChanged,
} from '../../shared/api/rerankerResources';
import { onLocalLlamaProgress } from '../../shared/api/localLlamaResources';
import { chatGPTApi } from '../../shared/api/chatgpt';
import type { GuideOwners } from './readiness';

const loading: GuideOwnerRead<never> = { state: 'loading' };
const initial: GuideOwners = {
  models: loading,
  chatGPT: loading,
  antigravityCli: loading,
  claudeCli: loading,
  embedding: loading,
  reranker: loading,
  localLlama: loading,
  parser: loading,
  images: loading,
  projects: loading,
};

function subscribeLocalLlamaOwner(listener: (value: LocalLlamaResourceStatus) => void): () => void {
  return onLocalLlamaProgress((progress) => {
    void readGuideLocalLlama()
      .then((status) => {
        listener({
          ...status,
          state: progress.state,
          receivedBytes: progress.receivedBytes,
          totalBytes: progress.totalBytes ?? status.totalBytes,
          ...(progress.error ? { error: progress.error } : {}),
        });
      })
      .catch(() => {});
  });
}

async function readGuideCliDiscovery(
  protocol: 'antigravity-cli' | 'claude-code-cli',
): Promise<CliDiscoveryResult> {
  let savedCli: ModelConfig['keys'][number] | undefined;
  try {
    const config = await readGuideModelConfig();
    savedCli = config.keys.find((key) => key.protocol === protocol);
  } catch {
    // Fall back to default PATH probing when saved model config cannot be read.
  }
  return discoverCliProvider({
    protocol,
    ...(savedCli?.cliExecutable?.trim() ? { executable: savedCli.cliExecutable.trim() } : {}),
    ...(savedCli?.cliConfigRef?.trim() ? { configRef: savedCli.cliConfigRef.trim() } : {}),
  });
}

/** Ephemeral projections; reopening/returning from settings rereads each authority. */
export function useGuideOwners(active: boolean, refresh: number) {
  const [owners, setOwners] = useState<GuideOwners>(initial);
  useEffect(() => {
    if (!active) return;
    let live = true;
    const unsubscribers: (() => void)[] = [];
    function observe<K extends keyof GuideOwners, T>(
      key: K,
      read: () => Promise<T>,
      subscribe?: (listener: (value: T) => void) => () => void,
    ) {
      let eventVersion = 0;
      const publish = (value: GuideOwnerRead<T>) => {
        if (live) setOwners((previous) => ({ ...previous, [key]: value }));
      };
      publish({ state: 'loading' });
      if (subscribe) {
        try {
          unsubscribers.push(
            subscribe((value) => {
              eventVersion++;
              publish({ state: 'available', value });
            }),
          );
        } catch {
          publish({ state: 'unavailable', reason: 'subscription-unavailable' });
        }
      }
      const version = eventVersion;
      void Promise.resolve()
        .then(read)
        .then(
          (value) => {
            if (eventVersion === version) publish({ state: 'available', value });
          },
          () => {
            if (eventVersion === version) publish({ state: 'unavailable', reason: 'read-failed' });
          },
        );
    }
    observe('models', readGuideModelConfig);
    observe('projects', readGuideProjectCount);
    observe('antigravityCli', () => readGuideCliDiscovery('antigravity-cli'));
    observe('claudeCli', () => readGuideCliDiscovery('claude-code-cli'));
    observe('parser', readGuideParser);
    observe('images', readGuideImageTargets);
    observe('embedding', readEmbeddingSettings, onEmbeddingSettingsChanged);
    observe('reranker', readRerankerResources, onRerankerResourcesChanged);
    observe('localLlama', readGuideLocalLlama, subscribeLocalLlamaOwner);
    observe('chatGPT', async () => {
      const result = await chatGPTApi.getChatGPTSnapshot();
      if (!result.ok) throw new Error(result.error);
      return result.snapshot;
    });
    return () => {
      live = false;
      unsubscribers.forEach((unsubscribe) => unsubscribe());
    };
  }, [active, refresh]);
  return owners;
}
