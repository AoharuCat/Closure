import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { MessageBar, MessageBarBody } from '../../shared/components/fluent';
import { PanelShell } from '../../shared/components/panel';
import { promiseWorkspaceApi } from '../../shared/api/promiseWorkspace';
import { registerCloseSaveParticipant } from '../../shared/hooks/closeSaveParticipants';
import { useAppStore } from '../../shared/store/appStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import { ForeshadowWorkspace } from './ForeshadowWorkspace';
import { useI18n } from '../../shared/i18n/useI18n';
import type { PromiseText } from './promiseMessages';
import { createPromiseWorkspaceSession } from './promiseWorkspaceSession';
import {
  buildPromiseUiModel,
  type NormalizedPromiseRegistry,
  type PromiseRead,
} from './promiseUiModel';

export interface ForeshadowStructureBridge {
  open: boolean;
  setOpen: (next: boolean) => void;
  openCreatePromise: () => void;
  /** Open the foreshadow list tab and select a specific promise entry (used by ForeshadowRadarBand). */
  openPromiseById?: (promiseId: string) => void;
  /** Current live preview or canonical promise registry so ForeshadowRadarBand stays real-time synced. */
  liveRegistry?: NormalizedPromiseRegistry | null;
  /** Refresh workspace session after an external mutation to `creativeFields.promise_registry`. */
  syncExternalRegistryMutation?: () => void;
  t: PromiseText;
  canRetry: boolean;
  showToolbarRetry: boolean;
  onRetry: () => void;
  canCreate: boolean;
  creationOpen: boolean;
  onToggleCreate: () => void;
  hasDraft: boolean;
  sourceChanged: boolean;
  canUndo: boolean;
  onUndo: () => void;
  canCommit: boolean;
  committing: boolean;
  onCommit: () => void;
  isSandboxShowcase: boolean;
  renderAuthorView: () => ReactNode;
}

const ForeshadowStructureContext = createContext<ForeshadowStructureBridge | null>(null);

export function useForeshadowStructureBridge(): ForeshadowStructureBridge | null {
  return useContext(ForeshadowStructureContext);
}

/** Structure-local view host. The timeline remains mounted with its existing geometry and state,
 * while primary lens tabs and dirty-state actions live in the single unified StructureToolbar. */
export function ForeshadowAuthorPanel({ children }: { children: ReactNode }) {
  const currentProject = useAppStore((state) => state.currentProject);
  const projectPath = currentProject?.path ?? null;
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);
  const locale = useAppStore((state) => state.resolvedLocale);
  const { t: i18nT } = useI18n(locale);
  const t = useMemo<PromiseText>(() => (key) => i18nT(`structure.promise.${key}`), [i18nT]);
  const [open, setOpenState] = useState(false);
  const [creationOpenByProject, setCreationOpenByProject] = useState<Record<string, boolean>>({});
  const [session] = useState(() =>
    createPromiseWorkspaceSession(promiseWorkspaceApi, {
      source: (source) => `${source.sourceId} · ${source.revision}`,
      scope: '',
    }),
  );
  const snapshot = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );
  const draftSnapshot = useSyncExternalStore(
    session.controller.subscribe,
    session.controller.getSnapshot,
    session.controller.getSnapshot,
  );

  const participantId = useId();
  const isSandboxShowcaseRef = useRef(isSandboxShowcase);
  isSandboxShowcaseRef.current = isSandboxShowcase;
  const discardedOnCloseRef = useRef(false);

  useEffect(() => {
    if (projectPath) void session.enterProject(projectPath);
    else session.leaveProject();
  }, [projectPath, session]);

  useEffect(
    () => () => {
      const path = session.getSnapshot().projectKey;
      if (!discardedOnCloseRef.current && !isSandboxShowcaseRef.current && session.canCommit()) {
        void session.commit().finally(() => {
          if (path) session.forgetProject(path);
          session.leaveProject();
        });
        return;
      }
      if (path) session.forgetProject(path);
      session.leaveProject();
    },
    [session],
  );

  const current = !!projectPath && sameProjectPath(projectPath, snapshot.projectKey);
  const read = useMemo<PromiseRead>(
    () =>
      !current
        ? {
            status: projectPath ? 'loading' : 'unavailable',
            message: projectPath ? undefined : t('openProject'),
          }
        : snapshot.read.status === 'available'
          ? { ...snapshot.read, scopeLabel: t('authorOverview') }
          : snapshot.read,
    [current, projectPath, snapshot.read, t],
  );
  const draft = current ? draftSnapshot.project : undefined;
  const canCommit = !isSandboxShowcase && current && session.canCommit();

  const commit = useCallback(async (): Promise<boolean> => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(locale);
      return false;
    }
    const path = projectPath;
    const result = await session.commit();
    if (result?.ok && sameProjectPath(path, useAppStore.getState().currentProject?.path)) {
      await useAppStore.getState().refreshSceneGraph();
    }
    return Boolean(result?.ok);
  }, [isSandboxShowcase, locale, projectPath, session]);

  const commitRef = useRef(commit);
  commitRef.current = commit;

  useEffect(() => {
    discardedOnCloseRef.current = false;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isSandboxShowcaseRef.current) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        if (session.canCommit()) {
          void commitRef.current();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    const unregister = registerCloseSaveParticipant(`foreshadow:${participantId}`, {
      labelKey: 'nav.structure',
      prepare: async () => {
        if (isSandboxShowcaseRef.current) return;
        if (session.canCommit()) {
          const ok = await commitRef.current();
          if (!ok) throw new Error('foreshadow-commit-failed');
        }
        const snap = session.getSnapshot();
        const projectDraft = session.controller.getSnapshot().project;
        if (
          snap.commitState === 'failed' ||
          snap.commitState === 'unknown' ||
          (projectDraft?.sourceChanged && projectDraft.inverses.length > 0)
        ) {
          throw new Error('foreshadow-uncommitted-preview');
        }
      },
      discard: () => {
        discardedOnCloseRef.current = true;
      },
    });
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      unregister();
    };
  }, [participantId, session]);

  const setOpen = useCallback(
    (next: boolean) => {
      if (!next && open && !isSandboxShowcase && current && session.canCommit()) {
        void commit();
      }
      setOpenState(next);
      if (next && current) void session.refresh();
    },
    [commit, current, isSandboxShowcase, open, session],
  );

  const projectKey = projectPath ?? '';
  const creationOpen = Object.hasOwn(creationOpenByProject, projectKey)
    ? creationOpenByProject[projectKey]
    : false;
  const setCreationOpen = useCallback(
    (next: boolean) => {
      setCreationOpenByProject((prev) => ({ ...prev, [projectKey]: next }));
    },
    [projectKey],
  );

  const canCreate =
    !isSandboxShowcase &&
    !!draft &&
    !draft.sourceChanged &&
    read.status === 'available' &&
    Boolean(read.authorPlans) &&
    !read.projection;

  const openCreatePromise = useCallback(() => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(locale);
      return;
    }
    setOpenState(true);
    if (current) void session.refresh();
    setCreationOpenByProject((prev) => ({ ...prev, [projectKey]: true }));
  }, [current, isSandboxShowcase, locale, projectKey, session]);

  const openPromiseById = useCallback(
    (promiseId: string) => {
      setOpenState(true);
      if (current) void session.refresh();
      if (session.controller.getSnapshot().project) {
        session.controller.select(promiseId);
      }
    },
    [current, session],
  );

  const syncExternalRegistryMutation = useCallback(() => {
    if (current) void session.refresh();
  }, [current, session]);

  const liveRegistry = useMemo<NormalizedPromiseRegistry | null>(() => {
    if (current && draft) return draft.preview;
    if (read.status === 'available') return buildPromiseUiModel(read).registry ?? null;
    return null;
  }, [current, draft, read]);

  const commitControl = useMemo(
    () => ({
      canCommit,
      state: snapshot.commitState,
      onCommit: () => {
        void commit();
      },
    }),
    [canCommit, commit, snapshot.commitState],
  );

  const renderAuthorView = useCallback(
    () => (
      <div
        className="closure-foreshadow-structure__view closure-foreshadow-structure__author"
        hidden={!open}
        inert={!open}
      >
        {read.status === 'available' && (
          <p className="closure-foreshadow__author-scope" role="status">
            {t(
              read.authorProgress?.status === 'partial'
                ? 'authorOverviewPartial'
                : 'authorOverviewUnknown',
            )}
          </p>
        )}
        {canCommit && snapshot.commitState === 'idle' && (
          <MessageBar intent="warning" layout="multiline" data-foreshadow-uncommitted-banner="true">
            <MessageBarBody>
              <p>
                <strong>{t('local')}</strong>
                {t('separator')}
                {t('commitHelp')}
              </p>
            </MessageBarBody>
          </MessageBar>
        )}
        {current && snapshot.commitState !== 'idle' && (
          <MessageBar
            intent={
              snapshot.commitState === 'saving'
                ? 'info'
                : snapshot.commitState === 'unknown'
                  ? 'warning'
                  : 'error'
            }
            layout="multiline"
          >
            <MessageBarBody>
              <p>
                {t(
                  snapshot.commitState === 'saving'
                    ? 'saving'
                    : snapshot.commitState === 'unknown'
                      ? 'commitUnknown'
                      : 'commitFailed',
                )}
              </p>
              {snapshot.error && <p>{snapshot.error}</p>}
            </MessageBarBody>
          </MessageBar>
        )}
        <ForeshadowWorkspace
          hostedInStructure
          readOnly={isSandboxShowcase}
          creationOpen={creationOpen}
          onCreationOpenChange={setCreationOpen}
          projectKey={projectKey}
          read={read}
          controller={session.controller}
          locale={locale}
          onRetry={() => {
            void session.refresh();
          }}
          commitControl={current && !isSandboxShowcase ? commitControl : undefined}
        />
      </div>
    ),
    [
      commitControl,
      creationOpen,
      current,
      isSandboxShowcase,
      locale,
      open,
      projectKey,
      read,
      session,
      setCreationOpen,
      snapshot.commitState,
      snapshot.error,
      t,
    ],
  );

  const bridge = useMemo<ForeshadowStructureBridge>(
    () => ({
      open,
      setOpen,
      openCreatePromise,
      openPromiseById,
      liveRegistry,
      syncExternalRegistryMutation,
      t,
      canRetry: Boolean(projectPath) && snapshot.commitState !== 'saving',
      showToolbarRetry: read.status !== 'error' && read.status !== 'corrupt',
      onRetry: () => {
        void session.refresh();
      },
      canCreate,
      creationOpen,
      onToggleCreate: () => setCreationOpen(!creationOpen),
      hasDraft: Boolean(current && draft),
      sourceChanged: Boolean(draft?.sourceChanged),
      canUndo:
        !isSandboxShowcase &&
        Boolean(
          draft &&
            draft.inverses.length > 0 &&
            !draft.sourceChanged &&
            snapshot.commitState !== 'saving',
        ),
      onUndo: () => session.controller.undoPreview(),
      canCommit,
      committing: snapshot.commitState === 'saving',
      onCommit: commitControl.onCommit,
      isSandboxShowcase,
      renderAuthorView,
    }),
    [
      canCommit,
      canCreate,
      commitControl.onCommit,
      creationOpen,
      current,
      draft,
      isSandboxShowcase,
      liveRegistry,
      open,
      openCreatePromise,
      openPromiseById,
      projectPath,
      read.status,
      renderAuthorView,
      session,
      setCreationOpen,
      setOpen,
      snapshot.commitState,
      syncExternalRegistryMutation,
      t,
    ],
  );

  return (
    <PanelShell
      surface="chrome"
      className="closure-foreshadow-structure"
      aria-label={t('structureViews')}
    >
      <ForeshadowStructureContext.Provider value={bridge}>
        {children}
      </ForeshadowStructureContext.Provider>
    </PanelShell>
  );
}
