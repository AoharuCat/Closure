import { createHash } from 'node:crypto';
import type { DocumentParsePage } from '@closure/shared-contracts';
import type { PiNativeGlobalMaterialScope } from '@closure/shared-contracts';
import {
  sameSourceIdentity,
  sourceRefSchema,
  type SourceRef,
} from '@closure/shared-contracts/contracts/source-lifecycle';
import { embeddingScope, sameEmbeddingScope, assertEmbeddingContextCurrent } from './scope';
import { snapshotContext } from './recipeSnapshot';
import {
  LocalEmbeddingError,
  MAX_IMAGE_ASSET_BYTES,
  type DecodedImageLease,
  type ScopedEmbeddingRequestContext,
  type ScopedEmbeddingResult,
} from './types';
import type { EmbeddingResidency } from './owner/factory';
import { vectorDigest } from '@closure/storage-engine/db/vectorStore';

export type DocumentParseEmbeddingNamespace =
  | { kind: 'project'; projectPath: string; workId: string; registryId: string }
  | PiNativeGlobalMaterialScope;
/** Main-only proof shared with the existing Task8 reader. It grants no source/model permission. */
export interface RetainedDocumentParseProof {
  namespace: DocumentParseEmbeddingNamespace;
  sourceId: string;
  jobId: string;
  originalSourceRef: SourceRef & { revision: string };
  sourceByteHash: string;
  requestedRecipeHash: string;
  recipeHash: string;
  archiveHash: string;
  manifestHash: string;
  jobBasis: string;
  publicationIntent: { derivedSha256: string; contentHash: string };
  artifactMetadata: {
    schema: 'closure.mineru-artifacts.v1';
    coverage: 'complete' | 'partial' | 'unknown';
    parserVersion?: string;
    actualTier?: string;
    actualBackend?: 'pipeline' | 'vlm';
    format?: 'docvortex-middle' | 'mineru-legacy-middle';
  };
  inventory: { pages: number; blocks: number; digest: string };
}
export interface DocumentParseRegionEmbeddingInput {
  kind: 'extracted-region';
  proof: RetainedDocumentParseProof;
  /** Exact retained inventory, separately bound to proof.inventory. Never a DTO jobView. */
  pages: DocumentParsePage[];
  observedMaterialRef: SourceRef;
  originalPageIndex: number;
  blockId: string;
  assetToken: string;
  member: { name: string; sha256: string; bytes: number };
  encoded: Uint8Array;
  /** Actual retained native job/source/publication witness; stays in Main. */
  assertCurrent(): void;
}
/** Bounded provenance on the existing private inference wire. No full inventory, encoded file locator or functions. */
export interface RetainedDocumentParseRegionSource extends RetainedDocumentParseProof {
  proofHash: string;
  observedMaterialRef: SourceRef;
  originalPageIndex: number;
  blockId: string;
  assetToken: string;
  member: DocumentParseRegionEmbeddingInput['member'];
}
export interface DocumentParseRegionEmbeddingLease extends DecodedImageLease {
  result: ScopedEmbeddingResult;
}
export type DocumentParseRegionEmbeddingPort = (
  context: ScopedEmbeddingRequestContext,
  input: DocumentParseRegionEmbeddingInput,
) => Promise<DocumentParseRegionEmbeddingLease>;
const sha = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const hash = (value: string) => /^[a-f0-9]{64}$/.test(value);
const fail = (message: string): never => {
  throw new LocalEmbeddingError('invalid-input', message);
};

/** Numeric admission checks metadata. The source owner still checks retained files and native publication. */
export function assertRegionSource(
  source: RetainedDocumentParseRegionSource,
  context: ScopedEmbeddingRequestContext | string,
): void {
  const scope = typeof context === 'string' ? { projectId: context } : embeddingScope(context);
  const ns = source.namespace;
  if (!ns || (ns.kind !== 'project' && ns.kind !== 'global-materials'))
    fail('Missing parsed-region namespace');
  const expected = ns.kind === 'project' ? { projectId: ns.registryId } : { namespace: ns };
  if (!sameEmbeddingScope(scope, expected))
    fail('Parsed-region namespace differs from numeric request');
  const original = sourceRefSchema.safeParse(source.originalSourceRef),
    observed = sourceRefSchema.safeParse(source.observedMaterialRef);
  if (!original.success || !observed.success)
    return fail('Parsed-region source reference unqualified');
  if (
    original.data.domain !== 'material' ||
    !original.data.revision ||
    !observed.data.revision ||
    observed.data.revision !== source.publicationIntent?.contentHash ||
    original.data.sourceId !== source.sourceId ||
    !sameSourceIdentity(original.data, observed.data)
  )
    fail('Parsed-region source identity unqualified');
  if (ns.kind === 'project') {
    if (
      !ns.projectPath ||
      !ns.workId ||
      !ns.registryId ||
      original.data.work.namespace !== 'project' ||
      original.data.work.workId !== ns.workId ||
      original.data.work.registryId !== ns.registryId
    )
      fail('Parsed-region project identity differs');
  } else if (
    original.data.work.namespace !== 'global' ||
    !original.data.globalMaterialOwner ||
    !observed.data.globalMaterialOwner ||
    !sameEmbeddingScope({ namespace: original.data.globalMaterialOwner.scope }, expected) ||
    !sameEmbeddingScope({ namespace: observed.data.globalMaterialOwner.scope }, expected)
  )
    fail('Parsed-region global owner evidence differs');
  if (
    ![source.jobId, source.blockId, source.assetToken, source.publicationIntent?.contentHash].every(
      (value) => typeof value === 'string' && value.length > 0,
    ) ||
    !/^sha256:[a-f0-9]{64}$/.test(source.sourceByteHash) ||
    ![
      source.requestedRecipeHash,
      source.recipeHash,
      source.archiveHash,
      source.manifestHash,
      source.jobBasis,
      source.proofHash,
      source.inventory?.digest,
      source.publicationIntent?.derivedSha256,
    ].every((value) => typeof value === 'string' && hash(value)) ||
    !Number.isSafeInteger(source.inventory.pages) ||
    source.inventory.pages < 1 ||
    !Number.isSafeInteger(source.inventory.blocks) ||
    source.inventory.blocks < 1 ||
    source.artifactMetadata?.schema !== 'closure.mineru-artifacts.v1' ||
    source.artifactMetadata.coverage !== 'complete' ||
    !source.artifactMetadata.parserVersion ||
    !Number.isSafeInteger(source.originalPageIndex) ||
    source.originalPageIndex < 0 ||
    !source.member ||
    !hash(source.member.sha256) ||
    !Number.isSafeInteger(source.member.bytes) ||
    source.member.bytes < 1 ||
    source.member.bytes > MAX_IMAGE_ASSET_BYTES ||
    typeof source.member.name !== 'string' ||
    !source.member.name ||
    /[\\:]/.test(source.member.name) ||
    [...source.member.name].some((char) => char.charCodeAt(0) < 32) ||
    source.member.name.split('/').some((part) => !part || part === '.' || part === '..')
  )
    fail('Invalid retained parsed-region proof/member');
}

export function createDocumentParseRegionEmbeddingPort(
  residency: Pick<EmbeddingResidency, 'decodeImage' | 'provider'>,
): DocumentParseRegionEmbeddingPort {
  return async (context, input) => {
    const captured = snapshotContext(context);
    assertEmbeddingContextCurrent(captured);
    if (input.kind !== 'extracted-region' || typeof input.assertCurrent !== 'function')
      fail('Retained region witness required');
    // Detach metadata before the first await; encoded bytes are synchronously copied by the decoder after its preflight.
    const guard = input.assertCurrent.bind(input);
    guard();
    const proof = structuredClone(input.proof),
      pages = structuredClone(input.pages);
    const source: RetainedDocumentParseRegionSource = {
      ...proof,
      proofHash: vectorDigest(proof),
      observedMaterialRef: structuredClone(input.observedMaterialRef),
      originalPageIndex: input.originalPageIndex,
      blockId: input.blockId,
      assetToken: input.assetToken,
      member: { ...input.member },
    };
    assertRegionSource(source, captured);
    if (
      pages.length !== proof.inventory.pages ||
      pages.reduce((count, page) => count + page.blocks.length, 0) !== proof.inventory.blocks ||
      vectorDigest(pages) !== proof.inventory.digest
    )
      fail('Retained parsed page inventory differs');
    const page = pages.filter((page) => page.pageIndex === source.originalPageIndex);
    const blocks =
      page.length === 1 ? page[0]!.blocks.filter((block) => block.id === source.blockId) : [];
    if (
      blocks.length !== 1 ||
      blocks[0]!.assetToken !== source.assetToken ||
      (blocks[0]!.pageIndex !== undefined && blocks[0]!.pageIndex !== source.originalPageIndex) ||
      !(input.encoded instanceof Uint8Array) ||
      input.encoded.byteLength !== source.member.bytes ||
      sha(input.encoded) !== source.member.sha256
    )
      fail('Retained extracted member/page/block differs');
    const current = () => {
      assertEmbeddingContextCurrent(captured);
      guard();
    };
    current();
    const guarded = { ...captured, assertCurrent: current };
    let decoded: DecodedImageLease | undefined;
    try {
      decoded = await residency.decodeImage(guarded, input.encoded);
      current();
      decoded.assertCurrent();
      const result = await residency.provider.embed(guarded, [
        {
          kind: 'extracted-region',
          source,
          width: decoded.width,
          height: decoded.height,
          rgb: decoded.rgb,
        },
      ]);
      current();
      decoded.assertCurrent();
      const descriptor = residency.provider.descriptor;
      if (
        !sameEmbeddingScope(result, captured) ||
        result.requestId !== captured.requestId ||
        result.indexGeneration !== captured.indexGeneration ||
        result.selectionRevision !== captured.selectionRevision ||
        result.recipe.id !== descriptor.recipeId ||
        result.vectors.length !== 1 ||
        result.vectors[0]!.length !== descriptor.dimension ||
        !result.vectors[0]!.every(Number.isFinite)
      )
        throw new LocalEmbeddingError('invalid-vector', 'Parsed-region embedding receipt differs');
      // Extend the actual decoder lease in place. Its release/accounting identity is unchanged.
      const assertDecodedCurrent = decoded.assertCurrent.bind(decoded);
      return Object.assign(decoded, {
        result,
        assertCurrent() {
          current();
          assertDecodedCurrent();
        },
      });
    } catch (error) {
      decoded?.release();
      throw error;
    }
  };
}
