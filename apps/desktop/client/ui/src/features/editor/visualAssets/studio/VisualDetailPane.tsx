import { useEffect, useRef, useState } from 'react';
import type { MediaUseTarget, VisualAssetRecord } from '@closure/shared-contracts';
import {
  extractNovelAiStealthPng,
  parsePngTextChunks,
  type NormalizedNovelAiMetadata,
  type PngTextParseResult,
  type StealthPngExtractionResult,
} from '@closure/shared-contracts/utils/novelAiStealthPng';
import {
  Badge,
  Button,
  Checkbox,
  Field,
  FluentIcon,
  Input,
  Select,
} from '../../../../shared/components/fluent';
import {
  DetailPane,
  type DetailPaneTab,
} from '../../../../shared/components/detail-pane/DetailPane';
import {
  visualStudioApi,
  type VisualAssetDetailResult,
} from '../../../../shared/api/visualStudioApi';
import { SafeVisualImage } from './SafeVisualImage';
import { studioMediaUrl } from './studioMediaUrl';
import {
  invokeVisualAssetSaveSpoiler,
  readVisualAssetMetadataRecord,
} from './visualStudioWave6Helpers';
import type { LoadIntoComposerTabPayload } from './visualStudioDraftStore';
import { AlertBanner, InlineNotice } from '../../../../shared/components/feedback';

export interface ParsedStealthInspection {
  readonly fileName: string;
  readonly pngText: PngTextParseResult;
  readonly stealth: StealthPngExtractionResult;
  readonly normalized: NormalizedNovelAiMetadata | null;
}

/**
 * Pure renderer-safe PNG & Stealth PNG metadata inspector powered directly by
 * `@closure/shared-contracts/utils/novelAiStealthPng`.
 */
export function inspectPngBytesForStudio(
  bytes: Uint8Array,
  fileName: string,
  rgbaPayload?: { readonly rgba: Uint8Array; readonly width: number; readonly height: number },
): ParsedStealthInspection {
  const pngText = parsePngTextChunks(bytes);
  const stealth: StealthPngExtractionResult = rgbaPayload
    ? extractNovelAiStealthPng(rgbaPayload.rgba, rgbaPayload.width, rgbaPayload.height)
    : { found: false };
  const normalized = stealth.normalized ?? pngText.normalized ?? null;
  return { fileName, pngText, stealth, normalized };
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64');
}

function localizeDetailEnum(
  t: (key: string, vars?: Record<string, string | number>) => string,
  group: 'originKind' | 'derivationKind' | 'metadataSource' | 'targetKind',
  raw: string,
): string {
  const key = `imageStudio.workbench.detail.${group}.${raw}`;
  const translated = t(key);
  return translated !== key ? translated : raw;
}

export interface VisualSpoilerAnnotation {
  readonly assetId: string;
  readonly stageLabel: string;
  readonly publicDisguiseOnly: boolean;
  readonly blurOverride: 'auto' | 'force_blur' | 'force_clear';
}

export type VisualDetailActionResult = { readonly ok: boolean; readonly error?: string } | void;

export interface VisualDetailPaneProps {
  open: boolean;
  onClose: () => void;
  projectPath: string;
  asset: VisualAssetRecord | null;
  detail?: VisualAssetDetailResult | null;
  availableTargets?: ReadonlyArray<{ readonly label: string; readonly target: MediaUseTarget }>;
  onAdoptTarget?: (assetId: string, target: MediaUseTarget) => Promise<void> | void;
  onDeriveVariant?: (assetId: string, kind: 'inpaint' | 'lighting_variant' | 'outpaint') => void;
  onRestoreMetadataToComposer?: (metadata: NormalizedNovelAiMetadata) => void;
  onLoadIntoComposerTab?: (payload: LoadIntoComposerTabPayload) => void;
  onApplyExtractedDna?: (dnaTags: readonly string[]) => void;
  onSaveSpoilerAnnotation?: (
    annotation: VisualSpoilerAnnotation,
  ) => Promise<VisualDetailActionResult> | VisualDetailActionResult;
  onToggleFavorite?: (
    assetId: string,
    favorite: boolean,
  ) => Promise<VisualDetailActionResult> | VisualDetailActionResult;
  onDeleteAsset?: (assetId: string) => Promise<VisualDetailActionResult> | VisualDetailActionResult;
  initialTab?: 'overview' | 'stealth' | 'spoiler';
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Tier-1 Lightweight Shared Detail Drawer (`VisualDetailPane`).
 * Exported for reuse across Visual Studio, Assets Hub, Setting Cards, Atlas, and Writing drawers.
 */
export function VisualDetailPane({
  open,
  onClose,
  projectPath,
  asset,
  detail,
  availableTargets = [],
  onAdoptTarget,
  onDeriveVariant,
  onRestoreMetadataToComposer,
  onLoadIntoComposerTab,
  onApplyExtractedDna,
  onSaveSpoilerAnnotation,
  onToggleFavorite,
  onDeleteAsset,
  initialTab = 'overview',
  t,
}: VisualDetailPaneProps) {
  const activeAsset =
    detail?.asset && (!asset || detail.asset.assetId === asset.assetId)
      ? detail.asset
      : (asset ?? detail?.asset ?? null);
  const activeDetail =
    detail && (!activeAsset || !detail.asset || detail.asset.assetId === activeAsset.assetId)
      ? detail
      : null;
  const activeAssetId = activeAsset?.assetId ?? null;
  const activeAssetBlurOverride: 'auto' | 'force_blur' | 'force_clear' =
    activeAsset?.blurOverride ?? 'auto';
  const activeAssetStageLabel = activeAsset?.spoilerStageLabel ?? '';
  const activeAssetPublicDisguise = Boolean(activeAsset?.spoilerPublicDisguiseOnly);
  const activeAssetFavorite = Boolean(activeAsset?.favorite);
  const activeAssetSyncKey = `${activeAssetId ?? ''}::${activeAssetBlurOverride}::${activeAssetStageLabel}::${activeAssetPublicDisguise ? '1' : '0'}`;

  const [width, setWidth] = useState(380);
  const [tab, setTab] = useState<'overview' | 'stealth' | 'spoiler'>(initialTab);
  const [selectedTargetKey, setSelectedTargetKey] = useState('');
  const [inspection, setInspection] = useState<ParsedStealthInspection | null>(null);
  const [inspectBusy, setInspectBusy] = useState(false);
  const [inspectError, setInspectError] = useState('');
  const [syncedAssetId, setSyncedAssetId] = useState(activeAssetId);
  const [syncedAssetKey, setSyncedAssetKey] = useState(activeAssetSyncKey);
  const [stageLabel, setStageLabel] = useState(activeAssetStageLabel);
  const [publicDisguiseOnly, setPublicDisguiseOnly] = useState(activeAssetPublicDisguise);
  const [blurOverride, setBlurOverride] = useState<'auto' | 'force_blur' | 'force_clear'>(
    activeAssetBlurOverride,
  );
  const [savedNotice, setSavedNotice] = useState('');
  const [saveError, setSaveError] = useState('');
  const [saveBusy, setSaveBusy] = useState(false);
  const [overviewBusy, setOverviewBusy] = useState(false);
  const [overviewError, setOverviewError] = useState('');
  const [dnaBusy, setDnaBusy] = useState(false);
  const [dnaError, setDnaError] = useState('');
  const [extractedDnaTags, setExtractedDnaTags] = useState<string[] | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setSyncedAssetId(activeAssetId);
    setSavedNotice('');
    setSaveError('');
    setOverviewError('');
    setDnaError('');
    setExtractedDnaTags(null);
  }, [activeAssetId]);

  useEffect(() => {
    setSyncedAssetKey(activeAssetSyncKey);
    setBlurOverride(activeAssetBlurOverride);
    setStageLabel(activeAssetStageLabel);
    setPublicDisguiseOnly(activeAssetPublicDisguise);
  }, [
    activeAssetId,
    activeAssetBlurOverride,
    activeAssetStageLabel,
    activeAssetPublicDisguise,
    activeAssetSyncKey,
  ]);

  const isSameAsset = syncedAssetId === activeAssetId;
  const isSynced = syncedAssetKey === activeAssetSyncKey;
  const effectiveStageLabel = isSynced ? stageLabel : activeAssetStageLabel;
  const effectivePublicDisguiseOnly = isSynced ? publicDisguiseOnly : activeAssetPublicDisguise;
  const effectiveBlurOverride: 'auto' | 'force_blur' | 'force_clear' = isSynced
    ? blurOverride
    : activeAssetBlurOverride;
  const effectiveSavedNotice = isSameAsset ? savedNotice : '';
  const effectiveSaveError = isSameAsset ? saveError : '';

  const tabs: ReadonlyArray<DetailPaneTab<'overview' | 'stealth' | 'spoiler'>> = [
    { value: 'overview', label: t('imageStudio.workbench.detail.tabOverview') },
    { value: 'stealth', label: t('imageStudio.workbench.detail.tabStealth') },
    { value: 'spoiler', label: t('imageStudio.workbench.detail.tabSpoiler') },
  ];

  const handleInspectFile = async (file: File) => {
    setInspectBusy(true);
    setInspectError('');
    try {
      const buf =
        typeof file.arrayBuffer === 'function' ? await file.arrayBuffer() : new ArrayBuffer(0);
      const bytes = new Uint8Array(buf);
      let result = inspectPngBytesForStudio(bytes, file.name);

      if (!result.normalized && visualStudioApi.hasBridge()) {
        const remote = await visualStudioApi.assetExtractMetadata({
          bytesBase64: uint8ToBase64(bytes),
        });
        if (remote.ok && remote.data.normalized) {
          result = {
            ...result,
            normalized: remote.data.normalized as NormalizedNovelAiMetadata,
          };
        }
      }
      setInspection(result);
    } catch (err) {
      setInspectError(err instanceof Error ? err.message : String(err));
    } finally {
      setInspectBusy(false);
    }
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const dropped = event.dataTransfer?.files?.[0];
    if (dropped) void handleInspectFile(dropped);
  };

  const handleSaveSpoilerClick = async () => {
    if (!activeAsset) return;
    const payload: VisualSpoilerAnnotation = {
      assetId: activeAsset.assetId,
      stageLabel: effectiveStageLabel.trim(),
      publicDisguiseOnly: effectivePublicDisguiseOnly,
      blurOverride: effectiveBlurOverride,
    };
    setSyncedAssetKey(activeAssetSyncKey);
    setSaveBusy(true);
    setSavedNotice('');
    setSaveError('');
    try {
      if (onSaveSpoilerAnnotation) {
        const res = await onSaveSpoilerAnnotation(payload);
        if (res && res.ok === false) {
          setSaveError(res.error || t('imageStudio.workbench.detail.spoilerSaveFailed'));
          return;
        }
        setSavedNotice(t('imageStudio.workbench.detail.saveAnnotation'));
        return;
      }

      // Direct Wave 5 IPC fallback when caller omitted callback
      const ipcRes = await invokeVisualAssetSaveSpoiler({
        projectId: activeAsset.projectId,
        assetId: payload.assetId,
        stageLabel: payload.stageLabel,
        publicDisguiseOnly: payload.publicDisguiseOnly,
        blurOverride: payload.blurOverride,
      });
      if (!ipcRes.ok || !ipcRes.data.ok) {
        setSaveError(
          !ipcRes.ok
            ? ipcRes.error
            : ipcRes.data.error || t('imageStudio.workbench.detail.spoilerSaveFailed'),
        );
        return;
      }
      setSavedNotice(t('imageStudio.workbench.detail.saveAnnotation'));
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaveBusy(false);
    }
  };

  const handleFavoriteClick = async () => {
    if (!activeAsset || !onToggleFavorite) return;
    setOverviewBusy(true);
    setOverviewError('');
    try {
      const res = await onToggleFavorite(activeAsset.assetId, !activeAssetFavorite);
      if (res && res.ok === false) {
        setOverviewError(
          res.error ||
            t('imageStudio.workbench.batch.favoriteFailed', { reason: t('imageStudio.unknown') }),
        );
      }
    } catch (err) {
      setOverviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setOverviewBusy(false);
    }
  };

  const handleDeleteClick = async () => {
    if (!activeAsset || !onDeleteAsset) return;
    setOverviewBusy(true);
    setOverviewError('');
    try {
      const res = await onDeleteAsset(activeAsset.assetId);
      if (res && res.ok === false) {
        setOverviewError(
          res.error ||
            t('imageStudio.workbench.batch.deleteFailed', { reason: t('imageStudio.unknown') }),
        );
      }
    } catch (err) {
      setOverviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setOverviewBusy(false);
    }
  };

  const imgSrc = activeAsset ? studioMediaUrl(projectPath, activeAsset.relativePath) : null;
  const chosenTarget = availableTargets.find(
    (entry) => JSON.stringify(entry.target) === selectedTargetKey,
  );
  const rawDetailMeta =
    activeDetail && 'metadata' in activeDetail
      ? (activeDetail as { metadata?: Record<string, unknown> | null }).metadata
      : null;
  const savedMeta: Record<string, unknown> = {
    ...(activeAsset ? readVisualAssetMetadataRecord(activeAsset) : {}),
    ...(rawDetailMeta && typeof rawDetailMeta === 'object' ? rawDetailMeta : {}),
  };
  const savedPositivePrompt =
    typeof savedMeta.prompt === 'string' && savedMeta.prompt.trim()
      ? savedMeta.prompt.trim()
      : typeof savedMeta.compiledPrompt === 'string' && savedMeta.compiledPrompt.trim()
        ? savedMeta.compiledPrompt.trim()
        : '';
  const savedNegativePrompt =
    typeof savedMeta.negativePrompt === 'string' && savedMeta.negativePrompt.trim()
      ? savedMeta.negativePrompt.trim()
      : undefined;
  const savedSteps =
    typeof savedMeta.steps === 'number' && Number.isFinite(savedMeta.steps)
      ? savedMeta.steps
      : undefined;
  const savedBranchId =
    typeof savedMeta.branchId === 'string' && savedMeta.branchId.trim()
      ? savedMeta.branchId.trim()
      : null;

  const handleReverseExtractDna = async () => {
    if (!activeAsset) return;
    setDnaBusy(true);
    setDnaError('');
    try {
      const res = await visualStudioApi.reverseExtractDna({
        filePath: activeAsset.relativePath,
        projectDir: projectPath,
      });
      if (!res.ok) {
        setDnaError(res.error || t('imageStudio.workbench.detail.reverseDnaFailed'));
        return;
      }
      setExtractedDnaTags(res.data.suggestedPermanentDnaTags ?? []);
    } catch (err) {
      setDnaError(
        err instanceof Error ? err.message : t('imageStudio.workbench.detail.reverseDnaFailed'),
      );
    } finally {
      setDnaBusy(false);
    }
  };

  return (
    <DetailPane
      open={open}
      onClose={onClose}
      label={t('imageStudio.workbench.detail.title')}
      closeLabel={t('imageStudio.workbench.detail.close')}
      resizeLabel={t('imageStudio.workbench.detail.resize')}
      width={width}
      onResize={(delta) => setWidth((w) => Math.max(320, Math.min(540, w + delta)))}
      title={
        <span>{activeAsset ? activeAsset.assetId : t('imageStudio.workbench.detail.title')}</span>
      }
      meta={
        activeAsset
          ? `${activeAsset.width}×${activeAsset.height} · ${localizeDetailEnum(t, 'originKind', activeAsset.originKind)}`
          : undefined
      }
      tabs={tabs}
      selectedTab={tab}
      onTabSelect={setTab}
      tabsLabel={t('imageStudio.workbench.detail.title')}
      data-testid="visual-detail-pane"
    >
      {tab === 'overview' && (
        <div className="vs-stack">
          {activeAsset ? (
            <>
              <SafeVisualImage
                key={activeAsset.assetId}
                src={imgSrc}
                alt={activeAsset.assetId}
                rail={activeAsset.rail}
                blurOverride={effectiveBlurOverride}
                scopeKey={activeAsset.assetId}
                t={t}
                testId="vs-detail-safe-image"
              />
              <div className="vs-row-between">
                <div className="vs-row">
                  <Badge appearance="tint" color="informative">
                    {localizeDetailEnum(t, 'derivationKind', activeAsset.derivationKind)}
                  </Badge>
                  {activeAsset.seed !== null && activeAsset.seed !== undefined && (
                    <span className="vs-pill">
                      {t('imageStudio.workbench.detail.paramSeed', { value: activeAsset.seed })}
                    </span>
                  )}
                  <span className="vs-pill vs-pill--codex">
                    {localizeDetailEnum(t, 'metadataSource', activeAsset.metadataSource)}
                  </span>
                </div>
                {(onToggleFavorite || onDeleteAsset) && (
                  <div className="vs-row">
                    {onToggleFavorite && (
                      <Button
                        size="small"
                        appearance={activeAssetFavorite ? 'secondary' : 'subtle'}
                        aria-pressed={activeAssetFavorite}
                        disabled={overviewBusy}
                        icon={<FluentIcon name="sparkle" filled={activeAssetFavorite} />}
                        data-testid="vs-detail-favorite-btn"
                        onClick={() => void handleFavoriteClick()}
                      >
                        {activeAssetFavorite
                          ? t('imageStudio.workbench.batch.favorited')
                          : t('imageStudio.workbench.batch.favorite')}
                      </Button>
                    )}
                    {onDeleteAsset && (
                      <Button
                        size="small"
                        appearance="subtle"
                        disabled={overviewBusy}
                        icon={<FluentIcon name="delete" />}
                        data-testid="vs-detail-delete-btn"
                        onClick={() => void handleDeleteClick()}
                      >
                        {t('imageStudio.workbench.batch.deleteAsset')}
                      </Button>
                    )}
                  </div>
                )}
              </div>

              {overviewError && (
                <AlertBanner intent="error" data-testid="vs-detail-overview-error">
                  {overviewError}
                </AlertBanner>
              )}

              {(savedPositivePrompt || onLoadIntoComposerTab || onApplyExtractedDna) && (
                <div className="vs-surface-subtle vs-stack-sm" data-testid="vs-detail-recipe-loop">
                  {savedPositivePrompt && (
                    <>
                      <strong className="vs-capsule-label">
                        {t('imageStudio.workbench.detail.savedRecipeTitle')}
                      </strong>
                      <pre className="vs-code-block">{savedPositivePrompt}</pre>
                    </>
                  )}
                  <div className="vs-row">
                    {onLoadIntoComposerTab && (
                      <>
                        <Button
                          size="small"
                          appearance="primary"
                          data-testid="vs-detail-load-tab-btn"
                          onClick={() =>
                            onLoadIntoComposerTab({
                              title: activeAsset.assetId,
                              prompt: savedPositivePrompt,
                              ...(savedNegativePrompt
                                ? { negativePrompt: savedNegativePrompt }
                                : {}),
                              sizeKey: `${activeAsset.width}x${activeAsset.height}`,
                              ...(savedSteps ? { steps: savedSteps } : {}),
                              stylePackId: activeAsset.stylePackId ?? null,
                              openNewTab: false,
                            })
                          }
                        >
                          {t('imageStudio.workbench.detail.loadToTabBtn')}
                        </Button>
                        <Button
                          size="small"
                          appearance="secondary"
                          icon={<FluentIcon name="branch" />}
                          data-testid="vs-detail-fork-tab-btn"
                          onClick={() =>
                            onLoadIntoComposerTab({
                              title: activeAsset.assetId,
                              prompt: savedPositivePrompt,
                              ...(savedNegativePrompt
                                ? { negativePrompt: savedNegativePrompt }
                                : {}),
                              sizeKey: `${activeAsset.width}x${activeAsset.height}`,
                              ...(savedSteps ? { steps: savedSteps } : {}),
                              parentAssetId: activeAsset.assetId,
                              branchId: savedBranchId,
                              stylePackId: activeAsset.stylePackId ?? null,
                              openNewTab: true,
                            })
                          }
                        >
                          {t('imageStudio.workbench.detail.forkToTabBtn')}
                        </Button>
                      </>
                    )}
                    <Button
                      size="small"
                      appearance="subtle"
                      disabled={dnaBusy}
                      icon={<FluentIcon name="sparkle" />}
                      data-testid="vs-detail-reverse-dna-btn"
                      onClick={() => void handleReverseExtractDna()}
                    >
                      {t('imageStudio.workbench.detail.reverseDnaBtn')}
                    </Button>
                  </div>
                  {dnaError && (
                    <AlertBanner intent="error" data-testid="vs-detail-reverse-dna-error">
                      {dnaError}
                    </AlertBanner>
                  )}
                  {extractedDnaTags !== null && (
                    <div className="vs-stack-sm" data-testid="vs-detail-reverse-dna-result">
                      {extractedDnaTags.length === 0 ? (
                        <p className="vs-muted">
                          {t('imageStudio.workbench.detail.reverseDnaEmpty')}
                        </p>
                      ) : (
                        <>
                          <div className="vs-row">
                            {extractedDnaTags.map((tag) => (
                              <span key={tag} className="vs-pill">
                                {tag}
                              </span>
                            ))}
                          </div>
                          {onApplyExtractedDna && (
                            <Button
                              size="small"
                              appearance="primary"
                              data-testid="vs-detail-apply-dna-btn"
                              onClick={() => onApplyExtractedDna(extractedDnaTags)}
                            >
                              {t('imageStudio.workbench.detail.reverseDnaApplyBtn')}
                            </Button>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {availableTargets.length > 0 && (
                <div className="vs-surface-subtle">
                  <Field label={t('imageStudio.workbench.detail.adoptTarget')}>
                    <Select
                      value={selectedTargetKey}
                      onChange={(event) => setSelectedTargetKey(event.target.value)}
                    >
                      <option value="">{t('imageStudio.operation.chooseUsageTarget')}</option>
                      {availableTargets.map((entry) => (
                        <option
                          key={JSON.stringify(entry.target)}
                          value={JSON.stringify(entry.target)}
                        >
                          {entry.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Button
                    appearance="primary"
                    size="small"
                    disabled={!chosenTarget}
                    onClick={() => {
                      if (chosenTarget && onAdoptTarget) {
                        void onAdoptTarget(activeAsset.assetId, chosenTarget.target);
                      }
                    }}
                  >
                    {t('imageStudio.workbench.detail.adoptCanon')}
                  </Button>
                </div>
              )}

              <div className="vs-surface-subtle">
                <strong className="vs-capsule-label">
                  {t('imageStudio.workbench.detail.deriveVariant')}
                </strong>
                <div className="vs-row">
                  <Button
                    size="small"
                    appearance="secondary"
                    data-testid="vs-derive-inpaint-btn"
                    onClick={() => onDeriveVariant?.(activeAsset.assetId, 'inpaint')}
                  >
                    {t('imageStudio.workbench.detail.deriveInpaint')}
                  </Button>
                  <Button
                    size="small"
                    appearance="secondary"
                    data-testid="vs-derive-lighting-btn"
                    onClick={() => onDeriveVariant?.(activeAsset.assetId, 'lighting_variant')}
                  >
                    {t('imageStudio.workbench.detail.deriveLighting')}
                  </Button>
                  <Button
                    size="small"
                    appearance="secondary"
                    data-testid="vs-derive-outpaint-btn"
                    onClick={() => onDeriveVariant?.(activeAsset.assetId, 'outpaint')}
                  >
                    {t('imageStudio.workbench.detail.deriveOutpaint')}
                  </Button>
                </div>
              </div>

              <div className="vs-surface-subtle">
                <strong className="vs-capsule-label">
                  {t('imageStudio.workbench.detail.backlinks')}
                </strong>
                {activeDetail?.backlinks?.length ? (
                  <div className="vs-stack-sm">
                    {activeDetail.backlinks.map((link) => (
                      <div key={link.useId} className="vs-row-between">
                        <span>{`${localizeDetailEnum(t, 'targetKind', link.targetKind)} · ${link.subjectId}`}</span>
                        <Badge size="small" appearance="outline">
                          {link.slot}
                        </Badge>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="vs-muted">{t('imageStudio.workbench.detail.noBacklinks')}</p>
                )}
              </div>

              {activeDetail?.derivationTree && (
                <div className="vs-surface-subtle">
                  <strong className="vs-capsule-label">
                    {t('imageStudio.workbench.detail.derivationChain')}
                  </strong>
                  <p className="vs-muted">
                    {`${activeDetail.derivationTree.ancestors.length} ↑ · ${activeDetail.derivationTree.descendants.length} ↓`}
                  </p>
                </div>
              )}
            </>
          ) : (
            <p className="vs-muted">{t('imageStudio.workbench.detail.noAsset')}</p>
          )}
        </div>
      )}

      {tab === 'stealth' && (
        <div className="vs-stack" data-testid="vs-stealth-png-panel">
          <div
            className="vs-drop-zone"
            onDragOver={(e) => e.preventDefault()}
            onDrop={handleDrop}
            onClick={() => fileInputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
          >
            <strong>{t('imageStudio.workbench.detail.stealthDropTitle')}</strong>
            <Button
              size="small"
              appearance="primary"
              disabled={inspectBusy}
              onClick={(e) => {
                e.stopPropagation();
                fileInputRef.current?.click();
              }}
            >
              {t('imageStudio.workbench.detail.stealthChooseFile')}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png"
              hidden
              data-testid="vs-stealth-file-input"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void handleInspectFile(file);
                event.target.value = '';
              }}
            />
          </div>

          {inspectError && <AlertBanner intent="error">{inspectError}</AlertBanner>}

          {inspection && (
            <div className="vs-surface-subtle" data-testid="vs-stealth-result">
              <div className="vs-row-between">
                <strong>{inspection.fileName}</strong>
                <span className={inspection.normalized ? 'vs-pill vs-pill--opus-free' : 'vs-pill'}>
                  {inspection.normalized
                    ? t('imageStudio.workbench.detail.stealthFound')
                    : t('imageStudio.workbench.detail.stealthNotFound')}
                </span>
              </div>

              {inspection.normalized && (
                <>
                  {inspection.normalized.prompt && (
                    <div className="vs-stack-sm">
                      <span className="vs-capsule-label">
                        {t('imageStudio.workbench.detail.promptPositive')}
                      </span>
                      <pre className="vs-code-block">{inspection.normalized.prompt}</pre>
                    </div>
                  )}
                  {inspection.normalized.negativePrompt && (
                    <div className="vs-stack-sm">
                      <span className="vs-capsule-label">
                        {t('imageStudio.workbench.detail.promptNegative')}
                      </span>
                      <pre className="vs-code-block">{inspection.normalized.negativePrompt}</pre>
                    </div>
                  )}
                  <div className="vs-row">
                    {inspection.normalized.width && inspection.normalized.height && (
                      <span className="vs-pill">{`${inspection.normalized.width}×${inspection.normalized.height}`}</span>
                    )}
                    {inspection.normalized.steps !== undefined && (
                      <span className="vs-pill">
                        {t('imageStudio.workbench.detail.paramSteps', {
                          value: inspection.normalized.steps,
                        })}
                      </span>
                    )}
                    {inspection.normalized.scale !== undefined && (
                      <span className="vs-pill">
                        {t('imageStudio.workbench.detail.paramCfg', {
                          value: inspection.normalized.scale,
                        })}
                      </span>
                    )}
                    {inspection.normalized.seed !== undefined && (
                      <span className="vs-pill">
                        {t('imageStudio.workbench.detail.paramSeed', {
                          value: inspection.normalized.seed,
                        })}
                      </span>
                    )}
                  </div>
                  <Button
                    appearance="primary"
                    size="small"
                    data-testid="vs-stealth-restore-btn"
                    onClick={() => onRestoreMetadataToComposer?.(inspection.normalized!)}
                  >
                    {t('imageStudio.workbench.detail.stealthRestore')}
                  </Button>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {tab === 'spoiler' && (
        <div className="vs-stack" data-testid="vs-spoiler-panel">
          <Field label={t('imageStudio.workbench.detail.spoilerStageLabel')}>
            <Input
              value={effectiveStageLabel}
              placeholder={t('imageStudio.workbench.detail.spoilerStagePlaceholder')}
              onChange={(_, data) => {
                setSyncedAssetKey(activeAssetSyncKey);
                setStageLabel(data.value);
              }}
            />
          </Field>
          <Checkbox
            checked={effectivePublicDisguiseOnly}
            label={t('imageStudio.workbench.detail.spoilerPublicMask')}
            onChange={(_, data) => {
              setSyncedAssetKey(activeAssetSyncKey);
              setPublicDisguiseOnly(data.checked === true);
            }}
          />
          <Field label={t('imageStudio.workbench.detail.spoilerBlurOverride')}>
            <Select
              value={effectiveBlurOverride}
              onChange={(event) => {
                const next = event.target.value;
                if (next === 'auto' || next === 'force_blur' || next === 'force_clear') {
                  setSyncedAssetKey(activeAssetSyncKey);
                  setBlurOverride(next);
                }
              }}
            >
              <option value="auto">{t('imageStudio.workbench.detail.blurAuto')}</option>
              <option value="force_blur">{t('imageStudio.workbench.detail.blurForceBlur')}</option>
              <option value="force_clear">
                {t('imageStudio.workbench.detail.blurForceClear')}
              </option>
            </Select>
          </Field>
          <Button
            appearance="primary"
            size="small"
            disabled={!activeAsset || saveBusy}
            data-testid="vs-spoiler-save-btn"
            onClick={() => void handleSaveSpoilerClick()}
          >
            {t('imageStudio.workbench.detail.saveAnnotation')}
          </Button>
          {effectiveSaveError && (
            <AlertBanner intent="error" data-testid="vs-spoiler-save-error">
              {effectiveSaveError}
            </AlertBanner>
          )}
          {effectiveSavedNotice && (
            <InlineNotice
              intent="neutral"
              compact
              animated={false}
              className="vs-muted"
              role="status"
              data-testid="vs-spoiler-save-status"
            >
              {effectiveSavedNotice}
            </InlineNotice>
          )}
        </div>
      )}
    </DetailPane>
  );
}
