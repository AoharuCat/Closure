import { z } from 'zod';

const id = z.string().min(1).max(200);
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);

// ── 1. Optional On-Demand Local Visual Tools (Never Bundled in Installer; SHA-256 Verified) ──

export const OPTIONAL_LOCAL_VISUAL_TOOL_IDS = [
  'realesrgan_ncnn_vulkan',
  'waifu2x_caffe',
  'camie_tagger_v2',
  'joytag',
  'wd14_tagger',
  'florence_2',
] as const;
export const optionalLocalVisualToolIdSchema = z.enum(OPTIONAL_LOCAL_VISUAL_TOOL_IDS);
export type OptionalLocalVisualToolId = z.infer<typeof optionalLocalVisualToolIdSchema>;

export const optionalLocalVisualToolCategorySchema = z.enum(['upscaler', 'reverse_tagger']);
export type OptionalLocalVisualToolCategory = z.infer<typeof optionalLocalVisualToolCategorySchema>;

export const optionalLocalVisualToolPlatformSchema = z.enum([
  'win32-x64',
  'darwin-arm64',
  'darwin-x64',
  'linux-x64',
]);
export type OptionalLocalVisualToolPlatform = z.infer<typeof optionalLocalVisualToolPlatformSchema>;

export const optionalLocalVisualToolModelSchema = z
  .object({
    modelId: id,
    label: z.string().min(1).max(160),
    sha256: sha256Hex,
    approxSizeBytes: z.number().int().positive(),
  })
  .strict();
export type OptionalLocalVisualToolModel = z.infer<typeof optionalLocalVisualToolModelSchema>;

/**
 * Download descriptor for an opt-in local visual tool binary/weights package.
 * Enforces `bundledByDefault: false`, `requiresExplicitUserConfirmation: true`, and SHA-256 verification.
 */
export const optionalLocalVisualToolDescriptorSchema = z
  .object({
    toolId: optionalLocalVisualToolIdSchema,
    name: z.string().min(1).max(160),
    category: optionalLocalVisualToolCategorySchema,
    bundledByDefault: z.literal(false),
    requiresExplicitUserConfirmation: z.literal(true),
    license: z.string().min(1).max(120),
    upstreamAuthor: z.string().min(1).max(160),
    upstreamUrl: z.string().min(1).max(1024),
    version: z.string().min(1).max(64),
    downloadUrl: z.string().min(1).max(1024),
    sha256: sha256Hex,
    approxSizeBytes: z.number().int().positive(),
    supportedPlatforms: z.array(optionalLocalVisualToolPlatformSchema).min(1),
    supportedScales: z.array(z.union([z.literal(2), z.literal(3), z.literal(4)])).optional(),
    supportsRatingRailSplit: z.boolean().default(false),
    models: z.array(optionalLocalVisualToolModelSchema).max(16).default([]),
  })
  .strict();
export type OptionalLocalVisualToolDescriptor = z.infer<
  typeof optionalLocalVisualToolDescriptorSchema
>;

export interface OptionalLocalVisualToolRegistryMeta {
  readonly toolId: OptionalLocalVisualToolId;
  readonly name: string;
  readonly category: OptionalLocalVisualToolCategory;
  readonly bundledByDefault: false;
  readonly sha256VerificationRequired: true;
  readonly license: string;
  readonly upstreamAuthor: string;
  readonly upstreamUrl: string;
  readonly supportsRatingRailSplit: boolean;
}

export { OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META } from './visual-studio-constants';

export const optionalLocalVisualToolCalibrationStatusSchema = z.enum([
  'ready',
  'pending_sha256_calibration',
]);
export type OptionalLocalVisualToolCalibrationStatus = z.infer<
  typeof optionalLocalVisualToolCalibrationStatusSchema
>;

export const optionalLocalVisualToolOsPlatformSchema = z.enum(['win32', 'darwin', 'linux']);
export type OptionalLocalVisualToolOsPlatform = z.infer<
  typeof optionalLocalVisualToolOsPlatformSchema
>;

export const vulkanPrecheckReasonCodeSchema = z.enum([
  'missing_icd',
  'missing_libvulkan',
  'missing_both',
]);
export type VulkanPrecheckReasonCode = z.infer<typeof vulkanPrecheckReasonCodeSchema>;

export const vulkanPrecheckStatusSchema = z
  .object({
    available: z.boolean(),
    skipped: z.boolean().optional(),
    icdFiles: z.array(z.string().max(1024)).max(128).optional(),
    hasLibVulkan: z.boolean().optional(),
    libVulkanPath: z.string().max(1024).nullable().optional(),
    reasonCode: vulkanPrecheckReasonCodeSchema.optional(),
  })
  .strict();
export type VulkanPrecheckStatus = z.infer<typeof vulkanPrecheckStatusSchema>;

export const optionalLocalVisualToolStatusSchema = z
  .object({
    toolId: optionalLocalVisualToolIdSchema,
    installed: z.boolean(),
    verifiedSha256: sha256Hex.nullable(),
    installedVersion: z.string().max(64).nullable(),
    installDir: z.string().max(4096).nullable(),
    state: z.enum(['not_installed', 'downloading', 'verifying', 'ready', 'error']),
    downloadAvailable: z.boolean().optional(),
    calibrationStatus: optionalLocalVisualToolCalibrationStatusSchema.optional(),
    executableReady: z.boolean().optional(),
    executableRelPath: z.string().max(1024).nullable().optional(),
    supportedPlatforms: z.array(optionalLocalVisualToolOsPlatformSchema).min(1).optional(),
    platformSupported: z.boolean().optional(),
    vulkanPrecheck: vulkanPrecheckStatusSchema.optional(),
    customExecutablePath: z.string().max(4096).nullable().optional(),
    progressRatio: z.number().min(0).max(1).optional(),
    errorMessage: z.string().max(1000).nullable().optional(),
  })
  .strict();
export type OptionalLocalVisualToolStatus = z.infer<typeof optionalLocalVisualToolStatusSchema>;

export const pickPublishToolPathInputSchema = z
  .object({
    toolId: optionalLocalVisualToolIdSchema,
    clear: z.boolean().optional(),
  })
  .strict();
export type PickPublishToolPathInput = z.infer<typeof pickPublishToolPathInputSchema>;

export const pickPublishToolPathResultSchema = z
  .object({
    toolId: optionalLocalVisualToolIdSchema,
    canceled: z.boolean(),
    cleared: z.boolean().optional(),
    customExecutablePath: z.string().max(4096).nullable(),
    status: optionalLocalVisualToolStatusSchema,
  })
  .strict();
export type PickPublishToolPathResult = z.infer<typeof pickPublishToolPathResultSchema>;

// ── 2. Publish Pipeline (Hardlink Staging -> Upscale -> Mutually Exclusive Restore/Wipe -> Rename) ──

export const publishMetadataPolicySchema = z.enum([
  'restore_original_for_archive',
  'wipe_all_for_public_release',
]);
export type PublishMetadataPolicy = z.infer<typeof publishMetadataPolicySchema>;

export const publishRenameSegmentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('literal'), value: z.string().min(1).max(80) }).strict(),
  z.object({ kind: z.literal('date'), format: z.enum(['YYYYMMDD', 'YYYY-MM-DD']) }).strict(),
  z.object({ kind: z.literal('book_title') }).strict(),
  z.object({ kind: z.literal('volume_index') }).strict(),
  z.object({ kind: z.literal('subject_name') }).strict(),
  z
    .object({ kind: z.literal('sequence'), padWidth: z.number().int().min(2).max(6).default(3) })
    .strict(),
  z
    .object({ kind: z.literal('random_hex'), length: z.number().int().min(4).max(12).default(6) })
    .strict(),
]);
export type PublishRenameSegment = z.infer<typeof publishRenameSegmentSchema>;

export const visualPublishPipelineRequestSchema = z
  .object({
    jobId: id,
    projectId: id,
    sourceAssetIds: z.array(id).min(1).max(500),
    useHardlinkStaging: z.boolean().default(true),
    /** Hardlink safety invariant: detach file copy if st_nlink > 1 before mutating metadata bytes. */
    detachBeforeWrite: z.literal(true),
    upscale: z
      .object({
        enabled: z.boolean(),
        toolId: z.enum(['realesrgan_ncnn_vulkan', 'waifu2x_caffe']),
        modelId: id,
        scale: z.union([z.literal(2), z.literal(3), z.literal(4)]),
      })
      .strict()
      .optional(),
    metadataPolicy: publishMetadataPolicySchema,
    writeNullCommentOnWipe: z.boolean().default(true),
    stripJpegExifAndXmp: z.boolean().default(true),
    outputFormat: z.enum(['png', 'jpeg', 'webp']).default('png'),
    renameSegments: z.array(publishRenameSegmentSchema).min(1).max(16),
    outputDir: z.string().min(1).max(4096),
  })
  .strict();
export type VisualPublishPipelineRequest = z.infer<typeof visualPublishPipelineRequestSchema>;

export const visualPublishArtifactSchema = z
  .object({
    artifactId: id,
    sourceAssetId: id,
    outputPath: z.string().min(1).max(4096),
    outputFileName: z.string().min(1).max(512),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    byteLength: z.number().int().nonnegative(),
    sha256: sha256Hex,
    upscaledWith: z.enum(['realesrgan_ncnn_vulkan', 'waifu2x_caffe']).nullable(),
    metadataPolicyApplied: publishMetadataPolicySchema,
    createdAt: z.string().min(1),
  })
  .strict();
export type VisualPublishArtifact = z.infer<typeof visualPublishArtifactSchema>;

// ── 3. Poster Export Contracts (Character Graph / Covers / Dossier) ──

export const visualPosterExportSpecSchema = z
  .object({
    posterKind: z.enum([
      'character_graph',
      'book_cover_composite',
      'volume_cover_composite',
      'character_dossier_sheet',
    ]),
    format: z.enum(['png', 'svg', 'jpeg']),
    width: z.number().int().min(256).max(8192),
    height: z.number().int().min(256).max(8192),
    includeAvatars: z.boolean().default(true),
    includeFactionEmblems: z.boolean().default(true),
    includeDualTrackLegend: z.boolean().default(false),
    metadataPolicy: publishMetadataPolicySchema.default('wipe_all_for_public_release'),
    publicOnlyRedaction: z.boolean().default(true),
  })
  .strict();
export type VisualPosterExportSpec = z.infer<typeof visualPosterExportSpecSchema>;
