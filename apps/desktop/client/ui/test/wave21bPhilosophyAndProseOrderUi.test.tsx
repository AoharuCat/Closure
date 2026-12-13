// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  CREATIVE_PHILOSOPHY_ARCHETYPES,
  applyEpisodeActions,
  boxScriptBudgetSchema,
  creativePhilosophySchema,
  mergeSceneCraftBlueprint,
  sceneCraftBlueprintSchema,
  type BoxScriptBudget,
  type CreativePhilosophy,
  type EpisodeOutline,
  type SceneNode,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { MotionProvider } from '../src/shared/components/motion';
import { translate } from '../src/shared/i18n/useI18n';
import {
  CreativePhilosophySection,
  sanitizeCreativePhilosophy,
} from '../src/features/overview/CreativePhilosophySection';
import {
  SceneDetailCraftTab,
  buildCraftBlueprintFromDraft,
} from '../src/features/structure/SceneDetailCraftTab';
import {
  PhaseBoxScriptBudgetSection,
  countFilledBoxScriptBudgetFields,
  normalizeBoxScriptBudget,
} from '../src/features/outline/PhaseBoxScriptBudgetSection';
import { EpisodeDramaticBudgetSection } from '../src/features/outline/EpisodeDramaticBudgetSection';
import { ProseScaleCalibrationSection } from '../src/features/writing-rules/ProseScaleCalibrationSection';

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_SRC = resolve(HERE, '../src');

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const tEn = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);

function renderWithMotion(node: React.ReactElement) {
  return render(<MotionProvider>{node}</MotionProvider>);
}

function makeSceneNode(overrides: Partial<SceneNode> = {}): SceneNode {
  return {
    id: 'sc-21b',
    title: '茶馆密谈',
    lineTags: ['l-main'],
    storyTime: 2,
    role: 'normal',
    presentationOrder: { chapter: 1, pos: 0 },
    episodeId: 'ep-21b',
    ...overrides,
  };
}

function makeEpisode(overrides: Partial<EpisodeOutline> = {}): EpisodeOutline {
  return {
    id: 'ep-21b',
    index: 1,
    title: '第二集 · 反转',
    character_progressions: [],
    emotional_beats: [],
    pacing_beats: [],
    foreshadowing: [],
    payoffs: [],
    dependsOn: [],
    status: 'planned',
    ...overrides,
  };
}

describe('Wave 21B UI: 6 Philosophies, Multi-Scale Lenses, Performance Motivation & Typographic Order', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // ── 0. Zero direct Fluent imports guardrail ──
  it('introduces ZERO direct imports from @fluentui/react-components or @fluentui/react-icons', () => {
    const touchedFiles = [
      'features/overview/CreativePhilosophySection.tsx',
      'features/structure/SceneDetailCraftTab.tsx',
      'features/structure/sceneCraftBlueprintModel.ts',
      'features/outline/PhilosophyLensOverrideRow.tsx',
      'features/outline/PhaseBoxScriptBudgetSection.tsx',
      'features/outline/EpisodeDramaticBudgetSection.tsx',
      'features/writing-rules/ProseScaleCalibrationSection.tsx',
    ];
    for (const rel of touchedFiles) {
      const src = readFileSync(resolve(UI_SRC, rel), 'utf8');
      expect(src, `${rel} must not directly import @fluentui/react-components`).not.toMatch(
        /from\s+['"]@fluentui\/react-components['"]/,
      );
      expect(src, `${rel} must not directly import @fluentui/react-icons`).not.toMatch(
        /from\s+['"]@fluentui\/react-icons['"]/,
      );
    }
  });

  // ── 1. CreativePhilosophySection: 6 canonical philosophies + legacy normalization + EP11/EP15 fields ──
  describe('CreativePhilosophySection (6 philosophies, legacy compat, EP11 & EP15)', () => {
    it('renders all 6 canonical philosophies with localized labels, normalizes legacy idea_theme/immersion_exp, and preserves EP11/EP15 + authorConfirmed fields', () => {
      let current: CreativePhilosophy | undefined = {
        archetypes: ['idea_theme', 'immersion_exp'],
      };
      const onChange = vi.fn((next: CreativePhilosophy | undefined) => {
        current = next;
      });

      function ControlledOverview() {
        const [value, setValue] = useState<CreativePhilosophy | undefined>(current);
        return (
          <CreativePhilosophySection
            philosophy={value}
            projectPath="/books/w21b"
            isSandboxShowcase={false}
            resolvedLocale="zh-CN"
            onChange={(next) => {
              onChange(next);
              setValue(next);
            }}
          />
        );
      }

      renderWithMotion(<ControlledOverview />);

      // Summary badge renders normalized canonical labels (not raw keys)
      const summaryBadge = screen.getByTestId('philosophy-summary-archetypes');
      expect(summaryBadge.textContent).toContain('设定流');
      expect(summaryBadge.textContent).toContain('学院派立意流');
      expect(summaryBadge.textContent).not.toContain('overview.philosophy');

      // Expand section
      fireEvent.click(screen.getByTestId('overview-philosophy-toggle-btn'));

      // All 6 canonical archetypes are rendered with real localized labels (zero bare keys)
      for (const arch of CREATIVE_PHILOSOPHY_ARCHETYPES) {
        const btn = screen.getByTestId(`philosophy-archetype-${arch}`);
        expect(btn).toBeInTheDocument();
        expect(btn.textContent).not.toContain('overview.philosophy.');
        expect(tEn(`overview.philosophy.archetype_${arch}`)).not.toContain('overview.philosophy.');
      }

      // Legacy selections are active as setting_collision + theme_academy with operational hints
      expect(screen.getByTestId('philosophy-archetype-setting_collision')).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(screen.getByTestId('philosophy-archetype-theme_academy')).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(screen.getByTestId('philosophy-ops-setting_collision')).toBeInTheDocument();
      expect(screen.getByTestId('philosophy-ops-theme_academy')).toBeInTheDocument();

      // Add 3rd canonical archetype plot_drive -> sets authorConfirmed: true and saves canonical list
      fireEvent.click(screen.getByTestId('philosophy-archetype-plot_drive'));
      expect(current).toEqual({
        archetypes: ['setting_collision', 'theme_academy', 'plot_drive'],
        authorConfirmed: true,
      });
      expect(creativePhilosophySchema.safeParse(current).success).toBe(true);

      // Edit EP15 themePhrase (distinct from controllingIdea)
      const themeInput = screen.getByTestId('philosophy-theme-phrase') as HTMLInputElement;
      fireEvent.focus(themeInput);
      fireEvent.change(themeInput, { target: { value: '体面与代价' } });
      fireEvent.blur(themeInput);
      expect(current?.themePhrase).toBe('体面与代价');
      expect(current?.authorConfirmed).toBe(true);

      // EP11 rawColloquialSeed & triageNotes live inside collapsible sub-block (collapsed by default)
      const seedToggle = screen.getByTestId('philosophy-seed-triage-toggle');
      expect(seedToggle).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(seedToggle);
      expect(seedToggle).toHaveAttribute('aria-expanded', 'true');

      const seedTextarea = screen.getByTestId('philosophy-raw-seed') as HTMLTextAreaElement;
      fireEvent.focus(seedTextarea);
      fireEvent.change(seedTextarea, {
        target: { value: '一个小掌柜无意间撞破账本秘密，被迫在三天内周旋脱身。' },
      });
      fireEvent.blur(seedTextarea);

      const originInput = screen.getByTestId('philosophy-triage-origin') as HTMLInputElement;
      fireEvent.focus(originInput);
      fireEvent.change(originInput, { target: { value: '小人物在规则夹缝中求生' } });
      fireEvent.blur(originInput);

      const enjoysInput = screen.getByTestId('philosophy-triage-enjoys') as HTMLInputElement;
      fireEvent.focus(enjoysInput);
      fireEvent.change(enjoysInput, { target: { value: '信息不对等的茶馆博弈' } });
      fireEvent.blur(enjoysInput);

      const excelsInput = screen.getByTestId('philosophy-triage-excels') as HTMLInputElement;
      fireEvent.focus(excelsInput);
      fireEvent.change(excelsInput, { target: { value: '克制短句与潜台词交锋' } });
      fireEvent.blur(excelsInput);

      expect(current).toEqual({
        archetypes: ['setting_collision', 'theme_academy', 'plot_drive'],
        authorConfirmed: true,
        themePhrase: '体面与代价',
        rawColloquialSeed: '一个小掌柜无意间撞破账本秘密，被迫在三天内周旋脱身。',
        triageNotes: {
          origin: '小人物在规则夹缝中求生',
          enjoys: '信息不对等的茶馆博弈',
          excels: '克制短句与潜台词交锋',
        },
      });
      expect(creativePhilosophySchema.safeParse(current).success).toBe(true);
      expect(screen.getByTestId('philosophy-seed-triage-badge').textContent).toContain('4');
    });

    it('sanitizeCreativePhilosophy preserves all new fields and normalizes legacy archetypes without stripping', () => {
      const sanitized = sanitizeCreativePhilosophy({
        archetypes: ['idea_theme', 'setting_collision', 'immersion_exp'],
        themePhrase: '  代价  ',
        rawColloquialSeed: '  三句话口语草稿  ',
        triageNotes: { origin: ' 不可变原点 ', enjoys: '  ', excels: ' 写对白 ' },
        authorConfirmed: true,
      });
      expect(sanitized).toEqual({
        archetypes: ['setting_collision', 'theme_academy'],
        themePhrase: '代价',
        rawColloquialSeed: '三句话口语草稿',
        triageNotes: { origin: '不可变原点', excels: '写对白' },
        authorConfirmed: true,
      });
    });
  });

  // ── 2. SceneDetailCraftTab: per-scene activePhilosophyLens + EP19 performanceMotivation ──
  describe('SceneDetailCraftTab (per-scene activePhilosophyLens & EP19 performanceMotivation)', () => {
    it('stays silent-by-default on lens override, round-trips activePhilosophyLens and staging.performanceMotivation without data loss', () => {
      const patches: Array<Record<string, unknown>> = [];
      let currentNode = makeSceneNode({
        craftBlueprint: {
          weight: 'heavy_dramatize',
          goal: '套出幕后主使',
          authoredBy: 'manual_ui',
        },
      });

      const onWriteScenePatch = vi.fn((patch: Record<string, unknown>) => {
        patches.push(patch);
        const bpPatch = patch.craftBlueprint as SceneNode['craftBlueprint'];
        currentNode = {
          ...currentNode,
          craftBlueprint: mergeSceneCraftBlueprint(currentNode.craftBlueprint, bpPatch),
        };
      });

      const { container, rerender } = renderWithMotion(
        <SceneDetailCraftTab
          node={currentNode}
          isSandboxShowcase={false}
          resolvedLocale="zh-CN"
          swallowEscape={() => {}}
          onWriteScenePatch={onWriteScenePatch}
          fieldId={(n) => `w21b-${n}`}
          t={tZh}
        />,
      );

      // Silent-by-default: shows inherited indicator and collapsed toggle
      expect(screen.getByTestId('scene-craft-lens-inherited')).toBeInTheDocument();
      const lensToggle = screen.getByTestId('scene-craft-lens-toggle');
      expect(lensToggle).toHaveAttribute('aria-expanded', 'false');

      // Expand lens override and switch this scene to emotion_drive
      fireEvent.click(lensToggle);
      fireEvent.click(screen.getByTestId('scene-craft-lens-emotion_drive'));
      expect(currentNode.craftBlueprint?.activePhilosophyLens).toEqual(['emotion_drive']);
      expect(sceneCraftBlueprintSchema.safeParse(currentNode.craftBlueprint).success).toBe(true);

      // Expand staging group and configure EP19 performanceMotivation
      fireEvent.click(screen.getByTestId('scene-craft-toggle-staging'));
      const sourceSelect = container.querySelector(
        '[data-field="craft-perf-source"]',
      ) as HTMLSelectElement;
      const hookInput = container.querySelector(
        '[data-field="craft-perf-hook"]',
      ) as HTMLInputElement;
      const respectsCheckbox = screen.getByTestId('craft-perf-respects-motive') as HTMLInputElement;

      // Choosing source without beatHook shows incomplete hint and keeps schema valid
      fireEvent.change(sourceSelect, { target: { value: 'character_source' } });
      expect(screen.getByTestId('scene-craft-perf-incomplete')).toBeInTheDocument();
      expect(sceneCraftBlueprintSchema.safeParse(currentNode.craftBlueprint).success).toBe(true);

      // Fill beatHook and blur -> persists performanceMotivation AND preserves activePhilosophyLens
      fireEvent.change(hookInput, { target: { value: '账房伙计故意碰倒算盘珠打断试探' } });
      fireEvent.blur(hookInput);
      expect(currentNode.craftBlueprint?.staging?.performanceMotivation).toEqual({
        source: 'character_source',
        beatHook: '账房伙计故意碰倒算盘珠打断试探',
        respectsStoryMotive: true,
      });
      expect(currentNode.craftBlueprint?.activePhilosophyLens).toEqual(['emotion_drive']);
      expect(sceneCraftBlueprintSchema.safeParse(currentNode.craftBlueprint).success).toBe(true);

      // Toggle respectsStoryMotive checkbox -> updates cleanly
      fireEvent.click(respectsCheckbox);
      expect(currentNode.craftBlueprint?.staging?.performanceMotivation?.respectsStoryMotive).toBe(
        false,
      );

      // Rerender with persisted node and edit unrelated goal -> zero data loss on lens or performanceMotivation
      rerender(
        <MotionProvider>
          <SceneDetailCraftTab
            node={currentNode}
            isSandboxShowcase={false}
            resolvedLocale="zh-CN"
            swallowEscape={() => {}}
            onWriteScenePatch={onWriteScenePatch}
            fieldId={(n) => `w21b-${n}`}
            t={tZh}
          />
        </MotionProvider>,
      );

      const goalArea = container.querySelector('[data-field="craft-goal"]') as HTMLTextAreaElement;
      fireEvent.change(goalArea, { target: { value: '当场逼对方露馅' } });
      fireEvent.blur(goalArea);
      expect(currentNode.craftBlueprint?.goal).toBe('当场逼对方露馅');
      expect(currentNode.craftBlueprint?.activePhilosophyLens).toEqual(['emotion_drive']);
      expect(currentNode.craftBlueprint?.staging?.performanceMotivation).toEqual({
        source: 'character_source',
        beatHook: '账房伙计故意碰倒算盘珠打断试探',
        respectsStoryMotive: false,
      });

      // Clear lens back to inherit
      fireEvent.click(screen.getByTestId('scene-craft-lens-clear'));
      expect(currentNode.craftBlueprint?.activePhilosophyLens).toBeUndefined();
      expect(sceneCraftBlueprintSchema.safeParse(currentNode.craftBlueprint).success).toBe(true);
    });

    it('buildCraftBlueprintFromDraft carries forward existing activePhilosophyLens and staging.performanceMotivation when omitted from legacy draft calls', () => {
      const existing = {
        weight: 'standard' as const,
        activePhilosophyLens: ['plot_drive'] as const,
        staging: {
          stageTonePermit: '压抑',
          performanceMotivation: {
            source: 'env_rule_trial' as const,
            beatHook: '众人接连试探门禁机关失败后主角看破规律',
            respectsStoryMotive: true,
          },
        },
        authoredBy: 'manual_ui' as const,
      };
      const built = buildCraftBlueprintFromDraft(
        {
          weight: 'standard',
          goal: '新目标',
          obstacle: '',
          tacticShift: '',
          polarityEntry: '',
          polarityTurnPoint: '',
          polarityExit: '',
          readerKnows: '',
          characterBlinds: '',
          dramaticIrony: '',
          functionNeed: '',
          physicalBlockingConstraint: '',
          spatialSymbolism: '',
          causalEcho: '',
          stageTonePermit: '压抑',
          physicalBlockingProps: '',
          subtext: '',
          imageReveal: '',
          rhythmWave: '',
          foilNoiseBuffer: '',
          doubleDutyBeat: '',
          climaxFreezeFrame: '',
          novelTranslationCues: [],
          authoredBy: 'manual_ui',
        },
        {
          ...existing,
          activePhilosophyLens: [...existing.activePhilosophyLens],
        },
      );
      expect(built.activePhilosophyLens).toEqual(['plot_drive']);
      expect(built.staging?.performanceMotivation).toEqual(existing.staging.performanceMotivation);
      expect(sceneCraftBlueprintSchema.safeParse(built).success).toBe(true);
    });
  });

  // ── 3. Phase & Episode activePhilosophyLens + lensShiftReason Silent-by-Default Overrides ──
  describe('PhaseBoxScriptBudgetSection & EpisodeDramaticBudgetSection lens overrides', () => {
    it('supports silent-by-default activePhilosophyLens + lensShiftReason on PhaseBoxScriptBudgetSection', () => {
      let latestBudget: BoxScriptBudget | undefined;
      function ControlledPhaseBudget() {
        const [budget, setBudget] = useState<BoxScriptBudget | undefined>(undefined);
        return (
          <PhaseBoxScriptBudgetSection
            scope="phase"
            budget={budget}
            locked={false}
            onChangeBudget={(next) => {
              latestBudget = next;
              setBudget(next);
            }}
            t={tZh}
          />
        );
      }

      renderWithMotion(<ControlledPhaseBudget />);

      // Expand outer box-script section -> inner lens override stays silent/collapsed by default
      fireEvent.click(screen.getByTestId('box-script-toggle-phase'));
      expect(screen.getByTestId('box-script-lens-phase-inherited')).toBeInTheDocument();
      expect(screen.getByTestId('box-script-lens-phase-toggle')).toHaveAttribute(
        'aria-expanded',
        'false',
      );

      // Expand lens override, select character_study, and enter lensShiftReason
      fireEvent.click(screen.getByTestId('box-script-lens-phase-toggle'));
      fireEvent.click(screen.getByTestId('box-script-lens-phase-character_study'));
      expect(latestBudget).toEqual({ activePhilosophyLens: ['character_study'] });

      const reasonInput = screen.getByTestId('box-script-lens-phase-reason') as HTMLInputElement;
      fireEvent.change(reasonInput, { target: { value: '本卷聚焦主角信念动摇与三折成长' } });
      fireEvent.blur(reasonInput);
      expect(latestBudget).toEqual({
        activePhilosophyLens: ['character_study'],
        lensShiftReason: '本卷聚焦主角信念动摇与三折成长',
      });
      expect(boxScriptBudgetSchema.safeParse(latestBudget).success).toBe(true);
      expect(countFilledBoxScriptBudgetFields(latestBudget)).toBe(2);
      expect(normalizeBoxScriptBudget({ activePhilosophyLens: ['idea_theme'] })).toEqual({
        activePhilosophyLens: ['setting_collision'],
      });

      // Reset to inherit clears both lens and reason cleanly to undefined
      fireEvent.click(screen.getByTestId('box-script-lens-phase-clear'));
      expect(latestBudget).toBeUndefined();
    });

    it('supports silent-by-default activePhilosophyLens + lensShiftReason on EpisodeDramaticBudgetSection through applyEpisodeActions', () => {
      let episodes: EpisodeOutline[] = [makeEpisode()];
      const onUpdateEpisode = vi.fn((episodeId: string, patch) => {
        episodes = applyEpisodeActions(episodes, [{ op: 'update_episode', episodeId, patch }]);
      });

      function ControlledEpisodeBudget() {
        const [ep, setEp] = useState<EpisodeOutline>(episodes[0]!);
        return (
          <EpisodeDramaticBudgetSection
            episode={ep}
            sceneGraph={{ nodes: [] }}
            locked={false}
            onUpdateEpisode={(episodeId, patch) => {
              onUpdateEpisode(episodeId, patch);
              setEp(episodes[0]!);
            }}
            t={tZh}
          />
        );
      }

      renderWithMotion(<ControlledEpisodeBudget />);

      // Silent inherited indicator by default
      expect(screen.getByTestId('ep-lens-inherited')).toBeInTheDocument();
      expect(screen.getByTestId('ep-lens-toggle')).toHaveAttribute('aria-expanded', 'false');

      // Override episode lens to target_climax + set shift reason
      fireEvent.click(screen.getByTestId('ep-lens-toggle'));
      fireEvent.click(screen.getByTestId('ep-lens-target_climax'));
      expect(episodes[0]?.activePhilosophyLens).toEqual(['target_climax']);

      const reasonInput = screen.getByTestId('ep-lens-reason') as HTMLInputElement;
      fireEvent.change(reasonInput, { target: { value: '本集全力兑现雨夜揭面名场面靶心' } });
      fireEvent.blur(reasonInput);
      expect(episodes[0]?.lensShiftReason).toBe('本集全力兑现雨夜揭面名场面靶心');

      // Reset to inherit clears both fields via null patch
      fireEvent.click(screen.getByTestId('ep-lens-clear'));
      expect(episodes[0]?.activePhilosophyLens).toBeUndefined();
      expect(episodes[0]?.lensShiftReason).toBeUndefined();
    });
  });

  // ── 4. ProseScaleCalibrationSection: EP18 「书面条理（脱字占位）」Specimen View ──
  describe('ProseScaleCalibrationSection (EP18 Typographic Order masked specimen view)', () => {
    it('toggles 0-LLM typographic skeleton view preserving punctuation and multi-line breaks in zh-CN and en-US', () => {
      const config = {} as WritingRulesConfig;
      const { rerender } = renderWithMotion(
        <ProseScaleCalibrationSection config={config} onChange={() => {}} t={tZh} />,
      );

      // Expand static specimen section
      fireEvent.click(screen.getByText(tZh('writingRulesStudio.proseScale.specimensTitle')));
      fireEvent.click(screen.getByTestId('prose-specimen-tab-typographic'));

      // Default OFF (silent): shows original prose, no guide
      expect(screen.getByTestId('prose-scale-specimens')).toHaveAttribute(
        'data-skeleton-view',
        'false',
      );
      expect(screen.queryByTestId('prose-specimen-typographic-guide')).toBeNull();
      const afterEl = screen.getByTestId('prose-specimen-typographic-after');
      expect(afterEl.textContent).toContain('账本呢');
      expect(afterEl.textContent).toContain('\n');

      // Toggle ON: masks words to '口' while preserving punctuation and line breaks
      fireEvent.click(screen.getByTestId('prose-specimen-typographic-toggle'));
      expect(screen.getByTestId('prose-scale-specimens')).toHaveAttribute(
        'data-skeleton-view',
        'true',
      );
      expect(screen.getByTestId('prose-specimen-typographic-guide')).toBeInTheDocument();

      const maskedZh = screen.getByTestId('prose-specimen-typographic-after').textContent ?? '';
      expect(maskedZh).toContain('口口口');
      expect(maskedZh).not.toContain('账本');
      expect(maskedZh).toContain('“');
      expect(maskedZh).toContain('？”');
      expect(maskedZh).toContain('——');
      expect(maskedZh).toContain('？！');
      expect(maskedZh.split('\n').length).toBeGreaterThanOrEqual(4);

      // Verify en-US specimen masking also masks Latin letters while preserving punctuation & line breaks
      rerender(
        <MotionProvider>
          <ProseScaleCalibrationSection config={config} onChange={() => {}} t={tEn} />
        </MotionProvider>,
      );
      const maskedEn = screen.getByTestId('prose-specimen-typographic-after').textContent ?? '';
      expect(maskedEn).toContain('口口口');
      expect(maskedEn).not.toMatch(/[A-Za-z]/);
      expect(maskedEn).toContain('?');
      expect(maskedEn).toContain('—');
      expect(maskedEn).toContain('?!');
      expect(maskedEn.split('\n').length).toBeGreaterThanOrEqual(4);
    });
  });
});
