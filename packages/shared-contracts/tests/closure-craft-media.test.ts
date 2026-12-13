import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MEDIA_LIMITS,
  LOCAL_VIDEO_MAX_FILE_BYTES,
  MEDIA_IMAGE_MAX_OUTPUT_BYTES,
  craftCardSchema,
  craftMediaAnchorSchema,
  craftMediaEvidenceSchema,
  craftMediaMergeClaimSchema,
  craftMediaSourceSchema,
  craftMediaTeachingSchema,
  craftTeachingSchema,
  mediaFrameEvidenceSchema,
  mediaLimitsSchema,
  mediaObserveInputSchema,
  mediaRangeSchema,
  mediaSubtitlesInputSchema,
  transcriptCueSchema,
} from '../src';
import { craftMergeReviewSchema } from '../src/server';

const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const DIGEST_C = `sha256:${'c'.repeat(64)}`;
const DIGEST_D = `sha256:${'d'.repeat(64)}`;
const DIGEST_E = `sha256:${'e'.repeat(64)}`;

const SAMPLE_CLAIM = {
  condensed: '利用首屏视觉锚点与前景留白制造情绪悬念。',
  points: ['前景构图聚焦单一主体', '首屏克制文字干扰'],
  scenarios: ['视觉分镜参考', '互动页面首屏'],
  counterexamples: ['信息过载的平铺列表'],
};

function sampleWebMediaEvidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source: {
      kind: 'web_snapshot',
      sourceId: 'mat-0123456789ab',
      revisionId: 'rev-web-01',
      originalHash: DIGEST_A,
      derivedHash: DIGEST_B,
      recipe: { id: 'closure-browser-visible-text', version: '1' },
    },
    analysis: {
      artifactPath: '.closure/research-media/analyses/web-01.json',
      artifactHash: DIGEST_C,
      revisionId: 'analysis-01',
      recipe: { id: 'closure-research-media-analysis', version: '1' },
      claimId: 'claim-01',
      kind: 'craft_candidate',
      actualModalities: ['screenshots'],
      limitations: ['Single viewport screenshot only.'],
    },
    anchors: [
      {
        kind: 'web_screenshot',
        observationId: 'obs-01',
        artifactPath: '.closure/research-media/snapshots/s1/viewport.png',
        imageHash: DIGEST_D,
        width: 1280,
        height: 720,
        clip: { x: 0, y: 0, width: 640, height: 360 },
      },
    ],
    ...overrides,
  };
}

function sampleVideoMediaEvidence(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    source: {
      kind: 'video',
      sourceId: 'mat-abcdef012345',
      revisionId: DIGEST_A,
      originalHash: DIGEST_A,
      derivedHash: DIGEST_B,
      recipe: { id: 'closure-local-media-v1', version: '1' },
    },
    analysis: {
      artifactPath: '.closure/research-media/analyses/video-01.json',
      artifactHash: DIGEST_C,
      revisionId: 'analysis-video-01',
      recipe: { id: 'closure-research-media-analysis', version: '1' },
      claimId: 'claim-video-01',
      kind: 'craft_candidate',
      actualModalities: ['frames', 'subtitles'],
      limitations: ['Audio track was not consumed.'],
    },
    anchors: [
      {
        kind: 'video_frame',
        frameId: 'frame-001',
        sourceRevisionId: DIGEST_A,
        actualMs: 320,
        requestedMs: 300,
        decodedPtsSeconds: 0.32,
        timestampBasis: 'decoded-pts',
        artifactPath: '.closure/research-media/frames/f1.png',
        imageHash: DIGEST_D,
        width: 160,
        height: 100,
        crop: { x: 0, y: 0, width: 80, height: 50 },
      },
      {
        kind: 'subtitle_cues',
        transcriptRevisionId: DIGEST_E,
        sourceByteHash: DIGEST_B,
        transcriptHash: DIGEST_C,
        artifactPath: 'materials/.derived/sub.json',
        cueIds: ['cue-1', 'cue-2'],
        startMs: 200,
        endMs: 1200,
        calibrated: false,
        offsetMs: 0,
      },
    ],
    ...overrides,
  };
}

function sampleMediaTeaching(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    evidenceKind: 'media',
    originKind: 'media_analysis',
    teachingId: 'tea-0123456789ab',
    materialId: 'mat-0123456789ab',
    materialContentHash: DIGEST_A,
    author: null,
    observation: '首屏截图呈现强对比留白与单一视觉焦点，属于观察分析而非逐字引文。',
    mediaEvidence: sampleWebMediaEvidence(),
    rank: 'normal',
    note: null,
    stale: false,
    ...overrides,
  };
}

function sampleTextTeaching(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    teachingId: 'tea-fedcba987654',
    materialId: 'mat-0123456789ab',
    materialContentHash: DIGEST_A,
    author: '某位作者',
    quote: '开篇三章必须给出核心期待。',
    anchor: { chapterIndex: 0, charStart: 0, charEnd: 15, paraStart: 0, paraEnd: 1 },
    rank: 'normal',
    note: null,
    stale: false,
    ...overrides,
  };
}

function sampleMediaMergeClaim(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    evidenceKind: 'media',
    originKind: 'media_analysis',
    claim: { ...SAMPLE_CLAIM },
    observation: '观察到镜头的节奏停顿强化了转折情绪。',
    mediaEvidence: sampleVideoMediaEvidence(),
    materialId: 'mat-abcdef012345',
    materialContentHash: DIGEST_A,
    author: null,
    category: 'qingxu',
    termId: 'term-01234567',
    tags: ['分镜', '情绪'],
    confidence: 0.78,
    ...overrides,
  };
}

describe('craftMediaEvidenceSchema — 媒体来源、锚点与实际消费模态校验', () => {
  it('web_snapshot 与 video 媒体证据完整载荷 parse 通过', () => {
    expect(() => craftMediaEvidenceSchema.parse(sampleWebMediaEvidence())).not.toThrow();
    expect(() => craftMediaEvidenceSchema.parse(sampleVideoMediaEvidence())).not.toThrow();
  });

  it('source.kind 与 anchor.kind 必须匹配（web_snapshot 仅 web_screenshot；video 仅 video_frame/subtitle_cues）', () => {
    const webWithFrame = sampleWebMediaEvidence({
      analysis: {
        ...(sampleWebMediaEvidence().analysis as Record<string, unknown>),
        actualModalities: ['frames'],
      },
      anchors: [(sampleVideoMediaEvidence().anchors as unknown[])[0]],
    });
    expect(() => craftMediaEvidenceSchema.parse(webWithFrame)).toThrow();

    const videoWithScreenshot = sampleVideoMediaEvidence({
      analysis: {
        ...(sampleVideoMediaEvidence().analysis as Record<string, unknown>),
        actualModalities: ['screenshots'],
      },
      anchors: [(sampleWebMediaEvidence().anchors as unknown[])[0]],
    });
    expect(() => craftMediaEvidenceSchema.parse(videoWithScreenshot)).toThrow();
  });

  it('anchor 对应模态必须落在 analysis.actualModalities 中，且拒绝伪造 audio 模态或空数组', () => {
    const unconsumedFrame = sampleVideoMediaEvidence({
      analysis: {
        ...(sampleVideoMediaEvidence().analysis as Record<string, unknown>),
        actualModalities: ['subtitles'],
      },
    });
    expect(() => craftMediaEvidenceSchema.parse(unconsumedFrame)).toThrow();

    const audioModality = sampleVideoMediaEvidence({
      analysis: {
        ...(sampleVideoMediaEvidence().analysis as Record<string, unknown>),
        actualModalities: ['frames', 'audio'],
      },
    });
    expect(() => craftMediaEvidenceSchema.parse(audioModality)).toThrow();

    expect(() =>
      craftMediaEvidenceSchema.parse(
        sampleWebMediaEvidence({
          analysis: {
            ...(sampleWebMediaEvidence().analysis as Record<string, unknown>),
            actualModalities: [],
          },
        }),
      ),
    ).toThrow();
    expect(() => craftMediaEvidenceSchema.parse(sampleWebMediaEvidence({ anchors: [] }))).toThrow();
  });

  it('video_frame.sourceRevisionId 必须等于 source.revisionId，且 timestampBasis 固定 decoded-pts', () => {
    const base = sampleVideoMediaEvidence();
    const frame = (base.anchors as Record<string, unknown>[])[0]!;
    expect(() =>
      craftMediaEvidenceSchema.parse(
        sampleVideoMediaEvidence({
          anchors: [{ ...frame, sourceRevisionId: DIGEST_E }],
        }),
      ),
    ).toThrow();

    expect(() =>
      craftMediaAnchorSchema.parse({
        ...frame,
        timestampBasis: 'approximate',
      }),
    ).toThrow();
  });

  it('subtitle_cues 校验时间区间 endMs >= startMs、cueIds 非空及 sha256 格式', () => {
    const cueAnchor = (sampleVideoMediaEvidence().anchors as Record<string, unknown>[])[1]!;
    expect(() => craftMediaAnchorSchema.parse(cueAnchor)).not.toThrow();
    expect(() =>
      craftMediaAnchorSchema.parse({ ...cueAnchor, startMs: 1500, endMs: 1200 }),
    ).toThrow();
    expect(() => craftMediaAnchorSchema.parse({ ...cueAnchor, cueIds: [] })).toThrow();
    expect(() =>
      craftMediaSourceSchema.parse({
        ...(sampleWebMediaEvidence().source as Record<string, unknown>),
        originalHash: 'deadbeef',
      }),
    ).toThrow();
  });
});

describe('craftTeachingSchema — 文本支与媒体支互斥校验', () => {
  it('媒体讲法 parse 通过，保留 originTier，并可按 evidenceKind 精确收窄', () => {
    const parsed = craftTeachingSchema.parse(sampleMediaTeaching({ originTier: 'criticism' }));
    expect(parsed.evidenceKind).toBe('media');
    if (parsed.evidenceKind !== 'media') {
      throw new Error('expected media teaching branch');
    }
    expect(parsed.originKind).toBe('media_analysis');
    expect(parsed.originTier).toBe('criticism');
    expect(parsed.mediaEvidence.source.kind).toBe('web_snapshot');
  });

  it('媒体讲法严禁混入文本引文/坐标字段（quote/anchor/bookTitle/evidence 均拒）', () => {
    expect(() =>
      craftMediaTeachingSchema.parse(sampleMediaTeaching({ quote: '伪造逐字引文' })),
    ).toThrow();
    expect(() =>
      craftTeachingSchema.parse(sampleMediaTeaching({ quote: '伪造逐字引文' })),
    ).toThrow();
    expect(() =>
      craftTeachingSchema.parse(
        sampleMediaTeaching({
          anchor: { chapterIndex: 0, charStart: 0, charEnd: 10, paraStart: 0, paraEnd: 1 },
        }),
      ),
    ).toThrow();
    expect(() =>
      craftTeachingSchema.parse(sampleMediaTeaching({ bookTitle: '伪造书名' })),
    ).toThrow();
    expect(() =>
      craftTeachingSchema.parse(
        sampleMediaTeaching({
          evidence: {
            anchors: [{ chapterIndex: 0, charStart: 0, charEnd: 10, paraStart: 0, paraEnd: 1 }],
            level: 'strong',
            derivedHash: DIGEST_B,
          },
        }),
      ),
    ).toThrow();
    expect(() => craftTeachingSchema.parse(sampleMediaTeaching({ observation: '' }))).toThrow();
    expect(() =>
      craftTeachingSchema.parse(sampleMediaTeaching({ originKind: 'doc_claim' })),
    ).toThrow();
  });

  it('文本支兼容历史缺省 evidenceKind 与显式 evidenceKind="text"，并拒绝伪装为 media', () => {
    const legacy = craftTeachingSchema.parse(sampleTextTeaching());
    expect(legacy.evidenceKind).toBeUndefined();
    if (legacy.evidenceKind === 'media') {
      throw new Error('expected text teaching branch');
    }
    expect(legacy.quote).toBe('开篇三章必须给出核心期待。');

    const explicitText = craftTeachingSchema.parse(sampleTextTeaching({ evidenceKind: 'text' }));
    expect(explicitText.evidenceKind).toBe('text');

    expect(() =>
      craftTeachingSchema.parse(sampleTextTeaching({ evidenceKind: 'media' })),
    ).toThrow();
  });

  it('craftCardSchema 支持纯媒体卡与文本+媒体混合讲法卡', () => {
    const card = craftCardSchema.parse({
      cardId: 'card-0123456789ab',
      category: 'qingxu',
      termId: 'term-01234567',
      title: '首屏留白聚焦',
      claim: { ...SAMPLE_CLAIM },
      tags: ['视觉', '首屏'],
      teachings: [sampleMediaTeaching(), sampleTextTeaching()],
      dispute: false,
      status: 'pending_review',
      rejectReason: null,
      confidence: 0.75,
      createdAt: '2026-11-13T10:00:00.000Z',
      updatedAt: '2026-11-13T10:00:00.000Z',
    });
    expect(card.teachings).toHaveLength(2);
    expect(card.teachings[0]?.evidenceKind).toBe('media');
    expect(card.teachings[1]?.evidenceKind).toBeUndefined();
  });
});

describe('craftMediaMergeClaimSchema & craftMergeReviewSchema — 媒体中档去重契约', () => {
  it('媒体 newClaim 经 craftMergeReviewSchema 往返通过并保留 mediaEvidence', () => {
    const review = craftMergeReviewSchema.parse({
      reviewId: 'mrev-0123456789ab',
      newClaim: sampleMediaMergeClaim({ originTier: 'community' }),
      existingCardId: 'card-0123456789ab',
      similarity: 0.9,
      disputeHint: { dispute: false, reason: '视角互补' },
      resolution: null,
      createdAt: '2026-11-13T10:00:00.000Z',
    });
    expect(review.newClaim.evidenceKind).toBe('media');
    if (review.newClaim.evidenceKind !== 'media') {
      throw new Error('expected media merge claim');
    }
    expect(review.newClaim.originKind).toBe('media_analysis');
    expect(review.newClaim.originTier).toBe('community');
    expect(review.newClaim.mediaEvidence.source.kind).toBe('video');
  });

  it('媒体 newClaim 拒绝伪造 quote / anchor / bookTitle 或缺失 mediaEvidence', () => {
    expect(() =>
      craftMediaMergeClaimSchema.parse(sampleMediaMergeClaim({ quote: '伪造引文' })),
    ).toThrow();
    expect(() =>
      craftMediaMergeClaimSchema.parse(sampleMediaMergeClaim({ bookTitle: '伪造书名' })),
    ).toThrow();
    expect(() =>
      craftMergeReviewSchema.parse({
        reviewId: 'mrev-0123456789ab',
        newClaim: sampleMediaMergeClaim({ quote: '伪造引文' }),
        existingCardId: 'card-0123456789ab',
        similarity: 0.9,
        resolution: null,
        createdAt: '2026-11-13T10:00:00.000Z',
      }),
    ).toThrow();

    const missingEvidence = sampleMediaMergeClaim();
    delete missingEvidence.mediaEvidence;
    expect(() => craftMediaMergeClaimSchema.parse(missingEvidence)).toThrow();
  });
});

describe('media-evidence 边界契约', () => {
  it('校验媒体区间、字幕 cue、限额上限与输入 strict 契约', () => {
    expect(() => mediaRangeSchema.parse({ startMs: 0, endMs: 1000 })).not.toThrow();
    expect(() => mediaRangeSchema.parse({ startMs: 1000, endMs: 1000 })).toThrow();

    expect(() =>
      transcriptCueSchema.parse({ cueId: 'c1', startMs: 100, endMs: 100, text: '台词' }),
    ).not.toThrow();
    expect(() =>
      transcriptCueSchema.parse({ cueId: 'c1', startMs: 200, endMs: 100, text: '台词' }),
    ).toThrow();

    expect(() => mediaLimitsSchema.parse(DEFAULT_MEDIA_LIMITS)).not.toThrow();
    expect(() =>
      mediaLimitsSchema.parse({
        ...DEFAULT_MEDIA_LIMITS,
        maxBytes: LOCAL_VIDEO_MAX_FILE_BYTES + 1,
      }),
    ).toThrow();
    expect(() =>
      mediaLimitsSchema.parse({
        ...DEFAULT_MEDIA_LIMITS,
        maxOutputBytes: MEDIA_IMAGE_MAX_OUTPUT_BYTES + 1,
      }),
    ).toThrow();

    expect(() =>
      mediaObserveInputSchema.parse({
        materialId: 'mat-0123456789ab',
        range: { startMs: 0, endMs: 1000 },
        mode: 'frames',
        timesMs: [300],
      }),
    ).not.toThrow();
    expect(() =>
      mediaObserveInputSchema.parse({
        materialId: 'mat-0123456789ab',
        range: { startMs: 0, endMs: 1000 },
        mode: 'frames',
        owner: 'forged',
      }),
    ).toThrow();

    expect(() =>
      mediaSubtitlesInputSchema.parse({
        materialId: 'mat-0123456789ab',
        range: { startMs: 0, endMs: 1000 },
        maxCues: 100,
        maxBytes: 1024,
      }),
    ).not.toThrow();
    expect(() =>
      mediaSubtitlesInputSchema.parse({
        materialId: 'mat-0123456789ab',
        range: { startMs: 0, endMs: 1000 },
        maxCues: 100,
        maxBytes: 1024,
        extra: true,
      }),
    ).toThrow();

    expect(() =>
      mediaFrameEvidenceSchema.parse({
        frameId: 'f1',
        sourceRevisionId: DIGEST_A,
        requestedMs: 300,
        actualMs: 320,
        timestampBasis: 'decoded-pts',
        imageHash: DIGEST_D,
        decodedPtsSeconds: 0.32,
        imagePath: '.closure/research-media/frames/f1.png',
        mimeType: 'image/png',
        width: 160,
        height: 100,
      }),
    ).not.toThrow();
  });
});
