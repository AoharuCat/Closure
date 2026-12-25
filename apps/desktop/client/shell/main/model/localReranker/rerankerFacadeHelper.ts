import { existsSync } from 'node:fs';
import path from 'node:path';
import type { ArtifactStoreOptions } from '@closure/pi-runtime-host/model/localEmbedding/artifactStore';
import type { EmbeddingSettings } from '../embeddingSettings';
import { GTE_FILES } from '@closure/pi-runtime-host/model/localReranker/catalog';
import type { LocalRerankerProvider } from '@closure/pi-runtime-host/model/localReranker/provider';
import {
  LocalRerankCleanupError,
  type LocalRerankSession,
  type RerankIdentity,
} from '@closure/shell-core/model/localReranker/types';

export function hasRerankerFilesOnDiskSync(packageRoot: string, writableRoot: string): boolean {
  const hasAll = (root: string): boolean => {
    try {
      return GTE_FILES.every((file) => existsSync(path.join(root, file.path)));
    } catch {
      return false;
    }
  };
  return hasAll(packageRoot) || hasAll(writableRoot);
}

export interface RerankerAutoEnablePort {
  shouldAutoEnable(): boolean;
  isBoundLocal(): boolean;
  bindAutoLocal(): void;
  clearAutoLocal(): void;
}

export interface RerankerResourcesOptions {
  core: Pick<
    EmbeddingSettings,
    'sharedLocalResources' | 'acquireLocalRerankBackend' | 'inspectLocalRerankRuntime'
  >;
  packageRoot: string;
  writableRoot: string;
  offline: boolean;
  request?: ArtifactStoreOptions['request'];
  autoEnablePort?: RerankerAutoEnablePort;
}

export interface CallableRerankerFacadeEntry {
  provider?: LocalRerankerProvider;
  proxy: LocalRerankerProvider;
  invalidated: boolean;
}

export function extractRerankerErrorCode(error: unknown): string {
  if (error instanceof LocalRerankCleanupError) return 'disposal-failed';
  return error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[\w/-]+$/.test(error.code)
    ? error.code
    : 'reranker-resource-failed';
}

export function createStandbyRerankerFacade(input: {
  readonly selectionRevision: string;
  readonly getLoadedProvider: () => LocalRerankerProvider | undefined;
  readonly ensureLoadedForCall: (signal?: AbortSignal) => Promise<LocalRerankerProvider>;
  readonly getCurrentProviderRef: () => LocalRerankerProvider | undefined;
  readonly onTrackCall: <T>(work: () => Promise<T>) => Promise<T>;
  readonly onFacadeUnloaded: (entry: CallableRerankerFacadeEntry) => void;
}): CallableRerankerFacadeEntry {
  const entry: CallableRerankerFacadeEntry = {
    invalidated: false,
    proxy: undefined as unknown as LocalRerankerProvider,
  };
  const resolveReal = async (
    context: RerankIdentity,
  ): Promise<{ provider: LocalRerankerProvider; forwarded: RerankIdentity }> => {
    if (entry.invalidated || context.selectionRevision !== input.selectionRevision) {
      throw new Error('Reranker selection changed');
    }
    context.signal?.throwIfAborted();
    const live = input.getLoadedProvider();
    if (entry.provider && live === entry.provider) {
      return {
        provider: entry.provider,
        forwarded: { ...context, selectionRevision: entry.provider.selectionRevision },
      };
    }
    const real = await input.ensureLoadedForCall(context.signal);
    if (entry.invalidated || input.getCurrentProviderRef() !== real) {
      throw new Error('Reranker selection changed');
    }
    entry.provider = real;
    return {
      provider: real,
      forwarded: { ...context, selectionRevision: real.selectionRevision },
    };
  };
  const facade = {
    selectionRevision: input.selectionRevision,
    prepare: (context: RerankIdentity): Promise<LocalRerankSession> =>
      input.onTrackCall(async () => {
        const { provider, forwarded } = await resolveReal(context);
        return provider.prepare(forwarded);
      }),
    score: (
      context: RerankIdentity,
      query: string,
      documents: readonly string[],
      onDispatch?: () => void,
      onReturned?: (count: number) => void,
    ): Promise<number[]> =>
      input.onTrackCall(async () => {
        const { provider, forwarded } = await resolveReal(context);
        return provider.score(forwarded, query, documents, onDispatch, onReturned);
      }),
    withSession: <T>(
      context: RerankIdentity,
      work: (session: LocalRerankSession, signal: AbortSignal) => Promise<T>,
    ): Promise<T> =>
      input.onTrackCall(async () => {
        const { provider, forwarded } = await resolveReal(context);
        return provider.withSession(forwarded, work);
      }),
    unload: async (): Promise<void> => {
      entry.invalidated = true;
      input.onFacadeUnloaded(entry);
      if (entry.provider) await entry.provider.unload();
    },
  };
  entry.proxy = facade as unknown as LocalRerankerProvider;
  return entry;
}
