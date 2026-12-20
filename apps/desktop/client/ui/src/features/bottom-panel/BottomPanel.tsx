import type { KeyboardEvent } from 'react';
import { useAppStore, type BottomPanelTab } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { useShallow } from 'zustand/react/shallow';
import { Button, FluentIcon, type FluentIconName } from '../../shared/components/fluent';
import { NavIndicator } from '../../shared/components/NavIndicator';
import { ContentTransition } from '../../shared/components/motion';
import { PanelBody, PanelHeaderAction, PanelShell } from '../../shared/components/panel';
import { TaskFeedPanel } from '../tasks/TaskFeedPanel';
import { OutputPanel } from './OutputPanel';
import { LintPanel } from './LintPanel';
import { useBottomPanelLayout } from './useBottomPanelLayout';
import './BottomPanel.css';

const tabs: { key: BottomPanelTab; icon: FluentIconName; i18nKey: string }[] = [
  { key: 'output', icon: 'code', i18nKey: 'bottomPanel.output' },
  { key: 'tasks', icon: 'check', i18nKey: 'bottomPanel.tasks' },
  { key: 'lint', icon: 'dataUsage', i18nKey: 'bottomPanel.lint' },
];

const tabDomId = (key: BottomPanelTab) => `bottom-panel-tab-${key}`;
const PANEL_DOM_ID = 'bottom-panel-tabpanel';

/**
 * 底部面板统一外壳（PanelShell chrome 表面）：
 * - 单层顶栏：左侧 WAI-ARIA `tablist` + 横向 `NavIndicator`，右侧承载当前激活页的上下文动作
 *   （输出页「清空输出」、任务页「清理已完成」）与「收起面板」动作，消除二级工具栏叠层独叠。
 */
export function BottomPanel() {
  const {
    activeBottomTab,
    setActiveBottomTab,
    toggleBottomPanel,
    outputEntries,
    clearOutputEntries,
    bgTasks,
    clearFinishedBgTasks,
    resolvedLocale,
  } = useAppStore(
    useShallow((s) => ({
      activeBottomTab: s.activeBottomTab,
      setActiveBottomTab: s.setActiveBottomTab,
      toggleBottomPanel: s.toggleBottomPanel,
      outputEntries: s.outputEntries,
      clearOutputEntries: s.clearOutputEntries,
      bgTasks: s.bgTasks,
      clearFinishedBgTasks: s.clearFinishedBgTasks,
      resolvedLocale: s.resolvedLocale,
    })),
  );

  const { t } = useI18n(resolvedLocale);
  const { maximized, toggleMaximized } = useBottomPanelLayout();
  const hasFinishedTasks = bgTasks.some((task) => task.status !== 'running');

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const currentIndex = tabs.findIndex((item) => item.key === activeBottomTab);
    if (currentIndex < 0) return;
    let nextIndex = -1;
    if (event.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % tabs.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (currentIndex + tabs.length - 1) % tabs.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = tabs.length - 1;
    }
    if (nextIndex < 0) return;
    event.preventDefault();
    const nextTab = tabs[nextIndex]!;
    setActiveBottomTab(nextTab.key);
    document.getElementById(tabDomId(nextTab.key))?.focus();
  };

  return (
    <PanelShell className="bottom-panel" aria-label={t('bottomPanel.title')}>
      <div className="closure-panel__header bottom-panel-header">
        <div
          className="bottom-panel-tabs"
          role="tablist"
          aria-label={t('bottomPanel.tabsLabel')}
          onKeyDown={handleTabKeyDown}
        >
          {tabs.map((tab) => {
            const selected = activeBottomTab === tab.key;
            return (
              <button
                key={tab.key}
                id={tabDomId(tab.key)}
                type="button"
                role="tab"
                className={`bottom-panel-tab${selected ? ' bottom-panel-tab-active' : ''}`}
                aria-selected={selected}
                aria-controls={PANEL_DOM_ID}
                tabIndex={selected ? 0 : -1}
                onClick={() => setActiveBottomTab(tab.key)}
              >
                <FluentIcon name={tab.icon} className="bottom-panel-tab-icon" />
                {t(tab.i18nKey)}
              </button>
            );
          })}
          <NavIndicator
            orientation="horizontal"
            selector='[aria-selected="true"]'
            selectionKey={activeBottomTab}
          />
        </div>
        <div className="closure-panel__actions">
          {activeBottomTab === 'output' && (
            <PanelHeaderAction
              className="output-console-clear"
              icon={<FluentIcon name="delete" className="output-console-clear-icon" />}
              label={t('bottomPanel.clearOutput')}
              disabled={outputEntries.length === 0}
              onClick={clearOutputEntries}
            />
          )}
          {activeBottomTab === 'tasks' && hasFinishedTasks && (
            <Button
              size="small"
              appearance="subtle"
              className="bottom-panel-action-btn task-feed-clear"
              icon={<FluentIcon name="delete" />}
              onClick={clearFinishedBgTasks}
            >
              {t('tasks.clearFinished')}
            </Button>
          )}
          <PanelHeaderAction
            icon={<FluentIcon name={maximized ? 'splitHorizontal' : 'chevronUp'} />}
            label={t(maximized ? 'bottomPanel.restore' : 'bottomPanel.maximize')}
            data-testid="bottom-panel-maximize-btn"
            pressed={maximized}
            onClick={toggleMaximized}
          />
          <PanelHeaderAction
            icon={<FluentIcon name="chevronDown" />}
            label={t('bottomPanel.collapse')}
            onClick={toggleBottomPanel}
          />
        </div>
      </div>
      <PanelBody
        id={PANEL_DOM_ID}
        role="tabpanel"
        aria-labelledby={tabDomId(activeBottomTab)}
        className="bottom-panel-content"
      >
        <ContentTransition
          transitionKey={activeBottomTab}
          className="closure-bottom-panel-tab-content"
        >
          {activeBottomTab === 'tasks' ? (
            <TaskFeedPanel />
          ) : activeBottomTab === 'lint' ? (
            <LintPanel t={t} />
          ) : (
            <OutputPanel />
          )}
        </ContentTransition>
      </PanelBody>
    </PanelShell>
  );
}
