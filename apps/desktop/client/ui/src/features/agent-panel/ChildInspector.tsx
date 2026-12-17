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
import {
  fetchAgentSession,
  listAgentSessions,
  readAgentNativeHistory,
  type AgentSessionMeta,
} from '../../shared/api/agent';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { AgentFluentIcon } from './fluentAgentIcons';
import { roleLabel } from './toolMeta';
import {
  childInspectorTree,
  childMessageEntries,
  mergeChildEntries,
  nativeChildEntries,
  type ChildInspectorNode,
  type ReadonlyChildEntry,
} from './childInspectorData';
import { bgTaskStatusPresentation } from './BgTaskBar';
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
type Detail = {
  key: string;
  saved: ReadonlyChildEntry[];
  native: ReadonlyChildEntry[];
  loading: boolean;
  error: string | null;
  cursor?: string;
  conversationId?: string;
  history?: import('@closure/shared-contracts').ChainModelHistory[];
};
function flatten(nodes: readonly ChildInspectorNode[]): ChildInspectorNode[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children)]);
}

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
  const [detail, setDetail] = useState<Detail>({
    key: '',
    saved: [],
    native: [],
    loading: false,
    error: null,
  });
  const [olderBusy, setOlderBusy] = useState(false);
  const detailEpoch = useRef(0);
  const usedCursors = useRef(new Set<string>());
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
  const detailKey = JSON.stringify([projectPath, selectedParent, selectedId]);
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
  useEffect(() => {
    if (!selectedId) return;
    const epoch = ++detailEpoch.current;
    usedCursors.current.clear();
    setOlderBusy(false);
    setDetail({ key: detailKey, saved: [], native: [], loading: true, error: null });
    void (async () => {
      let saved: ReadonlyChildEntry[] = [];
      let history: import('@closure/shared-contracts').ChainModelHistory[] | undefined;
      try {
        const session = await fetchAgentSession(selectedId, projectPath);
        if (
          !session ||
          session.id !== selectedId ||
          session.sessionRole !== 'child' ||
          session.parentId !== selectedParent
        )
          throw new Error(t('agent.childRecordUnavailable'));
        if (detailEpoch.current !== epoch) return;
        history = session.chainModelHistory;
        saved = childMessageEntries(session.messages);
        setDetail({ key: detailKey, saved, native: [], loading: true, error: null, history });
        // A JSON presentation must not suppress the original native history and paging.
        const native = await readAgentNativeHistory(selectedId);
        if (detailEpoch.current !== epoch) return;
        if (native.status !== 'ok' || native.sessionId !== selectedId || !native.conversationId)
          throw new Error(t('agent.childRecordUnavailable'));
        setDetail({
          key: detailKey,
          saved,
          native: nativeChildEntries(native.entries),
          loading: false,
          error: null,
          cursor: native.nextCursor,
          conversationId: native.conversationId,
          history,
        });
      } catch (cause) {
        if (detailEpoch.current === epoch)
          setDetail({
            key: detailKey,
            saved,
            native: [],
            loading: false,
            error: cause instanceof Error ? cause.message : String(cause),
            history,
          });
      }
    })();
    return () => {
      detailEpoch.current += 1;
    };
  }, [selectedId, selectedParent, detailKey, projectPath, revision, t]);
  const loadOlder = async () => {
    const cursor = detail.cursor;
    if (!selectedId || olderBusy || detail.key !== detailKey || !cursor || !detail.conversationId)
      return;
    const epoch = detailEpoch.current;
    const conversationId = detail.conversationId;
    setOlderBusy(true);
    try {
      const page = await readAgentNativeHistory(selectedId, cursor);
      if (detailEpoch.current !== epoch) return;
      if (
        page.status !== 'ok' ||
        page.sessionId !== selectedId ||
        page.conversationId !== conversationId ||
        page.nextCursor === cursor ||
        (page.nextCursor !== undefined && usedCursors.current.has(page.nextCursor))
      )
        throw new Error(t('agent.childRecordUnavailable'));
      usedCursors.current.add(cursor);
      setDetail((current) => {
        if (current.key !== detailKey) return current;
        const seen = new Set(current.native.map((entry) => entry.id));
        return {
          ...current,
          error: null,
          native: [
            ...nativeChildEntries(page.entries).filter((entry) => !seen.has(entry.id)),
            ...current.native,
          ],
          cursor: page.nextCursor,
        };
      });
    } catch (cause) {
      if (detailEpoch.current === epoch)
        setDetail((current) => ({
          ...current,
          error: cause instanceof Error ? cause.message : String(cause),
        }));
    } finally {
      if (detailEpoch.current === epoch) setOlderBusy(false);
    }
  };

  const currentDetail = detail.key === detailKey ? detail : undefined;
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
        `${roleLabel(node.role, t)} ${node.title}`.toLocaleLowerCase().includes(needle) ||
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
              <strong>{roleLabel(child.role, t)}</strong>
              {child.title && <span>{child.title}</span>}
            </span>
          </Button>
        </TreeItemLayout>
        {child.children.length > 0 && <Tree>{renderNodes(child.children)}</Tree>}
      </TreeItem>
    ));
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
            title={
              selectedId
                ? selected?.title || roleLabel(selected?.role ?? '', t) || t('agent.childInspect')
                : t('agent.childrenTitle')
            }
            icon={<AgentFluentIcon name="groups" />}
            subtitle={selectedId ? roleLabel(selected?.role ?? '', t) : undefined}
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
                  modelFallbacks={currentDetail?.history?.flatMap((h) => h.modelFallbacks ?? [])}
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
                      <Collapsible
                        className="closure-disclosure"
                        headerClassName="closure-disclosure__trigger"
                        bodyClassName="closure-disclosure__body"
                        chevron="start"
                        chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
                        header={t('agent.childRecordReasoning')}
                      >
                        <p>{entry.reasoning}</p>
                      </Collapsible>
                    )}
                    {entry.text && <p>{entry.text}</p>}
                    {entry.tools?.map((tool, index) => (
                      <Collapsible
                        key={index}
                        className="closure-disclosure"
                        headerClassName="closure-disclosure__trigger"
                        bodyClassName="closure-disclosure__body"
                        chevron="start"
                        chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
                        header={tool.split('\n')[0] || t('agent.childRecordTool')}
                      >
                        <pre>{tool}</pre>
                      </Collapsible>
                    ))}
                    {(entry.generatedBy || entry.nativeModel || entry.nativeEntryId) && (
                      <Collapsible
                        className="closure-disclosure"
                        headerClassName="closure-disclosure__trigger"
                        bodyClassName="closure-disclosure__body"
                        chevron="start"
                        chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
                        header={t('workbench.child.executionInfo')}
                      >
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
