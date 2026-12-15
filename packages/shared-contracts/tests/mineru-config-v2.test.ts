import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  DEFAULT_DOC_PARSER_CONFIG,
  DEFAULT_DOC_PARSER_V2_SETTINGS,
  docParserConfigSchema,
  docParserV2SaveSchema,
  docParserV2ViewSchema,
  mineruLocalSettingsSchema,
  mineruOnlineSettingsSchema,
  researchConfigSaveKeySchema,
  researchConfigSaveSchema,
  type DocParserV2Save,
  type DocParserV2View,
  type ResearchConfigSave,
  type ResearchConfigView,
} from '../src/contracts/research';

const fingerprint = `sha256:${'a'.repeat(64)}`;
const settings = () => structuredClone(DEFAULT_DOC_PARSER_V2_SETTINGS);
const save = () => ({ version: 2 as const, expectedRevision: 'absent', ...settings() });
const view = () => ({
  version: 2 as const,
  revision: fingerprint,
  ...settings(),
  onlineApiKey: '' as const,
  onlineApiKeySet: false,
  keyProtection: 'available' as const,
  readiness: 'local-runtime-not-ready' as const,
});
const legacySave = {
  net: { proxyMode: 'system' },
  search: { jinaFallbackEnabled: false },
  docParser: {},
};

describe('MinerU v2 staged public configuration contract', () => {
  it('preserves existing empty legacy defaults and aggregate payload without adding v2', () => {
    expect(DEFAULT_DOC_PARSER_CONFIG).toEqual({});
    expect(docParserConfigSchema.parse({})).toEqual({});
    expect(researchConfigSaveSchema.parse(legacySave)).toEqual(legacySave);
    expect(researchConfigSaveSchema.parse(legacySave)).not.toHaveProperty('docParserV2');
    expectTypeOf<ResearchConfigSave['docParserV2']>().toEqualTypeOf<DocParserV2Save | undefined>();
    expectTypeOf<ResearchConfigView['docParserV2']>().toEqualTypeOf<DocParserV2View | undefined>();
  });
  it.each(['mineru', 'docling', 'custom'])(
    'keeps legacy %s raw main-only and refuses aggregate endpoint writes',
    (type) => {
      const legacy = { type, baseUrl: 'https://legacy.example/old/path?option=1' };
      expect(researchConfigSaveSchema.safeParse({ ...legacySave, docParser: legacy }).success).toBe(
        false,
      );
      expect(docParserConfigSchema.parse(legacy)).toEqual(legacy);
      expect(docParserConfigSchema.safeParse({ type }).success).toBe(false);
      expect(docParserConfigSchema.safeParse({ baseUrl: legacy.baseUrl }).success).toBe(false);
    },
  );
  it('exports settings-only defaults with no invented revision, protection or readiness', () => {
    expect(DEFAULT_DOC_PARSER_V2_SETTINGS).toEqual({
      mode: 'local',
      local: { tier: 'basic', ocrMode: 'auto' },
      online: {
        modelVersion: 'vlm',
        isOcr: false,
        enableFormula: true,
        enableTable: true,
        language: 'ch',
        allowAdultCloudUpload: false,
      },
    });
    expect(Object.keys(DEFAULT_DOC_PARSER_V2_SETTINGS).sort()).toEqual(['local', 'mode', 'online']);
    expect(docParserV2ViewSchema.safeParse(DEFAULT_DOC_PARSER_V2_SETTINGS).success).toBe(false);
    expect(docParserV2SaveSchema.safeParse(DEFAULT_DOC_PARSER_V2_SETTINGS).success).toBe(false);
    expect(
      docParserV2ViewSchema.parse({ ...view(), calibratedTiers: ['basic'] }).calibratedTiers,
    ).toEqual(['basic']);
  });
  it('keeps independent settings through explicit online/local mode changes and aggregate parsing', () => {
    const customized = {
      ...save(),
      local: { tier: 'advanced', ocrMode: 'ocr' },
      online: {
        modelVersion: 'pipeline',
        isOcr: true,
        enableFormula: false,
        enableTable: false,
        language: 'en-US',
      },
    };
    const online = docParserV2SaveSchema.parse({ ...customized, mode: 'online' });
    const local = docParserV2SaveSchema.parse({ ...online, mode: 'local' });
    expect(local.local).toEqual(customized.local);
    expect(local.online).toEqual({ ...customized.online, allowAdultCloudUpload: false });
    expect(
      researchConfigSaveSchema.parse({ ...legacySave, docParserV2: online }).docParserV2,
    ).toEqual(online);
    expect(docParserV2SaveSchema.parse(save())).not.toHaveProperty('onlineApiKey');
  });
  it.each(['flash', 'basic', 'standard', 'advanced'])(
    'accepts local tier %s without claiming hardware readiness',
    (tier) => {
      expect(mineruLocalSettingsSchema.parse({ tier, ocrMode: 'txt' })).toEqual({
        tier,
        ocrMode: 'txt',
      });
    },
  );
  it.each(['mode', 'local', 'online', 'version', 'expectedRevision'])(
    'requires explicit save field %s',
    (field) => {
      const input: Record<string, unknown> = save();
      delete input[field];
      expect(docParserV2SaveSchema.safeParse(input).success).toBe(false);
    },
  );
  it.each(['sync', '', null, 2])('refuses unsupported mode %s', (mode) => {
    expect(docParserV2SaveSchema.safeParse({ ...save(), mode }).success).toBe(false);
  });
  it.each(['', ' ', 'a'.repeat(33), 'ch\n', 'ch\r', 'ch\t', '中文', 'en/us', 'en us', null])(
    'rejects invalid language %#',
    (language) => {
      expect(mineruOnlineSettingsSchema.safeParse({ ...settings().online, language }).success).toBe(
        false,
      );
    },
  );
  it.each(['a', 'a'.repeat(32), 'zh-CN', 'auto_1'])(
    'accepts bounded language syntax %s',
    (language) => {
      expect(mineruOnlineSettingsSchema.parse({ ...settings().online, language }).language).toBe(
        language,
      );
    },
  );
  it.each(['', '   ', null, 'secret-token', '  secret-token  ', 'k'.repeat(8192)])(
    'reuses retain/clear/replace sentinel %#',
    (onlineApiKey) => {
      expect(researchConfigSaveKeySchema.safeParse(onlineApiKey).success).toBe(true);
      const parsed = docParserV2SaveSchema.parse({ ...save(), onlineApiKey });
      expect(parsed.onlineApiKey).toBe(
        typeof onlineApiKey === 'string' ? onlineApiKey.trim() : null,
      );
    },
  );
  it('bounds the replacement after trimming and keeps legacy search-key parsing untouched', () => {
    expect(
      docParserV2SaveSchema.parse({ ...save(), onlineApiKey: ` ${'k'.repeat(8192)} ` })
        .onlineApiKey,
    ).toHaveLength(8192);
    const oldKey = ' legacy value\n';
    expect(
      researchConfigSaveSchema.parse({
        ...legacySave,
        search: { ...legacySave.search, tavilyApiKey: oldKey },
      }).search.tavilyApiKey,
    ).toBe(oldKey);
  });
  it.each([
    'x'.repeat(8193),
    'key with space',
    'key\n',
    '\rkey',
    '\t',
    'key\u0000',
    'key\u007f',
    'key\u0085',
    'clé',
    123,
    true,
    {},
  ])('rejects malformed replacement without a provider prefix rule %#', (onlineApiKey) => {
    expect(docParserV2SaveSchema.safeParse({ ...save(), onlineApiKey }).success).toBe(false);
  });
  it.each(['absent', fingerprint])('accepts exact revision %s', (expectedRevision) => {
    expect(docParserV2SaveSchema.parse({ ...save(), expectedRevision }).expectedRevision).toBe(
      expectedRevision,
    );
  });
  it.each([
    '',
    'ABSENT',
    ' absent',
    `${fingerprint}\n`,
    `sha256:${'A'.repeat(64)}`,
    `sha256:${'a'.repeat(63)}`,
    'a'.repeat(64),
    null,
    1,
  ])('rejects malformed revision %#', (expectedRevision) => {
    expect(docParserV2SaveSchema.safeParse({ ...save(), expectedRevision }).success).toBe(false);
    expect(docParserV2ViewSchema.safeParse({ ...view(), revision: expectedRevision }).success).toBe(
      false,
    );
  });
  it('binds migration input to exact fingerprint and decision without accepting URL authority', () => {
    const migration = { expectedLegacyFingerprint: fingerprint, decision: 'replace-with-mineru' };
    expect(docParserV2SaveSchema.parse({ ...save(), migration }).migration).toEqual(migration);
    for (const invalid of [
      { ...migration, expectedLegacyFingerprint: 'absent' },
      { ...migration, decision: 'automatic' },
      { ...migration, baseUrl: 'https://legacy.example' },
      { decision: migration.decision },
    ]) {
      expect(docParserV2SaveSchema.safeParse({ ...save(), migration: invalid }).success).toBe(
        false,
      );
    }
  });
  it.each(['https://legacy.example', 'http://localhost:8000', 'http://[::1]:8000'])(
    'accepts only sanitized canonical migration origin %s',
    (legacyEndpointDisplay) => {
      const migration = {
        state: 'required',
        legacyKind: 'mineru',
        legacyEndpointDisplay,
        legacyFingerprint: fingerprint,
      };
      expect(
        docParserV2ViewSchema.parse({ ...view(), readiness: 'migration-required', migration })
          .migration,
      ).toEqual(migration);
    },
  );
  it.each([
    'https://user:secret@legacy.example',
    'https://legacy.example/path',
    'https://legacy.example?key=secret',
    'https://legacy.example#secret',
    'https://legacy.example/',
    'file:///private',
    'not-a-url',
    'https://legacy.example\n',
  ])('rejects unsanitized migration display %#', (legacyEndpointDisplay) => {
    expect(
      docParserV2ViewSchema.safeParse({
        ...view(),
        readiness: 'migration-required',
        migration: {
          state: 'required',
          legacyKind: 'custom',
          legacyEndpointDisplay,
          legacyFingerprint: fingerprint,
        },
      }).success,
    ).toBe(false);
  });
  it('refuses missing, contradictory and extended migration views', () => {
    const migration = {
      state: 'required',
      legacyKind: 'docling',
      legacyEndpointDisplay: 'https://legacy.example',
      legacyFingerprint: fingerprint,
    };
    expect(
      docParserV2ViewSchema.safeParse({ ...view(), readiness: 'migration-required' }).success,
    ).toBe(false);
    expect(docParserV2ViewSchema.safeParse({ ...view(), migration }).success).toBe(false);
    expect(
      docParserV2ViewSchema.safeParse({
        ...view(),
        readiness: 'migration-required',
        migration: { ...migration, legacyBaseUrl: 'secret' },
      }).success,
    ).toBe(false);
  });
  it('allows truthful masked unreadable-key status without converting it to missing', () => {
    const actualView = {
      ...view(),
      mode: 'online',
      onlineApiKeySet: true,
      keyProtection: 'unreadable',
      readiness: 'online-key-unreadable',
    };
    expect(docParserV2ViewSchema.parse(actualView)).toEqual(actualView);
  });
  it.each(['secret', null, undefined])(
    'forbids nonempty or missing public key %#',
    (onlineApiKey) => {
      expect(docParserV2ViewSchema.safeParse({ ...view(), onlineApiKey }).success).toBe(false);
    },
  );
  it.each([
    'onlineApiKeyEncrypted',
    'credentialGeneration',
    'runtimePath',
    'capture',
    'authority',
    'baseUrl',
  ])('refuses private/unknown public and writable field %s', (field) => {
    expect(docParserV2ViewSchema.safeParse({ ...view(), [field]: 'private' }).success).toBe(false);
    expect(docParserV2SaveSchema.safeParse({ ...save(), [field]: 'private' }).success).toBe(false);
    expect(
      docParserV2ViewSchema.safeParse({
        ...view(),
        local: { ...settings().local, [field]: 'private' },
      }).success,
    ).toBe(false);
    expect(
      docParserV2SaveSchema.safeParse({
        ...save(),
        online: { ...settings().online, [field]: 'private' },
      }).success,
    ).toBe(false);
  });
});
