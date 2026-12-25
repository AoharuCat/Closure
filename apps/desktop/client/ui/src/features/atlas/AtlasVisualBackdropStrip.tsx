import { useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { VisualAssetRecord, VisualOpportunityCandidate } from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  makeStyles,
  shorthands,
  tokens,
} from '../../shared/components/fluent';
import { useVisualHostHydration } from '../../shared/hooks/useVisualHostHydration';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useVisualStudioStore } from '../../shared/store/visualStudioStore';
import { studioMediaUrl } from '../editor/visualAssets/studio/studioMediaUrl';
import { formatVisualDirectorCandidateRationale } from '../editor/visualAssets/studio/visualDirectorI18n';

export interface AtlasVisualBackdropStripProps {
  projectPath: string;
  projectId: string;
  objectId: string;
  locationCardId?: string;
  objectTitle: string;
  onOpenVisualStudio: () => void;
}

const useStyles = makeStyles({
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-xs)',
    padding: 'var(--space-sm)',
    borderRadius: 'var(--radius-card)',
    ...shorthands.border('1px', 'solid', 'var(--border-subtle)'),
    backgroundColor: 'var(--card-bg)',
    minWidth: 0,
  },
  head: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 'var(--space-xs)',
    flexWrap: 'wrap',
    minWidth: 0,
  },
  title: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 'var(--space-2xs)',
    margin: 0,
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    color: 'var(--on-surface)',
  },
  previewStrip: {
    display: 'flex',
    alignItems: 'stretch',
    gap: 'var(--space-2xs)',
    overflowX: 'auto',
    paddingBottom: '2px',
    minWidth: 0,
  },
  previewTile: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    width: '92px',
    flexShrink: 0,
    padding: '3px',
    borderRadius: 'var(--radius-sm)',
    ...shorthands.border('1px', 'solid', 'var(--border-subtle)'),
    backgroundColor: 'var(--surface-container-low)',
  },
  previewTileMaster: {
    ...shorthands.borderColor('var(--visual-director)'),
  },
  previewImg: {
    width: '100%',
    height: '52px',
    objectFit: 'cover',
    borderRadius: 'var(--radius-2xs)',
    display: 'block',
  },
  previewTag: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: '1.3',
    color: 'var(--on-surface-variant)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  emptyHint: {
    margin: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: '1.45',
    color: 'var(--on-surface-variant)',
  },
  directorRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 'var(--space-2xs)',
    flexWrap: 'nowrap',
    padding: 'var(--space-3xs) var(--space-xs)',
    borderRadius: 'var(--radius-sm)',
    borderLeftWidth: '2px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'var(--visual-director)',
    backgroundColor: 'var(--visual-director-bg)',
    fontSize: tokens.fontSizeBase200,
    color: 'var(--on-surface)',
    minWidth: 0,
  },
  directorLead: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 'var(--space-2xs)',
    minWidth: 0,
    flex: '1 1 0',
    color: 'var(--visual-director)',
  },
  directorText: {
    color: 'var(--on-surface)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
  },
  opusBadge: {
    backgroundColor: 'var(--visual-opus-free-bg)',
    color: 'var(--visual-opus-free)',
    flexShrink: 0,
  },
  actionRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 'var(--space-2xs)',
    flexWrap: 'nowrap',
    minWidth: 0,
  },
  ctaBtn: {
    flex: '1 1 auto',
    minWidth: 0,
    justifyContent: 'center',
  },
  dismissBtn: {
    flexShrink: 0,
  },
});

function isSafeBackdropAsset(asset: VisualAssetRecord): boolean {
  return !asset.deletedAt && asset.blurOverride !== 'force_blur' && asset.rail !== 'adult_only';
}

function matchesSubject(asset: VisualAssetRecord, keys: readonly string[]): boolean {
  if (!isSafeBackdropAsset(asset)) return false;
  const hay = `${asset.assetId} ${asset.relativePath}`.toLowerCase();
  return keys.some((k) => k.length > 0 && hay.includes(k));
}

function isLightingVariantAsset(asset: VisualAssetRecord, masterIds: ReadonlySet<string>): boolean {
  if (asset.derivationKind === 'lighting_variant') return true;
  if (asset.parentAssetId && masterIds.has(asset.parentAssetId)) return true;
  const hay = `${asset.assetId} ${asset.relativePath}`.toLowerCase();
  return (
    hay.includes('lighting') ||
    hay.includes('variant') ||
    hay.includes('night') ||
    hay.includes('dusk')
  );
}

/** Strips internal machine asset IDs like `（asset-loc-qingyun-master）` from user-visible hint prose. */
export function humanizeAtlasDirectorHint(raw: string): string {
  return raw
    .replace(/[（(]\s*asset-[a-z0-9_.:-]+\s*[）)]/gi, '')
    .replace(/\basset-[a-z0-9_.:-]+\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/，\s*，/g, '，')
    .trim();
}

export function AtlasVisualBackdropStrip({
  projectPath,
  projectId,
  objectId,
  locationCardId,
  objectTitle,
  onOpenVisualStudio,
}: AtlasVisualBackdropStripProps) {
  const styles = useStyles();
  useVisualHostHydration({ projectId, projectPath });
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { visualAssets, visualDirectorPlan, visualDirectorPolicy, dismissVisualDirectorCandidate } =
    useVisualStudioStore(
      useShallow((s) => ({
        visualAssets: s.visualAssets,
        visualDirectorPlan: s.visualDirectorPlan,
        visualDirectorPolicy: s.visualDirectorPolicy,
        dismissVisualDirectorCandidate: s.dismissVisualDirectorCandidate,
      })),
    );

  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());
  const { t } = useI18n(resolvedLocale);

  const matchKeys = useMemo(() => {
    const out: string[] = [];
    if (locationCardId?.trim()) out.push(locationCardId.trim().toLowerCase());
    if (objectId.trim()) out.push(objectId.trim().toLowerCase());
    return out;
  }, [locationCardId, objectId]);

  const { masterAsset, lightingVariants } = useMemo(() => {
    const matched = visualAssets.filter((a) => matchesSubject(a, matchKeys));
    const explicitMasters = matched.filter(
      (a) =>
        a.derivationKind !== 'lighting_variant' &&
        !`${a.assetId} ${a.relativePath}`.toLowerCase().includes('lighting'),
    );
    const master = explicitMasters[0] ?? null;
    const masterIdSet = new Set(explicitMasters.map((m) => m.assetId));
    const variants = visualAssets.filter((a) => {
      if (!isSafeBackdropAsset(a) || (master && a.assetId === master.assetId)) return false;
      if (a.parentAssetId && masterIdSet.has(a.parentAssetId)) return true;
      return matchesSubject(a, matchKeys) && isLightingVariantAsset(a, masterIdSet);
    });
    return { masterAsset: master, lightingVariants: variants.slice(0, 4) };
  }, [visualAssets, matchKeys]);

  const directorCandidate = useMemo<VisualOpportunityCandidate | null>(() => {
    const list = visualDirectorPlan?.candidates ?? [];
    const targetIds = new Set([locationCardId, objectId].filter((v): v is string => Boolean(v)));
    const hits = list.filter(
      (c) =>
        c.decision !== 'skip' &&
        (c.assetClass === 'master_background' || c.assetClass === 'lighting_variant') &&
        targetIds.has(c.subjectId),
    );
    return (
      hits.find((c) => c.assetClass === 'lighting_variant') ??
      hits.find((c) => c.assetClass === 'master_background') ??
      null
    );
  }, [visualDirectorPlan?.candidates, locationCardId, objectId]);

  const showDirectorCue =
    visualDirectorPolicy !== 'manual_only' &&
    Boolean(
      (directorCandidate && !dismissedIds.has(directorCandidate.candidateId)) ||
        (masterAsset && lightingVariants.length === 0 && !dismissedIds.has(`reuse:${objectId}`)),
    );

  const reuseHintText = directorCandidate
    ? humanizeAtlasDirectorHint(formatVisualDirectorCandidateRationale(directorCandidate, t))
    : t('atlas.visualBackdrop.reuseHint');

  const handleDismiss = () => {
    if (directorCandidate) {
      setDismissedIds((prev) => new Set(prev).add(directorCandidate.candidateId));
      void dismissVisualDirectorCandidate(projectId, directorCandidate.candidateId);
    } else {
      setDismissedIds((prev) => new Set(prev).add(`reuse:${objectId}`));
    }
  };

  return (
    <section
      className={styles.card}
      data-atlas-visual-strip="true"
      data-atlas-visual-subject={locationCardId ?? objectId}
      aria-label={t('atlas.visualBackdrop.ariaLabel')}
    >
      <div className={styles.head}>
        <h3 className={styles.title}>
          <FluentIcon name="image" width={14} height={14} />
          {t('atlas.visualBackdrop.title')}
        </h3>
        <Badge
          size="small"
          appearance="tint"
          color={masterAsset ? 'success' : 'subtle'}
          data-atlas-visual-status={masterAsset ? 'has-master' : 'empty'}
        >
          {masterAsset
            ? t('atlas.visualBackdrop.badgeWithVariants', { count: lightingVariants.length })
            : t('atlas.visualBackdrop.badgeNoMaster')}
        </Badge>
      </div>

      {masterAsset || lightingVariants.length > 0 ? (
        <div className={styles.previewStrip} data-atlas-visual-previews="true">
          {masterAsset && (
            <div
              className={`${styles.previewTile} ${styles.previewTileMaster}`}
              data-atlas-visual-master={masterAsset.assetId}
            >
              <img
                src={studioMediaUrl(projectPath, masterAsset.relativePath)}
                alt={t('atlas.visualBackdrop.altMaster', { title: objectTitle })}
                loading="lazy"
                decoding="async"
                className={styles.previewImg}
              />
              <span className={styles.previewTag}>{t('atlas.visualBackdrop.tagMaster')}</span>
            </div>
          )}
          {lightingVariants.map((variant, idx) => (
            <div
              key={variant.assetId}
              className={styles.previewTile}
              data-atlas-visual-lighting={variant.assetId}
            >
              <img
                src={studioMediaUrl(projectPath, variant.relativePath)}
                alt={t('atlas.visualBackdrop.altLighting', { title: objectTitle, index: idx + 1 })}
                loading="lazy"
                decoding="async"
                className={styles.previewImg}
              />
              <span className={styles.previewTag}>
                {t('atlas.visualBackdrop.tagLighting', { index: idx + 1 })}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <p className={styles.emptyHint}>{t('atlas.visualBackdrop.emptyHint')}</p>
      )}

      {showDirectorCue && (
        <div
          className={styles.directorRow}
          data-atlas-visual-director-hint="true"
          role="note"
          title={reuseHintText}
        >
          <span className={styles.directorLead}>
            <FluentIcon name="sparkle" width={14} height={14} />
            <span className={styles.directorText}>{reuseHintText}</span>
          </span>
          {directorCandidate?.opusZeroAnlasEligible && (
            <Badge size="small" appearance="tint" className={styles.opusBadge}>
              {t('atlas.visualBackdrop.opusFreeBadge')}
            </Badge>
          )}
        </div>
      )}

      <div className={styles.actionRow} data-atlas-visual-action-row="true">
        <Button
          size="small"
          appearance="secondary"
          className={styles.ctaBtn}
          icon={<FluentIcon name="sparkle" />}
          data-atlas-visual-studio-btn="true"
          onClick={onOpenVisualStudio}
        >
          {t('atlas.visualBackdrop.openStudioBtn')}
        </Button>
        {showDirectorCue && (
          <Button
            size="small"
            appearance="subtle"
            className={styles.dismissBtn}
            data-atlas-visual-dismiss-btn="true"
            onClick={handleDismiss}
          >
            {t('atlas.visualBackdrop.dismissBtn')}
          </Button>
        )}
      </div>
    </section>
  );
}
