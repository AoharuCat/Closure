import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  ChatGPTActionResult,
  ChatGPTDesktopApi,
  ChatGPTError,
  ChatGPTSnapshot,
} from '@closure/shared-contracts/contracts/chatgpt';
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  FluentIcon,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Select,
  Spinner,
} from '../../shared/components/fluent';
import { SettingsCard, SettingsGroup } from '../../shared/components/settings/SettingsCard';
import { FadeRise } from '../../shared/components/motion';
import { chatGPTApi } from '../../shared/api/chatgpt';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { OAuthBrowserFallbackCard } from './OAuthBrowserFallbackCard';
import type { KeyDraft } from './utils';

type Props = {
  draft?: KeyDraft;
  onChange?: (values: Partial<KeyDraft>) => void;
  onSyncCatalogModels?: (models: readonly { slug: string; displayName: string }[]) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onOpenAssignments?: () => void;
  onUseModel?: (snapshot: ChatGPTSnapshot, modelId: string) => Promise<boolean>;
  isModelConfigured?: (connectionId: string, modelId: string) => boolean;
  api?: ChatGPTDesktopApi;
};

export function ChatGPTConnectionSection({
  draft,
  onChange,
  onSyncCatalogModels,
  t,
  onOpenAssignments,
  onUseModel,
  isModelConfigured,
  api = chatGPTApi,
}: Props) {
  const [snapshot, setSnapshot] = useState<ChatGPTSnapshot>();
  const [error, setError] = useState<ChatGPTError>();
  const [removedRevocationUnknown, setRemovedRevocationUnknown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusReadFailed, setStatusReadFailed] = useState(false);
  const [inspectedId, setInspectedId] = useState<string>();
  const [disclosed, setDisclosed] = useState(false);
  const mounted = useRef(false);
  const revision = useRef(0);
  const actionPending = useRef(false);
  const ownedAttempt = useRef<string | undefined>(undefined);
  const autoFetchedRef = useRef<string | undefined>(undefined);
  const connections = snapshot?.connections ?? [];
  const active = connections.find(
    (connection) => connection.connectionId === snapshot?.selectedConnectionId,
  );
  const inspected = connections.find((connection) => connection.connectionId === inspectedId);
  const selected = inspected ?? active ?? connections[0];
  const pending = snapshot?.attempt?.status === 'pending';
  const browserFallback = pending ? snapshot?.attempt?.browserFallback : undefined;
  const noticeOpen = snapshot?.planNoticeRequired === true;
  const noticeTitleId = useId();
  const noticeBodyId = useId();
  const noticeMotion = useDialogMotion(noticeOpen);
  useModalStackRegistration('chatgpt-plan-notice-dialog', noticeOpen, 'confirm');

  const accept = useCallback((result: ChatGPTActionResult) => {
    if (result.snapshot) setSnapshot(result.snapshot);
    if (result.ok) setStatusReadFailed(false);
    if (result.ok && result.revocation)
      setRemovedRevocationUnknown(
        result.revocation.status === 'unknown' &&
          !result.snapshot.connections.some(
            (connection) => connection.connectionId === result.revocation!.connectionId,
          ),
      );
    setError(result.ok ? result.snapshot.attempt?.error : result.error);
    if (result.snapshot && result.snapshot.attempt?.status !== 'pending')
      ownedAttempt.current = undefined;
  }, []);

  const run = useCallback(
    async (action: () => Promise<ChatGPTActionResult>, login = false, statusRetry = false) => {
      if (actionPending.current) return;
      actionPending.current = true;
      const current = ++revision.current;
      setBusy(true);
      setError(undefined);
      try {
        const result = await action();
        if (!mounted.current || current !== revision.current) {
          // A start can finish after this view unmounts. Cancel only that attempt.
          if (login && result.snapshot?.attempt?.status === 'pending') {
            await api.cancelChatGPTLogin({ attemptId: result.snapshot.attempt.attemptId });
          }
          return;
        }
        accept(result);
        if ((login || statusRetry) && result.snapshot?.attempt?.status === 'succeeded')
          setInspectedId(undefined);
        if (login && result.ok && result.snapshot.attempt?.status === 'pending') {
          ownedAttempt.current = result.snapshot.attempt.attemptId;
        }
      } catch {
        if (mounted.current && current === revision.current) setError('operation-failed');
      } finally {
        actionPending.current = false;
        if (mounted.current && current === revision.current) setBusy(false);
      }
    },
    [accept, api],
  );

  useEffect(() => {
    mounted.current = true;
    const current = ++revision.current;
    setBusy(true);
    void api
      .getChatGPTSnapshot()
      .then((result) => {
        if (mounted.current && current === revision.current) {
          accept(result);
          setStatusReadFailed(!result.ok);
        }
      })
      .catch(() => {
        if (mounted.current && current === revision.current) {
          setError('operation-failed');
          setStatusReadFailed(true);
        }
      })
      .finally(() => {
        if (mounted.current && current === revision.current) setBusy(false);
      });
    return () => {
      mounted.current = false;
      revision.current += 1;
      const attemptId = ownedAttempt.current;
      ownedAttempt.current = undefined;
      // Main also cancels on owner navigation/destruction; no raw cleanup errors are logged.
      if (attemptId) void api.cancelChatGPTLogin({ attemptId }).catch(() => undefined);
    };
  }, [accept, api]);

  useEffect(() => {
    if (!pending || busy || statusReadFailed) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const current = revision.current;
    const poll = async () => {
      try {
        const result = await api.getChatGPTSnapshot();
        if (stopped || current !== revision.current) return;
        accept(result);
        if (!result.ok) {
          setStatusReadFailed(true);
          return;
        }
        if (result.snapshot?.attempt?.status === 'succeeded') setInspectedId(undefined);
        if (result.snapshot?.attempt?.status === 'pending')
          timer = setTimeout(() => void poll(), 800);
      } catch {
        if (!stopped && current === revision.current) {
          setError('operation-failed');
          setStatusReadFailed(true);
        }
      }
    };
    timer = setTimeout(() => void poll(), 800);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [accept, api, busy, pending, statusReadFailed]);

  const connectionId = selected?.connectionId;
  const catalog = snapshot?.catalog;
  const catalogCurrent = catalog?.connectionId === connectionId;
  const usageLimited =
    error === 'usage-limit' || (catalogCurrent && catalog?.error === 'usage-limit');
  const canUsePlan =
    selected?.connectionId === active?.connectionId &&
    selected?.status === 'connected' &&
    selected.plan === 'authorized';
  const disabled = busy || pending;

  useEffect(() => {
    if (!draft || draft.protocol !== 'openai-chatgpt' || !selected) return;
    const defaultName = `ChatGPT (${selected.email ?? selected.label})`;
    if (draft.id !== selected.connectionId || !draft.name.trim()) {
      onChange?.({
        id: selected.connectionId,
        ...(draft.name.trim() ? {} : { name: defaultName }),
      });
    }
  }, [draft, onChange, selected]);

  useEffect(() => {
    if (!draft || draft.protocol !== 'openai-chatgpt' || !selected || draft.models.length > 0)
      return;
    if (catalogCurrent && catalog?.status === 'ready' && catalog.models.length > 0) {
      onSyncCatalogModels?.(catalog.models);
      return;
    }
    if (
      canUsePlan &&
      (!catalog || catalog.status === 'idle') &&
      !busy &&
      !pending &&
      autoFetchedRef.current !== selected.connectionId
    ) {
      autoFetchedRef.current = selected.connectionId;
      void run(() => api.refreshChatGPTModels());
    }
  }, [
    api,
    busy,
    canUsePlan,
    catalog,
    catalogCurrent,
    draft,
    onSyncCatalogModels,
    pending,
    run,
    selected,
  ]);

  if (draft !== undefined) {
    return (
      <>
        {snapshot?.planNoticeRequired ? (
          <MessageBar layout="multiline" intent="info" className="provider-message">
            <MessageBarBody>{t('settings.chatgpt.planNotice')}</MessageBarBody>
            <MessageBarActions>
              <Button
                type="button"
                appearance="primary"
                size="small"
                disabled={busy}
                onClick={() => void run(() => api.acknowledgeChatGPTPlanNotice())}
              >
                {t('settings.chatgpt.acknowledgeNotice')}
              </Button>
            </MessageBarActions>
          </MessageBar>
        ) : null}

        {error ? (
          <MessageBar layout="multiline" intent="error" role="alert" className="provider-message">
            <MessageBarBody>{t(`settings.chatgpt.errors.${error}`)}</MessageBarBody>
          </MessageBar>
        ) : null}

        {removedRevocationUnknown ? (
          <MessageBar layout="multiline" intent="warning" className="provider-message">
            <MessageBarBody>{t('settings.chatgpt.removedRevocationUnknown')}</MessageBarBody>
          </MessageBar>
        ) : null}

        <SettingsCard
          icon={<FluentIcon name="people" />}
          header={t('settings.chatgpt.accountSelect')}
          labelFor={connections.length > 0 ? 'chatgpt-selected-account' : undefined}
          description={
            selected ? (
              <span className="chatgpt-status-meta" role="status">
                <span className="chatgpt-status-email">{selected.email ?? selected.label}</span>
                <Badge
                  appearance="tint"
                  size="small"
                  color={selected.status === 'connected' ? 'success' : 'warning'}
                >
                  {t(`settings.chatgpt.status.${selected.status}`)}
                </Badge>
                <Badge
                  appearance="tint"
                  size="small"
                  color={selected.plan === 'authorized' ? 'brand' : 'informative'}
                >
                  {t(`settings.chatgpt.plan.${selected.plan}`)}
                </Badge>
                {selected.remoteRevocation === 'unknown' ? (
                  <span>{t('settings.chatgpt.revocationUnknown')}</span>
                ) : null}
              </span>
            ) : (
              t('settings.chatgpt.empty')
            )
          }
          action={
            connections.length > 0 ? (
              <Select
                id="chatgpt-selected-account"
                className="provider-field"
                value={selected?.connectionId ?? ''}
                disabled={disabled}
                onChange={(_, data) => {
                  setInspectedId(data.value);
                  const target = connections.find((c) => c.connectionId === data.value);
                  if (target && onChange) {
                    onChange({
                      id: target.connectionId,
                      name: `ChatGPT (${target.email ?? target.label})`,
                    });
                  }
                  if (target?.status === 'connected') {
                    void run(() => api.selectChatGPTConnection({ connectionId: data.value }));
                  }
                }}
              >
                {connections.map((c) => (
                  <option key={c.connectionId} value={c.connectionId}>
                    {c.email ? `${c.email} (${c.label})` : c.label}
                  </option>
                ))}
              </Select>
            ) : undefined
          }
        />

        <SettingsCard
          icon={<FluentIcon name="key" />}
          header={t('settings.chatgpt.connection')}
          description={pending ? t('settings.chatgpt.pendingHint') : t('settings.chatgpt.subtitle')}
          action={
            <div className="chatgpt-connection__actions">
              <Button
                type="button"
                appearance={usageLimited ? 'secondary' : 'primary'}
                disabled={disabled}
                data-oai-siwc-button="true"
                onClick={() => void run(() => api.startChatGPTLogin({ enablePlan: true }), true)}
              >
                {t(connections.length ? 'settings.chatgpt.addAccount' : 'settings.chatgpt.signIn')}
              </Button>
              {pending &&
              snapshot?.attempt &&
              ownedAttempt.current === snapshot.attempt.attemptId ? (
                <Button
                  type="button"
                  appearance="secondary"
                  disabled={busy}
                  onClick={() =>
                    void run(() =>
                      api.cancelChatGPTLogin({ attemptId: snapshot.attempt!.attemptId }),
                    )
                  }
                >
                  {t('settings.chatgpt.cancel')}
                </Button>
              ) : null}
              {selected && connectionId ? (
                <>
                  <Button
                    type="button"
                    appearance="secondary"
                    disabled={disabled}
                    onClick={() =>
                      void run(
                        () => api.startChatGPTLogin({ connectionId, enablePlan: undefined }),
                        true,
                      )
                    }
                  >
                    {t('settings.chatgpt.reauthenticate')}
                  </Button>
                  <Button
                    type="button"
                    appearance="secondary"
                    disabled={disabled || selected.status === 'disconnected'}
                    onClick={() => {
                      setInspectedId(connectionId);
                      void run(() => api.disconnectChatGPTConnection({ connectionId }));
                    }}
                  >
                    {t('settings.chatgpt.disconnect')}
                  </Button>
                  <Button
                    type="button"
                    appearance="secondary"
                    disabled={disabled}
                    onClick={() => void run(() => api.deleteChatGPTConnection({ connectionId }))}
                  >
                    {t(
                      selected.status === 'disconnected'
                        ? 'settings.chatgpt.delete'
                        : 'settings.chatgpt.disconnectAndDelete',
                    )}
                  </Button>
                  <Button
                    type="button"
                    appearance={usageLimited ? 'primary' : 'secondary'}
                    disabled={busy}
                    onClick={() => void run(() => api.openChatGPTUsage())}
                  >
                    {t('settings.chatgpt.usage')}
                  </Button>
                </>
              ) : null}
              {statusReadFailed ? (
                <Button
                  type="button"
                  appearance="secondary"
                  disabled={busy}
                  onClick={() => void run(() => api.getChatGPTSnapshot(), false, true)}
                >
                  {t('settings.chatgpt.retryStatus')}
                </Button>
              ) : null}
              {pending || busy ? (
                <Spinner
                  size="tiny"
                  label={t(pending ? 'settings.chatgpt.authorizing' : 'settings.chatgpt.loading')}
                />
              ) : null}
            </div>
          }
        >
          {browserFallback ? (
            <OAuthBrowserFallbackCard browserFallback={browserFallback} t={t} />
          ) : null}
        </SettingsCard>
      </>
    );
  }

  return (
    <SettingsGroup
      title={t('settings.chatgpt.title')}
      description={t('settings.chatgpt.description')}
    >
      <SettingsCard header={t('settings.chatgpt.connection')}>
        {snapshot && snapshot.connections.length > 0 ? (
          <Field label={t('settings.chatgpt.account')}>
            <Select
              id="chatgpt-selected-account"
              value={selected?.connectionId ?? ''}
              disabled={disabled}
              onChange={(_, data) => {
                setInspectedId(data.value);
                if (
                  snapshot.connections.find((connection) => connection.connectionId === data.value)
                    ?.status === 'connected'
                ) {
                  void run(() => api.selectChatGPTConnection({ connectionId: data.value }));
                }
              }}
            >
              <option value="" disabled>
                {t('settings.chatgpt.chooseAccount')}
              </option>
              {snapshot.connections.map((connection) => (
                <option key={connection.connectionId} value={connection.connectionId}>
                  {connection.label}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        {snapshot?.connections.length ? (
          <p>
            {t('settings.chatgpt.activeAccount', {
              name: active?.label ?? t('settings.chatgpt.noneActive'),
            })}
          </p>
        ) : null}
        {selected ? (
          <FadeRise
            key={`${selected.connectionId}:${selected.status}:${selected.plan}`}
            distance={2}
          >
            <div>
              <p role="status">
                {t(`settings.chatgpt.status.${selected.status}`)}
                {' · '}
                {t(`settings.chatgpt.plan.${selected.plan}`)}
              </p>
              {selected.remoteRevocation === 'unknown' ? (
                <p>{t('settings.chatgpt.revocationUnknown')}</p>
              ) : null}
            </div>
          </FadeRise>
        ) : null}
        <Checkbox
          checked={disclosed}
          disabled={disabled}
          label={t('settings.chatgpt.disclosure')}
          onChange={(_, data) => setDisclosed(data.checked === true)}
        />
        <div className="chatgpt-connection__actions">
          <Button
            appearance={usageLimited ? 'secondary' : 'primary'}
            disabled={disabled || !disclosed}
            data-oai-siwc-button="true"
            onClick={() => void run(() => api.startChatGPTLogin({ enablePlan: true }), true)}
          >
            {t(
              snapshot?.connections.length
                ? 'settings.chatgpt.addAccount'
                : 'settings.chatgpt.continue',
            )}
          </Button>
          {connectionId ? (
            <>
              <Button
                disabled={disabled}
                onClick={() =>
                  void run(
                    () => api.startChatGPTLogin({ connectionId, enablePlan: undefined }),
                    true,
                  )
                }
              >
                {t('settings.chatgpt.reconnect')}
              </Button>
              <Button
                disabled={disabled || selected?.status === 'disconnected'}
                onClick={() => {
                  setInspectedId(connectionId);
                  void run(() => api.disconnectChatGPTConnection({ connectionId }));
                }}
              >
                {t('settings.chatgpt.disconnect')}
              </Button>
              {selected?.status === 'disconnected' ? (
                <Button
                  disabled={disabled}
                  onClick={() => void run(() => api.deleteChatGPTConnection({ connectionId }))}
                >
                  {t('settings.chatgpt.remove')}
                </Button>
              ) : null}
            </>
          ) : null}
          <Button
            appearance={usageLimited ? 'primary' : 'secondary'}
            disabled={busy}
            onClick={() => void run(() => api.openChatGPTUsage())}
          >
            {t('settings.chatgpt.usage')}
          </Button>
        </div>
        {pending ? (
          <div role="status" className="chatgpt-connection__actions">
            <Spinner size="tiny" label={t('settings.chatgpt.authorizing')} />
            {ownedAttempt.current === snapshot?.attempt?.attemptId ? (
              <Button
                disabled={busy}
                onClick={() =>
                  void run(() =>
                    api.cancelChatGPTLogin({ attemptId: snapshot!.attempt!.attemptId }),
                  )
                }
              >
                {t('settings.chatgpt.cancel')}
              </Button>
            ) : null}
          </div>
        ) : null}
        {browserFallback ? (
          <OAuthBrowserFallbackCard browserFallback={browserFallback} t={t} />
        ) : null}
        {busy && !pending ? <Spinner size="tiny" label={t('settings.chatgpt.loading')} /> : null}
        {error ? (
          <MessageBar intent="error">
            <MessageBarBody>{t(`settings.chatgpt.errors.${error}`)}</MessageBarBody>
          </MessageBar>
        ) : null}
        {statusReadFailed ? (
          <Button
            disabled={busy}
            onClick={() => void run(() => api.getChatGPTSnapshot(), false, true)}
          >
            {t('settings.chatgpt.retryStatus')}
          </Button>
        ) : null}
        {removedRevocationUnknown ? (
          <MessageBar intent="warning">
            <MessageBarBody>{t('settings.chatgpt.removedRevocationUnknown')}</MessageBarBody>
          </MessageBar>
        ) : null}
      </SettingsCard>
      {selected ? (
        <SettingsCard
          header={t('settings.chatgpt.models')}
          description={t('settings.chatgpt.modelsHint')}
          action={
            <Button
              disabled={disabled || !canUsePlan}
              onClick={() => void run(() => api.refreshChatGPTModels())}
            >
              {t('settings.chatgpt.refreshModels')}
            </Button>
          }
        >
          {catalogCurrent && catalog?.status === 'ready' ? (
            catalog.models.length ? (
              <ul>
                {catalog.models.map((model) => (
                  <li key={model.slug}>
                    <span>{model.displayName}</span>
                    {onUseModel ? (
                      <Button
                        size="small"
                        disabled={
                          disabled ||
                          !canUsePlan ||
                          isModelConfigured?.(connectionId!, model.slug) === true
                        }
                        onClick={() =>
                          void run(async () => {
                            const current = await api.getChatGPTSnapshot();
                            if (!current.ok) return current;
                            if (
                              current.snapshot.selectedConnectionId !== connectionId ||
                              current.snapshot.catalog.connectionId !== connectionId
                            ) {
                              return {
                                ok: false,
                                error: 'stale-request',
                                snapshot: current.snapshot,
                              };
                            }
                            const saved = await onUseModel(current.snapshot, model.slug);
                            return saved
                              ? api.getChatGPTSnapshot()
                              : { ok: false, error: 'stale-request', snapshot: current.snapshot };
                          })
                        }
                      >
                        {t(
                          isModelConfigured?.(connectionId!, model.slug)
                            ? 'settings.chatgpt.modelAdded'
                            : 'settings.chatgpt.useModel',
                          { model: model.displayName },
                        )}
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p>{t('settings.chatgpt.noModels')}</p>
            )
          ) : null}
          {catalogCurrent && catalog?.status === 'error' ? (
            <MessageBar intent="warning">
              <MessageBarBody>
                {t(`settings.chatgpt.errors.${catalog.error ?? 'invalid-response'}`)}
              </MessageBarBody>
            </MessageBar>
          ) : null}
          {onUseModel ? <p>{t('settings.chatgpt.modelSelectionHint')}</p> : null}
          {onOpenAssignments ? (
            <Button disabled={!canUsePlan} onClick={onOpenAssignments}>
              {t('settings.chatgpt.assignments')}
            </Button>
          ) : null}
        </SettingsCard>
      ) : null}
      <Dialog open={noticeOpen} modalType="alert" {...noticeMotion.dialog}>
        <DialogSurface
          className="closure-global-dialog closure-global-dialog--sm"
          aria-labelledby={noticeTitleId}
          aria-describedby={noticeBodyId}
          {...noticeMotion.surface}
        >
          <DialogBody>
            <DialogTitle id={noticeTitleId}>{t('settings.chatgpt.welcomeTitle')}</DialogTitle>
            <DialogContent>
              <p id={noticeBodyId} className="closure-dialog-description">
                {t('settings.chatgpt.welcomeBody')}
              </p>
              {error ? (
                <MessageBar intent="error">
                  <MessageBarBody>{t(`settings.chatgpt.errors.${error}`)}</MessageBarBody>
                </MessageBar>
              ) : null}
            </DialogContent>
            <DialogActions>
              <Button
                appearance="primary"
                disabled={busy}
                onClick={() => void run(() => api.acknowledgeChatGPTPlanNotice())}
              >
                {t('settings.chatgpt.gotIt')}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </SettingsGroup>
  );
}
