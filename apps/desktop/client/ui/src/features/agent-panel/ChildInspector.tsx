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
import { Collapsible } from '../../shared/components/Collapsible';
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
  formatChildToolEntry,
  mergeChildEntries,
  type ChildInspectorNode,
} from './childInspectorData';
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
const INTERNAL_PROMPT_RE = /You are the \*\*|\[执导输入\]|^\[system\]|^You are an?\s+/i;
const LEGACY_TITLE = 'New conversation'; // i18n-guard-allow: localize legacy backend sentinel title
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
const shouldCollapseInput = (role: string, text: string) =>
  role === 'user' && (INTERNAL_PROMPT_RE.test(text) || text.length > 180);
const DISCLOSURE = {
  className: 'closure-disclosure',
  headerClassName: 'closure-disclosure__trigger',
  bodyClassName: 'closure-disclosure__body',
  chevron: 'start' as const,
  chevronIcons: { closed: 'chevron_right', open: 'expand_more' },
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
  const [revision, setRevision] = useState(0);
  const panelRef = useRef<HTMLElement>(null);
  const localMessageBuffers = useRef(new Map<string, string>());
  useEffect(() => {
    panelRef.current?.focus();
  }, [selectedId]);
  useEffect(() => {
    setQuery('');
    setOpenItems(new Set());
  }, [scope]);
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
  const entries = mergeChildEntries(
    currentDetail?.native ?? [],
    currentDetail?.saved ?? [],
    selectedLive,
  );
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
                {currentDetail?.cursor && (
                  <Button
                    disabled={olderBusy}
                    onClick={() => {
                      void loadOlder();
                    }}
                  >
                    {t('agent.childOlderRecords')}
                  </Button>
                )}
                {entries.map((entry) => (
                  <article className="agent-child-record" key={entry.id}>
                    <span className="agent-child-record-role">
                      {t(
                        entry.role === 'user'
                          ? 'agent.childRecordUser'
                          : entry.role === 'assistant'
                            ? 'agent.childSubagent'
                            : 'agent.childRecordTool',
                      )}
                    </span>
                    {entry.reasoning && (
                      <Collapsible {...DISCLOSURE} header={t('agent.childRecordReasoning')}>
                        <p>{entry.reasoning}</p>
                      </Collapsible>
                    )}
                    {entry.text &&
                      (shouldCollapseInput(entry.role, entry.text) ? (
                        <Collapsible {...DISCLOSURE} header={t('workbench.child.goal')}>
                          <p>{entry.text}</p>
                        </Collapsible>
                      ) : (
                        <p>{entry.text}</p>
                      ))}
                    {entry.tools?.map((tool, index) => {
                      const info = formatChildToolEntry(tool, t);
                      return (
                        <Collapsible key={index} {...DISCLOSURE} header={info.header}>
                          {info.body && <pre>{info.body}</pre>}
                        </Collapsible>
                      );
                    })}
                    {(entry.generatedBy || entry.nativeModel || entry.nativeEntryId) && (
                      <Collapsible {...DISCLOSURE} header={t('workbench.child.executionInfo')}>
                        {entry.nativeEntryId && (
                          <p>{t('workbench.child.nativeEntry', { id: entry.nativeEntryId })}</p>
                        )}
                        {entry.generatedBy && (
                          <>
                            <p>
                              {t('workbench.child.route', { model: entry.generatedBy.modelId })}
                            </p>
                            {entry.generatedBy.reportedModelIds?.map((model) => (
                              <p key={model}>{t('workbench.child.reportedModel', { model })}</p>
                            ))}
                            {entry.generatedBy.fallbackFrom?.map((from, index) => (
                              <p key={index}>
                                {t('workbench.child.fallback', {
                                  model: from.modelId,
                                  reason: from.reason,
                                })}
                              </p>
                            ))}
                          </>
                        )}
                        {entry.nativeModel && (
                          <p>
                            {t('workbench.child.recordedModel', {
                              model: [entry.nativeModel.provider, entry.nativeModel.model]
                                .filter(Boolean)
                                .join(' / '),
                            })}
                          </p>
                        )}
                      </Collapsible>
                    )}
                  </article>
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
