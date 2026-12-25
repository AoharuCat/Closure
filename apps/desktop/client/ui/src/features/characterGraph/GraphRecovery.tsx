import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '../../shared/components/fluent';
import type { GraphCommandController } from './domain/types';
import type { GraphTranslator } from './uiTypes';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';

/** Captured request metadata identifies actions without disclosing source labels. */
export function GraphRecovery({
  commands,
  projectId,
  t,
}: {
  commands: GraphCommandController;
  projectId: string;
  t: GraphTranslator;
}) {
  const snapshot = useSyncExternalStore(
    commands.subscribe,
    commands.getSnapshot,
    commands.getSnapshot,
  );
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const semantic = snapshot.operations.filter((item) => item.projectId === projectId);
  const layouts = snapshot.layouts.filter((item) => item.projectId === projectId);
  const settled = [...semantic, ...layouts].filter(
    (item) => !['unknown', 'pending'].includes(item.status),
  );
  const rows = [
    ...semantic
      .filter((item) => item.status !== 'applied')
      .map((item) => ({
        ...item,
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
        ...item,
        layout: true,
        identity: t('operationIdentity', {
          kind: t('operationKind.layout'),
          target: t('viewState'),
          id: item.operationId,
        }),
      })),
  ];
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
  if (!rows.length && !settled.length && !notice) return null;
  return (
    <AlertBanner intent={rows.length ? 'warning' : 'info'}>
      {notice && (
        <InlineNotice intent="neutral" compact animated={false} role="status">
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
              <InlineNotice intent="neutral" compact animated={false} role="status">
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
      {settled.length > 0 && (
        <Button
          size="small"
          disabled={busy}
          onClick={() => {
            const originals = settled.filter(
              (item) => !('originalOperationId' in item && item.originalOperationId),
            );
            const inverses = settled.filter(
              (item) => 'originalOperationId' in item && item.originalOperationId,
            );
            let blocked = false;
            for (const item of [...originals, ...inverses])
              if (!commands.forget(item.operationId)) blocked = true;
            setNotice(blocked ? 'forgetBlocked' : null);
          }}
        >
          {t('forgetSettled')}
        </Button>
      )}
    </AlertBanner>
  );
}
