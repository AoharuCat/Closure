import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, lstatSync, chmodSync } from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import {
  foldPathForDenyOrKey,
  type DocumentParseBlock,
  type DocumentParsePage,
  type DocumentParseAssetView,
} from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';

export const DOCUMENT_PARSE_OUTPUT_SCHEMA = 'closure.mineru-artifacts.v1';
const ARCHIVE_CAP = 256 * 1024 * 1024;
const TEXT_CAP = 16 * 1024 * 1024;
const IMAGE_CAP = 32 * 1024 * 1024;
const MANIFEST_CAP = 32 * 1024 * 1024;
export const documentParseManifestHash = (artifact: DocumentParseArtifact) =>
  createHash('sha256').update(JSON.stringify(artifact)).digest('hex');
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const record = (x: unknown): Record<string, unknown> | undefined =>
  x !== null && typeof x === 'object' && !Array.isArray(x)
    ? (x as Record<string, unknown>)
    : undefined;
const digest = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const sourceDigest = (value: unknown): value is string =>
  typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
export interface DocumentParseArtifact {
  schema: typeof DOCUMENT_PARSE_OUTPUT_SCHEMA;
  jobId: string;
  sourceByteHash: string;
  recipeHash: string;
  archiveHash: string;
  markdown: string;
  parserVersion?: string;
  actualTier?: string;
  actualBackend?: 'pipeline' | 'vlm';
  format?: 'docvortex-middle' | 'mineru-legacy-middle';
  coverage: 'complete' | 'partial' | 'unknown';
  pages: DocumentParsePage[];
  files: Array<{ name: string; sha256: string; bytes: number; assetToken?: string }>;
}
function validArtifactManifest(value: unknown, jobId: string): value is DocumentParseArtifact {
  const artifact = record(value),
    pages = artifact?.pages,
    files = artifact?.files;
  if (
    !artifact ||
    artifact.schema !== DOCUMENT_PARSE_OUTPUT_SCHEMA ||
    artifact.jobId !== jobId ||
    !sourceDigest(artifact.sourceByteHash) ||
    !digest(artifact.recipeHash) ||
    !digest(artifact.archiveHash) ||
    typeof artifact.markdown !== 'string' ||
    !['complete', 'partial', 'unknown'].includes(String(artifact.coverage)) ||
    !Array.isArray(pages) ||
    !Array.isArray(files)
  )
    return false;
  if (
    (artifact.parserVersion !== undefined && typeof artifact.parserVersion !== 'string') ||
    (artifact.actualTier !== undefined && typeof artifact.actualTier !== 'string') ||
    (artifact.actualBackend !== undefined &&
      !['pipeline', 'vlm'].includes(String(artifact.actualBackend))) ||
    (artifact.format !== undefined &&
      !['docvortex-middle', 'mineru-legacy-middle'].includes(String(artifact.format)))
  )
    return false;
  for (const fileValue of files) {
    const file = record(fileValue);
    if (
      !file ||
      typeof file.name !== 'string' ||
      !digest(file.sha256) ||
      !Number.isSafeInteger(file.bytes) ||
      Number(file.bytes) < 0 ||
      Number(file.bytes) > IMAGE_CAP ||
      (file.assetToken !== undefined && typeof file.assetToken !== 'string')
    )
      return false;
    try {
      safeMember(file.name);
    } catch {
      return false;
    }
  }
  const seen = new Set<number>();
  for (const pageValue of pages) {
    const page = record(pageValue),
      blocks = page?.blocks;
    const pageIndex = page?.pageIndex;
    if (
      !page ||
      !Number.isSafeInteger(pageIndex) ||
      Number(pageIndex) < 0 ||
      seen.has(Number(pageIndex)) ||
      !Number.isSafeInteger(page.displayPage) ||
      Number(page.displayPage) < 1 ||
      !Array.isArray(blocks) ||
      (page.widthPt !== undefined &&
        (!Number.isFinite(page.widthPt) || Number(page.widthPt) <= 0)) ||
      (page.heightPt !== undefined &&
        (!Number.isFinite(page.heightPt) || Number(page.heightPt) <= 0)) ||
      (page.rotation !== undefined && !Number.isFinite(page.rotation)) ||
      (page.previewAssetToken !== undefined && typeof page.previewAssetToken !== 'string')
    )
      return false;
    seen.add(Number(pageIndex));
    for (const blockValue of blocks) {
      const block = record(blockValue),
        bbox = block?.bbox;
      if (
        !block ||
        typeof block.id !== 'string' ||
        typeof block.kind !== 'string' ||
        (block.pageIndex !== undefined && block.pageIndex !== pageIndex) ||
        (block.text !== undefined && typeof block.text !== 'string') ||
        (block.bbox !== undefined &&
          (!Array.isArray(bbox) ||
            bbox.length !== 4 ||
            !bbox.every((x) => typeof x === 'number' && Number.isFinite(x)))) ||
        (block.coordinateSpace !== undefined &&
          !['pdf-points', 'normalized'].includes(String(block.coordinateSpace))) ||
        (block.sourceBlockIndex !== undefined &&
          (!Number.isSafeInteger(block.sourceBlockIndex) || Number(block.sourceBlockIndex) < 0)) ||
        (block.confidence !== undefined &&
          (!Number.isFinite(block.confidence) ||
            Number(block.confidence) < 0 ||
            Number(block.confidence) > 1)) ||
        (block.assetToken !== undefined && typeof block.assetToken !== 'string')
      )
        return false;
    }
  }
  return true;
}
function safeMember(name: string): void {
  if (
    !name ||
    name.includes('\\') ||
    name.includes(':') ||
    [...name].some((c) => c.charCodeAt(0) < 32) ||
    name.startsWith('/') ||
    name
      .split('/')
      .some(
        (x) => !x || x === '.' || x === '..' || (process.platform === 'win32' && /[. ]$/.test(x)),
      )
  )
    throw new Error('mineru-archive-member-invalid');
}
/** Validate original central names before JSZip's path sanitization/duplicate overwrite. ZIP64 is not admitted. */
function centralMembers(bytes: Uint8Array): Map<string, number> {
  const b = Buffer.from(bytes);
  let end = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--)
    if (b.readUInt32LE(i) === 0x06054b50 && i + 22 + b.readUInt16LE(i + 20) === b.length) {
      end = i;
      break;
    }
  if (end < 0 || b.readUInt16LE(end + 4) !== 0 || b.readUInt16LE(end + 6) !== 0)
    throw new Error('mineru-archive-invalid');
  const count = b.readUInt16LE(end + 10),
    size = b.readUInt32LE(end + 12),
    start = b.readUInt32LE(end + 16);
  if (count < 1 || count > 10000 || b.readUInt16LE(end + 8) !== count || start + size !== end)
    throw new Error('mineru-archive-invalid');
  const result = new Map<string, number>(),
    windowsNames = new Set<string>();
  let offset = start,
    total = 0;
  for (let i = 0; i < count; i++) {
    if (
      offset + 46 > end ||
      b.readUInt32LE(offset) !== 0x02014b50 ||
      b.readUInt16LE(offset + 8) & 1
    )
      throw new Error('mineru-archive-invalid');
    const length = b.readUInt16LE(offset + 28),
      extra = b.readUInt16LE(offset + 30),
      comment = b.readUInt16LE(offset + 32);
    if (offset + 46 + length + extra + comment > end) throw new Error('mineru-archive-invalid');
    const name = new TextDecoder('utf-8', { fatal: true }).decode(
      b.subarray(offset + 46, offset + 46 + length),
    );
    const directory = name.endsWith('/');
    safeMember(directory ? name.slice(0, -1) : name);
    const canonical = foldPathForDenyOrKey(name);
    if (windowsNames.has(canonical)) throw new Error('mineru-archive-ambiguous');
    windowsNames.add(canonical);
    if (result.has(name) || ((b.readUInt32LE(offset + 38) >>> 16) & 0xf000) === 0xa000)
      throw new Error('mineru-archive-ambiguous');
    const expanded = b.readUInt32LE(offset + 24);
    total += expanded;
    if (
      expanded > (/\.(png|jpe?g|webp|pdf)$/i.test(name) ? IMAGE_CAP : TEXT_CAP) ||
      total > ARCHIVE_CAP
    )
      throw new Error('mineru-archive-oversize');
    result.set(name, expanded);
    offset += 46 + length + extra + comment;
  }
  if (offset !== end) throw new Error('mineru-archive-invalid');
  return result;
}
async function inflate(entry: JSZip.JSZipObject, cap: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    const stream = entry.nodeStream('nodebuffer');
    stream.on('data', (chunk: Uint8Array) => {
      bytes += chunk.byteLength;
      if (bytes > cap) {
        stream.pause();
        reject(new Error('mineru-archive-oversize'));
      } else chunks.push(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks)));
  });
}
function memberBySuffix(files: Map<string, Uint8Array>, suffixes: string[]): string | undefined {
  const found = [...files.keys()].filter((name) =>
    suffixes.some(
      (suffix) => name === suffix || name.endsWith('/' + suffix) || name.endsWith('_' + suffix),
    ),
  );
  if (found.length > 1) throw new Error('mineru-archive-ambiguous');
  return found[0];
}
function decode(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}
function jsonFile(
  files: Map<string, Uint8Array>,
  name: string | undefined,
): Record<string, unknown> | undefined {
  return name === undefined ? undefined : record(JSON.parse(decode(files.get(name)!)));
}
function textContent(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return undefined;
  const parts = value
    .map(record)
    .filter((x) => x?.type === 'text' && typeof x.content === 'string')
    .map((x) => String(x!.content));
  return parts.length ? parts.join('') : undefined;
}
function normalizedBox(
  value: unknown,
  width = 1,
  height = 1,
): [number, number, number, number] | undefined {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    !Array.isArray(value) ||
    value.length !== 4 ||
    !value.every((x) => typeof x === 'number' && Number.isFinite(x))
  )
    return undefined;
  const box = [value[0] / width, value[1] / height, value[2] / width, value[3] / height] as [
    number,
    number,
    number,
    number,
  ];
  return box.every((x) => x >= 0 && x <= 1) && box[2] > box[0] && box[3] > box[1] ? box : undefined;
}
function legacyMiddlePages(
  middle: Record<string, unknown>,
  files: DocumentParseArtifact['files'],
  middleName: string,
): DocumentParsePage[] {
  const seen = new Set<number>();
  const assetFor = (reference: string) => {
    safeMember(reference);
    const prefix = path.posix.dirname(middleName),
      base = prefix === '.' ? '' : prefix + '/';
    const names = new Set([reference, base + reference, base + 'images/' + reference]);
    const matches = files.filter((x) => names.has(x.name));
    if (matches.length !== 1 || !matches[0].assetToken)
      throw new Error('mineru-image-artifact-missing-or-ambiguous');
    return matches[0].assetToken;
  };
  return (middle.pdf_info as unknown[]).map((raw) => {
    const page = record(raw);
    if (
      !page ||
      !Number.isSafeInteger(page.page_idx) ||
      Number(page.page_idx) < 0 ||
      seen.has(Number(page.page_idx)) ||
      !Array.isArray(page.para_blocks)
    )
      throw new Error('mineru-page-provenance-invalid');
    const pageIndex = Number(page.page_idx);
    seen.add(pageIndex);
    const size = page.page_size,
      width = Array.isArray(size) && typeof size[0] === 'number' ? size[0] : NaN,
      height = Array.isArray(size) && typeof size[1] === 'number' ? size[1] : NaN;
    const walk = (values: unknown[], prefix: string, depth: number): DocumentParseBlock[] => {
      if (depth > 16) throw new Error('mineru-block-depth-invalid');
      return values.flatMap((value, i) => {
        const block = record(value);
        if (!block || typeof block.type !== 'string') throw new Error('mineru-block-invalid');
        const id = prefix + ':' + i;
        const lines = (Array.isArray(block.lines) ? block.lines : []).map((line) => {
          const l = record(line);
          return Array.isArray(l?.spans)
            ? l.spans.map(record).filter((x): x is Record<string, unknown> => !!x)
            : [];
        });
        const text = lines
          .map((spans) =>
            spans
              .map((span) =>
                typeof span.content === 'string'
                  ? span.content
                  : span.type === 'table' && typeof span.html === 'string'
                    ? span.html
                    : '',
              )
              .join(''),
          )
          .filter((value) => value !== '')
          .join('\n');
        const images = [
          ...new Set(
            lines
              .flat()
              .map((span) =>
                typeof span.image_path === 'string' && span.image_path !== ''
                  ? span.image_path
                  : undefined,
              )
              .filter((x): x is string => x !== undefined),
          ),
        ];
        if (images.length > 1) throw new Error('mineru-image-artifact-ambiguous');
        const bbox = normalizedBox(block.bbox, width, height);
        const decoded: DocumentParseBlock = {
          id,
          kind: block.type,
          pageIndex,
          ...(text ? { text } : {}),
          ...(Number.isSafeInteger(block.index) && Number(block.index) >= 0
            ? { sourceBlockIndex: Number(block.index) }
            : {}),
          ...(bbox ? { bbox, coordinateSpace: 'normalized' as const } : {}),
          ...(images.length ? { assetToken: assetFor(images[0]) } : {}),
        };
        return [decoded, ...(Array.isArray(block.blocks) ? walk(block.blocks, id, depth + 1) : [])];
      });
    };
    // The middle tree is read once. V1 content-list/preproc/images/tables remain
    // original sidecars, never guessed joins or duplicate semantic content.
    const blocks = walk(page.para_blocks, `${pageIndex}:para`, 0);
    if (Array.isArray(page.discarded_blocks))
      blocks.push(...walk(page.discarded_blocks, `${pageIndex}:discarded`, 0));
    return { pageIndex, displayPage: pageIndex + 1, blocks }; // canvas units do not prove physical PDF points
  });
}
export async function decodeDocumentParseArchive(
  bytes: Uint8Array,
  input: { sourceByteHash: string; recipeHash: string; jobId: string },
): Promise<{ artifact: DocumentParseArtifact; members: Map<string, Uint8Array> }> {
  if (bytes.byteLength < 22 || bytes.byteLength > ARCHIVE_CAP)
    throw new Error('mineru-archive-oversize');
  const central = centralMembers(bytes),
    zip = await JSZip.loadAsync(bytes),
    members = new Map<string, Uint8Array>();
  if (Object.keys(zip.files).length !== central.size) throw new Error('mineru-archive-ambiguous');
  for (const [name, size] of central) {
    const entry = zip.files[name];
    if (!entry) throw new Error('mineru-archive-invalid');
    if (entry.dir) continue;
    const data = await inflate(entry, /\.(png|jpe?g|webp|pdf)$/i.test(name) ? IMAGE_CAP : TEXT_CAP);
    if (data.byteLength !== size) throw new Error('mineru-archive-invalid');
    members.set(name, data);
  }
  const mdName = memberBySuffix(members, ['markdown.md', 'full.md']);
  const middleName = memberBySuffix(members, ['middle_json.json', 'middle.json', 'layout.json']);
  const middle = jsonFile(members, middleName);
  if (!mdName || !middle) throw new Error('mineru-artifact-schema-unavailable');
  const files = [...members].map(([name, data]) => ({
    name,
    sha256: sha(data),
    bytes: data.byteLength,
    ...(/\.(png|jpe?g|webp)$/i.test(name)
      ? { assetToken: sha(JSON.stringify([input.jobId, name, sha(data)])) }
      : {}),
  }));
  if (
    middle.schema === undefined &&
    Array.isArray(middle.pdf_info) &&
    (middle._backend === 'pipeline' || middle._backend === 'vlm')
  ) {
    const pages = legacyMiddlePages(middle, files, middleName!);
    return {
      artifact: {
        schema: DOCUMENT_PARSE_OUTPUT_SCHEMA,
        ...input,
        archiveHash: sha(bytes),
        markdown: decode(members.get(mdName)!),
        format: 'mineru-legacy-middle',
        actualBackend: middle._backend,
        ...(typeof middle._version_name === 'string' && middle._version_name.trim()
          ? { parserVersion: middle._version_name }
          : {}),
        coverage: 'unknown',
        pages,
        files,
      },
      members,
    };
  }
  if (
    middle.schema !== 'docvortex.middle' ||
    middle.schema_version !== '2.0' ||
    !Array.isArray(middle.pages)
  ) {
    // Hosted documents layout.json/full.md/*_content_list.json names, without
    // promising the local 4.1 document model. Retain it without inventing pages,
    // parser version or completeness from a filename or Markdown alone.
    if (!middleName?.endsWith('layout.json')) throw new Error('mineru-artifact-schema-unavailable');
    return {
      artifact: {
        schema: DOCUMENT_PARSE_OUTPUT_SCHEMA,
        ...input,
        archiveHash: sha(bytes),
        markdown: decode(members.get(mdName)!),
        coverage: 'unknown',
        pages: [],
        files: [...members].map(([name, data]) => ({
          name,
          sha256: sha(data),
          bytes: data.byteLength,
        })),
      },
      members,
    };
  }
  const metadata = record(middle.metadata),
    producer = record(metadata?.producer),
    extension = record(middle.extensions);
  const mineru = record(extension?.mineru),
    layout = record(extension?.docvortex_layout);
  const geometry =
    layout?.version === 1 && Array.isArray(layout.pages) ? layout.pages.map(record) : [];
  // Structured Content is a projection without the Middle schema identity.
  const sourcePages = middle.pages.map(record);
  const pages: DocumentParsePage[] = [],
    seen = new Set<number>();
  for (const page of sourcePages) {
    if (
      !page ||
      !Number.isSafeInteger(page.page_idx) ||
      Number(page.page_idx) < 0 ||
      seen.has(Number(page.page_idx)) ||
      !Array.isArray(page.blocks)
    )
      throw new Error('mineru-page-provenance-invalid');
    const pageIndex = Number(page.page_idx);
    seen.add(pageIndex);
    const matchingGeometry = geometry.filter((x) => x?.page_idx === pageIndex);
    const geo = matchingGeometry.length === 1 ? matchingGeometry[0] : undefined;
    const width = geo?.width_pt,
      height = geo?.height_pt;
    const decodeBlock = (raw: unknown, id: string): DocumentParseBlock => {
      const block = record(raw);
      if (!block || typeof block.type !== 'string') throw new Error('mineru-block-invalid');
      const text = textContent(block.content);
      const image = typeof block.image_path === 'string' ? block.image_path : undefined;
      const asset = image ? files.find((x) => x.name === image) : undefined;
      if (image && !asset) throw new Error('mineru-image-artifact-missing');
      const box = block.bbox;
      // DocVortex BlockBase: finite 0..1, strictly positive extent. Preserve
      // supplied visible-page coordinates verbatim; never clamp or rotate twice.
      const bbox = normalizedBox(box);
      return {
        id,
        kind: block.type,
        pageIndex,
        ...(text === undefined ? {} : { text }),
        ...(bbox ? { bbox, coordinateSpace: 'normalized' as const } : {}),
        ...(Number.isSafeInteger(block.index) && Number(block.index) >= 0
          ? { sourceBlockIndex: Number(block.index) }
          : {}),
        ...(typeof block.confidence === 'number' &&
        Number.isFinite(block.confidence) &&
        block.confidence >= 0 &&
        block.confidence <= 1
          ? { confidence: block.confidence }
          : {}),
        ...(asset?.assetToken ? { assetToken: asset.assetToken } : {}),
      };
    };
    const blocks = page.blocks.flatMap((raw, index) => {
      const id = `${pageIndex}:${index}`,
        parent = decodeBlock(raw, id),
        block = record(raw)!;
      // Keep supplied visual bodies, captions and footnotes as distinct regions.
      // Each role has its own stable IDs; a caption cannot renumber body assets.
      const children =
        ['image', 'table', 'chart'].includes(parent.kind) && Array.isArray(block.content)
          ? block.content.filter((child) =>
              ['body', 'caption', 'footnote'].some(
                (role) => record(child)?.type === parent.kind + '_' + role,
              ),
            )
          : [];
      const counts: Record<string, number> = {};
      return [
        parent,
        ...children.map((child) => {
          const role = String(record(child)!.type).slice(parent.kind.length + 1),
            i = counts[role] ?? 0;
          counts[role] = i + 1;
          return decodeBlock(child, `${id}:${role}:${i}`);
        }),
      ];
    });
    pages.push({
      pageIndex,
      displayPage: pageIndex + 1,
      blocks,
      ...(typeof width === 'number' && Number.isFinite(width) && width > 0
        ? { widthPt: width }
        : {}),
      ...(typeof height === 'number' && Number.isFinite(height) && height > 0
        ? { heightPt: height }
        : {}),
    });
  }
  const contiguous = pages.length > 0 && pages.every((_, i) => seen.has(i));
  const middleIndexes = (middle.pages as unknown[]).map((p) => record(p)?.page_idx);
  const matchingPages =
    middleIndexes.length === seen.size &&
    middleIndexes.every((i) => typeof i === 'number' && seen.has(i));
  const coverage =
    middle.is_full_document === true && contiguous && matchingPages
      ? 'complete'
      : middle.is_full_document === false || !matchingPages
        ? 'partial'
        : 'unknown';
  return {
    artifact: {
      schema: DOCUMENT_PARSE_OUTPUT_SCHEMA,
      ...input,
      archiveHash: sha(bytes),
      markdown: decode(members.get(mdName)!),
      format: 'docvortex-middle',
      ...(typeof producer?.version === 'string' && producer.version.trim()
        ? { parserVersion: producer.version }
        : {}),
      ...(typeof mineru?.tier === 'string' ? { actualTier: mineru.tier } : {}),
      coverage,
      pages,
      files,
    },
    members,
  };
}
function artifactDir(root: string, jobId: string): string {
  if (!/^[0-9a-f-]{36}$/.test(jobId)) throw new Error('mineru-artifact-id-invalid');
  const target = path.join(root, jobId);
  assertWithinProject(root, target);
  return target;
}
/** Fetch receipt is durable before normalization. Invalid/unsupported archives
 * remain retained; a persistence retry never depends on a renewed signed URL. */
export function retainDocumentParseDownload(
  root: string,
  jobId: string,
  bytes: Uint8Array,
): string {
  if (bytes.byteLength > ARCHIVE_CAP) throw new Error('mineru-archive-too-large');
  const dir = privateArtifactDir(root, jobId);
  const file = path.join(dir, 'original.zip'),
    digest = sha(bytes);
  try {
    lstatSync(file);
    if (sha(readFileSync(file)) !== digest) throw new Error('mineru-archive-receipt-conflict');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    atomicWriteFileSync(file, Buffer.from(bytes));
  }
  return digest;
}
export function readDocumentParseDownload(
  root: string,
  jobId: string,
  archiveHash: string,
): Uint8Array {
  const file = path.join(artifactDir(root, jobId), 'original.zip');
  assertWithinProject(root, file);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > ARCHIVE_CAP)
    throw new Error('mineru-archive-receipt-invalid');
  const bytes = readFileSync(file);
  if (sha(bytes) !== archiveHash) throw new Error('mineru-archive-receipt-corrupt');
  return bytes;
}
/** Reconcile the atomic ZIP receipt written just before a crash in the native job save. */
export function recoverDocumentParseDownload(
  root: string,
  jobId: string,
): { bytes: Uint8Array; archiveHash: string } | undefined {
  const file = path.join(artifactDir(root, jobId), 'original.zip');
  assertWithinProject(root, file);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 22 || stat.size > ARCHIVE_CAP)
    throw new Error('mineru-archive-receipt-invalid');
  const bytes = readFileSync(file);
  centralMembers(bytes);
  return { bytes, archiveHash: sha(bytes) };
}
function privateArtifactDir(root: string, jobId: string): string {
  const dir = artifactDir(root, jobId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  return dir;
}
function missingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}
function existingFile(
  file: string,
  data: Uint8Array | string,
): 'missing' | 'same' | 'different' | 'invalid' {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(file);
  } catch (error) {
    if (missingFile(error)) return 'missing';
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return 'invalid';
  const size = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength;
  if (stat.size !== size) return 'different';
  return sha(readFileSync(file)) === sha(data) ? 'same' : 'different';
}
function readUncommittedManifest(file: string): Buffer | undefined {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MANIFEST_CAP)
      throw new Error('mineru-artifact-conflict');
    return readFileSync(file);
  } catch (error) {
    if (missingFile(error)) return undefined;
    throw error;
  }
}
/** Atomic member/manifest publication. A manifest is the commit marker, so only
 * this job's manifest-less member output can be repaired in place. */
export function persistDocumentParseArchive(
  root: string,
  jobId: string,
  bytes: Uint8Array,
  decoded: Awaited<ReturnType<typeof decodeDocumentParseArchive>>,
): void {
  if (!validArtifactManifest(decoded.artifact, jobId)) throw new Error('mineru-artifact-corrupt');
  const manifest = JSON.stringify(decoded.artifact),
    manifestBytes = Buffer.from(manifest, 'utf8');
  if (manifestBytes.byteLength > MANIFEST_CAP) throw new Error('mineru-artifact-oversize');
  if (decoded.artifact.jobId !== jobId || decoded.artifact.archiveHash !== sha(bytes))
    throw new Error('mineru-artifact-conflict');
  if (
    new Set([...decoded.members.keys()].map((name) => foldPathForDenyOrKey(name))).size !==
    decoded.members.size
  )
    throw new Error('mineru-archive-ambiguous');
  for (const name of decoded.members.keys()) safeMember(name);
  const dir = privateArtifactDir(root, jobId);
  const expected = {
    sourceByteHash: decoded.artifact.sourceByteHash,
    recipeHash: decoded.artifact.recipeHash,
    archiveHash: decoded.artifact.archiveHash,
    manifestHash: sha(manifestBytes),
  };
  const committed = readUncommittedManifest(path.join(dir, 'manifest.json'));
  if (committed) {
    if (!committed.equals(manifestBytes)) throw new Error('mineru-artifact-conflict');
    readDocumentParseArtifact(root, jobId, expected);
    return;
  }
  const original = path.join(dir, 'original.zip');
  assertWithinProject(dir, original);
  const originalState = existingFile(original, bytes);
  if (originalState === 'invalid' || originalState === 'different')
    throw new Error('mineru-archive-receipt-conflict');
  if (originalState === 'missing') atomicWriteFileSync(original, Buffer.from(bytes));
  const publishMember = (name: string, data: Uint8Array) => {
    safeMember(name);
    const target = path.join(dir, 'members', name);
    assertWithinProject(dir, target);
    mkdirSync(path.dirname(target), { recursive: true });
    const state = existingFile(target, data);
    if (state === 'invalid') throw new Error('mineru-artifact-conflict');
    if (state !== 'same') atomicWriteFileSync(target, Buffer.from(data));
    if (sha(readFileSync(target)) !== sha(data)) throw new Error('mineru-artifact-corrupt');
  };
  for (const [name, data] of decoded.members) publishMember(name, data);
  const raced = readUncommittedManifest(path.join(dir, 'manifest.json'));
  if (raced) {
    if (!raced.equals(manifestBytes)) throw new Error('mineru-artifact-conflict');
    readDocumentParseArtifact(root, jobId, expected);
    return;
  }
  atomicWriteFileSync(path.join(dir, 'manifest.json'), manifestBytes);
  readDocumentParseArtifact(root, jobId, expected);
}
function readArtifactManifest(
  root: string,
  jobId: string,
  expected: {
    sourceByteHash: string;
    recipeHash: string;
    archiveHash: string;
    manifestHash: string;
  },
): DocumentParseArtifact {
  const dir = artifactDir(root, jobId);
  const manifest = path.join(dir, 'manifest.json');
  assertWithinProject(root, manifest);
  const stat = lstatSync(manifest);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MANIFEST_CAP)
    throw new Error('mineru-artifact-corrupt');
  const manifestBytes = readFileSync(manifest);
  if (sha(manifestBytes) !== expected.manifestHash) throw new Error('mineru-artifact-corrupt');
  let value: unknown;
  try {
    value = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    throw new Error('mineru-artifact-corrupt');
  }
  if (
    !validArtifactManifest(value, jobId) ||
    value.sourceByteHash !== expected.sourceByteHash ||
    value.recipeHash !== expected.recipeHash ||
    value.archiveHash !== expected.archiveHash
  )
    throw new Error('mineru-artifact-corrupt');
  return value;
}
/** History/details only: validate the bounded manifest and its frozen identity.
 * Actual publication/consumption uses readDocumentParseArtifact for full verification. */
export function readDocumentParseArtifactMetadata(
  root: string,
  jobId: string,
  expected: {
    sourceByteHash: string;
    recipeHash: string;
    archiveHash: string;
    manifestHash: string;
  },
): DocumentParseArtifact {
  return readArtifactManifest(root, jobId, expected);
}
export function readDocumentParseArtifact(
  root: string,
  jobId: string,
  expected: {
    sourceByteHash: string;
    recipeHash: string;
    archiveHash: string;
    manifestHash: string;
  },
): DocumentParseArtifact {
  const dir = artifactDir(root, jobId),
    value = readArtifactManifest(root, jobId, expected);
  const original = path.join(dir, 'original.zip');
  assertWithinProject(dir, original);
  const originalStat = lstatSync(original);
  if (
    !originalStat.isFile() ||
    originalStat.isSymbolicLink() ||
    originalStat.size < 22 ||
    originalStat.size > ARCHIVE_CAP ||
    sha(readFileSync(original)) !== expected.archiveHash
  )
    throw new Error('mineru-artifact-corrupt');
  for (const file of value.files) {
    safeMember(file.name);
    const full = path.join(dir, 'members', file.name);
    assertWithinProject(dir, full);
    const stat = lstatSync(full);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size !== file.bytes ||
      sha(readFileSync(full)) !== file.sha256
    )
      throw new Error('mineru-artifact-corrupt');
  }
  return value;
}
export interface DocumentParseImageRead {
  bytes: Uint8Array;
  mime: 'image/png' | 'image/jpeg' | 'image/webp';
  assetToken: string;
  sourceByteHash: string;
  pageIndex?: number;
}
/** Main-only retained image bytes; the caller binds the native job and source. */
export function readDocumentParseImage(
  root: string,
  jobId: string,
  artifact: DocumentParseArtifact,
  token: string,
): DocumentParseImageRead {
  const member = artifact.files.find((x) => x.assetToken === token);
  if (!member || member.bytes > IMAGE_CAP) throw new Error('mineru-asset-unavailable');
  const dir = artifactDir(root, jobId),
    full = path.join(dir, 'members', member.name);
  assertWithinProject(dir, full);
  const stat = lstatSync(full);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== member.bytes)
    throw new Error('mineru-asset-unavailable');
  const bytes = readFileSync(full);
  const mime = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ? 'image/png'
    : bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
      ? 'image/jpeg'
      : bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP'
        ? 'image/webp'
        : undefined;
  if (!mime || sha(bytes) !== member.sha256) throw new Error('mineru-asset-unavailable');
  const pages = new Set(
    artifact.pages
      .filter((page) => page.blocks.some((block) => block.assetToken === token))
      .map((page) => page.pageIndex),
  );
  const pageIndex = pages.size === 1 ? pages.values().next().value : undefined;
  return {
    mime,
    bytes,
    assetToken: token,
    sourceByteHash: artifact.sourceByteHash,
    ...(pageIndex === undefined ? {} : { pageIndex }),
  };
}
export function readDocumentParseAsset(
  root: string,
  jobId: string,
  artifact: DocumentParseArtifact,
  token: string,
): DocumentParseAssetView {
  const { bytes, mime, sourceByteHash, pageIndex } = readDocumentParseImage(
    root,
    jobId,
    artifact,
    token,
  );
  return {
    mime,
    dataUrl: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`,
    sourceByteHash,
    ...(pageIndex === undefined ? {} : { pageIndex }),
  };
}
