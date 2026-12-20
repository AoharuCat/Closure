import { useState } from 'react';
import { AlertBanner, type AlertBannerAction } from '../../shared/components/feedback';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type { FileTab } from '../../shared/store/fileTabsSlice';
import { CasMergePreviewPanel } from './CasMergePreviewPanel';

/**
 * Conflict banner above file/chapter editors.
 * - Preserves CR49 receipt acknowledgement for deleted/changed external files.
 * - Surfaces three-way CAS merge preview and safe auto-merge for chapter writes.
 */
export function FileConflictBanner({ file }: { file: FileTab }) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const reloadFile = useAppStore((s) => s.reloadFile);
  const keepLocalVersion = useAppStore((s) => s.keepLocalVersion);
  const saveFile = useAppStore((s) => s.saveFile);
  const applyCasMerge = useAppStore((s) => s.applyCasMerge);
  const { t } = useI18n(resolvedLocale);
  const [showMergePreview, setShowMergePreview] = useState(false);

  const conflict = file.casConflict;
  const isLockedError = !file.externalState && !conflict && file.casError === 'locked';

  if (!file.externalState && !conflict && !isLockedError) return null;

  if (isLockedError) {
    return (
      <AlertBanner
        intent="warning"
        compact
        animated={false}
        className="file-conflict-banner"
        data-testid="chapter-human-locked-banner"
        title={t('writing.cas.humanLockedTitle')}
      >
        {t('writing.cas.humanLockedDesc')}
      </AlertBanner>
    );
  }

  if (conflict) {
    const preview = conflict.mergePreview;
    const canSafeMerge = Boolean(preview && !preview.hasConflict && !preview.hasLockedViolation);
    const hasOverlap = Boolean(preview && (preview.hasConflict || preview.hasLockedViolation));
    const actions: AlertBannerAction[] = [];

    if (canSafeMerge && preview) {
      actions.push({
        label: t('writing.cas.applySafeMergeBtn'),
        appearance: 'primary',
        'data-testid': 'cas-apply-safe-merge-btn',
        onClick: () => {
          void applyCasMerge(
            file.path,
            preview.mergedText,
            conflict.actualContentHash,
            conflict.currentDiskContent,
          );
        },
      });
    } else if (preview) {
      actions.push({
        label: showMergePreview
          ? t('writing.cas.hideMergePreviewBtn')
          : t('writing.cas.showMergePreviewBtn', { count: preview.conflictCount }),
        appearance: 'primary',
        'data-testid': 'cas-toggle-preview-btn',
        onClick: () => setShowMergePreview((v) => !v),
      });
    }

    actions.push(
      {
        label: t('writing.cas.reloadDiskBtn'),
        appearance: 'secondary',
        'data-testid': 'cas-reload-disk-btn',
        onClick: () => {
          void reloadFile(file.path);
        },
      },
      {
        label: t('writing.cas.overwriteMineBtn'),
        appearance: 'subtle',
        'data-testid': 'cas-overwrite-mine-btn',
        onClick: () => {
          void saveFile(file.path, { acceptExternalChange: true, forceOverwrite: true });
        },
      },
    );

    return (
      <div className="file-conflict-banner-wrap" data-testid="file-cas-conflict-banner">
        <AlertBanner
          intent="warning"
          compact
          animated={false}
          className="file-conflict-banner"
          title={t(
            hasOverlap ? 'writing.cas.overlapConflictTitle' : 'writing.cas.safeMergeReadyTitle',
            hasOverlap ? { count: preview?.conflictCount ?? 0 } : undefined,
          )}
          actions={actions}
        >
          {t(
            hasOverlap ? 'writing.cas.overlapConflictDesc' : 'writing.cas.safeMergeReadyDesc',
            hasOverlap ? { count: preview?.conflictCount ?? 0 } : undefined,
          )}
        </AlertBanner>
        {(showMergePreview || canSafeMerge) && preview ? (
          <CasMergePreviewPanel conflict={conflict} t={t} />
        ) : null}
      </div>
    );
  }

  const deleted = file.externalState === 'deleted';
  const actions: AlertBannerAction[] = deleted
    ? [
        {
          label: t('fileEditor.saveAnyway'),
          appearance: 'primary',
          onClick: () => {
            void saveFile(file.path, { acceptExternalChange: true });
          },
        },
        {
          label: t('fileEditor.keepMine'),
          appearance: 'secondary',
          onClick: () => keepLocalVersion(file.path),
        },
      ]
    : [
        {
          label: t('fileEditor.reloadFromDisk'),
          appearance: 'primary',
          onClick: () => {
            void reloadFile(file.path);
          },
        },
        {
          label: t('fileEditor.keepMine'),
          appearance: 'secondary',
          onClick: () => keepLocalVersion(file.path),
        },
      ];

  return (
    <AlertBanner
      intent="warning"
      compact
      animated={false}
      className="file-conflict-banner"
      title={t(deleted ? 'fileEditor.externalDeletedTitle' : 'fileEditor.externalChangedTitle')}
      actions={actions}
    >
      {t(deleted ? 'fileEditor.externalDeletedDesc' : 'fileEditor.externalChangedDesc')}
    </AlertBanner>
  );
}
