import { useCallback, useMemo, useState } from 'react';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { SegmentedControl, type SegmentedOption } from '../../shared/components/SegmentedControl';
import { requestConfirm, showAppToast } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { notifySandboxReadonly } from '../tour/sandboxGuard';
import { getTavernErrorMessage } from './tavernCompatI18n';
import './tavern-compat.css';

export type TavernBindingScope = 'global' | 'project';

export interface TavernBindingScopeBarProps {
  scope: TavernBindingScope;
  onScopeChange: (scope: TavernBindingScope) => void;
  projectPath: string | null;
  hasProjectOverride: boolean;
  isSandboxShowcase: boolean;
  compact?: boolean;
  className?: string;
}

export function TavernBindingScopeBar({
  scope,
  onScopeChange,
  projectPath,
  hasProjectOverride,
  isSandboxShowcase,
  compact = false,
  className,
}: TavernBindingScopeBarProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const resetProjectToGlobal = useTavernCompatStore((s) => s.resetProjectToGlobal);
  const [resetting, setResetting] = useState(false);

  const hasProject = Boolean(projectPath);
  const options = useMemo<readonly SegmentedOption<TavernBindingScope>[]>(
    () => [
      {
        value: 'global',
        label: t('tavernCompat.scope.global'),
        icon: <FluentIcon name="globe" />,
        testId: 'tavern-scope-global',
      },
      {
        value: 'project',
        label: t('tavernCompat.scope.project'),
        icon: <FluentIcon name="book" />,
        disabled: !hasProject,
        title: !hasProject ? t('tavernCompat.scope.noProjectHint') : undefined,
        testId: 'tavern-scope-project',
      },
    ],
    [hasProject, t],
  );

  const handleResetToGlobal = useCallback(async () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(locale);
      return;
    }
    if (!projectPath || resetting) return;
    const confirmed = await requestConfirm({
      title: t('tavernCompat.scope.resetConfirmTitle'),
      message: t('tavernCompat.scope.resetConfirmDesc'),
      confirmLabel: t('tavernCompat.scope.resetToGlobal'),
      cancelLabel: t('tavernCompat.disclaimer.cancel'),
      variant: 'warning',
    });
    if (!confirmed) return;
    setResetting(true);
    try {
      const res = await resetProjectToGlobal(projectPath);
      if (!res.ok) {
        showAppToast({ level: 'error', message: getTavernErrorMessage(t, res.code, res.error) });
        return;
      }
      showAppToast({ level: 'info', message: t('tavernCompat.scope.resetDone') });
    } finally {
      setResetting(false);
    }
  }, [isSandboxShowcase, locale, projectPath, resetProjectToGlobal, resetting, t]);

  const showOverrideStatus = hasProject && scope === 'project' && hasProjectOverride;
  const showInheritingNotice =
    hasProject && scope === 'project' && !hasProjectOverride && !isSandboxShowcase;

  if (compact && !hasProject) {
    return null;
  }

  const rootClass = [
    'tavern-scope-bar',
    compact ? 'tavern-scope-bar--compact' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={rootClass} data-testid="tavern-binding-scope-bar">
      <div className="tavern-scope-bar__row">
        <SegmentedControl
          variant={compact ? 'compact' : 'pill'}
          size="sm"
          aria-label={t('tavernCompat.scope.label')}
          options={options}
          value={hasProject ? scope : 'global'}
          onChange={onScopeChange}
        />

        {showOverrideStatus ? (
          <div className="tavern-scope-bar__status">
            <Badge
              appearance="tint"
              color="brand"
              size="small"
              data-testid="tavern-project-override-badge"
            >
              {t('tavernCompat.scope.overrideBadge')}
            </Badge>
            <Button
              type="button"
              appearance="subtle"
              size="small"
              icon={<FluentIcon name="undo" />}
              disabled={isSandboxShowcase || resetting}
              data-testid="tavern-reset-to-global-btn"
              onClick={() => void handleResetToGlobal()}
            >
              {t('tavernCompat.scope.resetToGlobal')}
            </Button>
          </div>
        ) : null}
      </div>

      {!compact && showInheritingNotice ? (
        <InlineNotice
          intent="info"
          iconName="info"
          compact
          animated={false}
          data-testid="tavern-project-inheriting-notice"
        >
          {t('tavernCompat.scope.inheritingNotice')}
        </InlineNotice>
      ) : null}
    </div>
  );
}
