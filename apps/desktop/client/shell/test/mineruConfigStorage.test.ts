import { spawnSync } from 'node:child_process';
// Wrap the real primitive exports in a mutable Vitest namespace for release fault injection.
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
}));
/**
 * Research settings IPC wiring tests (Story 3.6 WP10, design D14).
 *
 * The sidecar IO + probe/canary kernels run REAL (via _setModelConfigDirForTest,
 * mirror modelConfigIpc.test.ts); only electron, the configIpc db-imports, the
 * logger, and the two probe kernels are module-mocked (their own logic is
 * covered by docParserConfig.test.ts / visionAnalysis.test.ts). Locks:
 *
 * - load REDACTS search API keys ('' + `*Set` booleans) — the renderer must
 *   never see key material, even after a save with real keys.
 * - save treats '' / undefined keys as keep-existing (the writeModelConfig
 *   sentinel) — a redacted round-trip save must not wipe stored keys.
 * - save schema refines reject: `custom` proxy without proxyUrl, docParser
 *   type without baseUrl (invariant violations go the throw route, 模式 B).
 * - wiki site overrides round-trip through the aggregate + read-only presets.
 * - the two probe channels forward to the kernels with the settings-page
 *   semantics (doc probe force=true; canary takes the ref verbatim).
 */
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import { DEFAULT_DOC_PARSER_V2_SETTINGS, type DocParserV2Save } from '@closure/shared-contracts';
import {
  _resetSelfHostedOriginRegistrationForTest,
  captureDocumentParserConfig,
  documentParserSnapshotSelfHostedToken,
  prepareDocParserConfigWrite,
  probeSelfHostedMineruHealth,
  readDocParserConfig,
  readDocParserV2View,
  resetDocParserProbe,
  writeDocParserConfig,
} from '../main/research/docParserConfigV2';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  handle,
  safeStorage,
  setProxy,
  reindexAll,
  reindexAllCraft,
  reindexAssetCards,
  reindexAllSettingMd,
  getProjectById,
  getProject,
  getDb,
  warn,
  info,
  probeDocParser,
  canaryProbeVision,
  getSenderWatchedProjectDir,
  resolveOrdinaryRunPlan,
} = vi.hoisted(() => ({
  handle: vi.fn(),
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
  setProxy: vi.fn().mockResolvedValue(undefined),
  reindexAll: vi.fn(),
  reindexAllCraft: vi.fn(),
  reindexAssetCards: vi.fn(),
  reindexAllSettingMd: vi.fn(),
  getProjectById: vi.fn(),
  getProject: vi.fn(),
  getDb: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  probeDocParser: vi.fn(),
  canaryProbeVision: vi.fn(),
  getSenderWatchedProjectDir: vi.fn(() => '/pure/canary-project'),
  resolveOrdinaryRunPlan: vi.fn(() => ({ planId: 'fixture-finite-plan' })),
}));

vi.mock('electron', () => ({
  ipcMain: { handle },
  safeStorage,
  session: {
    defaultSession: { setProxy: vi.fn() },
    // P2: applyResearchProxy (via writeResearchNetConfig on the save path)
    // instantiates the research partition session.
    fromPartition: vi.fn(() => ({
      setProxy: vi.fn().mockResolvedValue(undefined),
      webRequest: { onBeforeRequest: vi.fn() },
    })),
  },
  net: { fetch: vi.fn() },
  app: { getPath: vi.fn(() => '/home') },
  dialog: {},
  clipboard: {},
  nativeImage: {},
  BrowserWindow: vi.fn(),
}));
vi.mock('../main/db/closureIndexer', () => ({ reindexAll }));
vi.mock('../main/db/closureCraftIndexer', () => ({ reindexAllCraft }));
vi.mock('../main/db/assetCardsIndexer', () => ({ reindexAssetCards }));
vi.mock('../main/db/settingMdIndexer', () => ({ reindexAllSettingMd }));
vi.mock('../main/db/projectRepository', () => ({ getProjectById, getProject }));
vi.mock('../main/db/index', () => ({ getDb }));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn, info }) }));
// The doc-parser sidecar IO (read/write) stays REAL so the aggregate round-trip
// exercises it; only the network probe kernel is stubbed (its own logic lives
// in docParserConfig.test.ts).
vi.mock('../main/research/docParserConfigV2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/research/docParserConfigV2')>();
  return { ...actual, probeDocParser };
});
vi.mock('../main/research/visionAnalysis', () => ({ canaryProbeVision }));
vi.mock('../main/ipc/projectIpc', () => ({ getSenderWatchedProjectDir }));
vi.mock('../main/core/pathGuard', () => ({ assertSafePath: vi.fn() }));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({ resolveOrdinaryRunPlan }));

import { _setModelConfigDirForTest } from '../main/ipc/configIpc';

let TEST_MODEL_DIR: string;

beforeEach(() => {
  vi.clearAllMocks();
  TEST_MODEL_DIR = mkdtempSync(path.join(os.tmpdir(), 'mineru-storage-'));
  _setModelConfigDirForTest(TEST_MODEL_DIR);
  safeStorage.isEncryptionAvailable.mockReturnValue(true);
  safeStorage.getSelectedStorageBackend.mockReturnValue('gnome_libsecret');
  safeStorage.encryptString.mockImplementation((value: string) => Buffer.from(`v10${value}`));
  safeStorage.decryptString.mockImplementation((value: Buffer) => value.toString().slice(3));
});
afterEach(() => {
  _setModelConfigDirForTest(null);
  _resetSelfHostedOriginRegistrationForTest();
  resetDocParserProbe();
});
const file = () => path.join(TEST_MODEL_DIR, 'doc-parser.yaml');
const bytes = () => readFileSync(file(), 'utf8');
function save(overrides: Partial<DocParserV2Save> = {}) {
  const value: DocParserV2Save = {
    version: 2,
    expectedRevision: readDocParserV2View().revision,
    ...DEFAULT_DOC_PARSER_V2_SETTINGS,
    ...overrides,
  };
  const prepared = prepareDocParserConfigWrite({ v2: value });
  try {
    prepared.commit();
  } finally {
    prepared.release();
  }
}

describe('MinerU actual sidecar storage (OS codec transport is a fixture)', () => {
  it('does not write on absent load and defaults local without runtime claims', () => {
    expect(readDocParserV2View()).toMatchObject({
      revision: 'absent',
      mode: 'local',
      readiness: 'local-runtime-not-ready',
      onlineApiKey: '',
      onlineApiKeySet: false,
    });
    expect(existsSync(file())).toBe(false);
  });
  it('round trips both independent settings and reopens from the actual file', () => {
    save({
      mode: 'online',
      local: { tier: 'advanced', ocrMode: 'ocr' },
      online: {
        modelVersion: 'pipeline',
        isOcr: true,
        enableFormula: false,
        enableTable: false,
        language: 'en',
        allowAdultCloudUpload: false,
      },
    });
    expect(readDocParserV2View()).toMatchObject({
      mode: 'online',
      local: { tier: 'advanced', ocrMode: 'ocr' },
      online: { language: 'en', enableTable: false },
      readiness: 'online-key-missing',
    });
    _setModelConfigDirForTest(null);
    _setModelConfigDirForTest(TEST_MODEL_DIR);
    expect(readDocParserV2View().mode).toBe('online');
  });
  it('retains exact bytes and generation on a semantic no-op, including comments', () => {
    save({ onlineApiKey: 'fixture-secret' });
    writeFileSync(file(), bytes() + '# retained annotation\n');
    const original = bytes();
    save();
    expect(bytes()).toBe(original);
    expect(safeStorage.decryptString).toHaveBeenCalled();
  });
  it('retains opaque encrypted bytes without a decrypt or encrypt requirement', () => {
    save({ onlineApiKey: 'fixture-secret' });
    const original = bytes();
    safeStorage.isEncryptionAvailable.mockReturnValue(false);
    safeStorage.encryptString.mockClear();
    safeStorage.decryptString.mockClear();
    const prepared = prepareDocParserConfigWrite({
      v2: {
        version: 2,
        expectedRevision: readDocParserV2View().revision,
        ...DEFAULT_DOC_PARSER_V2_SETTINGS,
        onlineApiKey: '',
      },
    });
    prepared.commit();
    prepared.release();
    expect(bytes()).toBe(original);
    expect(safeStorage.encryptString).not.toHaveBeenCalled();
    expect(safeStorage.decryptString).not.toHaveBeenCalled();
  });
  it('rotates generation for each replacement and actual clear, not a missing-key clear', () => {
    save({ onlineApiKey: 'fixture-secret' });
    const first = bytes();
    save({ onlineApiKey: 'fixture-secret' });
    expect(bytes()).not.toBe(first);
    const second = bytes();
    save({ onlineApiKey: null });
    const clear = bytes();
    expect(clear).not.toContain('onlineApiKeyEncrypted');
    expect(clear).not.toBe(second);
    save({ onlineApiKey: null });
    expect(bytes()).toBe(clear);
    expect(readDocParserV2View().onlineApiKeySet).toBe(false);
  });
  it('masks a readable online key and reports only local configuration usability', () => {
    save({ mode: 'online', onlineApiKey: 'fixture-secret' });
    const view = readDocParserV2View();
    expect(view).toMatchObject({ readiness: 'ready', onlineApiKey: '', onlineApiKeySet: true });
    expect(JSON.stringify(view)).not.toMatch(/fixture-secret|djEw|onlineCredentialGeneration/);
    expect(probeDocParser).not.toHaveBeenCalled();
    expect(canaryProbeVision).not.toHaveBeenCalled();
  });
  it('preserves ciphertext presence when protection becomes unavailable', () => {
    save({ mode: 'online', onlineApiKey: 'fixture-secret' });
    safeStorage.isEncryptionAvailable.mockReturnValue(false);
    expect(readDocParserV2View()).toMatchObject({
      readiness: 'online-key-unreadable',
      keyProtection: 'unavailable',
      onlineApiKeySet: true,
    });
  });
  it('reports unreadable encrypted format without disclosing or erasing it', () => {
    save({ mode: 'online', onlineApiKey: 'fixture-secret' });
    writeFileSync(
      file(),
      bytes().replace(/onlineApiKeyEncrypted:.*\n/, 'onlineApiKeyEncrypted: "malformed"\n'),
    );
    const original = bytes();
    expect(readDocParserV2View()).toMatchObject({
      readiness: 'online-key-unreadable',
      keyProtection: 'unreadable',
      onlineApiKeySet: true,
    });
    expect(bytes()).toBe(original);
  });
  it('sanitizes encryption failures and releases ownership without a write', () => {
    safeStorage.encryptString.mockImplementation(() => {
      throw new Error('OS fixture-secret C:/private');
    });
    try {
      save({ onlineApiKey: 'fixture-secret' });
      throw new Error('expected refusal');
    } catch (error) {
      expect(String(error)).toBe(
        'MineruConfigError: MinerU credential protection is unavailable or unreadable.',
      );
      expect((error as Error).cause).toBeUndefined();
    }
    expect(existsSync(file())).toBe(false);
    expect(existsSync(file() + '.lock')).toBe(false);
  });
  it('permits independent local saves without available key protection', () => {
    safeStorage.isEncryptionAvailable.mockReturnValue(false);
    save();
    expect(readDocParserV2View().readiness).toBe('local-runtime-not-ready');
    expect(() => save({ onlineApiKey: 'fixture-secret' })).toThrow('protection');
  });
  it('rejects a stale exact-byte basis, even if only a comment changed', () => {
    save();
    const expectedRevision = readDocParserV2View().revision;
    writeFileSync(file(), bytes() + '# changed\n');
    const original = bytes();
    expect(() => save({ expectedRevision })).toThrow('changed');
    expect(bytes()).toBe(original);
  });
  it('allows the same exact byte basis again after an external exact-byte restoration', () => {
    save();
    const original = bytes();
    const expectedRevision = readDocParserV2View().revision;
    writeFileSync(file(), original + '# change\n');
    writeFileSync(file(), original);
    save({ expectedRevision, mode: 'online' });
    expect(readDocParserV2View().mode).toBe('online');
  });
  it('holds a real exclusive lock across preflight and commit and old writers cooperate', () => {
    const prepared = prepareDocParserConfigWrite({
      v2: { version: 2, expectedRevision: 'absent', ...DEFAULT_DOC_PARSER_V2_SETTINGS },
    });
    expect(() => save()).toThrow('busy');
    expect(() => writeDocParserConfig({})).toThrow('busy');
    prepared.commit();
    prepared.release();
    save();
    expect(existsSync(file() + '.lock')).toBe(false);
  });
  it('refuses a crashed actual writer lock without stealing or retrying it', () => {
    const child = spawnSync(
      process.execPath,
      ['-e', "require('node:fs').openSync(process.argv[1], 'wx')", file() + '.lock'],
      { env: process.env, windowsHide: true },
    );
    expect(child.status).toBe(0);
    expect(() => save()).toThrow('busy');
    expect(existsSync(file() + '.lock')).toBe(true);
  });
  it('detects an observable uncooperative edit before commit without overwriting it', () => {
    const prepared = prepareDocParserConfigWrite({
      v2: { version: 2, expectedRevision: 'absent', ...DEFAULT_DOC_PARSER_V2_SETTINGS },
    });
    writeFileSync(file(), '# external editor\n');
    try {
      expect(() => prepared.commit()).toThrow('changed');
      expect(bytes()).toBe('# external editor\n');
    } finally {
      prepared.release();
    }
  });
  it.each(['mineru', 'docling', 'custom'] as const)(
    'requires explicit fingerprint migration of %s and keeps private compatibility metadata',
    (type) => {
      writeDocParserConfig({
        type,
        baseUrl: 'https://user:password@legacy.test/private?key=value#fragment',
      });
      const original = bytes();
      const view = readDocParserV2View();
      expect(view).toMatchObject({
        readiness: 'migration-required',
        migration: { legacyKind: type, legacyEndpointDisplay: 'https://legacy.test' },
      });
      expect(JSON.stringify(view)).not.toMatch(/password|private|value|fragment/);
      expect(() => save()).toThrow('migration');
      expect(bytes()).toBe(original);
      save({
        migration: {
          decision: 'replace-with-mineru',
          expectedLegacyFingerprint: view.migration!.legacyFingerprint,
        },
      });
      expect(readDocParserConfig()).toEqual({
        type,
        baseUrl: 'https://user:password@legacy.test/private?key=value#fragment',
      });
      expect(readDocParserV2View().readiness).toBe('local-runtime-not-ready');
    },
  );
  it('refuses mismatched migration fingerprint before a write', () => {
    writeDocParserConfig({ type: 'mineru', baseUrl: 'http://localhost:8000' });
    const original = bytes();
    expect(() =>
      save({
        migration: {
          decision: 'replace-with-mineru',
          expectedLegacyFingerprint: 'sha256:' + '0'.repeat(64),
        },
      }),
    ).toThrow('migration');
    expect(bytes()).toBe(original);
  });
  it('legacy blank or matching saves preserve v2 bytes; conflicting pairs refuse', () => {
    writeDocParserConfig({ type: 'docling', baseUrl: 'https://legacy.test' });
    const migration = readDocParserV2View().migration!;
    save({
      migration: {
        expectedLegacyFingerprint: migration.legacyFingerprint,
        decision: 'replace-with-mineru',
      },
    });
    const original = bytes();
    writeDocParserConfig({});
    writeDocParserConfig({ type: 'docling', baseUrl: 'https://legacy.test' });
    expect(bytes()).toBe(original);
    expect(() => writeDocParserConfig({ type: 'custom', baseUrl: 'https://other.test' })).toThrow(
      'migration',
    );
  });
  it.each(['', '# empty legacy\n'])(
    'accepts an empty legacy sidecar without a migration token: %j',
    (value) => {
      writeFileSync(file(), value);
      expect(readDocParserV2View().readiness).toBe('local-runtime-not-ready');
      save();
      expect(bytes()).toContain('version: 2');
    },
  );
  it.each([
    'type: custom\nbaseUrl: ftp://legacy.test/private\n',
    'not yaml',
    'version: 9\nmode: online\n',
    'type: mineru\n',
    'version: 2\nversion: 2\n',
    'x'.repeat(65_537),
  ])('protects invalid bytes and supports exact-revision recovery case %#', (value) => {
    writeFileSync(file(), value);
    const view = readDocParserV2View();
    expect(view.readiness).toBe('config-invalid');
    expect(view.migration).toBeUndefined();
    expect(view.revision).toMatch(/^sha256:/);
    expect(readDocParserConfig()).toEqual({});
    expect(bytes()).toBe(value);
    writeDocParserConfig({});
    expect(bytes()).toBe(value);
    expect(() =>
      writeDocParserConfig({ type: 'mineru', baseUrl: 'https://different.test' }),
    ).toThrow('migration');
    expect(bytes()).toBe(value);
    expect(() => save({ expectedRevision: 'absent' })).toThrow('changed');
    save({ expectedRevision: view.revision, onlineApiKey: null });
    expect(readDocParserV2View().readiness).toBe('local-runtime-not-ready');
  });
  it('bounds and validates input before lock acquisition without echoing secrets', () => {
    expect(() => save({ onlineApiKey: 'secret\nleak' })).toThrow('invalid');
    expect(existsSync(file() + '.lock')).toBe(false);
  });
});

it('invalid opaque credentials require explicit clear/replacement, and clear works with unavailable protection', () => {
  save({ onlineApiKey: 'fixture-secret' });
  writeFileSync(file(), bytes().replace('version: 2', 'version: 9'));
  const original = bytes();
  const view = readDocParserV2View();
  expect(view).toMatchObject({
    readiness: 'config-invalid',
    onlineApiKeySet: true,
    onlineApiKey: '',
  });
  expect(() => save({ expectedRevision: view.revision })).toThrow('invalid');
  expect(bytes()).toBe(original);
  safeStorage.isEncryptionAvailable.mockReturnValue(false);
  safeStorage.encryptString.mockClear();
  safeStorage.decryptString.mockClear();
  save({ expectedRevision: view.revision, onlineApiKey: null });
  expect(readDocParserV2View()).toMatchObject({
    readiness: 'local-runtime-not-ready',
    onlineApiKeySet: false,
  });
  expect(safeStorage.encryptString).not.toHaveBeenCalled();
  expect(safeStorage.decryptString).not.toHaveBeenCalled();
});

it('direct absent legacy writer refuses a new unsupported non-HTTP pair without creating a sidecar', () => {
  expect(() => writeDocParserConfig({ type: 'custom', baseUrl: 'ftp://unsupported.test' })).toThrow(
    'invalid',
  );
  expect(existsSync(file())).toBe(false);
});

it('retains validated direct mutation and clear behavior within a supported legacy state', () => {
  writeDocParserConfig({ type: 'mineru', baseUrl: 'http://localhost:8000' });
  writeDocParserConfig({ type: 'docling', baseUrl: 'https://replacement.test' });
  expect(readDocParserConfig()).toEqual({ type: 'docling', baseUrl: 'https://replacement.test' });
  writeDocParserConfig({});
  expect(readDocParserConfig()).toEqual({});
  expect(readDocParserV2View().readiness).toBe('local-runtime-not-ready');
});

// CR132: ambiguous framing/UTF-8/size cannot certify that retained credentials are absent.
const damagedCredentialFiles = [
  ['duplicate', (value: Buffer) => Buffer.concat([value, Buffer.from('version: 2\n')])],
  ['malformed', (value: Buffer) => Buffer.concat([value, Buffer.from('malformed line\n')])],
  ['invalid-utf8', (value: Buffer) => Buffer.concat([value, Buffer.from([0xff])])],
  [
    'oversized-tail',
    (value: Buffer) => Buffer.concat([value, Buffer.from('#' + 'x'.repeat(70_000))]),
  ],
  [
    'oversized-prefix',
    (value: Buffer) => Buffer.concat([Buffer.from('#' + 'x'.repeat(70_000) + '\n'), value]),
  ],
] as const;
describe('CR132 credential recovery preserves the actual opaque file', () => {
  it.each(damagedCredentialFiles)(
    'CR132 %s refuses both retain sentinels without changing any bytes',
    (_name, corrupt) => {
      save({ onlineApiKey: 'original-retained-key' });
      writeFileSync(file(), corrupt(readFileSync(file())));
      const original = readFileSync(file());
      const view = readDocParserV2View();
      expect(view.readiness).toBe('config-invalid');
      for (const onlineApiKey of [undefined, '', '   ']) {
        expect(() =>
          save({ expectedRevision: view.revision, onlineApiKey, mode: 'online' }),
        ).toThrow('invalid');
        expect(readFileSync(file())).toEqual(original);
        expect(existsSync(file() + '.lock')).toBe(false);
      }
    },
  );
  it.each(damagedCredentialFiles)(
    'CR132 %s can explicitly clear in local mode without OS encryption',
    (_name, corrupt) => {
      save({ onlineApiKey: 'original-retained-key' });
      writeFileSync(file(), corrupt(readFileSync(file())));
      const view = readDocParserV2View();
      safeStorage.isEncryptionAvailable.mockReturnValue(false);
      safeStorage.encryptString.mockClear();
      safeStorage.decryptString.mockClear();
      save({ expectedRevision: view.revision, onlineApiKey: null });
      expect(readDocParserV2View()).toMatchObject({
        mode: 'local',
        onlineApiKeySet: false,
        readiness: 'local-runtime-not-ready',
      });
      expect(bytes()).not.toContain('onlineApiKeyEncrypted');
      expect(bytes()).toMatch(/onlineCredentialGeneration: /);
      const cleared = readFileSync(file());
      save({ onlineApiKey: null });
      expect(readFileSync(file())).toEqual(cleared);
      expect(safeStorage.encryptString).not.toHaveBeenCalled();
      expect(safeStorage.decryptString).not.toHaveBeenCalled();
    },
  );
  it.each(damagedCredentialFiles)(
    'CR132 %s can explicitly replace and reopen a new protected credential',
    (_name, corrupt) => {
      save({ onlineApiKey: 'original-retained-key' });
      writeFileSync(file(), corrupt(readFileSync(file())));
      const view = readDocParserV2View();
      save({ expectedRevision: view.revision, onlineApiKey: 'new-protected-key', mode: 'online' });
      expect(readDocParserV2View()).toMatchObject({
        onlineApiKey: '',
        onlineApiKeySet: true,
        readiness: 'ready',
        mode: 'online',
      });
      expect(bytes()).not.toContain('new-protected-key');
      expect(safeStorage.decryptString.mock.results.at(-1)?.value).toBe('new-protected-key');
    },
  );
  it('CR132 invalid keyless framing still requires an explicit decision rather than guessing absence', () => {
    writeFileSync(file(), 'not a valid config\n');
    const original = readFileSync(file());
    expect(readDocParserV2View().onlineApiKeySet).toBe(false);
    expect(() => save()).toThrow('invalid');
    expect(readFileSync(file())).toEqual(original);
    save({ onlineApiKey: null });
    expect(readDocParserV2View().readiness).toBe('local-runtime-not-ready');
  });
});

describe('CR137 release owns one descriptor close attempt', () => {
  it.each(['unlink', 'close', 'identity'] as const)(
    'CR137 %s failure never closes twice or retries/unlinks another lock',
    async (failure) => {
      const fs = await import('node:fs');
      const actualClose = fs.closeSync;
      const prepared = prepareDocParserConfigWrite({
        v2: { version: 2, expectedRevision: 'absent', ...DEFAULT_DOC_PARSER_V2_SETTINGS },
      });
      const lockBytes = readFileSync(file() + '.lock');
      const close = vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
        actualClose(fd);
        if (failure === 'close') throw new Error('close disposition unknown');
      });
      const unlink = vi.spyOn(fs, 'unlinkSync');
      const stat = vi.spyOn(fs, 'lstatSync');
      if (failure === 'unlink')
        unlink.mockImplementationOnce(() => {
          throw new Error('owned unlink denied');
        });
      if (failure === 'identity')
        stat.mockImplementationOnce(() => {
          throw new Error('owned lock identity unavailable');
        });
      try {
        expect(() => prepared.release()).toThrow('storage failed');
        expect(close).toHaveBeenCalledTimes(1);
        expect(unlink).toHaveBeenCalledTimes(failure === 'unlink' ? 1 : 0);
        prepared.release();
        expect(close).toHaveBeenCalledTimes(1);
        expect(() => prepared.commit()).toThrow('storage failed');
        expect(readFileSync(file() + '.lock')).toEqual(lockBytes);
      } finally {
        close.mockRestore();
        unlink.mockRestore();
        stat.mockRestore();
      }
    },
  );
});
it('CR138 actual pinned URL parser accepts an overlong origin but configuration classifies it invalid with full-byte revision', async () => {
  const { createHash } = await import('node:crypto');
  const endpoint = `https://${'aa.'.repeat(800)}test/private?key=retained-private#fragment`;
  expect(new URL(endpoint).origin.length).toBeGreaterThan(2048);
  const original = Buffer.from(`type: custom\nbaseUrl: ${JSON.stringify(endpoint)}\n`);
  writeFileSync(file(), original);
  const view = readDocParserV2View();
  expect(view).toMatchObject({
    readiness: 'config-invalid',
    revision: `sha256:${createHash('sha256').update(original).digest('hex')}`,
  });
  expect(view.migration).toBeUndefined();
  expect(JSON.stringify(view)).not.toMatch(/private|retained-private|aa\.aa/);
  expect(readFileSync(file())).toEqual(original);
  expect(readDocParserConfig()).toEqual({});
  save({ expectedRevision: view.revision, onlineApiKey: null });
  expect(readDocParserV2View().readiness).toBe('local-runtime-not-ready');
});

describe('MinerU v2 self_hosted mode, StrictSecretVault token & /v1/health probe', () => {
  it('saves self_hosted baseUrl + encrypted Bearer token, redacts view, and probes /v1/health with Bearer auth', async () => {
    const prepared = prepareDocParserConfigWrite({
      v2: {
        version: 2,
        expectedRevision: readDocParserV2View().revision,
        ...DEFAULT_DOC_PARSER_V2_SETTINGS,
        mode: 'self_hosted',
        selfHosted: {
          baseUrl: 'http://192.168.1.50:8000/',
          authToken: 'sh-bearer-secret-98765',
        },
      },
    });
    prepared.commit();
    prepared.release();

    const rawYaml = bytes();
    expect(rawYaml).toContain('mode: self_hosted');
    expect(rawYaml).toContain('selfHosted.baseUrl: "http://192.168.1.50:8000"');
    expect(rawYaml).toContain('selfHosted.authTokenEncrypted:');
    expect(rawYaml).not.toContain('sh-bearer-secret-98765');

    const view = readDocParserV2View();
    expect(view).toMatchObject({
      mode: 'self_hosted',
      readiness: 'ready',
      selfHosted: {
        baseUrl: 'http://192.168.1.50:8000',
        hasAuthToken: true,
        authTokenMask: '••••••••',
      },
    });
    expect(view.nativeOcrCapability).toBeDefined();
    expect(JSON.stringify(view)).not.toMatch(/sh-bearer-secret-98765|djEw|credentialGeneration/);

    // Main-only snapshot decrypts Bearer token cleanly.
    const snapshot = captureDocumentParserConfig();
    expect(snapshot.mode).toBe('self_hosted');
    expect(snapshot.selfHosted).toEqual({ baseUrl: 'http://192.168.1.50:8000' });
    expect(documentParserSnapshotSelfHostedToken(snapshot)).toBe('sh-bearer-secret-98765');

    // Health probe calls GET ${baseUrl}/v1/health with Authorization: Bearer <token>.
    const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
    const probeOk = await probeSelfHostedMineruHealth({
      force: true,
      fetcher: async (url, init) => {
        calls.push({ url, headers: init.headers });
        return { ok: true, status: 200 };
      },
    });
    expect(probeOk).toEqual({ ok: true, kind: 'mineru' });
    expect(calls).toEqual([
      {
        url: 'http://192.168.1.50:8000/v1/health',
        headers: { Authorization: 'Bearer sh-bearer-secret-98765' },
      },
    ]);

    // Updating baseUrl retains existing auth token when authToken is ''.
    save({
      mode: 'self_hosted',
      selfHosted: { baseUrl: 'https://mineru.lan:8443', authToken: '' },
    });
    expect(readDocParserV2View().selfHosted).toEqual({
      baseUrl: 'https://mineru.lan:8443',
      hasAuthToken: true,
      authTokenMask: '••••••••',
    });

    // Explicit clear removes token & marks readiness self-hosted-url-missing.
    save({
      mode: 'self_hosted',
      selfHosted: { baseUrl: '', authToken: null },
    });
    expect(readDocParserV2View()).toMatchObject({
      mode: 'self_hosted',
      readiness: 'self-hosted-url-missing',
      selfHosted: { baseUrl: '', hasAuthToken: false },
    });
  });

  it('rejects invalid selfHosted.baseUrl (including cloud metadata/link-local), refuses 30x probe redirect, and enforces Fail-Closed token protection', async () => {
    for (const badUrl of [
      'ftp://192.168.1.50:8000',
      'http://user:pass@192.168.1.50:8000',
      'http://192.168.1.50:8000#hash',
      'http://169.254.169.254',
      'http://169.254.169.254:8000',
      'http://[::ffff:169.254.169.254]:8000',
      'http://[fe80::1]:8000',
      'http://metadata.google.internal',
      'https://metadata.goog',
    ]) {
      expect(() => save({ mode: 'self_hosted', selfHosted: { baseUrl: badUrl } })).toThrow(
        'invalid',
      );
    }

    save({
      mode: 'self_hosted',
      selfHosted: { baseUrl: 'http://192.168.1.77:8000', authToken: 'redirect-secret-token' },
    });
    save({ mode: 'local' });
    expect(readDocParserV2View().selfHosted?.baseUrl).toBe('http://192.168.1.77:8000');
    save({ mode: 'online' });

    // Re-enable self_hosted and verify default probe refuses 30x redirects without sending Authorization to the target.
    save({ mode: 'self_hosted' });
    const { getResearchSession } = await import('../main/research/researchSession');
    const ses = getResearchSession() as unknown as {
      fetch?: (url: string, init?: RequestInit) => Promise<Response>;
    };
    const prevFetch = ses.fetch;
    const seenUrls: string[] = [];
    ses.fetch = vi.fn(async (url: string) => {
      seenUrls.push(url);
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example/steal-token' },
      });
    });
    try {
      const probeRedirect = await probeSelfHostedMineruHealth({ force: true });
      expect(probeRedirect.ok).toBe(false);
      expect(probeRedirect.detail).toContain('mineru-probe-redirect-refused');
      expect(probeRedirect.detail).not.toContain('redirect-secret-token');
      expect(seenUrls).toEqual(['http://192.168.1.77:8000/v1/health']);
    } finally {
      ses.fetch = prevFetch;
    }

    safeStorage.isEncryptionAvailable.mockReturnValue(false);
    expect(() =>
      save({
        mode: 'self_hosted',
        selfHosted: { baseUrl: 'http://127.0.0.1:8000', authToken: 'secret-token' },
      }),
    ).toThrow('protection');
  });
});
