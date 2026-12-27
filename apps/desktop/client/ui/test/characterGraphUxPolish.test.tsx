import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CharacterGraphBootstrap,
  CharacterGraphCharacterChoices,
  CharacterGraphElectronAPI,
} from '@closure/shared-contracts/contracts/character-graph-bridge';
import type {
  GraphContext,
  GraphControllerRecovery,
  GraphLayout,
  GraphNode,
  GraphRequest,
  QualifiedGraphResult,
} from '../src/features/characterGraph/domain/types';
import { CharacterGraphWorkspace } from '../src/features/characterGraph/CharacterGraphWorkspace';
import { CharacterRosterSidebar } from '../src/features/characterGraph/CharacterRosterSidebar';
import {
  computeParallelEdgeLabelLayout,
  edgeLabelBoxesOverlap,
  type CanvasEdge,
  type Point,
} from '../src/features/characterGraph/engine/cytoscapeAdapter';
import { graphContextKey } from '../src/features/characterGraph/domain/projection';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

vi.mock('../src/features/characterGraph/GraphCanvas', () => ({
  GraphCanvas: () => <div data-testid="mock-graph-canvas" />,
}));

const project = {
  projectId: 'work-ux5',
  name: 'Work UX5',
  path: '/private/graph-ux5',
  type: 'novel' as const,
};

const context: GraphContext = {
  projectId: project.projectId,
  mode: 'authored',
  horizonRef: 'native-h',
  storyTimeRef: 'native-t',
  povRef: 'native-pov',
  sourceRevision: 'src-1',
  projectionRevision: 'proj-1',
  semanticRevision: 1,
};

const recovery: GraphControllerRecovery = {
  format: 'closure-character-graph-recovery',
  version: 1,
  operations: [],
  layouts: [],
};

const layout: GraphLayout = {
  version: 1,
  projectId: project.projectId,
  revision: 1,
  positions: {},
  hiddenNodeIds: [],
  collapsedNodeIds: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

const characters: CharacterGraphCharacterChoices = {
  projectId: project.projectId,
  characters: [
    { nodeId: 'node-b', card: { id: 'card-b', name: '配角乙', type: 'character' } },
    { nodeId: 'node-s', card: { id: 'card-s', name: '米拉·科瓦尔', type: 'character' } },
  ],
  unmappedCharacters: [],
};

function makeBootstrap(): CharacterGraphBootstrap {
  return {
    status: 'available',
    projectId: project.projectId,
    context,
    options: {
      horizons: [{ ref: context.horizonRef, value: { kind: 'whole-book-author-plan' } }],
      times: [{ ref: context.storyTimeRef, value: { kind: 'ordinal-bound', ceiling: 3 } }],
      viewpoints: [{ ref: context.povRef, value: { kind: 'author' } }],
    },
  };
}

function makeResult(req: GraphRequest): QualifiedGraphResult {
  const key = graphContextKey(req.context);
  return {
    requestId: req.requestId,
    context: req.context,
    qualification: { kind: 'producer-qualified', contextKey: key },
    scope: { kind: 'local', focusNodeIds: req.focusNodeIds, depth: 1 },
    completeness: 'complete',
    nodes: characters.characters.map((item) => ({
      id: item.nodeId,
      assetCardId: item.card.id,
      label: item.card.name,
      type: 'character',
      aliases: [],
      status: 'available',
      locked: false,
      qualificationKey: key,
    })),
    edges: [],
    truncated: false,
  };
}

function installApi() {
  const unused = async () => {
    throw new Error('unused');
  };
  const api: CharacterGraphElectronAPI = {
    characterGraph: {
      readCardTemporalState: vi.fn(unused),
      readCharacterGraphSelectionOptions: vi.fn(unused),
      selectCharacterGraphContext: vi.fn(unused),
      bootstrapCharacterGraph: vi.fn(async () => makeBootstrap()),
      resolveCharacterGraphContext: vi.fn(async () => context),
      queryCharacterGraph: vi.fn(async (req) => makeResult(req)),
      cancelCharacterGraphRead: vi.fn(async () => {}),
      openCharacterGraphEvidence: vi.fn(async () => ({ status: 'unavailable' as const })),
      openCharacterGraphCharacter: vi.fn(async () => ({ status: 'unavailable' as const })),
      readCharacterGraphLayout: vi.fn(async () => layout),
      readCharacterGraphCharacters: vi.fn(async () => characters),
      readCharacterGraphRecovery: vi.fn(async () => recovery),
      inspectCharacterGraphMutation: vi.fn(async () => ({
        projectId: context.projectId,
        semanticRevision: context.semanticRevision,
        fieldLocked: false,
        blockedByLock: false,
        authorized: true,
        targetDomain: 'authored' as const,
      })),
      applyCharacterGraphMutation: vi.fn(unused),
      undoCharacterGraphMutation: vi.fn(unused),
      reconcileCharacterGraphMutation: vi.fn(unused),
      saveCharacterGraphLayout: vi.fn(unused),
      reconcileCharacterGraphLayout: vi.fn(unused),
      admitCharacterGraphCharacters: vi.fn(unused),
      reconcileCharacterGraphCharacterAdmission: vi.fn(unused),
    },
  };
  vi.stubGlobal('closureDesktop', api);
  return api;
}

describe('UI-5-04 · Character Graph UX polish invariants', () => {
  const originalProject = useAppStore.getState().currentProject;
  const originalTarget = useAppStore.getState().characterGraphTarget;
  const originalFields = useAppStore.getState().creativeFields;

  beforeEach(() => {
    // Switch currentProject first so project-switch subscribers run before seeding fixture cards.
    useAppStore.setState({
      currentProject: project,
      characterGraphTarget: null,
      resolvedLocale: 'zh-CN',
    });
    useAppStore.setState({
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        asset_cards: [
          {
            id: 'card-b',
            name: '配角乙',
            type: 'character',
            characterTier: 'B',
            basics: { identity: '观察者' },
          },
          {
            id: 'card-s',
            name: '米拉·科瓦尔',
            type: 'character',
            characterTier: 'S',
            basics: { identity: '原后方兵工技术员' },
          },
        ],
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    act(() =>
      useAppStore.setState({
        currentProject: originalProject,
        characterGraphTarget: originalTarget,
        creativeFields: originalFields,
      }),
    );
  });

  it('auto-selects the highest-priority S-tier character on initial open and preserves manual clear', async () => {
    const api = installApi();
    render(
      <ClosureFluentProvider>
        <CharacterGraphWorkspace />
      </ClosureFluentProvider>,
    );

    const selector = (await screen.findByRole('combobox', {
      name: '焦点角色',
    })) as HTMLSelectElement;
    await waitFor(() => expect(selector.value).toBe('card-s'));
    await waitFor(() =>
      expect(api.characterGraph.queryCharacterGraph).toHaveBeenCalledWith(
        expect.objectContaining({ focusNodeIds: ['node-s'] }),
      ),
    );

    // Clearing manually must stay cleared without auto-seeding back.
    fireEvent.change(selector, { target: { value: '' } });
    await waitFor(() => expect(selector.value).toBe(''));
  });

  it('renders full name and subtitle in the selected roster row with tools separated', () => {
    const nodes: GraphNode[] = [
      {
        id: 'node-s',
        assetCardId: 'card-s',
        label: '米拉·科瓦尔',
        type: 'character',
        aliases: [],
        status: 'available',
        locked: false,
        qualificationKey: 'k',
      },
    ];
    const t = (key: string) => key;
    const { container } = render(
      <ClosureFluentProvider>
        <CharacterRosterSidebar
          nodes={nodes}
          edgeCountByNodeId={new Map([['node-s', 4]])}
          focusNodeId="node-s"
          selectedActorId={null}
          dualActive={false}
          dualSnapshot={null}
          actorClockById={new Map()}
          actorMetaById={new Map([['card-s', { tier: 'S', subtitle: '原后方兵工技术员' }]])}
          characterCardById={new Map()}
          avatarResolutions={new Map()}
          nodeActionLabels={new Map([['node-s', '米拉·科瓦尔']])}
          buildSubtitle={() => undefined}
          expandedIds={[]}
          hiddenIds={[]}
          collapsedIds={[]}
          search=""
          onSelectNode={vi.fn()}
          onOpenActorChess={vi.fn()}
          onOpenCard={vi.fn()}
          onToggleExpand={vi.fn()}
          onToggleHidden={vi.fn()}
          onToggleFold={vi.fn()}
          t={t}
        />
      </ClosureFluentProvider>,
    );

    const row = container.querySelector('.closure-character-graph__person[data-selected="true"]');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('米拉·科瓦尔');
    expect(row?.textContent).toContain('原后方兵工技术员');
    expect(row?.textContent).toContain('4');
    // Tools sit as a sibling overlay outside the flex text button so click-focus never crushes the label.
    const rowButton = row?.querySelector('.closure-character-graph__person-row');
    const tools = row?.querySelector('.closure-character-graph__person-tools');
    expect(tools).not.toBeNull();
    expect(rowButton?.contains(tools ?? null)).toBe(false);
  });

  it('separates crossing diagonal edge labels intersecting at the canvas center without overlap', () => {
    const edges: CanvasEdge[] = [
      {
        id: 'diag-1',
        from: 'a',
        to: 'd',
        label: '暗地猜疑与核查',
        uncertain: true,
        trackStyle: 'belief_dashed',
      },
      {
        id: 'diag-2',
        from: 'b',
        to: 'c',
        label: '明面敌对',
        uncertain: false,
        trackStyle: 'actual_tension',
      },
    ];
    const positions = new Map<string, Point>([
      ['a', { x: -240, y: -180 }],
      ['b', { x: 240, y: -180 }],
      ['c', { x: -240, y: 180 }],
      ['d', { x: 240, y: 180 }],
    ]);

    const layouts = computeParallelEdgeLabelLayout(edges, positions);
    const l1 = layouts.get('diag-1')!;
    const l2 = layouts.get('diag-2')!;
    expect(edgeLabelBoxesOverlap(l1.labelBox, l2.labelBox, 14, 18)).toBe(false);
    expect(Math.abs(l1.labelBox.y - l2.labelBox.y)).toBeGreaterThanOrEqual(40);
  });
});
