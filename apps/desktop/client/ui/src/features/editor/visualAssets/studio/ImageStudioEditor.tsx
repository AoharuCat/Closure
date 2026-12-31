import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StudioContextInput } from '@closure/shared-contracts/contracts/image-studio';
import type { VisualAssetRecord } from '@closure/shared-contracts';
import type { NormalizedNovelAiMetadata } from '@closure/shared-contracts/utils/novelAiStealthPng';
import { useAppStore } from '../../../../shared/store/appStore';
import { useVisualStudioStore } from '../../../../shared/store/visualStudioStore';
import { useI18n } from '../../../../shared/i18n/useI18n';
import {
  normalizeProjectPathForCompare,
  sameProjectPath,
} from '../../../../shared/store/projectRunBusy';
import { useConfirmStore } from '../../../../shared/store/confirmStore';
import { ContentTransition } from '../../../../shared/components/motion';
import type { VisualStudioWorkspaceTab } from '../../../../shared/store/visualStudioStore';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../../../tour/sandboxGuard';
import { studioMediaUrl as mediaUrl } from './studioMediaUrl';
import type {
  AtlasImageStudioLaunchBrief,
  VisualDeriveVariantRequest,
} from './StudioOperationPanel';
import type { StudioPendingSubmission } from './useStudioOperations';
import type { ComposerOperationHandoff } from './ComposerStudioWorkspace';
import { BatchQueueWorkspace } from './BatchQueueWorkspace';
import { PublishBundleWorkspace } from './PublishBundleWorkspace';
import { VisualCompareSlider } from './VisualCompareSlider';
import { VisualDetailPane, type VisualSpoilerAnnotation } from './VisualDetailPane';
import { ImageStudioTopBar } from './ImageStudioTopBar';
import { ImageStudioBanners, ImageStudioManagedMediaGrid } from './ImageStudioBanners';
import { buildAtlasReturnHandler, defaultDerivePromptForKind } from './composerStudioHelpers';
import { ImageStudioCreateTab } from './ImageStudioCreateTab';
import {
  useVisualStudioDualTrackScope,
  VisualStudioTrackScopeBar,
} from './VisualStudioTrackScopeBar';
import { useNativeImageStudioDocument } from './useNativeImageStudioDocument';
import {
  useVisualStudioDraftStore,
  type LoadIntoComposerTabPayload,
} from './visualStudioDraftStore';
import {
  buildAtlasStudioPrefillPrompt,
  isCreateSubview,
  isSandboxBlockedStudioChange,
  isSandboxBlockedStudioClick,
  mapStoreTabToSubmode,
  mapSubmodeToStoreTab,
  readLocationCardAtmosphere,
  resolveWorkspaceTabForSubmode,
  STUDIO_DOCUMENT_URL,
  STUDIO_HANDSHAKE_TIMEOUT_MS,
  type VisualStudioCreateSubview,
  type VisualStudioSubmode,
  type VisualStudioWorkspaceTab3,
} from './imageStudioHelpers';
import {
  invokeVisualAssetDelete,
  invokeVisualAssetFavorite,
  invokeVisualAssetSaveSpoiler,
  snapVisualDimensionToMultipleOf64,
} from './visualStudioWave6Helpers';
import './visualStudio.css';
import { InlineNotice } from '../../../../shared/components/feedback';

export {
  buildAtlasStudioPrefillPrompt,
  STUDIO_DOCUMENT_URL,
  STUDIO_HANDSHAKE_TIMEOUT_MS,
  type VisualStudioCreateSubview,
  type VisualStudioSubmode,
  type VisualStudioWorkspaceTab3,
};

const EMPTY_VISUAL_ASSETS: readonly VisualAssetRecord[] = [];
const EMPTY_VISUAL_JOBS: readonly { opStatus?: string }[] = [];

/**
 * Converged 3-Tab Native Fluent v9 Visual Studio Workbench (5 -> 3):
 * - Tab 1 (`create`): 创作与导演 (Unified Single-Screen Composer + Managed Ops Drawer + VisualDirectorBoard + CoverStudioPanel + StyleEvolutionLab)
 * - Tab 2 (`batch`): 队列与批量 (BatchQueueWorkspace + live running job count)
 * - Tab 3 (`publish`): 交付与发布 (PublishBundleWorkspace + VisualCompareSlider)
 */
export function ImageStudioEditor({
  context,
  handshakeTimeoutMs: _handshakeTimeoutMs,
}: {
  context?: StudioContextInput;
  handshakeTimeoutMs?: number;
} = {}) {
  const currentProject = useAppStore((s) => s.currentProject);
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);
  const projectPath = currentProject?.path
    ? normalizeProjectPathForCompare(currentProject.path)
    : '';
  const projectId = currentProject?.projectId ?? currentProject?.name ?? 'project-default';
  return projectPath ? (
    <BoundNativeVisualStudio
      key={projectPath}
      projectPath={projectPath}
      projectId={projectId}
      locale={locale}
      isSandboxShowcase={isSandboxShowcase}
      t={t}
      context={context}
    />
  ) : (
    <InlineNotice intent="neutral" compact animated={false} role="status">
      {t('imageStudio.noProject')}
    </InlineNotice>
  );
}

function BoundNativeVisualStudio({
  projectPath,
  projectId,
  locale,
  isSandboxShowcase,
  t,
  context,
}: {
  projectPath: string;
  projectId: string;
  locale: string;
  isSandboxShowcase: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
  context?: StudioContextInput;
}) {
  const sandboxBlockedLabels = useMemo(
    () => [
      t('imageStudio.workbench.batch.proposeBatch'),
      t('imageStudio.workbench.batch.confirmApproveRun'),
    ],
    [t],
  );
  const text = useRef(t);
  text.current = t;
  const input = useRef<HTMLInputElement>(null);

  const [pendingSubmission, setPendingSubmission] = useState<StudioPendingSubmission | null>(null);
  const [contextOpen, setContextOpen] = useState(false);
  const [managedOpsOpen, setManagedOpsOpen] = useState(false);

  const requestConfirm = useConfirmStore((s) => s.requestConfirm);
  const modelConfig = useAppStore((s) => s.modelConfig);
  const visualActiveStudioTab = useVisualStudioStore((s) => s.visualActiveStudioTab);
  const setVisualActiveStudioTab = useVisualStudioStore((s) => s.setVisualActiveStudioTab);
  const patchComposerDraft = useVisualStudioDraftStore((s) => s.patchComposerDraft);
  const loadIntoTab = useVisualStudioDraftStore((s) => s.loadIntoTab);
  const applyCharacterDnaToActiveTab = useVisualStudioDraftStore(
    (s) => s.applyCharacterDnaToActiveTab,
  );

  const isTestEnv =
    typeof process !== 'undefined' &&
    Boolean((process as { env?: Record<string, string | undefined> }).env?.VITEST);

  const [submode, setSubmode] = useState<VisualStudioSubmode>(() =>
    mapStoreTabToSubmode(visualActiveStudioTab),
  );
  const [lastCreateSubview, setLastCreateSubview] = useState<VisualStudioCreateSubview>(() => {
    const initial = mapStoreTabToSubmode(visualActiveStudioTab);
    return isCreateSubview(initial) ? initial : 'compose';
  });
  const prevStoreTabRef = useRef<VisualStudioWorkspaceTab | undefined>(visualActiveStudioTab);
  const workspaceScrollRef = useRef<HTMLDivElement>(null);

  const selectSubmode = useCallback(
    (next: VisualStudioSubmode) => {
      setSubmode(next);
      if (isCreateSubview(next)) setLastCreateSubview(next);
      const mappedTab = mapSubmodeToStoreTab(next);
      prevStoreTabRef.current = mappedTab;
      setVisualActiveStudioTab?.(mappedTab);
    },
    [setVisualActiveStudioTab],
  );

  const workspaceTab: VisualStudioWorkspaceTab3 = resolveWorkspaceTabForSubmode(submode);
  const activeCreateSubview: VisualStudioCreateSubview = isCreateSubview(submode)
    ? submode
    : lastCreateSubview;

  const handleSelectWorkspaceTab = useCallback(
    (tab: VisualStudioWorkspaceTab3) => {
      if (tab === 'create') {
        selectSubmode(lastCreateSubview);
      } else {
        selectSubmode(tab);
      }
    },
    [lastCreateSubview, selectSubmode],
  );

  useEffect(() => {
    if (prevStoreTabRef.current === visualActiveStudioTab) {
      const mapped = mapStoreTabToSubmode(visualActiveStudioTab);
      setSubmode((curr) => (curr === mapped ? curr : mapped));
      if (isCreateSubview(mapped)) setLastCreateSubview(mapped);
      return;
    }
    prevStoreTabRef.current = visualActiveStudioTab;
    const mapped = mapStoreTabToSubmode(visualActiveStudioTab);
    setSubmode(mapped);
    if (isCreateSubview(mapped)) setLastCreateSubview(mapped);
  }, [visualActiveStudioTab]);

  useEffect(() => {
    if (visualActiveStudioTab !== 'cover' || submode !== 'director') return;
    const scrollToCover = () => {
      const target = workspaceScrollRef.current?.querySelector(
        '[data-testid="cover-studio-panel"]',
      ) as HTMLElement | null;
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      const raf = requestAnimationFrame(scrollToCover);
      return () => {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
      };
    }
    const timer = window.setTimeout(scrollToCover, 0);
    return () => window.clearTimeout(timer);
  }, [visualActiveStudioTab, submode]);

  const [detailOpen, setDetailOpen] = useState(false);
  const [detailAssetId, setDetailAssetId] = useState<string | null>(null);
  const [restoredMetadata, setRestoredMetadata] = useState<NormalizedNovelAiMetadata | null>(null);
  const [composeStopAnlas, setComposeStopAnlas] = useState(200);
  const [composerHandoff, setComposerHandoff] = useState<ComposerOperationHandoff | null>(null);
  const [exportedMaskBase64, setExportedMaskBase64] = useState<string | null>(null);
  const [deriveRequest, setDeriveRequest] = useState<VisualDeriveVariantRequest | null>(null);

  const openSettingsSection = useAppStore((s) => s.openSettingsSection);
  const atlasHostTarget = useAppStore((s) => s.atlasHostTarget);
  const clearAtlasHostTarget = useAppStore((s) => s.clearAtlasHostTarget);
  const focusWorldMap = useAppStore((s) => s.focusWorldMap);
  const assetCards = useAppStore((s) => s.creativeFields?.asset_cards);
  const writingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const authoritativeAllowAdult = useVisualStudioStore((s) => s.visualAuthoritativeAllowAdult);
  const dualTrackScope = useVisualStudioDualTrackScope({
    projectPath,
    isSandboxShowcase,
    writingRulesByPath,
    authoritativeAllowAdult,
    chapters: novelChapters,
  });
  const allowedRail = dualTrackScope.allowedRail;
  const visualAssets = useVisualStudioStore((s) => s.visualAssets) ?? EMPTY_VISUAL_ASSETS;
  const visualJobs = useVisualStudioStore((s) => s.visualJobs) ?? EMPTY_VISUAL_JOBS;
  const visualCompiledResult = useVisualStudioStore((s) => s.visualCompiledResult);
  const visualSelectedAssetDetail = useVisualStudioStore((s) => s.visualSelectedAssetDetail);
  const refreshVisualAssets = useVisualStudioStore((s) => s.refreshVisualAssets);
  const refreshVisualStylePacks = useVisualStudioStore((s) => s.refreshVisualStylePacks);
  const refreshVisualOperationQueue = useVisualStudioStore((s) => s.refreshVisualOperationQueue);
  const refreshVisualEvolutionGraph = useVisualStudioStore((s) => s.refreshVisualEvolutionGraph);
  const selectVisualAsset = useVisualStudioStore((s) => s.selectVisualAsset);
  const [atlasLaunchBrief, setAtlasLaunchBrief] = useState<AtlasImageStudioLaunchBrief | null>(
    null,
  );

  const runningJobCount = useMemo(
    () => visualJobs.filter((j) => j.opStatus === 'running' || j.opStatus === 'queued').length,
    [visualJobs],
  );

  useEffect(() => {
    if (!projectId) return;
    void refreshVisualAssets?.({ projectId, projectPath, allowedRail });
    void refreshVisualStylePacks?.(projectPath);
    void refreshVisualOperationQueue?.(projectId);
    void refreshVisualEvolutionGraph?.({ projectId, projectPath });
  }, [
    projectId,
    projectPath,
    allowedRail,
    refreshVisualAssets,
    refreshVisualStylePacks,
    refreshVisualOperationQueue,
    refreshVisualEvolutionGraph,
  ]);

  // Prefill World Atlas launch brief directly into the unified main workbench prompt (zero forced surface switch).
  useEffect(() => {
    if (!atlasHostTarget || atlasHostTarget.target.host !== 'imageStudio') return;
    if (!sameProjectPath(atlasHostTarget.projectPath, projectPath)) return;
    const target = atlasHostTarget.target;
    const atmosphere = readLocationCardAtmosphere(assetCards, target.locationCardId);
    const prefillPrompt = buildAtlasStudioPrefillPrompt(target, atmosphere, text.current);
    setAtlasLaunchBrief({
      requestId: atlasHostTarget.requestId,
      ...(target.locationCardId ? { locationCardId: target.locationCardId } : {}),
      ...(target.objectId ? { objectId: target.objectId } : {}),
      ...(target.objectTitle ? { objectTitle: target.objectTitle } : {}),
      ...(target.storyStateSummary ? { storyStateSummary: target.storyStateSummary } : {}),
      ...(target.asOfStoryTime !== undefined ? { asOfStoryTime: target.asOfStoryTime } : {}),
      intent: target.intent ?? 'generate-landmark',
      ...(atlasHostTarget.sourceMapId ? { sourceMapId: atlasHostTarget.sourceMapId } : {}),
      prefillPrompt,
    });
    patchComposerDraft(projectPath, {
      extraTags: prefillPrompt,
      intentText: prefillPrompt,
      ...(atmosphere ? { sceneAtmosphere: atmosphere } : {}),
      promptTab: 'prompt',
    });
    selectSubmode('compose');
    clearAtlasHostTarget?.(atlasHostTarget.requestId);
  }, [
    atlasHostTarget,
    projectPath,
    assetCards,
    clearAtlasHostTarget,
    patchComposerDraft,
    selectSubmode,
  ]);

  const doc = useNativeImageStudioDocument({
    projectPath,
    locale,
    isSandboxShowcase,
    isTestEnv,
    context,
    t,
  });

  const activeDetailAsset = useMemo<VisualAssetRecord | null>(() => {
    if (detailAssetId) {
      const fromSlice = visualAssets.find((a) => a.assetId === detailAssetId);
      if (fromSlice) return fromSlice;
      const fromView = doc.view?.media.find((m) => m.assetId === detailAssetId);
      if (fromView) {
        return {
          assetId: fromView.assetId,
          projectId,
          sha256: fromView.sha256,
          relativePath: fromView.relativePath,
          mimeType: fromView.mimeType,
          byteLength: 0,
          width: fromView.width,
          height: fromView.height,
          originKind: 'imported',
          parentAssetId: null,
          derivationKind: 'root',
          recipeId: null,
          stylePackId: null,
          sourceHash: null,
          rail: 'general',
          blurOverride: 'auto',
          metadataSource: 'none',
          deletedAt: null,
          createdAt: fromView.provenance.receivedAt,
          updatedAt: fromView.provenance.receivedAt,
        };
      }
    }
    return visualAssets[0] ?? null;
  }, [detailAssetId, visualAssets, doc.view?.media, projectId]);

  const sfwVisualAssets = useMemo(
    () =>
      visualAssets.filter(
        (asset) =>
          !asset.deletedAt && asset.blurOverride !== 'force_blur' && asset.rail !== 'adult_only',
      ),
    [visualAssets],
  );
  const resolveMediaPrivacy = useCallback(
    (
      mediaItem: { assetId?: string; relativePath?: string } | undefined,
      fallbackAsset: VisualAssetRecord | null,
    ) => {
      if (mediaItem) {
        const matched = visualAssets.find(
          (a) =>
            (mediaItem.assetId && a.assetId === mediaItem.assetId) ||
            (mediaItem.relativePath && a.relativePath === mediaItem.relativePath),
        );
        if (matched) return { rail: matched.rail, blurOverride: matched.blurOverride };
      }
      return {
        rail: fallbackAsset?.rail ?? 'general',
        blurOverride: fallbackAsset?.blurOverride ?? 'auto',
      };
    },
    [visualAssets],
  );
  const previewPool = sfwVisualAssets.length > 0 ? sfwVisualAssets : visualAssets;
  const previewBeforeAsset = previewPool[0] ?? null;
  const previewAfterAsset =
    previewPool.length > 1 ? previewPool[previewPool.length - 1] : previewBeforeAsset;
  const docFirstMedia = doc.view?.media[0];
  const docLastMedia =
    doc.view && doc.view.media.length > 1 ? doc.view.media[doc.view.media.length - 1] : undefined;
  const previewBeforeSrc = docFirstMedia
    ? mediaUrl(projectPath, docFirstMedia.relativePath)
    : previewBeforeAsset
      ? mediaUrl(projectPath, previewBeforeAsset.relativePath)
      : null;
  const previewAfterSrc = docLastMedia
    ? mediaUrl(projectPath, docLastMedia.relativePath)
    : previewAfterAsset
      ? mediaUrl(projectPath, previewAfterAsset.relativePath)
      : previewBeforeSrc;
  const beforePrivacy = resolveMediaPrivacy(docFirstMedia, previewBeforeAsset);
  const afterPrivacy = docLastMedia
    ? resolveMediaPrivacy(docLastMedia, previewAfterAsset)
    : previewAfterAsset
      ? { rail: previewAfterAsset.rail, blurOverride: previewAfterAsset.blurOverride }
      : beforePrivacy;
  const previewBeforeRail = beforePrivacy.rail;
  const previewBeforeBlurOverride = beforePrivacy.blurOverride;
  const previewAfterRail = afterPrivacy.rail;
  const previewAfterBlurOverride = afterPrivacy.blurOverride;

  const contextDetails = doc.view?.context ? (
    <div data-studio-context="true" className="vs-stack-sm">
      <dl className="vs-stack-sm">
        <dt className="vs-muted">{t('imageStudio.source')}</dt>
        <dd>{`${doc.view.context.sourceId} · ${doc.view.context.sourceRevision}`}</dd>
        <dt className="vs-muted">{t('imageStudio.horizonTimePov')}</dt>
        <dd>
          {[doc.view.context.horizon, doc.view.context.storyTime, doc.view.context.viewpoint]
            .map((value) => value ?? t('imageStudio.unknown'))
            .join(' / ')}
        </dd>
        <dt className="vs-muted">{t('imageStudio.returnTarget')}</dt>
        <dd>
          {doc.view.context.returnTarget.kind === 'asset-card'
            ? doc.view.context.returnTarget.cardId
            : doc.view.context.returnTarget.kind === 'scene'
              ? doc.view.context.returnTarget.sceneId
              : doc.view.context.returnTarget.kind}
        </dd>
      </dl>
      <p className="vs-muted">{t('imageStudio.notSent')}</p>
    </div>
  ) : null;

  const handleOpenDetailPane = useCallback(
    (assetId?: string) => {
      if (assetId) {
        setDetailAssetId(assetId);
        void selectVisualAsset?.(projectId, assetId);
      }
      setDetailOpen(true);
    },
    [projectId, selectVisualAsset],
  );

  const managedMediaSection =
    doc.view && doc.view.media.length > 0 ? (
      <ImageStudioManagedMediaGrid
        projectPath={projectPath}
        view={doc.view}
        busy={doc.busy}
        onBindMedia={(assetId, target) => doc.bindMedia(assetId, target)}
        onAddReference={(assetId) => void doc.addReference(assetId)}
        onOpenDetail={(assetId) => handleOpenDetailPane(assetId)}
        t={t}
      />
    ) : null;

  const handleReturnToAtlas = useMemo(
    () =>
      buildAtlasReturnHandler({
        atlasLaunchBrief,
        focusWorldMap,
        projectPath,
        returnLabel: t('imageStudio.title'),
      }),
    [atlasLaunchBrief, focusWorldMap, projectPath, t],
  );

  const handleOpenManagedOps = useCallback((handoff?: ComposerOperationHandoff) => {
    if (handoff) {
      setComposerHandoff(handoff);
      setComposeStopAnlas(handoff.stopAnlas);
    }
    setManagedOpsOpen(true);
  }, []);

  const handleLoadIntoComposerTab = useCallback(
    (payload: LoadIntoComposerTabPayload) => {
      loadIntoTab(projectPath, payload);
      selectSubmode('compose');
      setDetailOpen(false);
      setManagedOpsOpen(false);
    },
    [loadIntoTab, projectPath, selectSubmode],
  );

  const handleApplyExtractedDnaToComposer = useCallback(
    (dnaTags: readonly string[]) => {
      applyCharacterDnaToActiveTab(projectPath, dnaTags);
      selectSubmode('compose');
      setDetailOpen(false);
    },
    [applyCharacterDnaToActiveTab, projectPath, selectSubmode],
  );

  return (
    <section className="image-studio-host vs-host" data-testid="visual-studio-workbench">
      <ImageStudioTopBar
        workspaceTab={workspaceTab}
        onSelectWorkspaceTab={handleSelectWorkspaceTab}
        runningJobCount={runningJobCount}
        view={doc.view}
        busy={doc.busy}
        isSandboxShowcase={isSandboxShowcase}
        locale={locale}
        detailOpen={detailOpen}
        onToggleDetail={() => setDetailOpen((v) => !v)}
        contextOpen={contextOpen}
        onToggleContext={() => setContextOpen((v) => !v)}
        contextDetails={contextDetails}
        fileInputRef={input}
        onImportFile={(file) => void doc.importFile(file)}
        onSaveDraft={doc.saveCurrentDraft}
        onLoadLegacy={() => void doc.loadLegacy()}
        openSettingsSection={openSettingsSection}
        t={t}
      />
      <VisualStudioTrackScopeBar
        visible={dualTrackScope.isDualTrackHybrid}
        activeRail={allowedRail}
        selectedChapterId={dualTrackScope.selectedChapterId}
        chapters={novelChapters}
        onRailChange={dualTrackScope.setSelectedRail}
        onChapterChange={dualTrackScope.handleChapterChange}
        t={t}
      />

      <ImageStudioBanners
        projectPath={projectPath}
        isSandboxShowcase={isSandboxShowcase}
        atlasLaunchBrief={atlasLaunchBrief}
        onDismissAtlasBrief={() => setAtlasLaunchBrief(null)}
        onReturnToAtlas={handleReturnToAtlas}
        error={doc.error}
        retained={doc.retained}
        busy={doc.busy}
        onRecoverDraft={(draft) => void doc.recoverDraft(draft)}
        onDiscardDraft={doc.discardDraft}
        showLegacy={doc.showLegacy}
        legacy={doc.legacy}
        t={t}
      />

      <div className="vs-workspace-body closure-detail-host">
        <div
          className={`vs-main-scroll${workspaceTab === 'create' && activeCreateSubview === 'compose' ? ' vs-main-scroll--compose' : ''}`}
          ref={workspaceScrollRef}
          onClickCapture={
            isSandboxShowcase
              ? (event) => {
                  if (isSandboxBlockedStudioClick(event.target, sandboxBlockedLabels)) {
                    event.preventDefault();
                    event.stopPropagation();
                    notifySandboxReadonly(locale);
                  }
                }
              : undefined
          }
          onChangeCapture={
            isSandboxShowcase
              ? (event) => {
                  if (isSandboxBlockedStudioChange(event.target)) {
                    event.preventDefault();
                    event.stopPropagation();
                    notifySandboxReadonly(locale);
                  }
                }
              : undefined
          }
        >
          <ContentTransition transitionKey={workspaceTab} className="vs-stack">
            {workspaceTab === 'create' && (
              <ImageStudioCreateTab
                projectId={projectId}
                projectPath={projectPath}
                activeStudioRail={allowedRail}
                targetChapterId={dualTrackScope.selectedChapterId || undefined}
                activeSubview={activeCreateSubview}
                onSelectSubview={selectSubmode}
                managedOpsOpen={managedOpsOpen}
                onOpenManagedOps={handleOpenManagedOps}
                onCloseManagedOps={() => setManagedOpsOpen(false)}
                view={doc.view}
                modelConfig={modelConfig}
                busy={doc.busy}
                isSandboxShowcase={isSandboxShowcase}
                error={doc.error}
                previewBeforeSrc={previewBeforeSrc}
                previewAfterSrc={previewAfterSrc}
                previewBeforeRail={previewBeforeRail}
                previewBeforeBlurOverride={previewBeforeBlurOverride}
                previewAfterRail={previewAfterRail}
                previewAfterBlurOverride={previewAfterBlurOverride}
                restoredMetadata={restoredMetadata}
                composeStopAnlas={composeStopAnlas}
                onStopAnlasChange={setComposeStopAnlas}
                onOpenDetailPane={handleOpenDetailPane}
                onBindMedia={(assetId, target) => doc.bindMedia(assetId, target)}
                composerHandoff={composerHandoff}
                exportedMaskBase64={exportedMaskBase64}
                onExportMask={(maskBase64) => setExportedMaskBase64(maskBase64)}
                onClearExportedMask={() => setExportedMaskBase64(null)}
                deriveRequest={deriveRequest}
                onClearDeriveRequest={() => setDeriveRequest(null)}
                atlasLaunchBrief={atlasLaunchBrief}
                visualCompiledResult={visualCompiledResult}
                pendingSubmission={pendingSubmission}
                setPendingSubmission={setPendingSubmission}
                saveOperationDraft={doc.saveOperationDraft}
                publish={doc.publish}
                setBusy={doc.setBusy}
                openSourceContext={doc.openSourceContext}
                saveManagedReference={doc.saveManagedReference}
                openSettingsSection={openSettingsSection}
                onRefreshQueue={() => void refreshVisualOperationQueue?.(projectId)}
                onLoadIntoComposerTab={handleLoadIntoComposerTab}
                managedMediaSection={managedMediaSection}
                t={t}
              />
            )}

            {workspaceTab === 'batch' && (
              <BatchQueueWorkspace
                projectId={projectId}
                projectPath={projectPath}
                onSelectAssetForDetail={(assetId) => handleOpenDetailPane(assetId)}
                t={t}
              />
            )}

            {workspaceTab === 'publish' && (
              <div className="vs-stack" data-testid="vs-publish-workspace-container">
                <PublishBundleWorkspace
                  projectId={projectId}
                  projectPath={projectPath}
                  studioUses={doc.view?.uses}
                  t={t}
                />
                {(previewBeforeSrc || previewAfterSrc) && (
                  <div className="vs-publish-compare-card" data-testid="vs-publish-compare-section">
                    <VisualCompareSlider
                      beforeSrc={previewBeforeSrc}
                      afterSrc={previewAfterSrc}
                      beforeRail={previewBeforeRail}
                      beforeBlurOverride={previewBeforeBlurOverride}
                      afterRail={previewAfterRail}
                      afterBlurOverride={previewAfterBlurOverride}
                      t={t}
                    />
                  </div>
                )}
              </div>
            )}
          </ContentTransition>
        </div>

        <VisualDetailPane
          open={detailOpen}
          onClose={() => setDetailOpen(false)}
          projectPath={projectPath}
          asset={activeDetailAsset}
          detail={visualSelectedAssetDetail}
          availableTargets={
            doc.view?.usageTargets?.map((u) => ({ label: u.label, target: u.target })) ?? []
          }
          onAdoptTarget={(assetId, target) => doc.bindMedia(assetId, target)}
          onDeriveVariant={(assetId, kind) => {
            const matched = visualAssets.find((a) => a.assetId === assetId);
            const derivePrompt = defaultDerivePromptForKind(kind);
            setDeriveRequest({
              requestId: Date.now(),
              assetId,
              kind,
              ...(matched
                ? {
                    relativePath: matched.relativePath,
                    width: snapVisualDimensionToMultipleOf64(matched.width, 832),
                    height: snapVisualDimensionToMultipleOf64(matched.height, 1216),
                  }
                : {}),
            });
            patchComposerDraft(projectPath, {
              extraTags: derivePrompt,
              intentText: derivePrompt,
              baseImageAssetId: assetId,
              promptTab: 'refs',
              ...(kind === 'inpaint' ? { stageMode: 'sketch' } : {}),
            });
            selectSubmode('compose');
            setDetailOpen(false);
          }}
          onRestoreMetadataToComposer={(meta) => {
            setRestoredMetadata(meta);
            selectSubmode('compose');
          }}
          onLoadIntoComposerTab={handleLoadIntoComposerTab}
          onApplyExtractedDna={handleApplyExtractedDnaToComposer}
          onSaveSpoilerAnnotation={async (annotation: VisualSpoilerAnnotation) => {
            if (isSandboxShowcase) {
              notifySandboxReadonly(locale);
              return { ok: false, error: t('imageStudio.sandbox.readonlyBlockedError') };
            }
            const res = await invokeVisualAssetSaveSpoiler({
              projectId,
              assetId: annotation.assetId,
              stageLabel: annotation.stageLabel,
              publicDisguiseOnly: annotation.publicDisguiseOnly,
              blurOverride: annotation.blurOverride,
            });
            if (!res.ok || !res.data.ok) {
              return {
                ok: false,
                error: !res.ok
                  ? res.error
                  : res.data.error || t('imageStudio.workbench.detail.spoilerSaveFailed'),
              };
            }
            await refreshVisualAssets?.({ projectId, projectPath, allowedRail });
            await selectVisualAsset?.(projectId, annotation.assetId);
            return { ok: true };
          }}
          onToggleFavorite={async (assetId, favorite) => {
            if (isSandboxShowcase) {
              notifySandboxReadonly(locale);
              return { ok: false, error: t('imageStudio.sandbox.readonlyBlockedError') };
            }
            const res = await invokeVisualAssetFavorite({ projectId, assetId, favorite });
            if (!res.ok || !res.data.ok) {
              return { ok: false, error: !res.ok ? res.error : res.data.error };
            }
            await refreshVisualAssets?.({ projectId, projectPath, allowedRail });
            await selectVisualAsset?.(projectId, assetId);
            return { ok: true };
          }}
          onDeleteAsset={async (assetId) => {
            if (isSandboxShowcase) {
              notifySandboxReadonly(locale);
              return { ok: false, error: t('imageStudio.sandbox.readonlyBlockedError') };
            }
            const confirmed = await requestConfirm({
              title: t('imageStudio.workbench.batch.deleteDialogTitle'),
              message: t('imageStudio.workbench.batch.deleteDialogBody', { assetId }),
              variant: 'danger',
              confirmLabel: t('imageStudio.workbench.batch.deleteDialogConfirm'),
            });
            if (!confirmed) return { ok: true };
            const res = await invokeVisualAssetDelete({ projectId, assetId, projectPath });
            if (!res.ok || !res.data.ok) {
              return { ok: false, error: !res.ok ? res.error : res.data.error };
            }
            setDetailOpen(false);
            setDetailAssetId(null);
            await refreshVisualAssets?.({ projectId, projectPath, allowedRail });
            return { ok: true };
          }}
          t={t}
        />
      </div>
    </section>
  );
}
