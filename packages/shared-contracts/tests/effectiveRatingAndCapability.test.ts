import { describe, expect, it } from 'vitest';
import {
  AGENT_CAPABILITY_MODES,
  canExecuteDirectWriteForCapability,
  canStartBatchForCapability,
  detectConservativeRatingScope,
  doesEffectiveRatingTrackAllowAdult,
  EFFECTIVE_RATING_TRACKS,
  effectiveRatingTrackSchema,
  isReadOnlyAgentCapability,
  migrateAgentCapabilityMode,
  migrateWorkbenchState,
  projectMetaSchema,
  resolveAgentCapabilityMode,
  resolveEffectiveRatingTrack,
  shouldExcludeChapterFromTrack,
  stricterAgentCapabilityMode,
} from '../src/index';
import { craftKbResetOverlayInputSchema } from '../src/server';

describe('EffectiveRatingTrack authoritative contract', () => {
  it('exposes the four canonical effective rating tracks', () => {
    expect(EFFECTIVE_RATING_TRACKS).toEqual([
      'all_ages',
      'adult_only',
      'dual_track_public',
      'dual_track_adult',
    ]);
    for (const track of EFFECTIVE_RATING_TRACKS) {
      expect(effectiveRatingTrackSchema.parse(track)).toBe(track);
    }
  });

  it('fails closed when input or dual-track chapter distributionMode is missing', () => {
    expect(resolveEffectiveRatingTrack(undefined)).toMatchObject({
      track: 'all_ages',
      allowAdult: false,
      ratingScope: 'general',
      source: 'fail_closed',
    });
    expect(
      resolveEffectiveRatingTrack({
        bookDistributionProfile: 'dual_track_hybrid',
      }),
    ).toMatchObject({
      track: 'dual_track_public',
      allowAdult: false,
      ratingScope: 'general',
      source: 'fail_closed',
    });
    expect(
      resolveEffectiveRatingTrack({
        bookDistributionProfile: 'dual_track_hybrid',
        chapterDistributionMode: 'public_platform',
      }),
    ).toMatchObject({
      track: 'dual_track_public',
      allowAdult: false,
      ratingScope: 'general',
      source: 'chapter_override',
    });
  });

  it('unlocks dual_track_adult only when chapterDistributionMode is internal_unlocked', () => {
    const decision = resolveEffectiveRatingTrack({
      bookDistributionProfile: 'dual_track_hybrid',
      chapterDistributionMode: 'internal_unlocked',
    });
    expect(decision).toMatchObject({
      track: 'dual_track_adult',
      allowAdult: true,
      ratingScope: 'adult_only',
      source: 'chapter_override',
    });
    expect(doesEffectiveRatingTrackAllowAdult(decision.track)).toBe(true);
  });

  it('never lets public_serialized escalate via chapter override or legacy tag', () => {
    const decision = resolveEffectiveRatingTrack({
      bookDistributionProfile: 'public_serialized',
      chapterDistributionMode: 'internal_unlocked',
      legacyBookAllowAdult: true,
      globalExplicitAllowAdult: true,
      inProjectContext: true,
    });
    expect(decision).toMatchObject({
      track: 'all_ages',
      allowAdult: false,
      ratingScope: 'general',
    });
  });

  it('ignores globalExplicitAllowAdult when inside a project context', () => {
    const inProject = resolveEffectiveRatingTrack({
      inProjectContext: true,
      globalExplicitAllowAdult: true,
    });
    expect(inProject.allowAdult).toBe(false);
    expect(inProject.track).toBe('all_ages');

    const globalBrowse = resolveEffectiveRatingTrack({
      inProjectContext: false,
      globalExplicitAllowAdult: true,
    });
    expect(globalBrowse.allowAdult).toBe(true);
    expect(globalBrowse.track).toBe('adult_only');
  });

  it('excludes internal_unlocked / isolated_if_branch / facts_only_sanitized chapters on non-adult tracks', () => {
    for (const targetTrack of ['all_ages', 'dual_track_public'] as const) {
      expect(
        shouldExcludeChapterFromTrack({ distributionMode: 'internal_unlocked' }, targetTrack),
      ).toBe(true);
      expect(
        shouldExcludeChapterFromTrack({ canonMemoryPolicy: 'isolated_if_branch' }, targetTrack),
      ).toBe(true);
      expect(
        shouldExcludeChapterFromTrack({ canonMemoryPolicy: 'facts_only_sanitized' }, targetTrack),
      ).toBe(true);
      expect(shouldExcludeChapterFromTrack({ explicitAdult: true }, targetTrack)).toBe(true);
      expect(shouldExcludeChapterFromTrack({ ratingScope: 'adult_only' }, targetTrack)).toBe(true);
      expect(
        shouldExcludeChapterFromTrack(
          {
            distributionMode: 'public_platform',
            canonMemoryPolicy: 'full_canon_merge',
          },
          targetTrack,
        ),
      ).toBe(false);
    }

    expect(
      shouldExcludeChapterFromTrack({ distributionMode: 'internal_unlocked' }, 'dual_track_adult'),
    ).toBe(false);
    expect(
      shouldExcludeChapterFromTrack({ canonMemoryPolicy: 'isolated_if_branch' }, 'adult_only'),
    ).toBe(false);
  });

  it('conservatively classifies adult materials so global import never hardcodes general', () => {
    expect(detectConservativeRatingScope({ name: 'R18 情感张力范本.md' })).toBe('adult_only');
    expect(detectConservativeRatingScope({ tags: ['成人向'] })).toBe('adult_only');
    expect(
      detectConservativeRatingScope({ text: '---\nrating_scope: adult_only\n---\n普通正文' }),
    ).toBe('adult_only');
    expect(detectConservativeRatingScope({ text: '这是一段包含肉棒与高潮痉挛的成人范文' })).toBe(
      'adult_only',
    );
    expect(
      detectConservativeRatingScope({ title: '悬疑节奏拆解', text: '雨夜钟楼传来脚步声。' }),
    ).toBe('general');
  });
});

describe('AgentCapabilityMode monotonic conservation', () => {
  it('never escalates legacy readonly under any behaviorMode combination', () => {
    for (const behaviorMode of [
      undefined,
      null,
      'normal',
      'plan',
      'discuss',
      'auto',
      'execution',
    ]) {
      const migrated = migrateAgentCapabilityMode({ permissionMode: 'readonly', behaviorMode });
      expect(migrated.capabilityMode).toBe('readonly');
      expect(migrated.workbenchState).toBe('discussion');
      expect(migrated.behaviorMode).toBe('discuss');
      expect(isReadOnlyAgentCapability(migrated.capabilityMode)).toBe(true);
      expect(canStartBatchForCapability(migrated.capabilityMode)).toBe(false);
      expect(canExecuteDirectWriteForCapability(migrated.capabilityMode)).toBe(false);
    }
  });

  it('never recovers execution authority from legacy labels', () => {
    for (const permissionMode of [
      'readonly',
      'suggest',
      'auto',
      'execution',
      'discussion',
      null,
      undefined,
    ]) {
      const migrated = migrateAgentCapabilityMode({ permissionMode });
      expect(migrated.workbenchState).toBe('discussion');
      expect(migrateWorkbenchState(permissionMode)).toBe('discussion');
      expect(canExecuteDirectWriteForCapability(migrated.capabilityMode)).toBe(false);
    }
  });

  it('keeps stricterAgentCapabilityMode monotonic across all modes', () => {
    for (const mode of AGENT_CAPABILITY_MODES) {
      expect(stricterAgentCapabilityMode('readonly', mode)).toBe('readonly');
      expect(stricterAgentCapabilityMode(mode, 'readonly')).toBe('readonly');
    }
    expect(
      resolveAgentCapabilityMode({ permissionMode: 'readonly', hasActiveExecutionGrant: true }),
    ).toBe('readonly');
    expect(
      resolveAgentCapabilityMode({ permissionMode: 'execution', hasActiveExecutionGrant: true }),
    ).toBe('execution');
    expect(
      resolveAgentCapabilityMode({ permissionMode: 'execution', hasActiveExecutionGrant: false }),
    ).toBe('interactive');
  });
});

describe('CraftKbResetOverlay allowAdult & ProjectMeta i18n reservation', () => {
  it('defaults allowAdult to false and preserves true on craftKbResetOverlayInputSchema', () => {
    expect(craftKbResetOverlayInputSchema.parse({ id: 'adult-pacing' })).toEqual({
      id: 'adult-pacing',
      allowAdult: false,
    });
    expect(craftKbResetOverlayInputSchema.parse({ id: 'adult-pacing', allowAdult: true })).toEqual({
      id: 'adult-pacing',
      allowAdult: true,
    });
  });

  it('remains 100% backward compatible for existing project.yaml while supporting language and translationOrigin', () => {
    const legacyMeta = {
      id: 'proj-001',
      name: '废土黎明',
      type: 'novel' as const,
      version: 3,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-02T00:00:00.000Z',
    };
    expect(projectMetaSchema.parse(legacyMeta)).toMatchObject(legacyMeta);

    const multilingualMeta = {
      ...legacyMeta,
      language: 'ja-JP',
      translationOrigin: {
        sourceLanguage: 'zh-CN',
        sourceProjectId: '10001',
        sourceTitle: '废土黎明',
        glossaryRef: '.closure/translation/glossary.yaml',
        translatedAt: '2026-11-21T12:00:00.000Z',
      },
    };
    expect(projectMetaSchema.parse(multilingualMeta)).toMatchObject(multilingualMeta);
  });
});
