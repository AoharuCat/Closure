import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ModelConfig,
  TavernPresetAsset,
  TavernProjectBinding,
  TavernSamplingOverridePolicy,
} from '@closure/shared-contracts';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { MotionProvider } from '../src/shared/components/motion';
import { useAppStore } from '../src/shared/store/appStore';
import {
  __resetTavernCompatStoreForTest,
  useTavernCompatStore,
} from '../src/shared/store/tavernCompatStore';
import { createDefaultTavernBinding } from '../src/features/tavern-compat/tavernCompatConstants';
import {
  cleanSeparatorTitle,
  isPromptSeparatorEntry,
} from '../src/features/tavern-compat/tavernPresetGrouping';
import {
  resolveActiveWritingChannelKind,
  TavernSamplingPolicyHeader,
} from '../src/features/tavern-compat/TavernSamplingPolicyHeader';
import { TavernSamplingParamsSection } from '../src/features/tavern-compat/TavernSamplingParamsSection';
import { TavernPresetOrderTab } from '../src/features/tavern-compat/TavernPresetOrderTab';

const PROJECT_PATH = 'C:/books/option-a-sampling-policy';
const SHA = 'b'.repeat(64);
const LONE_SURROGATE_RE =
  /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?:[^\uDC00-\uDFFF]|$)/;

const wrapUi = (ui: React.ReactElement) =>
  render(
    <FluentProvider theme={webLightTheme}>
      <MotionProvider>{ui}</MotionProvider>
    </FluentProvider>,
  );

const makeModelConfig = (protocol: string): ModelConfig =>
  ({
    keys: [
      {
        id: 'k-main',
        name: 'Primary',
        protocol,
        models: [{ id: 'm-1', enabled: true, capability: 'text' }],
      },
    ],
    taskModels: {
      'writer-draft': { keyId: 'k-main', modelId: 'm-1' },
    },
  }) as unknown as ModelConfig;

describe('Option A UI: /u surrogate emoji fix, samplingOverridePolicy & channel notice', () => {
  beforeEach(() => {
    document.documentElement.dataset.motion = 'reduced';
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    __resetTavernCompatStoreForTest();
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      projectOpenEpoch: 1,
      currentProject: { projectId: 'opt-a', name: 'OptA', path: PROJECT_PATH } as never,
      modelConfig: makeModelConfig('openai-compatible'),
    });
  });

  afterEach(() => {
    cleanup();
    __resetTavernCompatStoreForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.motion;
  });

  it('preserves astral emojis in cleanSeparatorTitle with zero lone UTF-16 surrogates', () => {
    const bookTitle = cleanSeparatorTitle('=== 📖自定义宏教程（魔改可看） ===');
    const clipTitle = cleanSeparatorTitle('=== 📋其它格式 ===');
    const strippedAnchor = cleanSeparatorTitle('=== 🔱 文风模块 🔱 ===');

    expect(bookTitle).toBe('📖自定义宏教程（魔改可看）');
    expect(clipTitle).toBe('📋其它格式');
    expect(strippedAnchor).toBe('文风模块');
    expect(LONE_SURROGATE_RE.test(bookTitle)).toBe(false);
    expect(LONE_SURROGATE_RE.test(clipTitle)).toBe(false);
    expect(bookTitle.isWellFormed()).toBe(true);
    expect(clipTitle.isWellFormed()).toBe(true);
    expect(
      isPromptSeparatorEntry({
        identifier: 'sep-book',
        name: '=== 📖自定义宏教程（魔改可看） ===',
        role: 'system',
        content: '',
      }),
    ).toBe(true);
  });

  it('renders 3 policy controls (default closure_wins), fires onSamplingPolicyChange, and adapts channel notice per active protocol', () => {
    const onPolicyChange = vi.fn();

    // 1. Local ACP/CLI (antigravity-cli)
    useAppStore.setState({ modelConfig: makeModelConfig('antigravity-cli') });
    expect(resolveActiveWritingChannelKind(useAppStore.getState().modelConfig)).toBe('cli_acp');
    const view = wrapUi(
      <TavernSamplingParamsSection
        sampling={{ temperature: 0.9 }}
        onSave={vi.fn()}
        onSamplingPolicyChange={onPolicyChange}
      />,
    );

    // Expand SettingsExpander so content renders
    fireEvent.click(
      screen.getByTestId('tavern-sampling-expander').querySelector('[aria-expanded]')!,
    );
    expect(screen.getByTestId('tavern-sampling-policy-closure_wins')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByTestId('tavern-sampling-policy-desc').textContent).toContain('Closure');
    const cliNotice = screen.getByTestId('tavern-sampling-channel-notice');
    expect(cliNotice).toHaveAttribute('data-channel-kind', 'cli_acp');
    expect(cliNotice.className).toContain('closure-inline-notice--info');
    expect(cliNotice.textContent).toContain('ACP/CLI');

    fireEvent.click(screen.getByTestId('tavern-sampling-policy-sampling_only'));
    fireEvent.click(screen.getByTestId('tavern-sampling-policy-preset_wins'));
    expect(onPolicyChange).toHaveBeenNthCalledWith(1, 'sampling_only');
    expect(onPolicyChange).toHaveBeenNthCalledWith(2, 'preset_wins');
    view.unmount();

    // 2. ChatGPT Plan OAuth (openai-chatgpt)
    useAppStore.setState({ modelConfig: makeModelConfig('openai-chatgpt') });
    expect(resolveActiveWritingChannelKind(useAppStore.getState().modelConfig)).toBe(
      'chatgpt_plan',
    );
    const cgView = wrapUi(
      <TavernSamplingPolicyHeader policy="preset_wins" onPolicyChange={vi.fn()} />,
    );
    const cgNotice = screen.getByTestId('tavern-sampling-channel-notice');
    expect(cgNotice).toHaveAttribute('data-channel-kind', 'chatgpt_plan');
    expect(cgNotice.className).toContain('closure-inline-notice--info');
    expect(cgNotice.textContent).toContain('ChatGPT Plan OAuth');
    cgView.unmount();

    // 3. HTTP API (openai-compatible) changes copy across all 3 policies
    useAppStore.setState({ modelConfig: makeModelConfig('openai-compatible') });
    expect(resolveActiveWritingChannelKind(useAppStore.getState().modelConfig)).toBe('http_api');
    const notices = new Set<string>();
    for (const p of ['closure_wins', 'sampling_only', 'preset_wins'] as const) {
      const httpView = wrapUi(<TavernSamplingPolicyHeader policy={p} onPolicyChange={vi.fn()} />);
      const httpNotice = screen.getByTestId('tavern-sampling-channel-notice');
      expect(httpNotice).toHaveAttribute('data-channel-kind', 'http_api');
      expect(httpNotice.className).toContain('closure-inline-notice--neutral');
      notices.add(httpNotice.textContent ?? '');
      httpView.unmount();
    }
    expect(notices.size).toBe(3);
  });

  it('persists samplingOverridePolicy through TavernPresetOrderTab and enforces sandbox read-only lock', async () => {
    const preset: TavernPresetAsset = {
      id: 'p-opt-a',
      name: 'Option A Preset',
      prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'Keep crisp.' }],
      prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
      sampling: { temperature: 0.85 },
      embeddedRegexScripts: [],
      embeddedScripts: [],
      sha256: SHA,
      importedAt: '2026-12-13T00:00:00Z',
      originalFilename: 'opt-a.json',
    };
    const saveMock = vi.fn(async (req: { binding: TavernProjectBinding }) => ({
      ok: true as const,
      binding: req.binding,
    }));
    vi.stubGlobal('closureDesktop', {
      settings: {
        tavernQuery: vi.fn(async () => ({ kind: 'preset_detail' as const, preset })),
        tavernSaveProjectBinding: saveMock,
      },
    });
    useTavernCompatStore.setState({
      boundProjectPath: PROJECT_PATH,
      projectBinding: createDefaultTavernBinding(),
      presets: [
        {
          id: preset.id,
          name: preset.name,
          promptCount: 1,
          embeddedRegexCount: 0,
          embeddedScriptCount: 0,
          sha256: SHA,
          importedAt: preset.importedAt,
          originalFilename: preset.originalFilename,
        },
      ],
    });

    const view = wrapUi(
      <TavernPresetOrderTab
        projectPath={PROJECT_PATH}
        isSandboxShowcase={false}
        activePresetId={preset.id}
        onActivePresetChange={vi.fn()}
      />,
    );
    const expander = await screen.findByTestId('tavern-sampling-expander');
    fireEvent.click(expander.querySelector('[aria-expanded]')!);
    fireEvent.click(screen.getByTestId('tavern-sampling-policy-preset_wins'));
    await waitFor(() =>
      expect(saveMock).toHaveBeenCalledWith(
        expect.objectContaining({
          binding: expect.objectContaining({
            tracks: expect.objectContaining({
              allAges: expect.objectContaining({
                samplingOverridePolicy: 'preset_wins' as TavernSamplingOverridePolicy,
              }),
            }),
          }),
        }),
      ),
    );
    view.unmount();

    // Sandbox read-only lock disables policy buttons and prevents saving
    saveMock.mockClear();
    wrapUi(
      <TavernPresetOrderTab
        projectPath={PROJECT_PATH}
        isSandboxShowcase={true}
        activePresetId={preset.id}
        onActivePresetChange={vi.fn()}
      />,
    );
    const sandboxExpander = await screen.findByTestId('tavern-sampling-expander');
    fireEvent.click(sandboxExpander.querySelector('[aria-expanded]')!);
    expect(screen.getByTestId('tavern-sampling-policy-preset_wins')).toBeDisabled();
    fireEvent.click(screen.getByTestId('tavern-sampling-policy-preset_wins'));
    expect(saveMock).not.toHaveBeenCalled();
  });
});
