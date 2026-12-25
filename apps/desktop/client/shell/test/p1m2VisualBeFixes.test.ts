/**
 * P1 Micro-Audit Batch 2 — Domain 6 Backend Regression Test Suite
 *
 * Verifies all 12 fixes (P0-1..P0-6, P1-7..P1-9, P1-11..P1-13, P2-14):
 * 1. P0-1: approveAndRun idempotency & state-machine anti-double-charge guard
 * 2. P0-2: controlJob / resumeJob / gentle pause-pending / 3-state reconcile
 * 3. P0-3: Strict provider isolation (zero cross-billing-provider silent fallback)
 * 4. P0-4: Native imageOperation stopAnlas hard breaker + clearImageConnectionUnknown IPC
 * 5. P0-5: Authoritative disk rescan (no soft-delete resurrection, no adult_only laundering) + ratingScope writeback
 * 6. P0-6: Stealth PNG alpha-LSB + eXIf + WebP metadata wipe & exportVisual dual-track authority
 * 7. P1-7: Full charCaptions + useCoords NovelAI assembly & engine-specific OpenAI prompt
 * 8. P1-8: img2img/inpaint execution wiring & Fail-Closed rejection of unsupported operationKinds at propose
 * 9. P1-9: Publish real transcoding + magic-byte guard, real poster image disk write, runUpscaler wiring
 * 10. P1-11: Cover composite Konva layout coordinates, fontPreset, platform safe area, nai_v5_native_text mode
 * 11. P1-12: stopAnlas off-by-one boundary & Opus confirmedOpusTier + >4 Vibe excess Anlas estimation
 * 12. P1-13 & P2-14: Dedicated visual-studio:unbind-backlink IPC & 00000 sandbox block on propose_visual_generation
 */

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ModelConfig } from '@closure/shared-contracts';

const envState = vi.hoisted(() => ({
  homeDir: '',
  appDataDir: '',
}));

const ipcHandlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => {
      if (name === 'home' && envState.homeDir) return envState.homeDir;
      if (name === 'userData' && envState.appDataDir) return envState.appDataDir;
      return path.join(envState.appDataDir || os.tmpdir(), `p1m2-vis-${name}`);
    }),
    once: vi.fn(),
    removeListener: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
  },
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
    showSaveDialog: vi.fn(async () => ({ canceled: true })),
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
  },
  shell: {
    trashItem: vi.fn(async () => undefined),
  },
  ipcMain: {
    handle: vi.fn(
      (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        ipcHandlers.set(channel, handler);
      },
    ),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
  },
}));

import { upsertAsset } from '../main/db/assetRepository';
import { closeDb, getDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import {
  bindVisualAssetUse,
  getVisualAsset,
  listBacklinksForAsset,
  migrateLegacyProjectVisualAssets,
  softDeleteVisualAsset,
  upsertVisualAsset,
} from '../main/db/visualRegistryRepository';
import {
  buildExportVisualPreflightReport,
  wipeImagePrivateMetadata,
} from '../main/fs/manuscriptExportVisuals';
import { evaluateOpusZeroAnlas } from '../main/imageStudio/hybridPromptCompiler';
import {
  assertNativeImageAnlasFloor,
  estimateNativeNovelAiDispatchCost,
} from '../main/imageStudio/imageOperationAnlasGuard';
import {
  clearImageConnectionUnknown,
  isImageConnectionUnknown,
  reserveImageConnection,
} from '../main/imageStudio/imageOperationConnection';
import { buildCoverCompositeHtml } from '../main/imageStudio/visualCoverAndPosterRenderer';
import {
  enforceAuthoritativeExportVisualBindings,
  loadProjectVisualPathAuthorityMap,
  scanAuthoritativeUnregisteredDiskVisuals,
} from '../main/imageStudio/visualDiskScanAuthority';
import {
  buildNovelAiDispatchRequest,
  estimateNextItemAnlasCost,
  resolveConfiguredImageTargetStrict,
  resolveGeneratedAssetRatingScope,
  resolveNonNovelAiPromptText,
} from '../main/imageStudio/visualPipelineExecutionHelpers';
import {
  VisualPipelineError,
  VisualPipelineService,
} from '../main/imageStudio/visualPipelineService';
import {
  buildRawPngChunk,
  encodeRawPixelsToPng,
  hasPngStealthPayloadSync,
  stripWebpMetadataChunks,
  wipePngMetadataAndStealthSync,
} from '../main/imageStudio/visualPixelCodec';
import {
  runVisualPublishPipeline,
  stripPngMetadataChunks,
} from '../main/imageStudio/visualPublishService';
import { registerAssetIpc } from '../main/ipc/assetIpc';
import { registerImageStudioIpc } from '../main/ipc/imageStudioIpc';
import { resolveModel } from '../main/ipc/modelGatewayIpc';
import { initProjectsRoot } from '../main/core/pathGuard';
import { ShowcaseSandboxReadonlyError } from '../main/core/showcaseExecutionPolicy';
import { proposeVisualGenerationHandler } from '../main/ipc/toolHandlers/imageHandlers';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';

function makeMainFrameEvent(senderId = 9100): IpcMainInvokeEvent {
  const frame = { url: 'file:///private-renderer/index.html' };
  const sender = Object.assign(new EventEmitter(), {
    id: senderId,
    mainFrame: frame,
    isDestroyed: () => false,
    getURL: () => frame.url,
    send: vi.fn(),
  });
  return {
    sender,
    senderFrame: frame,
  } as unknown as IpcMainInvokeEvent;
}

/**
 * Creates a real RGBA PNG containing NovelAI `stealth_pngcomp` alpha-LSB steganography
 * AND `tEXt` + `eXIf` chunks, verified to decode via `hasPngStealthPayloadSync` (`extractNovelAiStealthPng`).
 */
function buildRealRgbaPngWithNovelAiStealthAndExif(
  width: number,
  height: number,
  secretJson: Record<string, unknown>,
): Buffer {
  const rgba = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = (x * 7) & 0xff;
      rgba[idx + 1] = (y * 11) & 0xff;
      rgba[idx + 2] = 180;
      rgba[idx + 3] = 255;
    }
  }
  const magic = Buffer.from('stealth_pngcomp', 'ascii');
  const compressed = gzipSync(Buffer.from(JSON.stringify(secretJson), 'utf8'));
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(compressed.length * 8, 0);
  const payload = Buffer.concat([magic, lenBuf, compressed]);

  let bitIdx = 0;
  const totalBits = payload.length * 8;
  for (let x = 0; x < width && bitIdx < totalBits; x++) {
    for (let y = 0; y < height && bitIdx < totalBits; y++) {
      const byte = payload[bitIdx >> 3]!;
      const bit = (byte >> (7 - (bitIdx & 7))) & 1;
      const alphaOffset = (y * width + x) * 4 + 3;
      rgba[alphaOffset] = (rgba[alphaOffset]! & 0xfe) | bit;
      bitIdx += 1;
    }
  }

  const basePng = encodeRawPixelsToPng(rgba, width, height, 6, { writeNullComment: false });
  const iendStart = basePng.length - 12;
  const textChunk = buildRawPngChunk(
    'tEXt',
    Buffer.from('Comment\0{"prompt":"top secret prompt"}', 'latin1'),
  );
  const exifChunk = buildRawPngChunk('eXIf', Buffer.from('MM\x00\x2aSECRET_EXIF_CAMERA', 'latin1'));
  return Buffer.concat([
    basePng.subarray(0, iendStart),
    textChunk,
    exifChunk,
    basePng.subarray(iendStart),
  ]);
}

/** Builds a minimal RIFF WebP container with VP8X (EXIF+XMP flags) + VP8 + EXIF + XMP chunks. */
function buildSyntheticWebpWithMetadata(): Buffer {
  const makeChunk = (fourcc: string, data: Buffer): Buffer => {
    const pad = data.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);
    const hdr = Buffer.alloc(8);
    hdr.write(fourcc, 0, 4, 'ascii');
    hdr.writeUInt32LE(data.length, 4);
    return Buffer.concat([hdr, data, pad]);
  };
  const vp8xPayload = Buffer.alloc(10, 0);
  vp8xPayload[0] = 0x08 | 0x04;
  vp8xPayload.writeUIntLE(63, 4, 3);
  vp8xPayload.writeUIntLE(63, 7, 3);
  const vp8Payload = Buffer.from([0x9d, 0x01, 0x2a, 0x40, 0x00, 0x40, 0x00, 0x00]);
  const exifPayload = Buffer.from('EXIF_SECRET_AUTHOR_INFO', 'utf8');
  const xmpPayload = Buffer.from('<x:xmpmeta>SECRET_XMP_PROMPT</x:xmpmeta>', 'utf8');
  const body = Buffer.concat([
    Buffer.from('WEBP', 'ascii'),
    makeChunk('VP8X', vp8xPayload),
    makeChunk('VP8 ', vp8Payload),
    makeChunk('EXIF', exifPayload),
    makeChunk('XMP ', xmpPayload),
  ]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 4, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function createTempProjectOnDisk(
  root: string,
  tag: string,
  opts: { allowAdult?: boolean; projectId?: string } = {},
): { projectId: string; dir: string } {
  const dir = path.join(root, 'Closure', `proj-${tag}`);
  fs.mkdirSync(path.join(dir, 'assets', 'images'), { recursive: true });
  const rec = ensureProject({
    ...(opts.projectId ? { projectId: opts.projectId } : {}),
    name: `测试作品 ${tag}`,
    type: 'novel',
    localFingerprint: dir,
    path: dir,
  });
  const ratingLine = opts.allowAdult ? '  content_rating: r18\n' : '  content_rating: general\n';
  fs.writeFileSync(
    path.join(dir, 'project.yaml'),
    `meta:\n  id: work-${rec.projectId}\n  project_id: "${rec.projectId}"\n  name: "测试作品 ${tag}"\n  type: novel\n${ratingLine}`,
    'utf8',
  );
  return { projectId: rec.projectId, dir };
}

describe('P1 Micro-Audit Batch 2 · Domain 6 Visual Studio Backend Fixes', () => {
  let tempRoot = '';
  const prevAppData = process.env.CLOSURE_APP_DATA_DIR;

  beforeEach(() => {
    ipcHandlers.clear();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-p1m2-vis-'));
    envState.homeDir = tempRoot;
    envState.appDataDir = path.join(tempRoot, 'appdata');
    fs.mkdirSync(envState.appDataDir, { recursive: true });
    process.env.CLOSURE_APP_DATA_DIR = envState.appDataDir;
    initProjectsRoot(tempRoot);
  });

  afterEach(() => {
    try {
      closeDb();
    } catch {
      // ignore
    }
    if (prevAppData === undefined) {
      delete process.env.CLOSURE_APP_DATA_DIR;
    } else {
      process.env.CLOSURE_APP_DATA_DIR = prevAppData;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  // ── P0-1 & P0-2: Billing Idempotency, Gentle Pause, Terminal/Unknown Guards, 3-Way Reconcile ──
  it('P0-1 & P0-2: prevents concurrent double-charge on approveAndRun, enforces gentle pause-pending, blocks unknown/terminal mutations, and supports 3-way reconcile', async () => {
    const service = new VisualPipelineService();
    const proposal = service.proposeOperation({
      projectId: '00001',
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '幂等防双扣费与温和暂停测试',
      targetSubjectKind: 'scene',
      targetSubjectId: 'scene-1',
      targetSlot: 'illustration',
      sampleCount: 3,
      maxImages: 3,
      estimatedAnlas: 30,
      stopAnlas: 0,
      opusFreeEligible: false,
      width: 832,
      height: 1216,
    });

    let resolveItem0!: (val: { status: 'completed'; assetId: string; spentAnlas: number }) => void;
    let item0Aborted = false;
    const dispatched: number[] = [];

    const firstRunPromise = service.approveAndRun({
      proposalId: proposal.proposalId,
      authorActionId: 'act-idem-1',
      initialAnlas: 500,
      executeItem: async ({ itemIndex, signal }) => {
        dispatched.push(itemIndex);
        if (itemIndex === 0) {
          signal.addEventListener('abort', () => {
            item0Aborted = true;
          });
          return await new Promise((resolve) => {
            resolveItem0 = resolve;
          });
        }
        return { status: 'completed', assetId: `vis-${itemIndex}`, spentAnlas: 10 };
      },
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(dispatched).toEqual([0]);

    // P0-1: Duplicate approval with SAME authorActionId returns the exact same in-flight job without spawning a 2nd loop
    const sameActionPromise = service.approveAndRun({
      proposalId: proposal.proposalId,
      authorActionId: 'act-idem-1',
      initialAnlas: 500,
      executeItem: async () => ({
        status: 'completed',
        assetId: 'should-never-run',
        spentAnlas: 99,
      }),
    });

    // P0-1: Duplicate approval with a DIFFERENT authorActionId is rejected Fail-Closed
    await expect(
      service.approveAndRun({
        proposalId: proposal.proposalId,
        authorActionId: 'act-idem-2',
        initialAnlas: 500,
        executeItem: async () => ({
          status: 'completed',
          assetId: 'should-never-run',
          spentAnlas: 99,
        }),
      }),
    ).rejects.toMatchObject({ code: 'VISUAL_PIPELINE_INVALID_TRANSITION' });

    const runningJob = service.listJobs('00001')[0]!;
    // P0-2: Gentle pause MUST NOT abort the in-flight paid request!
    const pausePendingJob = service.controlJob({ jobId: runningJob.jobId, action: 'pause' });
    expect(item0Aborted).toBe(false);
    expect(pausePendingJob.opStatus).toBe('running');

    // P0-2: Cannot resume while execution loop is still active
    await expect(
      service.resumeJob({
        jobId: runningJob.jobId,
        authorActionId: 'act-resume-early',
        executeItem: async () => ({ status: 'completed', assetId: 'x', spentAnlas: 0 }),
      }),
    ).rejects.toMatchObject({ code: 'VISUAL_PIPELINE_INVALID_TRANSITION' });

    // Settle item 0 -> job transitions cleanly to paused BEFORE item 1!
    resolveItem0({ status: 'completed', assetId: 'vis-0', spentAnlas: 10 });
    const [settled1, settled2] = await Promise.all([firstRunPromise, sameActionPromise]);
    expect(settled1.jobId).toBe(settled2.jobId);
    expect(settled1.opStatus).toBe('paused');
    expect(settled1.completedItems).toBe(1);
    expect(dispatched).toEqual([0]);

    // Resume from paused -> item 1 returns `unknown`
    const afterResume = await service.resumeJob({
      jobId: settled1.jobId,
      authorActionId: 'act-resume-1',
      readAnlasBalance: () => 490,
      executeItem: async ({ itemIndex }) => {
        dispatched.push(itemIndex);
        return {
          status: 'unknown',
          errorCode: 'NETWORK_RESET_MID_FLIGHT',
          errorMessage: '连接在接收图像前断开',
        };
      },
    });
    expect(afterResume.opStatus).toBe('unknown');
    expect(afterResume.unknownItems).toBe(1);

    // P0-2: controlJob MUST refuse pause/stop/cancel on an `unknown` job
    for (const action of ['pause', 'stop', 'cancel'] as const) {
      expect(() => service.controlJob({ jobId: afterResume.jobId, action })).toThrow(
        VisualPipelineError,
      );
    }
    // P0-2: resumeJob MUST refuse while unknownItems > 0
    await expect(
      service.resumeJob({
        jobId: afterResume.jobId,
        authorActionId: 'act-resume-blocked',
        executeItem: async () => ({ status: 'completed', assetId: 'x', spentAnlas: 0 }),
      }),
    ).rejects.toMatchObject({ code: 'VISUAL_PIPELINE_UNKNOWN_REQUIRES_RECONCILE' });

    // P0-2: Reconcile with `completed` + `recoveredAssetId` recovers the item & allows resuming item 2
    const reconciledCompleted = service.controlJob({
      jobId: afterResume.jobId,
      action: 'reconcile',
      resolution: 'completed',
      recoveredAssetId: 'vis-recovered-1',
    });
    expect(reconciledCompleted.unknownItems).toBe(0);
    expect(reconciledCompleted.completedItems).toBe(2);
    expect(reconciledCompleted.createdAssetIds).toContain('vis-recovered-1');
    expect(reconciledCompleted.opStatus).toBe('paused');

    const finalJob = await service.resumeJob({
      jobId: afterResume.jobId,
      authorActionId: 'act-resume-final',
      readAnlasBalance: () => 480,
      executeItem: async ({ itemIndex }) => {
        dispatched.push(itemIndex);
        return { status: 'completed', assetId: `vis-${itemIndex}`, spentAnlas: 10 };
      },
    });
    expect(finalJob.opStatus).toBe('completed');
    expect(finalJob.completedItems).toBe(3);

    // P0-2: Terminal state (`completed`) refuses any further controlJob mutation
    expect(() => service.controlJob({ jobId: finalJob.jobId, action: 'cancel' })).toThrow(
      VisualPipelineError,
    );

    // P0-2: Also verify `failed` & `cancelled` reconcile resolutions on separate unknown jobs
    for (const resolution of ['failed', 'cancelled'] as const) {
      const p = service.proposeOperation({
        projectId: '00001',
        operationKind: 'generate',
        engine: 'novelai_v5_full',
        sourceOrigin: 'author_ui',
        title: `对账 ${resolution}`,
        targetSubjectKind: 'scene',
        targetSubjectId: `scene-${resolution}`,
        targetSlot: 'illustration',
        sampleCount: 1,
        maxImages: 1,
        estimatedAnlas: 10,
        stopAnlas: 0,
        opusFreeEligible: false,
        width: 832,
        height: 1216,
      });
      const unk = await service.approveAndRun({
        proposalId: p.proposalId,
        authorActionId: `act-${resolution}`,
        executeItem: async () => ({
          status: 'unknown',
          errorCode: 'TIMEOUT',
          errorMessage: 'timeout',
        }),
      });
      const rec = service.controlJob({
        jobId: unk.jobId,
        action: 'reconcile',
        resolution,
      });
      expect(rec.unknownItems).toBe(0);
      expect(rec.opStatus).toBe(resolution);
    }
    service.dispose();
  });

  // ── P0-3: Strict Provider Isolation (Zero Cross-Billing-Provider Fallback) ──
  it('P0-3: never silently falls back from NovelAI to OpenAI or vice versa when the requested engine provider is missing', () => {
    const openAiOnlyConfig: ModelConfig = {
      keys: [
        {
          id: 'key-openai',
          name: 'OpenAI',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-openai-live-test',
          models: [
            { id: 'gpt-image-1.5', alias: 'GPT Image 1.5', capability: 'image', enabled: true },
          ],
        },
      ],
    };
    const novelAiOnlyConfig: ModelConfig = {
      keys: [
        {
          id: 'key-nai',
          name: 'NovelAI',
          protocol: 'openai-compatible',
          baseUrl: 'https://image.novelai.net',
          apiKey: 'pst-nai-live-test',
          models: [
            {
              id: 'nai-diffusion-5-full',
              alias: 'NovelAI V5',
              capability: 'image',
              imageApi: 'novelai',
              enabled: true,
            },
          ],
        },
      ],
    };

    // Requesting NovelAI when only OpenAI is configured MUST return null (Fail-Closed, never charge OpenAI USD!)
    expect(
      resolveConfiguredImageTargetStrict('novelai_v5_full', openAiOnlyConfig, resolveModel),
    ).toBeNull();
    expect(
      resolveConfiguredImageTargetStrict('novelai_v4_5_full', openAiOnlyConfig, resolveModel),
    ).toBeNull();

    // Requesting OpenAI or Google when only NovelAI is configured MUST return null
    expect(
      resolveConfiguredImageTargetStrict('openai_gpt_image_1_5', novelAiOnlyConfig, resolveModel),
    ).toBeNull();
    expect(
      resolveConfiguredImageTargetStrict('google_gemini_imagen_4', novelAiOnlyConfig, resolveModel),
    ).toBeNull();

    // Matching provider resolves cleanly
    expect(
      resolveConfiguredImageTargetStrict('novelai_v5_full', novelAiOnlyConfig, resolveModel)
        ?.imageApi,
    ).toBe('novelai');
    expect(
      resolveConfiguredImageTargetStrict('openai_gpt_image_1_5', openAiOnlyConfig, resolveModel)
        ?.resolved.modelId,
    ).toBe('gpt-image-1.5');
  });

  // ── P0-4: Native imageOperation stopAnlas Hard Breaker + clearImageConnectionUnknown IPC ──
  it('P0-4: native imageOperation Anlas guard trips Fail-Closed and image-studio:clear-unknown unlocks stuck connections', async () => {
    await expect(
      assertNativeImageAnlasFloor({
        stopAnlas: 100,
        estimatedCost: 2,
        phase: 'vibe-encode',
        readAnlasBalance: async () => ({
          status: 'unknown',
          reason: 'network-error',
          detail: 'offline',
        }),
      }),
    ).rejects.toThrow(/image-operation-anlas-balance-unknown:vibe-encode/);

    const costNonOpus = estimateNativeNovelAiDispatchCost({
      width: 832,
      height: 1216,
      steps: 28,
      samples: 1,
      confirmedOpusTier: false,
    });
    expect(costNonOpus).toBeGreaterThan(0);
    await expect(
      assertNativeImageAnlasFloor({
        stopAnlas: 100,
        estimatedCost: costNonOpus,
        phase: 'image-generate',
        readAnlasBalance: async () => 105,
      }),
    ).rejects.toThrow(/image-operation-stop-anlas-reached:image-generate/);

    const okRes = await assertNativeImageAnlasFloor({
      stopAnlas: 100,
      estimatedCost: (confirmedOpus) =>
        estimateNativeNovelAiDispatchCost({
          width: 832,
          height: 1216,
          steps: 28,
          samples: 1,
          confirmedOpusTier: confirmedOpus,
        }),
      phase: 'image-generate',
      readAnlasBalance: async () => ({
        status: 'ok',
        balance: 100,
        subscription: {
          active: true,
          tier: 3,
          tierName: 'Opus',
          isOpus: true,
          trainingStepsLeft: 100,
          purchasedTrainingSteps: 0,
          totalAnlas: 100,
          fixedAnlas: 100,
          verifiedAt: new Date().toISOString(),
        },
      }),
    });
    expect(okRes).toEqual({ checked: true, balance: 100, confirmedOpus: true });

    const connId = `nai-test-conn-${Date.now()}`;
    const held = reserveImageConnection(connId, {});
    expect(held.kind).toBe('held');
    if (held.kind === 'held') {
      held.finish('unknown', Date.now(), {
        provider: 'novelai',
        model: 'nai-diffusion-5-full',
        width: 832,
        height: 1216,
        steps: 28,
        samples: 1,
        action: 'generate',
      } as never);
    }
    expect(isImageConnectionUnknown(connId)).toBe(true);
    expect(clearImageConnectionUnknown(connId, { reconciled: false }).cleared).toBe(false);
    expect(isImageConnectionUnknown(connId)).toBe(true);

    registerImageStudioIpc();
    const clearHandler = ipcHandlers.get('image-studio:clear-unknown');
    expect(clearHandler).toBeDefined();
    const mainEvent = makeMainFrameEvent(9101);
    const ipcRes = (await clearHandler!(mainEvent, {
      connectionId: connId,
      reason: 'author-verified-no-charge',
    })) as { ok: boolean; cleared: boolean };
    expect(ipcRes.ok).toBe(true);
    expect(ipcRes.cleared).toBe(true);
    expect(isImageConnectionUnknown(connId)).toBe(false);
  });

  // ── P0-5: No Asset Resurrection & Authoritative adult_only Isolation ──
  it('P0-5: authoritative disk rescan & asset:list never resurrect soft-deleted files or launder adult_only assets, and generated assets inherit authoritative ratingScope', async () => {
    const { projectId, dir: projectDir } = createTempProjectOnDisk(tempRoot, '00055', {
      allowAdult: false,
    });
    const deletedRel = 'assets/images/soft-deleted.png';
    const adultRel = 'assets/images/adult-secret.png';
    const validRel = 'assets/images/unregistered-clean.png';

    const pngBytes = encodeRawPixelsToPng(Buffer.alloc(4 * 4 * 3, 120), 4, 4, 2);
    fs.writeFileSync(path.join(projectDir, deletedRel), pngBytes);
    fs.writeFileSync(path.join(projectDir, adultRel), pngBytes);
    fs.writeFileSync(path.join(projectDir, validRel), pngBytes);

    const sha = (suffix: string) => createHash('sha256').update(suffix).digest('hex');
    const delAsset = upsertVisualAsset({
      projectId,
      sha256: sha('deleted'),
      relativePath: deletedRel,
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      width: 4,
      height: 4,
      ratingScope: 'general',
    }).asset;
    softDeleteVisualAsset(projectId, delAsset.assetId);

    upsertVisualAsset({
      projectId,
      sha256: sha('adult'),
      relativePath: adultRel,
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      width: 4,
      height: 4,
      ratingScope: 'adult_only',
    });

    // Disk rescan must ONLY return `validRel`, never resurrect `deletedRel`, never launder `adultRel`!
    const scanned = scanAuthoritativeUnregisteredDiskVisuals({
      projectId,
      projectPath: projectDir,
      allowAdult: false,
    });
    expect(scanned.map((a) => a.relativePath)).toEqual([validRel]);

    // Legacy migration must NOT resurrect soft-deleted paths from legacy studio state either
    const legacyStudioDir = path.join(projectDir, 'assets', 'images', 'studio');
    fs.mkdirSync(legacyStudioDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyStudioDir, 'studio-state.json'),
      JSON.stringify({
        media: [
          {
            assetId: 'legacy-resurrect-attempt',
            sha256: sha('different-sha-same-deleted-path'),
            relativePath: deletedRel,
            mimeType: 'image/png',
            width: 4,
            height: 4,
          },
        ],
        uses: [],
      }),
      'utf8',
    );
    const mig = migrateLegacyProjectVisualAssets({
      projectId,
      projectPath: projectDir,
      studioStateRelativePath: 'assets/images/studio/studio-state.json',
    });
    expect(mig.migratedAssets).toBe(0);
    expect(getVisualAsset(projectId, delAsset.assetId)?.deletedAt).not.toBeNull();

    // asset:list filters out soft-deleted & adult_only assets in all-ages project, and asset:upsert refuses resurrecting deleted paths
    upsertAsset({
      projectId,
      assetId: 'legacy-del',
      assetType: 'image',
      assetName: 'deleted',
      relativePath: deletedRel,
    });
    upsertAsset({
      projectId,
      assetId: 'legacy-adult',
      assetType: 'image',
      assetName: 'adult',
      relativePath: adultRel,
    });
    upsertAsset({
      projectId,
      assetId: 'legacy-valid',
      assetType: 'image',
      assetName: 'valid',
      relativePath: validRel,
    });
    registerAssetIpc();
    const assetListHandler = ipcHandlers.get('asset:list')!;
    const assetUpsertHandler = ipcHandlers.get('asset:upsert')!;
    const mainEvent = makeMainFrameEvent(9102);
    await assetUpsertHandler(mainEvent, {
      projectId,
      assetId: 'legacy-del-resurrect',
      assetType: 'image',
      assetName: 'resurrect',
      relativePath: deletedRel,
    });
    const listed = (await assetListHandler(mainEvent, projectId)) as Array<{
      relativePath: string;
    }>;
    expect(listed.map((a) => a.relativePath)).toEqual([validRel]);

    // Generated asset ratingScope follows authoritative main-process project track (Fail-Closed: never downgrade/launder requested adult_only on an all-ages project)
    const { dir: r18Dir } = createTempProjectOnDisk(tempRoot, '00056', { allowAdult: true });
    expect(
      resolveGeneratedAssetRatingScope({
        projectPath: projectDir,
        requestedRatingScope: 'adult_only',
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN'),
    });
    expect(resolveGeneratedAssetRatingScope({ projectPath: projectDir })).toEqual({
      ok: true,
      ratingScope: 'general',
      allowAdult: false,
    });
    expect(resolveGeneratedAssetRatingScope({ projectPath: r18Dir })).toEqual({
      ok: true,
      ratingScope: 'adult_only',
      allowAdult: true,
    });
  });

  // ── P0-6: Stealth PNG Alpha-LSB + eXIf + WebP Wipe & Export Dual-Track Authority ──
  it('P0-6: wipes real NovelAI stealth_pngcomp alpha-LSB payload, eXIf chunk, and WebP EXIF/XMP, and enforces main-process dual-track on exportVisual', () => {
    const stealthPng = buildRealRgbaPngWithNovelAiStealthAndExif(64, 64, {
      prompt: 'ultra-secret novelai prompt',
      seed: 424242,
    });
    // Sanity check: before wiping, NovelAI stealth extractor MUST find our hidden payload!
    expect(hasPngStealthPayloadSync(stealthPng)).toBe(true);
    expect(stealthPng.toString('latin1')).toContain('SECRET_EXIF_CAMERA');

    // Wipe via visualPublishService (`stripPngMetadataChunks`) AND manuscriptExportVisuals (`wipeImagePrivateMetadata`)
    const wipedPublish = stripPngMetadataChunks(stealthPng);
    expect(hasPngStealthPayloadSync(wipedPublish)).toBe(false);
    expect(wipedPublish.toString('latin1')).not.toContain('SECRET_EXIF_CAMERA');
    expect(wipedPublish.toString('latin1')).not.toContain('top secret prompt');

    const wipedExport = wipeImagePrivateMetadata(stealthPng, 'image/png');
    expect(hasPngStealthPayloadSync(wipedExport.bytes)).toBe(false);
    expect(wipedExport.bytes.toString('latin1')).not.toContain('SECRET_EXIF_CAMERA');

    // Wipe via low-level helper directly reports stealthCleared === true
    expect(wipePngMetadataAndStealthSync(stealthPng).stealthCleared).toBe(true);

    // WebP EXIF & XMP metadata stripped cleanly
    const dirtyWebp = buildSyntheticWebpWithMetadata();
    expect(dirtyWebp.toString('utf8')).toContain('SECRET_XMP_PROMPT');
    const cleanWebp = stripWebpMetadataChunks(dirtyWebp);
    expect(cleanWebp.wiped).toBe(true);
    expect(cleanWebp.bytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(cleanWebp.bytes.subarray(8, 12).toString('ascii')).toBe('WEBP');
    expect(cleanWebp.bytes.toString('utf8')).not.toContain('EXIF_SECRET_AUTHOR_INFO');
    expect(cleanWebp.bytes.toString('utf8')).not.toContain('SECRET_XMP_PROMPT');

    // Export bindings filtered against SQLite truth source + forced publicOnlyRedaction when !allowAdult
    const { projectId, dir: projectDir } = createTempProjectOnDisk(tempRoot, '00066', {
      allowAdult: false,
    });
    const adultRel = 'assets/images/adult-cg.png';
    const deletedRel = 'assets/images/del-cg.png';
    const cleanPng = encodeRawPixelsToPng(Buffer.alloc(8 * 8 * 3, 200), 8, 8, 2);
    fs.writeFileSync(path.join(projectDir, adultRel), cleanPng);
    fs.writeFileSync(path.join(projectDir, deletedRel), cleanPng);

    const adultRow = upsertVisualAsset({
      projectId,
      sha256: createHash('sha256').update('adult-cg').digest('hex'),
      relativePath: adultRel,
      mimeType: 'image/png',
      byteLength: cleanPng.byteLength,
      width: 8,
      height: 8,
      ratingScope: 'adult_only',
    }).asset;
    const delRow = upsertVisualAsset({
      projectId,
      sha256: createHash('sha256').update('del-cg').digest('hex'),
      relativePath: deletedRel,
      mimeType: 'image/png',
      byteLength: cleanPng.byteLength,
      width: 8,
      height: 8,
      ratingScope: 'general',
    }).asset;
    softDeleteVisualAsset(projectId, delRow.assetId);

    const enforced = enforceAuthoritativeExportVisualBindings({
      projectId,
      allowAdult: false,
      exportInput: {
        projectPath: projectDir,
        visualOptions: {
          includeCover: true,
          includeChapterIllustrations: true,
          publicOnlyRedaction: false,
        },
        bindings: {
          cover: { assetId: delRow.assetId, relativePath: deletedRel, adultOnly: false },
          chapterIllustrations: [
            {
              chapterId: 'ch-1',
              asset: { assetId: adultRow.assetId, relativePath: adultRel, adultOnly: false },
            },
          ],
        },
      },
    });
    expect(enforced.bindings?.cover).toBeNull();
    expect(enforced.bindings?.chapterIllustrations?.[0]?.asset.adultOnly).toBe(true);
    expect(enforced.visualOptions?.publicOnlyRedaction).toBe(true);

    const preflight = buildExportVisualPreflightReport(enforced);
    expect(preflight.issues.some((i) => i.code === 'adult_rail_asset_blocked')).toBe(true);
  });

  // ── P1-7 & P1-8: Multi-Character Coords/Captions, Engine Prompts, Fail-Closed Unsupported ──
  it('P1-7 & P1-8: assembles full charCaptions/useCoords & OpenAI prompts and Fail-Closed rejects outpaint at propose', async () => {
    const service = new VisualPipelineService();
    expect(() =>
      service.proposeOperation({
        projectId: '00001',
        operationKind: 'outpaint',
        engine: 'novelai_v5_full',
        sourceOrigin: 'author_ui',
        title: '不支持的扩图',
        targetSubjectKind: 'scene',
        targetSubjectId: 'scene-1',
        targetSlot: 'illustration',
        sampleCount: 1,
        maxImages: 1,
        estimatedAnlas: 10,
        stopAnlas: 0,
        opusFreeEligible: false,
        width: 832,
        height: 1216,
      }),
    ).toThrow(VisualPipelineError);

    const built = await buildNovelAiDispatchRequest({
      modelId: 'nai-diffusion-5-full',
      promptText: '1girl, 1boy, rainy courtyard',
      negativePrompt: 'lowres',
      width: 832,
      height: 1216,
      steps: 28,
      cfgScale: 5.5,
      sampler: 'k_euler_ancestral',
      seed: 12345,
      isLegacyV4: false,
      extras: {
        useCoords: true,
        charCaptions: [
          {
            charCaption: '1girl, long black hair, dark indigo hanfu',
            negativeCaption: 'kimono',
            centers: [{ x: 0.25, y: 0.5 }],
          },
          { charCaption: '1boy, silver hair, white robe', centers: [{ x: 0.75, y: 0.5 }] },
        ],
      },
      edit: null,
    });
    const v4 = built.wireRequest.parameters.v4_prompt as {
      use_coords: boolean;
      caption: {
        char_captions: Array<{ char_caption: string; centers: Array<{ x: number; y: number }> }>;
      };
    };
    expect(v4.use_coords).toBe(true);
    expect(v4.caption.char_captions).toHaveLength(2);
    expect(v4.caption.char_captions[0]?.char_caption).toContain('dark indigo hanfu');
    expect(v4.caption.char_captions[0]?.centers).toEqual([{ x: 0.25, y: 0.5 }]);

    expect(
      resolveNonNovelAiPromptText('tag1, tag2', {
        naturalLanguagePrompt: 'A cinematic rainy Song-dynasty courtyard scene.',
      }),
    ).toBe('A cinematic rainy Song-dynasty courtyard scene.');
    service.dispose();
  });

  // ── P1-9, P1-11, P1-13: Publish Transcoding/Poster/Upscaler, Cover Konva Layout, Dedicated unbindBacklink ──
  it('P1-9, P1-11 & P1-13: validates publish transcode magic & upscaler Fail-Closed, writes real poster PNG, renders Konva cover HTML, and unbinds single backlink without deleting asset', async () => {
    const { projectId, dir: projectDir } = createTempProjectOnDisk(tempRoot, '00099', {
      allowAdult: false,
    });
    const srcRel = 'assets/images/source-art.png';
    const srcPng = encodeRawPixelsToPng(Buffer.alloc(16 * 16 * 3, 90), 16, 16, 2);
    fs.writeFileSync(path.join(projectDir, srcRel), srcPng);

    const asset = upsertVisualAsset({
      projectId,
      sha256: createHash('sha256').update(srcPng).digest('hex'),
      relativePath: srcRel,
      mimeType: 'image/png',
      byteLength: srcPng.byteLength,
      width: 16,
      height: 16,
      ratingScope: 'general',
    }).asset;

    // P1-9: Upscale enabled without runUpscaler fails closed
    await expect(
      runVisualPublishPipeline(
        {
          jobId: 'pub-upscale-fail',
          projectId,
          sourceAssetIds: [asset.assetId],
          useHardlinkStaging: true,
          detachBeforeWrite: true,
          outputDir: path.join(projectDir, 'exports'),
          outputFormat: 'png',
          metadataPolicy: 'wipe_all_for_public_release',
          writeNullCommentOnWipe: true,
          stripJpegExifAndXmp: true,
          upscale: {
            enabled: true,
            toolId: 'realesrgan_ncnn_vulkan',
            modelId: 'realesrgan-x4plus-anime',
            scale: 2,
          },
          renameSegments: [{ kind: 'literal', value: 'out' }],
        },
        { projectPath: projectDir },
      ),
    ).rejects.toThrow(/VISUAL_UPSCALER_NOT_CONFIGURED/);

    // P1-9: Fake JPEG transcoder returning PNG bytes is rejected by magic-byte verification
    await expect(
      runVisualPublishPipeline(
        {
          jobId: 'pub-fake-jpeg',
          projectId,
          sourceAssetIds: [asset.assetId],
          useHardlinkStaging: true,
          detachBeforeWrite: true,
          outputDir: path.join(projectDir, 'exports'),
          outputFormat: 'jpeg',
          metadataPolicy: 'wipe_all_for_public_release',
          writeNullCommentOnWipe: true,
          stripJpegExifAndXmp: true,
          upscale: {
            enabled: false,
            toolId: 'realesrgan_ncnn_vulkan',
            modelId: 'realesrgan-x4plus-anime',
            scale: 2,
          },
          renameSegments: [{ kind: 'literal', value: 'fake-jpg' }],
        },
        {
          projectPath: projectDir,
          transcodeImage: async () => ({ bytes: srcPng, format: 'jpeg', width: 16, height: 16 }),
        },
      ),
    ).rejects.toThrow(/VISUAL_PUBLISH_FORMAT_MISMATCH/);

    // P1-9: Real JPEG magic bytes with a complete 16-byte JFIF APP0 header succeed
    const fakeValidJpeg = Buffer.from([
      0xff,
      0xd8, // SOI
      0xff,
      0xe0,
      0x00,
      0x10, // APP0, length = 16 (2 length bytes + 14 JFIF payload bytes)
      0x4a,
      0x46,
      0x49,
      0x46,
      0x00, // "JFIF\0"
      0x01,
      0x01, // version 1.1
      0x00, // density units
      0x00,
      0x01,
      0x00,
      0x01, // Xdensity=1, Ydensity=1
      0x00,
      0x00, // thumbnail 0x0
      0xff,
      0xd9, // EOI
    ]);
    const pubOk = await runVisualPublishPipeline(
      {
        jobId: 'pub-real-jpeg',
        projectId,
        sourceAssetIds: [asset.assetId],
        useHardlinkStaging: true,
        detachBeforeWrite: true,
        outputDir: path.join(projectDir, 'exports'),
        outputFormat: 'jpeg',
        metadataPolicy: 'wipe_all_for_public_release',
        writeNullCommentOnWipe: true,
        stripJpegExifAndXmp: true,
        upscale: {
          enabled: false,
          toolId: 'realesrgan_ncnn_vulkan',
          modelId: 'realesrgan-x4plus-anime',
          scale: 2,
        },
        renameSegments: [{ kind: 'literal', value: 'real-jpg' }],
      },
      {
        projectPath: projectDir,
        transcodeImage: async () => ({
          bytes: fakeValidJpeg,
          format: 'jpeg',
          width: 16,
          height: 16,
        }),
      },
    );
    expect(pubOk.artifacts[0]?.mimeType).toBe('image/jpeg');
    expect(
      fs
        .readFileSync(pubOk.artifacts[0]!.outputPath)
        .subarray(0, 3)
        .equals(Buffer.from([0xff, 0xd8, 0xff])),
    ).toBe(true);

    // P1-11: buildCoverCompositeHtml honors Konva layout coords, fontPreset, preferredPlatform safe area, and skips overlay in nai_v5_native_text mode
    const overlayHtml = buildCoverCompositeHtml({
      width: 600,
      height: 800,
      titleText: '青云渡',
      authorText: '墨染',
      subtitleText: '卷一',
      fontPreset: 'calligraphy',
      preferredPlatform: 'qidian_tomato_3_4',
      titleRenderMode: 'konva_vector_overlay_no_text',
      layout: {
        title: {
          xRatio: 0.15,
          yRatio: 0.22,
          widthRatio: 0.7,
          fontSizeRatio: 0.1,
          align: 'left',
          color: '#ffeeaa',
        },
      },
    });
    expect(overlayHtml).toContain('Kaiti SC');
    expect(overlayHtml).toContain('left:90px');
    expect(overlayHtml).toContain('top:176px');
    expect(overlayHtml).toContain('width:420px');
    expect(overlayHtml).toContain('#ffeeaa');
    expect(overlayHtml).toContain('青云渡');

    const nativeHtml = buildCoverCompositeHtml({
      width: 600,
      height: 800,
      titleText: '不应叠字',
      authorText: '作者',
      subtitleText: '副标题',
      titleRenderMode: 'nai_v5_native_text',
    });
    expect(nativeHtml).not.toContain('不应叠字');
    expect(nativeHtml).not.toContain('<div class="title"');

    // P1-9 & P1-13 via visualDirectorIpc: poster export writes real PNG file & unbindBacklink removes ONLY target useId
    const dispose = registerVisualDirectorIpc({ profileDir: envState.appDataDir });
    const mainEvent = makeMainFrameEvent(9103);

    const exportPoster = ipcHandlers.get('visual-publish:export-poster')!;
    const posterRes = (await exportPoster(mainEvent, {
      projectId,
      projectPath: projectDir,
      bookTitle: '青云渡',
      spec: {
        posterKind: 'character_dossier_sheet',
        format: 'png',
        width: 800,
        height: 600,
        includeAvatars: true,
        publicOnlyRedaction: true,
        metadataPolicy: 'wipe_all_for_public_release',
      },
      slots: [
        {
          subjectId: 'char-1',
          label: '林晚照',
          assetId: asset.assetId,
          relativePath: srcRel,
          sha256: asset.sha256,
          avatarMode: 'authored',
        },
      ],
    })) as { outputPath?: string; byteLength?: number; mimeType?: string };
    expect(posterRes.outputPath).toBeTruthy();
    expect(posterRes.byteLength).toBeGreaterThan(32);
    expect(fs.existsSync(posterRes.outputPath!)).toBe(true);
    expect(
      fs
        .readFileSync(posterRes.outputPath!)
        .subarray(0, 4)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    ).toBe(true);

    // Bind 2 backlinks to `asset`, then unbind ONLY backlink 1 via `visual-studio:unbind-backlink`
    const use1 = bindVisualAssetUse({
      projectId,
      assetId: asset.assetId,
      target: {
        kind: 'character-portrait',
        subjectId: 'char-1',
        slot: 'portrait',
      },
    });
    const use2 = bindVisualAssetUse({
      projectId,
      assetId: asset.assetId,
      target: {
        kind: 'scene-illustration',
        subjectId: 'scene-1',
        slot: 'hero',
      },
    });
    const unbindHandler = ipcHandlers.get('visual-studio:unbind-backlink')!;
    const unbindRes = (await unbindHandler(mainEvent, {
      projectId,
      useId: use1.useId,
    })) as { ok: boolean; unbound: boolean };
    expect(unbindRes).toMatchObject({ ok: true, unbound: true });
    expect(getVisualAsset(projectId, asset.assetId)).not.toBeNull();
    expect(listBacklinksForAsset(projectId, asset.assetId).map((b) => b.useId)).toEqual([
      use2.useId,
    ]);
    dispose();
  });

  // ── P1-12 & P2-14: Off-by-one stopAnlas, Opus + >4 Vibe excess fee, 00000 sandbox block ──
  it('P1-12 & P2-14: enforces stopAnlas off-by-one, requires confirmedOpusTier + >4 Vibe surcharge, and blocks 00000 sandbox in propose_visual_generation', async () => {
    expect(evaluateOpusZeroAnlas({ width: 832, height: 1216, steps: 28 }).opusZeroAnlas).toBe(
      false,
    );
    expect(
      evaluateOpusZeroAnlas({ width: 832, height: 1216, steps: 28, confirmedOpusTier: true })
        .estimatedAnlas,
    ).toBe(0);
    expect(
      evaluateOpusZeroAnlas({
        width: 832,
        height: 1216,
        steps: 28,
        confirmedOpusTier: true,
        vibeCount: 6,
        sampleCount: 2,
      }).estimatedAnlas,
    ).toBe(8);

    const service = new VisualPipelineService();
    const prop = service.proposeOperation({
      projectId: '00001',
      operationKind: 'generate',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: 'stopAnlas 差一边界验证',
      targetSubjectKind: 'character',
      targetSubjectId: 'char-1',
      targetSlot: 'portrait',
      sampleCount: 1,
      maxImages: 1,
      estimatedAnlas: 15,
      stopAnlas: 100,
      opusFreeEligible: false,
      width: 832,
      height: 1216,
    });
    const execSpy = vi.fn();
    const halted = await service.approveAndRun({
      proposalId: prop.proposalId,
      authorActionId: 'act-off-by-one',
      stopAnlas: 100,
      readAnlasBalance: () => 110,
      executeItem: execSpy,
    });
    expect(execSpy).not.toHaveBeenCalled();
    expect(halted.opStatus).toBe('stopped_by_anlas_limit');
    expect(halted.errorCode).toBe('ANLAS_STOP_LIMIT_REACHED');
    service.dispose();

    const { dir: sandboxDir } = createTempProjectOnDisk(tempRoot, '00000', {
      allowAdult: false,
      projectId: '00000',
    });
    await expect(
      proposeVisualGenerationHandler({
        projectDir: sandboxDir,
        sessionId: 'sess-sandbox-test',
        abort: new AbortController().signal,
        params: {
          projectId: '00000',
          title: '沙盒越权提案',
          targetSubjectKind: 'scene',
          targetSubjectId: 'scene-1',
          targetSlot: 'illustration',
        },
      }),
    ).rejects.toThrow(ShowcaseSandboxReadonlyError);
  });

  // ── Review Fixes: BLOCKER #1, P1 #5, P2 #7, P2 #8, P2 #9, P2 #11 ──
  it('Review Fixes (BLOCKER #1, P1 #5, P2 #7/#8/#9/#11): blocks poster path traversal & adult/deleted bypass, backfills character_graph avatars, handles heterogeneous item Anlas & cancel-during-fail & Fail-Closed DB errors', async () => {
    const { projectId, dir: projectDir } = createTempProjectOnDisk(tempRoot, '00118', {
      allowAdult: false,
    });
    const pngBytes = encodeRawPixelsToPng(Buffer.alloc(8 * 8 * 3, 140), 8, 8, 2);
    const cleanRel = 'assets/images/hero-clean.png';
    const adultRel = 'assets/images/hero-adult.png';
    const deletedRel = 'assets/images/hero-deleted.png';
    fs.writeFileSync(path.join(projectDir, cleanRel), pngBytes);
    fs.writeFileSync(path.join(projectDir, adultRel), pngBytes);
    fs.writeFileSync(path.join(projectDir, deletedRel), pngBytes);

    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    const cleanAsset = upsertVisualAsset({
      projectId,
      sha256: sha('clean-hero'),
      relativePath: cleanRel,
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      width: 8,
      height: 8,
      ratingScope: 'general',
    }).asset;
    const adultAsset = upsertVisualAsset({
      projectId,
      sha256: sha('adult-hero'),
      relativePath: adultRel,
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      width: 8,
      height: 8,
      ratingScope: 'adult_only',
    }).asset;
    const deletedAsset = upsertVisualAsset({
      projectId,
      sha256: sha('del-hero'),
      relativePath: deletedRel,
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      width: 8,
      height: 8,
      ratingScope: 'general',
    }).asset;
    softDeleteVisualAsset(projectId, deletedAsset.assetId);

    // BLOCKER #1 + P1 #5: capture actual slots handed to poster renderer in character_graph mode
    const capturedRenderSlots: Array<{
      subjectId: string;
      relativePath: string | null;
      avatarMode: string;
    }> = [];
    const dispose = registerVisualDirectorIpc({
      profileDir: envState.appDataDir,
      renderPosterImage: async ({ slots }) => {
        capturedRenderSlots.push(
          ...slots.map((s) => ({
            subjectId: s.subjectId,
            relativePath: s.relativePath,
            avatarMode: s.avatarMode,
          })),
        );
        return { bytes: pngBytes, width: 8, height: 8, mimeType: 'image/png' };
      },
    });
    const exportPoster = ipcHandlers.get('visual-publish:export-poster')!;
    const mainEvent = makeMainFrameEvent(9118);

    await exportPoster(mainEvent, {
      projectId,
      projectPath: projectDir,
      bookTitle: '双轨防穿越图谱海报',
      context: { mode: 'authored', storyTimeRef: 'current', povRef: 'author' },
      nodes: [
        {
          id: 'n-clean',
          assetCardId: 'card-clean',
          label: '合法主角',
          assetId: cleanAsset.assetId,
          relativePath: cleanRel,
          sha256: cleanAsset.sha256,
        },
        {
          id: 'n-traversal',
          assetCardId: 'card-trav',
          label: '路径穿越',
          relativePath: '../../etc/passwd',
        },
        {
          id: 'n-adult',
          assetCardId: 'card-adult',
          label: '未授权成人图',
          assetId: adultAsset.assetId,
          relativePath: adultRel,
          sha256: adultAsset.sha256,
        },
        {
          id: 'n-deleted',
          assetCardId: 'card-del',
          label: '已软删图',
          assetId: deletedAsset.assetId,
          relativePath: deletedRel,
          sha256: deletedAsset.sha256,
        },
        // Round 2 P1: mismatched (clean general assetId + adult/deleted relativePath) MUST be blocked Fail-Closed!
        {
          id: 'n-spoof-adult',
          assetCardId: 'card-spoof-adult',
          label: '混配成人路径',
          assetId: cleanAsset.assetId,
          relativePath: adultRel,
          sha256: cleanAsset.sha256,
        },
        {
          id: 'n-spoof-del',
          assetCardId: 'card-spoof-del',
          label: '混配软删路径',
          assetId: cleanAsset.assetId,
          relativePath: deletedRel,
          sha256: cleanAsset.sha256,
        },
      ],
      spec: {
        posterKind: 'character_graph',
        format: 'png',
        width: 800,
        height: 600,
        includeAvatars: true,
        publicOnlyRedaction: true,
        metadataPolicy: 'wipe_all_for_public_release',
      },
    });

    // Round 2 NIT: includeAvatars=false MUST suppress avatar rendering even when authorized paths exist
    const noAvatarSlotsStart = capturedRenderSlots.length;
    await exportPoster(mainEvent, {
      projectId,
      projectPath: projectDir,
      bookTitle: '无头像图谱海报',
      context: { mode: 'authored', storyTimeRef: 'current', povRef: 'author' },
      nodes: [
        {
          id: 'n-clean',
          assetCardId: 'card-clean',
          label: '合法主角',
          assetId: cleanAsset.assetId,
          relativePath: cleanRel,
          sha256: cleanAsset.sha256,
        },
      ],
      spec: {
        posterKind: 'character_graph',
        format: 'png',
        width: 800,
        height: 600,
        includeAvatars: false,
        publicOnlyRedaction: true,
        metadataPolicy: 'wipe_all_for_public_release',
      },
    });
    dispose();

    const firstExportSlots = capturedRenderSlots.slice(0, noAvatarSlotsStart);
    expect(firstExportSlots.find((s) => s.subjectId === 'card-clean')?.relativePath).toBe(cleanRel);
    expect(firstExportSlots.find((s) => s.subjectId === 'card-trav')?.relativePath).toBeNull();
    expect(firstExportSlots.find((s) => s.subjectId === 'card-adult')?.relativePath).toBeNull();
    expect(firstExportSlots.find((s) => s.subjectId === 'card-del')?.relativePath).toBeNull();
    expect(
      firstExportSlots.find((s) => s.subjectId === 'card-spoof-adult')?.relativePath,
    ).toBeNull();
    expect(firstExportSlots.find((s) => s.subjectId === 'card-spoof-del')?.relativePath).toBeNull();
    expect(
      capturedRenderSlots.slice(noAvatarSlotsStart).every((s) => s.relativePath === null),
    ).toBe(true);

    // Round 2 P1: enforceAuthoritativeExportVisualBindings also blocks mismatched (cleanAssetId, adultRel/deletedRel)
    const spoofedExport = enforceAuthoritativeExportVisualBindings({
      projectId,
      allowAdult: false,
      exportInput: {
        projectPath: projectDir,
        visualOptions: {
          includeCover: true,
          includeChapterIllustrations: true,
          publicOnlyRedaction: false,
        },
        bindings: {
          cover: { assetId: cleanAsset.assetId, relativePath: adultRel, adultOnly: false },
          chapterIllustrations: [
            {
              chapterId: 'ch-spoof',
              asset: { assetId: cleanAsset.assetId, relativePath: deletedRel, adultOnly: false },
            },
          ],
        },
      },
    });
    expect(spoofedExport.bindings?.cover).toBeNull();
    expect(spoofedExport.bindings?.chapterIllustrations).toEqual([]);

    // P2 #7: Heterogeneous item override (high-res + high-steps) exceeds batch average
    const svc = new VisualPipelineService();
    const heteroProp = svc.proposeOperation({
      projectId,
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '异构批量成本核验',
      targetSubjectKind: 'scene',
      targetSubjectId: 'scene-hetero',
      targetSlot: 'illustration',
      sampleCount: 2,
      maxImages: 2,
      estimatedAnlas: 20,
      stopAnlas: 0,
      opusFreeEligible: false,
      width: 832,
      height: 1216,
      itemPrompts: [
        { compiledPrompt: 'small', width: 832, height: 1216, steps: 28 },
        { compiledPrompt: 'huge', width: 1536, height: 1536, steps: 40 },
      ],
    });
    const cost0 = estimateNextItemAnlasCost(heteroProp, 0, { confirmedOpusTier: true });
    const cost1 = estimateNextItemAnlasCost(heteroProp, 1, { confirmedOpusTier: true });
    expect(cost1).toBeGreaterThan(cost0);

    // P2 #9: Concurrent cancel while an item fails MUST preserve `cancelled` (never clobber back to running/failed)
    const cancelProp = svc.proposeOperation({
      projectId,
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '并发取消与失败态保护',
      targetSubjectKind: 'scene',
      targetSubjectId: 'scene-cancel',
      targetSlot: 'illustration',
      sampleCount: 2,
      maxImages: 2,
      estimatedAnlas: 20,
      stopAnlas: 0,
      opusFreeEligible: false,
      width: 832,
      height: 1216,
    });
    let resolveFailItem!: (v: {
      status: 'failed';
      errorCode: string;
      errorMessage: string;
    }) => void;
    const cancelRun = svc.approveAndRun({
      proposalId: cancelProp.proposalId,
      authorActionId: 'act-cancel-fail',
      executeItem: async () =>
        await new Promise((resolve) => {
          resolveFailItem = resolve;
        }),
    });
    await new Promise((r) => setTimeout(r, 15));
    const runningCancelJob = svc
      .listJobs(projectId)
      .find((j) => j.proposalId === cancelProp.proposalId)!;
    svc.controlJob({ jobId: runningCancelJob.jobId, action: 'cancel' });
    resolveFailItem({ status: 'failed', errorCode: 'UPSTREAM_500', errorMessage: 'boom' });
    const cancelledFinal = await cancelRun;
    expect(cancelledFinal.opStatus).toBe('cancelled');
    svc.dispose();

    // P2 #11: loadProjectVisualPathAuthorityMap throws Fail-Closed on real SQLite error (not silent empty map)
    const db = getDb();
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(() => {
      throw new Error('SQLITE_CORRUPT: database disk image is malformed');
    });
    try {
      expect(() => loadProjectVisualPathAuthorityMap(projectId)).toThrow(
        /VISUAL_AUTHORITY_DB_ERROR/,
      );
    } finally {
      prepareSpy.mockRestore();
    }
  });
});
