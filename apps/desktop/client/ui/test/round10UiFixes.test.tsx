import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META,
  type CharacterAssetCard,
  type DeleteImpactReport,
  type PreWriteFailedCheck,
  type VisualAssetRecord,
  type WorldSimDashboardState,
} from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { loadLocale, translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { hasActiveBlockingModal, useModalStackStore } from '../src/shared/store/modalStackStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { StudioDictionarySettingsPage } from '../src/shared/components/settings/StudioDictionarySettingsPage';
import { PublishBundleWorkspace } from '../src/features/editor/visualAssets/studio/PublishBundleWorkspace';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { SafeDeleteProposalCard } from '../src/features/agent-panel/SafeDeleteProposalCard';
import { CharacterTierStudioSection } from '../src/features/setting/CharacterTierStudioSection';
import { buildLeaderAutoRemediatePrompt } from '../src/features/outline/preWriteReadinessStore';
import { TiptapEditor } from '../src/features/editor/TiptapEditor';
import { AtlasFilesMenu, useAtlasFilesController } from '../src/features/atlas/AtlasFilesPanel';
import { useAtlasMessages } from '../src/features/atlas/messages';
import { TimelineContextMenu } from '../src/features/structure/TimelineContextMenu';

const CJK_RE = /[\u4e00-\u9fff]/;
const SHA_A = 'a'.repeat(64);
const PROJECT_PATH = '/proj/round10-ui';

function makeT(locale: string) {
  return (key: string, vars?: Record<string, string | number>) => translate(locale, key, vars);
}

function makeVisualAsset(): VisualAssetRecord {
  return {
    assetId: 'asset-r10-1',
    projectId: 'proj-r10',
    sha256: SHA_A,
    relativePath: 'media/visual/hero.png',
    mimeType: 'image/png',
    byteLength: 1024,
    width: 832,
    height: 1216,
    originKind: 'generated',
    parentAssetId: null,
    derivationKind: 'root',
    recipeId: null,
    stylePackId: null,
    sourceHash: null,
    promptFingerprint: 'silver hair',
    rail: 'general',
    blurOverride: 'auto',
    metadataSource: 'none',
    seed: 42,
    createdAt: '2026-11-26T00:00:00.000Z',
    updatedAt: '2026-11-26T00:00:00.000Z',
    deletedAt: null,
  };
}

const MOCK_ATLAS_PORT = {
  saveArchive: vi.fn(async () => ({ status: 'cancelled' as const })),
  openArchive: vi.fn(async () => ({ status: 'cancelled' as const })),
  chooseBaseImage: vi.fn(async () => ({ status: 'cancelled' as const })),
  readPreviewImage: vi.fn(async () => ({ mediaType: 'image/png', bytes: new Uint8Array() })),
  discardPreview: vi.fn(async () => undefined),
  savePng: vi.fn(async () => ({ status: 'cancelled' as const })),
};
const MOCK_CAPTURE_PNG = vi.fn(async () => ({
  mapId: 'map-1',
  revision: 1,
  bytes: new Uint8Array(),
}));

function AtlasFilesMenuHarness() {
  const messages = useAtlasMessages();
  const controller = useAtlasFilesController({
    port: MOCK_ATLAS_PORT,
    enabled: true,
    canExport: true,
    scopeKey: 'scope-r10',
    messages,
    capturePng: MOCK_CAPTURE_PNG,
  });
  return <AtlasFilesMenu controller={controller} />;
}

beforeAll(async () => {
  await Promise.all([loadLocale('zh-CN'), loadLocale('en-US'), loadLocale('ja-JP')]);
});

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn();
  }
  useModalStackStore.setState({ entries: [] });
  useConfirmStore.setState({
    confirmOpen: false,
    confirmOptions: null,
    confirmResolve: null,
    confirmChoiceResolve: null,
  });
  useToastStore.setState({ toasts: [] });
  useAppStore.setState({
    resolvedLocale: 'en-US',
    currentProject: { projectId: 'proj-r10', name: 'Test Book', path: PROJECT_PATH, type: 'novel' },
    visualAssets: [makeVisualAsset()],
    visualOptionalTools: [],
    novelChapters: [],
    creativeFields: {},
    worldSimDashboard: null,
    agentSessionId: null,
    chainRunBySession: {},
    pausedReviewBySession: {},
  } as never);
});

afterEach(() => {
  cleanup();
  useModalStackStore.setState({ entries: [] });
  useConfirmStore.setState({
    confirmOpen: false,
    confirmOptions: null,
    confirmResolve: null,
    confirmChoiceResolve: null,
  });
  useToastStore.setState({ toasts: [] });
  document.querySelectorAll('[data-r10-blocking-dialog]').forEach((el) => el.remove());
  vi.restoreAllMocks();
});

describe('Round 10 Micro P1-1 UI — Honest optional local visual tool calibration & executableReady states', () => {
  it('StudioDictionarySettingsPage disables download and hides manual URL/SHA form for uncalibrated tools while preserving installed ready tool info', async () => {
    const showItemInFolder = vi.fn();
    (window as unknown as { closureDesktop?: Record<string, unknown> }).closureDesktop = {
      system: { showItemInFolder },
      visualStudio: {
        dictionaryStats: vi.fn(async () => ({
          builtinDbPath: null,
          builtinConnected: true,
          tagsGeneral: 10,
          recipesGeneral: 2,
          guidesGeneral: 1,
          creditsTotal: 20,
          localProfileConnected: true,
          includeLocalAdultRail: false,
          personalCodexGeneral: 0,
          personalCodexAdultOnly: 0,
          communityDictGeneral: 0,
          communityDictAdultOnly: 0,
        })),
        getScopePrefs: vi.fn(async () => ({
          includeLocalAdultRail: false,
          linkSafeVisualBlurShield: true,
          enabledCommunityPackIds: [],
          enabledCodexSourceIds: [],
        })),
        listCommunityPacks: vi.fn(async () => []),
        codexListSources: vi.fn(async () => []),
        creditsList: vi.fn(async () => []),
        publishToolsStatus: vi.fn(async () => ({
          tools: OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META.map((meta) => {
            if (meta.toolId === 'realesrgan_ncnn_vulkan') {
              return {
                toolId: meta.toolId,
                installed: false,
                verifiedSha256: null,
                installedVersion: null,
                installDir: null,
                state: 'not_installed' as const,
                downloadAvailable: false,
                calibrationStatus: 'pending_sha256_calibration' as const,
                executableReady: false,
                executableRelPath: null,
                errorMessage: null,
                meta,
              };
            }
            if (meta.toolId === 'waifu2x_caffe') {
              return {
                toolId: meta.toolId,
                installed: true,
                verifiedSha256: SHA_A,
                installedVersion: '1.2.0.4',
                installDir: 'C:/tools/waifu2x',
                state: 'ready' as const,
                downloadAvailable: false,
                calibrationStatus: 'pending_sha256_calibration' as const,
                executableReady: true,
                executableRelPath: 'extracted/1.2.0.4/waifu2x-caffe-cui.exe',
                errorMessage: null,
                meta,
              };
            }
            if (meta.toolId === 'camie_tagger_v2') {
              return {
                toolId: meta.toolId,
                installed: true,
                verifiedSha256: SHA_A,
                installedVersion: 'v2.0',
                installDir: 'C:/tools/camie',
                state: 'ready' as const,
                downloadAvailable: false,
                calibrationStatus: 'pending_sha256_calibration' as const,
                executableReady: false,
                executableRelPath: null,
                errorMessage: null,
                meta,
              };
            }
            return {
              toolId: meta.toolId,
              installed: false,
              verifiedSha256: null,
              installedVersion: null,
              installDir: null,
              state: 'not_installed' as const,
              downloadAvailable: false,
              calibrationStatus: 'pending_sha256_calibration' as const,
              executableReady: false,
              executableRelPath: null,
              errorMessage: null,
              meta,
            };
          }),
          autoMosaicsHook: { bundled: false, enabled: false, executablePath: null, extraArgs: [] },
        })),
      },
    };

    const tEn = makeT('en-US');
    render(
      <ClosureFluentProvider>
        <StudioDictionarySettingsPage t={tEn} />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByTestId('visual-settings-tab-local-tools'));

    // Uninstalled uncalibrated tool: disabled button, honest badge + note, zero manual form
    const downloadBtn = await screen.findByTestId('local-tool-download-btn-realesrgan_ncnn_vulkan');
    await waitFor(() => expect(downloadBtn).toBeDisabled());
    expect(screen.getByTestId('local-tool-state-realesrgan_ncnn_vulkan').textContent).toBe(
      'Checksum pending',
    );
    const note =
      screen.getByTestId('local-tool-calibration-note-realesrgan_ncnn_vulkan').textContent ?? '';
    expect(note).toContain('Official checksum calibration is pending');
    expect(note).not.toMatch(CJK_RE);

    fireEvent.click(downloadBtn);
    expect(screen.queryByTestId('local-tool-confirm-panel-realesrgan_ncnn_vulkan')).toBeNull();
    expect(screen.queryByTestId('local-tool-sha-input-realesrgan_ncnn_vulkan')).toBeNull();

    // Installed & executableReady tool still displays Ready state, version badge & install folder access
    expect(screen.getByTestId('local-tool-state-waifu2x_caffe').textContent).toBe('Ready');
    expect(screen.getByTestId('local-tool-version-waifu2x_caffe').textContent).toContain('1.2.0.4');
    expect(screen.getByTestId('local-tool-download-btn-waifu2x_caffe')).toBeDisabled();

    // Legacy installed archive missing executable displays reinstall-required status & guidance
    expect(screen.getByTestId('local-tool-state-camie_tagger_v2').textContent).toBe(
      'Reinstall required',
    );
    expect(screen.getByTestId('local-tool-reinstall-note-camie_tagger_v2').textContent).toContain(
      'Legacy archive residue',
    );
  });

  it('StudioDictionarySettingsPage fails closed to pending-calibration disabled state during initial pending load and on non-unavailable IPC errors', async () => {
    let rejectToolsStatus: ((reason?: unknown) => void) | null = null;
    const pendingToolsStatus = new Promise<never>((_resolve, reject) => {
      rejectToolsStatus = reject;
    });

    (window as unknown as { closureDesktop?: Record<string, unknown> }).closureDesktop = {
      visualStudio: {
        dictionaryStats: vi.fn(async () => ({
          builtinDbPath: null,
          builtinConnected: true,
          tagsGeneral: 10,
          recipesGeneral: 2,
          guidesGeneral: 1,
          creditsTotal: 20,
          localProfileConnected: true,
          includeLocalAdultRail: false,
          personalCodexGeneral: 0,
          personalCodexAdultOnly: 0,
          communityDictGeneral: 0,
          communityDictAdultOnly: 0,
        })),
        getScopePrefs: vi.fn(async () => ({
          includeLocalAdultRail: false,
          linkSafeVisualBlurShield: true,
          enabledCommunityPackIds: [],
          enabledCodexSourceIds: [],
        })),
        listCommunityPacks: vi.fn(async () => []),
        codexListSources: vi.fn(async () => []),
        creditsList: vi.fn(async () => []),
        publishToolsStatus: vi.fn(() => pendingToolsStatus),
      },
    };

    const tEn = makeT('en-US');
    render(
      <ClosureFluentProvider>
        <StudioDictionarySettingsPage t={tEn} />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByTestId('visual-settings-tab-local-tools'));

    // 1. Before publishToolsStatus resolves (initial render): must already fail closed to pending calibration
    const initialBtn = screen.getByTestId('local-tool-download-btn-realesrgan_ncnn_vulkan');
    expect(initialBtn).toBeDisabled();
    expect(screen.getByTestId('local-tool-state-realesrgan_ncnn_vulkan').textContent).toBe(
      'Checksum pending',
    );
    fireEvent.click(initialBtn);
    expect(screen.queryByTestId('local-tool-confirm-panel-realesrgan_ncnn_vulkan')).toBeNull();
    expect(screen.queryByTestId('local-tool-sha-input-realesrgan_ncnn_vulkan')).toBeNull();

    // 2. After publishToolsStatus rejects with a non-unavailable IPC error: stays fail-closed pending calibration
    rejectToolsStatus?.(new Error('ipc-backend-crash'));
    await waitFor(() => {
      expect(screen.getByTestId('local-tool-download-btn-realesrgan_ncnn_vulkan')).toBeDisabled();
    });
    expect(screen.getByTestId('local-tool-state-realesrgan_ncnn_vulkan').textContent).toBe(
      'Checksum pending',
    );
    expect(
      screen.getByTestId('local-tool-calibration-note-realesrgan_ncnn_vulkan').textContent,
    ).toContain('Official checksum calibration is pending');
    fireEvent.click(screen.getByTestId('local-tool-download-btn-realesrgan_ncnn_vulkan'));
    expect(screen.queryByTestId('local-tool-confirm-panel-realesrgan_ncnn_vulkan')).toBeNull();
  });

  it('PublishBundleWorkspace hides upscaler select & shows 10-locale guidance when upscalers are unready, and guards against firing doomed upscale requests', async () => {
    const publishRun = vi.fn(async () => ({
      jobId: 'job-1',
      projectId: 'proj-r10',
      artifacts: [{ artifactId: 'a1' }],
      detachedCount: 1,
      hardlinkedCount: 1,
    }));
    (window as unknown as { closureDesktop?: Record<string, unknown> }).closureDesktop = {
      visualStudio: { publishRun },
    };

    const esrganMeta = OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META.find(
      (m) => m.toolId === 'realesrgan_ncnn_vulkan',
    )!;
    const waifuMeta = OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META.find(
      (m) => m.toolId === 'waifu2x_caffe',
    )!;

    useAppStore.setState({
      resolvedLocale: 'en-US',
      visualOptionalTools: [
        {
          toolId: 'realesrgan_ncnn_vulkan',
          installed: false,
          verifiedSha256: null,
          installedVersion: null,
          installDir: null,
          state: 'not_installed',
          downloadAvailable: false,
          calibrationStatus: 'pending_sha256_calibration',
          executableReady: false,
          meta: esrganMeta,
        },
        {
          toolId: 'waifu2x_caffe',
          installed: true,
          verifiedSha256: SHA_A,
          installedVersion: '1.2.0.4',
          installDir: 'C:/tools/waifu2x',
          state: 'ready',
          downloadAvailable: false,
          calibrationStatus: 'pending_sha256_calibration',
          executableReady: false,
          meta: waifuMeta,
        },
      ],
    } as never);

    const tEn = makeT('en-US');
    const { rerender } = render(
      <ClosureFluentProvider>
        <PublishBundleWorkspace projectId="proj-r10" projectPath={PROJECT_PATH} t={tEn} />
      </ClosureFluentProvider>,
    );

    expect(screen.queryByTestId('vs-publish-upscaler-select')).toBeNull();
    expect(
      screen.getByTestId('vs-publish-tool-badge-realesrgan_ncnn_vulkan').textContent,
    ).toContain('Checksum pending');
    expect(screen.getByTestId('vs-publish-tool-badge-waifu2x_caffe').textContent).toContain(
      'Executable missing',
    );
    const guidance = screen.getByTestId('vs-publish-upscaler-guidance').textContent ?? '';
    expect(guidance).toContain('missing a runnable executable');
    expect(guidance).not.toMatch(CJK_RE);

    // Clicking publish runs cleanly without upscale payload
    fireEvent.click(screen.getByTestId('vs-run-publish-pipeline-btn'));
    await waitFor(() => expect(publishRun).toHaveBeenCalledTimes(1));
    expect(publishRun.mock.calls[0]?.[0]?.request?.upscale).toBeUndefined();

    // Now make Real-ESRGAN ready, select it, then flip executableReady -> false before clicking publish
    useAppStore.setState({
      visualOptionalTools: [
        {
          toolId: 'realesrgan_ncnn_vulkan',
          installed: true,
          verifiedSha256: SHA_A,
          installedVersion: 'v0.2.5.0',
          installDir: 'C:/tools/esrgan',
          state: 'ready',
          downloadAvailable: false,
          calibrationStatus: 'pending_sha256_calibration',
          executableReady: true,
          meta: esrganMeta,
        },
      ],
    } as never);
    rerender(
      <ClosureFluentProvider>
        <PublishBundleWorkspace projectId="proj-r10" projectPath={PROJECT_PATH} t={tEn} />
      </ClosureFluentProvider>,
    );

    const select = await screen.findByTestId('vs-publish-upscaler-select');
    fireEvent.change(select, { target: { value: 'realesrgan_ncnn_vulkan' } });

    // Tool loses executable readiness before submit
    useAppStore.setState({
      visualOptionalTools: [
        {
          toolId: 'realesrgan_ncnn_vulkan',
          installed: true,
          verifiedSha256: SHA_A,
          installedVersion: 'v0.2.5.0',
          installDir: 'C:/tools/esrgan',
          state: 'ready',
          downloadAvailable: false,
          calibrationStatus: 'pending_sha256_calibration',
          executableReady: false,
          meta: esrganMeta,
        },
      ],
    } as never);
    rerender(
      <ClosureFluentProvider>
        <PublishBundleWorkspace projectId="proj-r10" projectPath={PROJECT_PATH} t={tEn} />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByTestId('vs-run-publish-pipeline-btn'));
    const errNotice = await screen.findByTestId('vs-publish-error-notice');
    expect(errNotice.textContent).toContain('not installed or its executable is not ready');
    expect(errNotice.textContent).not.toMatch(CJK_RE);
    expect(publishRun).toHaveBeenCalledTimes(1);
  });
});

describe('Round 10 Micro P2-1 — 4 non-Chinese hardcoded Chinese / *Zh leakage fixes across 10 locales', () => {
  it('AgentMessages localizes chain resume error toasts in en-US and ja-JP without hardcoded Chinese', async () => {
    const resumeChapterChain = vi
      .fn()
      .mockResolvedValueOnce({ status: 'error', errors: ['upstream-timeout'] })
      .mockRejectedValueOnce(new Error('ipc-disconnected'));
    (window as unknown as { closureDesktop?: Record<string, unknown> }).closureDesktop = {
      chapter: { resumeChapterChain },
    };

    const pausedRun = {
      sessionId: 'sess-r10',
      status: 'paused' as const,
      completedNodes: ['draft-writer'],
      currentNodeId: null,
      errorNodeId: null,
      streamText: '',
      streaming: false,
    };

    for (const [locale, expectedPrefix] of [
      ['en-US', 'Chapter chain resume failed:'],
      ['ja-JP', '執筆チェーンの再開に失敗しました：'],
    ] as const) {
      cleanup();
      useToastStore.setState({ toasts: [] });
      useAppStore.setState({
        resolvedLocale: locale,
        agentSessionId: 'sess-r10',
        chainRunBySession: { 'sess-r10': pausedRun },
        pausedReviewBySession: {},
        currentProject: {
          projectId: 'proj-r10',
          name: 'Test Book',
          path: PROJECT_PATH,
          type: 'novel',
        },
      } as never);

      render(
        <ClosureFluentProvider>
          <AgentMessages messages={[]} loading={false} error={null} />
        </ClosureFluentProvider>,
      );

      const resumeBtn = await screen.findByRole('button', {
        name: translate(locale, 'agent.chainResume'),
      });
      fireEvent.click(resumeBtn);

      await waitFor(() => {
        const toasts = useToastStore.getState().toasts;
        expect(toasts.length).toBeGreaterThan(0);
      });
      const toastMsg = useToastStore.getState().toasts.at(-1)?.message ?? '';
      expect(toastMsg).toContain(expectedPrefix);
      expect(toastMsg).not.toContain('链段续跑失败');
      if (locale === 'en-US') {
        expect(toastMsg).not.toMatch(CJK_RE);
      }
    }
  });

  it('SafeDeleteProposalCard renders localized buildSafeDeleteTopSummary instead of raw report.summaryZh', () => {
    const report: DeleteImpactReport = {
      exists: true,
      target: { kind: 'chapter', id: 'ch-1', label: 'Chapter One' },
      hardNarrativeConflicts: [
        { scope: 'scene', path: 'scene_graph.nodes.sc-1', entityId: 'sc-1', summary: 'Scene link' },
      ],
      reassignableRefs: [
        { scope: 'outline', path: 'outline.ep-1', entityId: 'ep-1', summary: 'Episode link' },
      ],
      autoCleanableRefs: [],
      summaryZh: '旧后端硬拼中文摘要：禁止直出非中语',
      blocked: false,
      lockedBlocked: false,
      requiresAuthorConfirmation: true,
    };

    for (const locale of ['en-US', 'ja-JP'] as const) {
      cleanup();
      useAppStore.setState({ resolvedLocale: locale } as never);
      const { container } = render(
        <ClosureFluentProvider>
          <SafeDeleteProposalCard
            proposal={{
              kind: 'safe_delete_proposal',
              proposalId: 'prop-r10',
              ok: true,
              target: { kind: 'chapter', id: 'ch-1', label: 'Chapter One' },
              report,
            }}
          />
        </ClosureFluentProvider>,
      );
      const text = container.textContent ?? '';
      expect(text).not.toContain('旧后端硬拼中文摘要');
      if (locale === 'en-US') {
        expect(text).toContain('Impact scan complete');
        expect(text).not.toMatch(CJK_RE);
      } else {
        expect(text).toContain('影響スキャン完了');
      }
    }
  });

  it('CharacterTierStudioSection builds 10-locale promotion reasons from structured counts without leaking backend Chinese reasonSummary', () => {
    const card: CharacterAssetCard = {
      id: 'char-lin-b',
      type: 'character',
      name: 'Lin',
      tier: 'micro',
      characterTier: 'B',
      summary: 'A sharp-eyed bookshop keeper',
    };
    const dashboard: WorldSimDashboardState = {
      projectId: 'proj-r10',
      effectiveAutonomyMode: 'copilot',
      activeActorClocks: [],
      undercurrents: [],
      pendingConflicts: [],
      recentDecisions: [],
      promotionRecommendations: [
        {
          characterId: 'char-lin-b',
          characterName: 'Lin',
          fromTier: 'B',
          toTier: 'A',
          presentChapters: 3,
          totalCoarseMentions: 9,
          stateChangedChapters: 1,
          sTierCausalEdgeCount: 2,
          reasonSummary: '林掌柜（B 级）旧后端直出中文理由，禁止泄漏',
          evidenceEpisodes: ['ep-1', 'ep-2', 'ep-3'],
          suggestedAgendaSeedReady: true,
        },
      ],
    };

    for (const locale of ['en-US', 'ja-JP', 'zh-CN'] as const) {
      cleanup();
      useAppStore.setState({
        resolvedLocale: locale,
        worldSimDashboard: dashboard,
      } as never);
      const { container } = render(
        <ClosureFluentProvider>
          <CharacterTierStudioSection
            card={card}
            cTierExpanded={false}
            onToggleCTierExpanded={vi.fn()}
            onSaveCard={vi.fn()}
            t={makeT(locale)}
          />
        </ClosureFluentProvider>,
      );
      const desc =
        container.querySelector('[data-character-promotion-banner] .card-form-promote-banner__desc')
          ?.textContent ?? '';
      expect(desc).not.toContain('旧后端直出中文理由');
      expect(desc).toContain('2');
      expect(desc).toContain('3');
      expect(desc).toContain('1');
      if (locale === 'en-US') {
        expect(desc).toContain('Lin (Tier B)');
        expect(desc).not.toMatch(CJK_RE);
      } else if (locale === 'ja-JP') {
        expect(desc).toContain('A級アクティブキャラクター');
      } else {
        expect(desc).toContain('适合晋升为 A 级活棋手');
      }
    }
  });

  it('buildLeaderAutoRemediatePrompt localizes check summaries via preWriteReadinessI18n instead of concatenating raw summaryZh', () => {
    const checks: PreWriteFailedCheck[] = [
      {
        domain: 'plot_hierarchy',
        checkId: 'plot.episode_scenes',
        passed: false,
        remediationTrack: 'auto_remediable_by_leader',
        summaryZh: '原始中文直出：本章缺少场景节点',
        suggestedTools: ['scene_graph_update'],
      },
      {
        domain: 'world_and_system_engine',
        checkId: 'world.previous_chapter_landed',
        passed: false,
        remediationTrack: 'auto_remediable_by_leader',
        summaryZh: '原始中文直出：前章尚未落盘',
      },
    ];

    const enPrompt = buildLeaderAutoRemediatePrompt({
      episode: { id: 'ep-2', index: 1, title: 'Storm Gate' },
      checks,
      locale: 'en-US',
    });
    expect(enPrompt).not.toContain('原始中文直出');
    expect(enPrompt).not.toMatch(CJK_RE);
    expect(enPrompt).toContain('[plot.episode_scenes]');
    expect(enPrompt).toContain('[world.previous_chapter_landed]');

    const jaPrompt = buildLeaderAutoRemediatePrompt({
      episode: { id: 'ep-2', index: 1, title: 'Storm Gate' },
      checks,
      locale: 'ja-JP',
    });
    expect(jaPrompt).not.toContain('原始中文直出');
    expect(jaPrompt).toContain('[plot.episode_scenes]');
    expect(jaPrompt).not.toContain('outlinePage.readinessValve.');
  });
});

describe('Round 10 Micro P2-2 — Non-modal TiptapEditor location popover & modalStackStore Escape guards', () => {
  it('TiptapEditor location popover uses non-dialog role="region", does not trigger hasActiveBlockingModal, and respects modal/confirm/blocking/defaultPrevented Escape guards', async () => {
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'proj-r10',
        name: 'Test Book',
        path: PROJECT_PATH,
        type: 'novel',
      },
      creativeFields: {
        asset_cards: [{ id: 'loc-frost', type: 'location', name: '寒霜城', summary: '北境孤城' }],
      },
      atlasSnapshot: {
        hasAtlas: true,
        maps: [{ mapId: 'map-north', title: '北境图', scope: 'region', revision: 1 }],
        locationBindings: [
          {
            locationId: 'loc-frost',
            objectId: 'obj-frost',
            mapId: 'map-north',
            mapTitle: '北境图',
            title: '寒霜城',
            neighborCount: 2,
          },
        ],
      },
      atlasSnapshotProjectPath: PROJECT_PATH,
    } as never);

    const { container } = render(
      <ClosureFluentProvider>
        <TiptapEditor content="夜雪压城，林澈踏入寒霜城北门。" onChange={vi.fn()} />
      </ClosureFluentProvider>,
    );

    await waitFor(() => expect(container.querySelector('.ProseMirror')).toBeTruthy());
    const prose = container.querySelector('.ProseMirror')!;

    const origGetSelection = window.getSelection;
    window.getSelection = (() => ({
      toString: () => '寒霜城',
    })) as unknown as typeof window.getSelection;
    try {
      fireEvent.contextMenu(prose, { clientX: 160, clientY: 180 });
      fireEvent.click(screen.getByText(/查看地点卡片：「寒霜城」/));
    } finally {
      window.getSelection = origGetSelection;
    }

    const popover = screen.getByTestId('editor-location-popover');
    expect(popover.getAttribute('role')).toBe('region');
    expect(popover.getAttribute('role')).not.toBe('dialog');
    expect(hasActiveBlockingModal()).toBe(false);

    // Guard 1: modalStackStore active modal blocks Escape
    useModalStackStore.getState().pushModal({ id: 'test-dialog', priority: 'dialog' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('editor-location-popover')).not.toBeNull();
    useModalStackStore.getState().removeModal('test-dialog');

    // Guard 2: confirmStore confirmOpen blocks Escape
    useConfirmStore.setState({ confirmOpen: true });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('editor-location-popover')).not.toBeNull();
    useConfirmStore.setState({ confirmOpen: false });

    // Guard 3: live DOM role="dialog" blocks Escape
    const domDialog = document.createElement('div');
    domDialog.setAttribute('role', 'dialog');
    domDialog.setAttribute('data-r10-blocking-dialog', '1');
    document.body.appendChild(domDialog);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('editor-location-popover')).not.toBeNull();
    domDialog.remove();

    // Guard 4: defaultPrevented blocks Escape
    const preventedEvt = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    preventedEvt.preventDefault();
    window.dispatchEvent(preventedEvt);
    expect(screen.queryByTestId('editor-location-popover')).not.toBeNull();

    // Clean Escape closes popover and stops propagation
    const cleanEvt = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    const stopSpy = vi.spyOn(cleanEvt, 'stopPropagation');
    window.dispatchEvent(cleanEvt);
    await waitFor(() => expect(screen.queryByTestId('editor-location-popover')).toBeNull());
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });

  it('AtlasFilesMenu Escape listener respects modalStackStore, confirmStore, DOM blocking dialog, and defaultPrevented', async () => {
    render(
      <ClosureFluentProvider>
        <AtlasFilesMenuHarness />
      </ClosureFluentProvider>,
    );

    const toggleBtn = screen.getByRole('button', { expanded: false });
    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');

    useModalStackStore.getState().pushModal({ id: 'atlas-modal-guard', priority: 'dialog' });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    useModalStackStore.getState().removeModal('atlas-modal-guard');

    useConfirmStore.setState({ confirmOpen: true });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    useConfirmStore.setState({ confirmOpen: false });

    const domDialog = document.createElement('div');
    domDialog.setAttribute('role', 'alertdialog');
    domDialog.setAttribute('data-r10-blocking-dialog', '1');
    document.body.appendChild(domDialog);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    domDialog.remove();

    const preventedEvt = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    preventedEvt.preventDefault();
    document.dispatchEvent(preventedEvt);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(toggleBtn.getAttribute('aria-expanded')).toBe('false'));
  });

  it('TimelineContextMenu Escape listener respects modalStackStore, confirmStore, DOM blocking dialog, and defaultPrevented', () => {
    const onClose = vi.fn();
    render(
      <TimelineContextMenu
        x={100}
        y={100}
        items={[{ kind: 'action', key: 'a', label: 'Action A', onPick: vi.fn() }]}
        onClose={onClose}
        ariaLabel="timeline-menu"
      />,
    );

    useModalStackStore.getState().pushModal({ id: 'timeline-modal-guard', priority: 'dialog' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    useModalStackStore.getState().removeModal('timeline-modal-guard');

    useConfirmStore.setState({ confirmOpen: true });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    useConfirmStore.setState({ confirmOpen: false });

    const domDialog = document.createElement('div');
    domDialog.setAttribute('role', 'dialog');
    domDialog.setAttribute('data-r10-blocking-dialog', '1');
    document.body.appendChild(domDialog);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    domDialog.remove();

    const preventedEvt = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    preventedEvt.preventDefault();
    window.dispatchEvent(preventedEvt);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
