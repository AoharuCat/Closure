import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import {
  DEFAULT_ENHANCED_GENERATION_CONFIG,
  DEFAULT_WRITING_RULES_CONFIG,
  MANAGED_OPENROUTER_DECISION_KEY_ID,
  OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
  type ModelConfig,
  type OpenRouterDesktopApi,
  type OpenRouterSnapshot,
  type UsageOverview,
  type UsageWindowTotals,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { translate } from '../src/shared/i18n/useI18n';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';
import {
  SettingsLeaveGuardContext,
  type SettingsLeaveGuard,
} from '../src/shared/components/settings/settingsLeaveGuard';
import { RolesEnhancedGenerationGroup } from '../src/features/model-settings/RolesEnhancedGenerationGroup';
import { RolesDecisionRoutingGroup } from '../src/features/model-settings/RolesDecisionRoutingGroup';
import { OpenRouterOAuthSection } from '../src/features/model-settings/OpenRouterOAuthSection';
import { useModelLibrary } from '../src/features/model-settings/useModelLibrary';
import {
  evaluateEnhancedReadiness,
  subscribeSettingsModelTabJump,
} from '../src/features/model-settings/rolesModel';
import { SettingsDialog } from '../src/shared/components/SettingsDialog';
import { CommandPalette } from '../src/features/command-palette/CommandPalette';
import { NewProjectDialog } from '../src/shared/components/NewProjectDialog';
import { IntimacyAndWelfareSection } from '../src/features/writing-rules/IntimacyAndWelfareSection';
import {
  UsageSettingsPage,
  aggregateEnhancedVsRegularUsage,
} from '../src/features/usage/UsageSettingsPage';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const tEn = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);

function collectLeafKeys(node: unknown, prefix = ''): string[] {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return prefix ? [prefix] : [];
  }
  const keys: string[] = [];
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    keys.push(...collectLeafKeys(v, next));
  }
  return keys.sort();
}

function makeModelConfig(overrides?: Partial<ModelConfig>): ModelConfig {
  return {
    keys: [
      {
        id: 'key_std',
        name: 'Standard OpenAI',
        protocol: 'openai-compatible',
        apiKey: 'sk-std',
        baseUrl: 'https://api.example.com/v1',
        models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: true }],
      },
      {
        id: 'key_uncensored',
        name: 'Venice Uncensored',
        protocol: 'openai-compatible',
        apiKey: 'sk-unc',
        baseUrl: 'https://unc.example.com/v1',
        providerTag: 'unmoderated',
        models: [{ id: 'hermes-3', alias: 'Hermes 3', capability: 'text', enabled: true }],
      },
      {
        id: 'key_decision',
        name: 'Decision Engine',
        protocol: 'openai-compatible',
        apiKey: 'sk-dec',
        baseUrl: 'https://decision.example.com/v1',
        decision: {
          backend: 'openrouter-decisions',
          endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
        },
        models: [{ id: 'judge-v1', alias: 'Judge V1', capability: 'decision', enabled: true }],
      },
    ],
    ...overrides,
  };
}

function emptyWindowTotals(): UsageWindowTotals {
  return {
    calls: 0,
    failedCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
  };
}

function resetDesktopBridge(overrides?: Record<string, unknown>) {
  (window as unknown as { closureDesktop?: Record<string, unknown> }).closureDesktop = {
    ...overrides,
    fs: {
      readFile: vi.fn().mockResolvedValue(null),
      writeFile: vi.fn().mockResolvedValue(true),
      ...(overrides?.readFile ? { readFile: overrides.readFile } : {}),
      ...(overrides?.writeFile ? { writeFile: overrides.writeFile } : {}),
      ...((overrides?.fs as Record<string, unknown> | undefined) ?? {}),
    },
    models: {
      usageOverview: vi.fn().mockResolvedValue(null),
      ...(overrides?.usageOverview ? { usageOverview: overrides.usageOverview } : {}),
      ...((overrides?.models as Record<string, unknown> | undefined) ?? {}),
    },
  };
}

describe('Wave 12 Enhanced Generation UI Group 2 (Settings, OpenRouter 3-bind, Search, R18, Usage)', () => {
  beforeEach(() => {
    resetDesktopBridge();
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      locale: 'zh-CN',
      currentProject: null,
      modelConfig: { keys: [] },
      settingsDialogOpen: false,
      settingsSectionTarget: null,
      paletteOpen: false,
      paletteMode: 'commands',
    });
    useConfirmStore.getState().resolveConfirm(false);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  describe('i18n symmetry and semantic accuracy', () => {
    it('maintains 1:1 zh-CN / en-US leaf key parity across modelRoles and usagePanel keys', () => {
      const i18nRoot = resolve(TEST_DIR, '../src/shared/i18n');
      const zhRoles = loadYamlDocument(
        readFileSync(resolve(i18nRoot, 'zh-CN/models.yaml'), 'utf8'),
      );
      const enRoles = loadYamlDocument(
        readFileSync(resolve(i18nRoot, 'en-US/models.yaml'), 'utf8'),
      );
      expect(collectLeafKeys(zhRoles)).toEqual(collectLeafKeys(enRoles));

      const zhSettings = loadYamlDocument(
        readFileSync(resolve(i18nRoot, 'zh-CN/settings.yaml'), 'utf8'),
      ) as Record<string, unknown>;
      const enSettings = loadYamlDocument(
        readFileSync(resolve(i18nRoot, 'en-US/settings.yaml'), 'utf8'),
      ) as Record<string, unknown>;
      expect(collectLeafKeys(zhSettings.usagePanel)).toEqual(
        collectLeafKeys(enSettings.usagePanel),
      );

      // Group description no longer claims "all off by default" when preflight switches default on.
      expect(tZh('modelRoles.enhancedDescription')).not.toContain('默认全部关闭');
      expect(tEn('modelRoles.enhancedDescription')).not.toContain('All off by default');
      // tvdModeTagged accurately describes fallback-to-first candidate selection.
      expect(tZh('modelRoles.tvdModeTagged')).toContain('第 1 项');
      expect(tEn('modelRoles.tvdModeTagged')).toContain('1st entry');
    });
  });

  describe('P1-1 + P2-3 + P0-5: RolesEnhancedGenerationGroup readiness, budget cap, leave guard & TVD collapse', () => {
    it('shows readiness alert banner with missing items & quick-jump buttons only when models are missing, and stays silent when ready', () => {
      const save = vi.fn(async () => true);
      const jumped: Array<'api' | 'local'> = [];
      const unsubscribe = subscribeSettingsModelTabJump((tab) => jumped.push(tab));

      try {
        const notArmedConfig = makeModelConfig({ keys: [] });
        const { rerender } = render(
          <RolesEnhancedGenerationGroup t={tZh} modelConfig={notArmedConfig} save={save} />,
        );

        const card = screen.getByTestId('enhanced-readiness-card');
        expect(card.getAttribute('data-readiness-state')).toBe('not-armed');
        expect(within(card).getByTestId('enhanced-readiness-missing')).toBeTruthy();

        fireEvent.click(screen.getByTestId('enhanced-jump-api-btn'));
        fireEvent.click(screen.getByTestId('enhanced-jump-local-btn'));
        expect(jumped).toEqual(['api', 'local']);

        const standbyConfig = makeModelConfig({
          enhancedGeneration: {
            ...DEFAULT_ENHANCED_GENERATION_CONFIG,
            executionMode: 'tagged-direct',
            directModel: { keyId: 'key_uncensored', modelId: 'hermes-3' },
            manualEnabled: false,
          },
        });
        rerender(<RolesEnhancedGenerationGroup t={tZh} modelConfig={standbyConfig} save={save} />);
        expect(screen.queryByTestId('enhanced-readiness-card')).toBeNull();

        const forcedConfig = makeModelConfig({
          enhancedGeneration: {
            ...DEFAULT_ENHANCED_GENERATION_CONFIG,
            executionMode: 'tagged-direct',
            directModel: { keyId: 'key_uncensored', modelId: 'hermes-3' },
            manualEnabled: true,
          },
        });
        rerender(<RolesEnhancedGenerationGroup t={tZh} modelConfig={forcedConfig} save={save} />);
        expect(screen.queryByTestId('enhanced-readiness-card')).toBeNull();
      } finally {
        unsubscribe();
      }
    });

    it('collapses TVD model selection inside an expander in tagged-direct mode', () => {
      const save = vi.fn(async () => true);
      const directConfig = makeModelConfig({
        enhancedGeneration: {
          ...DEFAULT_ENHANCED_GENERATION_CONFIG,
          executionMode: 'tagged-direct',
          directModel: { keyId: 'key_uncensored', modelId: 'hermes-3' },
        },
      });
      render(<RolesEnhancedGenerationGroup t={tZh} modelConfig={directConfig} save={save} />);

      const expander = screen.getByTestId('tvd-direct-mode-expander');
      expect(expander.getAttribute('data-expanded')).toBe('false');
      expect(screen.queryByLabelText(tZh('modelRoles.tvdModelTitle'))).toBeNull();

      const toggleBtn = within(expander).getByRole('button');
      fireEvent.click(toggleBtn);
      expect(expander.getAttribute('data-expanded')).toBe('true');
      expect(screen.getByLabelText(tZh('modelRoles.tvdModelTitle'))).toBeTruthy();
    });

    it('independently configures all_ages and r18 tracks with D1 defaults (all_ages postTagging=false / r18=true) and shared model slots', async () => {
      let currentConfig = makeModelConfig();
      const saves: ModelConfig[] = [];
      const save = vi.fn(async (next: ModelConfig) => {
        currentConfig = next;
        saves.push(structuredClone(next));
        return true;
      });

      const { rerender } = render(
        <RolesEnhancedGenerationGroup t={tZh} modelConfig={currentConfig} save={save} />,
      );

      // Shared model slots subtitle is always visible below track panel.
      expect(screen.getByTestId('enhanced-shared-models-subtitle').textContent).toContain(
        '全年龄与 R18 共用',
      );
      expect(screen.getByLabelText(tZh('modelRoles.directModelTitle'))).toBeTruthy();

      // All-ages tab defaults: postGenerationTagging=false, safetyRefusalFallback=true, manualEnabled=false, no r18TagDirectTrigger.
      const allAgesTab = screen.getByTestId('enhanced-track-tab-all-ages');
      const r18Tab = screen.getByTestId('enhanced-track-tab-r18');
      expect(allAgesTab).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByTestId('enhanced-track-panel')).toHaveAttribute(
        'data-enhanced-track',
        'all_ages',
      );
      expect(
        screen.queryByRole('switch', { name: tZh('modelRoles.r18TagDirectTriggerTitle') }),
      ).toBeNull();
      expect(
        screen.getByRole('switch', { name: tZh('modelRoles.postGenerationTaggingTitle') }),
      ).not.toBeChecked();
      expect(
        screen.getByRole('switch', { name: tZh('modelRoles.safetyRefusalFallbackTitle') }),
      ).toBeChecked();
      expect(
        screen.getByRole('switch', { name: tZh('modelRoles.enhancedManualTitle') }),
      ).not.toBeChecked();

      // Switch to R18 tab: r18TagDirectTrigger=true, postGenerationTagging=true, safetyRefusalFallback=true.
      fireEvent.click(r18Tab);
      expect(r18Tab).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByTestId('enhanced-track-panel')).toHaveAttribute(
        'data-enhanced-track',
        'r18',
      );
      expect(
        screen.getByRole('switch', { name: tZh('modelRoles.r18TagDirectTriggerTitle') }),
      ).toBeChecked();
      expect(
        screen.getByRole('switch', { name: tZh('modelRoles.postGenerationTaggingTitle') }),
      ).toBeChecked();
      expect(
        screen.getByRole('switch', { name: tZh('modelRoles.safetyRefusalFallbackTitle') }),
      ).toBeChecked();

      // Switch R18 executionMode from default tavern-compat to tagged-direct -> leaves all_ages executionMode='tagged-direct' and postGenerationTagging=false intact!
      expect(screen.getByRole('radio', { name: /酒馆预设与插件兼容/ })).toBeChecked();
      fireEvent.click(screen.getByRole('radio', { name: /无审查\/低审查模型直出/ }));
      await waitFor(() => expect(saves).toHaveLength(1));
      expect(saves[0]!.enhancedGeneration?.tracks?.r18?.executionMode).toBe('tagged-direct');
      expect(saves[0]!.enhancedGeneration?.tracks?.r18?.postGenerationTagging).toBe(true);
      expect(saves[0]!.enhancedGeneration?.tracks?.allAges?.executionMode).toBe('tagged-direct');
      expect(saves[0]!.enhancedGeneration?.tracks?.allAges?.postGenerationTagging).toBe(false);
      expect(saves[0]!.enhancedGeneration?.directModel).toEqual({
        keyId: 'key_uncensored',
        modelId: 'hermes-3',
      });

      rerender(<RolesEnhancedGenerationGroup t={tZh} modelConfig={currentConfig} save={save} />);

      // Switch back to all_ages tab -> still tagged-direct + postGenerationTagging=false; toggling postGenerationTagging persists independently.
      fireEvent.click(allAgesTab);
      expect(screen.getByRole('radio', { name: /无审查\/低审查模型直出/ })).toBeChecked();
      const allAgesPostTagSwitch = screen.getByRole('switch', {
        name: tZh('modelRoles.postGenerationTaggingTitle'),
      });
      expect(allAgesPostTagSwitch).not.toBeChecked();
      fireEvent.click(allAgesPostTagSwitch);
      await waitFor(() => expect(saves).toHaveLength(2));
      expect(saves[1]!.enhancedGeneration?.tracks?.allAges?.postGenerationTagging).toBe(true);
      expect(saves[1]!.enhancedGeneration?.tracks?.allAges?.executionMode).toBe('tagged-direct');
      expect(saves[1]!.enhancedGeneration?.tracks?.r18?.executionMode).toBe('tagged-direct');
    });

    it('reads, validates, persists, and clears per-run multiUnitLimits in .closure/run-budget-plans.json', async () => {
      const files = new Map<string, string>();
      const projectPath = 'C:\\NovelWork\\DemoBook';
      const planPath = `${projectPath}\\.closure\\run-budget-plans.json`;
      files.set(
        planPath,
        JSON.stringify({
          schema: 1,
          defaultPlanId: 'ordinary-default-v1',
          plans: {
            'ordinary-default-v1': {
              ceilingTokens: 8_000_000,
              multiUnitLimits: {
                tokens: 250_000,
                moneyMicros: { USD: 1_500_000, EUR: 500_000 },
              },
            },
            'custom-plan': { ceilingTokens: 1_000_000 },
          },
        }),
      );
      const readFileMock = vi.fn(async (p: string) => files.get(p) ?? null);
      const writeFileMock = vi.fn(async (p: string, content: string) => {
        files.set(p, content);
        return true;
      });
      resetDesktopBridge({ readFile: readFileMock, writeFile: writeFileMock });
      useAppStore.setState({
        currentProject: { name: 'DemoBook', path: projectPath, type: 'novel' },
      });

      const save = vi.fn(async () => true);
      render(<RolesEnhancedGenerationGroup t={tZh} modelConfig={makeModelConfig()} save={save} />);

      const tokensInput = (await screen.findByTestId(
        'enhanced-budget-tokens-input',
      )) as HTMLInputElement;
      const usdInput = screen.getByTestId('enhanced-budget-usd-input') as HTMLInputElement;
      expect(tokensInput.value).toBe('250000');
      expect(usdInput.value).toBe('1.5');

      // Update tokens and USD decimal -> saves exact integer + moneyMicros.USD while preserving EUR & other plans.
      fireEvent.change(tokensInput, { target: { value: '500000' } });
      fireEvent.change(usdInput, { target: { value: '2.25' } });
      fireEvent.click(screen.getByTestId('enhanced-budget-save-btn'));

      await waitFor(() => expect(writeFileMock).toHaveBeenCalledTimes(1));
      const writtenDoc = JSON.parse(files.get(planPath)!) as Record<string, unknown>;
      expect(writtenDoc).toMatchObject({
        schema: 1,
        defaultPlanId: 'ordinary-default-v1',
        plans: {
          'ordinary-default-v1': {
            ceilingTokens: 8_000_000,
            multiUnitLimits: {
              tokens: 500_000,
              moneyMicros: { USD: 2_250_000, EUR: 500_000 },
            },
          },
          'custom-plan': { ceilingTokens: 1_000_000 },
        },
      });

      // Toggle off -> saves and completely omits multiUnitLimits (never writes {}).
      fireEvent.click(screen.getByTestId('enhanced-budget-enable-switch'));
      fireEvent.click(screen.getByTestId('enhanced-budget-save-btn'));
      await waitFor(() => expect(writeFileMock).toHaveBeenCalledTimes(2));
      const clearedDoc = JSON.parse(files.get(planPath)!) as {
        plans: Record<string, Record<string, unknown>>;
      };
      expect('multiUnitLimits' in clearedDoc.plans['ordinary-default-v1']!).toBe(false);
    });

    it('blocks per-run budget cap writes and notifies sandbox readonly when currentProject is the showcase sandbox', async () => {
      const projectPath = 'C:\\ShowcaseSandbox\\RiceShower';
      const planPath = `${projectPath}\\.closure\\run-budget-plans.json`;
      const readFileMock = vi.fn(async (p: string) =>
        p === planPath
          ? JSON.stringify({
              schema: 1,
              defaultPlanId: 'ordinary-default-v1',
              plans: {
                'ordinary-default-v1': {
                  ceilingTokens: 8_000_000,
                  multiUnitLimits: {
                    tokens: 250_000,
                    moneyMicros: { USD: 1_500_000 },
                  },
                },
              },
            })
          : null,
      );
      const writeFileMock = vi.fn(async () => true);
      resetDesktopBridge({ readFile: readFileMock, writeFile: writeFileMock });

      const showToastSpy = vi.spyOn(useToastStore.getState(), 'showToast');
      useAppStore.setState({
        currentProject: {
          projectId: '00000',
          name: '魔法少女米浴',
          path: projectPath,
          type: 'novel',
          isSandboxShowcase: true,
        },
      });

      const save = vi.fn(async () => true);
      render(<RolesEnhancedGenerationGroup t={tZh} modelConfig={makeModelConfig()} save={save} />);

      const tokensInput = (await screen.findByTestId(
        'enhanced-budget-tokens-input',
      )) as HTMLInputElement;
      const usdInput = screen.getByTestId('enhanced-budget-usd-input') as HTMLInputElement;
      const enableSwitch = screen.getByTestId('enhanced-budget-enable-switch') as HTMLInputElement;
      const saveBtn = screen.getByTestId('enhanced-budget-save-btn') as HTMLButtonElement;

      // Values remain readable while write controls are disabled and readonly notice is shown.
      expect(tokensInput.value).toBe('250000');
      expect(usdInput.value).toBe('1.5');
      expect(screen.getByTestId('enhanced-budget-sandbox-readonly')).toBeTruthy();
      expect(enableSwitch.disabled).toBe(true);
      expect(tokensInput.disabled).toBe(true);
      expect(usdInput.disabled).toBe(true);
      expect(saveBtn.disabled).toBe(true);

      // Clicking the sandbox-guarded switch wrapper triggers notifySandboxReadonly and never writes to disk.
      fireEvent.click(screen.getByTestId('enhanced-budget-switch-guard'));
      expect(showToastSpy).toHaveBeenCalledWith(expect.stringContaining('只读示范沙盒'), 'info');
      expect(writeFileMock).not.toHaveBeenCalled();
    });

    it('registers useSettingsLeaveGuard when enhanced draft is unpersisted and confirms before leaving', async () => {
      let registeredGuard: SettingsLeaveGuard | null = null;
      const save = vi.fn(async () => true);

      render(
        <SettingsLeaveGuardContext.Provider
          value={(g) => {
            registeredGuard = g;
          }}
        >
          <RolesEnhancedGenerationGroup t={tZh} modelConfig={makeModelConfig()} save={save} />
        </SettingsLeaveGuardContext.Provider>,
      );

      // Clean state -> null guard (zero leave prompt).
      expect(registeredGuard).toBeNull();

      // Toggle manualEnabled in TVD mode without evaluator -> unpersisted draft -> guard becomes active!
      const manualSwitch = screen.getByRole('switch', {
        name: tZh('modelRoles.enhancedManualTitle'),
      });
      fireEvent.click(manualSwitch);
      expect(registeredGuard).not.toBeNull();

      // Cancel leave -> guard resolves false and draft remains.
      const cancelPromise = Promise.resolve(registeredGuard!());
      await waitFor(() => expect(useConfirmStore.getState().pending).not.toBeNull());
      act(() => {
        useConfirmStore.getState().resolveConfirm(false);
      });
      expect(await cancelPromise).toBe(false);
      expect(manualSwitch).toBeChecked();

      // Confirm discard -> guard resolves true and draft resets.
      const confirmPromise = Promise.resolve(registeredGuard!());
      await waitFor(() => expect(useConfirmStore.getState().pending).not.toBeNull());
      act(() => {
        useConfirmStore.getState().resolveConfirm(true);
      });
      expect(await confirmPromise).toBe(true);
      await waitFor(() => expect(manualSwitch).not.toBeChecked());
    });

    it('streamlines RolesDecisionRoutingGroup Tier 1 without redundant stage descriptions', () => {
      const save = vi.fn(async () => true);
      const { container } = render(
        <RolesDecisionRoutingGroup t={tZh} modelConfig={makeModelConfig()} save={save} />,
      );
      const hardTier = container.querySelector('.decision-routing-tier--hard') as HTMLElement;
      expect(hardTier).toBeTruthy();
      expect(within(hardTier).getByText(tZh('modelRoles.decisionHardSummaryNote'))).toBeTruthy();
      expect(hardTier.querySelectorAll('.decision-tier-item__desc')).toHaveLength(0);
    });
  });

  describe('P1-4: OpenRouter 3-way bind, useModelLibrary precise errors, Settings search & CommandPalette', () => {
    it('passes bindClassifierModelId and bindEvaluatorModelId when 3-way bind checkbox is checked and omits when unchecked', async () => {
      const snapshot: OpenRouterSnapshot = {
        status: 'connected',
        hasStoredKey: true,
        connectedKeyId: MANAGED_OPENROUTER_DECISION_KEY_ID,
        endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
        models: [
          {
            id: 'venice/uncensored:free',
            name: 'Venice Uncensored Free',
            isFree: true,
            uncensored: true,
            supportsImages: false,
          },
        ],
      };
      const syncConnection = vi.fn(async () => ({
        ok: true as const,
        keyId: MANAGED_OPENROUTER_DECISION_KEY_ID,
        enabledModelIds: ['venice/uncensored:free'],
        snapshot,
      }));
      const api: OpenRouterDesktopApi = {
        getSnapshot: vi.fn(async () => snapshot),
        signIn: vi.fn(),
        cancelSignIn: vi.fn(),
        listDecisionModels: vi.fn(),
        syncConnection,
        signOut: vi.fn(),
      };

      render(
        <OpenRouterOAuthSection
          t={tZh}
          modelConfig={makeModelConfig()}
          onReloadConfig={vi.fn(async () => undefined)}
          api={api}
        />,
      );

      expect(screen.getByTestId('openrouter-channel-distinction')).toBeTruthy();
      const bindCheckbox = await screen.findByTestId('openrouter-bind-judges-checkbox');
      expect(bindCheckbox).toBeChecked();

      const syncBtn = screen.getByRole('button', { name: tZh('openrouter.syncAndBindDefault') });
      fireEvent.click(syncBtn);
      await waitFor(() => expect(syncConnection).toHaveBeenCalledTimes(1));
      expect(syncConnection).toHaveBeenLastCalledWith(
        expect.objectContaining({
          bindDefaultDecisionModelId: 'venice/uncensored:free',
          bindClassifierModelId: 'venice/uncensored:free',
          bindEvaluatorModelId: 'venice/uncensored:free',
        }),
      );

      // Uncheck 3-way bind -> only bindDefaultDecisionModelId is sent.
      fireEvent.click(bindCheckbox);
      expect(bindCheckbox).not.toBeChecked();
      fireEvent.click(syncBtn);
      await waitFor(() => expect(syncConnection).toHaveBeenCalledTimes(2));
      const secondCall = (
        syncConnection.mock.calls as unknown as Array<[Record<string, unknown>]>
      )[1]![0];
      expect(secondCall.bindDefaultDecisionModelId).toBe('venice/uncensored:free');
      expect(secondCall.bindClassifierModelId).toBeUndefined();
      expect(secondCall.bindEvaluatorModelId).toBeUndefined();
    });

    it('reports exact occupying enhanced roles in useModelLibrary when deleting a referenced provider', async () => {
      const config = makeModelConfig({
        enhancedGeneration: {
          ...DEFAULT_ENHANCED_GENERATION_CONFIG,
          executionMode: 'tvd',
          manualEnabled: true,
          evaluator: { keyId: 'key_decision', modelId: 'judge-v1' },
          classifier: { keyId: 'key_decision', modelId: 'judge-v1' },
        },
      });
      const setModelConfig = vi.fn(async () => undefined);
      const { result } = renderHook(() =>
        useModelLibrary({ modelConfig: config, setModelConfig, t: tZh }),
      );

      act(() => {
        result.current.requestDelete('key_decision');
      });
      await act(async () => {
        await result.current.confirmDelete();
      });

      expect(setModelConfig).not.toHaveBeenCalled();
      expect(result.current.saveError).toContain('内容分级分类器');
      expect(result.current.saveError).toContain('目标完成度裁判');
    });

    it('finds Model Roles and Models pages when searching enhanced-generation keywords in SettingsDialog', () => {
      render(<SettingsDialog onClose={vi.fn()} />);
      const search = screen.getByPlaceholderText(tZh('settings.searchPages'));

      for (const keyword of ['增强生成', 'TVD', '内容分级', '无审查', '决策模型', '裁判']) {
        fireEvent.change(search, { target: { value: keyword } });
        const nav = screen.getByRole('navigation');
        const labels = Array.from(nav.querySelectorAll('.settings-dialog-nav-item')).map(
          (el) => el.textContent,
        );
        expect(labels, `keyword "${keyword}" should match agent`).toContain(tZh('settings.agent'));
      }
    });

    it('surfaces enhanced generation quick-jump command in CommandPalette and opens agent settings', () => {
      useAppStore.setState({ paletteOpen: true, paletteMode: 'commands' });
      render(<CommandPalette />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: '增强生成' } });
      const option = screen.getByRole('option', {
        name: tZh('modelRoles.cmdOpenEnhancedSettings'),
      });
      fireEvent.click(option);

      const state = useAppStore.getState();
      expect(state.settingsDialogOpen).toBe(true);
      expect(state.settingsSectionTarget?.section).toBe('agent');
    });
  });

  describe('P1-5: R18 / Writing Rules linkage guidance & scale comparison', () => {
    it('shows R18 readiness guidance and scale note in NewProjectDialog when unready, and hides warning when ready', () => {
      const onClose = vi.fn();
      useAppStore.setState({ modelConfig: makeModelConfig({ keys: [] }) });

      const { rerender } = render(<NewProjectDialog onClose={onClose} />);
      // Default all_ages -> no R18 warning.
      expect(screen.queryByTestId('new-project-r18-enhanced-guide')).toBeNull();

      // Switch to R18 -> warning + scale comparison appear.
      fireEvent.click(screen.getByRole('radio', { name: tZh('overviewSetup.newProjectModeR18') }));
      expect(screen.getByTestId('new-project-r18-enhanced-guide')).toBeTruthy();
      fireEvent.click(
        screen.getByRole('button', { name: tZh('modelRoles.r18ScaleComparisonToggle') }),
      );
      expect(screen.getByTestId('new-project-scale-comparison-note').textContent).toContain(
        'S0–S2',
      );
      expect(screen.getByTestId('new-project-scale-comparison-note').textContent).toContain(
        'S0–S4',
      );

      // Clicking jump button closes dialog and opens settings agent page.
      fireEvent.click(screen.getByTestId('new-project-r18-jump-btn'));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().settingsDialogOpen).toBe(true);
      expect(useAppStore.getState().settingsSectionTarget?.section).toBe('agent');

      // When enhanced direct model is configured -> warning disappears.
      useAppStore.setState({
        modelConfig: makeModelConfig({
          enhancedGeneration: {
            ...DEFAULT_ENHANCED_GENERATION_CONFIG,
            executionMode: 'tagged-direct',
            directModel: { keyId: 'key_uncensored', modelId: 'hermes-3' },
          },
        }),
      });
      rerender(<NewProjectDialog onClose={onClose} />);
      expect(screen.queryByTestId('new-project-r18-enhanced-guide')).toBeNull();
    });

    it('shows R18 readiness warning in IntimacyAndWelfareSection when adult_native_r18 is unready, omits scale comparison jargon, and physically hides R18 panel on all-ages books', () => {
      useAppStore.setState({ modelConfig: makeModelConfig({ keys: [] }) });
      const publicConfig: WritingRulesConfig = {
        ...DEFAULT_WRITING_RULES_CONFIG,
        bookDistributionProfile: 'public_serialized',
      };
      const adultConfig: WritingRulesConfig = {
        ...DEFAULT_WRITING_RULES_CONFIG,
        bookDistributionProfile: 'adult_native_r18',
      };

      const { rerender } = render(
        <IntimacyAndWelfareSection
          config={publicConfig}
          onChange={vi.fn()}
          genreTags={[]}
          t={tZh}
        />,
      );

      // All-ages physically hides adult-r18-panel and removes scale comparison technical box
      expect(screen.queryByTestId('adult-r18-panel')).toBeNull();
      expect(screen.queryByTestId('intimacy-scale-comparison-note')).toBeNull();

      rerender(
        <IntimacyAndWelfareSection
          config={adultConfig}
          onChange={vi.fn()}
          genreTags={[]}
          t={tZh}
        />,
      );

      expect(screen.getByTestId('adult-r18-panel')).toBeTruthy();
      expect(screen.queryByTestId('intimacy-scale-comparison-note')).toBeNull();
      expect(screen.getByTestId('intimacy-r18-enhanced-guide')).toBeTruthy();

      fireEvent.click(screen.getByTestId('intimacy-r18-jump-btn'));
      expect(useAppStore.getState().settingsDialogOpen).toBe(true);
      expect(useAppStore.getState().settingsSectionTarget?.section).toBe('agent');

      // Ready config hides the warning banner.
      useAppStore.setState({
        modelConfig: makeModelConfig({
          enhancedGeneration: {
            ...DEFAULT_ENHANCED_GENERATION_CONFIG,
            executionMode: 'tagged-direct',
            directModel: { keyId: 'key_uncensored', modelId: 'hermes-3' },
          },
        }),
      });
      rerender(
        <IntimacyAndWelfareSection
          config={adultConfig}
          onChange={vi.fn()}
          genreTags={[]}
          t={tZh}
        />,
      );
      expect(screen.queryByTestId('intimacy-r18-enhanced-guide')).toBeNull();
    });
  });

  describe('P2-6: UsageSettingsPage enhanced vs regular spend aggregation', () => {
    it('aggregates enhanced-decision:* and enhanced generation calls separately from regular generation with currency isolation', async () => {
      const overview: UsageOverview = {
        today: { ...emptyWindowTotals(), calls: 5, totalTokens: 15_000 },
        last7d: { ...emptyWindowTotals(), calls: 5, totalTokens: 15_000 },
        month: { ...emptyWindowTotals(), calls: 5, totalTokens: 15_000 },
        total: { ...emptyWindowTotals(), calls: 5, totalTokens: 15_000 },
        retentionDays: 90,
        byModel: [
          {
            keyIds: ['key_std'],
            modelId: 'gpt-4o',
            protocol: 'openai-compatible',
            calls: 3,
            failedCalls: 0,
            inputTokens: 6000,
            outputTokens: 4000,
            thinkingTokens: 0,
            cacheReadTokens: 0,
            totalTokens: 10_000,
          },
          {
            keyIds: ['key_decision'],
            modelId: 'judge-v1',
            protocol: 'openai-compatible',
            calls: 2,
            failedCalls: 0,
            inputTokens: 4000,
            outputTokens: 1000,
            thinkingTokens: 0,
            cacheReadTokens: 0,
            totalTokens: 5000,
          },
        ],
        byTask: [
          {
            taskType: 'writer-draft',
            calls: 3,
            failedCalls: 0,
            inputTokens: 6000,
            outputTokens: 4000,
            thinkingTokens: 0,
            cacheReadTokens: 0,
            totalTokens: 10_000,
          },
          {
            taskType: 'enhanced-decision:content-rating',
            calls: 1,
            failedCalls: 0,
            inputTokens: 1500,
            outputTokens: 500,
            thinkingTokens: 0,
            cacheReadTokens: 0,
            totalTokens: 2000,
          },
          {
            taskType: 'enhanced-decision:goal-validation',
            calls: 1,
            failedCalls: 0,
            inputTokens: 2500,
            outputTokens: 500,
            thinkingTokens: 0,
            cacheReadTokens: 0,
            totalTokens: 3000,
          },
        ],
        recent: [
          {
            id: 1,
            ts: Date.now() - 10_000,
            protocol: 'openai-compatible',
            keyId: 'key_decision',
            modelId: 'judge-v1',
            taskType: 'enhanced-decision:content-rating',
            sessionKey: null,
            stream: false,
            success: true,
            errorKind: null,
            errorMessage: null,
            inputTokens: 1500,
            outputTokens: 500,
            thinkingTokens: 0,
            cacheReadTokens: 0,
            totalTokens: 2000,
            latencyMs: 220,
            firstDeltaMs: null,
            imageCount: null,
            billing: {
              currency: 'USD',
              usageMeasurement: 'actual',
              calls: 1,
              knownSubtotal: 0.015,
              complete: true,
              missingUnits: [],
            },
          },
          {
            id: 2,
            ts: Date.now() - 5_000,
            protocol: 'openai-compatible',
            keyId: 'key_std',
            modelId: 'gpt-4o',
            taskType: 'writer-draft',
            sessionKey: null,
            stream: true,
            success: true,
            errorKind: null,
            errorMessage: null,
            inputTokens: 6000,
            outputTokens: 4000,
            thinkingTokens: 0,
            cacheReadTokens: 0,
            totalTokens: 10_000,
            latencyMs: 1200,
            firstDeltaMs: 250,
            imageCount: null,
            billing: {
              currency: 'CNY',
              usageMeasurement: 'actual',
              calls: 1,
              knownSubtotal: 0.42,
              complete: true,
              missingUnits: [],
            },
          },
        ],
      };

      const agg = aggregateEnhancedVsRegularUsage(overview);
      expect(agg.enhanced.calls).toBe(2);
      expect(agg.enhanced.decisionCalls).toBe(2);
      expect(agg.enhanced.totalTokens).toBe(5000);
      expect(agg.regular.calls).toBe(3);
      expect(agg.regular.totalTokens).toBe(10_000);
      expect(agg.enhanced.billing.byCurrency).toHaveLength(1);
      expect(agg.enhanced.billing.byCurrency[0]!.currency).toBe('USD');
      expect(agg.regular.billing.byCurrency[0]!.currency).toBe('CNY');

      resetDesktopBridge({ usageOverview: vi.fn(async () => overview) });
      render(<UsageSettingsPage t={tZh} />);

      const comparison = await screen.findByTestId('usage-enhanced-comparison');
      const enhancedCard = within(comparison).getByTestId('usage-enhanced-card');
      const regularCard = within(comparison).getByTestId('usage-regular-card');

      expect(
        within(enhancedCard).getByTestId('usage-enhanced-card-decisions').textContent,
      ).toContain('2');
      expect(enhancedCard.textContent).toContain('USD');
      expect(regularCard.textContent).toContain('CNY');
      // Existing usage tiles count remains strictly 3 (no month billing).
      expect(screen.getAllByTestId('usage-tile')).toHaveLength(3);
    });

    it('evaluateEnhancedReadiness accurately tracks direct/tvd readiness', () => {
      const empty = evaluateEnhancedReadiness(makeModelConfig({ keys: [] }));
      expect(empty.overallState).toBe('not-armed');
      expect(empty.r18ReadyForAdultMode).toBe(false);

      const tvdReady = evaluateEnhancedReadiness(
        makeModelConfig({
          enhancedGeneration: {
            ...DEFAULT_ENHANCED_GENERATION_CONFIG,
            executionMode: 'tvd',
            evaluator: { keyId: 'key_decision', modelId: 'judge-v1' },
          },
        }),
      );
      expect(tvdReady.overallState).toBe('standby');
      expect(tvdReady.r18ReadyForAdultMode).toBe(true);
    });
  });
});
