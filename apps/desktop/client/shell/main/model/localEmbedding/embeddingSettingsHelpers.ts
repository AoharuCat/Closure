import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type {
  EmbeddingSettingsStatus,
  ModelConfig,
  ResolvedModel,
} from '@closure/shared-contracts';
import type { DocumentParseIndexRead } from '../../db/documentParseIndexConsumer';
import type { TargetVectorGeneration, VectorIntegrationOwner } from '../../db/vectorIntegration';
import type { LocalResources } from '@closure/shell-core/core/localResources';
import type {
  CapturedGlobalMaterialAuthorization,
  GlobalMaterialOwnerRuntime,
} from '../../runtime/piDurable/globalMaterialOwner';
import { resolveEmbeddingModel } from '../../ipc/modelGatewayIpc';
import {
  ARTIFACT_FILES,
  ARTIFACT_ID,
  MODEL,
  REVISION,
} from '@closure/storage-engine/model/localEmbedding/catalog';
import { embeddingRuntimeCatalog } from '@closure/pi-runtime-host/model/localEmbedding/owner/admission';
import type { EmbeddingResidency } from '@closure/pi-runtime-host/model/localEmbedding/owner/factory';
import type { ResidencyOwner } from '@closure/pi-runtime-host/model/localEmbedding/owner/lifecycle';
import type { UtilityLauncher } from '@closure/pi-runtime-host/model/localEmbedding/owner/transports';

export function buildEmbeddingSettingsSnapshot(input: {
  backend: 'local' | 'remote';
  selectionRevision: string;
  activeOwner: VectorIntegrationOwner | undefined;
  nativeCleanup: boolean;
  activation: EmbeddingSettingsStatus['activation'];
  artifacts: EmbeddingSettingsStatus['artifacts'];
  runtime: EmbeddingSettingsStatus['runtime'];
  failed: boolean;
  stopped: boolean;
  vectorIntegrationAvailable: boolean;
}): EmbeddingSettingsStatus {
  const catalog = embeddingRuntimeCatalog();
  return {
    backend: input.backend,
    selectionRevision: input.selectionRevision,
    activeBackend: input.activeOwner
      ? input.activeOwner.provider.descriptor.mode === 'remote'
        ? 'remote'
        : 'local'
      : null,
    activeSelectionRevision: input.activeOwner?.selectionRevision ?? null,
    activation: input.nativeCleanup
      ? { phase: 'cleanup-failed', errorCode: 'embedding-retirement-failed' }
      : { ...input.activation },
    catalog: {
      id: ARTIFACT_ID,
      model: MODEL,
      revision: REVISION,
      totalFiles: ARTIFACT_FILES.length,
      totalBytes: ARTIFACT_FILES.reduce((sum, file) => sum + file.size, 0),
      supported: !!catalog && catalog.files.length > 0 && catalog.missingArtifacts.length === 0,
    },
    artifacts: { ...input.artifacts },
    runtime: input.nativeCleanup
      ? { phase: 'failed', errorCode: 'embedding-retirement-failed' }
      : input.failed
        ? { phase: 'failed', errorCode: 'fresh-process-required' }
        : { ...input.runtime },
    vectorAdmission:
      !input.nativeCleanup && !input.failed && !input.stopped && input.vectorIntegrationAvailable,
  };
}

export interface EmbeddingSelection {
  backend: 'local' | 'remote';
  model: ResolvedModel | null;
  fingerprint: string;
}

export interface LocalCandidate {
  owner: ResidencyOwner<EmbeddingResidency>;
  interruptOpening(): Promise<void>;
  unload(): Promise<void>;
}

export interface TargetTransition {
  owner: VectorIntegrationOwner;
  handle: TargetVectorGeneration;
  selection: EmbeddingSelection;
  local: LocalCandidate | undefined;
  signal: AbortSignal;
  committed: boolean;
  disposal?: Promise<void>;
  closeNativeAction?: () => Promise<void>;
}

export interface EmbeddingNativeCleanup {
  readonly error: unknown;
  readonly conversationId: string;
  reconcile(): Promise<void>;
}

export interface NativeCleanupTransition {
  owner: VectorIntegrationOwner;
  epoch: number;
  publishedOwner: VectorIntegrationOwner | undefined;
  cleanup: EmbeddingNativeCleanup;
  revoked: boolean;
  flight?: Promise<void>;
  failure?: AggregateError;
}

export type PreparedEmbeddingVector =
  | { kind: 'generation'; handle: TargetVectorGeneration; closeNativeAction?: () => Promise<void> }
  | { kind: 'initial-provider'; owner: VectorIntegrationOwner }
  | { kind: 'native-cleanup'; cleanup: EmbeddingNativeCleanup };

export type EmbeddingActivationPurpose = 'startup' | 'selection';

export interface EmbeddingGlobalIndexCapture {
  readonly owner: Pick<GlobalMaterialOwnerRuntime, 'readDerivedIndexInventory'>;
  readonly capture: CapturedGlobalMaterialAuthorization;
  assertCurrent(): void;
}

export interface EmbeddingSettingsOptions {
  packageRoot: string;
  writableRoot: string;
  runtimeDirectory: string;
  rerankerWritableRoot?: string;
  workerEntry: string;
  vectorDirectory: string;
  resources: LocalResources;
  documentParseIndexRead?: DocumentParseIndexRead;
  indexDocumentParseArtifact?: VectorIntegrationOwner['indexDocumentParseArtifact'];
  utility: UtilityLauncher;
  readConfig(): ModelConfig;
  retireVector(owner: VectorIntegrationOwner): Promise<void>;
  prepareVector(
    owner: VectorIntegrationOwner,
    signal: AbortSignal,
    purpose: EmbeddingActivationPurpose,
    capture?: EmbeddingGlobalIndexCapture,
  ): PreparedEmbeddingVector | Promise<PreparedEmbeddingVector>;
  publishedVectorOwner(): VectorIntegrationOwner | undefined;
  defaultLocalWhenUnconfigured?: boolean;
  persistDefaultLocalBackend?: () => void;
  idleUnloadMs?: number;
  now?: () => number;
}

export function extractEmbeddingErrorCode(error: unknown): string {
  return error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[a-zA-Z0-9/-]+$/.test(error.code)
    ? error.code
    : 'embedding-operation-failed';
}

export function hasLocalEmbeddingArtifactsOnDisk(
  artifactPhase: string,
  packageRoot: string,
  writableRoot: string,
): boolean {
  if (artifactPhase === 'downloaded') return true;
  const catalog = embeddingRuntimeCatalog();
  if (!catalog || !catalog.files.length || catalog.missingArtifacts.length > 0) return false;
  const hasAllFiles = (root: string) =>
    Boolean(root) && ARTIFACT_FILES.every((file) => existsSync(path.join(root, file.path)));
  return hasAllFiles(packageRoot) || hasAllFiles(writableRoot);
}

export function computeEmbeddingSelection(
  config: ModelConfig,
  autoLocal: boolean,
): EmbeddingSelection {
  const backend = config.embeddingBackend ?? (autoLocal ? 'local' : 'remote');
  const model = backend === 'remote' ? resolveEmbeddingModel(config) : null;
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        backend,
        model,
        ...(backend === 'local' ? { artifactId: ARTIFACT_ID, dimension: 768 } : {}),
      }),
    )
    .digest('hex');
  return { backend, model, fingerprint };
}

export function awaitPromiseWithAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () =>
      reject(signal.reason ?? Object.assign(new Error('Aborted'), { code: 'selection-changed' }));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}
