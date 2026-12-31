/**
 * Search config tests (Story 3.6 WP4 / design D9, updated 2026-11-29).
 *
 * Covers: `searchConfigSchema` boundary (defaults + `.min(1)` optional-array
 * two-state contract + legacy field tolerance), `search-config.yaml` sidecar
 * round-trip & legacy migration (`searxngUrls`/`searxngLocalhostProbe` ignored,
 * `searxng-local` -> `searxng-builtin`, `searxng` dropped), and
 * `buildEngineAdapters` resolution matrix.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SEARCH_ENGINE_ORDER, searchConfigSchema } from '@closure/shared-contracts';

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
} = vi.hoisted(() => ({
  handle: vi.fn(),
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptString: vi.fn((value: string) => Buffer.from(`v10${value}`, 'utf-8')),
    decryptString: vi.fn((buf: Buffer) => buf.toString('utf-8').slice(3)),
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
}));

vi.mock('electron', () => ({
  ipcMain: { handle },
  safeStorage,
  session: { defaultSession: { setProxy } },
  net: { fetch: vi.fn() },
}));
vi.mock('../main/db/closureIndexer', () => ({ reindexAll }));
vi.mock('../main/db/closureCraftIndexer', () => ({ reindexAllCraft }));
vi.mock('../main/db/assetCardsIndexer', () => ({ reindexAssetCards }));
vi.mock('../main/db/settingMdIndexer', () => ({ reindexAllSettingMd }));
vi.mock('@closure/storage-engine/db/projectRepository', () => ({ getProjectById, getProject }));
vi.mock('@closure/storage-engine/db', () => ({ getDb }));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn, info }) }));

import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import {
  buildEngineAdapters,
  engineSpecFromConfig,
  readSearchConfig,
  writeSearchConfig,
} from '@closure/media-research/research/searchConfig';
import { runSearchChain } from '@closure/media-research/research/searchChain';
import { EngineGate, createSearchResultCache } from '@closure/shell-core/research/netGuard';
import { buildSearchBoostEngineRegistry } from '@closure/media-research/research/searchBoostEngines';
import type { EngineFetchResult, EngineFetcher } from '@closure/media-research/research/searchEngines';
import type { SearchConfig } from '@closure/shared-contracts';

const TEST_MODEL_DIR = path.join(process.cwd(), 'test-tmp-search-config');

beforeEach(() => {
  vi.clearAllMocks();
  setProxy.mockReset().mockResolvedValue(undefined);
  getDb.mockReturnValue({ prepare: () => ({ all: () => [] }) });
  _setModelConfigDirForTest(TEST_MODEL_DIR);
  rmBestEffort(TEST_MODEL_DIR);
});

afterEach(() => {
  _setModelConfigDirForTest(null);
  rmBestEffort(TEST_MODEL_DIR);
});

// ── Schema boundary (shared-contracts) ──

describe('searchConfigSchema', () => {
  it('defaults: zero-key chain with searxng-builtin first in DEFAULT_SEARCH_ENGINE_ORDER', () => {
    expect(searchConfigSchema.parse({})).toEqual({});
    expect(DEFAULT_SEARCH_ENGINE_ORDER[0]).toBe('searxng-builtin');
  });

  it('tolerates and strips legacy searxngUrls / searxngLocalhostProbe fields without failing', () => {
    const parsed = searchConfigSchema.parse({
      searxngUrls: ['http://127.0.0.1:8888'],
      searxngLocalhostProbe: true,
      jinaFallbackEnabled: false,
    });
    expect(parsed).toEqual({ jinaFallbackEnabled: false });
    expect('searxngUrls' in parsed).toBe(false);
    expect('searxngLocalhostProbe' in parsed).toBe(false);
  });

  it('optional arrays are two-state: empty [] rejected, >=1 accepted (spec convention)', () => {
    expect(() => searchConfigSchema.parse({ engineOrder: [] })).toThrow();
    expect(
      searchConfigSchema.parse({ engineOrder: ['searxng-builtin', 'bing'] }).engineOrder,
    ).toEqual(['searxng-builtin', 'bing']);
  });

  it('keys are optional non-empty trimmed strings; anysearch works without one', () => {
    expect(() => searchConfigSchema.parse({ tavilyApiKey: '   ' })).toThrow();
    expect(
      searchConfigSchema.parse({ anysearchApiKey: undefined }).anysearchApiKey,
    ).toBeUndefined();
  });
});

// ── Sidecar round-trip ──

describe('search-config.yaml sidecar', () => {
  it('absent file → default config', () => {
    expect(readSearchConfig()).toEqual({ jinaFallbackEnabled: false });
  });

  it('write → read round-trips engineOrder + keys cleanly', () => {
    writeSearchConfig({
      engineOrder: ['tavily', 'bing'],
      tavilyApiKey: 'tvly-abc',
    });
    expect(readSearchConfig()).toEqual({
      jinaFallbackEnabled: false,
      engineOrder: ['tavily', 'bing'],
      tavilyApiKey: 'tvly-abc',
    });
    const raw = readFileSync(path.join(TEST_MODEL_DIR, 'search-config.yaml'), 'utf-8');
    expect(raw).toContain('engineOrder.0: tavily');
    expect(raw).not.toContain('searxngLocalhostProbe');
    expect(raw).not.toContain('searxngUrls');
  });

  it('legacy YAML migration: ignores searxngUrls/searxngLocalhostProbe and maps searxng-local -> searxng-builtin', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'search-config.yaml'),
      [
        'searxngLocalhostProbe: true',
        'searxngUrls.0: http://127.0.0.1:8888',
        'engineOrder.0: searxng',
        'engineOrder.1: searxng-local',
        'engineOrder.2: bing',
        'jinaFallbackEnabled: true',
      ].join('\n'),
      'utf-8',
    );
    const loaded = readSearchConfig();
    expect(loaded).toEqual({
      engineOrder: ['searxng-builtin', 'bing'],
      jinaFallbackEnabled: true,
    });
  });

  it('10-11 pools: write → read round-trips brave/exa keys + enabledApiEngines', () => {
    writeSearchConfig({
      braveApiKey: 'BSA-key',
      exaApiKey: 'exa-key',
      enabledApiEngines: ['tavily', 'brave', 'exa'],
    });
    expect(readSearchConfig()).toEqual({
      jinaFallbackEnabled: false,
      braveApiKey: 'BSA-key',
      exaApiKey: 'exa-key',
      enabledApiEngines: ['tavily', 'brave', 'exa'],
    });
    const raw = readFileSync(path.join(TEST_MODEL_DIR, 'search-config.yaml'), 'utf-8');
    expect(raw).toContain('enabledApiEngines.1: "brave"');
  });

  it('10-11 fetch: jinaFallbackEnabled round-trips; absent sidecar value reads as false (default off)', () => {
    writeSearchConfig({ jinaFallbackEnabled: true });
    expect(readSearchConfig().jinaFallbackEnabled).toBe(true);
    const raw = readFileSync(path.join(TEST_MODEL_DIR, 'search-config.yaml'), 'utf-8');
    expect(raw).toContain('jinaFallbackEnabled: true');
    writeSearchConfig({});
    expect(readSearchConfig().jinaFallbackEnabled).toBe(false);
  });

  it('root correction: enabledApiEngines is VERBATIM through the sidecar — padding, duplicates, whitespace + scalar-looking ids preserved exactly', () => {
    const original = ['brave', 'brave', ' brave ', 'future-engine', '  ', 'true', '123', 'null'];
    writeSearchConfig({ enabledApiEngines: original });
    expect(readSearchConfig().enabledApiEngines).toEqual(original);
    writeSearchConfig({});
    expect(readSearchConfig().enabledApiEngines).toBeUndefined();
    writeSearchConfig({ engineOrder: [' bing '] });
    expect(readSearchConfig().engineOrder).toEqual(['bing']);
  });

  it('root correction: padded/unknown/case/scalar ids stay INERT at the opt-in gate even with stored keys; exact ids enable', () => {
    const base: SearchConfig = {
      braveApiKey: 'BSA-key',
      exaApiKey: 'exa-key',
      enabledApiEngines: [
        'brave',
        'exa',
        ' brave ',
        'future-engine',
        '  ',
        'Brave',
        'brave\u00a0',
        'true',
        '123',
      ],
    };
    const spec = engineSpecFromConfig(base);
    expect([...spec.enabledApiEngines]).toEqual(['brave', 'exa']);
    const registry = buildSearchBoostEngineRegistry(spec);
    expect(registry.brave).toBeDefined();
    expect(registry.exa).toBeDefined();

    const inertSpec = engineSpecFromConfig({
      ...base,
      enabledApiEngines: [' brave ', 'future-engine', '  ', 'Brave', 'true'],
    });
    expect([...inertSpec.enabledApiEngines]).toEqual([]);
    expect(buildSearchBoostEngineRegistry(inertSpec).brave).toBeUndefined();
    expect(buildSearchBoostEngineRegistry(inertSpec).exa).toBeUndefined();
  });

  it('hand-edited PLAINTEXT key still reads (decrypt passes non-encrypted shapes through)', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'search-config.yaml'),
      ['tavilyApiKey: tvly-plain'].join('\n'),
      'utf-8',
    );
    expect(readSearchConfig().tavilyApiKey).toBe('tvly-plain');
  });

  it('corrupt / schema-invalid file degrades to default (never bricks search)', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    const file = path.join(TEST_MODEL_DIR, 'search-config.yaml');
    writeFileSync(file, '::: not [ valid yaml {{{', 'utf-8');
    expect(readSearchConfig()).toEqual({});

    writeFileSync(file, 'jinaFallbackEnabled: maybe\n', 'utf-8');
    expect(readSearchConfig()).toEqual({});
  });

  it('writeSearchConfig REJECTS an invalid config (no silent dead-chain persist)', () => {
    expect(() => writeSearchConfig({ engineOrder: [] })).toThrow();
    expect(existsSync(path.join(TEST_MODEL_DIR, 'search-config.yaml'))).toBe(false);
  });

  it('write → read round-trips wikiSitesOverrides (object-array indexed flat keys)', () => {
    writeSearchConfig({
      wikiSitesOverrides: [
        {
          id: 'prts',
          name: 'PRTS',
          apiBaseUrl: 'https://prts.wiki/',
          searchKind: 'fulltext',
          fulltextOnMirror: true,
        },
        {
          id: 'fandom-ark',
          name: 'Fandom Ark',
          apiBaseUrl: 'https://arknights.fandom.com',
          searchKind: 'opensearch',
        },
      ],
    });
    const read = readSearchConfig().wikiSitesOverrides;
    expect(read).toHaveLength(2);
    expect(read?.[0]).toMatchObject({
      id: 'prts',
      name: 'PRTS',
      searchKind: 'fulltext',
      fulltextOnMirror: true,
    });
    expect(read?.[1]).toMatchObject({ id: 'fandom-ark', searchKind: 'opensearch' });
    expect(read?.[1]?.fulltextOnMirror).toBeUndefined();
    const raw = readFileSync(path.join(TEST_MODEL_DIR, 'search-config.yaml'), 'utf-8');
    expect(raw).toContain('wikiSites.0.id: prts');
    expect(raw).toContain('wikiSites.0.searchKind: fulltext');
    expect(raw).toContain('wikiSites.0.fulltextOnMirror: true');
    expect(raw).toContain('wikiSites.1.apiBaseUrl: https://arknights.fandom.com');
  });

  it('a wikiSites row missing a required field stops the walk (trailing garbage never corrupts earlier rows)', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'search-config.yaml'),
      [
        'wikiSites.0.id: prts',
        'wikiSites.0.name: PRTS',
        'wikiSites.0.apiBaseUrl: https://prts.wiki',
        'wikiSites.0.searchKind: fulltext',
        'wikiSites.1.id: broken',
        'wikiSites.1.name: Broken',
      ].join('\n'),
      'utf-8',
    );
    expect(readSearchConfig().wikiSitesOverrides).toEqual([
      { id: 'prts', name: 'PRTS', apiBaseUrl: 'https://prts.wiki', searchKind: 'fulltext' },
    ]);
  });
});

// ── Engine resolution ──

describe('buildEngineAdapters', () => {
  const fetcher = (async () => ({ status: 500, ok: false, text: '' })) as EngineFetcher;

  it('default order: strictly keyless builtin chain', () => {
    const adapters = buildEngineAdapters({}, { fetcher });
    expect(adapters.map((a) => a.id)).toEqual(expect.arrayContaining(['bing', 'baidu', 'ddg']));
    expect(adapters.every((a) => a.kind === 'builtin')).toBe(true);
  });

  it('configured engines: tavily/bocha need keys; anysearch activates keyless', () => {
    const cfg: SearchConfig = {
      engineOrder: ['tavily', 'bocha', 'anysearch'],
    };
    expect(buildEngineAdapters(cfg, { fetcher }).map((a) => a.id)).toEqual(['anysearch']);

    const full: SearchConfig = {
      ...cfg,
      tavilyApiKey: 'tvly-x',
      bochaApiKey: 'sk-x',
    };
    expect(buildEngineAdapters(full, { fetcher }).map((a) => a.id)).toEqual([
      'tavily',
      'bocha',
      'anysearch',
    ]);
    expect(buildEngineAdapters(full, { fetcher }).every((a) => a.kind === 'configured')).toBe(true);
  });

  it('custom engineOrder respected in order; unknown ids silently skipped (forward compat)', () => {
    const adapters = buildEngineAdapters(
      { engineOrder: ['ddg', 'baidu', 'future-engine', 'bing'] },
      { fetcher },
    );
    expect(adapters.map((a) => a.id)).toEqual(['ddg', 'baidu', 'bing']);
  });

  it('P22/root-acceptance: absent order stays STRICTLY keyless — stored keys add NOTHING (no keyed queue-jump at all)', () => {
    const adapters = buildEngineAdapters(
      {
        tavilyApiKey: 'tvly-x',
        braveApiKey: 'b',
        exaApiKey: 'e',
        bochaApiKey: 'sk-x',
        anysearchApiKey: 'any-x',
        enabledApiEngines: ['tavily', 'brave', 'exa', 'anysearch', 'bocha'],
      },
      { fetcher },
    );
    for (const paidId of ['tavily', 'brave', 'exa', 'bocha', 'anysearch']) {
      expect(adapters.map((a) => a.id)).not.toContain(paidId);
    }
    expect(adapters.map((a) => a.id)).toEqual(expect.arrayContaining(['bing', 'baidu', 'ddg']));
  });

  it('root-acceptance: explicit engineOrder retains deliberate paid-engine selection (bocha via key alone when listed)', () => {
    const adapters = buildEngineAdapters(
      { engineOrder: ['bocha', 'bing'], bochaApiKey: 'sk-x' },
      { fetcher },
    );
    expect(adapters.map((a) => a.id)).toEqual(['bocha', 'bing']);
    expect(adapters[0]?.kind).toBe('configured');
  });

  it('10-11 pools: brave/exa join the sequential chain when explicitly ordered + keyed', () => {
    const adapters = buildEngineAdapters(
      { engineOrder: ['brave', 'exa', 'yahoo', 'exa-free'], braveApiKey: 'b', exaApiKey: 'e' },
      { fetcher },
    );
    expect(adapters.map((a) => a.id)).toEqual(['brave', 'exa', 'yahoo', 'exa-free']);
    expect(adapters.map((a) => a.kind)).toEqual(['configured', 'configured', 'builtin', 'builtin']);
  });

  it('P22: an EXPLICIT engineOrder is fully respected even when upgrade engines are keyed', () => {
    const adapters = buildEngineAdapters(
      {
        engineOrder: ['bing', 'tavily', 'baidu'],
        tavilyApiKey: 'tvly-x',
      },
      { fetcher },
    );
    expect(adapters.map((a) => a.id)).toEqual(['bing', 'tavily', 'baidu']);
  });

  it('hosts are exposed for the chain EngineGate', () => {
    const adapters = buildEngineAdapters({ engineOrder: ['bing'] }, { fetcher });
    expect(adapters[0]?.hosts).toEqual(['www.bing.com']);
  });

  // ── root follow-up fix #3: SHARED per-invocation legacy envelope ──

  function innerFetchStub(routes: Record<string, { status?: number; text?: string }>) {
    const calls: string[] = [];
    const innerFetch = async (url: string): Promise<Response> => {
      calls.push(url);
      for (const [needle, value] of Object.entries(routes)) {
        if (url.includes(needle)) {
          return new Response(value.text ?? '', { status: value.status ?? 200 });
        }
      }
      throw new Error(`network fail: ${url}`);
    };
    return { innerFetch, calls };
  }

  it('follow-up #3: cumulative fallback cannot refresh the shared HTTP budget — later engines are refused, not re-funded', async () => {
    const { innerFetch, calls } = innerFetchStub({
      'www.bing.com': { status: 503, text: '' },
      'html.duckduckgo.com': { status: 503, text: '' },
      'search.yahoo.com': { status: 503, text: '' },
    });
    const cfg: SearchConfig = { engineOrder: ['bing', 'ddg', 'yahoo', 'exa-free'] };
    const adapters = buildEngineAdapters(cfg, {
      innerFetch: innerFetch as never,
      runBounds: { httpBudget: 2, groupDeadlineMs: 30_000 },
    });
    const outcome = await runSearchChain('q', cfg, {
      adapters,
      gate: new EngineGate(0),
      cache: createSearchResultCache({ now: () => 0 }),
      signal: new AbortController().signal,
    });
    expect(calls.length).toBe(2);
    expect(outcome.hits).toEqual([]);
    expect(outcome.failures.map((f) => f.engine)).toEqual(['bing', 'ddg', 'yahoo', 'exa-free']);
    expect(outcome.failures.slice(2).every((f) => f.detail.includes('预算'))).toBe(true);
  });

  it('follow-up #3: the 45s outer deadline is invocation-owned — engines after expiry are refused, never re-funded', async () => {
    const calls: string[] = [];
    const innerFetch = async (url: string): Promise<Response> => {
      calls.push(url);
      if (url.includes('www.bing.com')) {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return new Response('', { status: 503 });
      }
      return new Response('', { status: 503 });
    };
    const cfg: SearchConfig = { engineOrder: ['bing', 'ddg'] };
    const adapters = buildEngineAdapters(cfg, {
      innerFetch: innerFetch as never,
      runBounds: { httpBudget: 24, groupDeadlineMs: 60 },
    });
    const outcome = await runSearchChain('q', cfg, {
      adapters,
      gate: new EngineGate(0),
      cache: createSearchResultCache({ now: () => 0 }),
      signal: new AbortController().signal,
    });
    expect(calls.every((u) => u.includes('www.bing.com'))).toBe(true);
    expect(calls.some((u) => u.includes('duckduckgo.com'))).toBe(false);
    expect(outcome.failures.find((f) => f.engine === 'ddg')?.detail).toContain('预算');
  });

  it('follow-up #2: explicit engineOrder: [anysearch] + stored key → keyed adapter (deliberate selection)', async () => {
    const fetcherCalls: Array<{ url: string; headers?: Record<string, string> }> = [];
    const keyedFetcher: EngineFetcher = async (url, init = {}) => {
      fetcherCalls.push({ url, headers: init.headers });
      return {
        status: 200,
        ok: true,
        text: JSON.stringify({
          code: 0,
          data: { results: [{ title: 't', url: 'https://any.example.com/1' }] },
        }),
      } as EngineFetchResult;
    };
    const adapters = buildEngineAdapters(
      { engineOrder: ['anysearch'], anysearchApiKey: 'any-key' },
      { fetcher: keyedFetcher },
    );
    expect(adapters.map((a) => a.id)).toEqual(['anysearch']);
    const hits = await adapters[0]!.search('q', new AbortController().signal);
    expect(hits.length).toBe(1);
    expect((fetcherCalls[0]?.headers as Record<string, string>).authorization).toBe(
      'Bearer any-key',
    );

    const anonCalls: Array<{ headers?: Record<string, string> }> = [];
    const anonFetcher: EngineFetcher = async (url, init = {}) => {
      anonCalls.push({ headers: init.headers });
      return {
        status: 200,
        ok: true,
        text: JSON.stringify({
          code: 0,
          data: { results: [{ title: 't', url: 'https://any.example.com/1' }] },
        }),
      } as EngineFetchResult;
    };
    const anonAdapters = buildEngineAdapters(
      { engineOrder: ['anysearch'] },
      { fetcher: anonFetcher },
    );
    await anonAdapters[0]!.search('q', new AbortController().signal);
    expect((anonCalls[0]?.headers as Record<string, string>).authorization).toBeUndefined();
  });
});
