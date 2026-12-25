import { useCallback, useEffect, useRef, useState } from 'react';
import type { GlobalMaterialLibraryStatus } from '@closure/shared-contracts';
import {
  getGlobalMaterialLibraryStatus,
  initializeGlobalMaterialLibrary,
} from '../../shared/api/materials';
import { useAppStore } from '../../shared/store/appStore';
import { useMaterialsStore } from '../../shared/store/materialsStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';

type Translate = (key: string, params?: Record<string, string | number>) => string;
type AppState = ReturnType<typeof useAppStore.getState> & {
  materialsScope?: ReturnType<typeof useMaterialsStore.getState>['materialsScope'];
};

function sameScope(a: AppState, b: AppState) {
  return (
    (a.materialsScope ?? useMaterialsStore.getState().materialsScope) ===
      (b.materialsScope ?? useMaterialsStore.getState().materialsScope) &&
    a.currentProject?.projectId === b.currentProject?.projectId &&
    sameProjectPath(a.currentProject?.path, b.currentProject?.path)
  );
}

/** Local display/request lifetime only; main independently qualifies every author invocation. */
export function useGlobalMaterialLibrary(t: Translate, globalStatusVisible = false) {
  const scope = useMaterialsStore((s) => s.materialsScope);
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const projectId = useAppStore((s) => s.currentProject?.projectId);
  const [status, setStatus] = useState<GlobalMaterialLibraryStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<'initialize' | 'recover' | null>(null);
  const busy = busyAction !== null;
  const [scopeEpoch, setScopeEpoch] = useState(0);
  const life = useRef({ mounted: false, epoch: 0, read: 0 });
  const flight = useRef(false);
  const preview = useRef<GlobalMaterialLibraryStatus | null>(null);
  const ownedConfirm = useRef<((value: boolean) => void) | null>(null);
  const regionRef = useRef<HTMLElement>(null);
  const completionFocus = useRef<{ epoch: number; invoking: Element | null } | null>(null);

  useEffect(() => {
    if (busy || completionFocus.current === null) return;
    const focus = completionFocus.current;
    completionFocus.current = null;
    const active = document.activeElement;
    if (
      focus.epoch === life.current.epoch &&
      life.current.mounted &&
      !focus.invoking?.isConnected &&
      (active === document.body || active?.closest('.closure-confirm-dialog'))
    ) {
      regionRef.current?.focus();
    }
  }, [busy, status, error]);

  const dismissOwnedConfirm = useCallback(() => {
    const confirm = useConfirmStore.getState();
    if (ownedConfirm.current !== null && confirm.confirmResolve === ownedConfirm.current) {
      confirm.resolveConfirm(false);
    }
    ownedConfirm.current = null;
  }, []);

  useEffect(() => {
    const lifetime = life.current;
    lifetime.mounted = true;
    let observed = useAppStore.getState();
    const unsubscribe = useAppStore.subscribe((state) => {
      if (!sameScope(state, observed)) {
        // Latch every observed edge: A→B→A is not a current A confirmation.
        life.current.epoch++;
        setScopeEpoch(life.current.epoch);
        life.current.read++;
        preview.current = null;
        setStatus(null);
        setError(null);
        setLoading(false);
        dismissOwnedConfirm();
      }
      observed = state;
    });
    return () => {
      lifetime.mounted = false;
      lifetime.epoch++;
      lifetime.read++;
      unsubscribe();
      dismissOwnedConfirm();
    };
  }, [dismissOwnedConfirm]);

  const refresh = useCallback(async () => {
    const original = useAppStore.getState();
    if (
      !life.current.mounted ||
      (useMaterialsStore.getState().materialsScope !== 'global' && !globalStatusVisible)
    )
      return;
    const epoch = life.current.epoch;
    const read = ++life.current.read;
    const current = () =>
      life.current.mounted &&
      epoch === life.current.epoch &&
      read === life.current.read &&
      sameScope(original, useAppStore.getState());
    // A changed/fresh preview cannot authorize a confirmation opened for an older one.
    preview.current = null;
    dismissOwnedConfirm();
    setLoading(true);
    setStatus(null);
    setError(null);
    try {
      const next = await getGlobalMaterialLibraryStatus();
      if (!current()) return;
      preview.current = next;
      setStatus(next);
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (current()) setLoading(false);
    }
  }, [dismissOwnedConfirm, globalStatusVisible]);

  useEffect(() => {
    void refresh();
  }, [scope, projectPath, projectId, scopeEpoch, refresh]);

  const runAuthorAction = async (kind: 'initialize' | 'recover') => {
    const displayed = preview.current;
    if (flight.current || displayed === null) return;
    if (kind === 'initialize' && displayed.state !== 'initializable') return;
    if (kind === 'recover' && displayed.state !== 'recovery-required') return;
    const original = useAppStore.getState();
    if (
      !life.current.mounted ||
      useMaterialsStore.getState().materialsScope !== 'global' ||
      useConfirmStore.getState().confirmOpen
    )
      return;
    const epoch = life.current.epoch;
    const invoking = document.activeElement;
    const current = () =>
      life.current.mounted &&
      epoch === life.current.epoch &&
      sameScope(original, useAppStore.getState());
    flight.current = true;
    // Invalidate overlapping status queries before opening the confirmation.
    life.current.read++;
    setLoading(false);
    setBusyAction(kind);
    let unsubscribeConfirm: (() => void) | undefined;
    try {
      const confirmed = useConfirmStore.getState().requestConfirm(
        kind === 'initialize' && displayed.state === 'initializable'
          ? {
              title: t('materials.library.title'),
              message: t('materials.library.confirm', { count: displayed.materialCount }),
              confirmLabel: t('materials.library.enable'),
              cancelLabel: t('common.cancel'),
            }
          : {
              title: t('materials.library.recoverConfirmTitle'),
              message: t('materials.library.recoverConfirmMessage'),
              confirmLabel: t('materials.library.recoverAction'),
              cancelLabel: t('common.cancel'),
            },
      );
      const pendingResolver = useConfirmStore.getState().confirmResolve;
      ownedConfirm.current = pendingResolver;
      unsubscribeConfirm = useConfirmStore.subscribe((state) => {
        // requestConfirm replaces the shared resolver without settling its predecessor.
        // A normal resolve(true/false) settles before clearing to null; leave that path intact.
        if (
          pendingResolver !== null &&
          state.confirmResolve !== null &&
          state.confirmResolve !== pendingResolver
        ) {
          if (ownedConfirm.current === pendingResolver) ownedConfirm.current = null;
          pendingResolver(false); // Settle only our wait. Never dismiss the replacement dialog.
        }
      });
      const accepted = await confirmed;
      unsubscribeConfirm();
      unsubscribeConfirm = undefined;
      if (!accepted || !current() || preview.current !== displayed) return;
      ownedConfirm.current = null;
      completionFocus.current = { epoch, invoking };
      const result = await initializeGlobalMaterialLibrary(
        kind === 'initialize' && displayed.state === 'initializable'
          ? { snapshotKey: displayed.snapshotKey }
          : { snapshotKey: 'explicit-recovery', mode: 'recover' },
      );
      if (!current()) return;
      if (!result.ok) {
        preview.current = null;
        setStatus(null);
        setError(result.message);
        return;
      }
      // Acceptance alone is not a ready-state claim. Query actual status and refresh the list.
      await refresh();
      if (current()) await useMaterialsStore.getState().loadMaterialsList(true);
    } catch (cause) {
      if (current()) {
        preview.current = null;
        setStatus(null);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      unsubscribeConfirm?.();
      ownedConfirm.current = null;
      flight.current = false;
      if (life.current.mounted) setBusyAction(null);
    }
  };

  const initialize = () => runAuthorAction('initialize');
  const recover = () => runAuthorAction('recover');

  return {
    status,
    loading,
    error,
    busy,
    busyAction,
    regionRef,
    ready: status?.state === 'ready' && !loading && !busy,
    refresh,
    initialize,
    recover,
  };
}
