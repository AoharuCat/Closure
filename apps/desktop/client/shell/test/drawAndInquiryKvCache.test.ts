import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_STABLE_PREFIX_MIN_CHARS } from '@closure/shared-contracts';

const { handleGenerateTextMock, loadProjectSpy } = vi.hoisted(() => ({
  handleGenerateTextMock: vi.fn(),
  loadProjectSpy: vi.fn(),
}));

vi.mock('@closure/shell-core/config/taskModelSlots', () => ({
  readTaskModelSlots: vi.fn(() => ({
    'writer-draft': { keyId: 'k-test', modelId: 'claude-test-model' },
  })),
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: vi.fn(() => ({
    keys: [
      {
        id: 'k-test',
        name: 'Test Key',
        protocol: 'anthropic-messages',
        apiKey: 'sk-test',
        baseUrl: 'https://api.example.test',
        models: [{ id: 'claude-test-model', name: 'Claude Test', enabled: true }],
      },
    ],
  })),
}));

vi.mock('../main/ipc/modelGatewayIpc', async (importOriginal) => {
  const { mirrorModelMock } = await import('./piDurable/fixtures/mockModelPort');
  return mirrorModelMock(importOriginal, () => ({
    handleGenerateText: (...args: unknown[]) => handleGenerateTextMock(...args),
    handleGenerateTextStream: vi.fn(),
    isEnhancedSafetyRefusalSignal: () => false,
    resolveEnhancedSafetyFallbackModelRef: vi.fn(),
    resolveDefaultNativeModelRef: vi.fn(() => ({ keyId: 'k-test', modelId: 'claude-test-model' })),
    resolveModel: vi.fn(() => ({
      protocol: 'anthropic-messages',
      modelId: 'claude-test-model',
      keyId: 'k-test',
      apiKey: 'sk-test',
      baseUrl: 'https://api.example.test',
    })),
  }));
});
import '../main/ipc/modelGatewayIpc';

vi.mock('../main/sync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/sync')>();
  return {
    ...actual,
    loadProject: (...args: Parameters<typeof actual.loadProject>) => {
      loadProjectSpy(...args);
      return actual.loadProject(...args);
    },
  };
});

import { resetGroundedDrawContextCacheForTests } from '@closure/creative-domains/runtime/cocreationDrawContextCache';
import {
  createProductionDrawVariantGenerator,
  loadGroundedDrawContextForProject,
} from '../main/runtime/cocreationKernelRuntimeHelpers';
import {
  buildSisterColumnarTurnPrompt,
  shouldAttachInquiryCacheControl,
} from '@closure/creative-domains/runtime/deepInquiryKvHelpers';
import { getDeepInquiryModelDriver } from '@closure/creative-domains/runtime/deepInquiry/modelDriver';

describe('Draw Mode & DeepInquiry KV-Cache prefix stability + generational cache (P1-10)', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    handleGenerateTextMock.mockReset();
    loadProjectSpy.mockReset();
    resetGroundedDrawContextCacheForTests();
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('5 parallel draw variants emit byte-identical systemPrompt prefixes with cacheControl: true and dynamic directions in userPrompt', async () => {
    const capturedRequests: Array<{
      messages: Array<{ role: string; content: string }>;
      cacheControl?: boolean;
    }> = [];
    handleGenerateTextMock.mockImplementation(
      async (payload: { request: (typeof capturedRequests)[number] }) => {
        capturedRequests.push(payload.request);
        return {
          text: '生成的候选正文内容。',
          usage: { promptTokens: 200, completionTokens: 60, totalTokens: 260 },
        };
      },
    );

    const generator = createProductionDrawVariantGenerator();
    const directions = [
      {
        id: 'd1',
        label: '冷峻悬疑',
        stylePrompt: '压低情绪、多用客观物象',
        focusTags: ['suspense'],
      },
      {
        id: 'd2',
        label: '抒情留白',
        stylePrompt: '长短句错落、注重感官留白',
        focusTags: ['lyric'],
      },
      {
        id: 'd3',
        label: '快节奏冲突',
        stylePrompt: '对话锋利、动作切镜迅速',
        focusTags: ['conflict'],
      },
      { id: 'd4', label: '黑色幽默', stylePrompt: '反讽语调、轻描淡写', focusTags: ['irony'] },
      {
        id: 'd5',
        label: '心理深潜',
        stylePrompt: '紧贴主角误判与内在撕裂',
        focusTags: ['interior'],
      },
    ];
    const sharedGrounded = '【Tier S 宪法】全篇第三人称限知，严禁全知说教。\n'.repeat(12);
    const sharedBaseline = '---\ntitle: 第一章\n---\n雨声敲打着码头铁皮棚，怀表指针停在三点。';
    const blacklistA = ['指节发白', '瞳孔骤缩', '空气仿佛凝固'];
    const blacklistB = ['空气仿佛凝固', '指节发白', '瞳孔骤缩'];

    await Promise.all(
      directions.map((direction, idx) =>
        generator({
          variantId: `v-${idx + 1}`,
          index: idx,
          direction,
          peerDirections: directions.filter((d) => d.id !== direction.id),
          basePrompt: '续写码头重逢场景，突出怀表伏笔。',
          baselineText: sharedBaseline,
          groundedContext: sharedGrounded,
          antiClicheBlacklist: idx % 2 === 0 ? blacklistA : blacklistB,
          effectiveRatingTrack: 'all_ages',
          mode: 'standard',
          abort: new AbortController().signal,
        }),
      ),
    );

    expect(capturedRequests).toHaveLength(5);
    const baselinePrefix = capturedRequests[0]!.messages[0]!.content;
    expect(baselinePrefix).toContain('[Grounded Book & Chapter Screenwriting Context]');
    expect(baselinePrefix).toContain('雨声敲打着码头铁皮棚');
    expect(baselinePrefix).toContain('Anti-Cliché Blacklist');
    expect(baselinePrefix).not.toContain('Diverge sharply from sibling candidates');
    expect(baselinePrefix).not.toContain('[Direction:');

    for (const req of capturedRequests) {
      expect(req.cacheControl).toBe(true);
      expect(req.messages[0]?.role).toBe('system');
      expect(req.messages[0]?.content).toBe(baselinePrefix);
      expect(req.messages[1]?.role).toBe('user');
      expect(req.messages[1]?.content).toContain('[Direction:');
      expect(req.messages[1]?.content).toContain('Diverge sharply from sibling candidates:');
    }
  });

  it('memoizes loadGroundedDrawContextForProject by truth generation tuple, returns defensive copies, and invalidates on any generation or track change', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-draw-cache-'));
    tempDirs.push(tmpDir);
    const yamlPath = path.join(tmpDir, 'project.yaml');
    const makeYaml = (logline: string) =>
      [
        'schema_version: 2',
        'meta:',
        '  id: proj-kv-cache',
        '  name: KV Test Novel',
        '  type: novel',
        '  version: 2',
        '  created_at: "2026-01-01T00:00:00.000Z"',
        '  updated_at: "2026-01-01T00:00:00.000Z"',
        'creative_brief:',
        `  rawRequirement: "${logline}"`,
        `  core_selling_point: "${logline}"`,
        '  tone: "冷峻悬疑"',
        'novel:',
        '  chapters: []',
        'storyboard:',
        '  shots: []',
      ].join('\n');
    fs.writeFileSync(yamlPath, makeYaml('初版故事梗概：雾港失踪怀表'), 'utf8');

    const first = await loadGroundedDrawContextForProject({
      projectPath: tmpDir,
      targetChapterId: 'ch-0001',
      effectiveRatingTrack: 'all_ages',
      sqliteActiveGeneration: 1,
      hindsightEpoch: 1,
    });
    const second = await loadGroundedDrawContextForProject({
      projectPath: tmpDir,
      targetChapterId: 'ch-0001',
      effectiveRatingTrack: 'all_ages',
      sqliteActiveGeneration: 1,
      hindsightEpoch: 1,
    });

    expect(loadProjectSpy).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);

    // Changing sqliteActiveGeneration invalidates cache
    await loadGroundedDrawContextForProject({
      projectPath: tmpDir,
      targetChapterId: 'ch-0001',
      effectiveRatingTrack: 'all_ages',
      sqliteActiveGeneration: 2,
      hindsightEpoch: 1,
    });
    expect(loadProjectSpy).toHaveBeenCalledTimes(2);

    // Changing hindsightEpoch invalidates cache
    await loadGroundedDrawContextForProject({
      projectPath: tmpDir,
      targetChapterId: 'ch-0001',
      effectiveRatingTrack: 'all_ages',
      sqliteActiveGeneration: 2,
      hindsightEpoch: 2,
    });
    expect(loadProjectSpy).toHaveBeenCalledTimes(3);

    // Switching EffectiveRatingTrack isolates cache
    await loadGroundedDrawContextForProject({
      projectPath: tmpDir,
      targetChapterId: 'ch-0001',
      effectiveRatingTrack: 'dual_track_adult',
      sqliteActiveGeneration: 2,
      hindsightEpoch: 2,
    });
    expect(loadProjectSpy).toHaveBeenCalledTimes(4);

    // Updating project.yaml invalidates via projectYamlSha
    fs.writeFileSync(yamlPath, makeYaml('修订版故事梗概：怀表藏于灯塔'), 'utf8');
    const updated = await loadGroundedDrawContextForProject({
      projectPath: tmpDir,
      targetChapterId: 'ch-0001',
      effectiveRatingTrack: 'all_ages',
      sqliteActiveGeneration: 2,
      hindsightEpoch: 2,
    });
    expect(loadProjectSpy).toHaveBeenCalledTimes(5);
    expect(updated.markdown).toContain('灯塔');
  });

  it('keeps DeepInquiry Sister stablePrefix identical across rounds and attaches cacheControl in modelDriver when systemPrompt >= DEFAULT_STABLE_PREFIX_MIN_CHARS', async () => {
    const r1 = buildSisterColumnarTurnPrompt({
      rootQuestion: '梳理怀表归属线索',
      cardId: 'card-01',
      sisterId: 'sister-lore',
      sisterPersona: '设定考据官',
      question: '核查第一章与第三章时间线',
      novelContextMarkdown: '第一章：雾港码头出现怀表。'.repeat(15),
      round: 1,
      maxEvidenceRounds: 4,
      isFinalRound: false,
      toolTraceCount: 0,
      roundTranscriptParts: [],
    });
    const r2 = buildSisterColumnarTurnPrompt({
      rootQuestion: '梳理怀表归属线索',
      cardId: 'card-01',
      sisterId: 'sister-lore',
      sisterPersona: '设定考据官',
      question: '核查第一章与第三章时间线',
      novelContextMarkdown: '第一章：雾港码头出现怀表。'.repeat(15),
      round: 2,
      maxEvidenceRounds: 4,
      isFinalRound: false,
      toolTraceCount: 2,
      steerSection: '作者追问：补查钟表匠动机',
      roundTranscriptParts: ['### 第 1 轮取证实证\n已查到钟表匠账本。'],
    });

    expect(r1.stablePrefix).toBe(r2.stablePrefix);
    expect(r1.fullText.startsWith(r1.stablePrefix)).toBe(true);
    expect(r2.fullText.startsWith(r2.stablePrefix)).toBe(true);
    expect(r2.dynamicTail).toContain('"round":2');
    expect(r2.dynamicTail).toContain('钟表匠账本');

    const longSystem = 'S'.repeat(DEFAULT_STABLE_PREFIX_MIN_CHARS + 32);
    const shortSystem = 'Short system prompt';
    expect(shouldAttachInquiryCacheControl(longSystem)).toBe(true);
    expect(shouldAttachInquiryCacheControl(shortSystem)).toBe(false);

    const driverRequests: Array<{ cacheControl?: boolean }> = [];
    handleGenerateTextMock.mockImplementation(
      async (payload: { request: { cacheControl?: boolean } }) => {
        driverRequests.push(payload.request);
        return { text: 'OK', usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 } };
      },
    );

    const driver = getDeepInquiryModelDriver();
    await driver.complete({
      projectPath: os.tmpdir(),
      role: 'research',
      systemPrompt: longSystem,
      userPrompt: r1.fullText,
      maxOutputTokens: 512,
    });
    await driver.complete({
      projectPath: os.tmpdir(),
      role: 'research',
      systemPrompt: shortSystem,
      userPrompt: r1.fullText,
      maxOutputTokens: 512,
    });

    expect(driverRequests).toHaveLength(2);
    expect(driverRequests[0]?.cacheControl).toBe(true);
    expect(driverRequests[1]?.cacheControl).toBeUndefined();
  });
});
