// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement, useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applySceneGraphActions,
  boxScriptBudgetSchema,
  mergeSceneCraftBlueprint,
  sceneCraftBlueprintSchema,
  sceneGraphSchema,
  type BoxScriptBudget,
  type EpisodeOutline,
  type OutlinePhase,
  type SceneGraph,
  type SceneNode,
} from '@closure/shared-contracts';
import {
  SCENE_DETAIL_TABS,
  getSceneDetailPaneState,
  resetSceneDetailPaneState,
  setSceneDetailPaneTab,
} from '../src/features/structure/sceneDetailPaneState';
import {
  SceneDetailCraftTab,
  buildCraftBlueprintFromDraft,
} from '../src/features/structure/SceneDetailCraftTab';
import { SceneCard } from '../src/features/structure/SceneCard';
import {
  PhaseBoxScriptBudgetSection,
  countFilledBoxScriptBudgetFields,
  normalizeBoxScriptBudget,
} from '../src/features/outline/PhaseBoxScriptBudgetSection';
import { EpisodeDramaticBudgetSection } from '../src/features/outline/EpisodeDramaticBudgetSection';
import {
  Ch13DualModeStrip,
  evaluateCapacityRuler,
  evaluateMapTransitionBridges,
  parseTargetWordCount,
} from '../src/features/outline/Ch13DualModeStrip';
import { useAppStore } from '../src/shared/store/appStore';

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_SRC = resolve(HERE, '../src');

const t = (key: string, vars?: Record<string, string | number>): string => {
  if (!vars) return key;
  return `${key}:${JSON.stringify(vars)}`;
};

function makeSceneNode(overrides: Partial<SceneNode> = {}): SceneNode {
  return {
    id: 'sc-1',
    title: '雨夜茶楼',
    lineTags: ['l-main'],
    storyTime: 1,
    role: 'normal',
    presentationOrder: { chapter: 0, pos: 0 },
    episodeId: 'ep-1',
    ...overrides,
  };
}

function makeSceneGraph(nodes: SceneNode[]): SceneGraph {
  return sceneGraphSchema.parse({
    version: 2,
    lines: [{ id: 'l-main', name: '主线', topology_role: 'converging', is_main_thread: true }],
    nodes,
    edges: [],
  });
}

function makeEpisode(overrides: Partial<EpisodeOutline> = {}): EpisodeOutline {
  return {
    id: 'ep-1',
    index: 0,
    title: '第一集 · 试探',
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

describe('Wave 19C Structure & Outline UI guardrails', () => {
  const newFiles = [
    'features/structure/SceneDetailCraftTab.tsx',
    'features/outline/PhaseBoxScriptBudgetSection.tsx',
    'features/outline/EpisodeDramaticBudgetSection.tsx',
    'features/outline/Ch13DualModeStrip.tsx',
  ];

  it('has ZERO direct imports from @fluentui/react-components or @fluentui/react-icons in new components', () => {
    for (const rel of newFiles) {
      const src = readFileSync(resolve(UI_SRC, rel), 'utf8');
      expect(src, `${rel} must not import @fluentui/react-components`).not.toMatch(
        /from\s+['"]@fluentui\/react-components['"]/,
      );
      expect(src, `${rel} must not import @fluentui/react-icons`).not.toMatch(
        /from\s+['"]@fluentui\/react-icons['"]/,
      );
    }
  });

  it('keeps every new component <= 760 lines and modified panes <= 800 lines', () => {
    for (const rel of newFiles) {
      const lines = readFileSync(resolve(UI_SRC, rel), 'utf8').split(/\r?\n/).length;
      expect(lines, `${rel} line count`).toBeLessThanOrEqual(760);
    }
    const scenePaneLines = readFileSync(
      resolve(UI_SRC, 'features/structure/SceneDetailPane.tsx'),
      'utf8',
    ).split(/\r?\n/).length;
    const phasePaneLines = readFileSync(
      resolve(UI_SRC, 'features/outline/PhaseDetailPane.tsx'),
      'utf8',
    ).split(/\r?\n/).length;
    expect(scenePaneLines).toBeLessThanOrEqual(800);
    expect(phasePaneLines).toBeLessThanOrEqual(800);
  });

  it('registers craft as the 5th SceneDetailTab', () => {
    resetSceneDetailPaneState();
    expect(SCENE_DETAIL_TABS).toEqual(['summary', 'time', 'relations', 'reference', 'craft']);
    setSceneDetailPaneTab('craft');
    expect(getSceneDetailPaneState().tab).toBe('craft');
    resetSceneDetailPaneState();
  });
});

describe('Layer 4: SceneDetailCraftTab & SceneCard micro-indicator', () => {
  afterEach(() => {
    cleanup();
  });

  it('edits primary craft fields, requires complete 3-part polarity, promotes director_auto, and produces schema-valid patches', () => {
    const onWriteScenePatch = vi.fn();
    const node = makeSceneNode({
      craftBlueprint: {
        authoredBy: 'director_auto',
        weight: 'standard',
        goal: '试探掌柜底细',
      },
    });

    const { container } = render(
      createElement(SceneDetailCraftTab, {
        node,
        isSandboxShowcase: false,
        resolvedLocale: 'zh-CN',
        swallowEscape: () => {},
        onWriteScenePatch,
        fieldId: (n: string) => `f-${n}`,
        t,
      }),
    );

    // Promote director_auto -> manual_ui
    const promoteBtn = screen.getByTestId('scene-craft-promote-author-btn');
    fireEvent.click(promoteBtn);
    expect(onWriteScenePatch).toHaveBeenCalledTimes(1);
    const promoted = onWriteScenePatch.mock.calls[0]![0].craftBlueprint;
    expect(promoted.authoredBy).toBe('manual_ui');
    expect(sceneCraftBlueprintSchema.safeParse(promoted).success).toBe(true);

    // Change weight to heavy_dramatize
    const weightSel = container.querySelector('[data-field="craft-weight"]') as HTMLSelectElement;
    fireEvent.change(weightSel, { target: { value: 'heavy_dramatize' } });
    const afterWeight = onWriteScenePatch.mock.calls[1]![0].craftBlueprint;
    expect(afterWeight.weight).toBe('heavy_dramatize');
    expect(sceneCraftBlueprintSchema.safeParse(afterWeight).success).toBe(true);

    // Partial polarity shows incomplete hint and omits invalid polarity object
    const entryInput = container.querySelector(
      '[data-field="craft-polarity-entry"]',
    ) as HTMLInputElement;
    const turnInput = container.querySelector(
      '[data-field="craft-polarity-turnPoint"]',
    ) as HTMLInputElement;
    const exitInput = container.querySelector(
      '[data-field="craft-polarity-exit"]',
    ) as HTMLInputElement;
    fireEvent.change(entryInput, { target: { value: '占优' } });
    expect(screen.getByTestId('scene-craft-polarity-incomplete')).toBeTruthy();
    fireEvent.blur(entryInput);
    const partialBp =
      onWriteScenePatch.mock.calls[onWriteScenePatch.mock.calls.length - 1]![0].craftBlueprint;
    expect(partialBp.polarity).toBeUndefined();
    expect(sceneCraftBlueprintSchema.safeParse(partialBp).success).toBe(true);

    // Complete all 3 polarity coordinates -> commits valid polarity
    fireEvent.change(turnInput, { target: { value: '茶杯暗号暴露' } });
    fireEvent.change(exitInput, { target: { value: '落入下风' } });
    fireEvent.blur(exitInput);
    const completeBp =
      onWriteScenePatch.mock.calls[onWriteScenePatch.mock.calls.length - 1]![0].craftBlueprint;
    expect(completeBp.polarity).toEqual({
      entry: '占优',
      turnPoint: '茶杯暗号暴露',
      exit: '落入下风',
    });
    expect(sceneCraftBlueprintSchema.safeParse(completeBp).success).toBe(true);

    // Expand novelTranslationCues and add a cue
    fireEvent.click(screen.getByTestId('scene-craft-toggle-cues'));
    const cueInput = screen.getByTestId('scene-craft-cue-input') as HTMLInputElement;
    fireEvent.change(cueInput, { target: { value: '用茶雾与呼吸感代替代词解释' } });
    fireEvent.click(screen.getByTestId('scene-craft-cue-add-btn'));
    const afterCue =
      onWriteScenePatch.mock.calls[onWriteScenePatch.mock.calls.length - 1]![0].craftBlueprint;
    expect(afterCue.novelTranslationCues).toEqual(['用茶雾与呼吸感代替代词解释']);
    expect(sceneCraftBlueprintSchema.safeParse(afterCue).success).toBe(true);
  });

  it('blocks writes in sandbox showcase mode', () => {
    const onWriteScenePatch = vi.fn();
    const node = makeSceneNode({
      craftBlueprint: { authoredBy: 'director_auto', weight: 'standard' },
    });
    render(
      createElement(SceneDetailCraftTab, {
        node,
        isSandboxShowcase: true,
        resolvedLocale: 'zh-CN',
        swallowEscape: () => {},
        onWriteScenePatch,
        fieldId: (n: string) => `f-${n}`,
        t,
      }),
    );
    const promoteBtn = screen.getByTestId('scene-craft-promote-author-btn') as HTMLButtonElement;
    expect(promoteBtn.disabled).toBe(true);
    fireEvent.click(promoteBtn);
    expect(onWriteScenePatch).not.toHaveBeenCalled();
  });

  it('keeps SceneCard silent when craftBlueprint is empty and renders micro-badge when weight or polarity is populated', () => {
    const emptyNode = makeSceneNode({ id: 'sc-empty' });
    const craftNode = makeSceneNode({
      id: 'sc-craft',
      craftBlueprint: {
        weight: 'heavy_dramatize',
        polarity: { entry: '笃定', turnPoint: '暗箭突袭', exit: '孤立无援' },
      },
    });
    useAppStore.setState({
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        scene_graph: makeSceneGraph([emptyNode, craftNode]),
      },
      resolvedLocale: 'zh-CN',
    } as Partial<ReturnType<typeof useAppStore.getState>>);

    const { container: c1 } = render(
      createElement(SceneCard, {
        cell: {
          nodeId: 'sc-empty',
          lineId: 'l-main',
          role: 'normal',
          title: '无蓝图场',
          chapter: 0,
          pos: 0,
        },
        displacement: 'none',
        visibility: { status: 'open' },
        showDisplacement: false,
        showVisibility: false,
      }),
    );
    expect(c1.querySelector('[data-scene-craft-badge]')).toBeNull();
    cleanup();

    const { container: c2 } = render(
      createElement(SceneCard, {
        cell: {
          nodeId: 'sc-craft',
          lineId: 'l-main',
          role: 'normal',
          title: '重场戏',
          chapter: 0,
          pos: 1,
        },
        displacement: 'none',
        visibility: { status: 'open' },
        showDisplacement: false,
        showVisibility: false,
      }),
    );
    const badge = c2.querySelector('[data-scene-craft-badge]');
    expect(badge).not.toBeNull();
    expect(badge?.getAttribute('data-craft-weight')).toBe('heavy_dramatize');
    expect(badge?.textContent).toContain('重场');
    expect(badge?.getAttribute('title')).toContain('笃定 → 暗箭突袭 → 孤立无援');
  });

  it('buildCraftBlueprintFromDraft normalizes empty fields cleanly', () => {
    const built = buildCraftBlueprintFromDraft(
      {
        weight: '',
        goal: '  ',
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
        stageTonePermit: '',
        physicalBlockingProps: '',
        subtext: '',
        imageReveal: '',
        rhythmWave: '',
        foilNoiseBuffer: '',
        doubleDutyBeat: '',
        climaxFreezeFrame: '',
        novelTranslationCues: ['   '],
        authoredBy: undefined,
      },
      undefined,
    );
    expect(built.goal).toBeUndefined();
    expect(built.novelTranslationCues).toBeUndefined();
    expect(built.authoredBy).toBe('manual_ui');
    expect(sceneCraftBlueprintSchema.safeParse(built).success).toBe(true);
  });

  it('P1 #4 regression: clears existing polarity cleanly through mergeSceneCraftBlueprint & applySceneGraphActions without snap-back', () => {
    const existing = {
      weight: 'heavy_dramatize' as const,
      goal: '夺回印信',
      polarity: { entry: '占优', turnPoint: '暗号暴露', exit: '落入下风' },
      authoredBy: 'manual_ui' as const,
    };

    // Partial patch without 'polarity' key preserves existing.polarity
    const kept = mergeSceneCraftBlueprint(existing, { goal: '改道突围' });
    expect(kept?.polarity).toEqual(existing.polarity);
    expect(kept?.goal).toBe('改道突围');

    // Explicit { polarity: undefined } removes polarity
    const cleared = mergeSceneCraftBlueprint(existing, { polarity: undefined });
    expect(cleared?.polarity).toBeUndefined();
    expect('polarity' in (cleared ?? {})).toBe(false);
    expect(sceneCraftBlueprintSchema.safeParse(cleared).success).toBe(true);

    // End-to-end through SceneDetailCraftTab -> applySceneGraphActions -> rerender
    const node = makeSceneNode({ id: 'sc-pol', craftBlueprint: existing });
    let currentGraph = makeSceneGraph([node]);
    const onWriteScenePatch = vi.fn((patch: Record<string, unknown>) => {
      currentGraph = applySceneGraphActions(currentGraph, [
        { op: 'update_scene', scene: { id: node.id, ...patch } },
      ]);
    });

    const { container, rerender } = render(
      createElement(SceneDetailCraftTab, {
        node,
        isSandboxShowcase: false,
        resolvedLocale: 'zh-CN',
        swallowEscape: () => {},
        onWriteScenePatch,
        fieldId: (n: string) => `p4-${n}`,
        t,
      }),
    );

    const entryInput = container.querySelector(
      '[data-field="craft-polarity-entry"]',
    ) as HTMLInputElement;
    const turnInput = container.querySelector(
      '[data-field="craft-polarity-turnPoint"]',
    ) as HTMLInputElement;
    const exitInput = container.querySelector(
      '[data-field="craft-polarity-exit"]',
    ) as HTMLInputElement;
    fireEvent.change(entryInput, { target: { value: '' } });
    fireEvent.change(turnInput, { target: { value: '' } });
    fireEvent.change(exitInput, { target: { value: '' } });
    fireEvent.blur(exitInput);

    const updatedNode = currentGraph.nodes.find((n) => n.id === node.id)!;
    expect(updatedNode.craftBlueprint?.polarity).toBeUndefined();
    expect(sceneGraphSchema.safeParse(currentGraph).success).toBe(true);

    rerender(
      createElement(SceneDetailCraftTab, {
        node: updatedNode,
        isSandboxShowcase: false,
        resolvedLocale: 'zh-CN',
        swallowEscape: () => {},
        onWriteScenePatch,
        fieldId: (n: string) => `p4-${n}`,
        t,
      }),
    );
    expect(
      (container.querySelector('[data-field="craft-polarity-entry"]') as HTMLInputElement).value,
    ).toBe('');
    expect(
      (container.querySelector('[data-field="craft-polarity-turnPoint"]') as HTMLInputElement)
        .value,
    ).toBe('');
    expect(
      (container.querySelector('[data-field="craft-polarity-exit"]') as HTMLInputElement).value,
    ).toBe('');
  });
});

describe('Layer 3: PhaseBoxScriptBudgetSection, EpisodeDramaticBudgetSection & Ch13DualModeStrip', () => {
  beforeEach(() => {
    useAppStore.setState({
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        creative_brief: { rawRequirement: 'test', length: '300万字', creative_philosophy: {} },
      },
      fieldMetadata: {},
      currentProject: { projectId: 'p-1', name: 'Test', path: '/tmp/test-book' },
      resolvedLocale: 'zh-CN',
    } as Partial<ReturnType<typeof useAppStore.getState>>);
  });

  afterEach(() => {
    cleanup();
  });

  it('edits PhaseBoxScriptBudgetSection fields, clamps castCapacityMax, and collapses empty budget to undefined', () => {
    const onChangeBudget = vi.fn();
    render(
      createElement(PhaseBoxScriptBudgetSection, {
        scope: 'phase',
        budget: undefined,
        estimatedChapters: 25,
        sceneOptions: [{ id: 'sc-1', title: '大殿对质' }],
        locked: false,
        onChangeBudget,
        t,
      }),
    );

    // Silent when empty (no filled badge)
    expect(screen.queryByTestId('box-script-filled-badge-phase')).toBeNull();
    // Expand section
    fireEvent.click(screen.getByTestId('box-script-toggle-phase'));
    fireEvent.change(screen.getByTestId('box-script-causal-bridges-phase'), {
      target: { value: '师姐携旧债同行入中州' },
    });
    const last = onChangeBudget.mock.calls[onChangeBudget.mock.calls.length - 1]![0];
    expect(last).toEqual({ characterCausalBridges: '师姐携旧债同行入中州' });
    expect(boxScriptBudgetSchema.safeParse(last).success).toBe(true);

    // Add heavy focus scene
    fireEvent.change(screen.getByTestId('box-script-heavy-select-phase'), {
      target: { value: 'sc-1' },
    });
    const afterScene = onChangeBudget.mock.calls[onChangeBudget.mock.calls.length - 1]![0];
    expect(afterScene.heavyFocusSceneIds).toEqual(['sc-1']);

    // Normalize clamps castCapacityMax and collapses empty object to undefined
    expect(normalizeBoxScriptBudget({ castCapacityMax: 99 })).toEqual({ castCapacityMax: 30 });
    expect(
      normalizeBoxScriptBudget({ volumePhilosophyMix: '  ', heavyFocusSceneIds: [] }),
    ).toBeUndefined();
    expect(countFilledBoxScriptBudgetFields({ dipBeforeRise: '压三章', castCapacityMax: 8 })).toBe(
      2,
    );
  });

  it('P1 #3a regression: preserves spaces and newlines during onChange in controlled PhaseBoxScriptBudgetSection and trims only on blur', () => {
    const spy = vi.fn();
    function ControlledHost() {
      const [budget, setBudget] = useState<BoxScriptBudget | undefined>(undefined);
      return createElement(PhaseBoxScriptBudgetSection, {
        scope: 'phase',
        budget,
        locked: false,
        onChangeBudget: (next) => {
          spy(next);
          setBudget(next);
        },
        t,
      });
    }

    render(createElement(ControlledHost));
    fireEvent.click(screen.getByTestId('box-script-toggle-phase'));
    const textarea = screen.getByTestId('box-script-philosophy-phase') as HTMLTextAreaElement;

    fireEvent.change(textarea, { target: { value: 'Slow ' } });
    expect(textarea.value).toBe('Slow ');

    fireEvent.change(textarea, { target: { value: 'Slow \nBurn ' } });
    expect(textarea.value).toBe('Slow \nBurn ');

    fireEvent.blur(textarea);
    expect(textarea.value).toBe('Slow \nBurn');
    expect(spy.mock.calls[spy.mock.calls.length - 1]![0]).toEqual({
      volumePhilosophyMix: 'Slow \nBurn',
    });

    // Clearing to whitespace-only and blurring collapses budget to undefined
    fireEvent.change(textarea, { target: { value: '   ' } });
    expect(textarea.value).toBe('   ');
    fireEvent.blur(textarea);
    expect(textarea.value).toBe('');
    expect(spy.mock.calls[spy.mock.calls.length - 1]![0]).toBeUndefined();
  });

  it('toggles EpisodeDramaticBudgetSection tiers and links/unlinks sceneRefs cleanly', () => {
    const onUpdateEpisode = vi.fn();
    const graph = makeSceneGraph([
      makeSceneNode({ id: 'sc-a', title: '开篇拦截', episodeId: 'ep-1' }),
      makeSceneNode({
        id: 'sc-b',
        title: '茶馆密谈',
        episodeId: 'ep-2',
        presentationOrder: { chapter: 1, pos: 0 },
      }),
    ]);

    const { rerender } = render(
      createElement(EpisodeDramaticBudgetSection, {
        episode: makeEpisode({ id: 'ep-1', index: 0, hook: '门外脚步停住' }),
        sceneGraph: graph,
        locked: false,
        onUpdateEpisode,
        t,
      }),
    );

    // Select heavy_dramatize
    fireEvent.click(screen.getByTestId('ep-budget-tier-heavy_dramatize'));
    expect(onUpdateEpisode).toHaveBeenCalledWith('ep-1', { dramaticBudget: 'heavy_dramatize' });

    // Suggested matched scene quick-link
    fireEvent.click(screen.getByTestId('ep-scene-ref-suggest-sc-a'));
    expect(onUpdateEpisode).toHaveBeenCalledWith('ep-1', { sceneRefs: ['sc-a'] });

    // Rerender with active budget + linked scene, then toggle off and unlink -> null
    rerender(
      createElement(EpisodeDramaticBudgetSection, {
        episode: makeEpisode({
          id: 'ep-1',
          index: 0,
          dramaticBudget: 'heavy_dramatize',
          sceneRefs: ['sc-a'],
        }),
        sceneGraph: graph,
        locked: false,
        onUpdateEpisode,
        t,
      }),
    );
    fireEvent.click(screen.getByTestId('ep-budget-tier-heavy_dramatize'));
    expect(onUpdateEpisode).toHaveBeenCalledWith('ep-1', { dramaticBudget: null });
    fireEvent.click(screen.getByTestId('ep-scene-ref-remove-sc-a'));
    expect(onUpdateEpisode).toHaveBeenCalledWith('ep-1', { sceneRefs: null });
  });

  it('evaluates capacity ruler (~50 milestones / 3M chars) and map-transition causal bridges accurately', () => {
    expect(parseTargetWordCount('300万字', 0)).toBe(3_000_000);
    expect(parseTargetWordCount('2.5M', 0)).toBe(2_500_000);
    expect(parseTargetWordCount(undefined, 100)).toBe(300_000);

    const phases: OutlinePhase[] = [
      { id: 'p1', title: '青云初启', map_location_refs: ['loc-village'], antagonist: '赵长老' },
      {
        id: 'p2',
        title: '北境换图',
        map_location_refs: ['loc-north'],
        map_transition_trigger: '宗门覆灭',
      },
      {
        id: 'p3',
        title: '中州争锋',
        map_location_refs: ['loc-central'],
        boxScriptBudget: { characterCausalBridges: '师弟携带北境遗令同行' },
      },
    ];

    const sparse = evaluateCapacityRuler({
      phases,
      storyUnitsCount: 3,
      turningPointsCount: 2,
      lengthText: '300万字',
    });
    expect(sparse.expectedMilestones).toBe(50);
    expect(sparse.status).toBe('sparse');

    const balanced = evaluateCapacityRuler({
      phases,
      storyUnitsCount: 48,
      turningPointsCount: 10,
      lengthText: '300万字',
    });
    expect(balanced.status).toBe('balanced');

    const bridges = evaluateMapTransitionBridges(phases);
    expect(bridges.totalTransitions).toBe(2);
    expect(bridges.bridgedCount).toBe(1);
    expect(bridges.unbridgedPhases).toEqual([{ id: 'p2', title: '北境换图' }]);
  });

  it('auto-collapses Ch13DualModeStrip when chapterCount > 3, expands on demand, and persists openingMode', () => {
    const updateFieldSpy = vi.fn();
    useAppStore.setState({ updateField: updateFieldSpy } as Partial<
      ReturnType<typeof useAppStore.getState>
    >);

    const phases: OutlinePhase[] = [
      { id: 'p1', title: '第一卷', map_location_refs: ['loc-1'] },
      { id: 'p2', title: '第二卷', map_location_refs: ['loc-2'] },
    ];

    // <= 3 chapters -> expanded by default
    const { rerender } = render(
      createElement(Ch13DualModeStrip, {
        phases,
        storyUnitsCount: 4,
        turningPointsCount: 2,
        chapterCount: 2,
        projectScopeKey: '/tmp/test-book',
        locked: false,
        t,
      }),
    );
    const strip = screen.getByTestId('outline-ch13-dual-mode-strip');
    expect(strip.getAttribute('data-expanded')).toBe('true');
    expect(strip.getAttribute('data-auto-collapsed')).toBe('false');

    // Selecting newbie_contract writes creative_brief.creative_philosophy.openingMode
    fireEvent.click(screen.getByTestId('ch13-mode-newbie_contract'));
    expect(updateFieldSpy).toHaveBeenCalledWith(
      'creative_brief',
      expect.objectContaining({
        creative_philosophy: expect.objectContaining({ openingMode: 'newbie_contract' }),
      }),
    );

    // Growing past 3 chapters -> auto-collapses cleanly
    rerender(
      createElement(Ch13DualModeStrip, {
        phases,
        storyUnitsCount: 4,
        turningPointsCount: 2,
        chapterCount: 4,
        projectScopeKey: '/tmp/test-book',
        locked: false,
        t,
      }),
    );
    expect(strip.getAttribute('data-expanded')).toBe('false');
    expect(strip.getAttribute('data-auto-collapsed')).toBe('true');

    // Expandable on demand
    fireEvent.click(screen.getByTestId('ch13-strip-toggle'));
    expect(strip.getAttribute('data-expanded')).toBe('true');
  });

  it('keeps zh-CN and en-US outline.yaml Wave 19C keys cleanly paired with identical placeholders', async () => {
    const yaml = await import('yaml');
    const zh = yaml.parse(
      readFileSync(resolve(UI_SRC, 'shared/i18n/zh-CN/outline.yaml'), 'utf8'),
    ) as Record<string, unknown>;
    const en = yaml.parse(
      readFileSync(resolve(UI_SRC, 'shared/i18n/en-US/outline.yaml'), 'utf8'),
    ) as Record<string, unknown>;

    const flatten = (obj: unknown, prefix = ''): Map<string, string> => {
      const out = new Map<string, string>();
      if (!obj || typeof obj !== 'object') return out;
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (typeof v === 'string') out.set(key, v);
        else if (v && typeof v === 'object') {
          for (const [ck, cv] of flatten(v, key)) out.set(ck, cv);
        }
      }
      return out;
    };

    const scopes = [
      [
        (zh.outlinePage as Record<string, unknown>).screenwriting,
        (en.outlinePage as Record<string, unknown>).screenwriting,
        'outlinePage.screenwriting',
      ],
      [
        (zh.structure as Record<string, unknown>).craftBadge,
        (en.structure as Record<string, unknown>).craftBadge,
        'structure.craftBadge',
      ],
      [
        (zh.sceneDetail as Record<string, unknown>).craft,
        (en.sceneDetail as Record<string, unknown>).craft,
        'sceneDetail.craft',
      ],
    ] as const;

    for (const [zhScope, enScope, label] of scopes) {
      const zhMap = flatten(zhScope);
      const enMap = flatten(enScope);
      expect([...zhMap.keys()].sort(), `${label} key parity`).toEqual([...enMap.keys()].sort());
      expect(zhMap.size, `${label} non-empty`).toBeGreaterThan(0);
      for (const [k, zhVal] of zhMap) {
        const enVal = enMap.get(k)!;
        const zhVars = [...zhVal.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
        const enVars = [...enVal.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
        expect(enVars, `${label}.${k} placeholders`).toEqual(zhVars);
      }
    }
    expect(
      ((zh.sceneDetail as Record<string, unknown>).tabs as Record<string, unknown>).craft,
    ).toBeTypeOf('string');
    expect(
      ((en.sceneDetail as Record<string, unknown>).tabs as Record<string, unknown>).craft,
    ).toBeTypeOf('string');
  });
});
