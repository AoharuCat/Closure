import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CharacterAssetCard } from '@closure/shared-contracts';
import {
  buildCharacterLoreIndex,
  CHARACTER_LORE_CLOSE_GRACE_MS,
  CHARACTER_LORE_HOVER_DELAY_MS,
  computeLoreTooltipPosition,
  findCharacterLoreAtOffset,
  findCharacterLoreAtPointer,
} from '../src/features/editor/characterLoreHoverExtension';
import { EditorHoverLoreTooltip } from '../src/features/editor/EditorHoverLoreTooltip';
import { TiptapEditor } from '../src/features/editor/TiptapEditor';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

const SAMPLE_CARDS: CharacterAssetCard[] = [
  {
    id: 'char-qingyu',
    type: 'character',
    name: '青羽',
    status: 'active',
    characterTier: 'A',
    tags: [],
    relationships: [],
    sourceRefs: [],
    summary: '云州信使',
    basics: { aliases: ['羽', '白公子'], occupation: '信使', faction: '云州驿' },
  },
  {
    id: 'char-qingyuhan',
    type: 'character',
    name: '青羽寒',
    status: 'active',
    characterTier: 'S',
    tags: [],
    relationships: [],
    sourceRefs: [],
    summary: '北境断剑客',
    basics: { aliases: ['寒鸦', 'Li'], occupation: '剑客', faction: '北境司' },
    namingProfile: {
      tier: 'S',
      paradigm: '东方古典·星象序列',
      cultureLock: '秦汉礼制·北方边塞',
      originLanguageName: 'Qing Yuhan',
      destinyAnchor: '孤羽凌寒，逆风折翼而不坠',
      etymology: '「羽」对应五音商羽之寒水，「寒」暗指北境极冬永夜之劫。',
      closedSetName: '北境七刃',
      closedSetSeat: '第四席·玄冥',
      deprecatedNames: ['阿寒', '第七号试作品'],
      addressMatrix: [
        { speakerLabel: '师尊', address: '寒儿', context: '独处' },
        { speakerLabel: '敌将', address: '北境白刃', context: '战场' },
        { speakerLabel: '同门', address: '白师兄', context: '日常' },
        { speakerLabel: '皇帝', address: '爱卿', context: '金殿' },
      ],
    },
    masqueradeIdentities: [
      {
        personaId: 'p-1',
        codename: '夜鸮',
        layer: 'hidden_mastermind',
        isolationAnchors: [],
        knownByCharacterIds: [],
        status: 'tightly_hidden',
      },
    ],
  },
  {
    id: 'char-single',
    type: 'character',
    name: '风',
    status: 'draft',
    tags: [],
    relationships: [],
    sourceRefs: [],
  },
];

describe('characterLoreHoverExtension (pure index & pointer matching)', () => {
  it('excludes single-character names/aliases and prioritizes longest match first', () => {
    const index = buildCharacterLoreIndex(SAMPLE_CARDS);

    // Single-character character name '风' and single-character alias '羽' are excluded
    expect(index.bindings.some((b) => b.term === '风')).toBe(false);
    expect(index.bindings.some((b) => b.term === '羽')).toBe(false);

    // Longest-match-first: hovering on '青羽寒' must match 'char-qingyuhan', NOT shorter '青羽'
    const text = '窗外雪落，青羽寒独自拭剑。';
    const hit = findCharacterLoreAtOffset(text, 6, index);
    expect(hit?.entry.cardId).toBe('char-qingyuhan');
    expect(hit?.matchedTerm).toBe('青羽寒');
    expect(hit?.matchedHiddenMasquerade).toBe(false);

    // Hovering on standalone '青羽' still matches 'char-qingyu'
    const shortHit = findCharacterLoreAtOffset('信使青羽推门而入。', 3, index);
    expect(shortHit?.entry.cardId).toBe('char-qingyu');
    expect(shortHit?.matchedTerm).toBe('青羽');
  });

  it('enforces ASCII word boundaries and flags hidden masquerade aliases', () => {
    const index = buildCharacterLoreIndex(SAMPLE_CARDS);

    // 'Li' must NOT trigger inside 'Light'
    expect(findCharacterLoreAtOffset('The Light flickered softly.', 5, index)).toBeNull();
    // Standalone 'Li' matches
    const asciiHit = findCharacterLoreAtOffset('Agent Li stepped forward.', 7, index);
    expect(asciiHit?.entry.cardId).toBe('char-qingyuhan');

    // Hidden masquerade codename matches and sets matchedHiddenMasquerade = true
    const masqHit = findCharacterLoreAtOffset('密信落款仅写着夜鸮二字。', 8, index);
    expect(masqHit?.entry.cardId).toBe('char-qingyuhan');
    expect(masqHit?.matchedTerm).toBe('夜鸮');
    expect(masqHit?.matchedHiddenMasquerade).toBe(true);
  });

  it('gives hidden masquerade codenames strict priority over basics.aliases and excludes them from public fallback aliases', () => {
    const dualAliasCard: CharacterAssetCard = {
      id: 'char-dual-masq',
      type: 'character',
      name: '林素衣',
      status: 'active',
      tags: [],
      relationships: [],
      sourceRefs: [],
      summary: '古籍修复师',
      basics: { aliases: ['林师傅', '暗鸦'], occupation: '修复师' },
      masqueradeIdentities: [
        {
          personaId: 'masq-raven',
          codename: '暗鸦',
          layer: 'hidden_mastermind',
          isolationAnchors: [],
          knownByCharacterIds: [],
          status: 'tightly_hidden',
        },
      ],
    };

    const index = buildCharacterLoreIndex([dualAliasCard]);
    const entry = index.entries[0]!;
    // Hidden masquerade codename must NOT leak into public aliases list
    expect(entry.aliases).toEqual(['林师傅']);

    // Hovering the overlapping codename in prose must flag matchedHiddenMasquerade = true
    const hit = findCharacterLoreAtOffset('暗巷深处传来暗鸦的口哨声。', 7, index);
    expect(hit?.entry.cardId).toBe('char-dual-masq');
    expect(hit?.matchedTerm).toBe('暗鸦');
    expect(hit?.matchedHiddenMasquerade).toBe(true);

    // Fallback tooltip must keep '暗鸦' out of public alias chips and display anti-spoiler note
    render(
      <EditorHoverLoreTooltip
        entry={entry}
        x={120}
        y={120}
        matchedTerm={hit!.matchedTerm}
        matchedHiddenMasquerade={hit!.matchedHiddenMasquerade}
        onClose={vi.fn()}
        t={tZh}
      />,
    );
    const aliasSection = screen.getByTestId('editor-character-lore-fallback-aliases');
    expect(aliasSection).toHaveTextContent('林师傅');
    expect(aliasSection).not.toHaveTextContent('暗鸦');
    const masqSection = screen.getByTestId('editor-character-lore-masquerade');
    expect(masqSection).toHaveTextContent('作者视界·隐藏身份');
    expect(masqSection).toHaveTextContent('暗鸦');
    expect(masqSection).toHaveTextContent('正文当前命中隐藏马甲「暗鸦」');
    cleanup();
  });

  it('filters adult-only character cards Fail-Closed unless allowAdult is explicitly true', () => {
    const adultCards = [
      {
        id: 'char-adult-flag',
        type: 'character',
        name: '绯红夫人',
        status: 'active',
        adultOnly: true,
        tags: [],
        relationships: [],
        sourceRefs: [],
      },
      {
        id: 'char-adult-scope',
        type: 'character',
        name: '幽影舞女',
        status: 'active',
        rating_scope: 'adult_only',
        tags: [],
        relationships: [],
        sourceRefs: [],
      },
      {
        id: 'char-adult-tag',
        type: 'character',
        name: '夜玫瑰',
        status: 'active',
        tags: ['adult_only'],
        relationships: [],
        sourceRefs: [],
      },
      SAMPLE_CARDS[0]!,
    ];

    const allAgesIndex = buildCharacterLoreIndex(adultCards);
    expect(allAgesIndex.entries.map((e) => e.cardId)).toEqual(['char-qingyu']);
    expect(
      findCharacterLoreAtOffset('绯红夫人与幽影舞女和夜玫瑰同行。', 2, allAgesIndex),
    ).toBeNull();

    const r18Index = buildCharacterLoreIndex(adultCards, { allowAdult: true });
    expect(r18Index.entries.map((e) => e.cardId)).toEqual([
      'char-adult-flag',
      'char-adult-scope',
      'char-adult-tag',
      'char-qingyu',
    ]);
    expect(findCharacterLoreAtOffset('绯红夫人步入大厅。', 2, r18Index)?.entry.cardId).toBe(
      'char-adult-flag',
    );
  });

  it('clamps tooltip coordinates inside viewport and flips above pointer near bottom edge', () => {
    const below = computeLoreTooltipPosition(200, 120, 1280, 800, 340, 260);
    expect(below.placement).toBe('below');
    expect(below.left).toBe(210);
    expect(below.top).toBe(134);

    const nearBottom = computeLoreTooltipPosition(1200, 740, 1280, 800, 340, 260);
    expect(nearBottom.placement).toBe('above');
    expect(nearBottom.left).toBe(1280 - 340 - 12);
    expect(nearBottom.top).toBe(740 - 260 - 14);
  });

  it('supports jsdom fallback element matching when caretRangeFromPoint is unavailable', () => {
    const index = buildCharacterLoreIndex(SAMPLE_CARDS);
    const p = document.createElement('p');
    p.textContent = '青羽寒转身望向雪原。';
    const hit = findCharacterLoreAtPointer(100, 100, p, index);
    expect(hit?.entry.cardId).toBe('char-qingyuhan');
  });
});

describe('EditorHoverLoreTooltip component', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders full Fluent 2 lore hierarchy, limits addressMatrix to top 3, and displays author-view hidden masquerade badge', async () => {
    const user = userEvent.setup();
    const onOpenCard = vi.fn();
    const onClose = vi.fn();
    const index = buildCharacterLoreIndex(SAMPLE_CARDS);
    const entry = index.entries.find((e) => e.cardId === 'char-qingyuhan')!;

    render(
      <EditorHoverLoreTooltip
        entry={entry}
        x={120}
        y={140}
        matchedTerm="夜鸮"
        matchedHiddenMasquerade
        onClose={onClose}
        onOpenCard={onOpenCard}
        t={tZh}
      />,
    );

    const tooltip = screen.getByTestId('editor-character-lore-tooltip');
    expect(tooltip).toHaveAttribute('role', 'region');
    expect(screen.getByTestId('editor-character-lore-tier')).toHaveTextContent('S');
    expect(screen.getByTestId('editor-character-lore-origin')).toHaveTextContent('Qing Yuhan');
    expect(screen.getByTestId('editor-character-lore-destiny')).toHaveTextContent('孤羽凌寒');
    expect(screen.getByTestId('editor-character-lore-etymology')).toHaveTextContent('五音商羽');
    expect(screen.getByTestId('editor-character-lore-closed-set')).toHaveTextContent(
      '北境七刃 · 第四席·玄冥',
    );
    expect(screen.getByTestId('editor-character-lore-deprecated')).toHaveTextContent('阿寒');

    // Only top 3 address rows rendered + '+1 more' notice
    const matrixEl = screen.getByTestId('editor-character-lore-address-matrix');
    expect(matrixEl.querySelectorAll('li')).toHaveLength(3);
    expect(matrixEl).toHaveTextContent('另有 1 条称谓');

    // Anti-spoiler hidden identity strip
    const masq = screen.getByTestId('editor-character-lore-masquerade');
    expect(masq).toHaveTextContent('作者视界·隐藏身份');
    expect(masq).toHaveTextContent('夜鸮');

    await user.click(screen.getByTestId('editor-character-lore-open-card'));
    expect(onOpenCard).toHaveBeenCalledWith('char-qingyuhan');
  });

  it('renders lightweight character preview fallback when namingProfile is absent and omits dead open button if callback not passed', () => {
    const index = buildCharacterLoreIndex(SAMPLE_CARDS);
    const entry = index.entries.find((e) => e.cardId === 'char-qingyu')!;

    render(<EditorHoverLoreTooltip entry={entry} x={100} y={100} onClose={vi.fn()} t={tZh} />);

    expect(screen.getByTestId('editor-character-lore-fallback-role')).toHaveTextContent(
      '信使 · 云州驿',
    );
    expect(screen.getByTestId('editor-character-lore-fallback-summary')).toHaveTextContent(
      '云州信使',
    );
    expect(screen.getByTestId('editor-character-lore-fallback-aliases')).toHaveTextContent(
      '白公子',
    );
    expect(screen.queryByTestId('editor-character-lore-open-card')).not.toBeInTheDocument();
  });
});

describe('TiptapEditor character hover lore dwell & dismissal lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useModalStackStore.setState({ entries: [] } as any);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { projectId: 'p1', name: '雪原卷', path: 'C:/tmp/novel', type: 'novel' },
    } as any);
    // Set creativeFields after currentProject so installProjectSubscription's project-change reset does not wipe test cards.
    useAppStore.setState({
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        asset_cards: SAMPLE_CARDS,
      },
      selectSettingCard: vi.fn(),
      setSettingTab: vi.fn(),
      requestSettingDetailOpen: vi.fn(),
      setActivePage: vi.fn(),
      setMainView: vi.fn(),
    } as any);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('opens after 260ms dwell, stays open when cursor moves into card, and closes immediately on Escape, scroll, or typing', () => {
    render(<TiptapEditor content="<p>雪夜里，青羽寒独自登楼。</p>" format="html" />);

    const proseHost = document.querySelector('.tiptap-prose-host') as HTMLDivElement;
    const paragraph = proseHost.querySelector('p') as HTMLElement;
    expect(paragraph).toBeTruthy();

    // Hover over prose containing character name
    fireEvent.mouseMove(paragraph, { clientX: 160, clientY: 180 });

    // Before 260ms dwell: tooltip must NOT open yet
    act(() => {
      vi.advanceTimersByTime(CHARACTER_LORE_HOVER_DELAY_MS - 40);
    });
    expect(screen.queryByTestId('editor-character-lore-tooltip')).not.toBeInTheDocument();

    // Past 260ms dwell: tooltip opens
    act(() => {
      vi.advanceTimersByTime(60);
    });
    const tooltip = screen.getByTestId('editor-character-lore-tooltip');
    expect(tooltip).toHaveAttribute('data-card-id', 'char-qingyuhan');

    // Leaving prose and entering tooltip keeps card open past close grace window
    fireEvent.mouseLeave(proseHost);
    fireEvent.mouseEnter(tooltip);
    act(() => {
      vi.advanceTimersByTime(CHARACTER_LORE_CLOSE_GRACE_MS + 100);
    });
    expect(screen.getByTestId('editor-character-lore-tooltip')).toBeInTheDocument();

    // When a modal is open on modalStackStore, Escape must NOT close tooltip prematurely
    useModalStackStore.getState().pushModal({ id: 'test-blocking-modal', priority: 'dialog' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('editor-character-lore-tooltip')).toBeInTheDocument();
    useModalStackStore.getState().removeModal('test-blocking-modal');

    // Clean Escape dismisses immediately
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('editor-character-lore-tooltip')).not.toBeInTheDocument();

    // Re-open, then verify scroll dismisses immediately
    fireEvent.mouseMove(paragraph, { clientX: 160, clientY: 180 });
    act(() => {
      vi.advanceTimersByTime(CHARACTER_LORE_HOVER_DELAY_MS + 10);
    });
    expect(screen.getByTestId('editor-character-lore-tooltip')).toBeInTheDocument();
    fireEvent.scroll(window);
    expect(screen.queryByTestId('editor-character-lore-tooltip')).not.toBeInTheDocument();

    // Re-open, then verify starting to type (keydown in prose host) dismisses immediately
    fireEvent.mouseMove(paragraph, { clientX: 160, clientY: 180 });
    act(() => {
      vi.advanceTimersByTime(CHARACTER_LORE_HOVER_DELAY_MS + 10);
    });
    expect(screen.getByTestId('editor-character-lore-tooltip')).toBeInTheDocument();
    fireEvent.keyDown(proseHost, { key: 'a' });
    expect(screen.queryByTestId('editor-character-lore-tooltip')).not.toBeInTheDocument();
  });

  it('dismisses on window blur, document visibilitychange, editor blur (unless moving into tooltip), and page switch', () => {
    render(<TiptapEditor content="<p>雪夜里，青羽寒独自登楼。</p>" format="html" />);

    const proseHost = document.querySelector('.tiptap-prose-host') as HTMLDivElement;
    const proseMirror = proseHost.querySelector('.ProseMirror') as HTMLElement;
    const paragraph = proseHost.querySelector('p') as HTMLElement;

    const openTooltip = () => {
      fireEvent.mouseMove(paragraph, { clientX: 160, clientY: 180 });
      act(() => {
        vi.advanceTimersByTime(CHARACTER_LORE_HOVER_DELAY_MS + 10);
      });
      return screen.getByTestId('editor-character-lore-tooltip');
    };

    // 1. Editor blur moving focus into the tooltip's "Open Character Card" button keeps tooltip alive
    const tooltip1 = openTooltip();
    const openCardBtn = screen.getByTestId('editor-character-lore-open-card');
    fireEvent.blur(proseMirror, { relatedTarget: openCardBtn });
    expect(tooltip1).toBeInTheDocument();

    // 2. Editor blur moving focus outside the tooltip dismisses immediately
    const outsideBtn = document.createElement('button');
    document.body.appendChild(outsideBtn);
    fireEvent.blur(proseMirror, { relatedTarget: outsideBtn });
    expect(screen.queryByTestId('editor-character-lore-tooltip')).not.toBeInTheDocument();
    outsideBtn.remove();

    // 3. Window blur dismisses unconditionally (even when cursor is hovering inside the tooltip)
    const tooltip2 = openTooltip();
    fireEvent.mouseEnter(tooltip2);
    fireEvent.blur(window);
    expect(screen.queryByTestId('editor-character-lore-tooltip')).not.toBeInTheDocument();

    // 4. Document visibilitychange (hidden) dismisses immediately
    openTooltip();
    const origHidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    try {
      fireEvent(document, new Event('visibilitychange'));
      expect(screen.queryByTestId('editor-character-lore-tooltip')).not.toBeInTheDocument();
    } finally {
      if (origHidden) Object.defineProperty(Document.prototype, 'hidden', origHidden);
      else delete (document as { hidden?: boolean }).hidden;
    }

    // 5. Switching activePage dismisses immediately
    openTooltip();
    act(() => {
      useAppStore.setState({ activePage: 'outline' } as any);
    });
    expect(screen.queryByTestId('editor-character-lore-tooltip')).not.toBeInTheDocument();
  });

  it('never surfaces adult-only character cards on all-ages projects or 00000 sandbox, and clears immediately on downgrade', () => {
    const adultCard = {
      id: 'char-adult-secret',
      type: 'character',
      name: '绯红夫人',
      status: 'active',
      adultOnly: true,
      tags: ['adult_only'],
      relationships: [],
      sourceRefs: [],
      summary: '成人轨隐藏人物',
    };

    // 1. Default all-ages project: adult character card must NOT trigger hover tooltip
    useAppStore.setState({
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        asset_cards: [adultCard],
      },
      projectWritingRulesByPath: {
        'c:/tmp/novel': { bookDistributionProfile: 'public_serialized' },
      },
    } as any);

    render(<TiptapEditor content="<p>绯红夫人缓步走来。</p>" format="html" />);
    const paragraph = document.querySelector('.tiptap-prose-host p') as HTMLElement;

    fireEvent.mouseMove(paragraph, { clientX: 160, clientY: 180 });
    act(() => {
      vi.advanceTimersByTime(CHARACTER_LORE_HOVER_DELAY_MS + 40);
    });
    expect(screen.queryByTestId('editor-character-lore-tooltip')).not.toBeInTheDocument();

    // 2. 00000 sandbox showcase: even if contentMode says adult_native_r18, sandbox forces Fail-Closed
    act(() => {
      useAppStore.setState({
        currentProject: {
          projectId: 'sandbox-00000',
          name: '示范书',
          path: 'C:/tmp/novel',
          type: 'novel',
          isSandboxShowcase: true,
          projectContentMode: 'adult_native_r18',
        },
      } as any);
      useAppStore.setState({
        creativeFields: {
          ...useAppStore.getState().creativeFields,
          asset_cards: [adultCard],
        },
      } as any);
    });
    fireEvent.mouseMove(paragraph, { clientX: 160, clientY: 180 });
    act(() => {
      vi.advanceTimersByTime(CHARACTER_LORE_HOVER_DELAY_MS + 40);
    });
    expect(screen.queryByTestId('editor-character-lore-tooltip')).not.toBeInTheDocument();

    // 3. Non-sandbox adult_native_r18 project unlocks adult hover lore, and downgrading dismisses immediately
    act(() => {
      useAppStore.setState({
        currentProject: {
          projectId: 'p-r18',
          name: '成人卷',
          path: 'C:/tmp/r18-novel',
          type: 'novel',
          isSandboxShowcase: false,
          projectContentMode: 'adult_native_r18',
        },
      } as any);
      useAppStore.setState({
        creativeFields: {
          ...useAppStore.getState().creativeFields,
          asset_cards: [adultCard],
        },
        projectWritingRulesByPath: {
          'c:/tmp/r18-novel': { bookDistributionProfile: 'adult_native_r18' },
        },
      } as any);
    });
    fireEvent.mouseMove(paragraph, { clientX: 160, clientY: 180 });
    act(() => {
      vi.advanceTimersByTime(CHARACTER_LORE_HOVER_DELAY_MS + 10);
    });
    expect(screen.getByTestId('editor-character-lore-tooltip')).toHaveAttribute(
      'data-card-id',
      'char-adult-secret',
    );

    // Downgrade to public_serialized -> tooltip immediately dismisses
    act(() => {
      useAppStore.setState({
        projectWritingRulesByPath: {
          'c:/tmp/r18-novel': { bookDistributionProfile: 'public_serialized' },
        },
      } as any);
    });
    expect(screen.queryByTestId('editor-character-lore-tooltip')).not.toBeInTheDocument();
  });
});
