import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { BorderBeamOverlay } from '../src/features/agent-panel/composer/BorderBeamOverlay';
import {
  computeBeamArcLength,
  computeRoundedRectGeometry,
  evaluateBeamEnvelope,
  parseCssColorToRgb,
  samplePaletteRgb,
} from '../src/features/agent-panel/composer/borderBeamRenderer';
import { WorkbenchStateControl } from '../src/features/agent-panel/WorkbenchStateControl';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import {
  AgentCocreationOverlays,
  openAgentCocreationModal,
} from '../src/features/cocreation/AgentCocreationSlot';
import {
  COMPOSER_BEAM_PALETTES,
  getComposerBeamStyle,
  setComposerBeamStyle,
} from '../src/features/agent-panel/composer/composerBeamPalettes';
import { ComposerContextRing } from '../src/features/agent-panel/composer/ComposerContextRing';
import { ComposerModelMenu } from '../src/features/agent-panel/composer/ComposerModelMenu';
import { ComposerSpeedMeter } from '../src/features/agent-panel/composer/ComposerSpeedMeter';
import { VisualEffectsSection } from '../src/shared/components/settings/VisualEffectsSection';
import { referenceCredits } from '../src/shared/data/referenceCredits';
import { STORAGE_KEYS } from '../src/shared/store/storage';
import { useAppStore } from '../src/shared/store/appStore';
import {
  __clearAgentStreamBuffers,
  bufferStreamDelta,
  recordCalibratedTurnSpeed,
} from '../src/shared/store/agentStreamBuffer';
import { handleAgentStreamEvent, __clearAgentEventTracks } from '../src/shared/store/agentEvents';

vi.mock('../src/features/cocreation/DrawVariantsModal', () => ({
  default: (props: Record<string, unknown>) => (
    <div
      data-testid="mock-draw-variants-modal"
      data-baseline={String(props.baselineText ?? '')}
      data-chapter-id={String(props.targetChapterId ?? '')}
      data-rel-path={String(props.targetRelativePath ?? '')}
      data-has-session={props.sessionId !== undefined ? 'yes' : 'no'}
    />
  ),
}));

function makeModelConfig(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    keys: [
      {
        id: 'key-gemini',
        name: 'Gemini Studio',
        protocol: 'google-generative-ai',
        apiKey: 'secret',
        models: [
          { id: 'gemini-2.5-pro', alias: 'Gemini 2.5 Pro', enabled: true, capability: 'text' },
        ],
      },
      {
        id: 'key-claude',
        name: 'Claude Main',
        protocol: 'anthropic-compatible',
        apiKey: 'secret',
        models: [
          { id: 'claude-sonnet-4-5', alias: 'Claude Sonnet', enabled: true, capability: 'text' },
        ],
      },
      {
        id: 'key-chatgpt',
        name: 'ChatGPT Plus',
        protocol: 'openai-chatgpt',
        apiKey: 'oauth',
        models: [{ id: 'gpt-5', alias: 'GPT-5 Plan', enabled: true, capability: 'text' }],
      },
    ],
    activeKeyId: 'key-gemini',
    activeModelId: 'gemini-2.5-pro',
    taskModels: {
      dialogue: {
        keyId: 'key-gemini',
        modelId: 'gemini-2.5-pro',
        fallbacks: [{ keyId: 'key-claude', modelId: 'claude-sonnet-4-5' }],
      },
    },
    ...overrides,
  } as ModelConfig;
}

function seedComposerStore(overrides: Record<string, unknown> = {}) {
  useAppStore.setState({
    currentProject: { projectId: 'p1', name: 'Cold City', path: 'I:/echo/project', type: 'novel' },
  } as any);
  useAppStore.getState().resetAgentForProjectSwitch();
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    agentSessionId: 'session-1',
    activeSessionRunning: false,
    sessionSwitching: false,
    agentViewReadonly: false,
    agentRunStates: {},
    agentError: null,
    agentMessages: [],
    novelChapters: [],
    openFiles: [],
    activeFilePath: null,
    pendingAttachments: [],
    attachmentUploadStates: {},
    pendingQuestionsBySession: {},
    pendingPassageResolveBySession: {},
    contextUsageBySession: {},
    agentCreationMode: false,
    modelConfig: makeModelConfig(),
    ...overrides,
  } as any);
}

beforeEach(() => {
  localStorage.clear();
  __clearAgentStreamBuffers();
  __clearAgentEventTracks();
  openAgentCocreationModal('none');
  setComposerBeamStyle('antigravity');
  (window as any).closureDesktop = {
    agent: {
      abortAgentRun: vi.fn(),
      compactSession: vi.fn().mockResolvedValue(true),
    },
    settings: {
      listTaskPresets: vi.fn().mockResolvedValue([
        { name: '均衡写作', updatedAt: 1 },
        { name: '深度润色', updatedAt: 2 },
      ]),
      applyTaskPreset: vi.fn().mockResolvedValue({ ok: true }),
    },
    workbench: {
      readNativeWorkbenchTarget: vi.fn().mockResolvedValue(undefined),
      listNativeWorkbenchMessages: vi.fn().mockResolvedValue({ messages: [] }),
    },
  };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Antigravity Composer Capsule & BorderBeamOverlay', () => {
  it('activates working glow strictly when running & not readonly/question/switching', () => {
    seedComposerStore({ activeSessionRunning: true });
    const { container, rerender } = render(<AgentInput />);
    const capsule = container.querySelector('.closure-composer-capsule');
    expect(capsule?.getAttribute('data-working-glow')).toBe('true');
    const beam = container.querySelector('.closure-composer-beam');
    expect(beam?.getAttribute('data-beam-active')).toBe('true');
    expect(beam?.getAttribute('data-beam-style')).toBe('antigravity');
    expect(container.querySelector('.closure-composer-beam-canvas')).not.toBeNull();

    // Pending human question turns glow OFF immediately.
    act(() => {
      useAppStore.setState({
        pendingQuestionsBySession: {
          'session-1': [{ questionId: 'ask-1', question: 'Confirm?', options: ['A'] }],
        },
      } as any);
    });
    rerender(<AgentInput />);
    expect(
      container.querySelector('.closure-composer-capsule')?.getAttribute('data-working-glow'),
    ).toBe('false');

    // Session switching turns glow OFF.
    act(() => {
      useAppStore.setState({ pendingQuestionsBySession: {}, sessionSwitching: true } as any);
    });
    rerender(<AgentInput />);
    expect(
      container.querySelector('.closure-composer-capsule')?.getAttribute('data-working-glow'),
    ).toBe('false');

    // Readonly child view never renders working glow.
    act(() => {
      useAppStore.setState({ sessionSwitching: false, agentViewReadonly: true } as any);
    });
    rerender(<AgentInput />);
    expect(container.querySelector('.closure-composer-beam')).toBeNull();
  });

  it('persists beam palette changes to STORAGE_KEYS.composerBeamStyle and disables canvas when off', () => {
    seedComposerStore({ activeSessionRunning: true });
    const { container } = render(<AgentInput />);
    act(() => setComposerBeamStyle('aurora'));
    expect(localStorage.getItem(STORAGE_KEYS.composerBeamStyle)).toBe('aurora');
    expect(getComposerBeamStyle()).toBe('aurora');
    expect(container.querySelector('.closure-composer-beam')?.getAttribute('data-beam-style')).toBe(
      'aurora',
    );

    act(() => setComposerBeamStyle('off'));
    expect(localStorage.getItem(STORAGE_KEYS.composerBeamStyle)).toBe('off');
    expect(container.querySelector('.closure-composer-beam')).toBeNull();
  });

  it('hides duplicate .agent-current-model-chip in AgentMessages during ordinary generation', () => {
    seedComposerStore({ activeSessionRunning: true });
    const { container } = render(
      <AgentMessages
        messages={[{ id: 'u1', role: 'user', content: 'Hello', createdAt: 1 }]}
        loading
        error={null}
      />,
    );
    expect(container.querySelector('.agent-current-model-chip')).toBeNull();
  });
});

describe('ComposerModelMenu dual-section dropdown', () => {
  it('preserves fallbacks when switching dialogue model and supports inline Gemini thinking levels', async () => {
    const user = userEvent.setup();
    const setModelConfig = vi.fn();
    const loadModelConfig = vi.fn();
    const openSettings = vi.fn();
    const newSession = vi.fn();
    const config = makeModelConfig({
      taskModels: {
        dialogue: {
          keyId: 'key-gemini',
          modelId: 'gemini-2.5-pro',
          contextWindowTokens: 1_000_000,
          fallbacks: [{ keyId: 'key-claude', modelId: 'claude-sonnet-4-5' }],
        },
      },
    });

    render(
      <ComposerModelMenu
        modelConfig={config}
        agentMessages={[]}
        disabled={false}
        onSetModelConfig={setModelConfig}
        onLoadModelConfig={loadModelConfig}
        onOpenSettingsPresets={openSettings}
        onNewConversation={newSession}
        t={(k) => k}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'agent.composerModelMenuAria' }));
    // Inline thinking effort bar renders for Gemini (thinking unlocked) and preserves contextWindowTokens on same model.
    const highBtn = await screen.findByRole('button', { name: 'settings.thinkingHigh' });
    await user.click(highBtn);
    expect(setModelConfig).toHaveBeenCalledTimes(1);
    expect(setModelConfig.mock.calls[0][0].taskModels.dialogue).toMatchObject({
      keyId: 'key-gemini',
      modelId: 'gemini-2.5-pro',
      thinking: 'high',
      contextWindowTokens: 1_000_000,
      fallbacks: [{ keyId: 'key-claude', modelId: 'claude-sonnet-4-5' }],
    });

    // Switching primary model to Claude preserves existing fallbacks, and drops old model's contextWindowTokens.
    await user.click(screen.getByRole('menuitem', { name: /Claude Sonnet/ }));
    expect(setModelConfig).toHaveBeenCalledTimes(2);
    const switchedDialogue = setModelConfig.mock.calls[1][0].taskModels.dialogue;
    expect(switchedDialogue).toMatchObject({
      keyId: 'key-claude',
      modelId: 'claude-sonnet-4-5',
      fallbacks: [{ keyId: 'key-claude', modelId: 'claude-sonnet-4-5' }],
    });
    expect(switchedDialogue.contextWindowTokens).toBeUndefined();
  });

  it('warns when switching into ChatGPT Plan with existing assistant history', async () => {
    const user = userEvent.setup();
    const setModelConfig = vi.fn();
    render(
      <ComposerModelMenu
        modelConfig={makeModelConfig()}
        agentMessages={[{ id: 'a1', role: 'assistant', content: 'Previous turn', createdAt: 1 }]}
        disabled={false}
        onSetModelConfig={setModelConfig}
        onLoadModelConfig={vi.fn()}
        onOpenSettingsPresets={vi.fn()}
        onNewConversation={vi.fn()}
        t={(k) => k}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'agent.composerModelMenuAria' }));
    await user.click(await screen.findByRole('menuitem', { name: /GPT-5 Plan/ }));
    // Re-open or check notice in DOM/toast.
    await user.click(screen.getByRole('button', { name: 'agent.composerModelMenuAria' }));
    expect(await screen.findByText('agent.composerModelSwitchNeedsNewSession')).toBeInTheDocument();
  });

  it('applies 10-slot preset via applyTaskPreset + loadModelConfig ONLY (never setModelConfig)', async () => {
    const user = userEvent.setup();
    const setModelConfig = vi.fn();
    const loadModelConfig = vi.fn().mockResolvedValue(undefined);
    const openSettings = vi.fn();

    render(
      <ComposerModelMenu
        modelConfig={makeModelConfig({ activePreset: '均衡写作' })}
        agentMessages={[]}
        disabled={false}
        onSetModelConfig={setModelConfig}
        onLoadModelConfig={loadModelConfig}
        onOpenSettingsPresets={openSettings}
        onNewConversation={vi.fn()}
        t={(k) => k}
      />,
    );

    const trigger = screen.getByRole('button', { name: 'agent.composerModelMenuAria' });
    expect(trigger.getAttribute('data-active-preset')).toBe('均衡写作');
    await user.click(trigger);

    const presetItem = await screen.findByRole('menuitem', { name: '深度润色' });
    await user.click(presetItem);

    await waitFor(() => {
      expect((window as any).closureDesktop.settings.applyTaskPreset).toHaveBeenCalledWith({
        name: '深度润色',
      });
      expect(loadModelConfig).toHaveBeenCalledTimes(1);
    });
    expect(setModelConfig).not.toHaveBeenCalled();

    // Manage presets opens Settings -> agent section.
    await user.click(trigger);
    await user.click(await screen.findByRole('button', { name: 'agent.composerManagePresets' }));
    expect(openSettings).toHaveBeenCalledTimes(1);
  });
});

describe('ComposerContextRing & ComposerSpeedMeter', () => {
  it('renders SVG ring with popover inspector & compact actions, hiding when window is null', async () => {
    const user = userEvent.setup();
    const onOpenInspector = vi.fn();
    const onCompact = vi.fn().mockResolvedValue(undefined);

    const { rerender, container } = render(
      <ComposerContextRing
        usage={{ usedTokens: 103800, windowTokens: 200000, redlinePercent: 90, updatedAt: 1 }}
        projectPath="I:/echo/project"
        sessionId="session-1"
        running={false}
        readonly={false}
        onOpenInspector={onOpenInspector}
        onCompact={onCompact}
        t={(k) => k}
      />,
    );

    const ringBtn = container.querySelector('.agent-context-usage.composer-context-ring');
    expect(ringBtn).not.toBeNull();
    expect(ringBtn!.textContent).toContain('51.9%');
    await user.click(ringBtn!);

    await user.click(
      await screen.findByRole('button', { name: 'agent.composerOpenContextInspector' }),
    );
    expect(onOpenInspector).toHaveBeenCalledTimes(1);

    await user.click(ringBtn!);
    await user.click(await screen.findByRole('button', { name: 'agent.composerCompactNow' }));
    await waitFor(() => expect(onCompact).toHaveBeenCalledTimes(1));

    rerender(
      <ComposerContextRing
        usage={{ usedTokens: 1000, windowTokens: null, redlinePercent: 90, updatedAt: 2 }}
        projectPath="I:/echo/project"
        sessionId="session-1"
        running={false}
        readonly={false}
        onOpenInspector={onOpenInspector}
        onCompact={onCompact}
        t={(k) => k}
      />,
    );
    expect(container.querySelector('.composer-context-ring')).toBeNull();
  });

  it('excludes TTFT (<500ms), shows live ~tok/s after 500ms, and switches to calibrated tok/s on turn completion', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-26T00:00:00.000Z'));

    seedComposerStore({ activeSessionRunning: true });
    const { container } = render(
      <ComposerSpeedMeter sessionId="session-1" agentMessages={[]} t={(k) => k} />,
    );
    expect(container.querySelector('.composer-speed-meter')).toBeNull();

    // First delta at t=0: elapsed < 500ms -> still hidden (excludes TTFT).
    act(() => {
      bufferStreamDelta(useAppStore, 'session-1', 'm1', 'text', 'Hello world ');
    });
    expect(container.querySelector('.composer-speed-meter')).toBeNull();

    // Second delta at t=1000ms: streamingMs >= 500ms -> estimated ~tok/s shown.
    act(() => {
      vi.advanceTimersByTime(1000);
      bufferStreamDelta(
        useAppStore,
        'session-1',
        'm1',
        'text',
        'streaming prose content for testing speed',
      );
    });
    const liveMeter = container.querySelector('.composer-speed-meter');
    expect(liveMeter).not.toBeNull();
    expect(liveMeter?.getAttribute('data-speed-mode')).toBe('estimated');
    expect(liveMeter?.textContent).toMatch(/~\d+(\.\d)? tok\/s/);

    // Turn finishes with backend usage + timing -> exact calibrated tok/s without `~`, retained when idle.
    act(() => {
      handleAgentStreamEvent(
        useAppStore as any,
        {
          type: 'assistant',
          sessionId: 'session-1',
          projectPath: 'I:/echo/project',
          data: {
            id: 'm1',
            content: 'Done prose',
            usage: { completionTokens: 287 },
            timing: { streamDurationMs: 10000, ttftMs: 420 },
          },
        } as any,
      );
      handleAgentStreamEvent(
        useAppStore as any,
        {
          type: 'done',
          sessionId: 'session-1',
          projectPath: 'I:/echo/project',
          data: {
            status: 'ok',
            usage: { completionTokens: 287 },
            timing: { streamDurationMs: 10000 },
          },
        } as any,
      );
    });
    const calibratedMeter = container.querySelector('.composer-speed-meter');
    expect(calibratedMeter).not.toBeNull();
    expect(calibratedMeter?.getAttribute('data-speed-mode')).toBe('calibrated');
    expect(calibratedMeter?.textContent).toContain('28.7 tok/s');
    expect(calibratedMeter?.textContent).not.toContain('~');

    // Direct recordCalibratedTurnSpeed also updates idle rate cleanly.
    act(() => {
      recordCalibratedTurnSpeed('session-1', { completionTokens: 150 }, { streamDurationMs: 3000 });
    });
    expect(container.querySelector('.composer-speed-meter')?.textContent).toContain('50.0 tok/s');
  });
});

describe('WorkbenchStateControl sandbox lock, quick actions, Draw baselineText, Settings & Credits', () => {
  it('disables execution mode in 00000 sandbox readonly projects', async () => {
    const user = userEvent.setup();
    const request = vi.fn();
    render(
      <WorkbenchStateControl
        locale="zh-CN"
        state="discussion"
        pending={false}
        sandboxReadonly
        onStateRequest={request}
      />,
    );
    await user.click(screen.getByRole('button', { name: '工作状态' }));
    const execItem = screen.getByRole('menuitemradio', { name: '执行' });
    expect(execItem).toHaveAttribute('aria-disabled', 'true');
    await user.click(execItem);
    expect(request).not.toHaveBeenCalled();
  });

  it('toggles Creative Council, passes open chapter baselineText to #6 DrawVariantsModal, and never mounts ProposalOverlayCard', async () => {
    const user = userEvent.setup();
    const setCreation = vi.fn();
    (window as any).closureDesktop.cocreation = {
      steerRunningAgent: vi.fn(),
      listProposals: vi.fn(),
    };
    seedComposerStore({
      setAgentCreationMode: setCreation,
      novelChapters: [
        {
          id: 'ch-1',
          title: '第一章',
          sections: [{ id: 'sec-1', contentFile: 'chapters/ch-1.md' }],
        },
      ],
      openFiles: [
        { path: 'I:/echo/project/chapters/ch-1.md', name: 'ch-1.md', content: '旧版章节基准文本' },
      ],
      activeFilePath: 'I:/echo/project/chapters/ch-1.md',
      agentMessages: [{ id: 'a1', role: 'assistant', content: 'ok', createdAt: 1 }],
    });

    render(
      <>
        <AgentCocreationOverlays projectPath="I:/echo/project" sessionId="session-1" />
        <AgentInput />
      </>,
    );

    // Dead ProposalOverlayCard is never mounted.
    expect(screen.queryByTestId('dead-proposal-overlay-mounted')).toBeNull();

    // Creative Council toggle button works.
    const councilBtn = document.querySelector('.composer-council-btn') as HTMLButtonElement;
    expect(councilBtn).not.toBeNull();
    await user.click(councilBtn);
    expect(setCreation).toHaveBeenCalledWith(true);

    // #6 Draw Variants quick button opens DrawVariantsModal with editor chapter baselineText and no sessionId.
    const drawBtn = document.querySelector('.composer-draw-btn') as HTMLButtonElement;
    await user.click(drawBtn);
    const modal = await screen.findByTestId('mock-draw-variants-modal');
    expect(modal.getAttribute('data-baseline')).toBe('旧版章节基准文本');
    expect(modal.getAttribute('data-chapter-id')).toBe('ch-1');
    expect(modal.getAttribute('data-rel-path')).toBe('chapters/ch-1.md');
    expect(modal.getAttribute('data-has-session')).toBe('no');
  });

  it('renders beam palette switcher in VisualEffectsSection and registers MIT credits', async () => {
    const user = userEvent.setup();
    render(<VisualEffectsSection t={(k) => k} />);
    expect(document.querySelectorAll('.appearance-beam-option').length).toBe(
      COMPOSER_BEAM_PALETTES.length,
    );

    const nebulaBtn = document.querySelector('[data-beam-option="nebula"]') as HTMLButtonElement;
    expect(nebulaBtn).not.toBeNull();
    await user.click(nebulaBtn);
    expect(getComposerBeamStyle()).toBe('nebula');
    expect(localStorage.getItem(STORAGE_KEYS.composerBeamStyle)).toBe('nebula');

    // Follow-theme swatch must inherit active palette / custom theme accent tokens (never reset via local data-theme).
    const themeSwatch = document.querySelector(
      '.appearance-beam-swatch[data-beam-preview="theme"]',
    );
    expect(themeSwatch).not.toBeNull();
    expect(themeSwatch?.hasAttribute('data-theme')).toBe(false);

    const borderBeamCredit = referenceCredits.find((c) => c.id === 'reference:border-beam-ios');
    const agyCredit = referenceCredits.find((c) => c.id === 'reference:agy-powertools');
    expect(borderBeamCredit).toMatchObject({
      license: 'MIT',
      sourceUrl: 'https://github.com/ismnoiet/border-beam-ios',
    });
    expect(agyCredit).toMatchObject({
      license: 'MIT',
      sourceUrl: 'https://github.com/WhiteBr1ck/agy-powertools',
    });
    expect(borderBeamCredit?.notices[0]?.text).toContain('MIT License');
    expect(agyCredit?.notices[0]?.text).toContain('Copyright (c) 2026 WhiteBr1ck');
  });

  it('keeps BorderBeamOverlay CSS self-contained (independent of lazy agent-panel.css) and locked against vertical inflation', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const uiSrc = resolve(testDir, '../src');
    const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '');

    const overlayTsx = readFileSync(
      resolve(uiSrc, 'features/agent-panel/composer/BorderBeamOverlay.tsx'),
      'utf8',
    );
    const beamCss = stripComments(
      readFileSync(resolve(uiSrc, 'features/agent-panel/composer/border-beam-overlay.css'), 'utf8'),
    );
    const agentPanelCss = stripComments(
      readFileSync(resolve(uiSrc, 'features/agent-panel/agent-panel.css'), 'utf8'),
    );
    const settingsCss = stripComments(
      readFileSync(resolve(uiSrc, 'shared/styles/layout/settings.css'), 'utf8'),
    );

    // 1. BorderBeamOverlay imports its own co-located CSS so Settings -> Appearance works before WorkspacePage mounts.
    expect(overlayTsx).toMatch(/import\s+['"]\.\/border-beam-overlay\.css['"]\s*;/);

    // 2. Single source of truth: parametric canvas overlay rules live in border-beam-overlay.css (zero SVG dash steps).
    expect(beamCss).toMatch(
      /\.closure-composer-beam\s*\{[^}]*position:\s*absolute[^}]*inset:\s*-1px/s,
    );
    expect(beamCss).toMatch(
      /\.closure-composer-beam-canvas\s*\{[^}]*position:\s*absolute[^}]*display:\s*block/s,
    );
    expect(beamCss).not.toMatch(/stroke-dasharray/);
    expect(beamCss).toMatch(/html\[data-motion="reduced"\]\s+\.closure-composer-beam/);
    expect(agentPanelCss).not.toMatch(/\.closure-composer-beam\s*\{/);

    // 3. Settings preview capsule & AgentInput both support working glow + custom themes cleanly.
    expect(settingsCss).toMatch(
      /\.appearance-beam-preview-capsule\s*\{[^}]*position:\s*relative[^}]*isolation:\s*isolate[^}]*flex-shrink:\s*0[^}]*min-height:\s*44px/s,
    );
    expect(settingsCss).toMatch(
      /html\[data-custom-theme="on"\]\s+\.appearance-beam-preview-capsule\s*\{[^}]*background:\s*var\(--surface-container-lowest\)/s,
    );
    expect(agentPanelCss).toMatch(
      /html\[data-custom-theme="on"\]\s+\.agent-input-area\.closure-glass\.closure-composer-capsule\.closure-composer-capsule\.is-working-glow\s*\{/,
    );
  });

  it('computes continuous bell-curve envelope, true arc-length geometry, and color parsing accurately', () => {
    // Exact 0 at both beam tips and smooth monotonic rise/fall to 1 at midpoint (no stepped seams).
    expect(evaluateBeamEnvelope(0, 1.55)).toBe(0);
    expect(evaluateBeamEnvelope(1, 1.55)).toBe(0);
    expect(evaluateBeamEnvelope(0.5, 1.55)).toBeCloseTo(1, 6);
    let prev = 0;
    for (let i = 1; i <= 25; i++) {
      const val = evaluateBeamEnvelope(i / 50, 1.55);
      expect(val).toBeGreaterThan(prev);
      expect(val - prev).toBeLessThan(0.12);
      prev = val;
    }

    // 10:1 preview pill (560x44, r=14) honors exact radius (14 -> 13.5 centerline) and positive arc lengths.
    const previewGeom = computeRoundedRectGeometry(560, 44, 14, 0.5);
    expect(previewGeom.cornerRadius).toBeCloseTo(13.5, 4);
    expect(previewGeom.perimeter).toBeGreaterThan(1100);
    expect(computeBeamArcLength(previewGeom.perimeter, true)).toBeLessThan(
      previewGeom.perimeter * 0.56,
    );

    // Parses hex, rgb(), rgba(), and CSS color(srgb ...) formats cleanly.
    expect(parseCssColorToRgb('#6366f1')).toEqual({ r: 99, g: 102, b: 241 });
    expect(parseCssColorToRgb('rgb(244, 63, 94)')).toEqual({ r: 244, g: 63, b: 94 });
    expect(parseCssColorToRgb('color(srgb 0.2 0.8 0.6)')).toEqual({ r: 51, g: 204, b: 153 });

    const mid = samplePaletteRgb(
      [
        { r: 0, g: 0, b: 0 },
        { r: 200, g: 100, b: 50 },
      ],
      0.5,
    );
    expect(mid).toEqual({ r: 100, g: 50, b: 25 });
  });

  it('runs zero RAF loops under reduced motion, off style, or inactive state after fade-out', () => {
    vi.useFakeTimers();
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 42);
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    // Stub Canvas 2D getContext so the RAF scheduler path executes in jsdom.
    const mockCtx = {
      canvas: { width: 0, height: 0 },
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arc: vi.fn(),
      closePath: vi.fn(),
      clip: vi.fn(),
      stroke: vi.fn(),
      fillRect: vi.fn(),
      drawImage: vi.fn(),
      createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      createConicGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      filter: 'none',
      globalCompositeOperation: 'source-over',
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
    } as unknown as CanvasRenderingContext2D;
    const getCtxSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx);

    try {
      // 1. Reduced motion (`html[data-motion="reduced"]`) renders static frame with zero RAF.
      document.documentElement.dataset.motion = 'reduced';
      const { unmount: unmountReduced } = render(
        <BorderBeamOverlay active style="antigravity" radius={22} />,
      );
      expect(rafSpy).not.toHaveBeenCalled();
      unmountReduced();
      delete document.documentElement.dataset.motion;

      // 2. Active normal motion schedules RAF, then cancels and unmounts canvas after fade-out when inactive.
      const { rerender, container } = render(
        <BorderBeamOverlay active style="antigravity" radius={22} />,
      );
      expect(rafSpy).toHaveBeenCalledTimes(1);
      expect(container.querySelector('.closure-composer-beam-canvas')).not.toBeNull();

      rerender(<BorderBeamOverlay active={false} style="antigravity" radius={22} />);
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(container.querySelector('.closure-composer-beam-canvas')).toBeNull();
      expect(cafSpy).toHaveBeenCalled();
    } finally {
      delete document.documentElement.dataset.motion;
      getCtxSpy.mockRestore();
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });

  it('prevents ResizeObserver feedback-loop height inflation if unstyled and tracks untransformed layout size when positioned', () => {
    const callbacks: ResizeObserverCallback[] = [];
    const OriginalRO = globalThis.ResizeObserver;
    class MockResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        callbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    try {
      // Case 1: unstyled host in normal flow (`position: static`) must NEVER feed growing heights back into layout state.
      const staticCompSpy = vi
        .spyOn(window, 'getComputedStyle')
        .mockReturnValue({ position: 'static' } as CSSStyleDeclaration);
      const { container: staticContainer, unmount: unmountStatic } = render(
        <BorderBeamOverlay active style="antigravity" radius={14} preview />,
      );
      const staticHost = staticContainer.querySelector('.closure-composer-beam') as HTMLDivElement;
      expect(staticHost).not.toBeNull();
      let growingHeight = 180;
      vi.spyOn(staticHost, 'getBoundingClientRect').mockImplementation(() => ({
        width: 320,
        height: growingHeight,
        top: 0,
        left: 0,
        right: 320,
        bottom: growingHeight,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }));
      act(() => {
        growingHeight = 360;
        callbacks[0]?.([], {} as ResizeObserver);
        growingHeight = 720;
        callbacks[0]?.([], {} as ResizeObserver);
      });
      expect(staticHost.getAttribute('data-beam-width')).toBe('120');
      expect(staticHost.getAttribute('data-beam-height')).toBe('40');
      unmountStatic();
      staticCompSpy.mockRestore();

      // Case 2: properly positioned overlay (`position: absolute`) tracks layout offsetWidth/offsetHeight cleanly.
      const absCompSpy = vi
        .spyOn(window, 'getComputedStyle')
        .mockReturnValue({ position: 'absolute' } as CSSStyleDeclaration);
      const { container: absContainer } = render(
        <BorderBeamOverlay active style="antigravity" radius={14} preview />,
      );
      const absHost = absContainer.querySelector('.closure-composer-beam') as HTMLDivElement;
      Object.defineProperty(absHost, 'offsetWidth', { configurable: true, value: 520 });
      Object.defineProperty(absHost, 'offsetHeight', { configurable: true, value: 44 });
      // Even if transformed getBoundingClientRect reports a scaled size during dialog enter animation,
      // layout offsetWidth/offsetHeight wins.
      vi.spyOn(absHost, 'getBoundingClientRect').mockReturnValue({
        width: 499,
        height: 42,
        top: 0,
        left: 0,
        right: 499,
        bottom: 42,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      act(() => {
        callbacks[callbacks.length - 1]?.([], {} as ResizeObserver);
      });
      expect(absHost.getAttribute('data-beam-width')).toBe('520');
      expect(absHost.getAttribute('data-beam-height')).toBe('44');
      absCompSpy.mockRestore();
    } finally {
      vi.stubGlobal('ResizeObserver', OriginalRO);
    }
  });
});
