import {
  WORKBENCH_SOURCE_UPDATE_STAGES,
  type SourceUpdateCatalogRow,
  type WorkbenchSourceUpdateFindResult,
} from '@closure/shared-contracts';
import { Collapsible } from '../../shared/components/Collapsible';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { Badge, Button } from '../../shared/components/fluent';
import { PanelError } from '../../shared/components/panel';
import {
  getCatalogStageState,
  isNotApplicableStageState,
  type SourceUpdateUiError,
} from '../../shared/store/sourceUpdatesStore';
import type { Translate } from '../world-state/worldLabels';
import {
  buildMergedStageDetails,
  formatCompactRequestId,
  isRequestIdCompacted,
} from './sourceUpdateDisplay';

export interface SourceUpdateRefLineProps {
  readonly labelKey: 'sourceUpdates.actionIdentity' | 'sourceUpdates.receiptIdentity';
  readonly rawId: string;
  readonly t: Translate;
}

export function SourceUpdateRefLine({ labelKey, rawId, t }: SourceUpdateRefLineProps) {
  const compactId = formatCompactRequestId(rawId);
  return (
    <>
      <p className="source-updates-identity">{t(labelKey, { id: compactId })}</p>
      {isRequestIdCompacted(rawId) && (
        <Collapsible
          className="closure-disclosure source-updates-tech-disclosure"
          headerClassName="closure-disclosure__trigger"
          bodyClassName="closure-disclosure__body"
          chevron="start"
          chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
          header={t('sourceUpdates.technicalDetails')}
        >
          <p className="source-updates-tech-code">
            {t('sourceUpdates.rawReference', { id: rawId })}
          </p>
        </Collapsible>
      )}
    </>
  );
}

export interface SourceUpdateStageDetailsProps {
  readonly details: ReadonlyArray<string | undefined>;
  readonly t: Translate;
}

export function SourceUpdateStageDetails({ details, t }: SourceUpdateStageDetailsProps) {
  const merged = buildMergedStageDetails(details, t);
  if (merged.summaries.length === 0 && merged.technicalCodes.length === 0) return null;
  return (
    <Collapsible
      className="closure-disclosure"
      headerClassName="closure-disclosure__trigger"
      bodyClassName="closure-disclosure__body"
      chevron="start"
      chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
      header={t('sourceUpdates.resultDetail')}
    >
      {merged.summaries.map((summary) => (
        <p key={summary}>{summary}</p>
      ))}
      {merged.technicalCodes.length > 0 && (
        <Collapsible
          className="closure-disclosure source-updates-tech-disclosure"
          headerClassName="closure-disclosure__trigger"
          bodyClassName="closure-disclosure__body"
          chevron="start"
          chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
          header={t('sourceUpdates.technicalDetails')}
        >
          {merged.technicalCodes.map((code) => (
            <p key={code} className="source-updates-tech-code">
              {code}
            </p>
          ))}
        </Collapsible>
      )}
    </Collapsible>
  );
}

export function SourceUpdateErrorNotice({
  error,
  hasPending,
  controlBusy,
  onRetryPending,
  onRefresh,
  t,
}: {
  readonly error: SourceUpdateUiError | null;
  readonly hasPending: boolean;
  readonly controlBusy: boolean;
  readonly onRetryPending: () => void;
  readonly onRefresh: () => void;
  readonly t: Translate;
}) {
  if (!error) return null;
  if (error === 'reconcileInProgress') {
    return (
      <InlineNotice intent="neutral" compact animated={false} role="status">
        {t('sourceUpdates.errors.reconcileInProgress')}
      </InlineNotice>
    );
  }
  return (
    <PanelError
      message={t(`sourceUpdates.errors.${error}`)}
      onRetry={hasPending ? onRetryPending : onRefresh}
      retryLabel={t(hasPending ? 'sourceUpdates.check' : 'sourceUpdates.refresh')}
      retryDisabled={controlBusy}
    />
  );
}

export function SourceUpdateTaskHistorySection({
  tasks,
  historyReadFailed,
  cursor,
  previousTasks,
  onSelectTask,
  onRefresh,
  onPrevious,
  onNext,
  t,
}: {
  readonly tasks: WorkbenchSourceUpdateFindResult['items'];
  readonly historyReadFailed: boolean;
  readonly cursor: string | null;
  readonly previousTasks: boolean;
  readonly onSelectTask: (task: WorkbenchSourceUpdateFindResult['items'][number]) => void;
  readonly onRefresh: () => void;
  readonly onPrevious: () => void;
  readonly onNext: () => void;
  readonly t: Translate;
}) {
  return (
    <>
      <h3 className="source-updates-subtitle">{t('sourceUpdates.recent')}</h3>
      {historyReadFailed && (
        <AlertBanner intent="error">
          {t('sourceUpdates.errors.historyReadFailed')}
          <Button appearance="subtle" size="small" onClick={onRefresh}>
            {t('sourceUpdates.refresh')}
          </Button>
        </AlertBanner>
      )}
      {tasks.map((task) => (
        <Button
          key={JSON.stringify(task.operation)}
          appearance="subtle"
          className="source-updates-task-row"
          onClick={() => onSelectTask(task)}
        >
          <span>{t('sourceUpdates.scopeCount', { n: task.packet.selections.length })}</span>
          <span>{t(`sourceUpdates.taskStates.${task.state}`)}</span>
        </Button>
      ))}
      {(cursor || previousTasks) && (
        <div className="source-updates-actions">
          <Button appearance="subtle" size="small" disabled={!previousTasks} onClick={onPrevious}>
            {t('sourceUpdates.previousTasks')}
          </Button>
          <Button appearance="subtle" size="small" disabled={!cursor} onClick={onNext}>
            {t('sourceUpdates.moreTasks')}
          </Button>
        </div>
      )}
    </>
  );
}

export function SourceUpdateStageList({
  item,
  t,
}: {
  readonly item: SourceUpdateCatalogRow | undefined;
  readonly t: Translate;
}) {
  return (
    <dl className="source-updates-stages">
      {WORKBENCH_SOURCE_UPDATE_STAGES.map((stage) => {
        const stageState = getCatalogStageState(item, stage);
        const statusValue = !item
          ? 'unavailable'
          : isNotApplicableStageState(stageState)
            ? 'not-applicable'
            : (stageState?.status ?? 'unverified');
        return (
          <div key={stage} data-source-stage={stage}>
            <dt>{t(`sourceUpdates.stages.${stage}`)}</dt>
            <dd>
              <Badge appearance="tint" color={statusValue === 'current' ? 'success' : 'subtle'}>
                {t(`sourceUpdates.states.${statusValue}`)}
              </Badge>
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
