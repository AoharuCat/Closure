import { READING_ACTIONS } from './DeepCreativeTrackField';
import { DeepReadActiveControls } from './DeepReadActiveControls';
import { DeepReadLauncherCard } from './DeepReadLauncherCard';
import { useDeepReadSessionState } from './useDeepReadSessionState';
import {
  Badge,
  Button,
  DangerButton,
  FluentIcon,
  Input,
  ToggleButton,
} from '../../../shared/components/fluent';
import { InlineNotice, AlertBanner } from '../../../shared/components/feedback';
import { renderAgentMessageMarkdown } from '../../../shared/utils/markdown';
import { renderAgentErrorMessage } from '../../../shared/utils/agentErrorDisplay';
import { ReadingDagGraphView } from './ReadingDagGraphView';

export interface DeepReadWorkspaceProps {
  initialDocIds?: string[];
  initialFocusPrompt?: string;
}

export function DeepReadWorkspace({ initialDocIds, initialFocusPrompt }: DeepReadWorkspaceProps) {
  const {
    t,
    readingDocs,
    docsLoading,
    importing,
    importError,
    isDualTrack,
    requestedTrack,
    setRequestedTrack,
    diReadingSessions,
    diReadingError,
    diReadingActionBusy,
    diReadingStartingCount,
    diOpenReadingSession,
    diCloseReadingSession,
    activeDetail,
    activeSession,
    effectiveReadingDag,
    dagTurnById,
    selectedDocIds,
    focusPrompt,
    setFocusPrompt,
    handoffBanner,
    lastRetryAction,
    mobilePane,
    setMobilePane,
    pageJumpInput,
    setPageJumpInput,
    compareDocId,
    setCompareDocId,
    promotingTurnId,
    syncingTurnId,
    syncedTurnIds,
    syncError,
    compareSelectedTurnIds,
    dagDraft,
    setDagDraft,
    toggleCompareTurn,
    handleRunCompareTurns,
    handleSubmitDagDraft,
    handleFocusTurnCard,
    toggleDoc,
    handlePickFiles,
    handleDropFiles,
    handleStartSession,
    handleDeleteSession,
    handleJumpPage,
    handleAction,
    handlePromoteTurn,
    handleSyncTurnToChat,
  } = useDeepReadSessionState(initialDocIds, initialFocusPrompt);

  return (
    <div className="di-read-workspace" data-testid="di-deep-read-workspace">
      {diReadingError && (
        <AlertBanner
          intent="error"
          extraActions={
            lastRetryAction ? (
              <Button
                size="small"
                appearance="primary"
                disabled={diReadingActionBusy}
                data-testid="di-read-retry-btn"
                onClick={() => void lastRetryAction()}
              >
                {t('agent.retry')}
              </Button>
            ) : undefined
          }
        >
          {renderAgentErrorMessage(diReadingError, t)}
        </AlertBanner>
      )}

      {handoffBanner && (
        <InlineNotice intent="info" data-testid="di-read-handoff-banner">
          {t('deepInquiryPanorama.readingDag.handoffBanner', {
            source: handoffBanner.source,
            target: handoffBanner.target,
          })}
        </InlineNotice>
      )}
      {syncError && (
        <AlertBanner intent="error" data-testid="di-read-sync-error">
          {syncError}
        </AlertBanner>
      )}
      {!activeSession ? (
        <div className="di-read-home">
          <DeepReadLauncherCard
            t={t}
            docs={readingDocs}
            docsLoading={docsLoading}
            selectedDocIds={selectedDocIds}
            focusPrompt={focusPrompt}
            onFocusPromptChange={setFocusPrompt}
            isDualTrack={isDualTrack}
            requestedTrack={requestedTrack}
            onRequestedTrackChange={setRequestedTrack}
            importing={importing}
            importError={importError}
            diReadingStartingCount={diReadingStartingCount}
            onToggleDoc={toggleDoc}
            onPickFiles={handlePickFiles}
            onDropFiles={handleDropFiles}
            onStartSession={handleStartSession}
          />
          {diReadingSessions.length > 0 && (
            <section className="di-read-sessions">
              <h4 className="di-section-title">
                {t('deepCreative.v2.readWorkspace.sessionListTitle')}
              </h4>
              <div className="di-run-list">
                {diReadingSessions.map((sess) => (
                  <div key={sess.sessionId} className="di-read-session-row-wrap">
                    <Button
                      appearance="transparent"
                      size="small"
                      type="button"
                      className="di-run-row di-read-session-row"
                      data-reading-session-id={sess.sessionId}
                      onClick={() => void diOpenReadingSession(sess.sessionId)}
                    >
                      <FluentIcon name="book" className="di-read-session-row__icon" />
                      <span className="di-run-row__title" title={sess.title}>
                        {sess.title}
                      </span>
                      <Badge
                        appearance="tint"
                        color="subtle"
                        size="small"
                        shape="circular"
                        className="di-read-session-row__count"
                      >
                        {sess.turnCount}
                      </Badge>
                    </Button>
                    <DangerButton
                      size="small"
                      appearance="subtle"
                      className="di-read-delete-btn"
                      icon={<FluentIcon name="delete" width={13} height={13} />}
                      aria-label={t('deepCreative.v2.readWorkspace.deleteSessionAria', {
                        title: sess.title,
                      })}
                      title={t('deepCreative.v2.readWorkspace.deleteSessionAria', {
                        title: sess.title,
                      })}
                      data-testid={`di-delete-reading-${sess.sessionId}`}
                      onClick={() => void handleDeleteSession(sess.sessionId, sess.title)}
                    />
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      ) : (
        <div className="di-read-active">
          <DeepReadActiveControls
            t={t}
            sessionId={activeSession.sessionId}
            sessionTitle={activeSession.title}
            outline={activeDetail?.outline}
            currentPhysicalPage={activeDetail?.currentPhysicalPage}
            currentPrintedPage={activeDetail?.currentPrintedPage}
            pageJumpInput={pageJumpInput}
            onPageJumpInputChange={setPageJumpInput}
            onJumpPage={handleJumpPage}
            mobilePane={mobilePane}
            onMobilePaneChange={setMobilePane}
            diReadingActionBusy={diReadingActionBusy}
            readingDocs={readingDocs}
            compareDocId={compareDocId}
            onCompareDocIdChange={setCompareDocId}
            onAction={handleAction}
            onBack={diCloseReadingSession}
            onDeleteSession={handleDeleteSession}
          />
          <div className="di-read-split" data-mobile-pane={mobilePane}>
            <div className="di-read-source-pane">
              {activeDetail?.currentPageText ? (
                <pre className="di-read-source-text">{activeDetail.currentPageText}</pre>
              ) : (
                <p className="di-empty-hint">{t('deepCreative.v2.readWorkspace.emptyPageText')}</p>
              )}
            </div>
            <div className="di-read-notes-pane">
              <ReadingDagGraphView
                key={activeSession.sessionId}
                graph={effectiveReadingDag}
                compareSelectedTurnIds={compareSelectedTurnIds}
                busy={diReadingActionBusy}
                onToggleCompareTurn={toggleCompareTurn}
                onRunCompare={() => void handleRunCompareTurns()}
                onSelectTurn={handleFocusTurnCard}
              />
              {diReadingActionBusy && (
                <p className="di-muted-hint">
                  {t('deepCreative.v2.readWorkspace.runningActionHint')}
                </p>
              )}
              {activeDetail?.turns.length === 0 ? (
                <p className="di-empty-hint">{t('deepCreative.v2.readWorkspace.emptyTurnsHint')}</p>
              ) : (
                <div className="di-read-turns">
                  {activeDetail?.turns.map((turn) => {
                    const actionLabel = READING_ACTIONS.find(
                      (a) => a.kind === turn.actionKind,
                    )?.labelKey;
                    const dagTurn = dagTurnById.get(turn.turnId);
                    const isComparePicked = compareSelectedTurnIds.includes(turn.turnId);
                    const activeDraftForTurn =
                      dagDraft && dagDraft.turnId === turn.turnId ? dagDraft : null;
                    return (
                      <article
                        key={turn.turnId}
                        className="di-read-turn-card"
                        data-turn-id={turn.turnId}
                      >
                        <header className="di-read-turn-card__head">
                          <div className="di-read-turn-card__badges">
                            <Badge
                              appearance="tint"
                              color="subtle"
                              size="small"
                              shape="rounded"
                              className="di-read-turn-card__badge"
                            >
                              {actionLabel ? t(actionLabel) : turn.actionKind}
                            </Badge>
                            {dagTurn && dagTurn.derivesKind !== 'linear' && (
                              <Badge
                                appearance="tint"
                                color="informative"
                                size="small"
                                shape="rounded"
                              >
                                {t(`deepInquiryPanorama.readingDag.derives_${dagTurn.derivesKind}`)}
                              </Badge>
                            )}
                            {dagTurn?.lens && (
                              <Badge appearance="tint" color="subtle" size="small" shape="rounded">
                                {t('deepInquiryPanorama.readingDag.lensBadge', {
                                  lens: dagTurn.lens,
                                })}
                              </Badge>
                            )}
                            {dagTurn && dagTurn.parentTurnIds.length > 0 && (
                              <span className="di-muted-hint">
                                {t('deepInquiryPanorama.readingDag.parentsLabel', {
                                  count: dagTurn.parentTurnIds.length,
                                })}
                              </span>
                            )}
                          </div>
                          {turn.pageRangeLabel && (
                            <span className="di-read-turn-card__page">{turn.pageRangeLabel}</span>
                          )}
                        </header>
                        <div
                          className="di-read-turn-card__body agent-msg-md"
                          dangerouslySetInnerHTML={{
                            __html: renderAgentMessageMarkdown(turn.notesMarkdown),
                          }}
                        />

                        {activeDraftForTurn && (
                          <div
                            className="di-read-turn-dag-draft"
                            data-testid={`di-turn-dag-draft-${turn.turnId}`}
                          >
                            <Input
                              value={activeDraftForTurn.value}
                              onChange={(_, d) =>
                                setDagDraft((prev) => (prev ? { ...prev, value: d.value } : null))
                              }
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                if (e.key === 'Enter') {
                                  void handleSubmitDagDraft();
                                }
                              }}
                              placeholder={
                                activeDraftForTurn.kind === 'fork'
                                  ? t('deepInquiryPanorama.readingDag.forkLensesPlaceholder')
                                  : activeDraftForTurn.kind === 'reread'
                                    ? t('deepInquiryPanorama.readingDag.rereadLensPlaceholder')
                                    : t(
                                        'deepInquiryPanorama.readingDag.presupposePromptPlaceholder',
                                      )
                              }
                              data-testid={`di-turn-dag-input-${turn.turnId}`}
                            />
                            <Button
                              size="small"
                              appearance="primary"
                              disabled={
                                diReadingActionBusy ||
                                (activeDraftForTurn.kind !== 'presuppose' &&
                                  !activeDraftForTurn.value.trim())
                              }
                              data-testid={`di-turn-dag-submit-${turn.turnId}`}
                              onClick={() => void handleSubmitDagDraft()}
                            >
                              {t('deepInquiryPanorama.readingDag.submitActionBtn')}
                            </Button>
                            <Button
                              size="small"
                              appearance="subtle"
                              disabled={diReadingActionBusy}
                              onClick={() => setDagDraft(null)}
                            >
                              {t('deepInquiryPanorama.readingDag.cancelActionBtn')}
                            </Button>
                          </div>
                        )}

                        <footer className="di-read-turn-card__foot">
                          <div className="di-read-turn-card__primary-actions">
                            <Button
                              size="small"
                              appearance="secondary"
                              className="di-read-sync-btn"
                              icon={
                                <FluentIcon name={syncedTurnIds[turn.turnId] ? 'check' : 'chat'} />
                              }
                              disabled={Boolean(syncingTurnId)}
                              data-testid={`di-sync-turn-chat-${turn.turnId}`}
                              onClick={() => void handleSyncTurnToChat(turn.turnId)}
                            >
                              {syncingTurnId === turn.turnId
                                ? t('deepCreative.v2.readWorkspace.syncingToChatBtn')
                                : syncedTurnIds[turn.turnId]
                                  ? t('deepCreative.v2.readWorkspace.syncedToChatBtn')
                                  : t('deepCreative.v2.readWorkspace.syncToChatBtn')}
                            </Button>
                            {turn.promotedRunId ? (
                              <Badge appearance="tint" color="success" shape="rounded">
                                {t('deepCreative.v2.readWorkspace.promotedBadge', {
                                  runId: turn.promotedRunId,
                                })}
                              </Badge>
                            ) : (
                              <Button
                                size="small"
                                appearance="secondary"
                                className="di-read-promote-btn"
                                disabled={promotingTurnId === turn.turnId}
                                data-testid={`di-promote-note-${turn.turnId}`}
                                onClick={() => void handlePromoteTurn(turn.turnId)}
                              >
                                {t('deepCreative.v2.readActions.promoteToInquiry')}
                              </Button>
                            )}
                          </div>
                          <div className="di-read-turn-card__dag-actions">
                            <Button
                              size="small"
                              appearance="subtle"
                              icon={<FluentIcon name="branch" width={12} height={12} />}
                              disabled={diReadingActionBusy}
                              data-testid={`di-turn-fork-${turn.turnId}`}
                              onClick={() =>
                                setDagDraft({ turnId: turn.turnId, kind: 'fork', value: '' })
                              }
                            >
                              {t('deepInquiryPanorama.readingDag.forkBtn')}
                            </Button>
                            <ToggleButton
                              size="small"
                              appearance={isComparePicked ? 'primary' : 'subtle'}
                              checked={isComparePicked}
                              icon={<FluentIcon name="splitHorizontal" width={12} height={12} />}
                              disabled={diReadingActionBusy}
                              data-testid={`di-turn-compare-${turn.turnId}`}
                              onClick={() => toggleCompareTurn(turn.turnId)}
                            >
                              {t('deepInquiryPanorama.readingDag.compareBtn')}
                            </ToggleButton>
                            <Button
                              size="small"
                              appearance="subtle"
                              icon={<FluentIcon name="eye" width={12} height={12} />}
                              disabled={diReadingActionBusy}
                              data-testid={`di-turn-reread-${turn.turnId}`}
                              onClick={() =>
                                setDagDraft({ turnId: turn.turnId, kind: 'reread', value: '' })
                              }
                            >
                              {t('deepInquiryPanorama.readingDag.rereadBtn')}
                            </Button>
                            <Button
                              size="small"
                              appearance="subtle"
                              icon={<FluentIcon name="search" width={12} height={12} />}
                              disabled={diReadingActionBusy}
                              data-testid={`di-turn-presuppose-${turn.turnId}`}
                              onClick={() =>
                                setDagDraft({ turnId: turn.turnId, kind: 'presuppose', value: '' })
                              }
                            >
                              {t('deepInquiryPanorama.readingDag.presupposeBtn')}
                            </Button>
                          </div>
                        </footer>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
