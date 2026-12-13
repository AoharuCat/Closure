import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  cloneJson,
  isId,
  makeAtlasCommand,
  ownValue,
  remapAtlasImageControlPoints,
  retainNormalizedAtlasImagePlacement,
  stableStringify,
  type AssetRef,
  type AtlasCommand,
  type AtlasWorkspace,
  type Diagnostic,
  type MapDocument,
} from '@closure/shared-contracts/atlas';
import type { AtlasBaseImageResult } from './fileIo';
import {
  assertAtlasFileCapture,
  ATLAS_IMAGE_LIMITS,
  decodeAtlasImageWithNativeImage,
  qualifyAtlasImage,
  type AtlasFileCapture,
  type AtlasImageDecoder,
} from './managedAssets';

const id = z.string().refine(isId),
  version = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const point = z.object({ x: z.number(), y: z.number() }).strict();
const control = z.object({ pixel: point, plane: point }).strict();
export const atlasManagedImageRequestSchema = z
  .object({
    operationId: id,
    previewId: id,
    mapId: id,
    baseRevision: version,
    mapVersion: version,
    mapping: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('retain-normalized') }).strict(),
      z
        .object({ kind: z.literal('control-points'), points: z.tuple([control, control, control]) })
        .strict(),
    ]),
  })
  .strict();
export type AtlasManagedImageRequest = z.infer<typeof atlasManagedImageRequestSchema>;
export interface AtlasManagedImagePreview {
  capture: AtlasFileCapture;
  image: Extract<AtlasBaseImageResult, { status: 'validated' }>;
}
const assetSchema = z
  .object({
    assetId: z.string().regex(/^fileasset-[a-f0-9]{48}$/),
    version: z.literal(0),
    relativePath: z.string(),
    mediaType: z.enum(['image/png', 'image/jpeg']),
    contentDigest: z.string().regex(/^[a-f0-9]{64}$/),
    byteSize: z.number().int().positive().max(ATLAS_IMAGE_LIMITS.bytes),
    origin: z.literal('author-base-image'),
  })
  .strict();

/** The complete payload lives in the EXISTING native author entry. Bytes are
 * bounded Main preview content, never renderer bytes/path/AssetRef authority. */
export const atlasManagedImagePayloadSchema = z
  .object({
    request: atlasManagedImageRequestSchema,
    asset: assetSchema,
    width: z.number().int().positive().max(ATLAS_IMAGE_LIMITS.dimension),
    height: z.number().int().positive().max(ATLAS_IMAGE_LIMITS.dimension),
    mapBefore: z.custom<MapDocument>(
      (v) => !!v && typeof v === 'object' && isId((v as MapDocument).mapId),
    ),
    bytesBase64: z
      .string()
      .min(4)
      .max(4 * Math.ceil(ATLAS_IMAGE_LIMITS.bytes / 3)),
  })
  .strict()
  .superRefine((p, ctx) => {
    const bytes = Buffer.from(p.bytesBase64, 'base64');
    const extension = p.asset.mediaType === 'image/png' ? 'png' : 'jpg';
    if (
      bytes.toString('base64') !== p.bytesBase64 ||
      bytes.length !== p.asset.byteSize ||
      createHash('sha256').update(bytes).digest('hex') !== p.asset.contentDigest ||
      p.asset.relativePath !== `assets/${p.asset.assetId}.${extension}` ||
      p.width * p.height > ATLAS_IMAGE_LIMITS.pixels ||
      p.mapBefore.mapId !== p.request.mapId ||
      p.mapBefore.version !== p.request.mapVersion
    ) {
      ctx.addIssue({ code: 'custom', message: 'Managed image original payload mismatch.' });
    }
  });
export type AtlasManagedImagePayload = z.infer<typeof atlasManagedImagePayloadSchema>;

/** Deterministic within this work and operation. No content dedup across works,
 * renderer identity, or mutation of an existing immutable declaration. */
function assetFor(
  workId: string,
  request: AtlasManagedImageRequest,
  image: { mediaType: AssetRef['mediaType']; contentDigest: string; byteSize: number },
): z.infer<typeof assetSchema> {
  const assetId =
    'fileasset-' +
    createHash('sha256')
      .update(JSON.stringify([workId, request.operationId, image.contentDigest]))
      .digest('hex')
      .slice(0, 48);
  return {
    assetId,
    version: 0,
    relativePath: `assets/${assetId}.${image.mediaType === 'image/png' ? 'png' : 'jpg'}`,
    mediaType: image.mediaType,
    contentDigest: image.contentDigest,
    byteSize: image.byteSize,
    origin: 'author-base-image',
  };
}

export function atlasManagedImageCommand(
  workspace: AtlasWorkspace,
  actor: string,
  payload: AtlasManagedImagePayload,
): AtlasCommand {
  const { request, asset, mapBefore, width, height } = payload;
  const map = ownValue(workspace.maps, request.mapId);
  if (
    workspace.revision !== request.baseRevision ||
    !map ||
    map.version !== request.mapVersion ||
    stableStringify(map) !== stableStringify(mapBefore) ||
    ownValue(workspace.assets, asset.assetId)
  ) {
    throw new Error('atlas:managed-image-map-preimage-changed');
  }
  if (!map.frameId) throw new Error('atlas:managed-image-map-frame-required');
  const placement =
    request.mapping.kind === 'retain-normalized'
      ? map.baseImagePlacement && retainNormalizedAtlasImagePlacement(map.baseImagePlacement)
      : remapAtlasImageControlPoints(
          { frameId: map.frameId, ...(map.floorId === undefined ? {} : { floorId: map.floorId }) },
          { width, height },
          request.mapping.points,
        );
  if (!placement) throw new Error('atlas:managed-image-mapping-unresolved');
  return makeAtlasCommand(
    workspace,
    {
      operationId: request.operationId,
      projectId: workspace.projectId,
      actor: { id: actor, kind: 'author' },
    },
    [
      { op: 'put', collection: 'assets', id: asset.assetId, value: cloneJson(asset) },
      {
        op: 'put',
        collection: 'maps',
        id: map.mapId,
        value: { ...cloneJson(map), baseImageRef: asset.assetId, baseImagePlacement: placement },
      },
    ],
  );
}

export async function prepareAtlasManagedImage(
  workspace: AtlasWorkspace,
  actor: string,
  workId: string,
  request: AtlasManagedImageRequest,
  preview: AtlasManagedImagePreview,
  check: () => void,
  decodeImage: AtlasImageDecoder = decodeAtlasImageWithNativeImage,
): Promise<{ payload: AtlasManagedImagePayload; command: AtlasCommand }> {
  check();
  assertAtlasFileCapture(preview.capture);
  if (
    preview.capture.projectId !== workspace.projectId ||
    preview.capture.workId !== workId ||
    preview.image.status !== 'validated'
  ) {
    throw new Error('atlas:managed-image-preview-work-mismatch');
  }
  const image = preview.image,
    bytes = Uint8Array.from(image.bytes);
  // Copy every scalar and map before awaiting the controlled decoder.
  const declared = {
    mediaType: image.mediaType,
    contentDigest: image.contentDigest,
    byteSize: image.byteSize,
    width: image.width,
    height: image.height,
  };
  const map = ownValue(workspace.maps, request.mapId);
  if (!map || workspace.revision !== request.baseRevision || map.version !== request.mapVersion)
    throw new Error('atlas:managed-image-map-preimage-changed');
  const mapBefore = cloneJson(map);
  const actual = await qualifyAtlasImage(bytes, decodeImage, check);
  check();
  if (stableStringify(actual) !== stableStringify(declared))
    throw new Error('atlas:managed-image-preview-content-changed');
  const payload = atlasManagedImagePayloadSchema.parse({
    request,
    asset: assetFor(workId, request, actual),
    width: actual.width,
    height: actual.height,
    mapBefore,
    bytesBase64: Buffer.from(bytes).toString('base64'),
  });
  return { payload, command: atlasManagedImageCommand(workspace, actor, payload) };
}

/** Generic manual/AI commands retain their existing source lanes. They cannot
 * mint or mutate the Main-owned fileasset declaration. Exact selective history
 * inverses remain governed by the shared command core. Placement-only maps puts
 * continue through the existing ordinary authored command. */
export function atlasManagedImageDiagnostics(
  workspace: AtlasWorkspace,
  command: AtlasCommand,
  payload?: AtlasManagedImagePayload,
): Diagnostic[] {
  if (payload)
    return stableStringify(command) ===
      stableStringify(atlasManagedImageCommand(workspace, command.actor.id, payload))
      ? []
      : [
          {
            code: 'managed-image-command-mismatch',
            message: 'Adoption requires the exact Main-derived image and map command.',
          },
        ];
  if (command.undoOf || command.redoOf) return [];
  return command.deltas.some(
    (d) =>
      d.collection === 'assets' &&
      (d.id.startsWith('fileasset-') ||
        ownValue(workspace.assets, d.id)?.assetId.startsWith('fileasset-')),
  )
    ? [
        {
          code: 'managed-image-native-adoption-required',
          message: 'Managed image declarations require their native author adoption.',
        },
      ]
    : [];
}
