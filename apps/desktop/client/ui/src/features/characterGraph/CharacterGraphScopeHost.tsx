import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { registerCloseSaveParticipant } from '../../shared/hooks/closeSaveParticipants';
import {
  changeLocalLayout,
  hasLayoutChanges,
  receiveCanonicalLayout,
  settleSavedLayout,
  type LocalLayout,
} from './GraphViewState';
import {
  emptyCommandSnapshot,
  emptyCommandSubscribe,
  initialLayout,
  type CharacterGraphPanelProps,
  type DraftProps,
  type LayoutProps,
} from './characterGraphScope';

export function GraphProjectScope({
  renderWorkspace,
  isPageActive = true,
  ...props
}: CharacterGraphPanelProps &
  DraftProps & {
    isPageActive?: boolean;
    renderWorkspace: (layoutProps: LayoutProps) => React.ReactNode;
  }) {
  const { context, layout, commands, onRefreshLayout } = props;
  const participantId = useId();
  const [localLayout, setLocalLayout] = useState<LocalLayout>(() => {
    try {
      return { canonical: initialLayout(context, layout), delta: {}, needsRebase: false };
    } catch {
      return {
        canonical: initialLayout(context),
        delta: {},
        needsRebase: false,
        issue: 'layoutReadFailed',
      };
    }
  });
  const [layoutRefreshing, setLayoutRefreshing] = useState(false);
  const alive = useRef(true);
  const discardedOnCloseRef = useRef(false);
  const flushingLayoutRef = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!layout || layout.projectId !== context.projectId) return;
    setLocalLayout((current) => {
      if (layout.revision <= current.canonical.revision) return current;
      try {
        return receiveCanonicalLayout(current, layout);
      } catch {
        return { ...current, issue: 'layoutReadFailed' };
      }
    });
  }, [layout, context.projectId]);

  const snapshot = useSyncExternalStore(
    commands?.subscribe ?? emptyCommandSubscribe,
    commands?.getSnapshot ?? emptyCommandSnapshot,
    emptyCommandSnapshot,
  );
  const scopeLayoutUnresolved = snapshot.layouts.some(
    (item) =>
      item.projectId === context.projectId &&
      ['pending', 'unknown', 'not-found'].includes(item.status),
  );

  const latestScope = {
    projectId: context.projectId,
    commands,
    localLayout,
    layoutRefreshing,
    layoutUnresolved: scopeLayoutUnresolved,
    demoReadOnly: Boolean(props.demoReadOnly),
    suspended: Boolean(props.suspended),
    isPageActive,
    newOperationId: props.newOperationId,
  };
  const latestScopeRef = useRef(latestScope);
  latestScopeRef.current = latestScope;

  useEffect(() => {
    discardedOnCloseRef.current = false;
    const flushScopeLayout = async (): Promise<boolean> => {
      const snap = latestScopeRef.current;
      if (snap.demoReadOnly) return true;
      const dirty = hasLayoutChanges(snap.localLayout.delta);
      if (!dirty) return !snap.layoutUnresolved;
      if (
        !snap.commands ||
        flushingLayoutRef.current ||
        snap.layoutRefreshing ||
        snap.layoutUnresolved ||
        snap.localLayout.needsRebase ||
        Boolean(snap.localLayout.issue)
      ) {
        return false;
      }
      flushingLayoutRef.current = true;
      try {
        const outcome = await snap.commands.saveLayout({
          operationId: snap.newOperationId(),
          projectId: snap.projectId,
          expectedLayoutRevision: snap.localLayout.canonical.revision,
          delta: snap.localLayout.delta,
        });
        return outcome.status === 'saved';
      } catch {
        return false;
      } finally {
        flushingLayoutRef.current = false;
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!latestScopeRef.current.isPageActive) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        void flushScopeLayout();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    const unregister = registerCloseSaveParticipant(`character-graph:${participantId}`, {
      labelKey: 'characterGraph.title',
      prepare: async () => {
        const ok = await flushScopeLayout();
        if (!ok) throw new Error('character-graph-layout-unsaved');
      },
      discard: () => {
        discardedOnCloseRef.current = true;
      },
    });
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      unregister();
      const snap = latestScopeRef.current;
      if (
        !discardedOnCloseRef.current &&
        !snap.demoReadOnly &&
        !snap.suspended &&
        snap.commands &&
        !flushingLayoutRef.current &&
        hasLayoutChanges(snap.localLayout.delta) &&
        !snap.layoutRefreshing &&
        !snap.layoutUnresolved &&
        !snap.localLayout.needsRebase &&
        !snap.localLayout.issue
      ) {
        void snap.commands
          .saveLayout({
            operationId: snap.newOperationId(),
            projectId: snap.projectId,
            expectedLayoutRevision: snap.localLayout.canonical.revision,
            delta: snap.localLayout.delta,
          })
          .catch(() => {});
      }
    };
  }, [participantId]);

  const processed = useRef(new Map<string, string>());
  useEffect(() => {
    const ids = new Set(snapshot.layouts.map((item) => item.operationId));
    for (const id of processed.current.keys()) if (!ids.has(id)) processed.current.delete(id);
    const receipts = [...snapshot.layouts]
      .filter((item) => item.projectId === context.projectId)
      .sort(
        (a, b) =>
          (a.status === 'saved' ? a.layoutRevision : Number.MAX_SAFE_INTEGER) -
          (b.status === 'saved' ? b.layoutRevision : Number.MAX_SAFE_INTEGER),
      );
    for (const item of receipts) {
      const version = `${item.status}:${'layoutRevision' in item ? item.layoutRevision : ''}`;
      if (processed.current.get(item.operationId) === version) continue;
      processed.current.set(item.operationId, version);
      if (item.status === 'saved')
        setLocalLayout((current) =>
          settleSavedLayout(current, item.expectedLayoutRevision, item.layoutRevision, item.delta),
        );
      if (item.status === 'conflict')
        setLocalLayout((current) => ({ ...current, needsRebase: true, issue: 'layoutConflict' }));
    }
  }, [snapshot, context.projectId]);

  const rebase = async () => {
    if (!onRefreshLayout || layoutRefreshing) return;
    setLayoutRefreshing(true);
    try {
      const canonical = await onRefreshLayout();
      if (alive.current)
        setLocalLayout((current) => {
          try {
            return receiveCanonicalLayout(current, canonical, true);
          } catch {
            return { ...current, issue: 'layoutReadFailed' };
          }
        });
    } catch {
      if (alive.current) setLocalLayout((current) => ({ ...current, issue: 'layoutReadFailed' }));
    } finally {
      if (alive.current) setLayoutRefreshing(false);
    }
  };

  return (
    <>
      {renderWorkspace({
        localLayout,
        layoutRefreshing,
        onRebaseLayout: rebase,
        onLayoutChange: (delta) =>
          setLocalLayout((current) => {
            try {
              return changeLocalLayout(current, delta);
            } catch {
              return { ...current, issue: 'layoutInvalid' };
            }
          }),
      })}
    </>
  );
}
