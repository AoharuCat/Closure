import type {
  LocalRerankBackend,
  LocalRerankSession,
} from '@closure/shell-core/model/localReranker/types';
import type { DocumentParseRegionEmbeddingPort } from './documentParseRegion';
import type { EmbeddingResidency } from './owner/factory';
import type { IdleUnloadController } from '../../runtime/memorySlimming';

export interface RerankerIdleCoordinationHook {
  isBusy(): boolean;
  unloadForIdle(): Promise<void>;
}

function trackAsync<T>(controller: IdleUnloadController, work: () => Promise<T>): Promise<T> {
  const end = controller.beginActive();
  return work().finally(end);
}

/**
 * Wrap a `LocalRerankBackend` so every load/count/score call holds `activeCount > 0`
 * on the shared embedding utility-process idle controller.
 */
export function wrapRerankBackendWithIdleActivity(
  backend: LocalRerankBackend,
  controller: IdleUnloadController,
): LocalRerankBackend {
  return {
    async load(signal): Promise<LocalRerankSession> {
      const session = await trackAsync(controller, () => backend.load(signal));
      return {
        fingerprint: session.fingerprint,
        tokenizer: {
          count: (text, s) => trackAsync(controller, () => session.tokenizer.count(text, s)),
          countPair: (q, d, s) =>
            trackAsync(controller, () => session.tokenizer.countPair(q, d, s)),
        },
        score: (q, docs, s, obs) => trackAsync(controller, () => session.score(q, docs, s, obs)),
        dispose: (s) => trackAsync(controller, () => session.dispose(s)),
      };
    },
  };
}

/**
 * Wrap an `EmbeddingResidency`'s provider and image-decode ports with active call tracking
 * so idle auto-unload never interrupts in-flight embedding or image decode operations.
 */
export function wrapEmbeddingProviderWithIdleActivity(
  provider: EmbeddingResidency['provider'],
  controller: IdleUnloadController,
): EmbeddingResidency['provider'] {
  const wrappedEmbed = ((context, inputs, querySession) =>
    trackAsync(controller, () =>
      provider.embed(context as never, inputs, querySession),
    )) as EmbeddingResidency['provider']['embed'];
  return {
    get descriptor() {
      return provider.descriptor;
    },
    embed: wrappedEmbed,
  };
}

export function wrapDecodeImageWithIdleActivity(
  decodeImage: EmbeddingResidency['decodeImage'],
  controller: IdleUnloadController,
): EmbeddingResidency['decodeImage'] {
  return (context, bytes) => trackAsync(controller, () => decodeImage(context, bytes));
}

export function wrapDocumentParseRegionPortWithIdleActivity(
  port: DocumentParseRegionEmbeddingPort,
  controller: IdleUnloadController,
): DocumentParseRegionEmbeddingPort {
  return (context, input) => trackAsync(controller, () => port(context, input));
}
