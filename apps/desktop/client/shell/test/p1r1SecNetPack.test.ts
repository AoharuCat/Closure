import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const TEST_ROOT = vi.hoisted(
  () =>
    (process.env.TEMP ?? process.cwd()) +
    (process.platform === 'win32' ? '\\' : '/') +
    `closure-p1r1-sec-net-pack-${process.pid}`,
);
const USER_DATA_DIR = vi.hoisted(
  () => `${TEST_ROOT}${process.platform === 'win32' ? '\\' : '/'}userData`,
);
const PROFILE_DIR = vi.hoisted(
  () => `${TEST_ROOT}${process.platform === 'win32' ? '\\' : '/'}visual-profile`,
);
const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
);
const capturedBeforeRequest = vi.hoisted(() => ({
  listener: null as
    | null
    | ((details: Record<string, unknown>, cb: (res: { cancel?: boolean }) => void) => void),
}));
const mockSessionFetch = vi.hoisted(() => vi.fn());
const mockShowOpenDialog = vi.hoisted(() => vi.fn());

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: (name: string) => (name === 'userData' ? USER_DATA_DIR : TEST_ROOT),
  },
  dialog: {
    showOpenDialog: mockShowOpenDialog,
  },
  session: {
    fromPartition: () => ({
      fetch: mockSessionFetch,
      webRequest: {
        onBeforeRequest: (
          fn: (details: Record<string, unknown>, cb: (res: { cancel?: boolean }) => void) => void,
        ) => {
          capturedBeforeRequest.listener = fn;
        },
        onBeforeSendHeaders: vi.fn(),
        onHeadersReceived: vi.fn(),
      },
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      on: vi.fn(),
    }),
  },
  net: {
    request: vi.fn(),
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: () => [],
    fromWebContents: () => null,
  },
  shell: {
    openExternal: vi.fn(),
    openPath: vi.fn(),
    showItemInFolder: vi.fn(),
    trashItem: vi.fn(),
  },
}));

import {
  PRESET_HUB_IPC_CHANNELS,
  VISUAL_STUDIO_IPC_CHANNELS,
} from '@closure/shared-contracts/contracts/channels';
import { resolveMediaWorkerPath } from '../main/research/media/mediaDependencies';
import { netFetch } from '../main/research/netFetch';
import { getResearchSession, setResearchSessionAllowlist } from '../main/research/researchSession';
import { netFetchBinary } from '../main/ipc/toolHandlers/analyzeImageHandlers';
import { netFetchPage } from '../main/ipc/toolHandlers/fetchHandlers';
import {
  readGlobalMaterialPreview,
  registerCraftKbAndPresetHubIpc,
} from '../main/ipc/craftKbAndPresetHubIpc';
import { resolveDeepInquiryAllowAdult } from '../main/runtime/deepInquiry/novelContextTools';
import {
  ArtifactIntegrityError,
  ArtifactSecurityError,
  detectActiveSystemProxyRoute,
  downloadVerifiedArtifactToBuffer,
  downloadVerifiedArtifactToFile,
} from '../main/tools/verifiedArtifactDownloader';
import {
  OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG,
  OptionalLocalVisualToolManager,
  VisualPipelineService,
  getSharedVisualPipelineService,
  resetSharedVisualPipelineService,
} from '../main/imageStudio/visualPipelineService';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';
import { registerConfigIpc } from '../main/ipc/configIpc';
import { assertSafePath, assertWritableSafePath } from '../main/core/pathGuard';
import { getGlobalMaterialsRoot } from '../main/db/materialIndexer';
import { setScopePrefs } from '../main/imageStudio/communityDictionaryDownloader';

const shellRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mainFrame = { isDestroyed: () => false };
const fakeMainEvent = {
  sender: { id: 42, mainFrame, isDestroyed: () => false },
  senderFrame: mainFrame,
};

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

describe('P1 Round 1 security, network, dual-track, pipeline ledger & packaging fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ipcHandlers.clear();
    setResearchSessionAllowlist([]);
    process.env.CLOSURE_VISUAL_PROFILE_DIR = PROFILE_DIR;
    rmBestEffort(TEST_ROOT);
    mkdirSync(USER_DATA_DIR, { recursive: true });
    mkdirSync(PROFILE_DIR, { recursive: true });
  });

  afterAll(() => {
    delete process.env.CLOSURE_VISUAL_PROFILE_DIR;
    rmBestEffort(TEST_ROOT);
  });

  it('#1 & #6: unpacks mediaWorker + dsh-video-storyboard across all 4 electron-builder ymls, omits redundant local-embedding/worker, and resolves unpacked path in packaged mode', () => {
    const allYmls = [
      'electron-builder.yml',
      'electron-builder.portable.yml',
      'electron-builder.lite.yml',
      'electron-builder.portable.lite.yml',
    ];
    for (const file of allYmls) {
      const cfg = parseYaml(readFileSync(path.join(shellRoot, file), 'utf8')) as {
        asarUnpack: string[];
        extraResources: Array<{ from?: string; to?: string }>;
      };
      expect(cfg.asarUnpack, `${file} missing mediaWorker.mjs in asarUnpack`).toContain(
        'dist/research-media/mediaWorker.mjs',
      );
      expect(cfg.asarUnpack, `${file} missing dsh-video-storyboard in asarUnpack`).toContain(
        'node_modules/dsh-video-storyboard/**',
      );
      expect(
        cfg.extraResources.some((entry) => entry.to === 'local-embedding/worker'),
        `${file} must not ship redundant local-embedding/worker`,
      ).toBe(false);
    }

    // Packaged mode rewrites app.asar -> app.asar.unpacked and NEVER returns an app.asar path
    const packagedModuleDir = path.join('C:', 'App', 'resources', 'app.asar', 'dist', 'main');
    const expectedUnpacked = path.join(
      'C:',
      'App',
      'resources',
      'app.asar.unpacked',
      'dist',
      'research-media',
      'mediaWorker.mjs',
    );
    const resolved = resolveMediaWorkerPath({
      moduleDir: packagedModuleDir,
      isPackaged: true,
      resourcesPath: path.join('C:', 'App', 'resources'),
      exists: (candidate) => path.resolve(candidate) === path.resolve(expectedUnpacked),
    });
    expect(path.resolve(resolved)).toBe(path.resolve(expectedUnpacked));
    expect(resolved).toContain('app.asar.unpacked');

    // If only app.asar exists (not unpacked), packaged mode MUST fail-closed instead of returning app.asar
    expect(() =>
      resolveMediaWorkerPath({
        moduleDir: packagedModuleDir,
        isPackaged: true,
        resourcesPath: path.join('C:', 'App', 'resources'),
        exists: (candidate) =>
          !candidate.includes('app.asar.unpacked') && candidate.includes('app.asar'),
      }),
    ).toThrow(/media-worker-asset-missing/);
  });

  it('#2: researchSession enforces protocol-only guard (blocks file/javascript/ftp, allows http/https) and netFetch guard defaults to strictRedirect', async () => {
    getResearchSession();
    expect(capturedBeforeRequest.listener).toBeTypeOf('function');
    const checkUrl = (
      url: string,
      resourceType: Electron.OnBeforeRequestListenerDetails['resourceType'] = 'xhr',
    ): boolean => {
      let cancelled = false;
      capturedBeforeRequest.listener!({ url, resourceType }, (res) => {
        cancelled = res.cancel === true;
      });
      return cancelled;
    };
    for (const blockedUrl of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'ftp://example.com/file',
    ]) {
      expect(checkUrl(blockedUrl), `expected ${blockedUrl} to be cancelled`).toBe(true);
    }
    expect(checkUrl('data:text/html,<h1>x</h1>', 'mainFrame')).toBe(true);
    expect(checkUrl('https://example.com/article')).toBe(false);
    expect(checkUrl('http://localhost:3000/api')).toBe(false);

    // Guarded netFetch refuses opaqueredirect by default without falling back to redirect: 'follow'
    const opaqueResponse = {
      status: 0,
      ok: false,
      type: 'opaqueredirect',
      headers: new Headers(),
      body: null,
    } as unknown as Response;
    mockSessionFetch.mockResolvedValue(opaqueResponse);

    await expect(
      netFetch('https://example.com/start', {}, { timeoutMs: 0, guard: async () => {} }),
    ).rejects.toMatchObject({ reason: 'http-status' });
    expect(mockSessionFetch).toHaveBeenCalledTimes(1);
    expect(mockSessionFetch.mock.calls[0][1]).toMatchObject({ redirect: 'manual' });

    // analyzeImageHandlers & fetchHandlers explicitly pass strictRedirect: true
    mockSessionFetch.mockClear();
    await expect(
      netFetchBinary('https://example.com/img.png', new AbortController().signal, {
        allowlist: ['example.com'],
      }),
    ).rejects.toMatchObject({ reason: 'http-status' });
    expect(mockSessionFetch).toHaveBeenCalledTimes(1);

    mockSessionFetch.mockClear();
    await expect(
      netFetchPage('https://example.com/page.html', new AbortController().signal, {
        allowlist: ['example.com'],
      }),
    ).rejects.toMatchObject({ reason: 'http-status' });
    expect(mockSessionFetch).toHaveBeenCalledTimes(1);
  });

  it('#3: EffectiveRatingTrack blocks adult global material preview (including fallback frontmatter) & public_serialized short-circuits deepInquiry allowAdult', async () => {
    const globalRoot = getGlobalMaterialsRoot();
    mkdirSync(globalRoot, { recursive: true });
    const adultFallbackName = `p1r1-adult-test-${process.pid}.md`;
    const adultFallbackPath = path.join(globalRoot, adultFallbackName);
    writeFileSync(
      adultFallbackPath,
      `---\ntitle: 测试素材\nrating_scope: adult_only\ntags:\n  - r18\n---\n${'普通前缀正文。'.repeat(40)}尾部内容`,
      'utf-8',
    );

    try {
      // Direct helper Fail-Closed default (even with offsetChars > 0 past frontmatter!)
      const blockedDirect = readGlobalMaterialPreview({
        materialId: adultFallbackName,
        offsetChars: 120,
        maxChars: 100,
      });
      expect(blockedDirect.found).toBe(false);
      expect(blockedDirect.error).toBe('adult-restricted');

      // IPC handler with no bound project & global adult rail OFF -> refuses forged allowAdult: true
      const disposeCraft = registerCraftKbAndPresetHubIpc();
      try {
        const previewHandler = ipcHandlers.get(PRESET_HUB_IPC_CHANNELS.readGlobalMaterialPreview)!;
        const blockedIpc = previewHandler(fakeMainEvent, {
          materialId: adultFallbackName,
          allowAdult: true,
        }) as { found: boolean; error?: string };
        expect(blockedIpc.found).toBe(false);
        expect(blockedIpc.error).toBe('adult-restricted');

        // After unlocking main-process single-source global adult rail, preview succeeds
        setScopePrefs({ includeLocalAdultRail: true });
        const allowedIpc = previewHandler(fakeMainEvent, {
          materialId: adultFallbackName,
        }) as { found: boolean; content?: string };
        expect(allowedIpc.found).toBe(true);
        expect(allowedIpc.content).toContain('普通前缀正文');
      } finally {
        disposeCraft();
      }
    } finally {
      rmBestEffort(adultFallbackPath);
    }

    // resolveDeepInquiryAllowAdult: public_serialized MUST short-circuit to false even with stale internal_unlocked chapter override
    const pubProj = path.join(TEST_ROOT, 'proj-public-serialized');
    mkdirSync(path.join(pubProj, 'settings'), { recursive: true });
    writeFileSync(
      path.join(pubProj, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'public_serialized' }),
      'utf-8',
    );
    writeFileSync(
      path.join(pubProj, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify({ ch12: { distributionPolicy: { distributionMode: 'internal_unlocked' } } }),
      'utf-8',
    );
    const readCtx = {
      target: { chapterId: 'ch12', episodeId: 'ch12' },
    } as Parameters<typeof resolveDeepInquiryAllowAdult>[1];
    expect(resolveDeepInquiryAllowAdult(pubProj, readCtx)).toBe(false);

    // dual_track_hybrid allows internal_unlocked target chapter, blocks public_platform / unspecified
    const hybridProj = path.join(TEST_ROOT, 'proj-hybrid');
    mkdirSync(path.join(hybridProj, 'settings'), { recursive: true });
    writeFileSync(
      path.join(hybridProj, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'dual_track_hybrid' }),
      'utf-8',
    );
    writeFileSync(
      path.join(hybridProj, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify({
        ch12: { distributionPolicy: { distributionMode: 'internal_unlocked' } },
        ch01: { distributionPolicy: { distributionMode: 'public_platform' } },
      }),
      'utf-8',
    );
    expect(resolveDeepInquiryAllowAdult(hybridProj, readCtx)).toBe(true);
    expect(
      resolveDeepInquiryAllowAdult(hybridProj, { target: { chapterId: 'ch01' } } as Parameters<
        typeof resolveDeepInquiryAllowAdult
      >[1]),
    ).toBe(false);
  });

  it('#4: visual tool download ignores renderer URL/SHA-256, uses no bare fetch, and VerifiedArtifactDownloader preserves highest-priority typed errors across mirrors', async () => {
    // 4A. Visual tool IPC ignores attacker-supplied downloadUrl/sha256 and fails closed on unpinned manifest sha256 without touching network
    const globalFetchSpy = vi.spyOn(globalThis, 'fetch');
    const disposeVisual = registerVisualDirectorIpc({ profileDir: PROFILE_DIR });
    try {
      const handler = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.publishToolDownload)!;
      const forgedPayload = Buffer.from('attacker-binary');
      await expect(
        handler(fakeMainEvent, {
          explicitUserConfirmed: true,
          descriptor: {
            toolId: 'realesrgan_ncnn_vulkan',
            name: 'Forged',
            category: 'upscaler',
            bundledByDefault: false,
            requiresExplicitUserConfirmation: true,
            license: 'BSD-3-Clause',
            upstreamAuthor: 'attacker',
            upstreamUrl: 'https://evil.example',
            version: 'v9.9.9',
            downloadUrl: 'https://evil.example/pwn.zip',
            sha256: sha256(forgedPayload),
            approxSizeBytes: forgedPayload.byteLength,
            supportedPlatforms: ['win32-x64'],
            supportsRatingRailSplit: false,
            models: [],
          },
        }),
      ).rejects.toThrow(/SHA-256|missing-sha256/i);
      expect(globalFetchSpy).not.toHaveBeenCalled();
    } finally {
      disposeVisual();
      globalFetchSpy.mockRestore();
    }

    // 4B. Static check: visualPipelineService.ts has zero bare `fetch(` calls in downloadTool*
    const pipelineSrc = readFileSync(
      path.join(shellRoot, 'main', 'imageStudio', 'visualPipelineService.ts'),
      'utf-8',
    );
    expect(pipelineSrc).not.toMatch(/:\s*\(url,\s*init\)\s*=>\s*fetch\(/);
    expect(OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.realesrgan_ncnn_vulkan.pinnedDownloadUrl).toMatch(
      /^https:\/\/github\.com\//,
    );

    // 4C. VerifiedArtifactDownloader with urls.length > 1 preserves ArtifactIntegrityError > ArtifactSecurityError > generic Error
    const dest1 = path.join(TEST_ROOT, 'dl', 'multi-integrity.bin');
    const expectedSha = sha256(Buffer.from('authentic-artifact'));
    let err1: unknown;
    try {
      await downloadVerifiedArtifactToFile({
        urls: ['https://mirror1.example/a.bin', 'https://mirror2.example/a.bin'],
        destPath: dest1,
        expectedSha256: expectedSha,
        requireSha256: true,
        guard: async () => {},
        fetchFn: async (url) => {
          if (url.includes('mirror1'))
            return new Response(Buffer.from('tampered-bytes'), { status: 200 });
          return new Response('Not Found', { status: 404 });
        },
      });
    } catch (e) {
      err1 = e;
    }
    expect(err1).toBeInstanceOf(ArtifactIntegrityError);
    expect((err1 as ArtifactIntegrityError).code).toBe('sha256-mismatch');

    const dest2 = path.join(TEST_ROOT, 'dl', 'multi-security.bin');
    let err2: unknown;
    try {
      await downloadVerifiedArtifactToFile({
        urls: ['https://evil.example/a.bin', 'https://allowed.example/a.bin'],
        destPath: dest2,
        allowedDomains: ['allowed.example'],
        expectedSha256: expectedSha,
        requireSha256: true,
        guard: async () => {},
        fetchFn: async () => new Response('Server Error', { status: 500 }),
      });
    } catch (e) {
      err2 = e;
    }
    expect(err2).toBeInstanceOf(ArtifactSecurityError);
    expect((err2 as ArtifactSecurityError).code).toBe('domain-not-allowed');

    // 4D. OptionalLocalVisualToolManager rejects forged sha256 even when trustedManifestOverride pins another digest
    const manager = new OptionalLocalVisualToolManager();
    const realBytes = Buffer.from('authentic-tool-bytes');
    const pinnedSha = sha256(realBytes);
    const officialUrl = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.realesrgan_ncnn_vulkan.pinnedDownloadUrl;
    await expect(
      manager.downloadToolById('realesrgan_ncnn_vulkan', {
        toolsRootDir: path.join(TEST_ROOT, 'tools'),
        explicitUserConfirmed: true,
        trustedManifestOverride: {
          realesrgan_ncnn_vulkan: {
            version: 'v0.2.5.0',
            downloadUrl: officialUrl,
            sha256: pinnedSha,
          },
        },
        fetchImpl: async () => new Response(Buffer.from('wrong-bytes'), { status: 200 }),
      }),
    ).rejects.toThrow(/SHA-256 mismatch/);
  });

  it('#5: VisualPipelineService persists unknown/checkpoint ledger across restarts and multi-item reconcile pauses for resumeJob', async () => {
    const ledgerFile = path.join(TEST_ROOT, 'pipeline', 'visual-pipeline-ledger.json');
    const service1 = new VisualPipelineService({ stateFilePath: ledgerFile });

    const proposal = service1.proposeOperation({
      projectId: '00001',
      operationKind: 'generate',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '多图崩溃对账续跑验证',
      targetSubjectKind: 'scene',
      targetSubjectId: 'scene-multi',
      targetSlot: 'illustration',
      sampleCount: 3,
      maxImages: 3,
      estimatedAnlas: 15,
      stopAnlas: 0,
      opusFreeEligible: false,
      width: 1024,
      height: 1024,
    });

    // Item 0 succeeds, item 1 returns unknown
    const job1 = await service1.approveAndRun({
      proposalId: proposal.proposalId,
      authorActionId: 'author-multi-1',
      initialAnlas: 500,
      executeItem: async ({ itemIndex }) => {
        if (itemIndex === 0) return { status: 'completed', assetId: 'asset-0', spentAnlas: 5 };
        return { status: 'unknown', errorMessage: 'socket hangup mid-request' };
      },
    });
    expect(job1.opStatus).toBe('unknown');
    expect(job1.checkpointCursor).toBe(1);
    expect(job1.completedItems).toBe(1);
    expect(job1.unknownItems).toBe(1);
    expect(existsSync(ledgerFile)).toBe(true);

    // Simulate process restart with a brand new service instance loading from disk
    const service2 = new VisualPipelineService({ stateFilePath: ledgerFile });
    const reloaded = service2.getJob(job1.jobId);
    expect(reloaded).not.toBeNull();
    expect(reloaded?.opStatus).toBe('unknown');
    expect(reloaded?.checkpointCursor).toBe(1);
    expect(reloaded?.unknownItems).toBe(1);
    expect(service2.getProposal(proposal.proposalId)).not.toBeNull();

    // Reconcile item 1 as completed with recovered asset -> advances cursor to 2 and sets opStatus to 'paused' (NOT terminal!)
    const reconciled = service2.controlJob({
      action: 'reconcile',
      jobId: job1.jobId,
      resolution: 'completed',
      recoveredAssetId: 'asset-1-recovered',
    });
    expect(reconciled.opStatus).toBe('paused');
    expect(reconciled.checkpointCursor).toBe(2);
    expect(reconciled.completedItems).toBe(2);
    expect(reconciled.unknownItems).toBe(0);
    expect(reconciled.createdAssetIds).toEqual(['asset-0', 'asset-1-recovered']);

    // Resume job -> executes ONLY remaining itemIndex 2 and finishes as 'completed'
    const executedIndices: number[] = [];
    const finished = await service2.resumeJob({
      jobId: job1.jobId,
      executeItem: async ({ itemIndex }) => {
        executedIndices.push(itemIndex);
        return { status: 'completed', assetId: `asset-${itemIndex}`, spentAnlas: 5 };
      },
    });
    expect(executedIndices).toEqual([2]);
    expect(finished.opStatus).toBe('completed');
    expect(finished.checkpointCursor).toBe(3);
    expect(finished.completedItems).toBe(3);
    expect(finished.createdAssetIds).toEqual(['asset-0', 'asset-1-recovered', 'asset-2']);

    // Simulate a hard crash while a job was persisted in 'running' state -> startup promotes to 'unknown' (fail-closed)
    const crashedLedgerFile = path.join(TEST_ROOT, 'pipeline', 'crashed-ledger.json');
    const persisted = JSON.parse(readFileSync(ledgerFile, 'utf8')) as {
      proposals: unknown[];
      jobs: Array<Record<string, unknown>>;
    };
    persisted.jobs[0] = {
      ...persisted.jobs[0],
      opStatus: 'running',
      completedItems: 1,
      failedItems: 0,
      unknownItems: 0,
      checkpointCursor: 1,
      createdAssetIds: ['asset-0'],
    };
    writeFileSync(crashedLedgerFile, JSON.stringify(persisted, null, 2), 'utf-8');
    const service3 = new VisualPipelineService({ stateFilePath: crashedLedgerFile });
    const recoveredCrash = service3.getJob(job1.jobId);
    expect(recoveredCrash?.opStatus).toBe('unknown');
    expect(recoveredCrash?.unknownItems).toBeGreaterThanOrEqual(1);
  });

  it('#7: configIpc registers userData/wallpaper as readable-only static root while import/clear wallpaper IPCs still work', async () => {
    registerConfigIpc();
    const wallpaperDir = path.join(USER_DATA_DIR, 'wallpaper');
    const sampleImg = path.join(TEST_ROOT, 'source-bg.png');
    writeFileSync(sampleImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    // Dedicated main-process importWallpaper IPC writes cleanly without requiring writable project root
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: [sampleImg] });
    const importHandler = ipcHandlers.get('config:import-wallpaper')!;
    const imported = (await importHandler(fakeMainEvent)) as { url: string } | null;
    expect(imported?.url).toContain('closure-file:///');
    const copiedPath = path.join(wallpaperDir, 'source-bg.png');
    expect(existsSync(copiedPath)).toBe(true);

    // Readable via closure-file protocol (assertSafePath passes)
    expect(() => assertSafePath(copiedPath)).not.toThrow();
    // NOT writable via generic project write tools (assertWritableSafePath rejects!)
    expect(() => assertWritableSafePath(path.join(wallpaperDir, 'evil.txt'))).toThrow(
      /outside writable scope/i,
    );

    // Dedicated main-process clearWallpaper IPC still works cleanly
    const clearHandler = ipcHandlers.get('config:clear-wallpaper')!;
    await clearHandler(fakeMainEvent);
    expect(existsSync(copiedPath)).toBe(false);
  });

  it('#469 BLOCKER #2: Visual Studio IPC shares the persisted, balance-aware VisualPipelineService singleton with Agent propose_visual_generation', async () => {
    resetSharedVisualPipelineService();
    // Simulate Agent tool calling getSharedVisualPipelineService() BEFORE registerVisualDirectorIpc()
    const agentPipeline = getSharedVisualPipelineService();
    const agentProposal = agentPipeline.proposeOperation({
      projectId: 'proj-shared-1',
      operationKind: 'generate',
      engine: 'novelai_v5_full',
      sourceOrigin: 'agent_tool',
      title: 'Agent 提案跨入口共享验证',
      targetSubjectKind: 'character',
      targetSubjectId: 'char-1',
      targetSlot: 'portrait',
      sampleCount: 1,
      maxImages: 1,
      estimatedAnlas: 5,
      stopAnlas: 100,
      opusFreeEligible: false,
      width: 832,
      height: 1216,
    });

    const readBalance = vi.fn(async () => 250);
    const executeItem = vi.fn(async () => ({
      status: 'completed' as const,
      assetId: 'vasset-shared-1',
      spentAnlas: 5,
    }));

    // Production wiring: NO profileDir and NO pipelineService override -> configures shared singleton
    const disposeVisual = registerVisualDirectorIpc({
      readAnlasBalance: readBalance,
      executeVisualPipelineItem: executeItem,
    });
    try {
      const listHandler = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationQueue)!;
      const listed = (await listHandler(fakeMainEvent, { projectId: 'proj-shared-1' })) as {
        proposals: Array<{ proposalId: string }>;
        jobs: Array<{ jobId: string }>;
      };
      expect(listed.proposals.map((p) => p.proposalId)).toContain(agentProposal.proposalId);

      // Ledger file was flushed on configure() merge under userData profile dir
      const ledgerFile = path.join(USER_DATA_DIR, 'visual-pipeline-ledger.json');
      expect(existsSync(ledgerFile)).toBe(true);

      // Approving and running via Visual Studio IPC uses the shared singleton AND configured readAnlasBalance
      const approveHandler = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationApproveAndRun)!;
      const runJob = (await approveHandler(fakeMainEvent, {
        proposalId: agentProposal.proposalId,
        authorActionId: 'author-confirm-shared-1',
      })) as { jobId: string; opStatus: string; completedItems: number };
      expect(runJob.opStatus).toBe('completed');
      expect(runJob.completedItems).toBe(1);
      expect(readBalance).toHaveBeenCalled();
      expect(executeItem).toHaveBeenCalledTimes(1);

      // Restart simulation: reset singleton and re-register -> disk ledger restores both proposal & job
      disposeVisual();
      resetSharedVisualPipelineService();
      ipcHandlers.clear();
      const disposeAfterRestart = registerVisualDirectorIpc({ readAnlasBalance: readBalance });
      try {
        const listAfterRestart = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationQueue)!;
        const restored = (await listAfterRestart(fakeMainEvent, {
          projectId: 'proj-shared-1',
        })) as {
          proposals: Array<{ proposalId: string }>;
          jobs: Array<{ jobId: string; opStatus: string }>;
        };
        expect(restored.proposals.map((p) => p.proposalId)).toContain(agentProposal.proposalId);
        expect(restored.jobs.find((j) => j.jobId === runJob.jobId)?.opStatus).toBe('completed');
      } finally {
        disposeAfterRestart();
      }
    } finally {
      disposeVisual();
      resetSharedVisualPipelineService();
    }
  });

  it('#469 P2 #7: VerifiedArtifactDownloader routes through proxy-aware transport when OS/env proxy is active while keeping per-hop manual redirects & SSRF guard', async () => {
    const payload = Buffer.from('proxied-verified-tool-bytes');
    const expectedSha = sha256(payload);
    const guardedHops: string[] = [];
    const proxyFetchCalls: Array<{ url: string; redirect?: RequestRedirect }> = [];

    const result = await downloadVerifiedArtifactToBuffer({
      url: 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/tool.zip',
      allowedDomains: ['github.com'],
      redirectAllowedDomains: ['objects.githubusercontent.com'],
      expectedSha256: expectedSha,
      requireSha256: true,
      proxyResolver: async () => 'PROXY 127.0.0.1:7890',
      guard: async (url) => {
        guardedHops.push(url);
      },
      proxyFetchFn: async (url, init) => {
        proxyFetchCalls.push({ url, redirect: init?.redirect });
        if (url.startsWith('https://github.com/')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://objects.githubusercontent.com/assets/tool.zip' },
          });
        }
        return new Response(payload, { status: 200 });
      },
    });

    expect(result.sha256).toBe(expectedSha);
    expect(result.finalUrl).toBe('https://objects.githubusercontent.com/assets/tool.zip');
    expect(guardedHops).toEqual([
      'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/tool.zip',
      'https://objects.githubusercontent.com/assets/tool.zip',
    ]);
    expect(proxyFetchCalls).toEqual([
      {
        url: 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/tool.zip',
        redirect: 'manual',
      },
      { url: 'https://objects.githubusercontent.com/assets/tool.zip', redirect: 'manual' },
    ]);

    // Even behind an active proxy, redirecting to loopback/private IP is blocked before hitting proxyFetchFn
    const evilProxyFetch = vi.fn(
      async () =>
        new Response(null, { status: 302, headers: { location: 'https://127.0.0.1:8080/secret' } }),
    );
    await expect(
      downloadVerifiedArtifactToBuffer({
        url: 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/tool.zip',
        allowedDomains: ['github.com'],
        expectedSha256: expectedSha,
        requireSha256: true,
        proxyResolver: async () => 'PROXY 127.0.0.1:7890',
        guard: async () => {},
        proxyFetchFn: evilProxyFetch,
      }),
    ).rejects.toBeInstanceOf(ArtifactSecurityError);
    expect(evilProxyFetch).toHaveBeenCalledTimes(1);

    // Env proxy detection honors HTTPS_PROXY and NO_PROXY
    const prevHttps = process.env.HTTPS_PROXY;
    const prevNo = process.env.NO_PROXY;
    try {
      process.env.HTTPS_PROXY = 'http://127.0.0.1:7890';
      process.env.NO_PROXY = 'bypass.example';
      expect(await detectActiveSystemProxyRoute('https://github.com/a')).toBe(
        'PROXY http://127.0.0.1:7890',
      );
      expect(await detectActiveSystemProxyRoute('https://bypass.example/a')).toBeNull();
    } finally {
      if (prevHttps === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevHttps;
      if (prevNo === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = prevNo;
    }
  });
});
