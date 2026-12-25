import { useEffect, useRef, useState } from 'react';
import type { WorkbenchControlReceipt } from '@closure/shared-contracts';
import { Button, Textarea } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { controlWorkbenchTask, readWorkbenchTarget } from '../../shared/api/workbench';
import { useI18n } from '../../shared/i18n/useI18n';
import { useToastStore } from '../../shared/store/toastStore';
import { useWorkbenchMessages, type WorkbenchOutgoingMessage } from './useWorkbenchMessages';
import { WorkbenchMessageReceipts } from './WorkbenchMessageReceipts';
import { useWorkbenchChildRound } from './useWorkbenchChildRound';
import { FieldError, InlineNotice } from '../../shared/components/feedback';

type ComposerIntent = {
  revision: number;
  submitted?: { revision: number; text: string; inputId: string };
  roundSubmitted?: { revision: number; text: string; actionId: string };
  clear?: () => void;
};
const composerIntents = new WeakMap<Map<string, string>, Map<string, ComposerIntent>>();

/** Selected native child only; the host revalidates ancestry and the exact live attempt. */
export function WorkbenchChildControls({
  projectPath,
  parentSessionId,
  sessionId,
  leaderSessionId = parentSessionId,
  onSelectRound,
  locale,
  running,
  boundaryHint,
  buffers,
}: {
  projectPath: string;
  parentSessionId: string;
  sessionId: string;
  locale: string;
  running: boolean;
  leaderSessionId?: string;
  onSelectRound?: (sessionId: string) => void;
  boundaryHint: unknown;
  buffers: Map<string, string>;
}) {
  const { t } = useI18n(locale);
  const showToast = useToastStore((s) => s.showToast);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const key = JSON.stringify([projectPath, parentSessionId, sessionId]);
  let intents = composerIntents.get(buffers);
  if (!intents) {
    intents = new Map();
    composerIntents.set(buffers, intents);
  }
  let intent = intents.get(key);
  if (!intent) {
    intent = { revision: 0 };
    intents.set(key, intent);
  }
  const composer = intent;
  const [text, setText] = useState(buffers.get(key) ?? '');
  const messages = useWorkbenchMessages(
    projectPath,
    sessionId,
    boundaryHint,
    running,
    parentSessionId,
  );
  const round = useWorkbenchChildRound(projectPath, leaderSessionId, sessionId, boundaryHint);
  const [stopping, setStopping] = useState(false);
  const [stopReceipt, setStopReceipt] = useState<WorkbenchControlReceipt>();
  const [stopError, setStopError] = useState(false);
  const stopPending = useRef(false);
  const composing = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // The keyed host remounts this component for another project/child.
  const messageText = useRef(text);
  messageText.current = text;
  useEffect(() => {
    const clear = () => {
      setText('');
    };
    composer.clear = clear;
    return () => {
      if (composer.clear === clear) composer.clear = undefined;
    };
  }, [composer]);

  const clearSubmitted = (submitted: ComposerIntent['submitted']) => {
    if (
      !submitted ||
      composer.submitted !== submitted ||
      composer.revision !== submitted.revision ||
      buffers.get(key) !== submitted.text
    )
      return;
    buffers.set(key, '');
    composer.revision += 1;
    composer.submitted = undefined;
    composer.clear?.();
  };
  // A remounted hook may recover the same intent by native read before its original invoke returns.
  useEffect(() => {
    if (
      messages.items.some(
        (item) =>
          item.input.id === composer.submitted?.inputId &&
          !item.unconfirmed &&
          item.receipt &&
          item.receipt.state !== 'recovery' &&
          item.receipt.parentNotification !== 'recovery',
      )
    )
      clearSubmitted(composer.submitted);
  });

  const send = async () => {
    const sent = text;
    if (!running || messages.busy || !sent.trim()) return;
    const revision = composer.revision;
    let submitted: ComposerIntent['submitted'];
    if (
      await messages.send(sent, (input) => {
        submitted = { revision, text: sent, inputId: input.id };
        composer.submitted = submitted;
      })
    )
      clearSubmitted(submitted);
  };
  const startRound = async () => {
    if (running) return;
    const sent = messageText.current;
    const revision = composer.revision;
    await round.start(sent, (actionId) => {
      composer.roundSubmitted = { revision, text: sent, actionId };
    });
  };
  // An invoke being dispatched is not admission. Clear only the exact confirmed author input.
  useEffect(() => {
    const submitted = composer.roundSubmitted;
    if (
      submitted &&
      round.pending?.actionId === submitted.actionId &&
      round.receipt?.actionId === submitted.actionId &&
      (round.receipt.state === 'recorded' || round.receipt.state === 'completed') &&
      composer.revision === submitted.revision &&
      buffers.get(key) === submitted.text
    ) {
      buffers.set(key, '');
      composer.revision += 1;
      composer.roundSubmitted = undefined;
      composer.clear?.();
    }
  }, [round.pending, round.receipt, composer, buffers, key]);
  const stop = async () => {
    if (stopPending.current || !running) return;
    stopPending.current = true;
    setStopping(true);
    setStopError(false);
    try {
      const target = await readWorkbenchTarget({ projectPath, sessionId });
      if (!alive.current) return;
      if (!target || target.parentSessionId !== parentSessionId)
        throw new Error('workbench child target unavailable');
      const receipt = await controlWorkbenchTask({ target, command: 'stop' });
      if (alive.current) setStopReceipt(receipt);
    } catch {
      if (alive.current) setStopError(true);
    } finally {
      stopPending.current = false;
      if (alive.current) setStopping(false);
    }
  };

  const handleCancelSupplement = async (item: WorkbenchOutgoingMessage) => {
    const outcome = await messages.cancel(item);
    if (!alive.current) return;
    if (outcome.status === 'already-consumed') {
      showToast(t('workbench.messages.withdrawAlreadyConsumed'), 'info');
    } else if (outcome.status === 'failed') {
      showToast(t('workbench.messages.withdrawFailed'), 'warning');
    }
  };

  const handleReeditSupplement = async (item: WorkbenchOutgoingMessage) => {
    const outcome = await messages.cancel(item);
    if (!alive.current) return;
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
      const prev = messageText.current;
      const next = prev.trim().length > 0 ? `${prev}\n\n${restored}` : restored;
      composer.revision += 1;
      buffers.set(key, next);
      setText(next);
    }
    textareaRef.current?.focus();
  };

  return (
    <div className="workbench-child-controls">
      <p className="agent-settings-note">
        {t(running ? 'workbench.messages.childHint' : 'workbench.messages.roundHint')}
      </p>
      <WorkbenchMessageReceipts
        variant="inline"
        locale={locale}
        items={messages.items}
        error={messages.error}
        targetUnavailable={messages.targetUnavailable}
        historyError={messages.historyError}
        historyBusy={messages.historyBusy}
        sendBusy={messages.busy}
        hasMore={messages.hasMore}
        cancellingIds={messages.cancellingIds}
        onRefresh={() => {
          void messages.refresh();
        }}
        onLoadMore={() => {
          void messages.loadMore();
        }}
        onCancel={(item) => {
          void handleCancelSupplement(item);
        }}
        onReedit={(item) => {
          void handleReeditSupplement(item);
        }}
        onDismiss={messages.dismiss}
        onDismissError={messages.clearTransientError}
      />
      <Textarea
        ref={textareaRef}
        aria-label={t('workbench.messages.childInput')}
        value={text}
        resize="vertical"
        disabled={messages.busy || round.busy}
        onChange={(_, data) => {
          composer.revision += 1;
          buffers.set(key, data.value);
          setText(data.value);
        }}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
        }}
        onKeyDown={(event) => {
          if (
            event.key === 'Enter' &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing &&
            !composing.current &&
            event.keyCode !== 229
          ) {
            event.preventDefault();
            if (running) void send();
            else void startRound();
          }
        }}
      />
      <div className="workbench-child-actions">
        <Button
          appearance="subtle"
          disabled={!running || stopping}
          onClick={() => {
            void stop();
          }}
        >
          {t('workbench.messages.stopChild')}
        </Button>
        <Button
          appearance="primary"
          disabled={messages.busy || round.busy || !text.trim() || (!running && round.unresolved)}
          onClick={() => {
            if (running) void send();
            else void startRound();
          }}
        >
          {t(running ? 'workbench.messages.send' : 'workbench.messages.startRound')}
        </Button>
      </div>
      {round.pending && (
        <div className="agent-settings-note" role="status">
          <p>
            {t(
              round.receipt?.state === 'completed' &&
                !round.receipt.children.some((child) => child.state === 'bound')
                ? 'workbench.messages.roundNoChild'
                : `workbench.messages.roundStates.${round.receipt?.state ?? 'unknown'}`,
            )}
          </p>
          <Collapsible
            className="closure-disclosure"
            headerClassName="closure-disclosure__trigger"
            bodyClassName="closure-disclosure__body"
            chevron="start"
            chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
            header={t('workbench.messages.roundInput')}
          >
            <p>{round.pending.text}</p>
          </Collapsible>
          <Button
            appearance="subtle"
            size="small"
            onClick={() => {
              void round.refresh();
            }}
          >
            {t('workbench.messages.refreshReceipt')}
          </Button>
          {round.receipt?.children
            .filter((child) => child.state === 'bound')
            .map((child) => (
              <Button
                key={child.sessionId}
                appearance="subtle"
                size="small"
                disabled={!onSelectRound}
                onClick={() => onSelectRound?.(child.sessionId)}
              >
                {t('workbench.messages.viewRound')}
              </Button>
            ))}
        </div>
      )}
      {round.failed && <FieldError role="alert">{t('workbench.messages.roundFailed')}</FieldError>}
      {stopReceipt && (
        <InlineNotice intent="neutral" compact animated={false} role="status">
          {t(`workbench.messages.stop.${stopReceipt.status}`)}
        </InlineNotice>
      )}
      {stopError && <FieldError role="alert">{t('workbench.messages.stopFailed')}</FieldError>}
    </div>
  );
}
