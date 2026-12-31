import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  CanonicalVisualIR,
  ModelConfig,
  ResolvedModel,
  VisualStylePack,
} from '@closure/shared-contracts';
import { VISUAL_STUDIO_IPC_CHANNELS } from '@closure/shared-contracts/contracts/channels';

const testEnv = vi.hoisted(() => ({ userDataDir: '' }));
const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
);

vi.mock('electron', () => ({
  app: { getPath: () => testEnv.userDataDir || os.tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: vi.fn((ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(ch, fn);
    }),
    removeHandler: vi.fn((ch: string) => {
      ipcHandlers.delete(ch);
    }),
  },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { trashItem: vi.fn(async () => undefined) },
  dialog: { showOpenDialog: vi.fn() },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  ensureProject,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '@closure/storage-engine/db/projectRepository';
import {
  bindVisualAssetUse,
  getVisualDerivationTree,
  upsertVisualAsset,
} from '@closure/storage-engine/db/visualRegistryRepository';
import {
  planImageOperation,
  type ImagePlanningInput,
  type ImagePlanningNativePorts,
} from '@closure/media-research/imageStudio/imageOperationPlanning';
import { resolveLockedVisualStylePack } from '@closure/media-research/imageStudio/lockedStylePackHelper';
import {
  assessVisualOpportunities,
  proposeCoverCompositionSchemes,
} from '@closure/media-research/imageStudio/visualDirectorEngine';
import {
  buildProjectEvolutionGraph,
  diffEvolutionNodes,
  forkEvolutionNode,
} from '@closure/media-research/imageStudio/visualEvolutionAndToolsService';
import {
  createControlledVisualPipelineExecutor,
  VisualPipelineService,
} from '@closure/media-research/imageStudio/visualPipelineService';
import {
  allowWritableProjectRoot,
  revokeWritableProjectRoot,
} from '@closure/shell-core/core/pathGuard';
import {
  assessVisualOpportunitiesHandler,
  proposeVisualGenerationHandler,
} from '../main/ipc/toolHandlers/imageHandlers';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';
import { saveProject } from '@closure/storage-engine/sync/localProjectRepository';

const tempDirs: string[] = [];
const allowedRoots: string[] = [];
const disposers: Array<() => void> = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-loop-fix-'));
  tempDirs.push(dir);
  return dir;
}

function makeSolidPng(width: number, height: number, textChunks?: Record<string, string>): Buffer {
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
  ihdr[9] = 6;
  const row = width * 4;
  const raw = Buffer.alloc((row + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (row + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const off = y * (row + 1) + 1 + x * 4;
      raw[off] = 45;
      raw[off + 1] = 95;
      raw[off + 2] = 160;
      raw[off + 3] = 255;
    }
  }
  const extraChunks: Buffer[] = [];
  if (textChunks) {
    for (const [key, value] of Object.entries(textChunks)) {
      extraChunks.push(
        chunk(
          'tEXt',
          Buffer.concat([Buffer.from(key, 'latin1'), Buffer.from([0]), Buffer.from(value, 'utf8')]),
        ),
      );
    }
  }
  return Buffer.concat([
    magic,
    chunk('IHDR', ihdr),
    ...extraChunks,
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function makeZipWithPng(png: Buffer): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file('image_0.png', png);
  return zip.generateAsync({ type: 'uint8array' });
}

function makeLockedStylePack(
  projectId: string,
  overrides: Partial<VisualStylePack> = {},
): VisualStylePack {
  const now = '2026-11-28T12:00:00.000Z';
  return {
    packId: 'style-pack-ink-rain',
    formatVersion: 1,
    name: '青墨雨夜风',
    description: '水墨古风电影感全书锁定画风',
    scope: 'project',
    ratingScope: 'general',
    projectId,
    targetPrimaryEngine: 'hybrid',
    genreTags: ['ancient_mystery', 'wuxia'],
    novelAiConfig: {
      defaultModel: 'nai-diffusion-5-full',
      artistString: '0.7::artist:wlop ::, 0.55::artist:ask (askzy) ::',
      artistWeights: [
        { artistId: 'wlop', weight: 0.7, role: 'primary' },
        { artistId: 'ask (askzy)', weight: 0.55, role: 'companion' },
      ],
      eraAndMediumTags: ['watercolor (medium)', 'ink wash atmosphere', 'year 2024'],
      qualityPrefix: 'amazing quality, very aesthetic',
      negativeGuardUc: 'modern buildings, neon sign, plastic skin',
      antiSplitMode: 'anti_split',
      sampler: 'k_euler_ancestral',
      steps: 28,
      cfgScale: 5.5,
      cfgRescale: 0.45,
      decrisper: false,
      vibeEncodings: [],
    },
    naturalLanguageStyleGuide: {
      medium: 'Chinese ink-wash and luminous watercolor illustration',
      lighting: 'Cold silver moonlight rim lighting with warm amber paper-lantern glow',
      palette: 'Deep indigo, jade mist, muted charcoal, warm lantern amber',
      brushworkAndTexture: 'Visible mineral-pigment paper grain and expressive ink brushwork',
      cameraLanguage: 'Cinematic 50mm dramatic framing with atmospheric depth',
      avoidances: ['3d render', 'glossy plastic skin', 'neon cyberpunk'],
    },
    motifCardIds: [],
    previewAssetIds: [],
    lockedForBook: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function writeStylePacksFile(projectDir: string, packs: VisualStylePack[]): void {
  const filePath = path.join(projectDir, 'assets', 'images', 'visual-style-packs.json');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(packs, null, 2), 'utf8');
}

function makeMainFrameEvent() {
  const frame = { isDestroyed: () => false };
  return {
    sender: {
      id: 1,
      isDestroyed: () => false,
      mainFrame: frame,
    },
    senderFrame: frame,
  };
}

function makeNaiConfig(): { config: ModelConfig; resolveRef: () => ResolvedModel } {
  const config: ModelConfig = {
    keys: [
      {
        id: 'nai-loop-key',
        name: 'NovelAI',
        protocol: 'openai-compatible',
        baseUrl: 'https://image.novelai.net',
        apiKey: 'secret-token-never-persist',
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
  const resolveRef = (): ResolvedModel => ({
    keyId: 'nai-loop-key',
    modelId: 'nai-diffusion-5-full',
    protocol: 'openai-compatible',
    baseUrl: 'https://image.novelai.net',
    apiKey: 'secret-token-never-persist',
    capability: 'image',
  });
  return { config, resolveRef };
}

afterEach(() => {
  while (disposers.length > 0) {
    try {
      disposers.pop()!();
    } catch {
      /* ignore */
    }
  }
  ipcHandlers.clear();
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

describe('Studio Pipeline Loop Fixes (Phase 1 & Phase 2)', () => {
  it('Phase 1.1 & 1.2: persists full metadataJson without secrets, records derivation edge on fork, and falls back to PNG tEXt for legacy assets', async () => {
    const userData = makeTmpDir();
    const projectDir = makeTmpDir();
    testEnv.userDataDir = userData;
    allowWritableProjectRoot(projectDir);
    allowedRoots.push(projectDir);

    const proj = ensureProject({
      localFingerprint: projectDir,
      path: projectDir,
      name: 'Metadata Loop Book',
      type: 'novel',
    });
    const { config, resolveRef } = makeNaiConfig();

    const requestNovelAiImage = vi.fn(async () => makeZipWithPng(makeSolidPng(64, 64)));
    const executor = createControlledVisualPipelineExecutor({
      readModelConfig: () => config,
      resolveModelRef: resolveRef,
      requestNovelAiImage,
      resolveProjectPath: () => projectDir,
      resolveRatingTrack: () =>
        ({ allowAdult: false, ratingScope: 'general', reason: 'test' }) as never,
    });

    const svc = new VisualPipelineService({
      stateFilePath: path.join(userData, 'pipeline.json'),
      defaultExecuteItem: executor,
      defaultReadAnlasBalance: () => 500,
    });
    disposers.push(() => svc.dispose());

    // 1. Root generation persists full metadataJson (with zero secret leakage)
    const rootProp = svc.proposeOperation({
      projectId: proj.projectId,
      operationKind: 'generate',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '主角初稿',
      targetSubjectKind: 'character',
      targetSubjectId: 'char-lin',
      targetSlot: 'portrait',
      stylePackId: 'style-pack-ink-rain',
      sampleCount: 1,
      maxImages: 2,
      estimatedAnlas: 0,
      stopAnlas: 0,
      opusFreeEligible: true,
      width: 832,
      height: 1216,
      steps: 28,
      cfgScale: 5.5,
      sampler: 'k_euler_ancestral',
      seed: 123456,
      compiledPrompt: '1girl, long black hair, ink wash atmosphere',
      negativePrompt: 'lowres, bad hands',
      sourceContext: {
        tabId: 'tab-1',
        chapterId: 'ch-01',
        apiKey: 'MUST_BE_STRIPPED',
        authorization: 'Bearer MUST_BE_STRIPPED',
      },
    });
    const rootJob = await svc.approveAndRun({
      proposalId: rootProp.proposalId,
      authorActionId: 'act-root-1',
    });
    expect(rootJob.opStatus).toBe('completed');
    expect(rootJob.createdAssetIds).toHaveLength(1);
    const rootAssetId = rootJob.createdAssetIds[0]!;

    const rawRow = getDb()
      .prepare(
        'SELECT metadata_json FROM closure_visual_assets WHERE project_id = ? AND asset_id = ?',
      )
      .get(proj.projectId, rootAssetId) as { metadata_json: string | null };
    expect(rawRow.metadata_json).toBeTruthy();
    expect(rawRow.metadata_json).not.toContain('secret-token-never-persist');
    expect(rawRow.metadata_json).not.toContain('MUST_BE_STRIPPED');
    const parsedMeta = JSON.parse(rawRow.metadata_json!) as Record<string, unknown>;
    expect(parsedMeta).toMatchObject({
      prompt: '1girl, long black hair, ink wash atmosphere',
      compiledPrompt: '1girl, long black hair, ink wash atmosphere',
      negativePrompt: 'lowres, bad hands',
      steps: 28,
      cfgScale: 5.5,
      sampler: 'k_euler_ancestral',
      model: 'nai-diffusion-5-full',
      engine: 'novelai_v5_full',
      seed: 123456,
      proposalId: rootProp.proposalId,
      stylePackId: 'style-pack-ink-rain',
      operationKind: 'generate',
    });

    // 2. forkEvolutionNode with createProposal:false returns complete inherited payload
    const forkDraft = forkEvolutionNode({
      req: {
        projectId: proj.projectId,
        parentNodeId: rootAssetId,
        branchName: '雨夜精修分支',
        derivationKind: 'variant',
        createProposal: false,
      },
      projectDir,
      allowAdult: false,
    });
    expect(forkDraft.parentAssetId).toBe(rootAssetId);
    expect(forkDraft.prompt).toBe('1girl, long black hair, ink wash atmosphere');
    expect(forkDraft.negativePrompt).toBe('lowres, bad hands');
    expect(forkDraft.seed).toBe(123456);
    expect(forkDraft.steps).toBe(28);
    expect(forkDraft.stylePackId).toBe('style-pack-ink-rain');
    expect(forkDraft.inherited).toMatchObject({
      parentAssetId: rootAssetId,
      branchId: forkDraft.branchId,
      prompt: '1girl, long black hair, ink wash atmosphere',
      negativePrompt: 'lowres, bad hands',
      seed: 123456,
      steps: 28,
      engine: 'novelai_v5_full',
      stylePackId: 'style-pack-ink-rain',
    });

    // 3. Subsequent generation carrying parentAssetId + branchId writes real SQLite derivation edge
    requestNovelAiImage.mockImplementationOnce(async () =>
      makeZipWithPng(
        makeSolidPng(64, 64, { Comment: JSON.stringify({ prompt: 'child', seed: 999 }) }),
      ),
    );
    const childProp = svc.proposeOperation({
      projectId: proj.projectId,
      operationKind: 'generate',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '雨夜精修变体',
      targetSubjectKind: 'character',
      targetSubjectId: 'char-lin',
      targetSlot: forkDraft.branchId,
      stylePackId: forkDraft.stylePackId ?? undefined,
      sampleCount: 1,
      maxImages: 2,
      estimatedAnlas: 0,
      stopAnlas: 0,
      opusFreeEligible: true,
      width: 832,
      height: 1216,
      steps: 28,
      seed: 654321,
      compiledPrompt: '1girl, long black hair, rain, lantern glow',
      negativePrompt: 'lowres, bad hands',
      parentAssetId: forkDraft.parentAssetId!,
      branchId: forkDraft.branchId,
      branchName: forkDraft.branchName,
    });
    const childJob = await svc.approveAndRun({
      proposalId: childProp.proposalId,
      authorActionId: 'act-child-1',
    });
    expect(childJob.opStatus).toBe('completed');
    const childAssetId = childJob.createdAssetIds[0]!;

    const tree = getVisualDerivationTree(proj.projectId, childAssetId);
    expect(
      tree.edges.some((e) => e.parentAssetId === rootAssetId && e.childAssetId === childAssetId),
    ).toBe(true);

    // 4. Legacy asset without metadata_json gracefully falls back to PNG tEXt chunk
    const legacyPng = makeSolidPng(64, 64, {
      Description: '1boy, silver hair, bamboo forest',
      Comment: JSON.stringify({
        prompt: '1boy, silver hair, bamboo forest',
        uc: 'lowres, blurry',
        steps: 24,
        scale: 5.0,
        sampler: 'k_euler_ancestral',
        seed: 7777,
      }),
    });
    const legacyRel = 'assets/images/legacy-png-text.png';
    const legacyAbs = path.join(projectDir, legacyRel);
    fs.mkdirSync(path.dirname(legacyAbs), { recursive: true });
    fs.writeFileSync(legacyAbs, legacyPng);
    const legacyAsset = upsertVisualAsset({
      projectId: proj.projectId,
      sha256: createHash('sha256').update(legacyPng).digest('hex'),
      relativePath: legacyRel,
      mimeType: 'image/png',
      byteLength: legacyPng.byteLength,
      width: 64,
      height: 64,
      originKind: 'generated',
      ratingScope: 'general',
      metadataJson: null,
    }).asset;

    const graph = buildProjectEvolutionGraph({
      query: { projectId: proj.projectId },
      projectDir,
      allowAdult: false,
    });
    const rootNode = graph.nodes.find((n) => n.id === rootAssetId);
    const childNode = graph.nodes.find((n) => n.id === childAssetId);
    const legacyNode = graph.nodes.find((n) => n.id === legacyAsset.assetId);
    expect(rootNode?.prompt).toBe('1girl, long black hair, ink wash atmosphere');
    expect(rootNode?.steps).toBe(28);
    expect(rootNode?.stylePackId).toBe('style-pack-ink-rain');
    expect(childNode?.parentId).toBe(rootAssetId);
    expect(childNode?.branchId).toBe(forkDraft.branchId);
    expect(legacyNode?.prompt).toBe('1boy, silver hair, bamboo forest');
    expect(legacyNode?.negativePrompt).toBe('lowres, blurry');
    expect(legacyNode?.steps).toBe(24);
    expect(legacyNode?.seed).toBe(7777);

    const diff = diffEvolutionNodes({
      req: { projectId: proj.projectId, beforeNodeId: rootAssetId, afterNodeId: childAssetId },
      projectDir,
      allowAdult: false,
    });
    expect(diff.summary.length).toBeGreaterThan(0);
  });

  it('Phase 1.3: allows pipeline outpaint via real Sharp infill (-inpainting) while staying Fail-Closed when sourceAssetId is missing', async () => {
    const userData = makeTmpDir();
    const projectDir = makeTmpDir();
    testEnv.userDataDir = userData;
    allowWritableProjectRoot(projectDir);
    allowedRoots.push(projectDir);

    const proj = ensureProject({
      localFingerprint: projectDir,
      path: projectDir,
      name: 'Outpaint Pipeline',
      type: 'novel',
    });
    const srcPng = makeSolidPng(64, 64);
    const srcRel = 'assets/images/outpaint-src.png';
    fs.mkdirSync(path.join(projectDir, 'assets', 'images'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, srcRel), srcPng);
    const srcAsset = upsertVisualAsset({
      projectId: proj.projectId,
      sha256: createHash('sha256').update(srcPng).digest('hex'),
      relativePath: srcRel,
      mimeType: 'image/png',
      byteLength: srcPng.byteLength,
      width: 64,
      height: 64,
      originKind: 'generated',
      ratingScope: 'general',
    }).asset;

    const { config, resolveRef } = makeNaiConfig();
    const requestNovelAiImage = vi.fn(async () => makeZipWithPng(makeSolidPng(128, 64)));
    const executor = createControlledVisualPipelineExecutor({
      readModelConfig: () => config,
      resolveModelRef: resolveRef,
      requestNovelAiImage,
      resolveProjectPath: () => projectDir,
      resolveRatingTrack: () =>
        ({ allowAdult: false, ratingScope: 'general', reason: 'test' }) as never,
      resourcesPath: userData,
    });
    const svc = new VisualPipelineService({
      stateFilePath: path.join(userData, 'outpaint-pipeline.json'),
      defaultExecuteItem: executor,
      defaultReadAnlasBalance: () => 500,
    });
    disposers.push(() => svc.dispose());

    const outpaintProp = svc.proposeOperation({
      projectId: proj.projectId,
      operationKind: 'outpaint',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '向右扩图',
      targetSubjectKind: 'scene',
      targetSubjectId: 'scene-1',
      targetSlot: 'outpaint',
      sourceAssetId: srcAsset.assetId,
      outpaintEdges: { top: 0, right: 64, bottom: 0, left: 0 },
      sampleCount: 1,
      maxImages: 1,
      estimatedAnlas: 0,
      stopAnlas: 0,
      opusFreeEligible: true,
      width: 128,
      height: 64,
      compiledPrompt: '1girl, bamboo courtyard, extended horizon',
      negativePrompt: 'lowres',
    });

    const job = await svc.approveAndRun({
      proposalId: outpaintProp.proposalId,
      authorActionId: 'act-outpaint-1',
    });
    expect(job.opStatus).toBe('completed');
    expect(requestNovelAiImage).toHaveBeenCalledTimes(1);
    const [, wireReq, callCtx] = requestNovelAiImage.mock.calls[0] as unknown as [
      ResolvedModel,
      { action: string; model: string; parameters: Record<string, unknown> },
      { imageAttemptPolicy: string },
    ];
    expect(wireReq.action).toBe('infill');
    expect(wireReq.model).toBe('nai-diffusion-5-full-inpainting');
    expect(typeof wireReq.parameters.image).toBe('string');
    expect(typeof wireReq.parameters.mask).toBe('string');
    expect(callCtx.imageAttemptPolicy).toBe('single-dispatch');

    const tree = getVisualDerivationTree(proj.projectId, job.createdAssetIds[0]!);
    expect(
      tree.edges.some(
        (e) => e.parentAssetId === srcAsset.assetId && e.derivationKind === 'outpaint',
      ),
    ).toBe(true);
  });

  it('Phase 2.1: injects full locked VisualStylePack across visualDirectorIpc, planImageOperation, proposeVisualGenerationHandler, and visualDirectorEngine', async () => {
    const userData = makeTmpDir();
    const projectDir = makeTmpDir();
    testEnv.userDataDir = userData;
    allowWritableProjectRoot(projectDir);
    allowedRoots.push(projectDir);

    const proj = ensureProject({
      localFingerprint: projectDir,
      path: projectDir,
      name: 'Style Lock Book',
      type: 'novel',
    });
    const lockedPack = makeLockedStylePack(proj.projectId);
    writeStylePacksFile(projectDir, [lockedPack]);

    const resolved = resolveLockedVisualStylePack(projectDir, {
      projectId: proj.projectId,
      allowAdult: false,
    });
    expect(resolved?.packId).toBe('style-pack-ink-rain');

    // (1) visualDirectorIpc: compilePrompt & operationPropose & coverProposeSchemes
    const disposeIpc = registerVisualDirectorIpc({ profileDir: userData });
    disposers.push(disposeIpc);
    const event = makeMainFrameEvent();

    const compileHandler = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.compilePrompt)!;
    const ir: CanonicalVisualIR = {
      irVersion: 1,
      subjectCountTags: ['1girl'],
      cameraAndCompositionTags: ['upper body'],
      artistMix: [],
      environmentTags: ['bamboo forest'],
      spatialAndLightingNlu: [],
      atmosphereTags: [],
      characters: [],
      textOverlays: [],
      globalNegativeTags: [],
      antiHanfuDriftUc: false,
    };
    const compiled = (await compileHandler(event, {
      projectId: proj.projectId,
      projectDir,
      ir,
    })) as {
      appliedStylePackId?: string;
      novelAi: { baseCaption: string; negativeCaption: string };
      openaiGptImage15: { prompt: string; driftShield?: string };
    };
    expect(compiled.appliedStylePackId).toBe('style-pack-ink-rain');
    expect(compiled.novelAi.baseCaption).toContain('artist:wlop');
    expect(compiled.novelAi.baseCaption).toContain('watercolor (medium)');
    expect(compiled.novelAi.baseCaption).toContain('amazing quality');
    expect(compiled.novelAi.negativeCaption).toContain('modern buildings');
    expect(compiled.openaiGptImage15.prompt).toContain('Chinese ink-wash');
    expect(compiled.openaiGptImage15.driftShield).toContain('3d render');

    const proposeIpcHandler = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationPropose)!;
    const ipcProposal = (await proposeIpcHandler(event, {
      projectId: proj.projectId,
      projectDir,
      operationKind: 'generate',
      engine: 'novelai_v5_full',
      sourceOrigin: 'visual_director',
      title: '导演提案',
      targetSubjectKind: 'character',
      targetSubjectId: 'char-1',
      targetSlot: 'portrait',
      sampleCount: 1,
      maxImages: 2,
      estimatedAnlas: 0,
      stopAnlas: 0,
      opusFreeEligible: true,
      width: 832,
      height: 1216,
      compiledPrompt: '1girl, hanfu',
    })) as { stylePackId?: string; compiledPrompt?: string; negativePrompt?: string };
    expect(ipcProposal.stylePackId).toBe('style-pack-ink-rain');
    expect(ipcProposal.compiledPrompt).toContain('artist:wlop');
    expect(ipcProposal.compiledPrompt).toContain('watercolor (medium)');
    expect(ipcProposal.compiledPrompt).toContain('amazing quality');
    expect(ipcProposal.negativePrompt).toContain('modern buildings');

    // (2) planImageOperation auto-resolves locked style pack
    const nativeMock: ImagePlanningNativePorts = {
      capture: vi.fn(() => ({ kind: 'native-operation-capture' as const })),
      root: vi.fn(async (req) => {
        const payload = JSON.parse(req.userContent as string) as {
          lockedStylePack?: {
            stylePackId: string;
            qualityPrefix: string;
            naturalLanguageStyleGuide: { medium: string };
          };
        };
        expect(payload.lockedStylePack?.stylePackId).toBe('style-pack-ink-rain');
        expect(payload.lockedStylePack?.qualityPrefix).toBe('amazing quality, very aesthetic');
        expect(payload.lockedStylePack?.naturalLanguageStyleGuide.medium).toContain(
          'Chinese ink-wash',
        );
        return {
          operation: { projectPath: projectDir, sessionId: 's1', originalRequestId: 'r1' },
          nativeEntryId: 'e1',
          modelRef: { keyId: 'k1', modelId: 'm1' },
          replayed: false,
          content: JSON.stringify({
            brief: {
              summary: 'sum',
              claims: [{ kind: 'fact', text: 'fact1', sourceIds: ['mat-1'] }],
              identity: 'id',
              outfit: 'outfit',
              style: '青墨雨夜风',
              era: 'ancient',
              sceneState: 'rain',
              keep: ['k'],
              avoid: ['a'],
              checks: ['c'],
            },
            directions: [
              {
                title: '方向A',
                description: 'desc',
                prompt: 'ink wash moonlight scene',
                negativePrompt: 'modern buildings',
                keep: ['style'],
                change: ['angle'],
                effectivePlan: {
                  subject: 'hero',
                  scene: 'courtyard',
                  purpose: 'scene',
                  composition: 'wide',
                  outfit: 'hanfu',
                  lighting: 'moonlight',
                  style: 'ink wash',
                  references: 'none',
                  operation: 'generate',
                  detailChange: 'minor',
                },
              },
            ],
          }),
        };
      }),
      oneShot: vi.fn(),
    };
    const planInput: ImagePlanningInput = {
      planningId: '20000000-0000-4000-8000-000000000002',
      projectPath: projectDir,
      source: {
        ref: {
          work: { namespace: 'project', workId: 'novel-1', registryId: proj.projectId },
          domain: 'project-document',
          sourceId: 'project.yaml',
          clock: 'project-document-version',
          revision: '1',
          contentHash: 'hash-1',
        },
        horizon: 'ch-1',
        storyTime: 'night',
        viewpoint: null,
      },
      materials: [{ id: 'mat-1', label: 'M1', revision: 'r1', kind: 'fact', text: '青衣剑客' }],
      baseWorkVersionId: 'ver-1',
      baseRecipe: { prompt: 'base' },
      target: {
        carrier: 'http',
        connectionId: 'c1',
        configurationRevision: 'r1',
        modelId: 'm1',
        executionIdentity: 'id1',
      },
      intent: '设计构图',
      purpose: 'scene',
      directionCount: 1,
      variantsPerDirection: 1,
      maxSamples: 1,
      remainingImages: 4,
      abort: new AbortController().signal,
    };
    const planned = await planImageOperation(planInput, {
      native: nativeMock,
      assertCurrent: () => undefined,
    });
    expect(planned.stylePackId).toBe('style-pack-ink-rain');

    // (3) proposeVisualGenerationHandler auto-injects full locked style pack
    const agentPropose = await proposeVisualGenerationHandler({
      params: {
        projectId: proj.projectId,
        engine: 'novelai_v5_full',
        title: 'Agent 立绘提案',
        prompt: '1girl, jade hairpin, standing under eaves',
        targetSubjectKind: 'character',
        targetSubjectId: 'char-lin',
        targetSlot: 'portrait',
        sampleCount: 1,
        maxImages: 2,
      },
      projectDir,
      sessionId: 'sess-style',
      abort: new AbortController().signal,
    });
    const agentProposal = agentPropose.metadata?.proposal as {
      stylePackId?: string;
      compiledPrompt?: string;
      negativePrompt?: string;
    };
    expect(agentProposal.stylePackId).toBe('style-pack-ink-rain');
    expect(agentProposal.compiledPrompt).toContain('artist:wlop');
    expect(agentProposal.compiledPrompt).toContain('watercolor (medium)');
    expect(agentProposal.compiledPrompt).toContain('amazing quality');
    expect(agentProposal.negativePrompt).toContain('modern buildings');

    // (4) visualDirectorEngine: cover proposals & director candidates include compiledPrompt / negativePrompt / stylePackId
    const coverSchemes = proposeCoverCompositionSchemes({
      milestone: 'milestone_a_concept',
      genre: '悬疑古风',
      lockedStylePack: lockedPack,
    });
    expect(coverSchemes[0]?.stylePackId).toBe('style-pack-ink-rain');
    expect(coverSchemes[0]?.compiledPrompt).toContain('artist:wlop');
    expect(coverSchemes[0]?.compiledPrompt).toContain('watercolor (medium)');
    expect(coverSchemes[0]?.negativePrompt).toContain('modern buildings');

    const directorPlan = assessVisualOpportunities({
      projectId: proj.projectId,
      bookStyleKitLocked: true,
      lockedStylePack: lockedPack,
      bookMeta: { title: '长夜剑鸣', genre: '悬疑古风', coreSellingPoint: '雨夜断案' },
      characters: [
        {
          cardId: 'char-lin',
          name: '林晚照',
          tier: 'S',
          appearanceChapterCount: 12,
          graphDegree: 6,
        },
      ],
    });
    expect(directorPlan.lockedStylePackId).toBe('style-pack-ink-rain');
    expect(directorPlan.candidates[0]?.stylePackId).toBe('style-pack-ink-rain');
    expect(directorPlan.candidates[0]?.compiledPrompt).toContain('artist:wlop');
    expect(directorPlan.candidates[0]?.negativePrompt).toContain('modern buildings');
  });

  it('Phase 2.2: assessVisualOpportunitiesHandler loads real project.yaml + visual assets + locked style pack and filters by scope/targetId/includeCovers/includeEventCgs/asOfStoryTime', async () => {
    const userData = makeTmpDir();
    const projectDir = makeTmpDir();
    testEnv.userDataDir = userData;
    allowWritableProjectRoot(projectDir);
    allowedRoots.push(projectDir);

    const proj = ensureProject({
      localFingerprint: projectDir,
      path: projectDir,
      name: '雾夜长歌',
      type: 'novel',
    });
    const lockedPack = makeLockedStylePack(proj.projectId);
    writeStylePacksFile(projectDir, [lockedPack]);

    const now = '2026-11-28T12:00:00.000Z';
    saveProject(projectDir, {
      meta: {
        id: proj.projectId,
        name: '雾夜长歌',
        type: 'novel',
        genre: '悬疑古风',
        logline: '雨夜剑宗灭门悬案',
        tone: '冷峻悬疑',
        version: 1,
        created_at: now,
        updated_at: now,
      },
      storyboard: { shots: [] },
      novel: {
        chapters: [
          {
            id: 'ch-01',
            title: '雨夜拔剑',
            sort_order: 1,
            summary: '暴雨夜月光竹林剑气纵横，林晚照与刺客对峙高潮揭晓真相。',
            word_count: 3200,
            status: 'final',
            sections: [],
          },
          {
            id: 'ch-12',
            title: '终局决战',
            sort_order: 12,
            summary: '雪夜废墟雷火交加，宿命反转揭晓幕后真凶。',
            word_count: 4500,
            status: 'draft',
            sections: [],
          },
        ],
      },
      assets: {
        characters: [
          { id: 'char-lin', name: '林晚照', aliases: [], relationships: [] },
          { id: 'char-shen', name: '沈砚', aliases: [], relationships: [] },
        ],
        locations: [{ id: 'loc-bamboo', name: '雨竹小院', description: '核心舞台' }],
        props: [],
      },
      relationship_graph: {
        edges: [
          { id: 'e1', from: 'char-lin', to: 'char-shen', relationType: 'alliance', label: '同伴' },
          { id: 'e2', from: 'char-lin', to: 'c2', relationType: 'rivalry', label: '宿敌' },
          { id: 'e3', from: 'char-lin', to: 'c3', relationType: 'mentor', label: '师徒' },
          { id: 'e4', from: 'char-lin', to: 'c4', relationType: 'rivalry', label: '仇敌' },
          { id: 'e5', from: 'char-lin', to: 'c5', relationType: 'family', label: '亲属' },
          { id: 'e6', from: 'char-lin', to: 'c6', relationType: 'alliance', label: '故交' },
        ],
      } as never,
      scene_graph: {
        nodes: [
          {
            id: 'sc-1',
            chapterId: 'ch-01',
            title: '雨夜竹林对峙',
            summary: '剑气暴雨',
            storyTime: 1,
            presentationOrder: { chapter: 1, pos: 0 },
            assetRefs: ['char-lin', 'loc-bamboo'],
          },
          {
            id: 'sc-2',
            chapterId: 'ch-01',
            title: '灯笼暗影',
            summary: '悬崖追踪',
            storyTime: 2,
            presentationOrder: { chapter: 1, pos: 1 },
            assetRefs: ['char-lin', 'loc-bamboo'],
          },
          {
            id: 'sc-3',
            chapterId: 'ch-12',
            title: '废墟决战',
            summary: '雷火炸裂',
            storyTime: 12,
            presentationOrder: { chapter: 12, pos: 0 },
            assetRefs: ['char-lin', 'char-shen', 'loc-bamboo'],
          },
        ],
        edges: [],
      } as never,
    });

    const abort = new AbortController().signal;

    // 1. Agent-style call with ONLY { scope, includeCovers, includeEventCgs, asOfStoryTime } — NO inline bookMeta/characters!
    const fullRes = await assessVisualOpportunitiesHandler({
      params: {
        scope: 'project',
        includeCovers: true,
        includeEventCgs: true,
        asOfStoryTime: 'ch-01',
      },
      projectDir,
      sessionId: 'sess-real',
      abort,
    });
    expect(fullRes.metadata?.ok).toBe(true);
    expect(fullRes.metadata?.lockedStylePackId).toBe('style-pack-ink-rain');
    const fullPlan = fullRes.metadata?.plan as {
      bookStyleKitLocked: boolean;
      candidates: Array<{
        assetClass: string;
        subjectId: string;
        stylePackId?: string;
        compiledPrompt?: string;
      }>;
    };
    expect(fullPlan.bookStyleKitLocked).toBe(true);
    expect(fullPlan.candidates.some((c) => c.assetClass === 'book_cover')).toBe(true);
    expect(fullPlan.candidates.some((c) => c.subjectId === 'char-lin')).toBe(true);
    expect(fullPlan.candidates.some((c) => c.subjectId === 'ch-01')).toBe(true);
    // Anti-spoiler: ch-12 is beyond asOfStoryTime='ch-01' and MUST NOT appear!
    expect(fullPlan.candidates.some((c) => c.subjectId === 'ch-12')).toBe(false);
    expect(fullPlan.candidates[0]?.stylePackId).toBe('style-pack-ink-rain');
    expect(fullPlan.candidates[0]?.compiledPrompt).toContain('artist:wlop');

    // 2. Scope filtering: character targetId + includeCovers:false + includeEventCgs:false
    const charOnlyRes = await assessVisualOpportunitiesHandler({
      params: {
        scope: 'character',
        targetId: 'char-lin',
        includeCovers: false,
        includeEventCgs: false,
      },
      projectDir,
      sessionId: 'sess-char',
      abort,
    });
    const charPlan = charOnlyRes.metadata?.plan as {
      candidates: Array<{ assetClass: string; subjectId: string }>;
    };
    expect(charPlan.candidates.length).toBeGreaterThan(0);
    expect(charPlan.candidates.every((c) => c.subjectId === 'char-lin')).toBe(true);
    expect(
      charPlan.candidates.some((c) => c.assetClass === 'book_cover' || c.assetClass === 'event_cg'),
    ).toBe(false);
  });

  it('Review Fixes [P0-1, P0-2, P1-1]: blocks adult assetUses & blocked fallback cards on all-ages, enforces strict asOfStoryTime & readContext horizon without future CG contamination, and isolates unscoped global style packs', async () => {
    const userData = makeTmpDir();
    const projectDir = makeTmpDir();
    testEnv.userDataDir = userData;
    allowWritableProjectRoot(projectDir);
    allowedRoots.push(projectDir);

    const proj = ensureProject({
      localFingerprint: projectDir,
      path: projectDir,
      name: '全龄边界审查书',
      type: 'novel',
    });

    // [P1-1] Global profile store has an unscoped locked pack (no projectId) and an NSFW-tagged locked pack ->
    // MUST NOT bleed into another project or into 00000 showcase sandbox!
    const unscopedGlobalPack = makeLockedStylePack(proj.projectId, {
      packId: 'global-unscoped-pack',
      scope: 'global',
      projectId: null,
    });
    fs.writeFileSync(
      path.join(userData, 'visual-style-packs.json'),
      JSON.stringify([unscopedGlobalPack], null, 2),
      'utf8',
    );
    expect(
      resolveLockedVisualStylePack(projectDir, {
        profileDir: userData,
        projectId: proj.projectId,
        allowAdult: false,
      }),
    ).toBeNull();
    expect(
      resolveLockedVisualStylePack(projectDir, {
        profileDir: userData,
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        allowAdult: true,
      }),
    ).toBeNull();

    // [P1-1] Project-level locked pack containing DEFAULT_NSFW_TAGS token is blocked on all-ages track
    const nsfwTokenPack = makeLockedStylePack(proj.projectId, {
      packId: 'pack-with-nsfw-token',
      novelAiConfig: {
        ...makeLockedStylePack(proj.projectId).novelAiConfig,
        qualityPrefix: 'amazing quality, nude',
      },
    });
    writeStylePacksFile(projectDir, [nsfwTokenPack]);
    expect(
      resolveLockedVisualStylePack(projectDir, { projectId: proj.projectId, allowAdult: false }),
    ).toBeNull();
    expect(
      resolveLockedVisualStylePack(projectDir, { projectId: proj.projectId, allowAdult: true })
        ?.packId,
    ).toBe('pack-with-nsfw-token');

    // [P0-1] All-ages project has 0 general assets, ONLY an adult_only asset bound to cover/location/chapter
    const adultPng = makeSolidPng(64, 64);
    const adultAsset = upsertVisualAsset({
      projectId: proj.projectId,
      sha256: createHash('sha256').update(adultPng).digest('hex'),
      relativePath: 'assets/images/adult-secret.png',
      mimeType: 'image/png',
      byteLength: adultPng.byteLength,
      width: 64,
      height: 64,
      originKind: 'generated',
      ratingScope: 'adult_only',
    }).asset;
    bindVisualAssetUse({
      projectId: proj.projectId,
      assetId: adultAsset.assetId,
      target: { kind: 'project-cover', subjectId: proj.projectId, slot: 'cover' },
    });
    bindVisualAssetUse({
      projectId: proj.projectId,
      assetId: adultAsset.assetId,
      target: { kind: 'card-visual', subjectId: 'loc-hub', slot: 'master_background' },
    });
    // Also plant a general asset bound to FUTURE chapter ch-05 so we verify it doesn't contaminate ch-01..ch-02
    const futureCgPng = makeSolidPng(64, 64, { Comment: 'future-cg' });
    const futureCgAsset = upsertVisualAsset({
      projectId: proj.projectId,
      sha256: createHash('sha256').update(futureCgPng).digest('hex'),
      relativePath: 'assets/images/future-cg.png',
      mimeType: 'image/png',
      byteLength: futureCgPng.byteLength,
      width: 64,
      height: 64,
      originKind: 'generated',
      ratingScope: 'general',
    }).asset;
    bindVisualAssetUse({
      projectId: proj.projectId,
      assetId: futureCgAsset.assetId,
      target: { kind: 'chapter-passage-illustration', subjectId: 'ch-05', slot: 'cg-5' },
    });

    const now = '2026-11-28T12:00:00.000Z';
    saveProject(projectDir, {
      meta: {
        id: proj.projectId,
        name: '全龄边界审查书',
        type: 'novel',
        genre: '古风悬疑',
        logline: '雨夜悬案',
        version: 1,
        created_at: now,
        updated_at: now,
      },
      storyboard: { shots: [] },
      novel: {
        chapters: [
          {
            id: 'ch-01',
            title: '初入临安',
            sort_order: 1,
            summary: '暴雨夜月光竹林剑气纵横，林晚照拔剑对峙刺客高潮反转。',
            word_count: 3000,
            status: 'final',
            sections: [],
          },
          {
            id: 'ch-05',
            title: '终卷剧透决战',
            sort_order: 5,
            summary: '废墟雷火炸裂真相大白。',
            word_count: 4000,
            status: 'final',
            sections: [],
          },
        ],
      },
      asset_cards: [
        {
          id: 'char-adult-secret',
          type: 'character',
          name: '成人隐藏角色',
          tags: ['r18'],
          fields: {},
          relationships: [],
        },
        {
          id: 'loc-hub',
          type: 'location',
          name: '临安总坛',
          tags: [],
          fields: {},
          relationships: [],
        },
      ] as never,
      assets: {
        characters: [
          // Same ID as blocked adult card -> MUST NOT sneak back via legacy fallback!
          { id: 'char-adult-secret', name: '成人隐藏角色', aliases: [], relationships: [] },
          { id: 'char-lin', name: '林晚照', aliases: [], relationships: [] },
        ],
        locations: [{ id: 'loc-hub', name: '临安总坛', description: '核心舞台' }],
        props: [],
      },
      scene_graph: {
        nodes: [
          {
            id: 'sc-1',
            chapterId: 'ch-01',
            title: '开篇',
            summary: '雨夜',
            storyTime: 1,
            presentationOrder: { chapter: 1, pos: 0 },
            assetRefs: ['char-lin', 'loc-hub'],
          },
          {
            id: 'sc-2',
            chapterId: 'ch-05',
            title: '未来1',
            summary: '决战',
            storyTime: 5,
            presentationOrder: { chapter: 5, pos: 0 },
            assetRefs: ['char-lin', 'loc-hub'],
          },
          {
            id: 'sc-3',
            chapterId: 'ch-05',
            title: '未来2',
            summary: '决战2',
            storyTime: 5,
            presentationOrder: { chapter: 5, pos: 1 },
            assetRefs: ['char-lin', 'loc-hub'],
          },
        ],
        edges: [],
      } as never,
    });

    const abort = new AbortController().signal;

    // [P0-2] Unparseable asOfStoryTime MUST Fail-Closed (never silently fail open to future chapters!)
    await expect(
      assessVisualOpportunitiesHandler({
        params: { scope: 'project', asOfStoryTime: '第1章中段-未定义后缀' },
        projectDir,
        sessionId: 'sess-bad-asof',
        abort,
      }),
    ).rejects.toThrow(/VISUAL_ASSESS_INVALID_AS_OF_STORY_TIME/);

    // [P0-1 + P0-2] Bounded readContext (targetOrdinal=0, includeTargetPublished=true -> only ch-01!)
    // Even without passing `asOfStoryTime`, readContext MUST clamp out ch-05 and its future scenes/CG!
    const boundedRes = await assessVisualOpportunitiesHandler({
      params: { scope: 'project', includeCovers: true, includeEventCgs: true },
      projectDir,
      sessionId: 'sess-bounded',
      abort,
      readContext: {
        version: 1,
        projectPath: projectDir,
        sessionId: 'sess-bounded',
        workId: proj.projectId,
        originalRequestId: 'req-1',
        target: { episodeId: 'ch-01', chapterId: 'ch-01', targetOrdinal: 0 },
        presentationOrder: { orderedEpisodeIds: ['ch-01', 'ch-05'], witnessSha256: 'a'.repeat(64) },
        h: {
          kind: 'chapter-bounded',
          targetOrdinal: 0,
          includeTargetPublished: true,
          includeTargetPreEdit: false,
        },
        t: { kind: 'whole-book-unbounded' },
        pov: { kind: 'reader' },
        provenance: { source: 'character-graph', conversationId: '1', actionEntryId: '1' },
        contextSha256: 'b'.repeat(64),
      } as never,
    });

    const boundedPlan = boundedRes.metadata?.plan as {
      candidates: Array<{ assetClass: string; subjectId: string; decision: string }>;
    };
    // Adult card blocked in asset_cards MUST NOT resurrect via doc.assets.characters
    expect(boundedPlan.candidates.some((c) => c.subjectId === 'char-adult-secret')).toBe(false);
    // Adult cover asset use MUST NOT hide book_cover gap on all-ages project
    expect(boundedPlan.candidates.some((c) => c.assetClass === 'book_cover')).toBe(true);
    // Future chapter ch-05 MUST be clamped out by readContext
    expect(boundedPlan.candidates.some((c) => c.subjectId === 'ch-05')).toBe(false);
    // loc-hub only has 1 visible scene in ch-01 (future sc-2/sc-3 in ch-05 were excluded before counting!), so it skips master_background
    const locCand = boundedPlan.candidates.find((c) => c.subjectId === 'loc-hub');
    expect(locCand?.decision).toBe('skip');
  });
});
