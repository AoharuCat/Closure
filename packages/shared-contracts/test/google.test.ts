import { describe, expect, it } from 'vitest';
import {
  apiKeyEntrySchema,
  modelConfigSaveSchema,
  googleConnectionSchema,
  googleEntitlementStatus,
  GOOGLE_SAFETY_CATEGORIES,
  googleCredentialSelectionSchema,
  googleCredentialViewSchema,
} from '../src/index';

const models = [
  { id: 'gemini-3.1-pro-preview', alias: 'Gemini', capability: 'text', enabled: true },
];
const vertex = {
  id: 'selected',
  name: 'Selected Vertex',
  protocol: 'google-vertex',
  google: {
    channel: 'vertex',
    identity: 'selected@example.invalid',
    project: 'selected-project',
    location: 'global',
    credentialRef: 'google-selected:00000000-0000-0000-0000-000000000001',
  },
  models,
};

describe('D4 selected native plan persistence contract', () => {
  const plan = {
    id: 'selected-plan',
    name: 'Selected plan',
    protocol: 'openai-chatgpt',
    models: [{ id: 'gpt-6.1-sol', alias: 'Plan', capability: 'text', enabled: true }],
  };
  it('accepts only nonsecret model references and the empty renderer redaction sentinel without granting Main registration', () => {
    expect(apiKeyEntrySchema.parse(plan)).toMatchObject(plan);
    expect(modelConfigSaveSchema.parse({ keys: [{ ...plan, apiKey: '' }] }).keys[0]).toMatchObject({
      ...plan,
      apiKey: '',
    });
  });
  it('accepts valid timeoutSeconds on openai-chatgpt while refusing illegal values and API/CLI transport fields', () => {
    expect(apiKeyEntrySchema.parse({ ...plan, timeoutSeconds: 60 }).timeoutSeconds).toBe(60);
    expect(
      modelConfigSaveSchema.parse({ keys: [{ ...plan, timeoutSeconds: 300 }] }).keys[0]
        ?.timeoutSeconds,
    ).toBe(300);
    for (const invalid of [0, -1, 1.5, 86_401]) {
      expect(apiKeyEntrySchema.safeParse({ ...plan, timeoutSeconds: invalid }).success).toBe(false);
      expect(
        modelConfigSaveSchema.safeParse({ keys: [{ ...plan, timeoutSeconds: invalid }] }).success,
      ).toBe(false);
    }
    for (const fields of [
      { baseUrl: 'https://api.example.invalid/v1' },
      { apiKey: 'Bearer synthetic-plan-token' },
      { customHeaders: { Authorization: 'Bearer synthetic-plan-token' } },
      { cliExecutable: 'not-a-native-registration' },
      { cliConfigRef: 'not-a-native-registration' },
      { clientIdentity: 'closure' },
      { streamingDisabled: true },
      { verifySsl: true },
      { google: vertex.google },
    ]) {
      expect(apiKeyEntrySchema.safeParse({ ...plan, ...fields }).success).toBe(false);
      expect(modelConfigSaveSchema.safeParse({ keys: [{ ...plan, ...fields }] }).success).toBe(
        false,
      );
    }
  });
});
describe('Google native channel contract', () => {
  it('requires explicit ADC target selection and rejects secret or verified-principal claims in the renderer view', () => {
    const selection = {
      identity: 'unverified label',
      project: 'selected-project',
      location: 'global',
    };
    expect(googleCredentialSelectionSchema.parse(selection)).toEqual(selection);
    expect(googleCredentialSelectionSchema.safeParse({ ...selection, location: '' }).success).toBe(
      false,
    );
    const view = {
      ...selection,
      credentialRef: vertex.google.credentialRef,
      sourceType: 'authorized_user',
      principal: 'unknown',
      quotaProject: 'unknown',
      billingProject: 'unknown',
    };
    expect(googleCredentialViewSchema.parse(view)).toEqual(view);
    for (const extra of [
      { accessToken: 'synthetic-secret' },
      { refresh_token: 'synthetic-refresh' },
      { sourcePath: 'not-public' },
      { principal: 'email-is-not-evidence@example.invalid' },
    ])
      expect(googleCredentialViewSchema.safeParse({ ...view, ...extra }).success).toBe(false);
  });
  it('allows an explicit Vertex reference without a renderer token or ordinary API-key field', () => {
    expect(apiKeyEntrySchema.parse(vertex)).toMatchObject(vertex);
    expect(modelConfigSaveSchema.parse({ keys: [vertex] }).keys[0]).not.toHaveProperty('apiKey');
    expect(
      modelConfigSaveSchema.safeParse({ keys: [{ ...vertex, apiKey: 'Bearer synthetic-token' }] })
        .success,
    ).toBe(false);
    expect(
      googleConnectionSchema.safeParse({ ...vertex.google, accessToken: 'synthetic-token' })
        .success,
    ).toBe(false);
  });
  it('keeps Developer API keys separate from Studio webpage qualification', () => {
    const developer = {
      ...vertex,
      protocol: 'google-generative-ai',
      apiKey: 'synthetic-api-key',
      google: { channel: 'gemini-developer', identity: 'developer@example.invalid' },
    };
    expect(apiKeyEntrySchema.parse(developer)).toMatchObject(developer);
    expect(
      modelConfigSaveSchema.safeParse({
        keys: [
          { ...developer, google: { channel: 'studio-web', identity: 'web@example.invalid' } },
        ],
      }).success,
    ).toBe(false);
    expect(googleEntitlementStatus('gemini-developer').source).toContain('API key');
    for (const channel of ['antigravity', 'gemini-developer', 'vertex', 'studio-web'] as const)
      expect(googleEntitlementStatus(channel)).toMatchObject({
        balance: 'unknown',
        scope: 'unknown',
        tier: 'unknown',
        expiresAt: 'unknown',
      });
  });
  it('requires all categories and rejects an unsupported category/threshold', () => {
    const safety = Object.fromEntries(
      GOOGLE_SAFETY_CATEGORIES.map((category) => [category, 'OFF']),
    );
    expect(googleConnectionSchema.parse({ ...vertex.google, safety })).toHaveProperty(
      'safety',
      safety,
    );
    expect(
      googleConnectionSchema.safeParse({
        ...vertex.google,
        safety: { HARM_CATEGORY_HARASSMENT: 'OFF' },
      }).success,
    ).toBe(false);
    expect(
      googleConnectionSchema.safeParse({
        ...vertex.google,
        safety: { ...safety, HARM_CATEGORY_UNKNOWN: 'OFF' },
      }).success,
    ).toBe(false);
    expect(
      googleConnectionSchema.safeParse({
        ...vertex.google,
        safety: { ...safety, HARM_CATEGORY_HARASSMENT: 'off' },
      }).success,
    ).toBe(false);
  });
  it('rejects Google auth header overrides and channel data attached to a CLI', () => {
    expect(
      modelConfigSaveSchema.safeParse({
        keys: [{ ...vertex, customHeaders: { Authorization: 'Bearer synthetic-token' } }],
      }).success,
    ).toBe(false);
    expect(
      modelConfigSaveSchema.safeParse({ keys: [{ ...vertex, protocol: 'antigravity-cli' }] })
        .success,
    ).toBe(false);
  });
});
