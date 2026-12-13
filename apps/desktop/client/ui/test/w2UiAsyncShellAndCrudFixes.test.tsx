import fs from 'node:fs';
import path from 'node:path';
import { StrictMode } from 'react';
import { parse as parseYaml } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  MANUSCRIPT_EXPORT_LIMITS,
  createDefaultWritingRulesConfig,
  manuscriptExportSnapshotSchema,
  type ManuscriptExportSnapshot,
} from '@closure/shared-contracts';

const desktopBridge = vi.hoisted(() => {
  const value: Record<string, unknown> = {};
  (window as unknown as { closureDesktop: unknown }).closureDesktop = value;
  return value;
});

function setDesktopBridge(next: Record<string, unknown>): void {
  for (const key of Object.keys(desktopBridge)) {
    delete desktopBridge[key];
  }
  const namespaceMap: Record<string, readonly string[]> = {
    project: [
      'openProjectShell',
      'reconcileChaptersMeta',
      'onProjectHydrationProgress',
      'loadProjectDocument',
      'watchProject',
      'unwatchProject',
      'touchProjectRegistration',
      'syncChaptersMeta',
      'saveProjectMeta',
    ],
    fs: [
      'wordCount',
      'readFile',
      'writeFile',
      'captureManuscriptExportSnapshot',
      'assertManuscriptExportSnapshotCurrent',
      'exportManuscriptPdf',
    ],
    git: [
      'gitIsRepo',
      'gitLog',
      'gitListBranches',
      'gitCurrentBranch',
      'gitStatusCount',
      'gitCreateNode',
      'gitCheckoutBranch',
    ],
    agent: ['onToolEvent'],
  };
  const structured: Record<string, unknown> = { ...next };
  for (const [ns, keys] of Object.entries(namespaceMap)) {
    const existingNs =
      next[ns] && typeof next[ns] === 'object' ? { ...(next[ns] as Record<string, unknown>) } : {};
    let hasEntry = Object.keys(existingNs).length > 0;
    for (const k of keys) {
      if (k in next) {
        existingNs[k] = next[k];
        hasEntry = true;
      }
    }
    if (hasEntry) {
      structured[ns] = existingNs;
    }
  }
  Object.assign(desktopBridge, structured);
  (window as unknown as { closureDesktop: unknown }).closureDesktop = desktopBridge;
}
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore, type ProjectMeta } from '../src/shared/store/appStore';
import type { ProjectHydrationProgressEvent } from '../src/shared/store/chapterDiskDerivation';
import { useToastStore } from '../src/shared/store/toastStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { translate } from '../src/shared/i18n/useI18n';
import { WorkspaceProjectScope } from '../src/widgets/layout/WorkspaceProjectScope';
import { TopBar } from '../src/features/top-bar/TopBar';
import { StatusBar } from '../src/features/status-bar/StatusBar';
import { OverviewPage } from '../src/features/overview/OverviewPage';
import { TimelinePanel } from '../src/features/timeline/TimelinePanel';
import { CommandPalette } from '../src/features/command-palette/CommandPalette';
import { ExportDialog } from '../src/shared/components/ExportDialog';
import {
  buildDocxPackage,
  buildMarkdownManuscript,
  buildPdfHtmlManuscript,
  buildPlainTextManuscript,
} from '../src/shared/export/exportBuilder';
import {
  clearCachedWritingRules,
  setCachedWritingRules,
} from '../src/features/writing-rules/writingRulesApi';
import { registerCloseSaveParticipant } from '../src/shared/hooks/closeSaveParticipants';
import { flushAllBeforeSaveOrCommit } from '../src/shared/hooks/useCloseGuard';
import { useToolEvents } from '../src/shared/hooks/useToolEvents';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flattenYamlKeys(obj: unknown, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const nextKey = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [subK, subV] of flattenYamlKeys(v, nextKey)) {
        out.set(subK, subV);
      }
    } else {
      out.set(nextKey, String(v ?? ''));
    }
  }
  return out;
}

function buildExportSnapshot(
  projectPath: string,
  registryId: string,
  bookName: string,
  entries: ReadonlyArray<{
    id: string;
    title: string;
    relPath: string;
    body: string;
    hashChar: string;
  }>,
): ManuscriptExportSnapshot {
  const work = { namespace: 'project' as const, registryId, workId: 'work-w2' };
  const docHash = 'b'.repeat(64);
  let totalBytes = 0;
  const chapters = entries.map((entry, idx) => {
    const byteLength = new TextEncoder().encode(entry.body).length;
    totalBytes += byteLength;
    const fileHash = entry.hashChar.repeat(64);
    const absPath = `${projectPath}/${entry.relPath}`;
    const proof = {
      relativePath: entry.relPath,
      absolutePath: absPath,
      realPath: absPath,
      byteLength,
      sha256: fileHash,
      sourceRef: {
        work,
        domain: 'chapter-file' as const,
        sourceId: entry.id,
        clock: 'chapter-file-sha' as const,
        revision: fileHash,
        contentHash: fileHash,
        locator: { kind: 'chapter-file' as const, key: entry.relPath },
      },
    };
    return {
      id: entry.id,
      title: entry.title,
      sortOrder: idx,
      body: entry.body,
      sections: [
        {
          id: `${entry.id}-main`,
          sortOrder: 0,
          contentFile: entry.relPath,
          content: entry.body,
          proof,
        },
      ],
    };
  });

  return manuscriptExportSnapshotSchema.parse({
    kind: 'manuscript-export-snapshot',
    version: 1,
    captureId: '00000000-0000-4000-8000-000000000236',
    capturedAtMs: 100,
    verifiedAtMs: 101,
    projectPath,
    realProjectPath: projectPath,
    work,
    project: { name: bookName, type: 'novel', version: 3 },
    document: {
      relativePath: 'project.yaml',
      absolutePath: `${projectPath}/project.yaml`,
      realPath: `${projectPath}/project.yaml`,
      byteLength: 120,
      sha256: docHash,
      sourceRef: {
        work,
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: '3',
        contentHash: docHash,
        locator: { kind: 'project-document', key: 'project.yaml' },
      },
    },
    chapters,
    totalManuscriptBytes: totalBytes,
    limits: MANUSCRIPT_EXPORT_LIMITS,
    snapshotSha256: 'e'.repeat(64),
  });
}

function ToolEventsHarness() {
  useToolEvents();
  return null;
}

describe('W2 UI Async Shell, Export D1/PDF, Git Checkout Reload & Global Save Guards (#236)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCachedWritingRules();
    localStorage.clear();
    document.documentElement.dataset.motion = 'reduced';
    useToastStore.setState({ toasts: [] });
    useAppStore.setState({
      projectOpenEpoch: 0,
      activeHydrationEpoch: null,
      hydrationProgress: null,
    } as never);
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState({ currentProject: null } as never);
    clearCachedWritingRules();
    vi.useRealTimers();
  });

  it('maintains zh-CN / en-US workspace.yaml key symmetry for hydration progress and book name revert toast', () => {
    const i18nRoot = path.resolve(__dirname, '../src/shared/i18n');
    const zhFlat = flattenYamlKeys(
      parseYaml(fs.readFileSync(path.join(i18nRoot, 'zh-CN/workspace.yaml'), 'utf8')),
    );
    const enFlat = flattenYamlKeys(
      parseYaml(fs.readFileSync(path.join(i18nRoot, 'en-US/workspace.yaml'), 'utf8')),
    );

    expect([...zhFlat.keys()].sort()).toEqual([...enFlat.keys()].sort());
    for (const key of [
      'statusBar.hydrationShell',
      'statusBar.hydrationChapters',
      'statusBar.hydrationChaptersCount',
      'statusBar.hydrationSources',
      'statusBar.hydrationSourcesCount',
      'statusBar.hydrationIndexing',
      'statusBar.hydrationIndexingCount',
      'workspace.projectNameEmptyReverted',
    ]) {
      expect(zhFlat.get(key)?.trim().length).toBeGreaterThan(0);
      expect(enFlat.get(key)?.trim().length).toBeGreaterThan(0);
    }
  });

  it('Track B: mounts WorkspaceProjectScope immediately on openProjectShell without blocking on Agent resume, guards dirty tabs & epochs in reconcileChaptersMeta, and hides StatusBar hydration pill on ready', async () => {
    const projectPath = 'C:/fixture/async-book';
    const agentResumeGate = deferred<void>();
    const reconcileGate = deferred<{
      openEpoch: number;
      chapters: Array<Record<string, unknown>>;
      totalWordCount: number;
      changed: boolean;
    } | null>();
    let hydrationListener: ((evt: ProjectHydrationProgressEvent) => void) | null = null;

    const openProjectShell = vi.fn(async () => ({
      projectId: '00236',
      openEpoch: 7,
      meta: { projectId: '00236', name: '秒开测试作品', type: 'novel' },
      creativeFields: {
        creative_brief: { title: '秒开测试作品' },
      },
      fieldMetadata: {},
      sceneGraphSnapshot: {
        source: 'cached',
        version: 1,
        scenes: [],
        acts: [],
        warnings: [],
      },
      storedChapters: [
        {
          id: 'ch_1',
          title: '第一章 破冰',
          sortOrder: 0,
          status: 'draft',
          sections: [
            { id: 'ch_1-main', sortOrder: 0, contentFile: 'chapters/ch_1.md', wordCount: 120 },
          ],
        },
      ],
      initialWordCount: 120,
    }));
    const reconcileChaptersMeta = vi.fn(() => reconcileGate.promise);
    const onProjectHydrationProgress = vi.fn((cb: (evt: ProjectHydrationProgressEvent) => void) => {
      hydrationListener = cb;
      return () => {
        if (hydrationListener === cb) hydrationListener = null;
      };
    });
    const loadProjectDocument = vi.fn();
    const readSceneGraph = vi.fn();
    const wordCount = vi.fn();

    setDesktopBridge({
      openProjectShell,
      reconcileChaptersMeta,
      onProjectHydrationProgress,
      loadProjectDocument,
      readSceneGraph,
      wordCount,
      watchProject: vi.fn(async () => undefined),
      unwatchProject: vi.fn(async () => undefined),
      gitIsRepo: vi.fn(async () => false),
      readFile: vi.fn(async () => '正文初稿'),
    });

    const resumeSpy = vi
      .spyOn(useAppStore.getState(), 'resumeAgentAfterProjectAssociation')
      .mockImplementation(() => agentResumeGate.promise);

    try {
      useAppStore.setState({ currentProject: null } as never);
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: '00236',
          name: '秒开测试作品',
          path: projectPath,
          type: 'novel',
        },
        openFiles: [],
        activeFilePath: null,
      } as never);

      render(
        <ClosureFluentProvider>
          <WorkspaceProjectScope projectPath={projectPath}>
            <div data-testid="workspace-shell-mounted">MOUNTED</div>
            <StatusBar />
          </WorkspaceProjectScope>
        </ClosureFluentProvider>,
      );

      // WorkspaceContent mounts immediately while agentResumeGate is STILL pending!
      await waitFor(() => {
        expect(screen.getByTestId('workspace-shell-mounted')).toBeInTheDocument();
      });
      expect(openProjectShell).toHaveBeenCalledTimes(1);
      expect(loadProjectDocument).not.toHaveBeenCalled();
      expect(readSceneGraph).not.toHaveBeenCalled();
      expect(wordCount).not.toHaveBeenCalled();
      expect(useAppStore.getState().projectDocumentHydrated).toBe(true);
      expect(useAppStore.getState().projectOpenEpoch).toBe(7);
      expect(useAppStore.getState().projectWordCount).toBe(120);

      // Emit hydration progress -> StatusBar renders frameless StatusIndicator >=12px (no Badge) and hides on 'ready'
      expect(onProjectHydrationProgress).toHaveBeenCalledTimes(1);
      act(() => {
        hydrationListener?.({
          projectPath,
          epoch: 7,
          phase: 'chapters',
          current: 3,
          total: 10,
        });
      });
      const pill = await screen.findByTestId('status-bar-hydration-pill');
      expect(pill).toHaveTextContent(
        translate('zh-CN', 'statusBar.hydrationChaptersCount', { current: 3, total: 10 }),
      );
      expect(pill.style.fontSize).toContain('12px');
      expect(pill.classList.contains('closure-status-indicator')).toBe(true);
      expect(pill.classList.contains('fui-Badge')).toBe(false);
      expect(pill).toHaveAttribute('role', 'status');
      expect(pill).toHaveAttribute('aria-live', 'polite');

      // User starts typing in ch_1 BEFORE reconcileChaptersMeta finishes -> dirty tab wordCount MUST win!
      act(() => {
        useAppStore.getState().openFile(`${projectPath}/chapters/ch_1.md`, 'ch_1.md', '旧文', {
          kind: 'text',
          activate: false,
        });
        useAppStore
          .getState()
          .updateFileContent(`${projectPath}/chapters/ch_1.md`, '新敲的十字未存正文内容');
      });

      await waitFor(() => {
        expect(reconcileChaptersMeta).toHaveBeenCalledWith(projectPath, 7);
      });

      await act(async () => {
        reconcileGate.resolve({
          openEpoch: 7,
          changed: true,
          totalWordCount: 5,
          chapters: [
            {
              id: 'ch_1',
              title: '第一章 破冰',
              sortOrder: 0,
              status: 'draft',
              sections: [
                { id: 'ch_1-main', sortOrder: 0, contentFile: 'chapters/ch_1.md', wordCount: 5 },
              ],
            },
          ],
        });
        await reconcileGate.promise;
      });

      // Dirty tab content and live wordCount ('新敲的十字未存正文内容' = 11 chars) are preserved, never overwritten with 5!
      expect(useAppStore.getState().openFiles[0]?.content).toBe('新敲的十字未存正文内容');
      expect(useAppStore.getState().novelChapters[0]?.sections[0]?.wordCount).toBe(11);

      // Stale epoch event is ignored; matching 'ready' hides capsule
      act(() => {
        hydrationListener?.({ projectPath, epoch: 6, phase: 'ready' });
      });
      expect(screen.getByTestId('status-bar-hydration-pill')).toBeInTheDocument();

      act(() => {
        hydrationListener?.({ projectPath, epoch: 7, phase: 'ready' });
      });
      expect(screen.queryByTestId('status-bar-hydration-pill')).toBeNull();

      agentResumeGate.resolve();
    } finally {
      resumeSpy.mockRestore();
    }
  });

  it('BUG D1 + CRUD #1: ExportDialog public_only blocks capsule ruleOverrides, chapter-rule-overrides.json, interlude_bonus & side_story; exportBuilder preserves 12.5 without shifting Ch 13; PDF calls exportManuscriptPdf', async () => {
    const projectPath = 'C:/fixture/dual-export-d1';
    const snapshot = buildExportSnapshot(projectPath, '00777', '霜夜百合录', [
      {
        id: 'ch_12',
        title: '临界夜雨',
        relPath: 'chapters/ch_12.md',
        body: '---\norder: 0\ndistribution_mode: public_platform\n---\n# 第12章 临界夜雨\n\n第十二章公开正文。',
        hashChar: '1',
      },
      {
        id: 'ch_capsule_r18',
        title: '胶囊解限章',
        relPath: 'chapters/ch_capsule_r18.md',
        body: '---\norder: 1\ndistribution_mode: public_platform\n---\n# 胶囊解限章\n\n绝密R18：内存ruleOverrides标记。',
        hashChar: '2',
      },
      {
        id: 'ch_disk_r18',
        title: '磁盘覆盖解限章',
        relPath: 'chapters/ch_disk_r18.md',
        body: '---\norder: 2\ndistribution_mode: public_platform\n---\n# 磁盘覆盖解限章\n\n绝密R18：磁盘json标记。',
        hashChar: '3',
      },
      {
        id: 'ch_12_5',
        title: '密室暗涌',
        relPath: 'chapters/ch_12_5.md',
        body: '---\norder: 3\nchapter_kind: interlude_bonus\ndisplay_number: "12.5"\n---\n# 第12.5章 密室暗涌\n\n绝密R18：默认幕间特典。',
        hashChar: '4',
      },
      {
        id: 'ch_side',
        title: '旧日余温',
        relPath: 'chapters/ch_side.md',
        body: '---\norder: 4\nchapter_kind: side_story\n---\n# 番外 旧日余温\n\n绝密R18：默认side_story番外。',
        hashChar: '5',
      },
      {
        id: 'ch_13',
        title: '黎明破局',
        relPath: 'chapters/ch_13.md',
        body: '---\norder: 5\n---\n黎明破局公开主线正文。',
        hashChar: '6',
      },
    ]);

    // 1. Direct exportBuilder numbering check on full archive (12 -> 12.5 -> side_story -> 13):
    const fullChapters = [
      {
        title: '临界夜雨',
        body: '十二正文',
        displayNumber: '12',
        chapterKind: 'mainline' as const,
        volumeTitle: '第一卷 寒夜',
      },
      {
        title: '密室暗涌',
        body: '十二点五正文',
        displayNumber: '12.5',
        chapterKind: 'interlude_bonus' as const,
        volumeTitle: '第一卷 寒夜',
      },
      {
        title: '旧日余温',
        body: '番外正文',
        chapterKind: 'side_story' as const,
        volumeTitle: '第一卷 寒夜',
      },
      {
        title: '黎明破局',
        body: '十三正文',
        chapterKind: 'mainline' as const,
        volumeTitle: '第二卷 破晓',
      },
    ];
    const fullTxt = buildPlainTextManuscript(fullChapters);
    expect(fullTxt).toContain('第12章 临界夜雨');
    expect(fullTxt).toContain('第12.5章 密室暗涌');
    expect(fullTxt).toContain('番外1 旧日余温');
    expect(fullTxt).toContain('第13章 黎明破局');
    expect(fullTxt).not.toContain('第14章');
    expect(fullTxt).not.toContain('第15章');

    const fullMd = buildMarkdownManuscript(fullChapters);
    expect(fullMd).toContain('# 第12.5章 密室暗涌');
    expect(fullMd).toContain('# 第13章 黎明破局');

    const docxRaw = new TextDecoder().decode(buildDocxPackage(fullChapters));
    expect(docxRaw).toContain('第12.5章 密室暗涌');
    expect(docxRaw).toContain('第13章 黎明破局');

    const pdfHtml = buildPdfHtmlManuscript({ title: '霜夜百合录 <特装>', chapters: fullChapters });
    expect(pdfHtml).toContain('霜夜百合录 &lt;特装&gt;');
    expect(pdfHtml).toContain('第一卷 寒夜');
    expect(pdfHtml).toContain('第二卷 破晓');
    expect(pdfHtml).toContain('第12.5章 密室暗涌');
    expect(pdfHtml).toContain('第13章 黎明破局');

    // 2. ExportDialog public_only leak-proof filtering + native PDF export via exportManuscriptPdf:
    const exportManuscriptPdf = vi.fn(async () => ({ ok: true }));
    const openPopup = vi.spyOn(window, 'open').mockImplementation(() => null);
    const readFile = vi.fn(async (fp: string) => {
      if (fp.replace(/\\/g, '/').endsWith('settings/chapter-rule-overrides.json')) {
        return JSON.stringify({
          ch_disk_r18: {
            distributionPolicy: {
              chapterKind: 'mainline',
              distributionMode: 'internal_unlocked',
              canonMemoryPolicy: 'facts_only_sanitized',
            },
          },
        });
      }
      return null;
    });

    setDesktopBridge({
      captureManuscriptExportSnapshot: vi.fn(async () => snapshot),
      assertManuscriptExportSnapshotCurrent: vi.fn(async () => undefined),
      exportManuscriptPdf,
      readFile,
      writeFile: vi.fn(async () => true),
      syncChaptersMeta: vi.fn(async () => ({ ok: true })),
      saveProjectMeta: vi.fn(async () => ({ ok: true })),
    });

    useAppStore.setState({ currentProject: null } as never);
    useAppStore.setState({
      currentProject: {
        projectId: '00777',
        name: '霜夜百合录',
        path: projectPath,
        type: 'novel',
      },
    } as never);
    setCachedWritingRules(
      projectPath,
      createDefaultWritingRulesConfig({ bookDistributionProfile: 'dual_track_hybrid' }),
    );
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      openFiles: [],
      chaptersMetaPending: false,
      projectDocumentHydrated: true,
      creativeFields: {
        outline: {
          phases: [{ id: 'vol-1', title: '第一卷 寒夜' }],
        },
        episode_outlines: [
          { id: 'ch_12', phaseId: 'vol-1', distributionMode: 'public_platform' },
          { id: 'ch_13', phaseId: 'vol-1' },
        ],
      },
    } as never);

    useAppStore.getState().setNovelChapters(
      [
        {
          id: 'ch_12',
          title: '临界夜雨',
          sortOrder: 0,
          status: 'final',
          chapterKind: 'mainline',
          displayNumber: '12',
          distributionMode: 'public_platform',
          sections: [{ id: 's12', sortOrder: 0, contentFile: 'chapters/ch_12.md' }],
        },
        {
          id: 'ch_capsule_r18',
          title: '胶囊解限章',
          sortOrder: 1,
          status: 'final',
          chapterKind: 'mainline',
          distributionMode: 'public_platform',
          ruleOverrides: { distributionMode: 'internal_unlocked' },
          sections: [{ id: 'sc', sortOrder: 0, contentFile: 'chapters/ch_capsule_r18.md' }],
        } as never,
        {
          id: 'ch_disk_r18',
          title: '磁盘覆盖解限章',
          sortOrder: 2,
          status: 'final',
          chapterKind: 'mainline',
          distributionMode: 'public_platform',
          sections: [{ id: 'sd', sortOrder: 0, contentFile: 'chapters/ch_disk_r18.md' }],
        },
        {
          id: 'ch_12_5',
          title: '密室暗涌',
          sortOrder: 3,
          status: 'final',
          chapterKind: 'interlude_bonus',
          displayNumber: '12.5',
          sections: [{ id: 's125', sortOrder: 0, contentFile: 'chapters/ch_12_5.md' }],
        },
        {
          id: 'ch_side',
          title: '旧日余温',
          sortOrder: 4,
          status: 'final',
          chapterKind: 'side_story',
          sections: [{ id: 'ss', sortOrder: 0, contentFile: 'chapters/ch_side.md' }],
        },
        {
          id: 'ch_13',
          title: '黎明破局',
          sortOrder: 5,
          status: 'final',
          chapterKind: 'mainline',
          displayNumber: '13',
          sections: [{ id: 's13', sortOrder: 0, contentFile: 'chapters/ch_13.md' }],
        },
      ],
      { persist: false },
    );

    const onClose = vi.fn();
    render(
      <ClosureFluentProvider>
        <ExportDialog onClose={onClose} />
      </ClosureFluentProvider>,
    );

    // Select PDF format while keeping default public_only scope
    fireEvent.click(screen.getByRole('radio', { name: 'PDF' }));
    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(openPopup).not.toHaveBeenCalled();
    expect(exportManuscriptPdf).toHaveBeenCalledTimes(1);
    const pdfPayload = exportManuscriptPdf.mock.calls[0]![0] as {
      outputPath?: string;
      suggestedFileName?: string;
      locale?: string;
      title: string;
      html: string;
    };
    expect(pdfPayload.outputPath).toBeUndefined();
    expect(pdfPayload.suggestedFileName).toMatch(/^霜夜百合录-\d{4}-\d{2}-\d{2}\.pdf$/);
    expect(pdfPayload.locale).toBe('zh-CN');
    expect(pdfPayload.title).toBe('霜夜百合录');
    expect(pdfPayload.html).toContain('第一卷 寒夜');
    expect(pdfPayload.html).toContain('第12章 临界夜雨');
    expect(pdfPayload.html).toContain('第十二章公开正文');
    expect(pdfPayload.html).toContain('第13章 黎明破局');
    expect(pdfPayload.html).toContain('黎明破局公开主线正文');
    // ZERO R18 leaks across all 4 exclusion sources!
    expect(pdfPayload.html).not.toContain('绝密R18');
    expect(pdfPayload.html).not.toContain('胶囊解限章');
    expect(pdfPayload.html).not.toContain('磁盘覆盖解限章');
    expect(pdfPayload.html).not.toContain('密室暗涌');
    expect(pdfPayload.html).not.toContain('旧日余温');
    openPopup.mockRestore();
  });

  it('CRUD #2 & #7: TimelinePanel flushes dirty edits before manual commit, guards in-memory dirty tabs on branch checkout, and reloads buffers/shell on checkout & git:changed', async () => {
    const projectPath = 'C:/fixture/git-book';
    let activeBranchOnDisk = 'main';
    let fileContentOnDisk = 'MAIN_BRANCH_DISK_TEXT';
    const toolEventListeners = new Set<(evt: Record<string, unknown>) => void>();

    const writeFile = vi.fn(async (_fp: string, nextContent: string) => {
      fileContentOnDisk = nextContent;
      return true;
    });
    const gitCreateNode = vi.fn(async () => ({ oid: 'commit-2' }));
    const gitCheckoutBranch = vi.fn(async (_p: string, targetBranch: string) => {
      activeBranchOnDisk = targetBranch;
      fileContentOnDisk =
        targetBranch === 'feat-alt' ? 'ALT_BRANCH_FRESH_TEXT' : 'MAIN_BRANCH_DISK_TEXT';
    });
    const openProjectShell = vi.fn(async () => ({
      projectId: '00888',
      openEpoch: activeBranchOnDisk === 'feat-alt' ? 2 : 1,
      meta: {
        projectId: '00888',
        name: activeBranchOnDisk === 'feat-alt' ? '分支B书名' : '主分支书名',
        type: 'novel',
      },
      creativeFields: {
        world_setting: {
          summary: activeBranchOnDisk === 'feat-alt' ? '分支B世界观' : '主分支世界观',
        },
      },
      storedChapters: [],
      initialWordCount: 88,
    }));

    setDesktopBridge({
      gitIsRepo: vi.fn(async () => true),
      gitLog: vi.fn(async () => [
        {
          oid: 'commit-1',
          message: 'init',
          timestamp: Math.floor(Date.now() / 1000) - 60,
          parents: [],
        },
      ]),
      gitListBranches: vi.fn(async () => ['main', 'feat-alt']),
      gitCurrentBranch: vi.fn(async () => activeBranchOnDisk),
      gitStatusCount: vi.fn(async () => 0),
      gitCreateNode,
      gitCheckoutBranch,
      readFile: vi.fn(async () => fileContentOnDisk),
      writeFile,
      syncChaptersMeta: vi.fn(async () => ({ ok: true })),
      saveProjectMeta: vi.fn(async () => ({ ok: true })),
      openProjectShell,
      reconcileChaptersMeta: vi.fn(async () => null),
      onToolEvent: vi.fn((cb: (evt: Record<string, unknown>) => void) => {
        toolEventListeners.add(cb);
        return () => {
          toolEventListeners.delete(cb);
        };
      }),
    });

    const requestConfirm = vi.fn(async () => true);
    useConfirmStore.setState({ requestConfirm } as never);

    useAppStore.setState({ currentProject: null } as never);
    useAppStore.setState({
      currentProject: {
        projectId: '00888',
        name: '主分支书名',
        path: projectPath,
        type: 'novel',
      },
    } as never);
    await waitFor(() => {
      expect(useAppStore.getState().projectDocumentHydrated).toBe(true);
    });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      openFiles: [],
      chaptersMetaPending: false,
      projectWorktreeRevision: 0,
    } as never);

    // Open a chapter buffer with unsaved in-memory edits
    useAppStore.getState().openFile(`${projectPath}/chapters/ch_1.md`, 'ch_1.md', 'OLD_SAVED', {
      kind: 'text',
      activate: false,
    });
    useAppStore
      .getState()
      .updateFileContent(`${projectPath}/chapters/ch_1.md`, 'UNSAVED_BEFORE_COMMIT');

    render(
      <ClosureFluentProvider>
        <ToolEventsHarness />
        <TimelinePanel />
      </ClosureFluentProvider>,
    );

    const branchSelect = (await screen.findByLabelText(
      translate('zh-CN', 'timeline.switchBranchLabel'),
    )) as HTMLSelectElement;
    expect(branchSelect.value).toBe('main');

    // 1. CRUD #7: Manual commit in TimelinePanel flushes dirty buffer BEFORE gitCreateNode!
    fireEvent.click(
      screen.getByRole('button', { name: translate('zh-CN', 'timeline.createNode') }),
    );
    const msgInput = screen.getByPlaceholderText(translate('zh-CN', 'timeline.nodeMessage'));
    fireEvent.change(msgInput, { target: { value: '手动保存节点' } });
    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'timeline.save') }));

    await waitFor(() => {
      expect(gitCreateNode).toHaveBeenCalledTimes(1);
    });
    expect(writeFile).toHaveBeenCalledWith(
      `${projectPath}/chapters/ch_1.md`,
      'UNSAVED_BEFORE_COMMIT',
      'OLD_SAVED',
    );
    expect(vi.mocked(writeFile).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(gitCreateNode).mock.invocationCallOrder[0],
    );

    // 2. CRUD #2: Type new unsaved memory edits while gitStatusCount === 0, then checkout 'feat-alt'
    writeFile.mockClear();
    act(() => {
      useAppStore
        .getState()
        .updateFileContent(`${projectPath}/chapters/ch_1.md`, 'STALE_MAIN_MEMORY_DRAFT');
    });
    expect(useAppStore.getState().hasDirtyFiles()).toBe(true);

    fireEvent.change(branchSelect, { target: { value: 'feat-alt' } });

    await waitFor(() => {
      expect(requestConfirm).toHaveBeenCalledTimes(1);
      expect(gitCheckoutBranch).toHaveBeenCalledWith(projectPath, 'feat-alt');
    });

    // Stale memory was discarded (NEVER written onto feat-alt!) and openFiles + creativeFields + worktreeRevision reloaded!
    await waitFor(() => {
      expect(useAppStore.getState().openFiles[0]?.content).toBe('ALT_BRANCH_FRESH_TEXT');
      expect(
        (useAppStore.getState().creativeFields as Record<string, { summary?: string }>)
          .world_setting?.summary,
      ).toBe('分支B世界观');
    });
    expect(writeFile).not.toHaveBeenCalled();
    expect(useAppStore.getState().hasDirtyFiles()).toBe(false);
    expect(useAppStore.getState().projectWorktreeRevision).toBeGreaterThanOrEqual(1);

    // 3. External git:changed branch transition ('feat-alt' -> 'main') also reloads worktree cleanly
    await act(async () => {
      for (const cb of [...toolEventListeners]) {
        cb({ type: 'git:changed', projectPath, branch: 'feat-alt', action: 'commit' });
      }
    });
    const revBeforeExternal = useAppStore.getState().projectWorktreeRevision;
    activeBranchOnDisk = 'main';
    fileContentOnDisk = 'EXTERNAL_MAIN_TEXT';
    await act(async () => {
      for (const cb of [...toolEventListeners]) {
        cb({ type: 'git:changed', projectPath, branch: 'main', action: 'checkout' });
      }
    });
    await waitFor(() => {
      expect(useAppStore.getState().openFiles[0]?.content).toBe('EXTERNAL_MAIN_TEXT');
      expect(useAppStore.getState().projectWorktreeRevision).toBeGreaterThan(revBeforeExternal);
    });
  });

  it('CRUD #10, #14 & #16: flushes closeSaveParticipants & focused input on global save, binds Ctrl+Shift+S / Ctrl+Shift+M, enables TopBar Find/Replace on WritingPage, and warns on empty book name revert', async () => {
    const projectPath = 'C:/fixture/crud-global';
    const writeFile = vi.fn(async () => true);
    const saveProjectMeta = vi.fn(async () => ({ ok: true }));

    setDesktopBridge({
      writeFile,
      saveProjectMeta,
      syncChaptersMeta: vi.fn(async () => ({ ok: true })),
      gitIsRepo: vi.fn(async () => false),
      wordCount: vi.fn(async () => 0),
    });

    const testProject: ProjectMeta = {
      projectId: '00991',
      name: '初始有效书名',
      path: projectPath,
      type: 'novel',
    };

    useAppStore.setState({ currentProject: null } as never);
    useAppStore.setState({ currentProject: { ...testProject } } as never);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      mainView: 'page',
      activePage: 'writing',
      writingChapterId: 'ch_1',
      novelChapters: [
        {
          id: 'ch_1',
          title: '第一章',
          sortOrder: 0,
          status: 'draft',
          sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch_1.md' }],
        },
      ],
      openFiles: [],
      notificationPanelOpen: false,
      commandPaletteOpen: false,
      findBarOpen: false,
      projectDocumentHydrated: true,
    } as never);

    let participantFlushed = false;
    const unregisterParticipant = registerCloseSaveParticipant('test-w2-participant', {
      labelKey: 'workspace.save',
      prepare: async () => {
        participantFlushed = true;
      },
      discard: () => undefined,
    });

    try {
      // 1. flushAllBeforeSaveOrCommit blurs focused input AND awaits closeSaveParticipant
      const inputEl = document.createElement('input');
      document.body.appendChild(inputEl);
      inputEl.focus();
      const blurSpy = vi.spyOn(inputEl, 'blur');
      const res = await flushAllBeforeSaveOrCommit();
      expect(res.failed).toEqual([]);
      expect(res.participantFailures).toEqual([]);
      expect(blurSpy).toHaveBeenCalledTimes(1);
      expect(participantFlushed).toBe(true);
      document.body.removeChild(inputEl);

      // 2. TopBar: Ctrl+Shift+M toggles notifications, Ctrl+Shift+S saves all, Edit -> Find enabled on WritingPage
      render(
        <ClosureFluentProvider>
          <TopBar />
          <CommandPalette />
        </ClosureFluentProvider>,
      );

      fireEvent.keyDown(window, { key: 'M', ctrlKey: true, shiftKey: true });
      expect(useAppStore.getState().notificationPanelOpen).toBe(true);
      // Close the notification modal before testing Ctrl+Shift+S (M-P1-16 modal shortcut guard blocks save while a modal is open).
      fireEvent.keyDown(window, { key: 'M', ctrlKey: true, shiftKey: true });
      expect(useAppStore.getState().notificationPanelOpen).toBe(false);

      useAppStore.getState().openFile(`${projectPath}/chapters/ch_1.md`, 'ch_1.md', 'old', {
        kind: 'text',
        activate: false,
      });
      useAppStore.getState().updateFileContent(`${projectPath}/chapters/ch_1.md`, 'new-body');
      participantFlushed = false;

      fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true });
      await waitFor(() => {
        expect(participantFlushed).toBe(true);
        expect(writeFile).toHaveBeenCalledWith(
          `${projectPath}/chapters/ch_1.md`,
          'new-body',
          'old',
        );
      });

      // TopBar Edit -> Find is enabled when activePage === 'writing' and writingChapterId is set
      useAppStore.setState({ findRequest: null } as never);
      fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'topbar.menuEdit') }));
      const findMenuItem = await screen.findByRole('menuitem', {
        name: new RegExp(translate('zh-CN', 'topbar.find')),
      });
      expect(findMenuItem).not.toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(findMenuItem);
      await waitFor(() => {
        expect(useAppStore.getState().findRequest?.mode).toBe('find');
      });
      cleanup();

      // 3. CRUD #16: OverviewPage clearing book name on blur restores previous valid name AND shows explicit warning toast
      useToastStore.setState({ toasts: [] });
      render(
        <ClosureFluentProvider>
          <OverviewPage />
        </ClosureFluentProvider>,
      );

      const nameInput = screen.getByLabelText(
        translate('zh-CN', 'overview.projectName'),
      ) as HTMLInputElement;
      expect(nameInput.value).toBe('初始有效书名');

      fireEvent.change(nameInput, { target: { value: '   ' } });
      fireEvent.blur(nameInput);

      expect(nameInput.value).toBe('初始有效书名');
      expect(useAppStore.getState().currentProject?.name).toBe('初始有效书名');
      const lastToast = useToastStore.getState().toasts.at(-1);
      expect(lastToast?.level).toBe('warning');
      expect(lastToast?.message).toBe(translate('zh-CN', 'workspace.projectNameEmptyReverted'));
    } finally {
      unregisterParticipant();
    }
  });

  it('Block-fix: direct A -> B switch with mounted WorkspaceProjectScope serializes [unwatchProject, openProjectShell(B)], preserves openEpoch & Stage 2A reconcile, and unwatches cleanly on B -> null', async () => {
    const pathA = 'C:/fixture/switch-a';
    const pathB = 'C:/fixture/switch-b';
    const projA: ProjectMeta = { projectId: '00101', name: '作品A', path: pathA, type: 'novel' };
    const projB: ProjectMeta = { projectId: '00102', name: '作品B', path: pathB, type: 'novel' };

    const events: string[] = [];
    const unwatchGateB = deferred<void>();
    let holdUnwatch = false;

    const openProjectShell = vi.fn(async (p: string) => {
      const label = p === pathA ? 'A' : 'B';
      events.push(`openShell:${label}`);
      return {
        projectId: p === pathA ? '00101' : '00102',
        openEpoch: p === pathA ? 10 : 11,
        meta: {
          projectId: p === pathA ? '00101' : '00102',
          name: p === pathA ? '作品A' : '作品B',
          type: 'novel',
        },
        creativeFields: {},
        storedChapters: [
          {
            id: p === pathA ? 'ch_a1' : 'ch_b1',
            title: p === pathA ? 'A第一章' : 'B第一章',
            sortOrder: 0,
            status: 'draft',
            sections: [
              {
                id: 'main',
                sortOrder: 0,
                contentFile: 'chapters/ch_1.md',
                wordCount: p === pathA ? 100 : 200,
              },
            ],
          },
        ],
        initialWordCount: p === pathA ? 100 : 200,
      };
    });

    const reconcileChaptersMeta = vi.fn(async (p: string, epoch?: number) => {
      events.push(`reconcile:${p === pathA ? 'A' : 'B'}:${epoch}`);
      return {
        openEpoch: epoch ?? -1,
        changed: false,
        totalWordCount: p === pathA ? 111 : 222,
        chapters: [
          {
            id: p === pathA ? 'ch_a1' : 'ch_b1',
            title: p === pathA ? 'A第一章' : 'B第一章',
            sortOrder: 0,
            status: 'draft',
            sections: [
              {
                id: 'main',
                sortOrder: 0,
                contentFile: 'chapters/ch_1.md',
                wordCount: p === pathA ? 111 : 222,
              },
            ],
          },
        ],
      };
    });

    const unwatchProject = vi.fn(async () => {
      events.push('unwatch');
      if (holdUnwatch) {
        await unwatchGateB.promise;
      }
    });

    setDesktopBridge({
      openProjectShell,
      reconcileChaptersMeta,
      unwatchProject,
      watchProject: vi.fn(async () => undefined),
      touchProjectRegistration: vi.fn(async () => undefined),
      onProjectHydrationProgress: vi.fn(() => () => undefined),
      gitIsRepo: vi.fn(async () => false),
      saveProjectMeta: vi.fn(async () => ({ ok: true })),
    });

    const resumeSpy = vi
      .spyOn(useAppStore.getState(), 'resumeAgentAfterProjectAssociation')
      .mockResolvedValue(undefined);

    function ReactiveScope() {
      const currentPath = useAppStore((s) => s.currentProject?.path);
      return currentPath ? (
        <WorkspaceProjectScope projectPath={currentPath}>
          <div data-testid="active-scope">{currentPath}</div>
        </WorkspaceProjectScope>
      ) : (
        <div data-testid="bookshelf-scope">BOOKSHELF</div>
      );
    }

    try {
      useAppStore.setState({ currentProject: null } as never);
      render(
        <ClosureFluentProvider>
          <ReactiveScope />
        </ClosureFluentProvider>,
      );

      // Step 1: Open A
      await act(async () => {
        await useAppStore.getState().openProject(projA);
      });
      await waitFor(() => {
        expect(screen.getByTestId('active-scope')).toHaveTextContent(pathA);
      });
      await waitFor(() => {
        expect(reconcileChaptersMeta).toHaveBeenCalledWith(pathA, 10);
      });
      expect(events).toEqual(['openShell:A', 'reconcile:A:10']);

      // Step 2: Direct A -> B switch WITHOUT passing through null (even while unwatch is async)
      events.length = 0;
      openProjectShell.mockClear();
      reconcileChaptersMeta.mockClear();
      unwatchProject.mockClear();
      holdUnwatch = true;

      let switchPromise!: Promise<unknown>;
      act(() => {
        switchPromise = useAppStore.getState().openProject(projB);
      });
      await waitFor(() => {
        expect(unwatchProject).toHaveBeenCalledTimes(1);
      });
      // While unwatchProject(A) is STILL in flight, openProjectShell(B) must NOT have fired yet!
      expect(openProjectShell).not.toHaveBeenCalled();

      holdUnwatch = false;
      unwatchGateB.resolve();
      await act(async () => {
        await switchPromise;
      });

      await waitFor(() => {
        expect(screen.getByTestId('active-scope')).toHaveTextContent(pathB);
      });
      await waitFor(() => {
        expect(reconcileChaptersMeta).toHaveBeenCalledWith(pathB, 11);
      });

      expect(openProjectShell).toHaveBeenCalledTimes(1);
      expect(openProjectShell).toHaveBeenCalledWith(pathB);
      expect(unwatchProject).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['unwatch', 'openShell:B', 'reconcile:B:11']);
      expect(useAppStore.getState().projectOpenEpoch).toBe(11);
      expect(useAppStore.getState().projectWordCount).toBe(222);

      // Step 3: B -> null (return to bookshelf) still cleanly calls unwatchProject once
      events.length = 0;
      unwatchProject.mockClear();
      await act(async () => {
        await useAppStore.getState().closeProject();
      });
      await waitFor(() => {
        expect(screen.getByTestId('bookshelf-scope')).toBeInTheDocument();
        expect(unwatchProject).toHaveBeenCalledTimes(1);
      });
      expect(events).toEqual(['unwatch']);
    } finally {
      useAppStore.setState({ currentProject: null } as never);
      resumeSpy.mockRestore();
    }
  });

  it('Block-fix: rapid A -> B -> C switch skips superseded B shell open & Stage 2A, keeping watcher and reconcile exclusively on C', async () => {
    const pathA = 'C:/fixture/rapid-a';
    const pathB = 'C:/fixture/rapid-b';
    const pathC = 'C:/fixture/rapid-c';
    const projA: ProjectMeta = { projectId: '00201', name: 'A', path: pathA, type: 'novel' };
    const projB: ProjectMeta = { projectId: '00202', name: 'B', path: pathB, type: 'novel' };
    const projC: ProjectMeta = { projectId: '00203', name: 'C', path: pathC, type: 'novel' };

    const unwatchGate = deferred<void>();
    let holdUnwatch = false;
    const events: string[] = [];

    const openProjectShell = vi.fn(async (p: string) => {
      const tag = p === pathA ? 'A' : p === pathB ? 'B' : 'C';
      events.push(`openShell:${tag}`);
      return {
        projectId: p === pathA ? '00201' : p === pathB ? '00202' : '00203',
        openEpoch: p === pathA ? 20 : p === pathB ? 21 : 22,
        meta: { projectId: '00203', name: tag, type: 'novel' },
        creativeFields: {},
        storedChapters: [],
        initialWordCount: 30,
      };
    });

    const reconcileChaptersMeta = vi.fn(async (p: string, epoch?: number) => {
      const tag = p === pathA ? 'A' : p === pathB ? 'B' : 'C';
      events.push(`reconcile:${tag}:${epoch}`);
      return {
        openEpoch: epoch ?? -1,
        changed: false,
        totalWordCount: 33,
        chapters: [],
      };
    });

    const unwatchProject = vi.fn(async () => {
      events.push('unwatch');
      if (holdUnwatch) {
        await unwatchGate.promise;
      }
    });

    setDesktopBridge({
      openProjectShell,
      reconcileChaptersMeta,
      unwatchProject,
      watchProject: vi.fn(async () => undefined),
      touchProjectRegistration: vi.fn(async () => undefined),
      onProjectHydrationProgress: vi.fn(() => () => undefined),
      gitIsRepo: vi.fn(async () => false),
      saveProjectMeta: vi.fn(async () => ({ ok: true })),
    });

    const resumeSpy = vi
      .spyOn(useAppStore.getState(), 'resumeAgentAfterProjectAssociation')
      .mockResolvedValue(undefined);

    function RapidScope() {
      const currentPath = useAppStore((s) => s.currentProject?.path);
      return currentPath ? (
        <WorkspaceProjectScope projectPath={currentPath}>
          <div data-testid="rapid-active-scope">{currentPath}</div>
        </WorkspaceProjectScope>
      ) : null;
    }

    try {
      useAppStore.setState({ currentProject: null } as never);
      render(
        <ClosureFluentProvider>
          <RapidScope />
        </ClosureFluentProvider>,
      );

      await act(async () => {
        await useAppStore.getState().openProject(projA);
      });
      await waitFor(() => {
        expect(screen.getByTestId('rapid-active-scope')).toHaveTextContent(pathA);
      });
      await waitFor(() => {
        expect(reconcileChaptersMeta).toHaveBeenCalledWith(pathA, 20);
      });

      events.length = 0;
      openProjectShell.mockClear();
      reconcileChaptersMeta.mockClear();
      unwatchProject.mockClear();
      holdUnwatch = true;

      // Rapid A -> B -> C before unwatchProject finishes
      let openB!: Promise<unknown>;
      let openC!: Promise<unknown>;
      act(() => {
        openB = useAppStore.getState().openProject(projB);
        openC = useAppStore.getState().openProject(projC);
      });

      await waitFor(() => {
        expect(unwatchProject).toHaveBeenCalledTimes(1);
      });
      holdUnwatch = false;
      unwatchGate.resolve();
      await act(async () => {
        await Promise.all([openB, openC]);
      });

      await waitFor(() => {
        expect(screen.getByTestId('rapid-active-scope')).toHaveTextContent(pathC);
      });
      await waitFor(() => {
        expect(reconcileChaptersMeta).toHaveBeenCalledWith(pathC, 22);
      });

      expect(openProjectShell).toHaveBeenCalledTimes(1);
      expect(openProjectShell).toHaveBeenCalledWith(pathC);
      expect(reconcileChaptersMeta).not.toHaveBeenCalledWith(pathB, expect.anything());
      expect(events).toEqual(['unwatch', 'openShell:C', 'reconcile:C:22']);
      expect(useAppStore.getState().projectOpenEpoch).toBe(22);
    } finally {
      useAppStore.setState({ currentProject: null } as never);
      resumeSpy.mockRestore();
    }
  });

  it('StrictMode-fix: React <StrictMode> double-invocation on WorkspaceProjectScope issues openProjectShell(A) once, completes Stage 2A reconcile(A), and handles direct A -> B switch cleanly', async () => {
    const pathA = 'C:/fixture/strict-a';
    const pathB = 'C:/fixture/strict-b';
    const projA: ProjectMeta = { projectId: '00301', name: 'StrictA', path: pathA, type: 'novel' };
    const projB: ProjectMeta = { projectId: '00302', name: 'StrictB', path: pathB, type: 'novel' };

    const events: string[] = [];
    const openProjectShell = vi.fn(async (p: string) => {
      const tag = p === pathA ? 'A' : 'B';
      events.push(`openShell:${tag}`);
      return {
        projectId: p === pathA ? '00301' : '00302',
        openEpoch: p === pathA ? 31 : 32,
        meta: {
          projectId: p === pathA ? '00301' : '00302',
          name: tag,
          type: 'novel',
        },
        creativeFields: {},
        storedChapters: [
          {
            id: `ch_${tag}`,
            title: `${tag}第一章`,
            sortOrder: 0,
            status: 'draft',
            sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch_1.md', wordCount: 50 }],
          },
        ],
        initialWordCount: p === pathA ? 50 : 90,
      };
    });

    const reconcileChaptersMeta = vi.fn(async (p: string, epoch?: number) => {
      const tag = p === pathA ? 'A' : 'B';
      events.push(`reconcile:${tag}:${epoch}`);
      return {
        openEpoch: epoch ?? -1,
        changed: false,
        totalWordCount: p === pathA ? 55 : 99,
        chapters: [
          {
            id: `ch_${tag}`,
            title: `${tag}第一章`,
            sortOrder: 0,
            status: 'draft',
            sections: [
              {
                id: 's1',
                sortOrder: 0,
                contentFile: 'chapters/ch_1.md',
                wordCount: p === pathA ? 55 : 99,
              },
            ],
          },
        ],
      };
    });

    const unwatchProject = vi.fn(async () => {
      events.push('unwatch');
    });

    const loadProjectDocument = vi.fn();

    setDesktopBridge({
      openProjectShell,
      reconcileChaptersMeta,
      unwatchProject,
      loadProjectDocument,
      watchProject: vi.fn(async () => undefined),
      touchProjectRegistration: vi.fn(async () => undefined),
      onProjectHydrationProgress: vi.fn(() => () => undefined),
      gitIsRepo: vi.fn(async () => false),
      saveProjectMeta: vi.fn(async () => ({ ok: true })),
    });

    const resumeSpy = vi
      .spyOn(useAppStore.getState(), 'resumeAgentAfterProjectAssociation')
      .mockResolvedValue(undefined);

    function ReactiveStrictScope() {
      const currentPath = useAppStore((s) => s.currentProject?.path);
      return currentPath ? (
        <WorkspaceProjectScope projectPath={currentPath}>
          <div data-testid="strict-active-scope">{currentPath}</div>
        </WorkspaceProjectScope>
      ) : (
        <div data-testid="strict-bookshelf">BOOKSHELF</div>
      );
    }

    try {
      useAppStore.setState({ currentProject: null } as never);
      render(
        <StrictMode>
          <ClosureFluentProvider>
            <ReactiveStrictScope />
          </ClosureFluentProvider>
        </StrictMode>,
      );

      // 1. Open A inside <StrictMode>: double Setup/Cleanup/Setup must NOT cancel P1 or call openProjectShell(A) twice!
      await act(async () => {
        await useAppStore.getState().openProject(projA);
      });
      await waitFor(() => {
        expect(screen.getByTestId('strict-active-scope')).toHaveTextContent(pathA);
      });
      await waitFor(() => {
        expect(reconcileChaptersMeta).toHaveBeenCalledWith(pathA, 31);
      });
      expect(openProjectShell).toHaveBeenCalledTimes(1);
      expect(unwatchProject).not.toHaveBeenCalled();
      expect(loadProjectDocument).not.toHaveBeenCalled();
      expect(events).toEqual(['openShell:A', 'reconcile:A:31']);
      expect(useAppStore.getState().projectOpenEpoch).toBe(31);
      expect(useAppStore.getState().projectWordCount).toBe(55);

      // 2. Direct A -> B switch inside <StrictMode>: strictly ['unwatch', 'openShell:B', 'reconcile:B:32']
      events.length = 0;
      openProjectShell.mockClear();
      reconcileChaptersMeta.mockClear();
      unwatchProject.mockClear();

      await act(async () => {
        await useAppStore.getState().openProject(projB);
      });
      await waitFor(() => {
        expect(screen.getByTestId('strict-active-scope')).toHaveTextContent(pathB);
      });
      await waitFor(() => {
        expect(reconcileChaptersMeta).toHaveBeenCalledWith(pathB, 32);
      });
      expect(openProjectShell).toHaveBeenCalledTimes(1);
      expect(openProjectShell).toHaveBeenCalledWith(pathB);
      expect(unwatchProject).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['unwatch', 'openShell:B', 'reconcile:B:32']);
      expect(useAppStore.getState().projectOpenEpoch).toBe(32);
      expect(useAppStore.getState().projectWordCount).toBe(99);
    } finally {
      useAppStore.setState({ currentProject: null } as never);
      resumeSpy.mockRestore();
    }
  });

  it('Hydration-epoch decoupling: openProject(A) -> closeProject() -> openProject(B) advances shell -> sources -> ready when renderer projectOpenEpoch > shell.openEpoch and hides StatusBar indicator cleanly', async () => {
    const pathA = 'C:/fixture/hydrate-decouple-a';
    const pathB = 'C:/fixture/hydrate-decouple-b';
    const projA: ProjectMeta = { projectId: '00401', name: 'A', path: pathA, type: 'novel' };
    const projB: ProjectMeta = { projectId: '00402', name: 'B', path: pathB, type: 'novel' };

    let mainEpoch = 0;
    let hydrationListener: ((evt: ProjectHydrationProgressEvent) => void) | null = null;
    const onProjectHydrationProgress = vi.fn((cb: (evt: ProjectHydrationProgressEvent) => void) => {
      hydrationListener = cb;
      return () => {
        if (hydrationListener === cb) hydrationListener = null;
      };
    });
    const openProjectShell = vi.fn(async (p: string) => {
      const epoch = ++mainEpoch;
      // Mirror main-process beginProjectOpenSession synchronous 'shell' broadcast before IPC returns.
      hydrationListener?.({ projectPath: p, epoch, phase: 'shell' });
      return {
        projectId: p === pathA ? '00401' : '00402',
        openEpoch: epoch,
        meta: {
          projectId: p === pathA ? '00401' : '00402',
          name: p === pathA ? 'A' : 'B',
          type: 'novel',
        },
        creativeFields: {},
        storedChapters: [],
        initialWordCount: 10,
      };
    });

    setDesktopBridge({
      openProjectShell,
      reconcileChaptersMeta: vi.fn(async (_p: string, epoch?: number) => ({
        openEpoch: epoch ?? 0,
        changed: false,
        totalWordCount: 10,
        chapters: [],
      })),
      onProjectHydrationProgress,
      watchProject: vi.fn(async () => undefined),
      unwatchProject: vi.fn(async () => undefined),
      touchProjectRegistration: vi.fn(async () => undefined),
      gitIsRepo: vi.fn(async () => false),
      saveProjectMeta: vi.fn(async () => ({ ok: true })),
    });

    const resumeSpy = vi
      .spyOn(useAppStore.getState(), 'resumeAgentAfterProjectAssociation')
      .mockResolvedValue(undefined);

    function Harness() {
      const currentPath = useAppStore((s) => s.currentProject?.path);
      return currentPath ? (
        <WorkspaceProjectScope projectPath={currentPath}>
          <StatusBar />
        </WorkspaceProjectScope>
      ) : null;
    }

    try {
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: null,
        projectOpenEpoch: 0,
        activeHydrationEpoch: null,
        hydrationProgress: null,
      } as never);

      render(
        <ClosureFluentProvider>
          <Harness />
        </ClosureFluentProvider>,
      );

      // 1. Open A (store=1, main=1) -> ready
      await act(async () => {
        await useAppStore.getState().openProject(projA);
      });
      await waitFor(() => {
        expect(useAppStore.getState().projectDocumentHydrated).toBe(true);
        expect(useAppStore.getState().activeHydrationEpoch).toBe(1);
      });
      act(() => {
        hydrationListener?.({ projectPath: pathA, epoch: 1, phase: 'ready' });
      });
      expect(screen.queryByTestId('status-bar-hydration-pill')).toBeNull();

      // 2. Close A (store increments to 2; main stays at 1)
      await act(async () => {
        await useAppStore.getState().closeProject();
      });
      expect(useAppStore.getState().hydrationProgress).toBeNull();
      expect(useAppStore.getState().activeHydrationEpoch).toBeNull();

      // 3. Open B (store increments to 3 > main epoch 2!)
      await act(async () => {
        await useAppStore.getState().openProject(projB);
      });
      await waitFor(() => {
        expect(useAppStore.getState().projectDocumentHydrated).toBe(true);
        expect(useAppStore.getState().activeHydrationEpoch).toBe(2);
      });
      expect(useAppStore.getState().projectOpenEpoch).toBeGreaterThan(2);

      // StatusBar shows 'shell' via frameless StatusIndicator (no Badge)
      const shellPill = await screen.findByTestId('status-bar-hydration-pill');
      expect(shellPill).toHaveTextContent(translate('zh-CN', 'statusBar.hydrationShell'));
      expect(shellPill.classList.contains('closure-status-indicator')).toBe(true);
      expect(shellPill.classList.contains('fui-Badge')).toBe(false);

      // Subsequent same-session events with epoch=2 (< projectOpenEpoch=3) MUST NOT be dropped!
      act(() => {
        hydrationListener?.({ projectPath: pathB, epoch: 2, phase: 'sources' });
      });
      expect(screen.getByTestId('status-bar-hydration-pill')).toHaveTextContent(
        translate('zh-CN', 'statusBar.hydrationSources'),
      );

      act(() => {
        hydrationListener?.({ projectPath: pathB, epoch: 2, phase: 'ready' });
      });
      expect(screen.queryByTestId('status-bar-hydration-pill')).toBeNull();
      expect(useAppStore.getState().hydrationProgress).toBeNull();

      // Single-point subscription (StatusBar must not register a duplicate listener)
      expect(onProjectHydrationProgress).toHaveBeenCalledTimes(1);
    } finally {
      useAppStore.setState({ currentProject: null } as never);
      resumeSpy.mockRestore();
    }
  });
});
