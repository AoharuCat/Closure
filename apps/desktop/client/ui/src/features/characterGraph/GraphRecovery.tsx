import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  Button,
  FluentIcon,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Tooltip,
} from '../../shared/components/fluent';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import type { GraphCommandController } from './domain/types';
import { tOr, type GraphTranslator } from './uiTypes';

export interface RecoveryRowItem {
  operationId: string;
  status: string;
  layout: boolean;
  identity: string;
}

export function useGraphRecoveryState(
  commands: GraphCommandController | undefined,
  projectId: string,
  t: GraphTranslator,
) {
  const emptyRef = useRef({ operations: [], layouts: [] } as ReturnType<
    GraphCommandController['getSnapshot']
  >);
  const snapshot = useSyncExternalStore(
    commands?.subscribe ?? (() => () => {}),
    commands?.getSnapshot ?? (() => emptyRef.current),
    () => emptyRef.current,
  );
  const semantic = snapshot.operations.filter((item) => item.projectId === projectId);
  const layouts = snapshot.layouts.filter((item) => item.projectId === projectId);
  const settled = [...semantic, ...layouts].filter(
    (item) => !['unknown', 'pending'].includes(item.status),
  );
  const rows: RecoveryRowItem[] = [
    ...semantic
      .filter((item) => item.status !== 'applied')
      .map((item) => ({
        operationId: item.operationId,
        status: item.status,
        layout: false,
        identity: t('operationIdentity', {
          kind: t(`operationKind.${item.operationKind}`),
          target: item.targetId,
          id: item.operationId,
        }),
      })),
    ...layouts
      .filter((item) => item.status !== 'saved')
      .map((item) => ({
        operationId: item.operationId,
        status: item.status,
        layout: true,
        identity: t('operationIdentity', {
          kind: t('operationKind.layout'),
          target: t('viewState'),
          id: item.operationId,
        }),
      })),
  ];
  const unresolvedCount = rows.filter((r) =>
    ['pending', 'unknown', 'not-found'].includes(r.status),
  ).length;
  return { semantic, layouts, settled, rows, unresolvedCount };
}

/**
 * Only renders a warning banner when there are real unrecovered/failed operations.
 * Normal healthy state (even when settled history exists) returns `null`.
 */
export function GraphRecovery({
  commands,
  projectId,
  t,
}: {
  commands: GraphCommandController;
  projectId: string;
  t: GraphTranslator;
}) {
  const { rows } = useGraphRecoveryState(commands, projectId, t);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const resolve = async (operationId: string, layout: boolean, retry: boolean) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      if (layout)
        await (retry ? commands.retryLayout(operationId) : commands.reconcileLayout(operationId));
      else await (retry ? commands.retry(operationId) : commands.reconcile(operationId));
    } catch {
      if (alive.current) setNotice('unknownResult');
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  if (rows.length === 0 && !notice) return null;

  return (
    <AlertBanner intent={rows.length ? 'warning' : 'info'}>
      {notice && (
        <InlineNotice intent="neutral" compact animated={false}>
          {t(notice)}
        </InlineNotice>
      )}
      <div className="closure-character-graph__recovery-rows">
        {rows.map((item) => {
          const action = item.status === 'not-found' ? 'retrySameOperation' : 'reconcile';
          const recoverable = ['unknown', 'not-found'].includes(item.status);
          const status =
            item.status === 'pending'
              ? 'saving'
              : item.status === 'not-found'
                ? 'notApplied'
                : item.layout
                  ? item.status === 'unknown'
                    ? 'unknownLayout'
                    : 'layoutFailed'
                  : item.status === 'unknown'
                    ? 'unknownResult'
                    : item.status;
          return (
            <div
              key={`${item.layout ? 'layout' : 'semantic'}:${item.operationId}`}
              className="closure-character-graph__recovery-row"
            >
              <p>{item.identity}</p>
              <InlineNotice intent="neutral" compact animated={false}>
                {t(status)}
              </InlineNotice>
              {recoverable && (
                <Button
                  size="small"
                  disabled={busy}
                  aria-label={t('actionForOperation', {
                    action: t(action),
                    operation: item.identity,
                  })}
                  onClick={() => {
                    void resolve(item.operationId, item.layout, item.status === 'not-found');
                  }}
                >
                  {t(action)}
                </Button>
              )}
              {!['unknown', 'pending'].includes(item.status) && (
                <Button
                  size="small"
                  disabled={busy}
                  aria-label={t('actionForOperation', {
                    action: t('forgetOperation'),
                    operation: item.identity,
                  })}
                  onClick={() => {
                    if (!commands.forget(item.operationId)) setNotice('forgetBlocked');
                  }}
                >
                  {t('forgetOperation')}
                </Button>
              )}
            </div>
          );
        })}
      </div>
    </AlertBanner>
  );
}

/**
 * Topbar Popover housing settled operation records & clear-history control
 * (replaces the always-visible bottom/top waste banner).
 */
export function GraphHistoryPopover({
  commands,
  projectId,
  t,
}: {
  commands: GraphCommandController;
  projectId: string;
  t: GraphTranslator;
}) {
  const { settled, rows } = useGraphRecoveryState(commands, projectId, t);
  const [notice, setNotice] = useState<string | null>(null);
  const clearSettled = () => {
    const originals = settled.filter(
      (item) => !('originalOperationId' in item && item.originalOperationId),
    );
    const inverses = settled.filter(
      (item) => 'originalOperationId' in item && item.originalOperationId,
    );
    let blocked = false;
    for (const item of [...originals, ...inverses]) {
      if (!commands.forget(item.operationId)) blocked = true;
    }
    setNotice(blocked ? 'forgetBlocked' : null);
  };

  return (
    <Popover positioning="below-end">
      <Tooltip label={tOr(t, 'v2.historyBtn', '操作记录')}>
        <PopoverTrigger disableButtonEnhancement>
          <Button
            type="button"
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="history" />}
            aria-label={tOr(t, 'v2.historyBtn', '操作记录')}
            data-cg-history-trigger="true"
          >
            {rows.length > 0 ? String(rows.length) : undefined}
          </Button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverSurface className="closure-character-graph__diag-popover">
        <div className="char-graph-history-popover">
          <div className="closure-character-graph__diag-title">
            {tOr(t, 'v2.historyTitle', '操作与撤销记录')}
          </div>
          {notice && (
            <InlineNotice intent="warning" compact animated={false}>
              {t(notice)}
            </InlineNotice>
          )}
          {settled.length === 0 && rows.length === 0 ? (
            <p className="closure-character-graph__hint">
              {tOr(t, 'v2.historyEmpty', '暂无已记录的编辑操作')}
            </p>
          ) : (
            <>
              <ul className="char-graph-history-list">
                {settled
                  .slice(-8)
                  .reverse()
                  .map((item) => {
                    const isLayout = !('operationKind' in item);
                    const label = isLayout
                      ? t('operationKind.layout')
                      : t(`operationKind.${item.operationKind}`);
                    return (
                      <li
                        key={`${isLayout ? 'l' : 's'}:${item.operationId}`}
                        className="char-graph-history-item"
                      >
                        <span>{label}</span>
                        <span className="char-graph-history-status">
                          {t(
                            item.status === 'applied' || item.status === 'saved'
                              ? 'saved'
                              : item.status,
                          )}
                        </span>
                      </li>
                    );
                  })}
              </ul>
              {settled.length > 0 && (
                <Button size="small" onClick={clearSettled}>
                  {t('forgetSettled')}
                </Button>
              )}
            </>
          )}
        </div>
      </PopoverSurface>
    </Popover>
  );
}
