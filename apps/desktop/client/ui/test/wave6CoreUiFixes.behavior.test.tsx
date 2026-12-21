// @vitest-environment jsdom
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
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
import {
  BUILTIN_WORLD_SIM_PRESET_PACKS,
  MANAGED_LOCAL_DECISION_KEY_ID,
  MANUSCRIPT_EXPORT_LIMITS,
  buildCascadeCleanupForCard,
  buildCascadeCleanupForEpisode,
  manuscriptExportSnapshotSchema,
  scanDeleteImpactForCard,
  scanDeleteImpactForEpisode,
} from '@closure/shared-contracts';
import * as agentApi from '../src/shared/api/agent';
import { atlasWorkspaceApi } from '../src/shared/api/atlasWorkspace';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { loadLocale, translate } from '../src/shared/i18n/useI18n';
import {
  hasUserConfiguredModelKeys,
  isManagedLocalDecisionKey,
} from '../src/shared/model/antigravityAutoProvisionState';
import {
  deriveGuideAudience,
  deriveGuideReadiness,
  type GuideOwners,
} from '../src/features/onboarding/readiness';
import {
  Step2ModelConnect,
  deriveModelReadinessSummary,
} from '../src/features/onboarding/steps/Step2ModelConnect';
import {
  buildDocxPackage,
  buildMarkdownManuscript,
  buildPdfHtmlManuscript,
  buildPlainTextManuscript,
  hasKnownChapterPrefix,
  hasKnownSideStoryPrefix,
  markdownToSafeXhtml,
} from '../src/shared/export/exportBuilder';
import { ConfirmDialog } from '../src/shared/components/ConfirmDialog';
import { SettingPage } from '../src/features/setting/SettingPage';
import { ExportDialog } from '../src/shared/components/ExportDialog';
import { useOpenProject } from '../src/shared/hooks/useOpenProject';
import { NewProjectDialog } from '../src/shared/components/NewProjectDialog';
import { ProjectsPage } from '../src/pages/projects/ProjectsPage';
import { WorldUndercurrentView } from '../src/features/world-state/WorldUndercurrentView';
import {
  applyCascadeCleanupFields,
  buildDeleteImpactSnapshotFromStore,
  formatDeleteImpactSummary,
} from '../src/shared/utils/deleteImpactCleanup';
import { OverviewPage } from '../src/features/overview/OverviewPage';
import { formatWorkbenchTargetIdForAuthor } from '../src/features/agent-panel/questionDisplayFormat';
import { toolPresentation } from '../src/features/agent-panel/toolMeta';
import { hasExplicitIconMapping } from '../src/features/agent-panel/fluentAgentIcons';
import { buildInlineAiMessages } from '../src/features/editor/inlineAiEdit';
import { StaleChapterLeaveDialog } from '../src/features/writing/StaleChapterLeaveDialog';
import { AgentHistory } from '../src/features/agent-panel/AgentHistory';
import { buildCommandRegistry } from '../src/features/command-palette/commandRegistry';
import { useGlobalShortcuts } from '../src/shared/hooks/useGlobalShortcuts';
import { storage } from '../src/shared/store/storage';

const BASE_DESKTOP = (window as unknown as { closureDesktop?: unknown }).closureDesktop;
const ORIG_STORE_ACTIONS = {
  updateField: useAppStore.getState().updateField,
  authorLocationCard: useAppStore.getState().authorLocationCard,
  openProject: useAppStore.getState().openProject,
  closeProject: useAppStore.getState().closeProject,
};

function setDesktop(overrides: Record<string, unknown>) {
  (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
    ...(typeof BASE_DESKTOP === 'object' && BASE_DESKTOP !== null
      ? (BASE_DESKTOP as Record<string, unknown>)
      : {}),
    ...overrides,
  };
}

function makeZipFileNames(bytes: Uint8Array): string[] {
  const names: string[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  while (offset + 30 <= bytes.length) {
    if (view.getUint32(offset, true) !== 0x04034b50) break;
    const compSize = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(offset + 30, offset + 30 + nameLen));
    names.push(name);
    offset += 30 + nameLen + extraLen + compSize;
  }
  return names;
}

function readZipEntryText(bytes: Uint8Array, targetName: string): string | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  while (offset + 30 <= bytes.length) {
    if (view.getUint32(offset, true) !== 0x04034b50) break;
    const compSize = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(offset + 30, offset + 30 + nameLen));
    const dataStart = offset + 30 + nameLen + extraLen;
    if (name === targetName) {
      return new TextDecoder().decode(bytes.subarray(dataStart, dataStart + compSize));
    }
    offset = dataStart + compSize;
  }
  return null;
}

function makeGuideOwners(modelConfig: unknown): GuideOwners {
  return {
    models: { state: 'available', value: modelConfig as never },
    projects: { state: 'available', value: 0 },
    chatGPT: {
      state: 'available',
      value: {
        connections: [],
        planNoticeRequired: false,
        catalog: { status: 'idle', models: [] },
      },
    },
    antigravityCli: {
      state: 'available',
      value: { protocol: 'antigravity-cli', status: 'missing' } as never,
    },
    claudeCli: {
      state: 'available',
      value: { protocol: 'claude-code-cli', status: 'missing' } as never,
    },
    embedding: { state: 'unavailable' },
    reranker: { state: 'unavailable' },
    localLlama: { state: 'unavailable' },
    parser: { state: 'unavailable' },
    images: { state: 'unavailable' },
  };
}

describe('Wave 6 Core UI P0/P1/P2 Regression Suite', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useToastStore.setState({ toasts: [] });
    useModalStackStore.setState({ entries: [] });
    useConfirmStore.setState({
      confirmOpen: false,
      confirmOptions: null,
      confirmResolve: null,
      confirmChoiceResolve: null,
    });
    useAppStore.setState({
      ...ORIG_STORE_ACTIONS,
      resolvedLocale: 'zh-CN',
      locale: 'zh-CN',
      currentProject: null,
      notifications: [],
      unreadCount: 0,
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = BASE_DESKTOP;
  });

  // ── P1-01: Cold-start onboarding excludes managed local H2O decision key ──
  describe('P1-01: Managed local H2O decision key exclusion', () => {
    const h2oOnlyConfig = {
      keys: [
        {
          id: MANAGED_LOCAL_DECISION_KEY_ID,
          name: 'Local H2O Decision',
          protocol: 'openai-compatible' as const,
          apiKey: '',
          baseUrl: 'http://127.0.0.1:18442/v1',
          models: [{ id: 'h2o-danube', name: 'h2o-danube', enabled: true }],
          decision: true,
        },
      ],
      assignments: {},
    };

    it('excludes managed local decision keys from hasUserConfiguredModelKeys and readiness', () => {
      expect(isManagedLocalDecisionKey(h2oOnlyConfig.keys[0]! as never)).toBe(true);
      expect(hasUserConfiguredModelKeys(h2oOnlyConfig as never)).toBe(false);

      const items = deriveGuideReadiness(makeGuideOwners(h2oOnlyConfig));
      const byId = new Map(items.map((item) => [item.id, item]));
      expect(byId.get('api')?.state).not.toBe('configured');

      const owners = makeGuideOwners(h2oOnlyConfig);
      const audience = deriveGuideAudience({
        preferences: 'absent',
        projects: owners.projects,
        models: owners.models,
        chatGPT: owners.chatGPT,
      });
      expect(audience).toBe('new');

      const summary = deriveModelReadinessSummary(byId, h2oOnlyConfig as never);
      expect(summary.ready).toBe(false);
      expect(summary.isApiReady).toBe(false);
      expect(summary.isLocalDecisionReady).toBe(true);
    });

    it('renders local decision distinction notice in Step2ModelConnect without claiming writing readiness', () => {
      const items = deriveGuideReadiness(makeGuideOwners(h2oOnlyConfig));
      const byId = new Map(items.map((item) => [item.id, item]));
      useAppStore.setState({ modelConfig: h2oOnlyConfig as never } as never);

      render(
        <ClosureFluentProvider>
          <Step2ModelConnect
            t={(k, v) => translate('en-US', k, v)}
            byId={byId}
            onOpenSettings={vi.fn()}
            onRefresh={vi.fn()}
          />
        </ClosureFluentProvider>,
      );
      expect(screen.getByTestId('onboarding-local-decision-notice')).toBeTruthy();
      expect(screen.queryByTestId('onboarding-model-readiness')).toBeNull();
    });
  });

  // ── P0-02 + P1-02: 5-format 10-locale export, DOCX styles/runs, EPUB3 XHTML, PDF save dialog ──
  describe('P0-02 + P1-02: 10-locale export formatting and native PDF save dialog', () => {
    const sampleChapters = [
      {
        title: 'Opening Rain',
        body: '## Scene One\n\nShe whispered **softly** under *moonlight*.\n\n<script>alert(1)</script>',
        displayNumber: '1',
        chapterKind: 'mainline' as const,
        volumeTitle: 'Arc One',
      },
      {
        title: 'Hidden Letter',
        body: 'Bonus story body.',
        displayNumber: '1',
        chapterKind: 'side_story' as const,
        volumeTitle: 'Arc One',
      },
    ];

    it('emits localized headings/lang without Chinese leaks and removes PDF page-break-inside: avoid', () => {
      const enHtml = buildPdfHtmlManuscript({
        title: 'Moonlit Glass',
        chapters: sampleChapters,
        locale: 'en-US',
      });
      expect(enHtml).toContain('<html lang="en-US">');
      expect(enHtml).toContain('Chapter 1 Opening Rain');
      expect(enHtml).toContain('Extra 1 Hidden Letter');
      expect(enHtml).not.toContain('lang="zh-CN"');
      expect(enHtml).not.toContain('第1章');
      expect(enHtml).not.toContain('番外1');
      expect(enHtml).not.toContain('page-break-inside: avoid');

      const jaHtml = buildPdfHtmlManuscript({
        title: '',
        chapters: sampleChapters,
        locale: 'ja-JP',
      });
      expect(jaHtml).toContain('<html lang="ja-JP">');
      expect(jaHtml).toContain('無題の作品');
      expect(jaHtml).toContain('第1章 Opening Rain');
      expect(jaHtml).toContain('番外編1 Hidden Letter');

      const jaMd = buildMarkdownManuscript(sampleChapters, { locale: 'ja-JP' });
      expect(jaMd).toContain('# 第1章 Opening Rain');
      expect(jaMd).toContain('# 番外編1 Hidden Letter');
    });

    it('builds DOCX with styles.xml headings and bold/italic runs, and converts Markdown to safe XHTML', () => {
      const docx = buildDocxPackage(sampleChapters, { locale: 'en-US' });
      const names = makeZipFileNames(docx);
      expect(names).toContain('word/styles.xml');
      expect(names).toContain('word/_rels/document.xml.rels');

      const docXml = readZipEntryText(docx, 'word/document.xml') ?? '';
      expect(docXml).toContain('w:val="Heading1"');
      expect(docXml).toContain('w:val="Heading2"');
      expect(docXml).toContain('<w:b/>');
      expect(docXml).toContain('<w:i/>');

      const xhtml = markdownToSafeXhtml(sampleChapters[0]!.body);
      expect(xhtml).toContain('<h3>Scene One</h3>');
      expect(xhtml).toContain('<strong>softly</strong>');
      expect(xhtml).toContain('<em>moonlight</em>');
      expect(xhtml).not.toContain('<script>');
    });

    it('treats native PDF save dialog cancel as silent non-error with undefined outputPath and suggestedFileName', async () => {
      const projectPath = 'C:/tmp/glass-harbor';
      const work = { namespace: 'project' as const, registryId: '00888', workId: 'work-gh' };
      const body = 'Sample chapter prose.';
      const byteLength = new TextEncoder().encode(body).length;
      const fileHash = '1'.repeat(64);
      const docHash = 'b'.repeat(64);
      const snapshot = manuscriptExportSnapshotSchema.parse({
        kind: 'manuscript-export-snapshot',
        version: 1,
        captureId: '00000000-0000-4000-8000-000000000601',
        capturedAtMs: 100,
        verifiedAtMs: 101,
        projectPath,
        realProjectPath: projectPath,
        work,
        project: { name: 'Glass Harbor', type: 'novel', version: 1 },
        document: {
          relativePath: 'project.yaml',
          absolutePath: `${projectPath}/project.yaml`,
          realPath: `${projectPath}/project.yaml`,
          byteLength: 100,
          sha256: docHash,
          sourceRef: {
            work,
            domain: 'project-document',
            sourceId: 'project.yaml',
            clock: 'project-document-version',
            revision: '1',
            contentHash: docHash,
            locator: { kind: 'project-document', key: 'project.yaml' },
          },
        },
        chapters: [
          {
            id: 'ch-1',
            title: 'Harbor Fog',
            sortOrder: 0,
            body,
            sections: [
              {
                id: 's1',
                sortOrder: 0,
                contentFile: 'chapters/ch1.md',
                content: body,
                proof: {
                  relativePath: 'chapters/ch1.md',
                  absolutePath: `${projectPath}/chapters/ch1.md`,
                  realPath: `${projectPath}/chapters/ch1.md`,
                  byteLength,
                  sha256: fileHash,
                  sourceRef: {
                    work,
                    domain: 'chapter-file',
                    sourceId: 'ch-1',
                    clock: 'chapter-file-sha',
                    revision: fileHash,
                    contentHash: fileHash,
                    locator: { kind: 'chapter-file', key: 'chapters/ch1.md' },
                  },
                },
              },
            ],
          },
        ],
        totalManuscriptBytes: byteLength,
        limits: MANUSCRIPT_EXPORT_LIMITS,
        snapshotSha256: 'e'.repeat(64),
      });

      const exportManuscriptPdf = vi.fn(async () => ({ ok: false, cancelled: true }));
      setDesktop({
        fs: {
          readFile: vi.fn(async () => body),
          captureManuscriptExportSnapshot: vi.fn(async () => snapshot),
          assertManuscriptExportSnapshotCurrent: vi.fn(async () => undefined),
          exportManuscriptPdf,
        },
      });

      // Set currentProject first so projectSubscription reset runs before setting project-scoped slices.
      useAppStore.setState({
        resolvedLocale: 'en-US',
        currentProject: {
          name: 'Glass Harbor',
          path: projectPath,
          type: 'novel',
          projectId: '00888',
        },
      } as never);
      useAppStore.setState({
        openFiles: [],
        chaptersMetaPending: false,
        projectDocumentHydrated: true,
        novelChapters: [
          {
            id: 'ch-1',
            title: 'Harbor Fog',
            sortOrder: 0,
            status: 'final',
            chapterKind: 'mainline',
            displayNumber: '1',
            sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch1.md' }],
          },
        ],
      } as never);

      const onClose = vi.fn();
      render(
        <ClosureFluentProvider>
          <ExportDialog onClose={onClose} />
        </ClosureFluentProvider>,
      );

      fireEvent.click(screen.getByRole('radio', { name: 'PDF' }));
      fireEvent.click(screen.getByRole('button', { name: translate('en-US', 'export.download') }));

      await waitFor(() => {
        expect(exportManuscriptPdf).toHaveBeenCalledTimes(1);
      });
      const payload = exportManuscriptPdf.mock.calls[0]![0] as Record<string, unknown>;
      expect(payload.outputPath).toBeUndefined();
      expect(payload.locale).toBe('en-US');
      expect(String(payload.suggestedFileName)).toMatch(/^Glass Harbor-\d{4}-\d{2}-\d{2}\.pdf$/);
      expect(onClose).not.toHaveBeenCalled();
      expect(useToastStore.getState().toasts.filter((t) => t.level === 'error')).toHaveLength(0);
    });
  });

  // ── P1-03 + P1-04 + P1-06 + P2-02 + P2-03 ──
  describe('P1-03 / P1-04 / P1-06 / P2-02 / P2-03: External dir confirm, R18 gate, close guard, notifications & locale preload', () => {
    it('P1-03: asks confirmation before initializing external dir without project.yaml and leaves disk untouched on cancel', async () => {
      const saveProjectMeta = vi.fn(async () => ({ ok: true }));
      const openProject = vi.fn(async () => ({ opened: true }));
      setDesktop({
        project: {
          pickProjectDirectory: vi.fn(async () => 'C:/external/raw-folder'),
          loadProjectMeta: vi.fn(async () => null),
          saveProjectMeta,
        },
      });
      useAppStore.setState({ openProject } as never);

      const { result } = renderHook(() => useOpenProject());
      let openPromise!: Promise<void>;
      act(() => {
        openPromise = result.current();
      });

      await waitFor(() => {
        expect(useConfirmStore.getState().confirmOpen).toBe(true);
      });
      expect(useConfirmStore.getState().confirmOptions?.choice?.defaultValue).toBe('novel');

      act(() => {
        useConfirmStore.getState().resolveConfirm(false);
      });
      await openPromise;
      expect(saveProjectMeta).not.toHaveBeenCalled();
      expect(openProject).not.toHaveBeenCalled();
    });

    it('P1-04: disables R18 project creation until explicit confirmation checkbox is checked', () => {
      useAppStore.setState({ resolvedLocale: 'en-US' } as never);
      render(
        <ClosureFluentProvider>
          <NewProjectDialog onClose={vi.fn()} />
        </ClosureFluentProvider>,
      );

      fireEvent.change(screen.getByPlaceholderText(translate('en-US', 'projects.projectName')), {
        target: { value: 'Night Aria' },
      });
      fireEvent.click(screen.getByRole('radio', { name: /R18/i }));

      const createBtn = screen.getByRole('button', { name: translate('en-US', 'projects.create') });
      expect((createBtn as HTMLButtonElement).disabled).toBe(true);

      fireEvent.click(screen.getByTestId('new-project-r18-age-confirm'));
      expect((createBtn as HTMLButtonElement).disabled).toBe(false);
    });

    it('P1-06: aborts deleting active project and keeps currentProject when closeProject returns closed: false', async () => {
      const deleteProject = vi.fn(async () => ({ ok: true }));
      const closeProject = vi.fn(async () => ({ closed: false }));
      const activeProj = {
        id: 'proj-unsaved',
        projectId: 'proj-unsaved',
        name: 'Unsaved Draft Book',
        path: 'C:/projects/unsaved-book',
        type: 'novel' as const,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      setDesktop({
        listRegisteredProjects: vi.fn(async () => ({ available: true, projects: [activeProj] })),
        pathExists: vi.fn(async () => true),
        deleteProject,
      });
      useAppStore.setState({
        resolvedLocale: 'en-US',
        recentProjects: [activeProj],
        currentProject: activeProj,
        closeProject,
      } as never);

      render(
        <ClosureFluentProvider>
          <ProjectsPage />
        </ClosureFluentProvider>,
      );

      const actionsBtn = await screen.findByRole('button', {
        name: translate('en-US', 'projects.projectActions'),
      });
      fireEvent.click(actionsBtn);
      const deleteMenuItem = await screen.findByText(translate('en-US', 'projects.deleteProject'));
      fireEvent.click(deleteMenuItem);

      await waitFor(() => {
        expect(useConfirmStore.getState().confirmOpen).toBe(true);
      });
      act(() => {
        useConfirmStore.getState().resolveConfirm(true);
      });

      await waitFor(() => {
        expect(closeProject).toHaveBeenCalledTimes(1);
      });
      expect(deleteProject).not.toHaveBeenCalled();
      expect(useAppStore.getState().currentProject?.path).toBe('C:/projects/unsaved-book');
      expect(useToastStore.getState().toasts.some((t) => t.level === 'warning')).toBe(true);
    });

    it('P2-02: clears project-scoped notifications on project reset while preserving global alerts', () => {
      const store = useAppStore.getState();
      store.pushNotification('Global update', undefined, 'info', 'k-global', 'global');
      store.pushNotification('Project quarantine', undefined, 'warning', 'k-proj', 'project');
      expect(useAppStore.getState().notifications).toHaveLength(2);

      runProjectResets();
      const remaining = useAppStore.getState().notifications;
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.title).toBe('Global update');
      expect(remaining[0]!.scope).toBe('global');
    });

    it('P2-03: setLocale preloads target locale before committing resolvedLocale', async () => {
      await loadLocale('ja-JP');
      await useAppStore.getState().setLocale('ja-JP');
      expect(useAppStore.getState().resolvedLocale).toBe('ja-JP');
      expect(translate('ja-JP', 'topbar.save')).not.toBe(translate('en-US', 'topbar.save'));
    });
  });

  // ── P0-07 + P0-08 + P1-07 + P1-09 ──
  describe('P0-07 / P0-08 / P1-07 / P1-09: WorldSim starter pack, delete impact cascade, commitments & craft delete', () => {
    it('P0-07: reports real IPC error and does not fake localStorage persistence on starter pack failure', async () => {
      const onApplyStarterPack = vi.fn(async () => ({ ok: false, error: 'sqlite readonly' }));
      const pack = BUILTIN_WORLD_SIM_PRESET_PACKS[0]!;
      const storageKey = 'wave10.worldSimGenrePack:/projects/fail-sim';
      storage.remove(storageKey);

      render(
        <ClosureFluentProvider>
          <WorldUndercurrentView
            dashboard={
              {
                schemaVersion: 2,
                effectiveAutonomyMode: 'passive_ledger',
                configuredAutonomyMode: 'passive_ledger',
                latestTick: null,
                recentTicks: [],
                activeFactions: [],
                activeActorClocks: [],
                pendingLeads: [],
                activeUndercurrents: [],
                suppressedItemCount: 0,
              } as never
            }
            loading={false}
            error={null}
            tickRunning={false}
            mutating={false}
            blockedAuditLogs={[]}
            customTablesRadar={null}
            lockedActorIds={new Set()}
            deprecatedActorIds={new Set()}
            resolveEpisodeLabel={() => null}
            resolveSubjectName={() => undefined}
            onRetry={() => undefined}
            onSetAutonomyMode={async () => ({ ok: true })}
            onApplyStarterPack={onApplyStarterPack}
            onRunManualTick={async () => ({ ok: true })}
            onRollbackLastTick={async () => ({ ok: true })}
            onOverrideItem={async () => ({ ok: true })}
            onFocusActorOnGraph={() => undefined}
            onOpenActorCard={() => undefined}
            onJumpToOutline={() => undefined}
            onOpenSystemTable={() => undefined}
            onOpenAtlasNode={() => undefined}
            genreTags={['仙侠']}
            projectPath="/projects/fail-sim"
            locale="zh-CN"
            t={(k, v) => translate('zh-CN', k, v)}
            panelId="w-panel"
            labelledBy="w-tab"
          />
        </ClosureFluentProvider>,
      );

      fireEvent.click(screen.getByTestId('world-sim-starter-pack-trigger'));
      const popover = await screen.findByTestId('world-sim-starter-pack-popover');
      const firstPack = popover.querySelector(`[data-world-sim-pack-id="${pack.presetId}"]`)!;
      fireEvent.click(firstPack);

      await waitFor(() => {
        expect(onApplyStarterPack).toHaveBeenCalledWith(
          pack.presetId,
          pack.recommendedAutonomyMode,
        );
      });
      expect(screen.queryByTestId('world-sim-active-starter-pack')).toBeNull();
      expect(storage.get(storageKey, null)).toBeNull();
      expect(
        useToastStore
          .getState()
          .toasts.some((t) => t.level === 'error' && t.message.includes('sqlite readonly')),
      ).toBe(true);
    });

    it('P0-08: scans downstream references for episode & card and applies cascade cleanup cleanly', () => {
      const creativeFields = {
        scene_graph: {
          version: 1,
          lines: [],
          nodes: [
            { id: 'sc-1', title: 'Rooftop', episodeId: 'ep-1', characters: ['char-1'], items: [] },
          ],
          edges: [],
        },
        promise_registry: {
          version: 2,
          promises: [
            {
              id: 'pr-1',
              title: 'Secret Vow',
              status: 'open',
              relatedCharacters: ['char-1'],
              arrangements: [
                { id: 'arr-1', kind: 'plant', targetEpisodeId: 'ep-1', targetSceneId: 'sc-1' },
              ],
            },
          ],
          beats: [],
        },
        relationship_graph: {
          nodes: [{ id: 'char-1', label: 'Aoi' }],
          edges: [{ id: 'e1', source: 'char-1', target: 'char-2', label: 'rival' }],
        },
      };

      const snapshot = buildDeleteImpactSnapshotFromStore({ creativeFields, novelChapters: [] });
      const epImpact = scanDeleteImpactForEpisode(snapshot, 'ep-1');
      expect(epImpact.totalCount).toBeGreaterThan(0);
      const summaryText = formatDeleteImpactSummary(epImpact, (k, v) => translate('en-US', k, v));
      expect(summaryText).toContain('downstream reference');

      const epCleanup = buildCascadeCleanupForEpisode(snapshot, 'ep-1');
      const updated: Record<string, unknown> = {};
      applyCascadeCleanupFields(epCleanup.changedFields, (field, value) => {
        updated[field] = value;
      });
      expect(Object.keys(updated).length).toBeGreaterThan(0);

      const cardImpact = scanDeleteImpactForCard(snapshot, 'char-1');
      expect(cardImpact.totalCount).toBeGreaterThan(0);
      const cardCleanup = buildCascadeCleanupForCard(snapshot, 'char-1');
      expect(Object.keys(cardCleanup.changedFields).length).toBeGreaterThan(0);
    });

    it('P1-07: syncs worldConstitutionPatch metadata into creativeFields and lets authors edit commitments in OverviewPage', () => {
      const updateField = vi.fn();
      useAppStore.setState({
        currentProject: {
          name: 'Starlight',
          path: 'C:/proj/star',
          type: 'novel',
          projectId: 'p-star',
        },
      } as never);
      useAppStore.setState({
        creativeFields: {
          creative_brief: {
            title: 'Starlight',
            genre_tags: ['科幻'],
            commitments: [{ type: '节奏', content: '前三章必见核心反转' }],
          },
        },
        updateField,
      } as never);

      const synced = useAppStore.getState().applyGenreContractToolMetadata(
        {
          applied: true,
          worldConstitutionPatch: {
            world_constitution: ['严禁无代价时间倒流'],
          },
        },
        'C:/proj/star',
      );
      expect(synced).toBe(true);
      expect(
        (useAppStore.getState().creativeFields.world_setting as Record<string, unknown>)
          ?.world_constitution,
      ).toEqual(['严禁无代价时间倒流']);

      render(
        <ClosureFluentProvider>
          <OverviewPage />
        </ClosureFluentProvider>,
      );

      fireEvent.click(screen.getByTestId('overview-contract-toggle-btn'));
      expect(screen.getByTestId('overview-commitments-section')).toBeTruthy();
      fireEvent.click(screen.getByTestId('overview-commitment-add-open-btn'));
      fireEvent.change(screen.getByTestId('overview-commitment-type-input'), {
        target: { value: '基调' },
      });
      fireEvent.change(screen.getByTestId('overview-commitment-content-input'), {
        target: { value: '冷冽克制、不强行煽情' },
      });
      fireEvent.click(screen.getByTestId('overview-commitment-add-btn'));

      expect(updateField).toHaveBeenCalledWith(
        'creative_brief',
        expect.objectContaining({
          commitments: [
            { type: '节奏', content: '前三章必见核心反转' },
            { type: '基调', content: '冷冽克制、不强行煽情' },
          ],
        }),
      );
    });

    it('P1-09: craftSlice.deleteCraftCard invokes craftCardDelete IPC and clears deleted card detail', async () => {
      const craftCardDelete = vi.fn(async () => ({ ok: true }));
      setDesktop({
        craft: { craftCardDelete, craftCardList: vi.fn(async () => []) },
      });
      useAppStore.setState({
        craftCards: [{ cardId: 'card-custom-1', title: 'Custom Technique', status: 'approved' }],
        craftCardDetailId: 'card-custom-1',
        craftCardDetail: { cardId: 'card-custom-1', title: 'Custom Technique' },
      } as never);

      const res = await useAppStore.getState().deleteCraftCard('card-custom-1');
      expect(res.ok).toBe(true);
      expect(craftCardDelete).toHaveBeenCalledWith({ cardId: 'card-custom-1' });
      expect(useAppStore.getState().craftCardDetailId).toBeNull();
    });
  });

  // ── P1-12 + P1-14: Confirm card slug localization, toolMeta, and 10-locale inlineAiEdit ──
  describe('P1-12 / P1-14: Confirm card target labels, toolMeta, and 10-locale inline AI prompts', () => {
    it('P1-12: translates built-in field slugs & protected setting paths and maps Wave 6 tools in toolMeta', async () => {
      await loadLocale('ja-JP');
      const tZh = (k: string) => translate('zh-CN', k);
      const tEn = (k: string) => translate('en-US', k);
      const tJa = (k: string) => translate('ja-JP', k);

      expect(formatWorkbenchTargetIdForAuthor('creative_brief', 'fallback', tZh)).toBe('创作简报');
      expect(formatWorkbenchTargetIdForAuthor('field:scene_graph', 'fallback', tEn)).toBe(
        'Scene Graph',
      );
      expect(formatWorkbenchTargetIdForAuthor('settings/writing-rules.json', 'fallback', tZh)).toBe(
        '文风与写作规则',
      );
      expect(formatWorkbenchTargetIdForAuthor('settings/style.md', 'fallback', tJa)).toBe(
        'プロジェクト文体ガイド',
      );

      for (const toolName of [
        'sync_chapter_state',
        'review_existing_chapter',
        'relationship_graph_apply',
      ]) {
        const meta = toolPresentation(toolName);
        expect(meta.i18nKey).toBe(`agent.tool.${toolName}`);
        expect(translate('en-US', meta.i18nKey)).not.toBe(meta.i18nKey);
        expect(hasExplicitIconMapping(meta.icon)).toBe(true);
      }
    });

    it('P1-14: builds native inline AI prompts for all 7 non-zh/non-en locales without Chinese leaks', () => {
      const nonZhEnLocales = ['ja-JP', 'ko-KR', 'es-ES', 'fr-FR', 'de-DE', 'pt-BR', 'ru-RU'];
      const cjkHanRegex = /[\u4e00-\u9fff]/;
      for (const loc of nonZhEnLocales) {
        const messages = buildInlineAiMessages(
          {
            mode: 'polish',
            targetText: 'Sample paragraph text.',
            from: 0,
            to: 22,
            prefixContext: '',
            suffixContext: '',
          },
          loc,
        );
        const combined = messages.map((m) => String(m.content)).join('\n');
        expect(combined).toContain('Sample paragraph text.');
        if (loc !== 'ja-JP') {
          expect(combined, `Unexpected Han chars in ${loc}`).not.toMatch(cjkHanRegex);
        } else {
          expect(combined).toContain('を推敲してください');
        }
      }
    });
  });

  // ── P1-15 + P1-16: Stale leave sync retry & AgentHistory rename + cascade anti-race ──
  describe('P1-15 / P1-16: Stale leave error retry and AgentHistory rename / cascade race guard', () => {
    it('P1-15: keeps StaleChapterLeaveDialog open with inline error on sync failure and proceeds on retry success', async () => {
      let attempt = 0;
      const reExtractChapter = vi.fn(async () => {
        attempt += 1;
        return attempt === 1
          ? { ok: false, reason: 'model timeout' }
          : { ok: true, chapterId: 'ch-1' };
      });
      setDesktop({
        chapter: {
          reExtractChapter,
          chapterDerivationStatus: vi.fn(async () => ({ chapters: [] })),
          listStaleChapters: vi.fn(async () => []),
        },
      });

      const onProceed = vi.fn();
      useAppStore.setState({
        resolvedLocale: 'en-US',
        currentProject: { name: 'Demo', path: 'C:/proj/demo', type: 'novel', projectId: 'p-1' },
      } as never);
      useAppStore.setState({
        activePage: 'writing',
        mainView: 'page',
        writingChapterId: 'ch-1',
        staleChapters: [
          { chapterId: 'ch-1', title: 'Chapter 1', staleReasons: ['manual-edit'], updatedAt: 1000 },
        ],
      } as never);

      render(
        <ClosureFluentProvider>
          <StaleChapterLeaveDialog />
        </ClosureFluentProvider>,
      );

      act(() => {
        const allowed = useAppStore
          .getState()
          .guardStaleChapterLeave(onProceed, { targetMainView: 'files' });
        expect(allowed).toBe(false);
      });

      const syncBtn = await screen.findByTestId('stale-leave-sync-btn');
      fireEvent.click(syncBtn);

      // First attempt fails: dialog MUST stay open with inline alert and Retry label
      const errBanner = await screen.findByTestId('stale-leave-sync-error');
      expect(errBanner.textContent).toContain('model timeout');
      expect(onProceed).not.toHaveBeenCalled();
      expect(screen.getByTestId('stale-leave-sync-btn').textContent).toContain('Retry');

      // Retry succeeds: dialog closes and onProceed executes
      fireEvent.click(screen.getByTestId('stale-leave-sync-btn'));
      await waitFor(() => {
        expect(onProceed).toHaveBeenCalledTimes(1);
      });
      expect(useAppStore.getState().pendingStaleLeavePrompt).toBeNull();
    });

    it('P1-16: supports inline rename and disables delete confirm button until cascade scan finishes', async () => {
      let resolveListAll!: (rows: unknown[]) => void;
      vi.spyOn(agentApi, 'listAgentSessions').mockImplementation(
        () =>
          new Promise<agentApi.AgentSessionMeta[]>((res) => {
            resolveListAll = res as (rows: unknown[]) => void;
          }),
      );
      const deleteAgentSession = vi.fn(async () => ({ ok: true, deleted: ['lead-1', 'child-1'] }));
      setDesktop({
        deleteAgentSession,
        abortAgentRun: vi.fn(async () => undefined),
      });

      const now = Date.now();
      useAppStore.setState({
        resolvedLocale: 'en-US',
        currentProject: { name: 'Demo', path: 'C:/proj/hist', type: 'novel', projectId: 'p-h' },
      } as never);
      useAppStore.setState({
        agentSessions: [
          {
            id: 'lead-1',
            title: 'Original Title',
            projectPath: 'C:/proj/hist',
            createdAt: now,
            updatedAt: now,
            messageCount: 3,
          },
        ],
      } as never);

      render(
        <ClosureFluentProvider>
          <AgentHistory onClose={vi.fn()} />
        </ClosureFluentProvider>,
      );

      // 1. Inline rename
      fireEvent.click(screen.getByTestId('agent-history-rename-btn-lead-1'));
      const input = screen.getByTestId('agent-history-rename-input') as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'Chapter 3 Outline Brainstorm' } });
      fireEvent.click(screen.getByTestId('agent-history-rename-save'));

      await waitFor(() => {
        expect(useAppStore.getState().agentSessions[0]!.title).toBe('Chapter 3 Outline Brainstorm');
      });

      // 2. Delete cascade anti-race: confirm button must be disabled while includeAllRoles scan is in flight
      fireEvent.click(screen.getByTitle(translate('en-US', 'agent.deleteSession')));
      expect(screen.getByTestId('delete-session-cascade-loading')).toBeTruthy();

      const confirmBtn = screen.getByRole('button', {
        name: translate('en-US', 'agent.deleteSessionAction'),
      }) as HTMLButtonElement;
      expect(confirmBtn.disabled).toBe(true);

      await act(async () => {
        resolveListAll([
          {
            id: 'lead-1',
            title: 'Original Title',
            projectPath: 'C:/proj/hist',
            createdAt: now,
            updatedAt: now,
            messageCount: 3,
          },
          {
            id: 'child-1',
            title: 'Child',
            projectPath: 'C:/proj/hist',
            createdAt: now,
            updatedAt: now,
            messageCount: 1,
            sessionRole: 'child',
            parentId: 'lead-1',
          },
        ]);
      });

      await waitFor(() => {
        expect(confirmBtn.disabled).toBe(false);
      });
      expect(document.querySelector('.delete-confirm-cascade')).not.toBeNull();
    });
  });

  // ── P1-18 + P1-19: Command palette, Ctrl+Shift+M / Ctrl+K shortcuts & full non-visual modal stack ──
  describe('P1-18 / P1-19: Command palette entries, shortcut guards, and modal stack coverage', () => {
    it('P1-18: registers writing_rules and exportProject in command registry and guards Ctrl+Shift+M / Ctrl+K', () => {
      const navigate = vi.fn();
      const exportProject = vi.fn();
      const cmds = buildCommandRegistry({
        t: (k) => translate('en-US', k),
        openSettings: vi.fn(),
        openAbout: vi.fn(),
        checkForUpdate: vi.fn(),
        toggleProjectTree: vi.fn(),
        toggleBottomPanel: vi.fn(),
        newProject: vi.fn(),
        openProject: vi.fn(),
        saveFile: vi.fn(),
        closeFile: vi.fn(),
        reopenClosed: vi.fn(),
        exportProject,
        navigate,
      });

      const rulesCmd = cmds.find((c) => c.id === 'page:writing_rules');
      const exportCmd = cmds.find((c) => c.id === 'export');
      expect(rulesCmd).toBeDefined();
      expect(exportCmd).toBeDefined();
      rulesCmd!.handler();
      exportCmd!.handler();
      expect(navigate).toHaveBeenCalledWith('writing_rules');
      expect(exportProject).toHaveBeenCalledTimes(1);

      const onToggleNotifications = vi.fn();
      const onOpenPalette = vi.fn();
      renderHook(() =>
        useGlobalShortcuts({
          'Shift+m': onToggleNotifications,
          k: onOpenPalette,
        }),
      );

      // Without blocking modal: both Ctrl+K and Ctrl+Shift+M fire
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      fireEvent.keyDown(window, { key: 'M', ctrlKey: true, shiftKey: true });
      expect(onOpenPalette).toHaveBeenCalledTimes(1);
      expect(onToggleNotifications).toHaveBeenCalledTimes(1);

      // With blocking dialog in modalStackStore: BOTH Ctrl+K and Ctrl+Shift+M are blocked
      act(() => {
        useModalStackStore.getState().pushModal({ id: 'test-blocking-dialog', priority: 'dialog' });
      });
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      fireEvent.keyDown(window, { key: 'M', ctrlKey: true, shiftKey: true });
      expect(onOpenPalette).toHaveBeenCalledTimes(1);
      expect(onToggleNotifications).toHaveBeenCalledTimes(1);
    });

    it('P1-19: guarantees every non-visual business Dialog/OverlayDrawer registers in modalStackStore', () => {
      const srcRoot = resolve(__dirname, '../src');
      const missing: string[] = [];
      const registersViaLocalHook = (filePath: string, txt: string): boolean => {
        const importRe = /import\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"]/g;
        for (const match of txt.matchAll(importRe)) {
          const specifiers = match[1]!
            .split(',')
            .map((part) => part.trim().replace(/^type\s+/, ''))
            .filter(Boolean)
            .map((part) => {
              const alias = part.split(/\s+as\s+/);
              return (alias[1] ?? alias[0]!).trim();
            });
          const invoked = specifiers.some((sym) => new RegExp(`\\b${sym}\\s*\\(`).test(txt));
          if (!invoked) continue;
          const base = resolve(dirname(filePath), match[2]!);
          const candidates = [
            `${base}.ts`,
            `${base}.tsx`,
            resolve(base, 'index.ts'),
            resolve(base, 'index.tsx'),
          ];
          const target = candidates.find((p) => existsSync(p));
          if (target && readFileSync(target, 'utf8').includes('useModalStackRegistration')) {
            return true;
          }
        }
        return false;
      };
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = resolve(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else if (entry.name.endsWith('.tsx')) {
            const rel = relative(srcRoot, full).replace(/\\/g, '/');
            if (rel.startsWith('dev/') || rel.includes('features/editor/visualAssets/studio/'))
              continue;
            const txt = readFileSync(full, 'utf8');
            if (/<Dialog[\s>]/.test(txt) || /<OverlayDrawer[\s>]/.test(txt)) {
              if (!txt.includes('useModalStackRegistration') && !registersViaLocalHook(full, txt)) {
                missing.push(rel);
              }
            }
          }
        }
      };
      walk(srcRoot);
      expect(missing).toEqual([]);
    });
  });

  // ── Wave 7 Independent Review Fixes (#111 / #112) ──
  describe('Wave 7 review fixes: commitments focus, angle-bracket export, double-prefix guard, SettingPage location CAS, modal ownership & ConfirmDialog choice reset', () => {
    it('[BLOCKER] OverviewPage commitment editing preserves DOM node and focus across consecutive keystrokes', () => {
      setDesktop({ syncField: vi.fn(async () => ({ ok: true })) });
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          name: 'Starlight',
          path: 'C:/proj/star-focus',
          type: 'novel',
          projectId: '00901',
        },
      } as never);
      useAppStore.setState({
        creativeFields: {
          creative_brief: {
            title: 'Starlight',
            genre_tags: ['科幻'],
            commitments: [{ type: '节奏', content: '前三章必见核心反转' }],
          },
        },
      } as never);

      render(
        <ClosureFluentProvider>
          <OverviewPage />
        </ClosureFluentProvider>,
      );

      fireEvent.click(screen.getByTestId('overview-contract-toggle-btn'));
      fireEvent.click(screen.getByTestId('overview-commitment-edit-0'));

      const typeInput = screen.getByTestId('overview-commitment-type-0') as HTMLInputElement;
      typeInput.focus();
      expect(document.activeElement).toBe(typeInput);

      fireEvent.change(typeInput, { target: { value: '节奏感' } });
      expect(screen.getByTestId('overview-commitment-type-0')).toBe(typeInput);
      expect(document.activeElement).toBe(typeInput);

      fireEvent.change(typeInput, { target: { value: '节奏感极强' } });
      expect(screen.getByTestId('overview-commitment-type-0')).toBe(typeInput);
      expect(document.activeElement).toBe(typeInput);
      // Buffered locally: store stays untouched until Save is clicked.
      expect(
        (
          useAppStore.getState().creativeFields.creative_brief as {
            commitments?: Array<{ type: string }>;
          }
        )?.commitments?.[0]?.type,
      ).toBe('节奏');

      fireEvent.click(screen.getByTestId('overview-commitment-save-0'));
      expect(
        (
          useAppStore.getState().creativeFields.creative_brief as {
            commitments?: Array<{ type: string }>;
          }
        )?.commitments?.[0]?.type,
      ).toBe('节奏感极强');
    });

    it('[P1] exportBuilder preserves literal angle-bracket prose (<系统提示>, a < b 且 c > d) across TXT, XHTML, PDF & DOCX while stripping valid HTML/script tags', () => {
      const prose = [
        '<系统提示：觉醒成功>',
        '',
        '条件满足：a < b 且 c > d，并且 x<y && y>z。',
        '',
        '<p><strong>加粗</strong>与&lt;原文标签&gt;</p><script>alert(1)</script>',
      ].join('\n');

      const txt = buildPlainTextManuscript([{ title: '觉醒', body: prose }], { locale: 'zh-CN' });
      expect(txt).toContain('<系统提示：觉醒成功>');
      expect(txt).toContain('a < b 且 c > d');
      expect(txt).toContain('x<y && y>z');
      expect(txt).toContain('<原文标签>');
      expect(txt).not.toContain('<script>');
      expect(txt).not.toContain('alert(1)');

      const xhtml = markdownToSafeXhtml(prose);
      expect(xhtml).toContain('&lt;系统提示：觉醒成功&gt;');
      expect(xhtml).toContain('a &lt; b 且 c &gt; d');
      expect(xhtml).toContain('x&lt;y &amp;&amp; y&gt;z');
      expect(xhtml).toContain('<strong>加粗</strong>');
      expect(xhtml).toContain('&lt;原文标签&gt;');
      expect(xhtml).not.toContain('<script>');
      expect(xhtml).not.toContain('alert(1)');

      const pdfHtml = buildPdfHtmlManuscript({
        title: '系统觉醒',
        chapters: [{ title: '觉醒', body: prose }],
        locale: 'zh-CN',
      });
      expect(pdfHtml).toContain('&lt;系统提示：觉醒成功&gt;');
      expect(pdfHtml).toContain('a &lt; b 且 c &gt; d');
      expect(pdfHtml).not.toContain('<script>');

      const docx = buildDocxPackage([{ title: '觉醒', body: prose }], { locale: 'zh-CN' });
      const docXml = readZipEntryText(docx, 'word/document.xml') ?? '';
      expect(docXml).toContain('&lt;系统提示：觉醒成功&gt;');
      expect(docXml).toContain('a &lt; b 且 c &gt; d');
      expect(docXml).not.toContain('alert(1)');
    });

    it('[P1] formatChapterHeading never double-wraps already-prefixed displayNumber even with custom labels override', () => {
      expect(hasKnownChapterPrefix('第3章')).toBe(true);
      expect(hasKnownChapterPrefix('Chapter 3')).toBe(true);
      expect(hasKnownSideStoryPrefix('番外2')).toBe(true);
      expect(hasKnownSideStoryPrefix('Side Story 2')).toBe(true);

      const zhHtml = buildPdfHtmlManuscript({
        title: '夜雨录',
        chapters: [
          { title: '夜袭', body: '正文。', displayNumber: '第3章', chapterKind: 'mainline' },
          { title: '后记', body: '番外正文。', displayNumber: '番外2', chapterKind: 'side_story' },
        ],
        locale: 'zh-CN',
        labels: {
          formatChapterNumber: (n) => `第${n}章`,
          formatSideStoryNumber: (n) => `番外${n}`,
        },
      });
      expect(zhHtml).toContain('第3章 夜袭');
      expect(zhHtml).toContain('番外2 后记');
      expect(zhHtml).not.toContain('第第3章章');
      expect(zhHtml).not.toContain('番外番外2');

      const enHtml = buildPdfHtmlManuscript({
        title: 'Night Rain',
        chapters: [
          { title: 'Ambush', body: 'Body.', displayNumber: 'Chapter 3', chapterKind: 'mainline' },
          {
            title: 'Epilogue',
            body: 'Extra body.',
            displayNumber: 'Side Story 2',
            chapterKind: 'side_story',
          },
        ],
        locale: 'en-US',
        labels: {
          formatChapterNumber: (n) => `Chapter ${n}`,
          formatSideStoryNumber: (n) => `Side Story ${n}`,
        },
      });
      expect(enHtml).toContain('Chapter 3 Ambush');
      expect(enHtml).toContain('Side Story 2 Epilogue');
      expect(enHtml).not.toContain('Chapter Chapter 3');
      expect(enHtml).not.toContain('Side Story Side Story 2');
    });

    it('[P1] SettingPage deletes normal card referenced by location card without triggering CAS rejection, and routes location relationship cleanup via authorLocationCard', async () => {
      const syncField = vi.fn(async () => ({ ok: true }));
      const authorLocationCard = vi.fn(async () => true);
      setDesktop({
        syncField,
        listProjectFiles: vi.fn(async () => []),
      });

      const projPath = 'C:/proj/setting-cas-normal';
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: { name: 'CAS Demo', path: projPath, type: 'novel', projectId: '00902' },
      } as never);
      useAppStore.setState({
        creativeFields: {
          asset_cards: [
            { id: 'char-1', type: 'character', name: '林栖', summary: '主角' },
            {
              id: 'fac-1',
              type: 'faction',
              name: '夜鹰会',
              relationships: [{ targetId: 'char-1', label: '首领' }],
            },
            {
              id: 'loc-1',
              type: 'location',
              name: '钟楼',
              relationships: [{ targetId: 'char-1', label: '常驻' }],
            },
          ],
        },
        authorLocationCard,
      } as never);
      useAppStore.getState().selectSettingCard('char-1');

      render(
        <ClosureFluentProvider>
          <SettingPage />
        </ClosureFluentProvider>,
      );

      fireEvent.click(
        await screen.findByRole('button', { name: translate('zh-CN', 'settingPage.head.more') }),
      );
      fireEvent.click(
        await screen.findByRole('menuitem', {
          name: translate('zh-CN', 'settingPage.action.delete'),
        }),
      );
      await waitFor(() => {
        expect(useConfirmStore.getState().confirmOpen).toBe(true);
      });
      act(() => {
        useConfirmStore.getState().resolveConfirm(true);
      });

      await waitFor(() => {
        const cards = (useAppStore.getState().creativeFields.asset_cards ?? []) as Array<
          Record<string, unknown>
        >;
        expect(cards.some((c) => c.id === 'char-1')).toBe(false);
      });

      const cardsAfter = (useAppStore.getState().creativeFields.asset_cards ?? []) as Array<
        Record<string, unknown>
      >;
      const facAfter = cardsAfter.find((c) => c.id === 'fac-1');
      const locInUpdateField = cardsAfter.find((c) => c.id === 'loc-1');
      expect(facAfter?.relationships).toEqual([]);
      // Location card kept byte-identical in updateField payload so backend CAS never rejects normal card delete
      expect(locInUpdateField?.relationships).toEqual([{ targetId: 'char-1', label: '常驻' }]);
      expect(authorLocationCard).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'replace-card',
          locationId: 'loc-1',
          card: expect.objectContaining({ id: 'loc-1', relationships: [] }),
        }),
      );
      expect(useToastStore.getState().toasts.filter((t) => t.level === 'error')).toHaveLength(0);
    });

    it('[P1] SettingPage cleans non-location faction headquarters and relationships after deleting a location card', async () => {
      const syncField = vi.fn(async () => ({ ok: true }));
      const authorLocationCard = vi.fn(async (action: { kind: string; locationId?: string }) => {
        if (action.kind === 'delete' && action.locationId) {
          useAppStore.setState((s) => ({
            creativeFields: {
              ...s.creativeFields,
              asset_cards: (
                (s.creativeFields.asset_cards as Array<Record<string, unknown>>) ?? []
              ).filter((c) => c.id !== action.locationId),
            },
          }));
        }
        return true;
      });
      setDesktop({
        atlas: {
          locationCardSource: vi.fn(async () => ({ session: { sessionId: 'sess-loc-1' } })),
          locationReferences: vi.fn(async () => ({ references: [] })),
        },
        setting: { syncField },
        fs: { listProjectFiles: vi.fn(async () => []) },
      });

      const projPath = 'C:/proj/setting-cas-loc';
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: { name: 'CAS Loc Demo', path: projPath, type: 'novel', projectId: '00903' },
      } as never);
      useAppStore.setState({
        creativeFields: {
          asset_cards: [
            { id: 'loc-1', type: 'location', name: '旧港灯塔' },
            {
              id: 'fac-1',
              type: 'faction',
              name: '守灯人协会',
              basics: { headquarters: 'loc-1' },
              relationships: [{ targetId: 'loc-1', label: '驻地' }],
            },
            {
              id: 'loc-2',
              type: 'location',
              name: '港湾广场',
              relationships: [{ targetId: 'loc-1', label: '相邻' }],
            },
          ],
        },
        authorLocationCard,
      } as never);
      useAppStore.getState().selectSettingCard('loc-1');

      render(
        <ClosureFluentProvider>
          <SettingPage />
        </ClosureFluentProvider>,
      );

      fireEvent.click(
        await screen.findByRole('button', { name: translate('zh-CN', 'settingPage.head.more') }),
      );
      fireEvent.click(
        await screen.findByRole('menuitem', {
          name: translate('zh-CN', 'settingPage.action.delete'),
        }),
      );
      await waitFor(() => {
        expect(useConfirmStore.getState().confirmOpen).toBe(true);
      });
      act(() => {
        useConfirmStore.getState().resolveConfirm(true);
      });

      await waitFor(() => {
        expect(authorLocationCard).toHaveBeenCalledWith({ kind: 'delete', locationId: 'loc-1' });
        const cards = (useAppStore.getState().creativeFields.asset_cards ?? []) as Array<
          Record<string, unknown>
        >;
        const fac = cards.find((c) => c.id === 'fac-1') as
          | { basics?: { headquarters?: string }; relationships?: unknown[] }
          | undefined;
        expect(fac?.basics?.headquarters).toBeUndefined();
        expect(fac?.relationships).toEqual([]);
      });
      expect(authorLocationCard).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'replace-card',
          locationId: 'loc-2',
          card: expect.objectContaining({ id: 'loc-2', relationships: [] }),
        }),
      );
      expect(useToastStore.getState().toasts.filter((t) => t.level === 'error')).toHaveLength(0);
    });

    it('[P2] TopBar has zero duplicate modalStack registrations and ConfirmDialog resets selectedChoice across consecutive openings', async () => {
      const topBarSrc = readFileSync(
        resolve(__dirname, '../src/features/top-bar/TopBar.tsx'),
        'utf8',
      );
      expect(topBarSrc).not.toContain('useModalStackRegistration');

      render(
        <ClosureFluentProvider>
          <ConfirmDialog />
        </ClosureFluentProvider>,
      );

      // Opening 1: select non-default 'b' and confirm
      let firstResult!: Promise<{ confirmed: boolean; choice?: string }>;
      act(() => {
        firstResult = useConfirmStore.getState().requestConfirmWithChoice({
          title: 'First Choice',
          message: 'Pick one',
          confirmLabel: 'Confirm First',
          choice: {
            label: 'Mode',
            defaultValue: 'a',
            options: [
              { value: 'a', label: 'Option A' },
              { value: 'b', label: 'Option B' },
            ],
          },
        });
      });
      fireEvent.click(await screen.findByRole('radio', { name: 'Option B' }));
      fireEvent.click(screen.getByRole('button', { name: 'Confirm First' }));
      expect(await firstResult).toEqual({ confirmed: true, choice: 'b' });

      // Opening 2: completely different option set must start on 'novel', never stale 'b'
      let secondResult!: Promise<{ confirmed: boolean; choice?: string }>;
      act(() => {
        secondResult = useConfirmStore.getState().requestConfirmWithChoice({
          title: 'Second Choice',
          message: 'Pick project type',
          confirmLabel: 'Confirm Second',
          choice: {
            label: 'Project Type',
            defaultValue: 'novel',
            options: [
              { value: 'novel', label: 'Novel' },
              { value: 'script', label: 'Script' },
            ],
          },
        });
      });
      const novelRadio = (await screen.findByRole('radio', { name: 'Novel' })) as HTMLInputElement;
      expect(novelRadio.checked).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: 'Confirm Second' }));
      expect(await secondResult).toEqual({ confirmed: true, choice: 'novel' });
    });
  });
});
