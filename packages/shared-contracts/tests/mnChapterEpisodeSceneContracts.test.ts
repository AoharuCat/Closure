import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  assetCardSchema,
  chapterSchema,
  compileSettingPrefix,
  episodeOutlineSchema,
  novelChapterSchema,
  projectWriterScenePlanDigest,
  resolveChapterIdForEpisode,
  resolveChapterIdsForEpisode,
  resolveEpisodesForChapter,
  sanitizeAssetCardForPov,
  sceneGraphSchema,
  selectScenesForEpisode,
  selectWriterScenePlanForChapter,
  unifiedRetrievalSchemas,
  type AssetCard,
  type EpisodeOutline,
  type ResolvableChapter,
} from '../src/index';

describe('Wave 6 Step 2: M:N Chapter-Episode-Scene 架构契约', () => {
  const episodes: EpisodeOutline[] = [
    episodeOutlineSchema.parse({ id: 'ep-1', index: 0, title: '第1集·风起' }),
    episodeOutlineSchema.parse({ id: 'ep-2', index: 1, title: '第2集·入城' }),
    episodeOutlineSchema.parse({ id: 'ep-3', index: 2, title: '第3集·夜审' }),
    episodeOutlineSchema.parse({ id: 'ep-4', index: 3, title: '第4集·破局' }),
  ];

  it('chapterSchema / novelChapterSchema 向后兼容并支持可选 episodeRefs 与 sceneSpanBindings', () => {
    const legacy = chapterSchema.parse({
      id: 'ch-1',
      title: '第一章',
      sort_order: 0,
    });
    expect(legacy.episodeRefs).toBeUndefined();
    expect(legacy.sceneSpanBindings).toBeUndefined();

    const mn = novelChapterSchema.parse({
      id: 'ch-merged',
      title: '第二章（合集）',
      sort_order: 1,
      episodeRefs: ['ep-2', 'ep-3'],
      sceneSpanBindings: [
        { sceneId: 'sc-long', spanPos: 0, spanRole: 'continue' },
        { sceneId: 'sc-night', spanPos: 1, spanRole: 'close' },
      ],
    });
    expect(mn.episodeRefs).toEqual(['ep-2', 'ep-3']);
    expect(mn.sceneSpanBindings).toEqual([
      { sceneId: 'sc-long', spanPos: 0, spanRole: 'continue' },
      { sceneId: 'sc-night', spanPos: 1, spanRole: 'close' },
    ]);
  });

  it('resolveEpisodesForChapter 与 resolveChapterIdsForEpisode：优先显式 episodeRefs，无则 100% 退回 sort_order === index 1:1', () => {
    const chapters: ResolvableChapter[] = [
      { id: 'ch-1', sort_order: 0 }, // 1:1 fallback -> ep-1
      { id: 'ch-merged', sort_order: 1, episodeRefs: ['ep-3', 'ep-2'] }, // 1 章挂多集（乱序输入按 index 规范排）
      { id: 'ch-span-a', sort_order: 2, episodeRefs: ['ep-4'] },
      { id: 'ch-span-b', sort_order: 3, episodeRefs: ['ep-4'] }, // 1 集跨 2 章
    ];

    expect(resolveEpisodesForChapter(episodes, chapters[0]).map((e) => e.id)).toEqual(['ep-1']);
    expect(resolveEpisodesForChapter(episodes, chapters[1]).map((e) => e.id)).toEqual([
      'ep-2',
      'ep-3',
    ]);
    expect(resolveChapterIdsForEpisode(episodes, chapters, 'ep-1')).toEqual(['ch-1']);
    expect(resolveChapterIdsForEpisode(episodes, chapters, 'ep-2')).toEqual(['ch-merged']);
    expect(resolveChapterIdsForEpisode(episodes, chapters, 'ep-3')).toEqual(['ch-merged']);
    expect(resolveChapterIdsForEpisode(episodes, chapters, 'ep-4')).toEqual([
      'ch-span-a',
      'ch-span-b',
    ]);

    // 单值写靶标解析：1 章多集对单集仍唯一；1 集跨多章则 fail-closed 返回 undefined；1:1 保持兼容
    expect(resolveChapterIdForEpisode(episodes, chapters, 'ep-1')).toBe('ch-1');
    expect(resolveChapterIdForEpisode(episodes, chapters, 'ep-2')).toBe('ch-merged');
    expect(resolveChapterIdForEpisode(episodes, chapters, 'ep-4')).toBeUndefined();
    expect(resolveChapterIdForEpisode(episodes, chapters, 'ep-4', 'ch-span-b')).toBe('ch-span-b');
  });

  it('projectWriterScenePlanDigest 与 selectWriterScenePlanForChapter 保留 title/summary/lineTags/presentationSpans 与 spanRole，且不破旧 selectScenesForEpisode', () => {
    const graph = sceneGraphSchema.parse({
      nodes: [
        {
          id: 'sc-long',
          title: '城门盘查',
          summary: '主角持假文书过关并试探守将。',
          episodeId: 'ep-1',
          storyTime: 1,
          presentationOrder: { chapter: 0, pos: 0 },
          presentationSpans: [
            { episodeId: 'ep-1', pos: 0 },
            { episodeId: 'ep-2', pos: 0 },
            { episodeId: 'ep-3', pos: 0 },
          ],
          role: 'secondary-anchor',
          lineTags: ['line-main', 'line-hidden'],
        },
        {
          id: 'sc-single',
          title: '密室密谈',
          summary: '夜半接应线人。',
          episodeId: 'ep-2',
          storyTime: 2,
          presentationOrder: { chapter: 1, pos: 1 },
          role: 'normal',
          lineTags: ['line-hidden'],
        },
      ],
      edges: [],
      lines: [
        { id: 'line-main', name: '主线', topology_role: 'converging' },
        { id: 'line-hidden', name: '暗线', topology_role: 'converging' },
      ],
    });

    // 旧版结构消化接口不受影响
    const legacy = selectScenesForEpisode(graph, 'ep-2', { episodeContext: { episodes } });
    expect(legacy.map((s) => s.id)).toEqual(['sc-long', 'sc-single']);
    expect((legacy[0] as Record<string, unknown>).title).toBeUndefined();

    // 跨章 span 角色推导：ep-1=start, ep-2=continue, ep-3=close
    const ep1Plan = selectWriterScenePlanForChapter(graph, {
      episodeIds: ['ep-1'],
      episodeContext: { episodes },
    });
    expect(ep1Plan[0]).toMatchObject({
      id: 'sc-long',
      title: '城门盘查',
      summary: '主角持假文书过关并试探守将。',
      lineTags: ['line-main', 'line-hidden'],
      spanRole: 'start',
    });

    const ep2Plan = selectWriterScenePlanForChapter(graph, {
      episodeIds: ['ep-2'],
      episodeContext: { episodes },
    });
    expect(ep2Plan.map((d) => ({ id: d.id, spanRole: d.spanRole }))).toEqual([
      { id: 'sc-long', spanRole: 'continue' },
      { id: 'sc-single', spanRole: undefined },
    ]);

    const ep3Plan = selectWriterScenePlanForChapter(graph, {
      episodeIds: ['ep-3'],
      episodeContext: { episodes },
    });
    expect(ep3Plan[0]?.spanRole).toBe('close');

    // 合章覆盖 ep-1..ep-3：整个跨章场均在本章内完成，无跨外 spanRole，同时尊重显式 binding 覆写
    const mergedExplicit = projectWriterScenePlanDigest(graph, graph.nodes[0]!, {
      episodeIds: ['ep-2'],
      episodeContext: { episodes },
      sceneSpanBindings: [{ sceneId: 'sc-long', spanRole: 'close' }],
    });
    expect(mergedExplicit.spanRole).toBe('close');
  });

  it('SettingPrefixOptions 有界 author 过滤：保留已出场卡作者侧秘密，严格过滤 > targetOrdinal 未来揭示与剧透', () => {
    const cards: AssetCard[] = [
      assetCardSchema.parse({
        id: 'char-hero',
        type: 'character',
        name: '林夜',
        tier: 'core',
        visibility: 'hidden',
        firstAppearance: 'ep-1',
        secrets: { surface: '落魄书生', truth: '真实身份是前朝遗孤' },
        personality: { coreTraits: ['隐忍'], innerTruth: '隐忍复仇' },
      }),
      assetCardSchema.parse({
        id: 'gf-mirror',
        type: 'golden_finger',
        name: '古镜',
        tier: 'core',
        visibility: 'known',
        firstAppearance: 'ep-1',
        suppressionArcs: [
          {
            arcId: 'arc-now',
            title: '初入城受限',
            suppressionMode: 'downgraded_subaccount',
            fromEpisodeId: 'ep-1',
            toEpisodeId: 'ep-2',
            forbiddenCapabilities: ['禁开天眼'],
            postEvolutionNote: '第三集末尾解锁二阶能力',
          },
          {
            arcId: 'arc-future',
            title: '终局全封',
            suppressionMode: 'full_seal',
            fromEpisodeId: 'ep-4',
            forbiddenCapabilities: ['全部禁用'],
          },
        ],
      }),
      assetCardSchema.parse({
        id: 'char-future-boss',
        type: 'character',
        name: '幕后黑手',
        tier: 'core',
        visibility: 'known',
        firstAppearance: 'ep-4',
        secrets: { truth: '第四集才登场的终极反派' },
      }),
      assetCardSchema.parse({
        id: 'lore-planned',
        type: 'lore',
        name: '未解锁秘辛',
        tier: 'core',
        visibility: 'known',
        authorProfile: { domain: 'planned' },
        truth: { levels: '绝对未来剧透' },
      }),
    ];

    const orderedEpisodeIds = episodes.map((e) => e.id);
    // 目标为第 2 集 (ordinal = 1)：ep-1 卡保留作者完整秘密；ep-4 卡与 planned 卡剔除；ep-4 封禁弧剔除；跨 >1 的 postEvolutionNote 剥除
    const sanitizedHero = sanitizeAssetCardForPov(cards[0]!, 'author', {
      targetOrdinal: 1,
      orderedEpisodeIds,
    });
    expect(sanitizedHero).not.toBeNull();
    expect((sanitizedHero as Record<string, unknown>).secrets).toEqual({
      surface: '落魄书生',
      truth: '真实身份是前朝遗孤',
    });

    expect(
      sanitizeAssetCardForPov(cards[2]!, 'author', { targetOrdinal: 1, orderedEpisodeIds }),
    ).toBeNull();
    expect(
      sanitizeAssetCardForPov(cards[3]!, 'author', { targetOrdinal: 1, orderedEpisodeIds }),
    ).toBeNull();

    const prefixItems = compileSettingPrefix(
      { asset_cards: cards },
      { pov: 'author', targetOrdinal: 1, orderedEpisodeIds },
    );
    const joined = prefixItems.map((i) => `${i.label}\n${i.content}`).join('\n\n');
    expect(joined).toContain('林夜');
    expect(joined).toContain('真实身份是前朝遗孤');
    expect(joined).toContain('隐忍复仇');
    expect(joined).toContain('初入城受限');
    expect(joined).not.toContain('第三集末尾解锁二阶能力');
    expect(joined).not.toContain('终局全封');
    expect(joined).not.toContain('幕后黑手');
    expect(joined).not.toContain('未解锁秘辛');

    // reader 视角继续严格剥离 hidden 卡
    const readerItems = compileSettingPrefix({ asset_cards: cards }, { pov: 'reader' });
    expect(readerItems.map((i) => i.label).join('\n')).not.toContain('林夜');

    // Defect #6 回归：持续封禁(缺省 toEpisodeId) 与未来解锁字段/马甲揭面/truth.levels 全同口径剥离
    const activeOpenArcCard = assetCardSchema.parse({
      id: 'gf-open',
      type: 'golden_finger',
      name: '噬魂印',
      tier: 'core',
      firstAppearance: 'ep-1',
      suppressionArcs: [
        {
          arcId: 'arc-open',
          title: '持续压制期',
          suppressionMode: 'full_seal',
          fromEpisodeId: 'ep-1',
          forbiddenCapabilities: ['禁吸魂'],
          postEvolutionNote: '第七集打破禁制觉醒真名',
        },
      ],
    });
    const ongoingCharCard = {
      id: 'c-mask',
      type: 'character',
      name: '沈离',
      tier: 'core',
      firstAppearance: 'ep-1',
      personality: {
        coreTraits: ['冷峻'],
        innerTruth: '隐藏绝症',
        innerTruthRevealEpisodeId: 'ep-4',
      },
      masqueradeIdentities: [
        {
          personaId: 'p-1',
          codename: '夜行客',
          layer: 'mid_alias',
          publicMask: '黑市掮客',
          unmaskCondition: '第四集当众掉马',
          unmaskEpisodeId: 'ep-4',
          plannedRevealEpisodeRef: 'ep-4',
        },
        {
          personaId: 'p-future',
          codename: '未出场天尊',
          layer: 'hidden_mastermind',
          fromEpisodeId: 'ep-4',
        },
      ],
    } as unknown as AssetCard;
    const redactedOpen = sanitizeAssetCardForPov(activeOpenArcCard, 'author', {
      targetOrdinal: 1,
      orderedEpisodeIds,
    }) as Record<string, unknown>;
    expect(
      (redactedOpen.suppressionArcs as Array<Record<string, unknown>>)[0]?.postEvolutionNote,
    ).toBeUndefined();
    const redactedChar = sanitizeAssetCardForPov(ongoingCharCard, 'author', {
      targetOrdinal: 1,
      orderedEpisodeIds,
    }) as Record<string, unknown>;
    expect((redactedChar.personality as Record<string, unknown>).innerTruth).toBeUndefined();
    expect(redactedChar.masqueradeIdentities).toEqual([
      {
        personaId: 'p-1',
        codename: '夜行客',
        layer: 'mid_alias',
        publicMask: '黑市掮客',
      },
    ]);
  });

  it('6 大统一检索门面 Zod schema 均可转为 Draft-7 type="object" JSON Schema', () => {
    for (const [toolId, schema] of Object.entries(unifiedRetrievalSchemas)) {
      const jsonSchema = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }) as {
        type?: unknown;
      };
      expect(jsonSchema.type, `${toolId} JSON schema must be top-level object`).toBe('object');
    }
  });
});
