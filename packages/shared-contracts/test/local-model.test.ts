import { describe, expect, it } from 'vitest';
import {
  LOCAL_MODEL_PROTOCOLS,
  hasEnabledLocalTextModel,
  isLocalModelRef,
  isLocalProviderKey,
  isLoopbackEndpoint,
  taskPresetLocalViolationSchema,
  validateLocalRef,
  validateTaskSlotsLocal,
} from '../src/contracts/local-model';
import {
  desktopIpcSchema,
  isLoopbackEndpoint as rootIsLoopbackEndpoint,
  resolveModelFamily,
  resolveModelInfo,
} from '../src';
import {
  apiKeyEntrySchema,
  modelConfigSaveSchema,
  type ApiKeyConfig,
  type ModelConfig,
  type ModelProtocol,
  type SlotAssignment,
  type TaskPresetMutationResult,
  type TaskPresetSummary,
} from '../src/contracts/model';
import { creativePreferencesSchema } from '../src/contracts/creative-preferences';
import {
  IPC_CHANNEL_REGISTRY,
  PRELOAD_MAX_TOP_LEVEL_KEYS,
  PRELOAD_NAMESPACE_MEMBERS,
  PRELOAD_TOP_LEVEL_KEYS,
} from '../src/ipc/channelRegistry';

type KeyEntry = ModelConfig['keys'][number];

function key(input: {
  id: string;
  name?: string;
  protocol: ModelProtocol;
  baseUrl?: string;
  localService?: boolean;
  service?: ApiKeyConfig['decision'];
  models?: Array<{ id: string; enabled?: boolean; capability?: string }>;
}): KeyEntry {
  return {
    id: input.id,
    name: input.name ?? input.id,
    protocol: input.protocol,
    ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }),
    ...(input.localService === undefined ? {} : { localService: input.localService }),
    ...(input.service === undefined ? {} : { decision: input.service }),
    models: (input.models ?? []).map((model) => ({
      id: model.id,
      alias: model.id,
      capability: (model.capability ?? 'text') as 'text',
      enabled: model.enabled ?? true,
    })),
  } as KeyEntry;
}

function slot(
  keyId: string,
  modelId: string,
  fallbacks?: Array<{ keyId: string; modelId: string }>,
): SlotAssignment {
  return { keyId, modelId, ...(fallbacks ? { fallbacks } : {}) };
}

const httpEntry = {
  id: 'k-http',
  name: 'Local HTTP',
  protocol: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:11434/v1',
  apiKey: 'fixture-secret',
  models: [{ id: 'qwen', alias: 'Qwen', capability: 'text', enabled: true }],
};

describe('local-model: loopback endpoint predicate', () => {
  it.each([
    'http://127.0.0.1:11434/v1',
    'http://127.0.0.2:8080/v1',
    'http://127.255.255.254:11434/v1',
    'http://127.0.0.0:11434',
    'http://localhost:1234/v1',
    'https://localhost/v1',
    'https://LOCALHOST:8443',
    'http://ollama.localhost:11434/v1',
    'http://a.b.localhost:8080',
    'http://[::1]:8080/v1',
    'http://[::1]',
    'http://[0:0:0:0:0:0:0:1]:8080',
    'http://[::ffff:127.0.0.1]:8080/v1',
    'http://[::ffff:127.255.255.254]:8080',
    'http://[::ffff:7f00:1]:8080',
    'http://127.0.0.1',
  ])('accepts loopback URL %s', (url) => {
    expect(isLoopbackEndpoint(url)).toBe(true);
  });

  it.each([
    null,
    undefined,
    '',
    '   ',
    'not-a-url',
    'http://localhost.evil.com',
    'http://127.0.0.1.evil.com',
    'http://127.0.0.1@evil.com',
    'http://.localhost:8080',
    'http://foo..localhost:8080',
    'http://localhost.:8080',
    'http://foo.localhost.:8080',
    'http://-bad.localhost:8080',
    'http://127.256.0.1:8080',
    'http://[::ffff:128.0.0.1]:8080',
    'http://[::ffff:192.168.1.1]:8080',
    'http://0.0.0.0:8080',
    'http://192.168.1.50:11434/v1',
    'http://10.0.0.8/v1',
    'http://example.com',
    'file:///etc/passwd',
    'ftp://127.0.0.1',
    'ws://localhost:8080',
    'http://127.0.0.1\t/v1',
    'http://127.0.0.1/\nv1',
    `http://localhost/${'a'.repeat(2050)}`,
  ])('rejects non-loopback/invalid endpoint %s', (url) => {
    expect(isLoopbackEndpoint(url)).toBe(false);
  });

  it('is re-exported from the package root and only HTTP-compatible protocols are eligible', () => {
    expect(rootIsLoopbackEndpoint('http://localhost:1234')).toBe(true);
    expect([...LOCAL_MODEL_PROTOCOLS].sort()).toEqual([
      'anthropic-compatible',
      'openai-compatible',
    ]);
  });
});

describe('local-model: connection-level locality', () => {
  it('treats loopback HTTP-compatible connections as local', () => {
    expect(
      isLocalProviderKey({
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:11434/v1',
      }),
    ).toBe(true);
    expect(
      isLocalProviderKey({
        protocol: 'anthropic-compatible',
        baseUrl: 'http://localhost:8080',
      }),
    ).toBe(true);
  });

  it('requires the explicit localService label for remote HTTP-compatible endpoints', () => {
    expect(
      isLocalProviderKey({ protocol: 'openai-compatible', baseUrl: 'https://api.example.com/v1' }),
    ).toBe(false);
    expect(
      isLocalProviderKey({
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        localService: true,
      }),
    ).toBe(true);
    expect(
      isLocalProviderKey({
        protocol: 'anthropic-compatible',
        baseUrl: 'https://gateway.example.com',
        localService: true,
      }),
    ).toBe(true);
    expect(
      isLocalProviderKey({
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        localService: false,
      }),
    ).toBe(false);
  });

  it('never treats Google-native, ChatGPT-plan or CLI protocols as local', () => {
    for (const protocol of [
      'google-generative-ai',
      'google-vertex',
      'google-studio',
      'openai-chatgpt',
      'antigravity-cli',
      'codex-cli',
      'claude-code-cli',
    ] as const) {
      expect(isLocalProviderKey({ protocol, localService: true })).toBe(false);
      expect(
        isLocalProviderKey({ protocol, baseUrl: 'http://127.0.0.1:11434/v1', localService: true }),
      ).toBe(false);
    }
  });

  it('handles dedicated decision connections through decision.endpoint / localService', () => {
    expect(
      isLocalProviderKey({
        protocol: 'openai-compatible',
        decision: {
          backend: 'llama-systemone',
          endpoint: 'http://127.0.0.1:8080',
        } as ApiKeyConfig['decision'],
      }),
    ).toBe(true);
    expect(
      isLocalProviderKey({
        protocol: 'openai-compatible',
        decision: {
          backend: 'llama-systemone',
          endpoint: 'http://127.0.0.1:8080',
        } as ApiKeyConfig['decision'],
        localService: true,
      }),
    ).toBe(true);
    expect(
      isLocalProviderKey({
        protocol: 'openai-compatible',
        decision: {
          backend: 'google-decisions',
          endpoint: 'https://decisions.googleapis.example',
        } as ApiKeyConfig['decision'],
      }),
    ).toBe(false);
    expect(
      isLocalProviderKey({
        protocol: 'openai-compatible',
        decision: {
          backend: 'semif',
          executable: 'C:/tools/semif.exe',
        } as ApiKeyConfig['decision'],
      }),
    ).toBe(false);
    expect(
      isLocalProviderKey({
        protocol: 'openai-compatible',
        decision: {
          backend: 'semif',
          executable: 'C:/tools/semif.exe',
        } as ApiKeyConfig['decision'],
        localService: true,
      }),
    ).toBe(true);
  });

  it('isLocalModelRef checks connection existence and locality only', () => {
    const config: Pick<ModelConfig, 'keys'> = {
      keys: [
        key({ id: 'lm', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:1234/v1' }),
        key({ id: 'cloud', protocol: 'openai-compatible', baseUrl: 'https://api.example.com/v1' }),
      ],
    };
    expect(isLocalModelRef(config, { keyId: 'lm', modelId: 'anything' })).toBe(true);
    expect(isLocalModelRef(config, { keyId: 'cloud', modelId: 'big' })).toBe(false);
    expect(isLocalModelRef(config, { keyId: 'missing', modelId: 'big' })).toBe(false);
    expect(isLocalModelRef(config, { keyId: 'default', modelId: 'default' })).toBe(false);
    expect(isLocalModelRef(config, null)).toBe(false);
    expect(isLocalModelRef(config, undefined)).toBe(false);
  });
});

describe('local-model: validateLocalRef violations', () => {
  const config: Pick<ModelConfig, 'keys'> = {
    keys: [
      key({
        id: 'lm',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1234/v1',
        models: [{ id: 'qwen-local' }, { id: 'qwen-off', enabled: false }],
      }),
      key({
        id: 'lab',
        protocol: 'anthropic-compatible',
        baseUrl: 'https://gateway.lan.example',
        localService: true,
        models: [{ id: 'lab-model' }],
      }),
      key({
        id: 'cloud',
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        models: [{ id: 'big-cloud' }],
      }),
      key({
        id: 'gem',
        protocol: 'google-generative-ai',
        baseUrl: 'https://generativelanguage.googleapis.com',
        models: [{ id: 'gemini-x' }],
      }),
      key({
        id: 'dec-llama',
        protocol: 'openai-compatible',
        service: {
          backend: 'llama-systemone',
          endpoint: 'http://127.0.0.1:8080',
        } as ApiKeyConfig['decision'],
        models: [{ id: 'decision-m', capability: 'decision' }],
      }),
      key({
        id: 'lm-mixed',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1234/v1',
        models: [{ id: 'decision-only', capability: 'decision' }],
      }),
    ],
  };

  it('returns undefined for a valid local enabled ref (loopback and labeled)', () => {
    expect(validateLocalRef(config, { keyId: 'lm', modelId: 'qwen-local' }, 'p')).toBeUndefined();
    expect(validateLocalRef(config, { keyId: 'lab', modelId: 'lab-model' }, 'p')).toBeUndefined();
  });

  it('rejects decision-only keys and decision-capability models in task slots', () => {
    expect(validateLocalRef(config, { keyId: 'dec-llama', modelId: 'decision-m' }, 'p')).toEqual({
      path: 'p',
      keyId: 'dec-llama',
      modelId: 'decision-m',
      reason: 'protocol-not-local',
    });
    expect(validateLocalRef(config, { keyId: 'lm-mixed', modelId: 'decision-only' }, 'p')).toEqual({
      path: 'p',
      keyId: 'lm-mixed',
      modelId: 'decision-only',
      reason: 'protocol-not-local',
    });
    expect(
      validateTaskSlotsLocal(config, {
        dialogue: slot('dec-llama', 'decision-m'),
      }),
    ).toEqual([
      {
        path: 'taskModels.dialogue',
        keyId: 'dec-llama',
        modelId: 'decision-m',
        reason: 'protocol-not-local',
      },
    ]);
  });

  it('reports each violation reason with the echoed path', () => {
    expect(validateLocalRef(config, { keyId: 'ghost', modelId: 'm' }, 'path.x')).toEqual({
      path: 'path.x',
      keyId: 'ghost',
      modelId: 'm',
      reason: 'unknown-key',
    });
    expect(validateLocalRef(config, { keyId: 'default', modelId: 'default' }, 'path.x')).toEqual({
      path: 'path.x',
      keyId: 'default',
      modelId: 'default',
      reason: 'unknown-key',
    });
    expect(validateLocalRef(config, { keyId: 'lm', modelId: 'nope' }, 'path.x')).toEqual({
      path: 'path.x',
      keyId: 'lm',
      modelId: 'nope',
      reason: 'model-not-found',
    });
    expect(validateLocalRef(config, { keyId: 'lm', modelId: 'qwen-off' }, 'path.x')).toEqual({
      path: 'path.x',
      keyId: 'lm',
      modelId: 'qwen-off',
      reason: 'model-disabled',
    });
    expect(validateLocalRef(config, { keyId: 'gem', modelId: 'gemini-x' }, 'path.x')).toEqual({
      path: 'path.x',
      keyId: 'gem',
      modelId: 'gemini-x',
      reason: 'protocol-not-local',
    });
    expect(validateLocalRef(config, { keyId: 'cloud', modelId: 'big-cloud' }, 'path.x')).toEqual({
      path: 'path.x',
      keyId: 'cloud',
      modelId: 'big-cloud',
      reason: 'endpoint-not-loopback',
    });
    expect(validateLocalRef(config, undefined, 'path.x')).toEqual({
      path: 'path.x',
      keyId: '',
      modelId: '',
      reason: 'unknown-key',
    });
  });

  it('violation schema parses the produced shape and rejects unknown reasons', () => {
    const violation = validateLocalRef(
      config,
      { keyId: 'cloud', modelId: 'big-cloud' },
      'taskModels.dialogue',
    );
    expect(violation).toBeDefined();
    expect(taskPresetLocalViolationSchema.parse(violation)).toEqual(violation);
    expect(
      taskPresetLocalViolationSchema.safeParse({
        path: 'x',
        keyId: 'k',
        modelId: 'm',
        reason: 'made-up',
      }).success,
    ).toBe(false);
  });
});

describe('local-model: validateTaskSlotsLocal', () => {
  const config: Pick<ModelConfig, 'keys'> = {
    keys: [
      key({
        id: 'lm',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1234/v1',
        models: [{ id: 'qwen-local' }, { id: 'qwen-off', enabled: false }],
      }),
      key({
        id: 'lab',
        protocol: 'anthropic-compatible',
        baseUrl: 'https://gateway.lan.example',
        localService: true,
        models: [{ id: 'lab-model' }],
      }),
      key({
        id: 'cloud',
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        models: [{ id: 'big-cloud' }],
      }),
      key({
        id: 'gem',
        protocol: 'google-generative-ai',
        models: [{ id: 'gemini-x' }],
      }),
    ],
  };

  it('returns [] when every slot and fallback entry is local and enabled', () => {
    const slots: NonNullable<ModelConfig['taskModels']> = {
      'writer-draft': slot('lm', 'qwen-local', [{ keyId: 'lab', modelId: 'lab-model' }]),
      dialogue: slot('lab', 'lab-model'),
    };
    expect(validateTaskSlotsLocal(config, slots)).toEqual([]);
    expect(validateTaskSlotsLocal(config, undefined)).toEqual([]);
  });

  it('reports primary and i-th fallback violations with exact paths, keys, models and reasons', () => {
    const slots: NonNullable<ModelConfig['taskModels']> = {
      'writer-draft': slot('lm', 'qwen-local', [
        { keyId: 'lab', modelId: 'lab-model' },
        { keyId: 'cloud', modelId: 'big-cloud' },
        { keyId: 'lm', modelId: 'missing-model' },
      ]),
      'writer-selfcheck': slot('gem', 'gemini-x'),
      'review-judge': slot('lm', 'qwen-off', [{ keyId: 'ghost', modelId: 'x' }]),
      dialogue: slot('lab', 'lab-model'),
    };
    expect(validateTaskSlotsLocal(config, slots)).toEqual([
      {
        path: 'taskModels.writer-draft.fallbacks[1]',
        keyId: 'cloud',
        modelId: 'big-cloud',
        reason: 'endpoint-not-loopback',
      },
      {
        path: 'taskModels.writer-draft.fallbacks[2]',
        keyId: 'lm',
        modelId: 'missing-model',
        reason: 'model-not-found',
      },
      {
        path: 'taskModels.writer-selfcheck',
        keyId: 'gem',
        modelId: 'gemini-x',
        reason: 'protocol-not-local',
      },
      {
        path: 'taskModels.review-judge',
        keyId: 'lm',
        modelId: 'qwen-off',
        reason: 'model-disabled',
      },
      {
        path: 'taskModels.review-judge.fallbacks[0]',
        keyId: 'ghost',
        modelId: 'x',
        reason: 'unknown-key',
      },
    ]);
  });
});

describe('local-model: hasEnabledLocalTextModel', () => {
  it('requires an enabled text model on a local non-decision connection', () => {
    expect(
      hasEnabledLocalTextModel({
        keys: [
          key({
            id: 'cloud',
            protocol: 'openai-compatible',
            baseUrl: 'https://api.example.com/v1',
            models: [{ id: 'big' }],
          }),
        ],
      }),
    ).toBe(false);
    expect(
      hasEnabledLocalTextModel({
        keys: [
          key({
            id: 'lm',
            protocol: 'openai-compatible',
            baseUrl: 'http://127.0.0.1:11434/v1',
            models: [{ id: 'qwen-off', enabled: false }],
          }),
        ],
      }),
    ).toBe(false);
    expect(
      hasEnabledLocalTextModel({
        keys: [
          key({
            id: 'lm',
            protocol: 'openai-compatible',
            baseUrl: 'http://127.0.0.1:11434/v1',
            models: [{ id: 'embed', capability: 'embedding' }],
          }),
        ],
      }),
    ).toBe(false);
    expect(
      hasEnabledLocalTextModel({
        keys: [
          key({
            id: 'lm',
            protocol: 'openai-compatible',
            baseUrl: 'http://127.0.0.1:11434/v1',
            models: [{ id: 'qwen-local' }],
          }),
          key({
            id: 'lab',
            protocol: 'anthropic-compatible',
            baseUrl: 'https://gateway.lan.example',
            localService: true,
            models: [{ id: 'lab-model' }],
          }),
        ],
      }),
    ).toBe(true);
  });
});

describe('model contract: connection-level localService field', () => {
  it('accepts localService on openai-compatible and anthropic-compatible entries (strict + save faces)', () => {
    const parsed = apiKeyEntrySchema.parse({ ...httpEntry, localService: true });
    expect(parsed.localService).toBe(true);
    const saveFace = modelConfigSaveSchema.parse({
      keys: [{ ...httpEntry, apiKey: '', localService: true }],
    });
    expect(saveFace.keys[0]?.localService).toBe(true);
    const anthropic = {
      ...httpEntry,
      id: 'k-anthropic',
      name: 'Local Anthropic',
      protocol: 'anthropic-compatible',
      baseUrl: 'https://gateway.lan.example',
      localService: true,
    };
    expect(apiKeyEntrySchema.parse(anthropic).localService).toBe(true);
  });

  it('allows keyless HTTP-compatible entries when localService is true or endpoint is loopback', () => {
    const remoteLocalNoKey = {
      id: 'k-lan-local',
      name: 'LAN Ollama',
      protocol: 'openai-compatible',
      baseUrl: 'http://192.168.1.50:11434/v1',
      localService: true,
      models: [{ id: 'qwen', alias: 'Qwen', capability: 'text', enabled: true }],
    };
    expect(apiKeyEntrySchema.safeParse(remoteLocalNoKey).success).toBe(true);
    expect(apiKeyEntrySchema.safeParse({ ...remoteLocalNoKey, apiKey: '' }).success).toBe(true);
    expect(modelConfigSaveSchema.safeParse({ keys: [remoteLocalNoKey] }).success).toBe(true);

    const loopbackNoKey = {
      id: 'k-loopback',
      name: 'Loopback Ollama',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:11434/v1',
      models: [{ id: 'qwen', alias: 'Qwen', capability: 'text', enabled: true }],
    };
    expect(apiKeyEntrySchema.safeParse(loopbackNoKey).success).toBe(true);
    expect(apiKeyEntrySchema.safeParse({ ...loopbackNoKey, apiKey: '' }).success).toBe(true);
    expect(modelConfigSaveSchema.safeParse({ keys: [loopbackNoKey] }).success).toBe(true);

    const remoteNoKey = {
      id: 'k-remote',
      name: 'Remote',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      models: [],
    };
    expect(apiKeyEntrySchema.safeParse(remoteNoKey).success).toBe(false);
    expect(apiKeyEntrySchema.safeParse({ ...remoteNoKey, apiKey: '' }).success).toBe(false);
    expect(modelConfigSaveSchema.safeParse({ keys: [remoteNoKey] }).success).toBe(false);
  });

  it('leaves localService absent for old configs (no materialized default)', () => {
    const parsed = apiKeyEntrySchema.parse(httpEntry);
    expect(parsed.localService).toBeUndefined();
    expect('localService' in parsed).toBe(false);
  });

  it('rejects localService on Google-native, ChatGPT-plan and CLI protocols', () => {
    const plan = {
      id: 'selected-plan',
      name: 'Selected plan',
      protocol: 'openai-chatgpt',
      localService: true,
      models: [{ id: 'gpt-plan', alias: 'Plan', capability: 'text', enabled: true }],
    };
    const planStrict = apiKeyEntrySchema.safeParse(plan);
    expect(planStrict.success).toBe(false);
    if (!planStrict.success) {
      expect(planStrict.error.issues.some((issue) => issue.path.join('.') === 'localService')).toBe(
        true,
      );
    }
    const planSave = modelConfigSaveSchema.safeParse({ keys: [{ ...plan, apiKey: '' }] });
    expect(planSave.success).toBe(false);
    if (!planSave.success) {
      expect(
        planSave.error.issues.some((issue) => issue.path.join('.') === 'keys.0.localService'),
      ).toBe(true);
    }

    const cli = {
      id: 'cli-fixture',
      name: 'CLI fixture',
      protocol: 'antigravity-cli',
      localService: true,
      cliExecutable: 'C:/fixture/cli.exe',
      models: [],
    };
    const cliStrict = apiKeyEntrySchema.safeParse(cli);
    expect(cliStrict.success).toBe(false);
    if (!cliStrict.success) {
      expect(cliStrict.error.issues.some((issue) => issue.path.join('.') === 'localService')).toBe(
        true,
      );
    }

    const google = {
      id: 'k-google',
      name: 'Google native',
      protocol: 'google-vertex',
      localService: false,
      google: {
        channel: 'vertex',
        identity: 'selected@example.invalid',
        project: 'selected-project',
        location: 'global',
        credentialRef: 'google-selected:00000000-0000-0000-0000-000000000001',
      },
      models: [{ id: 'gemini-x', alias: 'Gemini', capability: 'text', enabled: true }],
    };
    const googleStrict = apiKeyEntrySchema.safeParse(google);
    expect(googleStrict.success).toBe(false);
    if (!googleStrict.success) {
      expect(
        googleStrict.error.issues.some((issue) => issue.path.join('.') === 'localService'),
      ).toBe(true);
    }
  });
});

describe('creative-preferences contract: localModelOnly', () => {
  it('accepts the optional boolean project switch and keeps old documents unchanged', () => {
    const bare = creativePreferencesSchema.parse({});
    expect(bare.localModelOnly).toBeUndefined();
    expect('localModelOnly' in bare).toBe(false);
    expect(creativePreferencesSchema.parse({ localModelOnly: true }).localModelOnly).toBe(true);
    expect(creativePreferencesSchema.parse({ localModelOnly: false }).localModelOnly).toBe(false);
    expect(creativePreferencesSchema.safeParse({ localModelOnly: 'yes' }).success).toBe(false);
    expect(
      creativePreferencesSchema.parse({ outline_depth: 'chapter', localModelOnly: true }),
    ).toMatchObject({ outline_depth: 'chapter', localModelOnly: true });
  });
});

describe('IPC contract: taskPresets:set-local registry entry', () => {
  it('registers settings.setTaskPresetLocal → taskPresets:set-local without adding a top-level namespace', () => {
    const entry = IPC_CHANNEL_REGISTRY.find(
      (candidate) => candidate.preloadPath === 'settings.setTaskPresetLocal',
    );
    expect(entry).toMatchObject({
      topLevelKey: 'settings',
      channels: ['taskPresets:set-local'],
      transport: 'invoke',
      domain: 'config-preferences',
      risk: 'write',
      mainFrameOnly: true,
      origin: 'audited-wave-w3b',
    });
    expect(desktopIpcSchema.shape.channel.parse('taskPresets:set-local')).toBe(
      'taskPresets:set-local',
    );
    expect(PRELOAD_NAMESPACE_MEMBERS.settings).toContain('setTaskPresetLocal');
    expect(PRELOAD_TOP_LEVEL_KEYS.length).toBeLessThanOrEqual(PRELOAD_MAX_TOP_LEVEL_KEYS);
  });

  it('recognizes gpt-6* and o5..o9* reasoning models in the model registry', () => {
    expect(resolveModelInfo('gpt-6')).toMatchObject({ capability: 'text', thinking: 'gpt5' });
    expect(resolveModelInfo('gpt-6.1-sol')).toMatchObject({ capability: 'text', thinking: 'gpt5' });
    expect(resolveModelFamily('gpt-6.1-sol')).toBe('gpt');
    for (const id of ['o5', 'o5-mini', 'o6-preview', 'o7', 'o8-mini', 'o9']) {
      expect(resolveModelInfo(id), id).toMatchObject({ capability: 'text', thinking: 'openai-o' });
      expect(resolveModelFamily(id), id).toBe('o');
    }
  });

  it('keeps the preset mutation result contract additive (optional violations, new local-invalid code)', () => {
    const legacyFailure: TaskPresetMutationResult = { ok: false, error: 'not-found' };
    const localFailure: TaskPresetMutationResult = {
      ok: false,
      error: 'local-invalid',
      violations: [
        {
          path: 'taskModels.dialogue',
          keyId: 'cloud',
          modelId: 'big-cloud',
          reason: 'endpoint-not-loopback',
        },
      ],
    };
    const okResult: TaskPresetMutationResult = { ok: true };
    const legacySummary: TaskPresetSummary = { name: 'legacy', slotCount: 1, hasFallbacks: false };
    const localSummary: TaskPresetSummary = {
      name: 'local-group',
      slotCount: 10,
      hasFallbacks: true,
      local: true,
    };
    expect(legacyFailure.ok).toBe(false);
    expect(localFailure).toMatchObject({ ok: false, error: 'local-invalid' });
    expect(okResult.ok).toBe(true);
    expect(legacySummary.local).toBeUndefined();
    expect(localSummary.local).toBe(true);
  });
});
