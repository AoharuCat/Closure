import { createHash } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  buildNativeReadContext,
  type AssetCard,
  type CanonicalVisualEvidence,
  type CanonicalVisualEvidenceImage,
  type NativeReadContext,
} from '@closure/shared-contracts';
import {
  CANONICAL_VISUAL_EVIDENCE_MAX_IMAGES,
  CANONICAL_VISUAL_EVIDENCE_MAX_TOKENS,
} from '@closure/shared-contracts/agent-tools';
import {
  normalizeCanonicalVisualEvidence,
  buildVisualEvidenceInlineImages,
  clampSessionInlineImages,
  formatCanonicalVisualEvidenceTextBlock,
} from '../src/nodes/visual-canon-evidence';
import { compileBoundedVisualEvidenceForBrief } from '../src/nodes/brief-compiler-node';
import {
  buildDraftWriterVars,
  resolveWriterVisualEvidenceInlineImages,
} from '../src/nodes/chapter-nodes';
import { buildVisualCanonAuditContext } from '../src/nodes/multi-review-node';
import {
  BRIDGE_TOOL_FACE,
  runBridgeExecutor,
  sessionMessagesToWire,
  setBridgeTurnFn,
  __clearBridgeSeamsForTest,
  type BridgeToolCallRecord,
} from '../src/agent/bridgeExecutor';
import { messagesToPayload } from '../src/provider/ipc-provider';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { isRemoteProxyTool } from '../src/tool/remote';
import { toolInputJsonSchema } from '../src/tool/jsonSchema';
import { classifyTool } from '../src/runtime/toolPolicy';
import type { SessionMessage } from '../src/types';

// Minimal valid 1x1 PNG base64 fixture (zero network / zero billing).
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X3sAAAAASUVORK5CYII=';

function makeEvidenceImage(
  overrides: Partial<CanonicalVisualEvidenceImage> = {},
): CanonicalVisualEvidenceImage {
  return {
    assetId: 'asset-char-1',
    sha256: 'a'.repeat(64),
    scope: 'character',
    subjectId: 'char-lin',
    subjectName: '林清歌',
    slot: 'portrait',
    visualSummaryAnchor: '墨发高束，冷灰道袍袖口绣银云纹，右腕系红绳铜铃。',
    asOfStoryTime: '10',
    disguiseRedacted: false,
    preparedImage: {
      b64Json: TINY_PNG_B64,
      mimeType: 'image/png',
      width: 512,
      height: 512,
      estimatedTokens: 1200,
    },
    ...overrides,
  };
}

function makeEvidencePayload(
  overrides: Partial<CanonicalVisualEvidence> = {},
): CanonicalVisualEvidence {
  const images = overrides.images ?? [makeEvidenceImage()];
  return {
    version: 1,
    projectId: 'proj-wave9b',
    mode: 'multimodal',
    scopesIncluded: Array.from(new Set(images.map((i) => i.scope))),
    asOfHorizon: 'ch-10',
    asOfStoryTime: '10',
    viewpointCharacterId: 'char-pov',
    images,
    fallbackTextSummary: '林清歌：墨发冷灰道袍；青石雨巷：潮湿青瓦雾气。',
    totalEstimatedTokens: 1200,
    omittedCount: 0,
    spoilerFirewallApplied: true,
    ...overrides,
  };
}

describe('Wave 9B: bounded multimodal CanonicalVisualEvidence', () => {
  beforeEach(() => {
    registerBuiltinTools();
  });

  afterEach(() => {
    __clearBridgeSeamsForTest();
  });

  it('hard-clamps images to <= 3 (priority-ordered) and enforces <= 7500 token ceiling', () => {
    const fiveImages: CanonicalVisualEvidenceImage[] = [
      makeEvidenceImage({
        assetId: 'a-cover',
        scope: 'cover',
        subjectId: 'book',
        subjectName: '主书封',
        slot: 'book_cover',
      }),
      makeEvidenceImage({
        assetId: 'a-item',
        scope: 'item',
        subjectId: 'item-1',
        subjectName: '断玉剑',
        slot: 'prop',
      }),
      makeEvidenceImage({
        assetId: 'a-loc',
        scope: 'location',
        subjectId: 'loc-1',
        subjectName: '青云渡',
        slot: 'master_background',
      }),
      makeEvidenceImage({
        assetId: 'a-scene',
        scope: 'scene',
        subjectId: 'scene-1',
        subjectName: '雨夜茶楼',
        slot: 'event_cg',
      }),
      makeEvidenceImage({
        assetId: 'a-char',
        scope: 'character',
        subjectId: 'char-1',
        subjectName: '沈砚',
        slot: 'portrait',
      }),
    ];

    const normalized = normalizeCanonicalVisualEvidence({
      ...makeEvidencePayload(),
      images: fiveImages,
    });

    expect(normalized).not.toBeNull();
    expect(normalized!.mode).toBe('multimodal');
    expect(normalized!.images).toHaveLength(CANONICAL_VISUAL_EVIDENCE_MAX_IMAGES);
    // Scope priority order: character > scene > location > item > cover
    expect(normalized!.images.map((i) => i.scope)).toEqual(['character', 'scene', 'location']);
    expect(normalized!.omittedCount).toBeGreaterThanOrEqual(2);
    expect(normalized!.totalEstimatedTokens).toBeLessThanOrEqual(
      CANONICAL_VISUAL_EVIDENCE_MAX_TOKENS,
    );
    expect(normalized!.fallbackTextSummary).toContain('断玉剑');
    expect(normalized!.fallbackTextSummary).toContain('主书封');

    // Token ceiling check: 3 images x 3500 tokens = 10500 > 7500 -> only 2 binary images survive
    const heavyImages = [1, 2, 3].map((idx) =>
      makeEvidenceImage({
        assetId: `heavy-${idx}`,
        subjectId: `char-${idx}`,
        subjectName: `角色${idx}`,
        preparedImage: {
          b64Json: TINY_PNG_B64,
          mimeType: 'image/png',
          width: 1024,
          height: 1024,
          estimatedTokens: 3500,
        },
      }),
    );
    const clampedByTokens = normalizeCanonicalVisualEvidence({
      ...makeEvidencePayload(),
      images: heavyImages,
    });
    expect(clampedByTokens).not.toBeNull();
    expect(clampedByTokens!.images).toHaveLength(2);
    expect(clampedByTokens!.totalEstimatedTokens).toBeLessThanOrEqual(
      CANONICAL_VISUAL_EVIDENCE_MAX_TOKENS,
    );
    expect(clampedByTokens!.omittedCount).toBe(1);

    // Wire-boundary clampSessionInlineImages defense-in-depth
    const wireClamped = clampSessionInlineImages(
      [1, 2, 3, 4, 5].map((n) => ({
        b64Json: TINY_PNG_B64,
        mimeType: 'image/png' as const,
        label: `img-${n}`,
        estimatedTokens: 1500,
      })),
    );
    expect(wireClamped.kept).toHaveLength(3);
    expect(wireClamped.omitted).toHaveLength(2);
  });

  it('gracefully degrades to text_anchor_fallback with zero binary payload and zero prose pollution when model lacks vision', () => {
    const payload = makeEvidencePayload({
      images: [
        makeEvidenceImage({
          subjectName: '顾沉舟',
          visualSummaryAnchor: '左眉一道旧疤，深蓝旧大氅，提青铜灯笼。',
        }),
      ],
    });

    const degraded = normalizeCanonicalVisualEvidence(payload, { modelSupportsVision: false });
    expect(degraded).not.toBeNull();
    expect(degraded!.mode).toBe('text_anchor_fallback');
    expect(degraded!.images[0].preparedImage).toBeUndefined();
    expect(degraded!.fallbackTextSummary).toContain('左眉一道旧疤');
    expect(buildVisualEvidenceInlineImages(degraded, { modelSupportsVision: false })).toEqual([]);

    const writerBlock = formatCanonicalVisualEvidenceTextBlock(degraded, 'writer');
    expect(writerBlock).toContain('纯文本锚点降级模式');
    expect(writerBlock).toContain('顾沉舟');
    expect(writerBlock).toContain('严禁在小说正文中插入任何 Markdown 图片语法');

    // Writer node vars + inline image extractor
    const artifacts: Record<string, unknown> = {
      canonical_visual_evidence: payload,
      model_supports_vision: false,
    };
    const vars = buildDraftWriterVars({
      artifacts,
      storyTime: 10,
    });
    expect(vars.projectContext).toContain('顾沉舟');
    expect(vars.projectContext).toContain('纯文本锚点降级模式');
    expect(resolveWriterVisualEvidenceInlineImages({ artifacts } as any)).toEqual([]);

    // Same payload on vision-capable model produces bounded inline image
    const visionArtifacts: Record<string, unknown> = {
      canonical_visual_evidence: payload,
      model_supports_vision: true,
    };
    const visionImages = resolveWriterVisualEvidenceInlineImages({
      artifacts: visionArtifacts,
    } as any);
    expect(visionImages).toHaveLength(1);
    expect(visionImages[0].b64Json).toBe(TINY_PNG_B64);
  });

  it('enforces fail-closed spoiler firewall for unfirewalled payloads, future as-of-T images, and active masquerades', () => {
    // 1. spoilerFirewallApplied !== true -> fail-closed null
    const unfirewalled = {
      ...makeEvidencePayload(),
      spoilerFirewallApplied: false,
    };
    expect(normalizeCanonicalVisualEvidence(unfirewalled)).toBeNull();
    expect(compileBoundedVisualEvidenceForBrief({ rawEvidence: unfirewalled })).toBeNull();

    const makeReadContext = (povCharId: string): NativeReadContext => {
      const built = buildNativeReadContext({
        selection: {
          version: 1,
          hBoundary: 'target-chapter',
          pov: 'character',
          characterSubjectId: povCharId,
          storyTime: 10,
        },
        projectPath: '/test-project',
        sessionId: 'sess-vis-review',
        workId: 'work-1',
        originalRequestId: 'req-1',
        targetEpisodeId: 'ep-1',
        episodeOutlines: [{ id: 'ep-1', index: 0, chapterId: 'ch-1' }],
        novelChapters: [{ id: 'ch-1', sort_order: 0 }],
        characterCardIds: ['char-spy', 'char-outsider', 'char-confidant', 'char-observer'],
        characterSubjects: ['char-spy', 'char-outsider', 'char-confidant', 'char-observer'].map(
          (id) => ({
            cardId: id,
            subjectId: id,
          }),
        ),
        storyTimeEndByEpisode: [],
        provenance: { source: 'native-question', questionEntryId: 'q-1', answerEntryId: 'a-1' },
        hash: (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex'),
      });
      if (!built.ok) throw new Error(`buildNativeReadContext failed: ${built.reason}`);
      return built.context;
    };

    // 2. Future as-of-T image is dropped; past/current survives
    const mixedTimePayload = makeEvidencePayload({
      images: [
        makeEvidenceImage({
          assetId: 'past-img',
          subjectId: 'char-a',
          subjectName: '少年期主角',
          asOfStoryTime: '5',
          visualSummaryAnchor: '青布短衫，尚无左臂剑痕。',
        }),
        makeEvidenceImage({
          assetId: 'future-spoiler-img',
          subjectId: 'char-a',
          subjectName: '终章黑化主角',
          asOfStoryTime: '99',
          visualSummaryAnchor: '白发血瞳，身披魔尊黑甲（未来剧透）。',
        }),
      ],
    });
    const briefEvidence = compileBoundedVisualEvidenceForBrief({
      rawEvidence: mixedTimePayload,
      readContext: makeReadContext('char-observer'),
    });
    expect(briefEvidence).not.toBeNull();
    expect(briefEvidence!.images.map((i) => i.assetId)).toEqual(['past-img']);
    expect(briefEvidence!.omittedCount).toBe(1);

    // 3. Active hidden masquerade drops unredacted true-form image, keeps disguiseRedacted=true image
    const maskedCharacterCard = {
      id: 'char-spy',
      type: 'character',
      name: '暗影首领',
      masqueradeIdentities: [
        {
          personaId: 'mask-merchant',
          codename: '苏掌柜',
          layer: 'hidden_mastermind',
          publicMask: '温和富态的绸缎商',
          isolationAnchors: ['佩戴翡翠扳指'],
          knownByCharacterIds: ['char-confidant'],
          status: 'tightly_hidden',
        },
      ],
    } as unknown as AssetCard;

    const masqueradePayload = makeEvidencePayload({
      images: [
        makeEvidenceImage({
          assetId: 'spy-true-form',
          scope: 'character',
          subjectId: 'char-spy',
          subjectName: '暗影首领（真容）',
          disguiseRedacted: false,
          visualSummaryAnchor: '黑铁面具下额间有刺青。',
        }),
        makeEvidenceImage({
          assetId: 'spy-public-mask',
          scope: 'character',
          subjectId: 'char-spy',
          subjectName: '苏掌柜（伪装态）',
          resolvedPersonaId: 'mask-merchant',
          disguiseRedacted: true,
          visualSummaryAnchor: '圆脸蓄须，绸缎长衫，佩戴翡翠扳指。',
        }),
      ],
    });

    // Outsider POV: true-form dropped, public mask retained
    const outsiderReadContext = makeReadContext('char-outsider');
    const outsiderBrief = compileBoundedVisualEvidenceForBrief({
      rawEvidence: masqueradePayload,
      assetCards: [maskedCharacterCard],
      readContext: outsiderReadContext,
    });
    expect(outsiderBrief).not.toBeNull();
    expect(outsiderBrief!.images.map((i) => i.assetId)).toEqual(['spy-public-mask']);

    // Confidant POV (in knownByCharacterIds): true-form allowed
    const confidantBrief = compileBoundedVisualEvidenceForBrief({
      rawEvidence: masqueradePayload,
      assetCards: [maskedCharacterCard],
      readContext: makeReadContext('char-confidant'),
    });
    expect(confidantBrief).not.toBeNull();
    expect(confidantBrief!.images.map((i) => i.assetId)).toEqual([
      'spy-true-form',
      'spy-public-mask',
    ]);

    // Multi-review audit helper also enforces masquerade & vision capability
    const reviewVision = buildVisualCanonAuditContext(
      {
        canonical_visual_evidence: masqueradePayload,
        asset_cards: [maskedCharacterCard],
        read_context: outsiderReadContext,
      },
      { modelSupportsVision: true },
    );
    expect(reviewVision.inlineImages).toHaveLength(1);
    expect(reviewVision.textBlock).toContain('审校纪律');
    expect(reviewVision.textBlock).toContain('苏掌柜');
    expect(reviewVision.textBlock).not.toContain('黑铁面具下额间有刺青');

    const reviewNonVision = buildVisualCanonAuditContext(
      { canonical_visual_evidence: masqueradePayload },
      { modelSupportsVision: false },
    );
    expect(reviewNonVision.inlineImages).toEqual([]);
    expect(reviewNonVision.textBlock).toContain('纯文本锚点降级模式');
  });

  it('preserves safe bounded CanonicalVisualEvidence through bridgeExecutor & ipc-provider without stripping', async () => {
    const validEvidence = makeEvidencePayload();
    const unfirewalledEvidence = {
      ...makeEvidencePayload(),
      spoilerFirewallApplied: false,
    } as unknown as CanonicalVisualEvidence;

    // 1. runBridgeExecutor persistToolCallPair preserves valid evidence & drops unfirewalled fail-closed
    const persisted: SessionMessage[] = [];
    setBridgeTurnFn(async (req) => {
      const okCall: BridgeToolCallRecord = {
        toolId: 'inspect_world',
        arguments: { target: 'char-lin' },
        ok: true,
        output: '角色档案已返回',
        canonicalVisualEvidence: validEvidence,
        metadata: { source: 'world-query' },
      };
      const badCall: BridgeToolCallRecord = {
        toolId: 'inspect_world',
        arguments: { target: 'char-leak' },
        ok: true,
        output: '含未防剧透视觉包',
        metadata: { source: 'leak-test', canonicalVisualEvidence: unfirewalledEvidence },
      };
      req.onToolCall?.(okCall);
      req.onToolCall?.(badCall);
      return {
        text: '完成查询',
        presentResultCalled: false,
        presentResultAwaiting: undefined,
        sentBack: false,
        secondPassMissedPresentResult: false,
        stallNudged: false,
        mcpSoftDenied: false,
        bridgeToolCalls: 2,
      };
    });

    await runBridgeExecutor({
      sessionId: 'sess-vis-1',
      projectPath: 'c:/fake/project',
      messages: [{ id: 'u1', role: 'user', content: '查林清歌外貌', createdAt: 1 }],
      systemPrompt: 'system',
      tools: registry.all(),
      modelRef: { keyId: 'k1', modelId: 'm1' },
      sessionKey: 'sk-1',
      permissionMode: 'suggest',
      behaviorMode: 'normal',
      abort: new AbortController().signal,
      onMessage: (m) => persisted.push(m),
    });

    const toolMsgs = persisted.filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(2);
    expect(toolMsgs[0].toolResults?.[0].canonicalVisualEvidence?.mode).toBe('multimodal');
    expect(toolMsgs[0].toolResults?.[0].metadata?.canonicalVisualEvidence).toBeDefined();
    // Unfirewalled evidence is stripped fail-closed
    expect(toolMsgs[1].toolResults?.[0].canonicalVisualEvidence).toBeUndefined();
    expect(toolMsgs[1].toolResults?.[0].metadata?.canonicalVisualEvidence).toBeUndefined();

    // 2. sessionMessagesToWire vision-capable vs non-vision fallback + legacy m.images compatibility
    const wireVision = sessionMessagesToWire(
      [
        {
          id: 'u-legacy',
          role: 'user',
          content: '看这张旧图',
          images: [{ path: 'assets/a.png', b64hash: 'abc', name: 'a.png' }],
          createdAt: 1,
        },
        ...persisted.slice(0, 2), // assistant(toolCalls) + tool(toolResults with validEvidence)
      ],
      { supportsVision: true },
    );
    expect(wireVision[0]).toEqual({
      role: 'user',
      content: '看这张旧图\n[图片附件：本通道暂不支持图片输入，已省略]',
    });
    expect(wireVision[1].role).toBe('assistant');
    expect(wireVision[2].role).toBe('tool');
    // Follow-up bounded multimodal user context message
    expect(wireVision[3].role).toBe('user');
    expect(Array.isArray(wireVision[3].content)).toBe(true);
    const parts = wireVision[3].content as Array<{ type: string }>;
    expect(parts.some((p) => p.type === 'image')).toBe(true);
    expect(parts.filter((p) => p.type === 'image')).toHaveLength(1);

    const wireNonVision = sessionMessagesToWire(persisted.slice(0, 2), { supportsVision: false });
    expect(wireNonVision[2].role).toBe('user');
    expect(typeof wireNonVision[2].content).toBe('string');
    expect(wireNonVision[2].content as string).toContain('纯文本锚点降级模式');

    // 3. ipc-provider messagesToPayload preserves bounded multimodal tool evidence & <=3 inline images
    const httpPayload = messagesToPayload(persisted.slice(0, 2), 'sys', []);
    const lastHttpMsg = httpPayload.messages[httpPayload.messages.length - 1] as {
      role: string;
      content: unknown;
    };
    expect(lastHttpMsg.role).toBe('user');
    expect(Array.isArray(lastHttpMsg.content)).toBe(true);
  });

  it('registers compliant assess_visual_opportunities & propose_visual_generation and removes bare image generation tools', () => {
    expect(registry.get('generate_image')).toBeUndefined();
    expect(registry.get('edit_image')).toBeUndefined();
    expect(BRIDGE_TOOL_FACE).not.toContain('generate_image');
    expect(BRIDGE_TOOL_FACE).not.toContain('edit_image');

    const assess = registry.get('assess_visual_opportunities');
    const propose = registry.get('propose_visual_generation');
    expect(assess).toBeDefined();
    expect(propose).toBeDefined();
    expect(isRemoteProxyTool(assess!)).toBe(true);
    expect(isRemoteProxyTool(propose!)).toBe(true);
    expect(classifyTool('assess_visual_opportunities')).toBe('read');
    expect(classifyTool('propose_visual_generation')).toBe('read');
    expect(BRIDGE_TOOL_FACE).toContain('assess_visual_opportunities');
    expect(BRIDGE_TOOL_FACE).toContain('propose_visual_generation');

    // Descriptions explicitly enforce read-only / draft-only awaiting author approval
    expect(assess!.description).toContain('Read-only');
    expect(propose!.description).toContain('awaiting_author_approval');
    expect(propose!.description).toContain('never invokes paid image generation');

    // Draft-7 JSON Schema compiles cleanly for both tools
    const assessSchema = toolInputJsonSchema(assess!.parameters);
    const proposeSchema = toolInputJsonSchema(propose!.parameters);
    expect(assessSchema.type).toBe('object');
    expect(proposeSchema.type).toBe('object');

    // Budget invariant: sampleCount > maxImages is rejected
    const badBudget = propose!.parameters.safeParse({
      title: '测试书封提案',
      rationaleZh: '首卷开篇缺乏统一书封',
      targetSubjectKind: 'project',
      targetSubjectId: 'proj-1',
      targetSlot: 'book_cover',
      sampleCount: 8,
      maxImages: 4,
    });
    expect(badBudget.success).toBe(false);

    const goodProposal = propose!.parameters.safeParse({
      title: '测试书封提案',
      rationaleZh: '首卷开篇缺乏统一书封',
      targetSubjectKind: 'project',
      targetSubjectId: 'proj-1',
      targetSlot: 'book_cover',
      sampleCount: 2,
      maxImages: 4,
      width: 832,
      height: 1216,
    });
    expect(goodProposal.success).toBe(true);
  });
});
