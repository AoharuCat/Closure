import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DOCUMENT_PARSE_STAGES,
  type DocParserV2Mode,
  type DocumentParseAction,
  type DocumentParseState,
  type DocumentParseTarget,
} from '@closure/shared-contracts';
import { Badge, Button, Field, ProgressBar, Select } from '../../shared/components/fluent';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelHeader,
  PanelLoading,
  PanelShell,
} from '../../shared/components/panel';
import { requestConfirm } from '../../shared/components/shells/requestConfirm';
import { SettingsExpander } from '../../shared/components/settings/SettingsCard';
import { getDocumentParseState, runDocumentParseAction } from '../../shared/api/documentParse';
import { fetchResearchConfig } from '../../shared/api/researchConfig';
import { MaterialParserPageSource } from './MaterialParserPageSource';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

function resolveStartButtonKey(mode: DocParserV2Mode): string {
  if (mode === 'online') return 'materials.parser.startOnline';
  if (mode === 'self_hosted') return 'materials.parser.startSelfHosted';
  return 'materials.parser.startLocal';
}

function resolveStartNoticeKey(mode: DocParserV2Mode): string {
  if (mode === 'online') return 'materials.parser.uploadNotice';
  if (mode === 'self_hosted') return 'materials.parser.selfHostedNotice';
  return 'materials.parser.localNotice';
}

function resolveStoppedNoticeKey(mode: DocParserV2Mode): string {
  if (mode === 'online') return 'materials.parser.stoppedNotice';
  if (mode === 'self_hosted') return 'materials.parser.stoppedSelfHostedNotice';
  return 'materials.parser.stoppedLocalNotice';
}

function formatUnavailableReason(reason: string, t: Translate): string {
  if (reason === 'mineru-native-owner-unavailable') {
    return t('materials.parser.unavailableReasonNativeOwner');
  }
  return reason;
}

/** Displays native job facts. Reads and refreshes never start or resubmit parsing. */
export function MaterialParserPanel({
  target,
  materialName,
  writesDisabled = false,
  isAdultRestricted = false,
  allowAdultCloudUpload,
  onOpenSettings,
  t,
}: {
  target: DocumentParseTarget;
  materialName: string;
  writesDisabled?: boolean;
  isAdultRestricted?: boolean;
  allowAdultCloudUpload?: boolean;
  onOpenSettings: () => void;
  t: Translate;
}) {
  const { scope, materialId } = target;
  const projectPath = target.scope === 'project' ? target.projectPath : undefined;
  const locator = useMemo<DocumentParseTarget>(
    () =>
      scope === 'project'
        ? { scope, materialId, projectPath: projectPath! }
        : { scope, materialId },
    [scope, materialId, projectPath],
  );
  const [state, setState] = useState<DocumentParseState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const stopFlight = useRef(false);
  const [selectedJob, setSelectedJob] = useState<string | null>(null);
  const [selectedPage, setSelectedPage] = useState<number | null>(null);
  const life = useRef({ epoch: 0, read: 0, command: 0, mounted: false, action: false });
  const refresh = useCallback(async () => {
    const epoch = life.current.epoch;
    const read = ++life.current.read;
    const current = () =>
      life.current.mounted && life.current.epoch === epoch && life.current.read === read;
    setReading(true);
    try {
      const value = await getDocumentParseState(locator);
      if (current()) {
        setState(value);
        setError(null);
      }
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (current()) setReading(false);
    }
  }, [locator]);
  useEffect(() => {
    const session = life.current;
    session.epoch++;
    session.mounted = true;
    session.action = false;
    stopFlight.current = false;
    setBusy(false);
    setStopping(false);
    setState(null);
    setError(null);
    setSelectedJob(null);
    setSelectedPage(null);
    void refresh();
    return () => {
      session.mounted = false;
      session.epoch++;
      session.read++;
    };
  }, [refresh]);
  const active =
    state?.jobs.some((job) => job.status === 'pending' || job.status === 'running') ?? false;
  const shouldPoll = !stopping && (active || busy);
  useEffect(() => {
    if (!shouldPoll || reading) return;
    const timer = setTimeout(() => {
      void refresh();
    }, 2000);
    return () => clearTimeout(timer);
  }, [shouldPoll, reading, refresh]);

  // Only explicit Start may ask Main to activate an absent native owner.
  // Configuration/capability must already be ready; every other refusal stays closed.
  const canStartWithAbsentOwner =
    state?.unavailableReason === 'mineru-native-owner-unavailable' &&
    state.configuration?.readiness === 'ready';

  const dispatchAction = async (
    action: DocumentParseAction['action'],
    jobId?: string,
    confirmAdultCloudUpload?: boolean,
  ) => {
    const stop = action === 'stop-waiting';
    const configuration = state?.configuration;
    if (!state || (action === 'start' && !configuration)) return;
    const epoch = life.current.epoch;
    const command = ++life.current.command;
    const current = () =>
      life.current.mounted && epoch === life.current.epoch && command === life.current.command;
    if (stop) {
      stopFlight.current = true;
      setStopping(true);
    } else {
      life.current.action = true;
      setBusy(true);
    }
    life.current.read++;
    setReading(false);
    setError(null);
    try {
      const request = runDocumentParseAction({
        target: locator,
        action,
        ...(jobId ? { jobId } : {}),
        ...(action === 'start' ? { expectedConfigRevision: configuration!.revision } : {}),
        ...(confirmAdultCloudUpload ? { confirmAdultCloudUpload: true } : {}),
      });
      if (action === 'start') void refresh();
      const next = await request;
      if (current()) {
        life.current.read++;
        setState(next);
        setReading(false);
        if (action === 'start') {
          setSelectedJob(null);
          setSelectedPage(null);
        }
      }
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (epoch === life.current.epoch) {
        if (stop) stopFlight.current = false;
        else life.current.action = false;
      }
      if (life.current.mounted && epoch === life.current.epoch) {
        if (current()) {
          life.current.read++;
          setReading(false);
        }
        if (stop) setStopping(false);
        else setBusy(false);
      }
    }
  };

  const act = async (action: DocumentParseAction['action'], jobId?: string) => {
    const stop = action === 'stop-waiting';
    if (
      (!stop && life.current.action) ||
      (stop && stopFlight.current) ||
      writesDisabled ||
      (!stop && error !== null) ||
      !state ||
      (state.unavailableReason && !(action === 'start' && canStartWithAbsentOwner))
    )
      return;
    if (action === 'start' && !state.configuration) return;

    const targetMode: DocParserV2Mode | undefined =
      action === 'start'
        ? state.configuration?.mode
        : action === 'retry'
          ? ((jobId ? state.jobs.find((item) => item.jobId === jobId) : undefined)?.mode ??
            state.configuration?.mode)
          : undefined;

    if (!stop && targetMode === 'online' && isAdultRestricted) {
      const epoch = life.current.epoch;
      life.current.action = true;
      setBusy(true);
      let shouldDispatch = false;
      let withConfirm = false;
      try {
        let allowedGlobally = allowAdultCloudUpload;
        if (allowedGlobally === undefined) {
          const cfg = await fetchResearchConfig();
          allowedGlobally = cfg?.docParserV2?.online.allowAdultCloudUpload === true;
        }
        if (!life.current.mounted || epoch !== life.current.epoch) return;
        if (allowedGlobally) {
          shouldDispatch = true;
        } else {
          const confirmed = await requestConfirm({
            title: t('materials.parser.r18UploadConfirmTitle'),
            message: t('materials.parser.r18UploadConfirmMessage', { name: materialName }),
            confirmLabel: t('materials.parser.r18UploadConfirmProceed'),
            cancelLabel: t('materials.parser.r18UploadConfirmCancel'),
            variant: 'warning',
          });
          if (!life.current.mounted || epoch !== life.current.epoch) return;
          if (confirmed) {
            shouldDispatch = true;
            withConfirm = true;
          }
        }
      } catch {
        shouldDispatch = false;
      } finally {
        if (!shouldDispatch) {
          if (epoch === life.current.epoch) life.current.action = false;
          if (life.current.mounted && epoch === life.current.epoch) setBusy(false);
        }
      }
      if (shouldDispatch) {
        await dispatchAction(action, jobId, withConfirm);
      }
      return;
    }

    await dispatchAction(action, jobId);
  };

  const job = state?.jobs.find((item) => item.jobId === selectedJob) ?? state?.jobs[0];
  const page = job?.pages.find((item) => item.pageIndex === selectedPage) ?? job?.pages[0];
  const blocked = busy || writesDisabled || error !== null;
  const unavailable = !!state?.unavailableReason;
  const latestJob = state?.jobs[0];
  const currentRevision = state?.configuration?.revision;
  const existingWork =
    (state?.jobs.some((item) => ['pending', 'running', 'unknown'].includes(item.status)) ??
      false) ||
    (!!latestJob &&
      latestJob.configRevision === currentRevision &&
      (latestJob.canRetry || latestJob.status === 'stopped')) ||
    false;
  return (
    <PanelShell
      fill={false}
      surface="layer"
      className="materials-parser"
      aria-label={t('materials.parser.title', { name: materialName })}
    >
      <PanelHeader
        titleAs="h3"
        title={t('materials.parser.title', { name: materialName })}
        extra={
          <>
            <Button size="small" onClick={onOpenSettings}>
              {t('materials.parser.settings')}
            </Button>
            <Button
              size="small"
              disabled={reading}
              onClick={() => {
                void refresh();
              }}
            >
              {t('materials.parser.refresh')}
            </Button>
          </>
        }
      />
      <PanelBody>
        {!state && reading && <PanelLoading rows={2} label={t('materials.parser.loading')} />}
        {error !== null && (
          <PanelError
            title={t('materials.parser.readFailed', { message: error })}
            onRetry={() => {
              void refresh();
            }}
            retryLabel={t('materials.parser.refresh')}
          />
        )}
        {state?.unavailableReason && (
          <AlertBanner intent="warning">
            {t('materials.parser.unavailable', {
              message: formatUnavailableReason(state.unavailableReason, t),
            })}
          </AlertBanner>
        )}
        {state && !job && !state.unavailableReason && (
          <PanelEmpty
            decorated={false}
            iconName="document"
            title={t('materials.parser.notStarted')}
          />
        )}
        {state?.configuration && !existingWork && (
          <div className="materials-parser-actions">
            <Badge appearance="tint" shape="rounded" data-testid="materials-parser-mode-badge">
              {t(`materials.parser.mode.${state.configuration.mode}`)}
            </Badge>
            <Button
              appearance="primary"
              disabled={blocked || (unavailable && !canStartWithAbsentOwner)}
              onClick={() => {
                void act('start');
              }}
            >
              {t(resolveStartButtonKey(state.configuration.mode))}
            </Button>
            <p className="form-field-hint">{t(resolveStartNoticeKey(state.configuration.mode))}</p>
            <p className="form-field-hint">
              {t(`researchSettings.mineruReadiness_${state.configuration.readiness}`)}
            </p>
          </div>
        )}
        {job && (
          <>
            <InlineNotice intent="neutral" compact animated={false} role="status">
              {t('materials.parser.jobSummary', {
                status: t(`materials.parser.status.${job.status}`),
                mode: t(`materials.parser.mode.${job.mode}`),
              })}
            </InlineNotice>
            <p className="form-field-hint">{t('materials.parser.frozenSettings')}</p>
            <ol className="materials-parser-stages" aria-label={t('materials.parser.stages')}>
              {DOCUMENT_PARSE_STAGES.map((stage) => (
                <li key={stage} data-parser-stage={stage} data-stage-state={job.stages[stage]}>
                  <span>{t(`materials.parser.stage.${stage}`)}</span>
                  <span>{t(`materials.parser.stageState.${job.stages[stage]}`)}</span>
                </li>
              ))}
            </ol>
            {(job.status === 'pending' || job.status === 'running') && (
              <ProgressBar aria-label={t('materials.parser.working')} />
            )}
            {job.reason && (
              <AlertBanner intent={job.status === 'failed' ? 'error' : 'warning'}>
                {job.reason}
              </AlertBanner>
            )}
            {job.coverage !== 'complete' && <p>{t(`materials.parser.coverage.${job.coverage}`)}</p>}
            <div className="materials-parser-actions">
              {job.canRetry && (
                <Button
                  disabled={blocked || unavailable}
                  onClick={() => {
                    void act('retry', job.jobId);
                  }}
                >
                  {t('materials.parser.retrySuffix')}
                </Button>
              )}
              {job.canStopWaiting && (
                <Button
                  disabled={writesDisabled || stopping}
                  onClick={() => {
                    void act('stop-waiting', job.jobId);
                  }}
                >
                  {t('materials.parser.stopWaiting')}
                </Button>
              )}
            </div>
            {job.status === 'stopped' && <p>{t(resolveStoppedNoticeKey(job.mode))}</p>}
            {job.pages.length > 0 && (
              <>
                <Field label={t('materials.parser.source')}>
                  <Select
                    value={String(page!.pageIndex)}
                    onChange={(event) => setSelectedPage(Number(event.target.value))}
                  >
                    {job.pages.map((item) => (
                      <option key={item.pageIndex} value={item.pageIndex}>
                        {t('materials.parser.sourcePage', { page: item.displayPage })}
                      </option>
                    ))}
                  </Select>
                </Field>
                <MaterialParserPageSource
                  key={`${job.jobId}:${page!.pageIndex}`}
                  target={locator}
                  job={job}
                  page={page!}
                  t={t}
                />
              </>
            )}
            {job.detailsTruncated && <p>{t('materials.parser.detailsTruncated')}</p>}
          </>
        )}
        {state && (state.configuration || job) && (
          <SettingsExpander header={t('materials.parser.history')}>
            {state.configuration && (
              <p className="form-field-hint">
                {t('researchSettings.mineruRevision', { revision: state.configuration.revision })}
              </p>
            )}
            {job && (
              <p className="form-field-hint">
                {t('materials.parser.taskRevision', { revision: job.configRevision })}
              </p>
            )}
            {state.jobs.length > 1 &&
              state.jobs.map((item) => (
                <Button
                  key={item.jobId}
                  size="small"
                  onClick={() => {
                    setSelectedJob(item.jobId);
                    setSelectedPage(null);
                  }}
                >
                  {t('materials.parser.historyEntry', {
                    status: t(`materials.parser.status.${item.status}`),
                    mode: t(`materials.parser.mode.${item.mode}`),
                    created: new Date(item.createdAt).toLocaleString(),
                  })}
                </Button>
              ))}
          </SettingsExpander>
        )}
      </PanelBody>
    </PanelShell>
  );
}
