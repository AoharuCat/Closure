import { useMemo } from 'react';
import {
  summarizeActivationGatesPlain,
  type ActivationGateTargetLike,
} from '@closure/shared-contracts/renderer';
import { Badge, FluentIcon, Tooltip, makeStyles } from '../../shared/components/fluent';

type TranslateOr = (
  key: string,
  fallback: string,
  vars?: Record<string, string | number>,
) => string;

const useGateBadgeStyles = makeStyles({
  lineRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 'var(--space-2xs)',
    minWidth: 0,
    maxWidth: '100%',
  },
  lineBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 'var(--space-3xs)',
    maxWidth: '100%',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: 'var(--fontSizeBase100, 11px)',
    lineHeight: '16px',
    paddingInline: 'var(--space-xs)',
    borderRadius: 'var(--radius-sm)',
  },
  compactBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '2px',
    fontSize: 'var(--fontSizeBase100, 11px)',
    lineHeight: '15px',
    paddingInline: 'var(--space-2xs)',
    borderRadius: 'var(--radius-sm)',
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  text: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
  },
});

/**
 * Zero-Zod 1-line read-only badge summarizing `activationGates` / `activationCondition`
 * on a setting card. Returns `null` when no condition is configured.
 */
export function SettingGateBadge({
  target,
  variant = 'line',
  tOr,
}: {
  target: ActivationGateTargetLike | null | undefined;
  variant?: 'line' | 'compact';
  tOr: TranslateOr;
}) {
  const styles = useGateBadgeStyles();
  const gateLabels = useMemo(
    () => ({
      and: tOr('settingPage.gateBadge.op.and', '且'),
      or: tOr('settingPage.gateBadge.op.or', '或'),
      not: tOr('settingPage.gateBadge.op.not', '非'),
      exists: tOr('settingPage.gateBadge.op.exists', '存在'),
      contains: tOr('settingPage.gateBadge.op.contains', '包含'),
      length: tOr('settingPage.gateBadge.op.length', '长度'),
    }),
    [tOr],
  );
  const summary = useMemo(
    () => summarizeActivationGatesPlain(target, gateLabels),
    [target, gateLabels],
  );

  if (!summary.hasGates) return null;

  const activateLabel = tOr('settingPage.gateBadge.activatePrefix', '启用');
  const suppressLabel = tOr('settingPage.gateBadge.suppressPrefix', '屏蔽');

  const localizedClauses = summary.clauses.map((clause) => {
    const prefix = clause.effect === 'suppress' ? suppressLabel : activateLabel;
    const base = `${prefix}: ${clause.plainPhrase}`;
    return clause.tableRef ? `${base} [${clause.tableRef}]` : base;
  });

  const tooltipLines = [
    tOr('settingPage.gateBadge.tooltipTitle', '生效条件（只读，共 {count} 条）', {
      count: summary.totalCount,
    }),
    ...localizedClauses,
  ].join('\n');

  const oneLineText =
    localizedClauses.slice(0, 2).join(' · ') +
    (localizedClauses.length > 2 ? ` (+${localizedClauses.length - 2})` : '');

  const color =
    summary.suppressCount > 0 && summary.activateCount === 0 ? 'warning' : 'informative';

  if (variant === 'compact') {
    return (
      <Tooltip label={tooltipLines} multiline>
        <Badge
          shape="rounded"
          appearance="tint"
          color={color}
          size="small"
          className={styles.compactBadge}
          data-setting-card-gates-count={summary.totalCount}
        >
          <FluentIcon name="branch" />
          <span>
            {tOr('settingPage.gateBadge.compactLabel', '{count}条条件', {
              count: summary.totalCount,
            })}
          </span>
        </Badge>
      </Tooltip>
    );
  }

  return (
    <div className={styles.lineRow} data-setting-card-gate-badge="true">
      <Tooltip label={tooltipLines} multiline>
        <Badge
          shape="rounded"
          appearance="tint"
          color={color}
          size="small"
          className={styles.lineBadge}
          data-setting-card-gates-count={summary.totalCount}
        >
          <FluentIcon name="branch" />
          <span className={styles.text}>
            {tOr('settingPage.gateBadge.linePrefix', '生效条件')}
            {' · '}
            {oneLineText}
          </span>
        </Badge>
      </Tooltip>
    </div>
  );
}
