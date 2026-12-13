import { z } from 'zod';

export const ONBOARDING_V2_VERSION = '0.5.0-v2';
export const ONBOARDING_V3_VERSION = '0.5.0-v3';

export const ONBOARDING_MODAL_MODES = ['full', 'whats-new'] as const;
export const onboardingModalModeSchema = z.enum(ONBOARDING_MODAL_MODES);
export type OnboardingModalMode = z.infer<typeof onboardingModalModeSchema>;

export const GUIDE_SECTION_IDS = [
  'preferences',
  'connections',
  'resources',
  'images',
  'features',
] as const;
export const guideSectionIdSchema = z.enum(GUIDE_SECTION_IDS);
export type GuideSectionId = z.infer<typeof guideSectionIdSchema>;

export const onboardingTourStatusSchema = z.enum([
  'not-started',
  'in-progress',
  'completed',
  'skipped',
]);
export type OnboardingTourStatus = z.infer<typeof onboardingTourStatusSchema>;

/** Reading the guide changes only these preferences, never capability or execution authority. */
export const onboardingProgressSchema = z
  .object({
    contentVersion: z.string().min(1).max(80),
    status: z.enum(['not-started', 'in-progress', 'dismissed', 'completed']),
    sections: z.partialRecord(guideSectionIdSchema, z.enum(['seen', 'deferred'])).default({}),
    wizardStep: z.number().int().min(1).max(8).optional(),
    tourStatus: onboardingTourStatusSchema.optional(),
    tourStep: z.number().int().min(0).max(12).optional(),
    whatsNewSeenVersion: z.string().min(1).max(80).optional(),
  })
  .strict();
export type OnboardingProgress = z.infer<typeof onboardingProgressSchema>;
export type PreferencesPresence = 'present' | 'absent' | 'unavailable';

export interface OnboardingAutoOpenInput {
  onboarding?: OnboardingProgress;
  preferencesPresence: PreferencesPresence;
  preferencesReadState?: 'loading' | 'available' | 'unavailable';
  /** True when the user already has at least one configured model key (`modelConfig.keys.length > 0`). */
  hasConfiguredModels?: boolean;
}

function clampOnboardingWizardStep(step: number, fallback: number): number {
  const safe = Number.isFinite(step) ? Math.round(step) : fallback;
  return Math.min(8, Math.max(1, safe));
}

/**
 * Pure deterministic auto-open resolver for Compact Onboarding v3:
 * - Already seen current v3 (`whatsNewSeenVersion === ONBOARDING_V3_VERSION`) -> never auto-open (`null`).
 * - Legacy users (prior `completed` / `dismissed`, or missing onboarding record with
 *   `preferencesPresence === 'present'` / configured models) -> auto-open `'whats-new'` once.
 * - Users mid-way through v3 (`contentVersion === ONBOARDING_V3_VERSION && status === 'in-progress'`) ->
 *   do not force re-popup (`null`); welcome surface offers manual resume.
 * - Brand-new users -> auto-open `'full'` 4-step compact wizard.
 */
export function resolveAutoOnboardingModalMode(
  input: OnboardingAutoOpenInput,
): OnboardingModalMode | null {
  if (input.preferencesReadState && input.preferencesReadState !== 'available') {
    return null;
  }
  const { onboarding, preferencesPresence, hasConfiguredModels = false } = input;

  if (onboarding?.whatsNewSeenVersion === ONBOARDING_V3_VERSION) {
    return null;
  }

  if (onboarding?.status === 'completed' || onboarding?.status === 'dismissed') {
    return 'whats-new';
  }

  if (onboarding === undefined && (preferencesPresence === 'present' || hasConfiguredModels)) {
    return 'whats-new';
  }

  if (onboarding?.contentVersion === ONBOARDING_V3_VERSION && onboarding.status === 'in-progress') {
    return null;
  }

  if (preferencesPresence === 'unavailable' && onboarding === undefined && !hasConfiguredModels) {
    return null;
  }

  return 'full';
}

/**
 * Build the next OnboardingProgress when dismissing the `'whats-new'` guide.
 * Strictly merges ONLY `whatsNewSeenVersion` when prior progress exists so legacy users'
 * `contentVersion`, `status`, `sections`, `wizardStep`, `tourStatus`, and `tourStep` stay untouched.
 */
export function buildWhatsNewSeenProgress(
  existing?: OnboardingProgress,
  version: string = ONBOARDING_V3_VERSION,
): OnboardingProgress {
  if (existing) {
    return onboardingProgressSchema.parse({
      ...existing,
      whatsNewSeenVersion: version,
    });
  }
  return onboardingProgressSchema.parse({
    contentVersion: version,
    status: 'completed',
    sections: {},
    whatsNewSeenVersion: version,
  });
}

/**
 * Build the next OnboardingProgress when completing the full onboarding wizard.
 * Syncs `whatsNewSeenVersion` so brand-new users never receive a duplicate `'whats-new'` popup.
 */
export function buildCompletedOnboardingProgress(
  existing?: OnboardingProgress,
  wizardStep = 4,
  version: string = ONBOARDING_V3_VERSION,
): OnboardingProgress {
  return onboardingProgressSchema.parse({
    ...(existing?.tourStatus ? { tourStatus: existing.tourStatus } : {}),
    ...(existing?.tourStep !== undefined ? { tourStep: existing.tourStep } : {}),
    contentVersion: version,
    status: 'completed',
    sections: existing?.sections ?? {},
    wizardStep: clampOnboardingWizardStep(wizardStep, 4),
    whatsNewSeenVersion: version,
  });
}

/**
 * Build the next OnboardingProgress when skipping/closing the full onboarding wizard.
 * Preserves `status: 'completed'` (and existing metadata) if a completed user manually reopened the wizard.
 */
export function buildSkippedOnboardingProgress(
  existing?: OnboardingProgress,
  wizardStep = 1,
  version: string = ONBOARDING_V3_VERSION,
): OnboardingProgress {
  if (existing?.status === 'completed') {
    return onboardingProgressSchema.parse({
      ...existing,
      whatsNewSeenVersion: version,
    });
  }
  return onboardingProgressSchema.parse({
    ...(existing?.tourStatus ? { tourStatus: existing.tourStatus } : {}),
    ...(existing?.tourStep !== undefined ? { tourStep: existing.tourStep } : {}),
    contentVersion: version,
    status: 'dismissed',
    sections: existing?.sections ?? {},
    wizardStep: clampOnboardingWizardStep(wizardStep, 1),
    whatsNewSeenVersion: version,
  });
}

/**
 * Build the next OnboardingProgress when stepping through the full wizard.
 * Preserves `'completed'` if a completed user manually reopened the wizard.
 */
export function buildInProgressOnboardingProgress(
  existing?: OnboardingProgress,
  wizardStep = 1,
  version: string = ONBOARDING_V3_VERSION,
): OnboardingProgress {
  if (existing?.status === 'completed') {
    return onboardingProgressSchema.parse({
      ...existing,
      wizardStep: clampOnboardingWizardStep(wizardStep, existing.wizardStep ?? 1),
    });
  }
  return onboardingProgressSchema.parse({
    ...(existing?.tourStatus ? { tourStatus: existing.tourStatus } : {}),
    ...(existing?.tourStep !== undefined ? { tourStep: existing.tourStep } : {}),
    ...(existing?.whatsNewSeenVersion ? { whatsNewSeenVersion: existing.whatsNewSeenVersion } : {}),
    contentVersion: version,
    status: 'in-progress',
    sections: existing?.sections ?? {},
    wizardStep: clampOnboardingWizardStep(wizardStep, 1),
  });
}

export type GuideOwnerRead<T> =
  | { state: 'available'; value: T }
  | { state: 'loading' | 'unavailable'; reason?: string };

/** Published routes only. Documentation is a locator, not permission to execute a route. */
export const guideRouteSchema = z.enum([
  'settings:general',
  'settings:appearance',
  'settings:model',
  'settings:kb-index',
  'settings:research:doc-parser',
  'settings:about',
  'settings:privacy',
  'settings:agent',
  'settings:persona',
  'settings:usage',
  'page:overview',
  'page:writing',
  'page:materials',
  'page:structure',
  'page:setting',
  'page:character_graph',
  'page:world_map',
  'page:image_gen',
  'page:craft',
  'page:decon',
  'page:writing_rules',
  'workbench',
]);
export type GuideRoute = z.infer<typeof guideRouteSchema>;
export const appHelpEntrySchema = z
  .object({
    sectionId: guideSectionIdSchema,
    title: z.string().min(1).max(200),
    body: z.string().min(1).max(4000),
    route: guideRouteSchema,
  })
  .strict();
export const appHelpDocumentSchema = z
  .object({
    contentVersion: z.string().min(1).max(80),
    appVersion: z.string().min(1).max(40),
    entries: z.record(z.string().min(1).max(80), appHelpEntrySchema),
  })
  .passthrough();
export type AppHelpDocument = z.infer<typeof appHelpDocumentSchema>;
export const queryAppHelpSchema = z
  .object({
    sectionId: guideSectionIdSchema.optional(),
    query: z.string().trim().max(200).optional(),
    limit: z.number().int().min(1).max(8).default(5),
  })
  .strict();
export type QueryAppHelp = z.input<typeof queryAppHelpSchema>;

/** Bounded exact-text application documentation lookup; no filesystem or model calls. */
export function lookupAppHelp(
  documents: readonly { locale: string; source: string; document: AppHelpDocument }[],
  input: unknown,
) {
  const query = queryAppHelpSchema.parse(input);
  const terms = query.query?.toLocaleLowerCase().split(/\s+/).filter(Boolean) ?? [];
  const entries = documents.flatMap(({ locale, source, document }) =>
    Object.entries(document.entries)
      .filter(
        ([id, entry]) =>
          (!query.sectionId || entry.sectionId === query.sectionId) &&
          terms.every((term) =>
            `${id} ${entry.title} ${entry.body}`.toLocaleLowerCase().includes(term),
          ),
      )
      .map(([id, entry]) => ({
        id,
        ...entry,
        locale,
        contentVersion: document.contentVersion,
        appVersion: document.appVersion,
        provenance: { kind: 'bundled-app-help' as const, source },
      })),
  );
  return {
    kind: 'application-help' as const,
    entries: entries.slice(0, query.limit),
    hasMore: entries.length > query.limit,
  };
}
