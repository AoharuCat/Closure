import { createHash } from 'node:crypto';
import { ARTIFACT_FILES, ARTIFACT_ID, MODEL, REVISION } from './catalog';
import {
  LocalEmbeddingError,
  type EmbeddingInput,
  type EmbeddingRecipe,
  type LocalEmbeddingSelection,
  type EmbeddingRequestContext,
} from './types';
import type { ScopedEmbeddingRequestContext } from './types';
import { embeddingScope, assertEmbeddingContextCurrent } from './scope';
import { assertRegionSource } from './documentParseRegion';

export const MAX_TOKENS = 8192;
export const MAX_BATCH = 8;
export const MAX_RGB_PIXELS = 2048 * 2048;
export const MAX_TEXT_BYTES = 128 * 1024;
export const MAX_RETAINED_RGB_BYTES = MAX_BATCH * MAX_RGB_PIXELS * 3;
export const EMBEDDING_POLICY = Object.freeze({
  semanticFamily: 'embeddinggemma2-search-query-document-v1',
  queryPrefix: 'task: search result | query: ',
  documentTitlePrefix: 'title: ',
  documentTextSeparator: ' | text: ',
  untitled: 'none',
  nativeDimension: 768,
  pooling: 'mean',
  normalize: 'L2',
  mrl: 'leading-dimensions-then-L2',
  dimensions: Object.freeze([128, 256, 512, 768]),
  maxTokens: MAX_TOKENS,
  overflow: 'reject',
  maxBatch: MAX_BATCH,
  maxRgbPixels: MAX_RGB_PIXELS,
  maxTextBytes: MAX_TEXT_BYTES,
  imageChannels: 3,
  imagesPerSample: 1,
  maxSoftTokens: 280,
  audio: false,
  dtype: Object.freeze({ model: 'q8', vision_encoder: 'q8' }),
  sessionOptions: Object.freeze({ intraOpNumThreads: 2, interOpNumThreads: 1 }),
});

function recipeIdentity(dimension: number, build: Readonly<LocalEmbeddingSelection['build']>) {
  return {
    artifactId: ARTIFACT_ID,
    model: MODEL,
    revision: REVISION,
    files: ARTIFACT_FILES,
    policy: EMBEDDING_POLICY,
    dimension,
    build,
  };
}
/** The consumer/source owner MUST add its actual chunking identity when composing a vector space. */
export function describeEmbeddingRecipe(recipe: EmbeddingRecipe) {
  const hashes = (names: string[]) =>
    Object.freeze(
      Object.fromEntries(
        names.map((name) => [name, ARTIFACT_FILES.find((file) => file.path === name)!.sha256]),
      ),
    );
  return Object.freeze({
    recipeId: recipe.id,
    ...recipeIdentity(recipe.dimension, recipe.build),
    tokenizerHashes: hashes(['tokenizer.json', 'tokenizer_config.json']),
    processorHashes: hashes([
      'processor_config.json',
      'preprocessor_config.json',
      'config.json',
      'config_sentence_transformers.json',
      'chat_template.jinja',
    ]),
    roles: Object.freeze({
      query: Object.freeze({
        prefix: EMBEDDING_POLICY.queryPrefix,
        semanticFamily: EMBEDDING_POLICY.semanticFamily,
      }),
      document: Object.freeze({
        titlePrefix: EMBEDDING_POLICY.documentTitlePrefix,
        textSeparator: EMBEDDING_POLICY.documentTextSeparator,
        untitled: EMBEDDING_POLICY.untitled,
        semanticFamily: EMBEDDING_POLICY.semanticFamily,
      }),
    }),
    runtimeProvenance:
      'existing trusted runtime/import admission owner; observable versions checked by adapter',
    chunking: Object.freeze({
      included: false,
      requiredForSpaceComposition: true,
      owner: 'consumer/source owner',
    }),
  });
}

export function createRecipe(selection: LocalEmbeddingSelection): EmbeddingRecipe {
  const build = selection.build;
  if (
    selection.mode !== 'local' ||
    !selection.selectionRevision ||
    !EMBEDDING_POLICY.dimensions.includes(selection.dimension) ||
    build.transformers !== '4.3.2' ||
    build.ort !== '1.31.1' ||
    build.provider !== 'cpu' ||
    !['win32', 'linux', 'darwin'].includes(build.platform) ||
    !['x64', 'arm64'].includes(build.arch) ||
    !/^[a-f0-9]{64}$/.test(build.nativePayloadSha256)
  ) {
    throw new LocalEmbeddingError(
      'unavailable',
      'Unsupported explicit local model selection/runtime',
    );
  }
  const frozenBuild = Object.freeze({
    transformers: build.transformers,
    ort: build.ort,
    platform: build.platform,
    arch: build.arch,
    nativePayloadSha256: build.nativePayloadSha256,
    provider: build.provider,
  });
  const identity = JSON.stringify(recipeIdentity(selection.dimension, frozenBuild));
  return Object.freeze({
    id: createHash('sha256').update(identity).digest('hex'),
    artifactId: ARTIFACT_ID,
    model: MODEL,
    revision: REVISION,
    dimension: selection.dimension,
    build: frozenBuild,
  });
}
export function formatText(input: Extract<EmbeddingInput, { kind: 'query' | 'document' }>): string {
  return input.kind === 'query'
    ? EMBEDDING_POLICY.queryPrefix + input.text
    : EMBEDDING_POLICY.documentTitlePrefix +
        (input.title.trim() ? input.title : EMBEDDING_POLICY.untitled) +
        EMBEDDING_POLICY.documentTextSeparator +
        input.text;
}
export function snapshotContext(context: EmbeddingRequestContext): EmbeddingRequestContext;
export function snapshotContext(
  context: ScopedEmbeddingRequestContext,
): ScopedEmbeddingRequestContext;
export function snapshotContext(
  context: ScopedEmbeddingRequestContext,
): ScopedEmbeddingRequestContext {
  const captured = {
    ...context,
    ...embeddingScope(context),
    ...(context.assertCurrent ? { assertCurrent: context.assertCurrent.bind(context) } : {}),
  };
  if (
    ![
      captured.requestId,
      captured.logicalQueryId,
      captured.indexGeneration,
      captured.selectionRevision,
    ].every((value) => typeof value === 'string' && value.length > 0) ||
    !['foreground', 'background'].includes(captured.priority)
  ) {
    throw new LocalEmbeddingError(
      'invalid-input',
      'Missing or invalid embedding request/scope identity',
    );
  }
  assertEmbeddingContextCurrent(captured);
  return captured;
}
/** Validate and detach metadata before reserving/copying bulk RGB bytes. */
export function prepareInputs(
  inputs: readonly EmbeddingInput[],
  context: string | ScopedEmbeddingRequestContext,
): { inputs: EmbeddingInput[]; rgbBytes: number } {
  if (!Array.isArray(inputs) || !inputs.length || inputs.length > MAX_BATCH)
    throw new LocalEmbeddingError('invalid-input', 'Embedding batch must contain 1..8 samples');
  let rgbBytes = 0;
  const dense = Array.from(inputs, (input): EmbeddingInput => {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new LocalEmbeddingError('invalid-input', 'Malformed embedding sample');
    if (input.kind === 'query' || input.kind === 'document') {
      if (
        typeof input.text !== 'string' ||
        !input.text.trim() ||
        (input.kind === 'document' && typeof input.title !== 'string') ||
        Buffer.byteLength(formatText(input), 'utf8') > MAX_TEXT_BYTES
      ) {
        throw new LocalEmbeddingError('invalid-input', 'Invalid or oversized embedding text');
      }
      return input.kind === 'query'
        ? { kind: 'query', text: input.text }
        : { kind: 'document', title: input.title, text: input.text };
    }
    if (
      (input.kind !== 'image' && input.kind !== 'pdf-page' && input.kind !== 'extracted-region') ||
      !Number.isSafeInteger(input.width) ||
      !Number.isSafeInteger(input.height) ||
      input.width <= 0 ||
      input.height <= 0 ||
      input.width * input.height > MAX_RGB_PIXELS ||
      !(input.rgb instanceof Uint8Array) ||
      input.rgb.length !== input.width * input.height * 3 ||
      !input.source ||
      typeof input.source !== 'object' ||
      Array.isArray(input.source)
    ) {
      throw new LocalEmbeddingError('invalid-input', 'Invalid scoped RGB input');
    }
    rgbBytes += input.rgb.byteLength;
    if (input.kind === 'extracted-region') {
      if (typeof context !== 'string' && typeof context.assertCurrent !== 'function')
        throw new LocalEmbeddingError(
          'invalid-input',
          'Region inference requires its Main witness',
        );
      assertRegionSource(input.source, context);
      return { ...input, source: structuredClone(input.source) };
    }
    const projectId = typeof context === 'string' ? context : embeddingScope(context).projectId;
    if (
      projectId === undefined ||
      input.source.projectId !== projectId ||
      typeof input.source.assetId !== 'string' ||
      !input.source.assetId ||
      typeof input.source.sourceRevision !== 'string' ||
      !input.source.sourceRevision ||
      (input.source.page !== undefined &&
        (!input.source.page ||
          typeof input.source.page !== 'object' ||
          Array.isArray(input.source.page) ||
          typeof input.source.page.materialId !== 'string' ||
          !input.source.page.materialId ||
          typeof input.source.page.parserRevision !== 'string' ||
          !input.source.page.parserRevision ||
          !Number.isSafeInteger(input.source.page.pageNumber) ||
          input.source.page.pageNumber < 1)) ||
      (input.kind === 'pdf-page' && !input.source.page)
    ) {
      throw new LocalEmbeddingError('invalid-input', 'Invalid scoped RGB/page input');
    }
    return {
      kind: input.kind,
      width: input.width,
      height: input.height,
      rgb: input.rgb,
      source: {
        projectId: input.source.projectId,
        assetId: input.source.assetId,
        sourceRevision: input.source.sourceRevision,
        ...(input.source.page
          ? {
              page: {
                materialId: input.source.page.materialId,
                pageNumber: input.source.page.pageNumber,
                parserRevision: input.source.page.parserRevision,
              },
            }
          : {}),
      },
    };
  });
  return { inputs: dense, rgbBytes };
}
export function snapshotPreparedInputs(inputs: readonly EmbeddingInput[]): EmbeddingInput[] {
  return inputs.map((input) =>
    input.kind === 'query' || input.kind === 'document'
      ? input
      : { ...input, rgb: new Uint8Array(input.rgb) },
  );
}
export function snapshotInputs(
  inputs: readonly EmbeddingInput[],
  context: string | ScopedEmbeddingRequestContext,
): EmbeddingInput[] {
  return snapshotPreparedInputs(prepareInputs(inputs, context).inputs);
}
export function normalizeVectors(rows: number[][], count: number, dimension: number): number[][] {
  if (!EMBEDDING_POLICY.dimensions.includes(dimension))
    throw new LocalEmbeddingError('invalid-vector', 'Unsupported explicit MRL dimension');
  if (!Array.isArray(rows) || rows.length !== count)
    throw new LocalEmbeddingError('invalid-vector', 'Embedding output cardinality differs');
  return Array.from(rows, (row) => {
    const vector = Array.isArray(row) ? Array.from(row) : [];
    const norm = Math.hypot(...vector);
    if (
      vector.length !== EMBEDDING_POLICY.nativeDimension ||
      !vector.every(Number.isFinite) ||
      !Number.isFinite(norm) ||
      Math.abs(norm - 1) > 1e-4
    ) {
      throw new LocalEmbeddingError(
        'invalid-vector',
        'Expected finite normalized official 768d sentence_embedding',
      );
    }
    const truncated = vector.slice(0, dimension);
    const length = Math.hypot(...truncated);
    if (!(length > 0)) throw new LocalEmbeddingError('invalid-vector', 'Zero MRL norm');
    return truncated.map((value) => value / length);
  });
}
export function inputFingerprint(inputs: readonly EmbeddingInput[]): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        inputs.map((input) =>
          input.kind === 'query' || input.kind === 'document'
            ? input
            : { ...input, rgb: createHash('sha256').update(input.rgb).digest('hex') },
        ),
      ),
    )
    .digest('hex');
}
