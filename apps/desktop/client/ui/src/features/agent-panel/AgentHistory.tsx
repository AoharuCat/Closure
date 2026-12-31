import './agent-history.css';
import { useState, useMemo, useEffect, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { Badge, Button, FluentIcon, Tooltip } from '../../shared/components/fluent';
import { StatusIndicator } from '../../shared/components/feedback';
import { useToastStore } from '../../shared/store/toastStore';
import { PanelBody, PanelEmpty, PanelHeader, PanelShell } from '../../shared/components/panel';
import { AnimatedShortList } from '../../shared/components/motion';
import { deriveSessionBadge } from '../../shared/store/agentEvents';
import { AgentFluentIcon } from './fluentAgentIcons';
import { isDualTrackHybridProject, SessionTrackBadge } from './SessionTrackControls';
import { isChainStubSession, deriveOrphanSessionIds } from '../../shared/store/projectRunBusy';
import { AgentHistoryDeleteDialog, useAgentHistoryDelete } from './AgentHistoryDeleteDialog';
import { callDesktop } from '../../shared/api/callDesktop';

type Props = {
  onClose: () => void;
  /** Keep the history panel open after quoting a session (used by the expanded side rail for multi-pick). */
  keepOpenOnQuote?: boolean;
};

export function AgentHistory({ onClose, keepOpenOnQuote = false }: Props) {
  const {
    sessions,
    switchAgentSession,
    deleteAgentSession,
    renameAgentSession,
    resolvedLocale,
    agentSessionId,
    agentSessionTrackScope,
    agentRunStates,
    pendingQuestionsBySession,
    unreadReplyBySession,
    draftSession,
    loadAgentSessions,
    sessionListIncludeChildren,
    setSessionListIncludeChildren,
    currentProject,
    projectWritingRulesByPath,
    pendingAttachments,
    addAttachment,
  } = useAppStore(
    useShallow((s) => ({
      sessions: s.agentSessions,
      switchAgentSession: s.switchAgentSession,
      deleteAgentSession: s.deleteAgentSession,
      renameAgentSession: s.renameAgentSession,
      resolvedLocale: s.resolvedLocale,
      agentSessionId: s.agentSessionId,
      agentSessionTrackScope: s.agentSessionTrackScope,
      agentRunStates: s.agentRunStates,
      pendingQuestionsBySession: s.pendingQuestionsBySession,
      unreadReplyBySession: s.unreadReplyBySession,
      draftSession: s.draftSession,
      loadAgentSessions: s.loadAgentSessions,
      sessionListIncludeChildren: s.sessionListIncludeChildren,
      setSessionListIncludeChildren: s.setSessionListIncludeChildren,
      currentProject: s.currentProject,
      projectWritingRulesByPath: s.projectWritingRulesByPath,
      pendingAttachments: s.pendingAttachments,
      addAttachment: s.addAttachment,
    })),
  );
  const showToast = useToastStore((s) => s.showToast);
  const { t } = useI18n(resolvedLocale);
  const isDualTrack = isDualTrackHybridProject(currentProject, projectWritingRulesByPath);
  const activeTrackScope =
    sessions.find((item) => item.id === agentSessionId)?.trackScope ?? agentSessionTrackScope;
  const quotedSessionIds = useMemo(
    () => new Set((pendingAttachments ?? []).filter((a) => a.type === 'session').map((a) => a.id)),
    [pendingAttachments],
  );

  // dogfood R2 #14：任一会话 run 结束（running 集合收缩）→ 刷新列表一次——开着的历史
  // 面板对 updated_at 重排 / messageCount / 标题实时可见（旧实现只在面板挂载时拉一次）。
  // U-501（F4）：无参调用经 slice 缺省参解析携带当前开关态——刷新不打穿 child/stub 行。
  const prevRunningRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const running = new Set(
      Object.entries(agentRunStates)
        .filter(([, r]) => r.phase === 'running')
        .map(([id]) => id),
    );
    const anyFinished = [...prevRunningRef.current].some((id) => !running.has(id));
    prevRunningRef.current = running;
    if (anyFinished) void loadAgentSessions();
  }, [agentRunStates, loadAgentSessions]);

  // 徽标派生（deriveSessionBadge：键控槽 + run 态 → 状态机）。
  const badges = useMemo(() => {
    const out: Record<string, ReturnType<typeof deriveSessionBadge>> = {};
    for (const sess of sessions)
      out[sess.id] = deriveSessionBadge(
        {
          agentRunStates,
          pendingQuestionsBySession,
        },
        sess.id,
      );
    return out;
  }, [sessions, agentRunStates, pendingQuestionsBySession]);

  const orphanIds = useMemo(() => deriveOrphanSessionIds(sessions), [sessions]);

  const {
    pendingDelete,
    openDeleteDialog,
    handleConfirmDelete,
    handleCancelDelete,
    handleCascadeChange,
    handleDeleteDraftsChange,
  } = useAgentHistoryDelete({
    sessions,
    projectPath: currentProject?.path,
    deleteAgentSession,
    t,
  });
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');

  const beginRename = (s: { id: string; title: string }) => {
    setEditingSessionId(s.id);
    setEditingTitle(s.title || '');
  };

  const cancelRename = () => {
    setEditingSessionId(null);
    setEditingTitle('');
  };

  const commitRename = (sessionId: string) => {
    const trimmed = editingTitle.trim();
    if (trimmed.length > 0) {
      void renameAgentSession(sessionId, trimmed);
    }
    setEditingSessionId(null);
    setEditingTitle('');
  };

  const badgeLabel = (badge: ReturnType<typeof deriveSessionBadge>): string =>
    badge === 'running'
      ? t('agent.badgeRunning')
      : badge === 'awaiting_confirm'
        ? t('agent.badgeAwaitingConfirm')
        : badge === 'awaiting_review'
          ? t('agent.badgeAwaitingReview')
          : badge === 'awaiting_answer'
            ? t('agent.badgeAwaitingAnswer')
            : '';

  const stopBackgroundRun = (sessionId: string) => {
    useAppStore.setState((s) => ({
      runOutcomeBySession: { ...s.runOutcomeBySession, [sessionId]: 'aborted' },
    }));
    void callDesktop('agent', 'abortAgentRun', sessionId);
  };

  const handleQuoteSession = (s: {
    id: string;
    title: string;
    messageCount: number;
    updatedAt: number;
    trackScope?: 'public' | 'adult';
  }) => {
    if (s.id === agentSessionId) return;
    if (isDualTrack && s.trackScope === 'adult' && activeTrackScope !== 'adult') return;
    const alreadyQuoted = quotedSessionIds.has(s.id);
    addAttachment({
      type: 'session',
      id: s.id,
      label: s.title || t('agent.untitledSession'),
      messageCount: s.messageCount,
      updatedAt: s.updatedAt,
    });
    if (keepOpenOnQuote) {
      if (!alreadyQuoted) {
        showToast(t('agent.quoteSessionAdded'), 'info', 2000);
      }
      return;
    }
    onClose();
    requestAnimationFrame(() => {
      const composer = document.querySelector<HTMLTextAreaElement>('.agent-input-textarea');
      composer?.focus();
    });
  };

  return (
    <PanelShell as="div" className="agent-history">
      {/* 09-29 W3：头部 = PanelHeader（旧 .agent-history-header 类保留作测试/样式锚）。
          两个动作钮经 PanelHeaderAction：aria-label / aria-pressed 语义原样迁移。 */}
      <PanelHeader
        className="agent-history-header"
        titleAs="div"
        icon={<AgentFluentIcon name="history" />}
        title={t('agent.history')}
        count={sessions.length > 0 ? sessions.length : undefined}
        actions={[
          // U-501（FR-1）：「显示派生子会话」开关——slice 态（F4：刷新点统一携带），
          // 翻转即按新 opts 重拉。默认关 = 现行为逐字节不变（AC1）。
          {
            key: 'show-children',
            label: t('agent.showChildSessions'),
            icon: <AgentFluentIcon name="account_tree" />,
            pressed: sessionListIncludeChildren,
            onClick: () => setSessionListIncludeChildren(!sessionListIncludeChildren),
          },
          {
            key: 'close',
            label: t('agent.closePanel'),
            icon: <AgentFluentIcon name="close" />,
            onClick: onClose,
          },
        ]}
      />
      <PanelBody flush className="agent-history-list">
        {/* R2 #14：懒建语义的可见化——点「新会话」后当前视图即草稿，列表顶部给占位行
            （active 高亮、不可点——当前就在这；首条消息发出后由真条目接替）。 */}
        {draftSession && !agentSessionId && (
          <div className="agent-history-item is-active">
            <span className="agent-history-item-btn agent-history-item-btn--draft">
              <span className="agent-history-item-title">{t('agent.draftSession')}</span>
              <span className="agent-history-item-meta">{t('agent.draftSessionMeta')}</span>
              <SessionTrackBadge
                trackScope={agentSessionTrackScope}
                isDualTrack={isDualTrack}
                t={t}
                testId="agent-history-track-draft"
              />
            </span>
          </div>
        )}
        {sessions.length === 0 && !draftSession && (
          <PanelEmpty
            className="agent-history-empty"
            iconName="history"
            decorated={false}
            title={t('agent.noHistory')}
          />
        )}
        {sessions.length > 0 && (
          <AnimatedShortList
            items={sessions}
            getKey={(s) => s.id}
            className="agent-history-items"
            renderItem={(s) => {
              const badge = badges[s.id] ?? 'idle';
              const unread = s.id !== agentSessionId ? unreadReplyBySession?.[s.id] : undefined;
              const derivedKind =
                s.sessionRole === 'child'
                  ? ('child' as const)
                  : isChainStubSession(s)
                    ? ('stub' as const)
                    : null;
              const isEditing = editingSessionId === s.id;
              return (
                <div className={`agent-history-item${s.id === agentSessionId ? ' is-active' : ''}`}>
                  {isEditing ? (
                    <form
                      className="agent-history-rename-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        commitRename(s.id);
                      }}
                    >
                      <input
                        type="text"
                        className="agent-history-rename-input"
                        data-testid="agent-history-rename-input"
                        aria-label={t('agent.renameSessionPlaceholder')}
                        placeholder={t('agent.renameSessionPlaceholder')}
                        value={editingTitle}
                        autoFocus
                        onChange={(e) => setEditingTitle(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            cancelRename();
                          }
                        }}
                      />
                      <Button
                        appearance="transparent"
                        size="small"
                        type="submit"
                        className="agent-history-item-action"
                        data-testid="agent-history-rename-save"
                        disabled={editingTitle.trim().length === 0}
                        title={t('agent.renameSessionSave')}
                        aria-label={t('agent.renameSessionSave')}
                      >
                        <AgentFluentIcon name="check" />
                      </Button>
                      <Button
                        appearance="transparent"
                        size="small"
                        type="button"
                        className="agent-history-item-action"
                        data-testid="agent-history-rename-cancel"
                        onClick={cancelRename}
                        title={t('projects.cancel')}
                        aria-label={t('projects.cancel')}
                      >
                        <AgentFluentIcon name="close" />
                      </Button>
                    </form>
                  ) : (
                    <Button
                      appearance="transparent"
                      size="small"
                      type="button"
                      className="agent-history-item-btn"
                      aria-current={s.id === agentSessionId ? 'true' : undefined}
                      // D3：切换不中断在途 run（原 agentLoading 二次确认弹窗退役）。
                      // U-501（F9）：stub 行同通道——slice viewRole 推导按 agentName 归只读检视态。
                      onClick={() => {
                        switchAgentSession(s.id);
                        onClose();
                      }}
                    >
                      <span
                        className="agent-history-item-title"
                        title={s.title || t('agent.untitledSession')}
                      >
                        {s.title || t('agent.untitledSession')}
                      </span>
                      <span className="agent-history-item-meta">
                        {t('agent.historyMeta', {
                          date: new Date(s.updatedAt).toLocaleDateString(resolvedLocale),
                          count: s.messageCount,
                        })}
                      </span>
                      <span className="agent-history-item-status">
                        <SessionTrackBadge
                          trackScope={s.trackScope}
                          isDualTrack={isDualTrack}
                          t={t}
                          testId={`agent-history-track-${s.id}`}
                        />
                        {derivedKind === 'child' && (
                          <span className="agent-history-role-badge agent-history-role-badge--child">
                            {t('agent.childSessionBadge')}
                          </span>
                        )}
                        {derivedKind === 'stub' && (
                          <span className="agent-history-role-badge agent-history-role-badge--stub">
                            {t('agent.chainStub')}
                          </span>
                        )}
                        {orphanIds.has(s.id) && (
                          <span className="agent-history-role-badge agent-history-role-badge--orphan">
                            {t('agent.orphanSessionBadge')}
                          </span>
                        )}
                        {badge !== 'idle' && (
                          <span
                            className={`agent-history-badge agent-history-badge--${badge}`}
                            title={badgeLabel(badge)}
                          >
                            <StatusIndicator
                              status={badge === 'running' ? 'running' : 'warning'}
                              static={badge !== 'running'}
                              className="agent-history-badge-dot"
                            />
                            <span className="agent-history-badge-label">{badgeLabel(badge)}</span>
                          </span>
                        )}
                        {badge === 'idle' && unread && (
                          <Badge
                            appearance="tint"
                            color={unread.kind === 'error' ? 'danger' : 'brand'}
                            size="small"
                            shape="rounded"
                            className={`agent-history-badge agent-history-badge--unread-${unread.kind}`}
                            data-testid={`agent-history-unread-${s.id}`}
                            title={t(
                              unread.kind === 'error'
                                ? 'agent.badgeUnreadError'
                                : 'agent.badgeUnreadReply',
                            )}
                          >
                            {t(
                              unread.kind === 'error'
                                ? 'agent.badgeUnreadError'
                                : 'agent.badgeUnreadReply',
                            )}
                          </Badge>
                        )}
                      </span>
                    </Button>
                  )}
                  {!isEditing && (
                    <div className="agent-history-item-actions">
                      {badge === 'running' && (
                        <Button
                          appearance="transparent"
                          size="small"
                          type="button"
                          className="agent-history-item-stop"
                          onClick={() => stopBackgroundRun(s.id)}
                          title={t('agent.stop')}
                          aria-label={t('agent.stop')}
                        >
                          <AgentFluentIcon name="stop" />
                        </Button>
                      )}
                      {derivedKind === null &&
                        s.id !== agentSessionId &&
                        (() => {
                          const isQuoted = quotedSessionIds.has(s.id);
                          const isCrossTrackBlocked =
                            isDualTrack && s.trackScope === 'adult' && activeTrackScope !== 'adult';
                          const quoteLabel = isCrossTrackBlocked
                            ? t('agent.quoteSessionBlockedAdultToPublic')
                            : isQuoted
                              ? t('agent.quoteSessionAdded')
                              : t('agent.quoteSession');
                          return (
                            <Tooltip label={quoteLabel}>
                              <Button
                                type="button"
                                appearance="subtle"
                                size="small"
                                disabled={isCrossTrackBlocked}
                                className="agent-history-item-action agent-history-item-quote"
                                data-testid={`agent-history-quote-btn-${s.id}`}
                                aria-label={quoteLabel}
                                aria-pressed={isQuoted}
                                icon={<FluentIcon name={isQuoted ? 'check' : 'quote'} />}
                                onClick={() => handleQuoteSession(s)}
                              />
                            </Tooltip>
                          );
                        })()}
                      {derivedKind === null && (
                        <Button
                          appearance="transparent"
                          size="small"
                          type="button"
                          className="agent-history-item-rename"
                          data-testid={`agent-history-rename-btn-${s.id}`}
                          onClick={() => beginRename(s)}
                          title={t('agent.renameSession')}
                          aria-label={t('agent.renameSession')}
                        >
                          <AgentFluentIcon name="edit_note" />
                        </Button>
                      )}
                      <Button
                        appearance="transparent"
                        size="small"
                        type="button"
                        className="agent-history-item-delete"
                        onClick={() => openDeleteDialog(s, derivedKind)}
                        title={t('agent.deleteSession')}
                        aria-label={t('agent.deleteSession')}
                      >
                        <AgentFluentIcon name="delete" />
                      </Button>
                    </div>
                  )}
                </div>
              );
            }}
          />
        )}
      </PanelBody>

      <AgentHistoryDeleteDialog
        pendingDelete={pendingDelete}
        t={t}
        onConfirm={handleConfirmDelete}
        onCancel={handleCancelDelete}
        onCascadeChange={handleCascadeChange}
        onDeleteDraftsChange={handleDeleteDraftsChange}
      />
    </PanelShell>
  );
}
