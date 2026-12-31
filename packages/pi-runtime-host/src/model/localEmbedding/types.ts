import type { LocalResourcePriority } from '@closure/shell-core/core/localResources';
import type { PiNativeGlobalMaterialScope } from '@closure/shared-contracts';
import type { RetainedDocumentParseRegionSource } from './documentParseRegion';

export type EmbeddingDimension = 128 | 256 | 512 | 768;
export const MAX_IMAGE_ASSET_BYTES = 25 * 1024 * 1024;
/** Source decode policy; the model's processor remains separately bound by its recipe. */
export const IMAGE_ASSET_PREPROCESSING =
  'sharp:first-frame:limit2048x2048:auto-orient:srgb:flatten-white:rgb8:v1';
export interface DecodedImage {
  width: number;
  height: number;
  rgb: Uint8Array;
}
/** Main-only consumer ownership after the worker's physical decode acknowledgement. */
export interface DecodedImageLease extends DecodedImage {
  assertCurrent(): void;
  release(): void;
}
export interface RuntimeBuild {
  transformers: '4.3.2';
  ort: '1.31.1';
  platform: 'win32' | 'linux' | 'darwin';
  arch: 'x64' | 'arm64';
  /** Supplied by the existing trusted runtime/import admission owner for its actual
   * admitted payload. Never accept a renderer declaration as hash verification. */
  nativePayloadSha256: string;
  provider: 'cpu';
}
export interface LocalEmbeddingSelection {
  mode: 'local';
  selectionRevision: string;
  dimension: EmbeddingDimension;
  build: RuntimeBuild;
}
export interface EmbeddingRequestContext {
  projectId: string;
  requestId: string;
  logicalQueryId: string;
  indexGeneration: string;
  selectionRevision: string;
  priority: LocalResourcePriority;
  signal?: AbortSignal;
  /** Main-only witness, retained for parsed-region requests. Never serialized. */
  assertCurrent?(): void;
}
export interface GlobalEmbeddingRequestContext
  extends Omit<EmbeddingRequestContext, 'projectId' | 'assertCurrent'> {
  projectId?: never;
  namespace: PiNativeGlobalMaterialScope;
  /** The actual native owner's live witness, not permission inferred from the DTO. */
  assertCurrent(): void;
}
export type ScopedEmbeddingRequestContext = EmbeddingRequestContext | GlobalEmbeddingRequestContext;
export type EmbeddingScope =
  | { projectId: string; namespace?: never }
  | { projectId?: never; namespace: PiNativeGlobalMaterialScope };
export interface PixelSource {
  projectId: string;
  assetId: string;
  sourceRevision: string;
  /** The existing parser/source owner supplies these; this reference grants no publication permission. */
  page?: { materialId: string; pageNumber: number; parserRevision: string };
}
export type EmbeddingInput =
  | { kind: 'query'; text: string }
  | { kind: 'document'; title: string; text: string }
  | {
      kind: 'image' | 'pdf-page';
      source: PixelSource;
      width: number;
      height: number;
      rgb: Uint8Array;
    }
  | {
      kind: 'extracted-region';
      source: RetainedDocumentParseRegionSource;
      width: number;
      height: number;
      rgb: Uint8Array;
    };
export interface EmbeddingRecipe {
  id: string;
  artifactId: string;
  model: string;
  revision: string;
  dimension: EmbeddingDimension;
  build: Readonly<RuntimeBuild>;
}
export interface EmbeddingResult {
  projectId: string;
  requestId: string;
  indexGeneration: string;
  selectionRevision: string;
  epoch: number;
  recipe: EmbeddingRecipe;
  inputs: Array<{
    kind: EmbeddingInput['kind'];
    source?: PixelSource | RetainedDocumentParseRegionSource;
  }>;
  vectors: number[][];
  usage: { kind: 'local'; providerTokens: 'unknown' };
}
export interface GlobalEmbeddingResult extends Omit<EmbeddingResult, 'projectId'> {
  projectId?: never;
  namespace: PiNativeGlobalMaterialScope;
}
export type ScopedEmbeddingResult = EmbeddingResult | GlobalEmbeddingResult;
export type GlobalMaterialEmbeddingPort = (
  context: GlobalEmbeddingRequestContext,
  inputs: readonly EmbeddingInput[],
) => Promise<GlobalEmbeddingResult>;
export interface BackendSession {
  readonly runtimeBuild?: Readonly<RuntimeBuild>;
  readonly qualificationError?: unknown;
  infer(inputs: readonly EmbeddingInput[], signal: AbortSignal): Promise<number[][]>;
  dispose(): Promise<void>;
}
export interface EmbeddingBackend {
  load(directory: string, recipe: EmbeddingRecipe, signal: AbortSignal): Promise<BackendSession>;
}
export class LocalEmbeddingError extends Error {
  constructor(
    readonly code:
      | 'unavailable'
      | 'selection-changed'
      | 'invalid-input'
      | 'invalid-vector'
      | 'artifact-invalid'
      | 'runtime-failed'
      | 'disposal-failed'
      | 'fresh-process-required',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'LocalEmbeddingError';
  }
}
