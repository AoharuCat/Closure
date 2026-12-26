import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PromisesAndArcsTab } from '../src/features/structure/tabs/PromisesAndArcsTab';
import { useAppStore } from '../src/shared/store/appStore';

const PROJECT_PATH = 'C:/tmp/test-book-pa';

function setupStore(opts: {
  adult: boolean;
  promises?: unknown[];
  arrangements?: unknown[];
  occurrences?: unknown[];
  beats?: unknown[];
  assetCards?: unknown[];
  growthCurve?: unknown;
  arcRegistry?: unknown;
  chaptersCount?: number;
}) {
  const updateField = vi.fn();
  const chapters = Array.from({ length: opts.chaptersCount ?? 15 }, (_, idx) => ({
    id: `ch-${idx}`,
    title: `Chapter ${idx + 1}`,
    sections: [],
  }));
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    currentProject: {
      path: PROJECT_PATH,
      name: 'Test Book',
      isSandboxShowcase: false,
      contentRating: { mode: opts.adult ? 'dual_track_hybrid' : 'public_only' },
    } as never,
    projectWritingRulesByPath: {
      [PROJECT_PATH]: {
        bookDistributionProfile: opts.adult ? 'dual_track_hybrid' : 'public_serialized',
      },
    } as never,
  } as never);
  useAppStore.setState({
    novelChapters: chapters as never,
    creativeFields: {
      promise_registry: {
        promises: opts.promises ?? [],
        beats: opts.beats ?? [],
        arrangements: opts.arrangements ?? [],
        occurrences: opts.occurrences ?? [],
        version: 3,
        updatedBy: 'user',
      },
      episode_outlines: [
        { id: 'ep-0', index: 0, title: 'Opening', phase_ref: 'vol-1' },
        { id: 'ep-2', index: 2, title: 'Rising', phase_ref: 'vol-1' },
        { id: 'ep-14', index: 14, title: 'Current', phase_ref: 'vol-2' },
      ],
      scene_graph: {
        nodes: [
          {
            id: 'sc-open',
            placement: { status: 'scheduled', episodeIds: ['ep-0'] },
            presentationOrder: { chapter: 0, pos: 0 },
          },
          {
            id: 'sc-rise',
            placement: { status: 'scheduled', episodeIds: ['ep-2'] },
            presentationOrder: { chapter: 2, pos: 0 },
          },
        ],
        edges: [],
      },
      asset_cards: opts.assetCards ?? [],
      growth_curve: opts.growthCurve ?? [],
      arc_registry: opts.arcRegistry ?? { beats: [], version: 0, updatedBy: 'agent' },
    } as never,
    updateField,
  } as never);
  return { updateField };
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('PromisesAndArcsTab dual-track fail-closed security', () => {
  it('hides adult/malformed promises and renders zero ratingScope DOM under public_only', () => {
    setupStore({
      adult: false,
      promises: [
        {
          id: 'p-gen',
          title: 'Public Hook',
          summary: 'Visible',
          category: 'plot_hook',
          volumeId: 'vol-public',
          status: 'open',
        },
        {
          id: 'p-adult',
          title: 'Adult Secret',
          summary: 'Hidden',
          ratingScope: 'adult_only',
          volumeId: 'secret-adult-vol',
          status: 'open',
        },
        {
          id: 'p-legacy-adult',
          title: 'Legacy Comment Adult',
          summary: 'Hidden too',
          volumeId: 'legacy-adult-vol',
          notes: '<!-- closure-foreshadow-meta: {"adultOnly": true} -->',
          status: 'open',
        },
        {
          id: 'p-malformed',
          title: 'Broken Comment FailClosed',
          summary: 'Must hide',
          volumeId: 'broken-meta-vol',
          notes: '<!-- closure-foreshadow-meta: {unclosed',
          status: 'open',
        },
      ],
    });

    const { container } = render(<PromisesAndArcsTab onSelectScene={vi.fn()} />);

    expect(screen.getByText('Public Hook')).toBeTruthy();
    expect(screen.queryByText('Adult Secret')).toBeNull();
    expect(screen.queryByText('Legacy Comment Adult')).toBeNull();
    expect(screen.queryByText('Broken Comment FailClosed')).toBeNull();
    expect(container.innerHTML).toContain('vol-public');
    expect(container.innerHTML).not.toMatch(/secret-adult-vol|legacy-adult-vol|broken-meta-vol/);

    fireEvent.click(screen.getByRole('button', { name: /新建伏笔/ }));
    expect(screen.getByTestId('promise-create-form')).toBeTruthy();
    expect(screen.queryByTestId('promise-rating-scope-select')).toBeNull();
    expect(container.innerHTML).not.toMatch(/adult_only|ratingScope|仅限成人轨|内容轨/);

    fireEvent.click(screen.getByRole('button', { name: 'Public Hook' }));
    expect(screen.getByTestId('promise-detail-editor')).toBeTruthy();
    expect(container.innerHTML).not.toMatch(/adult_only|ratingScope|仅限成人轨|内容轨/);
  });

  it('exposes ratingScope selector and badge under dual_track_hybrid', () => {
    setupStore({
      adult: true,
      promises: [
        {
          id: 'p-adult',
          title: 'Dual Track Item',
          summary: 'Visible in adult mode',
          ratingScope: 'adult_only',
          status: 'open',
        },
      ],
    });

    render(<PromisesAndArcsTab onSelectScene={vi.fn()} />);
    expect(screen.getByText('Dual Track Item')).toBeTruthy();
    expect(screen.getByTestId('promise-scope-badge-p-adult')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /新建伏笔/ }));
    expect(screen.getByTestId('promise-rating-scope-select')).toBeTruthy();
  });
});

describe('PromiseLedgerPanel unified milestones and Gantt switch', () => {
  it('merges milestones/legacy beats, toggles List/Gantt, jumps scene, and verifies milestone', () => {
    const onSelectScene = vi.fn();
    const { updateField } = setupStore({
      adult: false,
      promises: [
        {
          id: 'p-1',
          title: 'Iron Key Mystery',
          summary: 'Who forged it',
          category: 'item_clue',
          customTag: 'artifact-tag',
          volumeId: 'vol-1',
          lockedFields: ['title'],
          cadenceChapters: 5,
          status: 'open',
          milestones: [
            { id: 'ms-1', track: 'planned', beat: 'plant', episodeId: 'ep-0', sceneId: 'sc-open' },
          ],
        },
      ],
      occurrences: [
        {
          id: 'occ-1',
          promiseId: 'p-1',
          kind: 'advance',
          episodeId: 'ep-2',
          sceneRef: 'sc-rise',
        },
      ],
    });

    render(<PromisesAndArcsTab onSelectScene={onSelectScene} />);
    expect(screen.getByText('Iron Key Mystery')).toBeTruthy();
    expect(screen.getByText('artifact-tag')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Ch1 plant' }));
    expect(onSelectScene).toHaveBeenCalledWith('sc-open');

    fireEvent.click(screen.getByTestId('pa-ledger-mode-gantt'));
    expect(screen.getByTestId('promise-gantt-board')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Iron Key Mystery Ch3 advance' }));
    expect(onSelectScene).toHaveBeenCalledWith('sc-rise');

    fireEvent.click(screen.getByTestId('pa-ledger-mode-table'));
    fireEvent.click(screen.getByRole('button', { name: 'Iron Key Mystery' }));
    const verifyButtons = screen.getAllByRole('button', { name: /核验兑现/ });
    fireEvent.click(verifyButtons[0]);
    expect(updateField).toHaveBeenCalledWith(
      'promise_registry',
      expect.objectContaining({
        version: 4,
        updatedBy: 'user',
        promises: expect.arrayContaining([
          expect.objectContaining({
            id: 'p-1',
            milestones: expect.arrayContaining([
              expect.objectContaining({ id: 'ms-1', track: 'manuscript_verified' }),
            ]),
          }),
        ]),
      }),
    );
  });
});

describe('ArcsAndDecisionsPanel arcs radar and ADR persistence', () => {
  it('renders S/A arcs with stagnation alert, hides adult cards, and persists ADR actions', async () => {
    const onJumpToSettingCard = vi.fn();
    const loadProjectDocument = vi.fn().mockResolvedValue({
      novel: {
        story_decisions: [
          {
            id: 'dec-1',
            summary: 'Keep mentor alive until Vol 2',
            reason: 'Needed for mid-book betrayal',
            risk: 'Pacing may soften',
            status: 'open',
            source: 'user',
            createdAt: '2026-12-26T00:00:00Z',
          },
          {
            id: 'dec-adult-flag',
            summary: 'Hidden adult_only flag decision',
            reason: 'Must stay hidden',
            risk: 'R',
            status: 'open',
            source: 'user',
            adult_only: true,
            createdAt: '2026-12-26T00:00:00Z',
          },
          {
            id: 'dec-adult-rail',
            summary: 'Hidden adult rail decision',
            reason: 'Must stay hidden',
            risk: 'R',
            status: 'open',
            source: 'user',
            rail: 'adult_only',
            createdAt: '2026-12-26T00:00:00Z',
          },
          {
            id: 'dec-unknown-scope',
            summary: 'Hidden unknown rating_scope decision',
            reason: 'Must stay hidden',
            risk: 'R',
            status: 'open',
            source: 'user',
            rating_scope: 'unknown',
            createdAt: '2026-12-26T00:00:00Z',
          },
        ],
      },
    });
    const applyAgentFieldPatch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('closureDesktop', {
      project: { loadProjectDocument },
      setting: { applyAgentFieldPatch },
    });

    setupStore({
      adult: false,
      chaptersCount: 18,
      assetCards: [
        { id: 'char-hero', type: 'character', name: 'Lin', tier: 'S' },
        {
          id: 'char-adult',
          type: 'character',
          name: 'Restricted',
          tier: 'A',
          ratingScope: 'adult_only',
        },
        {
          id: 'char-unknown-scope',
          type: 'character',
          name: 'UnknownScopeChar',
          tier: 'A',
          rating_scope: 'unknown',
        },
        {
          id: 'char-adult-rail',
          type: 'character',
          name: 'AdultRailChar',
          tier: 'S',
          rail: 'adult_only',
        },
      ],
      growthCurve: [
        {
          character_id: 'char-hero',
          start_state: 'Timid',
          end_state: 'Resolute',
          turning_points: [{ turning_point: 'Oath', revealLayer: 'L3' }],
          regressions: ['Hesitated at the gate'],
        },
      ],
      arcRegistry: {
        beats: [
          {
            id: 'b-1',
            arcRef: 'growth:char-hero',
            arcKind: 'growth',
            action: 'advance',
            episodeId: 'ep-0',
            episodeIndex: 0,
          },
        ],
        version: 1,
        updatedBy: 'agent',
      },
    });

    render(
      <PromisesAndArcsTab onSelectScene={vi.fn()} onJumpToSettingCard={onJumpToSettingCard} />,
    );
    fireEvent.click(screen.getByTestId('pa-subtab-arcs'));

    expect(screen.getByText('Lin')).toBeTruthy();
    expect(screen.queryByText('Restricted')).toBeNull();
    expect(screen.queryByText('UnknownScopeChar')).toBeNull();
    expect(screen.queryByText('AdultRailChar')).toBeNull();
    expect(screen.getByTestId('arc-stagnant-char-hero')).toBeTruthy();
    expect(screen.getByText('Hesitated at the gate')).toBeTruthy();

    fireEvent.click(screen.getByTestId('arc-jump-card-char-hero'));
    expect(onJumpToSettingCard).toHaveBeenCalledWith('char-hero');

    await waitFor(() => expect(screen.getByTestId('adr-row-dec-1')).toBeTruthy());
    expect(screen.queryByTestId('adr-row-dec-adult-flag')).toBeNull();
    expect(screen.queryByTestId('adr-row-dec-adult-rail')).toBeNull();
    expect(screen.queryByTestId('adr-row-dec-unknown-scope')).toBeNull();
    fireEvent.click(screen.getByTestId('adr-decide-dec-1'));
    await waitFor(() => expect(applyAgentFieldPatch).toHaveBeenCalledTimes(1));
    expect(applyAgentFieldPatch).toHaveBeenCalledWith(
      PROJECT_PATH,
      expect.objectContaining({
        patches: expect.arrayContaining([
          expect.objectContaining({
            field: 'story_decisions',
            data: expect.objectContaining({
              force: true,
              actions: [
                expect.objectContaining({
                  op: 'register',
                  decision: expect.objectContaining({ id: 'dec-1', status: 'decided' }),
                }),
              ],
            }),
          }),
        ]),
      }),
    );

    fireEvent.click(screen.getByTestId('adr-abandon-dec-1'));
    await waitFor(() => expect(applyAgentFieldPatch).toHaveBeenCalledTimes(2));
    expect(applyAgentFieldPatch).toHaveBeenLastCalledWith(
      PROJECT_PATH,
      expect.objectContaining({
        patches: expect.arrayContaining([
          expect.objectContaining({
            field: 'story_decisions',
            data: expect.objectContaining({
              actions: [expect.objectContaining({ op: 'drop', id: 'dec-1' })],
            }),
          }),
        ]),
      }),
    );
  });
});
