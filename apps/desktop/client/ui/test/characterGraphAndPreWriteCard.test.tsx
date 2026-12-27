import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CharacterGraphBootstrap,
  CharacterGraphElectronAPI,
} from '@closure/shared-contracts/contracts/character-graph-bridge';
import type {
  CustomSystemRow,
  CustomSystemTableDef,
  DualTrackCharacterGraphSnapshot,
} from '@closure/shared-contracts';
import { AgentToolCard } from '../src/features/agent-panel/AgentToolCard';
import { chapterResultState } from '../src/features/agent-panel/ChapterResultStatus';
import { PreWriteReadinessToolCard } from '../src/features/agent-panel/PreWriteReadinessToolCard';
import { CharacterGraphWorkspace } from '../src/features/characterGraph/CharacterGraphWorkspace';
import { CompactSystemDataTable } from '../src/features/world-state/tables/CompactSystemDataTable';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

vi.mock('../src/features/characterGraph/GraphCanvas', () => ({
  GraphCanvas: () => <div data-testid="mock-graph-canvas" />,
}));

const baseProject = {
  projectId: 'proj-graph-fix',
  name: 'Test Book',
  path: '/workspace/proj-graph-fix',
  type: 'novel' as const,
};

function makeDesktopStub(
  bootstrapMock: CharacterGraphElectronAPI['bootstrapCharacterGraph'],
  dualSnapshot?: DualTrackCharacterGraphSnapshot,
) {
  const unused = vi.fn(async () => {
    throw new Error('unused');
  });
  return {
    characterGraph: {
      bootstrapCharacterGraph: bootstrapMock,
      readCardTemporalState: unused,
      readCharacterGraphSelectionOptions: unused,
      selectCharacterGraphContext: unused,
      resolveCharacterGraphContext: unused,
      queryCharacterGraph: vi.fn(async (req: { requestId: string; context: unknown }) => ({
        requestId: req.requestId,
        context: req.context,
        qualification: { kind: 'producer-qualified', contextKey: 'ctx' },
        scope: { kind: 'local', focusNodeIds: [], depth: 1 },
        completeness: 'complete',
        nodes: [],
        edges: [],
      })),
      cancelCharacterGraphRead: vi.fn(async () => {}),
      openCharacterGraphEvidence: unused,
      openCharacterGraphCharacter: unused,
      readCharacterGraphLayout: vi.fn(async () => ({
        version: 1,
        projectId: baseProject.projectId,
        revision: 1,
        positions: {},
        hiddenNodeIds: [],
        collapsedNodeIds: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      })),
      readCharacterGraphCharacters: vi.fn(async () => ({
        projectId: baseProject.projectId,
        characters: [{ nodeId: 'node-a', card: { id: 'card-a', name: '林晚', type: 'character' } }],
        unmappedCharacters: [],
      })),
      readCharacterGraphRecovery: vi.fn(async () => ({
        format: 'closure-character-graph-recovery',
        version: 1,
        operations: [],
        layouts: [],
      })),
      inspectCharacterGraphMutation: unused,
      applyCharacterGraphMutation: unused,
      undoCharacterGraphMutation: unused,
      reconcileCharacterGraphMutation: unused,
      saveCharacterGraphLayout: unused,
      reconcileCharacterGraphLayout: unused,
      admitCharacterGraphCharacters: unused,
      reconcileCharacterGraphCharacterAdmission: unused,
      getDualTrackSnapshot: vi.fn(async () => ({
        ok: true,
        snapshot: dualSnapshot ?? {
          projectId: baseProject.projectId,
          viewMode: 'actual_with_undercurrent',
          asOfEpisodeId: 'ep-1',
          availableEpisodeIds: ['ep-1'],
          nodes: [
            {
              actorId: 'card-a',
              name: '林晚',
              tier: 'S',
              hasActiveClock: false,
            },
          ],
          actualEdges: [],
          beliefEdges: [],
          dramaticDiscrepancies: [],
          generatedAt: '2026-12-27T00:00:00.000Z',
        },
      })),
    },
  };
}

const availableBootstrap: CharacterGraphBootstrap = {
  status: 'available',
  projectId: baseProject.projectId,
  context: {
    projectId: baseProject.projectId,
    mode: 'authored',
    horizonRef: 'h-1',
    storyTimeRef: 't-1',
    povRef: 'pov-1',
    sourceRevision: 'src-1',
    projectionRevision: 'proj-1',
    semanticRevision: 1,
  },
  options: {
    horizons: [{ ref: 'h-1', value: { kind: 'whole-book-author-plan' } }],
    times: [{ ref: 't-1', value: { kind: 'ordinal-bound', ceiling: 1 } }],
    viewpoints: [{ ref: 'pov-1', value: { kind: 'author' } }],
  },
};

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  useAppStore.setState({
    currentProject: baseProject,
    resolvedLocale: 'zh-CN',
    activePage: 'character_graph',
    characterGraphTarget: null,
    novelChapters: [],
    creativeFields: {
      ...useAppStore.getState().creativeFields,
      episode_outlines: [],
      asset_cards: [],
    },
  });
});

afterEach(() => {
  cleanup();
  useConfirmStore.getState().resolveConfirm(false);
  vi.unstubAllGlobals();
});

describe('CharacterGraphWorkspace recovery and empty guide', () => {
  it('shows gentle outline empty guide instead of PanelError and reloads on reactivation', async () => {
    const setActivePage = vi.fn();
    useAppStore.setState({ setActivePage });
    let ready = false;
    const bootstrapMock = vi.fn<CharacterGraphElectronAPI['bootstrapCharacterGraph']>(async () =>
      ready
        ? availableBootstrap
        : {
            status: 'unavailable',
            projectId: baseProject.projectId,
            reason: 'author-plan-episode-unavailable',
          },
    );
    vi.stubGlobal('closureDesktop', makeDesktopStub(bootstrapMock));

    const { container, rerender } = render(
      <ClosureFluentProvider>
        <CharacterGraphWorkspace isActive />
      </ClosureFluentProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector('.closure-panel-empty')).not.toBeNull();
    });
    expect(container.querySelector('.closure-panel-error')).toBeNull();
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '打开大纲' }));
    expect(setActivePage).toHaveBeenCalledWith('outline');

    // Simulate KeepAlive background update and reactivation.
    rerender(
      <ClosureFluentProvider>
        <CharacterGraphWorkspace isActive={false} />
      </ClosureFluentProvider>,
    );
    ready = true;
    await act(async () => {
      useAppStore.setState({
        creativeFields: {
          ...useAppStore.getState().creativeFields,
          episode_outlines: [{ id: 'ep-1', title: '第一章' }],
        },
      });
    });
    rerender(
      <ClosureFluentProvider>
        <CharacterGraphWorkspace isActive />
      </ClosureFluentProvider>,
    );

    await waitFor(() => {
      expect(bootstrapMock).toHaveBeenCalledTimes(2);
      expect(screen.queryByText('请先添加大纲情节，再编辑作者关系。')).toBeNull();
      expect(container.querySelector('.char-graph-shell')).not.toBeNull();
    });
  });

  it('unlocks dual-track objective board even when authored view is unavailable', async () => {
    const bootstrapMock = vi.fn<CharacterGraphElectronAPI['bootstrapCharacterGraph']>(async () => ({
      status: 'unavailable',
      projectId: baseProject.projectId,
      reason: 'author-plan-episode-unavailable',
    }));
    vi.stubGlobal('closureDesktop', makeDesktopStub(bootstrapMock));

    const { container } = render(
      <ClosureFluentProvider>
        <CharacterGraphWorkspace isActive />
      </ClosureFluentProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector('.closure-panel-empty')).not.toBeNull();
    });

    const objectiveBtn = container.querySelector(
      '[data-dual-board-mode="actual_with_undercurrent"]',
    );
    expect(objectiveBtn).not.toBeNull();
    fireEvent.click(objectiveBtn!);

    await waitFor(() => {
      expect(container.querySelector('.closure-panel-empty')).toBeNull();
      expect(container.querySelector('.closure-panel-error')).toBeNull();
      expect(container.querySelector('.char-graph-shell')).not.toBeNull();
    });
  });

  it('reloads once when outline arrives while active without looping on repeated failure', async () => {
    const bootstrapMock = vi.fn<CharacterGraphElectronAPI['bootstrapCharacterGraph']>(async () => ({
      status: 'unavailable',
      projectId: baseProject.projectId,
      reason: 'author-plan-episode-unavailable',
    }));
    vi.stubGlobal('closureDesktop', makeDesktopStub(bootstrapMock));

    render(
      <ClosureFluentProvider>
        <CharacterGraphWorkspace isActive />
      </ClosureFluentProvider>,
    );
    await waitFor(() => {
      expect(bootstrapMock).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      useAppStore.setState({
        creativeFields: {
          ...useAppStore.getState().creativeFields,
          episode_outlines: [{ id: 'ep-1', title: '开篇' }],
        },
      });
    });

    await waitFor(() => {
      expect(bootstrapMock).toHaveBeenCalledTimes(2);
    });
    // Allow microtasks to settle and verify no retry loop occurs.
    await new Promise((r) => setTimeout(r, 30));
    expect(bootstrapMock).toHaveBeenCalledTimes(2);
  });
});

describe('PreWriteReadinessToolCard, ChapterResultStatus, and CompactSystemDataTable', () => {
  it('interpolates {chapter} in skip confirmation dialog title', async () => {
    render(
      <PreWriteReadinessToolCard
        metadata={{
          type: 'prewrite-skip-confirmation-required',
          episodeId: 'ep-3',
          chapterNumber: 3,
          confirmToken: 'tok-3',
          missingChecks: [
            {
              checkId: 'foundation.writing_style_established',
              domain: 'book_foundation',
              remediationTrack: 'requires_author_input',
              summaryZh: '',
              suggestedTools: [],
            },
          ],
        }}
      />,
    );

    fireEvent.click(screen.getByTestId('prewrite-gate-skip-btn'));
    await waitFor(() => {
      expect(useConfirmStore.getState().confirmOptions).not.toBeNull();
    });
    const title = useConfirmStore.getState().confirmOptions?.title ?? '';
    expect(title).toContain('3');
    expect(title).not.toContain('{chapter}');
  });

  it('excludes pre-write readiness gate rejections from unverified chapter result badge', () => {
    for (const kind of ['prewrite-readiness-blocked', 'prewrite-skip-confirmation-required']) {
      expect(
        chapterResultState({
          toolName: 'write_chapter',
          output: 'blocked',
          metadata: { type: kind, ok: false },
        }),
      ).toBeNull();
      expect(
        chapterResultState({
          toolName: 'write_chapter',
          output: 'blocked',
          metadata: { status: kind, ok: false },
        }),
      ).toBeNull();
    }

    render(
      <AgentToolCard
        result={{
          toolName: 'write_chapter',
          output: 'blocked',
          metadata: {
            type: 'prewrite-skip-confirmation-required',
            episodeId: 'ep-1',
            chapterNumber: 1,
            missingChecks: [],
          },
        }}
      />,
    );
    expect(screen.queryByText('写入结果待核实')).toBeNull();
  });

  it('renders resolved localized edit aria-label in CompactSystemDataTable', () => {
    const def: CustomSystemTableDef = {
      tableId: 'sys-1',
      name: 'Skills',
      kind: 'multi_row_ledger',
      primaryKeyColumn: 'id',
      columns: [{ key: 'name', label: '名称', type: 'text', required: true }],
    };
    const rows: CustomSystemRow[] = [{ rowKey: 'r-1', values: { name: '火球术' } }];
    const t = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);

    const { container } = render(
      <CompactSystemDataTable
        def={def}
        rows={rows}
        readOnly={false}
        mutating={false}
        renderCellEditor={() => null}
        t={t}
      />,
    );
    const opsHeader = container.querySelector('th.ws-compact-table__ops');
    expect(opsHeader?.getAttribute('aria-label')).toBe('编辑');
    expect(opsHeader?.getAttribute('aria-label')).not.toBe('worldState.edit');
    expect(screen.getByRole('button', { name: '编辑' })).toBeTruthy();
  });
});
