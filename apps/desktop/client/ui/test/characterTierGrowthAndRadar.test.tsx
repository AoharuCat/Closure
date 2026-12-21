import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ArcBeat,
  CharacterAssetCard,
  GrowthCurve,
  RelationshipGraph,
} from '@closure/shared-contracts';
import { CharacterPipelineRadarView } from '../src/features/setting/CharacterPipelineRadarView';
import { CharacterTierStudioSection } from '../src/features/setting/CharacterTierStudioSection';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';

function makeCharCard(overrides: Partial<CharacterAssetCard> = {}): CharacterAssetCard {
  return {
    id: overrides.id ?? 'char-a-1',
    type: 'character',
    name: overrides.name ?? 'Lin Yue',
    status: 'active',
    tier: 'core',
    characterTier: overrides.characterTier ?? 'A',
    tags: overrides.tags ?? [],
    relationships: overrides.relationships ?? [],
    sourceRefs: overrides.sourceRefs ?? [],
    summary: overrides.summary ?? 'Rival swordsmith carrying an old guild debt',
    ...overrides,
  };
}

const makeTranslator = (locale: string) => (key: string, vars?: Record<string, string | number>) =>
  translate(locale, key, vars);

describe('CharacterTier growth curve (A-tier), milestones editor, and pipeline radar', () => {
  beforeEach(() => {
    useAppStore.setState({
      currentProject: {
        projectId: 'proj-radar',
        name: 'RadarProj',
        path: '/proj-radar',
        type: 'novel',
      },
      resolvedLocale: 'zh-CN',
      creativeFields: {
        asset_cards: [],
        growth_curve: [],
        arc_registry: { beats: [] },
        relationship_graph: { nodes: [], edges: [] },
        episode_outlines: [
          { id: 'EP-01', index: 1, title: 'Opening' },
          { id: 'EP-05', index: 5, title: 'Turning' },
        ],
      },
      novelChapters: [],
      fieldMetadata: {},
    } as any);
  });

  afterEach(() => {
    cleanup();
  });

  it('allows A-tier character to initialize growth_curve and edit/reorder/delete turning_points & regressions while preserving sibling curves', () => {
    const cardA = makeCharCard({ id: 'char-a', name: '沈夜', characterTier: 'A' });
    const siblingCurve: GrowthCurve = {
      character_id: 'char-s-other',
      start_state: '保持沉默',
      turning_points: [],
      regressions: [],
      linked_episode_ids: [],
    };
    let curves: GrowthCurve[] = [siblingCurve];
    const onSaveGrowthCurve = vi.fn((next: GrowthCurve[]) => {
      curves = next;
    });
    const t = makeTranslator('zh-CN');

    const { container, rerender } = render(
      <CharacterTierStudioSection
        card={cardA}
        growthCurveRaw={curves}
        cTierExpanded={false}
        onToggleCTierExpanded={vi.fn()}
        onSaveCard={vi.fn()}
        onSaveGrowthCurve={onSaveGrowthCurve}
        episodeSuggestions={[{ value: 'EP-01', gloss: 'EP-01 · Opening' }]}
        t={t}
      />,
    );

    const initBtn = container.querySelector('[data-character-init-growth-curve]');
    expect(initBtn).not.toBeNull();
    fireEvent.click(initBtn!);
    expect(curves).toHaveLength(2);
    expect(curves.find((c) => c.character_id === 'char-s-other')).toEqual(siblingCurve);

    const renderWithCurves = () =>
      rerender(
        <CharacterTierStudioSection
          card={cardA}
          growthCurveRaw={curves}
          cTierExpanded={false}
          onToggleCTierExpanded={vi.fn()}
          onSaveCard={vi.fn()}
          onSaveGrowthCurve={onSaveGrowthCurve}
          episodeSuggestions={[{ value: 'EP-01', gloss: 'EP-01 · Opening' }]}
          t={t}
        />,
      );

    renderWithCurves();

    // Add two turning points
    fireEvent.click(container.querySelector('[data-turning-point-add]')!);
    renderWithCurves();
    fireEvent.click(container.querySelector('[data-turning-point-add]')!);
    renderWithCurves();

    let curveA = curves.find((c) => c.character_id === 'char-a')!;
    expect(curveA.turning_points).toHaveLength(2);

    // Edit first turning point text & set revealLayer
    const tpLayer0 = container.querySelector('[data-turning-point-layer="0"]') as HTMLSelectElement;
    fireEvent.change(tpLayer0, { target: { value: 'L3_vulnerability' } });
    renderWithCurves();

    const tpTextInputs = container.querySelectorAll('[data-turning-point-index] textarea');
    fireEvent.change(tpTextInputs[0], { target: { value: '裂痕初显' } });
    fireEvent.blur(tpTextInputs[0]);
    renderWithCurves();
    fireEvent.change(tpTextInputs[1], { target: { value: '雨夜摊牌' } });
    fireEvent.blur(tpTextInputs[1]);
    renderWithCurves();

    // Add episode chip on first turning point
    const epInputs = container.querySelectorAll('[data-turning-point-index] .card-form-chip-input');
    fireEvent.change(epInputs[0], { target: { value: 'EP-01' } });
    fireEvent.keyDown(epInputs[0], { key: 'Enter' });
    renderWithCurves();

    curveA = curves.find((c) => c.character_id === 'char-a')!;
    expect(curveA.turning_points[0]).toEqual({
      turning_point: '裂痕初显',
      linked_episode_ids: ['EP-01'],
      revealLayer: 'L3_vulnerability',
    });

    // Move second turning point up (swap 0 and 1)
    fireEvent.click(container.querySelector('[data-turning-point-move-up="1"]')!);
    renderWithCurves();
    curveA = curves.find((c) => c.character_id === 'char-a')!;
    expect(curveA.turning_points[0].turning_point).toBe('雨夜摊牌');
    expect(curveA.turning_points[1].turning_point).toBe('裂痕初显');
    expect(curveA.turning_points[1].revealLayer).toBe('L3_vulnerability');

    // Clear revealLayer on index 1 -> removes key
    const tpLayer1 = container.querySelector('[data-turning-point-layer="1"]') as HTMLSelectElement;
    fireEvent.change(tpLayer1, { target: { value: '' } });
    renderWithCurves();
    curveA = curves.find((c) => c.character_id === 'char-a')!;
    expect(curveA.turning_points[1].revealLayer).toBeUndefined();
    expect('revealLayer' in curveA.turning_points[1]).toBe(false);

    // Delete first turning point
    fireEvent.click(container.querySelector('[data-turning-point-delete="0"]')!);
    renderWithCurves();
    curveA = curves.find((c) => c.character_id === 'char-a')!;
    expect(curveA.turning_points).toHaveLength(1);
    expect(curveA.turning_points[0].turning_point).toBe('裂痕初显');

    // Add, edit, delete regression
    fireEvent.click(container.querySelector('[data-regression-add]')!);
    renderWithCurves();
    const regInput = container.querySelector(
      '[data-regression-index="0"] input',
    ) as HTMLInputElement;
    fireEvent.change(regInput, { target: { value: '再度闭嘴退缩' } });
    fireEvent.blur(regInput);
    renderWithCurves();
    curveA = curves.find((c) => c.character_id === 'char-a')!;
    expect(curveA.regressions).toEqual(['再度闭嘴退缩']);

    fireEvent.click(container.querySelector('[data-regression-delete="0"]')!);
    renderWithCurves();
    curveA = curves.find((c) => c.character_id === 'char-a')!;
    expect(curveA.regressions).toEqual([]);
    expect(curves.find((c) => c.character_id === 'char-s-other')).toEqual(siblingCurve);
  });

  it('enforces read-only guard for locked growth_curve and sandbox showcase projects', () => {
    const cardA = makeCharCard({ id: 'char-a-lock', name: 'LockedChar', characterTier: 'A' });
    const curve: GrowthCurve = {
      character_id: 'char-a-lock',
      start_state: 'Initial',
      turning_points: [{ turning_point: 'TP1', linked_episode_ids: [], revealLayer: 'L1_hook' }],
      regressions: ['Reg1'],
      linked_episode_ids: [],
    };
    const onSaveGrowthCurve = vi.fn();
    const t = makeTranslator('zh-CN');

    const { container, rerender } = render(
      <CharacterTierStudioSection
        card={cardA}
        growthCurveRaw={[curve]}
        growthCurveLocked
        cTierExpanded={false}
        onToggleCTierExpanded={vi.fn()}
        onSaveCard={vi.fn()}
        onSaveGrowthCurve={onSaveGrowthCurve}
        t={t}
      />,
    );

    expect(container.querySelector('[data-turning-point-add]')).toBeNull();
    expect(container.querySelector('[data-turning-point-delete="0"]')).toBeNull();
    expect(container.querySelector('[data-regression-add]')).toBeNull();
    expect(container.querySelector('[data-regression-delete="0"]')).toBeNull();
    expect(
      (container.querySelector('[data-turning-point-layer="0"]') as HTMLSelectElement).disabled,
    ).toBe(true);

    // Sandbox showcase (both flag and 00000 projectId fallback) blocks init on empty A-tier curve
    useAppStore.setState({
      currentProject: {
        projectId: '00000',
        name: 'Sandbox',
        path: '/sandbox',
        type: 'novel',
      },
    } as any);
    rerender(
      <CharacterTierStudioSection
        card={cardA}
        growthCurveRaw={[]}
        cTierExpanded={false}
        onToggleCTierExpanded={vi.fn()}
        onSaveCard={vi.fn()}
        onSaveGrowthCurve={onSaveGrowthCurve}
        t={t}
      />,
    );
    expect(container.querySelector('[data-character-init-growth-curve]')).toBeNull();
    expect(onSaveGrowthCurve).not.toHaveBeenCalled();
  });

  it('renders B/C tier as null, hides warnings when healthy, and displays all 4 risk warnings + peer cast collapsible', () => {
    const protag = makeCharCard({
      id: 'char-protag',
      name: 'Hero',
      characterTier: 'S',
      basics: { functionalRole: '主角' },
    });
    const charA = makeCharCard({ id: 'char-risk', name: 'RiskAlly', characterTier: 'A' });
    const charPeer = makeCharCard({ id: 'char-peer', name: 'PeerRival', characterTier: 'A' });
    const charB = makeCharCard({ id: 'char-b', name: 'MinorB', characterTier: 'B' });
    const tEn = makeTranslator('en-US');

    // B/C zero render
    const bRender = render(
      <CharacterPipelineRadarView
        cardId={charB.id}
        card={charB}
        effectiveTier="B"
        assetCards={[protag, charB]}
        t={tEn}
      />,
    );
    expect(bRender.container.firstChild).toBeNull();
    bRender.unmount();

    // Healthy S-tier character -> zero warning notices
    const healthyGraph: RelationshipGraph = {
      nodes: [
        { id: 'n-p', assetCardId: 'char-protag', type: 'character', label: 'Hero' },
        { id: 'n-a', assetCardId: 'char-risk', type: 'character', label: 'RiskAlly' },
        { id: 'n-r', assetCardId: 'char-peer', type: 'character', label: 'PeerRival' },
      ],
      edges: [{ id: 'e-1', from: 'n-a', to: 'n-r', type: 'rivalry' } as any],
    };
    const healthyBeats: ArcBeat[] = [
      {
        arcKind: 'growth',
        arcRef: 'growth:char-protag',
        episodeId: 'EP-01',
        episodeIndex: 1,
        revealLayer: 'L2_daily',
      } as ArcBeat,
    ];
    const healthyRender = render(
      <CharacterPipelineRadarView
        cardId={protag.id}
        card={protag}
        effectiveTier="S"
        assetCards={[protag, charA, charPeer]}
        arcRegistry={healthyBeats}
        relationshipGraph={healthyGraph}
        currentOrdinal={2}
        t={tEn}
      />,
    );
    expect(healthyRender.container.querySelector('[data-radar-warnings]')).toBeNull();
    healthyRender.unmount();

    // Risky A-tier character: L1 stagnant (entered ch1, current ch8 -> 8 chapters since present with L1? Use mentionRows ch1..ch3 so stagnantAtL1=true AND longAbsent=true),
    // plannedNextLayer=L3_vulnerability without L2 -> needsL2WarmupBeforeDarkTurn=true, no non-protag edges -> sunflowerRisk=true.
    const riskCurve: GrowthCurve = {
      character_id: charA.id,
      start_state: 'Cold',
      turning_points: [
        { turning_point: 'Break', linked_episode_ids: ['EP-05'], revealLayer: 'L3_vulnerability' },
      ],
      regressions: [],
      linked_episode_ids: [],
    };
    const riskBeats: ArcBeat[] = [
      {
        arcKind: 'growth',
        arcRef: `growth:${charA.id}`,
        episodeId: 'EP-01',
        episodeIndex: 1,
        revealLayer: 'L1_hook',
      } as ArcBeat,
    ];
    const mentionRows = [
      { characterId: charA.id, ordinal: 1, presence: 'present' as const },
      { characterId: charA.id, ordinal: 2, presence: 'present' as const },
      { characterId: charA.id, ordinal: 3, presence: 'present' as const },
    ];
    const onOpenGraph = vi.fn();
    const onOpenCard = vi.fn();

    const { container } = render(
      <CharacterPipelineRadarView
        cardId={charA.id}
        card={charA}
        effectiveTier="A"
        assetCards={[protag, charA, charPeer]}
        growthCurveRaw={[riskCurve]}
        arcRegistry={riskBeats}
        mentionRows={mentionRows}
        relationshipGraph={{ nodes: [], edges: [] }}
        currentOrdinal={10}
        onOpenGraph={onOpenGraph}
        onOpenCard={onOpenCard}
        t={tEn}
      />,
    );

    expect(container.querySelector('[data-onion-step="L1_hook"]')?.getAttribute('data-state')).toBe(
      'reached',
    );
    expect(
      container.querySelector('[data-onion-step="L3_vulnerability"]')?.getAttribute('data-state'),
    ).toBe('next');

    expect(container.querySelector('[data-radar-warn="missing-l2"]')).not.toBeNull();
    expect(container.querySelector('[data-radar-warn="stagnant-l1"]')).not.toBeNull();
    expect(container.querySelector('[data-radar-warn="long-absent"]')).not.toBeNull();
    expect(container.querySelector('[data-radar-warn="sunflower"]')).not.toBeNull();

    // Verify graph action button fires callback
    const graphBtn = screen.getByTestId('radar-open-graph-btn');
    fireEvent.click(graphBtn);
    expect(onOpenGraph).toHaveBeenCalledTimes(1);

    // Peer cast summary defaults to collapsed, expands to show PeerRival with onOpenCard
    expect(container.querySelector('[data-radar-cast-peer="char-peer"]')).toBeNull();
    const toggleBtn = container.querySelector('.char-pipeline-radar__cast-header')!;
    fireEvent.click(toggleBtn);
    const peerBtn = container.querySelector('[data-radar-open-card="char-peer"]')!;
    fireEvent.click(peerBtn);
    expect(onOpenCard).toHaveBeenCalledWith('char-peer');

    // Critical i18n invariant: in en-US locale, NEVER leak hardcoded Chinese preWriteOnionHint
    // (only check when real en-US YAML keys are loaded; skip if key falls back to literal key path).
    const radarText = container.textContent ?? '';
    expect(radarText).not.toContain('缺L2日常蓄水');
    expect(radarText).not.toContain('禁提前掀底牌');
    expect(radarText).not.toContain('宜召回');
    expect(radarText).not.toContain('未登场');
  });
});
