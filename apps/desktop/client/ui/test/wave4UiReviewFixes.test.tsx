import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const desktopMock = vi.hoisted(() => {
  const api = {
    saveExportFile: vi.fn(),
    fs: {
      readDirectory: vi.fn(),
      readFile: vi.fn<(fullPath: string) => Promise<string | null>>(),
      writeFile: vi.fn<(fullPath: string, content: string) => Promise<boolean>>(),
      createEntry: vi.fn<(fullPath: string, isDir: boolean) => Promise<boolean>>(),
    },
    setting: {
      loadWritingRules: vi.fn<(projectPath: string) => Promise<unknown>>(),
      saveWritingRules:
        vi.fn<
          (
            projectPath: string,
            config: unknown,
            opts?: { confirmedByUser?: boolean },
          ) => Promise<unknown>
        >(),
      runAuditRescue: vi.fn<(req: Record<string, unknown>) => Promise<unknown>>(),
    },
    project: {
      syncChaptersMeta: vi.fn<(projectPath: string, chapters: unknown[]) => Promise<boolean>>(),
    },
    characterGraph: {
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

const manuscriptExportMock = vi.hoisted(() => ({
  captureManuscriptExport: vi.fn(),
  assertManuscriptExportCurrent: vi.fn(),
  manuscriptExportErrorCode: vi.fn((error: unknown) =>
    error instanceof Error ? error.message : 'unknown',
  ),
}));

vi.mock('../src/shared/api/manuscriptExport', () => manuscriptExportMock);

import { WritingRulesPage } from '../src/features/writing-rules/WritingRulesPage';
import {
  ContentModeSwitchConfirmationRequiredError,
  clearCachedWritingRules,
  saveProjectWritingRules,
} from '../src/features/writing-rules/writingRulesApi';
import {
  chaptersFromProjectDocument,
  deriveChaptersFromDisk,
} from '../src/shared/store/chapterDiskDerivation';
import { insertOrAppendInterludeBonusDraft } from '../src/features/writing/ChapterRuleCapsuleBar';
import { ExportDialog } from '../src/shared/components/ExportDialog';
import { AuditRescueDrawer } from '../src/features/writing/AuditRescueDrawer';
import {
  useChapterAlignedReference,
  type ExtendedNovelChapterMeta,
} from '../src/features/writing/referenceDrawer/useChapterAlignedReference';
import { useAppStore } from '../src/shared/store/appStore';
import { DEFAULT_WRITING_RULES_CONFIG, type WritingRulesConfig } from '@closure/shared-contracts';

const TEST_PROJECT = {
  projectId: 'proj-wave4-fixes',
  path: '/wave4-novel',
  name: 'Wave4 Fixes Novel',
  type: 'novel' as const,
};

describe('Wave 4 UI Review Fixes (#59 BLOCKER-1 / BLOCKER-2 / IMPORTANT-1 / IMPORTANT-2 / NOTE-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCachedWritingRules();

    desktopMock.fs.readDirectory.mockResolvedValue([]);
    desktopMock.fs.readFile.mockResolvedValue(null);
    desktopMock.fs.writeFile.mockResolvedValue(true);
    desktopMock.fs.createEntry.mockResolvedValue(true);
    desktopMock.project.syncChaptersMeta.mockResolvedValue({ ok: true } as never);
    desktopMock.characterGraph.readCardTemporalState.mockResolvedValue(null);
    desktopMock.characterGraph.readCharacterGraphSelectionOptions.mockResolvedValue({
      status: 'unavailable',
      horizons: [],
      times: [],
      viewpoints: [],
    });

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: TEST_PROJECT,
      novelChapters: [
        {
          id: '第12章',
          title: '第12章 暗室同盟',
          sortOrder: 0,
          status: 'revised',
          sections: [
            { id: 's-12', title: '第12章', sortOrder: 0, contentFile: 'chapters/第12章.md' },
          ],
        },
      ],
      openFiles: [],
      creativeFields: {},
      projectWritingRulesByPath: {},
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('BLOCKER-1: saveProjectWritingRules does NOT pass hardcoded confirmedByUser:true and never falls through to writeFile on requiresConfirmation', async () => {
    desktopMock.setting.saveWritingRules.mockResolvedValueOnce({
      ok: false,
      requiresConfirmation: true,
    });

    const nextCfg: WritingRulesConfig = {
      ...DEFAULT_WRITING_RULES_CONFIG,
      bookDistributionProfile: 'adult_native_r18',
    };

    await expect(saveProjectWritingRules(TEST_PROJECT.path, nextCfg)).rejects.toBeInstanceOf(
      ContentModeSwitchConfirmationRequiredError,
    );

    expect(desktopMock.setting.saveWritingRules).toHaveBeenCalledWith(
      TEST_PROJECT.path,
      expect.objectContaining({ bookDistributionProfile: 'adult_native_r18' }),
      undefined,
    );
    expect(desktopMock.fs.writeFile).not.toHaveBeenCalled();
  });

  it('BLOCKER-1: WritingRulesPage intercepts cross-mode switch with ContentModeSwitchConfirmDialog and only persists confirmedByUser:true after explicit confirmation', async () => {
    const initialRules: WritingRulesConfig = {
      ...DEFAULT_WRITING_RULES_CONFIG,
      bookDistributionProfile: 'dual_track_hybrid',
    };
    desktopMock.setting.loadWritingRules.mockResolvedValue(initialRules);
    desktopMock.setting.saveWritingRules.mockImplementation(async (_path, cfg) => ({
      ok: true,
      config: cfg,
    }));

    render(<WritingRulesPage />);

    const selectEl = await screen.findByTestId('book-distribution-select');
    expect((selectEl as HTMLSelectElement).value).toBe('dual_track_hybrid');

    fireEvent.change(selectEl, { target: { value: 'adult_native_r18' } });

    // Must NOT persist immediately before user confirms
    expect(desktopMock.setting.saveWritingRules).not.toHaveBeenCalled();

    // Confirmation alertdialog appears; confirm it
    const alertDialog = await screen.findByRole('alertdialog');
    expect(alertDialog).toBeDefined();

    const confirmButtons = screen
      .getAllByRole('button')
      .filter((btn) => btn.textContent?.includes('确认切换'));
    expect(confirmButtons.length).toBeGreaterThan(0);

    await act(async () => {
      fireEvent.click(confirmButtons[0]!);
    });

    await waitFor(() => {
      expect(desktopMock.setting.saveWritingRules).toHaveBeenCalledWith(
        TEST_PROJECT.path,
        expect.objectContaining({ bookDistributionProfile: 'adult_native_r18' }),
        { confirmedByUser: true },
      );
    });

    expect(
      useAppStore.getState().projectWritingRulesByPath[TEST_PROJECT.path]?.bookDistributionProfile,
    ).toBe('adult_native_r18');
  });

  it('BLOCKER-2: dual-track 12.5 frontmatter & metadata round-trip through disk derivation, persistChaptersMeta, and ExportDialog public_only filter', async () => {
    const ch12Md = '---\norder: 0\n---\n\n# 第12章 正篇\n\n正篇内容。\n';
    const ch125Md = `---
order: 1
chapter_kind: interlude_bonus
display_number: "12.5"
distribution_mode: internal_unlocked
canon_memory_policy: facts_only_sanitized
source_mainline_chapter_id: 第12章
sanitized_fact_summary: "两人核对列车押运情报。"
---

# 第12.5章 烬雪番外

内部解限番外正文。
`;

    desktopMock.fs.readDirectory.mockResolvedValueOnce([
      {
        name: 'chapters',
        path: 'chapters',
        isDir: true,
        children: [
          { name: '第12章.md', path: 'chapters/第12章.md', isDir: false },
          { name: '第12.5章.md', path: 'chapters/第12.5章.md', isDir: false },
        ],
      },
    ]);
    desktopMock.fs.readFile.mockImplementation(async (fullPath: string) => {
      if (fullPath.endsWith('第12章.md')) return ch12Md;
      if (fullPath.endsWith('第12.5章.md')) return ch125Md;
      return null;
    });

    const merged = await deriveChaptersFromDisk(TEST_PROJECT.path, []);
    const ch125 = merged.find((c) => c.id === '第12.5章');
    expect(ch125).toMatchObject({
      chapterKind: 'interlude_bonus',
      displayNumber: '12.5',
      distributionMode: 'internal_unlocked',
      canonMemoryPolicy: 'facts_only_sanitized',
      sourceMainlineChapterId: '第12章',
      sanitizedFactSummary: '两人核对列车押运情报。',
    });

    // Hydrate from project.yaml snake_case document
    const fromDoc = chaptersFromProjectDocument({
      novel: {
        chapters: [
          {
            id: '第12.5章',
            title: '第12.5章 烬雪番外',
            sort_order: 1,
            status: 'draft',
            chapter_kind: 'interlude_bonus',
            display_number: '12.5',
            distribution_mode: 'internal_unlocked',
            canon_memory_policy: 'facts_only_sanitized',
            source_mainline_chapter_id: '第12章',
            sanitized_fact_summary: '两人核对列车押运情报。',
            sections: [
              { id: 's1', title: '第12.5章', sort_order: 0, content_file: 'chapters/第12.5章.md' },
            ],
          },
        ],
      },
    });
    expect(fromDoc[0]).toMatchObject({
      chapterKind: 'interlude_bonus',
      displayNumber: '12.5',
      distributionMode: 'internal_unlocked',
      canonMemoryPolicy: 'facts_only_sanitized',
      sourceMainlineChapterId: '第12章',
    });

    // Creating a new interlude writes frontmatter + syncs dual-track fields via persistChaptersMeta
    const ch13: ExtendedNovelChapterMeta = {
      id: '第13章',
      title: '第13章 发车前夜',
      sortOrder: 2,
      status: 'draft',
      sections: [{ id: 's13', title: '第13章', sortOrder: 0, contentFile: 'chapters/第13章.md' }],
    };
    useAppStore.setState({
      currentProject: TEST_PROJECT,
      novelChapters: [...merged, ch13],
    });
    const created = await insertOrAppendInterludeBonusDraft({
      sourceChapter: ch13,
      sourceChapterInfo: {
        chapterId: '第13章',
        mainlineOrdinal: 13,
        timelinePosition: 13,
        displayNumber: '13',
        chapterKind: 'mainline',
        distributionMode: 'public_platform',
        canonMemoryPolicy: 'full_canon_merge',
      },
      bookProfile: 'dual_track_hybrid',
      activateChapter: false,
    });
    expect(created.chapter).toBeDefined();
    expect(desktopMock.fs.writeFile).toHaveBeenCalledWith(
      expect.stringContaining('chapters/'),
      expect.stringContaining('chapter_kind: interlude_bonus'),
    );
    expect(desktopMock.project.syncChaptersMeta).toHaveBeenCalledWith(
      TEST_PROJECT.path,
      expect.arrayContaining([
        expect.objectContaining({
          chapter_kind: 'interlude_bonus',
          distribution_mode: 'internal_unlocked',
        }),
      ]),
      expect.any(Array),
    );

    // ExportDialog in dual_track_hybrid + public_only excludes 12.5 from exported markdown
    let exportedBlob: Blob | null = null;
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((obj: Blob | MediaSource) => {
      exportedBlob = obj as Blob;
      return 'blob:wave4-export-test';
    });
    URL.revokeObjectURL = vi.fn();

    desktopMock.setting.loadWritingRules.mockResolvedValue({
      ...DEFAULT_WRITING_RULES_CONFIG,
      bookDistributionProfile: 'dual_track_hybrid',
    });
    manuscriptExportMock.captureManuscriptExport.mockResolvedValue({
      project: { name: TEST_PROJECT.name, type: 'novel', version: 1 },
      chapters: [
        {
          id: '第12章',
          title: '第12章 正篇',
          sortOrder: 0,
          sections: [],
          body: '正篇公开正文。',
        },
        {
          id: '第12.5章',
          title: '第12.5章 烬雪番外',
          sortOrder: 1,
          sections: [],
          body: '内部解限番外绝密正文。',
        },
      ],
    });
    manuscriptExportMock.assertManuscriptExportCurrent.mockResolvedValue(undefined);

    useAppStore.setState({
      currentProject: TEST_PROJECT,
      novelChapters: merged,
      flushDirty: async () => ({ failed: [] }),
      hasUnsavedProjectChanges: () => false,
    } as never);

    try {
      render(<ExportDialog onClose={() => {}} />);

      await screen.findByTestId('export-dual-track-guard');
      const dialogEl = await screen.findByRole('dialog');
      const btns = Array.from(dialogEl.querySelectorAll('button'));
      const downloadBtn = btns[btns.length - 1];
      expect(downloadBtn).toBeDefined();

      await act(async () => {
        fireEvent.click(downloadBtn!);
      });

      await waitFor(() => {
        expect(exportedBlob).not.toBeNull();
      });
      const savedExportContent = await exportedBlob!.text();
      expect(savedExportContent).toContain('正篇公开正文。');
      expect(savedExportContent).not.toContain('内部解限番外绝密正文。');
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('IMPORTANT-1 + NOTE-1: useChapterAlignedReference maps canonical shared-contracts fields and rejects future-only legacy-record-order graph times', async () => {
    const ch1 = {
      id: 'ch-1',
      title: '第1章',
      sortOrder: 0,
      status: 'revised' as const,
      sections: [{ id: 's1', title: '第1章', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
    };
    const ch2 = {
      id: 'ch-2',
      title: '第2章',
      sortOrder: 1,
      status: 'draft' as const,
      sections: [{ id: 's2', title: '第2章', sortOrder: 0, contentFile: 'chapters/ch-2.md' }],
    };

    desktopMock.setting.loadWritingRules.mockResolvedValue({
      ...DEFAULT_WRITING_RULES_CONFIG,
      bookDistributionProfile: 'dual_track_hybrid',
    });

    // Future-only legacy-record-order (sortOrder 5 > maxTimelinePosition 1.999 when writing ch-2 => k-1 is 1)
    desktopMock.characterGraph.readCharacterGraphSelectionOptions.mockResolvedValue({
      status: 'ready',
      horizons: [{ kind: 'established' }],
      times: [{ kind: 'legacy-record-order', sortOrder: 5 }],
      viewpoints: [{ kind: 'omniscient' }],
    });

    useAppStore.setState({
      currentProject: TEST_PROJECT,
      novelChapters: [ch1, ch2],
      creativeFields: {
        asset_cards: [
          {
            id: 'card-shen',
            type: 'character',
            name: '沈烬',
            locked: true,
            lockScope: 'core_identity',
            masqueradeIdentities: [
              {
                personaId: 'masq-1',
                codename: '灰塔七号学徒',
                layer: 'surface_mundane',
                publicMask: '畏寒守墓人',
                isolationAnchors: ['人前不用左手拔刀'],
                knownByCharacterIds: ['card-zhou'],
                status: 'suspected_tension',
              },
            ],
          },
          {
            id: 'card-zhou',
            type: 'character',
            name: '老周',
          },
          {
            id: 'card-knife',
            type: 'golden_finger',
            name: '古炉残刃',
            suppressionArcs: [
              {
                arcId: 'arc-seal',
                title: '白雾断火封禁弧',
                fromEpisodeId: 'ep-1',
                toEpisodeId: 'ep-2',
                triggerCondition: '白雾寒髓倒灌',
                suppressionMode: 'full_seal',
                forbiddenCapabilities: ['十息残影回溯'],
                protagonistFallbackMeans: '冷铁铝热剂机关',
                breakthroughCondition: '夺取古炉母晶',
              },
            ],
          },
        ],
        episode_outlines: [
          { id: 'ep-1', index: 0, title: '第一集', status: 'revised', summary: '沈烬初入冷库' },
          {
            id: 'ep-2',
            index: 1,
            title: '第二集',
            status: 'drafted',
            summary: '沈烬与老周部署伏击',
          },
        ],
        world_setting: {
          world_guardrails: {
            powerAndMapGuard: {
              enabled: true,
              ceilingSummary: '最高四阶炽白冠',
            },
          },
        },
        promise_registry: {
          promises: [
            {
              id: 'pr-1',
              title: '断桥旧徽之谜',
              summary: '查明七年前出卖者',
              status: 'open',
              deadlineEpisodeId: 'ep-2',
            },
          ],
          arrangements: [],
        },
      },
    });

    const { result } = renderHook(() =>
      useChapterAlignedReference({
        activeChapter: ch2,
        manuscriptPath: null,
      }),
    );

    await waitFor(() => {
      expect(desktopMock.setting.loadWritingRules).toHaveBeenCalledWith(TEST_PROJECT.path);
    });

    const shen = result.current.alignedCharacters.find((c) => c.id === 'card-shen');
    expect(shen).toBeDefined();
    expect(shen?.lockMode).toBe('core_identity');
    expect(shen?.masquerades[0]).toMatchObject({
      id: 'masq-1',
      codename: '灰塔七号学徒',
      publicPersona: '畏寒守墓人',
      knownByNames: ['老周'],
    });

    expect(result.current.activeSuppressions[0]).toMatchObject({
      cardId: 'card-knife',
      arcName: '白雾断火封禁弧',
      recoveryCondition: '夺取古炉母晶',
    });
    expect(
      result.current.activeGuardrails.some((g) => g.description.includes('最高四阶炽白冠')),
    ).toBe(true);
    expect(result.current.pendingPromises.some((p) => p.content.includes('断桥旧徽之谜'))).toBe(
      true,
    );

    // NOTE-1: Must NOT call selectCharacterGraphContext/queryCharacterGraph with future sortOrder 5
    expect(desktopMock.characterGraph.queryCharacterGraph).not.toHaveBeenCalled();
    expect(result.current.alignedRelationships).toEqual([]);
  });

  it('IMPORTANT-2: AuditRescueDrawer passes dirty buffer without writing snapshot on scan and preserves dirty non-anchor text when IPC returns stale disk offsets', async () => {
    const ch12: ExtendedNovelChapterMeta = {
      id: '第12章',
      title: '第12章 暗室同盟',
      sortOrder: 0,
      status: 'draft',
      sections: [{ id: 's-12', title: '第12章', sortOrder: 0, contentFile: 'chapters/第12章.md' }],
    };
    const manuscriptPath = `${TEST_PROJECT.path}/chapters/第12章.md`;
    const dirtyBuffer =
      '【作者未保存的新增首段】风雪拍打铁窗。\n\n肩头衣衫尽褪至锁骨边缘，伤处滚烫紧贴着冰凉纱布。';

    // Simulate IPC returning stale offsets computed against old disk file (missing the dirty prefix!)
    desktopMock.setting.runAuditRescue.mockResolvedValue({
      chapterId: '第12章',
      anchors: [
        {
          spanId: 'stale-ipc-1',
          startOffset: 0,
          endOffset: 9,
          originalText: '衣衫尽褪至锁骨边缘',
          riskCategory: 'explicit_anatomy',
          hitKeywords: ['衣衫尽褪'],
          reason: 'stale offset mismatch',
        },
      ],
      candidates: [
        {
          candidateId: 'cand-stale-1',
          spanId: 'stale-ipc-1',
          strategy: 'imagery_metaphor',
          replacementText: '外袍微散露出染血绷带',
          lengthRatio: 1.0,
          redlineHitsAfter: 0,
        },
      ],
    });

    useAppStore.setState({
      currentProject: TEST_PROJECT,
      novelChapters: [ch12],
      openFiles: [
        {
          path: manuscriptPath,
          name: '第12章.md',
          content: dirtyBuffer,
          savedContent: '肩头衣衫尽褪至锁骨边缘，伤处滚烫紧贴着冰凉纱布。',
          dirty: true,
          type: 'markdown',
        },
      ],
    } as never);

    const dummyReference = {
      chapterInfo: {
        chapterId: '第12章',
        mainlineOrdinal: 12,
        timelinePosition: 12,
        displayNumber: '12',
        chapterKind: 'mainline',
        distributionMode: 'public_platform',
        canonMemoryPolicy: 'full_canon_merge',
      },
      writingRules: DEFAULT_WRITING_RULES_CONFIG,
    } as never;

    render(
      <AuditRescueDrawer
        open={true}
        onClose={() => {}}
        chapter={ch12}
        manuscriptPath={manuscriptPath}
        reference={dummyReference}
      />,
    );

    await waitFor(() => {
      expect(desktopMock.setting.runAuditRescue).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: TEST_PROJECT.path,
          chapterId: '第12章',
          manuscriptText: dirtyBuffer,
          applyToChapter: false,
          saveSnapshot: false,
        }),
      );
    });

    // Read-only scan MUST NOT write any snapshot!
    expect(desktopMock.fs.writeFile).not.toHaveBeenCalled();

    const applyBtn = await screen.findByTestId('apply-audit-rescue-btn');
    await act(async () => {
      fireEvent.click(applyBtn);
    });

    // Apply triggers saveSnapshot:true on IPC (with writeFile fallback) and updates buffer preserving dirty prefix!
    expect(desktopMock.setting.runAuditRescue).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: TEST_PROJECT.path,
        chapterId: '第12章',
        manuscriptText: dirtyBuffer,
        applyToChapter: false,
        saveSnapshot: true,
      }),
    );
    expect(desktopMock.fs.writeFile).toHaveBeenCalledWith(
      expect.stringContaining('.snapshots/第12章.pre_audit_uncut.md'),
      dirtyBuffer,
    );
    const updatedTab = useAppStore.getState().openFiles.find((f) => f.path === manuscriptPath);
    expect(updatedTab?.content).toContain('【作者未保存的新增首段】风雪拍打铁窗。');
    expect(updatedTab?.content).not.toContain('衣衫尽褪');
  });
});
