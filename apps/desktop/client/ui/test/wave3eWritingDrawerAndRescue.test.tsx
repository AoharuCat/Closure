import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const desktopMock = vi.hoisted(() => {
  const api = {
    fs: {
      readFile: vi.fn<(fullPath: string) => Promise<string | null>>(),
      writeFile: vi.fn<(fullPath: string, content: string) => Promise<boolean>>(),
      createEntry: vi.fn<(fullPath: string, isDir: boolean) => Promise<boolean>>(),
    },
    agent: { getAgentSession: vi.fn() },
    chapter: { chapterDerivationStatus: vi.fn() },
    characterGraph: {
      openCharacterGraphEvidence: vi.fn(),
      readCharacterGraphSelectionOptions: vi.fn(),
      selectCharacterGraphContext: vi.fn(),
      readCharacterGraphCharacters: vi.fn(),
      queryCharacterGraph: vi.fn(),
      readCardTemporalState: vi.fn(),
    },
  };
  Object.defineProperty(window, 'closureDesktop', {
    value: api,
    configurable: true,
    writable: true,
  });
  return api;
});

import { WritingPage } from '../src/features/writing/WritingPage';
import {
  computeCharLcsDiff,
  buildLocalAuditRescueResult,
} from '../src/features/writing/AuditRescueDrawer';
import { computeChapterPositionMap } from '../src/features/writing/referenceDrawer/useChapterAlignedReference';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import {
  DEFAULT_WRITING_RULES_CONFIG,
  validateAuditRescueRevision,
  type WritingRulesConfig,
} from '@closure/shared-contracts';

const TEST_PROJECT = {
  projectId: 'proj-wave3e',
  path: '/wave3e-novel',
  name: 'Wave3E Test Novel',
  type: 'novel' as const,
};

function makeChapters() {
  return Array.from({ length: 13 }, (_, idx) => {
    const num = idx + 1;
    return {
      id: `ch-${num}`,
      title: `第${num}章 夜雨暗灯`,
      sortOrder: idx,
      status: 'draft' as const,
      episodeId: `ep-${num}`,
      candidateTitles: [`第${num}章 残烛映雪`, `第${num}章 袖底寒锋`],
      sections: [
        {
          id: `sec-${num}`,
          title: `第${num}章`,
          sortOrder: 0,
          contentFile: `chapters/ch-${num}.md`,
        },
      ],
    };
  });
}

function makeCreativeFields(
  profile: WritingRulesConfig['bookDistributionProfile'] = 'dual_track_hybrid',
) {
  const writingRules: WritingRulesConfig = {
    ...DEFAULT_WRITING_RULES_CONFIG,
    bookDistributionProfile: profile,
    fiveStageStyle: {
      opening: {
        cardId: 'open-1',
        slot: 'opening',
        label: '冷冽悬疑切入',
        isAdultR18Only: false,
        actionDirectives: ['首段直接抛异常感官细节'],
        antiPatterns: [],
        userCustomized: false,
      },
      proseNarrative: {
        cardId: 'prose-1',
        slot: 'proseNarrative',
        label: '电影级冷峻白描',
        isAdultR18Only: false,
        actionDirectives: ['克制形容词堆砌，用动作承载暗流'],
        antiPatterns: [],
        userCustomized: false,
      },
    },
  };

  return {
    writing_rules: writingRules,
    asset_cards: [
      {
        id: 'char-lin',
        name: '林雾',
        cardType: 'character',
        roleType: 'protagonist',
        status: '外门执剑弟子 · 灵脉完好',
        speechStyle: '简短冷淡',
        bottomLine: '绝不出卖同门',
        cardLock: { mode: 'core_identity' },
        masqueradeIdentities: [
          {
            id: 'masq-raven',
            codename: '寒鸦客',
            publicPersona: '戴青铜面具的暗市赏金剑客',
            knownByCharacterRefs: ['char-su'],
            unknownToCharacterRefs: ['char-gu'],
            status: 'exposed',
            plannedRevealEpisodeRef: 'ep-9',
          },
        ],
        temporalStates: [
          { chapter: 3, state: '初入北境暗哨 · 灵脉完好' },
          { chapter: 8, state: '寒潭破境筑基 · 剑骨小成' },
          { chapter: 12, state: '死战受创 · 左臂经脉受损' },
          {
            chapter: '12.5',
            distributionMode: 'internal_unlocked',
            canonMemoryPolicy: 'facts_only_sanitized',
            state: '滚烫喘息交缠一整夜后与苏晚心意彻底互通',
            sanitizedState: '雨夜坦诚心迹，与苏晚确立生死同盟信任',
          },
        ],
      },
      {
        id: 'char-su',
        name: '苏晚',
        cardType: 'character',
        roleType: 'deuteragonist',
        status: '药谷传人',
        cardLock: { mode: 'full_card' },
      },
      {
        id: 'char-gu',
        name: '顾沉',
        cardType: 'character',
        status: '巡夜司统领',
      },
      {
        id: 'gf-mirror',
        name: '玄牝古镜',
        cardType: 'golden_finger',
        summary: '可回溯三息杀机的古铜镜',
        suppressionArcs: [
          {
            id: 'supp-1',
            name: '寒渊禁灵阵封禁',
            reason: '踏入北境禁灵大阵，镜灵陷入沉寂',
            suppressedAtEpisodeRange: '5-7',
            recoveryCondition: '集齐三枚离火晶石破阵',
            currentlyActive: true,
          },
        ],
      },
      {
        id: 'prop-token',
        name: '青鸾玉佩',
        cardType: 'prop',
        summary: '开启旧朝秘库的信物',
      },
    ],
    episode_outlines: Array.from({ length: 13 }, (_, idx) => {
      const epNum = idx + 1;
      return {
        id: `ep-${epNum}`,
        episode_number: epNum,
        title: `第${epNum}章细纲`,
        foreshadowing: epNum === 5 ? ['袖中密信火漆印微裂'] : [],
        payoffs: epNum === 5 ? ['揭晓北境驿站暗桩暗号'] : [],
      };
    }),
    relationship_graph: {
      edges: [
        {
          id: 'rel-lin-su',
          from: 'char-lin',
          to: 'char-su',
          relation: '互相试探',
          summary: '初遇时彼此保留底牌',
          sinceChapter: 1,
          navigationRef: {
            kind: 'chapter-excerpt',
            chapterId: 'ch-1',
          },
          milestones: [
            {
              chapter: 8,
              relation: '并肩破敌',
              summary: '寒潭联手突围，建立初步默契',
            },
            {
              chapter: '12.5',
              distributionMode: 'internal_unlocked',
              canonMemoryPolicy: 'facts_only_sanitized',
              relation: '亲密盟约',
              rawDetail: '衣衫尽褪滚烫紧贴交缠中互通全部秘密',
              sanitizedSummary: '灯下卸下防备，确立双向深度信任盟约',
            },
          ],
        },
        {
          id: 'rel-if-isolated',
          from: 'char-lin',
          to: 'char-gu',
          relation: '平行番外旧识',
          summary: '仅存在于 IF 线',
          sinceChapter: 99,
          milestones: [
            {
              chapter: '4.5',
              distributionMode: 'internal_unlocked',
              canonMemoryPolicy: 'isolated_if_branch',
              relation: 'IF 线宿敌和解',
              rawDetail: '平行世界饮酒释怀',
            },
          ],
        },
      ],
    },
    promise_registry: [
      {
        id: 'prom-1',
        promise: '三年之约归还断剑残片',
        plantedChapter: 2,
        payoffChapter: 10,
        status: 'open',
      },
      {
        id: 'prom-future',
        promise: '第11章才埋下的皇城密诏伏笔',
        plantedChapter: 11,
        payoffChapter: 13,
        status: 'open',
      },
    ],
    world_setting: {
      world_guardrails: {
        rules: [
          {
            id: 'wg-1',
            title: '严禁跨两阶强行逆伐',
            description: '筑基期角色正面对抗金丹必败，只能借阵法脱身',
            severity: 'hard_gate',
            enabled: true,
          },
        ],
      },
    },
  };
}

function collectYamlLeafKeys(obj: unknown, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const nextKey = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out.set(nextKey, v);
    } else if (v && typeof v === 'object') {
      for (const [childK, childV] of collectYamlLeafKeys(v, nextKey)) {
        out.set(childK, childV);
      }
    }
  }
  return out;
}

describe('Wave 3E: WritingReferenceDrawer, ChapterRuleCapsuleBar & AuditRescueDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    useToastStore.setState({ toasts: [] });
    useAppStore.getState().clearManuscriptInspection();

    desktopMock.fs.readFile.mockResolvedValue(null);
    desktopMock.fs.writeFile.mockResolvedValue(true);
    desktopMock.fs.createEntry.mockResolvedValue(true);
    desktopMock.chapter.chapterDerivationStatus.mockResolvedValue({ byChapter: {} });

    const chapters = makeChapters();
    useAppStore.setState({ currentProject: TEST_PROJECT });
    useAppStore.setState({
      currentProject: TEST_PROJECT,
      resolvedLocale: 'zh-CN',
      novelChapters: chapters,
      creativeFields: makeCreativeFields('dual_track_hybrid') as never,
      openFiles: [
        {
          id: 'tab-ch5',
          path: '/wave3e-novel/chapters/ch-5.md',
          name: 'ch-5.md',
          content: '# 第5章 夜雨暗灯\n\n林雾与苏晚、顾沉在驿站汇合。',
          savedContent: '# 第5章 夜雨暗灯\n\n林雾与苏晚、顾沉在驿站汇合。',
          kind: 'text',
        },
        {
          id: 'tab-ch12',
          path: '/wave3e-novel/chapters/ch-12.md',
          name: 'ch-12.md',
          content:
            '# 第12章 夜雨暗灯\n\n窗外雨声渐急，林雾看着苏晚。衣衫尽褪之间两人滚烫紧贴，喘息在帐中交缠。次日清晨风雪初霁。',
          savedContent:
            '# 第12章 夜雨暗灯\n\n窗外雨声渐急，林雾看着苏晚。衣衫尽褪之间两人滚烫紧贴，喘息在帐中交缠。次日清晨风雪初霁。',
          kind: 'text',
        },
        {
          id: 'tab-ch13',
          path: '/wave3e-novel/chapters/ch-13.md',
          name: 'ch-13.md',
          content: '# 第13章 夜雨暗灯\n\n林雾与苏晚踏入山门。',
          savedContent: '# 第13章 夜雨暗灯\n\n林雾与苏晚踏入山门。',
          kind: 'text',
        },
      ],
      activePage: 'writing',
      mainView: 'page',
      writingChapterId: 'ch-12',
      writingView: 'manuscript',
      sourceUpdatesMode: 'closed',
      chainRunBySession: {},
      chainTimelineBySession: {},
      chainRunAnchorByProject: {},
      pausedReviewBySession: {},
      chapterDerivationByChapter: {},
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it('locks anti-spoiler horizon to k-1 by default, rewinds cleanly on old chapters, and toggles to k', async () => {
    render(<WritingPage />);

    // Toggle drawer open via Alt+R keyboard shortcut
    fireEvent.keyDown(window, { key: 'r', altKey: true });
    const drawer = await screen.findByTestId('writing-reference-drawer');
    expect(drawer).toHaveAttribute('data-max-chapter-ordinal', '11');
    const infoBtn12 = screen.getByTestId('anti-spoiler-info-btn');
    expect(infoBtn12.getAttribute('aria-label')).toContain('对齐至第 11 章结束');
    fireEvent.click(infoBtn12);
    expect(await screen.findByTestId('anti-spoiler-banner')).toHaveTextContent(
      '对齐至第 11 章结束',
    );
    fireEvent.click(infoBtn12);

    // At Ch 12 baseline (max=11): Ch 8 progression is visible, Ch 12 injury is NOT spoiled
    const charCard12 = screen.getByTestId('ref-card-characters');
    expect(charCard12).toHaveTextContent('寒潭破境筑基 · 剑骨小成');
    expect(charCard12).not.toHaveTextContent('左臂经脉受损');

    // Toggle horizon to include_current_chapter (k = 12): Ch 12 state appears, 12.5 still excluded!
    const includeCurrentBtn = within(drawer).getByRole('radio', { name: /含本章草稿/ });
    fireEvent.click(includeCurrentBtn);
    expect(drawer).toHaveAttribute('data-max-chapter-ordinal', '12');
    expect(screen.getByTestId('ref-card-characters')).toHaveTextContent('左臂经脉受损');
    expect(screen.getByTestId('ref-card-characters')).not.toHaveTextContent('生死同盟信任');

    // Switch back to pre-chapter baseline and jump to old Chapter 5 -> rewinds to max=4!
    fireEvent.click(within(drawer).getByRole('radio', { name: /前文状态（防剧透）|写前基线/ }));
    await act(async () => {
      useAppStore.setState({ writingChapterId: 'ch-5' });
    });

    expect(drawer).toHaveAttribute('data-max-chapter-ordinal', '4');
    const infoBtn5 = screen.getByTestId('anti-spoiler-info-btn');
    expect(infoBtn5.getAttribute('aria-label')).toContain('对齐至第 4 章结束');
    fireEvent.click(infoBtn5);
    expect(await screen.findByTestId('anti-spoiler-banner')).toHaveTextContent('对齐至第 4 章结束');

    // At Ch 5 (max=4): Ch 8 state is filtered out; Ch 3 state is shown!
    const charCard5 = screen.getByTestId('ref-card-characters');
    expect(charCard5).toHaveTextContent('初入北境暗哨 · 灵脉完好');
    expect(charCard5).not.toHaveTextContent('寒潭破境筑基');

    // Masquerade plannedRevealEpisodeRef = ep-9 -> at Ch 5 (max=4) it MUST remain unrevealed!
    const masqBox = screen.getByTestId('masquerade-寒鸦客');
    expect(masqBox).toHaveTextContent('截至第 4 章伪装生效');
    expect(masqBox).toHaveTextContent('已知情：苏晚');
    expect(masqBox).toHaveTextContent('蒙在鼓里：顾沉');

    // Promise planted in Ch 11 is filtered out at Ch 5, while Ch 2 promise + Ch 5 payoff appear
    const propsCard = screen.getByTestId('ref-card-props-promises');
    expect(propsCard).toHaveTextContent('三年之约归还断剑残片');
    expect(propsCard).not.toHaveTextContent('第11章才埋下的皇城密诏伏笔');

    // Golden-finger suppression range 5-7 fires hard alert on Ch 5, disappears on Ch 12!
    expect(screen.getByTestId('suppression-hard-alert')).toHaveTextContent('寒渊禁灵阵封禁');
    await act(async () => {
      useAppStore.setState({ writingChapterId: 'ch-12' });
    });
    expect(screen.queryByTestId('suppression-hard-alert')).toBeNull();
  });

  it('enforces 12.5 dual-track facts_only_sanitized isolation vs adult_native_r18 full merge, plus 600ms debounced text scan', async () => {
    vi.useFakeTimers();
    useAppStore.setState({ writingChapterId: 'ch-13' });
    render(<WritingPage />);

    // Open reference drawer via viewbar button
    fireEvent.click(screen.getByTestId('toggle-reference-drawer-btn'));
    const drawer = screen.getByTestId('writing-reference-drawer');
    expect(drawer).toHaveAttribute('data-max-chapter-ordinal', '12');

    // Dual-track public Ch 13 (ceiling 12.999): 12.5 sanitized milestone is visible, explicit phrasing stripped!
    expect(screen.getByTestId('dual-track-sanitized-badge')).toHaveTextContent(
      '解限番外仅同步脱敏关系事实',
    );
    expect(screen.getByTestId('ref-card-characters')).toHaveTextContent('解限番外脱敏事实');
    expect(screen.getByTestId('ref-card-characters')).toHaveTextContent(
      '雨夜坦诚心迹，与苏晚确立生死同盟信任',
    );
    expect(screen.getByTestId('ref-card-characters')).not.toHaveTextContent('滚烫喘息交缠一整夜');

    const relCard = screen.getByTestId('ref-card-relations');
    expect(relCard).toHaveTextContent('灯下卸下防备，确立双向深度信任盟约');
    expect(relCard).not.toHaveTextContent('衣衫尽褪滚烫紧贴');
    // isolated_if_branch milestone from 4.5 is completely excluded
    expect(relCard).not.toHaveTextContent('IF 线宿敌和解');

    // Switch book profile to adult_native_r18 -> 12.5 full raw state & relation pass through!
    act(() => {
      useAppStore.setState({
        creativeFields: makeCreativeFields('adult_native_r18') as never,
      });
    });
    expect(screen.getByTestId('full-canon-merge-badge')).toBeInTheDocument();
    expect(screen.getByTestId('ref-card-characters')).toHaveTextContent(
      '滚烫喘息交缠一整夜后与苏晚心意彻底互通',
    );
    expect(screen.getByTestId('ref-card-relations')).toHaveTextContent(
      '衣衫尽褪滚烫紧贴交缠中互通全部秘密',
    );

    // 600ms debounced local manuscript entity scan: typing prop name "青鸾玉佩"
    expect(screen.getByTestId('ref-card-props-promises')).not.toHaveTextContent('青鸾玉佩');
    act(() => {
      useAppStore
        .getState()
        .updateFileContent(
          '/wave3e-novel/chapters/ch-13.md',
          '# 第13章 夜雨暗灯\n\n林雾取出青鸾玉佩递给苏晚。',
        );
    });
    // Before 600ms: not yet highlighted
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.getByTestId('ref-card-props-promises')).not.toHaveTextContent('青鸾玉佩');

    // At 600ms: local entity scan surfaces 青鸾玉佩!
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(screen.getByTestId('ref-card-props-promises')).toHaveTextContent('青鸾玉佩');
  });

  it('supports drag resize cleanup, guardrails/style card, and evidence jump in WritingReferenceDrawer', async () => {
    const mockContext = {
      projectId: TEST_PROJECT.projectId,
      mode: 'history' as const,
      token: 'ctx-token-ch4',
    };
    const mockEvidence = {
      id: 'ev-1',
      sourceRef: '{"kind":"chapter","sourceId":"ch-1"}',
      sourceRevision: 'rev-1',
      qualificationKey: 'qk-1',
      role: 'support' as const,
      status: 'current' as const,
      navigationRef: 'nav-handle-ch1',
      excerpt: '林雾与苏晚于古亭初遇试探',
    };
    desktopMock.characterGraph.readCharacterGraphSelectionOptions.mockResolvedValue({
      projectId: TEST_PROJECT.projectId,
      mode: 'history',
      sourceRevision: 'src-1',
      optionsRevision: 'opt-1',
      horizons: [
        {
          id: 'h-4',
          episodeId: 'ep-4',
          chapterId: 'ch-4',
          ordinal: 4,
          boundary: 'through-published-episode',
        },
      ],
      times: [
        {
          id: 't-actual',
          kind: 'actual-ordinal',
          ordinalDomainRef: { domainId: 'main', revision: 1 },
          point: '4',
        },
      ],
      viewpoints: [{ id: 'vp-reader', kind: 'reader' }],
      actualStoryTime: { status: 'available' },
      unavailable: [],
    });
    desktopMock.characterGraph.selectCharacterGraphContext.mockResolvedValue({
      status: 'available',
      projectId: TEST_PROJECT.projectId,
      context: mockContext,
      options: { horizons: [], times: [], viewpoints: [] },
    });
    desktopMock.characterGraph.readCharacterGraphCharacters.mockResolvedValue({
      projectId: TEST_PROJECT.projectId,
      characters: [
        { nodeId: 'node-lin', card: { id: 'char-lin', name: '林雾', type: 'character' } },
        { nodeId: 'node-su', card: { id: 'char-su', name: '苏晚', type: 'character' } },
      ],
      unmappedCharacters: [],
    });
    desktopMock.characterGraph.queryCharacterGraph.mockResolvedValue({
      requestId: 'q-1',
      context: mockContext,
      qualification: { kind: 'producer-qualified', contextKey: 'ck-1' },
      scope: { kind: 'local', focusNodeIds: ['node-lin', 'node-su'], depth: 1 },
      completeness: 'complete',
      nodes: [
        {
          id: 'node-lin',
          assetCardId: 'char-lin',
          label: '林雾',
          type: 'character',
          aliases: [],
          status: 'available',
          locked: false,
          qualificationKey: 'qk',
        },
        {
          id: 'node-su',
          assetCardId: 'char-su',
          label: '苏晚',
          type: 'character',
          aliases: [],
          status: 'available',
          locked: false,
          qualificationKey: 'qk',
        },
      ],
      edges: [
        {
          id: 'edge-lin-su',
          from: 'node-lin',
          to: 'node-su',
          relationType: '盟友试探',
          label: '盟友试探',
          sourceRefs: ['ch-1'],
          locked: false,
          qualificationKey: 'qk',
          domain: 'history',
          actuality: 'established',
          evidenceState: 'supported',
          evidence: [mockEvidence],
        },
      ],
      diagnostics: [],
      work: { visitedNodes: 2, examinedEdges: 1, sourceReads: 1 },
    });
    desktopMock.characterGraph.openCharacterGraphEvidence.mockResolvedValue({
      status: 'unavailable',
    });

    useAppStore.setState({ writingChapterId: 'ch-5' });
    render(<WritingPage />);
    fireEvent.click(screen.getByTestId('toggle-reference-drawer-btn'));

    const drawer = screen.getByTestId('writing-reference-drawer');
    const handle = within(drawer).getByRole('separator');

    // Pointer drag resize & pointercancel cleanup
    fireEvent.pointerDown(handle, { clientX: 900 });
    expect(document.body.style.userSelect).toBe('none');
    fireEvent.pointerMove(window, { clientX: 820 });
    fireEvent.pointerCancel(window);
    expect(document.body.style.userSelect).toBe('');
    expect(Number(handle.getAttribute('aria-valuenow'))).toBeGreaterThan(328);

    // Card 4 shows active world guardrail & 5-stage style slots
    const card4 = screen.getByTestId('ref-card-guardrails-style');
    expect(card4).toHaveTextContent('严禁跨两阶强行逆伐');
    expect(card4).toHaveTextContent('冷冽悬疑切入');
    expect(card4).toHaveTextContent('电影级冷峻白描');

    // Wait for qualified graph relation with current navigationRef & jump to source evidence
    await waitFor(() => {
      expect(screen.getByTestId('ref-card-relations')).toHaveTextContent('盟友试探');
    });
    const jumpBtn = within(screen.getByTestId('ref-card-relations')).getByRole('button', {
      name: /跳回原句/,
    });
    fireEvent.click(jumpBtn);
    await waitFor(() => {
      expect(desktopMock.characterGraph.openCharacterGraphEvidence).toHaveBeenCalledTimes(1);
    });
    expect(desktopMock.characterGraph.openCharacterGraphEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        context: mockContext,
        evidence: mockEvidence,
      }),
    );
  });

  it('handles ChapterRuleCapsuleBar hook title swap, per-chapter overrides, 12.5 insertion without shifting Ch 13, and copy guard', async () => {
    useAppStore.setState({ writingChapterId: 'ch-12' });
    render(<WritingPage />);

    // 1. 1 Primary + 2 Candidate Hook Titles quick swap
    fireEvent.click(screen.getByTestId('candidate-titles-trigger'));
    const menu = screen.getByTestId('candidate-titles-menu');
    expect(menu).toHaveTextContent('第12章 残烛映雪');
    expect(menu).toHaveTextContent('第12章 袖底寒锋');

    fireEvent.click(screen.getByTestId('swap-hook-title-0'));
    const swappedCh12 = useAppStore.getState().novelChapters.find((c) => c.id === 'ch-12')!;
    expect(swappedCh12.title).toBe('第12章 残烛映雪');

    // 2. Per-Chapter Rule Overrides tweak
    fireEvent.click(screen.getByTestId('chapter-overrides-trigger'));
    const pop = screen.getByTestId('chapter-overrides-popover');
    const povSelect = within(pop).getByLabelText('叙事视角');
    fireEvent.change(povSelect, { target: { value: 'first_person_limited' } });
    await waitFor(() => {
      expect(screen.getByTestId('chapter-overrides-trigger')).toHaveTextContent('本章微调 (1)');
    });

    // 3. Insert 12.5 internal bonus chapter -> Ch 13 MUST remain numbered "13"!
    fireEvent.click(screen.getByTestId('chapter-more-tools-trigger'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('insert-interlude-btn'));
    });

    const updatedChapters = useAppStore.getState().novelChapters;
    expect(updatedChapters).toHaveLength(14);
    const posMap = computeChapterPositionMap(updatedChapters, 'dual_track_hybrid');
    expect(posMap.get('ch-12')?.displayNumber).toBe('12');
    const interlude = updatedChapters.find((c) => c.chapterKind === 'interlude_bonus')!;
    expect(interlude).toBeDefined();
    expect(interlude.id).toBe('第12.5章');
    expect(posMap.get(interlude.id)?.displayNumber).toBe('12.5');
    expect(posMap.get('ch-13')?.displayNumber).toBe('13');
    expect(posMap.get('ch-13')?.mainlineOrdinal).toBe(13);

    // Active chapter is now 12.5 (internal_unlocked) -> copying triggers anti-mispost reminder!
    expect(screen.getByTestId('chapter-track-badge')).toHaveTextContent('12.5 解限番外');
    await act(async () => {
      fireEvent.click(screen.getByTestId('copy-manuscript-btn'));
    });
    expect(screen.getByTestId('internal-copy-guard-banner')).toHaveTextContent(
      '请勿直接粘贴至公开发布平台',
    );

    // Under adult_native_r18, copying does NOT show public-platform mispost warning
    await act(async () => {
      useAppStore.setState({
        creativeFields: makeCreativeFields('adult_native_r18') as never,
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('copy-manuscript-btn'));
    });
    expect(screen.queryByTestId('internal-copy-guard-banner')).toBeNull();
  });

  it('locates redline spans in AuditRescueDrawer, locks non-risk bytes at 0 diff, shows dual LCS candidates, snapshots, and saves uncut to 12.5', async () => {
    useAppStore.setState({ writingChapterId: 'ch-12' });
    render(<WritingPage />);

    const originalCh12 = useAppStore
      .getState()
      .openFiles.find((f) => f.path === '/wave3e-novel/chapters/ch-12.md')!.content;

    // Open AuditRescueDrawer via the unified right drawer header tab
    fireEvent.click(screen.getByTestId('toggle-reference-drawer-btn'));
    fireEvent.click(screen.getByTestId('aux-drawer-tab-rescue'));
    const rescueDrawer = await screen.findByTestId('audit-rescue-drawer');

    // Guard strip proves 0B outside diff, [0.85, 1.15] word count ratio, and omits noisy 0-hit rescan badge
    expect(within(rescueDrawer).getByTestId('outside-byte-diff-badge')).toHaveTextContent('0B');
    expect(within(rescueDrawer).getByTestId('vip-length-ratio-badge')).toHaveTextContent(
      '守恒达标',
    );
    expect(within(rescueDrawer).queryByTestId('redline-rescan-badge')).toBeNull();

    // Locked context preview grays out non-risk text and highlights anchor span
    const lockedPreview = within(rescueDrawer).getByTestId('locked-context-preview');
    expect(lockedPreview.querySelectorAll('[data-zone="locked"]').length).toBeGreaterThanOrEqual(2);
    expect(lockedPreview.querySelectorAll('[data-zone="anchor"]').length).toBe(1);

    // Dual candidates (imagery_metaphor & safe_zone_displacement) + char-level <del>/<ins> LCS diff
    const candImagery = within(rescueDrawer).getByTestId('candidate-imagery_metaphor');
    const candDisp = within(rescueDrawer).getByTestId('candidate-safe_zone_displacement');
    expect(candImagery.querySelectorAll('del.audit-diff-del').length).toBeGreaterThan(0);
    expect(candImagery.querySelectorAll('ins.audit-diff-ins').length).toBeGreaterThan(0);
    expect(candDisp.querySelectorAll('del.audit-diff-del').length).toBeGreaterThan(0);
    expect(candDisp.querySelectorAll('ins.audit-diff-ins').length).toBeGreaterThan(0);

    // Switch to Option B (safe_zone_displacement)
    const selectDispBtn = within(candDisp).getByRole('button');
    fireEvent.click(selectDispBtn);
    expect(candDisp).toHaveAttribute('data-selected', 'true');

    // One-click extract original uncut span to 12.5 internal bonus draft (single-channel toast confirmation)
    useToastStore.setState({ toasts: [] });
    await act(async () => {
      fireEvent.click(within(rescueDrawer).getByTestId('save-uncut-to-bonus-btn'));
    });
    expect(useToastStore.getState().toasts.some((t) => t.message.includes('12.5'))).toBe(true);
    expect(within(rescueDrawer).queryByTestId('audit-rescue-feedback')).toBeNull();
    const bonusTab = useAppStore.getState().openFiles.find((f) => f.path.includes('第12.5章.md'));
    expect(bonusTab?.content).toContain('衣衫尽褪之间两人滚烫紧贴');

    // Apply micro-revision -> saves pre_audit_uncut snapshot first, preserves non-anchor bytes 100%!
    await act(async () => {
      fireEvent.click(within(rescueDrawer).getByTestId('apply-audit-rescue-btn'));
    });

    const snapshotCall = desktopMock.fs.writeFile.mock.calls.find(([p]) =>
      p.includes('.snapshots/ch-12.pre_audit_uncut.md'),
    );
    expect(snapshotCall).toBeDefined();
    expect(snapshotCall![1]).toBe(originalCh12);

    const revisedCh12 = useAppStore
      .getState()
      .openFiles.find((f) => f.path === '/wave3e-novel/chapters/ch-12.md')!.content;
    expect(revisedCh12).not.toContain('衣衫尽褪');
    expect(revisedCh12).toContain('窗外雨声渐急，林雾看着苏晚。');
    expect(revisedCh12).toContain('次日清晨风雪初霁。');

    // Verify mechanical guard via shared-contracts validateAuditRescueRevision directly
    const localScan = buildLocalAuditRescueResult({
      chapterId: 'ch-12',
      manuscriptText: originalCh12,
      strictnessLevel: 'standard_platform',
    });
    const guardCheck = validateAuditRescueRevision({
      beforeText: originalCh12,
      afterText: revisedCh12,
      anchors: localScan.anchors.map((a) => ({
        startOffset: a.startOffset,
        endOffset: a.endOffset,
      })),
      preserveWordCount: true,
    });
    expect(guardCheck.passed).toBe(true);
    expect(guardCheck.outsideAnchorByteDiff).toBe(0);

    // Pure LCS helper sanity check
    const diff = computeCharLcsDiff('滚烫紧贴', '指节轻抵');
    expect(diff.some((d) => d.op === 'delete')).toBe(true);
    expect(diff.some((d) => d.op === 'insert')).toBe(true);
  });

  it('maintains 100% zh-CN / en-US YAML key symmetry, zero bare keys, zero literal CSS colors, and strict content compliance', () => {
    const uiRoot = path.resolve(__dirname, '..');
    const zhRaw = fs.readFileSync(path.join(uiRoot, 'src/shared/i18n/zh-CN/writing.yaml'), 'utf8');
    const enRaw = fs.readFileSync(path.join(uiRoot, 'src/shared/i18n/en-US/writing.yaml'), 'utf8');
    const zhLeaves = collectYamlLeafKeys(loadYamlDocument(zhRaw));
    const enLeaves = collectYamlLeafKeys(loadYamlDocument(enRaw));

    expect([...zhLeaves.keys()].sort()).toEqual([...enLeaves.keys()].sort());
    expect(zhLeaves.size).toBeGreaterThan(60);

    for (const [k, v] of zhLeaves) {
      expect(v.trim().length, `zh-CN key ${k} must be non-empty`).toBeGreaterThan(0);
      expect(v).not.toBe(k);
    }
    for (const [k, v] of enLeaves) {
      expect(v.trim().length, `en-US key ${k} must be non-empty`).toBeGreaterThan(0);
      expect(v).not.toBe(k);
    }

    // Board #12 & #17 strict content gate on both YAML files: zero age terms, zero moralizing terms
    const bannedTerms = [
      '未成年',
      '必须成年',
      '成年角色',
      '年龄限制',
      '全年龄',
      '道德底线',
      '公序良俗',
      '三观端正',
      '健康向上',
      '低俗色情',
    ];
    for (const term of bannedTerms) {
      expect(zhRaw).not.toContain(term);
      expect(enRaw.toLowerCase()).not.toContain('underage');
      expect(enRaw.toLowerCase()).not.toContain('moral');
    }

    expect(zhRaw).not.toContain('12.5');
    expect(enRaw).not.toContain('12.5');

    // CSS discipline: reference drawer & rescue block in writing.css must contain zero literal hex / rgb / hsl colors
    const cssRaw = fs.readFileSync(path.join(uiRoot, 'src/features/writing/writing.css'), 'utf8');
    const wave3eIdx = cssRaw.indexOf('.writing-ref-drawer');
    expect(wave3eIdx).toBeGreaterThan(0);
    const wave3eCss = cssRaw.slice(wave3eIdx);
    expect(wave3eCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(wave3eCss).not.toMatch(/\brgba?\s*\(/i);
    expect(wave3eCss).not.toMatch(/\bhsla?\s*\(/i);
  });

  it('enforces mutually exclusive right auxiliary drawers, 1-click drawer switcher, and Fluent Popover Escape dismissal', async () => {
    useAppStore.setState({ writingChapterId: 'ch-12' });
    render(<WritingPage />);

    // 1. Open Reference Drawer via header button
    fireEvent.click(screen.getByTestId('toggle-reference-drawer-btn'));
    expect(screen.getByTestId('writing-reference-drawer')).toBeInTheDocument();
    expect(screen.queryByTestId('audit-rescue-drawer')).toBeNull();

    // 2. Switch to AuditRescueDrawer via unified tab -> Reference Drawer MUST close (never both in DOM simultaneously!)
    fireEvent.click(screen.getByTestId('aux-drawer-tab-rescue'));
    await screen.findByTestId('audit-rescue-drawer');
    expect(screen.queryByTestId('writing-reference-drawer')).toBeNull();

    // 3. 1-click header tab switcher inside the right DetailPane-styled drawer flips back & forth
    fireEvent.click(screen.getByTestId('aux-drawer-tab-reference'));
    expect(screen.getByTestId('writing-reference-drawer')).toBeInTheDocument();
    expect(screen.queryByTestId('audit-rescue-drawer')).toBeNull();

    fireEvent.click(screen.getByTestId('aux-drawer-tab-rescue'));
    await screen.findByTestId('audit-rescue-drawer');
    expect(screen.queryByTestId('writing-reference-drawer')).toBeNull();

    // 4. Fluent Popover in ChapterRuleCapsuleBar dismisses on Escape without closing the drawer
    fireEvent.click(screen.getByTestId('candidate-titles-trigger'));
    const menu = screen.getByTestId('candidate-titles-menu');
    expect(menu).toBeInTheDocument();
    fireEvent.keyDown(menu, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('candidate-titles-menu')).toBeNull();
    });
    expect(screen.getByTestId('audit-rescue-drawer')).toBeInTheDocument();
  });

  it('CR-wave6-2 & CR-wave6-4: ChapterRuleCapsuleBar blocks clipboard write on copy-guard warning, reads closed disk chapter safely, ignores empty text, and preserves disk consultation mode + FIFO writes across rapid toggles', async () => {
    const writeTextMock = vi.fn(async () => undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    try {
      // Seed disk consultation modes and a closed chapter (ch-3)
      const persistedModes: Record<string, string> = { 'ch-12': 'force_on', 'ch-5': 'auto' };
      desktopMock.fs.readFile.mockImplementation(async (fullPath: string) => {
        const norm = fullPath.replace(/\\/g, '/');
        if (norm.endsWith('settings/chapter-consultation-modes.json')) {
          return JSON.stringify(persistedModes);
        }
        if (norm.endsWith('chapters/ch-3.md')) {
          return '# 第3章 磁盘正文\n\n未在标签页打开的磁盘正文内容。';
        }
        if (norm.endsWith('chapters/ch-4.md')) {
          return '   \n\t  ';
        }
        return null;
      });

      const currentChapters = useAppStore
        .getState()
        .novelChapters.map((ch) =>
          ch.id === 'ch-12' ? { ...ch, distributionMode: 'internal_unlocked' as const } : ch,
        );
      useAppStore.setState({
        novelChapters: currentChapters,
        writingChapterId: 'ch-12',
      });

      render(<WritingPage />);

      // 1. Copy-guard triggers on internal_unlocked chapter with explicit prose -> MUST NOT write clipboard
      fireEvent.click(screen.getByTestId('copy-manuscript-btn'));
      expect(screen.getByTestId('internal-copy-guard-banner')).toBeInTheDocument();
      expect(writeTextMock).not.toHaveBeenCalled();

      // 2. Disk consultation mode hydrates cleanly for ch-12, survives switching to ch-5 and back, and writes FIFO under rapid toggles
      fireEvent.click(screen.getByTestId('chapter-more-tools-trigger'));
      const selectEl = screen.getByTestId('chapter-consultation-mode-select') as HTMLSelectElement;
      await waitFor(() => {
        expect(selectEl.value).toBe('force_on');
      });
      await act(async () => {
        useAppStore.setState({ writingChapterId: 'ch-5' });
      });
      fireEvent.click(screen.getByTestId('chapter-more-tools-trigger'));
      await waitFor(() => {
        expect(
          (screen.getByTestId('chapter-consultation-mode-select') as HTMLSelectElement).value,
        ).toBe('auto');
      });
      await act(async () => {
        useAppStore.setState({ writingChapterId: 'ch-12' });
      });
      fireEvent.click(screen.getByTestId('chapter-more-tools-trigger'));
      await waitFor(() => {
        expect(
          (screen.getByTestId('chapter-consultation-mode-select') as HTMLSelectElement).value,
        ).toBe('force_on');
      });

      const writes: Array<{ path: string; body: string }> = [];
      let releaseFirstWrite!: () => void;
      const firstWriteGate = new Promise<void>((r) => {
        releaseFirstWrite = r;
      });
      let writeSeq = 0;
      desktopMock.fs.writeFile.mockImplementation(async (fullPath: string, content: string) => {
        const idx = ++writeSeq;
        if (idx === 1) await firstWriteGate;
        writes.push({ path: fullPath.replace(/\\/g, '/'), body: content });
        return true;
      });

      fireEvent.change(screen.getByTestId('chapter-consultation-mode-select'), {
        target: { value: 'auto' },
      });
      fireEvent.change(screen.getByTestId('chapter-consultation-mode-select'), {
        target: { value: 'off' },
      });
      releaseFirstWrite();

      await waitFor(() => {
        const modeWrites = writes.filter((w) =>
          w.path.endsWith('settings/chapter-consultation-modes.json'),
        );
        expect(modeWrites.length).toBeGreaterThanOrEqual(2);
        const lastWritten = JSON.parse(modeWrites[modeWrites.length - 1]!.body) as Record<
          string,
          string
        >;
        expect(lastWritten['ch-12']).toBe('off');
      });

      // 3. Closed chapter with empty/whitespace disk text skips clipboard + toast; closed chapter with real text copies disk prose
      await act(async () => {
        useAppStore.setState({ writingChapterId: 'ch-4' });
      });
      useToastStore.setState({ toasts: [] });
      fireEvent.click(screen.getByTestId('copy-manuscript-btn'));
      await new Promise((r) => setTimeout(r, 20));
      expect(writeTextMock).not.toHaveBeenCalled();
      expect(useToastStore.getState().toasts).toHaveLength(0);

      await act(async () => {
        useAppStore.setState({ writingChapterId: 'ch-3' });
      });
      fireEvent.click(screen.getByTestId('copy-manuscript-btn'));
      await waitFor(() => {
        expect(writeTextMock).toHaveBeenCalledWith(
          '# 第3章 磁盘正文\n\n未在标签页打开的磁盘正文内容。',
        );
      });
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
  });
});
