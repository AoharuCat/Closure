import { useState, useCallback, useMemo, useRef, useEffect } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { WORKBENCH_EXECUTION_QUESTION_PREFIX } from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { useToastStore } from '../../shared/store/toastStore';
import { GlidingTextareaOverlay, useSparkleBurst } from '../../shared/components/motion';
import {
  AgentInputCocreationSlot,
  openAgentCocreationModal,
} from '../cocreation/AgentCocreationSlot';
import { AgentPassageResolveCard } from './AgentPassageResolveCard';
import { CandidateQuestionCard } from './CandidateQuestionCard';
import { AgentFluentIcon } from './fluentAgentIcons';
import { useWorkbenchMessages, type WorkbenchOutgoingMessage } from './useWorkbenchMessages';
import { WorkbenchMessageReceipts } from './WorkbenchMessageReceipts';
import { useComposerBeamStyle } from './composer/composerBeamPalettes';
import { BorderBeamOverlay } from './composer/BorderBeamOverlay';
import { ComposerAttachmentChips } from './composer/ComposerAttachmentChips';
import { ComposerAttachMenu } from './composer/ComposerAttachMenu';
import { ComposerModelMenu } from './composer/ComposerModelMenu';
import { guardLocalOnlySend, useProjectLocalOnly } from './composer/localOnly';
import { ComposerContextRing } from './composer/ComposerContextRing';
import { ComposerSpeedMeter } from './composer/ComposerSpeedMeter';
import { ComposerFooterBar } from './composer/ComposerFooterBar';
import { TavernScriptButtonsMenu } from '../tavern-compat/TavernScriptButtonsMenu';
import { ComposerSkillAutocomplete } from './composer/ComposerSkillAutocomplete';
import {
  extractPastedChatImages,
  useComposerDraftSync,
  useComposerSkillAutocomplete,
  useComposerTextareaResize,
  useLeaderChatHandoff,
} from './composer/useAgentInputHooks';
import { canContinueAbortedTurn, resolveContinueTargetUserMessageId } from './turnResumeState';
import { Button } from '../../shared/components/fluent';
let boundaryHintShownInWindow = false;

export function resetBoundaryHintShownForTest(): void {
  boundaryHintShownInWindow = false;
}

export interface AgentInputProps {
  stateControl?: React.ReactNode;
  tavernExtensionMenu?: React.ReactNode;
}

export function AgentInput({ stateControl, tavernExtensionMenu }: AgentInputProps = {}) {
  const s = useAppStore(
    useShallow((state) => ({
      sendAgentMessage: state.sendAgentMessage,
      resumeAgentTurn: state.resumeAgentTurn,
      cancelAgent: state.cancelAgent,
      activeSessionRunning: state.activeSessionRunning,
      sessionSwitching: state.sessionSwitching,
      sessionPhaseRunning: state.agentSessionId
        ? state.agentRunStates[state.agentSessionId]?.phase === 'running'
        : false,
      hasPassageResolve: state.agentSessionId
        ? state.pendingPassageResolveBySession[state.agentSessionId] !== undefined
        : false,
      hasPendingQuestion: state.agentSessionId
        ? (state.pendingQuestionsBySession[state.agentSessionId]?.some(
            (question) => !question.questionId.startsWith(WORKBENCH_EXECUTION_QUESTION_PREFIX),
          ) ?? false)
        : false,
      resolvedLocale: state.resolvedLocale,
      chapters: state.novelChapters,
      openFiles: state.openFiles,
      pendingAttachments: state.pendingAttachments,
      addAttachment: state.addAttachment,
      removeAttachment: state.removeAttachment,
      attachmentUploadStates: state.attachmentUploadStates,
      uploadInboxFiles: state.uploadInboxFiles,
      uploadInboxGrantedFiles: state.uploadInboxGrantedFiles,
      uploadChatImages: state.uploadChatImages,
      attachInboxMaterial: state.attachInboxMaterial,
      removeAttachmentUpload: state.removeAttachmentUpload,
      projectPath: state.currentProject?.path,
      projectId: state.currentProject?.projectId,
      currentProject: state.currentProject,
      sessionId: state.agentSessionId,
      agentMessages: state.agentMessages,
      agentError: state.agentError,
      agentSessionStatus: state.agentSessionStatus,
      runOutcome: state.agentSessionId
        ? state.runOutcomeBySession?.[state.agentSessionId]
        : undefined,
      creativeBrief: state.creativeFields.creative_brief as
        | { genre_tags?: unknown; genre?: unknown }
        | undefined,
      projectWritingRulesByPath: state.projectWritingRulesByPath,
      draftPreset: state.draftPreset,
      consumeDraft: state.consumeDraft,
      agentViewReadonly: state.agentViewReadonly,
      returnToParentSession: state.returnToParentSession,
      requestStreamReveal: state.requestStreamReveal,
      modelConfig: state.modelConfig,
      setModelConfig: state.setModelConfig,
      loadModelConfig: state.loadModelConfig,
      openSettingsSection: state.openSettingsSection,
      newAgentSession: state.newAgentSession,
      compactAgentContext: state.compactAgentContext,
      isCompacting: Boolean(
        state.agentSessionId && state.compactingSessionIds?.[state.agentSessionId],
      ),
      contextUsage: state.agentSessionId
        ? state.contextUsageBySession[state.agentSessionId]
        : undefined,
      agentCreationMode: state.agentCreationMode,
      setAgentCreationMode: state.setAgentCreationMode,
      agentSkills: state.agentSkills,
    })),
  );
  const {
    sendAgentMessage,
    cancelAgent,
    activeSessionRunning,
    sessionSwitching,
    resolvedLocale,
    hasPendingQuestion,
    pendingAttachments,
    attachmentUploadStates,
    projectPath,
    sessionId,
    agentMessages,
    agentViewReadonly,
    returnToParentSession,
  } = s;

  const [beamStyle] = useComposerBeamStyle();
  const showToast = useToastStore((s) => s.showToast);
  const { workbenchBoundaryHint, hasStreamingMessage, streamRevealAvailable } = useMemo(() => {
    let boundary = 0;
    let streaming = false;
    let revealable = false;
    for (const m of agentMessages) {
      boundary += (m.toolResults?.length ?? 0) + (m.streaming ? 0 : 1);
      if (m.streaming === true) {
        streaming = true;
        if ((m.content ?? '').length > 0 || (m.reasoning ?? '').length > 0) revealable = true;
      }
    }
    return {
      workbenchBoundaryHint: boundary,
      hasStreamingMessage: streaming,
      streamRevealAvailable: revealable,
    };
  }, [agentMessages]);
  const supplements = useWorkbenchMessages(
    projectPath,
    sessionId,
    workbenchBoundaryHint,
    activeSessionRunning,
  );
  const inputBusy = sessionSwitching;
  const isRunning = activeSessionRunning || s.sessionPhaseRunning;
  // Strict anti-false-glow truth value: turns on in lockstep with live running state and turns off immediately
  // while awaiting a human question card, viewing readonly child sessions, or switching sessions.
  const isWorkingGlow = isRunning && !agentViewReadonly && !hasPendingQuestion && !sessionSwitching;
  const { burst: burstSendSparkle, node: sendSparkleNode } = useSparkleBurst();
  const { t } = useI18n(resolvedLocale);
  const { projectLocalOnly, setProjectLocalOnly } = useProjectLocalOnly();
  const tRef = useRef(t);
  tRef.current = t;
  const { composerKey, composerKeyRef, text, updateText } = useComposerDraftSync(
    projectPath,
    sessionId,
  );
  const [showBoundaryHint, setShowBoundaryHint] = useState(false);
  const hasInputText = text.trim().length > 0;

  useEffect(() => {
    if (!activeSessionRunning || !hasInputText) {
      setShowBoundaryHint(false);
      return;
    }
    if (boundaryHintShownInWindow) return;
    boundaryHintShownInWindow = true;
    setShowBoundaryHint(true);
    const timer = window.setTimeout(() => setShowBoundaryHint(false), 3000);
    return () => window.clearTimeout(timer);
  }, [activeSessionRunning, hasInputText]);
  const sendPendingRef = useRef(false);
  const [sendPending, setSendPending] = useState(false);
  const unresolvedSameMessage = supplements.items.some(
    (item) =>
      item.input.text === text.trim() &&
      (item.unconfirmed ||
        item.recoveryReason ||
        item.receipt?.state === 'recovery' ||
        item.receipt?.parentNotification === 'recovery'),
  );

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const uploadChips = Object.entries(attachmentUploadStates).filter(
    ([, entry]) => entry.state !== 'ready',
  );
  const uploadsInFlight = uploadChips.some(
    ([, entry]) => entry.state === 'uploading' || entry.state === 'parsing',
  );

  const { onResizeHandlePointerDown, onResizeHandlePointerMove, onResizeHandlePointerUp } =
    useComposerTextareaResize(textareaRef, text, inputBusy);

  useEffect(() => {
    const preset = s.draftPreset;
    if (preset === null) return;
    updateText((prev) => (prev.trim().length > 0 ? `${prev}\n${preset}` : preset));
    s.consumeDraft();
    textareaRef.current?.focus();
  }, [s.draftPreset, s.consumeDraft, updateText]);

  const {
    blockedAdultHandoff,
    setBlockedAdultHandoff,
    canOfferAdultHandoffSwitch,
    reconcileStaleRunningState,
    handleOpenAdultSessionForHandoff,
  } = useLeaderChatHandoff({
    sessionId,
    projectPath,
    currentProject: s.currentProject,
    projectWritingRulesByPath: s.projectWritingRulesByPath,
    activeSessionRunning,
    targetUnavailable: supplements.targetUnavailable,
    dismissTargetUnavailable: supplements.dismissTargetUnavailable,
    newAgentSession: s.newAgentSession,
    showToast,
    tRef,
    updateText,
    textareaRef,
  });
  const handleCancelSupplement = useCallback(
    async (item: WorkbenchOutgoingMessage) => {
      const outcome = await supplements.cancel(item);
      if (outcome.status === 'already-consumed') {
        showToast(t('workbench.messages.withdrawAlreadyConsumed'), 'info');
      } else if (outcome.status === 'failed') {
        showToast(t('workbench.messages.withdrawFailed'), 'warning');
      }
    },
    [supplements.cancel, showToast, t],
  );
  const handleReeditSupplement = useCallback(
    async (item: WorkbenchOutgoingMessage) => {
      const capturedKey = composerKey;
      const outcome = await supplements.cancel(item);
      if (composerKeyRef.current !== capturedKey) return;
      if (outcome.status === 'already-consumed') {
        showToast(t('workbench.messages.reeditAlreadyConsumed'), 'info');
        return;
      }
      if (outcome.status === 'failed') {
        showToast(t('workbench.messages.withdrawFailed'), 'warning');
        return;
      }
      const restored = item.input.text.trim();
      if (restored) {
        updateText((prev) => (prev.trim().length > 0 ? `${prev}\n\n${restored}` : restored));
      }
      textareaRef.current?.focus();
    },
    [composerKey, supplements.cancel, showToast, t, updateText],
  );

  const handleSend = useCallback(async () => {
    const trimmed = text.trim();
    if (!trimmed || inputBusy || uploadsInFlight || sendPendingRef.current || unresolvedSameMessage)
      return;
    if (activeSessionRunning && pendingAttachments.length > 0) return;
    const capturedKey = composerKey;
    if (!(await guardLocalOnlySend(sendPendingRef, setSendPending, t, capturedKey, composerKeyRef)))
      return;
    if (!activeSessionRunning) {
      supplements.clearTransientError();
      updateText('');
    }
    try {
      const accepted = activeSessionRunning
        ? await supplements.send(trimmed)
        : await sendAgentMessage(trimmed);
      if (!accepted) {
        if (!activeSessionRunning && composerKeyRef.current === capturedKey)
          updateText((previous) => previous || trimmed);
        return;
      }
      if (composerKeyRef.current !== capturedKey) {
        if (activeSessionRunning) {
          const st = useAppStore.getState();
          if (st.inputDraftsBySessionKey?.[capturedKey]?.text.trim() === trimmed)
            st.setSessionInputDraft?.(capturedKey, { text: '' });
        }
        return;
      }
      if (activeSessionRunning)
        updateText((previous) => (previous.trim() === trimmed ? '' : previous));
      burstSendSparkle();
    } catch {
      if (!activeSessionRunning && composerKeyRef.current === capturedKey)
        updateText((previous) => previous || trimmed);
    } finally {
      sendPendingRef.current = false;
      setSendPending(false);
    }
  }, [
    text,
    inputBusy,
    uploadsInFlight,
    unresolvedSameMessage,
    activeSessionRunning,
    pendingAttachments.length,
    composerKey,
    supplements.send,
    supplements.clearTransientError,
    sendAgentMessage,
    burstSendSparkle,
    t,
    updateText,
  ]);

  const composingRef = useRef(false);
  const {
    skillListboxId,
    skillOptionIdPrefix,
    skillAutocompleteItems,
    skillAutocompleteOpen,
    safeActiveSkillIndex,
    activeSkillOptionId,
    setActiveSkillIndex,
    setDismissedSkillText,
    handleSelectAutocompleteSkill,
    handleSkillKeyDown,
  } = useComposerSkillAutocomplete({
    inputBusy,
    text,
    agentSkills: s.agentSkills,
    t,
    textareaRef,
    updateText,
  });

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const isImeComposing =
      composingRef.current ||
      e.nativeEvent.isComposing ||
      e.keyCode === 229 ||
      e.nativeEvent.keyCode === 229;
    if (isImeComposing) return;
    if (handleSkillKeyDown(e)) return;
    if (e.key !== 'Enter') return;
    if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
    e.preventDefault();
    void handleSend();
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const imageFiles = extractPastedChatImages(e);
    if (imageFiles.length === 0) return;
    void s.uploadChatImages(imageFiles);
  };

  const handleCompactContext = useCallback(async () => {
    if (!sessionId || s.isCompacting) return;
    await s.compactAgentContext(sessionId);
  }, [sessionId, s.isCompacting, s.compactAgentContext]);

  const handleOpenSettingsPresets = useCallback(
    () => s.openSettingsSection('agent'),
    [s.openSettingsSection],
  );
  const handleOpenInspector = useCallback(() => openAgentCocreationModal('inspector'), []);
  const handleOpenDrawVariants = useCallback(() => openAgentCocreationModal('draw'), []);
  const handleToggleCreationMode = useCallback(
    () => void s.setAgentCreationMode(!s.agentCreationMode),
    [s.agentCreationMode, s.setAgentCreationMode],
  );

  const hasComposerDraft = hasInputText || pendingAttachments.length > 0 || uploadChips.length > 0;
  const canContinueStoppedTurn = canContinueAbortedTurn({
    isRunning,
    hasStreamingMessage,
    error: s.agentError,
    agentSessionStatus: s.agentSessionStatus,
    runOutcome: s.runOutcome,
    messages: agentMessages,
    disabled: inputBusy || agentViewReadonly,
  });
  const showContinueAction = canContinueStoppedTurn && !hasComposerDraft;
  const canContinue = showContinueAction && !uploadsInFlight && !sendPending && !supplements.busy;

  const handleContinue = useCallback(async () => {
    if (!canContinue || sendPendingRef.current) return;
    const capturedKey = composerKey;
    if (!(await guardLocalOnlySend(sendPendingRef, setSendPending, t, capturedKey, composerKeyRef)))
      return;
    try {
      const targetUserMessageId = resolveContinueTargetUserMessageId(agentMessages);
      const accepted = await s.resumeAgentTurn({
        mode: 'continue',
        ...(targetUserMessageId ? { targetUserMessageId } : {}),
      });
      if (accepted && composerKeyRef.current === capturedKey) burstSendSparkle();
    } catch {
      /* Store surfaces failure state; release pending lock in finally. */
    } finally {
      sendPendingRef.current = false;
      setSendPending(false);
    }
  }, [canContinue, composerKey, agentMessages, s.resumeAgentTurn, burstSendSparkle, t]);

  const canSend =
    hasInputText &&
    !uploadsInFlight &&
    !inputBusy &&
    !sendPending &&
    !supplements.busy &&
    !unresolvedSameMessage &&
    !(activeSessionRunning && pendingAttachments.length > 0);

  if (agentViewReadonly) {
    return (
      <div className="agent-input-area agent-input-area--readonly closure-glass closure-composer-capsule">
        {s.hasPassageResolve && <AgentPassageResolveCard />}
        {hasPendingQuestion && <CandidateQuestionCard />}
        <div className="agent-input-readonly-banner" role="status">
          <AgentFluentIcon name="visibility" />
          <span className="agent-input-readonly-text">{t('agent.childViewReadonlyBanner')}</span>
          <Button
            appearance="transparent"
            size="small"
            type="button"
            className="agent-input-readonly-back"
            onClick={returnToParentSession}
            title={t('agent.childViewBack')}
          >
            <AgentFluentIcon name="undo" />
            {t('agent.childViewBack')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <>
      {blockedAdultHandoff && (
        <AlertBanner
          intent="warning"
          compact
          animated={false}
          locale={resolvedLocale}
          data-testid="agent-adult-handoff-guard-banner"
          action={
            canOfferAdultHandoffSwitch
              ? {
                  label: t('agent.handoffOpenAdultSessionAction'),
                  appearance: 'primary',
                  'data-testid': 'agent-adult-handoff-open-adult-btn',
                  onClick: () => void handleOpenAdultSessionForHandoff(),
                }
              : undefined
          }
          onDismiss={() => setBlockedAdultHandoff(null)}
          dismissLabel={t('workbench.messages.dismissNotice')}
        >
          {t('agent.handoffBlockedAdultToPublic')}
        </AlertBanner>
      )}
      {!hasPendingQuestion && (
        <WorkbenchMessageReceipts
          variant="drawer"
          locale={resolvedLocale}
          items={supplements.items}
          error={supplements.error}
          targetUnavailable={supplements.targetUnavailable}
          historyError={supplements.historyError}
          historyBusy={supplements.historyBusy}
          sendBusy={supplements.busy || sendPending}
          hasMore={supplements.hasMore}
          cancellingIds={supplements.cancellingIds}
          onRefresh={() => void supplements.refresh()}
          onSyncStaleSession={() => void reconcileStaleRunningState()}
          onLoadMore={() => void supplements.loadMore()}
          onCancel={(item) => void handleCancelSupplement(item)}
          onReedit={(item) => void handleReeditSupplement(item)}
          onDismiss={supplements.dismiss}
          onDismissError={supplements.clearTransientError}
        />
      )}
      <div
        className={`agent-input-area closure-glass closure-composer-capsule${isWorkingGlow ? ' is-working-glow' : ''}`}
        data-working-glow={isWorkingGlow ? 'true' : 'false'}
      >
        <BorderBeamOverlay active={isWorkingGlow} style={beamStyle} />
        {s.hasPassageResolve && <AgentPassageResolveCard />}
        {hasPendingQuestion && <CandidateQuestionCard />}
        {hasPendingQuestion ? (
          <div className="agent-input-question-banner" role="status">
            <AgentFluentIcon name="pending_actions" />
            <span className="agent-input-question-text">{t('agent.questionAwaitingBanner')}</span>
            <Button
              appearance="transparent"
              size="small"
              type="button"
              className="agent-input-readonly-back"
              onClick={cancelAgent}
              title={t('agent.stop')}
            >
              <AgentFluentIcon name="stop" />
              {t('agent.stop')}
            </Button>
          </div>
        ) : (
          <>
            {skillAutocompleteOpen && (
              <ComposerSkillAutocomplete
                listboxId={skillListboxId}
                optionIdPrefix={skillOptionIdPrefix}
                items={skillAutocompleteItems}
                activeIndex={safeActiveSkillIndex}
                onActiveIndexChange={setActiveSkillIndex}
                onSelect={handleSelectAutocompleteSkill}
                t={t}
              />
            )}
            <div className="closure-composer-inner">
              {showBoundaryHint && activeSessionRunning && (
                <InlineNotice
                  intent="neutral"
                  compact
                  animated={false}
                  className="workbench-input-hint closure-workbench-input-hint"
                  role="status"
                >
                  {t(
                    pendingAttachments.length > 0
                      ? 'workbench.messages.attachmentsWaiting'
                      : 'workbench.messages.boundaryHint',
                  )}
                </InlineNotice>
              )}
              <div
                className="agent-input-resize"
                onPointerDown={onResizeHandlePointerDown}
                onPointerMove={onResizeHandlePointerMove}
                onPointerUp={onResizeHandlePointerUp}
                role="separator"
                aria-orientation="horizontal"
                aria-label={t('agent.inputResize')}
              />
              <ComposerAttachmentChips
                pendingAttachments={pendingAttachments}
                attachmentUploadStates={attachmentUploadStates}
                onRemoveAttachment={s.removeAttachment}
                onRemoveUpload={s.removeAttachmentUpload}
                t={t}
              />
              <AgentInputCocreationSlot
                projectPath={projectPath}
                sessionId={sessionId}
                running={isRunning}
                readOnly={agentViewReadonly}
              />
              <div className="agent-input-row">
                <textarea
                  ref={textareaRef}
                  className="agent-input-textarea"
                  placeholder={
                    activeSessionRunning
                      ? t('workbench.messages.placeholder')
                      : t('agent.placeholder')
                  }
                  value={text}
                  onChange={(e) => {
                    setDismissedSkillText(null);
                    updateText(e.target.value);
                  }}
                  onKeyDown={handleKeyDown}
                  onPaste={handlePaste}
                  onCompositionStart={() => (composingRef.current = true)}
                  onCompositionEnd={() => (composingRef.current = false)}
                  onBlur={(e) => {
                    // Tabster shifts focus onto a hidden <i data-tabster-dummy> sentinel during
                    // capture-phase Tab handling before React's bubble onKeyDown fires; ignore
                    // that transient sentinel blur so IME state & autocomplete are not disrupted.
                    const nextTarget = e.relatedTarget as HTMLElement | null;
                    if (nextTarget?.hasAttribute('data-tabster-dummy')) return;
                    composingRef.current = false;
                    if (skillAutocompleteOpen) setDismissedSkillText(text);
                  }}
                  aria-autocomplete="list"
                  aria-controls={skillAutocompleteOpen ? skillListboxId : undefined}
                  aria-activedescendant={activeSkillOptionId}
                  rows={1}
                  disabled={inputBusy}
                />
                <GlidingTextareaOverlay
                  textareaRef={textareaRef}
                  value={text}
                  disabled={inputBusy}
                />
              </div>
              <ComposerFooterBar
                attachMenu={
                  <ComposerAttachMenu
                    projectPath={projectPath}
                    projectId={s.projectId}
                    currentProject={s.currentProject}
                    resolvedLocale={resolvedLocale}
                    chapters={s.chapters}
                    openFiles={s.openFiles}
                    creativeBrief={s.creativeBrief}
                    projectWritingRulesByPath={s.projectWritingRulesByPath}
                    onAddAttachment={s.addAttachment}
                    onUploadInboxFiles={s.uploadInboxFiles}
                    onUploadInboxGrantedFiles={s.uploadInboxGrantedFiles}
                    onUploadChatImages={s.uploadChatImages}
                    onAttachInboxMaterial={s.attachInboxMaterial}
                    t={t}
                  />
                }
                modelMenu={
                  <ComposerModelMenu
                    modelConfig={s.modelConfig}
                    agentMessages={agentMessages}
                    disabled={isRunning || inputBusy}
                    onSetModelConfig={s.setModelConfig}
                    onLoadModelConfig={s.loadModelConfig}
                    onOpenSettingsPresets={handleOpenSettingsPresets}
                    onNewConversation={s.newAgentSession}
                    projectLocalOnly={projectLocalOnly}
                    onSetProjectLocalOnly={setProjectLocalOnly}
                    t={t}
                  />
                }
                contextRing={
                  <ComposerContextRing
                    usage={s.contextUsage}
                    projectPath={projectPath}
                    sessionId={sessionId}
                    running={isRunning || s.isCompacting}
                    readonly={agentViewReadonly}
                    onOpenInspector={handleOpenInspector}
                    onCompact={handleCompactContext}
                    t={t}
                  />
                }
                speedMeter={
                  <ComposerSpeedMeter sessionId={sessionId} agentMessages={agentMessages} t={t} />
                }
                stateControl={stateControl}
                tavernExtensionMenu={
                  tavernExtensionMenu !== undefined ? (
                    tavernExtensionMenu
                  ) : (
                    <TavernScriptButtonsMenu
                      projectPath={projectPath ?? null}
                      scene="leader_chat"
                      sessionId={sessionId}
                      positioning="above-end"
                      variant="icon"
                    />
                  )
                }
                creationMode={s.agentCreationMode}
                onToggleCreationMode={handleToggleCreationMode}
                canDrawVariants={Boolean(projectPath && !agentViewReadonly)}
                onOpenDrawVariants={handleOpenDrawVariants}
                streamRevealAvailable={streamRevealAvailable}
                onRequestStreamReveal={s.requestStreamReveal}
                isRunning={isRunning}
                hasInputText={hasInputText}
                canSend={canSend}
                onSend={() => void handleSend()}
                showContinueAction={showContinueAction}
                canContinue={canContinue}
                onContinue={() => void handleContinue()}
                onCancel={cancelAgent}
                sendSparkleNode={sendSparkleNode}
                t={t}
              />
            </div>
          </>
        )}
      </div>
    </>
  );
}
