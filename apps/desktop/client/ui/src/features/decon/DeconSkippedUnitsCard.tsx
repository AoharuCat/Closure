import { memo, useMemo, useState } from 'react';
import type { DeconPassState, DeconUnitErrorKind } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { AlertBanner } from '../../shared/components/feedback';
import { DEFAULT_VIRTUAL_THRESHOLD, VirtualList } from '../../shared/components/VirtualList';
import { deconPassLabel, deconUnitLabel } from './deconView';

export interface DeconSkippedUnitsCardProps {
  passStates: readonly DeconPassState[];
  chapterLabels?: Readonly<Record<number, string>>;
  actionBusy?: boolean;
  onRetryAll: () => void;
  onRetryUnit: (unit: { pass: string; unit: string }) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

function errorKindBadgeMeta(kind: DeconUnitErrorKind | null | undefined): {
  labelKey: string;
  color: 'warning' | 'danger' | 'informative' | 'subtle';
  toneClass: string;
} {
  switch (kind) {
    case 'network_transient':
      return {
        labelKey: 'decon.errorKind.network',
        color: 'warning',
        toneClass: 'decon-skipped-badge--warning',
      };
    case 'rate_limit':
      return {
        labelKey: 'decon.errorKind.rateLimit',
        color: 'warning',
        toneClass: 'decon-skipped-badge--warning',
      };
    case 'content_filter':
      return {
        labelKey: 'decon.errorKind.contentFilter',
        color: 'informative',
        toneClass: '',
      };
    case 'parse_or_schema':
      return {
        labelKey: 'decon.errorKind.parseError',
        color: 'subtle',
        toneClass: '',
      };
    case 'fatal_config':
      return {
        labelKey: 'decon.errorKind.fatal',
        color: 'danger',
        toneClass: 'decon-skipped-badge--danger',
      };
    default:
      return {
        labelKey: 'decon.errorKind.network',
        color: 'warning',
        toneClass: 'decon-skipped-badge--warning',
      };
  }
}

export const DeconSkippedUnitsCard = memo(function DeconSkippedUnitsCard({
  passStates,
  chapterLabels,
  actionBusy = false,
  onRetryAll,
  onRetryUnit,
  t,
}: DeconSkippedUnitsCardProps) {
  const [listOpen, setListOpen] = useState(false);
  const skippedUnits = useMemo(
    () => passStates.filter((row) => row.status === 'skipped_error'),
    [passStates],
  );

  if (skippedUnits.length === 0) return null;

  const formatUnitLabel = (unit: string): string => {
    const parsed = deconUnitLabel(unit, chapterLabels);
    if (parsed === null) return unit;
    if ('literal' in parsed) return parsed.literal;
    return parsed.index !== undefined ? t(parsed.key, { index: parsed.index }) : t(parsed.key);
  };

  const formatPassLabel = (pass: string): string => {
    const label = deconPassLabel(pass);
    return [t(label.stemKey), ...label.suffixKeys.map((k) => t(k))].join('·');
  };

  const renderRow = (row: DeconPassState) => {
    const badge = errorKindBadgeMeta(row.errorKind);
    return (
      <div
        key={`${row.pass}:${row.unit}`}
        className="decon-skipped-row"
        data-decon-skipped-unit={`${row.pass}:${row.unit}`}
      >
        <div className="decon-skipped-row-main">
          <span className="decon-skipped-unit-label">{formatUnitLabel(row.unit)}</span>
          <span className="decon-skipped-pass-label">{formatPassLabel(row.pass)}</span>
          {row.errorNote && (
            <>
              <span className="decon-skipped-sep" aria-hidden="true">
                ·
              </span>
              <span className="decon-skipped-note" title={row.errorNote}>
                {row.errorNote}
              </span>
            </>
          )}
        </div>
        <div className="decon-skipped-row-actions">
          <Badge
            size="small"
            shape="rounded"
            appearance="tint"
            color={badge.color}
            className={badge.toneClass || undefined}
          >
            {t(badge.labelKey)}
          </Badge>
          <Button
            type="button"
            size="small"
            appearance="subtle"
            disabled={actionBusy}
            icon={<FluentIcon name="refresh" />}
            data-testid={`decon-retry-unit-${row.pass}-${row.unit}`}
            onClick={() => onRetryUnit({ pass: row.pass, unit: row.unit })}
          >
            {t('decon.quarantine.retryOne')}
          </Button>
        </div>
      </div>
    );
  };

  const useVirtual = skippedUnits.length >= DEFAULT_VIRTUAL_THRESHOLD;

  return (
    <div className="decon-skipped-card" data-testid="decon-skipped-units-card">
      <AlertBanner
        intent="warning"
        compact
        title={t('decon.quarantine.bannerTitle', { count: skippedUnits.length })}
        action={{
          label: t('decon.quarantine.retryAll'),
          disabled: actionBusy,
          onClick: onRetryAll,
          icon: <FluentIcon name="refresh" />,
          'data-testid': 'decon-skipped-retry-all',
        }}
      >
        {t('decon.quarantine.bannerDesc')}
      </AlertBanner>
      <Collapsible
        open={listOpen}
        onToggle={setListOpen}
        className="decon-skipped-collapsible"
        headerClassName="decon-skipped-collapsible-header"
        bodyClassName="decon-skipped-collapsible-body"
        header={
          <span>
            {t(listOpen ? 'decon.quarantine.collapseList' : 'decon.quarantine.expandList', {
              count: skippedUnits.length,
            })}
          </span>
        }
      >
        {useVirtual ? (
          <VirtualList
            items={skippedUnits}
            getItemKey={(item) => `${item.pass}:${item.unit}`}
            estimateSize={40}
            scrollMode="self"
            className="decon-skipped-vlist"
            renderItem={(item) => renderRow(item)}
          />
        ) : (
          <div className="decon-skipped-list">{skippedUnits.map(renderRow)}</div>
        )}
      </Collapsible>
    </div>
  );
});
