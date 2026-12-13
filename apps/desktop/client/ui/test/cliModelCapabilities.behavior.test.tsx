/** CLI role parameters follow the discovered model face, independent of catalog/auth readiness. */
import { useState } from 'react';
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ApiKeyEntry,
  CliCapabilities,
  CliDiscoveryInput,
  CliDiscoveryResult,
  CliProtocol,
  ModelConfig,
} from '@closure/shared-contracts';
import { AgentSettingsPage } from '../src/shared/components/settings/AgentSettingsPage';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import {
  buildEnhancedModelOptions,
  buildTaskModelOptions,
  cliModelCapabilities,
  isCliKeyAuthenticatedForAssignment,
  protocolSupportsThinking,
  retrievalModelKeys,
  slotThinkingInfo,
} from '../src/features/model-settings/rolesModel';
import { useCliModelDiscovery } from '../src/features/model-settings/useCliModelDiscovery';
import { useAppStore } from '../src/shared/store/appStore';
import { __resetAgyBridgeStoreForTest } from '../src/shared/store/agyBridgeStore';
import { translate } from '../src/shared/i18n/useI18n';
import { isVisionModel } from '../src/shared/model/novelModel';

const t = (key: string) => key;
const protocols: CliProtocol[] = ['antigravity-cli', 'claude-code-cli'];
const capabilities: CliCapabilities = {
  text: true,
  closureTools: true,
  streaming: true,
  structuredOutput: true,
  vision: false,
  toolIsolation: 'verified',
  dynamicTools: 'rebuild',
  roundLimit: 'host-tool-boundary',
  usage: 'turn',
  exactResume: true,
  outputTokenLimit: false,
  thinkingLevels: ['low', 'high'],
};
function cliKey(protocol: CliProtocol, modelId = 'fixture-model'): ApiKeyEntry {
  return {
    id: protocol,
    name: protocol,
    protocol,
    cliExecutable: `C:/fixture/${protocol}.exe`,
    models: [{ id: modelId, alias: 'Fixture model', capability: 'text', enabled: true }],
  };
}
const httpKey: ApiKeyEntry = {
  id: 'http',
  name: 'HTTP',
  protocol: 'openai-compatible',
  baseUrl: 'https://fixture.invalid',
  apiKey: '',
  models: [
    { id: 'fixture-embedding', alias: 'Fixture embedding', capability: 'embedding', enabled: true },
    { id: 'fixture-text', alias: 'Fixture text', capability: 'text', enabled: true },
  ],
};
function discovery(
  input: CliDiscoveryInput,
  modelId = 'fixture-model',
  caps = capabilities,
): CliDiscoveryResult {
  return {
    protocol: input.protocol,
    executable: input.executable ?? 'C:/fixture.exe',
    version: 'fixture-version',
    status: 'catalog',
    checkedAt: 10,
    models: [{ id: modelId, name: 'Fixture model', availability: 'catalog', capabilities: caps }],
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function expandAll() {
  for (let pass = 0; pass < 5; pass += 1) {
    const buttons = document.querySelectorAll<HTMLButtonElement>(
      'button.closure-settings-expander__toggle[aria-expanded="false"]',
    );
    if (!buttons.length) return;
    buttons.forEach((button) => fireEvent.click(button));
  }
}
function mountRoles(initial: ModelConfig) {
  const saved = vi.fn();
  useAppStore.setState({ modelConfig: initial });
  function Harness() {
    const [config, setConfig] = useState(initial);
    return (
      <AgentSettingsPage
        t={t}
        modelConfig={config}
        setModelConfig={async (next) => {
          saved(next);
          setConfig(next);
          useAppStore.setState({ modelConfig: next });
        }}
      />
    );
  }
  render(<Harness />);
  expandAll();
  return saved;
}
function dialogueRow() {
  return document.querySelector('[data-slot="dialogue"]') as HTMLElement;
}
function optionValues(select: HTMLElement) {
  return [...select.querySelectorAll('option')].map((option) => option.value);
}

beforeEach(() => {
  __resetAgyBridgeStoreForTest();
  useAppStore.setState({ appendOutputEntry: vi.fn() });
  (window as any).closureDesktop = {
    models: {
      discoverCliProvider: vi.fn(async (input: CliDiscoveryInput) => discovery(input)),
      getCliBridgeConsent: vi.fn(async (protocol: CliProtocol) => ({
        protocol,
        state: 'missing-consent',
        conflicts: [],
      })),
    },
  };
});
afterEach(() => cleanup());

describe('discovered CLI role controls', () => {
  it('uses explicit model declarations for role options without overriding discovery/source availability', () => {
    const key = cliKey('claude-code-cli', 'unknown-declared-model');
    const result = discovery({ protocol: key.protocol as CliProtocol }, 'unknown-declared-model');
    expect(retrievalModelKeys([key], 'vision', { [key.id]: result })).toEqual([]);
    key.models[0].defaults = { vision: true };
    expect(isVisionModel(key.models[0])).toBe(true);
    expect(retrievalModelKeys([key], 'vision', { [key.id]: result })).toHaveLength(1);
    expect(retrievalModelKeys([key], 'vision', {})).toEqual([]);
    expect(
      retrievalModelKeys([key], 'vision', {
        [key.id]: { ...result, models: [{ ...result.models[0], availability: 'unavailable' }] },
      }),
    ).toEqual([]);
    key.models[0].defaults = { vision: false };
    expect(isVisionModel(key.models[0])).toBe(false);
    expect(
      retrievalModelKeys([key], 'vision', {
        [key.id]: discovery({ protocol: key.protocol as CliProtocol }, 'unknown-declared-model', {
          ...capabilities,
          vision: true,
        }),
      }),
    ).toEqual([]);
  });
  it.each(['antigravity-cli', 'claude-code-cli'] as const)(
    '%s catalog capabilities configure levels without implying model access',
    async (protocol) => {
      const modelId = protocol === 'claude-code-cli' ? 'claude-opus-4-6' : 'unknown-agy-model';
      (window.closureDesktop.models.discoverCliProvider as any).mockImplementation(
        async (input: CliDiscoveryInput) => discovery(input, modelId),
      );
      const key = cliKey(protocol, modelId);
      const saved = mountRoles({
        keys: [key],
        taskModels: { dialogue: { keyId: key.id, modelId } },
      });
      const select = within(dialogueRow()).getByLabelText('settings.thinkingLevel');
      expect(optionValues(select)).toEqual(['auto']);
      await waitFor(() => expect(optionValues(select)).toEqual(['auto', 'low', 'high']));
      expect(within(dialogueRow()).queryByText('settings.thinkingOutputLimit')).toBeNull();
      expect(
        within(dialogueRow()).getByText('settings.cliOutputLimitUnavailable'),
      ).toBeInTheDocument();
      expect(optionValues(select)).not.toContain('custom');
      fireEvent.change(select, { target: { value: 'high' } });
      await waitFor(() => expect(saved).toHaveBeenCalled());
      expect((saved.mock.calls.at(-1)![0] as ModelConfig).taskModels?.dialogue?.thinking).toBe(
        'high',
      );
      const response = await (window.closureDesktop.models.discoverCliProvider as any).mock
        .results[0].value;
      expect(response.status).toBe('catalog');
      expect(response.models[0].availability).toBe('catalog');
    },
  );

  it('unsupported saved thinking stays visible until explicitly repaired and forged unsupported changes do not save', async () => {
    const key = cliKey('antigravity-cli');
    const saved = mountRoles({
      keys: [key],
      taskModels: {
        dialogue: {
          keyId: key.id,
          modelId: 'fixture-model',
          thinkingCustom: 'not-supported',
          fallbacks: [{ keyId: key.id, modelId: 'fixture-model', thinking: 'max' }],
        },
      },
    });
    const select = within(dialogueRow()).getAllByLabelText('settings.thinkingLevel')[0]!;
    await waitFor(() => expect(optionValues(select)).toEqual(['auto', 'low', 'high']));
    expect(
      within(dialogueRow()).getAllByText('settings.cliStoredPolicyUnsupported').length,
    ).toBeGreaterThan(0);
    expect(saved).not.toHaveBeenCalled();
    const bogus = document.createElement('option');
    bogus.value = 'custom';
    select.appendChild(bogus);
    fireEvent.change(select, { target: { value: 'custom' } });
    expect(saved).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: 'auto' } });
    await waitFor(() => expect(saved).toHaveBeenCalled());
    expect(
      (saved.mock.calls.at(-1)![0] as ModelConfig).taskModels?.dialogue?.thinkingCustom,
    ).toBeUndefined();
    expect((saved.mock.calls.at(-1)![0] as ModelConfig).taskModels?.dialogue?.fallbacks).toEqual([
      { keyId: key.id, modelId: 'fixture-model', thinking: 'max' },
    ]);
  });

  it('missing or unavailable selected-model capabilities never fall back to HTTP registry/custom guesses', () => {
    const key = cliKey('antigravity-cli', 'gemini-4-pro');
    const unsupported = discovery({ protocol: 'antigravity-cli' }, 'gemini-4-pro');
    unsupported.models[0]!.availability = 'unavailable';
    expect(cliModelCapabilities(key, 'gemini-4-pro', { [key.id]: unsupported })).toBeUndefined();
    const info = slotThinkingInfo({ keyId: key.id, modelId: 'gemini-4-pro' }, key.protocol);
    expect(info?.levels).toEqual([]);
    expect(info?.customHint).toBe('none');
    expect(info?.limits).toBeUndefined();
    expect(protocolSupportsThinking('claude-4x', 'claude-code-cli')).toBe(false);
    expect(protocolSupportsThinking('claude-4x', 'claude-code-cli', capabilities)).toBe(true);
    expect(protocolSupportsThinking('claude-4x', 'anthropic-compatible')).toBe(true);
  });

  it('a pending capability read preserves a saved level without falsely declaring it unsupported', async () => {
    const response = deferred<CliDiscoveryResult>();
    (window.closureDesktop.models.discoverCliProvider as any).mockReturnValue(response.promise);
    const key = cliKey('antigravity-cli');
    const saved = mountRoles({
      keys: [key],
      taskModels: { dialogue: { keyId: key.id, modelId: 'fixture-model', thinking: 'high' } },
    });
    expect(
      within(dialogueRow()).getByText('settings.cliStoredPolicyUnverified'),
    ).toBeInTheDocument();
    expect(within(dialogueRow()).queryByText('settings.cliStoredPolicyUnsupported')).toBeNull();
    await act(async () => {
      response.resolve(discovery({ protocol: 'antigravity-cli' }));
      await response.promise;
    });
    expect(within(dialogueRow()).getByLabelText('settings.thinkingLevel')).toHaveValue('high');
    expect(within(dialogueRow()).queryByText('settings.cliStoredPolicyUnverified')).toBeNull();
    expect(saved).not.toHaveBeenCalled();
  });
});

describe('capability-scoped retrieval choices', () => {
  it.each(['embedding', 'rerank'] as const)(
    '%s excludes CLI text from matching and other groups while keeping HTTP choices',
    (capability) => {
      const keys = [cliKey('antigravity-cli'), cliKey('claude-code-cli'), httpKey];
      expect(retrievalModelKeys(keys, capability, {}).map((key) => key.id)).toEqual(['http']);
      mountRoles({ keys });
      const label = capability === 'embedding' ? 'settings.embeddingModel' : 'settings.rerankModel';
      const select = screen.getByRole('combobox', { name: label });
      expect(optionValues(select)).not.toContain('antigravity-cli::fixture-model');
      expect(optionValues(select)).not.toContain('claude-code-cli::fixture-model');
      expect(optionValues(select)).toContain('http::fixture-text');
    },
  );

  it('a saved CLI rerank reference remains explicit and can be corrected without silent replacement', async () => {
    const key = cliKey('codex-cli');
    const saved = mountRoles({
      keys: [key, httpKey],
      rerankModel: { keyId: key.id, modelId: 'fixture-model' },
    });
    const select = screen.getByRole('combobox', { name: 'settings.rerankModel' });
    expect(select).toHaveValue('codex-cli::fixture-model');
    expect(
      within(select).getByText('settings.taskModelStale: codex-cli / fixture-model'),
    ).toBeInTheDocument();
    expect(saved).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: 'http::fixture-text' } });
    await waitFor(() => expect(saved).toHaveBeenCalled());
    expect((saved.mock.calls.at(-1)![0] as ModelConfig).rerankModel).toEqual({
      keyId: 'http',
      modelId: 'fixture-text',
    });
  });

  it('vision admits only the CLI models that report actual vision capability', () => {
    const key = cliKey('antigravity-cli');
    expect(retrievalModelKeys([key], 'vision', {})).toEqual([]);
    const result = discovery({ protocol: 'antigravity-cli' }, 'fixture-model', {
      ...capabilities,
      vision: true,
    });
    expect(retrievalModelKeys([key], 'vision', { [key.id]: result })).toEqual([key]);
  });
});

describe('dedicated vision scope and readiness', () => {
  it.each(protocols)(
    '%s vision options require the exact reported capability, without converting catalog to ready',
    (protocol) => {
      const key = cliKey(protocol);
      const result = discovery({ protocol }, 'fixture-model', { ...capabilities, vision: true });
      expect(result.status).toBe('catalog');
      expect(result.models[0].availability).toBe('catalog');
      expect(retrievalModelKeys([key], 'vision', { [key.id]: result })).toEqual([key]);
      expect(
        retrievalModelKeys([key], 'vision', {
          [key.id]: { ...result, models: [{ ...result.models[0], capabilities: undefined }] },
        }),
      ).toEqual([]);
      expect(
        retrievalModelKeys([key], 'vision', {
          [key.id]: { ...result, models: [{ ...result.models[0], availability: 'unavailable' }] },
        }),
      ).toEqual([]);
      expect(result.status).toBe('catalog'); // choosing a dedicated task never qualifies native generation
    },
  );

  it('keeps the dedicated-task description separate from direct conversation image attachments in both locales', () => {
    expect(translate('zh-CN', 'modelRoles.visionDesc')).toContain('识图工具');
    expect(translate('en-US', 'modelRoles.visionDesc')).toContain('image-analysis tools');
    expect(translate('zh-CN', 'modelRoles.visionManualNote')).toContain('不关闭对话中的图片附件');
    expect(translate('en-US', 'modelRoles.visionManualNote')).toContain(
      'does not disable image attachments',
    );
    expect(translate('zh-CN', 'modelRoles.visionManualNote')).not.toContain('第三方视觉应用');
    for (const locale of ['en-US', 'zh-CN'])
      for (const key of [
        'modelRoles.visionModel',
        'modelRoles.visionDesc',
        'modelRoles.visionNone',
        'modelRoles.visionHint',
        'modelRoles.visionManualNote',
      ]) {
        expect(translate(locale, key)).not.toBe(key);
      }
  });
});

describe('late capability and catalog reads', () => {
  it('a changed executable invalidates the old capability snapshot and drops its late response', async () => {
    const first = deferred<CliDiscoveryResult>();
    const second = deferred<CliDiscoveryResult>();
    (window.closureDesktop.models.discoverCliProvider as any)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const key = cliKey('antigravity-cli');
    const hook = renderHook(({ keys }) => useCliModelDiscovery(keys), {
      initialProps: { keys: [key] },
    });
    hook.rerender({ keys: [{ ...key, cliExecutable: 'C:/changed.exe' }] });
    await act(async () => {
      first.resolve(discovery({ protocol: 'antigravity-cli' }));
      await first.promise;
    });
    expect(hook.result.current[key.id]).toBeUndefined();
    await act(async () => {
      second.resolve(
        discovery({ protocol: 'antigravity-cli', executable: 'C:/changed.exe' }, 'fixture-model', {
          ...capabilities,
          thinkingLevels: ['medium'],
        }),
      );
      await second.promise;
    });
    expect(hook.result.current[key.id]?.models[0]?.capabilities?.thinkingLevels).toEqual([
      'medium',
    ]);
  });

  it.each(protocols)(
    '%s catalog connection stays selectable/savable without an unavailable/failure message',
    async (protocol) => {
      const saved = vi.fn(async (_next: ModelConfig) => {});
      render(<ModelSettingsPage t={t} modelConfig={{ keys: [] }} setModelConfig={saved} />);
      fireEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
      fireEvent.change(screen.getByLabelText('settings.modelProtocol'), {
        target: { value: protocol },
      });
      await screen.findByText('settings.cliStatus.catalog');
      expect(screen.queryByText('settings.cliUnavailable')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByText('settings.cliStatus.ready')).toBeNull();
      fireEvent.click(
        within(document.querySelector('[data-model-id="fixture-model"]') as HTMLElement).getByRole(
          'switch',
        ),
      );
      fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
      await waitFor(() => expect(saved).toHaveBeenCalled());
      expect(saved.mock.calls[0]![0].keys[0]!.models[0]!.enabled).toBe(true);
    },
  );

  it('displays the reported CLI API configuration and credential-free origin without inferring an official provider from detail', async () => {
    (window.closureDesktop.models.discoverCliProvider as any).mockImplementation(
      async (input: CliDiscoveryInput) => ({
        ...discovery(input),
        configurationSource: 'api-config',
        authenticationMethod: 'api-key',
        configurationEndpoint: 'https://fixture-third-party.example',
        detail: 'apiProvider=firstParty',
      }),
    );
    const metadataT = (key: string, vars?: Record<string, string | number>) =>
      vars ? `${key}|${JSON.stringify(vars)}` : key;
    render(
      <ModelSettingsPage
        t={metadataT}
        modelConfig={{ keys: [] }}
        setModelConfig={vi.fn(async () => {})}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
    fireEvent.change(screen.getByLabelText('settings.modelProtocol'), {
      target: { value: 'claude-code-cli' },
    });
    await screen.findByText(
      'settings.cliDetectedConfigurationSource|{"source":"settings.cliConfigurationApi"}',
    );
    expect(
      screen.getByText(
        'settings.cliDetectedAuthenticationMethod|{"method":"settings.cliAuthenticationMethods.api-key"}',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'settings.cliDetectedConfigurationEndpoint|{"endpoint":"https://fixture-third-party.example"}',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText('apiProvider=firstParty')).toBeNull();
    expect(screen.queryByLabelText('settings.apiKey')).toBeNull();
    expect(screen.getByLabelText('settings.cliConfigRef')).toHaveValue('');
  });

  it('rejects a credential-bearing endpoint DTO before displaying it', async () => {
    (window.closureDesktop.models.discoverCliProvider as any).mockImplementation(
      async (input: CliDiscoveryInput) => ({
        ...discovery(input),
        configurationSource: 'api-config',
        configurationEndpoint:
          'https://user:fixture-secret@fixture.example/path?token=fixture-secret',
      }),
    );
    const rendered = render(
      <ModelSettingsPage t={t} modelConfig={{ keys: [] }} setModelConfig={vi.fn(async () => {})} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
    fireEvent.change(screen.getByLabelText('settings.modelProtocol'), {
      target: { value: 'claude-code-cli' },
    });
    await screen.findByText(/settings.cliDiscoveryFailed/);
    expect(rendered.container.textContent).not.toContain('fixture-secret');
    expect(screen.queryByText('settings.cliDetectedConfigurationEndpoint')).toBeNull();
  });

  it.each(['en-US', 'zh-CN'] as const)(
    '%s includes all capability/catalog labels and first-request guidance',
    (locale) => {
      for (const name of [
        'cliStatus.catalog',
        'cliParameterCapabilitiesUnknown',
        'cliThinkingUnavailable',
        'cliOutputLimitUnavailable',
        'cliStoredPolicyUnsupported',
        'cliStoredPolicyUnverified',
        'cliDetectedConfigurationSource',
        'cliConfigurationLogin',
        'cliConfigurationApi',
        'cliDetectedConfigurationEndpoint',
        'cliDetectedAuthenticationMethod',
        'cliAuthenticationMethods.cli-session',
        'cliAuthenticationMethods.api-key',
        'cliAuthenticationMethods.auth-token',
      ]) {
        expect(translate(locale, `settings.${name}`)).not.toBe(`settings.${name}`);
      }
      expect(translate(locale, 'settings.cliProjectDialogueHint')).toContain(
        locale === 'en-US' ? 'first real request' : '首次真实请求',
      );
    },
  );
});

describe('BUG-P1-06：antigravity-cli Hydrogen 模型分工不误标已失效', () => {
  const hydrogenKey: ApiKeyEntry = {
    id: 'key_001',
    name: 'Antigravity',
    protocol: 'antigravity-cli',
    models: [
      {
        id: 'gemini-4-hydrogen-high',
        alias: 'Gemini 4 Hydrogen High',
        capability: 'text',
        enabled: true,
      },
      {
        id: 'gemini-4-hydrogen-xhigh',
        alias: 'Gemini 4 Hydrogen XHigh',
        capability: 'text',
        enabled: true,
      },
    ],
  };

  it('探测发生瞬态 unavailable 或工具桥已授权（bridgeAuthorized）时保留有效选项，不落入已失效', () => {
    const unavailableDiscovery: CliDiscoveryResult = {
      protocol: 'antigravity-cli',
      executable: 'antigravity',
      status: 'unavailable',
      checkedAt: 100,
      models: [],
    };
    const notAuthDiscovery: CliDiscoveryResult = {
      protocol: 'antigravity-cli',
      executable: 'antigravity',
      status: 'not-authenticated',
      checkedAt: 100,
      models: [],
    };
    const notInstalledDiscovery: CliDiscoveryResult = {
      protocol: 'antigravity-cli',
      executable: 'antigravity',
      status: 'not-installed',
      checkedAt: 100,
      models: [],
    };

    expect(isCliKeyAuthenticatedForAssignment(hydrogenKey, { key_001: unavailableDiscovery })).toBe(
      true,
    );
    expect(
      isCliKeyAuthenticatedForAssignment(
        hydrogenKey,
        { key_001: notAuthDiscovery },
        { bridgeAuthorized: true },
      ),
    ).toBe(true);
    expect(
      isCliKeyAuthenticatedForAssignment(
        hydrogenKey,
        { key_001: notAuthDiscovery },
        { bridgeAuthorized: false },
      ),
    ).toBe(false);
    expect(
      isCliKeyAuthenticatedForAssignment(
        hydrogenKey,
        { key_001: notInstalledDiscovery },
        { bridgeAuthorized: true },
      ),
    ).toBe(false);

    const optsUnavailable = buildTaskModelOptions({ keys: [hydrogenKey] }, t, true, {
      key_001: unavailableDiscovery,
    });
    expect(optsUnavailable.map((o) => o.value)).toEqual([
      'key_001::gemini-4-hydrogen-high',
      'key_001::gemini-4-hydrogen-xhigh',
    ]);

    const optsBridgeAuthed = buildTaskModelOptions({ keys: [hydrogenKey] }, t, true, {
      key_001: notAuthDiscovery,
    });
    expect(optsBridgeAuthed.map((o) => o.value)).toContain('key_001::gemini-4-hydrogen-high');
  });

  it('模型分工界面中 key_001 / gemini-4-hydrogen-high 在 unavailable 探测结果下不渲染「已失效」文案', async () => {
    (window.closureDesktop.models.discoverCliProvider as any).mockResolvedValue({
      protocol: 'antigravity-cli',
      executable: 'antigravity',
      status: 'unavailable',
      checkedAt: 100,
      models: [],
    });
    mountRoles({
      keys: [hydrogenKey],
      taskModels: {
        dialogue: { keyId: 'key_001', modelId: 'gemini-4-hydrogen-high' },
      },
    });
    await waitFor(() =>
      expect(window.closureDesktop.models.discoverCliProvider).toHaveBeenCalled(),
    );
    const row = dialogueRow();
    expect(within(row).queryByText(/settings\.taskModelStale/)).toBeNull();
  });

  it('P1-3：buildEnhancedModelOptions / retrievalModelKeys 透传 bridgeAuthorized，且硬故障 unavailable 严格拦截防假绿', () => {
    const visionCap: CliCapabilities = { ...capabilities, vision: true };
    const visionHydrogenKey: ApiKeyEntry = {
      ...hydrogenKey,
      models: [
        ...hydrogenKey.models,
        {
          id: 'gemini-4-hydrogen-vision',
          alias: 'Hydrogen Vision',
          capability: 'text',
          enabled: true,
          defaults: { vision: true },
        },
      ],
    };
    const notAuthWithVision: CliDiscoveryResult = {
      protocol: 'antigravity-cli',
      status: 'not-authenticated',
      checkedAt: 100,
      models: [{ id: 'gemini-4-hydrogen-vision', capabilities: visionCap }],
    };

    // bridgeAuthorized=true 时，增强生成与视觉检索槽位均同步承认已授权的 antigravity-cli
    expect(
      buildEnhancedModelOptions(
        { keys: [visionHydrogenKey] },
        'text',
        { key_001: notAuthWithVision },
        true,
      ).map((o) => o.value),
    ).toContain('key_001::gemini-4-hydrogen-high');
    expect(
      buildEnhancedModelOptions(
        { keys: [visionHydrogenKey] },
        'text',
        { key_001: notAuthWithVision },
        false,
      ),
    ).toHaveLength(0);
    expect(
      retrievalModelKeys([visionHydrogenKey], 'vision', { key_001: notAuthWithVision }, true),
    ).toHaveLength(1);
    expect(
      retrievalModelKeys([visionHydrogenKey], 'vision', { key_001: notAuthWithVision }, false),
    ).toHaveLength(0);

    // unavailable 仅放行瞬态探测失败（cli-catalog-discovery-failed / 空 detail），严格拦截明确硬故障
    const transientFail: CliDiscoveryResult = {
      protocol: 'antigravity-cli',
      status: 'unavailable',
      detail: 'cli-catalog-discovery-failed',
      checkedAt: 100,
      models: [],
    };
    expect(
      isCliKeyAuthenticatedForAssignment(
        hydrogenKey,
        { key_001: transientFail },
        { bridgeAuthorized: false },
      ),
    ).toBe(true);

    for (const hardDetail of [
      'cli-provider-not-installed:antigravity-cli',
      'cli-tool-isolation-qualification-required',
      'cli-login-required',
      'cli-auth-reference-invalid',
    ]) {
      const hardFail: CliDiscoveryResult = {
        protocol: 'antigravity-cli',
        status: 'unavailable',
        detail: hardDetail,
        checkedAt: 100,
        models: [],
      };
      expect(
        isCliKeyAuthenticatedForAssignment(
          hydrogenKey,
          { key_001: hardFail },
          { bridgeAuthorized: true },
        ),
        hardDetail,
      ).toBe(false);
    }
  });
});
