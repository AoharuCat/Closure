import { useEffect, useMemo, useState } from 'react';
import { callDesktopOptional } from '../../../shared/api/callDesktop';
import { Badge, FluentIcon } from '../../../shared/components/fluent';
import { SegmentedControl } from '../../../shared/components/SegmentedControl';
import { ContentTransition } from '../../../shared/components/motion';
import { useI18n } from '../../../shared/i18n/useI18n';
import { useAppStore } from '../../../shared/store/appStore';
import { resolveUiAllowAdult } from '../../craft/craftHubNavigation';
import { readCoreCharacters, readDecisionsFromDoc } from './arcsDecisionsModel';
import { ArcsAndDecisionsPanel } from './ArcsAndDecisionsPanel';
import { readPromiseRegistry, resolvePromiseScope } from './promiseLedgerModel';
import { PromiseLedgerPanel } from './PromiseLedgerPanel';
import './promisesArcsTab.css';

export interface PromisesAndArcsTabProps {
  onSelectScene: (sceneId: string) => void;
  onJumpToSettingCard?: (cardId: string) => void;
}

type PromisesArcsSubView = 'ledger' | 'arcs';

export function PromisesAndArcsTab({
  onSelectScene,
  onJumpToSettingCard,
}: PromisesAndArcsTabProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { tOr } = useI18n(resolvedLocale);
  const [subView, setSubView] = useState<PromisesArcsSubView>('ledger');
  const currentProject = useAppStore((s) => s.currentProject);
  const projectPath = currentProject?.path ?? '';
  const projectWritingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const rawPromiseRegistry = useAppStore((s) => s.creativeFields.promise_registry);
  const rawAssetCards = useAppStore((s) => s.creativeFields.asset_cards);

  const allowAdult = useMemo(
    () => resolveUiAllowAdult(currentProject, projectWritingRulesByPath),
    [currentProject, projectWritingRulesByPath],
  );

  const promiseCount = useMemo(() => {
    const reg = readPromiseRegistry(rawPromiseRegistry);
    return reg.promises.filter((p) => allowAdult || resolvePromiseScope(p) !== 'adult_only').length;
  }, [rawPromiseRegistry, allowAdult]);

  const coreCharacterCount = useMemo(
    () => readCoreCharacters(rawAssetCards, allowAdult).length,
    [rawAssetCards, allowAdult],
  );

  const [decisionCount, setDecisionCount] = useState(
    () => readDecisionsFromDoc(currentProject, allowAdult).length,
  );

  useEffect(() => {
    let cancelled = false;
    const fallback = readDecisionsFromDoc(currentProject, allowAdult).length;
    setDecisionCount(fallback);
    if (!projectPath) return undefined;
    void (async () => {
      try {
        const doc = await callDesktopOptional('project', 'loadProjectDocument', projectPath);
        if (!cancelled) {
          setDecisionCount(readDecisionsFromDoc(doc ?? currentProject, allowAdult).length);
        }
      } catch {
        if (!cancelled) setDecisionCount(fallback);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectPath, currentProject, allowAdult]);

  const arcsAndDecisionsCount = coreCharacterCount + decisionCount;

  return (
    <div className="pa-tab-root" data-testid="promises-arcs-tab">
      <div className="pa-subbar">
        <div className="pa-subbar-left">
          <SegmentedControl<PromisesArcsSubView>
            size="sm"
            variant="pill"
            value={subView}
            onChange={setSubView}
            aria-label={tOr('structure.v3.tab4.subViewAria', '伏笔与弧光子视图')}
            options={[
              {
                value: 'ledger',
                label: tOr('structure.v3.tab4.subViewLedger', '伏笔账本'),
                icon: <FluentIcon name="pin" />,
                badge: (
                  <Badge appearance="tint" size="small" className="pa-badge-sm pa-tabular">
                    {promiseCount}
                  </Badge>
                ),
                testId: 'pa-subtab-ledger',
              },
              {
                value: 'arcs',
                label: tOr('structure.v3.tab4.subViewArcs', '弧光与创作决策'),
                icon: <FluentIcon name="people" />,
                badge: (
                  <Badge
                    appearance="tint"
                    size="small"
                    className="pa-badge-sm pa-tabular"
                    data-testid="pa-subtab-arcs-count"
                  >
                    {arcsAndDecisionsCount}
                  </Badge>
                ),
                testId: 'pa-subtab-arcs',
              },
            ]}
          />
        </div>
        <div className="pa-subbar-right">
          <span className="pa-section-meta">
            {subView === 'ledger'
              ? tOr(
                  'structure.v3.tab4.ledgerHint',
                  '统一三轨里程碑：规划排期 · 正文提及 · 正文实证',
                )
              : tOr('structure.v3.tab4.arcsHint', '全书 S/A 核心角色弧光雷达与创作决策台账')}
          </span>
        </div>
      </div>

      <div className="pa-scroll-body">
        <ContentTransition transitionKey={subView} distance={4}>
          {subView === 'ledger' ? (
            <PromiseLedgerPanel
              allowAdult={allowAdult}
              resolvedLocale={resolvedLocale}
              onSelectScene={onSelectScene}
            />
          ) : (
            <ArcsAndDecisionsPanel
              allowAdult={allowAdult}
              resolvedLocale={resolvedLocale}
              onJumpToSettingCard={onJumpToSettingCard}
              onDecisionsCountChange={setDecisionCount}
            />
          )}
        </ContentTransition>
      </div>
    </div>
  );
}
