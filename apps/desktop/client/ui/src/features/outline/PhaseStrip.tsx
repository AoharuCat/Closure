import type { OutlinePhase } from '@closure/shared-contracts';
import { Button, FluentIcon, Tab, TabList } from '../../shared/components/fluent';
import { AnimatedMetric } from '../../shared/components/motion';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface PhaseStripProps {
  phases: readonly OutlinePhase[];
  activePhaseId: string | null;
  episodeCountByPhase: ReadonlyMap<string, number>;
  pulseTarget: string | null;
  locked: boolean;
  onSelectPhase: (phaseId: string) => void;
  onOpenPhaseSettings: (phaseId: string) => void;
  onAddPhase: () => void;
  t: Translate;
}

/**
 * Wave 8A V3：沙盘模式顶部紧凑分卷切换条。
 * - 每卷胶囊保留 `id="outline-anchor-phase-{id}"` 与 `.is-selected` / `.outline-pulse` 锚点语义；
 * - 行尾仅保留「卷设置」入口（全书分卷鸟瞰切换统一归由页头模式切换承担，避免同屏双按钮重复）。
 */
export function PhaseStrip({
  phases,
  activePhaseId,
  episodeCountByPhase,
  pulseTarget,
  locked,
  onSelectPhase,
  onOpenPhaseSettings,
  onAddPhase,
  t,
}: PhaseStripProps) {
  return (
    <div
      className="outline-phase-strip"
      role="navigation"
      aria-label={t('outlinePage.v3.phaseStripAria')}
      data-testid="outline-phase-strip"
    >
      <div className="outline-phase-strip__pills">
        <TabList
          size="small"
          appearance="subtle"
          className="outline-phase-strip__tablist"
          aria-label={t('outlinePage.v3.phaseStripAria')}
          selectedValue={activePhaseId ?? undefined}
          onTabSelect={(_, data) => onSelectPhase(String(data.value))}
        >
          {phases.map((phase, idx) => {
            const selected = phase.id === activePhaseId;
            const pulsed = pulseTarget === `phase-${phase.id}`;
            const epCount = episodeCountByPhase.get(phase.id) ?? 0;
            const title = phase.title?.trim() || t('outlinePage.untitled');
            return (
              <Tab
                key={phase.id}
                value={phase.id}
                id={`outline-anchor-phase-${phase.id}`}
                data-phase-strip-id={phase.id}
                data-phase-id={phase.id}
                className={[
                  'outline-phase-strip__pill',
                  selected && 'is-selected',
                  pulsed && 'outline-pulse closure-outline-pulse',
                ]
                  .filter(Boolean)
                  .join(' ')}
                title={`${t('outlinePage.v3.phasePillLabel', { n: idx + 1 })} · ${title}`}
                icon={<span className="outline-phase-strip__num">{idx + 1}</span>}
              >
                <span className="outline-phase-strip__label">
                  <span className="outline-phase-strip__name">{title}</span>
                  <AnimatedMetric value={epCount} className="outline-phase-strip__count" />
                </span>
              </Tab>
            );
          })}
        </TabList>
        {!locked && (
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="add" />}
            className="outline-phase-strip__add"
            data-testid="sandbox-add-phase-btn"
            onClick={onAddPhase}
          >
            {t('outlinePage.v3.newPhaseShort')}
          </Button>
        )}
      </div>

      <div className="outline-phase-strip__actions">
        {activePhaseId && (
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="settings" />}
            data-testid="sandbox-phase-settings-btn"
            onClick={() => onOpenPhaseSettings(activePhaseId)}
          >
            {t('outlinePage.v3.phaseSettingsBtn')}
          </Button>
        )}
      </div>
    </div>
  );
}
