import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import {
  AGY_ACP_QUOTA_SAVER_DEFAULT,
  AGY_RECOMMENDED_MIN_VERSION,
  isAgyVersionOutdated,
  type NextBeatCardDto,
  type TavernDetectedExtension,
  type TavernPresetAsset,
  type TavernProjectBinding,
  type TavernRegexSetAsset,
} from '@closure/shared-contracts';
import { MotionProvider } from '../src/shared/components/motion';
import { TiptapEditor } from '../src/features/editor/TiptapEditor';
import { AgyBridgeSection } from '../src/features/model-settings/AgyBridgeSection';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import { useCocreationModalStore } from '../src/features/cocreation/cocreationModalStore';
import { TavernExtensionInspectionBanner } from '../src/features/tavern-compat/TavernExtensionInspectionBanner';
import { TavernInlineCustomPromptCard } from '../src/features/tavern-compat/TavernInlineCustomPromptCard';
import { TavernWorkbenchDialog } from '../src/features/tavern-compat/TavernWorkbenchDialog';
import { createDefaultTavernBinding } from '../src/features/tavern-compat/tavernCompatConstants';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { __resetAgyBridgeStoreForTest } from '../src/shared/store/agyBridgeStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import {
  __resetTavernCompatStoreForTest,
  useTavernCompatStore,
} from '../src/shared/store/tavernCompatStore';
import { useToastStore } from '../src/shared/store/toastStore';

const PROJECT_PATH = 'C:/books/wave2b-4b';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const tEn = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);

function wrapUi(ui: React.ReactElement) {
  return render(
    <FluentProvider theme={webLightTheme}>
      <MotionProvider>{ui}</MotionProvider>
    </FluentProvider>,
  );
}

function makeGroupedPreset(): TavernPresetAsset {
  const prompts: TavernPresetAsset['prompts'] = [
    {
      identifier: 'sep_core',
      name: '=== 基础模块 ===',
      role: 'system',
      content: '',
      injection_position: 0,
    },
    {
      identifier: 'core_1',
      name: 'Core Narrative',
      role: 'system',
      content: 'Set {{setvar::tone::noir}} and {{getvar::pov}}.',
      injection_position: 0,
    },
    {
      identifier: 'core_2',
      name: 'Third Party',
      role: 'system',
      content: 'Read {{xbgetvar::ext_mood}}.',
      injection_position: 0,
    },
    {
      identifier: 'sep_core_end',
      name: '=== 结束 ===',
      role: 'system',
      content: '',
      injection_position: 0,
    },
    {
      identifier: 'sep_style',
      name: '🔱 文风规范（三选一）',
      role: 'system',
      content: '',
      injection_position: 0,
    },
    {
      identifier: 'style_a',
      name: 'Option A',
      role: 'system',
      content: 'Style A',
      injection_position: 0,
    },
    {
      identifier: 'style_b',
      name: 'Option B',
      role: 'system',
      content: 'Style B',
      injection_position: 0,
    },
    {
      identifier: 'style_c',
      name: 'Option C',
      role: 'system',
      content: 'Style C',
      injection_position: 0,
    },
    {
      identifier: 'sep_style_end',
      name: '=== 文风规范 结束 ===',
      role: 'system',
      content: '',
      injection_position: 0,
    },
  ];
  for (let i = 0; i < 14; i += 1) {
    prompts.push({
      identifier: `tail_${i}`,
      name: `Tail Rule ${i + 1}`,
      role: 'system',
      content: `Rule ${i + 1}`,
      injection_position: 0,
    });
  }
  return {
    id: 'preset-grouped',
    name: 'Structured Preset',
    prompts,
    prompt_order: [
      {
        character_id: 100001,
        order: prompts.map((p) => ({
          identifier: p.identifier,
          enabled: p.identifier !== 'style_b' && p.identifier !== 'style_c',
        })),
      },
    ],
    sampling: { temperature: 0.8 },
    embeddedRegexScripts: [],
    embeddedScripts: [],
    sha256: SHA_A,
    importedAt: '2026-12-12T00:00:00Z',
    originalFilename: 'structured.json',
  };
}

function makePrefixedRegexSet(): TavernRegexSetAsset {
  return {
    id: 'regex-prefixed',
    name: 'Prefixed Regex',
    sourceKind: 'standalone',
    scripts: [
      {
        id: 'rx_a1',
        scriptName: '美学｜去重',
        findRegex: '/foo/g',
        replaceString: 'bar',
        trimStrings: [],
        placement: [2],
        disabled: false,
        markdownOnly: false,
        promptOnly: false,
        runOnEdit: false,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null,
      },
      {
        id: 'rx_a2',
        scriptName: '美学｜光影',
        findRegex: '/baz/g',
        replaceString: 'qux',
        trimStrings: [],
        placement: [2],
        disabled: false,
        markdownOnly: false,
        promptOnly: false,
        runOnEdit: false,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null,
      },
      {
        id: 'rx_b1',
        scriptName: '逻辑｜视角',
        findRegex: '/abc/g',
        replaceString: 'xyz',
        trimStrings: [],
        placement: [2],
        disabled: false,
        markdownOnly: false,
        promptOnly: false,
        runOnEdit: false,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null,
      },
      {
        id: 'rx_b2',
        scriptName: '逻辑｜时间',
        findRegex: '/123/g',
        replaceString: '456',
        trimStrings: [],
        placement: [2],
        disabled: false,
        markdownOnly: false,
        promptOnly: false,
        runOnEdit: false,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null,
      },
    ],
    sha256: SHA_B,
    importedAt: '2026-12-12T00:00:00Z',
  };
}

describe('Wave 2B + 4B UI Upgrades & 10-Locale Behavior', () => {
  beforeEach(() => {
    document.documentElement.dataset.motion = 'reduced';
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }
    if (typeof Range !== 'undefined') {
      Range.prototype.getClientRects = () =>
        [
          { top: 10, left: 10, right: 110, bottom: 28, width: 100, height: 18, x: 10, y: 10 },
        ] as unknown as DOMRectList;
      Range.prototype.getBoundingClientRect = () =>
        ({
          top: 10,
          left: 10,
          right: 110,
          bottom: 28,
          width: 100,
          height: 18,
          x: 10,
          y: 10,
          toJSON: () => ({}),
        }) as DOMRect;
    }

    __resetTavernCompatStoreForTest();
    __resetAgyBridgeStoreForTest();
    useToastStore.setState({ toasts: [] });
    useModalStackStore.setState({ entries: [] });
    useCocreationModalStore.getState().closeDrawModal();
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      projectOpenEpoch: 1,
      agyAcpQuotaSaver: AGY_ACP_QUOTA_SAVER_DEFAULT,
      appendOutputEntry: vi.fn(),
      currentProject: { projectId: 'p1', name: 'Test Book', path: PROJECT_PATH } as never,
      creativeFields: { asset_cards: [{ id: 'char_lin', name: '林栖', category: 'character' }] },
      modelConfig: {
        keys: [{ id: 'k_agy', name: 'AGY', protocol: 'antigravity-cli', models: [] }],
      } as never,
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    __resetTavernCompatStoreForTest();
    delete document.documentElement.dataset.motion;
  });

  it('Task 1: renders blank lightweight custom prompt with disclaimer note, AGY sanitize switch (default true), and 00000 read-only lock', async () => {
    const saveMock = vi.fn(async (req: { binding: TavernProjectBinding }) => ({
      ok: true as const,
      binding: req.binding,
    }));
    vi.stubGlobal('closureDesktop', {
      settings: {
        tavernSaveProjectBinding: saveMock,
        tavernMutateAsset: vi.fn(async () => ({ ok: true })),
      },
    });

    useTavernCompatStore.setState({
      moduleUnlocked: true,
      boundProjectPath: PROJECT_PATH,
      projectBinding: createDefaultTavernBinding(),
    });

    const { rerender } = wrapUi(
      <TavernInlineCustomPromptCard projectPath={PROJECT_PATH} isSandboxShowcase={false} />,
    );

    const agySwitch = screen.getByTestId('tavern-agy-soft-sanitize-switch') as HTMLInputElement;
    expect(agySwitch).toBeChecked();

    fireEvent.click(agySwitch);
    await waitFor(() =>
      expect(saveMock).toHaveBeenCalledWith(
        expect.objectContaining({
          binding: expect.objectContaining({
            tracks: expect.objectContaining({
              allAges: expect.objectContaining({ agySanitizeJailbreakMarkers: false }),
            }),
          }),
        }),
      ),
    );

    const card = screen.getByTestId('tavern-inline-custom-prompt-card');
    fireEvent.click(within(card).getByRole('button'));

    const textarea = screen.getByTestId(
      'tavern-inline-custom-prompt-textarea',
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe('');
    expect(screen.getByTestId('tavern-inline-prompt-disclaimer-notice')).toBeInTheDocument();
    expect(screen.getByText(tZh('tavernCompat.inlinePrompt.helperNote'))).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('tavern-inline-custom-prompt-role'), {
      target: { value: 'user' },
    });
    fireEvent.change(textarea, { target: { value: 'Keep pacing tight.' } });
    fireEvent.click(screen.getByTestId('tavern-inline-custom-prompt-switch'));
    await waitFor(() =>
      expect(saveMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          binding: expect.objectContaining({
            tracks: expect.objectContaining({
              allAges: expect.objectContaining({
                inlineCustomPrompt: { enabled: true, content: 'Keep pacing tight.', role: 'user' },
              }),
            }),
          }),
        }),
      ),
    );

    fireEvent.click(screen.getByTestId('tavern-inline-custom-prompt-clear-btn'));
    await waitFor(() =>
      expect(saveMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          binding: expect.objectContaining({
            tracks: expect.objectContaining({
              allAges: expect.objectContaining({
                inlineCustomPrompt: { enabled: false, content: '', role: 'user' },
              }),
            }),
          }),
        }),
      ),
    );

    rerender(
      <FluentProvider theme={webLightTheme}>
        <MotionProvider>
          <TavernInlineCustomPromptCard projectPath={PROJECT_PATH} isSandboxShowcase={true} />
        </MotionProvider>
      </FluentProvider>,
    );
    expect(screen.getByTestId('tavern-agy-soft-sanitize-switch')).toBeDisabled();
    expect(screen.getByTestId('tavern-inline-custom-prompt-textarea')).toBeDisabled();
  });

  it('Task 1: renders detectedExtensions inspection banner cleanly in en-US and handles SECURITY_BLOCKED import', async () => {
    const detected: TavernDetectedExtension[] = [
      {
        kind: 'remote_script_injector',
        name: 'BadScript',
        location: 'ext',
        handling: 'security_blocked',
        blockedTargets: ['https://evil.example/a.js'],
        summary: '中文硬拦截文案',
      },
      {
        kind: 'xiaobai_ext',
        name: 'LittleWhiteBox',
        location: 'prompt_order',
        handling: 'skipped_advisory',
        itemCount: 3,
        sizeBytes: 1024 * 1024,
        blockedTargets: [],
        summary: '中文跳过文案',
      },
      {
        kind: 'spreset',
        name: 'SPreset',
        location: 'extensions.SPreset',
        handling: 'declarative_mapped',
        itemCount: 2,
        blockedTargets: [],
        summary: '中文映射文案',
      },
    ];
    useAppStore.setState({ resolvedLocale: 'en-US' });
    const first = wrapUi(<TavernExtensionInspectionBanner extensions={detected} />);
    const banner = screen.getByTestId('tavern-extension-inspection-banner');
    expect(banner.textContent).toContain('Blocked');
    expect(banner.textContent).toContain('LittleWhiteBox');
    expect(banner.textContent).toContain('Safely Mapped');
    expect(banner.textContent).not.toContain('中文硬拦截文案');
    expect(banner.textContent).not.toContain('中文跳过文案');
    first.unmount();

    useAppStore.setState({ resolvedLocale: 'zh-CN' });
    vi.stubGlobal('closureDesktop', {
      settings: {
        tavernQuery: vi.fn(async (req: { kind: string }) =>
          req.kind === 'overview'
            ? {
                kind: 'overview',
                moduleUnlocked: true,
                presets: [],
                scripts: [],
                regexSets: [],
                binding: createDefaultTavernBinding(),
              }
            : { kind: 'diagnostics', entries: [] },
        ),
        tavernMutateAsset: vi.fn(async () => ({
          ok: false,
          code: 'SECURITY_BLOCKED',
          error: 'Remote script blocked',
          detectedExtensions: [detected[0]],
        })),
        onTavernEvent: () => () => {},
      },
    });
    wrapUi(
      <TavernWorkbenchDialog
        open
        onClose={() => {}}
        projectPath={PROJECT_PATH}
        isSandboxShowcase={false}
      />,
    );
    await screen.findByTestId('tavern-preset-order-tab');
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: { files: [{ name: 'evil.json', text: async () => '{}' } as unknown as File] },
    });
    expect(await screen.findByTestId('tavern-extension-inspection-banner')).toBeInTheDocument();
    expect(useToastStore.getState().toasts.some((item) => item.message.includes('安全防护'))).toBe(
      true,
    );
  });

  it('Task 2: groups prompts by separators, enforces exclusive choice override without mutating preset, groups regex & scans macro vars', async () => {
    const preset = makeGroupedPreset();
    const regexSet = makePrefixedRegexSet();
    let liveBinding: TavernProjectBinding = {
      ...createDefaultTavernBinding(),
      activePresetId: preset.id,
      enabledRegexIds: [regexSet.id],
    };
    const mutateMock = vi.fn(async () => ({ ok: true }));
    const saveBindingMock = vi.fn(async (req: { binding: TavernProjectBinding }) => {
      liveBinding = req.binding;
      return { ok: true as const, binding: req.binding };
    });

    vi.stubGlobal('closureDesktop', {
      settings: {
        tavernQuery: vi.fn(async (req: { kind: string }) => {
          if (req.kind === 'overview') {
            return {
              kind: 'overview',
              moduleUnlocked: true,
              presets: [
                {
                  id: preset.id,
                  name: preset.name,
                  sha256: preset.sha256,
                  importedAt: preset.importedAt,
                  itemCount: preset.prompts.length,
                },
              ],
              scripts: [],
              regexSets: [
                {
                  id: regexSet.id,
                  name: regexSet.name,
                  sha256: regexSet.sha256,
                  importedAt: regexSet.importedAt,
                  itemCount: regexSet.scripts.length,
                  sourceKind: 'standalone',
                },
              ],
              binding: liveBinding,
            };
          }
          if (req.kind === 'preset_detail') return { kind: 'preset_detail', preset };
          if (req.kind === 'project_binding')
            return { kind: 'project_binding', binding: liveBinding };
          if (req.kind === 'regex_detail') return { kind: 'regex_detail', regexSet };
          return { kind: 'diagnostics', entries: [] };
        }),
        tavernMutateAsset: mutateMock,
        tavernSaveProjectBinding: saveBindingMock,
        onTavernEvent: () => () => {},
      },
    });

    wrapUi(
      <TavernWorkbenchDialog
        open
        onClose={() => {}}
        projectPath={PROJECT_PATH}
        isSandboxShowcase={false}
      />,
    );

    const groupedList = await screen.findByTestId('tavern-preset-grouped-list');
    expect(groupedList.textContent).toContain('文风规范（三选一）');
    expect(groupedList.textContent).toContain('互斥单选');
    expect(groupedList.textContent).toContain('已开 1/3');

    // Toggle flat drag view and back cleanly
    fireEvent.click(screen.getByTestId('tavern-preset-view-flat'));
    expect(screen.queryByTestId('tavern-preset-grouped-list')).toBeNull();
    expect(screen.getByTestId('tavern-preset-row-style_b')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tavern-preset-view-grouped'));
    const regroupedList = await screen.findByTestId('tavern-preset-grouped-list');

    const styleGroupToggle = within(regroupedList)
      .getAllByRole('button')
      .find((b) => b.textContent?.includes('文风规范'));
    expect(styleGroupToggle).toBeTruthy();
    fireEvent.click(styleGroupToggle!);

    const optBRow = await screen.findByTestId('tavern-preset-row-style_b');
    fireEvent.click(within(optBRow).getByRole('switch'));

    await waitFor(() =>
      expect(saveBindingMock).toHaveBeenCalledWith(
        expect.objectContaining({
          binding: expect.objectContaining({
            tracks: expect.objectContaining({
              allAges: expect.objectContaining({
                promptEnabledOverrides: expect.objectContaining({
                  style_a: false,
                  style_b: true,
                  style_c: false,
                }),
              }),
            }),
          }),
        }),
      ),
    );
    expect(mutateMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'update_preset' }),
    );

    fireEvent.click(screen.getByTestId('tavern-preset-reset-overrides-btn'));
    await waitFor(() =>
      expect(saveBindingMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          binding: expect.objectContaining({
            tracks: expect.objectContaining({
              allAges: expect.not.objectContaining({ promptEnabledOverrides: expect.anything() }),
            }),
          }),
        }),
      ),
    );

    // Macro variables scan & override
    const macroExpander = screen.getByTestId('tavern-macro-vars-section');
    fireEvent.click(within(macroExpander).getByRole('button'));
    expect(screen.getByTestId('tavern-macro-row-tone')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-macro-row-ext_mood').textContent).toContain('第三方扩展变量');
    fireEvent.change(screen.getByTestId('tavern-macro-input-tone'), { target: { value: 'warm' } });
    fireEvent.click(screen.getByTestId('tavern-macro-save-tone'));
    await waitFor(() =>
      expect(saveBindingMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          binding: expect.objectContaining({
            tracks: expect.objectContaining({
              allAges: expect.objectContaining({ macroVarOverrides: { tone: 'warm' } }),
            }),
          }),
        }),
      ),
    );

    // Switch to Scripts & Regex tab -> prefix group batch override without mutating global regex file
    fireEvent.click(screen.getByTestId('tavern-tab-scripts'));
    const regexGroupSwitch = await screen.findByTestId('tavern-regex-group-switch-prefix:美学');
    fireEvent.click(regexGroupSwitch);
    await waitFor(() =>
      expect(saveBindingMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          binding: expect.objectContaining({
            tracks: expect.objectContaining({
              allAges: expect.objectContaining({
                regexDisabledOverrides: expect.objectContaining({ rx_a1: true, rx_a2: true }),
              }),
            }),
          }),
        }),
      ),
    );
    expect(mutateMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'update_regex' }),
    );
  });

  it('Task 3: keeps agyQuotaSaver default false, includes updated 10-locale descriptions, and shows upgrade advisory < 1.5.30 only', async () => {
    expect(AGY_ACP_QUOTA_SAVER_DEFAULT).toBe(false);
    expect(useAppStore.getState().agyAcpQuotaSaver).toBe(false);
    expect(isAgyVersionOutdated('1.5.14')).toBe(true);
    expect(isAgyVersionOutdated(AGY_RECOMMENDED_MIN_VERSION)).toBe(false);

    const discoverMock = vi.fn(async () => ({
      protocol: 'antigravity-cli' as const,
      status: 'ready' as const,
      executable: 'C:/agy/agy.exe',
      version: '1.5.14',
      checkedAt: 10,
      models: [],
    }));
    vi.stubGlobal('closureDesktop', {
      models: {
        agyBridgeStatus: vi.fn(async () => ({
          state: 'ok',
          conflicts: [],
          consent: 'allowed',
          homeRoot: 'h',
          consentFilePath: 'c',
        })),
        discoverCliProvider: discoverMock,
        getCliBridgeConsent: vi.fn(async () => ({
          protocol: 'antigravity-cli',
          state: 'ok',
          conflicts: [],
        })),
      },
    });

    const first = render(<AgyBridgeSection t={tZh} cliVersion="1.5.14" />);
    const advisory = await screen.findByTestId('agy-cli-upgrade-advisory');
    expect(advisory.textContent).toContain('1.5.14');
    expect(advisory.textContent).toContain('1.5.30');
    expect(advisory.textContent).toContain('agy update');
    expect(screen.getByText(tZh('agyBridge.quotaSaverDesc'))).toBeInTheDocument();
    expect(tEn('agyBridge.quotaSaverDesc')).toContain('off by default');
    first.unmount();

    const second = render(<AgyBridgeSection t={tZh} cliVersion="1.5.30" />);
    await waitFor(() =>
      expect(
        screen.getByRole('switch', { name: tZh('agyBridge.quotaSaverTitle') }),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByTestId('agy-cli-upgrade-advisory')).toBeNull();
    expect(screen.queryByTestId('agy-quota-version-warning')).toBeNull();
    second.unmount();

    const detailOutdated = wrapUi(
      <ModelSettingsPage
        t={tZh}
        modelConfig={
          {
            keys: [{ id: 'k_agy', name: 'AGY Main', protocol: 'antigravity-cli', models: [] }],
          } as never
        }
        setModelConfig={async () => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^AGY Main/ }));
    await screen.findByText(tZh('settings.cliDetectedVersion', { version: '1.5.14' }));
    const detailAdvisory = await screen.findByTestId('agy-cli-upgrade-advisory');
    expect(detailAdvisory.textContent).toContain('1.5.14');
    expect(detailAdvisory.textContent).toContain('1.5.30');
    detailOutdated.unmount();

    discoverMock.mockResolvedValue({
      protocol: 'antigravity-cli',
      status: 'ready',
      executable: 'C:/agy/agy.exe',
      version: '1.5.30',
      checkedAt: 20,
      models: [],
    });
    wrapUi(
      <ModelSettingsPage
        t={tZh}
        modelConfig={
          {
            keys: [{ id: 'k_agy', name: 'AGY Main', protocol: 'antigravity-cli', models: [] }],
          } as never
        }
        setModelConfig={async () => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^AGY Main/ }));
    await screen.findByText(tZh('settings.cliDetectedVersion', { version: '1.5.30' }));
    expect(screen.queryByTestId('agy-cli-upgrade-advisory')).toBeNull();
  });

  it('Task 4: invokes runDrawVariants(next_beat_cards), renders beat cards with flags, and continues or opens scenario_pivot', async () => {
    const cards: NextBeatCardDto[] = [
      {
        title: '雨夜来客',
        beatSummary: '林栖在门廊发现染血信封。',
        involvedCharacterIds: ['char_lin'],
        hookPromiseId: 'hook_letter',
        emotionShift: '猜疑骤升',
        respectsAdvanceCap: false,
        unknownCharactersFlagged: ['黑衣信使'],
      },
    ];
    const runDrawMock = vi.fn(async () => ({
      drawSessionId: 'ds-1',
      projectPath: PROJECT_PATH,
      effectiveRatingTrack: 'all_ages',
      variants: [],
      pairwiseDivergence: [],
      nextBeatCards: cards,
      createdAt: Date.now(),
      committed: false,
    }));
    const genTextMock = vi.fn(async () => ({ text: '雨滴砸在信封蜡印上。' }));

    vi.stubGlobal('closureDesktop', {
      agent: { runDrawVariants: runDrawMock },
      models: { generateText: genTextMock },
    });

    let editorText = '窗外雨声渐紧。';
    wrapUi(
      <TiptapEditor
        content={editorText}
        format="markdown"
        editable={true}
        bubbleMenu={true}
        onChange={(next) => {
          editorText = next;
        }}
      />,
    );

    const nextBeatsBtn = await screen.findByTestId('tiptap-ai-next-beats-btn');
    await act(async () => {
      fireEvent.click(nextBeatsBtn);
    });

    await waitFor(() =>
      expect(runDrawMock).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT_PATH,
          mode: 'next_beat_cards',
          includeSceneAnchors: true,
          variantCount: 4,
        }),
      ),
    );

    expect(await screen.findByTestId('next-beat-card-0')).toHaveTextContent('林栖');
    const hookBadge = screen.getByTestId('next-beat-hook-0');
    expect(hookBadge).toHaveTextContent(tZh('editor.nextBeatsHookLinked'));
    expect(hookBadge).toHaveTextContent('伏笔呼应');
    expect(hookBadge).not.toHaveTextContent('hook_letter');
    expect(screen.getByTestId('next-beat-unknown-chars-0')).toHaveTextContent('黑衣信使');
    expect(screen.getByTestId('next-beat-pacing-warn-0')).toBeInTheDocument();

    // Verify 三景比选 transitions into DrawVariantsModal scenario_pivot mode
    fireEvent.click(screen.getByTestId('next-beat-pivot-0'));
    expect(useCocreationModalStore.getState().open).toBe(true);
    expect(useCocreationModalStore.getState().mode).toBe('scenario_pivot');
    expect(useCocreationModalStore.getState().initialPrompt).toContain('雨夜来客');

    // Re-open next beats and choose 按此续写 -> generates inline diff preview
    await act(async () => {
      fireEvent.click(screen.getByTestId('tiptap-ai-next-beats-btn'));
    });
    const contBtn = await screen.findByTestId('next-beat-continue-0');
    await act(async () => {
      fireEvent.click(contBtn);
    });

    await waitFor(() => expect(genTextMock).toHaveBeenCalledTimes(1));
    const genArg = genTextMock.mock.calls[0]?.[0] as {
      request: { messages: Array<{ content: string }> };
    };
    expect(genArg.request.messages[1]?.content).toContain('雨夜来客');
    expect(await screen.findByTestId('inline-ai-preview-diff')).toHaveTextContent(
      '雨滴砸在信封蜡印上。',
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('inline-ai-accept-btn'));
    });
    expect(editorText).toContain('雨滴砸在信封蜡印上。');
  });
});
