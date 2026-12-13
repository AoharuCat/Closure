import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

type MockWin = {
  isDestroyed: () => boolean;
  webContents: {
    isDestroyed: () => boolean;
    send: ReturnType<typeof vi.fn>;
  };
};

const mocks = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  windows: [] as MockWin[],
  showSaveDialog: vi.fn(),
  fromWebContents: vi.fn(),
  oauthListener: null as ((serverId: string, url: URL) => void) | null,
  isPackaged: false,
  downloadedOptsLog: [] as Array<Record<string, unknown>>,
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => path.join(os.tmpdir(), 'closure-round10-userdata'),
    getVersion: () => '0.5.0',
    get isPackaged() {
      return mocks.isPackaged;
    },
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.ipcHandlers.set(channel, handler);
    }),
    on: vi.fn(),
    removeHandler: vi.fn((channel: string) => {
      mocks.ipcHandlers.delete(channel);
    }),
  },
  BrowserWindow: {
    getAllWindows: () => mocks.windows,
    fromWebContents: (...args: unknown[]) => mocks.fromWebContents(...args),
  },
  dialog: {
    showSaveDialog: (...args: unknown[]) => mocks.showSaveDialog(...args),
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'dpapi',
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
  },
  shell: {
    openExternal: vi.fn(),
  },
}));

vi.mock('electron-updater', () => ({
  default: {
    autoUpdater: {
      autoDownload: false,
      autoInstallOnAppQuit: true,
      on: vi.fn(),
      checkForUpdates: vi.fn(async () => null),
      downloadUpdate: vi.fn(async () => undefined),
      quitAndInstall: vi.fn(),
    },
  },
}));

vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  ensureDialogueHost: vi.fn(),
  setMcpOAuthRedirectListener: vi.fn((cb: (serverId: string, url: URL) => void) => {
    mocks.oauthListener = cb;
  }),
}));

vi.mock('../main/tools/verifiedArtifactDownloader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/tools/verifiedArtifactDownloader')>();
  const origDownloadToBuffer = actual.downloadVerifiedArtifactToBuffer;
  const OrigDownloader = actual.VerifiedArtifactDownloader;
  class SpyVerifiedArtifactDownloader extends OrigDownloader {
    constructor(defaults: ConstructorParameters<typeof OrigDownloader>[0] = {}) {
      mocks.downloadedOptsLog.push({
        kind: 'VerifiedArtifactDownloader',
        fetchFn: defaults.fetchFn,
        guard: defaults.guard,
      });
      super(defaults);
    }
  }
  return {
    ...actual,
    VerifiedArtifactDownloader: SpyVerifiedArtifactDownloader,
    downloadVerifiedArtifactToBuffer: vi.fn(
      async (opts: Parameters<typeof origDownloadToBuffer>[0]) => {
        mocks.downloadedOptsLog.push({
          kind: 'downloadVerifiedArtifactToBuffer',
          fetchFn: opts.fetchFn,
          guard: opts.guard,
          url: opts.url,
        });
        if (opts.url === 'https://example.com/round10-prod-probe.csv') {
          throw new Error('round10-prod-probe-intercepted');
        }
        return origDownloadToBuffer(opts);
      },
    ),
  };
});

import { visualOperationProposalSchema, visualPipelineJobSchema } from '@closure/shared-contracts';
import { createSsrfGuardedImageDownloadFetch } from '../main/ipc/modelGatewayIpc';
import { createControlledVisualPipelineExecutor } from '../main/imageStudio/visualPipelineService';
import { SsrfPinnedError } from '../main/net/systemFetch';
import { installCommunityPack } from '../main/imageStudio/communityDictionaryDownloader';
import {
  _resetManagedToolsStateForTest,
  _setManagedToolsDepsForTest,
  _setManagedToolsRootForTest,
  runManagedToolAction,
} from '../main/research/managedTools';
import {
  buildProjectChapterTrackMap,
  readProjectChapterTrackMetadata,
} from '../main/ipc/showcaseExecutionPolicy';
import {
  clearEphemeralShowcaseProject,
  registerEphemeralShowcaseProject,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '../main/db/projectRepository';
import { registerCharacterGraphExportIpc } from '../main/ipc/characterGraphExportIpc';
import { notifyUI } from '../main/ipc/toolNotify';
import { registerMcpEntryIpc } from '../main/ipc/mcpEntryIpc';
import { checkForUpdateOnStartup, registerUpdateIpc } from '../main/ipc/updateIpc';

function makeWindow(
  opts: { winDestroyed?: boolean; wcDestroyed?: boolean; throwOnSend?: boolean } = {},
): MockWin {
  const send = vi.fn(() => {
    if (opts.throwOnSend) {
      throw new Error('Object has been destroyed');
    }
  });
  return {
    isDestroyed: () => opts.winDestroyed === true,
    webContents: {
      isDestroyed: () => opts.wcDestroyed === true,
      send,
    },
  };
}

function makeMainFrameEvent(): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: 1, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

describe('Round 10 — Net/Security/Export/Broadcast fixes', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-round10-netsec-'));
    mocks.ipcHandlers.clear();
    mocks.windows = [];
    mocks.showSaveDialog.mockReset();
    mocks.fromWebContents.mockReset();
    mocks.oauthListener = null;
    mocks.isPackaged = false;
    mocks.downloadedOptsLog.length = 0;
    clearEphemeralShowcaseProject();
  });

  afterEach(() => {
    _resetManagedToolsStateForTest();
    _setManagedToolsDepsForTest(null);
    _setManagedToolsRootForTest(null);
    clearEphemeralShowcaseProject();
    rmBestEffort(tmpRoot);
  });

  describe('P1-1: createSsrfGuardedImageDownloadFetch (direct IP pinning + proxy fallback + redirect revalidation)', () => {
    it('blocks loopback, private IP, and DNS-rebinding on direct path via TCP IP-pinned fetch', async () => {
      const directFetch = vi.fn<typeof fetch>();
      const imageFetch = createSsrfGuardedImageDownloadFetch({
        proxyResolver: async () => null,
        directFetch,
        resolveHost: async (host) => {
          if (host === 'rebind.example.test') return ['127.0.0.1'];
          if (host === 'meta.example.test') return ['169.254.169.254'];
          return ['93.184.216.34'];
        },
      });

      await expect(imageFetch('http://127.0.0.1/a.png')).rejects.toBeInstanceOf(SsrfPinnedError);
      await expect(imageFetch('http://localhost/a.png')).rejects.toBeInstanceOf(SsrfPinnedError);
      await expect(imageFetch('https://rebind.example.test/a.png')).rejects.toBeInstanceOf(
        SsrfPinnedError,
      );
      await expect(imageFetch('https://meta.example.test/a.png')).rejects.toBeInstanceOf(
        SsrfPinnedError,
      );
      await expect(imageFetch('file:///etc/passwd')).rejects.toBeInstanceOf(SsrfPinnedError);
      expect(directFetch).not.toHaveBeenCalled();
    });

    it('follows safe redirects with cross-origin credential stripping and blocks redirect hop to private IP', async () => {
      const seenHeaders: Array<Record<string, string>> = [];
      const directFetch = vi.fn<typeof fetch>(async (url, init) => {
        const hdrs = new Headers(init?.headers);
        seenHeaders.push(Object.fromEntries(hdrs.entries()));
        expect((init as { dispatcher?: unknown })?.dispatcher).toBeDefined();
        const u = String(url);
        if (u === 'https://api.example.test/img') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://cdn.other.test/final.png' },
          });
        }
        if (u === 'https://evil.example.test/bounce') {
          return new Response(null, {
            status: 302,
            headers: { location: 'http://127.0.0.1/internal.png' },
          });
        }
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      });

      const imageFetch = createSsrfGuardedImageDownloadFetch({
        proxyResolver: async () => null,
        directFetch,
        resolveHost: async () => ['93.184.216.34'],
      });

      const okRes = await imageFetch('https://api.example.test/img', {
        headers: { Authorization: 'Bearer secret-token', Cookie: 'sid=1' },
      });
      expect(okRes.status).toBe(200);
      expect(seenHeaders[0].authorization).toBe('Bearer secret-token');
      expect(seenHeaders[1].authorization).toBeUndefined();
      expect(seenHeaders[1].cookie).toBeUndefined();

      await expect(imageFetch('https://evil.example.test/bounce')).rejects.toBeInstanceOf(
        SsrfPinnedError,
      );
    });

    it('uses per-hop SSRF validation + proxyFetch without direct dispatcher when an active proxy is detected', async () => {
      const resolvedHosts: string[] = [];
      const proxyFetch = vi.fn<typeof fetch>(async (url, init) => {
        expect(init?.redirect).toBe('manual');
        expect((init as { dispatcher?: unknown })?.dispatcher).toBeUndefined();
        if (String(url) === 'https://api.example.test/img') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://cdn.example.test/real.png' },
          });
        }
        return new Response(new Uint8Array([9, 8, 7]), { status: 200 });
      });
      const directFetch = vi.fn<typeof fetch>();

      const imageFetch = createSsrfGuardedImageDownloadFetch({
        proxyResolver: async () => 'PROXY http://127.0.0.1:7890',
        directFetch,
        proxyFetch,
        resolveHost: async (host) => {
          resolvedHosts.push(host);
          return ['93.184.216.34'];
        },
      });

      const res = await imageFetch('https://api.example.test/img');
      expect(res.status).toBe(200);
      expect(directFetch).not.toHaveBeenCalled();
      expect(proxyFetch).toHaveBeenCalledTimes(2);
      expect(resolvedHosts).toEqual(['api.example.test', 'cdn.example.test']);
    });

    it('visualPipelineService createControlledVisualPipelineExecutor injects SSRF-guarded imageFetch into callCtx', async () => {
      const projDir = path.join(tmpRoot, 'vp-proj');
      fs.mkdirSync(projDir, { recursive: true });
      let capturedImageFetch: typeof fetch | undefined;
      const requestOpenAiImage = vi.fn(async (_model, _req, ctx) => {
        capturedImageFetch = (ctx as { imageFetch?: typeof fetch } | undefined)?.imageFetch;
        return { model: 'gpt-image-1', images: [] };
      });
      const resolvedModel = {
        keyId: 'k-oai',
        modelId: 'gpt-image-1',
        protocol: 'openai-compatible' as const,
        capability: 'image' as const,
        apiKey: 'sk-test',
        baseUrl: 'https://api.example.test/v1',
      };
      const executor = createControlledVisualPipelineExecutor({
        readModelConfig: () => ({
          keys: [
            {
              id: 'k-oai',
              name: 'OpenAI',
              protocol: 'openai-compatible',
              apiKey: 'sk-test',
              baseUrl: 'https://api.example.test/v1',
              models: [
                { id: 'gpt-image-1', alias: 'GPT Image', capability: 'image', enabled: true },
              ],
            },
          ],
        }),
        resolveModelRef: () => resolvedModel,
        resolveProjectPath: () => projDir,
        requestOpenAiImage,
        resolveRatingTrack: () => ({
          track: 'all_ages',
          allowAdult: false,
          ratingScope: 'general',
          source: 'fail_closed',
          reason: 'test',
        }),
      });

      const now = new Date().toISOString();
      const proposal = visualOperationProposalSchema.parse({
        proposalId: 'prop-r10',
        projectId: 'proj-r10',
        sourceOrigin: 'author_ui',
        targetSubjectKind: 'scene',
        targetSubjectId: 'scene-1',
        targetSlot: 'primary',
        engine: 'openai_gpt_image_1_5',
        operationKind: 'generate',
        title: 'Test',
        rationaleZh: '测试',
        compiledPrompt: 'a scenic mountain lake',
        width: 1024,
        height: 1024,
        sampleCount: 1,
        maxImages: 1,
        estimatedAnlas: 17,
        stopAnlas: 0,
        opusFreeEligible: false,
        authorActionId: 'act-1',
        opStatus: 'running',
        createdAt: now,
        updatedAt: now,
      });
      const job = visualPipelineJobSchema.parse({
        jobId: 'job-r10',
        proposalId: 'prop-r10',
        projectId: 'proj-r10',
        engine: 'openai_gpt_image_1_5',
        operationKind: 'generate',
        authorActionId: 'act-1',
        opStatus: 'running',
        totalItems: 1,
        completedItems: 0,
        failedItems: 0,
        unknownItems: 0,
        maxImages: 1,
        estimatedAnlas: 17,
        spentAnlas: 0,
        stopAnlas: 0,
        lastObservedAnlas: 0,
        createdAssetIds: [],
        createdAt: now,
        updatedAt: now,
      });

      const outcome = await executor({
        proposal,
        job,
        itemIndex: 0,
        signal: new AbortController().signal,
      });

      expect(outcome).toMatchObject({
        status: 'failed',
        errorCode: 'VISUAL_PROVIDER_EMPTY_RESPONSE',
      });
      expect(requestOpenAiImage).toHaveBeenCalledTimes(1);
      expect(typeof capturedImageFetch).toBe('function');
      await expect(capturedImageFetch!('http://127.0.0.1/ssrf-check.png')).rejects.toBeInstanceOf(
        SsrfPinnedError,
      );
    });
  });

  describe('P1-2: communityDictionaryDownloader & managedTools pass undefined fetchFn on production path', () => {
    it('communityDictionaryDownloader omits fetchFn & guard in production so VerifiedArtifactDownloader enables IP pinning', async () => {
      const profileDir = path.join(tmpRoot, 'profile-prod');
      fs.mkdirSync(profileDir, { recursive: true });

      await expect(
        installCommunityPack(
          {
            packId: 'custom-url',
            customUrl: 'https://example.com/round10-prod-probe.csv',
            explicitUserConfirmed: true,
          },
          { profileDir },
        ),
      ).rejects.toThrow('round10-prod-probe-intercepted');

      const call = mocks.downloadedOptsLog.find(
        (c) => c.kind === 'downloadVerifiedArtifactToBuffer',
      );
      expect(call).toBeDefined();
      expect(call?.fetchFn).toBeUndefined();
      expect(call?.guard).toBeUndefined();
    });

    it('communityDictionaryDownloader still forwards explicit test fetchImpl when injected', async () => {
      const profileDir = path.join(tmpRoot, 'profile-test');
      fs.mkdirSync(profileDir, { recursive: true });
      const testFetch = vi.fn<typeof fetch>(
        async () => new Response('1girl,0,100,"girl"\n', { status: 200 }),
      );

      const res = await installCommunityPack(
        {
          packId: 'custom-url',
          customUrl: 'https://example.com/tags.csv',
          format: 'csv',
          explicitUserConfirmed: true,
        },
        { profileDir, fetchImpl: testFetch },
      );
      expect(res.indexedEntries).toBeGreaterThanOrEqual(1);
      const call = mocks.downloadedOptsLog.find(
        (c) => c.kind === 'downloadVerifiedArtifactToBuffer',
      );
      expect(call?.fetchFn).toBe(testFetch);
    });

    it('managedTools omits fetchFn & guard in production when depsOverrideForTest.fetchFn is not injected', async () => {
      const toolsRoot = path.join(tmpRoot, 'managed-tools-root');
      fs.mkdirSync(toolsRoot, { recursive: true });
      _setManagedToolsRootForTest(toolsRoot);
      _setManagedToolsDepsForTest({
        platform: 'win32',
        arch: 'x64',
        homedir: path.join(tmpRoot, 'home'),
        env: { PATH: '' },
        regQueryFn: () => null,
        artifactSha256Manifest: {
          'yt-dlp.exe': 'a'.repeat(64),
        },
        // Use a loopback URL so VerifiedArtifactDownloader's fail-closed SSRF check rejects
        // immediately offline without touching the real network.
        toolDownloadUrls: {
          ytDlp: { binaryUrls: ['https://127.0.0.1/yt-dlp.exe'] },
        },
      });

      await runManagedToolAction({ action: 'download', toolId: 'ytDlp' });
      // Wait briefly for background download task to hit VerifiedArtifactDownloader constructor & reject
      await new Promise((r) => setTimeout(r, 80));

      const call = mocks.downloadedOptsLog.find((c) => c.kind === 'VerifiedArtifactDownloader');
      expect(call).toBeDefined();
      expect(call?.fetchFn).toBeUndefined();
      expect(call?.guard).toBeUndefined();
    });
  });

  describe('P2-1: showcaseExecutionPolicy detects frontmatter string content_rating: r18', () => {
    it('marks chapter explicitAdult=true and ratingScope=adult_only when only markdown frontmatter has string content_rating: r18', () => {
      const projDir = path.join(tmpRoot, 'proj-fm-r18');
      fs.mkdirSync(path.join(projDir, 'chapters'), { recursive: true });
      fs.writeFileSync(
        path.join(projDir, 'project.yaml'),
        [
          'meta:',
          '  id: fm-r18-book',
          '  title: 测试书',
          'novel:',
          '  chapters:',
          '    - id: ch-1',
          '      title: 仅frontmatter标r18',
          '    - id: ch-2',
          '      title: yaml写general但frontmatter写r18',
          '      content_rating: general',
          '    - id: ch-3',
          '      title: 全龄普通章',
          '    - id: ch-4',
          '      title: 对象形态r18',
          '      content_rating:',
          '        r18: true',
        ].join('\n'),
        'utf-8',
      );
      fs.writeFileSync(
        path.join(projDir, 'chapters', 'ch-1.md'),
        '---\ntitle: 第一章\ncontent_rating: r18\n---\n正文\n',
        'utf-8',
      );
      fs.writeFileSync(
        path.join(projDir, 'chapters', 'ch-2.md'),
        '---\ntitle: 第二章\ncontent_rating: r18\n---\n正文\n',
        'utf-8',
      );
      fs.writeFileSync(
        path.join(projDir, 'chapters', 'ch-3.md'),
        '---\ntitle: 第三章\ncontent_rating: general\n---\n正文\n',
        'utf-8',
      );
      fs.writeFileSync(path.join(projDir, 'chapters', 'ch-4.md'), '# 第四章\n', 'utf-8');

      const map = buildProjectChapterTrackMap(projDir);
      expect(map.get('ch-1')).toMatchObject({ explicitAdult: true, ratingScope: 'adult_only' });
      expect(map.get('ch-2')).toMatchObject({ explicitAdult: true, ratingScope: 'adult_only' });
      expect(map.get('ch-3')).toMatchObject({ explicitAdult: false, ratingScope: 'general' });
      expect(map.get('ch-4')).toMatchObject({ explicitAdult: true, ratingScope: 'adult_only' });

      expect(readProjectChapterTrackMetadata(projDir, 'ch-1')).toMatchObject({
        explicitAdult: true,
        ratingScope: 'adult_only',
      });
    });
  });

  describe('P2-2: character-graph:save-export blocks .git/, .closure/, 00000 sandbox & non-.json', () => {
    it('rejects dangerous destinations and still allows valid external .json export', async () => {
      const showcaseDir = path.join(tmpRoot, 'showcase-00000');
      fs.mkdirSync(showcaseDir, { recursive: true });
      const now = new Date().toISOString();
      registerEphemeralShowcaseProject({
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        name: '示范书',
        type: 'novel',
        localFingerprint: showcaseDir,
        path: showcaseDir,
        identityBackfillPending: false,
        createdAt: now,
        updatedAt: now,
      });

      mocks.fromWebContents.mockReturnValue({ isDestroyed: () => false });
      registerCharacterGraphExportIpc();
      const handler = mocks.ipcHandlers.get('character-graph:save-export') as (
        event: IpcMainInvokeEvent,
        contents: unknown,
      ) => Promise<'saved' | 'cancelled'>;
      expect(handler).toBeTypeOf('function');

      const gitTarget = path.join(tmpRoot, '.git', 'hooks.json');
      fs.mkdirSync(path.dirname(gitTarget), { recursive: true });
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: gitTarget });
      await expect(handler(makeMainFrameEvent(), '{}')).rejects.toThrow(/protected-git-path/i);
      expect(fs.existsSync(gitTarget)).toBe(false);

      const closureTarget = path.join(tmpRoot, '.closure', 'export.json');
      fs.mkdirSync(path.dirname(closureTarget), { recursive: true });
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: closureTarget });
      await expect(handler(makeMainFrameEvent(), '{}')).rejects.toThrow(
        /internal project metadata/i,
      );
      expect(fs.existsSync(closureTarget)).toBe(false);

      const showcaseTarget = path.join(showcaseDir, 'graph.json');
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: showcaseTarget });
      await expect(handler(makeMainFrameEvent(), '{}')).rejects.toThrow(
        /showcase-sandbox-readonly/i,
      );
      expect(fs.existsSync(showcaseTarget)).toBe(false);

      const badExtTarget = path.join(tmpRoot, 'payload.bat');
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: badExtTarget });
      await expect(handler(makeMainFrameEvent(), '{}')).rejects.toThrow(/extension not allowed/i);
      expect(fs.existsSync(badExtTarget)).toBe(false);

      const validTarget = path.join(tmpRoot, 'character-relationships.json');
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: validTarget });
      expect(await handler(makeMainFrameEvent(), '{"ok":true}')).toBe('saved');
      expect(fs.readFileSync(validTarget, 'utf-8')).toBe('{"ok":true}');
    });
  });

  describe('P2-3: webContents.send destroy guards and per-window try/catch', () => {
    it('notifyUI skips destroyed windows/webContents and isolates per-window throw', () => {
      const destroyedWin = makeWindow({ winDestroyed: true });
      const destroyedWc = makeWindow({ wcDestroyed: true });
      const throwingWin = makeWindow({ throwOnSend: true });
      const healthyWin = makeWindow();
      mocks.windows = [destroyedWin, destroyedWc, throwingWin, healthyWin];

      expect(() => notifyUI({ type: 'cli:text-agent-fallback' })).not.toThrow();
      expect(destroyedWin.webContents.send).not.toHaveBeenCalled();
      expect(destroyedWc.webContents.send).not.toHaveBeenCalled();
      expect(throwingWin.webContents.send).toHaveBeenCalledTimes(1);
      expect(healthyWin.webContents.send).toHaveBeenCalledWith('tool:event', {
        type: 'cli:text-agent-fallback',
      });
    });

    it('updateIpc send skips destroyed window/webContents and catches send exceptions', async () => {
      const destroyedWin = makeWindow({ winDestroyed: true });
      const destroyedWc = makeWindow({ wcDestroyed: true });
      const throwingWin = makeWindow({ throwOnSend: true });
      const healthyWin = makeWindow();

      let currentWin: MockWin | null = destroyedWin;
      registerUpdateIpc(() => currentWin as unknown as Electron.BrowserWindow | null);
      mocks.isPackaged = true;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: true,
          json: async () => ({ tag_name: 'v0.9.0', body: 'notes' }),
        })),
      );

      try {
        await expect(checkForUpdateOnStartup()).resolves.toBeUndefined();
        expect(destroyedWin.webContents.send).not.toHaveBeenCalled();

        currentWin = destroyedWc;
        await expect(checkForUpdateOnStartup()).resolves.toBeUndefined();
        expect(destroyedWc.webContents.send).not.toHaveBeenCalled();

        currentWin = throwingWin;
        await expect(checkForUpdateOnStartup()).resolves.toBeUndefined();
        expect(throwingWin.webContents.send).toHaveBeenCalledTimes(1);

        currentWin = healthyWin;
        await expect(checkForUpdateOnStartup()).resolves.toBeUndefined();
        expect(healthyWin.webContents.send).toHaveBeenCalledWith(
          'update:event',
          expect.objectContaining({ type: 'available', latestVersion: '0.9.0' }),
        );
      } finally {
        mocks.isPackaged = false;
        vi.unstubAllGlobals();
      }
    });

    it('agentIpc notifyRelayProgress and gitIpc notifyGitChanged source guards enforce destroy check + try/catch', () => {
      const agentSrc = fs.readFileSync(path.resolve(__dirname, '../main/ipc/agentIpc.ts'), 'utf-8');
      const gitSrc = fs.readFileSync(path.resolve(__dirname, '../main/ipc/gitIpc.ts'), 'utf-8');
      expect(agentSrc).toMatch(
        /notifyRelayProgress:\s*\(progress\)\s*=>\s*\{[\s\S]{0,260}isDestroyed\?\.\(\)[\s\S]{0,200}try\s*\{\s*w\.webContents\.send\('image-relay-progress',\s*progress\);\s*\}\s*catch\s*\{\}/,
      );
      expect(gitSrc).toMatch(
        /function notifyGitChanged\(projectPath:\s*string\)\s*\{[\s\S]{0,260}isDestroyed\?\.\(\)[\s\S]{0,200}try\s*\{\s*win\.webContents\.send\('tool:event'/,
      );
    });
  });
});
