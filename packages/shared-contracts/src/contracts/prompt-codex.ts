import { z } from 'zod';

const id = z.string().min(1).max(200);
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);

// ── 1. Strict Dual-Rail Isolation (Fail-Closed) ──

export const VISUAL_CONTENT_RAILS = ['general', 'adult_only'] as const;
export const visualContentRailSchema = z.enum(VISUAL_CONTENT_RAILS);
export type VisualContentRail = z.infer<typeof visualContentRailSchema>;

/**
 * Query-time rail gate (fail-closed):
 * requesting `adult_only` requires explicit `projectAdultRailEnabled === true`.
 */
export const visualRailQueryScopeSchema = z
  .object({
    requestedRail: visualContentRailSchema,
    projectAdultRailEnabled: z.boolean().default(false),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.requestedRail === 'adult_only' && !val.projectAdultRailEnabled) {
      ctx.addIssue({
        code: 'custom',
        path: ['requestedRail'],
        message: 'adult_only rail is blocked when projectAdultRailEnabled is false (fail-closed)',
      });
    }
  });
export type VisualRailQueryScope = z.infer<typeof visualRailQueryScopeSchema>;

/**
 * Pure fail-closed rail guard for both Main and Renderer consumers.
 * Throws if an `adult_only` query is attempted while adult rail is not explicitly enabled.
 */
export function assertVisualRailAccess(
  requestedRail: VisualContentRail,
  projectAdultRailEnabled: boolean,
): VisualContentRail {
  if (requestedRail === 'adult_only' && !projectAdultRailEnabled) {
    throw new Error('Visual rail access denied: adult_only requires projectAdultRailEnabled=true');
  }
  return requestedRail;
}

/**
 * Fail-closed item filter:
 * - Never returns `adult_only` entries unless BOTH `allowedRail === 'adult_only'` AND `projectAdultRailEnabled === true`.
 * - Any unknown/missing rail value is treated as non-general and rejected.
 */
export function filterByVisualRail<T extends { rail: VisualContentRail }>(
  items: readonly T[],
  allowedRail: VisualContentRail,
  projectAdultRailEnabled = false,
): T[] {
  const allowAdult = allowedRail === 'adult_only' && projectAdultRailEnabled === true;
  return items.filter((item) => {
    if (item.rail === 'general') return true;
    if (item.rail === 'adult_only') return allowAdult;
    return false;
  });
}

// ── 2. Personal Prompt Codex Schema ──

export const personalPromptCodexEntrySchema = z
  .object({
    entryId: id,
    title: z.string().min(1).max(300),
    sectionPath: z.array(z.string().min(1).max(160)).min(1).max(12),
    kind: z.enum([
      'style_recipe',
      'composition_pattern',
      'lighting_pattern',
      'multi_char_pattern',
      'comic_layout',
      'negative_guard',
      'tag_group',
      'nlu_template',
      'note',
    ]),
    targetGeneration: z.enum(['nai_v4_5', 'nai_v5', 'hybrid', 'natural_language']),
    rail: visualContentRailSchema,
    positivePrompt: z.string().max(12000),
    negativePrompt: z.string().max(6000).default(''),
    tags: z.array(z.string().min(1).max(160)).max(64).default([]),
    notesZh: z.string().max(4000).optional(),
    sourceCreditId: id.optional(),
  })
  .strict();
export type PersonalPromptCodexEntry = z.infer<typeof personalPromptCodexEntrySchema>;

export const personalPromptCodexSchema = z
  .object({
    codexId: id,
    formatVersion: z.literal(1),
    name: z.string().min(1).max(300),
    sourceOrigin: z.enum(['builtin_general_distilled', 'user_local_import']),
    sourceFormat: z.enum(['docx', 'markdown', 'csv', 'json', 'sqlite_seed']),
    sourceFileName: z.string().max(512).optional(),
    sourceSha256: sha256Hex.optional(),
    rail: visualContentRailSchema,
    entries: z.array(personalPromptCodexEntrySchema),
    importedAt: z.string().min(1),
  })
  .strict()
  .superRefine((codex, ctx) => {
    if (codex.sourceOrigin === 'builtin_general_distilled' && codex.rail !== 'general') {
      ctx.addIssue({
        code: 'custom',
        path: ['rail'],
        message: 'builtin_general_distilled codex must strictly use general rail',
      });
    }
    for (let i = 0; i < codex.entries.length; i++) {
      const entry = codex.entries[i];
      if (codex.sourceOrigin === 'builtin_general_distilled' && entry.rail !== 'general') {
        ctx.addIssue({
          code: 'custom',
          path: ['entries', i, 'rail'],
          message: 'builtin_general_distilled codex cannot contain adult_only entries',
        });
      }
      if (codex.rail === 'general' && entry.rail === 'adult_only') {
        ctx.addIssue({
          code: 'custom',
          path: ['entries', i, 'rail'],
          message: 'general-rail codex cannot contain adult_only entries (fail-closed)',
        });
      }
    }
  });
export type PersonalPromptCodex = z.infer<typeof personalPromptCodexSchema>;

// ── 2b. Personal Codex Directory/File Local Importer & On-Demand Community Dictionary Packs ──
// Never bundled into source/installer; downloaded/imported strictly into user-local profile SQLite FTS5
// with dual-rail `general | adult_only` isolation controlled by explicit user toggle.

import { PERSONAL_CODEX_SUPPORTED_EXTENSIONS } from './visual-studio-constants';
export { PERSONAL_CODEX_SUPPORTED_EXTENSIONS };
export type PersonalCodexSupportedExtension = (typeof PERSONAL_CODEX_SUPPORTED_EXTENSIONS)[number];

export const personalCodexImportRequestSchema = z
  .object({
    mode: z.enum(['files', 'directory']),
    recursive: z.boolean().optional(),
    paths: z.array(z.string().min(1).max(4096)).min(1).max(500),
    defaultRatingScope: visualContentRailSchema,
    autoDetectRatingScope: z.boolean().optional(),
    sourceLabel: z.string().min(1).max(200).optional(),
  })
  .strict();
export type PersonalCodexImportRequest = z.infer<typeof personalCodexImportRequestSchema>;

export const personalCodexSourceSummarySchema = z
  .object({
    sourceId: id,
    label: z.string().min(1).max(200),
    mode: z.enum(['files', 'directory']),
    rootPaths: z.array(z.string().min(1).max(4096)).min(1),
    enabled: z.boolean().default(true),
    generalEntryCount: z.number().int().nonnegative(),
    adultOnlyEntryCount: z.number().int().nonnegative(),
    importedAt: z.string().min(1),
  })
  .strict();
export type PersonalCodexSourceSummary = z.infer<typeof personalCodexSourceSummarySchema>;

export const COMMUNITY_DICTIONARY_PACK_IDS = [
  'a1111-danbooru-full',
  'dso-zh-full',
  'promptcard-synonyms-artists',
  'custom-url',
] as const;
export const communityDictionaryPackIdSchema = z.enum(COMMUNITY_DICTIONARY_PACK_IDS);
export type CommunityDictionaryPackId = z.infer<typeof communityDictionaryPackIdSchema>;

export const communityDictionaryPackFormatSchema = z.enum(['csv', 'json', 'zip', 'txt']);
export type CommunityDictionaryPackFormat = z.infer<typeof communityDictionaryPackFormatSchema>;

export const communityDictionaryPackDescriptorSchema = z
  .object({
    id: communityDictionaryPackIdSchema,
    name: z.string().min(1).max(200),
    author: z.string().min(1).max(200),
    license: z.string().min(1).max(160),
    description: z.string().min(1).max(1000),
    downloadUrl: z.string().max(1024),
    format: communityDictionaryPackFormatSchema,
    containsAdultTaggedEntries: z.boolean(),
    bundledInInstaller: z.literal(false).default(false),
    expectedSha256: sha256Hex.optional(),
    installed: z.boolean().optional(),
    installedAt: z.string().min(1).optional(),
    entryCount: z.number().int().nonnegative().optional(),
    enabled: z.boolean().optional(),
  })
  .strict()
  .superRefine((pack, ctx) => {
    if (pack.id !== 'custom-url' && pack.downloadUrl.trim().length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['downloadUrl'],
        message: 'built-in catalog dictionary pack must provide a public downloadUrl',
      });
    }
  });
export type CommunityDictionaryPackDescriptor = z.infer<
  typeof communityDictionaryPackDescriptorSchema
>;

export {
  BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG,
  BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS,
} from './visual-studio-constants';

export const communityDictionaryInstallRequestSchema = z
  .object({
    packId: communityDictionaryPackIdSchema,
    customUrl: z.string().min(1).max(1024).optional(),
    localArchivePath: z.string().min(1).max(4096).optional(),
    format: communityDictionaryPackFormatSchema.optional(),
    expectedSha256: sha256Hex.optional(),
    explicitUserConfirmed: z.literal(true),
  })
  .strict()
  .superRefine((req, ctx) => {
    if (req.packId === 'custom-url' && !req.customUrl && !req.localArchivePath) {
      ctx.addIssue({
        code: 'custom',
        path: ['customUrl'],
        message: 'custom-url pack installation requires either customUrl or localArchivePath',
      });
    }
  });
export type CommunityDictionaryInstallRequest = z.infer<
  typeof communityDictionaryInstallRequestSchema
>;

export const communityDictionaryInstallProgressSchema = z
  .object({
    packId: communityDictionaryPackIdSchema,
    stage: z.enum([
      'queued',
      'downloading',
      'verifying_sha256',
      'indexing_fts5',
      'completed',
      'cancelled',
      'error',
    ]),
    bytesDownloaded: z.number().int().nonnegative().default(0),
    totalBytes: z.number().int().positive().nullable().optional(),
    indexedEntries: z.number().int().nonnegative().default(0),
    generalCount: z.number().int().nonnegative().default(0),
    adultOnlyCount: z.number().int().nonnegative().default(0),
    errorMessage: z.string().max(1000).nullable().optional(),
  })
  .strict();
export type CommunityDictionaryInstallProgress = z.infer<
  typeof communityDictionaryInstallProgressSchema
>;

export const visualDictionaryScopePreferencesSchema = z
  .object({
    /** Fail-closed default false: only queries local adult_only entries when explicitly opted in by user. */
    includeLocalAdultRail: z.boolean().default(false),
    /** Opt-in blur shield for R18 visual studio (default false; explicit switch, Boss key, and per-asset force_blur remain available). */
    linkSafeVisualBlurShield: z.boolean().default(false),
    enabledCommunityPackIds: z.array(communityDictionaryPackIdSchema).default([]),
    enabledCodexSourceIds: z.array(id).default([]),
  })
  .strict();
export type VisualDictionaryScopePreferences = z.infer<
  typeof visualDictionaryScopePreferencesSchema
>;

// ── 3. Open-Source & Community Credits Attribution (Single Source of Truth for all 20 sources) ──

export const visualCreditIntegrationModeSchema = z.enum([
  'native_merged',
  'ts_ported',
  'indexed_data',
  'protocol_reused',
  'ui_library',
  'distilled_knowledge',
  'optional_download',
  'methodology_inspiration',
]);
export type VisualCreditIntegrationMode = z.infer<typeof visualCreditIntegrationModeSchema>;

export const visualCreditAttributionSchema = z
  .object({
    creditId: id,
    order: z.number().int().min(1).max(100),
    name: z.string().min(1).max(200),
    authors: z.array(z.string().min(1).max(200)).min(1).max(32),
    sourceUrl: z.string().min(1).max(1024),
    license: z.string().min(1).max(200),
    integrationMode: visualCreditIntegrationModeSchema,
    distilledContentSummary: z.string().min(1).max(1000),
    railScope: z.enum(['general', 'general_builtin_dual_import', 'dual_isolated']),
    bundledInInstaller: z.boolean(),
  })
  .strict();
export type VisualCreditAttribution = z.infer<typeof visualCreditAttributionSchema>;

// BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS re-exported from ./visual-studio-constants above.
