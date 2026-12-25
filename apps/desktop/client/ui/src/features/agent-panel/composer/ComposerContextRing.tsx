import '../agent-composer-menus.css';
import { memo, useState } from 'react';
import { Button, Popover, PopoverSurface, PopoverTrigger } from '../../../shared/components/fluent';
import { AnimatedMetric } from '../../../shared/components/motion';
import type { ContextUsageSnapshot } from '../../../shared/store/agentEvents';
import { AgentFluentIcon } from '../fluentAgentIcons';

export interface ComposerContextRingProps {
  usage?: ContextUsageSnapshot;
  projectPath?: string;
  sessionId: string | null;
  running: boolean;
  readonly: boolean;
  onOpenInspector: () => void;
  onCompact: () => Promise<void> | void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

const RING_RADIUS = 6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function formatPercent(rawPct: number): string {
  const clamped = Math.max(0, rawPct);
  if (clamped >= 100 || Math.abs(clamped - Math.round(clamped)) < 0.05) {
    return `${Math.round(clamped)}%`;
  }
  return `${clamped.toFixed(1)}%`;
}

export const ComposerContextRing = memo(function ComposerContextRing({
  usage,
  projectPath,
  sessionId,
  running,
  readonly,
  onOpenInspector,
  onCompact,
  t,
}: ComposerContextRingProps) {
  const [open, setOpen] = useState(false);
  const [compacting, setCompacting] = useState(false);

  if (!usage || usage.windowTokens === null || usage.windowTokens <= 0) {
    return null;
  }

  const rawPct = (usage.usedTokens / usage.windowTokens) * 100;
  const clampedRawPct = Math.max(0, rawPct);
  const clampedPct = Math.min(100, clampedRawPct);
  const isRedline = rawPct >= usage.redlinePercent;
  const isWarning = !isRedline && rawPct >= Math.max(60, usage.redlinePercent - 15);
  const pctLabel = formatPercent(rawPct);
  const pctDecimals =
    clampedRawPct >= 100 || Math.abs(clampedRawPct - Math.round(clampedRawPct)) < 0.05 ? 0 : 1;
  const pctMetricValue =
    pctDecimals === 0 ? Math.round(clampedRawPct) : Number(clampedRawPct.toFixed(1));
  const pctFormat = {
    useGrouping: false,
    minimumFractionDigits: pctDecimals,
    maximumFractionDigits: pctDecimals,
  };
  const dashOffset = RING_CIRCUMFERENCE * (1 - clampedPct / 100);
  const tokenSummary = `${usage.usedTokens.toLocaleString()} / ${usage.windowTokens.toLocaleString()} tokens`;

  const handleOpenInspector = () => {
    setOpen(false);
    onOpenInspector();
  };

  const handleCompact = async () => {
    if (compacting || running || readonly || !sessionId) return;
    setCompacting(true);
    try {
      await onCompact();
      setOpen(false);
    } finally {
      setCompacting(false);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(_, data) => setOpen(data.open)}
      positioning={{ position: 'above', align: 'start', offset: { mainAxis: 8 } }}
      trapFocus={false}
    >
      <PopoverTrigger disableButtonEnhancement>
        <Button
          appearance="transparent"
          size="small"
          type="button"
          className={`agent-context-usage composer-context-ring${isRedline ? ' is-redline' : ''}${isWarning ? ' is-warning' : ''}`}
          title={tokenSummary}
          aria-label={t('agent.contextUsageAria', { percent: pctLabel, summary: tokenSummary })}
          data-redline={isRedline ? 'true' : 'false'}
        >
          <svg
            className="composer-context-ring-svg"
            width="16"
            height="16"
            viewBox="0 0 16 16"
            aria-hidden="true"
            focusable="false"
          >
            <circle
              className="composer-context-ring-track"
              cx="8"
              cy="8"
              r={RING_RADIUS}
              fill="none"
              strokeWidth="1.75"
            />
            <circle
              className="composer-context-ring-fill"
              cx="8"
              cy="8"
              r={RING_RADIUS}
              fill="none"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeDasharray={RING_CIRCUMFERENCE}
              strokeDashoffset={dashOffset}
              transform="rotate(-90 8 8)"
            />
          </svg>
          <AnimatedMetric
            value={pctMetricValue}
            locales="en-US"
            format={pctFormat}
            suffix="%"
            className="agent-context-usage-text composer-context-ring-pct"
          />
        </Button>
      </PopoverTrigger>
      <PopoverSurface className="composer-context-popover">
        <div className="composer-context-popover-head">
          <span className="composer-context-popover-title">{t('usagePanel.contextBarLabel')}</span>
          <span className="agent-context-usage-est">{t('usagePanel.contextBarEstimated')}</span>
        </div>
        <div className="composer-context-popover-metrics">
          <span className="composer-context-popover-tokens">{tokenSummary}</span>
          <AnimatedMetric
            value={pctMetricValue}
            locales="en-US"
            format={pctFormat}
            suffix="%"
            className={`composer-context-popover-pct${isRedline ? ' is-redline' : ''}`}
          />
        </div>
        <div className="composer-context-popover-bar" aria-hidden="true">
          <div
            className={`composer-context-popover-bar-fill${isRedline ? ' is-redline' : ''}${isWarning ? ' is-warning' : ''}`}
            style={{ width: `${clampedPct}%` }}
          />
        </div>
        <div className="composer-context-popover-meta">
          <span>{t('agent.contextUsageRedline', { percent: usage.redlinePercent })}</span>
        </div>
        <div className="composer-context-popover-actions">
          <Button
            type="button"
            appearance="subtle"
            size="small"
            className="composer-context-popover-btn"
            icon={<AgentFluentIcon name="layers" />}
            disabled={!projectPath || !sessionId}
            onClick={handleOpenInspector}
          >
            {t('agent.composerOpenContextInspector')}
          </Button>
          <Button
            type="button"
            appearance="subtle"
            size="small"
            className="composer-context-popover-btn"
            icon={<AgentFluentIcon name="compress" />}
            disabled={!sessionId || running || readonly || compacting}
            onClick={() => {
              void handleCompact();
            }}
          >
            {compacting ? t('agent.compactingContext') : t('agent.composerCompactNow')}
          </Button>
        </div>
      </PopoverSurface>
    </Popover>
  );
});
