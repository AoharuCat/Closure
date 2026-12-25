import { createHash, randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import * as nodeFs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import * as yaml from 'yaml';
import {
  foldPathForDenyOrKey,
  normalizeUnicodePath,
  parseChapterFrontmatterOrder,
  requireProjectDocumentLenient,
  sortChapterOrderingEntries,
  sourceProjectIdentitySchema,
  type SourceRef,
  MANUSCRIPT_EXPORT_LIMITS,
  manuscriptExportSnapshotSchema,
  type ManuscriptExportLimits,
  type ManuscriptExportErrorCode,
  type ManuscriptExportRequest,
  type ManuscriptExportFileProof,
  type ManuscriptExportChapter,
  type ManuscriptExportSnapshot,
  type ManuscriptExportVisualAssetRef,
  type ManuscriptExportVisualBundle,
} from '@closure/shared-contracts';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { decodeFileToUtf8 } from '@closure/storage-engine/fs/decodeText';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  filterAndSanitizeExportChapters,
  isPublicSafeManuscriptExport,
  resolveManuscriptVisualBundle,
  sanitizePublicManuscriptText,
  type VisualExportProjectBindings,
} from './manuscriptExportVisuals';

export {
  MANUSCRIPT_EXPORT_LIMITS,
  filterAndSanitizeExportChapters,
  isPublicSafeManuscriptExport,
  sanitizePublicManuscriptText,
};
export type {
  ManuscriptExportLimits,
  ManuscriptExportErrorCode,
  ManuscriptExportRequest,
  ManuscriptExportFileProof,
  ManuscriptExportChapter,
  ManuscriptExportSnapshot,
  ManuscriptExportVisualBundle,
  VisualExportProjectBindings,
};
export class ManuscriptExportSnapshotError extends Error {
  constructor(
    readonly code: ManuscriptExportErrorCode,
    message: string,
    readonly relativePath?: string,
    readonly causeCode?: ManuscriptExportErrorCode,
  ) {
    super(message);
    this.name = 'ManuscriptExportSnapshotError';
  }
}
type SnapshotFs = Pick<
  typeof nodeFs,
  | 'openSync'
  | 'closeSync'
  | 'readSync'
  | 'fstatSync'
  | 'lstatSync'
  | 'statSync'
  | 'opendirSync'
  | 'realpathSync'
>;
export interface ManuscriptExportReadPorts {
  /** Existing getProject(path.resolve(projectPath)); this read must not register/backfill a work. */
  readonly readProjectRegistration: (projectPath: string) =>
    | {
        readonly projectId: string;
        readonly path?: string;
        readonly deletedAt?: string;
      }
    | undefined;
  /** Test seam for the existing synchronous fs operations, not a second filesystem/index. */
  readonly fs?: Partial<SnapshotFs>;
  /**
   * Optional Wave 9B seam supplying adopted cover / volume / illustration bindings.
   * Only invoked when `input.visualOptions` is explicitly provided (never touches extra files for legacy callers).
   */
  readonly readVisualBindings?: (projectPath: string) => VisualExportProjectBindings | undefined;
}
type Captured = Omit<
  ManuscriptExportSnapshot,
  'kind' | 'version' | 'captureId' | 'capturedAtMs' | 'verifiedAtMs' | 'snapshotSha256'
>;
const hash = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
const fail = (code: ManuscriptExportErrorCode, message: string, relativePath?: string): never => {
  throw new ManuscriptExportSnapshotError(code, message, relativePath);
};
function limitsFor(value: Partial<ManuscriptExportLimits>): ManuscriptExportLimits {
  const limits = { ...MANUSCRIPT_EXPORT_LIMITS, ...value };
  for (const key of Object.keys(MANUSCRIPT_EXPORT_LIMITS) as (keyof ManuscriptExportLimits)[]) {
    if (
      !Number.isSafeInteger(limits[key]) ||
      limits[key] <= 0 ||
      limits[key] > MANUSCRIPT_EXPORT_LIMITS[key]
    ) {
      fail('limit-exceeded', `Invalid or raised manuscript export limit: ${key}`);
    }
  }
  return limits;
}
function guardedPath(projectPath: string, relativePath: string): string {
  const target = path.resolve(projectPath, relativePath);
  try {
    assertWithinProject(projectPath, target);
  } catch {
    return fail('path-rejected', 'Manuscript source escapes project', relativePath);
  }
  return target;
}
const foldPath = (value: string) => foldPathForDenyOrKey(value);
// Same bigint witness used by the qualified chapter reader; unavailable identities never become approximate proofs.
function physicalIdentity(stat: nodeFs.BigIntStats, relativePath: string): string {
  if (stat.dev <= 0n || stat.ino <= 0n)
    return fail('path-rejected', 'Manuscript physical identity is unavailable', relativePath);
  return `${stat.dev}:${stat.ino}`;
}
function sameFileState(first: nodeFs.BigIntStats, second: nodeFs.BigIntStats): boolean {
  return (
    second.isFile() &&
    first.dev === second.dev &&
    first.ino === second.ino &&
    second.nlink === 1n &&
    first.size === second.size &&
    first.mtimeNs === second.mtimeNs &&
    first.ctimeNs === second.ctimeNs
  );
}
function qualifiedPath(
  projectPath: string,
  realProjectPath: string,
  relativePath: string,
  fs: SnapshotFs,
) {
  const absolutePath = guardedPath(projectPath, relativePath);
  if (foldPath(fs.realpathSync(projectPath)) !== foldPath(realProjectPath)) {
    return fail('source-changed', 'Manuscript project root changed', relativePath);
  }
  const parts = path.relative(projectPath, absolutePath).split(path.sep);
  const targets = [
    projectPath,
    ...parts.map((_, index) => path.join(projectPath, ...parts.slice(0, index + 1))),
  ];
  const entries = targets.map((target, index) => {
    const stat = fs.lstatSync(target, { bigint: true });
    if (
      stat.isSymbolicLink() ||
      (index < targets.length - 1 ? !stat.isDirectory() : !stat.isFile())
    ) {
      return fail(
        'path-rejected',
        'Linked or non-regular manuscript path is refused',
        relativePath,
      );
    }
    if (index === targets.length - 1 && stat.nlink !== 1n) {
      return fail('path-rejected', 'Hardlinked manuscript source is refused', relativePath);
    }
    const realPath = fs.realpathSync(target);
    const expected = path.join(realProjectPath, ...parts.slice(0, index));
    if (foldPath(realPath) !== foldPath(expected))
      return fail('path-rejected', 'Manuscript path alias is refused', relativePath);
    return {
      target: foldPath(target),
      identity: physicalIdentity(stat, relativePath),
      stat,
      realPath,
    };
  });
  return {
    absolutePath,
    realPath: entries[entries.length - 1].realPath,
    entries,
    file: entries[entries.length - 1].stat,
  };
}
async function readBytes(
  projectPath: string,
  realProjectPath: string,
  relativePath: string,
  maximum: number,
  fs: SnapshotFs,
  identities: Map<string, string>,
  errorCode: 'project-read-failed' | 'chapter-read-failed',
) {
  let fd: number | undefined;
  try {
    const validated = qualifiedPath(projectPath, realProjectPath, relativePath, fs);
    fd = fs.openSync(validated.absolutePath, 'r');
    const before = fs.fstatSync(fd, { bigint: true });
    const identity = physicalIdentity(before, relativePath);
    if (!sameFileState(validated.file, before)) {
      return fail(
        'source-changed',
        'Opened manuscript differs from the validated source',
        relativePath,
      );
    }
    const recheckPath = () => {
      const current = qualifiedPath(projectPath, realProjectPath, relativePath, fs);
      if (
        !sameFileState(before, current.file) ||
        validated.entries.some(
          (entry, index) => current.entries[index]?.identity !== entry.identity,
        )
      ) {
        return fail('source-changed', 'Manuscript path changed after validation', relativePath);
      }
    };
    // Validate the actual opened descriptor and all directory identities BEFORE any byte consumption (also on Windows).
    recheckPath();
    for (const entry of validated.entries) {
      const prior = identities.get(entry.target);
      if (prior !== undefined && prior !== entry.identity)
        return fail('source-changed', 'Manuscript physical source changed', relativePath);
      identities.set(entry.target, entry.identity);
    }
    if (before.size < 0n || before.size > BigInt(maximum))
      return fail('limit-exceeded', `Manuscript source exceeds ${maximum} bytes`, relativePath);
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maximum) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maximum + 1 - total));
      const count = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (count === 0) break;
      chunks.push(chunk.subarray(0, count));
      total += count;
      await yieldToEventLoop();
    }
    if (total > maximum)
      return fail('limit-exceeded', `Manuscript source exceeds ${maximum} bytes`, relativePath);
    const after = fs.fstatSync(fd, { bigint: true });
    if (!sameFileState(before, after) || after.size !== BigInt(total)) {
      return fail('source-changed', 'Manuscript source changed during its read', relativePath);
    }
    recheckPath();
    return {
      bytes: Buffer.concat(chunks, total),
      absolutePath: validated.absolutePath,
      realPath: validated.realPath,
      physicalIdentity: identity,
    };
  } catch (error) {
    if (error instanceof ManuscriptExportSnapshotError) throw error;
    return fail(errorCode, `Cannot read manuscript source: ${String(error)}`, relativePath);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
async function listChapterFiles(
  projectPath: string,
  limits: ManuscriptExportLimits,
  fs: SnapshotFs,
): Promise<string[]> {
  const target = guardedPath(projectPath, 'chapters');
  let directory: nodeFs.Dir;
  try {
    directory = fs.opendirSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    return fail('chapter-read-failed', `Cannot enumerate chapters: ${String(error)}`, 'chapters');
  }
  const names: string[] = [];
  try {
    let count = 0;
    for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
      if (++count > limits.directoryEntries)
        fail('limit-exceeded', 'Chapter directory entry limit exceeded', 'chapters');
      // The authoritative disk derivation handles immediate .md files only. Do not hide nested manuscripts.
      if (entry.isDirectory() || entry.isSymbolicLink())
        fail(
          'chapter-list-mismatch',
          'Nested or linked chapter entries require an explicit canonical chapter mapping',
          `chapters/${entry.name}`,
        );
      if (/\.md$/i.test(entry.name)) names.push(entry.name);
      if (names.length > limits.chapterCount)
        fail('limit-exceeded', 'Chapter count limit exceeded', 'chapters');
      if (count % 64 === 0) await yieldToEventLoop();
    }
  } catch (error) {
    if (error instanceof ManuscriptExportSnapshotError) throw error;
    return fail('chapter-read-failed', `Cannot enumerate chapters: ${String(error)}`, 'chapters');
  } finally {
    directory.closeSync();
  }
  return names;
}
function proof(
  file: Awaited<ReturnType<typeof readBytes>>,
  relativePath: string,
  sourceRef: SourceRef,
): ManuscriptExportFileProof {
  return {
    relativePath,
    absolutePath: file.absolutePath,
    realPath: file.realPath,
    byteLength: file.bytes.length,
    sha256: hash(file.bytes),
    sourceRef,
  };
}
function checkRawManuscriptBounds(raw: unknown, limits: ManuscriptExportLimits): void {
  if (raw === null || typeof raw !== 'object' || !('novel' in raw)) return;
  const novel = raw.novel;
  if (
    novel === null ||
    typeof novel !== 'object' ||
    !('chapters' in novel) ||
    !Array.isArray(novel.chapters)
  )
    return;
  if (novel.chapters.length > limits.chapterCount)
    fail('limit-exceeded', 'Chapter count limit exceeded');
  for (const chapter of novel.chapters) {
    if (
      chapter !== null &&
      typeof chapter === 'object' &&
      'sections' in chapter &&
      Array.isArray(chapter.sections) &&
      chapter.sections.length !== 1
    )
      fail(
        'chapter-list-mismatch',
        'Canonical disk derivation requires exactly one source file per chapter',
      );
  }
}
async function captureOnce(
  input: ManuscriptExportRequest,
  ports: ManuscriptExportReadPorts,
  limits: ManuscriptExportLimits,
  identities: Map<string, string>,
  capturedAtMs: number,
): Promise<Captured> {
  const fs = { ...nodeFs, ...ports.fs };
  const projectPath = path.resolve(input.projectPath);
  try {
    assertSafePath(projectPath);
  } catch {
    return fail('path-rejected', 'Project is outside the existing allowed path scope');
  }
  let realProjectPath: string;
  try {
    realProjectPath = fs.realpathSync(projectPath);
  } catch {
    return fail('project-read-failed', 'Project directory is unreadable');
  }
  let registration: ReturnType<ManuscriptExportReadPorts['readProjectRegistration']>;
  try {
    registration = ports.readProjectRegistration(projectPath);
  } catch {
    return fail('project-read-failed', 'Project registration is unreadable');
  }
  if (!registration || registration.deletedAt)
    return fail('work-unregistered', 'Project has no current registration');
  let registrationPathMatches = true;
  try {
    if (registration.path !== undefined)
      registrationPathMatches =
        foldPath(fs.realpathSync(registration.path)) === foldPath(realProjectPath);
  } catch {
    registrationPathMatches = false;
  }
  if (registration.projectId !== input.registryId || !registrationPathMatches) {
    return fail('identity-mismatch', 'Requested project does not match the registered project');
  }
  const documentFile = await readBytes(
    projectPath,
    realProjectPath,
    'project.yaml',
    limits.projectDocumentBytes,
    fs,
    identities,
    'project-read-failed',
  );
  let doc: ReturnType<typeof requireProjectDocumentLenient>;
  try {
    if (!isUtf8(documentFile.bytes)) throw new Error('project.yaml is not UTF-8');
    // YAML 1.2 Core schema keeps ISO timestamps as strings while supporting standard unquoted YAML keys/values.
    const raw: unknown = yaml.parse(documentFile.bytes.toString('utf8').replace(/^\uFEFF/, ''));
    checkRawManuscriptBounds(raw, limits);
    doc = requireProjectDocumentLenient(raw, 'manuscriptExportSnapshot');
  } catch (error) {
    if (error instanceof ManuscriptExportSnapshotError) throw error;
    return fail(
      'project-read-failed',
      `Project document is invalid: ${String(error)}`,
      'project.yaml',
    );
  }
  await yieldToEventLoop();
  const identity = sourceProjectIdentitySchema.safeParse({
    namespace: 'project',
    registryId: registration.projectId,
    workId: doc.meta.id,
  });
  if (
    !identity.success ||
    doc.meta.project_id?.trim() !== registration.projectId ||
    (input.workId !== undefined && input.workId !== doc.meta.id)
  ) {
    return fail(
      'identity-mismatch',
      'Project document and registration do not have a verified identity pair',
    );
  }
  if (doc.meta.type !== 'novel')
    return fail('chapter-list-mismatch', 'Only novel manuscripts have the chapter source model');
  const work = identity.data;
  const stored = [...(doc.novel?.chapters ?? [])].sort((a, b) => a.sort_order - b.sort_order);
  if (stored.length > limits.chapterCount)
    return fail('limit-exceeded', 'Chapter count limit exceeded');
  const names = await listChapterFiles(projectPath, limits, fs);
  const actual = new Set(names.map((name) => normalizeUnicodePath(`chapters/${name}`)));
  const expected = new Set<string>();
  for (const [index, chapter] of stored.entries()) {
    if (chapter.sections.length !== 1)
      return fail(
        'chapter-list-mismatch',
        'Canonical disk derivation requires exactly one source file per chapter',
      );
    const relative = normalizeUnicodePath(chapter.sections[0].content_file.replace(/\\/g, '/'));
    guardedPath(projectPath, relative);
    if (
      path.posix.dirname(relative) !== 'chapters' ||
      !/\.md$/i.test(relative) ||
      path.posix.basename(relative).replace(/\.md$/i, '') !== normalizeUnicodePath(chapter.id)
    ) {
      return fail(
        'chapter-list-mismatch',
        'Chapter ID/source path does not match the disk derivation',
        relative,
      );
    }
    if (expected.has(relative))
      return fail('chapter-list-mismatch', 'Duplicate chapter source', relative);
    expected.add(relative);
    if (index % 64 === 63) await yieldToEventLoop();
  }
  for (const relative of expected)
    if (!actual.has(relative)) {
      return fail('chapter-read-failed', 'Registered chapter source is missing', relative);
    }
  if (
    names.length !== expected.size ||
    names.some((name) => !expected.has(normalizeUnicodePath(`chapters/${name}`)))
  ) {
    return fail(
      'chapter-list-mismatch',
      'Disk chapter list differs from project metadata; refresh/sync before export',
    );
  }
  let totalManuscriptBytes = 0;
  const physical = new Set<string>();
  const disk = [];
  for (const fileName of names) {
    const relativePath = `chapters/${fileName}`;
    const file = await readBytes(
      projectPath,
      realProjectPath,
      relativePath,
      Math.min(limits.chapterFileBytes, limits.totalManuscriptBytes - totalManuscriptBytes),
      fs,
      identities,
      'chapter-read-failed',
    );
    totalManuscriptBytes += file.bytes.length;
    if (physical.has(file.physicalIdentity))
      return fail(
        'chapter-list-mismatch',
        'Two chapter paths alias the same manuscript',
        relativePath,
      );
    physical.add(file.physicalIdentity);
    const content = decodeFileToUtf8(file.bytes);
    const id = normalizeUnicodePath(fileName).replace(/\.md$/i, '');
    const sourceRef: SourceRef = {
      work,
      domain: 'chapter-file',
      sourceId: id,
      clock: 'chapter-file-sha',
      revision: hash(file.bytes),
      contentHash: hash(file.bytes),
      locator: { kind: 'chapter-file', key: relativePath },
    };
    disk.push({
      id,
      fileName,
      content,
      explicitOrder: parseChapterFrontmatterOrder(content),
      proof: proof(file, relativePath, sourceRef),
    });
    await yieldToEventLoop();
  }
  const ordered = sortChapterOrderingEntries(disk);
  const chapters = ordered.map((diskChapter, index): ManuscriptExportChapter => {
    const chapter = stored[index];
    if (normalizeUnicodePath(chapter.id) !== diskChapter.id || chapter.sort_order !== index) {
      return fail(
        'chapter-list-mismatch',
        'Disk chapter order differs from project metadata; refresh/sync before export',
      );
    }
    const section = chapter.sections[0];
    return {
      id: chapter.id,
      title: chapter.title,
      sortOrder: index,
      sections: [
        {
          id: section.id,
          ...(section.title !== undefined ? { title: section.title } : {}),
          sortOrder: section.sort_order,
          contentFile: diskChapter.proof.relativePath,
          content: diskChapter.content,
          proof: diskChapter.proof,
        },
      ],
      body: diskChapter.content,
    };
  });
  const documentRef: SourceRef = {
    work,
    domain: 'project-document',
    sourceId: 'project.yaml',
    clock: 'project-document-version',
    revision: String(doc.meta.version),
    contentHash: hash(documentFile.bytes),
    locator: { kind: 'project-document', key: 'project.yaml' },
  };
  // Wave 9B: only capture optional visualBundle when visualOptions is explicitly requested
  // (keeps legacy zero-extra-file-read & byte-identical snapshotSha256 invariant intact).
  let visualBundle: ManuscriptExportVisualBundle | undefined;
  if (input.visualOptions !== undefined) {
    const bindings = ports.readVisualBindings ? ports.readVisualBindings(projectPath) : undefined;
    const visualChapters = filterAndSanitizeExportChapters(
      chapters.map((c) => ({ id: c.id, title: c.title, body: c.body })),
      {
        projectPath,
        publicOnlyRedaction: input.visualOptions.publicOnlyRedaction,
      },
    );
    visualBundle = resolveManuscriptVisualBundle({
      projectPath,
      visualOptions: input.visualOptions,
      bindings,
      chapters: visualChapters,
      checkedAtMs: capturedAtMs,
    }).bundle;
  }
  return {
    projectPath,
    realProjectPath,
    work,
    project: { name: doc.meta.name, type: 'novel', version: doc.meta.version },
    document: proof(documentFile, 'project.yaml', documentRef),
    chapters,
    totalManuscriptBytes,
    limits,
    ...(visualBundle !== undefined ? { visualBundle } : {}),
  };
}
function digestVisualRef(ref: ManuscriptExportVisualAssetRef | null): unknown {
  if (!ref) return null;
  return [
    ref.assetId,
    ref.relativePath,
    ref.sha256,
    ref.mimeType,
    ref.width,
    ref.height,
    ref.byteLength,
    ref.caption ?? null,
    ref.metadataWiped,
  ];
}
function digestVisualBundle(vb: ManuscriptExportVisualBundle): unknown {
  return [
    [
      vb.options.includeCover,
      vb.options.includeVolumeCovers,
      vb.options.includeChapterIllustrations,
      vb.options.includeSceneIllustrations,
      vb.options.includeCharacterGallery,
      vb.options.includeAtlasInserts,
      vb.options.publicOnlyRedaction,
      vb.options.wipePrivatePromptMetadata,
      vb.options.maxImageLongEdgePx,
      vb.options.markdownImageMode,
    ],
    digestVisualRef(vb.cover),
    vb.volumeCovers.map((v) => [v.volumeId, v.volumeTitle, digestVisualRef(v.asset)]),
    vb.chapterIllustrations.map((c) => [
      c.chapterId,
      c.sceneId ?? null,
      c.passageAnchorHash ?? null,
      c.placement,
      digestVisualRef(c.asset),
    ]),
    vb.characterGallery.map((g) => [g.cardId, g.name, g.summary ?? null, digestVisualRef(g.asset)]),
    vb.atlasInserts.map((a) => [a.mapId, a.mapTitle, digestVisualRef(a.asset)]),
    [
      vb.preflight.readyToExport,
      vb.preflight.hasCover,
      vb.preflight.redactedHiddenCount,
      vb.preflight.estimatedMediaBytes,
      vb.preflight.issues.map((i) => [i.code, i.severity, i.subjectKind, i.subjectId, i.blocking]),
    ],
  ];
}
function digest(value: Captured): string {
  const identity = (work: SourceRef['work']) =>
    work.namespace === 'project'
      ? [work.namespace, work.registryId, work.workId]
      : [work.namespace];
  const file = (proof: ManuscriptExportFileProof) => [
    proof.relativePath,
    proof.absolutePath,
    proof.realPath,
    proof.byteLength,
    proof.sha256,
    [
      identity(proof.sourceRef.work),
      proof.sourceRef.domain,
      proof.sourceRef.sourceId,
      proof.sourceRef.clock,
      proof.sourceRef.revision,
      proof.sourceRef.contentHash,
      proof.sourceRef.locator?.kind,
      proof.sourceRef.locator?.key,
    ],
  ];
  // Fixed tuples avoid depending on object property order after the IPC contract parses a snapshot.
  const baseTuple: unknown[] = [
    value.projectPath,
    value.realProjectPath,
    identity(value.work),
    [value.project.name, value.project.type, value.project.version],
    file(value.document),
    value.chapters.map((chapter) => [
      chapter.id,
      chapter.title,
      chapter.sortOrder,
      hash(chapter.body),
      chapter.sections.map((section) => [
        section.id,
        section.title,
        section.sortOrder,
        section.contentFile,
        hash(section.content),
        file(section.proof),
      ]),
    ]),
    value.totalManuscriptBytes,
    Object.keys(MANUSCRIPT_EXPORT_LIMITS).map(
      (key) => value.limits[key as keyof ManuscriptExportLimits],
    ),
  ];
  if (value.visualBundle !== undefined) {
    baseTuple.push(digestVisualBundle(value.visualBundle));
  }
  return hash(JSON.stringify(baseTuple));
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
/**
 * Read-only capture under the existing project lock, followed by an independent byte/list/identity reread.
 * This is a fixed observed value, not a perpetual latest-draft claim or an execution permission.
 * The renderer must separately fence project/selection and complete its existing save boundary.
 */
export async function captureManuscriptExportSnapshot(
  input: ManuscriptExportRequest,
  ports: ManuscriptExportReadPorts,
  requestedLimits: Partial<ManuscriptExportLimits> = {},
): Promise<ManuscriptExportSnapshot> {
  const limits = limitsFor(requestedLimits);
  return withProjectLock(input.projectPath, async () => {
    const capturedAtMs = Date.now();
    const firstIdentities = new Map<string, string>();
    const secondIdentities = new Map<string, string>();
    const first = await captureOnce(input, ports, limits, firstIdentities, capturedAtMs);
    let second: Captured;
    try {
      second = await captureOnce(
        { ...input, workId: first.work.workId },
        ports,
        limits,
        secondIdentities,
        capturedAtMs,
      );
    } catch (error) {
      if (error instanceof ManuscriptExportSnapshotError)
        throw new ManuscriptExportSnapshotError(
          'source-changed',
          'Manuscript could not be revalidated during capture',
          error.relativePath,
          error.code,
        );
      throw error;
    }
    const snapshotSha256 = digest(first);
    if (
      snapshotSha256 !== digest(second) ||
      firstIdentities.size !== secondIdentities.size ||
      [...firstIdentities].some(([target, identity]) => secondIdentities.get(target) !== identity)
    ) {
      return fail(
        'source-changed',
        'Manuscript bytes, identity or chapter order changed during capture',
      );
    }
    const packet = manuscriptExportSnapshotSchema.safeParse({
      kind: 'manuscript-export-snapshot',
      version: 1,
      captureId: randomUUID(),
      capturedAtMs,
      verifiedAtMs: Date.now(),
      ...first,
      snapshotSha256,
    });
    if (!packet.success)
      return fail(
        'snapshot-invalid',
        `Captured manuscript packet is invalid: ${packet.error.message}`,
      );
    return freeze(packet.data);
  });
}
/** Recheck the fixed snapshot before publishing; builders must use its captured content, never reread files. */
export async function assertManuscriptExportSnapshotCurrent(
  snapshot: ManuscriptExportSnapshot,
  ports: ManuscriptExportReadPorts,
): Promise<void> {
  const parsed = manuscriptExportSnapshotSchema.safeParse(snapshot);
  if (!parsed.success || digest(parsed.data) !== parsed.data.snapshotSha256) {
    return fail('snapshot-invalid', 'Manuscript snapshot proof does not match its captured value');
  }
  const expected = parsed.data;
  const current = await captureManuscriptExportSnapshot(
    {
      projectPath: expected.projectPath,
      registryId: expected.work.registryId,
      workId: expected.work.workId,
      ...(expected.visualBundle !== undefined
        ? { visualOptions: expected.visualBundle.options }
        : {}),
    },
    ports,
    expected.limits,
  );
  if (expected.snapshotSha256 !== current.snapshotSha256)
    fail('source-changed', 'Captured manuscript is no longer current');
}
