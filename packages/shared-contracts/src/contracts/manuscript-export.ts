import { z } from 'zod';
import { sourceProjectIdentitySchema, sourceRefSchema } from './source-lifecycle';

/** Hard read ceilings. Callers may lower a ceiling, never silently truncate or raise it. */
export const MANUSCRIPT_EXPORT_LIMITS = Object.freeze({
  projectDocumentBytes: 16 * 1024 * 1024,
  chapterFileBytes: 16 * 1024 * 1024,
  totalManuscriptBytes: 64 * 1024 * 1024,
  chapterCount: 10_000,
  directoryEntries: 20_000,
});
export const manuscriptExportLimitsSchema = z.strictObject({
  projectDocumentBytes: z
    .number()
    .int()
    .positive()
    .max(MANUSCRIPT_EXPORT_LIMITS.projectDocumentBytes),
  chapterFileBytes: z.number().int().positive().max(MANUSCRIPT_EXPORT_LIMITS.chapterFileBytes),
  totalManuscriptBytes: z
    .number()
    .int()
    .positive()
    .max(MANUSCRIPT_EXPORT_LIMITS.totalManuscriptBytes),
  chapterCount: z.number().int().positive().max(MANUSCRIPT_EXPORT_LIMITS.chapterCount),
  directoryEntries: z.number().int().positive().max(MANUSCRIPT_EXPORT_LIMITS.directoryEntries),
});
export const manuscriptExportFormatSchema = z.enum(['md', 'txt', 'docx', 'pdf', 'epub3']);
export type ManuscriptExportFormat = z.infer<typeof manuscriptExportFormatSchema>;

export const manuscriptExportVisualOptionsSchema = z.strictObject({
  includeCover: z.boolean().default(true),
  includeVolumeCovers: z.boolean().default(true),
  includeChapterIllustrations: z.boolean().default(true),
  includeSceneIllustrations: z.boolean().default(true),
  includeCharacterGallery: z.boolean().default(false),
  includeAtlasInserts: z.boolean().default(false),
  /** Public distribution redaction: strips author_only / secret cards, unrevealed masquerades, and adult_only assets. */
  publicOnlyRedaction: z.boolean().default(true),
  /** Strip private prompt / seed / local path metadata chunks before packaging for release. */
  wipePrivatePromptMetadata: z.boolean().default(true),
  maxImageLongEdgePx: z.number().int().min(512).max(4096).default(1600),
  markdownImageMode: z
    .enum(['bundle_zip_with_images', 'plain_text_no_images'])
    .default('bundle_zip_with_images'),
});

export const exportVisualPreflightIssueSchema = z.strictObject({
  code: z.enum([
    'missing_book_cover',
    'missing_volume_cover',
    'unresolved_asset_file',
    'setting_drift_detected',
    'masquerade_spoiler_redacted',
    'adult_rail_asset_blocked',
    'oversized_image_will_downsample',
    'private_metadata_will_wipe',
    'low_res_cover_recommend_upscale',
  ]),
  severity: z.enum(['error', 'warning', 'info']),
  subjectKind: z.string().min(1).max(80),
  subjectId: z.string().min(1).max(200),
  messageZh: z.string().min(1).max(600),
  blocking: z.boolean().default(false),
});

export const exportVisualPreflightReportSchema = z
  .strictObject({
    checkedAtMs: z.number().int().nonnegative(),
    readyToExport: z.boolean(),
    hasCover: z.boolean(),
    coverDimensions: z
      .strictObject({
        width: z.number().int().positive(),
        height: z.number().int().positive(),
      })
      .nullable(),
    volumeCoverCoverage: z.strictObject({
      covered: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
    }),
    chapterIllustrationCount: z.number().int().nonnegative(),
    sceneIllustrationCount: z.number().int().nonnegative(),
    characterGalleryCount: z.number().int().nonnegative(),
    atlasInsertCount: z.number().int().nonnegative(),
    redactedHiddenCount: z.number().int().nonnegative(),
    estimatedMediaBytes: z.number().int().nonnegative(),
    issues: z.array(exportVisualPreflightIssueSchema),
  })
  .superRefine((report, ctx) => {
    if (report.volumeCoverCoverage.covered > report.volumeCoverCoverage.total) {
      ctx.addIssue({
        code: 'custom',
        path: ['volumeCoverCoverage', 'covered'],
        message: 'volumeCoverCoverage.covered cannot exceed total',
      });
    }
    const hasBlockingIssue = report.issues.some((item) => item.blocking);
    if (hasBlockingIssue && report.readyToExport) {
      ctx.addIssue({
        code: 'custom',
        path: ['readyToExport'],
        message: 'readyToExport cannot be true when blocking preflight issues exist',
      });
    }
  });

export const manuscriptExportRequestSchema = z.strictObject({
  projectPath: z.string().min(1).max(4096),
  registryId: sourceProjectIdentitySchema.shape.registryId,
  /** Optional preexisting verified work identity; the reader always captures/rechecks the actual identity. */
  workId: z.string().min(1).optional(),
  /** Optional Wave 9B visual export configuration (fully backward compatible when omitted). */
  visualOptions: manuscriptExportVisualOptionsSchema.optional(),
});
export const manuscriptExportErrorCodeSchema = z.enum([
  'path-rejected',
  'work-unregistered',
  'identity-mismatch',
  'project-read-failed',
  'chapter-read-failed',
  'chapter-list-mismatch',
  'source-changed',
  'limit-exceeded',
  'snapshot-invalid',
]);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const sourcePath = z.string().min(1).max(4096);
export const manuscriptExportFileProofSchema = z.strictObject({
  relativePath: sourcePath,
  absolutePath: sourcePath,
  realPath: sourcePath,
  byteLength: z.number().int().nonnegative().max(MANUSCRIPT_EXPORT_LIMITS.projectDocumentBytes),
  sha256,
  sourceRef: sourceRefSchema,
});
export const manuscriptExportSectionSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().optional(),
  sortOrder: z.number().int(),
  contentFile: sourcePath,
  /** Complete decoded file, including metadata/headings. Existing export builders own presentation. */
  content: z.string().max(MANUSCRIPT_EXPORT_LIMITS.chapterFileBytes),
  proof: manuscriptExportFileProofSchema,
});
export const manuscriptExportChapterSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  sortOrder: z.number().int().nonnegative(),
  sections: z.array(manuscriptExportSectionSchema).length(1),
  body: z.string().max(MANUSCRIPT_EXPORT_LIMITS.chapterFileBytes),
});
export const manuscriptExportVisualAssetRefSchema = z.strictObject({
  assetId: z.string().min(1).max(200),
  relativePath: sourcePath,
  sha256,
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  byteLength: z.number().int().nonnegative(),
  caption: z.string().max(1000).optional(),
  metadataWiped: z.boolean().default(true),
});

export const manuscriptExportVisualBundleSchema = z.strictObject({
  options: manuscriptExportVisualOptionsSchema,
  cover: manuscriptExportVisualAssetRefSchema.nullable(),
  volumeCovers: z
    .array(
      z.strictObject({
        volumeId: z.string().min(1).max(200),
        volumeTitle: z.string().min(1).max(300),
        asset: manuscriptExportVisualAssetRefSchema,
      }),
    )
    .default([]),
  chapterIllustrations: z
    .array(
      z.strictObject({
        chapterId: z.string().min(1).max(200),
        sceneId: z.string().min(1).max(200).optional(),
        passageAnchorHash: z.string().min(1).max(128).optional(),
        placement: z
          .enum(['chapter_header', 'scene_break', 'inline_anchor', 'chapter_footer'])
          .default('chapter_header'),
        asset: manuscriptExportVisualAssetRefSchema,
      }),
    )
    .default([]),
  characterGallery: z
    .array(
      z.strictObject({
        cardId: z.string().min(1).max(200),
        name: z.string().min(1).max(200),
        summary: z.string().max(2000).optional(),
        asset: manuscriptExportVisualAssetRefSchema,
      }),
    )
    .default([]),
  atlasInserts: z
    .array(
      z.strictObject({
        mapId: z.string().min(1).max(200),
        mapTitle: z.string().min(1).max(300),
        asset: manuscriptExportVisualAssetRefSchema,
      }),
    )
    .default([]),
  preflight: exportVisualPreflightReportSchema,
});

/** Fixed read evidence, never a source-observer current qualification or a write/execute grant. */
export const manuscriptExportSnapshotSchema = z
  .strictObject({
    kind: z.literal('manuscript-export-snapshot'),
    version: z.literal(1),
    captureId: z.uuid(),
    capturedAtMs: z.number().int().nonnegative(),
    verifiedAtMs: z.number().int().nonnegative(),
    projectPath: sourcePath,
    realProjectPath: sourcePath,
    work: sourceProjectIdentitySchema,
    project: z.strictObject({
      name: z.string().min(1),
      type: z.literal('novel'),
      version: z.number().int().nonnegative(),
    }),
    document: manuscriptExportFileProofSchema,
    chapters: z.array(manuscriptExportChapterSchema).max(MANUSCRIPT_EXPORT_LIMITS.chapterCount),
    totalManuscriptBytes: z
      .number()
      .int()
      .nonnegative()
      .max(MANUSCRIPT_EXPORT_LIMITS.totalManuscriptBytes),
    limits: manuscriptExportLimitsSchema,
    snapshotSha256: sha256,
    /** Optional additive Wave 9B visual bundle (omitted by legacy callers). */
    visualBundle: manuscriptExportVisualBundleSchema.optional(),
  })
  .superRefine((snapshot, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
    const checkRef = (
      proof: z.infer<typeof manuscriptExportFileProofSchema>,
      domain: 'project-document' | 'chapter-file',
      sourceId: string,
    ) => {
      const ref = proof.sourceRef;
      if (
        ref.work.namespace !== 'project' ||
        ref.work.registryId !== snapshot.work.registryId ||
        ref.work.workId !== snapshot.work.workId ||
        ref.domain !== domain ||
        ref.sourceId !== sourceId ||
        ref.contentHash !== proof.sha256 ||
        ref.locator?.kind !== domain ||
        ref.locator.key !== proof.relativePath ||
        ref.clock !==
          (domain === 'chapter-file' ? 'chapter-file-sha' : 'project-document-version') ||
        ref.revision !==
          (domain === 'chapter-file' ? proof.sha256 : String(snapshot.project.version))
      ) {
        issue('Manuscript file proof has a different work/source/revision binding');
      }
    };
    if (snapshot.verifiedAtMs < snapshot.capturedAtMs)
      issue('Manuscript verification precedes capture');
    if (snapshot.document.relativePath !== 'project.yaml')
      issue('Manuscript document proof is not project.yaml');
    checkRef(snapshot.document, 'project-document', 'project.yaml');
    if (
      snapshot.document.byteLength > snapshot.limits.projectDocumentBytes ||
      snapshot.chapters.length > snapshot.limits.chapterCount
    ) {
      issue('Captured manuscript exceeds its declared read limits');
    }
    let total = 0;
    const ids = new Set<string>();
    const files = new Set<string>();
    for (const [index, chapter] of snapshot.chapters.entries()) {
      if (chapter.sortOrder !== index || ids.has(chapter.id))
        issue('Manuscript chapter positions/identities are not unique canonical positions');
      ids.add(chapter.id);
      for (const section of chapter.sections) {
        if (
          section.contentFile !== section.proof.relativePath ||
          files.has(section.contentFile) ||
          chapter.body !== section.content
        ) {
          issue('Manuscript section/content proof is inconsistent');
        }
        files.add(section.contentFile);
        checkRef(section.proof, 'chapter-file', chapter.id);
        if (section.proof.byteLength > snapshot.limits.chapterFileBytes)
          issue('Chapter exceeds its declared read limit');
        total += section.proof.byteLength;
      }
    }
    if (total !== snapshot.totalManuscriptBytes || total > snapshot.limits.totalManuscriptBytes)
      issue('Manuscript total bytes are inconsistent or over limit');
  });
type ReadonlyData<T> = T extends object ? { readonly [K in keyof T]: ReadonlyData<T[K]> } : T;
export type ManuscriptExportLimits = ReadonlyData<z.infer<typeof manuscriptExportLimitsSchema>>;
export type ManuscriptExportRequest = ReadonlyData<z.infer<typeof manuscriptExportRequestSchema>>;
export type ManuscriptExportErrorCode = z.infer<typeof manuscriptExportErrorCodeSchema>;
export type ManuscriptExportFileProof = ReadonlyData<
  z.infer<typeof manuscriptExportFileProofSchema>
>;
export type ManuscriptExportSection = ReadonlyData<z.infer<typeof manuscriptExportSectionSchema>>;
export type ManuscriptExportChapter = ReadonlyData<z.infer<typeof manuscriptExportChapterSchema>>;
export type ManuscriptExportSnapshot = ReadonlyData<z.infer<typeof manuscriptExportSnapshotSchema>>;
export type ManuscriptExportVisualOptions = ReadonlyData<
  z.infer<typeof manuscriptExportVisualOptionsSchema>
>;
export type ExportVisualPreflightIssue = ReadonlyData<
  z.infer<typeof exportVisualPreflightIssueSchema>
>;
export type ExportVisualPreflightReport = ReadonlyData<
  z.infer<typeof exportVisualPreflightReportSchema>
>;
export type ManuscriptExportVisualAssetRef = ReadonlyData<
  z.infer<typeof manuscriptExportVisualAssetRefSchema>
>;
export type ManuscriptExportVisualBundle = ReadonlyData<
  z.infer<typeof manuscriptExportVisualBundleSchema>
>;
