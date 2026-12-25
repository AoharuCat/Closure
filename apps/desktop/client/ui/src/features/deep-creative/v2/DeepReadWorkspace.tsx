import { DeepCreativeTrackField, READING_ACTIONS } from './DeepCreativeTrackField';
import { useDeepReadSessionState } from './useDeepReadSessionState';
import {
  Badge,
  Button,
  Field,
  FluentIcon,
  Input,
  Select,
  Textarea,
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
    materials,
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
    customDocInput,
    setCustomDocInput,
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
    compareSelectedTurnIds,
    dagDraft,
    setDagDraft,
    toggleCompareTurn,
    handleRunCompareTurns,
    handleSubmitDagDraft,
    handleFocusTurnCard,
    toggleDoc,
    handleStartSession,
    handleDeleteSession,
    handleJumpPage,
    handleAction,
    handlePromoteTurn,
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
      {!activeSession ? (
        <div className="di-read-home">
          <section className="di-read-start-card">
            <h3 className="di-section-title">
              {t('deepCreative.v2.readWorkspace.newSessionTitle')}
            </h3>
            <div className="di-materials-picker">
              <span className="di-field-label">
                {t('deepCreative.v2.readWorkspace.selectDocsLabel')}
              </span>
              {materials.length > 0 ? (
                <div className="di-pill-row">
                  {materials.map((mat) => {
                    const picked = selectedDocIds.includes(mat.materialId);
                    return (
                      <button
                        key={mat.materialId}
                        type="button"
                        className={`di-pill-btn${picked ? ' is-active' : ''}`}
                        aria-pressed={picked}
                        data-doc-id={mat.materialId}
                        onClick={() => toggleDoc(mat.materialId)}
                      >
                        <FluentIcon name="document" />
                        <span>{mat.name}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <Field label={t('deepCreative.v2.readWorkspace.noMaterialsHint')}>
                  <Input
                    value={customDocInput}
                    onChange={(_, d) => setCustomDocInput(d.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') void handleStartSession();
                    }}
                    placeholder="doc-01"
                    data-testid="di-read-custom-doc-input"
                  />
                </Field>
              )}
            </div>
            <Field label={t('deepCreative.v2.readActions.overview')}>
              <Textarea
                rows={2}
                value={focusPrompt}
                onChange={(_, d) => setFocusPrompt(d.value)}
                placeholder={t('deepCreative.v2.readWorkspace.focusPromptPlaceholder')}
              />
            </Field>
            <DeepCreativeTrackField
              visible={isDualTrack}
              value={requestedTrack}
              onChange={setRequestedTrack}
              testIdPrefix="di-read-track"
              t={t}
            />
            <div className="di-launcher__actions">
              <Button
                appearance="primary"
                icon={<FluentIcon name="book" />}
                disabled={selectedDocIds.length === 0 && !customDocInput.trim()}
                data-testid="di-start-reading-btn"
                onClick={() => void handleStartSession()}
              >
                {t('deepCreative.v2.readWorkspace.startReadingBtn')}
              </Button>
              {diReadingStartingCount > 0 && (
                <span className="di-read-starting-banner" data-testid="di-reading-starting-hint">
                  {`${t('deepCreative.v2.readWorkspace.startingReadingBtn')} (${diReadingStartingCount})`}
                </span>
              )}
            </div>
          </section>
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
                      key={sess.sessionId}
                      type="button"
                      className="di-run-row"
                      data-reading-session-id={sess.sessionId}
                      onClick={() => void diOpenReadingSession(sess.sessionId)}
                    >
                      <FluentIcon name="book" />
                      <span className="di-run-row__title">{sess.title}</span>
                      <Badge appearance="outline" size="small">
                        {sess.turnCount}
                      </Badge>
                    </Button>
                    <Button
                      size="small"
                      appearance="subtle"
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
          <div className="di-read-topbar">
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="back" />}
              onClick={diCloseReadingSession}
            >
              {t('deepCreative.v2.backToLauncher')}
            </Button>
            <strong className="di-read-topbar__title">{activeSession.title}</strong>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="delete" width={13} height={13} />}
              aria-label={t('deepCreative.v2.readWorkspace.deleteSessionAria', {
                title: activeSession.title,
              })}
              title={t('deepCreative.v2.readWorkspace.deleteSessionAria', {
                title: activeSession.title,
              })}
              data-testid="di-delete-active-reading-btn"
              onClick={() => void handleDeleteSession(activeSession.sessionId, activeSession.title)}
            />
            {activeDetail?.outline && activeDetail.outline.length > 0 && (
              <Select
                aria-label={t('deepCreative.v2.readWorkspace.outlinePlaceholder')}
                value={String(activeDetail.currentPhysicalPage ?? '')}
                onChange={(_, d) => handleJumpPage(Number(d.value))}
              >
                {activeDetail.outline.map((entry, idx) => (
                  <option key={`${entry.physicalPage}-${idx}`} value={String(entry.physicalPage)}>
                    {`${entry.title} (P.${entry.physicalPage}${entry.printedPage ? ` / ${entry.printedPage}` : ''})`}
                  </option>
                ))}
              </Select>
            )}
            <div className="di-read-page-jumper">
              {activeDetail?.currentPhysicalPage && (
                <Badge appearance="tint" shape="rounded">
                  {t('deepCreative.v2.readWorkspace.physicalPageLabel', {
                    page: activeDetail.currentPhysicalPage,
                  })}
                </Badge>
              )}
              {activeDetail?.currentPrintedPage && (
                <Badge appearance="outline" shape="rounded">
                  {t('deepCreative.v2.readWorkspace.printedPageLabel', {
                    page: activeDetail.currentPrintedPage,
                  })}
                </Badge>
              )}
              <Input
                size="small"
                value={pageJumpInput}
                onChange={(_, d) => setPageJumpInput(d.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') handleJumpPage(Number(pageJumpInput));
                }}
                placeholder={
                  activeDetail?.currentPhysicalPage ? String(activeDetail.currentPhysicalPage) : '1'
                }
                data-testid="di-read-page-input"
              />
              <Button
                size="small"
                appearance="secondary"
                data-testid="di-read-jump-btn"
                onClick={() => handleJumpPage(Number(pageJumpInput))}
              >
                {t('deepCreative.v2.readWorkspace.jumpBtn')}
              </Button>
            </div>
          </div>
          <div className="di-read-mobile-tabs">
            <Button
              appearance="transparent"
              size="small"
              type="button"
              className={`di-pill-btn${mobilePane === 'source' ? ' is-active' : ''}`}
              onClick={() => setMobilePane('source')}
            >
              {t('deepCreative.v2.readWorkspace.tabSource')}
            </Button>
            <Button
              appearance="transparent"
              size="small"
              type="button"
              className={`di-pill-btn${mobilePane === 'notes' ? ' is-active' : ''}`}
              onClick={() => setMobilePane('notes')}
            >
              {t('deepCreative.v2.readWorkspace.tabNotes')}
            </Button>
          </div>
          <div
            className="di-read-action-bar"
            role="toolbar"
            aria-label={t('deepCreative.v2.modeRead')}
          >
            {READING_ACTIONS.map((act) => (
              <Button
                key={act.kind}
                size="small"
                appearance="secondary"
                disabled={diReadingActionBusy}
                data-read-action={act.kind}
                onClick={() => void handleAction(act.kind)}
              >
                {t(act.labelKey)}
              </Button>
            ))}
            {materials.length > 1 && (
              <Select
                aria-label={t('deepCreative.v2.readWorkspace.compareDocPlaceholder')}
                value={compareDocId}
                onChange={(_, d) => setCompareDocId(d.value)}
              >
                <option value="">{t('deepCreative.v2.readWorkspace.compareDocPlaceholder')}</option>
                {materials.map((m) => (
                  <option key={m.materialId} value={m.materialId}>
                    {m.name}
                  </option>
                ))}
              </Select>
            )}
          </div>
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
                          <Badge appearance="tint" shape="rounded">
                            {actionLabel ? t(actionLabel) : turn.actionKind}
                          </Badge>
                          {dagTurn && dagTurn.derivesKind !== 'linear' && (
                            <Badge
                              appearance="outline"
                              color="informative"
                              size="small"
                              shape="rounded"
                            >
                              {t(`deepInquiryPanorama.readingDag.derives_${dagTurn.derivesKind}`)}
                            </Badge>
                          )}
                          {dagTurn?.lens && (
                            <Badge appearance="outline" size="small" shape="rounded">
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
                          {turn.pageRangeLabel && (
                            <span className="di-muted-hint">{turn.pageRangeLabel}</span>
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
                          <div className="di-read-turn-card__dag-actions">
                            <Button
                              size="small"
                              appearance="subtle"
                              icon={<FluentIcon name="branch" />}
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
                              icon={<FluentIcon name="splitHorizontal" />}
                              disabled={diReadingActionBusy}
                              data-testid={`di-turn-compare-${turn.turnId}`}
                              onClick={() => toggleCompareTurn(turn.turnId)}
                            >
                              {t('deepInquiryPanorama.readingDag.compareBtn')}
                            </ToggleButton>
                            <Button
                              size="small"
                              appearance="subtle"
                              icon={<FluentIcon name="eye" />}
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
                              icon={<FluentIcon name="search" />}
                              disabled={diReadingActionBusy}
                              data-testid={`di-turn-presuppose-${turn.turnId}`}
                              onClick={() =>
                                setDagDraft({ turnId: turn.turnId, kind: 'presuppose', value: '' })
                              }
                            >
                              {t('deepInquiryPanorama.readingDag.presupposeBtn')}
                            </Button>
                          </div>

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
                              disabled={promotingTurnId === turn.turnId}
                              data-testid={`di-promote-note-${turn.turnId}`}
                              onClick={() => void handlePromoteTurn(turn.turnId)}
                            >
                              {t('deepCreative.v2.readActions.promoteToInquiry')}
                            </Button>
                          )}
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
