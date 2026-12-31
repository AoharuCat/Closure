import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_COVER_PLATFORM_SAFE_AREAS,
  COVER_ASPECT_RATIO_DIMENSIONS,
  coverLayoutSpecSchema,
  coverRenderCompositeInputSchema,
  imageOpRunInputSchema,
  type ModelConfig,
  type ResolvedModel,
  type VisualAssetRecord,
} from '@closure/shared-contracts';
import { mapAspectDimensionsForProvider } from '@closure/model-protocols';

const testEnv = vi.hoisted(() => ({ userDataDir: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => testEnv.userDataDir || os.tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
}));

import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { upsertVisualAsset } from '@closure/storage-engine/db/visualRegistryRepository';
import {
  clearImageConnectionUnknown,
  isImageConnectionUnknown,
} from '@closure/media-research/imageStudio/imageOperationConnection';
import { buildCoverCompositeHtml } from '../main/imageStudio/visualCoverAndPosterRenderer';
import { proposeCoverCompositionSchemes } from '@closure/media-research/imageStudio/visualDirectorEngine';
import {
  buildProjectEvolutionGraph,
  diffEvolutionNodes,
  mutateEvolutionBranch,
  runDirectorToolDirect,
  runImageOpDirect,
} from '@closure/media-research/imageStudio/visualEvolutionAndToolsService';
import {
  buildNovelAiDispatchRequest,
  estimateNextItemAnlasCost,
  extractProposalDispatchExtras,
} from '@closure/media-research/imageStudio/visualPipelineExecutionHelpers';
import {
  estimateVisualProposalCost,
  VisualPipelineService,
} from '@closure/media-research/imageStudio/visualPipelineService';
import {
  deleteFullPromptPreset,
  deletePromptBlock,
  listPromptBlocksAndPresets,
  saveFullPromptPreset,
  savePromptBlock,
} from '@closure/media-research/imageStudio/visualPromptPresetsStore';
import {
  allowWritableProjectRoot,
  revokeWritableProjectRoot,
} from '@closure/shell-core/core/pathGuard';

const tempDirs: string[] = [];
const allowedRoots: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-w1b-'));
  tempDirs.push(dir);
  return dir;
}

function makeSolidPng(width: number, height: number): Buffer {
  const magic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crc32 = (buf: Buffer): number => {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      crc ^= buf[i]!;
      for (let b = 0; b < 8; b++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, body: Buffer): Buffer => {
    const t = Buffer.from(type, 'ascii');
    const out = Buffer.alloc(body.length + 12);
    out.writeUInt32BE(body.length, 0);
    t.copy(out, 4);
    body.copy(out, 8);
    out.writeUInt32BE(crc32(Buffer.concat([t, body])), body.length + 8);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const row = width * 4;
  const raw = Buffer.alloc((row + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (row + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const off = y * (row + 1) + 1 + x * 4;
      raw[off] = 60;
      raw[off + 1] = 120;
      raw[off + 2] = 200;
      raw[off + 3] = 255;
    }
  }
  return Buffer.concat([
    magic,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function makeZipWithPng(png: Buffer): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file('image_0.png', png);
  return zip.generateAsync({ type: 'uint8array' });
}

afterEach(() => {
  try {
    closeDb();
  } catch {
    /* ignore */
  }
  testEnv.userDataDir = '';
  while (allowedRoots.length > 0) {
    revokeWritableProjectRoot(allowedRoots.pop()!);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('Wave 1B Backend: Cover 9:16 + titlePosition, V5 Precise Ref, Pause Queue & Prompt Presets', () => {
  it('supports 9:16 vertical cover preset, OpenAI 1024x1536 mapping, and bottom titlePosition layout & scrim flip', () => {
    expect(
      BUILTIN_COVER_PLATFORM_SAFE_AREAS.some(
        (p) => p.platform === 'vertical_webnovel_9_16' && p.aspectRatio === '9:16',
      ),
    ).toBe(true);
    expect(COVER_ASPECT_RATIO_DIMENSIONS['9:16'].width).toBe(768);
    expect(COVER_ASPECT_RATIO_DIMENSIONS['9:16'].height).toBe(1344);
    expect(mapAspectDimensionsForProvider(768, 1344)).toMatchObject({
      openaiSize: '1024x1536',
      geminiAspectRatio: '9:16',
    });

    const parsedInput = coverRenderCompositeInputSchema.parse({
      aspectRatio: '9:16',
      titlePosition: 'bottom',
      width: 832,
      height: 1472,
    });
    expect(parsedInput.titlePosition).toBe('bottom');
    expect(parsedInput.aspectRatio).toBe('9:16');

    const schemes = proposeCoverCompositionSchemes({
      milestone: 'milestone_a_concept',
      aspectRatio: '9:16',
      titlePosition: 'bottom',
    });
    expect(schemes[0]?.coverSpec.width).toBe(768);
    expect(schemes[0]?.coverSpec.height).toBe(1344);
    expect(schemes[0]?.coverSpec.opusZeroAnlas).toBe(true);
    expect(schemes[0]?.coverSpec.titlePosition).toBe('bottom');
    expect(schemes[0]?.promptCompositionTags).toContain('empty lower space');
    expect(coverLayoutSpecSchema.parse(schemes[0]?.coverSpec).titlePosition).toBe('bottom');

    const htmlTop = buildCoverCompositeHtml({
      width: 768,
      height: 1344,
      titleText: '长夜剑鸣',
      subtitleText: '雨夜断案',
      authorText: '青岚',
      titlePosition: 'top',
    });
    const htmlBottom = buildCoverCompositeHtml({
      width: 768,
      height: 1344,
      titleText: '长夜剑鸣',
      subtitleText: '雨夜断案',
      authorText: '青岚',
      titlePosition: 'bottom',
    });
    const extractTopPx = (html: string, cls: string) => {
      const m = html.match(new RegExp(`\\.${cls}\\{[^}]*top:(\\d+)px`));
      return m ? Number(m[1]) : -1;
    };
    expect(extractTopPx(htmlBottom, 'title')).toBeGreaterThan(extractTopPx(htmlTop, 'title'));
    expect(extractTopPx(htmlBottom, 'author')).toBeLessThan(extractTopPx(htmlTop, 'author'));
    expect(htmlBottom).toContain('height:44%');
    expect(htmlTop).toContain('height:38%');
  });

  it('passes V5 Precise Reference through buildNovelAiDispatchRequest and forces V5 Effort High', async () => {
    // Minimal 1x1 valid PNG buffer
    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
    const { extras } = extractProposalDispatchExtras({
      preciseReferences: [
        {
          id: 'p1',
          kind: 'character',
          keepOriginalOutfit: true,
          strength: 3.5,
          imageBase64: tinyPngBase64,
        },
        { id: 'p2', kind: 'outfit', strength: 2.0, imageBase64: tinyPngBase64 },
      ],
    });
    expect(extras?.preciseReferences).toHaveLength(2);

    const built = await buildNovelAiDispatchRequest({
      modelId: 'nai-diffusion-5-full-medium',
      promptText: '1girl, sword',
      negativePrompt: 'lowres',
      width: 768,
      height: 1344,
      steps: 28,
      cfgScale: 5.5,
      sampler: 'k_euler_ancestral',
      seed: 42,
      isLegacyV4: false,
      extras,
      edit: null,
    });
    expect(built.wireRequest.model).toBe('nai-diffusion-5-full');
    expect(built.wireRequest.parameters.director_reference_strength_values).toEqual([3.5, 2]);
    expect(built.wireRequest.parameters.director_reference_secondary_strength_values).toEqual([
      0, 0,
    ]);
    expect(
      (
        built.wireRequest.parameters.director_reference_descriptions as Array<{
          caption: { base_caption: string };
        }>
      ).map((d) => d.caption.base_caption),
    ).toEqual(['character_mainoutfit', 'costume']);
  });

  it('supports enqueuePaused -> reorderQueue -> resumeQueue without premature dispatch', async () => {
    const tmp = makeTmpDir();
    const executedOrder: string[] = [];
    const executeItem = vi.fn(async ({ proposal }) => {
      executedOrder.push(proposal.proposalId);
      return {
        status: 'completed' as const,
        assetId: `asset-${proposal.proposalId}`,
        spentAnlas: 0,
      };
    });
    const svc = new VisualPipelineService({
      stateFilePath: path.join(tmp, 'pipeline.json'),
      defaultExecuteItem: executeItem,
      defaultReadAnlasBalance: () => 500,
    });
    const makeProp = (id: string) =>
      svc.proposeOperation({
        proposalId: id,
        projectId: 'proj-q',
        operationKind: 'generate',
        engine: 'novelai_v5_full',
        sourceOrigin: 'author_ui',
        title: `Task ${id}`,
        targetSubjectKind: 'project',
        targetSubjectId: 'proj-q',
        targetSlot: 'slot-1',
        sampleCount: 1,
        maxImages: 4,
        estimatedAnlas: 0,
        stopAnlas: 0,
        opusFreeEligible: true,
        width: 768,
        height: 1344,
        compiledPrompt: '1girl, night sky',
      });

    makeProp('p-a');
    makeProp('p-b');
    const jobA = svc.enqueuePaused({ proposalId: 'p-a', authorActionId: 'act-1' });
    const jobB = svc.enqueuePaused({ proposalId: 'p-b', authorActionId: 'act-2' });
    expect(jobA.opStatus).toBe('paused');
    expect(jobB.opStatus).toBe('paused');
    expect(executeItem).not.toHaveBeenCalled();

    svc.reorderQueue('proj-q', [jobB.jobId, jobA.jobId]);
    expect(svc.getQueueBatchStatus('proj-q').orderedJobIds).toEqual([jobB.jobId, jobA.jobId]);

    const resumed = await svc.resumeQueue('proj-q');
    expect(resumed.resumedJobs).toHaveLength(2);
    expect(executedOrder).toEqual(['p-b', 'p-a']);
    svc.dispose();
  });

  it('persists positive/negative prompt blocks and full prompt presets with dual-rail adult isolation', () => {
    const profileDir = makeTmpDir();
    const pos = savePromptBlock({
      profileDir,
      allowAdult: true,
      block: {
        name: '夜景光影',
        polarity: 'positive',
        category: 'lighting',
        content: 'moonlight, rim lighting',
        tags: ['moonlight', 'rim lighting'],
        scope: 'global',
        ratingScope: 'general',
      },
    });
    const negAdult = savePromptBlock({
      profileDir,
      allowAdult: true,
      block: {
        name: '成人轨负面块',
        polarity: 'negative',
        category: 'guard',
        content: 'bad anatomy, censored',
        tags: ['bad anatomy'],
        scope: 'global',
        ratingScope: 'adult_only',
      },
    });
    const preset = saveFullPromptPreset({
      profileDir,
      allowAdult: true,
      preset: {
        name: '9:16 仙侠书封模板',
        positivePrompt: '1girl, sword, cloud sea, empty lower space',
        negativePrompt: 'lowres, bad hands',
        characters: [
          { id: 'c1', name: '主角', prompt: 'white hanfu', negativePrompt: '', position: 'C3' },
        ],
        width: 768,
        height: 1344,
        model: 'nai-diffusion-5-full',
        steps: 28,
        cfgScale: 5.5,
        scope: 'global',
        ratingScope: 'general',
      },
    });

    const generalOnly = listPromptBlocksAndPresets({ profileDir, allowAdult: false });
    expect(generalOnly.blocks.map((b) => b.blockId)).toEqual([pos.blockId]);
    expect(generalOnly.presets.map((p) => p.presetId)).toEqual([preset.presetId]);

    const withAdult = listPromptBlocksAndPresets({ profileDir, allowAdult: true });
    expect(withAdult.blocks.map((b) => b.blockId).sort()).toEqual(
      [pos.blockId, negAdult.blockId].sort(),
    );

    expect(() =>
      savePromptBlock({
        profileDir,
        allowAdult: false,
        block: {
          name: 'blocked',
          polarity: 'negative',
          category: 'x',
          content: 'nsfw',
          tags: ['nsfw'],
          scope: 'global',
          ratingScope: 'adult_only',
        },
      }),
    ).toThrow(/VISUAL_PROMPT_PRESET_ADULT_RAIL_FORBIDDEN/);

    expect(
      deletePromptBlock({
        profileDir,
        allowAdult: false,
        blockId: negAdult.blockId,
        scope: 'global',
      }).deleted,
    ).toBe(false);
    expect(
      deletePromptBlock({
        profileDir,
        allowAdult: true,
        blockId: negAdult.blockId,
        scope: 'global',
      }).deleted,
    ).toBe(true);
    expect(
      deleteFullPromptPreset({
        profileDir,
        allowAdult: true,
        presetId: preset.presetId,
        scope: 'global',
      }).deleted,
    ).toBe(true);
  });

  it('P0-1: blocks adult_only preciseReferences assetId under allowAdult:false and enforces strict path containment', async () => {
    const projectDir = makeTmpDir();
    const imgPath = path.join(projectDir, 'assets', 'images', 'adult.png');
    fs.mkdirSync(path.dirname(imgPath), { recursive: true });
    fs.writeFileSync(imgPath, makeSolidPng(8, 8));

    const adultAsset: VisualAssetRecord = {
      assetId: 'asset-adult-1',
      projectId: 'proj-p01',
      sha256: 'abc',
      relativePath: 'assets/images/adult.png',
      mimeType: 'image/png',
      byteLength: 64,
      width: 8,
      height: 8,
      originKind: 'generated',
      parentAssetId: null,
      derivationKind: 'root',
      recipeId: null,
      stylePackId: null,
      rail: 'adult_only',
      seed: null,
      sourceHash: null,
      blurOverride: 'auto',
      metadataSource: 'png_text',
      deletedAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const baseReq = {
      modelId: 'nai-diffusion-5-full',
      promptText: '1girl',
      negativePrompt: 'lowres',
      width: 832,
      height: 1216,
      steps: 28,
      cfgScale: 5.5,
      sampler: 'k_euler_ancestral',
      seed: 7,
      isLegacyV4: false,
      extras: {
        preciseReferences: [
          {
            id: 'p1',
            kind: 'character' as const,
            strength: 1,
            fidelity: 1,
            assetId: 'asset-adult-1',
          },
        ],
      },
      edit: null,
      projectId: 'proj-p01',
      projectPath: projectDir,
      resolveAsset: () => adultAsset,
    };

    await expect(buildNovelAiDispatchRequest({ ...baseReq, allowAdult: false })).rejects.toThrow(
      /VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN/,
    );
    const allowed = await buildNovelAiDispatchRequest({ ...baseReq, allowAdult: true });
    expect(allowed.wireRequest.parameters.director_reference_images).toHaveLength(1);
  });

  it('P0-2: filters adult_only jobs out of queue status/pause/reorder/resume when filterJob excludes them', async () => {
    const tmp = makeTmpDir();
    const executed: string[] = [];
    const svc = new VisualPipelineService({
      stateFilePath: path.join(tmp, 'pipeline-p02.json'),
      defaultExecuteItem: async ({ proposal }) => {
        executed.push(proposal.proposalId);
        return { status: 'completed', assetId: `a-${proposal.proposalId}`, spentAnlas: 0 };
      },
      defaultReadAnlasBalance: () => 500,
    });
    const mk = (id: string, ratingScope?: 'general' | 'adult_only') =>
      svc.proposeOperation({
        proposalId: id,
        projectId: 'proj-rail',
        operationKind: 'generate',
        engine: 'novelai_v5_full',
        sourceOrigin: 'author_ui',
        title: `Task ${id}`,
        targetSubjectKind: 'project',
        targetSubjectId: 'proj-rail',
        targetSlot: 'slot',
        sampleCount: 1,
        maxImages: 4,
        estimatedAnlas: 0,
        stopAnlas: 0,
        opusFreeEligible: true,
        width: 832,
        height: 1216,
        compiledPrompt: '1girl',
        ...(ratingScope ? { ratingScope } : {}),
      });
    mk('p-gen', 'general');
    mk('p-adult', 'adult_only');
    const jGen = svc.enqueuePaused({ proposalId: 'p-gen', authorActionId: 'act-g' });
    const jAdult = svc.enqueuePaused({ proposalId: 'p-adult', authorActionId: 'act-a' });
    const generalOnlyFilter = (job: { jobId: string }) => job.jobId !== jAdult.jobId;

    expect(svc.getQueueBatchStatus('proj-rail', generalOnlyFilter).orderedJobIds).toEqual([
      jGen.jobId,
    ]);
    expect(
      svc.reorderQueue('proj-rail', [jAdult.jobId, jGen.jobId], generalOnlyFilter).orderedJobIds,
    ).toEqual([jGen.jobId]);
    const resumedGen = await svc.resumeQueue('proj-rail', { filterJob: generalOnlyFilter });
    expect(resumedGen.resumedJobs.map((j) => j.jobId)).toEqual([jGen.jobId]);
    expect(executed).toEqual(['p-gen']);
    // Adult job remains untouched & paused for adult track
    expect(svc.getJob(jAdult.jobId)?.opStatus).toBe('paused');
    svc.dispose();
  });

  it('P1-5: charges +5 Anlas once per Precise Reference instead of double-counting +10', () => {
    const cost1 = estimateVisualProposalCost({
      engine: 'novelai_v5_full',
      width: 832,
      height: 1216,
      steps: 28,
      sampleCount: 1,
      preciseRefCount: 1,
      confirmedOpusTier: true,
    });
    expect(cost1).toEqual({ estimatedAnlas: 5, opusFreeEligible: false });

    const cost2 = estimateVisualProposalCost({
      engine: 'novelai_v5_full',
      width: 832,
      height: 1216,
      steps: 28,
      sampleCount: 2,
      hasCref: true,
      preciseRefCount: 1,
      confirmedOpusTier: true,
    });
    expect(cost2).toEqual({ estimatedAnlas: 10, opusFreeEligible: false });

    const nextCost = estimateNextItemAnlasCost(
      {
        proposalId: 'p-cost',
        projectId: 'proj-c',
        operationKind: 'generate',
        engine: 'novelai_v5_full',
        sourceOrigin: 'author_ui',
        title: 't',
        targetSubjectKind: 'project',
        targetSubjectId: 'proj-c',
        targetSlot: 's',
        sampleCount: 1,
        maxImages: 4,
        estimatedAnlas: 0,
        stopAnlas: 0,
        opusFreeEligible: false,
        width: 832,
        height: 1216,
        steps: 28,
        compiledPrompt: '1girl',
        authorActionId: null,
        opStatus: 'awaiting_author_approval',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      0,
      {
        confirmedOpusTier: true,
        preciseReferences: [
          { id: 'r1', kind: 'character', strength: 1, fidelity: 1, imageBase64: 'AAAA' },
        ],
      },
    );
    expect(nextCost).toBe(5);
  });

  it('P0-3 & P1-4: validates outpaint edges, dispatches real infill+-inpainting (never img2img), and enforces connection unknown lock + writable path guard', async () => {
    // Schema rejects all-zero edges & non-64 edges for outpaint
    expect(() =>
      imageOpRunInputSchema.parse({
        projectId: 'proj-op',
        sourceAssetId: 'a1',
        operation: 'outpaint',
        authorActionId: 'act-1',
        edges: { top: 0, right: 0, bottom: 0, left: 0 },
      }),
    ).toThrow();
    expect(() =>
      imageOpRunInputSchema.parse({
        projectId: 'proj-op',
        sourceAssetId: 'a1',
        operation: 'outpaint',
        authorActionId: 'act-1',
        edges: { top: 30, right: 0, bottom: 0, left: 0 },
      }),
    ).toThrow();

    const userData = makeTmpDir();
    const projectDir = makeTmpDir();
    testEnv.userDataDir = userData;
    const proj = ensureProject({
      localFingerprint: projectDir,
      path: projectDir,
      name: 'Test Outpaint',
      type: 'novel',
    });

    const png64 = makeSolidPng(64, 64);
    const relPath = 'assets/images/src64.png';
    const absSrc = path.join(projectDir, relPath);
    fs.mkdirSync(path.dirname(absSrc), { recursive: true });
    fs.writeFileSync(absSrc, png64);
    const upserted = upsertVisualAsset({
      projectId: proj.projectId,
      sha256: createHash('sha256').update(png64).digest('hex'),
      relativePath: relPath,
      mimeType: 'image/png',
      byteLength: png64.byteLength,
      width: 64,
      height: 64,
      originKind: 'generated',
      parentAssetId: null,
      derivationKind: 'root',
      ratingScope: 'general',
    });

    const mockConfig: ModelConfig = {
      keys: [
        {
          id: 'nai-key-w1b',
          name: 'NovelAI',
          protocol: 'openai-compatible',
          baseUrl: 'https://image.novelai.net',
          apiKey: 'secret',
          models: [
            {
              id: 'nai-diffusion-5-full',
              alias: 'V5 Full',
              capability: 'image',
              imageApi: 'novelai',
              enabled: true,
            },
          ],
        },
      ],
    };
    const mockResolve = (): ResolvedModel => ({
      keyId: 'nai-key-w1b',
      modelId: 'nai-diffusion-5-full',
      protocol: 'openai-compatible',
      baseUrl: 'https://image.novelai.net',
      apiKey: 'secret',
      capability: 'image',
    });

    // P1-4: refuses unregistered non-writable projectDir before calling remote
    const requestGenerate = vi.fn(async () => makeZipWithPng(makeSolidPng(128, 64)));
    await expect(
      runImageOpDirect(
        {
          projectId: proj.projectId,
          sourceAssetId: upserted.asset.assetId,
          operation: 'outpaint',
          authorActionId: 'act-op-1',
          edges: { top: 0, right: 64, bottom: 0, left: 0 },
        },
        {
          projectDir,
          allowAdult: false,
          deps: {
            readModelConfig: () => mockConfig,
            resolveModelRef: mockResolve,
            requestGenerate,
            resourcesPath: userData,
          },
        },
      ),
    ).rejects.toThrow(/Path outside writable scope/);
    expect(requestGenerate).not.toHaveBeenCalled();

    allowWritableProjectRoot(projectDir);
    allowedRoots.push(projectDir);

    // P0-3 Fail-Closed: without resourcesPath (pixel engine unavailable), refuses outpaint instead of falling back to img2img
    await expect(
      runImageOpDirect(
        {
          projectId: proj.projectId,
          sourceAssetId: upserted.asset.assetId,
          operation: 'outpaint',
          authorActionId: 'act-op-fail',
          edges: { top: 0, right: 64, bottom: 0, left: 0 },
        },
        {
          projectDir,
          allowAdult: false,
          deps: {
            readModelConfig: () => mockConfig,
            resolveModelRef: mockResolve,
            requestGenerate,
            resourcesPath: '',
          },
        },
      ),
    ).rejects.toThrow(/VISUAL_PIPELINE_UNSUPPORTED_OPERATION/);
    expect(requestGenerate).not.toHaveBeenCalled();

    // P0-3 Happy path: builds expanded canvas + mask and sends action:'infill' to -inpainting model
    const res = await runImageOpDirect(
      {
        projectId: proj.projectId,
        sourceAssetId: upserted.asset.assetId,
        operation: 'outpaint',
        authorActionId: 'act-op-ok',
        edges: { top: 0, right: 64, bottom: 0, left: 0 },
      },
      {
        projectDir,
        allowAdult: false,
        deps: {
          readModelConfig: () => mockConfig,
          resolveModelRef: mockResolve,
          requestGenerate,
          resourcesPath: userData,
        },
      },
    );
    expect(res.assets).toHaveLength(1);
    expect(requestGenerate).toHaveBeenCalledTimes(1);
    const [, wireReq] = requestGenerate.mock.calls[0] as unknown as [
      ResolvedModel,
      { action: string; model: string; parameters: Record<string, unknown> },
    ];
    expect(wireReq.action).toBe('infill');
    expect(wireReq.model).toBe('nai-diffusion-5-full-inpainting');
    expect(typeof wireReq.parameters.image).toBe('string');
    expect(typeof wireReq.parameters.mask).toBe('string');
    expect(wireReq.parameters.width).toBe(128);
    expect(wireReq.parameters.height).toBe(64);

    // P1-4: remote failure latches connection unknown lock and blocks subsequent dispatches until reconciled
    const failingAugment = vi.fn(async () => {
      throw new Error('simulated network drop');
    });
    await expect(
      runDirectorToolDirect(
        {
          projectId: proj.projectId,
          sourceAssetId: upserted.asset.assetId,
          tool: 'lineart',
          authorActionId: 'act-dir-1',
        },
        {
          projectDir,
          allowAdult: false,
          deps: {
            readModelConfig: () => mockConfig,
            resolveModelRef: mockResolve,
            requestAugment: failingAugment,
          },
        },
      ),
    ).rejects.toThrow(/simulated network drop/);
    expect(isImageConnectionUnknown('nai-key-w1b')).toBe(true);

    await expect(
      runDirectorToolDirect(
        {
          projectId: proj.projectId,
          sourceAssetId: upserted.asset.assetId,
          tool: 'lineart',
          authorActionId: 'act-dir-2',
        },
        {
          projectDir,
          allowAdult: false,
          deps: {
            readModelConfig: () => mockConfig,
            resolveModelRef: mockResolve,
            requestAugment: failingAugment,
          },
        },
      ),
    ).rejects.toThrow(/VISUAL_PIPELINE_UNKNOWN_REQUIRES_RECONCILE/);
    expect(failingAugment).toHaveBeenCalledTimes(1);
    clearImageConnectionUnknown('nai-key-w1b', { reconciled: true, reason: 'test-cleanup' });
  });

  it('P1-6: isolates workbench.json NSFW versions and adult_only assets across evolution graph, mutate, and diff', () => {
    const userData = makeTmpDir();
    const projectDir = makeTmpDir();
    testEnv.userDataDir = userData;
    allowWritableProjectRoot(projectDir);
    allowedRoots.push(projectDir);
    const proj = ensureProject({
      localFingerprint: projectDir,
      path: projectDir,
      name: 'Test Evolution Rail',
      type: 'novel',
    });

    const png = makeSolidPng(16, 16);
    const adultAsset = upsertVisualAsset({
      projectId: proj.projectId,
      sha256: createHash('sha256')
        .update(Buffer.concat([png, Buffer.from('a')]))
        .digest('hex'),
      relativePath: 'assets/images/adult-node.png',
      mimeType: 'image/png',
      byteLength: png.byteLength,
      width: 16,
      height: 16,
      originKind: 'generated',
      parentAssetId: null,
      derivationKind: 'root',
      ratingScope: 'adult_only',
      metadataJson: JSON.stringify({ prompt: 'secret adult', branchId: 'branch-adult' }),
    }).asset;

    const wbPath = path.join(projectDir, 'assets', 'studio', 'workbench.json');
    fs.mkdirSync(path.dirname(wbPath), { recursive: true });
    fs.writeFileSync(
      wbPath,
      JSON.stringify({
        versions: [
          {
            id: 'ver-gen',
            number: 1,
            parentId: null,
            branchId: 'branch-mix',
            branchName: '原始名',
            createdAt: '2026-11-28T00:00:00.000Z',
            images: [],
            project: {
              metadata: {
                prompt_raw: '1girl, sword',
                negative_prompt: 'lowres',
                width: 832,
                height: 1216,
              },
              nsfw: { value: false, source: 'manual' },
            },
          },
          {
            id: 'ver-nsfw',
            number: 2,
            parentId: 'ver-gen',
            branchId: 'branch-mix',
            branchName: '原始名',
            createdAt: '2026-11-28T00:01:00.000Z',
            images: [],
            project: {
              metadata: {
                prompt_raw: '1girl, explicit',
                negative_prompt: 'lowres',
                width: 832,
                height: 1216,
              },
              nsfw: { value: true, source: 'manual' },
            },
          },
          // Also plant same id as blocked SQLite adult asset to verify buildSnapshotForNode does NOT fall through!
          {
            id: adultAsset.assetId,
            number: 3,
            parentId: null,
            branchId: 'branch-adult',
            branchName: '成人分支',
            createdAt: '2026-11-28T00:02:00.000Z',
            images: [],
            project: {
              metadata: {
                prompt_raw: 'leaked fallback',
                negative_prompt: '',
                width: 832,
                height: 1216,
              },
              nsfw: { value: false, source: 'manual' },
            },
          },
        ],
      }),
      'utf8',
    );

    const graphGeneral = buildProjectEvolutionGraph({
      query: { projectId: proj.projectId, keepAncestorsOnSearch: true },
      projectDir,
      allowAdult: false,
    });
    expect(graphGeneral.nodes.map((n) => n.id)).toContain('ver-gen');
    expect(graphGeneral.nodes.map((n) => n.id)).not.toContain('ver-nsfw');
    expect(graphGeneral.nodes.map((n) => n.id)).not.toContain(adultAsset.assetId);

    const graphAdult = buildProjectEvolutionGraph({
      query: { projectId: proj.projectId, keepAncestorsOnSearch: true },
      projectDir,
      allowAdult: true,
    });
    expect(graphAdult.nodes.find((n) => n.id === 'ver-nsfw')?.rail).toBe('adult_only');

    // buildSnapshotForNode must NOT fall through to workbench.json when SQLite asset is adult_only under allowAdult:false
    expect(() =>
      diffEvolutionNodes({
        req: {
          projectId: proj.projectId,
          beforeNodeId: 'ver-gen',
          afterNodeId: adultAsset.assetId,
        },
        projectDir,
        allowAdult: false,
      }),
    ).toThrow(/VISUAL_EVOLUTION_DIFF_NODE_NOT_FOUND/);
    expect(() =>
      diffEvolutionNodes({
        req: { projectId: proj.projectId, beforeNodeId: 'ver-gen', afterNodeId: 'ver-nsfw' },
        projectDir,
        allowAdult: false,
      }),
    ).toThrow(/VISUAL_EVOLUTION_DIFF_NODE_NOT_FOUND/);

    // mutateEvolutionBranch under allowAdult:false only renames general version and reports adultOnly:false
    const renameGen = mutateEvolutionBranch({
      req: {
        action: 'rename',
        projectId: proj.projectId,
        branchId: 'branch-mix',
        name: '新全龄名',
      },
      projectDir,
      allowAdult: false,
    });
    expect(renameGen.affectedCount).toBe(1);
    expect(renameGen.adultOnly).toBe(false);
    const savedWb = JSON.parse(fs.readFileSync(wbPath, 'utf8')) as {
      versions: Array<{ id: string; branchName: string }>;
    };
    expect(savedWb.versions.find((v) => v.id === 'ver-gen')?.branchName).toBe('新全龄名');
    expect(savedWb.versions.find((v) => v.id === 'ver-nsfw')?.branchName).toBe('原始名');

    // adopt on adult_only asset under allowAdult:true returns adultOnly:true for proper event broadcast isolation
    const adoptAdult = mutateEvolutionBranch({
      req: {
        action: 'adopt',
        projectId: proj.projectId,
        assetId: adultAsset.assetId,
        badge: 'scene',
      },
      projectDir,
      allowAdult: true,
    });
    expect(adoptAdult.adultOnly).toBe(true);
  });
});
