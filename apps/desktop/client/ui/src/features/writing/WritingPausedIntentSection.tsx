import { Button } from '../../shared/components/fluent';
import { PanelError } from '../../shared/components/panel';
import { RevisionScopeToggle } from './RevisionScopeToggle';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import type { RevisionScopeChoice } from '../../shared/store/chapterReviewTypes';

type CompiledIntentView = {
  change: { summary: string };
  scope?: { anchor?: { quote?: string } };
  lockedItems: readonly { field: string; authority: string }[];
};

export function WritingPausedIntentSection({
  sessionId,
  reviewSelectionText,
  revisionScope,
  setRevisionScope,
  redoInstruction,
  setRedoInstruction,
  intentCompiling,
  intentCompileError,
  compiledIntent,
  resuming,
  onTriggerCompileIntent,
  t,
  tOr,
}: {
  sessionId: string;
  reviewSelectionText: string | undefined;
  revisionScope: RevisionScopeChoice;
  setRevisionScope: (sessionId: string, scope: RevisionScopeChoice) => void;
  redoInstruction: string;
  setRedoInstruction: (value: string) => void;
  intentCompiling: boolean;
  intentCompileError: string | undefined;
  compiledIntent: CompiledIntentView | undefined;
  resuming: boolean;
  onTriggerCompileIntent: () => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
  tOr: (key: string, fallback: string) => string;
}) {
  return (
    <>
      {reviewSelectionText?.trim() && (
        <div className="writing-paused-selection-box" data-testid="writing-paused-selection-box">
          <div className="writing-paused-selection-head">
            <span>{t('agent.selectionHint')}</span>
            <Button
              appearance="subtle"
              size="small"
              disabled={intentCompiling || resuming}
              onClick={() => {
                useChapterReviewStore.getState().setReviewSelection(sessionId, null);
              }}
            >
              {t('agent.clearSelection')}
            </Button>
          </div>
          <RevisionScopeToggle
            value={revisionScope}
            onChange={(next) => setRevisionScope(sessionId, next)}
            disabled={intentCompiling || resuming}
            label={tOr('writing.revisionScope.label', '改稿力度')}
            localLabel={tOr('writing.revisionScope.localPatch', '局部微创')}
            reshapeLabel={tOr('writing.revisionScope.wholeChapterReshape', '整章重塑')}
            testIdPrefix="writing-paused"
          />
          <blockquote className="writing-paused-selection-quote">{reviewSelectionText}</blockquote>
          <div className="writing-paused-intent-input-row">
            <input
              type="text"
              className="writing-paused-intent-input"
              data-testid="writing-paused-intent-input"
              value={redoInstruction}
              placeholder={t('agent.instructionInputPlaceholder')}
              disabled={intentCompiling || resuming}
              onChange={(e) => setRedoInstruction(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  onTriggerCompileIntent();
                }
              }}
            />
            <Button
              appearance="primary"
              size="small"
              data-testid="writing-paused-compile-intent-btn"
              disabled={intentCompiling || resuming || !redoInstruction.trim()}
              onClick={onTriggerCompileIntent}
            >
              {t(intentCompiling ? 'agent.intentCompiling' : 'agent.compileIntent')}
            </Button>
          </div>
          {intentCompileError && <PanelError message={intentCompileError} />}
        </div>
      )}
      {compiledIntent && (
        <div className="writing-paused-intent-card" data-testid="writing-paused-intent-card">
          <p className="writing-paused-intent-title">{t('agent.intentCardTitle')}</p>
          <div className="writing-paused-intent-meta">
            <span>
              {t('agent.intentChangeLabel')}: {compiledIntent.change.summary}
            </span>
            {compiledIntent.scope?.anchor?.quote && (
              <blockquote className="writing-paused-selection-quote">
                {compiledIntent.scope.anchor.quote}
              </blockquote>
            )}
            <span>
              {t('agent.intentLockedLabel')}:{' '}
              {compiledIntent.lockedItems.length > 0
                ? compiledIntent.lockedItems
                    .map(
                      (item) =>
                        `${item.field} (${t(item.authority === 'hard' ? 'agent.intentHardLock' : 'agent.intentSoftLock')})`,
                    )
                    .join(' / ')
                : t('agent.intentNoLocked')}
            </span>
            <span>{t('agent.guardAnchorNote')}</span>
          </div>
          <div className="writing-paused-intent-actions">
            <Button
              appearance="primary"
              size="small"
              data-testid="writing-paused-confirm-redo-btn"
              disabled={resuming}
              onClick={() => {
                void useChapterReviewStore
                  .getState()
                  .confirmRedoWithIntent(sessionId, undefined, revisionScope);
              }}
            >
              {t('agent.intentConfirmRedo')}
            </Button>
            <Button
              appearance="subtle"
              size="small"
              disabled={resuming}
              onClick={() => {
                useChapterReviewStore.getState().clearCompiledIntent(sessionId);
              }}
            >
              {t('agent.cancel')}
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
