import './agent-narrative-incidents.css';
import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  RuntimeIncidentActionKind as ActionKind,
  RuntimeIncidentCardPayload as CardPayload,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Spinner,
  type FluentIconName,
} from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { useAppStore } from '../../shared/store/appStore';
import { useDeepInquiryStore } from '../../shared/store/deepInquiryStore';
import { useToastStore } from '../../shared/store/toastStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { useI18n } from '../../shared/i18n/useI18n';
import { renderAgentErrorMessage } from '../../shared/utils/agentErrorDisplay';
import { deepInquiryApi } from '../../shared/api/deepInquiryApi';
import { resumeChapterChain } from '../../shared/api/agent';
import { startDecon } from '../../shared/api/decon';

export interface RuntimeIncidentCardProps {
  onRetryManual?: (card: CardPayload) => void;
  onResumeChapterChain?: (card: CardPayload) => void;
  maxVisible?: number;
  excludeIncidentIds?: ReadonlySet<string>;
  retryDisabled?: boolean;
}
type AsyncAction =
  'resume_deep_inquiry' | 'resume_chapter_chain' | 'resume_decon' | 'resume_bg_task';
type CardActionKey = ActionKind | 'resume_bg_task';
type CardUi = { busy?: CardActionKey; error?: string };

const EMPTY_CARDS: CardPayload[] = [];
const ACTION_SPEC: Record<CardActionKey, readonly [string, FluentIconName]> = {
  open_model_settings: ['agent.runtimeIncident.actions.openModelSettings', 'settings'],
  open_network_settings: ['agent.runtimeIncident.actions.openNetworkSettings', 'globe'],
  resume_deep_inquiry: ['agent.runtimeIncident.actions.resumeDeepInquiry', 'play'],
  resume_chapter_chain: ['agent.runtimeIncident.actions.resumeChapterChain', 'play'],
  resume_decon: ['agent.runtimeIncident.actions.resumeDecon', 'play'],
  resume_bg_task: ['agent.runtimeIncident.actions.resumeBgTask', 'play'],
  retry_manual: ['agent.runtimeIncident.actions.retryManual', 'refresh'],
  dismiss: ['agent.runtimeIncident.actions.dismiss', 'close'],
};
const BADGE_COLOR = {
  retrying: 'informative',
  succeeded: 'success',
  exhausted: 'warning',
  forbidden: 'danger',
} as const;
const sevIcon = (s: CardPayload['severity']): FluentIconName =>
  s === 'warning' ? 'warning' : s === 'info' ? 'info' : 'error';
const showInfo = (m: string, ms = 4000) => useToastStore.getState().showToast(m, 'info', ms);

async function runResume(c: CardPayload, act: AsyncAction, p?: string, sid?: string | null) {
  if (act === 'resume_deep_inquiry') {
    const runId = c.runId!;
    const r = await deepInquiryApi.controlRun({ projectPath: p!, runId, action: 'resume' });
    if (r?.ok) void useDeepInquiryStore.getState().diLoadRuns?.();
    return [Boolean(r?.ok), 'agent.runtimeIncident.feedback.deepInquiryResumed', r?.error] as const;
  }
  if (act === 'resume_chapter_chain') {
    const r = await resumeChapterChain({
      projectPath: p!,
      sessionId: sid!,
      expectedRunId: c.runId,
      action: 'continue',
    });
    const k = 'agent.runtimeIncident.feedback.chapterChainResumed';
    return [r.status !== 'error', k, r.errors?.join('; ')] as const;
  }
  if (act === 'resume_bg_task') {
    const r = await useAppStore
      .getState()
      .resumeAgentBgTask({ taskId: c.taskId!, initiatedBy: 'author' });
    const k = 'agent.runtimeIncident.feedback.bgTaskResumed';
    return [Boolean(r?.ok), k, r && !r.ok ? r.error : undefined] as const;
  }
  const r = await startDecon({ jobId: c.runId! });
  const k = 'agent.runtimeIncident.feedback.deconResumed';
  return [Boolean(r?.ok), k, r?.ok ? undefined : r?.message || r?.error] as const;
}

export function RuntimeIncidentCard(props: RuntimeIncidentCardProps) {
  const { cards, sid, projectPath, epoch, locale, activeSessionRunning } = useAppStore(
    useShallow((s) => ({
      cards: s.runtimeIncidentCards ?? EMPTY_CARDS,
      sid: s.agentSessionId,
      projectPath: s.currentProject?.path,
      epoch: s.projectOpenEpoch,
      locale: s.resolvedLocale,
      activeSessionRunning: Boolean(s.activeSessionRunning),
    })),
  );
  const { t } = useI18n(locale);
  const [uiById, setUiById] = useState<Record<string, CardUi>>({});
  const scopeRef = useRef({ active: true });
  useEffect(() => {
    const cur = { active: true };
    scopeRef.current = cur;
    setUiById({});
    return () => {
      cur.active = false;
    };
  }, [sid, epoch]);

  const visible = cards.filter(
    (c) =>
      (!props.excludeIncidentIds || !props.excludeIncidentIds.has(c.incidentId)) &&
      (!c.sessionId || !sid || c.sessionId === sid) &&
      (!c.projectPath || !projectPath || sameProjectPath(c.projectPath, projectPath)),
  );

  const runAsync = async (c: CardPayload, act: AsyncAction, p?: string, sidArg?: string | null) => {
    const origin = scopeRef.current;
    const setUi = (next: CardUi) => setUiById((prev) => ({ ...prev, [c.incidentId]: next }));
    const setFail = (err: string) =>
      setUi({
        error: t('agent.runtimeIncident.feedback.actionFailed', {
          error: renderAgentErrorMessage(err, t),
        }),
      });
    setUi({ busy: act });
    try {
      const [ok, key, err] = await runResume(c, act, p, sidArg);
      const cur = useAppStore.getState();
      if (!origin.active || cur.projectOpenEpoch !== epoch || cur.agentSessionId !== sid) return;
      if (ok) {
        showInfo(t(key));
        cur.dismissRuntimeIncidentCard(c.incidentId);
        setUi({});
      } else setFail(err?.trim() || c.summary);
    } catch (e) {
      if (origin.active) setFail(e instanceof Error ? e.message : String(e));
    }
  };

  const onAction = (c: CardPayload, act: CardActionKey) => {
    const actionId: string = act;
    const store = useAppStore.getState();
    if (actionId === 'dismiss') {
      store.dismissRuntimeIncidentCard(c.incidentId);
      if (
        (c.subsystem === 'dialogue' || c.subsystem === 'provider') &&
        (!c.sessionId || !store.agentSessionId || c.sessionId === store.agentSessionId) &&
        store.agentError
      ) {
        store.clearAgentError?.();
      }
      return;
    }
    if (actionId === 'open_model_settings') return store.openSettingsSection('model');
    if (actionId === 'open_network_settings') return store.openSettingsSection('research');
    const p = c.projectPath ?? projectPath;
    const targetSid = c.sessionId ?? sid;
    if (actionId === 'resume_deep_inquiry')
      return c.runId && p ? void runAsync(c, 'resume_deep_inquiry', p, targetSid) : undefined;
    if (actionId === 'resume_chapter_chain') {
      if (c.runId && p && targetSid) return void runAsync(c, 'resume_chapter_chain', p, targetSid);
      return props.onResumeChapterChain
        ? props.onResumeChapterChain(c)
        : store.setActivePage('writing');
    }
    if (actionId === 'resume_decon')
      return c.runId
        ? void runAsync(c, 'resume_decon', p, targetSid)
        : store.setActivePage('decon');
    if (actionId === 'resume_bg_task')
      return c.taskId ? void runAsync(c, 'resume_bg_task', p, targetSid) : undefined;
    const isChatCard = c.subsystem === 'dialogue' || c.subsystem === 'provider';
    if (props.retryDisabled === true || (isChatCard && store.activeSessionRunning)) return;
    store.dismissRuntimeIncidentCard(c.incidentId);
    if (isChatCard && props.onRetryManual) return props.onRetryManual(c);
    (document.querySelector('.agent-input-textarea') as HTMLTextAreaElement | null)?.focus();
    showInfo(t('agent.runtimeIncident.feedback.retryManualHint'), 3500);
  };

  if (visible.length === 0) return null;
  const renderedCards =
    typeof props.maxVisible === 'number' && props.maxVisible > 0
      ? visible.slice(0, props.maxVisible)
      : visible;

  return (
    <section
      className="runtime-incident-stack"
      role="region"
      aria-label={t('agent.runtimeIncident.regionLabel')}
      data-testid="runtime-incident-stack"
    >
      {renderedCards.map((c) => {
        const fromKey = c.titleKey ? t(c.titleKey) : '';
        const catKey = `agent.runtimeIncident.category.${c.category}`;
        const subKey = `agent.runtimeIncident.subsystem.${c.subsystem}`;
        const [cat, sub] = [t(catKey), t(subKey)];
        const title = fromKey && fromKey !== c.titleKey ? fromKey : cat !== catKey ? cat : c.title;
        const auto = c.autoResumeState !== 'none' ? c.autoResumeState : undefined;
        const ui = uiById[c.incidentId];
        const busy = Boolean(ui?.busy);
        const p = c.projectPath ?? projectPath;
        const acts = Array.from(new Set<CardActionKey>([...c.actions, 'dismiss']));
        return (
          <article
            key={c.incidentId}
            className={`agent-card runtime-incident-card runtime-incident-card--${c.severity}`}
            data-testid="runtime-incident-card"
            data-incident-id={c.incidentId}
            data-incident-severity={c.severity}
          >
            <div className="ri-card-head">
              <span className="ri-card-icon" aria-hidden="true">
                <FluentIcon name={sevIcon(c.severity)} filled={c.severity !== 'info'} />
              </span>
              <div className="ri-card-heading">
                <span className="ri-card-title">{title}</span>
                {sub !== subKey && <span className="ri-card-sub">{sub}</span>}
              </div>
              {(auto || c.occurrences > 1) && (
                <div className="ri-card-badges">
                  {auto && (
                    <Badge
                      appearance="tint"
                      size="small"
                      color={BADGE_COLOR[auto]}
                      data-testid="runtime-incident-auto-resume-badge"
                    >
                      {t(`agent.runtimeIncident.autoResume.${auto}`)}
                    </Badge>
                  )}
                  {c.occurrences > 1 && (
                    <Badge
                      appearance="outline"
                      size="small"
                      color="subtle"
                      data-testid="runtime-incident-occurrences-badge"
                    >
                      {t('agent.runtimeIncident.repeatCount', { count: c.occurrences })}
                    </Badge>
                  )}
                </div>
              )}
            </div>
            <p className="ri-card-summary">{renderAgentErrorMessage(c.summary, t)}</p>
            {c.artifactProgress && (
              <div className="ri-card-progress" data-testid="runtime-incident-progress">
                <span className="ri-card-progress-label">
                  {t('agent.runtimeIncident.savedProgressLabel')}
                </span>
                <span className="ri-card-progress-val">{c.artifactProgress}</span>
              </div>
            )}
            {ui?.error && (
              <InlineNotice intent="warning" compact animated={false} className="ri-card-feedback">
                {ui.error}
              </InlineNotice>
            )}
            <div className="ri-card-actions">
              {acts.map((act, i) => {
                const actionId: string = act;
                const spec = ACTION_SPEC[actionId as CardActionKey];
                if (!spec) return null;
                const [k, ic] = spec;
                const icon =
                  ui?.busy === act ? <Spinner size="extra-tiny" /> : <FluentIcon name={ic} />;
                return (
                  <Button
                    key={actionId}
                    type="button"
                    size="small"
                    appearance={
                      actionId === 'dismiss' ? 'subtle' : i === 0 ? 'secondary' : 'subtle'
                    }
                    disabled={
                      busy ||
                      (actionId === 'resume_deep_inquiry' && (!c.runId || !p)) ||
                      (actionId === 'resume_bg_task' && !c.taskId) ||
                      (actionId === 'retry_manual' &&
                        (props.retryDisabled === true ||
                          ((c.subsystem === 'dialogue' || c.subsystem === 'provider') &&
                            activeSessionRunning)))
                    }
                    data-testid={`runtime-incident-action-${actionId}`}
                    icon={icon}
                    onClick={() => onAction(c, act)}
                  >
                    {t(k)}
                  </Button>
                );
              })}
            </div>
          </article>
        );
      })}
    </section>
  );
}
