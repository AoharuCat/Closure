/**
 * Wave 9B · Visual Publish Pipeline Service
 *
 * Implements:
 * 1. Hardlink zero-copy staging with strict copy-on-write safety (`detachBeforeWrite` when `st_nlink > 1`)
 *    so mutating/wiping metadata NEVER contaminates the original asset library!
 * 2. Binary zero-reencode PNG chunk metadata restore (`restore_original_for_archive`)
 *    and complete null-wipe (`wipe_all_for_public_release` + JPEG EXIF/XMP stripping).
 * 3. Template batch renaming (`PublishRenameSegment[]`) with collision avoidance.
 * 4. Character / Cover / Dossier poster package metadata builder & exporter.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  visualPosterExportSpecSchema,
  visualPublishArtifactSchema,
  visualPublishPipelineRequestSchema,
  type PublishRenameSegment,
  type VisualAssetRecord,
  type VisualPosterExportSpec,
  type VisualPublishArtifact,
  type VisualPublishPipelineRequest,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { getVisualAsset } from '@closure/storage-engine/db/visualRegistryRepository';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  assertOutputFormatMatchesMagic,
  detectImageFormatFromMagic,
  stripWebpMetadataChunks,
  transcodeImageToFormat,
  wipePngMetadataAndStealthSync,
  type PublishOutputImageFormat,
} from './visualPixelCodec';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_METADATA_CHUNK_TYPES = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf']);

let crcTable: Uint32Array | null = null;
function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  crcTable = table;
  return table;
}

function crc32(bytes: Uint8Array): number {
  const table = getCrcTable();
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = table[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildPngChunk(chunkType: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(chunkType, 4, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  const crcVal = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crcVal, 8 + data.length);
  return out;
}

interface RawPngChunk {
  type: string;
  raw: Buffer;
  data: Buffer;
}

function parseRawPngChunks(pngBytes: Uint8Array): RawPngChunk[] {
  const buf = Buffer.from(pngBytes);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature');
  }
  const chunks: RawPngChunk[] = [];
  let offset = 8;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const totalChunkBytes = 12 + length;
    if (offset + totalChunkBytes > buf.length) {
      throw new Error(`Truncated PNG chunk "${type}" at offset ${offset}`);
    }
    chunks.push({
      type,
      raw: buf.subarray(offset, offset + totalChunkBytes),
      data: buf.subarray(offset + 8, offset + 8 + length),
    });
    offset += totalChunkBytes;
    if (type === 'IEND') break;
  }
  return chunks;
}

/**
 * P0-6: Full PNG privacy wiper.
 * Strips ALL `tEXt`, `zTXt`, `iTXt`, and `eXIf` chunks AND wipes NovelAI Alpha-LSB / RGB-LSB
 * Stealth PNG steganography payloads (`stealth_pngcomp`/`stealth_pnginfo`/`stealth_rgbcomp`),
 * optionally appending an explicit empty `Comment\0` `tEXt` chunk right before `IEND`.
 */
export function stripPngMetadataChunks(
  pngBytes: Uint8Array,
  options?: { writeNullComment?: boolean },
): Buffer {
  return wipePngMetadataAndStealthSync(pngBytes, {
    writeNullComment: options?.writeNullComment !== false,
  }).bytes;
}

/**
 * Pure binary zero-reencode PNG metadata restorer.
 * Copies all `tEXt`, `zTXt`, `iTXt` chunks from `originalPngBytes` into `targetPngBytes`
 * (e.g., after local Real-ESRGAN / waifu2x upscaling) right before `IEND`, stripping any stale
 * metadata chunks in `targetPngBytes` first.
 */
export function restorePngMetadataChunks(
  targetPngBytes: Uint8Array,
  originalPngBytes: Uint8Array,
): Buffer {
  const targetChunks = parseRawPngChunks(targetPngBytes);
  const originalChunks = parseRawPngChunks(originalPngBytes);
  const metadataToRestore = originalChunks.filter(
    (c) => c.type === 'tEXt' || c.type === 'zTXt' || c.type === 'iTXt',
  );

  const out: Buffer[] = [PNG_SIGNATURE];
  let iendChunk: Buffer | null = null;

  for (const chunk of targetChunks) {
    if (chunk.type === 'IEND') {
      iendChunk = chunk.raw;
      break;
    }
    if (chunk.type === 'tEXt' || chunk.type === 'zTXt' || chunk.type === 'iTXt') {
      continue;
    }
    out.push(chunk.raw);
  }

  for (const meta of metadataToRestore) {
    out.push(meta.raw);
  }

  out.push(iendChunk ?? buildPngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(out);
}

/**
 * Pure binary zero-reencode JPEG EXIF/XMP (APP1 `0xFFE1`), IPTC (APP13 `0xFFED`), and COM (`0xFFFE`) stripper.
 * Strictly follows ITU-T T.81 §B.1.1.2 (consecutive `0xFF` fill bytes, standalone markers without length fields,
 * trailing `0xFF 0xD9` EOI preservation) and fails closed by throwing on malformed/truncated segments instead of
 * silently copying unparsed metadata bytes verbatim.
 */
export function stripJpegMetadataSegments(jpegBytes: Uint8Array): Buffer {
  const buf = Buffer.from(jpegBytes);
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new Error(
      'VISUAL_PUBLISH_METADATA_WIPE_FAILED: 无效 JPEG 文件头（缺少 SOI 0xFFD8），已拒绝在公开发布模式下写出。',
    );
  }
  const parts: Buffer[] = [buf.subarray(0, 2)];
  let offset = 2;
  while (offset < buf.length) {
    if (buf[offset] !== 0xff) {
      throw new Error(
        `VISUAL_PUBLISH_METADATA_WIPE_FAILED: JPEG 标记边界损坏（offset=${offset} 处非 0xFF），无法保证元数据已完全清除。`,
      );
    }
    const markerStart = offset;
    // ITU-T T.81 §B.1.1.2: skip any number of consecutive 0xFF fill bytes before a marker.
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) {
      throw new Error(
        `VISUAL_PUBLISH_METADATA_WIPE_FAILED: JPEG 在 offset=${markerStart} 处出现截断的 0xFF 填充字节，无法保证元数据已完全清除。`,
      );
    }
    const marker = buf[offset]!;
    offset += 1;

    // 0xFF 0x00 byte stuffing is only valid inside entropy-coded scan data after SOS.
    if (marker === 0x00) {
      throw new Error(
        `VISUAL_PUBLISH_METADATA_WIPE_FAILED: JPEG 在扫描段前出现非法字节填充 0xFF00（offset=${markerStart}）。`,
      );
    }

    // End of Image (0xD9): preserve EOI and stop.
    if (marker === 0xd9) {
      parts.push(buf.subarray(markerStart, offset));
      break;
    }

    // Start of Scan (0xDA): validate SOS header length, then copy scan data through EOI verbatim.
    if (marker === 0xda) {
      if (offset + 2 > buf.length) {
        throw new Error(
          `VISUAL_PUBLISH_METADATA_WIPE_FAILED: JPEG SOS 段头截断（offset=${markerStart}）。`,
        );
      }
      const sosLen = buf.readUInt16BE(offset);
      if (sosLen < 2 || offset + sosLen > buf.length) {
        throw new Error(
          `VISUAL_PUBLISH_METADATA_WIPE_FAILED: JPEG SOS 段长度非法或截断（len=${sosLen}, offset=${markerStart}）。`,
        );
      }
      parts.push(buf.subarray(markerStart));
      break;
    }

    // Standalone markers with NO 2-byte length field: TEM (0x01), RST0..RST7 (0xD0..0xD7), SOI (0xD8).
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      parts.push(buf.subarray(markerStart, offset));
      continue;
    }

    if (offset + 2 > buf.length) {
      throw new Error(
        `VISUAL_PUBLISH_METADATA_WIPE_FAILED: JPEG 标记 0xFF${marker.toString(16).padStart(2, '0')} 缺少长度字段（offset=${markerStart}）。`,
      );
    }
    const segLen = buf.readUInt16BE(offset);
    const nextOffset = offset + segLen;
    if (segLen < 2 || nextOffset > buf.length) {
      throw new Error(
        `VISUAL_PUBLISH_METADATA_WIPE_FAILED: JPEG 段 0xFF${marker.toString(16).padStart(2, '0')} 损坏或截断（len=${segLen}, offset=${markerStart}）。`,
      );
    }
    // Strip APP1 (EXIF/XMP: 0xE1), APP13 (IPTC: 0xED), and COM (0xFE); keep APP2 (ICC) & other segments.
    if (marker === 0xe1 || marker === 0xed || marker === 0xfe) {
      offset = nextOffset;
      continue;
    }
    parts.push(buf.subarray(markerStart, nextOffset));
    offset = nextOffset;
  }
  return Buffer.concat(parts);
}

/**
 * Stages a source file via OS hardlink (zero-copy) when `useHardlink` is true,
 * falling back to `copyFileSync` across mount points / EXDEV.
 */
export function stageAssetForPublish(
  sourcePath: string,
  stagingPath: string,
  useHardlink = true,
): { hardlinked: boolean } {
  fs.mkdirSync(path.dirname(stagingPath), { recursive: true });
  if (fs.existsSync(stagingPath)) {
    fs.unlinkSync(stagingPath);
  }
  if (useHardlink) {
    try {
      fs.linkSync(sourcePath, stagingPath);
      return { hardlinked: true };
    } catch {
      // Cross-device link or filesystem restriction -> fall back to physical copy
    }
  }
  fs.copyFileSync(sourcePath, stagingPath);
  return { hardlinked: false };
}

/**
 * Hardlink copy-on-write guard:
 * Before ANY byte mutation of a staged file, checks `lstatSync(filePath).nlink > 1`.
 * If shared via hardlink, copies bytes to a fresh inode and atomically replaces `filePath`
 * so `nlink === 1`, guaranteeing the original library image is NEVER mutated in place.
 */
export function detachBeforeWrite(filePath: string): { detached: boolean; previousNlink: number } {
  const stat = fs.lstatSync(filePath);
  if (stat.nlink <= 1) {
    return { detached: false, previousNlink: stat.nlink };
  }
  const bytes = fs.readFileSync(filePath);
  const freshTemp = `${filePath}.detach-${randomUUID()}.tmp`;
  fs.writeFileSync(freshTemp, bytes);
  fs.unlinkSync(filePath);
  fs.renameSync(freshTemp, filePath);
  return { detached: true, previousNlink: stat.nlink };
}

function sanitizeFileSegment(raw: string): string {
  return raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
}

export interface PublishRenameContext {
  bookTitle?: string;
  volumeIndex?: string | number;
  subjectName?: string;
  sequenceNumber: number;
  now?: Date;
}

export function renderPublishFileName(
  segments: readonly PublishRenameSegment[],
  ctx: PublishRenameContext,
  extension: string,
): string {
  const date = ctx.now ?? new Date();
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');

  const rendered = segments
    .map((seg) => {
      switch (seg.kind) {
        case 'literal':
          return sanitizeFileSegment(seg.value);
        case 'date':
          return seg.format === 'YYYY-MM-DD' ? `${yyyy}-${mm}-${dd}` : `${yyyy}${mm}${dd}`;
        case 'book_title':
          return sanitizeFileSegment(ctx.bookTitle || 'book');
        case 'volume_index':
          return sanitizeFileSegment(ctx.volumeIndex !== undefined ? `V${ctx.volumeIndex}` : 'V1');
        case 'subject_name':
          return sanitizeFileSegment(ctx.subjectName || 'asset');
        case 'sequence':
          return String(ctx.sequenceNumber).padStart(seg.padWidth ?? 3, '0');
        case 'random_hex': {
          const len = seg.length ?? 6;
          return randomBytes(Math.ceil(len / 2))
            .toString('hex')
            .slice(0, len);
        }
      }
    })
    .filter((s) => s.length > 0)
    .join('_');

  const safeStem = rendered || `publish_${String(ctx.sequenceNumber).padStart(3, '0')}`;
  const normExt = extension.startsWith('.') ? extension.slice(1) : extension;
  return `${safeStem}.${normExt}`;
}

export interface RunVisualPublishPipelineDependencies {
  projectPath: string;
  bookTitle?: string;
  volumeIndex?: string | number;
  subjectNameByAssetId?: Readonly<Record<string, string>>;
  /** Optional direct asset resolver override (defaults to `visualRegistryRepository.getVisualAsset`). */
  resolveAsset?: (projectId: string, assetId: string) => VisualAssetRecord | null;
  /** Optional local upscaler hook (invoked only when `request.upscale?.enabled` is true). */
  runUpscaler?: (input: {
    toolId: 'realesrgan_ncnn_vulkan' | 'waifu2x_caffe';
    modelId: string;
    scale: 2 | 3 | 4;
    inputPath: string;
    outputPath: string;
  }) => Promise<{ width?: number; height?: number }>;
  /** Optional format transcoder hook (defaults to `transcodeImageToFormat` via sharp/nativeImage). */
  transcodeImage?: (
    bytes: Buffer,
    targetFormat: PublishOutputImageFormat,
  ) => Promise<{ bytes: Buffer; width?: number; height?: number }>;
}

export interface RunVisualPublishPipelineResult {
  jobId: string;
  projectId: string;
  artifacts: VisualPublishArtifact[];
  detachedCount: number;
  hardlinkedCount: number;
}

function readPngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const buf = Buffer.from(bytes);
  if (buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height };
  }
  return null;
}

export async function runVisualPublishPipeline(
  rawRequest: VisualPublishPipelineRequest,
  deps: RunVisualPublishPipelineDependencies,
): Promise<RunVisualPublishPipelineResult> {
  const request = visualPublishPipelineRequestSchema.parse(rawRequest);
  const resolveAsset = deps.resolveAsset ?? getVisualAsset;

  fs.mkdirSync(request.outputDir, { recursive: true });
  const stagingDir = path.join(
    request.outputDir,
    `.staging-${request.jobId.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
  );
  fs.mkdirSync(stagingDir, { recursive: true });

  const artifacts: VisualPublishArtifact[] = [];
  let detachedCount = 0;
  let hardlinkedCount = 0;

  try {
    for (let i = 0; i < request.sourceAssetIds.length; i++) {
      const sourceAssetId = request.sourceAssetIds[i]!;
      const asset = resolveAsset(request.projectId, sourceAssetId);
      if (!asset) {
        throw new Error(`Visual asset not found for publish: ${sourceAssetId}`);
      }
      const sourceAbs = path.resolve(deps.projectPath, asset.relativePath);
      assertWithinProject(deps.projectPath, sourceAbs);
      if (!fs.existsSync(sourceAbs)) {
        throw new Error(`Visual asset file missing on disk: ${asset.relativePath}`);
      }

      const ext =
        request.outputFormat === 'jpeg' ? 'jpg' : request.outputFormat === 'webp' ? 'webp' : 'png';
      const baseFileName = renderPublishFileName(
        request.renameSegments,
        {
          bookTitle: deps.bookTitle,
          volumeIndex: deps.volumeIndex,
          subjectName: deps.subjectNameByAssetId?.[sourceAssetId] ?? sourceAssetId,
          sequenceNumber: i + 1,
        },
        ext,
      );

      let finalFileName = baseFileName;
      let finalOutputPath = path.join(request.outputDir, finalFileName);
      let collisionIdx = 1;
      while (fs.existsSync(finalOutputPath)) {
        const parsedName = path.parse(baseFileName);
        finalFileName = `${parsedName.name}_(${collisionIdx++})${parsedName.ext}`;
        finalOutputPath = path.join(request.outputDir, finalFileName);
      }

      const stagedPath = path.join(stagingDir, `stage-${i + 1}-${path.basename(sourceAbs)}`);
      const staged = stageAssetForPublish(sourceAbs, stagedPath, request.useHardlinkStaging);
      if (staged.hardlinked) hardlinkedCount += 1;

      const originalBytes = fs.readFileSync(sourceAbs);
      let workingPath = stagedPath;
      let upscaledWith: 'realesrgan_ncnn_vulkan' | 'waifu2x_caffe' | null = null;
      let outWidth = asset.width;
      let outHeight = asset.height;

      if (request.upscale?.enabled) {
        if (!deps.runUpscaler) {
          throw new Error(
            `VISUAL_UPSCALER_NOT_CONFIGURED: 已启用本地放大（${request.upscale.toolId}），但当前未配置放大器执行器。`,
          );
        }
        const upscaledPath = path.join(stagingDir, `upscaled-${i + 1}.${ext}`);
        const upRes = await deps.runUpscaler({
          toolId: request.upscale.toolId,
          modelId: request.upscale.modelId,
          scale: request.upscale.scale,
          inputPath: workingPath,
          outputPath: upscaledPath,
        });
        workingPath = upscaledPath;
        upscaledWith = request.upscale.toolId;
        outWidth = upRes.width ?? asset.width * request.upscale.scale;
        outHeight = upRes.height ?? asset.height * request.upscale.scale;
      }

      // Mandatory copy-on-write detach before ANY write or metadata mutation!
      const detachRes = detachBeforeWrite(workingPath);
      if (detachRes.detached) detachedCount += 1;

      let workingBytes: Buffer = fs.readFileSync(workingPath);
      const targetFormat: PublishOutputImageFormat = request.outputFormat;
      const currentFormat = detectImageFormatFromMagic(workingBytes);

      // P1-9: Real format transcoding when source bytes do not match requested outputFormat
      if (currentFormat !== targetFormat) {
        const transcoder = deps.transcodeImage ?? transcodeImageToFormat;
        const transcoded = await transcoder(workingBytes, targetFormat);
        workingBytes = transcoded.bytes;
        if (transcoded.width) outWidth = transcoded.width;
        if (transcoded.height) outHeight = transcoded.height;
      }

      // P1-9: Strict pre-wipe format magic verification (reject mismatched transcoder output before stripping)
      assertOutputFormatMatchesMagic(workingBytes, targetFormat);

      // P0-6: Full metadata & Stealth PNG steganography wipe across PNG / JPEG / WebP
      if (request.metadataPolicy === 'wipe_all_for_public_release') {
        if (targetFormat === 'png') {
          workingBytes = stripPngMetadataChunks(workingBytes, {
            writeNullComment: request.writeNullCommentOnWipe,
          });
        } else if (targetFormat === 'jpeg' && request.stripJpegExifAndXmp) {
          workingBytes = stripJpegMetadataSegments(workingBytes);
        } else if (targetFormat === 'webp') {
          const webpResult = stripWebpMetadataChunks(workingBytes);
          if (!webpResult.valid) {
            throw new Error(
              'VISUAL_PUBLISH_METADATA_WIPE_FAILED: 无法安全解析并清洗 WebP 容器元数据（文件损坏或块截断），已在公开发布模式下拒绝写出。',
            );
          }
          workingBytes = webpResult.bytes;
        }
      } else if (request.metadataPolicy === 'restore_original_for_archive') {
        const originalIsPng =
          originalBytes.length >= 8 && originalBytes.subarray(0, 8).equals(PNG_SIGNATURE);
        if (targetFormat === 'png' && originalIsPng) {
          workingBytes = restorePngMetadataChunks(workingBytes, originalBytes);
        }
      }

      // P1-9: Strict post-wipe format magic verification (never write mismatched container bytes)
      assertOutputFormatMatchesMagic(workingBytes, targetFormat);

      atomicWriteFileSync(finalOutputPath, workingBytes);

      const dims = targetFormat === 'png' ? readPngDimensions(workingBytes) : null;
      if (dims) {
        outWidth = dims.width;
        outHeight = dims.height;
      }

      const outSha = createHash('sha256').update(workingBytes).digest('hex');
      const mimeType: VisualPublishArtifact['mimeType'] =
        request.outputFormat === 'jpeg'
          ? 'image/jpeg'
          : request.outputFormat === 'webp'
            ? 'image/webp'
            : 'image/png';

      artifacts.push(
        visualPublishArtifactSchema.parse({
          artifactId: `vpub-${randomUUID()}`,
          sourceAssetId,
          outputPath: finalOutputPath,
          outputFileName: finalFileName,
          mimeType,
          width: Math.max(1, outWidth),
          height: Math.max(1, outHeight),
          byteLength: workingBytes.byteLength,
          sha256: outSha,
          upscaledWith,
          metadataPolicyApplied: request.metadataPolicy,
          createdAt: new Date().toISOString(),
        }),
      );
    }
  } finally {
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Best-effort staging cleanup
    }
  }

  return {
    jobId: request.jobId,
    projectId: request.projectId,
    artifacts,
    detachedCount,
    hardlinkedCount,
  };
}

// ── Character / Cover / Dossier Poster Pack Metadata ──

export interface PosterPackAvatarSlot {
  readonly subjectId: string;
  readonly label: string;
  readonly assetId: string | null;
  readonly relativePath: string | null;
  readonly sha256: string | null;
  readonly avatarMode: 'authored' | 'history_stage' | 'belief_disguise' | 'text_only';
  readonly stageId?: string;
  readonly personaId?: string;
  readonly maskedForPov?: boolean;
}

export interface VisualPosterPackMetadata {
  readonly packId: string;
  readonly projectId: string;
  readonly bookTitle: string;
  readonly spec: VisualPosterExportSpec;
  readonly avatarSlots: readonly PosterPackAvatarSlot[];
  readonly redactedSecretCount: number;
  readonly generatedAt: string;
}

export function buildVisualPosterPackMetadata(input: {
  projectId: string;
  bookTitle: string;
  spec: VisualPosterExportSpec;
  slots: readonly (PosterPackAvatarSlot & { isAuthorOnlySecret?: boolean })[];
}): VisualPosterPackMetadata {
  const spec = visualPosterExportSpecSchema.parse(input.spec);
  let redactedSecretCount = 0;
  const filteredSlots: PosterPackAvatarSlot[] = [];

  for (const slot of input.slots) {
    if (spec.publicOnlyRedaction && slot.isAuthorOnlySecret) {
      redactedSecretCount += 1;
      continue;
    }
    const { isAuthorOnlySecret: _strip, ...cleanSlot } = slot;
    filteredSlots.push(cleanSlot);
  }

  return {
    packId: `poster-${randomUUID()}`,
    projectId: input.projectId,
    bookTitle: input.bookTitle,
    spec,
    avatarSlots: spec.includeAvatars ? filteredSlots : [],
    redactedSecretCount,
    generatedAt: new Date().toISOString(),
  };
}
