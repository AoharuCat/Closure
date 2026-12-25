// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MotionProvider } from '../src/shared/components/motion';
import { useAppStore } from '../src/shared/store/appStore';
import { deriveAuthorPulseTint, deriveEmotionTint } from '../src/features/structure/EmotionOverlay';
import {
  computeAuthorialFlowTips,
  upsertEmotionPointAuthorialPatch,
} from '../src/features/structure/authorPulseHelpers';
import { AuthorTasteProfileCard } from '../src/features/overview/AuthorTasteProfileCard';
import { AuthorPulseControl } from '../src/features/structure/AuthorPulseControl';

const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}:${JSON.stringify(vars)}` : key;

describe('RFC v6 Wave 3B-1 silent UI surfaces', () => {
  const initial = useAppStore.getState();

  beforeEach(() => {
    useAppStore.setState(initial, true);
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState(initial, true);
  });

  it('deriveAuthorPulseTint returns undefined for default craft and uses only non-error semantic tokens', () => {
    expect(deriveAuthorPulseTint(undefined)).toBeUndefined();
    expect(deriveAuthorPulseTint('craft')).toBeUndefined();
    for (const pulse of ['skip', 'fond', 'obsessed'] as const) {
      const tint = deriveAuthorPulseTint(pulse)!;
      expect(tint.pulse).toBe(pulse);
      expect(tint.strokeVar).toMatch(/^--plot-reservoir-/);
      expect(tint.strokeVar).not.toContain('error');
    }
  });

  it('deriveEmotionTint provides non-empty tooltip for pure authorPulse points without sceneMood', () => {
    const tint = deriveEmotionTint({
      refId: 'ep-1',
      characters: [],
      authorPulse: 'obsessed',
      authorImpulseNote: '写透雨夜长谈',
    });
    expect(tint.title).toContain('倾注执念');
    expect(tint.title).toContain('写透雨夜长谈');
    expect(tint.authorPulse).toBe('obsessed');
  });

  it('computeAuthorialFlowTips detects 6+ cold craft streak and unit quota imbalance', () => {
    const coldMap = new Map(
      Array.from({ length: 6 }, (_, i) => [
        i,
        { refId: `ep-${i}`, characters: [], authorPulse: 'craft' as const },
      ]),
    );
    const coldTips = computeAuthorialFlowTips({
      chapterCount: 6,
      emotionByChapter: coldMap,
      writingOrientation: 'living_human_default',
      rawOutline: undefined,
      rawEpisodes: undefined,
    });
    expect(coldTips.coldCraftStreak).toBe(6);

    const quotaMap = new Map([
      [0, { refId: 'ep-0', characters: [], authorPulse: 'obsessed' as const }],
      [1, { refId: 'ep-1', characters: [], authorPulse: 'obsessed' as const }],
    ]);
    const quotaTips = computeAuthorialFlowTips({
      chapterCount: 4,
      emotionByChapter: quotaMap,
      writingOrientation: 'living_human_default',
      rawOutline: {
        phases: [{ id: 'p1', title: 'V1', story_units: [{ id: 'u1', title: 'Unit 1' }] }],
      },
      rawEpisodes: [0, 1, 2, 3].map((i) => ({
        id: `ep-${i}`,
        index: i,
        title: `Ch${i + 1}`,
        unit_ref: 'u1',
      })),
    });
    expect(quotaTips.quotaImbalanceUnits).toEqual([
      { unitId: 'u1', unitTitle: 'Unit 1', used: 2, cap: 1 },
    ]);
  });

  it('AuthorTasteProfileCard confirms/dismisses inferred_low obsessions and adds taboos', () => {
    useAppStore.setState({
      creativeFields: {
        creative_brief: {
          rawRequirement: 'test',
          author_taste_profile: {
            writingOrientation: 'living_human_default',
            originDrive: '看纯真撞进绞肉机',
            bridgePreference: 'balanced',
            dualClimaxDefaultStrategy: 'undecided',
            obsessions: [
              {
                id: 'obs-1',
                kind: 'character_favoritism_comedy',
                title: '毕爵士犯傻',
                motive: '破冰调剂',
                cadence: 'opportunistic_treat',
                confidence: 'inferred_low',
                ratingScope: 'general',
              },
            ],
            structuredTaboos: [],
          },
        },
      },
    } as never);

    render(
      <MotionProvider>
        <AuthorTasteProfileCard
          projectPath="/p"
          isSandboxShowcase={false}
          resolvedLocale="zh-CN"
          t={t}
        />
      </MotionProvider>,
    );
    fireEvent.click(screen.getByTestId('author-taste-toggle'));
    expect(screen.getByTestId('author-obsession-inferred-obs-1')).toBeTruthy();

    fireEvent.click(screen.getByTestId('author-obsession-confirm-obs-1'));
    const afterConfirm = (
      useAppStore.getState().creativeFields.creative_brief as {
        author_taste_profile: { obsessions: Array<{ confidence: string }> };
      }
    ).author_taste_profile;
    expect(afterConfirm.obsessions[0]?.confidence).toBe('author_confirmed');

    fireEvent.click(screen.getByTestId('author-obsession-dismiss-obs-1'));
    const afterDismiss = (
      useAppStore.getState().creativeFields.creative_brief as {
        author_taste_profile: { obsessions: unknown[] };
      }
    ).author_taste_profile;
    expect(afterDismiss.obsessions).toHaveLength(0);
  });

  it('AuthorTasteProfileCard falls back empty obsession motive and taboo description to trimmed title', () => {
    useAppStore.setState({
      creativeFields: {
        creative_brief: {
          rawRequirement: 'test',
          author_taste_profile: {
            writingOrientation: 'living_human_default',
            originDrive: '',
            bridgePreference: 'balanced',
            dualClimaxDefaultStrategy: 'undecided',
            obsessions: [],
            structuredTaboos: [],
          },
        },
      },
    } as never);

    render(
      <MotionProvider>
        <AuthorTasteProfileCard
          projectPath="/p"
          isSandboxShowcase={false}
          resolvedLocale="zh-CN"
          t={t}
        />
      </MotionProvider>,
    );
    fireEvent.click(screen.getByTestId('author-taste-toggle'));

    fireEvent.change(screen.getByTestId('author-obsession-title-input'), {
      target: { value: '  雨夜独酌  ' },
    });
    fireEvent.change(screen.getByTestId('author-obsession-motive-input'), {
      target: { value: '   ' },
    });
    fireEvent.click(screen.getByTestId('author-obsession-add-btn'));

    fireEvent.change(screen.getByTestId('author-taboo-title-input'), {
      target: { value: '  禁止降智  ' },
    });
    fireEvent.change(screen.getByTestId('author-taboo-desc-input'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('author-taboo-add-btn'));

    const saved = (
      useAppStore.getState().creativeFields.creative_brief as {
        author_taste_profile: {
          obsessions: Array<{ title: string; motive: string }>;
          structuredTaboos: Array<{ title: string; description: string }>;
        };
      }
    ).author_taste_profile;
    expect(saved.obsessions[0]?.title).toBe('雨夜独酌');
    expect(saved.obsessions[0]?.motive).toBe('雨夜独酌');
    expect(saved.structuredTaboos[0]?.title).toBe('禁止降智');
    expect(saved.structuredTaboos[0]?.description).toBe('禁止降智');
  });

  it('AuthorPulseControl shows dual-climax in-chapter override only on turning_point + fond/obsessed without two_chapter_relay', () => {
    render(
      <AuthorPulseControl
        unit="episode"
        refId="ep-1"
        episodeIndex={0}
        dramaticBudget="heavy_dramatize"
        locked={false}
        testIdPrefix="ep-pulse"
        t={t}
      />,
    );
    expect(screen.queryByTestId('ep-pulse-dual-climax')).toBeNull();
    fireEvent.click(screen.getByTestId('ep-pulse-obsessed'));
    expect(screen.getByTestId('ep-pulse-dual-climax')).toBeTruthy();
    expect(screen.getByTestId('ep-pulse-dual-split_beats')).toBeTruthy();
    expect(screen.getByTestId('ep-pulse-dual-intertwined')).toBeTruthy();
    expect(screen.queryByTestId('ep-pulse-dual-two_chapter_relay')).toBeNull();

    const updated = upsertEmotionPointAuthorialPatch(
      useAppStore.getState().creativeFields.emotion_curve,
      {
        unit: 'episode',
        refId: 'ep-1',
        patch: { clearDualClimax: true },
      },
    );
    expect(updated.points[0]?.dualClimaxInChapterMode).toBeUndefined();
  });
});
