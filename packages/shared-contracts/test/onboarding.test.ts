import { describe, expect, it } from 'vitest';
import {
  ONBOARDING_V2_VERSION,
  ONBOARDING_V3_VERSION,
  buildCompletedOnboardingProgress,
  buildInProgressOnboardingProgress,
  buildSkippedOnboardingProgress,
  buildWhatsNewSeenProgress,
  guideRouteSchema,
  lookupAppHelp,
  onboardingModalModeSchema,
  onboardingProgressSchema,
  onboardingTourStatusSchema,
  queryAppHelpSchema,
  resolveAutoOnboardingModalMode,
} from '../src/contracts/onboarding';
import { ONBOARDING_V3_VERSION as BARREL_V3_VERSION } from '../src/index';

describe('guide progress and bounded application help', () => {
  it('stores reading and v2/v3 wizard/tour/whats-new progress without accepting capability, credentials or grants', () => {
    expect(ONBOARDING_V2_VERSION).toBe('0.5.0-v2');
    expect(ONBOARDING_V3_VERSION).toBe('0.5.0-v3');
    expect(BARREL_V3_VERSION).toBe('0.5.0-v3');

    const progress = {
      contentVersion: 'v1',
      status: 'completed',
      sections: { resources: 'deferred' },
    };
    expect(onboardingProgressSchema.parse(progress)).toEqual(progress);

    const v2Progress = onboardingProgressSchema.parse({
      contentVersion: ONBOARDING_V2_VERSION,
      status: 'in-progress',
      wizardStep: 3,
      tourStatus: 'in-progress',
      tourStep: 4,
    });
    expect(v2Progress).toEqual({
      contentVersion: '0.5.0-v2',
      status: 'in-progress',
      sections: {},
      wizardStep: 3,
      tourStatus: 'in-progress',
      tourStep: 4,
    });

    const v3Progress = onboardingProgressSchema.parse({
      contentVersion: ONBOARDING_V3_VERSION,
      status: 'completed',
      wizardStep: 8,
      tourStatus: 'completed',
      tourStep: 5,
      whatsNewSeenVersion: ONBOARDING_V3_VERSION,
    });
    expect(v3Progress).toEqual({
      contentVersion: '0.5.0-v3',
      status: 'completed',
      sections: {},
      wizardStep: 8,
      tourStatus: 'completed',
      tourStep: 5,
      whatsNewSeenVersion: '0.5.0-v3',
    });

    expect(onboardingTourStatusSchema.options).toEqual([
      'not-started',
      'in-progress',
      'completed',
      'skipped',
    ]);
    expect(onboardingModalModeSchema.options).toEqual(['full', 'whats-new']);
    expect(guideRouteSchema.safeParse('page:overview').success).toBe(true);
    for (const newRoute of [
      'page:craft',
      'page:decon',
      'page:writing_rules',
      'settings:agent',
      'settings:persona',
      'settings:usage',
    ]) {
      expect(guideRouteSchema.safeParse(newRoute).success).toBe(true);
    }

    for (const invalid of [
      { ...progress, ready: true },
      { ...progress, apiKey: 'secret' },
      { ...progress, grant: 'execution' },
      { ...progress, wizardStep: 0 },
      { ...progress, wizardStep: 9 },
      { ...progress, wizardStep: 2.5 },
      { ...progress, tourStep: -1 },
      { ...progress, tourStep: 13 },
      { ...progress, tourStatus: 'granted' },
      { ...progress, whatsNewSeenVersion: '' },
      { ...progress, whatsNewSeenVersion: 'v'.repeat(81) },
    ]) {
      expect(onboardingProgressSchema.safeParse(invalid).success).toBe(false);
    }
    expect(
      onboardingProgressSchema.safeParse({ ...progress, sections: { unknown: 'seen' } }).success,
    ).toBe(false);
  });

  it('resolves deterministic auto-open modal mode for new, legacy, paused, and seen users', () => {
    // Gate: unavailable / loading preferences never auto-open
    expect(
      resolveAutoOnboardingModalMode({
        preferencesPresence: 'absent',
        preferencesReadState: 'loading',
      }),
    ).toBeNull();
    expect(
      resolveAutoOnboardingModalMode({
        preferencesPresence: 'unavailable',
        preferencesReadState: 'unavailable',
      }),
    ).toBeNull();

    // Brand-new user -> full 4-step wizard
    expect(
      resolveAutoOnboardingModalMode({
        preferencesPresence: 'absent',
        preferencesReadState: 'available',
      }),
    ).toBe('full');
    expect(
      resolveAutoOnboardingModalMode({
        onboarding: { contentVersion: ONBOARDING_V2_VERSION, status: 'not-started', sections: {} },
        preferencesPresence: 'present',
        preferencesReadState: 'available',
      }),
    ).toBe('full');

    // Legacy completed / dismissed user without v3 seen -> single whats-new popup
    expect(
      resolveAutoOnboardingModalMode({
        onboarding: {
          contentVersion: ONBOARDING_V2_VERSION,
          status: 'completed',
          sections: {},
          wizardStep: 4,
        },
        preferencesPresence: 'present',
        preferencesReadState: 'available',
      }),
    ).toBe('whats-new');
    expect(
      resolveAutoOnboardingModalMode({
        onboarding: {
          contentVersion: 'v1',
          status: 'dismissed',
          sections: { resources: 'deferred' },
        },
        preferencesPresence: 'present',
        preferencesReadState: 'available',
      }),
    ).toBe('whats-new');

    // Earlier legacy user with no onboarding field but existing preferences or configured models -> whats-new
    expect(
      resolveAutoOnboardingModalMode({
        onboarding: undefined,
        preferencesPresence: 'present',
        preferencesReadState: 'available',
      }),
    ).toBe('whats-new');
    expect(
      resolveAutoOnboardingModalMode({
        onboarding: undefined,
        preferencesPresence: 'absent',
        preferencesReadState: 'available',
        hasConfiguredModels: true,
      }),
    ).toBe('whats-new');

    // Paused v3 in-progress user -> do not force re-popup
    expect(
      resolveAutoOnboardingModalMode({
        onboarding: {
          contentVersion: ONBOARDING_V3_VERSION,
          status: 'in-progress',
          sections: {},
          wizardStep: 2,
        },
        preferencesPresence: 'present',
        preferencesReadState: 'available',
      }),
    ).toBeNull();

    // Already saw v3 -> never auto-open again
    expect(
      resolveAutoOnboardingModalMode({
        onboarding: {
          contentVersion: ONBOARDING_V2_VERSION,
          status: 'completed',
          sections: {},
          whatsNewSeenVersion: ONBOARDING_V3_VERSION,
        },
        preferencesPresence: 'present',
        preferencesReadState: 'available',
      }),
    ).toBeNull();
    expect(
      resolveAutoOnboardingModalMode({
        onboarding: {
          contentVersion: ONBOARDING_V3_VERSION,
          status: 'dismissed',
          sections: {},
          wizardStep: 1,
          whatsNewSeenVersion: ONBOARDING_V3_VERSION,
        },
        preferencesPresence: 'present',
        preferencesReadState: 'available',
      }),
    ).toBeNull();
  });

  it('builds non-destructive progress updates for whats-new, complete, skip, and in-progress transitions', () => {
    const legacy = onboardingProgressSchema.parse({
      contentVersion: ONBOARDING_V2_VERSION,
      status: 'completed',
      sections: { preferences: 'seen', resources: 'deferred' },
      wizardStep: 4,
      tourStatus: 'completed',
      tourStep: 5,
    });

    // Dismissing whats-new ONLY merges whatsNewSeenVersion
    expect(buildWhatsNewSeenProgress(legacy)).toEqual({
      ...legacy,
      whatsNewSeenVersion: ONBOARDING_V3_VERSION,
    });

    // Earlier legacy user with undefined onboarding
    expect(buildWhatsNewSeenProgress(undefined)).toEqual({
      contentVersion: ONBOARDING_V3_VERSION,
      status: 'completed',
      sections: {},
      whatsNewSeenVersion: ONBOARDING_V3_VERSION,
    });

    // New user completing or skipping writes whatsNewSeenVersion to prevent duplicate whats-new popup
    expect(buildCompletedOnboardingProgress(undefined, 4)).toEqual({
      contentVersion: ONBOARDING_V3_VERSION,
      status: 'completed',
      sections: {},
      wizardStep: 4,
      whatsNewSeenVersion: ONBOARDING_V3_VERSION,
    });
    expect(buildSkippedOnboardingProgress(undefined, 2)).toEqual({
      contentVersion: ONBOARDING_V3_VERSION,
      status: 'dismissed',
      sections: {},
      wizardStep: 2,
      whatsNewSeenVersion: ONBOARDING_V3_VERSION,
    });

    // Manually reopening full wizard on an already-completed user never downgrades status to dismissed or in-progress
    expect(buildSkippedOnboardingProgress(legacy, 2)).toEqual({
      ...legacy,
      whatsNewSeenVersion: ONBOARDING_V3_VERSION,
    });
    expect(buildInProgressOnboardingProgress(legacy, 2)).toEqual({
      ...legacy,
      wizardStep: 2,
    });
    expect(buildInProgressOnboardingProgress(undefined, 2)).toEqual({
      contentVersion: ONBOARDING_V3_VERSION,
      status: 'in-progress',
      sections: {},
      wizardStep: 2,
    });
  });

  it('filters by section and words, returns versioned provenance and respects its output limit', () => {
    const document = {
      contentVersion: 'v1',
      appVersion: '0.5.0',
      entries: {
        embedding: {
          sectionId: 'resources' as const,
          title: 'Local retrieval',
          body: 'Download embeddings in settings.',
          route: 'settings:kb-index' as const,
        },
        parser: {
          sectionId: 'resources' as const,
          title: 'Local parsing',
          body: 'Configure PDF parsing.',
          route: 'settings:research:doc-parser' as const,
        },
        writing: {
          sectionId: 'features' as const,
          title: 'Local editing',
          body: 'Write without models.',
          route: 'page:writing' as const,
        },
      },
    };
    const result = lookupAppHelp([{ locale: 'en-US', source: 'guide.yaml', document }], {
      sectionId: 'resources',
      query: 'local',
      limit: 1,
    });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      id: 'embedding',
      contentVersion: 'v1',
      route: 'settings:kb-index',
      provenance: { kind: 'bundled-app-help', source: 'guide.yaml' },
    });
    expect(result.hasMore).toBe(true);
    expect(
      lookupAppHelp([{ locale: 'en-US', source: 'guide.yaml', document }], {
        query: 'invented feature',
      }).entries,
    ).toEqual([]);
  });
  it('refuses path, execution and excessive query inputs at the tool boundary', () => {
    for (const input of [
      { projectPath: '/private' },
      { execute: 'open' },
      { limit: 9 },
      { limit: 0 },
      { query: 'x'.repeat(201) },
    ]) {
      expect(queryAppHelpSchema.safeParse(input).success).toBe(false);
    }
  });
});
