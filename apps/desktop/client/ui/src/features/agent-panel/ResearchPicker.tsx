import './agent-methodology.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Button, Field, Textarea } from '../../shared/components/fluent';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelHeader,
  PanelLoading,
  PanelShell,
} from '../../shared/components/panel';
import { useI18n } from '../../shared/i18n/useI18n';
import { agentSkillSourceBadgeKey } from '../../shared/store/agentSkillSlice';
import { isProjectRunActive } from '../../shared/store/agentSessionHelpers';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { AgentFluentIcon } from './fluentAgentIcons';
import { InlineNotice } from '../../shared/components/feedback';

const MODES = ['search-boost-fast', 'search-boost-complex'] as const;
type Mode = (typeof MODES)[number];

function hasPendingUploads(states: Record<string, { state: string }>): boolean {
  return Object.values(states).some(
    (entry) => entry.state === 'uploading' || entry.state === 'parsing',
  );
}

export function ResearchPicker({ onClose }: { onClose: () => void }) {
  const { locale, skills, catalogError, catalogLoading, load, project, busy, uploading } =
    useAppStore(
      useShallow((s) => ({
        locale: s.resolvedLocale,
        skills: s.agentSkills,
        catalogError: s.agentSkillError,
        catalogLoading: s.agentSkillsLoading,
        load: s.loadAgentSkills,
        project: s.currentProject?.path,
        uploading: hasPendingUploads(s.attachmentUploadStates),
        busy:
          s.activeSessionRunning ||
          s.agentViewReadonly ||
          s.sessionSwitching ||
          s.forkingSessionId !== null ||
          isProjectRunActive(s),
      })),
    );
  const { t } = useI18n(locale);
  const [question, setQuestion] = useState('');
  const [selected, setSelected] = useState<Mode>('search-boost-fast');
  const [refreshing, setRefreshing] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const alive = useRef(false);
  const sending = useRef(false);
  const epoch = useRef(0);
  const refreshId = useRef(0);

  useEffect(() => {
    alive.current = true;
    // Observe navigation synchronously, including switch-away-and-back before an
    // awaited send settles. A first send legitimately creates its own session.
    const off = useAppStore.subscribe((next, previous) => {
      const projectChanged = next.currentProject?.path !== previous.currentProject?.path;
      const sessionChanged = next.agentSessionId !== previous.agentSessionId;
      const ownCreation =
        sending.current &&
        previous.agentSessionId === null &&
        next.agentSessionId !== null &&
        next.activeSessionRunning &&
        !next.sessionSwitching;
      if (
        projectChanged ||
        (next.sessionSwitching && !previous.sessionSwitching) ||
        (sessionChanged && !ownCreation)
      ) {
        epoch.current++;
        sending.current = false;
        setSubmitting(false);
        if (projectChanged || (sessionChanged && !ownCreation)) {
          setQuestion('');
          setSelected('search-boost-fast');
        }
      }
    });
    return () => {
      alive.current = false;
      off();
    };
  }, []);

  const refresh = useCallback(async () => {
    const request = ++refreshId.current;
    setRefreshing(true);
    setLoadError(null);
    const current = () =>
      alive.current &&
      request === refreshId.current &&
      useAppStore.getState().currentProject?.path === project;
    try {
      await load();
    } catch (error) {
      if (current()) setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      if (current()) setRefreshing(false);
    }
  }, [load, project]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const available = MODES.flatMap((mode) => {
    const skill = skills.find((entry) => entry.name === mode);
    return skill ? [{ mode, skill }] : [];
  });
  const selectedAvailable = available.some((entry) => entry.mode === selected);
  const error = loadError ?? catalogError;
  const hasError = error !== null;
  const loading = refreshing || catalogLoading;
  const disabled =
    !project ||
    busy ||
    uploading ||
    loading ||
    submitting ||
    hasError ||
    !selectedAvailable ||
    !question.trim();

  const start = async () => {
    const state = useAppStore.getState();
    if (
      disabled ||
      sending.current ||
      state.currentProject?.path !== project ||
      state.activeSessionRunning ||
      state.agentViewReadonly ||
      state.sessionSwitching ||
      state.forkingSessionId !== null ||
      isProjectRunActive(state) ||
      state.agentSkillsLoading ||
      hasPendingUploads(state.attachmentUploadStates) ||
      state.agentSkillError !== null ||
      !state.agentSkills.some((skill) => skill.name === selected)
    )
      return;
    const operation = epoch.current;
    const stillCurrent = () =>
      alive.current &&
      epoch.current === operation &&
      useAppStore.getState().currentProject?.path === project;
    sending.current = true;
    setSubmitting(true);
    try {
      const accepted = await state.sendAgentMessage(`@skill ${selected}\n${question.trim()}`);
      if (!stillCurrent()) return;
      if (accepted) onClose();
      else useToastStore.getState().showToast(t('searchBoostResearch.sendFailed'), 'error');
    } catch {
      if (stillCurrent())
        useToastStore.getState().showToast(t('searchBoostResearch.sendFailed'), 'error');
    } finally {
      if (stillCurrent()) {
        sending.current = false;
        setSubmitting(false);
      }
    }
  };

  return (
    <PanelShell as="div" className="agent-settings agent-methodology-picker">
      <PanelHeader
        titleAs="div"
        icon={<AgentFluentIcon name="search" />}
        title={t('searchBoostResearch.title')}
        actions={[
          {
            key: 'close',
            label: t('agent.closePanel'),
            icon: <AgentFluentIcon name="close" />,
            onClick: onClose,
          },
        ]}
      />
      <PanelBody className="agent-settings-body">
        <div className="agent-methodology-content">
          <p className="agent-settings-note">{t('searchBoostResearch.hint')}</p>
          {!project ? (
            <PanelEmpty title={t('searchBoostResearch.noProject')} />
          ) : hasError && !loading ? (
            <PanelError
              role="alert"
              title={t('searchBoostResearch.loadFailed')}
              message={error?.trim() || t('searchBoostResearch.loadFailed')}
              onRetry={() => {
                void refresh();
              }}
              retryLabel={t('searchBoostResearch.retry')}
              retryDisabled={submitting}
            />
          ) : (
            <>
              {loading && <PanelLoading label={t('searchBoostResearch.loading')} />}
              {!loading && !available.length ? (
                <PanelEmpty
                  title={t('searchBoostResearch.empty')}
                  description={t('searchBoostResearch.emptyHint')}
                />
              ) : (
                <>
                  <div
                    className="agent-methodology-list"
                    role="group"
                    aria-label={t('searchBoostResearch.modes')}
                  >
                    {available.map(({ mode, skill }) => {
                      const badge = agentSkillSourceBadgeKey(skill.source);
                      const label = mode === 'search-boost-fast' ? 'fast' : 'complex';
                      return (
                        <div
                          key={mode}
                          className={`agent-methodology-item${selected === mode ? ' is-selected' : ''}`}
                        >
                          <div className="agent-methodology-item-head">
                            <Button
                              appearance="subtle"
                              aria-pressed={selected === mode}
                              disabled={loading || submitting}
                              onClick={() => setSelected(mode)}
                            >
                              {t(`searchBoostResearch.${label}`)}
                            </Button>
                            {badge && <span className="agent-methodology-badge">{t(badge)}</span>}
                          </div>
                          <p className="agent-methodology-desc">
                            {t(`searchBoostResearch.${label}Hint`)}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                  {!loading && !selectedAvailable && (
                    <InlineNotice intent="neutral" compact animated={false} role="status">
                      {t('searchBoostResearch.selectMode')}
                    </InlineNotice>
                  )}
                  <Field label={t('searchBoostResearch.question')}>
                    <Textarea
                      value={question}
                      disabled={submitting || !project}
                      resize="vertical"
                      onChange={(_, data) => setQuestion(data.value)}
                    />
                  </Field>
                  {uploading && (
                    <InlineNotice intent="neutral" compact animated={false} role="status">
                      {t('searchBoostResearch.attachmentsPending')}
                    </InlineNotice>
                  )}
                  <Button
                    appearance="primary"
                    disabled={disabled}
                    onClick={() => {
                      void start();
                    }}
                  >
                    {t('searchBoostResearch.start')}
                  </Button>
                </>
              )}
            </>
          )}
        </div>
      </PanelBody>
    </PanelShell>
  );
}
