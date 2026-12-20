import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetCard, GenerateCulturalNamesIpcResult } from '@closure/shared-contracts';
import { CardForm } from '../src/features/setting/CardForm';
import { CulturalNameDicePopover } from '../src/features/setting/CulturalNameDicePopover';
import { ForeshadowRadarBand } from '../src/features/structure/ForeshadowRadarBand';
import { PropCustodyAlertStrip } from '../src/features/structure/PropCustodyAlertStrip';
import {
  resolveRadarAllowAdult,
  scanPropCustodyAlerts,
} from '../src/features/structure/propCustodyRadar';
import { useAppStore } from '../src/shared/store/appStore';

function makeCharCard(overrides: Partial<AssetCard> & { id: string; name: string }): AssetCard {
  return {
    type: 'character',
    status: 'active',
    tags: [],
    relationships: [],
    sourceRefs: [],
    ...overrides,
  } as AssetCard;
}

function makePropCard(
  overrides: Record<string, unknown> & { id: string; name: string },
): AssetCard {
  return {
    type: 'prop',
    status: 'active',
    tags: [],
    relationships: [],
    sourceRefs: [],
    ...overrides,
  } as AssetCard;
}

function mockNamingResult(
  names: string[],
  culture: GenerateCulturalNamesIpcResult['culture'] = 'cn_classical',
  seed = 's1',
): GenerateCulturalNamesIpcResult {
  return {
    culture,
    kind: 'character',
    seed,
    candidates: names.map((name) => ({
      name,
      culture,
      kind: 'character',
      morphemes: [name],
      suffixKey: 'k',
    })),
    rejectedByAuditCount: 0,
    rejectedByDiversityCount: 0,
    exhausted: false,
    auditedAgainstExistingCount: 0,
    effectiveAllowAdult: false,
  };
}

describe('UI-2 CulturalNameDicePopover & CardForm integration', () => {
  const originalDesktop = (window as { closureDesktop?: unknown }).closureDesktop;

  beforeEach(() => {
    useAppStore.setState({ resolvedLocale: 'zh-CN' } as Partial<
      ReturnType<typeof useAppStore.getState>
    >);
  });

  afterEach(() => {
    cleanup();
    (window as { closureDesktop?: unknown }).closureDesktop = originalDesktop;
    vi.restoreAllMocks();
  });

  it('renders trigger in CardForm for character/location/organization and hides for prop or readOnly', async () => {
    const onSave = vi.fn();
    const { rerender } = render(
      <CardForm
        card={makeCharCard({ id: 'c1', name: '沈言' })}
        projectPath="/proj"
        onSave={onSave}
      />,
    );
    expect(await screen.findByTestId('card-random-name-btn')).toBeTruthy();

    rerender(
      <CardForm
        card={{
          id: 'l1',
          type: 'location',
          name: '青溪镇',
          status: 'active',
          tags: [],
          relationships: [],
          sourceRefs: [],
        }}
        projectPath="/proj"
        onSave={onSave}
      />,
    );
    expect(await screen.findByTestId('card-random-name-btn')).toBeTruthy();

    rerender(
      <CardForm
        card={{
          id: 'o1',
          type: 'organization',
          name: '天机阁',
          status: 'active',
          tags: [],
          relationships: [],
          sourceRefs: [],
        }}
        projectPath="/proj"
        onSave={onSave}
      />,
    );
    expect(await screen.findByTestId('card-random-name-btn')).toBeTruthy();

    rerender(
      <CardForm
        card={makePropCard({ id: 'p1', name: '断剑' })}
        projectPath="/proj"
        onSave={onSave}
      />,
    );
    expect(screen.queryByTestId('card-random-name-btn')).toBeNull();

    rerender(
      <CardForm
        card={makeCharCard({ id: 'c1', name: '沈言' })}
        projectPath="/proj"
        readOnly
        onSave={onSave}
      />,
    );
    expect(screen.queryByTestId('card-random-name-btn')).toBeNull();
  });

  it('fetches 6 names via IPC, supports culture switch & reroll, and fills name on click', async () => {
    const genMock = vi
      .fn()
      .mockResolvedValueOnce(
        mockNamingResult(['裴守安', '孟知衡', '梁文宁', '杜延礼', '魏启和', '韩思诚']),
      )
      .mockResolvedValueOnce(
        mockNamingResult(['裴守安', '孟知衡', '梁文宁', '杜延礼', '魏启和', '韩思诚']),
      )
      .mockResolvedValueOnce(
        mockNamingResult(['白昼寒', '冷霜客', '陆孤舟', '顾青衫', '楚听雪', '叶断鸿'], 'cn_wuxia'),
      )
      .mockResolvedValueOnce(
        mockNamingResult(['秦无咎', '江夜雨', '谢惊风', '苏挽月', '萧长歌', '温如玉'], 'cn_wuxia'),
      );
    (window as { closureDesktop?: unknown }).closureDesktop = {
      setting: { generateCulturalNames: genMock },
    };

    const onSelectName = vi.fn();
    render(
      <CulturalNameDicePopover
        cardType="character"
        projectPath="/proj/book"
        onSelectName={onSelectName}
      />,
    );

    fireEvent.click(screen.getByTestId('card-random-name-btn'));
    await waitFor(() => expect(genMock).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('card-random-name-popover')).toBeTruthy();

    // Single click toggles closed cleanly via Fluent PopoverTrigger onOpenChange (no double toggle)
    fireEvent.click(screen.getByTestId('card-random-name-btn'));
    await waitFor(() => expect(screen.queryByTestId('card-random-name-popover')).toBeNull());
    fireEvent.click(screen.getByTestId('card-random-name-btn'));
    await waitFor(() => expect(genMock).toHaveBeenCalledTimes(2));
    expect(genMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        projectPath: '/proj/book',
        culture: 'cn_classical',
        cardType: 'character',
        count: 6,
      }),
    );
    expect(await screen.findAllByTestId('card-random-name-candidate')).toHaveLength(6);

    fireEvent.change(screen.getByTestId('card-random-name-culture'), {
      target: { value: 'cn_wuxia' },
    });
    await waitFor(() => expect(genMock).toHaveBeenCalledTimes(3));
    expect(genMock).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ culture: 'cn_wuxia', cardType: 'character', count: 6 }),
    );
    expect(await screen.findByText('白昼寒')).toBeTruthy();

    fireEvent.click(screen.getByTestId('card-random-name-refresh'));
    await waitFor(() => expect(genMock).toHaveBeenCalledTimes(4));
    const seed3 = genMock.mock.calls[2]?.[0]?.seed;
    const seed4 = genMock.mock.calls[3]?.[0]?.seed;
    expect(seed4).not.toBe(seed3);

    const candidateBtn = await screen.findByText('秦无咎');
    fireEvent.click(candidateBtn);
    expect(onSelectName).toHaveBeenCalledWith('秦无咎');
    await waitFor(() => expect(screen.queryByTestId('card-random-name-popover')).toBeNull());
  });

  it('guards against stale IPC responses and surfaces errors gracefully', async () => {
    let resolveFirst!: (v: GenerateCulturalNamesIpcResult) => void;
    const genMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<GenerateCulturalNamesIpcResult>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(mockNamingResult(['新候选一'], 'jp_classical'));
    (window as { closureDesktop?: unknown }).closureDesktop = {
      setting: { generateCulturalNames: genMock },
    };

    render(<CulturalNameDicePopover cardType="location" onSelectName={vi.fn()} />);
    fireEvent.click(screen.getByTestId('card-random-name-btn'));
    await waitFor(() => expect(genMock).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByTestId('card-random-name-culture'), {
      target: { value: 'jp_classical' },
    });
    await waitFor(() => expect(screen.getByText('新候选一')).toBeTruthy());

    resolveFirst(mockNamingResult(['过期候选']));
    await new Promise((r) => setTimeout(r, 15));
    expect(screen.queryByText('过期候选')).toBeNull();
    expect(screen.getByText('新候选一')).toBeTruthy();

    genMock.mockRejectedValueOnce(new Error('network fail'));
    fireEvent.click(screen.getByTestId('card-random-name-refresh'));
    await waitFor(() => expect(screen.getByTestId('card-random-name-popover')).toBeTruthy());
    expect(screen.queryByText('新候选一')).toBeNull();
  });
});

describe('UI-7 propCustodyRadar & PropCustodyAlertStrip', () => {
  afterEach(() => {
    cleanup();
  });

  it('enforces dual-track filtering and detects split custody & stale appearances', () => {
    const cards = [
      makeCharCard({ id: 'char_lin', name: '林渊' }),
      makeCharCard({ id: 'char_su', name: '苏晚' }),
      makeCharCard({
        id: 'char_adult',
        name: '禁忌角色',
        content_rating: { r18: true },
      } as Partial<AssetCard> & { id: string; name: string }),
      makePropCard({
        id: 'prop_jade',
        name: '玄玉佩',
        tier: 'core',
        basics: { ownerId: 'char_lin', holderId: 'char_su' },
      }),
      makePropCard({
        id: 'prop_same',
        name: '青锋剑',
        tier: 'core',
        basics: { ownerId: 'char_lin', holderId: '林渊' },
      }),
      makePropCard({
        id: 'prop_minor',
        name: '粗陶碗',
        tier: 'micro',
      }),
      makePropCard({
        id: 'prop_adult',
        name: '成人道具密物',
        tier: 'core',
        tags: ['r18'],
        basics: { ownerId: 'char_lin', holderId: 'char_adult' },
      }),
    ];

    const chapters = Array.from({ length: 11 }, (_, idx) => ({
      order: idx + 1,
      title: `第 ${idx + 1} 章`,
      summary: idx === 0 ? '玄玉佩首次现身' : idx === 9 ? '林渊挥舞青锋剑' : '日常赶路',
    }));

    const allAges = scanPropCustodyAlerts({
      assetCards: cards,
      chapters,
      allowAdult: false,
      staleChapterGap: 8,
    });
    expect(allAges.some((a) => a.propId === 'prop_adult')).toBe(false);
    expect(allAges.some((a) => a.holderLabel === '禁忌角色')).toBe(false);
    expect(allAges.some((a) => a.propId === 'prop_minor')).toBe(false);
    // ownerId === 'char_lin' and holderId === '林渊' resolve to the same character -> no false split
    expect(allAges.some((a) => a.propId === 'prop_same' && a.kind === 'custody_split')).toBe(false);

    const jadeSplit = allAges.find((a) => a.propId === 'prop_jade' && a.kind === 'custody_split');
    expect(jadeSplit).toMatchObject({ ownerLabel: '林渊', holderLabel: '苏晚' });
    const jadeStale = allAges.find(
      (a) => a.propId === 'prop_jade' && a.kind === 'stale_appearance',
    );
    expect(jadeStale).toMatchObject({ lastMentionChapterOrder: 1, chapterGap: 10 });

    const adultTrack = scanPropCustodyAlerts({
      assetCards: cards,
      chapters,
      allowAdult: true,
      staleChapterGap: 8,
    });
    expect(adultTrack.some((a) => a.propId === 'prop_adult' && a.kind === 'custody_split')).toBe(
      true,
    );
    expect(adultTrack.some((a) => a.propId === 'prop_adult' && a.neverMentioned === true)).toBe(
      true,
    );
  });

  it('resolves allowAdult fail-closed by default and for 00000 / public_serialized', () => {
    expect(resolveRadarAllowAdult({ project: null })).toBe(false);
    expect(resolveRadarAllowAdult({ project: { contentMode: 'all_ages' } })).toBe(false);
    expect(
      resolveRadarAllowAdult({
        project: { isSandboxShowcase: true, contentRating: { r18: true } },
        writingRulesProfile: 'dual_track_hybrid',
      }),
    ).toBe(false);
    expect(
      resolveRadarAllowAdult({
        project: { contentRating: { r18: true }, contentMode: 'adult_native_r18' },
        writingRulesProfile: 'public_serialized',
      }),
    ).toBe(false);
    expect(resolveRadarAllowAdult({ project: { contentRating: { r18: true } } })).toBe(true);
    expect(
      resolveRadarAllowAdult({ project: null, writingRulesProfile: 'dual_track_hybrid' }),
    ).toBe(true);
  });

  it('uses below-end positioning and single PopoverTrigger in CulturalNameDicePopover', () => {
    const src = readFileSync(
      resolve(__dirname, '../src/features/setting/CulturalNameDicePopover.tsx'),
      'utf8',
    );
    expect(src).toContain('positioning="below-end"');
    expect(src).not.toContain('onClick={() => setOpen');
  });

  it('renders nothing when alerts are empty and navigates to prop card on click', () => {
    const onOpen = vi.fn();
    const { container, rerender } = render(
      <PropCustodyAlertStrip alerts={[]} onOpenPropCard={onOpen} />,
    );
    expect(container.firstChild).toBeNull();

    rerender(
      <PropCustodyAlertStrip
        alerts={[
          {
            id: 'split:prop_jade',
            kind: 'custody_split',
            propId: 'prop_jade',
            propName: '玄玉佩',
            ownerLabel: '林渊',
            holderLabel: '苏晚',
          },
        ]}
        onOpenPropCard={onOpen}
      />,
    );
    const btn = screen.getByTestId('prop-custody-alert-btn');
    fireEvent.click(btn);
    expect(onOpen).toHaveBeenCalledWith('prop_jade');
  });

  it('embeds prop custody strip inside ForeshadowRadarBand and opens setting page on click', () => {
    const selectSettingCard = vi.fn();
    const requestSettingDetailOpen = vi.fn();
    const setActivePage = vi.fn();
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { name: 'Demo', path: '/p', type: 'novel' },
    } as Partial<ReturnType<typeof useAppStore.getState>>);
    useAppStore.setState({
      creativeFields: {
        promise_registry: {
          promises: [],
          beats: [],
          arrangements: [],
          occurrences: [],
          version: 0,
          updatedBy: 'user',
        },
        episode_outlines: [],
        scene_graph: undefined,
        asset_cards: [
          makeCharCard({ id: 'c1', name: '林渊' }),
          makeCharCard({ id: 'c2', name: '苏晚' }),
          makePropCard({ id: 'p_key', name: '星纹符', basics: { ownerId: 'c1', holderId: 'c2' } }),
          makePropCard({
            id: 'p_r18',
            name: '秘药',
            tags: ['adult_only'],
            basics: { ownerId: 'c1', holderId: 'c2' },
          }),
        ],
      },
      novelChapters: [],
      projectWritingRulesByPath: {},
      selectSettingCard,
      requestSettingDetailOpen,
      setActivePage,
    } as Partial<ReturnType<typeof useAppStore.getState>>);

    render(<ForeshadowRadarBand chapterTrackCount={4} />);
    expect(screen.getByTestId('prop-custody-alert-strip')).toBeTruthy();
    const buttons = screen.getAllByTestId('prop-custody-alert-btn');
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);
    expect(selectSettingCard).toHaveBeenCalledWith('p_key');
    expect(requestSettingDetailOpen).toHaveBeenCalledTimes(1);
    expect(setActivePage).toHaveBeenCalledWith('setting');
  });
});
