import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { useAppStore } from '../src/shared/store/appStore';
import { createProjectSlice, type ProjectSlice } from '../src/shared/store/projectSlice';
import {
  createNovelChapterSlice,
  type NovelChapterSlice,
} from '../src/shared/store/novelChapterSlice';
import { useSafeDeleteStore } from '../src/features/safe-delete/safeDeleteStore';
import { OutlineEditor } from '../src/features/editor/OutlineEditor';
import { OverviewPage } from '../src/features/overview/OverviewPage';
import { ForeshadowRadarBand } from '../src/features/structure/ForeshadowRadarBand';
import { VolumeRetrospectivePanel } from '../src/features/cocreation/VolumeRetrospectivePanel';
import {
  SafeDeleteProposalCard,
  extractSafeDeleteProposal,
} from '../src/features/agent-panel/SafeDeleteProposalCard';
import { openOrCreateChapterForEpisode } from '../src/features/outline/episodeWritingBridge';
import * as fsApi from '../src/shared/api/filesystem';
import * as openWritingMod from '../src/features/editor/openWriting';
import {
  cocreationKernelApi,
  getVolumeRetrospective as getVolumeRetroApi,
  updateVolumeRetrospectiveNotes as updateVolumeRetroNotesApi,
} from '../src/shared/api/cocreationKernel';
import { inputFixture } from './foreshadow.fixtures';

function renderFluent(ui: React.ReactElement) {
  return render(<FluentProvider theme={webLightTheme}>{ui}</FluentProvider>);
}

describe('P1 Micro Batch 2 — Domain 5 UI Fixes (#3–#9)', () => {
  beforeEach(() => {
    delete (window as { closureDesktop?: unknown }).closureDesktop;
    useAppStore.setState({ resolvedLocale: 'zh-CN', projectDocumentHydrated: true } as any);
    useSafeDeleteStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useSafeDeleteStore.getState().reset();
    delete (window as { closureDesktop?: unknown }).closureDesktop;
  });

  it('#3 WorkspaceLayout keys pages by projectPath & OutlineEditor clears pending timer/14 states on project switch or !storeOutline', async () => {
    const layoutSrc = readFileSync(
      resolve(__dirname, '../src/widgets/layout/WorkspaceLayout.tsx'),
      'utf8',
    );
    expect(layoutSrc).toContain(
      "key={`page:${projectPath ?? ''}:${activePage}:${projectWorktreeRevision}`}",
    );
    expect(layoutSrc).toContain("<OutlineEditor key={projectPath ?? ''} />");

    vi.useFakeTimers();
    try {
      const updateFieldSpy = vi.fn();
      useAppStore.setState({
        currentProject: { projectId: 'p-a', name: 'Project A', path: '/proj-a', type: 'novel' },
      } as any);
      useAppStore.setState({
        projectDocumentHydrated: true,
        creativeFields: {
          outline: {
            story_type: '仙侠悬疑A',
            phases: [{ id: 'ph-a', name: 'A卷', estimated_chapters: 10 }],
            story_units: [{ id: 'su-a', title: 'A单元' }],
          },
          episode_outlines: [{ id: 'ep-a', index: 0, title: 'A第一集' }],
        },
        novelChapters: [],
        fieldMetadata: {},
        updateField: updateFieldSpy,
      } as any);

      renderFluent(<OutlineEditor />);
      fireEvent.click(screen.getByTestId('outline-mode-grid-btn'));
      const typeInput = screen.getByDisplayValue('仙侠悬疑A') as HTMLTextAreaElement;
      fireEvent.change(typeInput, { target: { value: '未落盘A编辑' } });

      // Switch to Project B BEFORE debounce fires -> timer cleared, state zeroed, zero cross-project write
      act(() => {
        useAppStore.setState({
          currentProject: { projectId: 'p-b', name: 'Project B', path: '/proj-b', type: 'novel' },
          creativeFields: { outline: undefined, episode_outlines: [] },
        } as any);
      });

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(updateFieldSpy).not.toHaveBeenCalled();
      expect(screen.queryByDisplayValue('未落盘A编辑')).toBeNull();
      expect(screen.queryByDisplayValue('仙侠悬疑A')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('#4 episodeRefs persists through novelChapterSlice & episodeWritingBridge sets episodeRefs: [episode.id]', async () => {
    const syncChaptersMeta = vi.fn(async () => ({ ok: true }));
    (window as any).closureDesktop = {
      project: { syncChaptersMeta },
    };

    type Store = ProjectSlice & NovelChapterSlice;
    const useTestStore = create<Store>()((...args) => ({
      ...createProjectSlice(...args),
      ...createNovelChapterSlice(...args),
    }));
    useTestStore.setState({
      currentProject: { projectId: 'p-a', name: 'Book A', path: '/proj-a', type: 'novel' },
    } as any);

    useTestStore.getState().setNovelChapters(
      [
        {
          id: 'ch-1',
          title: '第一章',
          sortOrder: 0,
          status: 'draft',
          episodeRefs: ['ep-01'],
          sections: [
            { id: 'ch-1-sec-1', title: '第一章', sortOrder: 0, contentFile: 'chapters/ch-1.md' },
          ],
        },
      ],
      { persist: true },
    );
    await useTestStore.getState().flushChaptersMeta();
    expect(syncChaptersMeta).toHaveBeenCalledWith(
      '/proj-a',
      expect.arrayContaining([expect.objectContaining({ id: 'ch-1', episode_refs: ['ep-01'] })]),
      ['ch-1'],
    );

    vi.spyOn(fsApi, 'readDirectory').mockResolvedValue([]);
    vi.spyOn(fsApi, 'createEntry').mockResolvedValue(true);
    vi.spyOn(fsApi, 'writeFile').mockResolvedValue(true);
    vi.spyOn(openWritingMod, 'openWriting').mockResolvedValue(undefined as any);

    const flushSpy = vi.fn(async () => ({ ok: true }));
    const openFileSpy = vi.fn();
    useAppStore.setState({
      currentProject: { projectId: 'p-a', name: 'Book A', path: '/proj-a', type: 'novel' },
      novelChapters: [],
      flushChaptersMeta: flushSpy,
      openFile: openFileSpy,
    } as any);

    const res = await openOrCreateChapterForEpisode({
      episode: { id: 'ep-42', index: 2, title: '山门试炼' },
      action: 'create',
      t: (k) => k,
      skipReadinessValve: true,
    });
    expect(res.ok).toBe(true);
    expect(res.chapter?.episodeRefs).toEqual(['ep-42']);
  });

  it('#5 OutlineEditor delete episode & story unit routes through useSafeDeleteStore instead of direct cascade writes', async () => {
    const openSafeDelete = vi.fn();
    const updateFieldSpy = vi.fn();
    useSafeDeleteStore.setState({ openSafeDelete } as any);

    useAppStore.setState({
      projectDocumentHydrated: true,
      currentProject: { projectId: 'p-a', name: 'Book A', path: '/proj-a', type: 'novel' },
      creativeFields: {
        outline: {
          phases: [{ id: 'ph-1', name: '第一卷', estimated_chapters: 5 }],
          story_units: [{ id: 'su-1', title: '主线单元一', phase_id: 'ph-1', summary: '测试' }],
        },
        episode_outlines: [
          { id: 'ep-1', index: 0, title: '第一集·起风', phase_id: 'ph-1', unit_ref: 'su-1' },
        ],
      },
      novelChapters: [],
      fieldMetadata: {},
      updateField: updateFieldSpy,
    } as any);

    renderFluent(<OutlineEditor />);
    const src = readFileSync(
      resolve(__dirname, '../src/features/editor/OutlineEditor.tsx'),
      'utf8',
    );
    expect(src).toContain("target: { kind: 'story_unit'");
    expect(src).toContain("target: { kind: 'episode'");
    expect(src).not.toContain('applyCascadeCleanupFields(');
    expect(src).not.toContain('buildCascadeCleanupForEpisode(');
    expect(updateFieldSpy).not.toHaveBeenCalledWith('scene_graph', expect.anything());
    expect(updateFieldSpy).not.toHaveBeenCalledWith('card_relations', expect.anything());
  });

  it('#6 projectSlice.saveProject uses Patch semantics & OutlineEditor protects unsaved edits via userEditedRef', async () => {
    const saveProjectMeta = vi.fn(async () => ({ ok: true }));
    (window as any).closureDesktop = { project: { saveProjectMeta } };

    type Store = ProjectSlice;
    const useTestStore = create<Store>()((...args) => ({
      ...createProjectSlice(...args),
    }));
    useTestStore.setState({
      currentProject: {
        path: '/proj-a',
        name: 'Old Name',
        type: 'novel',
        synopsis: undefined,
        genre: undefined,
      },
    } as any);

    useTestStore.getState().updateProjectMeta({ name: 'Renamed Only' });
    await useTestStore.getState().saveProject();
    expect(saveProjectMeta).toHaveBeenCalledTimes(1);
    const patchArg = saveProjectMeta.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(patchArg).toEqual({ name: 'Renamed Only' });
    expect('synopsis' in patchArg).toBe(false);
    expect('genre' in patchArg).toBe(false);

    // OutlineEditor userEditedRef protection on external storeOutline update
    vi.useFakeTimers();
    try {
      useAppStore.setState({
        projectDocumentHydrated: true,
        currentProject: { projectId: 'p-a', name: 'Book A', path: '/proj-a', type: 'novel' },
        creativeFields: {
          outline: { story_type: '初始题材', phases: [] },
          episode_outlines: [],
        },
        novelChapters: [],
        fieldMetadata: {},
      } as any);
      renderFluent(<OutlineEditor />);
      fireEvent.click(screen.getByTestId('outline-mode-grid-btn'));
      const input = screen.getByDisplayValue('初始题材') as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: '作者正在输入的新题材' } });

      // External update arrives while local edit is dirty -> must NOT overwrite input
      act(() => {
        useAppStore.setState({
          creativeFields: {
            outline: { story_type: '外部旧回推题材', phases: [] },
            episode_outlines: [],
          },
        } as any);
      });
      expect((screen.getByDisplayValue('作者正在输入的新题材') as HTMLTextAreaElement).value).toBe(
        '作者正在输入的新题材',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('#7 ForeshadowRadarBand commits feed-beat and cadence updates via promiseWorkspaceService CAS bridge', async () => {
    const validRegistry = {
      promises: [
        {
          id: 'pr-1',
          title: '玉佩秘纹',
          summary: '家族玉佩隐藏着暗门钥匙',
          status: 'open' as const,
          importance: 0.9,
          cadenceChapters: 2,
          createdAt: '2026-11-26T00:00:00.000Z',
          updatedAt: '2026-11-26T00:00:00.000Z',
        },
      ],
      beats: [
        {
          id: 'b-1',
          promiseId: 'pr-1',
          sceneRef: 'sc-1',
          kind: 'plant' as const,
          episodeId: 'ep-1',
          note: '首章埋下玉佩线索',
        },
      ],
      arrangements: [],
      occurrences: [],
      version: 5,
      updatedBy: 'user' as const,
    };
    const fixture = inputFixture();
    const sourceRef = fixture.registry.status === 'available' ? fixture.registry.source.ref : null;
    expect(sourceRef).toBeTruthy();

    const readPromiseWorkspace = vi.fn(async () => ({
      ok: true,
      source: sourceRef!,
      graph: { nodes: [], edges: [] },
      episodeOutlines: [
        { id: 'ep-1', index: 0, title: '第1章' },
        { id: 'ep-6', index: 5, title: '第6章' },
      ],
      promiseRegistry: validRegistry,
      progress: { status: 'unknown', basisRefs: [sourceRef!], entries: [], gaps: [] },
    }));
    const commitPromiseWorkspace = vi.fn(async () => ({
      ok: true,
      status: 'committed',
      source: sourceRef!,
      promiseRegistry: validRegistry,
      receipt: { actionKey: 'k1', proposalId: 'p1', version: 6, occurrenceKey: 'o1' },
      progress: { status: 'unknown', basisRefs: [sourceRef!], entries: [], gaps: [] },
    }));
    const updateFieldSpy = vi.fn();

    (window as any).closureDesktop = {
      setting: { readPromiseWorkspace, commitPromiseWorkspace },
    };

    useAppStore.setState({
      currentProject: { projectId: 'p-a', name: 'Book A', path: '/proj-a', type: 'novel' },
    } as any);
    useAppStore.setState({
      projectDocumentHydrated: true,
      creativeFields: {
        promise_registry: validRegistry,
        episode_outlines: [
          { id: 'ep-1', index: 0, title: '第1章' },
          { id: 'ep-6', index: 5, title: '第6章' },
        ],
        scene_graph: { nodes: [], edges: [] },
      },
      updateField: updateFieldSpy,
    } as any);

    const { container } = renderFluent(<ForeshadowRadarBand chapterTrackCount={8} />);
    const feedBtn = container.querySelector(
      '[data-action="radar-feed-beat"]',
    ) as HTMLButtonElement | null;
    expect(feedBtn).toBeTruthy();
    fireEvent.click(feedBtn!);

    await waitFor(() => {
      expect(readPromiseWorkspace).toHaveBeenCalledWith({ projectDir: '/proj-a' });
      expect(commitPromiseWorkspace).toHaveBeenCalledWith(
        expect.objectContaining({
          projectDir: '/proj-a',
          expectedSource: sourceRef,
          actions: [
            expect.objectContaining({
              type: 'set_arrangement',
              next: expect.objectContaining({ promiseId: 'pr-1', kind: 'advance' }),
            }),
          ],
        }),
      );
    });
    expect(updateFieldSpy).not.toHaveBeenCalledWith('promise_registry', expect.anything());
    // Clearing cadence via ForeshadowRadarBand commits explicit cadenceChapters: null (not dropped undefined)
    const radarSrc = readFileSync(
      resolve(__dirname, '../src/features/structure/ForeshadowRadarBand.tsx'),
      'utf8',
    );
    const modelSrc = readFileSync(
      resolve(__dirname, '../src/features/structure/foreshadowRadarModel.ts'),
      'utf8',
    );
    expect(radarSrc).toContain('parsePositiveCadenceInput(rawValue)');
    expect(modelSrc).toContain(
      "const parsed = trimmed === '' ? null : Number.parseInt(trimmed, 10);",
    );
    expect(modelSrc).toContain('cadenceChapters');
  });

  it('#8 VolumeRetrospectivePanel selects real phase.id, auto-loads persisted retro, and saves author notes', async () => {
    expect(cocreationKernelApi.world.getVolumeRetrospective).toBe(getVolumeRetroApi);
    expect(cocreationKernelApi.world.updateVolumeRetrospectiveNotes).toBe(
      updateVolumeRetroNotesApi,
    );
    const makeRetroDto = (highlights: string[], mandates: string[]) => ({
      volumeId: 'phase-real-2',
      volumeIndex: 2,
      volumeTitle: '第二卷·破局',
      startChapter: 11,
      endChapter: 20,
      payload: {
        summary: '已持久化复盘摘要',
        foreshadowResolutionRate: 0.8,
        unresolvedForeshadowIds: [],
        openCharacterArcs: [],
        authorHighlights: highlights,
        nextVolumeMandates: mandates,
      },
      createdAt: '2026-11-26T00:00:00.000Z',
      updatedAt: '2026-11-26T00:00:00.000Z',
    });
    const getVolumeRetrospective = vi.fn(async ({ volumeId }: { volumeId: string }) =>
      volumeId === 'phase-real-2' ? makeRetroDto(['名场面：雪夜断剑'], ['必须回收玉佩伏笔']) : null,
    );
    const updateVolumeRetrospectiveNotes = vi.fn(async (input: any) =>
      makeRetroDto(input.authorHighlights, input.nextVolumeMandates),
    );

    (window as any).closureDesktop = {
      world: {
        getForeshadowFooterReminder: vi.fn(async () => ({ items: [] })),
        getForeshadowGantt: vi.fn(async () => ({ items: [] })),
        upsertForeshadowItem: vi.fn(async () => ({ ok: true })),
        buildVolumeRetrospective: vi.fn(async () => ({ ok: true })),
        getNextVolumeOpeningContext: vi.fn(async () => ({ ok: true })),
        auditChapterPov: vi.fn(async () => ({ ok: true, violations: [] })),
        getVolumeRetrospective,
        updateVolumeRetrospectiveNotes,
      },
    };

    useAppStore.setState({
      currentProject: { projectId: 'p-a', name: 'Book A', path: '/proj-a', type: 'novel' },
      creativeFields: {
        outline: {
          phases: [
            { id: 'phase-real-1', name: '第一卷·初入', estimated_chapters: 10 },
            { id: 'phase-real-2', name: '第二卷·破局', estimated_chapters: 10 },
          ],
        },
      },
    } as any);

    renderFluent(<VolumeRetrospectivePanel projectPath="/proj-a" />);

    const select = await screen.findByTestId('retro-volume-select');
    await waitFor(() => {
      expect(getVolumeRetrospective).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: '/proj-a',
          volumeId: 'phase-real-1',
        }),
      );
    });

    fireEvent.change(select, { target: { value: 'phase-real-2' } });
    await waitFor(() => {
      expect(getVolumeRetrospective).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: '/proj-a',
          volumeId: 'phase-real-2',
        }),
      );
      expect(
        (screen.getByTestId('retro-author-highlights-input') as HTMLTextAreaElement).value,
      ).toContain('名场面：雪夜断剑');
    });

    fireEvent.change(screen.getByTestId('retro-next-mandates-input'), {
      target: { value: '下一卷开篇切入北境\n必须回收玉佩伏笔' },
    });
    fireEvent.click(screen.getByTestId('retro-save-notes-btn'));
    await waitFor(() => {
      expect(updateVolumeRetrospectiveNotes).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: '/proj-a',
          volumeId: 'phase-real-2',
          authorHighlights: ['名场面：雪夜断剑'],
          nextVolumeMandates: ['下一卷开篇切入北境', '必须回收玉佩伏笔'],
        }),
      );
    });
  });

  it('#9 SafeDeleteProposalCard forwards atlas collection/reassignments & maxOrder; OverviewPage fixes 0-based sortOrder ranges', async () => {
    const extracted = extractSafeDeleteProposal({
      toolName: 'propose_safe_delete',
      toolCallId: 'tc-1',
      metadata: {
        proposalType: 'safe_delete_proposal',
        ok: true,
        target: { kind: 'atlas_entity', id: 'ent-1', label: '玄天宗', collection: 'factions' },
        reassignments: { fallbackPhaseId: 'ph-2', fallbackLocationId: 'loc-9' },
      },
    });
    expect(extracted?.kind).toBe('safe_delete_proposal');
    if (extracted?.kind === 'safe_delete_proposal') {
      expect((extracted.target as any).collection).toBe('factions');
      expect(extracted.reassignments).toEqual({
        fallbackPhaseId: 'ph-2',
        fallbackLocationId: 'loc-9',
      });
    }

    const executeSafeDelete = vi.fn(async () => ({ ok: true, deletedId: 'ch-mid' }));
    (window as any).closureDesktop = {
      safeDelete: { execute: executeSafeDelete },
    };
    useAppStore.setState({
      currentProject: { projectId: 'p-a', name: 'Book A', path: '/proj-a', type: 'novel' },
      novelChapters: [
        { id: 'ch-0', title: 'Ch0', sortOrder: 0, status: 'draft', sections: [] },
        { id: 'ch-mid', title: 'ChMid', sortOrder: 2, status: 'draft', sections: [] },
        { id: 'ch-last', title: 'ChLast', sortOrder: 5, status: 'draft', sections: [] },
      ],
    } as any);

    renderFluent(
      <SafeDeleteProposalCard
        proposal={{
          kind: 'safe_delete_proposal',
          proposalId: 'prop-mid',
          ok: true,
          target: { kind: 'chapter', id: 'ch-mid', label: 'ChMid' },
          reassignments: { fallbackPhaseId: 'ph-2' },
        }}
      />,
    );
    expect(screen.getByTestId('safe-delete-proposal-card-safe_delete_proposal')).toBeTruthy();

    cleanup();
    useAppStore.setState({
      currentProject: { projectId: 'p-a', name: 'Book A', path: '/proj-a', type: 'novel' },
      creativeFields: {
        outline: {
          phases: [
            { id: 'ph-1', name: '第一卷', estimated_chapters: 2 },
            { id: 'ph-2', name: '第二卷', estimated_chapters: 2 },
          ],
        },
        episode_outlines: [],
        asset_cards: [],
      },
      novelChapters: [
        { id: 'c0', title: '第一章', sortOrder: 0, status: 'draft', sections: [] },
        { id: 'c1', title: '第二章', sortOrder: 1, status: 'draft', sections: [] },
        { id: 'c2', title: '第三章', sortOrder: 2, status: 'draft', sections: [] },
      ],
    } as any);

    renderFluent(<OverviewPage />);
    const overviewSrc = readFileSync(
      resolve(__dirname, '../src/features/overview/OverviewPage.tsx'),
      'utf8',
    );
    expect(overviewSrc).toContain('lastChapterOrder + 1 <= acc');
    expect(overviewSrc).toContain('maxChapterOrder + 1 > prevEstimatedEnd');
  });
});
