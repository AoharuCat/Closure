import { EventEmitter } from 'node:events';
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
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import os from 'node:os';
import { DEFAULT_DOC_PARSER_V2_SETTINGS, type DocParserV2Save } from '@closure/shared-contracts';
import { readDocParserV2View } from '../main/research/docParserConfigV2';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResearchConfigSave } from '@closure/shared-contracts';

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
vi.mock('../main/ipc/pathGuard', () => ({ assertSafePath: vi.fn(), assertWithinProject: vi.fn() }));
const parserPorts = vi.hoisted(() => ({
  state: vi.fn(),
  action: vi.fn(),
  asset: vi.fn(),
  project: vi.fn(),
  stateRead: vi.fn(),
}));
vi.mock('../main/research/documentParseService', () => ({
  getDocumentParseState: parserPorts.state,
  runDocumentParseAction: parserPorts.action,
  getDocumentParseAsset: parserPorts.asset,
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  resolveOrdinaryRunPlan,
  ensureDocumentParserOwnerForProject: parserPorts.project,
  captureProjectDocumentParserStateRead: parserPorts.stateRead,
}));

import { _setModelConfigDirForTest } from '../main/ipc/configIpc';
import { registerResearchConfigIpc } from '../main/ipc/researchConfigIpc';
import { readSearchConfig, writeSearchConfig } from '../main/research/searchConfig';
import type { ResearchConfigView } from '@closure/shared-contracts';

let TEST_MODEL_DIR: string;

type Handlers = Record<string, (...args: unknown[]) => unknown>;

function withTestMainFrame(channel: string, event: unknown): unknown {
  if (event === undefined) {
    const mainFrame = { isDestroyed: () => false };
    return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
  }
  if (event && typeof event === 'object') {
    const rec = event as Record<string, unknown>;
    if ('senderFrame' in rec) return event;
    if ('sender' in rec && rec.sender && typeof rec.sender === 'object') {
      const senderObj = rec.sender as Record<string, unknown>;
      if (typeof senderObj.isDestroyed === 'function' && senderObj.isDestroyed()) return event;
      const mainFrame = senderObj.mainFrame ?? { isDestroyed: () => false };
      if (!('mainFrame' in senderObj)) senderObj.mainFrame = mainFrame;
      if (typeof senderObj.isDestroyed !== 'function') senderObj.isDestroyed = () => false;
      return { ...rec, sender: senderObj, senderFrame: mainFrame };
    }
    if (Object.keys(rec).length === 0 && channel !== 'research:canary-vision') {
      const mainFrame = { isDestroyed: () => false };
      return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
    }
  }
  return event;
}

function registeredHandlers(): Handlers {
  const out: Handlers = {};
  for (const [channel, handler] of handle.mock.calls) {
    const fn = handler as (...args: unknown[]) => unknown;
    const ch = channel as string;
    out[ch] = (event?: unknown, ...rest: unknown[]) => fn(withTestMainFrame(ch, event), ...rest);
  }
  return out;
}

function basePayload(
  overrides: Partial<Omit<ResearchConfigSave, 'docParser'>> & { docParser?: unknown } = {},
): ResearchConfigSave {
  return {
    net: { proxyMode: 'system' },
    search: { jinaFallbackEnabled: false },
    docParser: {},
    ...overrides,
  } as ResearchConfigSave;
}

describe('X explicit settings encryption and compatible view', () => {
  function encryption() {
    safeStorage.isEncryptionAvailable.mockReturnValue(true);
    safeStorage.encryptString.mockImplementation((value: string) => Buffer.from(`v10${value}`));
    safeStorage.decryptString.mockImplementation((value: Buffer) => value.toString().slice(3));
  }
  const imported = JSON.stringify({
    key: 'session-access-token-123456',
    oidc_issuer: 'https://auth.x.ai',
    refresh_token: 'refresh-token-123456',
  });
  it('persists explicit secrets encrypted, redacts reads and retains omitted ordinary fields', async () => {
    encryption();
    registerResearchConfigIpc();
    const handlers = registeredHandlers();
    await handlers['research:save-config'](
      {},
      basePayload({
        search: {
          jinaFallbackEnabled: false,
          xAuthMode: 'anonymous',
          xModel: ' model ',
          grokClientVersion: ' 1.2 ',
          xaiApiKey: 'xai-fixture-key-123456',
          grokSessionJson: imported,
        },
      }),
    );
    const stored = readSearchConfig();
    expect(stored.xaiApiKeyEncrypted).not.toContain('xai-fixture');
    expect(stored.grokSessionEncrypted).not.toContain('session-access');
    expect(stored.xAuthMode).toBe('anonymous');
    expect(stored.xModel).toBe('model');
    const view = (await handlers['research:load-config']({})) as ResearchConfigView;
    expect(view.search).toMatchObject({
      xaiApiKey: '',
      grokSessionJson: '',
      xaiApiKeySet: true,
      grokSessionSet: true,
      xModel: 'model',
      grokClientVersion: '1.2',
    });
    await handlers['research:save-config']({}, basePayload());
    expect(readSearchConfig()).toMatchObject({
      xModel: 'model',
      grokClientVersion: '1.2',
      xaiApiKeyEncrypted: stored.xaiApiKeyEncrypted,
      grokSessionEncrypted: stored.grokSessionEncrypted,
    });
  });
  it('distinguishes ordinary blank-clear, secret blank-keep, null-clear and replacement', async () => {
    encryption();
    registerResearchConfigIpc();
    const handlers = registeredHandlers();
    const save = (search: Partial<ResearchConfigSave['search']>) =>
      handlers['research:save-config'](
        {},
        basePayload({ search: { jinaFallbackEnabled: false, ...search } }),
      );
    await save({
      xModel: 'm',
      grokClientVersion: 'v',
      xaiApiKey: 'xai-original',
      grokSessionJson: imported,
    });
    const original = readSearchConfig();
    await save({ xModel: ' ', grokClientVersion: '', xaiApiKey: '', grokSessionJson: '' });
    expect(readSearchConfig().xModel).toBeUndefined();
    expect(readSearchConfig().grokClientVersion).toBeUndefined();
    expect(readSearchConfig().grokSessionEncrypted).toBe(original.grokSessionEncrypted);
    await save({ xaiApiKey: 'xai-replacement', grokSessionJson: null });
    expect(readSearchConfig().xaiApiKeyEncrypted).not.toBe(original.xaiApiKeyEncrypted);
    expect(readSearchConfig().grokSessionEncrypted).toBeUndefined();
    await save({ xaiApiKey: null });
    expect(readSearchConfig().xaiApiKeyEncrypted).toBeUndefined();
  });
  it('refuses unavailable encryption or untrusted imports before changing stored config', async () => {
    registerResearchConfigIpc();
    const handlers = registeredHandlers();
    safeStorage.isEncryptionAvailable.mockReturnValue(false);
    await expect(
      handlers['research:save-config'](
        {},
        basePayload({ search: { jinaFallbackEnabled: false, xaiApiKey: 'xai-private' } }),
      ),
    ).rejects.toThrow('明文');
    expect(readSearchConfig().xaiApiKeyEncrypted).toBeUndefined();
    encryption();
    await expect(
      handlers['research:save-config'](
        {},
        basePayload({
          search: {
            jinaFallbackEnabled: false,
            grokSessionJson: JSON.stringify({
              key: 'secret-access-token-123456',
              oidc_issuer: 'https://evil.test',
            }),
          },
        }),
      ),
    ).rejects.toThrow('issuer');
    expect(readSearchConfig().grokSessionEncrypted).toBeUndefined();
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  setProxy.mockReset().mockResolvedValue(undefined);
  handle.mockReset();
  TEST_MODEL_DIR = mkdtempSync(path.join(os.tmpdir(), 'mineru-aggregate-'));
  _setModelConfigDirForTest(TEST_MODEL_DIR);
  safeStorage.isEncryptionAvailable.mockReturnValue(true);
  safeStorage.encryptString.mockImplementation((value: string) => Buffer.from(`v10${value}`));
  safeStorage.decryptString.mockImplementation((value: Buffer) => value.toString().slice(3));
});

afterEach(() => {
  _setModelConfigDirForTest(null);
});

describe('research settings IPC', () => {
  it('Reddit defaults off, saves true/false and retains omitted choice without changing other settings', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    const load = async () => (await h['research:load-config']()) as ResearchConfigView;
    expect((await load()).search.redditArchiveEnabled).toBe(false);
    writeSearchConfig({
      jinaFallbackEnabled: true,
      xAuthMode: 'anonymous',
      xModel: 'fixture-model',
      enabledApiEngines: [' future '],
      redditArchiveEnabled: true,
    });
    expect((await load()).search.redditArchiveEnabled).toBe(true);
    await h['research:save-config'](
      {},
      basePayload({ search: { jinaFallbackEnabled: true, enabledApiEngines: [' future '] } }),
    );
    expect(readSearchConfig()).toMatchObject({
      redditArchiveEnabled: true,
      jinaFallbackEnabled: true,
      xModel: 'fixture-model',
      enabledApiEngines: [' future '],
    });
    await h['research:save-config'](
      {},
      basePayload({ search: { jinaFallbackEnabled: true, redditArchiveEnabled: false } }),
    );
    expect(readSearchConfig().redditArchiveEnabled).toBe(false);
    expect((await load()).search.redditArchiveEnabled).toBe(false);
    await h['research:save-config'](
      {},
      basePayload({ search: { jinaFallbackEnabled: true, redditArchiveEnabled: true } }),
    );
    expect(readSearchConfig().redditArchiveEnabled).toBe(true);
    await expect(
      h['research:save-config'](
        {},
        basePayload({
          search: {
            jinaFallbackEnabled: false,
            redditArchiveEnabled: 'true' as unknown as boolean,
          },
        }),
      ),
    ).rejects.toThrow();
  });
  it('rejects a failed Reddit consent write and keeps the prior persisted choice', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    writeSearchConfig({ redditArchiveEnabled: false });
    const shared = await import('@closure/shared-contracts/fs/atomicWrite');
    const writer = vi.spyOn(shared, 'atomicWriteFileSync').mockImplementationOnce(() => {
      throw new Error('fixture sidecar write rejected');
    });
    try {
      await expect(
        h['research:save-config'](
          {},
          basePayload({
            search: {
              jinaFallbackEnabled: false,
              redditArchiveEnabled: true,
            },
          }),
        ),
      ).rejects.toThrow(/fixture sidecar write rejected|Failed to persist credential file/);
      expect(readSearchConfig().redditArchiveEnabled).toBe(false);
      expect(
        ((await h['research:load-config']()) as ResearchConfigView).search.redditArchiveEnabled,
      ).toBe(false);
    } finally {
      writer.mockRestore();
    }
  });
  it('registers config and parser-only channels', () => {
    registerResearchConfigIpc();
    expect(Object.keys(registeredHandlers()).sort()).toEqual([
      'research:canary-vision',
      'research:document-parse-action',
      'research:document-parse-asset',
      'research:document-parse-state',
      'research:load-config',
      'research:managed-tools-action',
      'research:managed-tools-status',
      'research:probe-doc-parser',
      'research:save-config',
      'research:test-proxy',
    ]);
  });

  it('load returns the defaults (redacted empty keys, presets listed)', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    const view = (await h['research:load-config']()) as ResearchConfigView;
    expect(view.search.tavilyApiKey).toBe('');
    expect(view.search.tavilyApiKeySet).toBe(false);
    expect(view.search.jinaFallbackEnabled).toBe(false);
    expect(view.net.proxyMode).toBe('system');
    expect(view.docParser).toEqual({});
    expect(view.wikiPresets.map((p) => p.id)).toEqual(
      expect.arrayContaining(['moegirl-cn', 'moegirl-uk']),
    );
  });

  it('load REDACTS configured keys to "" with *Set=true (renderer never sees key material)', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    await h['research:save-config'](
      {},
      basePayload({
        search: {
          jinaFallbackEnabled: false,
          tavilyApiKey: 'tvly-secret',
          bochaApiKey: 'bocha-secret',
        },
      }),
    );

    const view = (await h['research:load-config']()) as ResearchConfigView;
    expect(view.search.tavilyApiKey).toBe('');
    expect(view.search.bochaApiKey).toBe('');
    expect(view.search.anysearchApiKey).toBe('');
    expect(view.search.tavilyApiKeySet).toBe(true);
    expect(view.search.bochaApiKeySet).toBe(true);
    expect(view.search.anysearchApiKeySet).toBe(false);
    // The real keys DID persist (the sentinel merge kept them).
    expect(readSearchConfig().tavilyApiKey).toBe('tvly-secret');
    expect(readSearchConfig().bochaApiKey).toBe('bocha-secret');
  });

  it('save with redacted keys KEEPS the persisted ones (writeModelConfig sentinel)', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    await h['research:save-config'](
      {},
      basePayload({ search: { jinaFallbackEnabled: false, tavilyApiKey: 'tvly-secret' } }),
    );
    // Second save round-trips the REDACTED view (keys '' / absent).
    await h['research:save-config'](
      {},
      basePayload({
        search: { jinaFallbackEnabled: true, tavilyApiKey: '', bochaApiKey: undefined },
      }),
    );

    const persisted = readSearchConfig();
    expect(persisted.tavilyApiKey).toBe('tvly-secret'); // sentinel kept it
    expect(persisted.jinaFallbackEnabled).toBe(true); // non-secret field took the new value
  });

  it('P6: null explicitly CLEARS a persisted key (the sidecar field is deleted)', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    await h['research:save-config'](
      {},
      basePayload({
        search: {
          jinaFallbackEnabled: false,
          tavilyApiKey: 'tvly-secret',
          bochaApiKey: 'bocha-secret',
        },
      }),
    );

    // Clear ONLY tavily (null); bocha rides the '' keep-sentinel.
    await h['research:save-config'](
      {},
      basePayload({
        search: { jinaFallbackEnabled: false, tavilyApiKey: null, bochaApiKey: '' },
      }),
    );

    const persisted = readSearchConfig();
    expect(persisted.tavilyApiKey).toBeUndefined(); // cleared
    expect(persisted.bochaApiKey).toBe('bocha-secret'); // kept

    // The load view reflects the clear (*Set=false).
    const view = (await h['research:load-config']()) as ResearchConfigView;
    expect(view.search.tavilyApiKeySet).toBe(false);
    expect(view.search.bochaApiKeySet).toBe(true);
  });

  it('save rejects custom proxy without proxyUrl (schema refine, throw route)', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    await expect(
      h['research:save-config']({}, basePayload({ net: { proxyMode: 'custom' } })),
    ).rejects.toThrow();
  });

  it('encrypts proxy password via StrictSecretVault, strips embedded URL credentials, redacts view, and rejects SSRF in research:test-proxy', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    const secret = 'proxy-vault-secret-9876';
    await h['research:save-config'](
      {},
      basePayload({
        net: {
          proxyMode: 'custom',
          proxyUrl: `socks5h://proxyuser:${secret}@127.0.0.1:1080`,
          proxyBypass: '*.internal.local',
        },
      }),
    );

    const diskYaml = readFileSync(path.join(TEST_MODEL_DIR, 'research-net.yaml'), 'utf8');
    expect(diskYaml).not.toContain(secret);
    expect(diskYaml).toContain('proxyUrl: socks5h://127.0.0.1:1080');
    expect(diskYaml).toContain('proxyUsername: proxyuser');
    expect(diskYaml).toContain('proxyPasswordEncrypted: "csv1:');

    const view = (await h['research:load-config']({})) as ResearchConfigView;
    expect(view.net.proxyUrl).toBe('socks5h://127.0.0.1:1080');
    expect(view.net.proxyUsername).toBe('proxyuser');
    expect(view.net.hasProxyPassword).toBe(true);
    expect(JSON.stringify(view.net)).not.toContain(secret);

    // Clear password explicitly
    await h['research:save-config'](
      {},
      basePayload({
        net: {
          proxyMode: 'custom',
          proxyUrl: 'socks5h://127.0.0.1:1080',
          proxyUsername: 'proxyuser',
          clearProxyPassword: true,
        },
      }),
    );
    const clearedView = (await h['research:load-config']({})) as ResearchConfigView;
    expect(clearedView.net.hasProxyPassword).toBe(false);

    // research:test-proxy strictly rejects non-whitelisted / SSRF targetUrl
    await expect(
      h['research:test-proxy'](
        {},
        { net: { proxyMode: 'off' }, targetUrl: 'http://127.0.0.1:8080' },
      ),
    ).rejects.toThrow();
  });

  it('save rejects docParser type without baseUrl (all-or-nothing refine)', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    await expect(
      h['research:save-config']({}, basePayload({ docParser: { type: 'mineru' } })),
    ).rejects.toThrow();
  });

  it('wiki site overrides round-trip through the aggregate save/load', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    await h['research:save-config'](
      {},
      basePayload({
        search: {
          jinaFallbackEnabled: false,
          wikiSitesOverrides: [
            {
              id: 'prts',
              name: 'PRTS',
              apiBaseUrl: 'https://prts.wiki',
              searchKind: 'fulltext',
              fulltextOnMirror: true,
            },
          ],
        },
      }),
    );

    const view = (await h['research:load-config']()) as ResearchConfigView;
    expect(view.search.wikiSitesOverrides).toEqual([
      {
        id: 'prts',
        name: 'PRTS',
        apiBaseUrl: 'https://prts.wiki',
        searchKind: 'fulltext',
        fulltextOnMirror: true,
      },
    ]);
    expect(readSearchConfig().wikiSitesOverrides).toHaveLength(1);
  });

  it('saving the aggregate without overrides clears them (explicit list wins, no stale merge)', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    await h['research:save-config'](
      {},
      basePayload({
        search: {
          jinaFallbackEnabled: false,
          wikiSitesOverrides: [
            { id: 'prts', name: 'PRTS', apiBaseUrl: 'https://prts.wiki', searchKind: 'fulltext' },
          ],
        },
      }),
    );
    await h['research:save-config']({}, basePayload());

    expect(readSearchConfig().wikiSitesOverrides).toBeUndefined();
  });

  it('doc-parser probe channel forwards with force=true (settings-page refresh semantics)', async () => {
    probeDocParser.mockResolvedValue({ ok: true, kind: 'mineru' });
    registerResearchConfigIpc();
    const h = registeredHandlers();
    const result = await h['research:probe-doc-parser']();
    expect(probeDocParser).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false });
  });

  it('canary channel forwards the ref verbatim and returns the structured verdict', async () => {
    canaryProbeVision.mockResolvedValue({ ok: true, answer: '闭' });
    registerResearchConfigIpc();
    const h = registeredHandlers();
    const ref = { keyId: 'key_001', modelId: 'qwen-vl-max' };
    const sender = Object.assign(new EventEmitter(), { id: 7, isDestroyed: () => false });
    const result = await h['research:canary-vision']({ sender }, ref);
    expect(canaryProbeVision).toHaveBeenCalledWith(
      ref,
      expect.objectContaining({
        projectPath: '/pure/canary-project',
        invocationKey: expect.any(String),
        runPlan: { planId: 'fixture-finite-plan' },
        abortSignal: expect.any(AbortSignal),
      }),
    );
    expect(sender.listenerCount('destroyed')).toBe(0);
    expect(result).toEqual({ ok: true, answer: '闭' });
  });
  it('canary without a trusted live sender does not start the kernel', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    expect(await h['research:canary-vision']({}, { keyId: 'k1', modelId: 'm1' })).toMatchObject({
      ok: false,
      reason: 'generate-failed',
    });
    expect(canaryProbeVision).not.toHaveBeenCalled();
  });
});

// ── 10-11 SearchBoost pools: search API-key + enabledApiEngines persistence ──

describe('research settings IPC — search-boost fields (brave/exa keys + enabledApiEngines)', () => {
  it('brave/exa keys round-trip: persisted to the sidecar, REDACTED to "" with *Set=true in the view', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    await h['research:save-config'](
      {},
      basePayload({
        search: { jinaFallbackEnabled: false, braveApiKey: 'BSA-secret', exaApiKey: 'exa-secret' },
      }),
    );

    const persisted = readSearchConfig();
    expect(persisted.braveApiKey).toBe('BSA-secret');
    expect(persisted.exaApiKey).toBe('exa-secret');

    const view = (await h['research:load-config']()) as ResearchConfigView;
    expect(view.search.braveApiKey).toBe('');
    expect(view.search.exaApiKey).toBe('');
    expect(view.search.braveApiKeySet).toBe(true);
    expect(view.search.exaApiKeySet).toBe(true);
  });

  it('brave/exa keep the「空串=保留」sentinel and the null clear-sentinel', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    await h['research:save-config'](
      {},
      basePayload({
        search: { jinaFallbackEnabled: false, braveApiKey: 'BSA-secret', exaApiKey: 'exa-secret' },
      }),
    );
    // Round-trip the redacted view — both keys kept.
    await h['research:save-config'](
      {},
      basePayload({
        search: { jinaFallbackEnabled: false, braveApiKey: '', exaApiKey: undefined },
      }),
    );
    let persisted = readSearchConfig();
    expect(persisted.braveApiKey).toBe('BSA-secret');
    expect(persisted.exaApiKey).toBe('exa-secret');

    // null clears exactly the named one.
    await h['research:save-config'](
      {},
      basePayload({ search: { jinaFallbackEnabled: false, braveApiKey: null, exaApiKey: '' } }),
    );
    persisted = readSearchConfig();
    expect(persisted.braveApiKey).toBeUndefined();
    expect(persisted.exaApiKey).toBe('exa-secret');
    const view = (await h['research:load-config']()) as ResearchConfigView;
    expect(view.search.braveApiKeySet).toBe(false);
    expect(view.search.exaApiKeySet).toBe(true);
  });

  it('enabledApiEngines round-trips; an OMITTED list on the aggregate save REMOVES it (engineOrder convention)', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    await h['research:save-config'](
      {},
      basePayload({
        search: {
          jinaFallbackEnabled: false,
          enabledApiEngines: ['tavily', 'brave', 'exa', 'anysearch', 'bocha'],
        },
      }),
    );
    let persisted = readSearchConfig();
    expect(persisted.enabledApiEngines).toEqual(['tavily', 'brave', 'exa', 'anysearch', 'bocha']);
    let view = (await h['research:load-config']()) as ResearchConfigView;
    expect(view.search.enabledApiEngines).toEqual(['tavily', 'brave', 'exa', 'anysearch', 'bocha']);

    // Omitting the list resets to none — note the view DOES carry
    // enabledApiEngines, so a faithful view round-trip keeps it; the reset
    // case is a save whose payload lacks the field entirely (restore-defaults
    // or a stale view). The aggregate save is the whole search config: absent
    // lists are removed, not kept.
    await h['research:save-config']({}, basePayload({ search: { jinaFallbackEnabled: false } }));
    persisted = readSearchConfig();
    expect(persisted.enabledApiEngines).toBeUndefined();
    view = (await h['research:load-config']()) as ResearchConfigView;
    expect(view.search.enabledApiEngines).toBeUndefined();
  });

  it('unknown enabledApiEngines ids round-trip (open strings — forward compat, never brick the save)', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    await h['research:save-config'](
      {},
      basePayload({
        search: { jinaFallbackEnabled: false, enabledApiEngines: ['tavily', 'future-engine'] },
      }),
    );
    expect(readSearchConfig().enabledApiEngines).toEqual(['tavily', 'future-engine']);
    const view = (await h['research:load-config']()) as ResearchConfigView;
    expect(view.search.enabledApiEngines).toEqual(['tavily', 'future-engine']);
  });

  it('schema boundary: enabledApiEngines rejects [] and null (min-1 array; no null-clear for arrays)', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    await expect(
      h['research:save-config'](
        {},
        basePayload({
          search: { jinaFallbackEnabled: false, enabledApiEngines: [] as unknown as string[] },
        }),
      ),
    ).rejects.toThrow();
    await expect(
      h['research:save-config'](
        {},
        basePayload({
          search: { jinaFallbackEnabled: false, enabledApiEngines: null as unknown as string[] },
        }),
      ),
    ).rejects.toThrow();
  });

  it('schema boundary: only the EMPTY string is invalid — padded/whitespace ids are opaque and accepted at the IPC boundary', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    // '' invalid (min-1): an enabled-list entry must be a nonempty id.
    await expect(
      h['research:save-config'](
        {},
        basePayload({ search: { jinaFallbackEnabled: false, enabledApiEngines: [''] } }),
      ),
    ).rejects.toThrow();
    // ' brave ' / '  ' are OPAQUE nonempty ids — the IPC schema mirrors the
    // approved sidecar schema exactly: no trim transform, no rejection here
    // (root compatibility correction: trimming ' brave ' on an unrelated
    // save would silently convert an inert unknown id into an enabled paid
    // provider). Both saves must PASS the schema boundary.
    await expect(
      h['research:save-config'](
        {},
        basePayload({ search: { jinaFallbackEnabled: false, enabledApiEngines: [' brave '] } }),
      ),
    ).resolves.toBeUndefined();
    await expect(
      h['research:save-config'](
        {},
        basePayload({ search: { jinaFallbackEnabled: false, enabledApiEngines: ['  '] } }),
      ),
    ).resolves.toBeUndefined();
    // (What the sidecar's own pre-existing reader makes of padded ids at
    // LOAD time is sidecar-layer behavior outside this seam — the IPC layer
    // adds no normalization of its own.)
  });

  it('10-11 fetch: jinaFallbackEnabled mirrors through the aggregate view/save (default false, retained on unrelated saves)', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    let view = (await h['research:load-config']()) as ResearchConfigView;
    expect(view.search.jinaFallbackEnabled).toBe(false); // absent sidecar = off

    await h['research:save-config']({}, basePayload({ search: { jinaFallbackEnabled: true } }));
    expect(readSearchConfig().jinaFallbackEnabled).toBe(true);
    view = (await h['research:load-config']()) as ResearchConfigView;
    expect(view.search.jinaFallbackEnabled).toBe(true);

    // An unrelated aggregate save CARRIES the persisted value (no sentinel —
    // booleans are always carried, like jinaFallbackEnabled).
    await h['research:save-config']({}, basePayload({ search: { jinaFallbackEnabled: true } }));
    expect(readSearchConfig().jinaFallbackEnabled).toBe(true);
  });

  it('root correction: a sidecar with duplicates + padded + whitespace + unknown ids round-trips byte-equal through an unrelated save', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    // Seed a permitted legacy sidecar directly through the real writer:
    // duplicates (the runner treats enablement as a Set), a padded id
    // (' brave ' — an unknown, inert id; the exact-'brave' checkbox stays
    // unchecked), a whitespace-only id, and an unknown future id. The
    // approved sidecar schema accepts all of these; the sidecar read +
    // IPC save mirror it verbatim end to end.
    const original = ['brave', 'brave', ' brave ', 'future-engine', '  '];
    writeSearchConfig({
      enabledApiEngines: original,
    } as ReturnType<typeof readSearchConfig>);

    // The REAL view exposes the ORIGINAL list — padding and whitespace
    // included (the sidecar's enabledApiEngines reader is verbatim; only
    // engineOrder keeps its established trim policy).
    const view = (await h['research:load-config']()) as ResearchConfigView;
    expect(view.search.enabledApiEngines).toEqual(original);

    // Saving that view UNCHANGED except an unrelated setting must succeed
    // and preserve the enabled list BYTE-EQUAL to the ORIGINAL — no
    // trimming, no dedup, no whitespace-drop anywhere in the round trip.
    await h['research:save-config'](
      {},
      basePayload({
        search: {
          jinaFallbackEnabled: true, // unrelated toggle
          enabledApiEngines: view.search.enabledApiEngines,
        },
      }),
    );
    const persisted = readSearchConfig();
    expect(persisted.enabledApiEngines).toEqual(original);
    expect(persisted.jinaFallbackEnabled).toBe(true);
  });
});

describe('MinerU aggregate preflight and real sidecar boundaries', () => {
  function v2(overrides: Partial<DocParserV2Save> = {}): DocParserV2Save {
    return {
      version: 2,
      expectedRevision: readDocParserV2View().revision,
      ...DEFAULT_DOC_PARSER_V2_SETTINGS,
      local: { ...DEFAULT_DOC_PARSER_V2_SETTINGS.local },
      ...overrides,
    };
  }
  const file = (name: string) => path.join(TEST_MODEL_DIR, name);
  const raw = (name: string) =>
    existsSync(file(name)) ? readFileSync(file(name), 'utf8') : undefined;
  it.each(['stale', 'busy', 'invalid', 'protection'] as const)(
    'refuses %s parser preflight before search or net writes',
    async (kind) => {
      registerResearchConfigIpc();
      const h = registeredHandlers();
      const value = v2();
      if (kind === 'stale') value.expectedRevision = 'sha256:' + '0'.repeat(64);
      if (kind === 'busy') writeFileSync(file('doc-parser.yaml.lock'), 'crashed fixture');
      if (kind === 'invalid') value.local.tier = 'bad' as typeof value.local.tier;
      if (kind === 'protection') {
        safeStorage.isEncryptionAvailable.mockReturnValue(false);
        value.onlineApiKey = 'fixture-secret';
      }
      await expect(
        h['research:save-config'](
          {},
          basePayload({ docParserV2: value, search: { jinaFallbackEnabled: true } }),
        ),
      ).rejects.toThrow();
      expect(raw('search.yaml')).toBeUndefined();
      expect(raw('research-net.yaml')).toBeUndefined();
      expect(raw('doc-parser.yaml')).toBeUndefined();
    },
  );
  it('actually reloads a masked online view and legacy blank saves cannot erase v2', async () => {
    safeStorage.isEncryptionAvailable.mockReturnValue(true);
    safeStorage.encryptString.mockImplementation((value: string) => Buffer.from(`v10${value}`));
    safeStorage.decryptString.mockImplementation((value: Buffer) => value.toString().slice(3));
    registerResearchConfigIpc();
    const h = registeredHandlers();
    expect(
      await h['research:save-config'](
        {},
        basePayload({ docParserV2: v2({ mode: 'online', onlineApiKey: 'fixture-secret' }) }),
      ),
    ).toBeUndefined();
    const view = (await h['research:load-config']()) as ResearchConfigView;
    expect(view.docParserV2).toMatchObject({
      mode: 'online',
      onlineApiKey: '',
      onlineApiKeySet: true,
      readiness: 'ready',
    });
    expect(JSON.stringify(view)).not.toContain('fixture-secret');
    const original = raw('doc-parser.yaml');
    await h['research:save-config']({}, basePayload());
    expect(raw('doc-parser.yaml')).toBe(original);
    expect(probeDocParser).not.toHaveBeenCalled();
    expect(canaryProbeVision).not.toHaveBeenCalled();
  });
  it('holds parser ownership before search write and reports real net suffix IO failure with partial search effect', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    mkdirSync(file('research-net.yaml'));
    await expect(
      h['research:save-config'](
        {},
        basePayload({ docParserV2: v2(), search: { jinaFallbackEnabled: true } }),
      ),
    ).rejects.toThrow();
    expect(readSearchConfig().jinaFallbackEnabled).toBe(true);
    expect(raw('doc-parser.yaml')).toBeUndefined();
    expect(existsSync(file('doc-parser.yaml.lock'))).toBe(false);
  });
  it('reports actual parser suffix IO failure after search/net writes without rollback', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    // A real directory prevents the parser atomic rename after preflight. The net
    // writer is observed only to create that independent external IO condition.
    const module = await import('../main/ipc/configIpc');
    const original = module.writeResearchNetConfig;
    const spy = vi.spyOn(module, 'writeResearchNetConfig').mockImplementation((value) => {
      original(value);
      mkdirSync(file('doc-parser.yaml'));
    });
    try {
      await expect(
        h['research:save-config'](
          {},
          basePayload({ docParserV2: v2(), search: { jinaFallbackEnabled: true } }),
        ),
      ).rejects.toThrow('storage failed');
      expect(readSearchConfig().jinaFallbackEnabled).toBe(true);
      expect(raw('research-net.yaml')).toBeTruthy();
      expect(existsSync(file('doc-parser.yaml.lock'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
  it('validates X transforms before parser lock and unrelated writes', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();
    await expect(
      h['research:save-config'](
        {},
        basePayload({
          docParserV2: v2(),
          search: { jinaFallbackEnabled: false, xaiApiKey: 'invalid-prefix' },
        }),
      ),
    ).rejects.toThrow('xAI');
    expect(raw('search.yaml')).toBeUndefined();
    expect(raw('research-net.yaml')).toBeUndefined();
    expect(existsSync(file('doc-parser.yaml.lock'))).toBe(false);
  });
});

describe('MinerU actual compatibility echo at the aggregate boundary', () => {
  it('accepts a lock-verified unchanged legacy echo with migration and rejects a different pair', async () => {
    const parser = await import('../main/research/docParserConfigV2');
    parser.writeDocParserConfig({ type: 'docling', baseUrl: 'https://legacy.test/path' });
    registerResearchConfigIpc();
    const h = registeredHandlers();
    const loaded = (await h['research:load-config']()) as ResearchConfigView;
    const current = loaded.docParserV2!;
    const v2: DocParserV2Save = {
      version: 2,
      expectedRevision: current.revision,
      ...DEFAULT_DOC_PARSER_V2_SETTINGS,
      migration: {
        decision: 'replace-with-mineru',
        expectedLegacyFingerprint: current.migration!.legacyFingerprint,
      },
    };
    await expect(
      h['research:save-config'](
        {},
        basePayload({
          docParser: { type: 'custom', baseUrl: 'https://other.test' },
          docParserV2: v2,
        }),
      ),
    ).rejects.toThrow();
    expect(existsSync(path.join(TEST_MODEL_DIR, 'search.yaml'))).toBe(false);
    await h['research:save-config'](
      {},
      basePayload({ docParser: loaded.docParser, docParserV2: v2 }),
    );
    const migrated = (await h['research:load-config']()) as ResearchConfigView;
    const original = readFileSync(path.join(TEST_MODEL_DIR, 'doc-parser.yaml'), 'utf8');
    await h['research:save-config'](
      {},
      basePayload({
        docParser: migrated.docParser,
        docParserV2: {
          version: 2,
          expectedRevision: migrated.docParserV2!.revision,
          ...DEFAULT_DOC_PARSER_V2_SETTINGS,
        },
      }),
    );
    await h['research:save-config'](
      {},
      basePayload({ docParser: migrated.docParser, search: { jinaFallbackEnabled: true } }),
    );
    expect(readFileSync(path.join(TEST_MODEL_DIR, 'doc-parser.yaml'), 'utf8')).toBe(original);
    expect(readSearchConfig().jinaFallbackEnabled).toBe(true);
  });
});

describe('untouched parser never blocks an unrelated aggregate save with migration or invalid bytes', () => {
  it.each([
    undefined,
    '',
    '# retained empty legacy annotation\n',
    'type: mineru\nbaseUrl: "https://legacy.test/path"\n# retain annotation\n',
    'type: custom\nbaseUrl: "ftp://legacy.test/path"\n',
    'invalid bytes that are not flat yaml',
    'version: 9\nmode: online\nonlineApiKeyEncrypted: "opaque retained cipher"\n',
    'oversized'.repeat(9_000),
  ])(
    'preserves the exact untouched parser state for fixture %# while saving providers/proxy',
    async (rawParser) => {
      const parserFile = path.join(TEST_MODEL_DIR, 'doc-parser.yaml');
      if (rawParser !== undefined) writeFileSync(parserFile, rawParser);
      registerResearchConfigIpc();
      const h = registeredHandlers();
      const loaded = (await h['research:load-config']()) as ResearchConfigView;
      await h['research:save-config'](
        {},
        basePayload({
          docParser: loaded.docParser,
          net: { proxyMode: 'off' },
          search: { jinaFallbackEnabled: true },
        }),
      );
      expect(readSearchConfig().jinaFallbackEnabled).toBe(true);
      expect(((await h['research:load-config']()) as ResearchConfigView).net.proxyMode).toBe('off');
      expect(existsSync(parserFile)).toBe(rawParser !== undefined);
      if (rawParser !== undefined) expect(readFileSync(parserFile, 'utf8')).toBe(rawParser);
      expect(
        ((await h['research:load-config']()) as ResearchConfigView).docParserV2!.revision,
      ).toBe(loaded.docParserV2!.revision);
      expect(probeDocParser).not.toHaveBeenCalled();
      expect(canaryProbeVision).not.toHaveBeenCalled();
    },
  );
  it('refuses a differing nonempty legacy echo against invalid bytes before unrelated writes', async () => {
    const parserFile = path.join(TEST_MODEL_DIR, 'doc-parser.yaml');
    writeFileSync(parserFile, 'version: 9\n');
    registerResearchConfigIpc();
    const h = registeredHandlers();
    await expect(
      h['research:save-config'](
        {},
        basePayload({ docParser: { type: 'mineru', baseUrl: 'https://different.test' } }),
      ),
    ).rejects.toThrow();
    expect(existsSync(path.join(TEST_MODEL_DIR, 'search.yaml'))).toBe(false);
    expect(existsSync(path.join(TEST_MODEL_DIR, 'research-net.yaml'))).toBe(false);
    expect(readFileSync(parserFile, 'utf8')).toBe('version: 9\n');
  });
});

it('explicitly replaces an invalid non-HTTP configuration with an exact revision and explicit credential clear', async () => {
  const parserFile = path.join(TEST_MODEL_DIR, 'doc-parser.yaml');
  writeFileSync(parserFile, 'type: custom\nbaseUrl: ftp://legacy.test/private\n');
  registerResearchConfigIpc();
  const h = registeredHandlers();
  const loaded = (await h['research:load-config']()) as ResearchConfigView;
  expect(loaded.docParserV2).toMatchObject({ readiness: 'config-invalid' });
  expect(loaded.docParserV2!.migration).toBeUndefined();
  expect(loaded.docParser).toEqual({});
  await h['research:save-config'](
    {},
    basePayload({
      docParser: loaded.docParser,
      docParserV2: {
        version: 2,
        expectedRevision: loaded.docParserV2!.revision,
        ...DEFAULT_DOC_PARSER_V2_SETTINGS,
        onlineApiKey: null,
      },
    }),
  );
  expect(((await h['research:load-config']()) as ResearchConfigView).docParserV2!.readiness).toBe(
    'local-runtime-not-ready',
  );
});

describe('CR134 known parser IO degrades only the optional parser view', () => {
  it('CR134 real parser directory leaves readable search/net and unavailable parser without authorizing a save', async () => {
    const config = await import('../main/ipc/configIpc');
    writeSearchConfig({ jinaFallbackEnabled: true });
    config.writeResearchNetConfig({ proxyMode: 'off' });
    mkdirSync(path.join(TEST_MODEL_DIR, 'doc-parser.yaml'));
    registerResearchConfigIpc();
    const h = registeredHandlers();
    const view = (await h['research:load-config']()) as ResearchConfigView;
    expect(view.search.jinaFallbackEnabled).toBe(true);
    expect(view.net.proxyMode).toBe('off');
    expect(view).not.toHaveProperty('docParserV2');
    const search = readFileSync(path.join(TEST_MODEL_DIR, 'search-config.yaml'));
    await expect(h['research:save-config']({}, basePayload())).rejects.toThrow('storage failed');
    expect(readFileSync(path.join(TEST_MODEL_DIR, 'search-config.yaml'))).toEqual(search);
  });
  it('CR134 propagates non-IO domain and programming failures instead of fabricating absence', async () => {
    const parser = await import('../main/research/docParserConfigV2');
    const { MineruConfigError } = await import('../main/research/docParserConfigV2');
    const spy = vi.spyOn(parser, 'readDocParserV2View');
    registerResearchConfigIpc();
    const h = registeredHandlers();
    try {
      for (const error of [
        new MineruConfigError('invalid'),
        Object.assign(new Error('programming failure'), { code: 'io' }),
      ]) {
        spy.mockImplementationOnce(() => {
          throw error;
        });
        await expect(h['research:load-config']()).rejects.toThrow(error);
      }
    } finally {
      spy.mockRestore();
    }
  });
});
describe('CR136 committed search prefix persists cleanly before suffix failure', () => {
  it.each(['net', 'parser'] as const)(
    'CR136 %s suffix error preserves committed search prefix and releases parser lock',
    async (failure) => {
      const config = await import('../main/ipc/configIpc');
      const parser = await import('../main/research/docParserConfigV2');
      if (failure === 'net')
        parser.writeDocParserConfig({ type: 'custom', baseUrl: 'http://192.168.1.9:8000/private' });
      writeSearchConfig({ jinaFallbackEnabled: false, engineOrder: ['bing'] });
      const parsedBefore = existsSync(path.join(TEST_MODEL_DIR, 'doc-parser.yaml'))
        ? readFileSync(path.join(TEST_MODEL_DIR, 'doc-parser.yaml'))
        : undefined;
      const originalNet = config.writeResearchNetConfig;
      let netSuffixError: unknown;
      const net = vi.spyOn(config, 'writeResearchNetConfig').mockImplementation((value) => {
        try {
          originalNet(value);
          if (failure === 'parser') mkdirSync(path.join(TEST_MODEL_DIR, 'doc-parser.yaml'));
        } catch (error) {
          netSuffixError = error;
          throw error;
        }
      });
      if (failure === 'net') mkdirSync(path.join(TEST_MODEL_DIR, 'research-net.yaml'));
      registerResearchConfigIpc();
      const h = registeredHandlers();
      const payload = basePayload({
        search: { jinaFallbackEnabled: true, engineOrder: ['searxng-builtin', 'bing'] },
      });
      if (failure === 'parser')
        payload.docParserV2 = {
          version: 2,
          expectedRevision: 'absent',
          ...DEFAULT_DOC_PARSER_V2_SETTINGS,
        };
      try {
        let suffixError: unknown;
        try {
          await h['research:save-config']({}, payload);
        } catch (error) {
          suffixError = error;
        }
        expect(suffixError).toBeInstanceOf(Error);
        expect(net).toHaveBeenCalledTimes(1);
        if (failure === 'net') expect(suffixError).toBe(netSuffixError);
        else expect(suffixError).toMatchObject({ name: 'MineruConfigError', code: 'io' });
        expect(readSearchConfig().jinaFallbackEnabled).toBe(true);
        expect(readSearchConfig().engineOrder).toEqual(['searxng-builtin', 'bing']);
        if (parsedBefore)
          expect(readFileSync(path.join(TEST_MODEL_DIR, 'doc-parser.yaml'))).toEqual(parsedBefore);
        expect(existsSync(path.join(TEST_MODEL_DIR, 'doc-parser.yaml.lock'))).toBe(false);
      } finally {
        net.mockRestore();
      }
    },
  );
});

it('never echoes legacy URL credentials/query and preserves its exact main bytes until explicit fingerprint migration', async () => {
  const raw =
    'type: custom\nbaseUrl: https://user:fixture-password@legacy.test/path?token=fixture-query\n';
  const file = path.join(TEST_MODEL_DIR, 'doc-parser.yaml');
  writeFileSync(file, raw);
  registerResearchConfigIpc();
  const h = registeredHandlers();
  const view = (await h['research:load-config']()) as ResearchConfigView;
  expect(view.docParser).toEqual({});
  expect(JSON.stringify(view)).not.toMatch(/fixture-password|fixture-query|\/path\?token=/);
  expect(view.docParserV2?.migration?.legacyEndpointDisplay).toBe('https://legacy.test');
  expect(view.docParserV2?.migration?.legacyFingerprint).toMatch(/^sha256:/);
  await h['research:save-config']({}, basePayload({ docParser: view.docParser }));
  expect(readFileSync(file, 'utf8')).toBe(raw);
  expect(probeDocParser).not.toHaveBeenCalled();
});

describe('document parser action ports', () => {
  const global = { scope: 'global', materialId: 'fixture-material' };
  const project = {
    scope: 'project',
    projectPath: '/pure/canary-project',
    materialId: 'fixture-material',
  };
  const request = (target: object) => ({
    target,
    action: 'start',
    expectedConfigRevision: 'fixture-config',
  });
  function event() {
    const frame = {};
    return { sender: { id: 41, mainFrame: frame, isDestroyed: () => false }, senderFrame: frame };
  }
  function gate() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  beforeEach(() => {
    parserPorts.project.mockReset();
    parserPorts.stateRead.mockReset();
    getSenderWatchedProjectDir.mockReturnValue('/pure/canary-project');
  });
  it('forwards Main activation through the real research registrar, waits, requalifies owner, then calls the actual action seam', async () => {
    const waiting = gate(),
      current = vi.fn();
    const activate = vi.fn(async () => {
      await waiting.promise;
      return current;
    });
    registerResearchConfigIpc(activate);
    const h = registeredHandlers(),
      e = event();
    const result = Object.freeze({ fixture: 'actual-service-result' });
    parserPorts.action.mockResolvedValueOnce(result);
    const flight = h['research:document-parse-action'](e, request(global));
    expect(activate).toHaveBeenCalledExactlyOnceWith(e);
    expect(parserPorts.action).not.toHaveBeenCalled();
    waiting.resolve();
    await expect(flight).resolves.toBe(result);
    expect(current).toHaveBeenCalledOnce();
    expect(parserPorts.action).toHaveBeenCalledWith(request(global), e);
    expect(current.mock.invocationCallOrder[0]).toBeLessThan(
      parserPorts.action.mock.invocationCallOrder[0]!,
    );
    expect(parserPorts.project).not.toHaveBeenCalled();
  });
  it('refuses global actions without the Main port instead of opening a missing owner or bypassing registration', async () => {
    registerResearchConfigIpc();
    await expect(
      registeredHandlers()['research:document-parse-action'](event(), request(global)),
    ).rejects.toThrow('mineru-global-owner-activation-unavailable');
    expect(parserPorts.action).not.toHaveBeenCalled();
    expect(parserPorts.project).not.toHaveBeenCalled();
  });
  it('preserves project owner activation and rechecks its watched project after the await', async () => {
    const waiting = gate(),
      activate = vi.fn();
    parserPorts.project.mockReturnValueOnce(waiting.promise);
    registerResearchConfigIpc(activate);
    const flight = registeredHandlers()['research:document-parse-action'](
      event(),
      request(project),
    );
    expect(parserPorts.project).toHaveBeenCalledExactlyOnceWith(
      project.projectPath,
      expect.any(Function),
    );
    getSenderWatchedProjectDir.mockReturnValue('/pure/other-project');
    waiting.resolve();
    await expect(flight).rejects.toThrow('mineru-project-frame-mismatch');
    expect(activate).not.toHaveBeenCalled();
    expect(parserPorts.action).not.toHaveBeenCalled();
  });
  it('rechecks the real current main frame before any post-registration action', async () => {
    const waiting = gate(),
      current = vi.fn(),
      activate = vi.fn(async () => {
        await waiting.promise;
        return current;
      });
    registerResearchConfigIpc(activate);
    const e = event(),
      flight = registeredHandlers()['research:document-parse-action'](e, request(global));
    e.sender.mainFrame = {};
    waiting.resolve();
    await expect(flight).rejects.toThrow('untrusted-frame');
    expect(parserPorts.action).not.toHaveBeenCalled();
  });
  it('preserves the exact stale/retired owner assertion failure without calling the service', async () => {
    const failure = new Error('global-material-source-owner-changed'),
      activate = vi.fn(async () => () => {
        throw failure;
      });
    registerResearchConfigIpc(activate);
    await expect(
      registeredHandlers()['research:document-parse-action'](event(), request(global)),
    ).rejects.toBe(failure);
    expect(parserPorts.action).not.toHaveBeenCalled();
  });
  it('state, asset and settings reads remain inert with both global and project targets', async () => {
    const activate = vi.fn();
    registerResearchConfigIpc(activate);
    const h = registeredHandlers();
    for (const target of [global, project]) {
      await h['research:document-parse-state'](event(), target);
      await h['research:document-parse-asset'](
        event(),
        target,
        '11111111-1111-4111-8111-111111111111',
        'a'.repeat(64),
      );
    }
    await h['research:load-config']({});
    expect(activate).not.toHaveBeenCalled();
    expect(parserPorts.project).not.toHaveBeenCalled();
    expect(parserPorts.action).not.toHaveBeenCalled();
    expect(parserPorts.state).toHaveBeenCalledTimes(2);
    expect(parserPorts.asset).toHaveBeenCalledTimes(2);
  });
});

describe('MinerU local readiness, disabledFreeEngines, API key linkage & managed tools IPC', () => {
  it('promotes MinerU local readiness to ready and populates calibratedTiers when local tier is calibrated', async () => {
    const runtimeMod = await import('../main/research/documentParserRuntime');
    const spy = vi
      .spyOn(runtimeMod, 'documentParserLocalCapability')
      .mockImplementation((tier) =>
        tier === 'basic'
          ? { available: true, recommendOnline: false }
          : { available: false, reason: 'selected-tier-not-calibrated', recommendOnline: true },
      );
    try {
      registerResearchConfigIpc();
      const h = registeredHandlers();
      const view = (await h['research:load-config']()) as ResearchConfigView;
      expect(view.docParserV2?.local.tier).toBe('basic');
      expect(view.docParserV2?.readiness).toBe('ready');
      expect(view.docParserV2?.calibratedTiers).toEqual(['basic']);
    } finally {
      spy.mockRestore();
    }
  });

  it('round-trips disabledFreeEngines and auto-enables newly submitted API key engines when enabledApiEngines is omitted', async () => {
    registerResearchConfigIpc();
    const h = registeredHandlers();

    await h['research:save-config'](
      {},
      basePayload({
        search: {
          jinaFallbackEnabled: false,
          disabledFreeEngines: ['bing-html', 'sogou-html'],
          tavilyApiKey: 'tvly-auto-link',
          braveApiKey: 'brave-auto-link',
        },
      }),
    );

    const view1 = (await h['research:load-config']()) as ResearchConfigView;
    expect(view1.search.disabledFreeEngines).toEqual(['bing-html', 'sogou-html']);
    expect(view1.search.enabledApiEngines).toEqual(['tavily', 'brave']);

    // Clearing disabledFreeEngines by omitting it on save resets it cleanly
    await h['research:save-config'](
      {},
      basePayload({
        search: {
          jinaFallbackEnabled: false,
          enabledApiEngines: ['tavily'],
        },
      }),
    );
    const view2 = (await h['research:load-config']()) as ResearchConfigView;
    expect(view2.search.disabledFreeEngines).toBeUndefined();
    expect(view2.search.enabledApiEngines).toEqual(['tavily']);
  });

  it('exposes managed tools status and action IPC channels cleanly', async () => {
    const managedMod = await import('../main/research/managedTools');
    managedMod._setManagedToolsRootForTest(TEST_MODEL_DIR);
    managedMod._setManagedToolsDepsForTest({
      env: {},
      homedir: TEST_MODEL_DIR,
      regQueryFn: () => null,
    });
    try {
      registerResearchConfigIpc();
      const h = registeredHandlers();
      const initial = (await h['research:managed-tools-status']()) as {
        asrMode: string;
        tools: Record<string, { state: string }>;
      };
      expect(initial.asrMode).toBe('api');
      expect(Object.keys(initial.tools).sort()).toEqual(['browser', 'ffmpeg', 'whisper', 'ytDlp']);

      const updated = (await h['research:managed-tools-action'](
        {},
        { action: 'set-asr-mode', asrMode: 'local' },
      )) as { asrMode: string };
      expect(updated.asrMode).toBe('local');
    } finally {
      managedMod._resetManagedToolsStateForTest();
      managedMod._setManagedToolsDepsForTest(null);
      managedMod._setManagedToolsRootForTest(null);
    }
  });

  it('computes all 7 *KeySet flags on research:load-config with ZERO safeStorage.decryptString calls', async () => {
    safeStorage.isEncryptionAvailable.mockReturnValue(true);
    safeStorage.encryptString.mockImplementation((value: string) => Buffer.from(`v10${value}`));
    safeStorage.decryptString.mockImplementation((value: Buffer) => value.toString().slice(3));

    registerResearchConfigIpc();
    const h = registeredHandlers();
    const validGrokSession = JSON.stringify({
      key: 'session-access-token-123456',
      oidc_issuer: 'https://auth.x.ai',
    });

    await h['research:save-config'](
      {},
      basePayload({
        search: {
          jinaFallbackEnabled: false,
          tavilyApiKey: 'tvly-secret',
          bochaApiKey: 'bocha-secret',
          anysearchApiKey: 'any-secret',
          braveApiKey: 'brave-secret',
          exaApiKey: 'exa-secret',
          xaiApiKey: 'xai-secret',
          grokSessionJson: validGrokSession,
        },
      }),
    );

    safeStorage.decryptString.mockClear();
    const view = (await h['research:load-config']({})) as ResearchConfigView;
    expect(safeStorage.decryptString).not.toHaveBeenCalled();
    expect(view.search).toMatchObject({
      tavilyApiKey: '',
      bochaApiKey: '',
      anysearchApiKey: '',
      braveApiKey: '',
      exaApiKey: '',
      xaiApiKey: '',
      grokSessionJson: '',
      tavilyApiKeySet: true,
      bochaApiKeySet: true,
      anysearchApiKeySet: true,
      braveApiKeySet: true,
      exaApiKeySet: true,
      xaiApiKeySet: true,
      grokSessionSet: true,
    });

    // Actual search config reader still decrypts plaintext keys when needed for outbound search
    const runtimeConfig = readSearchConfig();
    expect(runtimeConfig.tavilyApiKey).toBe('tvly-secret');
    expect(safeStorage.decryptString).toHaveBeenCalled();
  });

  it('auto-defaults MinerU to local ready when local bundle is provisioned and user has not customized doc-parser.yaml, while preserving explicit online mode', async () => {
    const docParserV2Mod = await import('../main/research/docParserConfigV2');
    docParserV2Mod._setProvisionedMineruTiersForTest(['basic']);
    try {
      registerResearchConfigIpc();
      const h = registeredHandlers();

      const defaultView = (await h['research:load-config']({})) as ResearchConfigView;
      expect(defaultView.docParserV2).toMatchObject({
        revision: 'absent',
        mode: 'local',
        local: { tier: 'basic' },
        readiness: 'ready',
        calibratedTiers: ['basic'],
      });

      // Once user explicitly switches to online mode & saves, user choice is 100% preserved
      await h['research:save-config'](
        {},
        basePayload({
          docParserV2: {
            version: 2,
            expectedRevision: 'absent',
            mode: 'online',
            local: { tier: 'basic', ocrMode: 'auto' },
            online: {
              modelVersion: 'vlm',
              language: 'ch',
              isOcr: false,
              enableFormula: true,
              enableTable: true,
              allowAdultCloudUpload: false,
            },
          } satisfies DocParserV2Save,
        }),
      );

      const savedView = (await h['research:load-config']({})) as ResearchConfigView;
      expect(savedView.docParserV2?.mode).toBe('online');
      expect(savedView.docParserV2?.revision).not.toBe('absent');
    } finally {
      docParserV2Mod._setProvisionedMineruTiersForTest(null);
    }
  });

  it('saves self_hosted config with redacted view + nativeOcrCapability and wires research:probe-doc-parser', async () => {
    probeDocParser.mockResolvedValue({ ok: true, kind: 'mineru' });
    registerResearchConfigIpc();
    const h = registeredHandlers();

    const initial = (await h['research:load-config']({})) as ResearchConfigView;
    expect(initial.docParserV2?.nativeOcrCapability).toBeDefined();

    await h['research:save-config'](
      {},
      basePayload({
        docParserV2: {
          version: 2,
          expectedRevision: initial.docParserV2!.revision,
          ...DEFAULT_DOC_PARSER_V2_SETTINGS,
          mode: 'self_hosted',
          selfHosted: {
            baseUrl: 'http://192.168.1.99:8000/',
            authToken: 'ipc-sh-secret-456',
          },
        },
      }),
    );

    const loaded = (await h['research:load-config']({})) as ResearchConfigView;
    expect(loaded.docParserV2).toMatchObject({
      mode: 'self_hosted',
      readiness: 'ready',
      selfHosted: {
        baseUrl: 'http://192.168.1.99:8000',
        hasAuthToken: true,
        authTokenMask: '••••••••',
      },
    });
    expect(JSON.stringify(loaded)).not.toContain('ipc-sh-secret-456');

    const probed = await h['research:probe-doc-parser']();
    expect(probeDocParser).toHaveBeenCalledWith({ force: true });
    expect(probed).toEqual({ ok: true, kind: 'mineru' });
  });
});
