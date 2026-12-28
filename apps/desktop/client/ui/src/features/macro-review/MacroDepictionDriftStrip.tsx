import { useEffect, useState } from 'react';
import type { GetDriftLedgerResult } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { getDriftLedger, listDepictionExposure } from '../../shared/api/worldState';
import { hasDesktopMethod } from '../../shared/api/callDesktop';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';

export interface MacroDepictionDriftStripProps {
  projectPath: string;
  onAfterJump?: () => void;
}

export function MacroDepictionDriftStrip({
  projectPath,
  onAfterJump,
}: MacroDepictionDriftStripProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const openLintDepictionDriftView = useAppStore((s) => s.openLintDepictionDriftView);
  const { tOr } = useI18n(resolvedLocale);

  const [cooledCount, setCooledCount] = useState<number | null>(null);
  const [driftStatus, setDriftStatus] = useState<GetDriftLedgerResult['status'] | null>(null);
  const [warningCount, setWarningCount] = useState(0);

  const bridgeReady =
    Boolean(projectPath) &&
    hasDesktopMethod('world', 'listDepictionExposure') &&
    hasDesktopMethod('world', 'getDriftLedger');

  useEffect(() => {
    if (!bridgeReady) {
      setCooledCount(null);
      setDriftStatus(null);
      setWarningCount(0);
      return;
    }
    let cancelled = false;
    void Promise.all([
      listDepictionExposure({ projectPath }),
      getDriftLedger({ projectPath, windowSize: 5 }),
    ])
      .then(([expRes, driftRes]) => {
        if (cancelled) return;
        setCooledCount(expRes.cooledDownCount);
        setDriftStatus(driftRes.status);
        setWarningCount(driftRes.warnings.length);
      })
      .catch(() => {
        if (cancelled) return;
        setCooledCount(null);
        setDriftStatus(null);
        setWarningCount(0);
      });
    return () => {
      cancelled = true;
    };
  }, [bridgeReady, projectPath]);

  const handleOpenLintExposure = () => {
    openLintDepictionDriftView();
    onAfterJump?.();
  };

  if (!bridgeReady || (cooledCount === null && driftStatus === null)) return null;

  const driftLabel =
    driftStatus === 'significant_drift'
      ? tOr('lint.drift.status.significantDrift', '明显漂移')
      : driftStatus === 'mild_drift'
        ? tOr('lint.drift.status.mildDrift', '轻度漂移')
        : driftStatus === 'aligned'
          ? tOr('lint.drift.status.aligned', '与文风基准一致')
          : tOr('lint.drift.status.noBaseline', '尚未建立文风基准');

  const driftColor =
    driftStatus === 'significant_drift'
      ? 'danger'
      : driftStatus === 'mild_drift'
        ? 'warning'
        : driftStatus === 'aligned'
          ? 'success'
          : 'informative';

  return (
    <div className="mr-exposure-strip" data-testid="macro-exposure-drift-strip">
      <div className="mr-exposure-strip__info">
        <FluentIcon name="dataUsage" width={14} height={14} />
        <span className="mr-text">
          {tOr(
            'cocreation.macroReview.exposureStrip.summary',
            '描绘曝光冷却中 {cooled} 项 · 漂移预警 {warnings} 项',
            {
              cooled: cooledCount ?? 0,
              warnings: warningCount,
            },
          )}
        </span>
        {driftStatus ? (
          <Badge size="small" appearance="tint" color={driftColor}>
            {driftLabel}
          </Badge>
        ) : null}
      </div>
      <Button
        size="small"
        appearance="subtle"
        data-testid="macro-open-lint-exposure-btn"
        onClick={handleOpenLintExposure}
      >
        {tOr('cocreation.macroReview.exposureStrip.openBtn', '前往审校面板查看/释放')}
      </Button>
    </div>
  );
}
