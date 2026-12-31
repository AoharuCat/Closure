/**
 * creative_brief_update shell handler tests (Story 8.6 R2, design D2 / §3.1).
 *
 * Mirror assetCardsHandlers.test.ts / curveHandlers.test.ts：partial merge 语义
 * （undefined 不覆盖 / rawRequirement 保真与 '' 兜底 / defaults 补齐）、safeParse 拒坏值
 * （本次 updates 坏值 vs 盘上既有坏数据两态）、field_patch envelope 形态、autoApply 双档
 * （onFieldEdited 直落 vs envelope 人审）+ locked 拒降级（提议不丢）、genre_tags/world_constitution
 * 领地字段忽略 + 路由提示（防双写通道；e9-followup D-B1 后 commitments 已入 allowlist——
 * merge 三态 + 零路由提示）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@closure/storage-engine/db', () => ({
  closeDb: () => undefined,
  getDb: () => {
    throw new Error('pure projection test has no DB');
  },
}));

// loadProject / onFieldEdited are imported dynamically inside the handler; mock
// at top level and control per-test via vi.mocked. Default loadProject = a valid
// project doc with NO creative_brief field（absent → rawRequirement:'' 兜底是正确基底）；
// default onFieldEdited = a successful agent landing（autoApply 档）。
vi.mock('../main/sync', () => ({
  loadProject: vi.fn(() => ({ meta: { name: 'P' }, storyboard: { shots: [] } })),
  onFieldEdited: vi.fn(() => ({ syncEvent: { id: 'evt' }, staleFields: [] })),
}));

vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn: vi.fn() }) }));

import { loadProject, onFieldEdited } from '../main/sync';
import { projectDocumentSchema } from '@closure/shared-contracts';
import {
  creativeBriefUpdateHandler,
  sanitizeCreativeBriefForReadContext,
} from '../main/ipc/toolHandlers/creativeBriefHandlers';

const ctx = (params: Record<string, unknown>) => ({
  params,
  projectDir: '/proj',
  sessionId: 's1',
  abort: new AbortController().signal,
});

/** Full-params variant（autoApply 档测试用）. */
const ctxParams = (params: Record<string, unknown>) => ({
  params,
  projectDir: '/proj',
  sessionId: 's1',
  abort: new AbortController().signal,
});

const ABSENT_DOC = { meta: { name: 'P' }, storyboard: { shots: [] } };

const EXISTING_BRIEF = {
  rawRequirement: '一个群岛世界的复仇故事',
  genre: '奇幻',
  tone: '冷峻',
};

describe('creativeBriefUpdateHandler partial merge（suggest 档 field_patch 路径）', () => {
  beforeEach(() => {
    vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
    // mockReset restores the vi.fn(impl) factory default（成功 agent landing）——
    // 前一测试的 throwing mockImplementation 不得泄漏。
    vi.mocked(onFieldEdited).mockReset();
  });

  it('params null / undefined → 友好 skip 不 throw（CR-008 never-throws 头部归一守卫）', async () => {
    for (const badParams of [null, undefined]) {
      const res = await creativeBriefUpdateHandler({
        params: badParams as any,
        projectDir: '/proj',
        sessionId: 's1',
        abort: new AbortController().signal,
      });
      expect(res.output).toContain('已跳过');
      expect(res.metadata).toBeUndefined();
    }
  });

  it('absent creative_brief（新项目）→ rawRequirement "" 兜底起步 + defaults 补齐，产 field_patch envelope', async () => {
    const res = await creativeBriefUpdateHandler(
      ctx({
        updates: { rawRequirement: '我想写一个关于记忆商人的故事', tone: '温柔而哀伤' },
      }),
    );
    expect(res.metadata).toBeDefined();
    expect(res.metadata?.type).toBe('field_patch');
    expect(res.metadata?.field).toBe('creative_brief');
    expect(res.metadata?.action).toBe('set');
    const data = res.metadata?.data as Record<string, unknown>;
    expect(data.rawRequirement).toBe('我想写一个关于记忆商人的故事');
    expect(data.tone).toBe('温柔而哀伤');
    // schema defaults 补齐（envelope data 是 schema-validated 输出）。
    expect(data.taboos).toEqual([]);
    expect(data.userConstraints).toEqual([]);
    expect(data.genre_tags).toEqual([]);
  });

  it('undefined 字段不覆盖——updates 只给 tone 时既有 genre / rawRequirement 原样保留', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      creative_brief: EXISTING_BRIEF,
    } as any);
    const res = await creativeBriefUpdateHandler(ctx({ updates: { tone: '热血' } }));
    const data = res.metadata?.data as Record<string, unknown>;
    expect(data.tone).toBe('热血');
    expect(data.genre).toBe('奇幻');
    expect(data.rawRequirement).toBe('一个群岛世界的复仇故事');
  });

  it('CR-005：trim 后空串视为未提供——rawRequirement/theme 空串不清空既有值（防静默丢灵感原文）', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      creative_brief: EXISTING_BRIEF,
    } as any);
    const res = await creativeBriefUpdateHandler(
      ctx({
        updates: { rawRequirement: '', theme: '   ', tone: '热血' },
      }),
    );
    const data = res.metadata?.data as Record<string, unknown>;
    // 空串 / 纯空白串不覆盖（视为未提供）——灵感原文与既有 theme 保留。
    expect(data.rawRequirement).toBe('一个群岛世界的复仇故事');
    expect(data.theme).toBeUndefined();
    expect(data.tone).toBe('热血');
  });

  it('CR-005 数组语义不变：显式 [] = 合法清空列表（taboos 清空保留，非空数组照常覆盖）', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      creative_brief: { ...EXISTING_BRIEF, taboos: ['虐主'], userConstraints: ['每章 3000 字'] },
    } as any);
    const res = await creativeBriefUpdateHandler(
      ctx({ updates: { taboos: [], userConstraints: ['每章 5000 字'] } }),
    );
    const data = res.metadata?.data as Record<string, unknown>;
    expect(data.taboos).toEqual([]); // 显式空数组 = intentional clear（CR-005 只拦空**串**）
    expect(data.userConstraints).toEqual(['每章 5000 字']);
  });

  it('既有 rawRequirement 非 string（手改坏形态）→ 兜底 "" 不吞异常值进 required 字段', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      creative_brief: { rawRequirement: 42, genre: '科幻' },
    } as any);
    const res = await creativeBriefUpdateHandler(ctx({ updates: { tone: '紧张' } }));
    const data = res.metadata?.data as Record<string, unknown>;
    expect(data.rawRequirement).toBe('');
    expect(data.genre).toBe('科幻');
  });

  it('world_constitution 仍是 genre_contract_update 领地——忽略 + 路由提示；genre_tags 已入 allowlist 正常写入', async () => {
    // 只有 world_constitution = 无可更新字段 → skip + 提示走 genre_contract_update。
    const resOnlyWorld = await creativeBriefUpdateHandler(
      ctx({ updates: { world_constitution: ['绝无重生'] } }),
    );
    expect(resOnlyWorld.metadata).toBeUndefined();
    expect(resOnlyWorld.output).toContain('已跳过');
    expect(resOnlyWorld.output).toContain('genre_contract_update');

    // genre_tags 已入本工具 allowlist（Wave U3 对齐 PreWriteReadinessValve）→ 正常合并落入 field_patch，零路由提示。
    const resTags = await creativeBriefUpdateHandler(
      ctx({ updates: { genre_tags: ['仙侠', '热血'] } }),
    );
    expect(resTags.metadata?.type).toBe('field_patch');
    expect((resTags.metadata?.data as Record<string, unknown>).genre_tags).toEqual([
      '仙侠',
      '热血',
    ]);
    expect(resTags.output).not.toContain('genre_contract_update');

    // 混入合法字段 + world_constitution → 合法字段照常 merge，world_constitution 被忽略且输出有路由提示。
    const res2 = await creativeBriefUpdateHandler(
      ctx({
        updates: { tone: '轻松', genre_tags: ['都市奇幻'], world_constitution: ['绝无重生'] },
      }),
    );
    const data = res2.metadata?.data as Record<string, unknown>;
    expect(data.tone).toBe('轻松');
    expect(data.genre_tags).toEqual(['都市奇幻']);
    expect(data.world_constitution).toBeUndefined(); // 领地字段未写入（世界规则种子归 genre_contract_update）
    expect(res2.output).toContain('genre_contract_update');
  });

  it('D-B1：commitments 已入本工具 allowlist——merge 生效且零路由提示', async () => {
    const res = await creativeBriefUpdateHandler(
      ctx({
        updates: { tone: '轻松', commitments: [{ type: '爽点底线', content: '每三章一个打脸' }] },
      }),
    );
    const data = res.metadata?.data as Record<string, unknown>;
    expect(data.tone).toBe('轻松');
    expect(data.commitments).toEqual([{ type: '爽点底线', content: '每三章一个打脸' }]);
    expect(res.output).not.toContain('genre_contract_update');
    expect(res.output).not.toContain('领地');
  });

  it('D-B1 commitments 三态：既有保留（undefined 不覆盖）/ 显式 [] 合法清空 / 坏条目 safeParse 拒', async () => {
    // 既有 commitments + updates 不带该字段 → 原样保留（字段级 undefined 不覆盖）。
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      creative_brief: { ...EXISTING_BRIEF, commitments: [{ type: 'HE', content: '大团圆' }] },
    } as any);
    const r1 = await creativeBriefUpdateHandler(ctx({ updates: { tone: '热血' } }));
    expect((r1.metadata?.data as Record<string, unknown>).commitments).toEqual([
      { type: 'HE', content: '大团圆' },
    ]);

    // 显式 [] = 合法清空（CR-005 只拦空串，数组不受影响——mirror genre 通道 intentional clear）。
    const r2 = await creativeBriefUpdateHandler(ctx({ updates: { commitments: [] } }));
    expect((r2.metadata?.data as Record<string, unknown>).commitments).toEqual([]);

    // 全垃圾（条目缺 content）→ safeParse 拒 + 指认本次更新。
    const r3 = await creativeBriefUpdateHandler(
      ctx({
        updates: { commitments: [{ type: '缺content' }] },
      }),
    );
    expect(r3.metadata).toBeUndefined();
    expect(r3.output).toContain('被拒');
    expect(r3.output).toContain('本次更新');
  });

  it('updates 空对象 / 非 updates 键 → 友好 skip 不产零变更 patch（P16 mirror）', async () => {
    for (const params of [{ updates: {} }, { foo: 1 }, {}]) {
      const res = await creativeBriefUpdateHandler(ctx(params));
      expect(res.metadata).toBeUndefined();
      expect(res.output).toContain('已跳过');
    }
  });

  it('本次 updates 坏值（taboos 非数组 / structure_pattern 非法枚举）→ safeParse 拒 + 指认 this update', async () => {
    const res1 = await creativeBriefUpdateHandler(ctx({ updates: { taboos: 42 } }));
    expect(res1.metadata).toBeUndefined();
    expect(res1.output).toContain('被拒');
    expect(res1.output).toContain('本次更新');

    const res2 = await creativeBriefUpdateHandler(
      ctx({ updates: { structure_pattern: 'bogus-pattern' } }),
    );
    expect(res2.metadata).toBeUndefined();
    expect(res2.output).toContain('被拒');
    expect(res2.output).toContain('本次更新');
  });

  it('盘上既有坏数据（genre_tags 坏形态）→ safeParse 拒 + 指认 on disk（须先手修项目设定文件）', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      creative_brief: { rawRequirement: 'x', genre_tags: 'not-an-array' },
    } as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await creativeBriefUpdateHandler(ctx({ updates: { tone: '紧张' } }));
    warn.mockRestore();
    expect(res.metadata).toBeUndefined();
    expect(res.output).toContain('被拒');
    expect(res.output).toContain('请先修复项目设定文件');
  });

  it('creative_brief 字段整体非对象 → corrupt 拒（不向空基底 merge 覆盖真实不可读数据）', async () => {
    vi.mocked(loadProject).mockReturnValue({ ...ABSENT_DOC, creative_brief: 'garbage' } as any);
    const res = await creativeBriefUpdateHandler(ctx({ updates: { tone: '紧张' } }));
    expect(res.metadata).toBeUndefined();
    expect(res.output).toContain('被拒');
    expect(res.output).toContain('形态坏');
  });

  it('loadProject 返 null（整文档 corrupt/missing）→ 拒', async () => {
    vi.mocked(loadProject).mockReturnValue(null);
    const res = await creativeBriefUpdateHandler(ctx({ updates: { tone: '紧张' } }));
    expect(res.metadata).toBeUndefined();
    expect(res.output).toContain('被拒');
    expect(res.output).toContain('无法读取');
  });

  it('suggest 档不落盘——onFieldEdited 零调用 + 输出说人话（呈给作者采纳句式）', async () => {
    const res = await creativeBriefUpdateHandler(ctx({ updates: { tone: '热血' } }));
    expect(onFieldEdited).not.toHaveBeenCalled();
    expect(res.output).toContain('由作者决定是否采纳');
  });
});

// ── autoApply 双档（mirror assetCardsHandlers WP-D）──
describe('creativeBriefUpdateHandler autoApply 双档', () => {
  beforeEach(() => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      creative_brief: EXISTING_BRIEF,
    } as any);
    vi.mocked(onFieldEdited).mockReset();
  });

  it('creativeBriefUpdateHandler: model flags and claimed authority never grant a formal write', async () => {
    const res = await creativeBriefUpdateHandler({
      params: {
        ...{ updates: { tone: 'Changed' } },
        autoApply: true,
        selfReviewConfirmed: true,
        source: 'user',
        workbenchAuthority: { state: 'execution' },
      },
      projectDir: '/proj',
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(onFieldEdited).not.toHaveBeenCalled();
    expect(res.metadata).toMatchObject({
      ok: false,
      applied: false,
      type: 'workbench-effect-refused',
    });
    expect(res.metadata?.type).not.toBe('field_patch');
    expect(res.effectEvidence).toBeUndefined();
  });

  it('显式 autoApply=false → envelope 路径不变 + 不落盘（backward compat 显式档）', async () => {
    const res = await creativeBriefUpdateHandler(
      ctxParams({ autoApply: false, updates: { tone: '热血' } }),
    );
    expect(onFieldEdited).not.toHaveBeenCalled();
    expect(res.metadata?.type).toBe('field_patch');
    expect(res.metadata?.field).toBe('creative_brief');
  });
});

describe('creativeBriefUpdateHandler Wave 8 P0-02 商业卖点与预留 V3 字段放行', () => {
  beforeEach(() => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      creative_brief: EXISTING_BRIEF,
    } as any);
    vi.mocked(onFieldEdited).mockReset();
  });

  it('放行 core_selling_point / reader_desire_substitute / primary_plot_modes 写入与保真', async () => {
    const res = await creativeBriefUpdateHandler(
      ctx({
        updates: {
          core_selling_point: '废柴杂役觉醒古剑碑，三招越阶斩天骄',
          reader_desire_substitute: '隐忍反杀与人前显圣的极致爽感',
          primary_plot_modes: ['升级打脸', '秘境夺宝', '身份掉马'],
        },
      }),
    );
    expect(res.metadata?.type).toBe('field_patch');
    const data = res.metadata?.data as Record<string, unknown>;
    expect(data.core_selling_point).toBe('废柴杂役觉醒古剑碑，三招越阶斩天骄');
    expect(data.reader_desire_substitute).toBe('隐忍反杀与人前显圣的极致爽感');
    expect(data.primary_plot_modes).toEqual(['升级打脸', '秘境夺宝', '身份掉马']);
    // 原有字段保留
    expect(data.genre).toBe('奇幻');
    expect(data.rawRequirement).toBe('一个群岛世界的复仇故事');
  });

  it('放行并保真预留可选字段 structure_strictness 与 plot_ruler_profile，同时拦截非法值', async () => {
    const okRes = await creativeBriefUpdateHandler(
      ctx({
        updates: {
          structure_strictness: 'balanced_organic',
          plot_ruler_profile: { presetId: 'xianxia-growth', payoffIntervalRange: [2, 5] },
        },
      }),
    );
    expect(okRes.metadata?.type).toBe('field_patch');
    const data = okRes.metadata?.data as Record<string, unknown>;
    expect(data.structure_strictness).toBe('balanced_organic');
    expect(data.plot_ruler_profile).toEqual({
      presetId: 'xianxia-growth',
      payoffIntervalRange: [2, 5],
    });

    // M-1 回归：通过真源 projectDocumentSchema.parse 落盘/读盘循环不静默剥离
    const roundTripped = projectDocumentSchema.parse({
      meta: {
        id: 'p-m1',
        name: 'P',
        version: 1,
        type: 'novel',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
      storyboard: { shots: [] },
      creative_brief: data,
    });
    expect(roundTripped.creative_brief?.structure_strictness).toBe('balanced_organic');
    expect(roundTripped.creative_brief?.plot_ruler_profile).toEqual({
      presetId: 'xianxia-growth',
      payoffIntervalRange: [2, 5],
    });

    const badStrictness = await creativeBriefUpdateHandler(
      ctx({
        updates: { structure_strictness: 'ultra_rigid_invalid' },
      }),
    );
    expect(badStrictness.metadata).toBeUndefined();
    expect(badStrictness.output).toContain('被拒');
    expect(badStrictness.output).toContain('本次更新');

    const badModes = await creativeBriefUpdateHandler(
      ctx({
        updates: { primary_plot_modes: 'not-an-array' },
      }),
    );
    expect(badModes.metadata).toBeUndefined();
    expect(badModes.output).toContain('被拒');
    expect(badModes.output).toContain('本次更新');
  });
});

describe('creativeBriefUpdateHandler author_taste_profile & commitment_revisions (Wave 1B)', () => {
  beforeEach(() => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      creative_brief: EXISTING_BRIEF,
    } as any);
    vi.mocked(onFieldEdited).mockReset();
  });

  it('allows author_taste_profile and commitment_revisions updates and partial-merges profile fields', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      creative_brief: {
        ...EXISTING_BRIEF,
        author_taste_profile: {
          writingOrientation: 'living_human_default',
          originDrive: '想看废墟里生辩政治伦理',
          bridgePreference: 'balanced',
          dualClimaxDefaultStrategy: 'undecided',
          obsessions: [
            {
              id: 'obs-gen',
              kind: 'philosophical_digression',
              title: '废墟辩论',
              motive: '保留冷峻思辨',
              cadence: 'opportunistic_treat',
              confidence: 'author_confirmed',
              ratingScope: 'general',
            },
          ],
          structuredTaboos: [],
        },
      },
    } as any);

    const res = await creativeBriefUpdateHandler(
      ctx({
        updates: {
          author_taste_profile: { writingOrientation: 'expressive' },
          commitment_revisions: [
            {
              id: 'rev-1',
              supersedesCommitmentId: 'c-1',
              content: '改为冷冽克制的群像收束',
              reason: '写到第二卷发现更契合主题',
            },
          ],
        },
      }),
    );
    expect(res.metadata?.type).toBe('field_patch');
    const data = res.metadata?.data as Record<string, any>;
    expect(data.author_taste_profile.writingOrientation).toBe('expressive');
    expect(data.author_taste_profile.originDrive).toBe('想看废墟里生辩政治伦理');
    expect(data.author_taste_profile.obsessions).toHaveLength(1);
    expect(data.commitment_revisions).toHaveLength(1);
  });

  it('blocks adult_only author_taste_profile/taboo writes on !allowAdult track', async () => {
    const blockedFlag = await creativeBriefUpdateHandler(
      ctx({
        updates: {
          author_taste_profile: {
            obsessions: [
              {
                id: 'obs-adult',
                kind: 'sensory_object_gaze',
                title: '私密偏好',
                motive: '测试拦截',
                cadence: 'signature_constant',
                confidence: 'author_confirmed',
                ratingScope: 'adult_only',
              },
            ],
          },
        },
      }),
    );
    expect((blockedFlag as { isError?: boolean }).isError).toBe(true);
    expect(blockedFlag.metadata?.ok).toBe(false);
    expect(blockedFlag.metadata?.applied).toBe(false);
    expect(blockedFlag.metadata?.reason).toBe('dual-track-isolated');

    const blockedWord = await creativeBriefUpdateHandler(
      ctx({
        updates: {
          author_taste_profile: {
            structuredTaboos: [
              {
                id: 'tab-adult',
                title: 'R18 禁区',
                description: 'NSFW 内容说明',
                ratingScope: 'general',
                enforcement: 'hard_on_endorsement',
              },
            ],
          },
        },
      }),
    );
    expect((blockedWord as { isError?: boolean }).isError).toBe(true);
    expect(blockedWord.metadata?.ok).toBe(false);
    expect(blockedWord.metadata?.applied).toBe(false);
    expect(blockedWord.metadata?.reason).toBe('dual-track-isolated');
  });

  it('silently strips adult_only obsessions/structuredTaboos on !allowAdult readback and strips author-plan fields outside author POV', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      creative_brief: {
        ...EXISTING_BRIEF,
        core_selling_point: '秘密卖点',
        author_taste_profile: {
          writingOrientation: 'living_human_default',
          originDrive: '驱动',
          bridgePreference: 'balanced',
          dualClimaxDefaultStrategy: 'undecided',
          obsessions: [
            {
              id: 'obs-gen',
              kind: 'character_favoritism_comedy',
              title: '毕爵士犯傻',
              motive: '可爱反差',
              cadence: 'opportunistic_treat',
              confidence: 'author_confirmed',
              ratingScope: 'general',
            },
            {
              id: 'obs-hidden',
              kind: 'relationship_afterglow',
              title: '隐藏偏好',
              motive: '成人轨专用',
              cadence: 'pinned_climax',
              confidence: 'author_confirmed',
              ratingScope: 'adult_only',
            },
          ],
          structuredTaboos: [
            {
              id: 'tab-gen',
              title: '不圣母',
              description: '不原谅仇敌',
              ratingScope: 'general',
              enforcement: 'hard_on_endorsement',
            },
            {
              id: 'tab-hidden',
              title: '隐藏毒点',
              description: '成人轨专用',
              ratingScope: 'adult_only',
              enforcement: 'hard_on_endorsement',
            },
          ],
        },
        commitment_revisions: [
          { id: 'r-gen', content: '常规修正', reason: '节奏优化', ratingScope: 'general' },
          { id: 'r-hidden', content: '隐藏修正', reason: '成人轨专用', ratingScope: 'adult_only' },
        ],
      },
    } as any);

    const res = await creativeBriefUpdateHandler(ctx({ updates: { tone: '热血' } }));
    const data = res.metadata?.data as Record<string, any>;
    expect(data.author_taste_profile.obsessions.map((i: any) => i.id)).toEqual(['obs-gen']);
    expect(data.author_taste_profile.structuredTaboos.map((i: any) => i.id)).toEqual(['tab-gen']);
    expect(data.commitment_revisions.map((i: any) => i.id)).toEqual(['r-gen']);
    expect(JSON.stringify(data)).not.toContain('obs-hidden');
    expect(JSON.stringify(data)).not.toContain('tab-hidden');
    expect(JSON.stringify(data)).not.toContain('r-hidden');

    const readerView = sanitizeCreativeBriefForReadContext(data, {
      allowAdult: true,
      readContext: { h: { kind: 'unbounded' }, pov: { kind: 'reader' } } as any,
    });
    expect(readerView.author_taste_profile).toBeUndefined();
    expect(readerView.commitment_revisions).toBeUndefined();
    expect(readerView.core_selling_point).toBeUndefined();
    expect(readerView.tone).toBe('热血');
  });
});
