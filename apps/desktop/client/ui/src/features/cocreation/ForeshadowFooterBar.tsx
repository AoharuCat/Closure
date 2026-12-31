import { useCallback, useEffect, useState } from 'react';
import { Badge, FluentIcon, Button } from '../../shared/components/fluent';
import {
  getForeshadowFooterReminder,
  hasWorldContinuityBridge,
} from '../../shared/api/cocreationKernel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { formatForeshadowFooterText, type StructuredForeshadowReminder } from './helpers';
import './cocreation.css';

export interface ForeshadowFooterBarProps {
  projectPath?: string;
  projectId?: string;
  currentChapterId?: string | null;
  currentChapterOrder: number;
  refreshTick?: number;
  onOpenGantt: () => void;
}

export function ForeshadowFooterBar({
  projectPath: explicitProjectPath,
  projectId: explicitProjectId,
  currentChapterId = null,
  currentChapterOrder,
  refreshTick = 0,
  onOpenGantt,
}: ForeshadowFooterBarProps) {
  const storeLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const storeProjectPath = useAppStore((s) => s.currentProject?.path ?? '');
  const storeProjectId = useAppStore((s) => s.currentProject?.projectId ?? undefined);
  const promiseRegistry = useAppStore((s) => s.creativeFields.promise_registry);
  const { t } = useI18n(storeLocale);

  const projectPath = explicitProjectPath ?? storeProjectPath;
  const projectId = explicitProjectId ?? storeProjectId;
  const bridgeReady = hasWorldContinuityBridge();

  const [reminder, setReminder] = useState<StructuredForeshadowReminder | null>(null);

  const loadReminder = useCallback(async () => {
    if (!projectPath || !hasWorldContinuityBridge()) {
      setReminder(null);
      return;
    }
    try {
      const res = (await getForeshadowFooterReminder({
        projectPath,
        projectId,
        currentChapterOrder: Math.max(1, currentChapterOrder),
        lookaheadChapters: 3,
        targetChapterId: currentChapterId,
      })) as StructuredForeshadowReminder;
      setReminder(res);
    } catch {
      setReminder(null);
    }
  }, [currentChapterId, currentChapterOrder, projectId, projectPath]);

  useEffect(() => {
    void loadReminder();
  }, [loadReminder, refreshTick, promiseRegistry]);

  if (!bridgeReady || !projectPath) return null;

  const text = reminder
    ? formatForeshadowFooterText(reminder, t)
    : t('cocreation.foreshadow.footer.clear');

  const overdue = reminder?.messageParams?.overdueCount ?? reminder?.overdueCount ?? 0;
  const dueSoon = reminder?.messageParams?.dueSoonCount ?? reminder?.dueSoonCount ?? 0;
  const infoGaps = reminder?.messageParams?.activeInfoGapCount ?? reminder?.activeInfoGapCount ?? 0;

  return (
    <Button
      appearance="transparent"
      size="small"
      type="button"
      className="cc-foreshadow-footer"
      data-testid="cocreation-foreshadow-footer-bar"
      onClick={onOpenGantt}
      title={t('cocreation.foreshadow.footer.openTooltip')}
    >
      <span className="cc-foreshadow-footer__main">
        <FluentIcon name="pin" />
        <span className="cc-foreshadow-footer__text" data-testid="foreshadow-footer-text">
          {text}
        </span>
      </span>
      <span className="cc-foreshadow-footer__badges">
        {overdue > 0 && (
          <Badge size="small" appearance="tint" color="danger">
            {t('cocreation.foreshadow.badge.overdue', { count: overdue })}
          </Badge>
        )}
        {dueSoon > 0 && (
          <Badge size="small" appearance="tint" color="warning">
            {t('cocreation.foreshadow.badge.dueSoon', { count: dueSoon })}
          </Badge>
        )}
        {infoGaps > 0 && (
          <Badge size="small" appearance="tint" color="informative">
            {t('cocreation.foreshadow.badge.infoGap', { count: infoGaps })}
          </Badge>
        )}
        <FluentIcon name="chevronRight" />
      </span>
    </Button>
  );
}

export default ForeshadowFooterBar;
