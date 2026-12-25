import { useEffect, useMemo, useRef, useState } from 'react';
import type { WorkbenchRecallBasis, WorkbenchRecallEvidenceRow } from '@closure/shared-contracts';
import { Badge, Button, Field, Input, Select, Tab, TabList } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelHeader,
  PanelLoading,
  PanelShell,
} from '../../shared/components/panel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { AgentFluentIcon } from './fluentAgentIcons';
import { useWorkbenchRecall } from './useWorkbenchRecall';
import './workbench.css';
import { InlineNotice } from '../../shared/components/feedback';

export type RecallContextOption = { entryId: string; label: string };
type Category = 'inputs' | 'lead' | 'omitted' | 'gap';
const categories: Category[] = ['inputs', 'lead', 'omitted', 'gap'];
function category(row: WorkbenchRecallEvidenceRow): Category {
  return row.state === 'sent' || row.state === 'prepared' || row.state === 'unknown'
    ? 'inputs'
    : row.state;
}

/** One existing auxiliary position: response basis, narrowed query and evidence detail. */
export function WorkbenchRecallPanel({
  projectPath,
  sessionId,
  locale,
  initialEntryId,
  initialMode,
  requestId,
  contexts,
  onContext,
  onClose,
}: {
  projectPath: string;
  sessionId: string | null;
  locale: string;
  initialEntryId?: string;
  initialMode: 'context' | 'query';
  requestId: number;
  contexts: RecallContextOption[];
  onContext: (entryId: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n(locale);
  const [entryId, setEntryId] = useState(initialEntryId ?? '');
  const [mode, setMode] = useState(initialMode);
  const [question, setQuestion] = useState('');
  const [beforeOrdinal, setBeforeOrdinal] = useState('');
  const [timeCeiling, setTimeCeiling] = useState('');
  const [worldSubject, setWorldSubject] = useState('');
  const [worldAttrs, setWorldAttrs] = useState('');
  const [filter, setFilter] = useState<Category>('inputs');
  const [selection, setSelection] = useState<{
    scopeKey: string;
    row: WorkbenchRecallEvidenceRow;
  } | null>(null);
  const [stagedAttachmentId, setStagedAttachmentId] = useState<string | null>(null);
  const pendingAttachments = useAppStore((state) => state.pendingAttachments);
  const staged =
    stagedAttachmentId !== null &&
    pendingAttachments.some((item) => item.id === stagedAttachmentId);
  const [stageError, setStageError] = useState(false);
  const pane = useRef<HTMLElement>(null);
  const eligibleEntryId =
    sessionId && contexts.some((option) => option.entryId === entryId) ? entryId : undefined;
  const stableBasis = useMemo<WorkbenchRecallBasis | undefined>(
    () =>
      sessionId && eligibleEntryId
        ? { projectPath, sessionId, entryId: eligibleEntryId }
        : undefined,
    [projectPath, sessionId, eligibleEntryId],
  );
  const recall = useWorkbenchRecall(stableBasis);
  const scopeKey = JSON.stringify(stableBasis ?? null);
  const selected = selection?.scopeKey === scopeKey ? selection.row : null;
  const currentScope = useRef(scopeKey);
  currentScope.current = scopeKey;
  useEffect(() => {
    pane.current?.focus();
  }, []);
  useEffect(() => {
    setEntryId(initialEntryId ?? '');
    setSelection(null);
  }, [initialEntryId]);
  useEffect(() => {
    setMode(initialMode);
    setSelection(null);
  }, [initialMode, requestId]);
  useEffect(() => {
    setSelection(null);
    setStagedAttachmentId(null);
    setStageError(false);
    setBeforeOrdinal('');
    setTimeCeiling('');
  }, [scopeKey]);
  const report = recall.read.result?.status === 'ok' ? recall.read.result : undefined;
  const result =
    recall.query.result && 'identity' in recall.query.result ? recall.query.result : undefined;
  const reportScope =
    report?.reports.find((item) => item.association === 'response-input')?.report.read_context
      ?.scope ??
    report?.reports.find((item) => item.association === 'owned-write-chapter-input')?.report
      .read_context?.scope;
  const activeScope = result?.scope;
  const changeContext = (id: string) => {
    setEntryId(id);
    onContext(id);
  };
  const changeQuestion = (text: string) => {
    setQuestion(text);
    recall.clearQuery();
  };
  const search = () => {
    setSelection(null);
    recall.clearDetails();
    setStagedAttachmentId(null);
    setStageError(false);
    const ordinal = beforeOrdinal.trim() === '' ? undefined : Number(beforeOrdinal);
    const time = timeCeiling.trim() === '' ? undefined : Number(timeCeiling);
    if (
      !question.trim() ||
      (ordinal !== undefined && (!Number.isInteger(ordinal) || ordinal < 0)) ||
      (time !== undefined && !Number.isInteger(time))
    )
      return;
    void recall.search({
      question,
      ...(worldSubject.trim()
        ? {
            world: {
              subjectId: worldSubject.trim(),
              ...(worldAttrs.trim()
                ? {
                    attrs: worldAttrs
                      .split(',')
                      .map((value) => value.trim())
                      .filter(Boolean),
                  }
                : {}),
            },
          }
        : {}),
      ...(ordinal !== undefined || time !== undefined
        ? {
            narrow: {
              ...(ordinal !== undefined ? { beforeOrdinal: ordinal } : {}),
              ...(time !== undefined ? { storyTimeCeiling: time } : {}),
            },
          }
        : {}),
    });
  };
  const openEvidence = (row: WorkbenchRecallEvidenceRow) => {
    recall.clearDetails();
    setSelection({ scopeKey, row });
    setStagedAttachmentId(null);
    setStageError(false);
    if (row.handle)
      void recall.expand({
        handle: row.handle,
        mode: row.nativeToolEntryId ? 'historical' : 'current',
        nativeToolEntryId: row.nativeToolEntryId,
      });
  };
  const addNext = async () => {
    if (!stableBasis || !selected?.handle) return;
    const captured = scopeKey;
    setStageError(false);
    const expanded = await recall.expand({ handle: selected.handle, mode: 'current' });
    if (currentScope.current !== captured || !expanded) return;
    const state = useAppStore.getState();
    if (
      !sameProjectPath(state.currentProject?.path, projectPath) ||
      state.agentSessionId !== sessionId
    )
      return;
    if (expanded.status !== 'ok' || !expanded.text.trim()) {
      setStageError(true);
      return;
    }
    const operand = { basis: stableBasis, handle: expanded.handle };
    const duplicate = state.pendingAttachments.find(
      (attachment) =>
        attachment.type === 'selection' &&
        JSON.stringify(attachment.recallEvidence) === JSON.stringify(operand),
    );
    const attachmentId = duplicate?.id ?? crypto.randomUUID();
    if (!duplicate)
      state.addAttachment({
        type: 'selection',
        id: attachmentId,
        label: selected.title ?? t('workbench.recall.evidence'),
        text: expanded.text,
        sourceType: 'chapter',
        chapterId: expanded.handle.sourceId,
        anchor: {
          quote: expanded.text,
          prefix: '',
          suffix: '',
          rangeHint: { from: expanded.handle.charStart, to: expanded.handle.charEnd },
        },
        recallEvidence: operand,
      });
    setStagedAttachmentId(attachmentId);
  };
  const rows =
    mode === 'context'
      ? (report?.sources.filter((row) => category(row) === filter) ?? [])
      : (result?.rows ?? []);
  const notes =
    mode === 'context'
      ? (report?.gaps ?? [])
      : [...(result?.gaps ?? []), ...(result?.degradation ?? []), ...(result?.unknownFields ?? [])];
  const renderDetail = (which: 'historical' | 'current') => {
    const detail = which === 'historical' ? recall.historical : recall.present;
    return (
      <section aria-label={t(`workbench.recall.${which}`)}>
        <h3>{t(`workbench.recall.${which}`)}</h3>
        {detail.loading && <PanelLoading rows={2} />}
        {detail.error && (
          <PanelError
            message={t('workbench.recall.detailFailed')}
            onRetry={() => {
              if (selected?.handle)
                void recall.expand({
                  handle: selected.handle,
                  mode: which,
                  nativeToolEntryId: selected.nativeToolEntryId,
                });
            }}
          />
        )}
        {detail.result?.status === 'ok' ? (
          <>
            <span>{t('workbench.recall.revision', { revision: detail.result.revision })}</span>
            <p className="workbench-recall-note">{t('workbench.recall.authorReadOnly')}</p>
            <pre className="workbench-recall-text">{detail.result.text}</pre>
          </>
        ) : (
          detail.result && (
            <InlineNotice intent="neutral" compact animated={false} role="status">
              {t(
                which === 'historical'
                  ? 'workbench.recall.historicalUnavailable'
                  : 'workbench.recall.currentUnavailable',
              )}
            </InlineNotice>
          )
        )}
      </section>
    );
  };
  return (
    <aside
      ref={pane}
      tabIndex={-1}
      className="agent-child-inspector workbench-recall"
      aria-label={t('workbench.recall.title')}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <PanelShell as="div" className="agent-child-inspector-shell">
        <PanelHeader
          title={t(mode === 'context' ? 'workbench.recall.title' : 'workbench.recall.queryTitle')}
          icon={<AgentFluentIcon name="search" />}
          actions={[
            {
              key: 'mode',
              label: t(
                mode === 'context' ? 'workbench.recall.queryTitle' : 'workbench.recall.title',
              ),
              icon: <AgentFluentIcon name={mode === 'context' ? 'search' : 'description'} />,
              onClick: () => {
                setMode(mode === 'context' ? 'query' : 'context');
                setSelection(null);
                recall.clearDetails();
              },
            },
            {
              key: 'close',
              label: t('agent.closePanel'),
              icon: <AgentFluentIcon name="close" />,
              onClick: onClose,
            },
          ]}
        />
        <PanelBody className="workbench-recall-body">
          {mode === 'query' && (
            <Field label={t('workbench.recall.context')}>
              <Select
                aria-label={t('workbench.recall.context')}
                value={entryId}
                onChange={(_, data) => changeContext(data.value)}
              >
                <option value="">{t('workbench.recall.chooseContext')}</option>
                {contexts.map((option) => (
                  <option key={option.entryId} value={option.entryId}>
                    {option.label}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {!stableBasis ? (
            <PanelEmpty
              icon={<AgentFluentIcon name="search" />}
              title={t('workbench.recall.noContext')}
              description={t('workbench.recall.noContextHint')}
              decorated={false}
            />
          ) : (
            <>
              {recall.read.loading && <PanelLoading rows={2} />}
              {recall.read.error && (
                <PanelError
                  message={t('workbench.recall.readFailed')}
                  onRetry={() => {
                    void recall.refresh();
                  }}
                />
              )}
              {recall.read.result && recall.read.result.status !== 'ok' && (
                <PanelError
                  message={t('workbench.recall.unavailable')}
                  onRetry={() => {
                    void recall.refresh();
                  }}
                />
              )}
              {report && (
                <div className="workbench-recall-summary">
                  <Badge appearance="outline">
                    {t(
                      report.delivery === 'confirmed'
                        ? 'workbench.recall.sentCount'
                        : 'workbench.recall.deliveryUnknown',
                      { count: report.sentCount },
                    )}
                  </Badge>
                  {report.gaps.length > 0 && (
                    <span>{t('workbench.recall.gapsCount', { count: report.gaps.length })}</span>
                  )}
                  {reportScope && (
                    <dl className="workbench-recall-scope">
                      <dt>{t('workbench.recall.h')}</dt>
                      <dd>{reportScope.h}</dd>
                      <dt>{t('workbench.recall.t')}</dt>
                      <dd>{reportScope.t}</dd>
                      <dt>{t('workbench.recall.pov')}</dt>
                      <dd>{reportScope.pov}</dd>
                    </dl>
                  )}
                </div>
              )}
              {mode === 'query' && (
                <form
                  className="workbench-recall-query"
                  onSubmit={(event) => {
                    event.preventDefault();
                    search();
                  }}
                >
                  <Field label={t('workbench.recall.question')}>
                    <Input
                      aria-label={t('workbench.recall.question')}
                      value={question}
                      maxLength={8192}
                      onChange={(_, data) => changeQuestion(data.value)}
                    />
                  </Field>
                  <Collapsible
                    className="wb-collapsible"
                    headerClassName="wb-collapsible-trigger"
                    bodyClassName="wb-collapsible-body"
                    header={t('workbench.recall.narrow')}
                  >
                    <p>{t('workbench.recall.narrowHint')}</p>
                    <Field label={t('workbench.recall.beforeChapter')}>
                      <Input
                        type="number"
                        min={0}
                        step={1}
                        value={beforeOrdinal}
                        aria-label={t('workbench.recall.beforeChapter')}
                        onChange={(_, data) => {
                          setBeforeOrdinal(data.value);
                          recall.clearQuery();
                        }}
                      />
                    </Field>
                    <Field label={t('workbench.recall.timeCeiling')}>
                      <Input
                        type="number"
                        step={1}
                        value={timeCeiling}
                        aria-label={t('workbench.recall.timeCeiling')}
                        onChange={(_, data) => {
                          setTimeCeiling(data.value);
                          recall.clearQuery();
                        }}
                      />
                    </Field>
                  </Collapsible>
                  <Collapsible
                    className="wb-collapsible"
                    headerClassName="wb-collapsible-trigger"
                    bodyClassName="wb-collapsible-body"
                    header={t('workbench.recall.worldQuery')}
                  >
                    <p>{t('workbench.recall.worldQueryHint')}</p>
                    <Field label={t('workbench.recall.worldSubject')}>
                      <Input
                        value={worldSubject}
                        maxLength={1024}
                        aria-label={t('workbench.recall.worldSubject')}
                        onChange={(_, data) => {
                          setWorldSubject(data.value);
                          recall.clearQuery();
                        }}
                      />
                    </Field>
                    <Field label={t('workbench.recall.worldAttrs')}>
                      <Input
                        value={worldAttrs}
                        maxLength={8192}
                        aria-label={t('workbench.recall.worldAttrs')}
                        onChange={(_, data) => {
                          setWorldAttrs(data.value);
                          recall.clearQuery();
                        }}
                      />
                    </Field>
                  </Collapsible>
                  <div className="workbench-recall-actions">
                    <Button
                      type="submit"
                      appearance="primary"
                      disabled={!question.trim() || recall.query.phase === 'loading'}
                    >
                      {t('workbench.recall.search')}
                    </Button>
                    {recall.query.phase === 'loading' && (
                      <Button
                        onClick={() => {
                          void recall.stop();
                        }}
                      >
                        {t('workbench.recall.stop')}
                      </Button>
                    )}
                  </div>
                </form>
              )}
              {mode === 'query' && recall.query.phase === 'loading' && (
                <PanelLoading rows={3} label={t('workbench.recall.searching')} />
              )}
              {mode === 'query' && recall.query.phase === 'error' && (
                <PanelError message={t('workbench.recall.queryFailed')} onRetry={search} />
              )}
              {mode === 'query' &&
                (recall.query.phase === 'cancelled' ||
                  recall.query.phase === 'cancel-unconfirmed') && (
                  <InlineNotice intent="neutral" compact animated={false} role="status">
                    {t(`workbench.recall.${recall.query.phase}`)}
                  </InlineNotice>
                )}
              {mode === 'query' &&
                recall.query.result &&
                !('identity' in recall.query.result) &&
                recall.query.result.status !== 'cancelled' && (
                  <PanelError message={t('workbench.recall.queryRefused')} onRetry={search} />
                )}
              {activeScope && mode === 'query' && (
                <dl className="workbench-recall-scope">
                  <dt>{t('workbench.recall.h')}</dt>
                  <dd>
                    {t(`workbench.recall.hKind.${activeScope.h.kind}`, {
                      ordinal:
                        activeScope.h.kind === 'chapter-bounded' ? activeScope.h.targetOrdinal : '',
                    })}
                  </dd>
                  <dt>{t('workbench.recall.t')}</dt>
                  <dd>
                    {activeScope.t.kind === 'unknown'
                      ? t('workbench.recall.unknownTime')
                      : activeScope.t.kind === 'actual-ordinal-bound'
                        ? `${t('workbench.recall.boundedTime', { time: `${activeScope.t.ordinalDomainRef.domainId} ${activeScope.t.point}` })} · ${t('workbench.recall.revision', { revision: activeScope.t.ordinalDomainRef.revision })}`
                        : t('workbench.recall.boundedTime', { time: activeScope.t.ceiling })}
                  </dd>
                  <dt>{t('workbench.recall.pov')}</dt>
                  <dd>
                    {t(`workbench.recall.povKind.${activeScope.pov.kind}`, {
                      subject:
                        activeScope.pov.kind === 'character' ? activeScope.pov.subjectId : '',
                    })}
                  </dd>
                </dl>
              )}
              {mode === 'query' && result && (
                <>
                  <p>{t(`workbench.recall.queryStatus.${result.status}`)}</p>
                  <p className="workbench-recall-note">
                    {t('workbench.recall.counterevidenceUnknown')}
                  </p>
                </>
              )}
              {mode === 'query' && result && (
                <section aria-label={t('workbench.recall.worldEvidence')}>
                  <h3>{t('workbench.recall.worldEvidence')}</h3>
                  <p className="workbench-recall-note">{t('workbench.recall.worldUnverified')}</p>
                  {!result.worldFieldEvidence ? (
                    <p>{t('workbench.recall.worldUnavailable')}</p>
                  ) : (
                    <>
                      {result.worldFieldEvidence.truncated && (
                        <InlineNotice intent="neutral" compact animated={false} role="status">
                          {t('workbench.recall.worldTruncated')}
                        </InlineNotice>
                      )}
                      {result.worldFieldEvidence.fields.map((field) => (
                        <Collapsible
                          key={field.field}
                          className="wb-collapsible"
                          headerClassName="wb-collapsible-trigger"
                          bodyClassName="wb-collapsible-body"
                          header={`${field.field} · ${t(`workbench.recall.worldStatus.${field.status}`)}`}
                        >
                          <ul>
                            {field.reasons.map((reason, index) => (
                              <li key={index}>{reason}</li>
                            ))}
                          </ul>
                          {field.claims.map((claim, index) => (
                            <section key={`${claim.patch.id}:${index}`}>
                              <Badge appearance="outline">
                                {t(`workbench.recall.worldOutcome.${claim.outcome}`)}
                              </Badge>
                              <p>{t(`workbench.recall.worldRelation.${claim.relation}`)}</p>
                              {claim.derivation?.kind === 'increment' && (
                                <p className="workbench-recall-note">
                                  {t('workbench.recall.worldIncrement', {
                                    base: claim.derivation.baseValue,
                                    delta: claim.derivation.delta,
                                    result: claim.derivation.resultValue,
                                  })}
                                </p>
                              )}
                              {claim.derivation?.kind === 'absolute-reset' && (
                                <p className="workbench-recall-note">
                                  {claim.derivation.numericValue === undefined
                                    ? t('workbench.recall.worldReset')
                                    : t('workbench.recall.worldNumericReset', {
                                        value: claim.derivation.numericValue,
                                      })}
                                </p>
                              )}
                              {claim.derivation && (
                                <Collapsible
                                  className="wb-collapsible"
                                  headerClassName="wb-collapsible-trigger"
                                  bodyClassName="wb-collapsible-body"
                                  header={t('workbench.recall.worldDerivation')}
                                >
                                  <pre className="workbench-recall-text">
                                    {JSON.stringify(
                                      { patchId: claim.patch.id, ...claim.derivation },
                                      null,
                                      2,
                                    )}
                                  </pre>
                                </Collapsible>
                              )}
                              <dl className="workbench-recall-scope">
                                <dt>{t('workbench.recall.worldPatch')}</dt>
                                <dd>{`${claim.patch.subjectId} · ${claim.patch.path} · ${claim.patch.op}`}</dd>
                                <dt>{t('workbench.recall.t')}</dt>
                                <dd>{claim.patch.storyTime}</dd>
                                <dt>{t('workbench.recall.worldGeneration')}</dt>
                                <dd>{`${claim.generationWitness.episodeId} · ${claim.generationWitness.generation}`}</dd>
                                <dt>{t('workbench.recall.worldSource')}</dt>
                                <dd>{JSON.stringify(claim.generationWitness.sourceRef)}</dd>
                              </dl>
                              {claim.patch.value !== undefined && (
                                <pre className="workbench-recall-text">
                                  {JSON.stringify(claim.patch.value, null, 2)}
                                </pre>
                              )}
                              <Collapsible
                                className="wb-collapsible"
                                headerClassName="wb-collapsible-trigger"
                                bodyClassName="wb-collapsible-body"
                                header={t('workbench.recall.worldBasis')}
                              >
                                <pre className="workbench-recall-text">
                                  {JSON.stringify(claim.generationWitness.basis, null, 2)}
                                </pre>
                              </Collapsible>
                              {claim.issues.map((issue, issueIndex) => (
                                <p
                                  key={issueIndex}
                                >{`${issue.code} · ${issue.path} · ${issue.message}`}</p>
                              ))}
                            </section>
                          ))}
                        </Collapsible>
                      ))}
                    </>
                  )}
                </section>
              )}
              {selected ? (
                <>
                  <Button
                    appearance="subtle"
                    onClick={() => {
                      setSelection(null);
                      recall.clearDetails();
                    }}
                  >
                    {t('workbench.recall.back')}
                  </Button>
                  <h3>{selected.title ?? t('workbench.recall.evidence')}</h3>
                  <Badge appearance="outline">
                    {t(`workbench.recall.state.${selected.state}`)}
                  </Badge>
                  <span>{selected.domain}</span>
                  <p className="workbench-recall-note">{selected.reason}</p>
                  {selected.revision && (
                    <span>{t('workbench.recall.revision', { revision: selected.revision })}</span>
                  )}
                  {selected.range && (
                    <span>
                      {t('workbench.recall.lines', {
                        start: selected.range.startLine,
                        end: selected.range.endLine,
                      })}
                    </span>
                  )}
                  {selected.fragment && (
                    <pre className="workbench-recall-text">{selected.fragment}</pre>
                  )}
                  {selected.handle ? (
                    <>
                      {selected.nativeToolEntryId && renderDetail('historical')}
                      <Button
                        disabled={recall.present.loading}
                        onClick={() => {
                          if (selected.handle)
                            void recall.expand({ handle: selected.handle, mode: 'current' });
                        }}
                      >
                        {t('workbench.recall.viewCurrent')}
                      </Button>
                      {renderDetail('current')}
                      <Button
                        appearance="primary"
                        disabled={recall.present.loading || staged}
                        onClick={() => {
                          void addNext();
                        }}
                      >
                        {t('workbench.recall.addNext')}
                      </Button>
                      {stageError && <PanelError message={t('workbench.recall.stageFailed')} />}
                      {staged && (
                        <InlineNotice intent="neutral" compact animated={false} role="status">
                          {t('workbench.recall.staged')}
                        </InlineNotice>
                      )}
                    </>
                  ) : (
                    <p>{t('workbench.recall.noHandle')}</p>
                  )}
                </>
              ) : (
                <>
                  {mode === 'context' && (
                    <TabList
                      size="small"
                      selectedValue={filter}
                      aria-label={t('workbench.recall.categories')}
                      onTabSelect={(_, data) => setFilter(data.value as Category)}
                    >
                      {categories.map((value) => (
                        <Tab key={value} value={value}>
                          {t(`workbench.recall.category.${value}`)}
                        </Tab>
                      ))}
                    </TabList>
                  )}
                  <div className="workbench-recall-list">
                    {rows.map((row) => (
                      <Button
                        key={row.id}
                        appearance="subtle"
                        className="workbench-recall-row"
                        onClick={() => openEvidence(row)}
                      >
                        <span className="workbench-recall-row-title">
                          {row.title ?? t('workbench.recall.undisclosed')}
                        </span>
                        <Badge appearance="outline" size="small">
                          {t(`workbench.recall.state.${row.state}`)}
                        </Badge>
                        <span className="workbench-recall-row-meta">
                          <span>{row.domain}</span>
                          {row.revision && (
                            <span>
                              {t('workbench.recall.revision', { revision: row.revision })}
                            </span>
                          )}
                          {row.range && (
                            <span>
                              {t('workbench.recall.lines', {
                                start: row.range.startLine,
                                end: row.range.endLine,
                              })}
                            </span>
                          )}
                        </span>
                        <span className="workbench-recall-row-preview">{row.reason}</span>
                        {row.fragment && (
                          <span className="workbench-recall-row-preview">
                            {row.fragment.slice(0, 240)}
                          </span>
                        )}
                      </Button>
                    ))}
                  </div>
                  {rows.length === 0 &&
                    ((mode === 'context' && report) || (mode === 'query' && result)) && (
                      <PanelEmpty
                        decorated={false}
                        title={t('workbench.recall.empty')}
                        description={t('workbench.recall.emptyHint')}
                      />
                    )}
                </>
              )}
              {mode === 'query' && result?.text && (
                <pre className="workbench-recall-text">{result.text}</pre>
              )}
              {notes.length > 0 && (
                <Collapsible
                  className="wb-collapsible"
                  headerClassName="wb-collapsible-trigger"
                  bodyClassName="wb-collapsible-body"
                  header={t('workbench.recall.notes')}
                >
                  <ul>
                    {notes.map((note, index) => (
                      <li key={index}>{note}</li>
                    ))}
                  </ul>
                </Collapsible>
              )}
            </>
          )}
        </PanelBody>
      </PanelShell>
    </aside>
  );
}
