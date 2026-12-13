// @vitest-environment jsdom
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { CraftKbDocSummary, CraftKbSkillSummary } from '@closure/shared-contracts';
import { DrawVariantsModal } from '../src/features/cocreation/DrawVariantsModal';
import {
  clearLegacyPinnedCraftGuides,
  MAX_PINNED_CRAFT_GUIDES,
  migrateLegacyPinnedCraftGuides,
  readLegacyPinnedCraftGuides,
  readPinnedCraftGuides,
  togglePinnedCraftGuide,
} from '../src/features/craft/craftHubNavigation';
import { CraftGuideDetail } from '../src/features/craft/CraftGuideDetail';
import { CraftSkillDetail } from '../src/features/craft/CraftSkillDetail';
import { CraftSkillsView } from '../src/features/craft/CraftSkillsView';
import {
  AuthorOpinionReceiptPill,
  WRITING_RULES_TAB_INTENT_EVENT,
  WRITING_RULES_TAB_WINDOW_KEY,
  type AuthorOpinionReceiptPayload,
} from '../src/features/agent-panel/AuthorOpinionReceiptPill';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { storage } from '../src/shared/store/storage';
import {
  consumePendingDeepCreativeHandoff,
  DEEP_CREATIVE_HANDOFF_EVENT,
} from '../src/shared/utils/deepCreativeEntryBridge';

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return prefix ? [prefix] : [];
  }
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

function makeReadyModelConfig() {
  return {
    keys: [
      {
        id: 'k1',
        name: 'Primary',
        baseUrl: 'https://api.example.com',
        apiKey: 'sk-test',
        models: [{ id: 'writer-pro', alias: 'Writer Pro', capability: 'text', enabled: true }],
      },
    ],
  };
}

function makeArenaSession(overrides: Record<string, unknown> = {}) {
  return {
    drawSessionId: 'arena-sess-1',
    projectPath: 'C:/books/arena-book',
    createdAt: Date.now(),
    basePrompt: 'Opening conflict prompt',
    baselineHash: 'sha256:base',
    effectiveRatingTrack: 'public_all_ages',
    committed: false,
    mode: 'opening',
    rankingSummary: {
      method: 'bradley_terry_blind',
      completedPairs: 10,
      rankedVariantIds: ['v2', 'v1'],
      topVariantId: 'v2',
    },
    variants: [
      {
        variantId: 'v1',
        directionId: 'opening-1',
        label: 'Variant A',
        status: 'ok',
        text: 'First variant prose body.',
        metrics: { charCount: 25, dialogueRatio: 0.25, avgSentenceLength: 12 },
        latencyMs: 410,
        blindRank: 2,
        signingScore: 78,
        signingHighlights: ['Hook lands by paragraph 2'],
      },
      {
        variantId: 'v2',
        directionId: 'opening-2',
        label: 'Variant B',
        status: 'ok',
        text: 'Second winning variant prose body.',
        metrics: { charCount: 34, dialogueRatio: 0.4, avgSentenceLength: 10 },
        latencyMs: 390,
        blindRank: 1,
        signingScore: 91,
        signingHighlights: ['Immediate danger in line 1', 'Clear protagonist desire'],
      },
    ],
    ...overrides,
  };
}

function makeReceipt(
  overrides: Partial<AuthorOpinionReceiptPayload> = {},
): AuthorOpinionReceiptPayload {
  return {
    receiptId: 'rcpt-1',
    unitId: 'unit-101',
    directiveId: 'dir-201',
    domain: 'prose_style',
    scope: 'project',
    ratingScope: 'general',
    source: 'author_chat_feedback',
    summary: 'Avoid repetitive psychological monologues during action scenes.',
    supersededCount: 0,
    retractable: true,
    createdAtMs: Date.now(),
    retainedCount: 2,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  consumePendingDeepCreativeHandoff();
  useToastStore.setState({ toasts: [] });
  useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    currentProject: {
      projectId: 'proj-1',
      name: 'Test Book',
      path: 'C:/books/arena-book',
      type: 'novel',
    },
    creativeFields: {},
    novelChapters: [],
    openFiles: [],
    modelConfig: makeReadyModelConfig(),
    agentSessionId: 'sess-1',
    agentMessages: [],
    agentViewReadonly: false,
    activeSessionRunning: false,
    agentRunStates: {},
    activePage: 'writing',
    writingChapterId: null,
    activeChapterId: null,
  } as never);
  // Set hydration flag after project switch subscription settles.
  useAppStore.setState({ projectDocumentHydrated: true } as never);
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
  delete (window as unknown as Record<string, unknown>)[WRITING_RULES_TAB_WINDOW_KEY];
});

describe('1. Opening Arena (DrawVariantsModal + OpeningArenaPanel)', () => {
  it('supports up to 10 directions, default 5 in opening mode, and 3 + director/optional constraints in scenario_pivot', async () => {
    const runDrawVariantsMock = vi.fn(async () => makeArenaSession());
    const selectDrawVariantMock = vi.fn(async () => ({
      ok: true,
      drawSessionId: 'arena-sess-1',
      winnerVariantId: 'v2',
      writtenRelativePath: 'chapters/ch01.md',
      charCount: 34,
    }));
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      agent: { runDrawVariants: runDrawVariantsMock, selectDrawVariant: selectDrawVariantMock },
    };

    render(
      React.createElement(DrawVariantsModal, {
        open: true,
        onClose: vi.fn(),
        projectPath: 'C:/books/arena-book',
      }),
    );

    // Standard mode allows adding directions up to MAX_DIRECTIONS = 10
    for (let i = 3; i < 10; i += 1) {
      fireEvent.click(screen.getByTestId('draw-add-direction-btn'));
    }
    expect(screen.queryByTestId('draw-add-direction-btn')).toBeNull();

    // Switch to Opening Arena -> default variant count is 5
    const openingTab = screen.getByRole('radio', { name: '开篇竞技场' });
    fireEvent.click(openingTab);
    const countSelect = screen.getByTestId('arena-variant-count-select') as HTMLSelectElement;
    expect(countSelect.value).toBe('5');
    fireEvent.change(countSelect, { target: { value: '8' } });
    expect(countSelect.value).toBe('8');

    const inputEl = (testId: string): Element => {
      const el = screen.getByTestId(testId);
      return el.querySelector('input,textarea') ?? el;
    };

    // Switch to Scenario Pivot -> default count 3 + backend director presets + 4 optional constraints
    fireEvent.click(screen.getByRole('radio', { name: '同题三景' }));
    expect((screen.getByTestId('arena-variant-count-select') as HTMLSelectElement).value).toBe('3');
    fireEvent.click(screen.getByTestId('arena-director-preset-lower_volume_undercurrent'));
    fireEvent.click(screen.getByTestId('arena-director-preset-moving_stage'));
    fireEvent.click(screen.getByTestId('arena-optional-constraints-toggle'));
    fireEvent.change(inputEl('arena-opt-timeSpace'), {
      target: { value: 'Rainy ferry at midnight' },
    });
    fireEvent.change(inputEl('arena-opt-relationshipPressure'), {
      target: { value: 'Former allies hiding betrayal' },
    });
    fireEvent.change(inputEl('arena-opt-corePropOrSecret'), {
      target: { value: 'Cracked brass compass' },
    });
    fireEvent.change(inputEl('arena-opt-sensoryAnchor'), {
      target: { value: 'Diesel fumes and wet wool' },
    });

    fireEvent.change(inputEl('draw-base-prompt-input'), {
      target: { value: 'Confrontation over the stolen ledger' },
    });
    fireEvent.click(screen.getByTestId('draw-run-btn'));

    await waitFor(() => expect(runDrawVariantsMock).toHaveBeenCalledTimes(1));
    const callArg = (runDrawVariantsMock.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(callArg.mode).toBe('scenario_pivot');
    expect(callArg.variantCount).toBe(3);
    expect(callArg.directorConstraints).toEqual(['lower_volume_undercurrent', 'moving_stage']);
    expect(String(callArg.basePrompt)).toContain('Rainy ferry at midnight');
    expect(String(callArg.basePrompt)).toContain('Cracked brass compass');
  });

  it('shows rank/signing badges, side-by-side compare, cancel in-flight, and wires Adopt/Hybrid/Critique actions', async () => {
    let resolveRun: ((v: unknown) => void) | null = null;
    const runDrawVariantsMock = vi.fn(
      () =>
        new Promise((resolveFn) => {
          resolveRun = resolveFn;
        }),
    );
    const selectDrawVariantMock = vi.fn(async (input: Record<string, unknown>) => {
      if (input.action === 'critique_and_regenerate') {
        return {
          ok: true,
          drawSessionId: 'arena-sess-1',
          winnerVariantId: '',
          charCount: 0,
          opinionReceipt: makeReceipt({ summary: 'Tighten pacing in line 1' }),
          regeneratedSession: makeArenaSession({
            drawSessionId: 'arena-sess-2',
            variants: [
              {
                variantId: 'v3',
                directionId: 'opening-3',
                label: 'Regenerated Variant',
                status: 'ok',
                text: 'Sharper regenerated opening.',
                metrics: { charCount: 28, dialogueRatio: 0.3, avgSentenceLength: 9 },
                latencyMs: 320,
                blindRank: 1,
                signingScore: 95,
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        drawSessionId: 'arena-sess-1',
        winnerVariantId: (input.winnerVariantId as string) || 'hybrid',
        writtenRelativePath: 'chapters/ch01.md',
        charCount: 42,
      };
    });
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      agent: { runDrawVariants: runDrawVariantsMock, selectDrawVariant: selectDrawVariantMock },
    };

    const onCommitted = vi.fn();
    render(
      React.createElement(DrawVariantsModal, {
        open: true,
        onClose: vi.fn(),
        projectPath: 'C:/books/arena-book',
        initialMode: 'opening',
        initialPrompt: 'Write an opening hook',
        onCommitted,
      }),
    );

    const inputEl = (testId: string): Element => {
      const el = screen.getByTestId(testId);
      return el.querySelector('input,textarea') ?? el;
    };

    // Trigger run and cancel while in-flight
    fireEvent.click(screen.getByTestId('draw-run-btn'));
    await waitFor(() => expect(screen.getByTestId('draw-cancel-btn')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('draw-cancel-btn'));
    expect(screen.queryByTestId('draw-cancel-btn')).toBeNull();
    await act(async () => {
      resolveRun?.(makeArenaSession());
    });
    expect(screen.queryByTestId('draw-variants-grid')).toBeNull();

    // Run again and resolve normally
    runDrawVariantsMock.mockResolvedValueOnce(makeArenaSession());
    fireEvent.click(screen.getByTestId('draw-run-btn'));
    await waitFor(() => expect(screen.getByTestId('draw-variants-grid')).toBeInTheDocument());

    // Blind rank + signing score badges + highlights rendered
    expect(screen.getByTestId('draw-rank-v2')).toBeInTheDocument();
    expect(screen.getByTestId('draw-signing-score-v2')).toBeInTheDocument();
    expect(screen.getByTestId('draw-highlights-v2')).toBeInTheDocument();

    // Side-by-side compare toggle
    fireEvent.click(screen.getByTestId('arena-compare-toggle'));
    expect(screen.getByTestId('arena-side-by-side-compare')).toBeInTheDocument();

    // Action 1: Adopt with auto-create Ch1 (no existing novelChapters)
    fireEvent.click(screen.getByTestId('draw-adopt-v2'));
    await waitFor(() => expect(useConfirmStore.getState().confirmOpen).toBe(true));
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(true);
    });
    await waitFor(() => expect(selectDrawVariantMock).toHaveBeenCalledTimes(1));
    expect((selectDrawVariantMock.mock.calls[0] as unknown[])[0]).toMatchObject({
      drawSessionId: 'arena-sess-1',
      winnerVariantId: 'v2',
      targetRelativePath: 'chapters/ch01.md',
      autoCreateChapterIfMissing: true,
    });
    expect(onCommitted).toHaveBeenCalledWith('chapters/ch01.md');

    // Action 2: Hybrid Synthesize (pick 2 variants)
    fireEvent.click(inputEl('arena-pick-v1'));
    fireEvent.click(inputEl('arena-pick-v2'));
    fireEvent.click(screen.getByTestId('arena-hybrid-panel-toggle'));
    fireEvent.change(inputEl('arena-hybrid-instructions'), {
      target: { value: 'Keep Variant B opening hook with Variant A dialogue cadence' },
    });
    fireEvent.click(screen.getByTestId('arena-hybrid-submit-btn'));
    await waitFor(() => expect(selectDrawVariantMock).toHaveBeenCalledTimes(2));
    expect((selectDrawVariantMock.mock.calls[1] as unknown[])[0]).toMatchObject({
      action: 'hybrid_synthesize',
      selectedVariantIds: ['v1', 'v2'],
      beatInstructions: 'Keep Variant B opening hook with Variant A dialogue cadence',
    });

    // Action 3: Critique -> Hindsight Retain -> Regenerate
    fireEvent.click(screen.getByTestId('arena-critique-panel-toggle'));
    fireEvent.change(inputEl('arena-critique-input'), {
      target: { value: 'Opening starts too slow' },
    });
    fireEvent.change(inputEl('arena-positive-replacement-input'), {
      target: { value: 'Open mid-chase' },
    });
    fireEvent.click(screen.getByTestId('arena-critique-submit-btn'));
    await waitFor(() => expect(selectDrawVariantMock).toHaveBeenCalledTimes(3));
    expect((selectDrawVariantMock.mock.calls[2] as unknown[])[0]).toMatchObject({
      action: 'critique_and_regenerate',
      critique: 'Opening starts too slow',
      positiveReplacement: 'Open mid-chase',
    });
    await waitFor(() => expect(screen.getByTestId('draw-variant-card-v3')).toBeInTheDocument());
    expect(screen.getByTestId('arena-opinion-receipt-notice')).toHaveTextContent(
      'Tighten pacing in line 1',
    );
  });

  it('preserves critique inputs on failure, clamps antiClicheBlacklist to 80 chars, and caps beatInstructions maxLength=4000', async () => {
    const runDrawVariantsMock = vi.fn(async () => makeArenaSession());
    const selectDrawVariantMock = vi.fn(async () => {
      throw new Error('regenerate-network-timeout');
    });
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      agent: { runDrawVariants: runDrawVariantsMock, selectDrawVariant: selectDrawVariantMock },
    };

    render(
      React.createElement(DrawVariantsModal, {
        open: true,
        onClose: vi.fn(),
        projectPath: 'C:/books/arena-book',
        initialMode: 'opening',
        initialPrompt: 'Opening conflict',
      }),
    );

    const inputEl = (testId: string): HTMLInputElement | HTMLTextAreaElement => {
      const el = screen.getByTestId(testId);
      return (el.querySelector('input,textarea') ?? el) as HTMLInputElement | HTMLTextAreaElement;
    };

    const overlongEntry = 'x'.repeat(110);
    fireEvent.change(inputEl('arena-anti-cliche-input'), {
      target: { value: `${overlongEntry}, cliché2` },
    });
    fireEvent.click(screen.getByTestId('draw-run-btn'));
    await waitFor(() => expect(runDrawVariantsMock).toHaveBeenCalledTimes(1));
    const runArg = (runDrawVariantsMock.mock.calls[0] as unknown[])[0] as {
      antiClicheBlacklist?: string[];
    };
    expect(runArg.antiClicheBlacklist?.[0]).toHaveLength(80);
    expect(runArg.antiClicheBlacklist?.[1]).toBe('cliché2');

    await waitFor(() => expect(screen.getByTestId('draw-variants-grid')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('arena-hybrid-panel-toggle'));
    expect(inputEl('arena-hybrid-instructions').maxLength).toBe(4000);

    fireEvent.click(screen.getByTestId('arena-critique-panel-toggle'));
    fireEvent.change(inputEl('arena-critique-input'), {
      target: { value: 'Keep this critique on error' },
    });
    fireEvent.change(inputEl('arena-positive-replacement-input'), {
      target: { value: 'Keep replacement too' },
    });
    fireEvent.click(screen.getByTestId('arena-critique-submit-btn'));
    await waitFor(() => expect(selectDrawVariantMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('arena-critique-submit-btn')).not.toBeDisabled());
    expect(inputEl('arena-critique-input').value).toBe('Keep this critique on error');
    expect(inputEl('arena-positive-replacement-input').value).toBe('Keep replacement too');
  });
});

describe('2. Craft Hub real pinning, legacy migration, launch-in-chat, and skill grouping', () => {
  it('persists pinnedCraftGuideIds via updateField(creative_preferences), caps at 12, and migrates legacy localStorage once', () => {
    const projectPath = 'C:/books/arena-book';
    storage.set(`craftHub.pinnedGuides.${projectPath.toLowerCase()}`, ['legacy/a', 'legacy/b']);
    expect(readLegacyPinnedCraftGuides(projectPath)).toEqual(['legacy/a', 'legacy/b']);

    const updateFieldSpy = vi.fn((field: string, data: unknown) => {
      useAppStore.setState({
        creativeFields: { ...useAppStore.getState().creativeFields, [field]: data },
      } as never);
    });

    // One-time migration moves legacy pins to creative_preferences and clears legacy localStorage
    const migrated = migrateLegacyPinnedCraftGuides(projectPath, {
      creativeFields: useAppStore.getState().creativeFields,
      updateField: updateFieldSpy,
    });
    expect(migrated).toEqual(['legacy/a', 'legacy/b']);
    expect(updateFieldSpy).toHaveBeenCalledWith('creative_preferences', {
      pinnedCraftGuideIds: ['legacy/a', 'legacy/b'],
    });
    expect(readLegacyPinnedCraftGuides(projectPath)).toEqual([]);
    expect(readPinnedCraftGuides(projectPath)).toEqual(['legacy/a', 'legacy/b']);

    // Toggle adds new pins up to MAX_PINNED_CRAFT_GUIDES (12) and blocks 13th
    for (let i = 1; i <= MAX_PINNED_CRAFT_GUIDES - 2; i += 1) {
      const res = togglePinnedCraftGuide(projectPath, `guide/${i}`, {
        creativeFields: useAppStore.getState().creativeFields,
        updateField: updateFieldSpy,
      });
      expect(res.pinned).toBe(true);
      expect(res.limitReached).toBe(false);
    }
    expect(readPinnedCraftGuides(projectPath)).toHaveLength(MAX_PINNED_CRAFT_GUIDES);
    const overLimit = togglePinnedCraftGuide(projectPath, 'guide/overflow', {
      creativeFields: useAppStore.getState().creativeFields,
      updateField: updateFieldSpy,
    });
    expect(overLimit.limitReached).toBe(true);
    expect(readPinnedCraftGuides(projectPath)).toHaveLength(MAX_PINNED_CRAFT_GUIDES);
    clearLegacyPinnedCraftGuides(projectPath);
  });

  it('CraftGuideDetail Quote-in-Chat and CraftSkillDetail Launch-in-Chat dispatch leader_chat handoffs', async () => {
    const docSummary: CraftKbDocSummary = {
      id: 'scene/screenwriting-polarity-scenario-staging',
      title: 'Polarity & Scenario Staging',
      craftType: 'qiaoduan',
      ratingScope: 'general',
      source: 'bundled',
      hasUserOverlay: false,
      summary: 'Turn every scene across polarity',
      tags: ['scene'],
    };
    const skillSummary: CraftKbSkillSummary = {
      skillId: 'screenwriting-craft',
      name: 'screenwriting-craft',
      description: 'Screenwriting craft workflow',
      kind: 'methodology',
      appliesTo: ['scenes'],
      produces: 'scene-drama',
      referenceFiles: [],
    };
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      craft: {
        readDoc: vi.fn(async () => ({ found: true, doc: docSummary, markdown: '# Body' })),
        readSkill: vi.fn(async () => ({ found: true, skill: skillSummary, markdown: '# Skill' })),
      },
    };

    const handoffs: unknown[] = [];
    const listener = (evt: Event) => handoffs.push((evt as CustomEvent).detail);
    window.addEventListener(DEEP_CREATIVE_HANDOFF_EVENT, listener);
    try {
      render(
        React.createElement(CraftGuideDetail, {
          docId: docSummary.id,
          allowAdult: false,
          isPinned: false,
          hasProject: true,
          onTogglePin: vi.fn(),
          onDocMutated: vi.fn(),
        }),
      );
      await waitFor(() =>
        expect(screen.getByTestId('craft-guide-quote-chat-btn')).toBeInTheDocument(),
      );
      fireEvent.click(screen.getByTestId('craft-guide-quote-chat-btn'));
      expect(handoffs).toHaveLength(1);
      expect(handoffs[0]).toMatchObject({
        target: 'leader_chat',
        sourceLabel: 'Polarity & Scenario Staging',
      });
      expect(String((handoffs[0] as { prompt: string }).prompt)).toContain(docSummary.id);

      cleanup();
      render(React.createElement(CraftSkillDetail, { skillId: 'screenwriting-craft' }));
      await waitFor(() =>
        expect(screen.getByTestId('craft-skill-launch-chat-btn')).toBeInTheDocument(),
      );
      fireEvent.click(screen.getByTestId('craft-skill-launch-chat-btn'));
      expect(handoffs).toHaveLength(2);
      expect(handoffs[1]).toMatchObject({ target: 'leader_chat' });
      expect(String((handoffs[1] as { prompt: string }).prompt)).toContain('@screenwriting-craft');
    } finally {
      window.removeEventListener(DEEP_CREATIVE_HANDOFF_EVENT, listener);
    }
  });

  it('CraftSkillsView groups screenwriting, methodology, craft_overlay, and cold_start skills cleanly', () => {
    const skills: CraftKbSkillSummary[] = [
      {
        skillId: 'screenwriting-craft',
        name: 'screenwriting-craft',
        description: '',
        kind: 'methodology',
        appliesTo: [],
        referenceFiles: [],
      },
      {
        skillId: 'opening-three-chapters-optimizer',
        name: 'opening-three-chapters-optimizer',
        description: '',
        kind: 'methodology',
        appliesTo: [],
        referenceFiles: [],
      },
      {
        skillId: 'writers-room-revision-coach',
        name: 'writers-room-revision-coach',
        description: '',
        kind: 'methodology',
        appliesTo: [],
        referenceFiles: [],
      },
      {
        skillId: 'six-step-method',
        name: 'six-step-method',
        description: '',
        kind: 'methodology',
        appliesTo: [],
        referenceFiles: [],
      },
      {
        skillId: 'character-naming',
        name: 'character-naming',
        description: '',
        kind: 'craft',
        appliesTo: [],
        referenceFiles: [],
      },
      {
        skillId: 'cold-start-backbone',
        name: 'cold-start-backbone',
        description: '',
        kind: 'onboarding',
        appliesTo: [],
        referenceFiles: [],
      },
      {
        skillId: 'search-boost-fast',
        name: 'search-boost-fast',
        description: 'internal',
        kind: 'internal',
        appliesTo: [],
        referenceFiles: [],
      },
    ];
    const { container } = render(
      React.createElement(CraftSkillsView, {
        skills,
        loading: false,
        error: null,
        selectedSkillId: null,
        onSelectSkill: vi.fn(),
        onRetry: vi.fn(),
      }),
    );

    const screenwritingGroup = container.querySelector(
      '[data-craft-skill-group="screenwriting"]',
    ) as HTMLElement;
    expect(screenwritingGroup).not.toBeNull();
    expect(
      screenwritingGroup.querySelector('[data-craft-skill-id="screenwriting-craft"]'),
    ).not.toBeNull();
    expect(
      screenwritingGroup.querySelector('[data-craft-skill-id="opening-three-chapters-optimizer"]'),
    ).not.toBeNull();
    expect(
      screenwritingGroup.querySelector('[data-craft-skill-id="writers-room-revision-coach"]'),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-craft-skill-group="methodology"] [data-craft-skill-id="six-step-method"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-craft-skill-group="craft_overlay"] [data-craft-skill-id="character-naming"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-craft-skill-group="cold_start"] [data-craft-skill-id="cold-start-backbone"]',
      ),
    ).not.toBeNull();
    expect(container.querySelector('[data-craft-skill-id="search-boost-fast"]')).toBeNull();
  });
});

describe('3. AgentPanel AuthorOpinionReceiptPill & screenwriting conception quick-starters', () => {
  it('stays silent when no receipt is present and executes Retract/Chapter/Global/View when present', async () => {
    const hindsightRetract = vi.fn(async () => ({
      ok: true,
      result: { retractedUnitId: 'unit-101' },
    }));
    const hindsightPromoteScope = vi.fn(async (input: { targetScope: string }) => ({
      ok: true,
      result: { unit: { scope: input.targetScope } },
    }));
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      craft: { hindsightRetract, hindsightPromoteScope },
    };

    // Silent by default
    const emptyRender = render(React.createElement(AuthorOpinionReceiptPill, { receipt: null }));
    expect(emptyRender.container.firstChild).toBeNull();
    emptyRender.unmount();

    // Renders compact collapsible pill and runs actions
    const tabEvents: unknown[] = [];
    const onTabIntent = (e: Event) => tabEvents.push((e as CustomEvent).detail);
    window.addEventListener(WRITING_RULES_TAB_INTENT_EVENT, onTabIntent);
    try {
      render(
        React.createElement(AuthorOpinionReceiptPill, {
          receipt: makeReceipt(),
          projectPath: 'C:/books/arena-book',
          chapterId: 'ch02',
        }),
      );
      expect(screen.getByTestId('author-opinion-receipt-pill')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('author-opinion-receipt-toggle'));

      fireEvent.click(screen.getByTestId('opinion-receipt-chapter-btn'));
      await waitFor(() =>
        expect(hindsightPromoteScope).toHaveBeenCalledWith({
          projectPath: 'C:/books/arena-book',
          unitId: 'unit-101',
          targetScope: 'chapter',
          chapterId: 'ch02',
        }),
      );

      fireEvent.click(screen.getByTestId('opinion-receipt-global-btn'));
      await waitFor(() =>
        expect(hindsightPromoteScope).toHaveBeenCalledWith({
          projectPath: 'C:/books/arena-book',
          unitId: 'unit-101',
          targetScope: 'global',
        }),
      );

      fireEvent.click(screen.getByTestId('opinion-receipt-view-btn'));
      expect(useAppStore.getState().activePage).toBe('writing_rules');
      expect(tabEvents).toEqual([{ tab: 'hindsight', unitId: 'unit-101' }]);

      fireEvent.click(screen.getByTestId('opinion-receipt-retract-btn'));
      await waitFor(() =>
        expect(hindsightRetract).toHaveBeenCalledWith({
          projectPath: 'C:/books/arena-book',
          unitId: 'unit-101',
          directiveId: 'dir-201',
          reason: 'author_retracted_from_chat_pill',
          recordAntiRelearnTombstone: true,
        }),
      );
    } finally {
      window.removeEventListener(WRITING_RULES_TAB_INTENT_EVENT, onTabIntent);
    }
  });

  it('blocks global promotion on adult_only receipts and hides mutations in sandbox read-only mode', () => {
    render(
      React.createElement(AuthorOpinionReceiptPill, {
        receipt: makeReceipt({ ratingScope: 'adult_only', clampedAdultFromGlobal: true }),
        projectPath: 'C:/books/arena-book',
      }),
    );
    fireEvent.click(screen.getByTestId('author-opinion-receipt-toggle'));
    expect(screen.getByTestId('opinion-receipt-global-btn')).toBeDisabled();

    cleanup();
    useAppStore.setState({
      currentProject: {
        projectId: '00000',
        name: 'Sandbox',
        path: 'C:/books/sandbox',
        type: 'novel',
        isSandboxShowcase: true,
      },
    } as never);
    render(
      React.createElement(AuthorOpinionReceiptPill, {
        receipt: makeReceipt(),
      }),
    );
    fireEvent.click(screen.getByTestId('author-opinion-receipt-toggle'));
    expect(screen.queryByTestId('opinion-receipt-retract-btn')).toBeNull();
    expect(screen.getByTestId('opinion-receipt-view-btn')).toBeInTheDocument();
  });

  it('disables chapter-only scope when no chapterId exists and resolves writingChapterId/activeChapterId from store', async () => {
    const hindsightPromoteScope = vi.fn(
      async (input: { targetScope: string; chapterId?: string | null }) => ({
        ok: true,
        result: { unit: { scope: input.targetScope, chapterId: input.chapterId ?? null } },
      }),
    );
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      craft: { hindsightPromoteScope },
    };

    // Without prop, receipt.chapterId, writingChapterId, or activeChapterId -> button MUST be disabled
    const { rerender } = render(
      React.createElement(AuthorOpinionReceiptPill, {
        receipt: makeReceipt(),
        projectPath: 'C:/books/arena-book',
      }),
    );
    fireEvent.click(screen.getByTestId('author-opinion-receipt-toggle'));
    const chapterBtn = screen.getByTestId('opinion-receipt-chapter-btn');
    expect(chapterBtn).toBeDisabled();
    expect(chapterBtn.getAttribute('title')?.trim().length).toBeGreaterThan(0);
    fireEvent.click(chapterBtn);
    expect(hindsightPromoteScope).not.toHaveBeenCalled();

    // With writingChapterId in store -> button enables and forwards real chapterId
    await act(async () => {
      useAppStore.setState({ writingChapterId: 'ch07', activeChapterId: 'ch03' } as never);
    });
    rerender(
      React.createElement(AuthorOpinionReceiptPill, {
        receipt: makeReceipt(),
        projectPath: 'C:/books/arena-book',
      }),
    );
    expect(screen.getByTestId('opinion-receipt-chapter-btn')).not.toBeDisabled();
    expect(screen.getByTestId('opinion-receipt-chapter-btn')).not.toHaveAttribute('title');
    fireEvent.click(screen.getByTestId('opinion-receipt-chapter-btn'));
    await waitFor(() =>
      expect(hindsightPromoteScope).toHaveBeenCalledWith({
        projectPath: 'C:/books/arena-book',
        unitId: 'unit-101',
        targetScope: 'chapter',
        chapterId: 'ch07',
      }),
    );
  });

  it('shows single-line preview only while collapsed, hides duplicate header preview when expanded, and lists multiple receipts', () => {
    const single = makeReceipt({
      retainedCount: 1,
      summary: 'Keep dialogue crisp and avoid recap paragraphs.',
    });
    const { container, unmount } = render(
      React.createElement(AuthorOpinionReceiptPill, {
        receipt: single,
        projectPath: 'C:/books/arena-book',
      }),
    );

    const toggle = screen.getByTestId('author-opinion-receipt-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(container.querySelector('.agent-opinion-receipt-preview')?.textContent).toBe(
      single.summary,
    );

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(container.querySelector('.agent-opinion-receipt-preview')).toBeNull();
    expect(screen.getByTestId('author-opinion-receipt-body').textContent).toContain(single.summary);
    expect(screen.getAllByText(single.summary)).toHaveLength(1);

    fireEvent.click(toggle);
    expect(container.querySelector('.agent-opinion-receipt-preview')?.textContent).toBe(
      single.summary,
    );
    unmount();

    const first = makeReceipt({
      receiptId: 'rcpt-a',
      unitId: 'unit-a',
      summary: 'Keep combat beats short.',
    });
    const second = makeReceipt({
      receiptId: 'rcpt-b',
      unitId: 'unit-b',
      summary: 'Prefer concrete sensory cues over abstract emotion labels.',
    });
    const multiView = render(
      React.createElement(AuthorOpinionReceiptPill, {
        receipt: {
          ...first,
          retainedCount: 2,
          allReceipts: [first, second],
        },
        projectPath: 'C:/books/arena-book',
      }),
    );
    expect(multiView.container.querySelector('.agent-opinion-receipt-preview')?.textContent).toBe(
      first.summary,
    );

    fireEvent.click(screen.getByTestId('author-opinion-receipt-toggle'));
    expect(multiView.container.querySelector('.agent-opinion-receipt-preview')).toBeNull();
    const list = screen.getByTestId('author-opinion-receipt-list');
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toBe(first.summary);
    expect(items[1].textContent).toBe(second.summary);
  });

  it('binds opinion_receipt stream events onto AgentMessages and preserves AgentWelcome 3-chip contract', async () => {
    let streamHandler: ((evt: unknown) => void) | null = null;
    const sendAgentMessage = vi.fn(async () => true);
    useAppStore.setState({ sendAgentMessage } as never);
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      agent: {
        onAgentStreamEvent: (cb: (evt: unknown) => void) => {
          streamHandler = cb;
          return () => {
            streamHandler = null;
          };
        },
      },
    };

    const { rerender } = render(
      React.createElement(AgentMessages, { messages: [], loading: false, error: null }),
    );
    // Preserve AgentWelcome exact 3 buttons inside .agent-messages-empty
    const emptyEl = document.querySelector('.agent-messages-empty') as HTMLElement;
    expect(within(emptyEl).getAllByRole('button')).toHaveLength(3);
    // Subtle screenwriting conception quick-starters live outside .agent-messages-empty
    expect(screen.getByTestId('agent-screenwriting-starters')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('agent-starter-screenwriting'));
    expect(sendAgentMessage).toHaveBeenCalledWith(expect.stringContaining('@screenwriting-craft'));

    // With assistant message: silent until opinion_receipt stream event arrives
    const assistantMsg = {
      id: 'asst-1',
      role: 'assistant' as const,
      content: 'Noted your pacing feedback.',
      createdAt: Date.now(),
    };
    rerender(
      React.createElement(AgentMessages, { messages: [assistantMsg], loading: false, error: null }),
    );
    expect(screen.queryByTestId('author-opinion-receipt-pill')).toBeNull();

    await act(async () => {
      streamHandler?.({
        type: 'opinion_receipt',
        sessionId: 'sess-1',
        projectPath: 'C:/books/arena-book',
        data: makeReceipt(),
      });
    });
    expect(screen.getByTestId('author-opinion-receipt-pill')).toBeInTheDocument();
  });
});

describe('4. Static guardrails and zh-CN/en-US i18n symmetry', () => {
  it('has zero direct @fluentui imports in new Lane 19C-3 files and 1:1 zh-CN/en-US YAML key parity', () => {
    const uiRoot = resolve(__dirname, '..');
    for (const rel of [
      'src/features/cocreation/OpeningArenaPanel.tsx',
      'src/features/agent-panel/AuthorOpinionReceiptPill.tsx',
    ]) {
      const content = readFileSync(resolve(uiRoot, rel), 'utf8');
      expect(content).not.toMatch(/from\s+['"]@fluentui\/react-(?:components|icons)['"]/);
    }

    for (const file of ['agent.yaml', 'cocreation.yaml', 'craft.yaml']) {
      const zh = parseYaml(readFileSync(resolve(uiRoot, 'src/shared/i18n/zh-CN', file), 'utf8'));
      const en = parseYaml(readFileSync(resolve(uiRoot, 'src/shared/i18n/en-US', file), 'utf8'));
      expect(collectLeafKeys(zh), `${file} zh-CN/en-US parity`).toEqual(collectLeafKeys(en));
    }
  });
});
