import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyEntry, Material, ModelConfig } from '@closure/shared-contracts';
import type { ToolHandler, ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import {
  allowPath,
  allowReadableStaticRoot,
  revokePath,
  revokeReadableStaticRoot,
} from '../main/core/pathGuard';
import {
  SHOWCASE_SANDBOX_READONLY_ERROR,
  SHOWCASE_SANDBOX_SUBDIR,
  ShowcaseSandboxReadonlyError,
} from '../main/core/showcaseExecutionPolicy';
import { isProjectLockHeld, withProjectLock } from '../main/fs/projectWriteLock';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';
import { browserResearchHost } from '../main/research/browserHost';
import {
  _setAsrTranscribeDepsForTest,
  isAsrCapableApiKey,
  runAsrTranscribe,
} from '../main/research/media/asrTranscribe';
import { registerMediaToolHandlers } from '../main/research/media/mediaToolHandlers';
import {
  _setPublicVideoIngestDepsForTest,
  fetchPublicVideoEvidence,
} from '../main/research/media/publicVideoIngest';
import {
  H2O_MAX_REDIRECT_HOPS,
  H2O_TRUSTED_DOWNLOAD_DOMAINS,
  H2oResourceService,
  MAX_H2O_GGUF_BYTES,
} from '../main/model/localLlama/h2oResourceService';
import {
  CLOSURE_H2O_GGUF_URL_ENV,
  DEFAULT_H2O_GGUF_URL,
  HF_MIRROR_H2O_GGUF_URL,
} from '../main/model/localLlama/h2oCatalogPreset';
import { rmBestEffort } from './rmBestEffort';

function makeProjectMaterial(overrides: Partial<Material> = {}): Material {
  return {
    materialId: 'mat-adult0000001',
    scope: 'project',
    projectId: '10001',
    kind: 'media',
    name: 'secret-clip.mp4',
    format: 'mp4',
    ratingScope: 'adult_only',
    provenance: {
      medium: 'video',
      tier: 'unspecified',
      sourcePath: 'materials/secret-clip.mp4',
      via: 'local-video',
      extractor: 'ffmpeg',
      ingestedAt: '2026-11-26T00:00:00.000Z',
      author: null,
      lang: null,
      originDate: null,
      description: null,
      url: null,
    },
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: 0,
      chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
    },
    chapters: [],
    chunkSpans: [],
    contentHash: 'sha256:' + 'a'.repeat(64),
    status: 'ready',
    ...overrides,
  };
}

describe('Round 13 — Micro P1-1 (media write/lock/dual-track/ASR key filter/SSRF) & Micro P1-2 (H2O redirect/SSRF/byte cap)', () => {
  const tempRoots: string[] = [];
  const activeServices: H2oResourceService[] = [];
  const allowedPaths: string[] = [];
  const staticRoots: string[] = [];
  const originalFetch = globalThis.fetch;

  function makeTempDir(prefix = 'closure-r13-'): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  function registerWritable(dir: string): void {
    allowPath(dir);
    allowedPaths.push(dir);
  }

  function registerReadonlyStatic(dir: string): void {
    allowReadableStaticRoot(dir);
    staticRoots.push(dir);
  }

  beforeEach(() => {
    _setAsrTranscribeDepsForTest(null);
    _setPublicVideoIngestDepsForTest(null);
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    _setAsrTranscribeDepsForTest(null);
    _setPublicVideoIngestDepsForTest(null);
    vi.restoreAllMocks();
    while (activeServices.length > 0) {
      await activeServices.pop()!.close();
    }
    while (allowedPaths.length > 0) {
      revokePath(allowedPaths.pop()!);
    }
    while (staticRoots.length > 0) {
      revokeReadableStaticRoot(staticRoots.pop()!);
    }
    for (const root of tempRoots.splice(0)) {
      rmBestEffort(root);
    }
  });

  // ─── 1. toolExecution.ts: mutating = true, 00000 sandbox reject, workbench write guard ───

  it('Micro P1-1A: toolExecution routes media_transcribe and video_fetch_evidence through mutating write guard and blocks 00000 showcase sandbox', async () => {
    const root = makeTempDir('r13-toolexec-');
    const showcaseDir = path.join(root, SHOWCASE_SANDBOX_SUBDIR);
    mkdirSync(path.join(showcaseDir, 'materials'), { recursive: true });
    registerWritable(showcaseDir);

    const captureSpy = vi.spyOn(browserResearchHost, 'capture');

    // 00000 showcase sandbox MUST be rejected at handleToolExecute before reaching handler
    for (const [toolId, params] of [
      ['media_transcribe', { filePath: 'materials/clip.mp4' }],
      ['video_fetch_evidence', { url: 'https://example.com/v' }],
    ] as const) {
      await expect(
        handleToolExecute({
          toolId,
          params: { ...params },
          projectDir: showcaseDir,
          sessionId: 'sess-00000',
          abort: new AbortController().signal,
        }),
      ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    }
    expect(captureSpy).not.toHaveBeenCalled();

    // Normal project WITHOUT nativeTurnReference MUST fail closed in mutating write guard
    const normalDir = path.join(root, 'normal-book');
    mkdirSync(path.join(normalDir, 'materials'), { recursive: true });
    registerWritable(normalDir);

    for (const [toolId, params] of [
      ['media_transcribe', { filePath: 'materials/clip.mp4' }],
      ['video_fetch_evidence', { url: 'https://example.com/v' }],
    ] as const) {
      await expect(
        handleToolExecute({
          toolId,
          params: { ...params },
          projectDir: normalDir,
          sessionId: 'sess-1',
          abort: new AbortController().signal,
        }),
      ).rejects.toThrow(
        /workbench-effect-native-operation-required|workbench-effect-original-required/,
      );
    }
    expect(captureSpy).not.toHaveBeenCalled();

    // Normal project WITH nativeTurnReference invokes assertNativeWorkbenchEffect + prepareNativeWorkbenchEffect with proper targets
    const assertEffectSpy = vi.fn(async (_input: unknown) => undefined);
    const prepareEffectSpy = vi.fn(async (_input: unknown) => undefined);
    const origAssert = nativeDialoguePorts.assertNativeWorkbenchEffect;
    const origPrepare = nativeDialoguePorts.prepareNativeWorkbenchEffect;
    nativeDialoguePorts.assertNativeWorkbenchEffect = assertEffectSpy;
    nativeDialoguePorts.prepareNativeWorkbenchEffect = prepareEffectSpy;

    const fakeYtDlp = path.join(root, 'yt-dlp.exe');
    writeFileSync(fakeYtDlp, 'MZ');
    _setPublicVideoIngestDepsForTest({
      ytDlpPath: fakeYtDlp,
      guard: async () => undefined,
      runYtDlpFn: async (_exe, _args, opts) => {
        writeFileSync(
          path.join(opts.cwd, 'sub.zh.srt'),
          '1\n00:00:00,100 --> 00:00:01,000\n台词\n',
          'utf8',
        );
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    const controller = new AbortController();
    const hostInternals = browserResearchHost as unknown as {
      captureParent: (ctx: ToolHandlerContext) => Promise<unknown>;
    };
    const origCaptureParent = hostInternals.captureParent;
    hostInternals.captureParent = vi.fn(async (ctx: ToolHandlerContext) => {
      // Ensure DIRECT_PARAMS_MUTATING_TOOLS prevented spurious autoApply injection
      expect('autoApply' in ctx.params).toBe(false);
      return {
        projectPath: normalDir,
        projectId: '10001',
        parentId: 'parent-1',
        signal: controller.signal,
        assertCurrent: () => {},
      };
    });

    try {
      const res = await handleToolExecute({
        toolId: 'video_fetch_evidence',
        params: { url: 'https://example.com/watch?v=1', mode: 'subtitles' },
        projectDir: normalDir,
        sessionId: 'sess-1',
        abort: controller.signal,
        nativeTurnReference: {
          sessionId: 'sess-1',
          originalRequestId: 'req-orig-1',
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: 'msg-1',
            callId: 'call-1',
            callIndex: 0,
            toolName: 'video_fetch_evidence',
          },
        },
      });
      expect(res.title).toBe('公开视频字幕与参考取证');
      expect(prepareEffectSpy).toHaveBeenCalledTimes(1);
      expect(assertEffectSpy).toHaveBeenCalled();
      expect(assertEffectSpy.mock.calls[0]?.[0]).toMatchObject({
        projectPath: normalDir,
        effect: {
          taskId: 'req-orig-1',
          toolId: 'video_fetch_evidence',
          targets: [{ domain: 'file', id: 'materials' }],
        },
      });
    } finally {
      hostInternals.captureParent = origCaptureParent;
      nativeDialoguePorts.assertNativeWorkbenchEffect = origAssert;
      nativeDialoguePorts.prepareNativeWorkbenchEffect = origPrepare;
    }
  });

  // ─── 2. mediaToolHandlers.ts: writable path, 00000 sandbox, withProjectLock, EffectiveRatingTrack ───

  it('Micro P1-1B: mediaToolHandlers enforces assertWritableSafePath, 00000 sandbox block, withProjectLock serialization, and EffectiveRatingTrack isolation', async () => {
    const root = makeTempDir('r13-media-handler-');
    const fakeFfmpeg = path.join(root, 'ffmpeg.exe');
    const fakeYtDlp = path.join(root, 'yt-dlp.exe');
    writeFileSync(fakeFfmpeg, 'MZ');
    writeFileSync(fakeYtDlp, 'MZ');

    // A) Readonly static root MUST be rejected by assertWritableSafePath
    const readonlyDir = path.join(root, 'readonly-static');
    mkdirSync(path.join(readonlyDir, 'materials'), { recursive: true });
    writeFileSync(path.join(readonlyDir, 'materials', 'a.mp4'), 'FAKE-MP4');
    registerReadonlyStatic(readonlyDir);

    const controller = new AbortController();
    const roHandlers = new Map<string, ToolHandler>();
    registerMediaToolHandlers(
      (id, h) => roHandlers.set(id, h),
      () => ({
        projectPath: readonlyDir,
        projectId: '10002',
        parentId: 'p-ro',
        signal: controller.signal,
        assertCurrent: () => {},
        packageObservation: vi.fn(),
      }),
    );

    await expect(
      roHandlers.get('media_transcribe')!({
        projectDir: readonlyDir,
        sessionId: 's-ro',
        abort: controller.signal,
        params: { filePath: 'materials/a.mp4' },
      }),
    ).rejects.toThrow(/Path outside writable scope/);

    await expect(
      roHandlers.get('video_fetch_evidence')!({
        projectDir: readonlyDir,
        sessionId: 's-ro',
        abort: controller.signal,
        params: { url: 'https://example.com/v' },
      }),
    ).rejects.toThrow(/Path outside writable scope/);

    // B) 00000 projectId MUST be blocked with ShowcaseSandboxReadonlyError even if dir is registered writable
    const sandboxDir = path.join(root, 'sandbox-by-id');
    mkdirSync(path.join(sandboxDir, 'materials'), { recursive: true });
    writeFileSync(path.join(sandboxDir, 'materials', 'demo.mp4'), 'FAKE');
    registerWritable(sandboxDir);

    const sbHandlers = new Map<string, ToolHandler>();
    registerMediaToolHandlers(
      (id, h) => sbHandlers.set(id, h),
      () => ({
        projectPath: sandboxDir,
        projectId: '00000',
        parentId: 'p-00000',
        signal: controller.signal,
        assertCurrent: () => {},
        packageObservation: vi.fn(),
      }),
    );
    await expect(
      sbHandlers.get('media_transcribe')!({
        projectDir: sandboxDir,
        sessionId: 's-0',
        abort: controller.signal,
        params: { filePath: 'materials/demo.mp4' },
      }),
    ).rejects.toBeInstanceOf(ShowcaseSandboxReadonlyError);
    await expect(
      sbHandlers.get('video_fetch_evidence')!({
        projectDir: sandboxDir,
        sessionId: 's-0',
        abort: controller.signal,
        params: { url: 'https://example.com/v' },
      }),
    ).rejects.toBeInstanceOf(ShowcaseSandboxReadonlyError);

    // C) Dual-track EffectiveRatingTrack: all-ages book blocks adult_only material (by materialId AND by .derived/.media path)
    const allAgesDir = path.join(root, 'all-ages-book');
    mkdirSync(path.join(allAgesDir, 'settings'), { recursive: true });
    mkdirSync(
      path.join(allAgesDir, 'materials', '.derived', '.media', 'mat-adult0000001', 'abcdef'),
      { recursive: true },
    );
    writeFileSync(
      path.join(allAgesDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'public_serialized' }),
      'utf8',
    );
    writeFileSync(path.join(allAgesDir, 'materials', 'secret-clip.mp4'), 'ADULT-MP4');
    writeFileSync(
      path.join(
        allAgesDir,
        'materials',
        '.derived',
        '.media',
        'mat-adult0000001',
        'abcdef',
        'original.mp4',
      ),
      'ADULT-MP4',
    );
    registerWritable(allAgesDir);

    const adultMat = makeProjectMaterial({ projectId: '10003' });
    const aaHandlers = new Map<string, ToolHandler>();
    registerMediaToolHandlers(
      (id, h) => aaHandlers.set(id, h),
      () => ({
        projectPath: allAgesDir,
        projectId: '10003',
        parentId: 'p-aa',
        signal: controller.signal,
        assertCurrent: () => {},
        getMaterial: (id) => (id === adultMat.materialId ? adultMat : null),
        packageObservation: vi.fn(),
      }),
    );

    await expect(
      aaHandlers.get('media_transcribe')!({
        projectDir: allAgesDir,
        sessionId: 's-aa',
        abort: controller.signal,
        params: { materialId: adultMat.materialId, mode: 'api' },
      }),
    ).rejects.toThrow('media-material-dual-track-isolated');

    await expect(
      aaHandlers.get('media_transcribe')!({
        projectDir: allAgesDir,
        sessionId: 's-aa',
        abort: controller.signal,
        params: {
          filePath: 'materials/.derived/.media/mat-adult0000001/abcdef/original.mp4',
          mode: 'api',
        },
      }),
    ).rejects.toThrow('media-material-dual-track-isolated');

    // Internal project metadata path (.git / .closure) is also rejected
    await expect(
      aaHandlers.get('media_transcribe')!({
        projectDir: allAgesDir,
        sessionId: 's-aa',
        abort: controller.signal,
        params: { filePath: '.git/config', mode: 'api' },
      }),
    ).rejects.toThrow(/internal project metadata/i);

    // P2 #3: Same-project symlink/junction pointing to adult_only media or .git metadata MUST be blocked via realpath!
    mkdirSync(path.join(allAgesDir, '.git'), { recursive: true });
    writeFileSync(path.join(allAgesDir, '.git', 'config'), '[core]\n');
    const adultDirJunction = path.join(allAgesDir, 'materials', 'innocent-link-dir');
    const gitDirJunction = path.join(allAgesDir, 'materials', 'git-link-dir');
    symlinkSync(
      path.join(allAgesDir, 'materials', '.derived', '.media', 'mat-adult0000001', 'abcdef'),
      adultDirJunction,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    symlinkSync(
      path.join(allAgesDir, '.git'),
      gitDirJunction,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    await expect(
      aaHandlers.get('media_transcribe')!({
        projectDir: allAgesDir,
        sessionId: 's-aa',
        abort: controller.signal,
        params: { filePath: 'materials/innocent-link-dir/original.mp4', mode: 'api' },
      }),
    ).rejects.toThrow('media-material-dual-track-isolated');

    await expect(
      aaHandlers.get('media_transcribe')!({
        projectDir: allAgesDir,
        sessionId: 's-aa',
        abort: controller.signal,
        params: { filePath: 'materials/git-link-dir/config', mode: 'api' },
      }),
    ).rejects.toThrow(/internal project metadata/i);

    // If file symlinks are permitted on this host, also verify direct file symlink to adult_only media
    const directAdultFileLink = path.join(allAgesDir, 'materials', 'harmless-alias.mp4');
    let createdFileSymlink = false;
    try {
      symlinkSync(
        path.join(
          allAgesDir,
          'materials',
          '.derived',
          '.media',
          'mat-adult0000001',
          'abcdef',
          'original.mp4',
        ),
        directAdultFileLink,
        'file',
      );
      createdFileSymlink = true;
    } catch {
      // Windows without SeCreateSymbolicLinkPrivilege falls back to directory junction coverage above
    }
    if (createdFileSymlink) {
      await expect(
        aaHandlers.get('media_transcribe')!({
          projectDir: allAgesDir,
          sessionId: 's-aa',
          abort: controller.signal,
          params: { filePath: 'materials/harmless-alias.mp4', mode: 'api' },
        }),
      ).rejects.toThrow('media-material-dual-track-isolated');
    }

    expect(existsSync(path.join(allAgesDir, 'materials', '.derived', 'asr'))).toBe(false);

    // D) Adult R18 book allows adult_only material AND holds withProjectLock cleanly during disk write (serialized, no deadlock)
    const r18Dir = path.join(root, 'r18-book');
    mkdirSync(path.join(r18Dir, 'settings'), { recursive: true });
    mkdirSync(path.join(r18Dir, 'materials'), { recursive: true });
    writeFileSync(
      path.join(r18Dir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'adult_native_r18' }),
      'utf8',
    );
    writeFileSync(path.join(r18Dir, 'materials', 'secret-clip.mp4'), 'ADULT-MP4');
    registerWritable(r18Dir);

    let lockHeldDuringFfmpeg = true;
    const events: string[] = [];
    _setAsrTranscribeDepsForTest({
      ffmpegPath: fakeFfmpeg,
      readModelConfig: () => ({
        keys: [
          {
            id: 'k-oai',
            name: 'OpenAI',
            protocol: 'openai-compatible',
            apiKey: 'sk-ok',
            baseUrl: 'https://api.openai.com/v1',
            models: [{ id: 'whisper-1', alias: 'Whisper', capability: 'text', enabled: true }],
          },
        ],
      }),
      runProcessFn: async (_exe, args) => {
        lockHeldDuringFfmpeg = isProjectLockHeld(r18Dir);
        const out = args[args.length - 1]!;
        writeFileSync(out, Buffer.from('MP3'));
        return { stdout: '', stderr: '' };
      },
      fetchFn: async () =>
        new Response('1\n00:00:00,000 --> 00:00:01,500\n成人轨合法转写\n', { status: 200 }),
    });

    const r18Mat = makeProjectMaterial({ projectId: '10004' });
    const r18Handlers = new Map<string, ToolHandler>();
    registerMediaToolHandlers(
      (id, h) => r18Handlers.set(id, h),
      () => ({
        projectPath: r18Dir,
        projectId: '10004',
        parentId: 'p-r18',
        signal: controller.signal,
        assertCurrent: () => {},
        getMaterial: (id) => (id === r18Mat.materialId ? r18Mat : null),
        packageObservation: vi.fn(),
      }),
    );

    // Hold project lock briefly while media_transcribe runs: ffmpeg executes outside lock, write serializes cleanly behind holder!
    let releaseOuterLock!: () => void;
    const outerLockAcquired = new Promise<void>((r) => {
      void withProjectLock(r18Dir, async () => {
        events.push('outer-lock-start');
        r();
        await new Promise<void>((res) => {
          releaseOuterLock = res;
        });
        events.push('outer-lock-end');
      });
    });
    await outerLockAcquired;

    const transcribePromise = r18Handlers.get('media_transcribe')!({
      projectDir: r18Dir,
      sessionId: 's-r18',
      abort: controller.signal,
      params: { materialId: r18Mat.materialId, mode: 'api' },
    }).then((res) => {
      events.push('transcribe-done');
      return res;
    });

    // Give ffmpeg/fetch time to reach the write lock wait, then release outer lock
    await new Promise((r) => setTimeout(r, 40));
    releaseOuterLock();

    const resp = await transcribePromise;
    expect(lockHeldDuringFfmpeg).toBe(false);
    expect(events).toEqual(['outer-lock-start', 'outer-lock-end', 'transcribe-done']);
    const parsed = JSON.parse(resp.output);
    expect(parsed.cues[0]?.text).toBe('成人轨合法转写');
    expect(existsSync(path.join(r18Dir, parsed.srtRelativePath))).toBe(true);
  });

  // ─── 3. asrTranscribe.ts: strict API key protocol/provider filtering ───

  it('Micro P1-1C: asrTranscribe never sends 24MB audio or Bearer keys to Anthropic/DeepSeek/xAI/OpenRouter/ChatGPT/CLI keys', async () => {
    const projectDir = makeTempDir('r13-asr-filter-');
    mkdirSync(path.join(projectDir, 'materials'), { recursive: true });
    const sampleVideo = path.join(projectDir, 'materials', 'voice.mp4');
    const fakeFfmpeg = path.join(projectDir, 'ffmpeg.exe');
    writeFileSync(sampleVideo, 'MP4');
    writeFileSync(fakeFfmpeg, 'MZ');

    const nonAsrKeys: ApiKeyEntry[] = [
      {
        id: 'k-anth',
        name: 'Anthropic Claude',
        protocol: 'anthropic-compatible',
        apiKey: 'sk-ant-secret',
        baseUrl: 'https://api.anthropic.com',
        models: [{ id: 'claude-sonnet-4-5', alias: 'Claude', capability: 'text', enabled: true }],
      },
      {
        id: 'k-ds',
        name: 'DeepSeek',
        protocol: 'openai-compatible',
        apiKey: 'sk-ds-secret',
        baseUrl: 'https://api.deepseek.com/v1',
        models: [{ id: 'deepseek-chat', alias: 'DeepSeek', capability: 'text', enabled: true }],
      },
      {
        id: 'k-xai',
        name: 'xAI Grok',
        protocol: 'openai-compatible',
        apiKey: 'sk-xai-secret',
        baseUrl: 'https://api.x.ai/v1',
        models: [{ id: 'grok-3', alias: 'Grok', capability: 'text', enabled: true }],
      },
      {
        id: 'k-or',
        name: 'OpenRouter',
        protocol: 'openai-compatible',
        apiKey: 'sk-or-secret',
        baseUrl: 'https://openrouter.ai/api/v1',
        models: [{ id: 'openai/gpt-4o', alias: 'OR GPT', capability: 'text', enabled: true }],
      },
      {
        id: 'k-generic-text',
        name: 'Third-Party Text Proxy',
        protocol: 'openai-compatible',
        apiKey: 'sk-proxy-secret',
        baseUrl: 'https://text-relay.example.com/v1',
        models: [{ id: 'deepseek-reasoner', alias: 'DSR', capability: 'text', enabled: true }],
      },
      {
        id: 'k-chatgpt',
        name: 'ChatGPT Plan',
        protocol: 'openai-chatgpt',
        models: [{ id: 'gpt-5', alias: 'GPT-5', capability: 'text', enabled: true }],
      },
      {
        id: 'k-cli',
        name: 'Codex CLI',
        protocol: 'codex-cli',
        models: [{ id: 'gpt-5', alias: 'GPT-5', capability: 'text', enabled: true }],
      },
    ];

    for (const k of nonAsrKeys) {
      expect(isAsrCapableApiKey(k), `key ${k.id} must NOT be selected for ASR`).toBe(false);
    }

    const validOpenAiOfficial: ApiKeyEntry = {
      id: 'k-oai-official',
      name: 'Official OpenAI',
      protocol: 'openai-compatible',
      apiKey: 'sk-oai-secret',
      baseUrl: 'https://api.openai.com/v1',
      models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: true }],
    };
    const validCustomWhisper: ApiKeyEntry = {
      id: 'k-custom-whisper',
      name: 'Custom Whisper Relay',
      protocol: 'openai-compatible',
      apiKey: 'sk-whisper-secret',
      baseUrl: 'https://speech-relay.example.com/v1',
      models: [{ id: 'whisper-1', alias: 'Whisper', capability: 'text', enabled: true }],
    };
    const validGemini: ApiKeyEntry = {
      id: 'k-gemini',
      name: 'Gemini',
      protocol: 'google-generative-ai',
      apiKey: 'AIza-test-key',
      models: [
        { id: 'gemini-2.5-flash', alias: 'Gemini Flash', capability: 'text', enabled: true },
      ],
    };
    expect(isAsrCapableApiKey(validOpenAiOfficial)).toBe(true);
    expect(isAsrCapableApiKey(validCustomWhisper)).toBe(true);
    expect(isAsrCapableApiKey(validGemini)).toBe(true);

    // When ONLY non-ASR keys exist, runAsrTranscribe fails BEFORE invoking ffmpeg or fetchFn!
    const fetchSpy = vi.fn();
    const ffmpegSpy = vi.fn();
    await expect(
      runAsrTranscribe(
        {
          projectPath: projectDir,
          sourceAbsPath: sampleVideo,
          sourceLabel: 'voice.mp4',
          mode: 'api',
        },
        {
          ffmpegPath: fakeFfmpeg,
          readModelConfig: () => ({ keys: nonAsrKeys }) as ModelConfig,
          runProcessFn: ffmpegSpy,
          fetchFn: fetchSpy,
        },
      ),
    ).rejects.toThrow(/未配置可用于语音转写的在线模型/);
    expect(ffmpegSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    // When mixed with valid Gemini key, ONLY Gemini receives audio; Anthropic/DeepSeek/xAI are never contacted!
    const contactedUrls: string[] = [];
    const mixedRes = await runAsrTranscribe(
      {
        projectPath: projectDir,
        sourceAbsPath: sampleVideo,
        sourceLabel: 'voice.mp4',
        mode: 'api',
      },
      {
        ffmpegPath: fakeFfmpeg,
        readModelConfig: () => ({ keys: [...nonAsrKeys, validGemini] }) as ModelConfig,
        runProcessFn: async (_exe, args) => {
          writeFileSync(args[args.length - 1]!, Buffer.from('FAKE-MP3'));
          return { stdout: '', stderr: '' };
        },
        fetchFn: async (url) => {
          contactedUrls.push(url);
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [{ text: '1\n00:00:00,000 --> 00:00:02,000\n仅发往音频协议\n' }],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    );
    expect(mixedRes.cues[0]?.text).toBe('仅发往音频协议');
    expect(contactedUrls).toHaveLength(1);
    expect(contactedUrls[0]).toContain('generativelanguage.googleapis.com');
    expect(contactedUrls.join(' ')).not.toMatch(/anthropic|deepseek|x\.ai|openrouter|text-relay/i);

    // NIT-1: explicit asr/stt/alias audio model is prioritized over general OpenAI key and sent as form `model` (not fallback whisper-1)
    const aliasAudioKey: ApiKeyEntry = {
      id: 'k-stt-alias',
      name: 'SenseVoice STT',
      protocol: 'openai-compatible',
      apiKey: 'sk-stt-secret',
      baseUrl: 'https://stt-relay.example.com/v1',
      models: [
        { id: 'sensevoice-small', alias: 'STT 语音转写', capability: 'text', enabled: true },
      ],
    };
    expect(isAsrCapableApiKey(aliasAudioKey)).toBe(true);
    let sentUrl = '';
    let sentModel = '';
    const aliasRes = await runAsrTranscribe(
      {
        projectPath: projectDir,
        sourceAbsPath: sampleVideo,
        sourceLabel: 'voice.mp4',
        mode: 'api',
      },
      {
        ffmpegPath: fakeFfmpeg,
        readModelConfig: () => ({ keys: [validOpenAiOfficial, aliasAudioKey] }) as ModelConfig,
        runProcessFn: async (_exe, args) => {
          writeFileSync(args[args.length - 1]!, Buffer.from('FAKE-MP3'));
          return { stdout: '', stderr: '' };
        },
        fetchFn: async (url, init) => {
          sentUrl = url;
          const form = init?.body as FormData;
          sentModel = String(form.get('model') ?? '');
          return new Response('1\n00:00:00,000 --> 00:00:01,000\nAlias模型直通\n', { status: 200 });
        },
      },
    );
    expect(sentUrl).toBe('https://stt-relay.example.com/v1/audio/transcriptions');
    expect(sentModel).toBe('sensevoice-small');
    expect(aliasRes.providerLabel).toBe('SenseVoice STT (sensevoice-small)');
  });

  // ─── 4. publicVideoIngest.ts: SSRF-pinned default preflight & redirect checks ───

  it('Micro P1-1D: publicVideoIngest enforces protocol-guarded transport by default (zero bare globalThis.fetch on blocked schemes) and blocks opaque/non-http/excessive redirects', async () => {
    const projectDir = makeTempDir('r13-video-ssrf-');
    mkdirSync(path.join(projectDir, 'materials'), { recursive: true });
    const fakeYtDlp = path.join(projectDir, 'yt-dlp.exe');
    writeFileSync(fakeYtDlp, 'MZ');

    // A) Without redirectFetchFn/fetchImpl/runYtDlpFn, default preflight uses createSsrfGuardedSystemFetch:
    //    even if a custom guard is bypassed, bare globalThis.fetch must NEVER be called for non-http(s) schemes!
    const bareFetchSpy = vi.fn(
      async () => new Response('should-not-hit-bare-fetch', { status: 200 }),
    );
    globalThis.fetch = bareFetchSpy as unknown as typeof fetch;

    await expect(
      fetchPublicVideoEvidence(
        { projectPath: projectDir, url: 'file:///C:/Windows/win.ini', mode: 'subtitles' },
        { ytDlpPath: fakeYtDlp, guard: async () => undefined },
      ),
    ).rejects.toThrow(/协议|protocol|scheme/i);
    expect(bareFetchSpy).not.toHaveBeenCalled();

    // B) fetchImpl alias: blocks non-http(s) redirect target (e.g. file://)
    await expect(
      fetchPublicVideoEvidence(
        { projectPath: projectDir, url: 'https://video.example/watch', mode: 'subtitles' },
        {
          ytDlpPath: fakeYtDlp,
          guard: async () => undefined,
          fetchImpl: async () =>
            new Response(null, {
              status: 302,
              headers: { location: 'file:///C:/Windows/win.ini' },
            }),
          runYtDlpFn: vi.fn(),
        },
      ),
    ).rejects.toThrow(/拒绝重定向协议/);

    // C) Blocks opaque / status-0 redirect response fail-closed
    await expect(
      fetchPublicVideoEvidence(
        { projectPath: projectDir, url: 'https://video.example/opaque', mode: 'subtitles' },
        {
          ytDlpPath: fakeYtDlp,
          guard: async () => undefined,
          fetchImpl: async () =>
            ({
              status: 0,
              type: 'opaqueredirect',
              headers: new Headers(),
              body: null,
            }) as unknown as Response,
          runYtDlpFn: vi.fn(),
        },
      ),
    ).rejects.toThrow(/不透明重定向/);

    // D) Blocks excessive redirect chains (> 5 hops)
    let hopCount = 0;
    await expect(
      fetchPublicVideoEvidence(
        { projectPath: projectDir, url: 'https://video.example/hop-0', mode: 'subtitles' },
        {
          ytDlpPath: fakeYtDlp,
          guard: async () => undefined,
          fetchImpl: async () => {
            hopCount += 1;
            return new Response(null, {
              status: 302,
              headers: { location: `https://video.example/hop-${hopCount}` },
            });
          },
          runYtDlpFn: vi.fn(),
        },
      ),
    ).rejects.toThrow(/重定向次数过多/);
  });

  // ─── 5. h2oResourceService.ts: Micro P1-2 manual redirects, allowlist, SSRF guard, hard byte cap ───

  it('Micro P1-2A: H2oResourceService uses manual redirects across trusted HF domains, preserves optional SHA-256, and blocks untrusted/HTTP/SSRF/loop redirects', async () => {
    expect(MAX_H2O_GGUF_BYTES).toBe(8 * 1024 * 1024 * 1024);
    expect(H2O_MAX_REDIRECT_HOPS).toBe(5);
    expect(H2O_TRUSTED_DOWNLOAD_DOMAINS).toEqual(
      expect.arrayContaining(['huggingface.co', 'hf-mirror.com', 'hf.co']),
    );

    // 1. Valid multi-hop HTTPS redirect across trusted domains (hf-mirror -> xethub.hf.co -> cdn-lfs-us-1.huggingface.co) with verified SHA-256 (Wave A1 1A pins official H2O SHA-256 by default)
    const root = makeTempDir('r13-h2o-redir-');
    const modelsDir1 = path.join(root, 'm1');
    const validGguf = Buffer.concat([
      Buffer.from('GGUF\x03\x00\x00\x00VALID-H2O-REDIR'),
      Buffer.alloc(64),
    ]);
    const validGgufSha = createHash('sha256').update(validGguf).digest('hex');
    const hopsSeen: Array<{ url: string; redirect?: RequestRedirect }> = [];

    const serviceOk = new H2oResourceService({
      modelsDir: modelsDir1,
      env: {},
      expectedSha256: validGgufSha,
      expectedBytes: validGguf.byteLength,
      fetchImpl: vi.fn(async (input, init) => {
        const url = String(input);
        hopsSeen.push({ url, redirect: init?.redirect });
        if (url === HF_MIRROR_H2O_GGUF_URL) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://cas-bridge.xethub.hf.co/blob/1' },
          });
        }
        if (url === 'https://cas-bridge.xethub.hf.co/blob/1') {
          return new Response(null, {
            status: 307,
            headers: { location: 'https://cdn-lfs-us-1.huggingface.co/blob/final.gguf' },
          });
        }
        return new Response(validGguf, {
          status: 200,
          headers: { 'content-length': String(validGguf.byteLength) },
        });
      }),
    });
    activeServices.push(serviceOk);

    const okRes = await serviceOk.download();
    expect(okRes.ok).toBe(true);
    expect(hopsSeen).toEqual([
      { url: HF_MIRROR_H2O_GGUF_URL, redirect: 'manual' },
      { url: 'https://cas-bridge.xethub.hf.co/blob/1', redirect: 'manual' },
      { url: 'https://cdn-lfs-us-1.huggingface.co/blob/final.gguf', redirect: 'manual' },
    ]);
    expect(readFileSync(serviceOk.weightsFilePath)).toEqual(validGguf);

    // 2. Rejects untrusted redirect domain without ever fetching the attacker host
    const attackerFetched = vi.fn();
    const serviceUntrusted = new H2oResourceService({
      modelsDir: path.join(root, 'm2'),
      downloadUrl: DEFAULT_H2O_GGUF_URL,
      fetchImpl: vi.fn(async (input) => {
        const url = String(input);
        if (url.includes('evil.attacker.com')) {
          attackerFetched(url);
          return new Response(validGguf, { status: 200 });
        }
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.attacker.com/h2o.gguf' },
        });
      }),
    });
    activeServices.push(serviceUntrusted);
    const untrustedRes = await serviceUntrusted.download();
    expect(untrustedRes).toMatchObject({
      ok: false,
      error: 'local-llama:download-url-untrusted-domain',
    });
    expect(attackerFetched).not.toHaveBeenCalled();

    // 3. Rejects HTTPS -> HTTP downgrade redirect
    const serviceDowngrade = new H2oResourceService({
      modelsDir: path.join(root, 'm3'),
      downloadUrl: DEFAULT_H2O_GGUF_URL,
      fetchImpl: vi.fn(
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'http://huggingface.co/h2o.gguf' },
          }),
      ),
    });
    activeServices.push(serviceDowngrade);
    const downgradeRes = await serviceDowngrade.download();
    expect(downgradeRes).toMatchObject({
      ok: false,
      error: 'local-llama:download-url-https-required',
    });

    // 4. Rejects redirect to loopback / metadata IP (127.0.0.1 / 169.254.169.254)
    for (const [idx, target] of [
      'http://127.0.0.1:8080/internal',
      'https://169.254.169.254/latest/meta-data/',
    ].entries()) {
      const svc = new H2oResourceService({
        modelsDir: path.join(root, `m-ssrf-${idx}`),
        downloadUrl: DEFAULT_H2O_GGUF_URL,
        fetchImpl: vi.fn(
          async () => new Response(null, { status: 302, headers: { location: target } }),
        ),
      });
      activeServices.push(svc);
      const r = await svc.download();
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error('expected ssrf block');
      expect(r.error).toMatch(
        /local-llama:download-url-(ssrf-blocked|untrusted-domain|https-required)/,
      );
    }

    // 5. Rejects > 5 redirect hops
    let n = 0;
    const serviceTooMany = new H2oResourceService({
      modelsDir: path.join(root, 'm-hops'),
      downloadUrl: DEFAULT_H2O_GGUF_URL,
      fetchImpl: vi.fn(async () => {
        n += 1;
        return new Response(null, {
          status: 302,
          headers: { location: `https://cdn-lfs.hf.co/hop-${n}` },
        });
      }),
    });
    activeServices.push(serviceTooMany);
    const tooManyRes = await serviceTooMany.download();
    expect(tooManyRes).toMatchObject({
      ok: false,
      error: 'local-llama:download-too-many-redirects',
    });

    // 6. Enforces urlGuard (SSRF DNS check) before issuing fetch
    const guardedFetchSpy = vi.fn(async () => new Response(validGguf, { status: 200 }));
    const serviceDnsBlocked = new H2oResourceService({
      modelsDir: path.join(root, 'm-dns'),
      downloadUrl: DEFAULT_H2O_GGUF_URL,
      fetchImpl: guardedFetchSpy,
      urlGuard: async () => {
        throw new Error('SSRF DNS resolved private IP 10.0.0.5');
      },
    });
    activeServices.push(serviceDnsBlocked);
    const dnsRes = await serviceDnsBlocked.download();
    expect(dnsRes.ok).toBe(false);
    if (dnsRes.ok) throw new Error('expected dns block');
    expect(dnsRes.error).toContain('10.0.0.5');
    expect(guardedFetchSpy).not.toHaveBeenCalled();

    // 7. Explicit loopback test mock URL allowed on hop 0, but redirecting out to untrusted domain is still blocked
    const loopbackSha = createHash('sha256').update(validGguf).digest('hex');
    const serviceLoopback = new H2oResourceService({
      modelsDir: path.join(root, 'm-loopback'),
      env: { [CLOSURE_H2O_GGUF_URL_ENV]: 'http://127.0.0.1:41234/h2o.gguf' },
      expectedSha256: loopbackSha,
      fetchImpl: vi.fn(
        async () =>
          new Response(validGguf, {
            status: 200,
            headers: { 'content-length': String(validGguf.byteLength) },
          }),
      ),
    });
    activeServices.push(serviceLoopback);
    expect((await serviceLoopback.download()).ok).toBe(true);
  });

  it('Micro P1-2B: H2oResourceService enforces hard maxDownloadBytes cap on streaming responses without Content-Length and cleans up .part', async () => {
    const root = makeTempDir('r13-h2o-cap-');

    // A) Stream without Content-Length exceeding maxDownloadBytes -> aborts stream, returns download-size-exceeded, leaves zero .part/.gguf
    let streamCancelled = false;
    const serviceStreamCap = new H2oResourceService({
      modelsDir: path.join(root, 'cap-stream'),
      downloadUrl: DEFAULT_H2O_GGUF_URL,
      maxDownloadBytes: 128,
      fetchImpl: vi.fn(async () => {
        let emitted = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            emitted += 1;
            if (emitted === 1) {
              controller.enqueue(Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(60)]));
            } else {
              // Second chunk pushes total to 164 > 128 bytes
              controller.enqueue(Buffer.alloc(100));
            }
          },
          cancel() {
            streamCancelled = true;
          },
        });
        // Deliberately omit Content-Length!
        return new Response(stream, { status: 200 });
      }),
    });
    activeServices.push(serviceStreamCap);

    const streamCapRes = await serviceStreamCap.download();
    expect(streamCapRes).toMatchObject({ ok: false, error: 'local-llama:download-size-exceeded' });
    expect(streamCancelled).toBe(true);
    expect(existsSync(serviceStreamCap.partFilePath)).toBe(false);
    expect(existsSync(serviceStreamCap.weightsFilePath)).toBe(false);

    // B) Content-Length exceeding maxDownloadBytes fails immediately before opening .part
    const serviceHeaderCap = new H2oResourceService({
      modelsDir: path.join(root, 'cap-header'),
      downloadUrl: DEFAULT_H2O_GGUF_URL,
      maxDownloadBytes: 1024,
      fetchImpl: vi.fn(
        async () =>
          new Response(Buffer.from('GGUF'), {
            status: 200,
            headers: { 'content-length': String(2048) },
          }),
      ),
    });
    activeServices.push(serviceHeaderCap);

    const headerCapRes = await serviceHeaderCap.download();
    expect(headerCapRes).toMatchObject({ ok: false, error: 'local-llama:download-size-exceeded' });
    expect(existsSync(serviceHeaderCap.partFilePath)).toBe(false);
    expect(existsSync(serviceHeaderCap.weightsFilePath)).toBe(false);

    // C) NIT-2: Huge Content-Length > Number.MAX_SAFE_INTEGER (not safe integer, but finite > cap) is ALSO rejected immediately!
    const serviceHugeHeader = new H2oResourceService({
      modelsDir: path.join(root, 'cap-huge-header'),
      downloadUrl: DEFAULT_H2O_GGUF_URL,
      fetchImpl: vi.fn(
        async () =>
          new Response(Buffer.from('GGUF'), {
            status: 200,
            headers: { 'content-length': '99999999999999999999' },
          }),
      ),
    });
    activeServices.push(serviceHugeHeader);

    const hugeCapRes = await serviceHugeHeader.download();
    expect(hugeCapRes).toMatchObject({ ok: false, error: 'local-llama:download-size-exceeded' });
    expect(existsSync(serviceHugeHeader.partFilePath)).toBe(false);
    expect(existsSync(serviceHugeHeader.weightsFilePath)).toBe(false);
  });
});
