import { useMemo, useState } from 'react';
import type { MediaUseTarget, VisualAssetRecord } from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Combobox,
  DangerButton,
  Field,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  Option,
  Spinner,
  Textarea,
  Tooltip,
} from '../../shared/components/fluent';
import { DetailPane, createDetailPaneStore } from '../../shared/components/detail-pane';
import { CopyIconButton } from '../../shared/components/motion';
import { isMacPlatform } from '../../shared/platform/macosShortcuts';
import type {
  VisualAssetDetailResult,
  VisualAssetUseRecord,
  VisualExtractedMetadataResult,
} from '../../shared/api/visualStudioApi';
import type { UnifiedVisualAsset } from './assetClustering';

export const assetsDetailPaneStore = createDetailPaneStore<'all'>({
  tabs: ['all'],
  defaultTab: 'all',
  width: { default: 396, min: 320, max: 560 },
});

function formatBytes(byteLength: number | undefined): string {
  if (!byteLength || byteLength <= 0) return '—';
  if (byteLength < 1024) return `${byteLength} B`;
  if (byteLength < 1024 * 1024) return `${(byteLength / 1024).toFixed(1)} KB`;
  return `${(byteLength / (1024 * 1024)).toFixed(2)} MB`;
}

function backlinkKindI18nKey(kind: MediaUseTarget['kind']): string {
  switch (kind) {
    case 'project-cover':
      return 'assets.backlinkKindProjectCover';
    case 'volume-cover':
      return 'assets.backlinkKindVolumeCover';
    case 'character-avatar':
      return 'assets.backlinkKindCharacterAvatar';
    case 'character-identity-sheet':
      return 'assets.backlinkKindCharacterIdentitySheet';
    case 'character-portrait':
      return 'assets.backlinkKindCharacterPortrait';
    case 'character-stage-portrait':
      return 'assets.backlinkKindCharacterStagePortrait';
    case 'character-disguise-portrait':
      return 'assets.backlinkKindCharacterDisguisePortrait';
    case 'card-visual':
      return 'assets.backlinkKindCardVisual';
    case 'scene-illustration':
      return 'assets.backlinkKindSceneIllustration';
    case 'chapter-passage-illustration':
      return 'assets.backlinkKindChapterPassage';
    case 'atlas-base-image':
      return 'assets.backlinkKindAtlasBase';
    case 'atlas-landmark-visual':
      return 'assets.backlinkKindAtlasLandmark';
    case 'world-sim-event':
      return 'assets.backlinkKindWorldSimEvent';
    default:
      return 'assets.backlinkKindCardVisual';
  }
}

function derivationKindI18nKey(kind: VisualAssetRecord['derivationKind'] | undefined): string {
  switch (kind) {
    case 'variant':
      return 'assets.lineageKindVariant';
    case 'inpaint':
      return 'assets.lineageKindInpaint';
    case 'outpaint':
      return 'assets.lineageKindOutpaint';
    case 'director_op':
      return 'assets.lineageKindDirectorOp';
    case 'upscale':
      return 'assets.lineageKindUpscale';
    case 'enhance':
      return 'assets.lineageKindEnhance';
    case 'sketch_to_map':
      return 'assets.lineageKindSketchToMap';
    case 'lighting_variant':
      return 'assets.lineageKindLightingVariant';
    case 'metadata_wipe':
      return 'assets.lineageKindMetadataWipe';
    default:
      return 'assets.lineageKindRoot';
  }
}

function metadataSourceI18nKey(source: VisualAssetRecord['metadataSource'] | undefined): string {
  switch (source) {
    case 'png_text':
      return 'assets.dedupMetaPngText';
    case 'png_itxt':
      return 'assets.dedupMetaPngItxt';
    case 'stealth_pnginfo':
      return 'assets.dedupMetaStealthInfo';
    case 'stealth_pngcomp':
      return 'assets.dedupMetaStealthComp';
    case 'exif':
      return 'assets.dedupMetaExif';
    case 'recipe':
      return 'assets.dedupMetaRecipe';
    default:
      return 'assets.dedupMetaNone';
  }
}

function formatBacklinkSubMeta(
  rawId: string,
  kind: 'stage' | 'persona',
  t?: (key: string) => string,
): string {
  const trimmed = rawId.trim();
  if (/^(?:stage|persona|phase|disguise)[-_][a-z0-9_-]+$/i.test(trimmed)) {
    const key =
      kind === 'stage' ? 'assets.backlinkStageFallback' : 'assets.backlinkPersonaFallback';
    const translated = t?.(key);
    if (translated && translated !== key) return translated;
    return kind === 'stage' ? '阶段版本' : '伪装身份';
  }
  return trimmed;
}

export interface AssetsDetailPaneProps {
  readonly asset: UnifiedVisualAsset;
  readonly allAssets: readonly UnifiedVisualAsset[];
  readonly shaDuplicateCount?: number;
  readonly detail: VisualAssetDetailResult | null;
  readonly detailLoading: boolean;
  readonly detailError: string | null;
  readonly editName: string;
  readonly editGroup: string;
  readonly editSummary: string;
  readonly groupOptions: readonly string[];
  readonly linkedLandmark: { id: string; label: string } | null;
  readonly atlasActionBusy: boolean;
  readonly hasProjectPath: boolean;
  readonly blurShieldActive: boolean;
  readonly extractedMeta: VisualExtractedMetadataResult | null;
  readonly extractMetaBusy: boolean;
  readonly t: (key: string, vars?: Record<string, string | number>) => string;
  readonly resolveSubjectLabel: (use: VisualAssetUseRecord) => string;
  readonly renderThumb: (asset: UnifiedVisualAsset, className: string) => React.ReactNode;
  readonly onChangeName: (v: string) => void;
  readonly onChangeGroup: (v: string) => void;
  readonly onChangeSummary: (v: string) => void;
  readonly onClose: () => void;
  readonly onSave: () => void;
  readonly onShowInFolder: () => void;
  readonly onRequestSafeDelete: (asset: UnifiedVisualAsset) => void;
  readonly onSetAsAtlasBase: () => void;
  readonly onOpenBindLandmark: () => void;
  readonly onExtractMetadata: () => void;
  readonly onCopySha: (sha: string) => boolean | void | Promise<boolean | void>;
  readonly onSelectRelatedAsset: (assetId: string) => void;
  readonly onJumpBacklink: (use: VisualAssetUseRecord) => void;
  readonly onUnbindBacklink: (use: VisualAssetUseRecord) => void;
}

export function AssetsDetailPane({
  asset,
  allAssets,
  shaDuplicateCount,
  detail,
  detailLoading,
  detailError,
  editName,
  editGroup,
  editSummary,
  groupOptions,
  linkedLandmark,
  atlasActionBusy,
  hasProjectPath,
  blurShieldActive,
  extractedMeta,
  extractMetaBusy,
  t,
  resolveSubjectLabel,
  renderThumb,
  onChangeName,
  onChangeGroup,
  onChangeSummary,
  onClose,
  onSave,
  onShowInFolder,
  onRequestSafeDelete,
  onSetAsAtlasBase,
  onOpenBindLandmark,
  onExtractMetadata,
  onCopySha,
  onSelectRelatedAsset,
  onJumpBacklink,
  onUnbindBacklink,
}: AssetsDetailPaneProps) {
  const paneState = assetsDetailPaneStore.useState();
  const [temporarilyRevealed, setTemporarilyRevealed] = useState(false);

  const effectiveSha = detail?.asset?.sha256 ?? asset.sha256 ?? null;
  const effectiveMetadataSource = detail?.asset?.metadataSource ?? asset.metadataSource ?? 'none';
  const effectiveSeed = detail?.asset?.seed ?? asset.seed ?? null;
  const effectiveDerivation = detail?.asset?.derivationKind ?? asset.derivationKind ?? 'root';
  const effectiveWidth = detail?.asset?.width ?? asset.width;
  const effectiveHeight = detail?.asset?.height ?? asset.height;
  const effectiveBytes = detail?.asset?.byteLength ?? asset.byteLength;
  const effectiveRail = detail?.asset?.rail ?? asset.rail ?? 'general';
  const effectiveBlurOverride = detail?.asset?.blurOverride ?? asset.blurOverride ?? 'auto';

  const shouldMaskPreview =
    !temporarilyRevealed &&
    (effectiveBlurOverride === 'force_blur' ||
      (effectiveBlurOverride !== 'force_clear' &&
        blurShieldActive &&
        effectiveRail === 'adult_only'));

  const sameHashCount = useMemo(() => {
    if (!effectiveSha) return 0;
    const localCount = allAssets.filter(
      (item) => item.sha256 && item.sha256.toLowerCase() === effectiveSha.toLowerCase(),
    ).length;
    return Math.max(shaDuplicateCount ?? 0, localCount);
  }, [allAssets, effectiveSha, shaDuplicateCount]);

  const backlinks = detail?.backlinks ?? [];
  const ancestors = detail?.derivationTree?.ancestors ?? [];
  const descendants = detail?.derivationTree?.descendants ?? [];

  const metaLine =
    effectiveWidth && effectiveHeight
      ? t('assets.detailDimensions', {
          width: effectiveWidth,
          height: effectiveHeight,
          size: formatBytes(effectiveBytes),
        })
      : asset.relativePath;

  return (
    <DetailPane
      open
      onClose={onClose}
      label={t('assets.detailPaneLabel')}
      closeLabel={t('assets.close')}
      resizeLabel={t('assets.detailPaneResize')}
      width={paneState.width}
      onResize={assetsDetailPaneStore.resizeBy}
      title={<span className="asset-detail-pane-title">{asset.assetName}</span>}
      meta={metaLine}
      bodyClassName="asset-detail-pane-body"
      data-asset-detail="true"
      data-testid="asset-detail-pane"
    >
      {/* Preview Surface (with zero-src blur shield when private rail + shield active) */}
      <div className="asset-detail-image" data-testid="asset-detail-preview">
        {shouldMaskPreview ? (
          <div className="asset-blur-shield" data-testid="asset-detail-blur-shield">
            <FluentIcon name="eye" />
            <span>{t('assets.blurShieldNotice')}</span>
            <Button
              type="button"
              size="small"
              appearance="secondary"
              onClick={() => setTemporarilyRevealed(true)}
            >
              {t('assets.blurRevealBtn')}
            </Button>
          </div>
        ) : (
          <>
            {renderThumb(asset, 'asset-detail-img')}
            {temporarilyRevealed && (
              <Button
                type="button"
                size="small"
                appearance="subtle"
                className="asset-blur-rehide-btn"
                onClick={() => setTemporarilyRevealed(false)}
              >
                {t('assets.blurHideBtn')}
              </Button>
            )}
          </>
        )}
      </div>

      {detailError ? (
        <MessageBar intent="error" data-asset-detail-error="true">
          <MessageBarBody>{detailError}</MessageBarBody>
        </MessageBar>
      ) : null}

      {/* Section 1: SHA-256 Deduplication & Derivation Lineage */}
      <section className="asset-detail-section" data-testid="asset-dedup-lineage-section">
        <div className="asset-detail-section__head">
          <span className="asset-detail-section__title">
            <FluentIcon name="shield" />
            <span>{t('assets.dedupSectionTitle')}</span>
          </span>
          {effectiveSha ? (
            <Badge
              appearance="tint"
              color={sameHashCount > 1 ? 'warning' : 'success'}
              size="small"
              data-testid="asset-dedup-status-badge"
            >
              {sameHashCount > 1
                ? t('assets.dedupShared', { count: sameHashCount })
                : t('assets.dedupUnique')}
            </Badge>
          ) : (
            <Badge appearance="outline" size="small">
              {t('assets.legacyFallbackBadge')}
            </Badge>
          )}
        </div>

        <div className="asset-dedup-meta-grid">
          <div className="asset-dedup-row">
            <span className="asset-dedup-label">{t('assets.dedupShaLabel')}</span>
            {effectiveSha ? (
              <span className="asset-dedup-hash-group">
                <code className="asset-dedup-code" data-testid="asset-sha256-value">
                  {effectiveSha.slice(0, 16)}…
                </code>
                <CopyIconButton
                  size="small"
                  appearance="subtle"
                  label={t('assets.dedupCopySha')}
                  copiedLabel={t('assets.dedupShaCopied')}
                  onCopy={() => onCopySha(effectiveSha)}
                />
              </span>
            ) : (
              <span className="asset-dedup-muted">{t('assets.dedupUnindexed')}</span>
            )}
          </div>

          <div className="asset-dedup-row">
            <span className="asset-dedup-label">{t('assets.dedupMetadataSource')}</span>
            <Badge appearance="tint" color="informative" size="small">
              {t(metadataSourceI18nKey(effectiveMetadataSource))}
            </Badge>
          </div>

          {effectiveSeed !== null && effectiveSeed !== undefined && (
            <div className="asset-dedup-row">
              <span className="asset-dedup-label">{t('assets.dedupSeedLabel')}</span>
              <code className="asset-dedup-code">{effectiveSeed}</code>
            </div>
          )}
        </div>

        <div className="asset-dedup-actions">
          <Button
            type="button"
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="sparkle" />}
            disabled={extractMetaBusy}
            data-testid="asset-extract-meta-btn"
            onClick={onExtractMetadata}
          >
            {t('assets.dedupExtractBtn')}
          </Button>
        </div>

        {extractedMeta && (
          <div className="asset-extracted-meta" data-testid="asset-extracted-meta-preview">
            {extractedMeta.normalized && typeof extractedMeta.normalized.prompt === 'string' ? (
              <p className="asset-extracted-meta__text">{extractedMeta.normalized.prompt}</p>
            ) : Object.keys(extractedMeta.fields).length > 0 ? (
              <p className="asset-extracted-meta__text">
                {Object.entries(extractedMeta.fields)
                  .slice(0, 3)
                  .map(([k, v]) => `${k}: ${v}`)
                  .join(' · ')}
              </p>
            ) : (
              <p className="asset-extracted-meta__text">{t('assets.dedupExtractNone')}</p>
            )}
          </div>
        )}

        {/* Derivation Lineage Tree */}
        <div className="asset-lineage-box" data-testid="asset-lineage-section">
          <div className="asset-lineage-head">
            <FluentIcon name="branch" />
            <span>{t('assets.lineageSectionTitle')}</span>
            <Badge appearance="outline" size="small">
              {t(derivationKindI18nKey(effectiveDerivation))}
            </Badge>
          </div>

          {detailLoading ? (
            <div className="asset-detail-inline-loading">
              <Spinner size="extra-tiny" />
              <span>{t('assets.backlinksLoading')}</span>
            </div>
          ) : ancestors.length === 0 && descendants.length === 0 ? (
            <p className="asset-detail-muted">{t('assets.lineageEmpty')}</p>
          ) : (
            <div className="asset-lineage-lists">
              {ancestors.length > 0 && (
                <div className="asset-lineage-group">
                  <span className="asset-lineage-subhead">
                    {t('assets.lineageAncestors', { count: ancestors.length })}
                  </span>
                  <div className="asset-lineage-chips">
                    {ancestors.map((anc) => (
                      <Button
                        key={anc.assetId}
                        type="button"
                        size="small"
                        appearance="subtle"
                        onClick={() => onSelectRelatedAsset(anc.assetId)}
                      >
                        {anc.relativePath.split('/').pop() || anc.assetId} ·{' '}
                        {t(derivationKindI18nKey(anc.derivationKind))}
                      </Button>
                    ))}
                  </div>
                </div>
              )}
              {descendants.length > 0 && (
                <div className="asset-lineage-group">
                  <span className="asset-lineage-subhead">
                    {t('assets.lineageDescendants', { count: descendants.length })}
                  </span>
                  <div className="asset-lineage-chips">
                    {descendants.map((desc) => (
                      <Button
                        key={desc.assetId}
                        type="button"
                        size="small"
                        appearance="subtle"
                        onClick={() => onSelectRelatedAsset(desc.assetId)}
                      >
                        {desc.relativePath.split('/').pop() || desc.assetId} ·{' '}
                        {t(derivationKindI18nKey(desc.derivationKind))}
                      </Button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Section 2: Reverse Backlinks */}
      <section className="asset-detail-section" data-testid="asset-backlinks-section">
        <div className="asset-detail-section__head">
          <span className="asset-detail-section__title">
            <FluentIcon name="link" />
            <span>{t('assets.backlinksSectionTitle')}</span>
          </span>
          <Badge
            appearance="tint"
            color={backlinks.length > 0 ? 'important' : 'subtle'}
            size="small"
            data-testid="asset-backlinks-count-badge"
          >
            {t('assets.backlinksCountBadge', { count: backlinks.length })}
          </Badge>
        </div>

        {detailLoading ? (
          <div className="asset-detail-inline-loading">
            <Spinner size="extra-tiny" />
            <span>{t('assets.backlinksLoading')}</span>
          </div>
        ) : backlinks.length === 0 ? (
          <p className="asset-detail-muted" data-testid="asset-backlinks-empty">
            {t('assets.backlinksEmpty')}
          </p>
        ) : (
          <ul className="asset-backlinks-list" data-testid="asset-backlinks-list">
            {backlinks.map((use) => {
              const subjectLabel = resolveSubjectLabel(use);
              return (
                <li
                  key={use.useId}
                  className="asset-backlink-row"
                  data-testid={`asset-backlink-item-${use.useId}`}
                >
                  <div className="asset-backlink-row__info">
                    <Badge appearance="tint" color="brand" size="small">
                      {t(backlinkKindI18nKey(use.targetKind))}
                    </Badge>
                    <span className="asset-backlink-row__subject">{subjectLabel}</span>
                    {use.stageId && (
                      <span
                        className="asset-backlink-row__meta"
                        title={use.stageId}
                        data-testid={`asset-backlink-stage-${use.useId}`}
                      >
                        · {formatBacklinkSubMeta(use.stageId, 'stage', t)}
                      </span>
                    )}
                    {use.personaId && (
                      <span
                        className="asset-backlink-row__meta"
                        title={use.personaId}
                        data-testid={`asset-backlink-persona-${use.useId}`}
                      >
                        · {formatBacklinkSubMeta(use.personaId, 'persona', t)}
                      </span>
                    )}
                  </div>
                  <div className="asset-backlink-row__actions">
                    <Button
                      type="button"
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="openInNew" />}
                      data-testid={`asset-backlink-jump-${use.useId}`}
                      onClick={() => onJumpBacklink(use)}
                    >
                      {t('assets.backlinkJumpBtn')}
                    </Button>
                    <Button
                      type="button"
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="close" />}
                      data-testid={`asset-backlink-unbind-${use.useId}`}
                      onClick={() => onUnbindBacklink(use)}
                    >
                      {t('assets.backlinkUnbindBtn')}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Section 3: Metadata Editor & World Atlas Actions */}
      <section className="asset-detail-section">
        <Field label={t('assets.name')}>
          <Input
            value={editName}
            onChange={(_e, data) => onChangeName(data.value)}
            data-asset-field="name"
          />
        </Field>
        <Field label={t('assets.group')}>
          <Combobox
            freeform
            value={editGroup}
            placeholder={t('assets.groupPlaceholder')}
            onChange={(e) => onChangeGroup(e.currentTarget.value)}
            onOptionSelect={(_e, data) =>
              onChangeGroup(String(data.optionText ?? data.optionValue ?? ''))
            }
          >
            {groupOptions.map((g) => (
              <Option key={g} value={g}>
                {g}
              </Option>
            ))}
          </Combobox>
        </Field>
        <Field label={t('assets.description')}>
          <Textarea
            className="asset-detail-textarea"
            value={editSummary}
            onChange={(_e, data) => onChangeSummary(data.value)}
            rows={3}
            placeholder={t('assets.descriptionPlaceholder')}
            data-asset-field="summary"
          />
        </Field>

        <div className="asset-atlas-section" data-testid="asset-atlas-section">
          <div className="asset-atlas-section__head">
            <span>{t('assets.atlasSectionTitle')}</span>
            {linkedLandmark && (
              <span
                className="asset-atlas-section__badge"
                data-testid="asset-linked-landmark-badge"
              >
                {t('assets.atlasLandmarkLinkedBadge', { name: linkedLandmark.label })}
              </span>
            )}
          </div>
          <div className="asset-atlas-actions">
            <Button
              type="button"
              size="small"
              appearance="secondary"
              disabled={atlasActionBusy || !hasProjectPath}
              data-testid="asset-set-atlas-base-btn"
              onClick={onSetAsAtlasBase}
            >
              {t('assets.setAsAtlasBase')}
            </Button>
            <Button
              type="button"
              size="small"
              appearance="subtle"
              disabled={atlasActionBusy || !hasProjectPath}
              data-testid="asset-bind-atlas-landmark-btn"
              onClick={onOpenBindLandmark}
            >
              {t('assets.bindAsLandmark')}
            </Button>
          </div>
        </div>

        <p className="asset-detail-path">{asset.relativePath}</p>

        <div className="asset-detail-actions">
          <Button
            type="button"
            size="small"
            appearance="primary"
            icon={<FluentIcon name="save" />}
            onClick={onSave}
          >
            {t('assets.save')}
          </Button>
          <Tooltip
            label={t(isMacPlatform() ? 'assets.showInFinderTooltip' : 'assets.showInFolderTooltip')}
          >
            <Button
              type="button"
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="openFolder" />}
              onClick={onShowInFolder}
            >
              {t(isMacPlatform() ? 'assets.showInFinder' : 'assets.showInFolder')}
            </Button>
          </Tooltip>
          <DangerButton
            type="button"
            size="small"
            icon={<FluentIcon name="delete" />}
            data-testid="asset-safe-delete-btn"
            onClick={() => onRequestSafeDelete(asset)}
          >
            {t('assets.safeDeleteBtn')}
          </DangerButton>
        </div>
      </section>
    </DetailPane>
  );
}
