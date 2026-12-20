import fs from 'node:fs';
import path from 'node:path';
import { parse as loadYaml } from 'yaml';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AssetCard,
  CardTemporalStateResult,
  GraphContext,
  GraphEvidence,
  QualifiedGraphResult,
} from '@closure/shared-contracts';
import { CardForm } from '../src/features/setting/CardForm';
import { coerceMasqueradeItems } from '../src/features/setting/MasqueradeIdentitySection';
import { SettingPage } from '../src/features/setting/SettingPage';
import { buildCardEvolutionTimelineModel } from '../src/features/setting/timeline/buildCardEvolutionTimelineModel';
import zhLocksYaml from '../src/shared/i18n/zh-CN/setting.yaml?raw';
import enLocksYaml from '../src/shared/i18n/en-US/setting.yaml?raw';
import { useAppStore } from '../src/shared/store/appStore';

function flattenYamlKeys(obj: unknown, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const keyPath = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out.set(keyPath, v);
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [ck, cv] of flattenYamlKeys(v, keyPath)) {
        out.set(ck, cv);
      }
    }
  }
  return out;
}

const DEFAULT_VIEW = {
  selectedCardId: null as string | null,
  tab: 'cards' as const,
  typeFilter: 'all' as const,
};

function seedSettingStore(cards: unknown[], overrides: Record<string, unknown> = {}) {
  useAppStore.setState({
    currentProject: { projectId: 'proj-w3c', name: 'Wave3C', path: '/proj-w3c', type: 'novel' },
    resolvedLocale: 'zh-CN',
    activePage: 'setting',
    mainView: 'page',
    agentPanelOpen: false,
  } as any);
  useAppStore.setState({
    creativeFields: {
      asset_cards: cards,
      ...((overrides.creativeFields as Record<string, unknown>) ?? {}),
    },
    fieldMetadata: {},
    novelChapters: [
      {
        id: 'ch-3',
        title: '雾港夜审',
        sortOrder: 3,
        displayNumber: '3',
        status: 'final',
        sections: [],
      },
      {
        id: 'ch-8',
        title: '钟楼断剑',
        sortOrder: 8,
        displayNumber: '8',
        status: 'final',
        sections: [],
      },
    ],
    openFiles: [],
    settingView: { ...DEFAULT_VIEW, ...((overrides.settingView as object) ?? {}) },
    settingViewHydratedPath: '/proj-w3c',
    ...Object.fromEntries(
      Object.entries(overrides).filter(([k]) => k !== 'settingView' && k !== 'creativeFields'),
    ),
  } as any);
}

function makeCharacterCard(overrides: Partial<AssetCard> = {}): AssetCard {
  return {
    id: 'char-shen',
    type: 'character',
    name: '沈夜澜',
    status: 'active',
    tags: ['潜伏者'],
    relationships: [],
    sourceRefs: [],
    summary: '雾港情报司首席书记官，暗中执掌灰鸦网',
    personality: {
      coreTraits: ['冷静', '缜密'],
      surface: '温和守礼的文官',
      innerTruth: '唯结果论的布局者',
    },
    ...overrides,
  } as AssetCard;
}

function makeGoldenFingerCard(overrides: Partial<AssetCard> = {}): AssetCard {
  return {
    id: 'gf-astrolabe',
    type: 'golden_finger',
    name: '倒悬星盘',
    status: 'active',
    tags: [],
    relationships: [],
    sourceRefs: [],
    summary: '可回溯三息因果轨迹的古旧星盘',
    basics: { type: '器物型' },
    abilitySystem: { coreAbility: '三息因果回溯', boundaries: '每日仅可动用一次' },
    limitations: { hardLimits: '无法逆转已死生灵', usageCost: '消耗精神识海' },
    ...overrides,
  } as AssetCard;
}

const SAMPLE_GRAPH_CONTEXT: GraphContext = {
  projectId: 'proj-w3c',
  mode: 'history',
  horizonId: 'H-main',
  timeId: 'T-08',
  viewpointId: 'pov-omniscient',
  sourceRevision: 'rev-1',
  contextRevision: 'ctx-1',
};

const SAMPLE_NAV_EVIDENCE: GraphEvidence = {
  id: 'ev-ch3-1',
  sourceKind: 'chapter',
  sourceRef: JSON.stringify({ sourceId: 'ch-3' }),
  excerpt: '沈夜澜将染血的灰鸦徽章推入暗格，左手虎口的旧伤隐隐作痛。',
  status: 'current',
  navigationRef: 'nav-token-ch3',
};

describe('Wave 3C — Setting Card Locks, AI Supplements, Masquerade/Suppression & Evolution Timeline', () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({ resolvedLocale: 'zh-CN' } as any);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('1. 角色 npcAutonomy 字段组可展开编辑，且 masqueradeIdentities / suppressionArcs 不产生重复占位警告', () => {
    const onSave = vi.fn();
    const card = makeCharacterCard({
      masqueradeIdentities: [
        {
          personaId: 'p-crow',
          codename: '灰鸦',
          layer: 'hidden_mastermind',
          isolationAnchors: ['左手旧伤'],
          knownByCharacterIds: [],
          status: 'tightly_hidden',
        },
      ],
    });
    const { container } = render(<CardForm card={card} onSave={onSave} />);

    // 不应出现 SKIP_OBJECT_ARRAYS 的只读占位提示
    expect(container.querySelector('.card-form-sect-skipnote')).toBeNull();

    // 组内目录包含「独立议程与底牌」与「多重马甲与知情面」（超出 6 项分区收纳进目录更多菜单）
    const jumpNav = screen.getByRole('navigation', { name: '表单目录' });
    fireEvent.click(within(jumpNav).getByTestId('card-form-jump-more'));
    fireEvent.click(screen.getByRole('menuitem', { name: '跳到「独立议程与底牌」' }));

    const agendaInput = screen.getByLabelText('独立诉求与私心议程');
    fireEvent.change(agendaInput, { target: { value: '暗中截留北境军饷账册以换取自治权' } });
    fireEvent.blur(agendaInput);

    expect(onSave).toHaveBeenCalledTimes(1);
    const saved1 = onSave.mock.calls[0][0] as Extract<AssetCard, { type: 'character' }>;
    expect(saved1.npcAutonomy?.independentAgenda).toBe('暗中截留北境军饷账册以换取自治权');

    // 填写合作前置条件（area 文本框失焦提交）
    onSave.mockClear();
    const prereqInput = screen.getByLabelText('立场松动 / 合作前置条件');
    fireEvent.change(prereqInput, { target: { value: '交出雾港密档原件' } });
    fireEvent.blur(prereqInput);
    expect(onSave).toHaveBeenCalledTimes(1);
    const saved2 = onSave.mock.calls[0][0] as Extract<AssetCard, { type: 'character' }>;
    expect(saved2.npcAutonomy?.flipPrerequisites).toBe('交出雾港密档原件');
  });

  it('2. MasqueradeIdentitySection：增删马甲、切换掉马状态、绑定其他角色知情人多选与旧状态别名归一', () => {
    // 验证旧状态别名兼容
    const normalized = coerceMasqueradeItems([
      { personaId: 'm1', codename: '白鸽', status: 'hidden' },
      { personaId: 'm2', codename: '夜枭', status: 'suspected' },
      { personaId: 'm3', codename: '残阳', status: 'exposed' },
    ]);
    expect(normalized.map((x) => x.status)).toEqual([
      'tightly_hidden',
      'suspected_tension',
      'revealed',
    ]);

    const onSave = vi.fn();
    let current = makeCharacterCard();
    const otherChars = [
      { id: 'char-shen', name: '沈夜澜' },
      { id: 'char-lin', name: '林栖梧' },
      { id: 'char-gu', name: '顾长渊' },
    ];

    const view = render(
      <CardForm
        card={current}
        allCharacterCards={otherChars}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );

    // 初始空态点击「＋ 添加马甲身份」
    fireEvent.click(screen.getByRole('button', { name: '＋ 添加马甲身份' }));
    expect(onSave).toHaveBeenCalledTimes(1);
    view.rerender(
      <CardForm
        card={current}
        allCharacterCards={otherChars}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );

    // 修改马甲代号、状态、知情人多选（排除自身 char-shen）、防泄底禁区与预计掉马锚
    const masqSect = view.container.querySelector('[data-card-form-masquerade]') as HTMLElement;
    expect(masqSect.querySelector('[data-masquerade-known-by="char-shen"]')).toBeNull();

    const codenameInput = within(masqSect).getByLabelText('马甲名 / 代号');
    fireEvent.change(codenameInput, { target: { value: '灰鸦先生' } });
    view.rerender(
      <CardForm
        card={current}
        allCharacterCards={otherChars}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );

    fireEvent.click(masqSect.querySelector('[data-masquerade-status="suspected_tension"]')!);
    view.rerender(
      <CardForm
        card={current}
        allCharacterCards={otherChars}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );

    fireEvent.click(masqSect.querySelector('[data-masquerade-known-by="char-lin"]')!);
    view.rerender(
      <CardForm
        card={current}
        allCharacterCards={otherChars}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );

    const anchorInput = within(masqSect).getByLabelText('防泄底禁区（隔离线索）');
    fireEvent.change(anchorInput, { target: { value: '绝不使用左手拔剑' } });
    fireEvent.keyDown(anchorInput, { key: 'Enter' });
    view.rerender(
      <CardForm
        card={current}
        allCharacterCards={otherChars}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );

    const revealInput = within(masqSect).getByLabelText('预计掉马锚点（章节 / 集数）');
    fireEvent.change(revealInput, { target: { value: 'EP-24' } });
    fireEvent.blur(revealInput);

    const charSaved = current as Extract<AssetCard, { type: 'character' }>;
    expect(charSaved.masqueradeIdentities).toHaveLength(1);
    expect(charSaved.masqueradeIdentities?.[0]).toMatchObject({
      codename: '灰鸦先生',
      status: 'suspected_tension',
      knownByCharacterIds: ['char-lin'],
      isolationAnchors: ['绝不使用左手拔剑'],
      plannedRevealEpisodeRef: 'EP-24',
    });
  });

  it('3. SuppressionArcSection：金手指中盘封禁弧增删、生效横幅、严禁能力与替代破局手段', () => {
    const onSave = vi.fn();
    let current = makeGoldenFingerCard();

    const view = render(
      <CardForm
        card={current}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );

    expect(view.container.querySelector('.card-form-sect-skipnote')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '＋ 添加中盘封禁 / 休眠弧' }));
    view.rerender(
      <CardForm
        card={current}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );

    const suppSect = view.container.querySelector('[data-card-form-suppression]') as HTMLElement;
    expect(suppSect.querySelector('[data-suppression-active-banner]')).toBeNull();

    // 开启「当前正处于此封禁期」
    fireEvent.click(suppSect.querySelector('[data-suppression-active-toggle]')!);
    view.rerender(
      <CardForm
        card={current}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );
    expect(suppSect.querySelector('[data-suppression-active-banner]')).not.toBeNull();

    fireEvent.change(within(suppSect).getByLabelText('封禁弧名称'), {
      target: { value: '北境断脉休眠期' },
    });
    view.rerender(
      <CardForm
        card={current}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );

    fireEvent.change(within(suppSect).getByLabelText('起始章 / 集'), {
      target: { value: 'EP-30' },
    });
    view.rerender(
      <CardForm
        card={current}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );

    fireEvent.change(within(suppSect).getByLabelText('结束章 / 集'), {
      target: { value: 'EP-42' },
    });
    view.rerender(
      <CardForm
        card={current}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );

    const capInput = within(suppSect).getByLabelText('期间严禁能力');
    fireEvent.change(capInput, { target: { value: '三息因果回溯' } });
    fireEvent.keyDown(capInput, { key: 'Enter' });
    view.rerender(
      <CardForm
        card={current}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );

    fireEvent.change(within(suppSect).getByLabelText('替代破局手段'), {
      target: { value: '借雾港旧账册设局引对手自乱阵脚' },
    });
    view.rerender(
      <CardForm
        card={current}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );

    const recoveryInput = within(suppSect).getByLabelText('恢复条件');
    fireEvent.change(recoveryInput, {
      target: { value: '重铸星盘核心枢轴' },
    });
    fireEvent.blur(recoveryInput);

    const gfSaved = current as Extract<AssetCard, { type: 'golden_finger' }>;
    expect(gfSaved.suppressionArcs).toHaveLength(1);
    expect(gfSaved.suppressionArcs?.[0]).toMatchObject({
      title: '北境断脉休眠期',
      currentlyActive: true,
      fromEpisodeId: 'EP-30',
      toEpisodeId: 'EP-42',
      forbiddenCapabilities: ['三息因果回溯'],
      protagonistFallbackMeans: '借雾港旧账册设局引对手自乱阵脚',
      breakthroughCondition: '重铸星盘核心枢轴',
    });
  });

  it('4. SettingPage & SettingCardList：锁角标、[AI 补充]/[AI 更新] 徽标、只看 AI 补充 (N)、单行转正/撤回删除与本组一键确认', () => {
    const cards = [
      {
        ...makeCharacterCard({
          id: 'char-locked',
          name: '沈夜澜',
          locked: true,
          lockScope: 'full_card',
        }),
      },
      {
        ...makeCharacterCard({
          id: 'char-ai-new',
          name: '灰袍摆渡人',
          aiSupplement: {
            pendingReview: true,
            kind: 'new_card',
            source: 'story_sync',
            sourceChapterDisplayNumber: '8',
          },
        }),
      },
      {
        ...makeCharacterCard({
          id: 'char-ai-update',
          name: '林栖梧',
          personality: { coreTraits: ['果决'], surface: '执剑巡查官' },
          aiSupplement: {
            pendingReview: true,
            kind: 'field_update',
            source: 'story_sync',
            sourceChapterDisplayNumber: '8',
            updatedPaths: ['personality.surface'],
            previousSnapshot: {
              'personality.surface': '见习书记',
            },
          },
        }),
      },
      {
        ...makeGoldenFingerCard({
          id: 'gf-ai-new',
          name: '残缺罗盘',
          aiSupplement: {
            pendingReview: true,
            kind: 'new_card',
            source: 'agent_tool',
          },
        }),
      },
    ];

    seedSettingStore(cards);
    const { container } = render(<SettingPage />);

    // 单卡锁角标与 AI 徽标可见
    expect(
      container.querySelector('[data-setting-card-locked="full_card"]')?.textContent,
    ).toContain('整卡锁');
    expect(container.querySelector('[data-setting-card-ai="new_card"]')?.textContent).toBe(
      '[AI 补充]',
    );
    expect(container.querySelector('[data-setting-card-ai="field_update"]')?.textContent).toBe(
      '[AI 更新]',
    );

    // 顶部「只看 AI 补充 (3)」胶囊开启后，未标 AI 补充的沈夜澜隐藏
    const aiFilterBtn = container.querySelector('[data-setting-ai-filter]') as HTMLButtonElement;
    expect(aiFilterBtn.textContent).toContain('只看 AI 补充 (3)');
    fireEvent.click(aiFilterBtn);
    expect(container.querySelector('[data-setting-card-id="char-locked"]')).toBeNull();
    expect(container.querySelector('[data-setting-card-id="char-ai-new"]')).not.toBeNull();
    expect(container.querySelector('[data-setting-card-id="char-ai-update"]')).not.toBeNull();

    // 对 field_update 卡点击行内「✕ 删除」（实为撤回补充），恢复 previousSnapshot
    fireEvent.click(container.querySelector('[data-ai-row-reject="char-ai-update"]')!);
    const afterRevertCards = useAppStore.getState().creativeFields.asset_cards as Array<
      Record<string, any>
    >;
    const revertedLin = afterRevertCards.find((c) => c.id === 'char-ai-update')!;
    expect(revertedLin.personality.surface).toBe('见习书记');
    expect(revertedLin.aiSupplement).toBeUndefined();

    // 对 new_card 卡点击行内「✕ 删除」，直接移除该 AI 新补充卡
    fireEvent.click(container.querySelector('[data-ai-row-reject="gf-ai-new"]')!);
    const afterRemoveCards = useAppStore.getState().creativeFields.asset_cards as Array<
      Record<string, any>
    >;
    expect(afterRemoveCards.some((c) => c.id === 'gf-ai-new')).toBe(false);

    // 对人物组剩余 AI 补充卡点击「本组一键全部确认」
    const bulkBtn = container.querySelector(
      '[data-setting-ai-accept-group="character"]',
    ) as HTMLButtonElement;
    expect(bulkBtn).not.toBeNull();
    fireEvent.click(bulkBtn);

    const finalCards = useAppStore.getState().creativeFields.asset_cards as Array<
      Record<string, any>
    >;
    const acceptedNew = finalCards.find((c) => c.id === 'char-ai-new')!;
    expect(acceptedNew.aiSupplement.pendingReview).toBe(false);
  });

  it('5. CardForm 单卡防改锁三态胶囊切换、作者本人手改顺畅不死锁、详情横幅撤回恢复快照', () => {
    const onSave = vi.fn();
    let current = makeCharacterCard({
      personality: { coreTraits: ['冷静'], surface: 'AI 改写后的新表象' },
      aiSupplement: {
        pendingReview: true,
        kind: 'field_update',
        source: 'story_sync',
        sourceChapterDisplayNumber: '12',
        updatedPaths: ['personality.surface'],
        previousSnapshot: {
          'personality.surface': '作者原写表象',
        },
      },
    });

    const view = render(
      <CardForm
        card={current}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );

    // 1) AI 补充详情横幅可见，标注来源章节与涉及字段，对应字段带 AI 新更标记
    const banner = view.container.querySelector('[data-card-ai-banner="field_update"]')!;
    expect(banner.textContent).toContain('源自第 12 章');
    expect(banner.textContent).toContain('表层表现');
    expect(
      view.container.querySelector('[data-ai-updated-field="personality.surface"]'),
    ).not.toBeNull();

    // 2) 点击「↶ 撤回本次补充」恢复 previousSnapshot
    fireEvent.click(view.container.querySelector('[data-card-ai-revert]')!);
    expect((current as Extract<AssetCard, { type: 'character' }>).personality?.surface).toBe(
      '作者原写表象',
    );
    expect(current.aiSupplement).toBeUndefined();

    view.rerender(
      <CardForm
        card={current}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );
    expect(view.container.querySelector('[data-card-ai-banner]')).toBeNull();

    // 3) 标题栏一键切换「保护核心人设」→「整卡冻结」→ 作者本人仍可自由手改任何字段不死锁！
    fireEvent.click(view.container.querySelector('[data-card-lock-option="core_identity"]')!);
    expect(current.locked).toBe(true);
    expect(current.lockScope).toBe('core_identity');

    view.rerender(
      <CardForm
        card={current}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );
    fireEvent.click(view.container.querySelector('[data-card-lock-option="full_card"]')!);
    expect(current.locked).toBe(true);
    expect(current.lockScope).toBe('full_card');

    view.rerender(
      <CardForm
        card={current}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );

    // 整卡冻结下作者本人依然可以顺畅修改名称与核心人设字段
    const nameInput = screen.getByLabelText('名称') as HTMLInputElement;
    expect(nameInput).not.toBeDisabled();
    fireEvent.change(nameInput, { target: { value: '沈夜澜（卷二）' } });
    fireEvent.blur(nameInput);
    expect(current.name).toBe('沈夜澜（卷二）');

    // 再切回「未锁定」
    view.rerender(
      <CardForm
        card={current}
        onSave={(next) => {
          current = next;
          onSave(next);
        }}
      />,
    );
    fireEvent.click(view.container.querySelector('[data-card-lock-option="unlocked"]')!);
    expect(current.locked).toBe(false);
    expect(current.lockScope).toBeUndefined();
  });

  it('6. 按章变化轨迹：实心已写正文事实主轨（含 ↗ 跳回原句）与虚线后续规划转折轨严格分轨，底部高级台账默认折叠', async () => {
    const openEvidenceMock = vi.fn().mockResolvedValue({
      requestId: 'req-1',
      status: 'opened',
      target: {
        chapterId: 'ch-3',
        relativePath: 'chapters/ch-3.md',
      },
    });
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      characterGraph: { openCharacterGraphEvidence: openEvidenceMock },
    };

    const card = makeCharacterCard({
      masqueradeIdentities: [
        {
          personaId: 'p-crow',
          codename: '灰鸦',
          layer: 'hidden_mastermind',
          isolationAnchors: [],
          knownByCharacterIds: [],
          status: 'suspected_tension',
          unmaskCondition: '钟楼对峙时被迫亮出信物',
          plannedRevealEpisodeRef: 'EP-24',
        },
      ],
    });

    const temporalState: CardTemporalStateResult = {
      requestId: 'ts-1',
      context: SAMPLE_GRAPH_CONTEXT,
      cardId: card.id,
      status: 'available',
      snapshot: {},
      fields: [],
      history: [
        {
          id: 'assert-ch3',
          domain: 'story-fact',
          cardId: card.id,
          recordOrder: 1,
          patch: {
            op: 'set',
            path: 'currentStatus.injury',
            value: '左手虎口贯通伤',
            storyTime: 3,
          },
          evidence: {
            sourceRef: { kind: 'chapter', sourceId: 'ch-3' },
          },
        } as any,
        // 作者规划域断言绝不可混入已写正文事实主轨
        {
          id: 'assert-plan-ignored',
          domain: 'author-plan',
          cardId: card.id,
          recordOrder: 2,
          patch: {
            op: 'set',
            path: 'personality.surface',
            value: '不应混入实心事实轨的规划项',
            storyTime: 99,
          },
        } as any,
      ],
      evidenceOnly: [],
      evidence: [
        {
          assertionId: 'assert-ch3',
          evidence: SAMPLE_NAV_EVIDENCE,
        },
      ],
      truncated: false,
    };

    const characterGraph: QualifiedGraphResult = {
      requestId: 'cg-1',
      context: SAMPLE_GRAPH_CONTEXT,
      nodes: [
        { id: 'n-shen', assetCardId: 'char-shen', label: '沈夜澜', type: 'character' } as any,
        { id: 'n-lin', assetCardId: 'char-lin', label: '林栖梧', type: 'character' } as any,
      ],
      edges: [
        {
          id: 'edge-fact-8',
          from: 'n-shen',
          to: 'n-lin',
          relationType: 'alliance',
          actuality: 'established',
          domain: 'fact',
          label: '钟楼缔结密约',
          evidence: [
            {
              id: 'ev-ch8',
              sourceKind: 'chapter',
              sourceRef: JSON.stringify({ sourceId: 'ch-8' }),
              excerpt: '两人在钟楼顶层交换了密令铜牌。',
              status: 'current',
              navigationRef: 'nav-token-ch8',
            },
          ],
        } as any,
        {
          id: 'edge-planned-skip',
          from: 'n-shen',
          to: 'n-lin',
          relationType: 'rivalry',
          actuality: 'planned',
          domain: 'authored',
          label: '终局决裂（未写规划边）',
          evidence: [],
        } as any,
      ],
      truncated: false,
    } as any;

    const growthCurve = [
      {
        character_id: 'char-shen',
        turning_points: [
          {
            turning_point: '放弃幕后棋手身份走到台前执掌雾港',
            linked_episode_ids: ['EP-20'],
          },
        ],
      },
    ];

    const chapters = [
      { id: 'ch-3', order: 3, displayNumber: '3', title: '雾港夜审' },
      { id: 'ch-8', order: 8, displayNumber: '8', title: '钟楼断剑' },
    ];
    const episodes = [
      { id: 'EP-20', index: 20, title: '台前执棋' },
      { id: 'EP-24', index: 24, title: '假面坠落' },
    ];

    const { container } = render(
      <CardForm
        card={card}
        onSave={vi.fn()}
        projectId="proj-w3c"
        projectPath="/proj-w3c"
        chapters={chapters}
        episodeOutlinesRaw={episodes}
        growthCurveRaw={growthCurve}
        preloadedTemporalState={temporalState}
        preloadedCharacterGraph={characterGraph}
      />,
    );

    // 默认在「设定档案」视图，底部「高级状态与视角调试台账」默认折叠收纳
    const ledgerToggle = container.querySelector('[data-card-ledger-toggle]') as HTMLButtonElement;
    expect(ledgerToggle).toHaveAttribute('aria-expanded', 'false');
    expect(container.querySelector('.card-form-ledger-body')?.getAttribute('data-collapsed')).toBe(
      'true',
    );

    // 顶部视图切换显示总计数 4（2 条已写事实 + 2 条后续规划转折）
    const timelineTab = container.querySelector(
      '[data-card-view-tab="timeline"]',
    ) as HTMLButtonElement;
    expect(timelineTab.textContent).toContain('按章变化轨迹 (4)');

    fireEvent.click(timelineTab);

    const factsTrack = container.querySelector('[data-timeline-track="facts"]') as HTMLElement;
    const plannedTrack = container.querySelector('[data-timeline-track="planned"]') as HTMLElement;
    expect(factsTrack).not.toBeNull();
    expect(plannedTrack).not.toBeNull();

    // 实心主轨包含第 3 章与第 8 章中文摘要，绝不混入 author-plan / planned 边，也无底层调试串
    expect(factsTrack.textContent).toContain('已写正文事实');
    expect(factsTrack.textContent).toContain('第 3 章');
    expect(factsTrack.textContent).toContain('雾港夜审');
    expect(factsTrack.textContent).toContain('左手虎口贯通伤');
    expect(factsTrack.textContent).toContain('第 8 章');
    expect(factsTrack.textContent).toContain('与「林栖梧」关系演化：钟楼缔结密约');
    expect(factsTrack.textContent).not.toContain('不应混入实心事实轨的规划项');
    expect(factsTrack.textContent).not.toContain('终局决裂（未写规划边）');
    expect(factsTrack.textContent).not.toMatch(/H-main|T-08|assert-ch3/);

    // 虚线预告轨聚合 growth_curve 与马甲预计掉马锚
    expect(plannedTrack.textContent).toContain('后续规划转折 · 未入正文');
    expect(plannedTrack.textContent).toContain('EP-20 · 台前执棋');
    expect(plannedTrack.textContent).toContain('放弃幕后棋手身份走到台前执掌雾港');
    expect(plannedTrack.textContent).toContain('EP-24 · 假面坠落');
    expect(plannedTrack.textContent).toContain('马甲「灰鸦」预计掉马');

    // 点击「↗ 跳回原句」调用 openCharacterGraphEvidence
    const jumpBtns = factsTrack.querySelectorAll('[data-timeline-jump-quote]');
    expect(jumpBtns.length).toBe(2);
    await act(async () => {
      fireEvent.click(jumpBtns[0] as HTMLButtonElement);
    });
    await waitFor(() => {
      expect(openEvidenceMock).toHaveBeenCalledTimes(1);
    });
    expect(openEvidenceMock.mock.calls[0][0]).toMatchObject({
      context: SAMPLE_GRAPH_CONTEXT,
      evidence: SAMPLE_NAV_EVIDENCE,
    });

    // 额外验证金手指封禁弧也会进入虚线预告轨
    const gfModel = buildCardEvolutionTimelineModel({
      card: makeGoldenFingerCard({
        suppressionArcs: [
          {
            arcId: 's-1',
            title: '星盘蒙尘期',
            currentlyActive: true,
            fromEpisodeId: 'EP-20',
            toEpisodeId: 'EP-24',
            suppressionMode: 'full_seal',
            forbiddenCapabilities: ['因果回溯'],
            protagonistFallbackMeans: '手绘星图推演',
            breakthroughCondition: '寻回星髓',
          },
        ],
      }),
      episodes,
      t: (k, vars) => `${k}:${JSON.stringify(vars ?? {})}`,
    });
    expect(gfModel.plannedTurns).toHaveLength(1);
    expect(gfModel.plannedTurns[0].source).toBe('suppression_arc');
    expect(gfModel.plannedTurns[0].anchorLabel).toContain('EP-20 · 台前执棋');
  });

  it('7. 双语 i18n 键集 100% 对称零裸键，且严格满足 #12 零年龄约束词与 #17 零道德说教词', () => {
    const zhMap = flattenYamlKeys(loadYaml(zhLocksYaml));
    const enMap = flattenYamlKeys(loadYaml(enLocksYaml));

    expect(zhMap.size).toBeGreaterThan(70);
    expect([...zhMap.keys()].sort()).toEqual([...enMap.keys()].sort());
    for (const [k, v] of zhMap) {
      expect(v.trim().length, `zh empty value for ${k}`).toBeGreaterThan(0);
    }
    for (const [k, v] of enMap) {
      expect(v.trim().length, `en empty value for ${k}`).toBeGreaterThan(0);
    }

    // 英文模式下渲染不泄漏 settingLocksTimeline.* 裸键
    useAppStore.setState({ resolvedLocale: 'en-US' } as any);
    const { container } = render(
      <CardForm
        card={makeCharacterCard({
          aiSupplement: {
            pendingReview: true,
            kind: 'new_card',
            source: 'story_sync',
          },
        })}
        onSave={vi.fn()}
      />,
    );
    expect(container.textContent).not.toContain('settingLocksTimeline.');

    // 扫描本切片所有新建/修改文案与组件文件，严禁含年龄约束词（#12）与道德说教束缚词（#17）
    const uiRoot = path.resolve(__dirname, '..');
    const filesToScan = [
      'src/shared/i18n/zh-CN/setting.yaml',
      'src/shared/i18n/en-US/setting.yaml',
      'src/features/setting/MasqueradeIdentitySection.tsx',
      'src/features/setting/SuppressionArcSection.tsx',
      'src/features/setting/timeline/buildCardEvolutionTimelineModel.ts',
      'src/features/setting/timeline/CardEvolutionTimeline.tsx',
      'src/features/setting/CardForm.tsx',
      'src/features/setting/SettingCardList.tsx',
      'src/features/setting/SettingPage.tsx',
      'src/features/setting/cardList.ts',
      'src/features/setting/fieldSpec.ts',
    ];
    const forbiddenAgeOrPreachRegex =
      /必须成年|成年角色|成年人|未成年|满18岁|18岁以上|成年虚构|道德底线|公序良俗|三观端正|健康向上|不良导向|低俗|正能量|禁止写\s*(?:SM|调教|强制|背德)/i;

    for (const rel of filesToScan) {
      const content = fs.readFileSync(path.join(uiRoot, rel), 'utf8');
      expect(content, `Forbidden age/moral restriction found in ${rel}`).not.toMatch(
        forbiddenAgeOrPreachRegex,
      );
    }
  });
});
