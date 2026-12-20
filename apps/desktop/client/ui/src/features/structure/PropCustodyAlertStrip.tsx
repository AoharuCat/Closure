import { useState } from 'react';
import { Badge, Button, FluentIcon, Tooltip, controlSize } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type { PropCustodyAlertItem } from './propCustodyRadar';

export interface PropCustodyAlertStripProps {
  alerts: readonly PropCustodyAlertItem[];
  onOpenPropCard: (propId: string) => void;
  gridRow?: number;
}

const DEFAULT_VISIBLE_ALERTS = 4;

/**
 * Compact silent-by-default prop tracking strip embedded inside `ForeshadowRadarBand`.
 * Renders `null` when there are zero custody-split or stale-appearance alerts.
 */
export function PropCustodyAlertStrip({
  alerts,
  onOpenPropCard,
  gridRow = 2,
}: PropCustodyAlertStripProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const [expanded, setExpanded] = useState(false);

  if (alerts.length === 0) return null;

  const visible = expanded ? alerts : alerts.slice(0, DEFAULT_VISIBLE_ALERTS);
  const hiddenCount = Math.max(0, alerts.length - visible.length);

  return (
    <div
      className="structure-radar-prop-strip"
      data-testid="prop-custody-alert-strip"
      role="region"
      aria-label={t('structure.radar.propCustody.regionLabel')}
      style={{
        gridColumn: '1 / -1',
        gridRow,
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 'var(--space-xs, 6px)',
        padding: '4px 10px',
        borderBottom: '1px solid var(--layer-stroke)',
      }}
    >
      <Badge
        appearance="tint"
        color="warning"
        size="small"
        icon={<FluentIcon name="archive" width={12} height={12} />}
        data-testid="prop-custody-alert-summary"
      >
        {t('structure.radar.propCustody.summary', { n: alerts.length })}
      </Badge>

      {visible.map((alert) => {
        const text =
          alert.kind === 'custody_split'
            ? t('structure.radar.propCustody.splitItem', {
                name: alert.propName,
                owner: alert.ownerLabel ?? alert.ownerId ?? '',
                holder: alert.holderLabel ?? alert.holderId ?? '',
              })
            : alert.neverMentioned
              ? t('structure.radar.propCustody.neverSeenItem', {
                  name: alert.propName,
                  gap: alert.chapterGap ?? 0,
                })
              : t('structure.radar.propCustody.staleItem', {
                  name: alert.propName,
                  gap: alert.chapterGap ?? 0,
                });
        const badgeLabel =
          alert.kind === 'custody_split'
            ? t('structure.radar.propCustody.splitBadge')
            : t('structure.radar.propCustody.staleBadge');
        return (
          <span
            key={alert.id}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              maxWidth: '100%',
            }}
          >
            <Badge
              appearance="tint"
              color={alert.kind === 'custody_split' ? 'warning' : 'informative'}
              size="small"
            >
              {badgeLabel}
            </Badge>
            <Tooltip label={t('structure.radar.propCustody.openCardHint')}>
              <Button
                appearance="subtle"
                size={controlSize.compact}
                icon={<FluentIcon name="archive" width={12} height={12} />}
                data-testid="prop-custody-alert-btn"
                data-prop-id={alert.propId}
                data-alert-kind={alert.kind}
                onClick={() => onOpenPropCard(alert.propId)}
                style={{
                  borderRadius: 'var(--radius-sm, 4px)',
                  maxWidth: 300,
                }}
              >
                <span
                  style={{
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {text}
                </span>
              </Button>
            </Tooltip>
          </span>
        );
      })}

      {alerts.length > DEFAULT_VISIBLE_ALERTS && (
        <Button
          appearance="subtle"
          size={controlSize.compact}
          data-testid="prop-custody-alert-toggle"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded
            ? t('structure.radar.propCustody.showLess')
            : t('structure.radar.propCustody.showMore', { n: hiddenCount })}
        </Button>
      )}
    </div>
  );
}
