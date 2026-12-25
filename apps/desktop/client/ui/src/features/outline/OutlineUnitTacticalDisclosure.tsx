import type { ReactNode } from 'react';
import { LocationRegular } from '@fluentui/react-icons';
import type { ResolvedStoryUnit, VisualOpportunityCandidate } from '@closure/shared-contracts';
import { FluentIcon, Button } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import type { StoryUnitSilentSignals } from '../editor/outlinePanelModel';
import { OutlineVisualDirectorStrip } from './OutlineVisualDirectorStrip';
import type { StoryUnitRouteSummary } from './StoryUnitsSection';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface UnitTacticalCountInput {
  signals: StoryUnitSilentSignals;
  routeSummary: StoryUnitRouteSummary;
  undercurrentCount: number;
  hasVisualCandidate: boolean;
}

/** 汇总单元战术诊断折叠区内的进阶信号、预计暗流与事件 CG 总条数。 */
export function countUnitTacticalItems({
  signals,
  routeSummary,
  undercurrentCount,
  hasVisualCandidate,
}: UnitTacticalCountInput): number {
  let count = 0;
  if (signals.supplyTargets.length > 0) count += 1;
  if (signals.obstacleSolutionStatus === 'paired') count += 1;
  if (signals.obstacleSolutionStatus === 'missing_solution') count += 1;
  if (signals.hasRenewalHook) count += 1;
  if (signals.isFreeformOverride) count += 1;
  if (routeSummary.spanText) count += 1;
  if (undercurrentCount > 0) count += undercurrentCount;
  if (hasVisualCandidate) count += 1;
  return count;
}

export interface OutlineUnitTacticalDisclosureProps {
  unit: ResolvedStoryUnit;
  signals: StoryUnitSilentSignals;
  routeSummary: StoryUnitRouteSummary;
  undercurrentStrip: ReactNode;
  visualCandidate: VisualOpportunityCandidate | null;
  open: boolean;
  panelId: string;
  onOpenUnitInspector: () => void;
  t: Translate;
}

/**
 * 大纲单元战术诊断渐进式披露区：
 * 默认收起 5 类常态信号胶囊、预计暗流条与高潮事件 CG 条，让主视图聚焦 E1–E5 章节内容。
 */
export function OutlineUnitTacticalDisclosure({
  unit,
  signals,
  routeSummary,
  undercurrentStrip,
  visualCandidate,
  open,
  panelId,
  onOpenUnitInspector,
  t,
}: OutlineUnitTacticalDisclosureProps) {
  const hasAnySignal =
    signals.supplyTargets.length > 0 ||
    signals.obstacleSolutionStatus === 'paired' ||
    signals.obstacleSolutionStatus === 'missing_solution' ||
    signals.hasRenewalHook ||
    signals.isFreeformOverride ||
    Boolean(routeSummary.spanText);

  return (
    <SpringCollapse open={open} id={panelId} className="outline-collapse-motion">
      <div className="outline-unit-tactical-panel" data-testid={`unit-tactical-panel-${unit.id}`}>
        {hasAnySignal && (
          <div className="outline-unit-signals">
            {signals.supplyTargets.length > 0 &&
              (() => {
                const supplyText = t('outlinePage.v3.unitSignalSupply', {
                  targets: signals.supplyTargets.map((s) => s.label).join('、'),
                });
                return (
                  <span
                    className="outline-signal-pill outline-signal-pill--supply"
                    data-testid={`unit-signal-supply-${unit.id}`}
                    title={supplyText}
                  >
                    <FluentIcon name="key" width={12} height={12} />
                    <span className="outline-signal-pill__text">{supplyText}</span>
                  </span>
                );
              })()}
            {signals.obstacleSolutionStatus === 'paired' && (
              <span
                className="outline-signal-pill outline-signal-pill--paired"
                data-testid={`unit-signal-paired-${unit.id}`}
                title={t('outlinePage.v3.unitSignalPaired')}
              >
                <FluentIcon name="shield" width={12} height={12} />
                <span className="outline-signal-pill__text">
                  {t('outlinePage.v3.unitSignalPaired')}
                </span>
              </span>
            )}
            {signals.obstacleSolutionStatus === 'missing_solution' && (
              <Button
                appearance="transparent"
                size="small"
                type="button"
                className="outline-signal-pill outline-signal-pill--alert"
                data-testid={`unit-signal-missing-solution-${unit.id}`}
                title={t('outlinePage.v3.unitSignalMissingSolution')}
                onClick={onOpenUnitInspector}
              >
                <FluentIcon name="warning" width={12} height={12} />
                <span className="outline-signal-pill__text">
                  {t('outlinePage.v3.unitSignalMissingSolution')}
                </span>
              </Button>
            )}
            {signals.hasRenewalHook && (
              <span
                className="outline-signal-pill outline-signal-pill--renewal"
                data-testid={`unit-signal-renewal-${unit.id}`}
                title={t('outlinePage.v3.unitSignalRenewal')}
              >
                <FluentIcon name="link" width={12} height={12} />
                <span className="outline-signal-pill__text">
                  {t('outlinePage.v3.unitSignalRenewal')}
                </span>
              </span>
            )}
            {signals.isFreeformOverride && (
              <span
                className="outline-signal-pill outline-signal-pill--override"
                data-testid={`unit-signal-override-${unit.id}`}
                title={unit.intentional_variance_reason || t('outlinePage.v3.unitSignalFreeform')}
              >
                <FluentIcon name="sparkle" width={12} height={12} />
                <span className="outline-signal-pill__text">
                  {t('outlinePage.v3.unitSignalFreeform')}
                </span>
              </span>
            )}
            {routeSummary.spanText && (
              <span
                className="outline-signal-pill outline-signal-pill--route"
                data-testid={`sandbox-unit-route-capsule-${unit.id}`}
                title={`${t('outlinePage.spatial.unitRoutePrefix')}：${routeSummary.stopLabels.join(' → ')}`}
              >
                <LocationRegular aria-hidden="true" />
                <span className="outline-signal-pill__text">{routeSummary.spanText}</span>
              </span>
            )}
          </div>
        )}

        {undercurrentStrip}

        <OutlineVisualDirectorStrip
          candidate={visualCandidate}
          testId={`sandbox-unit-visual-director-${unit.id}`}
          className="outline-sandbox-unit-undercurrent"
        />
      </div>
    </SpringCollapse>
  );
}
