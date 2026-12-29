import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { ChapterCheckpointProfile } from '@closure/shared-contracts';
import {
  Badge,
  FluentIcon,
  Tooltip,
  makeStyles,
  mergeClasses,
  tokens,
} from '../../shared/components/fluent';
import { SegmentedControl, type SegmentedOption } from '../../shared/components/SegmentedControl';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';

export interface ChapterAutonomyControlProps {
  value?: ChapterCheckpointProfile;
  onChange?: (next: ChapterCheckpointProfile) => void;
  disabled?: boolean;
  readOnlySandbox?: boolean;
  compact?: boolean;
  className?: string;
}

const PROFILE_ORDER: readonly ChapterCheckpointProfile[] = [
  'autonomous',
  'final_review',
  'brief_and_final',
];

const PROFILE_KEYS: Readonly<Record<ChapterCheckpointProfile, readonly [string, string]>> = {
  autonomous: [
    'writingPage.autonomy.autonomous.label',
    'writingPage.autonomy.autonomous.description',
  ],
  final_review: [
    'writingPage.autonomy.finalReview.label',
    'writingPage.autonomy.finalReview.description',
  ],
  brief_and_final: [
    'writingPage.autonomy.briefAndFinal.label',
    'writingPage.autonomy.briefAndFinal.description',
  ],
};

const useStyles = makeStyles({
  root: {
    display: 'inline-flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: tokens.spacingHorizontalXS,
    minWidth: 0,
    maxWidth: '100%',
  },
  label: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: tokens.spacingHorizontalXXS,
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground2,
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  rounded: { borderRadius: tokens.borderRadiusMedium, flexShrink: 0 },
});

/**
 * Compact 3-tier single-chapter autonomy / checkpoint profile selector.
 * Automatically locks in the `00000` read-only sandbox with an explanatory tooltip and badge.
 */
export function ChapterAutonomyControl({
  value: controlledValue,
  onChange: controlledOnChange,
  disabled = false,
  readOnlySandbox: readOnlyProp,
  compact = false,
  className,
}: ChapterAutonomyControlProps) {
  const styles = useStyles();
  const { resolvedLocale, currentProject, storeProfile, setStoreProfile } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      currentProject: s.currentProject,
      storeProfile: s.chapterCheckpointProfile,
      setStoreProfile: s.setChapterCheckpointProfile,
    })),
  );
  const { t } = useI18n(resolvedLocale);

  const isSandbox = readOnlyProp ?? isSandboxShowcaseMeta(currentProject);
  const effectiveDisabled = disabled || isSandbox;
  const activeProfile = controlledValue ?? storeProfile;
  const handleChange = (next: ChapterCheckpointProfile) => {
    if (effectiveDisabled) return;
    if (controlledOnChange) controlledOnChange(next);
    else setStoreProfile(next);
  };

  const sandboxHint = t('writingPage.autonomy.sandboxReadonlyHint');
  const options = useMemo<readonly SegmentedOption<ChapterCheckpointProfile>[]>(
    () =>
      PROFILE_ORDER.map((profile) => {
        const [labelKey, descKey] = PROFILE_KEYS[profile];
        return {
          value: profile,
          label: t(labelKey),
          title: isSandbox ? sandboxHint : t(descKey),
          testId: `chapter-autonomy-option-${profile}`,
        };
      }),
    [isSandbox, sandboxHint, t],
  );
  const tooltipText = isSandbox ? sandboxHint : t('writingPage.autonomy.tooltip');

  return (
    <div
      className={mergeClasses(styles.root, className)}
      data-testid="chapter-autonomy-control"
      data-checkpoint-profile={activeProfile}
      data-sandbox-readonly={isSandbox ? 'true' : undefined}
    >
      {!compact ? (
        <Tooltip label={tooltipText}>
          <span className={styles.label}>
            <FluentIcon name="settings" width={13} height={13} />
            <span>{t('writingPage.autonomy.label')}</span>
          </span>
        </Tooltip>
      ) : null}

      <Tooltip label={tooltipText}>
        <span>
          <SegmentedControl<ChapterCheckpointProfile>
            className={styles.rounded}
            size="sm"
            variant="compact"
            value={activeProfile}
            options={options}
            disabled={effectiveDisabled}
            aria-label={t('writingPage.autonomy.ariaLabel')}
            data-testid="chapter-autonomy-radiogroup"
            onChange={handleChange}
          />
        </span>
      </Tooltip>

      {isSandbox ? (
        <Badge
          className={styles.rounded}
          size="small"
          shape="rounded"
          appearance="tint"
          color="warning"
          data-testid="chapter-autonomy-sandbox-badge"
        >
          {t('writingPage.autonomy.sandboxReadonlyHint')}
        </Badge>
      ) : null}
    </div>
  );
}
