// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MotionProvider } from '../src/shared/components/motion';
import { translate } from '../src/shared/i18n/useI18n';
import {
  EMPTY_COMPILED_AUTHOR_OPINIONS,
  EMPTY_HINDSIGHT_LIST,
  hasHindsightBridge,
  hindsightApi,
  type HindsightListResult,
} from '../src/shared/api/hindsightApi';
import { FIELD_SPEC } from '../src/features/setting/fieldSpec';
import {
  buildNextFourBeatJourney,
  GrowthCurveFourBeatEditor,
} from '../src/features/setting/GrowthCurveFourBeatEditor';
import { CreativePhilosophySection } from '../src/features/overview/CreativePhilosophySection';
import { ProseScaleCalibrationSection } from '../src/features/writing-rules/ProseScaleCalibrationSection';
import { WritingRulesPage } from '../src/features/writing-rules/WritingRulesPage';
import {
  HindsightMemorySection,
  resolveNextPromoteScope,
} from '../src/features/writing-rules/HindsightMemorySection';
import { useAppStore } from '../src/shared/store/appStore';
import {
  buildInlineAiMessages,
  formatInlineCraftContextBlock,
  requestInlineAiGeneration,
  resolveInlineChapterCraftContext,
} from '../src/features/editor/inlineAiEdit';
import type {
  CreativePhilosophy,
  GrowthCurve,
  SceneGraph,
  WritingRulesConfig,
} from '@closure/shared-contracts';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

function renderWithProviders(node: React.ReactElement) {
  return render(React.createElement(MotionProvider, null, node));
}

function setClosureDesktop(value: unknown) {
  Object.defineProperty(window, 'closureDesktop', {
    value,
    configurable: true,
    writable: true,
  });
}

describe('Wave 19C-2: Hindsight API, Character/Overview/WritingRules UI, and Inline AI Hook #1', () => {
  const originalDesktop = (window as { closureDesktop?: unknown }).closureDesktop;

  beforeEach(() => {
    setClosureDesktop(undefined);
  });

  afterEach(() => {
    cleanup();
    setClosureDesktop(originalDesktop);
    delete (window as Window & { __CLOSURE_WRITING_RULES_TAB__?: string })
      .__CLOSURE_WRITING_RULES_TAB__;
    vi.restoreAllMocks();
  });

  // ── 1. hindsightApi.ts ──
  describe('hindsightApi', () => {
    it('falls back gracefully when desktop craft bridge is unavailable', async () => {
      expect(hasHindsightBridge()).toBe(false);
      await expect(hindsightApi.list({ projectPath: '/book' })).resolves.toEqual(
        EMPTY_HINDSIGHT_LIST,
      );
      await expect(
        hindsightApi.getEffectiveBlock({ projectPath: '/book', chapterId: 'ch-1' }),
      ).resolves.toEqual(EMPTY_COMPILED_AUTHOR_OPINIONS);
      await expect(
        hindsightApi.retain({ projectPath: '/book', content: 'short sentences' }),
      ).resolves.toEqual({
        ok: false,
        error: 'hindsight-bridge-unavailable',
        unavailable: true,
      });
      await expect(hindsightApi.retract({ projectPath: '/book', unitId: 'u1' })).resolves.toEqual({
        ok: false,
        error: 'hindsight-bridge-unavailable',
        unavailable: true,
      });
    });

    it('forwards IPC calls and guards getEffectiveBlock against slow/rejected promises', async () => {
      const hindsightList = vi.fn().mockResolvedValue({
        ...EMPTY_HINDSIGHT_LIST,
        effectiveAllowAdult: false,
      });
      const hindsightEffectiveBlock = vi
        .fn()
        .mockImplementationOnce(() => new Promise(() => {})) // never resolves -> timeout fallback
        .mockRejectedValueOnce(new Error('sqlite busy'))
        .mockResolvedValueOnce({
          markdown: '- Keep dialogue punchy',
          includedUnitIds: ['u-1'],
          includedDirectiveIds: ['d-1'],
          includedModelKeys: ['prose_charter'],
          estimatedChars: 22,
          truncated: false,
        });

      setClosureDesktop({
        craft: {
          hindsightList,
          hindsightEffectiveBlock,
        },
      });

      expect(hasHindsightBridge()).toBe(true);
      await hindsightApi.list({ projectPath: '/book', status: 'all' });
      expect(hindsightList).toHaveBeenCalledWith({ projectPath: '/book', status: 'all' });

      const timedOut = await hindsightApi.getEffectiveBlock(
        { projectPath: '/book' },
        { timeoutMs: 20 },
      );
      expect(timedOut).toEqual(EMPTY_COMPILED_AUTHOR_OPINIONS);

      const errored = await hindsightApi.getEffectiveBlock({ projectPath: '/book' });
      expect(errored).toEqual(EMPTY_COMPILED_AUTHOR_OPINIONS);

      const okBlock = await hindsightApi.getEffectiveBlock({
        projectPath: '/book',
        chapterId: 'ch-2',
        maxChars: 1200,
      });
      expect(okBlock.markdown).toBe('- Keep dialogue punchy');
    });
  });

  // ── 2. Layer 2: Character dramaticBone + GrowthCurveFourBeatEditor ──
  describe('Layer 2: dramaticBone & GrowthCurveFourBeatEditor', () => {
    it('registers all 5 dramaticBone fields in character FIELD_SPEC with zh-CN and en-US labels', () => {
      const groups = FIELD_SPEC.character.groups;
      const boneGroup = groups.find((g) => g.key === 'dramaticBone');
      expect(boneGroup).toBeDefined();
      expect(boneGroup?.fields.map((f) => f.path)).toEqual([
        'dramaticBone.physiology',
        'dramaticBone.sociology',
        'dramaticBone.psychology',
        'dramaticBone.dramaticFlaw',
        'dramaticBone.coreNeed',
      ]);
      expect(translate('zh-CN', 'settingPage.group.dramaticBone')).not.toBe(
        'settingPage.group.dramaticBone',
      );
      expect(translate('en-US', 'settingPage.group.dramaticBone')).not.toBe(
        'settingPage.group.dramaticBone',
      );
    });

    it('edits 4-beat journey and enforces growthCurveLocked read-only state', () => {
      const onCommitBeat = vi.fn();
      const curve: GrowthCurve = {
        character_id: 'char-lin',
        character_name: '林舟',
        stages: [],
        fourBeatJourney: { origin: '逃避家族责任' },
      };

      const { rerender } = renderWithProviders(
        React.createElement(GrowthCurveFourBeatEditor, {
          fourBeatJourney: curve.fourBeatJourney,
          onCommitBeat,
          t: tZh,
        }),
      );

      const turnLabel = tZh('settingPage.characterTier.fourBeatTurn');
      const turnInput = screen.getByLabelText(turnLabel) as HTMLTextAreaElement;
      fireEvent.change(turnInput, { target: { value: '为护同伴亲手焚毁密约' } });
      fireEvent.blur(turnInput);
      expect(onCommitBeat).toHaveBeenCalledWith('turn', '为护同伴亲手焚毁密约');
      expect(
        buildNextFourBeatJourney(curve.fourBeatJourney, 'turn', '  为护同伴亲手焚毁密约  '),
      ).toEqual({
        origin: '逃避家族责任',
        turn: '为护同伴亲手焚毁密约',
      });

      rerender(
        React.createElement(
          MotionProvider,
          null,
          React.createElement(GrowthCurveFourBeatEditor, {
            fourBeatJourney: curve.fourBeatJourney,
            locked: true,
            onCommitBeat,
            t: tZh,
          }),
        ),
      );

      expect(screen.getByTestId('growth-curve-locked-notice')).toBeInTheDocument();
      expect(screen.getByLabelText(tZh('settingPage.characterTier.fourBeatOrigin'))).toBeDisabled();
      expect(
        screen.getByLabelText(tZh('settingPage.characterTier.fourBeatDestination')),
      ).toBeDisabled();
    });
  });

  // ── 3. Layer 1 Overview: CreativePhilosophySection ──
  describe('Layer 1 Overview: CreativePhilosophySection', () => {
    it('stays folded by default, enforces max 3 archetypes and max 2 rubrics, and guards sandbox', () => {
      const onChange = vi.fn();
      const initialPhilosophy: CreativePhilosophy = {
        archetypes: ['target_climax', 'emotion_drive', 'character_study'],
        openingMode: 'commercial_general',
      };

      const { rerender } = renderWithProviders(
        React.createElement(CreativePhilosophySection, {
          philosophy: initialPhilosophy,
          projectPath: '/books/test',
          isSandboxShowcase: false,
          resolvedLocale: 'zh-CN',
          onChange,
        }),
      );

      // Folded by default so Overview stays airy
      const toggleBtn = screen.getByTestId('overview-philosophy-toggle-btn');
      expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(toggleBtn);
      expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');

      // 4th unselected canonical archetype is disabled when 3 are active; SegmentedOption testId renders
      expect(screen.getByTestId('philosophy-archetype-plot_drive')).toBeDisabled();
      expect(screen.getByTestId('philosophy-archetype-setting_collision')).toBeDisabled();
      expect(screen.getByTestId('philosophy-archetype-theme_academy')).toBeDisabled();
      expect(screen.getByTestId('philosophy-opening-commercial_general')).toBeInTheDocument();

      // Deselecting an active archetype persists updated creative_philosophy and sets authorConfirmed
      fireEvent.click(screen.getByTestId('philosophy-archetype-target_climax'));
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({
          archetypes: ['emotion_drive', 'character_study'],
          authorConfirmed: true,
        }),
      );

      // Updating controllingIdea commits on blur
      const ideaInput = screen.getByLabelText(tZh('overview.philosophy.controllingIdeaLabel'));
      fireEvent.focus(ideaInput);
      fireEvent.change(ideaInput, { target: { value: '唯有直面代价方能改写命运' } });
      fireEvent.blur(ideaInput);
      expect(onChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          controllingIdea: '唯有直面代价方能改写命运',
        }),
      );

      // Sandbox read-only disables inputs and toggles
      rerender(
        React.createElement(
          MotionProvider,
          null,
          React.createElement(CreativePhilosophySection, {
            philosophy: initialPhilosophy,
            projectPath: '/books/00000',
            isSandboxShowcase: true,
            resolvedLocale: 'zh-CN',
            onChange,
          }),
        ),
      );
      fireEvent.click(screen.getByTestId('overview-philosophy-toggle-btn'));
      expect(screen.getByTestId('philosophy-archetype-target_climax')).toBeDisabled();
      expect(screen.getByLabelText(tZh('overview.philosophy.controllingIdeaLabel'))).toBeDisabled();
    });
  });

  // ── 4. Layer 1 WritingRules: ProseScaleCalibrationSection ──
  describe('Layer 1 WritingRules: ProseScaleCalibrationSection', () => {
    it('caps primary rulers at 2, clears conflicting guardrail, switches 0-LLM specimens, and opens StyleLearningDrawer', () => {
      let currentConfig: WritingRulesConfig = {
        proseScaleCalibration: {
          expressionLight: 'dramatic_immersion',
          primaryRulers: ['thickness'],
          guardrailRuler: 'speed_pacing',
        },
      } as WritingRulesConfig;

      const onOpenStyleLearningDrawer = vi.fn();
      const onChange = vi.fn((next: WritingRulesConfig) => {
        currentConfig = next;
      });

      const { rerender } = renderWithProviders(
        React.createElement(ProseScaleCalibrationSection, {
          config: currentConfig,
          onChange,
          onOpenStyleLearningDrawer,
          t: tZh,
        }),
      );

      // Quick button triggers StyleLearningDrawer callback
      fireEvent.click(screen.getByTestId('prose-scale-open-style-learning-btn'));
      expect(onOpenStyleLearningDrawer).toHaveBeenCalledTimes(1);

      // Promoting current guardrailRuler ('speed_pacing') to primary clears guardrailRuler
      fireEvent.click(screen.getByTestId('prose-primary-ruler-speed_pacing'));
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({
          proseScaleCalibration: expect.objectContaining({
            primaryRulers: ['thickness', 'speed_pacing'],
          }),
        }),
      );
      expect(currentConfig.proseScaleCalibration?.guardrailRuler).toBeUndefined();

      rerender(
        React.createElement(
          MotionProvider,
          null,
          React.createElement(ProseScaleCalibrationSection, {
            config: currentConfig,
            onChange,
            onOpenStyleLearningDrawer,
            t: tZh,
          }),
        ),
      );

      // 3rd primary ruler button is disabled at max 2
      expect(screen.getByTestId('prose-primary-ruler-space_camera')).toBeDisabled();

      // Expand 0-LLM static specimen drawer and switch tabs
      fireEvent.click(screen.getByText(tZh('writingRulesStudio.proseScale.specimensTitle')));
      expect(screen.getByTestId('prose-specimen-thickness')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('prose-specimen-tab-diagnosis'));
      expect(screen.getByTestId('prose-specimen-diagnosis')).toBeInTheDocument();

      // P2 SegmentedOption testId + P1 #3b raw space typing in prose-custom-light-note (trim on blur only)
      fireEvent.click(screen.getByTestId('prose-light-custom'));
      rerender(
        React.createElement(
          MotionProvider,
          null,
          React.createElement(ProseScaleCalibrationSection, {
            config: currentConfig,
            onChange,
            onOpenStyleLearningDrawer,
            t: tZh,
          }),
        ),
      );
      const customNote = screen.getByTestId('prose-custom-light-note') as HTMLInputElement;
      fireEvent.focus(customNote);
      fireEvent.change(customNote, { target: { value: 'Slow ' } });
      expect(customNote.value).toBe('Slow ');
      fireEvent.change(customNote, { target: { value: 'Slow burn  ' } });
      expect(customNote.value).toBe('Slow burn  ');
      fireEvent.blur(customNote);
      expect(currentConfig.proseScaleCalibration?.customLightNote).toBe('Slow burn');
    });

    it('WritingRulesPage consumes cold-mount __CLOSURE_WRITING_RULES_TAB__ and hot closure:writing-rules-tab intents', async () => {
      const prevState = useAppStore.getState();
      setClosureDesktop({
        craft: {
          hindsightList: vi.fn().mockResolvedValue(EMPTY_HINDSIGHT_LIST),
          hindsightEffectiveBlock: vi.fn().mockResolvedValue(EMPTY_COMPILED_AUTHOR_OPINIONS),
        },
      });
      (
        window as Window & { __CLOSURE_WRITING_RULES_TAB__?: string }
      ).__CLOSURE_WRITING_RULES_TAB__ = 'hindsight';
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          id: 'proj-wr-handoff',
          name: 'Handoff Book',
          path: 'C:/books/wr-handoff',
          genre: '玄幻',
          createdAt: '2026-01-01',
          updatedAt: '2026-01-01',
        },
      });
      try {
        renderWithProviders(React.createElement(WritingRulesPage));
        // Cold mount immediately lands on hindsight tab and clears pending global key
        await waitFor(() => {
          expect(screen.getByTestId('hindsight-memory-section')).toBeInTheDocument();
        });
        expect(
          (window as Window & { __CLOSURE_WRITING_RULES_TAB__?: string })
            .__CLOSURE_WRITING_RULES_TAB__,
        ).toBeUndefined();

        // Switch away to 'all', then fire hot navigation event back to 'hindsight'
        fireEvent.click(screen.getByTestId('wr-tab-all'));
        await waitFor(() => {
          expect(screen.queryByTestId('hindsight-memory-section')).toBeNull();
        });
        window.dispatchEvent(
          new CustomEvent('closure:writing-rules-tab', {
            detail: { tab: 'hindsight', unitId: 'u-1' },
          }),
        );
        await waitFor(() => {
          expect(screen.getByTestId('hindsight-memory-section')).toBeInTheDocument();
        });
      } finally {
        useAppStore.setState({
          resolvedLocale: prevState.resolvedLocale,
          currentProject: prevState.currentProject,
        });
      }
    });
  });

  // ── 5. Layer 1 WritingRules: HindsightMemorySection & Cross-Module Hook #11 ──
  describe('Layer 1 WritingRules: HindsightMemorySection + Hook #11', () => {
    const sampleList: HindsightListResult = {
      directives: [
        {
          directiveId: 'dir-1',
          unitId: 'u-dir-1',
          domain: 'prose_style',
          scope: 'project',
          ratingScope: 'general',
          content: '禁止连续三句以“他”开头',
          positiveReplacement: '交替使用动作主语与环境切入',
          status: 'active',
          locked: false,
          createdAtMs: 1000,
          updatedAtMs: 1000,
        },
      ],
      activeUnits: [
        {
          unitId: 'u-obs-1',
          factType: 'observation',
          source: 'author_edit_diff',
          domain: 'narrative_craft',
          scope: 'chapter',
          ratingScope: 'general',
          canonicalKey: 'short-action-beats',
          content: '动作戏倾向短句直切，少做心理复述',
          proofCount: 4,
          confidence: 0.9,
          priority: 70,
          status: 'active',
          locked: false,
          createdAtMs: 1000,
          updatedAtMs: 2000,
        },
      ],
      supersededUnits: [
        {
          unitId: 'u-old-1',
          factType: 'experience',
          source: 'author_explicit',
          domain: 'prose_style',
          scope: 'project',
          ratingScope: 'general',
          canonicalKey: 'old-rule',
          content: '旧版抒情慢节奏偏好',
          proofCount: 2,
          confidence: 0.8,
          priority: 100,
          status: 'superseded',
          supersededBy: 'u-dir-1',
          locked: false,
          createdAtMs: 500,
          updatedAtMs: 900,
        },
      ],
      mentalModels: [
        {
          modelKey: 'prose_charter',
          ratingScope: 'general',
          markdown: '- 句法紧致，去水词',
          sourceUnitIds: ['u-dir-1'],
          version: 2,
          dirty: false,
          updatedAtMs: 2000,
        },
        {
          modelKey: 'craft_evolution_ledger',
          ratingScope: 'general',
          markdown: '- 自审复盘：对白尾句避免说教',
          sourceUnitIds: ['u-evo-1'],
          version: 1,
          dirty: false,
          updatedAtMs: 2100,
        },
      ],
      selfEvolutionLedger: [
        {
          unitId: 'u-evo-1',
          factType: 'observation',
          source: 'self_revision_lesson',
          domain: 'narrative_craft',
          scope: 'project',
          ratingScope: 'general',
          canonicalKey: 'evo-1',
          content: '审稿阶段发现尾句重复总结，已改为动作收尾',
          proofCount: 2,
          confidence: 0.75,
          priority: 55,
          status: 'active',
          locked: false,
          createdAtMs: 1200,
          updatedAtMs: 1200,
        },
      ],
      timeline: [
        {
          unitId: 'u-old-1',
          supersededBy: 'u-dir-1',
          canonicalKey: 'old-rule',
          domain: 'prose_style',
          scope: 'project',
          ratingScope: 'general',
          status: 'superseded',
          content: '旧版抒情慢节奏偏好',
          proofCount: 2,
          locked: false,
          updatedAtMs: 900,
        },
      ],
      effectiveAllowAdult: false,
      sandboxShortCircuited: false,
    };

    it('enforces scope promote guard (blocks adult_only -> global)', () => {
      expect(resolveNextPromoteScope('chapter', 'general')).toBe('project');
      expect(resolveNextPromoteScope('project', 'general')).toBe('global');
      expect(resolveNextPromoteScope('chapter', 'adult_only')).toBe('project');
      expect(resolveNextPromoteScope('project', 'adult_only')).toBeNull();
      expect(resolveNextPromoteScope('global', 'general')).toBeNull();
    });

    it('renders all 5 views, executes mutations with tombstone notice, and auto-refreshes on Hook #11', async () => {
      const hindsightList = vi.fn().mockResolvedValue(sampleList);
      const hindsightRetain = vi
        .fn()
        .mockResolvedValue({ ok: true, unit: sampleList.activeUnits[0] });
      const hindsightToggleLock = vi.fn().mockResolvedValue({ ok: true, locked: true });
      const hindsightPromoteScope = vi
        .fn()
        .mockResolvedValue({ ok: true, unit: sampleList.activeUnits[0] });
      const hindsightRetract = vi.fn().mockResolvedValue({
        ok: true,
        result: {
          retractedUnitIds: ['u-dir-1'],
          retractedDirectiveIds: ['dir-1'],
          recordedFingerprints: ['fp-1'],
        },
      });
      const hindsightRestoreSuperseded = vi.fn().mockResolvedValue({
        ok: true,
        unit: sampleList.supersededUnits[0],
      });
      const hindsightReflectNow = vi.fn().mockResolvedValue({
        ok: true,
        models: sampleList.mentalModels,
      });

      setClosureDesktop({
        craft: {
          hindsightList,
          hindsightRetain,
          hindsightToggleLock,
          hindsightPromoteScope,
          hindsightRetract,
          hindsightRestoreSuperseded,
          hindsightReflectNow,
          hindsightEffectiveBlock: vi.fn().mockResolvedValue(EMPTY_COMPILED_AUTHOR_OPINIONS),
        },
      });

      renderWithProviders(
        React.createElement(HindsightMemorySection, {
          projectPath: 'C:/books/demo',
          t: tZh,
        }),
      );

      await waitFor(() => {
        expect(screen.getByTestId('hindsight-directive-dir-1')).toBeInTheDocument();
      });

      // Add directive
      fireEvent.click(screen.getByTestId('hindsight-add-directive-toggle'));
      fireEvent.change(screen.getByTestId('hindsight-directive-content-input'), {
        target: { value: '避免使用“不禁”起句' },
      });
      fireEvent.click(screen.getByTestId('hindsight-directive-submit-btn'));
      await waitFor(() => {
        expect(hindsightRetain).toHaveBeenCalledWith(
          expect.objectContaining({
            projectPath: 'C:/books/demo',
            content: '避免使用“不禁”起句',
            asDirective: true,
          }),
        );
      });

      // Lock, promote, and 1-click retract with tombstone notice
      fireEvent.click(screen.getByTestId('hindsight-lock-dir-1'));
      await waitFor(() => {
        expect(hindsightToggleLock).toHaveBeenCalledWith({
          projectPath: 'C:/books/demo',
          directiveId: 'dir-1',
          unitId: 'u-dir-1',
          locked: true,
        });
      });

      fireEvent.click(screen.getByTestId('hindsight-promote-dir-1'));
      await waitFor(() => {
        expect(hindsightPromoteScope).toHaveBeenCalledWith({
          projectPath: 'C:/books/demo',
          unitId: 'u-dir-1',
          targetScope: 'global',
        });
      });

      fireEvent.click(screen.getByTestId('hindsight-retract-dir-1'));
      await waitFor(() => {
        expect(hindsightRetract).toHaveBeenCalledWith({
          projectPath: 'C:/books/demo',
          directiveId: 'dir-1',
          unitId: 'u-dir-1',
          recordAntiRelearnTombstone: true,
        });
        expect(screen.getByTestId('hindsight-tombstone-notice')).toBeInTheDocument();
      });

      // Reflect Now
      fireEvent.click(screen.getByTestId('hindsight-reflect-now-btn'));
      await waitFor(() => {
        expect(hindsightReflectNow).toHaveBeenCalledWith({
          projectPath: 'C:/books/demo',
          forceRebuild: true,
          includeGlobal: true,
        });
      });

      // Switch through Observations (×4), Mental Models, Self-Evolved (subordinate notice), and History (Restore Superseded)
      fireEvent.click(screen.getByTestId('hindsight-subtab-observations'));
      expect(screen.getByTestId('hindsight-obs-u-obs-1')).toHaveTextContent('×4');

      fireEvent.click(screen.getByTestId('hindsight-subtab-models'));
      expect(screen.getByTestId('hindsight-model-prose_charter')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('hindsight-subtab-self-evolved'));
      expect(screen.getByTestId('hindsight-subordinate-notice')).toBeInTheDocument();
      expect(screen.getByTestId('hindsight-evolved-u-evo-1')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('hindsight-subtab-history'));
      fireEvent.click(screen.getByTestId('hindsight-restore-u-old-1'));
      await waitFor(() => {
        expect(hindsightRestoreSuperseded).toHaveBeenCalledWith({
          projectPath: 'C:/books/demo',
          unitId: 'u-old-1',
        });
      });

      // Cross-Module Hook #11: `hindsight:changed` auto-refresh
      const callsBefore = hindsightList.mock.calls.length;
      window.dispatchEvent(
        new CustomEvent('closure:tool-event', {
          detail: { type: 'hindsight:changed', projectPath: 'C:/books/other-book' },
        }),
      );
      expect(hindsightList.mock.calls.length).toBe(callsBefore);

      window.dispatchEvent(
        new CustomEvent('closure:tool-event', {
          detail: { type: 'hindsight:changed', projectPath: 'C:\\books\\demo' },
        }),
      );
      await waitFor(() => {
        expect(hindsightList.mock.calls.length).toBeGreaterThan(callsBefore);
      });
    });

    it('disables write controls in sandbox/read-only mode', async () => {
      setClosureDesktop({
        craft: {
          hindsightList: vi.fn().mockResolvedValue({
            ...sampleList,
            sandboxShortCircuited: true,
          }),
          hindsightEffectiveBlock: vi.fn().mockResolvedValue(EMPTY_COMPILED_AUTHOR_OPINIONS),
        },
      });

      renderWithProviders(
        React.createElement(HindsightMemorySection, {
          projectPath: 'C:/books/00000',
          readOnly: true,
          t: tZh,
        }),
      );

      await waitFor(() => {
        expect(screen.getByTestId('hindsight-readonly-notice')).toBeInTheDocument();
      });
      expect(screen.getByTestId('hindsight-add-directive-toggle')).toBeDisabled();
      expect(screen.getByTestId('hindsight-reflect-now-btn')).toBeDisabled();
    });
  });

  // ── 6. Cross-Module Hook #1: inlineAiEdit.ts craft & Hindsight injection ──
  describe('Cross-Module Hook #1: Inline AI craft & Hindsight context injection', () => {
    it('resolves chapterId, proseScaleCalibration, and chapter SceneNode.craftBlueprint from store snapshot', () => {
      const sceneGraph: SceneGraph = {
        nodes: [
          {
            id: 'sc-1',
            episodeId: 'ep-2',
            title: '雨夜茶馆密谈',
            role: 'core-anchor',
            presentationOrder: { chapter: 2, pos: 0 },
            craftBlueprint: {
              weight: 'heavy_dramatize',
              goal: '套出密账下落',
              obstacle: '对方全程打太极',
              tacticShift: '反手出示半枚断印',
              polarity: { entry: '试探占劣', turnPoint: '抛出断印', exit: '迫使松口' },
              novelTranslationCues: ['用杯沿水渍与指节叩桌替代内心独白'],
            },
          },
          {
            id: 'sc-other',
            episodeId: 'ep-3',
            title: '无关章节场次',
            role: 'normal',
            presentationOrder: { chapter: 3, pos: 0 },
            craftBlueprint: { goal: '不应被第2章注入' },
          },
        ],
        edges: [],
      } as unknown as SceneGraph;

      const resolved = resolveInlineChapterCraftContext({
        projectPath: 'C:\\Books\\Demo\\',
        activePage: 'writing',
        mainView: 'page',
        writingChapterId: 'ch-2',
        novelChapters: [
          {
            id: 'ch-1',
            sortOrder: 0,
            sections: [{ contentFile: 'chapters/ch01.md' }],
          },
          {
            id: 'ch-2',
            sortOrder: 1,
            episodeRefs: ['ep-2'],
            sections: [{ contentFile: 'chapters/ch02.md' }],
          },
        ],
        writingRulesByPath: {
          'c:/books/demo': {
            proseScaleCalibration: {
              expressionLight: 'dramatic_immersion',
              primaryRulers: ['thickness', 'space_camera'],
              guardrailRuler: 'voice_restraint',
            },
          },
        },
        sceneGraph,
        episodeOutlines: [{ id: 'ep-2', index: 2, title: '第二集', sceneRefs: ['sc-1'] } as never],
      });

      expect(resolved.chapterId).toBe('ch-2');
      expect(resolved.proseScaleCalibration?.expressionLight).toBe('dramatic_immersion');
      expect(resolved.sceneBlueprints).toHaveLength(1);
      expect(resolved.sceneBlueprints[0]?.sceneId).toBe('sc-1');

      const block = formatInlineCraftContextBlock({
        authorOpinionsMarkdown: '- 禁止使用“一丝”“不禁”起句',
        proseScaleCalibration: resolved.proseScaleCalibration,
        sceneBlueprints: resolved.sceneBlueprints,
      });

      expect(block).toContain('禁止使用“一丝”“不禁”起句');
      expect(block).toContain('剧场沉浸临场');
      expect(block).toContain('句段厚度与潜台词');
      expect(block).toContain('套出密账下落');
      expect(block).toContain('迫使松口');
      expect(block).not.toContain('不应被第2章注入');
    });

    it('appends craftContextBlock into buildInlineAiMessages and forwards it in requestInlineAiGeneration', async () => {
      const req = {
        mode: 'polish' as const,
        targetText: '他非常愤怒地推开了门。',
        from: 0,
        to: 11,
        prefixContext: '走廊安静得能听见滴水声。',
        suffixContext: '',
      };

      // Without craftContextBlock -> baseline unchanged
      const plain = buildInlineAiMessages(req, 'zh-CN');
      const withCraft = buildInlineAiMessages(req, 'zh-CN', {
        craftContextBlock: '### 作者常驻创作偏好\n- 禁止情绪播报，改用物理动作落地',
      });
      expect(withCraft[0]?.role).toBe('system');
      expect(withCraft[0]?.content).toContain(plain[0]!.content);
      expect(withCraft[0]?.content).toContain('禁止情绪播报，改用物理动作落地');

      // Forwarded to bridge.models.generateText
      const generateText = vi.fn().mockResolvedValue({ text: '门板撞在墙上弹回半寸。' });
      setClosureDesktop({ models: { generateText } });

      const result = await requestInlineAiGeneration(req, {
        locale: 'zh-CN',
        craftContextBlock: '### 作者常驻创作偏好\n- 禁止情绪播报，改用物理动作落地',
      });

      expect(result).toBe('门板撞在墙上弹回半寸。');
      expect(generateText).toHaveBeenCalledTimes(1);
      const sentMessages = generateText.mock.calls[0]?.[0]?.request?.messages;
      expect(sentMessages?.[0]?.content).toContain('禁止情绪播报，改用物理动作落地');
    });
  });
});
