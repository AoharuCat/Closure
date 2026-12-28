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

const SHARED_CARRIER_TRANSITION_MESSAGES = new Set<string>([
  'Embedding carrier is opening or retiring',
  'Embedding activation owns carrier creation',
  'Shared runtime carrier changed',
  'Shared carrier changed',
]);

export function isSharedCarrierTransitionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (
    'transientCarrierContention' in error &&
    (error as { transientCarrierContention?: unknown }).transientCarrierContention === true
  ) {
    return true;
  }
  return error instanceof Error && SHARED_CARRIER_TRANSITION_MESSAGES.has(error.message);
}

export function computeRerankerSnapshotErrorAndState(input: {
  failure: string | undefined;
  activeAction: 'inspect' | 'download' | 'load' | 'unload' | undefined;
  artifactsPhase: string;
  artifactsErrorCode: string | null | undefined;
  current: boolean;
  phase: 'idle' | 'loading' | 'unloading';
  loaded: boolean;
  files: string;
}): {
  error: string | undefined;
  state: 'checking' | 'missing' | 'downloading' | 'ready' | 'loading' | 'loaded' | 'error';
} {
  const error =
    input.failure ??
    (!input.activeAction && input.artifactsPhase === 'failed'
      ? (input.artifactsErrorCode ?? 'artifact-operation-failed')
      : undefined) ??
    (!input.current ? 'shared-runtime-retired' : undefined);
  if (error) return { error, state: 'error' };
  if (input.phase === 'loading') return { error, state: 'loading' };
  if (input.phase === 'unloading') return { error, state: 'checking' };
  if (input.artifactsPhase === 'downloading') return { error, state: 'downloading' };
  if (input.artifactsPhase === 'verifying') return { error, state: 'checking' };
  if (input.activeAction === 'download') {
    return { error, state: input.artifactsPhase === 'downloaded' ? 'checking' : 'downloading' };
  }
  if (input.artifactsPhase === 'unknown' || input.artifactsPhase === 'verification-required') {
    return { error, state: 'checking' };
  }
  if (input.activeAction === 'inspect') return { error, state: 'checking' };
  if (input.activeAction === 'load') return { error, state: 'loading' };
  if (input.loaded && input.current) return { error, state: 'loaded' };
  if (input.artifactsPhase === 'downloaded') return { error, state: 'ready' };
  return { error, state: input.files === 'missing' ? 'missing' : 'checking' };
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
