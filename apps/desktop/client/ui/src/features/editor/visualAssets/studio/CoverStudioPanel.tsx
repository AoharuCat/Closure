import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BUILTIN_COVER_PLATFORM_SAFE_AREAS,
  COVER_ASPECT_RATIOS,
  COVER_ASPECT_RATIO_DIMENSIONS,
  type CoverAspectRatio,
  type CoverCompositionScheme,
  type CoverLayoutSpec,
  type CoverPlatformPreset,
  type CoverTitlePosition,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Checkbox,
  Field,
  Input,
  MessageBar,
  MessageBarBody,
  Select,
} from '../../../../shared/components/fluent';
import { PanelBody, PanelShell } from '../../../../shared/components/panel';
import {
  visualStudioApi,
  type CoverRenderCompositeResult,
} from '../../../../shared/api/visualStudioApi';
import { useAppStore } from '../../../../shared/store/appStore';
import { useVisualStudioStore } from '../../../../shared/store/visualStudioStore';
import { resolveProjectCoverUrl } from '../../../../shared/utils/projectCoverUrl';
import { isSandboxShowcaseMeta } from '../../../tour/sandboxGuard';
import { SafeVisualImage } from './SafeVisualImage';
import { studioMediaUrl } from './studioMediaUrl';
import {
  buildCoverCompiledPrompt,
  estimateVisualBatchAnlas,
  resolveProjectAllowedRail,
} from './visualStudioWave6Helpers';
import {
  readProjectVisualDraft,
  useVisualStudioDraftStore,
  type CoverKonvaLayoutDraft,
  type LoadIntoComposerTabPayload,
} from './visualStudioDraftStore';
import {
  COVER_FONT_FAMILIES,
  COVER_STAGE_BY_RATIO,
  CoverKonvaStage,
  resolveEffectiveTitleSafeZone,
  type CoverFontPreset,
} from './CoverKonvaStage';

export { COVER_FONT_FAMILIES };

export interface CoverStudioPanelProps {
  projectId: string;
  onEnqueuedCoverDraft?: () => void;
  onLoadIntoComposerTab?: (payload: LoadIntoComposerTabPayload) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

interface CoverStatusNotice {
  readonly intent: 'success' | 'error';
  readonly message: string;
}

const COVER_RENDERER_FONT_PRESET: Record<CoverFontPreset, string> = {
  xianxia: 'calligraphy',
  modern: 'sans',
  romance: 'serif',
};

function inferCoverFontPreset(genre?: string, tone?: string): CoverFontPreset {
  const combined = `${genre ?? ''} ${tone ?? ''}`.trim();
  if (/仙侠|玄幻|武侠|古风|古言|历史|奇幻|xianxia|wuxia|fantasy|historical/i.test(combined))
    return 'xianxia';
  if (/言情|恋爱|甜宠|纯爱|浪漫|romance/i.test(combined)) return 'romance';
  return 'modern';
}

function readFirstVolumeTitle(creativeFields: unknown): string {
  if (!creativeFields || typeof creativeFields !== 'object') return '';
  const outline = (creativeFields as { outline?: { phases?: unknown } }).outline;
  if (!outline || !Array.isArray(outline.phases)) return '';
  const first = outline.phases[0];
  return first &&
    typeof first === 'object' &&
    typeof (first as { title?: unknown }).title === 'string'
    ? (first as { title: string }).title.trim()
    : '';
}

export function CoverStudioPanel({
  projectId,
  onEnqueuedCoverDraft,
  onLoadIntoComposerTab,
  t,
}: CoverStudioPanelProps) {
  const currentProject = useAppStore((s) => s.currentProject);
  const creativeFields = useAppStore((s) => s.creativeFields);
  const visualAssets = useVisualStudioStore((s) => s.visualAssets);
  const stylePacks = useVisualStudioStore((s) => s.visualStylePacks);
  const theme = useAppStore((s) => s.theme);
  const blurShieldEnabled = useVisualStudioStore((s) => s.visualSafeBlurShieldEnabled);
  const writingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const authoritativeAllowAdult = useVisualStudioStore((s) => s.visualAuthoritativeAllowAdult);
  const loadVisualCoverSchemes = useVisualStudioStore((s) => s.loadVisualCoverSchemes);
  const refreshVisualOperationQueue = useVisualStudioStore((s) => s.refreshVisualOperationQueue);
  const refreshVisualAssets = useVisualStudioStore((s) => s.refreshVisualAssets);
  const selectVisualAsset = useVisualStudioStore((s) => s.selectVisualAsset);
  const projectPath = currentProject?.path ?? projectId;
  const isShowcaseSandbox = isSandboxShowcaseMeta(currentProject) || projectId === '00000';
  const allowedRail = useMemo(
    () =>
      resolveProjectAllowedRail(writingRulesByPath, currentProject?.path, authoritativeAllowAdult),
    [writingRulesByPath, currentProject?.path, authoritativeAllowAdult],
  );

  const activeBgAssets = useMemo(
    () => (visualAssets ?? []).filter((a) => a.deletedAt === null),
    [visualAssets],
  );

  const savedCoverDraft = useMemo(() => readProjectVisualDraft(projectPath).cover, [projectPath]);
  const patchCoverDraft = useVisualStudioDraftStore((s) => s.patchCoverDraft);

  const [selectedBgAssetId, setSelectedBgAssetIdState] = useState<string>(
    () => savedCoverDraft.selectedBgAssetId,
  );
  const selectedBgAsset = useMemo(
    () => activeBgAssets.find((a) => a.assetId === selectedBgAssetId) ?? null,
    [activeBgAssets, selectedBgAssetId],
  );
  const bgShielded = Boolean(
    selectedBgAsset &&
      (selectedBgAsset.blurOverride === 'force_blur' ||
        (selectedBgAsset.blurOverride !== 'force_clear' &&
          blurShieldEnabled &&
          selectedBgAsset.rail === 'adult_only')),
  );

  const coverUrl = useMemo(() => {
    if (selectedBgAsset && currentProject?.path)
      return studioMediaUrl(currentProject.path, selectedBgAsset.relativePath);
    return resolveProjectCoverUrl(currentProject?.path, currentProject?.coverImage);
  }, [selectedBgAsset, currentProject?.path, currentProject?.coverImage]);

  const [milestone, setMilestoneState] = useState<CoverLayoutSpec['milestone']>(
    () => savedCoverDraft.milestone,
  );
  const [scheme, setSchemeState] = useState<CoverCompositionScheme>(() => savedCoverDraft.scheme);
  const [renderMode, setRenderModeState] = useState<CoverLayoutSpec['titleRenderMode']>(
    () => savedCoverDraft.renderMode,
  );
  const [titlePosition, setTitlePositionState] = useState<CoverTitlePosition>(
    () => savedCoverDraft.titlePosition ?? 'top',
  );
  const [aspectRatio, setAspectRatioState] = useState<CoverAspectRatio>(
    () => savedCoverDraft.aspectRatio ?? '3:4',
  );
  const [selectedPlatform, setSelectedPlatformState] = useState<CoverPlatformPreset>(
    () => savedCoverDraft.selectedPlatform,
  );
  const [showSafeAreaOverlay, setShowSafeAreaOverlayState] = useState(
    () => savedCoverDraft.showSafeAreaOverlay,
  );
  const [titleText, setTitleTextState] = useState(
    () => savedCoverDraft.titleText ?? (currentProject?.name || ''),
  );
  const [authorText, setAuthorTextState] = useState(() => savedCoverDraft.authorText);
  const [subtitleText, setSubtitleTextState] = useState(
    () => savedCoverDraft.subtitleText ?? readFirstVolumeTitle(creativeFields),
  );
  const [fontPreset, setFontPresetState] = useState<CoverFontPreset>(
    () =>
      savedCoverDraft.fontPreset ??
      inferCoverFontPreset(currentProject?.genre, currentProject?.tone),
  );
  const [konvaLayout, setKonvaLayoutState] = useState<CoverKonvaLayoutDraft>(
    () => savedCoverDraft.layout,
  );
  const konvaLayoutRef = useRef<CoverKonvaLayoutDraft>(konvaLayout);
  konvaLayoutRef.current = konvaLayout;

  const activeDimensions =
    COVER_ASPECT_RATIO_DIMENSIONS[aspectRatio] ?? COVER_ASPECT_RATIO_DIMENSIONS['3:4'];
  const stageSize = COVER_STAGE_BY_RATIO[aspectRatio] ?? COVER_STAGE_BY_RATIO['3:4'];

  const setSelectedBgAssetId = (v: string) => {
    setSelectedBgAssetIdState(v);
    patchCoverDraft(projectPath, { selectedBgAssetId: v });
  };
  const setMilestone = (v: CoverLayoutSpec['milestone']) => {
    setMilestoneState(v);
    patchCoverDraft(projectPath, { milestone: v });
  };
  const setScheme = (v: CoverCompositionScheme) => {
    setSchemeState(v);
    patchCoverDraft(projectPath, { scheme: v });
  };
  const setRenderMode = (v: CoverLayoutSpec['titleRenderMode']) => {
    setRenderModeState(v);
    patchCoverDraft(projectPath, { renderMode: v });
  };
  const setTitlePosition = (v: CoverTitlePosition) => {
    setTitlePositionState(v);
    setKonvaLayoutState({});
    konvaLayoutRef.current = {};
    patchCoverDraft(projectPath, { titlePosition: v, layout: {} });
  };
  const setAspectRatio = (v: CoverAspectRatio) => {
    setAspectRatioState(v);
    const matchingPlatform = BUILTIN_COVER_PLATFORM_SAFE_AREAS.find((p) => p.aspectRatio === v);
    if (matchingPlatform && v === '9:16') {
      setSelectedPlatformState(matchingPlatform.platform);
      patchCoverDraft(projectPath, { aspectRatio: v, selectedPlatform: matchingPlatform.platform });
    } else {
      patchCoverDraft(projectPath, { aspectRatio: v });
    }
  };
  const setSelectedPlatform = (v: CoverPlatformPreset) => {
    setSelectedPlatformState(v);
    const spec = BUILTIN_COVER_PLATFORM_SAFE_AREAS.find((p) => p.platform === v);
    if (spec && (COVER_ASPECT_RATIOS as readonly string[]).includes(spec.aspectRatio)) {
      const nextRatio = spec.aspectRatio as CoverAspectRatio;
      setAspectRatioState(nextRatio);
      patchCoverDraft(projectPath, { selectedPlatform: v, aspectRatio: nextRatio });
    } else {
      patchCoverDraft(projectPath, { selectedPlatform: v });
    }
  };
  const setShowSafeAreaOverlay = (v: boolean) => {
    setShowSafeAreaOverlayState(v);
    patchCoverDraft(projectPath, { showSafeAreaOverlay: v });
  };
  const setTitleText = (v: string) => {
    setTitleTextState(v);
    patchCoverDraft(projectPath, { titleText: v });
  };
  const setAuthorText = (v: string) => {
    setAuthorTextState(v);
    patchCoverDraft(projectPath, { authorText: v });
  };
  const setSubtitleText = (v: string) => {
    setSubtitleTextState(v);
    patchCoverDraft(projectPath, { subtitleText: v });
  };
  const setFontPreset = (v: CoverFontPreset) => {
    setFontPresetState(v);
    patchCoverDraft(projectPath, { fontPreset: v });
  };
  const updateKonvaSlot = useCallback(
    (
      slot: 'title' | 'subtitle' | 'author',
      coords: NonNullable<CoverKonvaLayoutDraft['title']>,
    ) => {
      setKonvaLayoutState((prev) => {
        const next: CoverKonvaLayoutDraft = { ...prev, [slot]: coords };
        konvaLayoutRef.current = next;
        patchCoverDraft(projectPath, { layout: next });
        return next;
      });
    },
    [patchCoverDraft, projectPath],
  );
  const [coverImg, setCoverImg] = useState<HTMLImageElement | null>(null);
  const [statusNotice, setStatusNotice] = useState<CoverStatusNotice | null>(null);
  const [setAsProjectCover, setSetAsProjectCover] = useState(true);
  const [lastDualOutputs, setLastDualOutputs] = useState<NonNullable<
    CoverRenderCompositeResult['dualOutputs']
  > | null>(null);
  const [previewDualKind, setPreviewDualKind] = useState<'cleanBase' | 'titled' | null>(null);
  const [busy, setBusy] = useState(false);
  const effectiveSetAsProjectCover = !isShowcaseSandbox && setAsProjectCover;

  useEffect(() => {
    if (!coverUrl || bgShielded || typeof Image === 'undefined') {
      setCoverImg(null);
      return;
    }
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (!cancelled) setCoverImg(img);
    };
    img.onerror = () => {
      if (!cancelled) setCoverImg(null);
    };
    img.src = coverUrl;
    return () => {
      cancelled = true;
    };
  }, [coverUrl, bgShielded]);

  useEffect(() => {
    void loadVisualCoverSchemes?.({
      milestone,
      preferredPlatform: selectedPlatform,
      titleRenderMode: renderMode,
      titlePosition,
      aspectRatio,
      width: activeDimensions.width,
      height: activeDimensions.height,
    });
  }, [
    milestone,
    selectedPlatform,
    renderMode,
    titlePosition,
    aspectRatio,
    activeDimensions.width,
    activeDimensions.height,
    loadVisualCoverSchemes,
  ]);

  const handleRenderComposite = async () => {
    setBusy(true);
    setStatusNotice(null);
    setLastDualOutputs(null);
    setPreviewDualKind(null);
    try {
      const canvasW = stageSize.w;
      const canvasH = stageSize.h;
      const promptSpec = buildCoverCompiledPrompt({
        titleText,
        subtitleText,
        genre: currentProject?.genre,
        tone: currentProject?.tone,
        scheme,
        renderMode,
        titlePosition,
        aspectRatio,
        stylePacks: stylePacks ?? [],
      });
      const cost = estimateVisualBatchAnlas({
        engine: 'novelai_v5_full',
        width: activeDimensions.width,
        height: activeDimensions.height,
        steps: 28,
        sampleCount: 1,
      });
      const activeSpec =
        BUILTIN_COVER_PLATFORM_SAFE_AREAS.find((p) => p.platform === selectedPlatform) ??
        BUILTIN_COVER_PLATFORM_SAFE_AREAS[0];
      const effectiveSafe = resolveEffectiveTitleSafeZone(activeSpec, titlePosition);
      const safeTop = effectiveSafe.topRatio;
      const safeBottom = 1 - effectiveSafe.bottomRatio;
      const effectiveLayout: CoverKonvaLayoutDraft = {
        title: konvaLayoutRef.current.title ?? {
          xRatio: 22 / canvasW,
          yRatio:
            titlePosition === 'bottom'
              ? Math.max(safeTop + 0.02, safeBottom - 0.16)
              : safeTop + 12 / canvasH,
          widthRatio: Math.max(120, canvasW - 44) / canvasW,
          fontSizeRatio:
            (titleText.trim().length > 14 ? 17 : titleText.trim().length > 8 ? 21 : 24) / canvasW,
          align: 'center',
        },
        subtitle: konvaLayoutRef.current.subtitle ?? {
          xRatio: 24 / canvasW,
          yRatio:
            titlePosition === 'bottom'
              ? Math.min(0.88, safeBottom - 0.06)
              : Math.min(0.75, safeTop + 0.19),
          widthRatio: Math.max(110, canvasW - 48) / canvasW,
          fontSizeRatio: 13 / canvasW,
          align: 'center',
        },
        author: konvaLayoutRef.current.author ?? {
          xRatio: 24 / canvasW,
          yRatio:
            titlePosition === 'bottom'
              ? activeSpec.topOcclusionRatio + 0.03
              : Math.max(0.55, 1 - activeSpec.bottomOcclusionRatio - 34 / canvasH),
          widthRatio: Math.max(110, canvasW - 48) / canvasW,
          fontSizeRatio: 13 / canvasW,
          align: 'center',
        },
      };

      const renderPayload = {
        projectId,
        ...(currentProject?.path ? { projectPath: currentProject.path } : {}),
        milestone,
        preferredPlatform: selectedPlatform,
        titleRenderMode: renderMode,
        compositionScheme: scheme,
        titlePosition,
        aspectRatio,
        width: activeDimensions.width,
        height: activeDimensions.height,
        titleText,
        authorText,
        subtitleText,
        backgroundAssetId: selectedBgAssetId || null,
        fontPreset: COVER_RENDERER_FONT_PRESET[fontPreset],
        layout: effectiveLayout as Record<string, unknown>,
        compiledPrompt: promptSpec.compiledPrompt,
        negativePrompt: promptSpec.negativePrompt,
        estimatedAnlas: cost.estimatedAnlas,
        setAsProjectCover: effectiveSetAsProjectCover,
      };
      const res = await visualStudioApi.coverRenderComposite(
        renderPayload as Parameters<typeof visualStudioApi.coverRenderComposite>[0],
      );

      if (res.ok && res.data.ok === true) {
        const outWidth = res.data.width ?? res.data.coverSpec?.width ?? activeDimensions.width;
        const outHeight = res.data.height ?? res.data.coverSpec?.height ?? activeDimensions.height;
        const outPath = res.data.outputPath ?? res.data.relativePath ?? '';
        const syncedCoverRelPath =
          res.data.projectCoverUpdated && res.data.coverImageRelPath
            ? res.data.coverImageRelPath
            : null;
        if (syncedCoverRelPath) {
          const cur = useAppStore.getState().currentProject;
          if (cur && (cur.projectId === projectId || cur.path === currentProject?.path)) {
            useAppStore.setState({ currentProject: { ...cur, coverImage: syncedCoverRelPath } });
            const recents = useAppStore.getState().recentProjects;
            if (cur.path && Array.isArray(recents) && recents.some((p) => p.path === cur.path)) {
              useAppStore
                .getState()
                .replaceRecentProjects?.(
                  recents.map((p) =>
                    p.path === cur.path ? { ...p, coverImage: syncedCoverRelPath } : p,
                  ),
                );
            }
          }
        }
        if (res.data.dualOutputs) setLastDualOutputs(res.data.dualOutputs);
        setStatusNotice({
          intent: 'success',
          message: syncedCoverRelPath
            ? t('imageStudio.workbench.cover.exportCompositeCoverUpdated', {
                width: outWidth,
                height: outHeight,
                path: outPath || syncedCoverRelPath,
              })
            : outPath
              ? t('imageStudio.workbench.cover.exportCompositeSuccessWithPath', {
                  width: outWidth,
                  height: outHeight,
                  path: outPath,
                })
              : t('imageStudio.workbench.cover.exportCompositeSuccess', {
                  width: outWidth,
                  height: outHeight,
                }),
        });
        if (currentProject?.path) {
          await refreshVisualAssets?.({ projectId, projectPath: currentProject.path, allowedRail });
        }
        return;
      }

      const errReason = !res.ok
        ? res.error
        : res.data.error || t('imageStudio.workbench.cover.exportCompositeUnknownError');
      setStatusNotice({
        intent: 'error',
        message: t('imageStudio.workbench.cover.exportCompositeFailed', { reason: errReason }),
      });
    } catch (err) {
      setStatusNotice({
        intent: 'error',
        message: t('imageStudio.workbench.cover.exportCompositeFailed', {
          reason: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleEnqueueCoverDraft = async () => {
    setBusy(true);
    setStatusNotice(null);
    try {
      const promptSpec = buildCoverCompiledPrompt({
        titleText,
        subtitleText,
        genre: currentProject?.genre,
        tone: currentProject?.tone,
        scheme,
        renderMode,
        titlePosition,
        aspectRatio,
        stylePacks: stylePacks ?? [],
      });
      const cost = estimateVisualBatchAnlas({
        engine: 'novelai_v5_full',
        width: activeDimensions.width,
        height: activeDimensions.height,
        steps: 28,
        sampleCount: 1,
      });
      const res = await visualStudioApi.operationPropose({
        projectId,
        operationKind: 'cover_render',
        engine: 'novelai_v5_full',
        sourceOrigin: 'visual_director',
        title: `${titleText || t('imageStudio.workbench.director.classLabel.book_cover')} · ${milestone === 'volume_relay' ? subtitleText : t('imageStudio.workbench.director.classLabel.book_cover')}`,
        rationaleZh: `${scheme} · ${aspectRatio} (${activeDimensions.width}×${activeDimensions.height}) · ${titlePosition}`,
        targetSubjectKind: milestone === 'volume_relay' ? 'volume' : 'project',
        targetSubjectId: projectId,
        targetSlot: milestone === 'volume_relay' ? 'volume_cover' : 'cover',
        sampleCount: 1,
        maxImages: 3,
        estimatedAnlas: cost.estimatedAnlas,
        stopAnlas: 200,
        opusFreeEligible: cost.opusFreeEligible,
        width: activeDimensions.width,
        height: activeDimensions.height,
        steps: 28,
        cfgScale: 5.5,
        sampler: 'k_euler_ancestral',
        compiledPrompt: promptSpec.compiledPrompt,
        negativePrompt: promptSpec.negativePrompt,
      });
      if (!res.ok) {
        setStatusNotice({
          intent: 'error',
          message: t('imageStudio.workbench.batch.proposeFailed', {
            reason: res.error || t('imageStudio.unknown'),
          }),
        });
        return;
      }
      await refreshVisualOperationQueue?.(projectId);
      setStatusNotice({
        intent: 'success',
        message: t('imageStudio.workbench.director.enqueuedNotice'),
      });
      onEnqueuedCoverDraft?.();
    } catch (err) {
      setStatusNotice({
        intent: 'error',
        message: t('imageStudio.workbench.batch.proposeFailed', {
          reason: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleLoadCoverToTab = () => {
    if (!onLoadIntoComposerTab) return;
    const promptSpec = buildCoverCompiledPrompt({
      titleText,
      subtitleText,
      genre: currentProject?.genre,
      tone: currentProject?.tone,
      scheme,
      renderMode,
      titlePosition,
      aspectRatio,
      stylePacks: stylePacks ?? [],
    });
    const lockedPack = (stylePacks ?? []).find((p) => p.lockedForBook) ?? null;
    onLoadIntoComposerTab({
      title: titleText.trim() || t('imageStudio.workbench.director.classLabel.book_cover'),
      prompt: promptSpec.compiledPrompt,
      negativePrompt: promptSpec.negativePrompt,
      sizeKey: `${activeDimensions.width}x${activeDimensions.height}`,
      steps: 28,
      engine: 'novelai_v5_full',
      stylePackId: lockedPack?.packId ?? null,
      openNewTab: true,
    });
  };

  const activeDualPreview =
    previewDualKind && lastDualOutputs ? lastDualOutputs[previewDualKind] : null;
  const activeDualPreviewUrl = activeDualPreview
    ? currentProject?.path && activeDualPreview.relativePath
      ? studioMediaUrl(currentProject.path, activeDualPreview.relativePath)
      : resolveProjectCoverUrl(currentProject?.path, activeDualPreview.outputPath)
    : null;

  return (
    <PanelShell
      surface="layer"
      fill={false}
      className="vs-surface-card vs-cover-shell"
      data-testid="cover-studio-panel"
    >
      <PanelBody className="vs-stack vs-cover-panel-body">
        <div className="vs-section-head">
          <div className="vs-cover-head-main">
            <h2 className="vs-section-title">{t('imageStudio.workbench.director.coverTitle')}</h2>
            <span className="vs-pill" data-testid="vs-cover-size-pill">
              {`${aspectRatio} · ${activeDimensions.width}×${activeDimensions.height}`}
            </span>
          </div>
          <div className="vs-row vs-compact-row">
            <Checkbox
              checked={effectiveSetAsProjectCover}
              disabled={busy || isShowcaseSandbox}
              data-testid="vs-cover-set-project-cover-checkbox"
              label={t('imageStudio.workbench.cover.setAsProjectCover')}
              title={
                isShowcaseSandbox
                  ? t('imageStudio.workbench.cover.setAsProjectCoverSandboxDisabled')
                  : undefined
              }
              onChange={(_, data) => setSetAsProjectCover(data.checked === true)}
            />
            {onLoadIntoComposerTab && (
              <Button
                size="small"
                appearance="subtle"
                disabled={busy}
                data-testid="vs-cover-load-tab-btn"
                onClick={handleLoadCoverToTab}
              >
                {t('imageStudio.workbench.cover.loadToTabBtn')}
              </Button>
            )}
            <Button
              size="small"
              appearance="secondary"
              disabled={busy}
              data-testid="vs-cover-export-composite-btn"
              onClick={() => void handleRenderComposite()}
            >
              {t('imageStudio.workbench.cover.exportComposite')}
            </Button>
            <Button
              size="small"
              appearance="primary"
              disabled={busy}
              data-testid="vs-cover-enqueue-draft-btn"
              onClick={() => void handleEnqueueCoverDraft()}
            >
              {t('imageStudio.workbench.cover.enqueueCoverDraft')}
            </Button>
          </div>
        </div>

        {statusNotice && (
          <MessageBar
            intent={statusNotice.intent}
            data-testid="vs-cover-status-notice"
            data-status-intent={statusNotice.intent}
          >
            <MessageBarBody>{statusNotice.message}</MessageBarBody>
          </MessageBar>
        )}

        {lastDualOutputs && (
          <div className="vs-surface-subtle vs-stack-sm" data-testid="vs-cover-dual-outputs">
            <div className="vs-row">
              <Badge size="small" appearance="tint" color="success">
                {t('imageStudio.workbench.cover.dualOutputsSavedBadge')}
              </Badge>
              <strong className="vs-capsule-label">
                {t('imageStudio.workbench.cover.dualOutputsSavedTitle')}
              </strong>
            </div>
            {(
              [
                [
                  'cleanBase',
                  'vs-cover-dual-clean-base',
                  'vs-cover-dual-preview-clean-base',
                  'imageStudio.workbench.cover.dualCleanBaseLabel',
                  lastDualOutputs.cleanBase,
                ],
                [
                  'titled',
                  'vs-cover-dual-titled',
                  'vs-cover-dual-preview-titled',
                  'imageStudio.workbench.cover.dualTitledLabel',
                  lastDualOutputs.titled,
                ],
              ] as const
            ).map(([kind, rowTestId, btnTestId, labelKey, item]) => (
              <div key={kind} className="vs-row-between" data-testid={rowTestId}>
                <div className="vs-stack-sm vs-flex-grow">
                  <strong className="vs-capsule-label">{t(labelKey)}</strong>
                  <span className="vs-muted">{item.relativePath || item.outputPath}</span>
                </div>
                <Button
                  size="small"
                  appearance={previewDualKind === kind ? 'primary' : 'subtle'}
                  aria-pressed={previewDualKind === kind}
                  data-testid={btnTestId}
                  onClick={() => {
                    const next = previewDualKind === kind ? null : kind;
                    setPreviewDualKind(next);
                    if (next && item.assetId) void selectVisualAsset?.(projectId, item.assetId);
                  }}
                >
                  {t(
                    previewDualKind === kind
                      ? 'imageStudio.workbench.cover.dualPreviewHideBtn'
                      : 'imageStudio.workbench.cover.dualPreviewBtn',
                  )}
                </Button>
              </div>
            ))}
            {activeDualPreview && activeDualPreviewUrl && (
              <SafeVisualImage
                src={activeDualPreviewUrl}
                alt={t(
                  previewDualKind === 'cleanBase'
                    ? 'imageStudio.workbench.cover.dualCleanBaseLabel'
                    : 'imageStudio.workbench.cover.dualTitledLabel',
                )}
                rail={selectedBgAsset?.rail ?? 'general'}
                blurOverride={selectedBgAsset?.blurOverride ?? 'auto'}
                scopeKey={`cover-dual-${previewDualKind}-${activeDualPreview.assetId || activeDualPreview.outputPath}`}
                t={t}
                testId="vs-cover-dual-preview-image"
              />
            )}
          </div>
        )}

        <div className="vs-split-grid">
          <div className="vs-stack vs-cover-left-col">
            <div className="vs-cover-controls-stack">
              <div className="vs-two-col">
                <Field label={t('imageStudio.workbench.cover.milestoneLabel')}>
                  <Select
                    value={milestone}
                    onChange={(event) =>
                      setMilestone(event.target.value as CoverLayoutSpec['milestone'])
                    }
                  >
                    <option value="milestone_a_concept">
                      {t('imageStudio.workbench.cover.milestoneA')}
                    </option>
                    <option value="milestone_b_launch_final">
                      {t('imageStudio.workbench.cover.milestoneB')}
                    </option>
                    <option value="volume_relay">
                      {t('imageStudio.workbench.cover.milestoneVolume')}
                    </option>
                  </Select>
                </Field>

                <Field label={t('imageStudio.workbench.cover.renderModeLabel')}>
                  <Select
                    value={renderMode}
                    onChange={(event) =>
                      setRenderMode(event.target.value as CoverLayoutSpec['titleRenderMode'])
                    }
                  >
                    <option value="konva_vector_overlay_no_text">
                      {t('imageStudio.workbench.cover.renderModeKonva')}
                    </option>
                    <option value="nai_v5_native_text">
                      {t('imageStudio.workbench.cover.renderModeNative')}
                    </option>
                  </Select>
                </Field>
              </div>

              <div className="vs-two-col">
                <Field label={t('imageStudio.workbench.cover.aspectRatioLabel')}>
                  <Select
                    value={aspectRatio}
                    data-testid="vs-cover-aspect-select"
                    onChange={(event) => {
                      const next = event.target.value as CoverAspectRatio;
                      if ((COVER_ASPECT_RATIOS as readonly string[]).includes(next)) {
                        setAspectRatio(next);
                      }
                    }}
                  >
                    {COVER_ASPECT_RATIOS.map((ratio) => (
                      <option key={ratio} value={ratio}>
                        {t(`imageStudio.workbench.cover.aspectRatioOption.${ratio}`)}
                      </option>
                    ))}
                  </Select>
                </Field>

                <Field label={t('imageStudio.workbench.cover.titlePositionLabel')}>
                  <div
                    className="vs-filter-row"
                    role="group"
                    aria-label={t('imageStudio.workbench.cover.titlePositionLabel')}
                  >
                    <Button
                      size="small"
                      appearance={titlePosition === 'top' ? 'primary' : 'subtle'}
                      aria-pressed={titlePosition === 'top'}
                      data-testid="vs-cover-title-pos-top"
                      onClick={() => setTitlePosition('top')}
                    >
                      {t('imageStudio.workbench.cover.titlePositionTop')}
                    </Button>
                    <Button
                      size="small"
                      appearance={titlePosition === 'bottom' ? 'primary' : 'subtle'}
                      aria-pressed={titlePosition === 'bottom'}
                      data-testid="vs-cover-title-pos-bottom"
                      onClick={() => setTitlePosition('bottom')}
                    >
                      {t('imageStudio.workbench.cover.titlePositionBottom')}
                    </Button>
                  </div>
                </Field>
              </div>

              {activeBgAssets.length > 0 && (
                <Field label={t('imageStudio.workbench.cover.backgroundAssetLabel')}>
                  <Select
                    value={selectedBgAssetId}
                    data-testid="vs-cover-bg-select"
                    onChange={(event) => setSelectedBgAssetId(event.target.value)}
                  >
                    <option value="">{t('imageStudio.workbench.cover.backgroundAssetNone')}</option>
                    {activeBgAssets.map((asset) => (
                      <option key={asset.assetId} value={asset.assetId}>
                        {`${asset.assetId} (${asset.width}×${asset.height})`}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
            </div>

            <div className="vs-stack-sm">
              <strong className="vs-capsule-label">
                {t('imageStudio.workbench.cover.schemeTitle')}
              </strong>
              <div className="vs-filter-row">
                {(
                  [
                    ['single_focal_thumbnail_punch', 'imageStudio.workbench.cover.schemeSingle'],
                    ['world_mood_silhouette', 'imageStudio.workbench.cover.schemeWorld'],
                    ['dual_fate_tension', 'imageStudio.workbench.cover.schemeDual'],
                  ] as const
                ).map(([schemeKey, labelKey]) => (
                  <Button
                    key={schemeKey}
                    size="small"
                    appearance={scheme === schemeKey ? 'primary' : 'subtle'}
                    aria-pressed={scheme === schemeKey}
                    onClick={() => setScheme(schemeKey)}
                  >
                    {t(labelKey)}
                  </Button>
                ))}
              </div>
            </div>

            {/* 3-Platform 100px Live Thumbnail Safe-Area Inspection */}
            <div
              className="vs-surface-subtle vs-cover-safearea-box"
              data-testid="vs-cover-safearea-thumbs"
            >
              <div className="vs-row-between">
                <strong className="vs-capsule-label">
                  {t('imageStudio.workbench.cover.safeAreaTitle')}
                </strong>
                <Checkbox
                  checked={showSafeAreaOverlay}
                  label={t('imageStudio.workbench.cover.safeAreaOverlayToggle')}
                  onChange={(_, data) => setShowSafeAreaOverlay(data.checked === true)}
                />
              </div>

              <div className="vs-cover-thumbs-row">
                {BUILTIN_COVER_PLATFORM_SAFE_AREAS.map((spec) => {
                  const isB6 = spec.platform === 'light_novel_b6';
                  const isVertical916 = spec.platform === 'vertical_webnovel_9_16';
                  const active = selectedPlatform === spec.platform;
                  const safeZone = resolveEffectiveTitleSafeZone(spec, titlePosition);
                  return (
                    <div key={spec.platform} className="vs-cover-thumb-card">
                      <div className="vs-cover-thumb-stage">
                        <button
                          type="button"
                          className={[
                            'vs-cover-thumb-frame',
                            isB6 ? 'vs-cover-thumb-frame--b6' : '',
                            isVertical916 ? 'vs-cover-thumb-frame--9-16' : '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                          data-cover-thumb-platform={spec.platform}
                          data-thumbnail-check-px={spec.thumbnailCheckPx}
                          aria-pressed={active}
                          onClick={() => setSelectedPlatform(spec.platform)}
                        >
                          {coverUrl &&
                            (bgShielded ? (
                              <span
                                className="vs-cover-thumb-bg vs-safe-image__shield"
                                data-safe-visual-shield="blurred"
                                aria-hidden="true"
                              />
                            ) : (
                              <SafeVisualImage
                                src={coverUrl}
                                alt=""
                                rail={selectedBgAsset?.rail ?? 'general'}
                                blurOverride={selectedBgAsset?.blurOverride ?? 'auto'}
                                scopeKey={`${selectedBgAssetId || 'project-cover'}-${spec.platform}`}
                                className="vs-cover-thumb-bg"
                                imgClassName="vs-cover-thumb-bg"
                                t={t}
                              />
                            ))}
                          {showSafeAreaOverlay && (
                            <>
                              <span
                                className="vs-cover-occlusion-top"
                                style={{ height: `${Math.round(spec.topOcclusionRatio * 100)}%` }}
                              />
                              <span
                                className="vs-cover-occlusion-bottom"
                                style={{
                                  height: `${Math.round(spec.bottomOcclusionRatio * 100)}%`,
                                }}
                              />
                              <span
                                className="vs-cover-safe-box"
                                style={{
                                  top: `${Math.round(safeZone.topRatio * 100)}%`,
                                  bottom: `${Math.round(safeZone.bottomRatio * 100)}%`,
                                  left: `${Math.round(safeZone.leftRatio * 100)}%`,
                                  right: `${Math.round(safeZone.rightRatio * 100)}%`,
                                }}
                              />
                              {spec.spineCenterXRatio !== undefined && (
                                <span className="vs-cover-spine-line" />
                              )}
                            </>
                          )}
                          <span
                            className="vs-cover-thumb-title-zone"
                            data-cover-thumb-title-zone={spec.platform}
                            style={{
                              top: `${Math.round(safeZone.topRatio * 100)}%`,
                              bottom: `${Math.round(safeZone.bottomRatio * 100)}%`,
                              left: `${Math.round(safeZone.leftRatio * 100)}%`,
                              right: `${Math.round(safeZone.rightRatio * 100)}%`,
                            }}
                          >
                            <span className="vs-cover-thumb-title">{titleText}</span>
                          </span>
                        </button>
                      </div>
                      <span className="vs-muted vs-cover-thumb-caption">
                        {`${t(`imageStudio.workbench.cover.platform.${spec.platform}`)} (${spec.thumbnailCheckPx}px)`}
                      </span>
                    </div>
                  );
                })}
              </div>

              {showSafeAreaOverlay && (
                <div className="vs-cover-legend">
                  <span className="vs-cover-legend-item">
                    <span className="vs-cover-legend-swatch vs-cover-legend-swatch--safe" />
                    {t('imageStudio.workbench.cover.legendSafeZone')}
                  </span>
                  <span className="vs-cover-legend-item">
                    <span className="vs-cover-legend-swatch vs-cover-legend-swatch--mask" />
                    {t('imageStudio.workbench.cover.legendOcclusion')}
                  </span>
                  <span className="vs-cover-legend-item">
                    <span className="vs-cover-legend-swatch vs-cover-legend-swatch--spine" />
                    {t('imageStudio.workbench.cover.legendSpine')}
                  </span>
                </div>
              )}
            </div>
          </div>

          <div className="vs-stack">
            <div className="vs-two-col">
              <Field label={t('imageStudio.workbench.cover.bookTitleLabel')}>
                <Input
                  value={titleText}
                  placeholder={t('imageStudio.workbench.cover.bookTitlePlaceholder')}
                  onChange={(_, data) => setTitleText(data.value)}
                />
              </Field>
              <Field label={t('imageStudio.workbench.cover.authorNameLabel')}>
                <Input
                  value={authorText}
                  placeholder={t('imageStudio.workbench.cover.authorPlaceholder')}
                  onChange={(_, data) => setAuthorText(data.value)}
                />
              </Field>
            </div>
            <div className="vs-two-col">
              <Field label={t('imageStudio.workbench.cover.volumeNameLabel')}>
                <Input
                  value={subtitleText}
                  placeholder={t('imageStudio.workbench.cover.volumePlaceholder')}
                  onChange={(_, data) => setSubtitleText(data.value)}
                />
              </Field>
              <Field label={t('imageStudio.workbench.cover.fontStyleLabel')}>
                <Select
                  value={fontPreset}
                  onChange={(event) => setFontPreset(event.target.value as CoverFontPreset)}
                >
                  <option value="xianxia">{t('imageStudio.workbench.cover.fontXianxia')}</option>
                  <option value="modern">{t('imageStudio.workbench.cover.fontModern')}</option>
                  <option value="romance">{t('imageStudio.workbench.cover.fontRomance')}</option>
                </Select>
              </Field>
            </div>

            <CoverKonvaStage
              stageSize={stageSize}
              coverImg={coverImg}
              coverUrl={coverUrl}
              bgShielded={bgShielded}
              selectedBgAsset={selectedBgAsset}
              selectedBgAssetId={selectedBgAssetId}
              selectedPlatform={selectedPlatform}
              titlePosition={titlePosition}
              showSafeAreaOverlay={showSafeAreaOverlay}
              renderMode={renderMode}
              fontPreset={fontPreset}
              titleText={titleText}
              authorText={authorText}
              subtitleText={subtitleText}
              theme={theme}
              konvaLayout={konvaLayout}
              onUpdateSlot={updateKonvaSlot}
              t={t}
            />
          </div>
        </div>
      </PanelBody>
    </PanelShell>
  );
}
