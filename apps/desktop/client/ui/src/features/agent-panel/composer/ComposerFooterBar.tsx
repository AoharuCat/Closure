import { memo, type ReactNode } from 'react';
import { Button } from '../../../shared/components/fluent';
import { AgentFluentIcon } from '../fluentAgentIcons';

export interface ComposerFooterBarProps {
  attachMenu: ReactNode;
  modelMenu: ReactNode;
  contextRing: ReactNode;
  speedMeter: ReactNode;
  stateControl?: ReactNode;
  tavernExtensionMenu?: ReactNode;
  creationMode: boolean;
  onToggleCreationMode: () => void;
  canDrawVariants: boolean;
  onOpenDrawVariants: () => void;
  streamRevealAvailable: boolean;
  onRequestStreamReveal: () => void;
  isRunning: boolean;
  hasInputText: boolean;
  canSend: boolean;
  onSend: () => void;
  showContinueAction?: boolean;
  canContinue?: boolean;
  onContinue?: () => void;
  onCancel: () => void;
  sendSparkleNode: ReactNode;
  t: (key: string, params?: Record<string, string | number>) => string;
}

export const ComposerFooterBar = memo(function ComposerFooterBar({
  attachMenu,
  modelMenu,
  contextRing,
  speedMeter,
  stateControl,
  tavernExtensionMenu,
  creationMode,
  onToggleCreationMode,
  canDrawVariants,
  onOpenDrawVariants,
  streamRevealAvailable,
  onRequestStreamReveal,
  isRunning,
  hasInputText,
  canSend,
  onSend,
  showContinueAction = false,
  canContinue = false,
  onContinue,
  onCancel,
  sendSparkleNode,
  t,
}: ComposerFooterBarProps) {
  return (
    <div className="agent-input-footer composer-footer-container">
      <div className="agent-input-toolbar">
        <div className="agent-input-toolbar-left">
          {attachMenu}
          {modelMenu}
          {contextRing}
          {speedMeter}
        </div>
      </div>

      <div className="agent-input-actions">
        {stateControl}

        <Button
          type="button"
          appearance="subtle"
          size="small"
          className={`composer-quick-btn composer-council-btn${creationMode ? ' is-active' : ''}`}
          aria-pressed={creationMode}
          disabled={isRunning}
          onClick={onToggleCreationMode}
          title={t(
            creationMode ? 'agent.composerCouncilActiveTitle' : 'agent.composerCouncilIdleTitle',
          )}
          aria-label={t('agent.composerCouncilToggle')}
          icon={<AgentFluentIcon name="groups" />}
        />

        {tavernExtensionMenu}

        <Button
          type="button"
          appearance="subtle"
          size="small"
          className="composer-quick-btn composer-draw-btn"
          disabled={!canDrawVariants}
          onClick={onOpenDrawVariants}
          title={t('agent.composerDrawVariantsTitle')}
          aria-label={t('agent.composerDrawVariants')}
          icon={<AgentFluentIcon name="auto_fix_high" />}
        />

        {streamRevealAvailable && (
          <Button
            type="button"
            appearance="subtle"
            shape="rounded"
            className="agent-input-btn agent-input-btn--reveal closure-agent-send-btn"
            onClick={onRequestStreamReveal}
            title={t('agent.streamReveal')}
            aria-label={t('agent.streamReveal')}
            icon={<AgentFluentIcon name="fast_forward" />}
          />
        )}

        <span className="closure-agent-send-host">
          {isRunning ? (
            <>
              {hasInputText && (
                <Button
                  type="button"
                  appearance="subtle"
                  shape="circular"
                  className="agent-input-btn agent-input-btn--supplement closure-agent-send-btn"
                  onClick={onSend}
                  title={t('workbench.messages.send')}
                  aria-label={t('workbench.messages.send')}
                  disabled={!canSend}
                  icon={<AgentFluentIcon name="send" />}
                />
              )}
              <Button
                type="button"
                appearance="primary"
                shape="circular"
                className="agent-input-btn agent-input-btn--stop composer-primary-circle-btn closure-agent-send-btn"
                onClick={onCancel}
                title={t('agent.stop')}
                aria-label={t('agent.stop')}
                icon={<AgentFluentIcon name="stop" />}
              />
            </>
          ) : showContinueAction ? (
            <Button
              type="button"
              appearance="subtle"
              shape="circular"
              className="agent-input-btn agent-input-btn--continue composer-primary-circle-btn closure-agent-send-btn"
              data-testid="agent-composer-continue-btn"
              onClick={onContinue}
              title={t('agent.turnResume.stoppedHint')}
              aria-label={t('agent.turnResume.continueBtn')}
              disabled={!canContinue}
              icon={<AgentFluentIcon name="play_arrow" />}
            />
          ) : (
            <Button
              type="button"
              appearance="primary"
              shape="circular"
              className="agent-input-btn agent-input-btn--send composer-primary-circle-btn closure-agent-send-btn"
              onClick={onSend}
              title={t('agent.send')}
              aria-label={t('agent.send')}
              disabled={!canSend}
              icon={<AgentFluentIcon name="send" />}
            />
          )}
          {sendSparkleNode}
        </span>
      </div>
    </div>
  );
});
