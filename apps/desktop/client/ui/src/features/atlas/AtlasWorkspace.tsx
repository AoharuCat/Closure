import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { AtlasWorkspace as AtlasWorkspaceDocument } from '@closure/shared-contracts/atlas';
import type { AtlasWorkspaceSession } from '@closure/shared-contracts/contracts/atlas-workspace';
import { atlasWorkspaceApi } from '../../shared/api/atlasWorkspace';
import { atlasToolEventSource } from '../../shared/api/atlasEvents';
import {
  hasAtlasSyncConflictBridge,
  listAtlasSyncConflicts,
} from '../../shared/api/atlasEcosystem';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import {
  PanelBody,
  PanelEmpty,
  PanelHeader,
  PanelLoading,
  PanelShell,
} from '../../shared/components/panel';
import { ContentTransition } from '../../shared/components/motion';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useWorldStateStore } from '../../shared/store/worldStateStore';
import { normalizeProjectPathForCompare, sameProjectPath } from '../../shared/store/projectRunBusy';
import type {
  AtlasReturnOrigin,
  WorldMapFocusRequest,
  WorldMapTarget,
} from '../../shared/store/panelsSlice';
import { AtlasEditor } from './AtlasEditor';
import { createAtlasWorkspaceHost } from './atlasWorkspaceHost';
import { AtlasReadingPanel } from './AtlasReadingPanel';
import { AtlasSyncConflictsDrawer } from './AtlasSyncConflictsDrawer';
import { useAtlasMessages } from './messages';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { AlertBanner } from '../../shared/components/feedback';

const KNOWN_ORIGIN_PAGES = new Set([
  'overview',
  'writing',
  'outline',
  'structure',
  'setting',
  'image_gen',
  'character_graph',
  'world_map',
]);

export const AtlasWorkspace = memo(function AtlasWorkspace() {
  const project = useAppStore((state) => state.currentProject);
  const locale = useAppStore((state) => state.resolvedLocale);
  const { t } = useI18n(locale);
  const entry = useAppStore((state) => state.worldMapTarget);
  const focusTarget = useAppStore((state) => state.worldMapFocusTarget);
  const clearWorldMapFocusTarget = useAppStore((state) => state.clearWorldMapFocusTarget);
  const atlasReturnOrigin = useAppStore((state) => state.atlasReturnOrigin);
  const returnFromAtlas = useAppStore((state) => state.returnFromAtlas);
  const isDemoSandbox = isSandboxShowcaseMeta(project);

  if (!project?.projectId) {
    return (
      <PanelShell data-tour-target="tour-world-atlas">
        <PanelHeader title={t('atlas.title')} />
        <PanelEmpty title={t('atlas.workspace.registeredWorkRequired')} decorated={false} />
      </PanelShell>
    );
  }

  return (
    <AtlasAuthorWorkspace
      key={`${project.projectId}:${normalizeProjectPathForCompare(project.path)}`}
      projectPath={project.path}
      isDemoSandbox={isDemoSandbox}
      entry={entry && sameProjectPath(entry.projectPath, project.path) ? entry : undefined}
      focusRequest={
        focusTarget && sameProjectPath(focusTarget.projectPath, project.path)
          ? focusTarget
          : undefined
      }
      onClearFocusRequest={clearWorldMapFocusTarget}
      returnOrigin={atlasReturnOrigin}
      onReturnToOrigin={returnFromAtlas}
    />
  );
});

function AtlasAuthorWorkspace({
  projectPath,
  isDemoSandbox = false,
  entry,
  focusRequest,
  onClearFocusRequest,
  returnOrigin,
  onReturnToOrigin,
}: {
  projectPath: string;
  isDemoSandbox?: boolean;
  entry?: WorldMapTarget;
  focusRequest?: WorldMapFocusRequest;
  onClearFocusRequest: (requestId: number) => void;
  returnOrigin: AtlasReturnOrigin | null;
  onReturnToOrigin: () => boolean;
}) {
  const locale = useAppStore((state) => state.resolvedLocale);
  const { t } = useI18n(locale);
  const messages = useAtlasMessages();
  const [qualifiedAuditOpen, setQualifiedAuditOpen] = useState(false);
  const [conflictsOpen, setConflictsOpen] = useState(false);
  const [openConflictCount, setOpenConflictCount] = useState(0);
  const [undercurrentOverlayOpen, setUndercurrentOverlayOpen] = useState(false);
  const loadWorldSimDashboard = useWorldStateStore((state) => state.loadWorldSimDashboard);

  const handleToggleUndercurrentOverlay = useCallback(
    (next: boolean) => {
      setUndercurrentOverlayOpen(next);
      if (next) {
        void loadWorldSimDashboard();
      }
    },
    [loadWorldSimDashboard],
  );

  useEffect(() => {
    if (entry || focusRequest) setQualifiedAuditOpen(false);
  }, [entry, focusRequest]);

  const [phase, setPhase] = useState<'opening' | 'ready' | 'unavailable'>('opening');
  const [session, setSession] = useState<AtlasWorkspaceSession>();
  const [initialRead, setInitialRead] = useState<{
    workspace: AtlasWorkspaceDocument;
    sourceRevision?: string;
    token: number;
  }>();
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const refreshTokenRef = useRef(0);
  const [invalidationToken, setInvalidationToken] = useState(0);
  const active = useRef(false);
  const opening = useRef<AbortController | undefined>(undefined);
  const generation = useRef(0);
  const [host] = useState(() =>
    createAtlasWorkspaceHost(
      projectPath,
      atlasWorkspaceApi,
      () => {
        if (active.current) setPhase('unavailable');
      },
      atlasToolEventSource(),
    ),
  );
  const sessionProjectId = session?.projectId;
  useEffect(
    () =>
      sessionProjectId
        ? host.port.subscribe?.(sessionProjectId, () => setInvalidationToken((value) => value + 1))
        : undefined,
    [host, sessionProjectId],
  );
  useEffect(() => {
    if (!projectPath || !hasAtlasSyncConflictBridge()) {
      setOpenConflictCount(0);
      return;
    }
    let cancelled = false;
    void listAtlasSyncConflicts(projectPath, 'open')
      .then((res) => {
        if (!cancelled) setOpenConflictCount(res.openCount);
      })
      .catch(() => {
        if (!cancelled) setOpenConflictCount(0);
      });
    return () => {
      cancelled = true;
    };
  }, [projectPath, invalidationToken, refreshToken]);
  const open = useCallback(async () => {
    opening.current?.abort();
    const abort = new AbortController();
    opening.current = abort;
    const token = ++generation.current;
    setPhase('opening');
    try {
      const read = await host.open(abort.signal);
      if (!active.current || abort.signal.aborted || generation.current !== token) return;
      const nextToken = ++refreshTokenRef.current;
      setSession(read.session);
      setInitialRead({
        workspace: read.workspace,
        sourceRevision: read.sourceRevision,
        token: nextToken,
      });
      setRefreshToken(nextToken);
      setPhase('ready');
    } catch {
      if (active.current && !abort.signal.aborted && generation.current === token)
        setPhase('unavailable');
    }
  }, [host]);
  useEffect(() => {
    active.current = true;
    void open();
    return () => {
      active.current = false;
      opening.current?.abort();
      // StrictMode repeats setup before this microtask; only a real unmount
      // closes the Main feature slot, without poisoning the retained host.
      queueMicrotask(() => {
        if (active.current) return;
        // BUG-W9B-P2-07：退出项目瞬间宿主已解绑，无需刷 project-unassociated 控制台告警。
        if (!useAppStore.getState().currentProject?.path) return;
        void host.close().catch((error) => {
          const msg = error instanceof Error ? error.message : String(error ?? '');
          if (/project-unassociated|unassociated|not-open|already-closed/i.test(msg)) return;
          console.warn('atlas:close', error);
        });
      });
    };
  }, [host, open]);

  const returnPageName = returnOrigin
    ? returnOrigin.label ||
      (KNOWN_ORIGIN_PAGES.has(returnOrigin.page)
        ? t(`atlas.sandbox.pageNames.${returnOrigin.page}`)
        : t('atlas.sandbox.backToFallback'))
    : null;

  return (
    <>
      {phase !== 'ready' && (
        <PanelShell fill={false} data-tour-target={session ? undefined : 'tour-world-atlas'}>
          <PanelHeader title={t('atlas.title')} />
          <PanelBody>
            {phase === 'opening' ? (
              <PanelLoading label={t('atlas.workspace.opening')} />
            ) : (
              <>
                <AlertBanner intent="warning">{t('atlas.workspace.unavailable')}</AlertBanner>
                <Button onClick={() => void open()}>{t('atlas.workspace.retry')}</Button>
              </>
            )}
          </PanelBody>
        </PanelShell>
      )}
      {session && (
        <div className="atlas-workspace-shell" data-tour-target="tour-world-atlas">
          <header className="atlas-header">
            <div className="atlas-header-primary">
              {returnOrigin && returnPageName && (
                <Button
                  size="small"
                  appearance="subtle"
                  className="atlas-return-pill"
                  icon={<FluentIcon name="back" />}
                  onClick={() => onReturnToOrigin()}
                >
                  {t('atlas.sandbox.returnToOrigin', { page: returnPageName })}
                </Button>
              )}
              <h1>{t('atlas.title')}</h1>
              {hasAtlasSyncConflictBridge() && (
                <Button
                  size="small"
                  appearance={openConflictCount > 0 ? 'outline' : 'subtle'}
                  className="atlas-sync-conflicts-trigger"
                  icon={<FluentIcon name={openConflictCount > 0 ? 'warning' : 'history'} />}
                  title={t('atlas.syncConflict.triggerTooltip')}
                  data-testid="atlas-sync-conflicts-trigger"
                  onClick={() => setConflictsOpen(true)}
                >
                  <span>{t('atlas.syncConflict.triggerLabel')}</span>
                  {openConflictCount > 0 && (
                    <Badge
                      appearance="filled"
                      color="warning"
                      size="small"
                      className="atlas-sync-conflicts-badge"
                    >
                      {openConflictCount}
                    </Badge>
                  )}
                </Button>
              )}
              {qualifiedAuditOpen && (
                <Button
                  size="small"
                  appearance="secondary"
                  icon={<FluentIcon name="back" />}
                  onClick={() => setQualifiedAuditOpen(false)}
                >
                  {t('atlas.temporal.exitQualifiedAudit')}
                </Button>
              )}
            </div>
            <div
              ref={setHeaderSlot}
              className="atlas-header-portal-slot"
              hidden={qualifiedAuditOpen}
            />
          </header>
          <div className="atlas-workspace-mode-pane" hidden={qualifiedAuditOpen}>
            <AtlasEditor
              projectId={session.projectId}
              actorId={session.actorId}
              projectEpoch={host.projectEpoch}
              port={host.port}
              filePort={host.filePort}
              host={host}
              projectPath={projectPath}
              invalidationToken={invalidationToken}
              readOnly={isDemoSandbox || phase !== 'ready' || qualifiedAuditOpen}
              demoReadOnly={isDemoSandbox}
              contextAvailable={phase === 'ready' && !qualifiedAuditOpen}
              refreshToken={refreshToken}
              initialRead={initialRead}
              entry={entry}
              focusRequest={focusRequest}
              onClearFocusRequest={onClearFocusRequest}
              onOpenQualifiedAudit={() => setQualifiedAuditOpen(true)}
              undercurrentOverlayOpen={undercurrentOverlayOpen}
              onToggleUndercurrentOverlay={handleToggleUndercurrentOverlay}
              embeddedInWorkspace
              embeddedHeaderSlot={headerSlot}
            />
          </div>
          {qualifiedAuditOpen && (
            <ContentTransition
              transitionKey="reading"
              distance={0}
              className="atlas-workspace-mode-pane"
            >
              <AtlasReadingPanel
                projectId={session.projectId}
                port={host.readingPort}
                enabled={phase === 'ready' && qualifiedAuditOpen}
                refreshToken={refreshToken}
                invalidationToken={invalidationToken}
                messages={messages}
                undercurrentOverlayOpen={undercurrentOverlayOpen}
                onToggleUndercurrentOverlay={handleToggleUndercurrentOverlay}
              />
            </ContentTransition>
          )}
          <AtlasSyncConflictsDrawer
            open={conflictsOpen}
            onClose={() => setConflictsOpen(false)}
            projectPath={projectPath}
            locale={locale}
            isDemoSandbox={isDemoSandbox}
            onOpenCountChange={setOpenConflictCount}
            onInboxChanged={() => {
              const nextToken = ++refreshTokenRef.current;
              setRefreshToken(nextToken);
            }}
          />
        </div>
      )}
    </>
  );
}
