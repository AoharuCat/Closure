import type { Dispatch, SetStateAction } from 'react';
import {
  Badge,
  Button,
  FluentIcon,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Select,
  Spinner,
} from '../../../shared/components/fluent';
import { FadeRise, Sparkle } from '../../../shared/components/motion';
import type { AtlasGenrePreset } from '@closure/shared-contracts';
import type {
  AtlasWorkspace,
  CommandReceipt,
  GenerationRequest,
  HistoryEntry,
  MapDocument,
} from '@closure/shared-contracts/atlas';
import type { AtlasCameraStore } from '../atlasCameraStore';
import { AtlasCameraFooterLabel } from '../AtlasCameraControls';
import { AtlasFilesMenu, type AtlasFilesController } from '../AtlasFilesPanel';
import type { AtlasMessages } from '../messages';
import type { AtlasTranslateFn } from './atlasEditorTypes';

export interface AtlasEditorHeaderControlsProps {
  workspace: AtlasWorkspace;
  maps: readonly MapDocument[];
  map: MapDocument | undefined;
  embeddedInWorkspace: boolean;
  readOnly: boolean;
  demoReadOnly: boolean;
  blocked: boolean;
  retryBlocked: boolean;
  hasUnsubmittedGeometry: boolean;
  hasCandidate: boolean;
  hasGeneratePort: boolean;
  generationCompatible: boolean;
  template: GenerationRequest['template'];
  selectionCount: number;
  cameraStore: AtlasCameraStore;
  busy: boolean;
  receipt: CommandReceipt | undefined;
  canRetry: boolean;
  recoveryKind: 'unknown' | 'not-found' | undefined;
  managedImagePending: boolean;
  canReplayManagedImage: boolean;
  archivePending: boolean;
  canReplayArchive: boolean;
  undoTarget: HistoryEntry | undefined;
  redoTarget: HistoryEntry | undefined;
  genrePresetOpen: boolean;
  setGenrePresetOpen: Dispatch<SetStateAction<boolean>>;
  activeGenrePreset: AtlasGenrePreset | null;
  activeGenrePresetId: string | null;
  recommendedAtlasPreset: AtlasGenrePreset;
  rankedAtlasPresets: readonly AtlasGenrePreset[];
  onApplyGenrePreset: (preset: AtlasGenrePreset) => void;
  genPopoverOpen: boolean;
  setGenPopoverOpen: Dispatch<SetStateAction<boolean>>;
  onSwitchMap: (mapId: string) => void;
  onRetryLastEdit: () => void;
  onReload: () => void;
  onUndo: (operationId: string) => void;
  onRedo: (undoOf: string) => void;
  onRequestGeneration: () => void;
  filesController: AtlasFilesController | undefined;
  m: AtlasMessages;
  t: AtlasTranslateFn;
}

export function AtlasEditorHeaderControls({
  workspace,
  maps,
  map,
  embeddedInWorkspace,
  readOnly,
  demoReadOnly,
  blocked,
  retryBlocked,
  hasUnsubmittedGeometry,
  hasCandidate,
  hasGeneratePort,
  generationCompatible,
  template,
  selectionCount,
  cameraStore,
  busy,
  receipt,
  canRetry,
  recoveryKind,
  managedImagePending,
  canReplayManagedImage,
  archivePending,
  canReplayArchive,
  undoTarget,
  redoTarget,
  genrePresetOpen,
  setGenrePresetOpen,
  activeGenrePreset,
  activeGenrePresetId,
  recommendedAtlasPreset,
  rankedAtlasPresets,
  onApplyGenrePreset,
  genPopoverOpen,
  setGenPopoverOpen,
  onSwitchMap,
  onRetryLastEdit,
  onReload,
  onUndo,
  onRedo,
  onRequestGeneration,
  filesController,
  m,
  t,
}: AtlasEditorHeaderControlsProps) {
  const mapQuickSelect =
    maps.length > 1 && map ? (
      <Select
        size="small"
        className="atlas-header-map-select"
        aria-label={`${m.maps} · ${m.map}`}
        value={map.mapId}
        onChange={(_, data) => onSwitchMap(data.value)}
      >
        {maps.map((entry) => (
          <option key={entry.mapId} value={entry.mapId}>
            {`${m.map} · ${entry.title}`}
          </option>
        ))}
      </Select>
    ) : embeddedInWorkspace && map && map.title.trim() && map.title.trim() !== m.title.trim() ? (
      <span className="atlas-badge-pill">{`${m.map} · ${map.title}`}</span>
    ) : null;

  return (
    <>
      {mapQuickSelect}
      <div className="atlas-state-strip" aria-live="polite">
        {readOnly && <span className="atlas-badge-pill">{m.readonly}</span>}
        {busy && (
          <span role="status">
            <Spinner size="tiny" />
            {m.pending}
          </span>
        )}
        {receipt && (
          <FadeRise key={receipt.operationId}>
            <span data-receipt={receipt.status}>
              {m.receiptLabel(m[receipt.status], receipt.revision)}
            </span>
          </FadeRise>
        )}
        {canRetry && (
          <Button size="small" disabled={retryBlocked} onClick={onRetryLastEdit}>
            {recoveryKind === 'unknown' ||
            (managedImagePending && recoveryKind === 'not-found' && !canReplayManagedImage) ||
            (archivePending && recoveryKind === 'not-found' && !canReplayArchive)
              ? m.reconcileOutcome
              : m.retryEdit}
          </Button>
        )}
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="refresh" />}
          disabled={busy}
          onClick={onReload}
        >
          {m.retry}
        </Button>
        <span className="atlas-footer">
          <span>{m.footerLabel(workspace.revision, selectionCount)}</span>
          <span aria-hidden="true">·</span>
          <AtlasCameraFooterLabel cameraStore={cameraStore} format={m.cameraLabel} />
        </span>
      </div>
      {!demoReadOnly && (
        <div className="atlas-header-actions">
          {hasUnsubmittedGeometry && (
            <span className="atlas-dirty-chip" role="status">
              {m.saveBeforeGenerate}
            </span>
          )}
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="undo" />}
            disabled={blocked || !undoTarget}
            onClick={() => undoTarget && onUndo(undoTarget.operationId)}
          >
            {m.undo}
          </Button>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="redo" />}
            disabled={blocked || !redoTarget}
            onClick={() => redoTarget?.undoOf && onRedo(redoTarget.undoOf)}
          >
            {m.redo}
          </Button>
          <div className="atlas-files-menu-wrap">
            <Popover
              open={genrePresetOpen}
              onOpenChange={(_, data) => setGenrePresetOpen(data.open)}
              positioning="below-end"
            >
              <PopoverTrigger disableButtonEnhancement>
                <Button
                  size="small"
                  appearance={activeGenrePreset ? 'outline' : 'subtle'}
                  icon={<FluentIcon name="book" />}
                  title={t('atlas.genrePreset.triggerTooltip')}
                  data-testid="atlas-genre-preset-trigger"
                  disabled={blocked || hasCandidate}
                >
                  {t('atlas.genrePreset.trigger')}
                </Button>
              </PopoverTrigger>
              <PopoverSurface
                className="atlas-genre-preset-popover"
                data-testid="atlas-genre-preset-popover"
              >
                <div className="atlas-genre-preset-popover__header">
                  <h4 className="atlas-genre-preset-popover__title">
                    {t('atlas.genrePreset.title')}
                  </h4>
                  <p className="atlas-genre-preset-popover__subtitle">
                    {t('atlas.genrePreset.subtitle')}
                  </p>
                </div>
                <div className="atlas-genre-preset-list">
                  {rankedAtlasPresets.map((preset) => {
                    const isRecommended = preset.presetId === recommendedAtlasPreset.presetId;
                    const isActive = preset.presetId === activeGenrePresetId;
                    return (
                      <div
                        key={preset.presetId}
                        className={`atlas-genre-preset-card ${isActive ? 'atlas-genre-preset-card--active' : ''}`}
                        data-testid={`atlas-genre-preset-item-${preset.presetId}`}
                        data-recommended={isRecommended ? 'true' : 'false'}
                      >
                        <div className="atlas-genre-preset-card__head">
                          <span className="atlas-genre-preset-card__name">{preset.name}</span>
                          <span className="atlas-genre-preset-card__badges">
                            {isRecommended && (
                              <Badge appearance="tint" color="brand" size="small">
                                {t('atlas.genrePreset.recommendedBadge')}
                              </Badge>
                            )}
                            {isActive && (
                              <Badge appearance="filled" color="success" size="small">
                                {t('atlas.genrePreset.appliedBadge')}
                              </Badge>
                            )}
                          </span>
                        </div>
                        <p className="atlas-genre-preset-card__summary">{preset.summary}</p>
                        <p className="atlas-genre-preset-card__meta">
                          {t('atlas.genrePreset.tiersLabel', {
                            tiers: preset.domainTiers.map((tier) => tier.label).join(' → '),
                          })}
                        </p>
                        <p className="atlas-genre-preset-card__meta">
                          {t('atlas.genrePreset.terrainCostsLabel', {
                            costs: preset.terrainMovementCosts
                              .slice(0, 3)
                              .map((cost) => `${cost.label} ×${cost.travelCostMultiplier}`)
                              .join(' · '),
                          })}
                        </p>
                        <div className="atlas-genre-preset-card__foot">
                          <span className="atlas-genre-preset-card__meta">
                            {t('atlas.genrePreset.templateLabel', {
                              template: m.generation.templates[preset.generatorTemplate],
                            })}
                          </span>
                          <Button
                            size="small"
                            appearance={isActive ? 'secondary' : 'primary'}
                            data-testid={`atlas-genre-preset-apply-${preset.presetId}`}
                            onClick={() => onApplyGenrePreset(preset)}
                          >
                            {t('atlas.genrePreset.applyBtn')}
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </PopoverSurface>
            </Popover>
            <Button
              size="small"
              appearance={genPopoverOpen ? 'primary' : 'subtle'}
              icon={<Sparkle size="sm" tone={genPopoverOpen ? 'current' : 'accent'} />}
              aria-expanded={genPopoverOpen}
              disabled={blocked || hasCandidate}
              onClick={() => setGenPopoverOpen((v) => !v)}
            >
              {t('atlas.evolution.generateTerrainDraft')}
            </Button>
            <Button
              size="small"
              appearance="primary"
              icon={<Sparkle size="sm" tone="current" />}
              disabled={
                blocked ||
                !hasGeneratePort ||
                !generationCompatible ||
                !template ||
                hasUnsubmittedGeometry ||
                hasCandidate
              }
              onClick={onRequestGeneration}
            >
              {m.generate}
            </Button>
          </div>
          {filesController && <AtlasFilesMenu controller={filesController} />}
        </div>
      )}
    </>
  );
}
