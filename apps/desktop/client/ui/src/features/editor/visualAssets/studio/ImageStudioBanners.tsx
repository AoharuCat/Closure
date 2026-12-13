import { memo } from 'react';
import type { FileTreeEntry } from '@closure/shared-contracts';
import type {
  ImageStudioView,
  MediaUseTarget,
} from '@closure/shared-contracts/contracts/image-studio';
import {
  Button,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
} from '../../../../shared/components/fluent';
import type { AtlasImageStudioLaunchBrief } from './StudioOperationPanel';
import { StudioManualUse } from './StudioManagedInputs';
import type { RetainedStudioDraft } from './studioDraftRecovery';
import { studioMediaUrl as mediaUrl } from './studioMediaUrl';
import { SafeVisualImage } from './SafeVisualImage';

export interface ImageStudioBannersProps {
  projectPath: string;
  isSandboxShowcase: boolean;
  atlasLaunchBrief: AtlasImageStudioLaunchBrief | null;
  onDismissAtlasBrief: () => void;
  onReturnToAtlas?: () => void;
  error: string;
  retained: readonly RetainedStudioDraft[];
  busy: boolean;
  onRecoverDraft: (draft: RetainedStudioDraft) => void;
  onDiscardDraft: (draft: RetainedStudioDraft) => void;
  showLegacy: boolean;
  legacy: readonly FileTreeEntry[];
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export const ImageStudioBanners = memo(function ImageStudioBanners({
  projectPath,
  isSandboxShowcase,
  atlasLaunchBrief,
  onDismissAtlasBrief,
  onReturnToAtlas,
  error,
  retained,
  busy,
  onRecoverDraft,
  onDiscardDraft,
  showLegacy,
  legacy,
  t,
}: ImageStudioBannersProps) {
  return (
    <>
      {isSandboxShowcase &&
        (MessageBar !== undefined && MessageBarBody !== undefined ? (
          <MessageBar
            intent="info"
            className="vs-sandbox-banner"
            data-testid="image-studio-sandbox-readonly-banner"
          >
            <MessageBarBody>{t('imageStudio.sandbox.readonlyBanner')}</MessageBarBody>
          </MessageBar>
        ) : (
          <div
            role="status"
            className="vs-sandbox-banner"
            data-testid="image-studio-sandbox-readonly-banner"
          >
            <span>{t('imageStudio.sandbox.readonlyBannerCompact')}</span>
          </div>
        ))}

      {atlasLaunchBrief &&
        (MessageBar !== undefined && MessageBarBody !== undefined ? (
          <MessageBar intent="info" data-testid="studio-atlas-handoff-banner">
            <MessageBarBody>
              {t(
                atlasLaunchBrief.intent === 'select-base-image'
                  ? 'imageStudio.atlas.handoffBaseImageBanner'
                  : 'imageStudio.atlas.handoffLandmarkBanner',
                {
                  name:
                    atlasLaunchBrief.objectTitle ||
                    atlasLaunchBrief.locationCardId ||
                    atlasLaunchBrief.objectId ||
                    t('imageStudio.unknown'),
                },
              )}
            </MessageBarBody>
            {MessageBarActions !== undefined && (
              <MessageBarActions>
                {onReturnToAtlas && (
                  <Button
                    size="small"
                    appearance="subtle"
                    data-testid="studio-atlas-return-btn"
                    onClick={onReturnToAtlas}
                  >
                    {t('imageStudio.atlas.returnToAtlas')}
                  </Button>
                )}
                <Button size="small" appearance="subtle" onClick={onDismissAtlasBrief}>
                  {t('imageStudio.atlas.dismissBanner')}
                </Button>
              </MessageBarActions>
            )}
          </MessageBar>
        ) : (
          <div role="status" data-testid="studio-atlas-handoff-banner">
            <span>
              {t(
                atlasLaunchBrief.intent === 'select-base-image'
                  ? 'imageStudio.atlas.handoffBaseImageBanner'
                  : 'imageStudio.atlas.handoffLandmarkBanner',
                {
                  name:
                    atlasLaunchBrief.objectTitle ||
                    atlasLaunchBrief.locationCardId ||
                    atlasLaunchBrief.objectId ||
                    t('imageStudio.unknown'),
                },
              )}
            </span>
          </div>
        ))}

      {error &&
        (MessageBar !== undefined && MessageBarBody !== undefined ? (
          <MessageBar intent="error" role="alert">
            <MessageBarBody>{error}</MessageBarBody>
          </MessageBar>
        ) : (
          <p role="alert">{error}</p>
        ))}

      {retained.map((draft) =>
        MessageBar !== undefined &&
        MessageBarBody !== undefined &&
        MessageBarActions !== undefined ? (
          <MessageBar
            intent="warning"
            role="alert"
            key={draft.bufferId}
            data-studio-buffer={draft.bufferId}
            data-project-id={draft.binding.closureProjectId}
          >
            <MessageBarBody>{`${t('imageStudio.retained')} ${draft.projectPath} ${draft.error}`}</MessageBarBody>
            <MessageBarActions>
              <Button
                size="small"
                disabled={busy || draft.status === 'pending'}
                onClick={() => onRecoverDraft(draft)}
              >
                {t('imageStudio.retryDraft')}
              </Button>
              <Button size="small" disabled={busy} onClick={() => onDiscardDraft(draft)}>
                {t('imageStudio.discardDraft')}
              </Button>
            </MessageBarActions>
          </MessageBar>
        ) : (
          <div
            role="alert"
            key={draft.bufferId}
            data-studio-buffer={draft.bufferId}
            data-project-id={draft.binding.closureProjectId}
          >
            <p>{`${t('imageStudio.retained')} ${draft.projectPath} ${draft.error}`}</p>
            <Button
              disabled={busy || draft.status === 'pending'}
              onClick={() => onRecoverDraft(draft)}
            >
              {t('imageStudio.retryDraft')}
            </Button>
            <Button disabled={busy} onClick={() => onDiscardDraft(draft)}>
              {t('imageStudio.discardDraft')}
            </Button>
          </div>
        ),
      )}

      {showLegacy && legacy.length > 0 && (
        <div className="image-studio-media" aria-label={t('imageStudio.legacy')}>
          {legacy.map((file) => (
            <figure key={file.path}>
              <SafeVisualImage
                src={mediaUrl(projectPath, 'temp/images/generation/' + file.name)}
                alt={file.name}
                scopeKey={file.path}
                t={t}
              />
              <figcaption>{file.name}</figcaption>
            </figure>
          ))}
        </div>
      )}
    </>
  );
});

export interface ManagedMediaGridProps {
  projectPath: string;
  view: ImageStudioView;
  busy: boolean;
  onBindMedia: (assetId: string, target?: MediaUseTarget) => Promise<void>;
  onAddReference: (assetId: string) => void;
  onOpenDetail: (assetId: string) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export const ImageStudioManagedMediaGrid = memo(function ImageStudioManagedMediaGrid({
  projectPath,
  view,
  busy,
  onBindMedia,
  onAddReference,
  onOpenDetail,
  t,
}: ManagedMediaGridProps) {
  if (view.media.length === 0) return null;
  return (
    <div className="vs-stack-sm" aria-label={t('imageStudio.media')} data-testid="vs-managed-media">
      <strong className="vs-capsule-label">{t('imageStudio.media')}</strong>
      <div className="vs-media-grid">
        {view.media.map((asset) => (
          <figure
            key={asset.assetId}
            className="vs-media-card"
            data-studio-media-id={asset.assetId}
          >
            <SafeVisualImage
              src={mediaUrl(projectPath, asset.relativePath)}
              alt={asset.provenance.sourceName}
              scopeKey={asset.assetId}
              t={t}
            />
            <figcaption className="vs-muted">
              {`${asset.provenance.sourceName} · ${t(
                asset.error ? 'imageStudio.repairNeeded' : 'imageStudio.managedReady',
              )}`}
            </figcaption>
            <div className="vs-row">
              <Button
                size="small"
                disabled={
                  busy ||
                  !view.usageTargets?.some((entry) => entry.target.kind === 'project-cover') ||
                  !['indexed', 'bound', 'notified'].includes(asset.stage)
                }
                onClick={() => onBindMedia(asset.assetId)}
              >
                {view.projectCover === asset.relativePath
                  ? t('imageStudio.used')
                  : t('imageStudio.useCover')}
              </Button>
              <Button
                size="small"
                disabled={busy || !['indexed', 'bound', 'notified'].includes(asset.stage)}
                onClick={() => onAddReference(asset.assetId)}
              >
                {t('imageStudio.useReference')}
              </Button>
              <Button size="small" appearance="subtle" onClick={() => onOpenDetail(asset.assetId)}>
                {t('imageStudio.workbench.detail.openButton')}
              </Button>
            </div>
            <StudioManualUse
              studio={view}
              assetId={asset.assetId}
              disabled={busy || !['indexed', 'bound', 'notified'].includes(asset.stage)}
              bind={(target) => onBindMedia(asset.assetId, target)}
              t={t}
            />
            {asset.error && <span role="alert">{asset.error}</span>}
          </figure>
        ))}
      </div>
    </div>
  );
});
