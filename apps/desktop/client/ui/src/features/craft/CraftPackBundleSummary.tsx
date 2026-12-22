import type { PresetHubPackRecord } from '@closure/shared-contracts';
import { Badge } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';

export interface CraftPackBundleSummaryProps {
  pack: PresetHubPackRecord;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

const TIER_LABEL_KEY: Record<string, string> = {
  coarse: 'decon.tier.coarse',
  fine: 'decon.tier.fine',
  deep: 'decon.tier.deep',
  style_only: 'decon.mode.styleOnlyTitle',
};

export function CraftPackBundleSummary({ pack, t }: CraftPackBundleSummaryProps) {
  const payload =
    pack.payload && typeof pack.payload === 'object'
      ? (pack.payload as Record<string, unknown>)
      : {};
  const materialName =
    typeof payload.materialName === 'string' && payload.materialName.trim()
      ? payload.materialName.trim()
      : null;
  const tierRaw = typeof payload.tier === 'string' ? payload.tier.trim() : null;
  const tierKey = tierRaw ? TIER_LABEL_KEY[tierRaw] : undefined;
  const tierLabel = tierKey ? t(tierKey) : null;
  const dimensions = Array.isArray(payload.dimensions) ? payload.dimensions : [];
  const canonCount = typeof payload.canonCount === 'number' ? payload.canonCount : 0;
  const craftCardCount = typeof payload.craftCardCount === 'number' ? payload.craftCardCount : 0;
  const styleSectionsRaw =
    payload.styleSections &&
    typeof payload.styleSections === 'object' &&
    !Array.isArray(payload.styleSections)
      ? (payload.styleSections as Record<string, unknown>)
      : null;
  const styleKeys = styleSectionsRaw
    ? Object.entries(styleSectionsRaw)
        .filter((entry) => typeof entry[1] === 'string' && entry[1].trim().length > 0)
        .map(([key]) => key)
    : [];
  const rulerRaw =
    payload.plotRulerProfile &&
    typeof payload.plotRulerProfile === 'object' &&
    !Array.isArray(payload.plotRulerProfile)
      ? (payload.plotRulerProfile as Record<string, unknown>)
      : null;
  const rulerSource =
    rulerRaw && typeof rulerRaw.label === 'string' && rulerRaw.label.trim()
      ? rulerRaw.label.trim()
      : rulerRaw &&
          typeof rulerRaw.sourceDeconTitle === 'string' &&
          rulerRaw.sourceDeconTitle.trim()
        ? rulerRaw.sourceDeconTitle.trim()
        : null;

  return (
    <div className="craft-bundle-summary" data-testid="decon-bundle-summary">
      <div className="craft-bundle-summary-title">{t('craft.hub.packs.bundleSummary.title')}</div>
      <dl className="craft-bundle-summary-grid">
        {materialName && (
          <div className="craft-bundle-summary-row">
            <dt>{t('craft.hub.packs.bundleSummary.sourceBook')}</dt>
            <dd>{materialName}</dd>
          </div>
        )}
        {tierLabel && (
          <div className="craft-bundle-summary-row">
            <dt>{t('craft.hub.packs.bundleSummary.tier')}</dt>
            <dd>{tierLabel}</dd>
          </div>
        )}
        <div className="craft-bundle-summary-row">
          <dt>{t('craft.hub.packs.bundleSummary.counts')}</dt>
          <dd className="craft-stats-badge">
            {t('craft.hub.packs.bundleSummary.countsValue', {
              canon: canonCount,
              cards: craftCardCount,
              dims: dimensions.length,
            })}
          </dd>
        </div>
        <div className="craft-bundle-summary-row">
          <dt>{t('craft.hub.packs.bundleSummary.styleSections')}</dt>
          <dd>
            {styleKeys.length > 0 ? (
              <span className="craft-bundle-summary-badges">
                <Badge size="small" appearance="tint" color="informative">
                  {t('craft.hub.packs.bundleSummary.styleSectionsCount', {
                    count: styleKeys.length,
                  })}
                </Badge>
              </span>
            ) : (
              <span className="craft-bundle-summary-muted">
                {t('craft.hub.packs.bundleSummary.noStyleSections')}
              </span>
            )}
          </dd>
        </div>
        <div className="craft-bundle-summary-row">
          <dt>{t('craft.hub.packs.bundleSummary.plotRuler')}</dt>
          <dd>
            {rulerRaw
              ? rulerSource
                ? t('craft.hub.packs.bundleSummary.plotRulerIncludedWithSource', {
                    source: rulerSource,
                  })
                : t('craft.hub.packs.bundleSummary.plotRulerIncluded')
              : t('craft.hub.packs.bundleSummary.plotRulerMissing')}
          </dd>
        </div>
      </dl>
      <Collapsible
        defaultOpen={false}
        className="craft-bundle-raw-collapsible"
        headerClassName="craft-bundle-raw-trigger"
        bodyClassName="craft-bundle-raw-body"
        header={<span>{t('craft.hub.packs.bundleSummary.rawDataToggle')}</span>}
      >
        <pre className="craft-pack-payload" data-craft-pack-payload="true">
          {JSON.stringify(pack.payload, null, 2)}
        </pre>
      </Collapsible>
    </div>
  );
}
