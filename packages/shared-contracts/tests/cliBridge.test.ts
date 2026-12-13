import { describe, expect, it } from 'vitest';
import {
  chainModelSelectedSchema,
  piNativeJsonCompletionAllowanceSchema,
  apiKeyEntrySchema,
  modelConfigSaveSchema,
  cliCapabilitySchema,
  cliDiscoveryInputSchema,
  cliDiscoveryResultSchema,
  cliObservedBudgetSchema,
  formatCliBridgeConsentError,
  parseCliBridgeConsentError,
} from '../src';

const protocols = ['antigravity-cli', 'codex-cli', 'claude-code-cli'] as const;
describe('provider-neutral CLI contracts', () => {
  it('keeps original-image transport qualification separate from model vision and renderer discovery input', () => {
    const capabilities = {
      text: true,
      closureTools: true,
      streaming: true,
      structuredOutput: false,
      vision: true,
      toolIsolation: 'verified',
      dynamicTools: 'rebuild',
      roundLimit: 'provider',
      usage: 'turn',
      exactResume: false,
    };
    expect(cliCapabilitySchema.parse(capabilities)).not.toHaveProperty('nativeImageInput');
    for (const nativeImageInput of ['supported', 'unsupported', 'unverified']) {
      expect(cliCapabilitySchema.parse({ ...capabilities, nativeImageInput })).toMatchObject({
        vision: true,
        nativeImageInput,
      });
    }
    expect(
      cliCapabilitySchema.safeParse({ ...capabilities, nativeImageInput: 'available' }).success,
    ).toBe(false);
    expect(
      cliDiscoveryInputSchema.parse({ protocol: 'claude-code-cli', modelVision: true }),
    ).not.toHaveProperty('modelVision');
  });
  it('shares requested chain selection facts without accepting settings-derived identity or authentication claims', () => {
    const fact = {
      runId: 'actual-run',
      nodeId: 'draft-writer-agent',
      role: 'writer-draft',
      phase: 'writing',
      modelRef: { keyId: 'captured', modelId: 'route' },
      source: 'native-frozen-selection',
    };
    expect(chainModelSelectedSchema.parse(fact)).toEqual(fact);
    for (const invalid of [
      { ...fact, source: 'current-settings' },
      { ...fact, runId: '' },
      { ...fact, authenticated: true },
      { ...fact, reportedModelIds: ['unverified-weights'] },
    ])
      expect(chainModelSelectedSchema.safeParse(invalid).success).toBe(false);
  });
  it('limits native JSON completion proof to the two versioned callers, without caller-supplied round counts', () => {
    for (const source of ['decon-p1b-facts', 'reader-audit-json-repair'])
      expect(piNativeJsonCompletionAllowanceSchema.safeParse({ version: 1, source }).success).toBe(
        true,
      );
    for (const value of [
      { version: 2, source: 'decon-p1b-facts' },
      { version: 1, source: 'json' },
      { version: 1, source: 'reader-audit-json-repair', maxVisibleRounds: 3 },
    ])
      expect(piNativeJsonCompletionAllowanceSchema.safeParse(value).success).toBe(false);
  });
  it.each(protocols)('%s accepts only a CLI executable/config reference transport', (protocol) => {
    const base = {
      id: 'cli-fixture',
      name: 'CLI fixture',
      protocol,
      enabled: true,
      cliExecutable: 'C:/fixture/cli.exe',
      cliConfigRef: 'C:/fixture/auth-profile',
      models: [],
    };
    expect(apiKeyEntrySchema.safeParse(base).success).toBe(true);
    expect(
      apiKeyEntrySchema.safeParse({
        ...base,
        models: [
          {
            id: 'fixture-model',
            alias: 'Fixture',
            capability: 'text',
            enabled: true,
            defaults: { maxOutputTokens: 4096 },
          },
        ],
      }).success,
    ).toBe(true);
    expect(apiKeyEntrySchema.safeParse({ ...base, apiKey: 'fixture-secret' }).success).toBe(false);
    expect(
      apiKeyEntrySchema.safeParse({ ...base, baseUrl: 'https://example.invalid' }).success,
    ).toBe(false);
  });
  it.each(protocols)(
    '%s accepts an absent executable for automatic resolution without inventing a persisted path',
    (protocol) => {
      const automatic = {
        id: 'cli-fixture',
        name: 'CLI fixture',
        protocol,
        cliConfigRef: 'C:/fixture/auth-profile',
        models: [],
      };
      expect(apiKeyEntrySchema.parse(automatic)).toEqual(automatic);
      expect(
        modelConfigSaveSchema.parse({ keys: [{ ...automatic, apiKey: '' }] }).keys[0],
      ).not.toHaveProperty('cliExecutable');
      expect(
        apiKeyEntrySchema.parse({ ...automatic, cliExecutable: ' D:/fixture/custom.exe ' })
          .cliExecutable,
      ).toBe('D:/fixture/custom.exe');
      for (const cliExecutable of ['', '   ', null, 42]) {
        expect(apiKeyEntrySchema.safeParse({ ...automatic, cliExecutable }).success).toBe(false);
        expect(
          modelConfigSaveSchema.safeParse({ keys: [{ ...automatic, apiKey: '', cliExecutable }] })
            .success,
        ).toBe(false);
      }
      expect(apiKeyEntrySchema.safeParse({ ...automatic, apiKey: 'fixture-secret' }).success).toBe(
        false,
      );
      expect(
        apiKeyEntrySchema.safeParse({ ...automatic, baseUrl: 'https://example.invalid' }).success,
      ).toBe(false);
    },
  );
  it('rejects a CLI config reference on an HTTP transport', () => {
    expect(
      apiKeyEntrySchema.safeParse({
        id: 'http',
        name: 'HTTP',
        protocol: 'openai-compatible',
        enabled: true,
        apiKey: 'fixture',
        baseUrl: 'https://example.invalid',
        cliConfigRef: 'C:/fixture/profile',
        models: [],
      }).success,
    ).toBe(false);
  });
  it.each(protocols)(
    '%s retains its own consent error discriminator and encoded conflicts',
    (protocol) => {
      const view = {
        protocol,
        state: 'conflict' as const,
        conflicts: ['mcp(private/*)|中文;rule'],
      };
      expect(
        parseCliBridgeConsentError(`Error invoking handler: ${formatCliBridgeConsentError(view)}`),
      ).toEqual(view);
    },
  );
  it('exposes configured API identity without credentials or a model-readiness claim', () => {
    const configured = {
      protocol: 'claude-code-cli',
      status: 'catalog',
      checkedAt: 0,
      models: [],
      configurationSource: 'api-config',
      authenticationMethod: 'api-key',
      configurationEndpoint: 'https://gateway.example.invalid',
    };
    expect(cliDiscoveryResultSchema.parse(configured)).toEqual(configured);
    for (const endpoint of [
      'https://fixture-token@gateway.example.invalid',
      'https://gateway.example.invalid/path',
      'https://gateway.example.invalid?key=fixture',
      'https://gateway.example.invalid#secret',
    ]) {
      expect(
        cliDiscoveryResultSchema.safeParse({ ...configured, configurationEndpoint: endpoint })
          .success,
      ).toBe(false);
    }
  });
  it('requires a deadline and finite observable rounds without a claimed remote token upper bound', () => {
    expect(
      cliObservedBudgetSchema.safeParse({
        mode: 'cli-observed',
        deadlineMs: 123,
        maxVisibleRounds: 2,
        reservationTokens: 8,
        softTokenLimit: 64,
      }).success,
    ).toBe(true);
    expect(
      cliObservedBudgetSchema.safeParse({
        mode: 'cli-observed',
        deadlineMs: 123,
        maxVisibleRounds: Infinity,
        reservationTokens: 8,
      }).success,
    ).toBe(false);
    expect(
      cliObservedBudgetSchema.safeParse({
        mode: 'cli-observed',
        maxVisibleRounds: 2,
        reservationTokens: 8,
      }).success,
    ).toBe(false);
  });
});
