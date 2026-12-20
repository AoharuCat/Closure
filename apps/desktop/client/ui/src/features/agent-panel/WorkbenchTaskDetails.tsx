import { useMemo } from 'react';
import type { ChainModelFallback, WorkbenchTaskView } from '@closure/shared-contracts';
import { Collapsible } from '../../shared/components/Collapsible';
import { Button } from '../../shared/components/fluent';
import {
  EnhancedGoalStatusStrip,
  EnhancedRuntimeErrorBanner,
} from '../../shared/components/enhanced';
import { useEnhancedGenerationRuntime } from '../../shared/hooks/useEnhancedGenerationRuntime';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { modelRouteLabel } from '../../shared/model/modelDisplay';
import { attributeModelFallbacks, ModelFallbackRow } from './modelFallbackView';
import { toolLabel } from './toolMeta';

/** Facts are kept separate: inherited constraints, requests, outcomes and unknown usage. */
export function WorkbenchTaskDetails({
  locale,
  view,
  loading,
  failed,
  modelFallbacks,
  onRefresh,
}: {
  locale: string;
  view?: WorkbenchTaskView;
  loading: boolean;
  failed: boolean;
  modelFallbacks?: readonly ChainModelFallback[];
  onRefresh: () => void;
}) {
  const { t } = useI18n(locale);
  const modelConfig = useAppStore((s) => s.modelConfig);
  const enhancedOperationScope = useMemo(
    () => (view?.operation ? { kind: 'operation' as const, operation: view.operation } : null),
    [view?.operation?.projectPath, view?.operation?.sessionId, view?.operation?.originalRequestId],
  );
  const enhancedRuntime = useEnhancedGenerationRuntime(enhancedOperationScope);
  if (!view)
    return (
      <p className="agent-settings-note" role={failed ? 'alert' : 'status'}>
        {t(loading ? 'workbench.child.loading' : 'workbench.child.unavailable')}
        {failed && (
          <Button appearance="subtle" size="small" onClick={onRefresh}>
            {t('workbench.retry')}
          </Button>
        )}
      </p>
    );
  const current = view.current.status === 'available' ? view.current.value : undefined;
  const currentTask = current?.task.status === 'available' ? current.task.value : undefined;
  const nativeStatus =
    currentTask?.terminalOutcome?.status ??
    (currentTask?.nativeState === 'terminal' ? undefined : currentTask?.nativeState);
  const stateLabels: Record<string, string> = {
    ready: 'ready',
    running: 'running',
    waiting: 'waiting',
    suspended: 'waiting',
    completed: 'completed',
    success: 'completed',
    ok: 'completed',
    failed: 'failed',
    error: 'failed',
    cancelled: 'cancelled',
    aborted: 'cancelled',
    unknown: 'unknown',
  };
  const state = current
    ? (stateLabels[nativeStatus ?? ''] ?? 'observed')
    : view.selection === 'history'
      ? 'history'
      : 'unknown';
  const usage = view.usage.status === 'available' ? view.usage.value : undefined;
  const attempts = usage?.attempts ?? [];
  const { matches: matchedFallbacks, loose: looseFallbacks } = attributeModelFallbacks(
    attempts,
    modelFallbacks,
  );
  const boundary = view.boundary.status === 'available' ? view.boundary.value : undefined;
  const authorities = (items: NonNullable<typeof boundary>['authorities'], source = false) =>
    items.map((item, index) => (
      <div key={item.sessionId}>
        <strong>
          {t(
            source
              ? 'workbench.child.sourceBoundary'
              : index === items.length - 1
                ? 'workbench.child.selectedBoundary'
                : 'workbench.child.ancestorBoundary',
          )}
        </strong>
        <p>
          {item.authority
            ? t(`workbench.${item.authority.state}`)
            : t('workbench.child.boundaryUnavailable')}
        </p>
        {item.nativePermissions && (
          <p>
            {t('workbench.child.nativeConstraints', { value: item.nativePermissions.join(' · ') })}
          </p>
        )}
        {item.authority?.grant && (
          <>
            {(source || item.authority.state !== 'execution') && (
              <p>{t('workbench.child.historicalGrant')}</p>
            )}
            <p>{item.authority.grant.scope.goal}</p>
            <ul>
              {item.authority.grant.scope.targets.map((target) => (
                <li key={JSON.stringify(target)}>
                  {t(`workbench.targets.${target.domain}`)} · {target.id}
                </li>
              ))}
            </ul>
            <p>{item.authority.grant.scope.toolIds.map((id) => toolLabel(id, t)).join(' · ')}</p>
            <p>
              {item.authority.grant.scope.termination.kind === 'task'
                ? t('workbench.untilTaskDone')
                : item.authority.grant.scope.termination.condition}
            </p>
            {item.authority.grant.revokedAtMs !== undefined && (
              <p>{t('workbench.child.revoked')}</p>
            )}
          </>
        )}
      </div>
    ));
  return (
    <div className="workbench-task-details" aria-busy={loading}>
      {failed && <p role="alert">{t('workbench.child.unavailable')}</p>}
      <Collapsible
        className="wb-collapsible"
        headerClassName="wb-collapsible-trigger"
        bodyClassName="wb-collapsible-body"
        header={`${t('workbench.child.details')} · ${t(`workbench.child.states.${state}`)}`}
      >
        {view.goal.status === 'available' ? (
          <div>
            <strong>{t('workbench.child.goal')}</strong>
            <p>{view.goal.value.text}</p>
          </div>
        ) : (
          <p>{t('workbench.child.goalUnavailable')}</p>
        )}
        {current && current.cancellation !== 'not-requested' && (
          <p>{t(`workbench.child.cancellation.${current.cancellation}`)}</p>
        )}
        {currentTask?.terminalOutcome?.reason && <p>{currentTask.terminalOutcome.reason}</p>}
        {view.selection === 'history' && view.tasks.some((task) => task.terminalOutcome) && (
          <Collapsible
            className="wb-collapsible"
            headerClassName="wb-collapsible-trigger"
            bodyClassName="wb-collapsible-body"
            header={t('workbench.child.outcomes')}
          >
            {view.tasks
              .filter((task) => task.terminalOutcome)
              .map((task) => (
                <p key={task.taskId}>
                  {t('workbench.child.taskOutcome', {
                    id: task.taskId,
                    state: t(
                      `workbench.child.states.${stateLabels[task.terminalOutcome!.status] ?? 'unknown'}`,
                    ),
                  })}
                  {task.terminalOutcome?.reason && ` · ${task.terminalOutcome.reason}`}
                </p>
              ))}
          </Collapsible>
        )}
        <Collapsible
          className="wb-collapsible"
          headerClassName="wb-collapsible-trigger"
          bodyClassName="wb-collapsible-body"
          header={t('workbench.child.boundary')}
        >
          {boundary ? (
            authorities(boundary.authorities)
          ) : (
            <p>{t('workbench.child.boundaryUnavailable')}</p>
          )}
          {boundary?.sourceConstraints && (
            <Collapsible
              className="wb-collapsible"
              headerClassName="wb-collapsible-trigger"
              bodyClassName="wb-collapsible-body"
              header={t('workbench.child.sourceConstraints')}
            >
              <p className="agent-settings-note">{t('workbench.child.sourceConstraintsHint')}</p>
              {boundary.sourceConstraints.status === 'available' ? (
                boundary.sourceConstraints.value.map((source) => (
                  <div key={JSON.stringify(source.target)}>
                    <p>
                      {t('workbench.child.sourceTask', {
                        id: source.target.sessionId,
                        entry: source.target.answerEntryId,
                      })}
                    </p>
                    <p>
                      {t('workbench.child.budgetOrigin', { id: source.budgetOperation.sessionId })}
                    </p>
                    {authorities(source.authorities, true)}
                  </div>
                ))
              ) : (
                <p>{t('workbench.child.sourceConstraintsUnavailable')}</p>
              )}
            </Collapsible>
          )}
          <p className="agent-settings-note">{t('workbench.child.boundaryHint')}</p>
        </Collapsible>
        <Collapsible
          className="wb-collapsible"
          headerClassName="wb-collapsible-trigger"
          bodyClassName="wb-collapsible-body"
          header={t('workbench.child.usage')}
        >
          {usage ? (
            <>
              <p>
                {t('workbench.child.tokens', { count: usage.knownTokens.toLocaleString(locale) })}
              </p>
              <p>{t('workbench.child.calls', { count: usage.calls })}</p>
              {usage.hasUnknown && <p>{t('workbench.child.unknownUsage')}</p>}
              {usage.heldTokens > 0 && (
                <p>
                  {t('workbench.child.heldTokens', {
                    count: usage.heldTokens.toLocaleString(locale),
                  })}
                </p>
              )}
              {usage.hasViolation && <p>{t('workbench.child.budgetViolation')}</p>}
              <p className="agent-settings-note">{t('workbench.child.usageScope')}</p>
              <p>{t('workbench.child.costUnknown')}</p>
              {attempts.map((attempt, index) => {
                const matchedChain = matchedFallbacks[index] ?? [];
                return (
                  <div key={attempt.attemptId}>
                    <p>
                      {t('workbench.child.route', {
                        model: modelRouteLabel(modelConfig, attempt.modelRef),
                      })}
                    </p>
                    {attempt.physicalTarget ? (
                      <p>
                        {t('workbench.child.physicalRoute', {
                          model: modelRouteLabel(modelConfig, attempt.physicalTarget.modelRef),
                          index: attempt.physicalTarget.fallbackIndex,
                        })}
                      </p>
                    ) : (
                      <p>{t('workbench.child.physicalUnknown')}</p>
                    )}
                    {matchedChain.map((fallback) => (
                      <ModelFallbackRow
                        key={`${fallback.runId}:${fallback.nodeId}:${fallback.attempt}`}
                        modelConfig={modelConfig}
                        fallback={fallback}
                        t={t}
                      />
                    ))}
                    <p>
                      {t('workbench.child.knownAttemptTokens', {
                        count:
                          attempt.tokens === undefined
                            ? t('workbench.child.unknown')
                            : attempt.tokens.toLocaleString(locale),
                      })}
                    </p>
                  </div>
                );
              })}
            </>
          ) : (
            <p>{t('workbench.child.unknownUsage')}</p>
          )}
          {looseFallbacks.length > 0 && (
            <div className="workbench-child-fallbacks">
              {looseFallbacks.map((fallback, index) => (
                <ModelFallbackRow
                  key={`${fallback.runId}:${fallback.nodeId}:${fallback.attempt}:${index}`}
                  modelConfig={modelConfig}
                  fallback={fallback}
                  t={t}
                />
              ))}
            </div>
          )}
        </Collapsible>
        {(enhancedRuntime.goals.length > 0 || enhancedRuntime.status === 'error') && (
          <Collapsible
            className="wb-collapsible"
            headerClassName="wb-collapsible-trigger"
            bodyClassName="wb-collapsible-body"
            header={t('enhancedRuntime.taskDetails.sectionTitle')}
          >
            {enhancedRuntime.status === 'error' && (
              <EnhancedRuntimeErrorBanner
                compact
                locale={locale}
                onRetry={() => {
                  void enhancedRuntime.refresh();
                }}
              />
            )}
            {enhancedRuntime.goals.length > 0 && (
              <div className="enhanced-goal-strip-stack">
                {enhancedRuntime.goals.map((entry) => (
                  <EnhancedGoalStatusStrip
                    key={`${entry.goal.ref.operation.originalRequestId}:${entry.goal.ref.goalKey}`}
                    entry={entry}
                    locale={locale}
                  />
                ))}
              </div>
            )}
          </Collapsible>
        )}
      </Collapsible>
    </div>
  );
}
