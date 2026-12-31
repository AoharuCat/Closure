import { z } from 'zod';
import { craftTeachingAnchorSchema } from './closure-craft-card';
import {
  STYLE_EXEMPLAR_DENSITY_TIERS,
  STYLE_EXEMPLAR_ORIGINS,
  STYLE_EXEMPLAR_SCENE_TYPES,
  type StyleExemplarDensityTier,
  type StyleExemplarSceneType,
} from './style-exemplars-constants';

export * from './style-exemplars-constants';

const MATERIAL_ID_PATTERN = /^mat-[0-9a-f]{12}$/;
const DECON_JOB_ID_PATTERN = /^decon-[0-9a-f]{12}$/;

export const styleExemplarSceneTypeSchema = z.enum(STYLE_EXEMPLAR_SCENE_TYPES);
export const styleExemplarDensityTierSchema = z.enum(STYLE_EXEMPLAR_DENSITY_TIERS);
export const styleExemplarRatingScopeSchema = z.enum(['general', 'adult_only']);
export type StyleExemplarRatingScope = z.infer<typeof styleExemplarRatingScopeSchema>;

export const styleExemplarOriginSchema = z.enum(STYLE_EXEMPLAR_ORIGINS);

export const styleExemplarItemSchema = z.object({
  id: z.string().min(1).max(64),
  sceneType: styleExemplarSceneTypeSchema,
  secondarySceneTypes: z.array(styleExemplarSceneTypeSchema).max(2).default([]),
  moodTags: z.array(z.string().min(1).max(24)).max(6).default([]),
  title: z.string().min(1).max(80),
  excerptText: z.string().min(100).max(4200),
  craftNote: z.string().min(1).max(160).optional(),
  charCount: z.number().int().positive(),
  score: z.number().min(0).max(100).default(75),
  pinned: z.boolean().default(false),
  excluded: z.boolean().default(false),
  origin: styleExemplarOriginSchema.default('decon_auto'),
  tasteItemIds: z.array(z.string().min(1).max(64)).max(16).optional(),
  authorNote: z.string().max(400).optional(),
  chapterLabel: z.string().max(80).optional(),
  // Reuse craftTeachingAnchorSchema directly (= deconSpanSchema) to avoid a circular import with closure-decon.ts.
  sourceAnchor: craftTeachingAnchorSchema.optional(),
  ratingScope: styleExemplarRatingScopeSchema.default('general'),
});
export type StyleExemplarItem = z.infer<typeof styleExemplarItemSchema>;
export type StyleExemplarEntry = StyleExemplarItem;

export const deconStyleProperNounSchema = z.object({
  term: z.string().min(2).max(40),
  type: z.enum(['person', 'place', 'organization', 'item', 'concept']),
  frequency: z.number().int().nonnegative().default(1),
});
export type DeconStyleProperNoun = z.infer<typeof deconStyleProperNounSchema>;

export const deconStyleExemplarPackSchema = z.object({
  schemaVersion: z.literal(1),
  mode: z.enum(['style_only', 'full_decon']),
  bookTitle: z.string().min(1).nullable(),
  materialId: z.string().regex(MATERIAL_ID_PATTERN),
  materialRef: z.string().min(1).optional(),
  sourceJobId: z.string().regex(DECON_JOB_ID_PATTERN).optional(),
  ratingScope: styleExemplarRatingScopeSchema.default('general'),
  exemplars: z.array(styleExemplarItemSchema).min(1).max(30),
  prohibitions: z.array(z.string().min(1).max(160)).max(12).default([]),
  sourceProperNouns: z.array(deconStyleProperNounSchema).max(300).default([]),
  extractedAt: z.string().min(1),
});
export type DeconStyleExemplarPack = z.infer<typeof deconStyleExemplarPackSchema>;

export const styleExemplarCustomBudgetSchema = z.object({
  pinnedCount: z.number().int().min(1).max(5).default(4),
  dynamicCount: z.number().int().min(0).max(4).default(3),
  totalCharBudget: z.number().int().min(1500).max(18000).default(14500),
});
export type StyleExemplarCustomBudget = z.infer<typeof styleExemplarCustomBudgetSchema>;

export const projectStyleExemplarSourceSchema = z.object({
  kind: z.enum(['decon', 'manual']),
  jobId: z.string().min(1).optional(),
  materialId: z.string().min(1).optional(),
  materialRef: z.string().min(1).optional(),
  bookTitle: z.string().min(1).nullable().optional(),
  syncedAt: z.string().min(1),
});
export type ProjectStyleExemplarSource = z.infer<typeof projectStyleExemplarSourceSchema>;

export const projectStyleExemplarLibrarySchema = z.object({
  schemaVersion: z.literal(1),
  enabled: z.boolean().default(true),
  muteAbstractStyleRules: z.boolean().default(true),
  densityTier: styleExemplarDensityTierSchema.default('deep'),
  customBudget: styleExemplarCustomBudgetSchema.optional(),
  ratingScope: styleExemplarRatingScopeSchema.default('general'),
  source: projectStyleExemplarSourceSchema.optional(),
  exemplars: z.array(styleExemplarItemSchema).max(40).default([]),
  prohibitions: z.array(z.string().min(1).max(160)).max(12).default([]),
  sourceProperNouns: z.array(deconStyleProperNounSchema).max(300).default([]),
  updatedAt: z.string().min(1),
});
export type ProjectStyleExemplarLibrary = z.infer<typeof projectStyleExemplarLibrarySchema>;

// ── IPC Request / Response DTOs (`style-exemplars:load` / `style-exemplars:mutate`) ──

export const styleExemplarsLoadRequestSchema = z.object({
  projectPath: z.string().min(1).optional(),
  mode: z.enum(['project', 'decon_job', 'material_chapters', 'material_chapter_paragraphs']),
  jobId: z.string().regex(DECON_JOB_ID_PATTERN).optional(),
  materialRef: z.string().min(1).optional(),
  chapterIndex: z.number().int().nonnegative().optional(),
  search: z.string().max(120).optional(),
});
export type StyleExemplarsLoadRequest = z.infer<typeof styleExemplarsLoadRequestSchema>;

export interface StyleExemplarMaterialChapterSummary {
  readonly chapterIndex: number;
  readonly title: string;
  readonly charCount: number;
  readonly paragraphCount: number;
}

export interface StyleExemplarMaterialParagraph {
  readonly paraIndex: number;
  readonly charStart: number;
  readonly charEnd: number;
  readonly text: string;
}

export interface StyleExemplarsLoadResult {
  readonly ok: boolean;
  readonly library?: ProjectStyleExemplarLibrary | null;
  readonly exemplarPack?: DeconStyleExemplarPack | null;
  readonly hiddenByTrack?: boolean;
  readonly chapters?: readonly StyleExemplarMaterialChapterSummary[];
  readonly paragraphs?: readonly StyleExemplarMaterialParagraph[];
  readonly chapterTitle?: string;
  readonly error?: string;
}

export const styleExemplarsMutateRequestSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('save'),
    projectPath: z.string().min(1),
    library: projectStyleExemplarLibrarySchema,
  }),
  z.object({
    action: z.literal('bind_from_decon'),
    projectPath: z.string().min(1),
    jobId: z.string().regex(DECON_JOB_ID_PATTERN),
    densityTier: styleExemplarDensityTierSchema.optional(),
    muteAbstractStyleRules: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('pick_material_passage'),
    projectPath: z.string().min(1).optional(),
    target: z.enum(['project', 'decon_job']),
    jobId: z.string().regex(DECON_JOB_ID_PATTERN).optional(),
    materialRef: z.string().min(1),
    chapterIndex: z.number().int().nonnegative(),
    paraStart: z.number().int().nonnegative(),
    paraEnd: z.number().int().nonnegative(),
    sceneType: styleExemplarSceneTypeSchema,
    replaceExemplarId: z.string().min(1).max(64).optional(),
    title: z.string().min(1).max(80).optional(),
    pinned: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('mutate_decon_exemplars'),
    projectPath: z.string().min(1).optional(),
    jobId: z.string().regex(DECON_JOB_ID_PATTERN),
    exemplars: z.array(styleExemplarItemSchema).min(1).max(30),
  }),
  z.object({
    action: z.literal('promote_decon_scene'),
    projectPath: z.string().min(1),
    jobId: z.string().regex(DECON_JOB_ID_PATTERN),
    unit: z.string().min(1).max(80),
    sceneType: styleExemplarSceneTypeSchema.optional(),
    title: z.string().min(1).max(80).optional(),
    pinned: z.boolean().optional(),
  }),
]);
export type StyleExemplarsMutateRequest = z.infer<typeof styleExemplarsMutateRequestSchema>;

export interface StyleExemplarsMutateResult {
  readonly ok: boolean;
  readonly library?: ProjectStyleExemplarLibrary | null;
  readonly exemplarPack?: DeconStyleExemplarPack | null;
  readonly styleConfirmed?: boolean;
  readonly error?: string;
}

export interface StyleExemplarDeliveredTitle {
  readonly id: string;
  readonly title: string;
  readonly sceneType: StyleExemplarSceneType;
  readonly slot: 'pinned' | 'dynamic';
  readonly charCount: number;
}

export interface StyleExemplarDeliverySummary {
  readonly densityTier: StyleExemplarDensityTier;
  readonly pinnedCount: number;
  readonly pinnedChars: number;
  readonly dynamicCount: number;
  readonly dynamicChars: number;
  readonly abstractStyleMuted: boolean;
  readonly deliveredTitles: readonly StyleExemplarDeliveredTitle[];
}

export interface StyleExemplarsDesktopApi {
  loadStyleExemplars(input: StyleExemplarsLoadRequest): Promise<StyleExemplarsLoadResult>;
  mutateStyleExemplars(input: StyleExemplarsMutateRequest): Promise<StyleExemplarsMutateResult>;
}
