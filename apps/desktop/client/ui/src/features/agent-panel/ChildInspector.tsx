import './agent-methodology.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import {
  Button,
  Input,
  FluentIcon,
  Tree,
  TreeItem,
  TreeItemLayout,
} from '../../shared/components/fluent';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelHeader,
  PanelLoading,
  PanelShell,
} from '../../shared/components/panel';
import { SlideIn } from '../../shared/components/motion';
import { listAgentSessions, type AgentSessionMeta } from '../../shared/api/agent';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { AgentFluentIcon } from './fluentAgentIcons';
import { formatChildHeaderRole } from '../../shared/store/agentRoleLabel';
import {
  childInspectorTree,
  childMessageEntries,
  mergeChildEntries,
  type ChildInspectorNode,
} from './childInspectorData';
import { ChildInspectorRecord } from './ChildInspectorRecord';
import { bgTaskStatusPresentation } from './BgTaskBar';
import { useChildSessionDetail } from './useChildSessionDetail';
import { WorkbenchChildControls } from './WorkbenchChildControls';
import { WorkbenchTaskDetails } from './WorkbenchTaskDetails';
import { useWorkbenchTaskView } from './useWorkbenchTaskView';

type Props = {
  projectPath: string;
  parentSessionId: string;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onClose: () => void;
  messageBuffers?: Map<string, string>;
};
function flatten(nodes: readonly ChildInspectorNode[]): ChildInspectorNode[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children)]);
}
const LEGACY_TITLE = 'New conversation'; // i18n-guard-allow: localize legacy backend sentinel title
const CHILD_RECORD_WINDOW_STEP = 20;
const formatChildRole = (raw: string, t: (k: string) => string) =>
  formatChildHeaderRole(raw, () => '', t);
const childTitle = (
  child: Pick<ChildInspectorNode, 'title' | 'role'> | undefined,
  t: (k: string) => string,
) => {
  const raw = child?.title?.trim() ?? '';
  return raw && raw !== LEGACY_TITLE
    ? raw
    : formatChildRole(child?.role ?? '', t) || t('agent.draftSession');
};

export function ChildInspector({
  projectPath,
  parentSessionId,
  selectedId,
  onSelect,
  onClose,
  messageBuffers,
}: Props) {
  const { locale, messages, tasks, activeProject, viewedSessionId } = useAppStore(
    useShallow((s) => ({
      locale: s.resolvedLocale,
      messages: s.agentMessages,
      tasks: s.bgTasksByChildSession,
      activeProject: s.currentProject?.path,
      viewedSessionId: s.agentSessionId,
    })),
  );
  const { t } = useI18n(locale);
  const scope = JSON.stringify([projectPath, parentSessionId]);
  const [sessionRead, setSessionRead] = useState<{
    scope: string;
    sessions: AgentSessionMeta[];
    loading: boolean;
    error: string | null;
  }>({ scope: '', sessions: [], loading: true, error: null });
  const [query, setQuery] = useState('');
  const [openItems, setOpenItems] = useState<Set<string>>(new Set());
  const [visibleRecordCount, setVisibleRecordCount] = useState(CHILD_RECORD_WINDOW_STEP);
  const [revision, setRevision] = useState(0);
  const panelRef = useRef<HTMLElement>(null);
  const localMessageBuffers = useRef(new Map<string, string>());
  const pendingOlderBaselineRef = useRef<{ key: string; nativeCount: number } | null>(null);
  useEffect(() => {
    panelRef.current?.focus();
  }, [selectedId]);
  useEffect(() => {
    setQuery('');
    setOpenItems(new Set());
    setVisibleRecordCount(CHILD_RECORD_WINDOW_STEP);
    pendingOlderBaselineRef.current = null;
  }, [scope]);
  useEffect(() => {
    setVisibleRecordCount(CHILD_RECORD_WINDOW_STEP);
    pendingOlderBaselineRef.current = null;
  }, [selectedId]);
  const scopedTasks = useMemo(
    () =>
      Object.values(tasks).filter(
        (task) => task.projectPath && sameProjectPath(task.projectPath, projectPath),
      ),
    [tasks, projectPath],
  );
  // Child envelopes have no project field. Only their exact containing view supplies scope.
  const liveMessages = useMemo(
    () =>
      activeProject &&
      sameProjectPath(activeProject, projectPath) &&
      viewedSessionId === parentSessionId
        ? messages.filter((message) => message.childSource)
        : [],
    [messages, activeProject, viewedSessionId, projectPath, parentSessionId],
  );
  const boundary = JSON.stringify([
    scopedTasks.map((task) => [task.childSessionId, task.parentSessionId, task.status]),
    liveMessages
      .filter((message) => !message.streaming)
      .map((message) => [message.id, message.nativeEntryId]),
  ]);
  useEffect(() => {
    let disposed = false;
    setSessionRead((current) => ({
      scope,
      sessions: current.scope === scope ? current.sessions : [],
      loading: true,
      error: null,
    }));
    void listAgentSessions(projectPath, { includeAllRoles: true })
      .then((result) => {
        if (!disposed)
          setSessionRead({
            scope,
            sessions: result.filter((session) => sameProjectPath(session.projectPath, projectPath)),
            loading: false,
            error: null,
          });
      })
      .catch((cause: unknown) => {
        if (!disposed)
          setSessionRead((current) => ({
            scope,
            sessions: current.scope === scope ? current.sessions : [],
            loading: false,
            error: cause instanceof Error ? cause.message : String(cause),
          }));
      });
    return () => {
      disposed = true;
    };
  }, [projectPath, scope, revision, boundary]);
  const tree = useMemo(
    () =>
      childInspectorTree(
        projectPath,
        parentSessionId,
        sessionRead.scope === scope ? sessionRead.sessions : [],
        scopedTasks,
        liveMessages,
      ),
    [projectPath, parentSessionId, sessionRead, scope, scopedTasks, liveMessages],
  );
  const children = useMemo(() => flatten(tree), [tree]);
  const selected = children.find((child) => child.id === selectedId);
  const selectedParent = selected?.parentId ?? parentSessionId;
  const selectedBoundary = JSON.stringify([
    selected?.status,
    liveMessages
      .filter((message) => message.childSource?.childSessionId === selectedId)
      .map((message) => [
        message.id,
        message.nativeEntryId,
        message.toolCalls?.length,
        message.toolResults?.length,
        Boolean(message.streaming),
      ]),
  ]);
  const taskRead = useWorkbenchTaskView(
    projectPath,
    parentSessionId,
    selectedId,
    selectedBoundary,
    revision,
  );
  const actualParent = taskRead.view?.ancestry.at(-1)?.parentSessionId ?? selectedParent;
  const selectedLive = useMemo(
    () =>
      childMessageEntries(
        liveMessages.filter(
          (message) =>
            message.childSource?.childSessionId === selectedId &&
            message.childSource.parentSessionId === selectedParent,
        ),
      ),
    [liveMessages, selectedId, selectedParent],
  );
  const { currentDetail, childFallbacks, olderBusy, loadOlder } = useChildSessionDetail({
    projectPath,
    parentSessionId,
    selectedId,
    selectedParent,
    selectedRole: selected?.role,
    selectedUpdatedAt: selected?.updatedAt,
    revision,
    t,
  });
  const entries = useMemo(
    () => mergeChildEntries(currentDetail?.native ?? [], currentDetail?.saved ?? [], selectedLive),
    [currentDetail?.native, currentDetail?.saved, selectedLive],
  );
  const hiddenRecordCount = Math.max(0, entries.length - visibleRecordCount);
  const visibleEntries = hiddenRecordCount > 0 ? entries.slice(hiddenRecordCount) : entries;
  const nativeRecordCount = currentDetail?.native.length ?? 0;
  useEffect(() => {
    const pending = pendingOlderBaselineRef.current;
    if (!pending) return;
    if (pending.key !== `${scope}:${selectedId ?? ''}`) {
      pendingOlderBaselineRef.current = null;
      return;
    }
    if (nativeRecordCount > pending.nativeCount) {
      const added = nativeRecordCount - pending.nativeCount;
      pendingOlderBaselineRef.current = null;
      setVisibleRecordCount((count) => Math.max(count + added, entries.length));
    } else if (!olderBusy) {
      pendingOlderBaselineRef.current = null;
    }
  }, [nativeRecordCount, entries.length, olderBusy, scope, selectedId]);
  const needle = query.trim().toLocaleLowerCase();
  const filterTree = (nodes: readonly ChildInspectorNode[]): ChildInspectorNode[] =>
    nodes.flatMap((node) => {
      const nested = filterTree(node.children);
      return !needle ||
        `${formatChildRole(node.role, t)} ${node.title}`.toLocaleLowerCase().includes(needle) ||
        nested.length
        ? [{ ...node, children: nested }]
        : [];
    });
  const filtered = filterTree(tree);
  const renderNodes = (nodes: readonly ChildInspectorNode[]) =>
    nodes.map((child) => (
      <TreeItem
        key={child.id}
        value={child.id}
        itemType={child.children.length ? 'branch' : 'leaf'}
      >
        <TreeItemLayout
          aside={
            <span className="agent-child-inspector-status">
              {t(
                child.status
                  ? bgTaskStatusPresentation(child.status).key
                  : 'agent.childSessionRecord',
              )}
            </span>
          }
        >
          <Button
            appearance="subtle"
            size="small"
            className="agent-child-inspector-row"
            onClick={(event) => {
              event.stopPropagation();
              onSelect(child.id);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
            }}
          >
            <span>
              <strong>{formatChildRole(child.role, t)}</strong>
              {child.title.trim() && child.title.trim() !== LEGACY_TITLE && (
                <span>{child.title}</span>
              )}
            </span>
          </Button>
        </TreeItemLayout>
        {child.children.length > 0 && <Tree>{renderNodes(child.children)}</Tree>}
      </TreeItem>
    ));
  const roleText = selectedId ? formatChildRole(selected?.role ?? '', t) : '';
  const headerTitle = selectedId
    ? childTitle(selected, t) || t('agent.childInspect')
    : t('agent.childrenTitle');
  return (
    <SlideIn>
      <aside
        ref={panelRef}
        className="agent-child-inspector"
        tabIndex={-1}
        aria-label={t('agent.childrenTitle')}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.defaultPrevented) {
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <PanelShell as="div" className="agent-child-inspector-shell">
          <PanelHeader
            title={headerTitle}
            icon={<AgentFluentIcon name="groups" />}
            subtitle={selectedId && roleText && roleText !== headerTitle ? roleText : undefined}
            actions={[
              ...(selectedId
                ? [
                    {
                      key: 'back',
                      label: t('agent.childrenTitle'),
                      icon: <FluentIcon name="back" />,
                      onClick: () => onSelect(null),
                    },
                  ]
                : []),
              {
                key: 'refresh',
                label: t('deepCreative.view.refresh'),
                icon: <FluentIcon name="refresh" />,
                onClick: () => setRevision((value) => value + 1),
              },
              {
                key: 'close',
                label: t('agent.closePanel'),
                icon: <AgentFluentIcon name="close" />,
                onClick: onClose,
              },
            ]}
          />
          <PanelBody className="agent-child-inspector-body">
            {!selectedId ? (
              <>
                <Input
                  value={query}
                  onChange={(_, data) => setQuery(data.value)}
                  aria-label={t('agent.searchChildren')}
                  placeholder={t('agent.searchChildren')}
                />
                {sessionRead.scope === scope && sessionRead.error && (
                  <PanelError
                    message={sessionRead.error}
                    onRetry={() => setRevision((value) => value + 1)}
                  />
                )}
                {sessionRead.loading && children.length === 0 ? (
                  <PanelLoading />
                ) : filtered.length === 0 ? (
                  <PanelEmpty
                    title={t(children.length ? 'agent.searchNoResults' : 'agent.childrenEmpty')}
                    description={t('agent.childrenEmptyHint')}
                  />
                ) : (
                  <Tree
                    aria-label={t('agent.childrenTitle')}
                    size="small"
                    navigationMode="treegrid"
                    openItems={needle ? children.map((child) => child.id) : openItems}
                    onOpenChange={(_, data) =>
                      setOpenItems(new Set([...data.openItems].map(String)))
                    }
                  >
                    {renderNodes(filtered)}
                  </Tree>
                )}
              </>
            ) : (
              <>
                <WorkbenchTaskDetails
                  locale={locale}
                  view={taskRead.view}
                  loading={taskRead.loading}
                  failed={taskRead.failed}
                  fallbackStatus={selected?.status}
                  modelFallbacks={childFallbacks}
                  onRefresh={() => setRevision((value) => value + 1)}
                />
                {selectedLive.length > 0 && (
                  <p className="agent-settings-note">{t('agent.childLiveRecordHint')}</p>
                )}
                {currentDetail?.loading && entries.length === 0 && <PanelLoading />}
                {currentDetail?.error && (
                  <PanelError
                    message={currentDetail.error}
                    onRetry={() => setRevision((value) => value + 1)}
                  />
                )}
                {!currentDetail?.loading && !currentDetail?.error && entries.length === 0 && (
                  <PanelEmpty title={t('agent.childRecordEmpty')} />
                )}
                {hiddenRecordCount > 0 ? (
                  <Button
                    appearance="subtle"
                    size="small"
                    data-testid="child-inspector-show-earlier"
                    onClick={() =>
                      setVisibleRecordCount((count) => count + CHILD_RECORD_WINDOW_STEP)
                    }
                  >
                    {`${t('agent.childOlderRecords')} (${hiddenRecordCount})`}
                  </Button>
                ) : (
                  currentDetail?.cursor && (
                    <Button
                      disabled={olderBusy}
                      onClick={() => {
                        pendingOlderBaselineRef.current = {
                          key: `${scope}:${selectedId ?? ''}`,
                          nativeCount: currentDetail.native.length,
                        };
                        void loadOlder();
                      }}
                    >
                      {t('agent.childOlderRecords')}
                    </Button>
                  )
                )}
                {visibleEntries.map((entry) => (
                  <ChildInspectorRecord key={entry.id} entry={entry} t={t} />
                ))}
              </>
            )}
          </PanelBody>
          {selectedId && selected && (
            <WorkbenchChildControls
              key={JSON.stringify([projectPath, actualParent, selectedId])}
              projectPath={projectPath}
              parentSessionId={actualParent}
              sessionId={selectedId}
              locale={locale}
              leaderSessionId={parentSessionId}
              onSelectRound={onSelect}
              running={
                taskRead.view
                  ? taskRead.view.current.status === 'available'
                  : selected.status === 'running'
              }
              boundaryHint={JSON.stringify([entries.length, boundary])}
              buffers={messageBuffers ?? localMessageBuffers.current}
            />
          )}
        </PanelShell>
      </aside>
    </SlideIn>
  );
}
