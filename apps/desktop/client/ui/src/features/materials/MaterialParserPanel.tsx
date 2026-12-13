import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DOCUMENT_PARSE_STAGES,
  type DocumentParseAction,
  type DocumentParseAssetView,
  type DocumentParseJobView,
  type DocumentParsePage,
  type DocumentParseState,
  type DocumentParseTarget,
} from '@closure/shared-contracts';
import {
  Button,
  Field,
  MessageBar,
  MessageBarBody,
  ProgressBar,
  Select,
} from '../../shared/components/fluent';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelHeader,
  PanelLoading,
  PanelShell,
} from '../../shared/components/panel';
import { SettingsExpander } from '../../shared/components/settings/SettingsCard';
import {
  getDocumentParseAsset,
  getDocumentParseState,
  runDocumentParseAction,
} from '../../shared/api/documentParse';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

function PageSource({
  target,
  job,
  page,
  t,
}: {
  target: DocumentParseTarget;
  job: DocumentParseJobView;
  page: DocumentParsePage;
  t: Translate;
}) {
  const [image, setImage] = useState<DocumentParseAssetView | null>(null);
  const [imageError, setImageError] = useState(false);
  const [imageBusy, setImageBusy] = useState(false);
  const [wholePageImage, setWholePageImage] = useState(false);
  const imageRead = useRef(0);
  const currentPage = useRef(page);
  useEffect(
    () => () => {
      imageRead.current++;
    },
    [],
  );
  useEffect(() => {
    currentPage.current = page;
  }, [page]);
  const loadImage = async (token: string, wholePage = false) => {
    const request = ++imageRead.current;
    setImageBusy(true);
    setImage(null);
    setImageError(false);
    try {
      const value = await getDocumentParseAsset(target, job.jobId, token);
      if (request !== imageRead.current) return;
      const selected = currentPage.current;
      const currentRelation = wholePage
        ? selected.previewAssetToken === token
        : selected.blocks.some((block) => block.assetToken === token);
      if (!currentRelation) return;
      const mismatchedPage =
        value.pageIndex !== undefined && value.pageIndex !== selected.pageIndex;
      if (
        value.sourceByteHash !== job.sourceByteHash ||
        mismatchedPage ||
        (wholePage && value.pageIndex === undefined)
      ) {
        setImageError(true);
        return;
      }
      setImage(value);
      setWholePageImage(wholePage);
    } catch {
      if (request === imageRead.current) setImageError(true);
    } finally {
      if (request === imageRead.current) setImageBusy(false);
    }
  };
  return (
    <section
      className="materials-parser-source"
      aria-label={t('materials.parser.sourcePage', { page: page.displayPage })}
    >
      <div className="materials-parser-source-text">
        <h4>{t('materials.parser.sourcePage', { page: page.displayPage })}</h4>
        {page.blocks.length === 0 && <p>{t('materials.parser.noPageText')}</p>}
        {page.blocks.map((block) => (
          <div key={block.id} className="materials-parser-block">
            {block.text !== undefined && <p className="materials-parser-text">{block.text}</p>}
            <p className="form-field-hint">
              {block.bbox &&
              (block.coordinateSpace === 'pdf-points' || block.coordinateSpace === 'normalized')
                ? t(
                    block.coordinateSpace === 'normalized'
                      ? 'materials.parser.normalizedRegion'
                      : 'materials.parser.region',
                    { bounds: block.bbox.join(', ') },
                  )
                : t('materials.parser.pageOnly')}
            </p>
            {block.confidence !== undefined && (
              <p className="form-field-hint">
                {t('materials.parser.confidence', { value: block.confidence })}
              </p>
            )}
            {block.assetToken && (
              <Button
                size="small"
                disabled={imageBusy}
                onClick={() => {
                  void loadImage(block.assetToken!);
                }}
              >
                {t('materials.parser.viewFigure')}
              </Button>
            )}
          </div>
        ))}
      </div>
      <div className="materials-parser-source-image">
        {page.previewAssetToken ? (
          <Button
            disabled={imageBusy}
            onClick={() => {
              void loadImage(page.previewAssetToken!, true);
            }}
          >
            {t('materials.parser.viewPageImage')}
          </Button>
        ) : (
          <p className="form-field-hint">{t('materials.parser.noPageImage')}</p>
        )}
        {imageBusy && <ProgressBar aria-label={t('materials.parser.loadingImage')} />}
        {imageError && <PanelError title={t('materials.parser.imageFailed')} />}
        {image && (
          <img
            src={image.dataUrl}
            loading="lazy"
            decoding="async"
            alt={t(
              wholePageImage ? 'materials.parser.sourceImage' : 'materials.parser.figureImage',
              { page: page.displayPage },
            )}
          />
        )}
      </div>
    </section>
  );
}

/** Displays native job facts. Reads and refreshes never start or resubmit parsing. */
export function MaterialParserPanel({
  target,
  materialName,
  writesDisabled = false,
  onOpenSettings,
  t,
}: {
  target: DocumentParseTarget;
  materialName: string;
  writesDisabled?: boolean;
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
    const configuration = state.configuration;
    if (action === 'start' && !configuration) return;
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
          <MessageBar intent="warning">
            <MessageBarBody>
              {t('materials.parser.unavailable', { message: state.unavailableReason })}
            </MessageBarBody>
          </MessageBar>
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
            <Button
              appearance="primary"
              disabled={blocked || (unavailable && !canStartWithAbsentOwner)}
              onClick={() => {
                void act('start');
              }}
            >
              {t(
                state.configuration.mode === 'online'
                  ? 'materials.parser.startOnline'
                  : 'materials.parser.startLocal',
              )}
            </Button>
            <p className="form-field-hint">
              {t(
                state.configuration.mode === 'online'
                  ? 'materials.parser.uploadNotice'
                  : 'materials.parser.localNotice',
              )}
            </p>
            <p className="form-field-hint">
              {t(`researchSettings.mineruReadiness_${state.configuration.readiness}`)}
            </p>
          </div>
        )}
        {job && (
          <>
            <p role="status">
              {t('materials.parser.jobSummary', {
                status: t(`materials.parser.status.${job.status}`),
                mode: t(`materials.parser.mode.${job.mode}`),
              })}
            </p>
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
              <MessageBar intent={job.status === 'failed' ? 'error' : 'warning'}>
                <MessageBarBody>{job.reason}</MessageBarBody>
              </MessageBar>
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
            {job.status === 'stopped' && (
              <p>
                {t(
                  job.mode === 'online'
                    ? 'materials.parser.stoppedNotice'
                    : 'materials.parser.stoppedLocalNotice',
                )}
              </p>
            )}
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
                <PageSource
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
