import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  COMMON_GENERIC_NOUN_STOPWORDS,
  DECON_DIMENSIONS,
  DECON_STYLE_EXEMPLARS_DIM,
  DECON_TIERS,
  INLINE_AI_EXEMPLAR_MAX_CHARS,
  INLINE_AI_EXEMPLAR_MAX_COUNT,
  STYLE_EXEMPLAR_DENSITY_PRESETS,
  STYLE_EXEMPLAR_DENSITY_TIERS,
  STYLE_EXEMPLAR_SCENE_TYPES,
  deconStyleExemplarPackSchema,
  deconStylePayloadSchema,
  isDeconStyleOnlyDimensions,
  isDeconStyleOnlyJob,
  isStyleExemplarLibraryActive,
  isWritingStyleEstablished,
  projectStyleExemplarLibrarySchema,
  resolveStyleExemplarBudget,
  shouldMuteAbstractStyleRules,
  styleExemplarItemSchema,
  styleExemplarsLoadRequestSchema,
  styleExemplarsMutateRequestSchema,
} from '../src';
import * as browserEntry from '../src/browser-index';
import {
  PRELOAD_MAX_TOP_LEVEL_KEYS,
  PRELOAD_TOP_LEVEL_KEYS,
  getIpcChannelPolicy,
} from '../src/ipc/channelRegistry';

const SAMPLE_EXCERPT =
  '夜雨敲在青石檐角，灯芯炸开一颗细小的火星。他没有抬头，只把茶盏往桌沿推了半寸，指腹摩挲着缺口处凉透的瓷釉。门外脚步声迟疑了一瞬，终究停在门槛三步之外。'.repeat(
    2,
  );

function makeExemplarItem(over: Record<string, unknown> = {}) {
  return {
    id: 'ex-01',
    sceneType: 'opening_hook',
    title: '雨夜檐灯开篇',
    excerptText: SAMPLE_EXCERPT,
    charCount: SAMPLE_EXCERPT.length,
    ...over,
  };
}

describe('style-exemplars constants & pure helpers', () => {
  it('defines 6 scene types, 4 density tiers, inline AI limits, and generic noun stopwords', () => {
    expect(STYLE_EXEMPLAR_SCENE_TYPES).toEqual([
      'opening_hook',
      'daily_dialogue',
      'conflict_climax',
      'atmosphere_desc',
      'inner_turn',
      'ending_hook',
    ]);
    expect(STYLE_EXEMPLAR_DENSITY_TIERS).toEqual(['compact', 'standard', 'deep', 'custom']);
    expect(STYLE_EXEMPLAR_DENSITY_PRESETS.deep).toEqual({
      pinnedCount: 4,
      pinnedCharBudget: 8500,
      dynamicCount: 3,
      dynamicCharBudget: 6000,
      totalCharBudget: 14500,
    });
    expect(STYLE_EXEMPLAR_DENSITY_PRESETS.standard.totalCharBudget).toBe(9800);
    expect(STYLE_EXEMPLAR_DENSITY_PRESETS.compact.totalCharBudget).toBe(5600);
    expect(INLINE_AI_EXEMPLAR_MAX_COUNT).toBe(2);
    expect(INLINE_AI_EXEMPLAR_MAX_CHARS).toBe(2400);
    expect(COMMON_GENERIC_NOUN_STOPWORDS.length).toBeGreaterThanOrEqual(70);
    expect(COMMON_GENERIC_NOUN_STOPWORDS).toContain('先生');
    expect(COMMON_GENERIC_NOUN_STOPWORDS).toContain('掌门');
  });

  it('resolves preset and clamped custom density budgets cleanly', () => {
    expect(resolveStyleExemplarBudget('deep')).toEqual(STYLE_EXEMPLAR_DENSITY_PRESETS.deep);
    expect(resolveStyleExemplarBudget('standard')).toEqual(STYLE_EXEMPLAR_DENSITY_PRESETS.standard);
    expect(resolveStyleExemplarBudget('compact')).toEqual(STYLE_EXEMPLAR_DENSITY_PRESETS.compact);

    const custom = resolveStyleExemplarBudget('custom', {
      pinnedCount: 2,
      dynamicCount: 2,
      totalCharBudget: 8000,
    });
    expect(custom).toEqual({
      pinnedCount: 2,
      pinnedCharBudget: 4000,
      dynamicCount: 2,
      dynamicCharBudget: 4000,
      totalCharBudget: 8000,
    });

    const clamped = resolveStyleExemplarBudget('custom', {
      pinnedCount: 99,
      dynamicCount: 0,
      totalCharBudget: 500,
    });
    expect(clamped).toEqual({
      pinnedCount: 5,
      pinnedCharBudget: 1500,
      dynamicCount: 0,
      dynamicCharBudget: 0,
      totalCharBudget: 1500,
    });

    const upperDefault = resolveStyleExemplarBudget('custom', { totalCharBudget: 99999 });
    expect(upperDefault.totalCharBudget).toBe(18000);
    expect(resolveStyleExemplarBudget('custom', {}).totalCharBudget).toBe(14500);
  });

  it('identifies style-only decon dimensions/jobs without modifying DECON_TIERS or DECON_DIMENSIONS', () => {
    expect(DECON_TIERS).toEqual(['coarse', 'fine', 'deep']);
    expect(DECON_DIMENSIONS).toHaveLength(13);
    expect(DECON_STYLE_EXEMPLARS_DIM).toBe('style_exemplars');

    expect(isDeconStyleOnlyDimensions(['style_exemplars'])).toBe(true);
    expect(isDeconStyleOnlyDimensions([])).toBe(false);
    expect(isDeconStyleOnlyDimensions(['style'])).toBe(false);
    expect(isDeconStyleOnlyDimensions(['style_exemplars', 'qidaigan'])).toBe(false);
    expect(isDeconStyleOnlyDimensions(['style_exemplars', 'style'])).toBe(false);

    expect(isDeconStyleOnlyJob({ tier: 'coarse', dimensions: ['style_exemplars'] })).toBe(true);
    expect(isDeconStyleOnlyJob({ dimensions: ['style_exemplars'] })).toBe(true);
    expect(isDeconStyleOnlyJob({ tier: 'fine', dimensions: ['style_exemplars'] })).toBe(false);
    expect(isDeconStyleOnlyJob({ tier: 'coarse', dimensions: ['style'] })).toBe(false);
    expect(isDeconStyleOnlyJob(null)).toBe(false);
  });

  it('evaluates active library, abstract-style muting, and style establishment', () => {
    const activeLib = {
      enabled: true,
      muteAbstractStyleRules: true,
      exemplars: [{ excluded: false, excerptText: SAMPLE_EXCERPT }],
    };
    expect(isStyleExemplarLibraryActive(activeLib)).toBe(true);
    expect(shouldMuteAbstractStyleRules(activeLib)).toBe(true);

    expect(shouldMuteAbstractStyleRules({ ...activeLib, muteAbstractStyleRules: false })).toBe(
      false,
    );
    expect(isStyleExemplarLibraryActive({ ...activeLib, enabled: false })).toBe(false);
    expect(
      isStyleExemplarLibraryActive({
        ...activeLib,
        exemplars: [{ excluded: true, excerptText: SAMPLE_EXCERPT }],
      }),
    ).toBe(false);
    expect(isStyleExemplarLibraryActive(null)).toBe(false);

    expect(isWritingStyleEstablished(null, undefined, true)).toBe(true);
    expect(isWritingStyleEstablished({ styleConfirmed: false } as never, undefined, true)).toBe(
      true,
    );
    expect(isWritingStyleEstablished({ styleConfirmed: false } as never, undefined, false)).toBe(
      false,
    );
    expect(isWritingStyleEstablished({ styleConfirmed: false } as never, 'some style.md')).toBe(
      false,
    );
  });
});

describe('style-exemplars Zod schemas & closure-decon integration', () => {
  it('applies safe general ratingScope defaults and validates exemplar pack & library', () => {
    const item = styleExemplarItemSchema.parse(makeExemplarItem());
    expect(item.ratingScope).toBe('general');
    expect(item.pinned).toBe(false);
    expect(item.excluded).toBe(false);
    expect(item.origin).toBe('decon_auto');
    expect(item.score).toBe(75);

    expect(() =>
      styleExemplarItemSchema.parse(makeExemplarItem({ excerptText: '太短了' })),
    ).toThrow();

    const pack = deconStyleExemplarPackSchema.parse({
      schemaVersion: 1,
      mode: 'style_only',
      bookTitle: '测试书',
      materialId: 'mat-0123456789ab',
      sourceJobId: 'decon-0123456789ab',
      exemplars: [item],
      sourceProperNouns: [{ term: '白鹿书院', type: 'organization', frequency: 12 }],
      extractedAt: '2026-12-20T00:00:00.000Z',
    });
    expect(pack.ratingScope).toBe('general');

    const payload = deconStylePayloadSchema.parse({
      sections: { stats: 's', excerpt: 'e', appendix: 'a' },
      excerptAnchors: [{ chapterIndex: 0, charStart: 0, charEnd: 100, paraStart: 0, paraEnd: 2 }],
      bookTitle: '测试书',
      materialId: 'mat-0123456789ab',
      exemplarPack: pack,
    });
    expect(payload.exemplarPack?.exemplars).toHaveLength(1);

    const legacyPayload = deconStylePayloadSchema.parse({
      sections: { stats: 's', excerpt: 'e', appendix: 'a' },
      excerptAnchors: [{ chapterIndex: 0, charStart: 0, charEnd: 100, paraStart: 0, paraEnd: 2 }],
      bookTitle: null,
      materialId: 'mat-0123456789ab',
    });
    expect(legacyPayload.exemplarPack).toBeUndefined();

    const lib = projectStyleExemplarLibrarySchema.parse({
      schemaVersion: 1,
      exemplars: [item],
      updatedAt: '2026-12-20T00:00:00.000Z',
    });
    expect(lib.enabled).toBe(true);
    expect(lib.muteAbstractStyleRules).toBe(true);
    expect(lib.densityTier).toBe('deep');
    expect(lib.ratingScope).toBe('general');
    expect(lib.prohibitions).toEqual([]);
    expect(pack.prohibitions).toEqual([]);
    expect(item.craftNote).toBeUndefined();

    const longExcerpt = '甲'.repeat(4200);
    const v2Item = styleExemplarItemSchema.parse(
      makeExemplarItem({
        excerptText: longExcerpt,
        charCount: longExcerpt.length,
        craftNote: '短句推进与停顿反差',
      }),
    );
    expect(v2Item.craftNote).toBe('短句推进与停顿反差');
    const v2Lib = projectStyleExemplarLibrarySchema.parse({
      schemaVersion: 1,
      exemplars: [v2Item],
      prohibitions: ['避免连续使用四字成语堆砌'],
      customBudget: { pinnedCount: 4, dynamicCount: 3 },
      updatedAt: '2026-12-22T00:00:00.000Z',
    });
    expect(v2Lib.prohibitions).toEqual(['避免连续使用四字成语堆砌']);
    expect(v2Lib.customBudget?.totalCharBudget).toBe(14500);
  });

  it('validates IPC load/mutate discriminated requests', () => {
    expect(
      styleExemplarsLoadRequestSchema.parse({ projectPath: '/proj', mode: 'project' }).mode,
    ).toBe('project');
    expect(
      styleExemplarsMutateRequestSchema.parse({
        action: 'bind_from_decon',
        projectPath: '/proj',
        jobId: 'decon-0123456789ab',
        densityTier: 'standard',
      }).action,
    ).toBe('bind_from_decon');
    expect(
      styleExemplarsMutateRequestSchema.parse({
        action: 'pick_material_passage',
        target: 'decon_job',
        jobId: 'decon-0123456789ab',
        materialRef: 'global:mat-0123456789ab',
        chapterIndex: 0,
        paraStart: 1,
        paraEnd: 5,
        sceneType: 'daily_dialogue',
      }).action,
    ).toBe('pick_material_passage');
    expect(
      styleExemplarsMutateRequestSchema.safeParse({
        action: 'bind_from_decon',
        projectPath: '/proj',
        jobId: 'bad-id',
      }).success,
    ).toBe(false);
    expect(
      styleExemplarsMutateRequestSchema.parse({
        action: 'promote_decon_scene',
        projectPath: '/proj',
        jobId: 'decon-0123456789ab',
        unit: 'scene:0',
        sceneType: 'conflict_climax',
        title: '高潮对峙',
        pinned: true,
      }).action,
    ).toBe('promote_decon_scene');
    expect(
      styleExemplarsMutateRequestSchema.safeParse({
        action: 'promote_decon_scene',
        projectPath: '/proj',
        jobId: 'decon-0123456789ab',
        unit: '',
      }).success,
    ).toBe(false);
  });

  it('keeps browser-index zero-Zod for style exemplars and preserves 25 preload top-level keys', () => {
    const constantsSrc = readFileSync(
      resolve(__dirname, '../src/contracts/style-exemplars-constants.ts'),
      'utf8',
    );
    expect(constantsSrc).not.toMatch(/from\s+['"]zod['"]/);
    expect(browserEntry.DECON_STYLE_EXEMPLARS_DIM).toBe('style_exemplars');
    expect(browserEntry.STYLE_EXEMPLAR_SCENE_TYPES).toHaveLength(6);
    expect(typeof browserEntry.isDeconStyleOnlyJob).toBe('function');
    expect('styleExemplarItemSchema' in browserEntry).toBe(false);
    expect('projectStyleExemplarLibrarySchema' in browserEntry).toBe(false);

    expect(PRELOAD_TOP_LEVEL_KEYS.length).toBe(25);
    expect(PRELOAD_TOP_LEVEL_KEYS.length).toBeLessThanOrEqual(PRELOAD_MAX_TOP_LEVEL_KEYS);
    expect(getIpcChannelPolicy('style-exemplars:load')).toMatchObject({
      channel: 'style-exemplars:load',
      domain: 'writing-rules',
      risk: 'read',
      sandboxPolicy: 'allow',
    });
    expect(getIpcChannelPolicy('style-exemplars:mutate')).toMatchObject({
      channel: 'style-exemplars:mutate',
      domain: 'writing-rules',
      risk: 'write',
      sandboxPolicy: 'deny-showcase-write',
    });
  });
});
