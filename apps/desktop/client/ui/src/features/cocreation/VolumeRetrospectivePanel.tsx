import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Badge,
  Button,
  Divider,
  Field,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Select,
  Textarea,
} from '../../shared/components/fluent';
import { PanelBody, PanelHeader, PanelShell } from '../../shared/components/panel';
import {
  AppDrawer,
  EmptyState,
  LoadingState,
  MarkdownView,
  showAppToast,
} from '../../shared/components/shells';
import {
  auditChapterPov,
  buildVolumeRetrospective,
  getNextVolumeOpeningContext,
  getVolumeRetrospective,
  hasVolumeRetrospectiveNotesBridge,
  hasVolumeRetrospectiveReadBridge,
  hasWorldContinuityBridge,
  updateVolumeRetrospectiveNotes,
  type AuditChapterPovIpcResult,
  type NextVolumeOpeningContextDto,
  type VolumeRetrospectiveRecordDto,
} from '../../shared/api/cocreationKernel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { canonicalProjectKey } from '../../shared/store/canonicalProjectPath';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { localizeCocreationError, parseRetrospectivePayload } from './helpers';
import './cocreation.css';

interface VolumePhaseOption {
  readonly volumeId: string;
  readonly volumeIndex: number;
  readonly title: string;
  readonly startChapter: number;
  readonly endChapter: number;
}

function parseLinesInput(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function extractNoteList(
  payload: Record<string, unknown> | undefined | null,
  key: string,
): string[] {
  const raw = payload?.[key];
  return Array.isArray(raw)
    ? raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];
}

export interface VolumeRetrospectivePanelProps {
  projectPath?: string;
  projectId?: string;
  sessionId?: string;
  currentChapterId?: string | null;
  currentChapterText?: string;
  readOnly?: boolean;
  /** Suppresses duplicate inner PanelHeader when hosted inside AppDrawer. */
  embedded?: boolean;
}

export function VolumeRetrospectivePanel({
  projectPath: explicitProjectPath,
  projectId: explicitProjectId,
  sessionId: explicitSessionId,
  currentChapterId = null,
  currentChapterText = '',
  readOnly = false,
  embedded = false,
}: VolumeRetrospectivePanelProps) {
  const storeLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const storeProjectPath = useAppStore((s) => s.currentProject?.path ?? '');
  const storeProjectId = useAppStore((s) => s.currentProject?.projectId ?? undefined);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const rawOutline = useAppStore((s) => s.creativeFields.outline) as
    | { phases?: Array<{ id?: string; title?: string; estimated_chapters?: number }> }
    | undefined;
  const { t } = useI18n(storeLocale);

  const projectPath = explicitProjectPath ?? storeProjectPath;
  const projectId = explicitProjectId ?? storeProjectId;
  // Strictly preserve author-direct GUI semantics: only bind `sessionId` when explicitly provided.
  const sessionId = explicitSessionId;
  const bridgeReady = hasWorldContinuityBridge();
  const chapterOrder = useMemo(() => novelChapters.map((c) => c.id), [novelChapters]);

  const volumeOptions = useMemo<VolumePhaseOption[]>(() => {
    const phases = Array.isArray(rawOutline?.phases) ? rawOutline.phases : [];
    const totalChapters = Math.max(1, novelChapters.length);
    let cursor = 1;
    return phases.map((phase, idx) => {
      const est =
        typeof phase.estimated_chapters === 'number' && phase.estimated_chapters > 0
          ? Math.floor(phase.estimated_chapters)
          : 0;
      const startChapter = est > 0 ? cursor : 1;
      const endChapter = est > 0 ? cursor + est - 1 : totalChapters;
      if (est > 0) cursor += est;
      const volumeId =
        typeof phase.id === 'string' && phase.id.trim() ? phase.id.trim() : `vol-${idx + 1}`;
      return {
        volumeId,
        volumeIndex: idx + 1,
        title: typeof phase.title === 'string' ? phase.title.trim() : '',
        startChapter,
        endChapter,
      };
    });
  }, [novelChapters.length, rawOutline?.phases]);

  const [selectedPhaseId, setSelectedPhaseId] = useState<string>(
    () => volumeOptions[0]?.volumeId ?? '',
  );
  const [volumeIndex, setVolumeIndex] = useState<string>(() =>
    String(volumeOptions[0]?.volumeIndex ?? 1),
  );
  const [volumeTitle, setVolumeTitle] = useState<string>(() => volumeOptions[0]?.title ?? '');
  const [startChapter, setStartChapter] = useState<string>(() =>
    String(volumeOptions[0]?.startChapter ?? 1),
  );
  const [endChapter, setEndChapter] = useState<string>(() =>
    String(volumeOptions[0]?.endChapter ?? Math.max(1, novelChapters.length)),
  );
  const [authorHighlightsText, setAuthorHighlightsText] = useState('');
  const [nextVolumeMandatesText, setNextVolumeMandatesText] = useState('');

  const [building, setBuilding] = useState(false);
  const [savingNotes, setSavingNotes] = useState(false);
  const [loadingRecord, setLoadingRecord] = useState(false);
  const [loadingOpening, setLoadingOpening] = useState(false);
  const [record, setRecord] = useState<VolumeRetrospectiveRecordDto | null>(null);
  const [openingCtx, setOpeningCtx] = useState<NextVolumeOpeningContextDto | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Built-in 4-Verb POV Omniscient Leak Audit
  const [povCharacter, setPovCharacter] = useState('');
  const [povKnowledgeKey, setPovKnowledgeKey] = useState('');
  const [povQuote, setPovQuote] = useState('');
  const [povSampleText, setPovSampleText] = useState(currentChapterText);
  const [auditingPov, setAuditingPov] = useState(false);
  const [povResult, setPovResult] = useState<AuditChapterPovIpcResult | null>(null);

  const activeProjectPathRef = useRef(projectPath);
  activeProjectPathRef.current = projectPath;
  const prevProjectKeyRef = useRef<string | null>(canonicalProjectKey(projectPath));
  const fetchSeqRef = useRef(0);

  const selectedOption = useMemo(
    () => volumeOptions.find((opt) => opt.volumeId === selectedPhaseId) ?? volumeOptions[0] ?? null,
    [selectedPhaseId, volumeOptions],
  );
  const effectiveVolumeId = useMemo(() => {
    if (selectedOption) return selectedOption.volumeId;
    const idx = Math.max(1, Number.parseInt(volumeIndex, 10) || 1);
    return `vol-${idx}`;
  }, [selectedOption, volumeIndex]);

  const applyRecordToNotes = useCallback((nextRecord: VolumeRetrospectiveRecordDto | null) => {
    setRecord(nextRecord);
    if (!nextRecord) {
      setAuthorHighlightsText('');
      setNextVolumeMandatesText('');
      return;
    }
    setAuthorHighlightsText(extractNoteList(nextRecord.payload, 'authorHighlights').join('\n'));
    setNextVolumeMandatesText(extractNoteList(nextRecord.payload, 'nextVolumeMandates').join('\n'));
  }, []);

  useEffect(() => {
    const nextKey = canonicalProjectKey(projectPath);
    if (nextKey !== prevProjectKeyRef.current) {
      prevProjectKeyRef.current = nextKey;
      fetchSeqRef.current += 1;
      setRecord(null);
      setOpeningCtx(null);
      setError(null);
      setPovResult(null);
      setAuthorHighlightsText('');
      setNextVolumeMandatesText('');
      const first = volumeOptions[0] ?? null;
      setSelectedPhaseId(first?.volumeId ?? '');
      setVolumeIndex(String(first?.volumeIndex ?? 1));
      setVolumeTitle(first?.title ?? '');
      setStartChapter(String(first?.startChapter ?? 1));
      setEndChapter(String(first?.endChapter ?? Math.max(1, novelChapters.length)));
    }
  }, [novelChapters.length, projectPath, volumeOptions]);

  useEffect(() => {
    if (volumeOptions.length === 0) return;
    if (!volumeOptions.some((opt) => opt.volumeId === selectedPhaseId)) {
      const first = volumeOptions[0]!;
      setSelectedPhaseId(first.volumeId);
      setVolumeIndex(String(first.volumeIndex));
      setVolumeTitle(first.title);
      setStartChapter(String(first.startChapter));
      setEndChapter(String(first.endChapter));
    }
  }, [selectedPhaseId, volumeOptions]);

  useEffect(() => {
    if (!projectPath || !bridgeReady || !hasVolumeRetrospectiveReadBridge() || !effectiveVolumeId) {
      return;
    }
    const seq = ++fetchSeqRef.current;
    const capturedPath = projectPath;
    setLoadingRecord(true);
    void getVolumeRetrospective({
      projectPath: capturedPath,
      projectId,
      volumeId: effectiveVolumeId,
      targetChapterId: currentChapterId,
    })
      .then((loaded) => {
        if (
          seq !== fetchSeqRef.current ||
          !sameProjectPath(activeProjectPathRef.current, capturedPath)
        )
          return;
        applyRecordToNotes(loaded);
      })
      .catch(() => {
        if (
          seq !== fetchSeqRef.current ||
          !sameProjectPath(activeProjectPathRef.current, capturedPath)
        )
          return;
        applyRecordToNotes(null);
      })
      .finally(() => {
        if (
          seq === fetchSeqRef.current &&
          sameProjectPath(activeProjectPathRef.current, capturedPath)
        ) {
          setLoadingRecord(false);
        }
      });
  }, [
    applyRecordToNotes,
    bridgeReady,
    currentChapterId,
    effectiveVolumeId,
    projectId,
    projectPath,
  ]);

  const handleSelectVolumeOption = useCallback(
    (nextVolumeId: string) => {
      setSelectedPhaseId(nextVolumeId);
      const opt = volumeOptions.find((item) => item.volumeId === nextVolumeId);
      if (!opt) return;
      setVolumeIndex(String(opt.volumeIndex));
      setVolumeTitle(opt.title);
      setStartChapter(String(opt.startChapter));
      setEndChapter(String(opt.endChapter));
    },
    [volumeOptions],
  );

  const parsedPayload = useMemo(
    () => (record ? parseRetrospectivePayload(record.payload) : null),
    [record],
  );

  const handleBuildRetro = useCallback(async () => {
    if (!projectPath || !hasWorldContinuityBridge() || readOnly) return;
    const capturedPath = projectPath;
    setBuilding(true);
    setError(null);
    try {
      const idx = selectedOption?.volumeIndex ?? Math.max(1, Number.parseInt(volumeIndex, 10) || 1);
      const start = Math.max(1, Number.parseInt(startChapter, 10) || 1);
      const end = Math.max(start, Number.parseInt(endChapter, 10) || start);
      const highlights = parseLinesInput(authorHighlightsText);
      const mandates = parseLinesInput(nextVolumeMandatesText);
      const res = await buildVolumeRetrospective({
        projectPath: capturedPath,
        projectId,
        ...(sessionId ? { sessionId } : {}),
        volumeId: effectiveVolumeId,
        volumeIndex: idx,
        volumeTitle: volumeTitle.trim() || undefined,
        startChapterOrder: start,
        endChapterOrder: end,
        chapterOrder,
        ...(highlights.length > 0 ? { authorHighlights: highlights } : {}),
        ...(mandates.length > 0 ? { nextVolumeMandates: mandates } : {}),
        targetChapterId: currentChapterId,
      });
      if (!sameProjectPath(activeProjectPathRef.current, capturedPath)) return;
      applyRecordToNotes(res);
      showAppToast({ level: 'success', message: t('cocreation.retro.toast.built') });
    } catch (err) {
      if (!sameProjectPath(activeProjectPathRef.current, capturedPath)) return;
      const msg = localizeCocreationError(err, t, 'cocreation.common.actionFailed');
      setError(msg);
      showAppToast({ level: 'error', message: msg });
    } finally {
      if (sameProjectPath(activeProjectPathRef.current, capturedPath)) setBuilding(false);
    }
  }, [
    applyRecordToNotes,
    authorHighlightsText,
    chapterOrder,
    currentChapterId,
    effectiveVolumeId,
    endChapter,
    nextVolumeMandatesText,
    projectId,
    projectPath,
    readOnly,
    selectedOption?.volumeIndex,
    sessionId,
    startChapter,
    t,
    volumeIndex,
    volumeTitle,
  ]);

  const handleSaveNotes = useCallback(async () => {
    if (!projectPath || !record || readOnly || !hasVolumeRetrospectiveNotesBridge()) return;
    const capturedPath = projectPath;
    setSavingNotes(true);
    setError(null);
    try {
      const updated = await updateVolumeRetrospectiveNotes({
        projectPath: capturedPath,
        projectId,
        ...(sessionId ? { sessionId } : {}),
        volumeId: record.volumeId || effectiveVolumeId,
        authorHighlights: parseLinesInput(authorHighlightsText),
        nextVolumeMandates: parseLinesInput(nextVolumeMandatesText),
        targetChapterId: currentChapterId,
      });
      if (!sameProjectPath(activeProjectPathRef.current, capturedPath)) return;
      if (updated) applyRecordToNotes(updated);
      showAppToast({ level: 'success', message: t('cocreation.retro.toast.built') });
    } catch (err) {
      if (!sameProjectPath(activeProjectPathRef.current, capturedPath)) return;
      const msg = localizeCocreationError(err, t, 'cocreation.common.actionFailed');
      setError(msg);
      showAppToast({ level: 'error', message: msg });
    } finally {
      if (sameProjectPath(activeProjectPathRef.current, capturedPath)) setSavingNotes(false);
    }
  }, [
    applyRecordToNotes,
    authorHighlightsText,
    currentChapterId,
    effectiveVolumeId,
    nextVolumeMandatesText,
    projectId,
    projectPath,
    readOnly,
    record,
    sessionId,
    t,
  ]);

  const handleLoadNextOpening = useCallback(async () => {
    if (!projectPath || !hasWorldContinuityBridge()) return;
    const capturedPath = projectPath;
    setLoadingOpening(true);
    setError(null);
    try {
      const baseIdx = selectedOption?.volumeIndex ?? (Number.parseInt(volumeIndex, 10) || 1);
      const ctx = await getNextVolumeOpeningContext({
        projectPath: capturedPath,
        projectId,
        nextVolumeIndex: Math.max(1, baseIdx + 1),
        targetChapterId: currentChapterId,
      });
      if (!sameProjectPath(activeProjectPathRef.current, capturedPath)) return;
      setOpeningCtx(ctx);
      if (!ctx)
        showAppToast({ level: 'info', message: t('cocreation.retro.toast.noOpeningContext') });
    } catch (err) {
      if (!sameProjectPath(activeProjectPathRef.current, capturedPath)) return;
      setError(localizeCocreationError(err, t, 'cocreation.common.loadFailed'));
    } finally {
      if (sameProjectPath(activeProjectPathRef.current, capturedPath)) setLoadingOpening(false);
    }
  }, [currentChapterId, projectId, projectPath, selectedOption?.volumeIndex, t, volumeIndex]);

  const handleAuditPov = useCallback(async () => {
    if (!projectPath || !hasWorldContinuityBridge()) return;
    const capturedPath = projectPath;
    setAuditingPov(true);
    setError(null);
    try {
      const effectiveText = povSampleText.trim() || currentChapterText;
      const claims =
        povCharacter.trim() && povKnowledgeKey.trim()
          ? [
              {
                characterId: povCharacter.trim().toLowerCase().replace(/\s+/g, '_'),
                characterName: povCharacter.trim(),
                knowledgeKey: povKnowledgeKey.trim(),
                quote: povQuote.trim() || effectiveText.slice(0, 120),
              },
            ]
          : [];
      const res = await auditChapterPov({
        projectPath: capturedPath,
        projectId,
        chapterOrder,
        atChapterId: currentChapterId ?? undefined,
        chapterText: effectiveText,
        claims,
        targetChapterId: currentChapterId,
      });
      if (!sameProjectPath(activeProjectPathRef.current, capturedPath)) return;
      setPovResult(res);
    } catch (err) {
      if (!sameProjectPath(activeProjectPathRef.current, capturedPath)) return;
      setError(localizeCocreationError(err, t, 'cocreation.common.actionFailed'));
    } finally {
      if (sameProjectPath(activeProjectPathRef.current, capturedPath)) setAuditingPov(false);
    }
  }, [
    chapterOrder,
    currentChapterId,
    currentChapterText,
    povCharacter,
    povKnowledgeKey,
    povQuote,
    povSampleText,
    projectId,
    projectPath,
    t,
  ]);

  const pacingSummaryText = useMemo(() => {
    if (!parsedPayload) return '';
    if (parsedPayload.pacing.pacingCode === 'volume.retrospective.pacing.summary') {
      return t('cocreation.retro.pacing.summary', parsedPayload.pacing.pacingParams);
    }
    return t('cocreation.retro.pacing.empty');
  }, [parsedPayload, t]);

  const canSaveNotes = Boolean(!readOnly && record && hasVolumeRetrospectiveNotesBridge());

  return (
    <PanelShell
      surface={embedded ? 'chrome' : 'layer'}
      fill={false}
      className={embedded ? 'cc-retro-panel cc-retro-panel--embedded' : 'cc-retro-panel'}
      data-testid="cocreation-volume-retrospective-panel"
    >
      {!embedded && (
        <PanelHeader
          icon={<FluentIcon name="book" />}
          title={t('cocreation.retro.title')}
          subtitle={t('cocreation.retro.subtitle')}
        />
      )}
      <PanelBody>
        <div className="cc-stack">
          {error && (
            <MessageBar intent="error" layout="multiline" role="alert">
              <MessageBarBody>{error}</MessageBarBody>
            </MessageBar>
          )}

          {!bridgeReady || !projectPath ? (
            <EmptyState
              iconName="book"
              decorated={false}
              title={t('cocreation.common.bridgeUnavailableTitle')}
              description={t('cocreation.common.bridgeUnavailableDesc')}
            />
          ) : (
            <>
              <section className="cc-surface-card cc-surface-card--opaque">
                <div className="cc-field-grid">
                  <Field label={t('cocreation.retro.field.volumeIndex')}>
                    {volumeOptions.length > 0 ? (
                      <Select
                        value={selectedOption?.volumeId ?? ''}
                        data-testid="retro-volume-select"
                        onChange={(_, data) => handleSelectVolumeOption(data.value)}
                      >
                        {volumeOptions.map((opt) => (
                          <option key={opt.volumeId} value={opt.volumeId}>
                            {opt.title
                              ? `${opt.volumeIndex}. ${opt.title}`
                              : `#${opt.volumeIndex} (${opt.volumeId})`}
                          </option>
                        ))}
                      </Select>
                    ) : (
                      <Input
                        type="number"
                        min={1}
                        value={volumeIndex}
                        onChange={(_, data) => setVolumeIndex(data.value)}
                      />
                    )}
                  </Field>
                  <Field label={t('cocreation.retro.field.volumeTitle')}>
                    <Input
                      value={volumeTitle}
                      placeholder={t('cocreation.retro.field.volumeTitlePlaceholder')}
                      onChange={(_, data) => setVolumeTitle(data.value)}
                    />
                  </Field>
                  <Field label={t('cocreation.retro.field.startChapter')}>
                    <Input
                      type="number"
                      min={1}
                      value={startChapter}
                      onChange={(_, data) => setStartChapter(data.value)}
                    />
                  </Field>
                  <Field label={t('cocreation.retro.field.endChapter')}>
                    <Input
                      type="number"
                      min={1}
                      value={endChapter}
                      onChange={(_, data) => setEndChapter(data.value)}
                    />
                  </Field>
                </div>
                <div className="cc-row cc-row--wrap">
                  {!readOnly && (
                    <Button
                      size="small"
                      appearance="primary"
                      icon={<FluentIcon name="sparkle" />}
                      disabled={building}
                      data-testid="retro-build-btn"
                      onClick={() => void handleBuildRetro()}
                    >
                      {building
                        ? t('cocreation.common.loading')
                        : t('cocreation.retro.buildButton')}
                    </Button>
                  )}
                  <Button
                    size="small"
                    appearance="secondary"
                    icon={<FluentIcon name="openInNew" />}
                    disabled={loadingOpening}
                    data-testid="retro-next-opening-btn"
                    onClick={() => void handleLoadNextOpening()}
                  >
                    {t('cocreation.retro.loadNextOpening')}
                  </Button>
                </div>
              </section>

              {(building || loadingRecord) && (
                <LoadingState variant="skeleton" rows={3} label={t('cocreation.common.loading')} />
              )}

              {parsedPayload && record && (
                <div className="cc-stack" data-testid="retro-report-body">
                  <div className="cc-kpi-grid">
                    <div className="cc-kpi-tile">
                      <span className="cc-kpi-label">{t('cocreation.retro.kpi.fulfillment')}</span>
                      <span className="cc-kpi-value cc-kpi-value--success">
                        {Math.round(parsedPayload.promiseFulfillment.fulfillmentRate * 100)}%
                      </span>
                    </div>
                    <div className="cc-kpi-tile">
                      <span className="cc-kpi-label">{t('cocreation.retro.kpi.unresolved')}</span>
                      <span className="cc-kpi-value cc-kpi-value--warning">
                        {parsedPayload.unresolvedForeshadows.length}
                      </span>
                    </div>
                    <div className="cc-kpi-tile">
                      <span className="cc-kpi-label">{t('cocreation.retro.kpi.infoGaps')}</span>
                      <span className="cc-kpi-value cc-kpi-value--accent">
                        {parsedPayload.unresolvedInfoGaps.length}
                      </span>
                    </div>
                    <div className="cc-kpi-tile">
                      <span className="cc-kpi-label">{t('cocreation.retro.kpi.growthCount')}</span>
                      <span className="cc-kpi-value">{parsedPayload.characterGrowth.length}</span>
                    </div>
                  </div>

                  <section className="cc-surface-card">
                    <h3 className="cc-section-title">
                      <FluentIcon name="dataUsage" />
                      {t('cocreation.retro.pacingTitle')}
                    </h3>
                    <p className="cc-muted">{pacingSummaryText}</p>
                  </section>

                  {parsedPayload.characterGrowth.length > 0 && (
                    <section className="cc-surface-card">
                      <h3 className="cc-section-title">
                        <FluentIcon name="people" />
                        {t('cocreation.retro.growthTitle')}
                      </h3>
                      <div className="cc-stack cc-stack--tight">
                        {parsedPayload.characterGrowth.map((g, idx) => (
                          <div key={`${g.subjectKey}-${idx}`} className="cc-growth-row">
                            <strong>{g.subjectName}</strong>
                            <span>
                              {g.predicate}: {g.fromValue ?? '-'} → {g.toValue}
                            </span>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {parsedPayload.unresolvedForeshadows.length > 0 && (
                    <section className="cc-surface-card">
                      <h3 className="cc-section-title">
                        <FluentIcon name="pin" />
                        {t('cocreation.retro.unresolvedListTitle')}
                      </h3>
                      <div className="cc-chip-list">
                        {parsedPayload.unresolvedForeshadows.map((item) => (
                          <Badge key={item.itemId} size="small" appearance="tint" color="warning">
                            {item.title}
                          </Badge>
                        ))}
                      </div>
                    </section>
                  )}

                  <section
                    className="cc-surface-card cc-surface-card--opaque"
                    data-testid="retro-notes-editor"
                  >
                    <div className="cc-section-header">
                      <h3 className="cc-section-title">
                        <FluentIcon name="edit" />
                        {t('cocreation.style.authorNoteLabel')}
                      </h3>
                      {canSaveNotes && (
                        <Button
                          size="small"
                          appearance="primary"
                          icon={<FluentIcon name="save" />}
                          disabled={savingNotes}
                          data-testid="retro-save-notes-btn"
                          onClick={() => void handleSaveNotes()}
                        >
                          {savingNotes
                            ? t('cocreation.common.saving')
                            : t('cocreation.common.save')}
                        </Button>
                      )}
                    </div>
                    <div className="cc-field-grid">
                      <Field label={t('cocreation.style.authorNoteLabel')}>
                        <Textarea
                          rows={3}
                          readOnly={readOnly}
                          value={authorHighlightsText}
                          data-testid="retro-author-highlights-input"
                          onChange={(_, data) => setAuthorHighlightsText(data.value)}
                        />
                      </Field>
                      <Field label={t('cocreation.retro.handoffTitle')}>
                        <Textarea
                          rows={3}
                          readOnly={readOnly}
                          value={nextVolumeMandatesText}
                          data-testid="retro-next-mandates-input"
                          onChange={(_, data) => setNextVolumeMandatesText(data.value)}
                        />
                      </Field>
                    </div>
                  </section>

                  {record.handoffPrompt && (
                    <section className="cc-surface-card cc-surface-card--opaque">
                      <h3 className="cc-section-title">
                        <FluentIcon name="documentText" />
                        {t('cocreation.retro.handoffTitle')}
                      </h3>
                      <div className="cc-scroll-box">
                        <MarkdownView content={record.handoffPrompt} compact />
                      </div>
                    </section>
                  )}
                </div>
              )}

              {openingCtx && (
                <section
                  className="cc-surface-card cc-surface-card--highlight"
                  data-testid="retro-next-opening-card"
                >
                  <div className="cc-section-header">
                    <h3 className="cc-section-title">
                      <FluentIcon name="openInNew" />
                      {t('cocreation.retro.nextOpeningTitle', {
                        volume: openingCtx.targetVolumeIndex,
                      })}
                    </h3>
                    <Badge size="small" appearance="tint" color="informative">
                      {t('cocreation.retro.carryOverCount', {
                        count:
                          openingCtx.carryOverForeshadowIds.length +
                          openingCtx.carryOverInfoGapIds.length,
                      })}
                    </Badge>
                  </div>
                  <div className="cc-scroll-box">
                    <MarkdownView content={openingCtx.handoffPrompt} compact />
                  </div>
                </section>
              )}

              <Divider />

              <section
                className="cc-surface-card cc-surface-card--opaque"
                data-testid="retro-pov-audit-section"
              >
                <div className="cc-section-header">
                  <h3 className="cc-section-title">
                    <FluentIcon name="shield" />
                    {t('cocreation.pov.title')}
                  </h3>
                  <Button
                    size="small"
                    appearance="secondary"
                    icon={<FluentIcon name="shield" />}
                    disabled={auditingPov}
                    data-testid="retro-pov-audit-btn"
                    onClick={() => void handleAuditPov()}
                  >
                    {auditingPov ? t('cocreation.common.loading') : t('cocreation.pov.runButton')}
                  </Button>
                </div>
                <p className="cc-muted">{t('cocreation.pov.subtitle')}</p>

                <div className="cc-field-grid">
                  <Field label={t('cocreation.pov.characterLabel')}>
                    <Input
                      value={povCharacter}
                      placeholder={t('cocreation.pov.characterPlaceholder')}
                      data-testid="pov-character-input"
                      onChange={(_, data) => setPovCharacter(data.value)}
                    />
                  </Field>
                  <Field label={t('cocreation.pov.knowledgeKeyLabel')}>
                    <Input
                      value={povKnowledgeKey}
                      placeholder={t('cocreation.pov.knowledgeKeyPlaceholder')}
                      data-testid="pov-knowledge-input"
                      onChange={(_, data) => setPovKnowledgeKey(data.value)}
                    />
                  </Field>
                </div>
                <Field label={t('cocreation.pov.quoteLabel')}>
                  <Textarea
                    rows={2}
                    value={povQuote}
                    placeholder={t('cocreation.pov.quotePlaceholder')}
                    onChange={(_, data) => setPovQuote(data.value)}
                  />
                </Field>
                {!currentChapterText && (
                  <Field label={t('cocreation.pov.chapterTextLabel')}>
                    <Textarea
                      rows={2}
                      value={povSampleText}
                      placeholder={t('cocreation.pov.chapterTextPlaceholder')}
                      onChange={(_, data) => setPovSampleText(data.value)}
                    />
                  </Field>
                )}

                {povResult && (
                  <div className="cc-stack cc-stack--tight" data-testid="retro-pov-audit-result">
                    <MessageBar intent={povResult.ok ? 'success' : 'error'} layout="multiline">
                      <MessageBarBody>
                        <MessageBarTitle>
                          {povResult.ok
                            ? t('cocreation.pov.passTitle')
                            : t('cocreation.pov.leakTitle', { count: povResult.findings.length })}
                        </MessageBarTitle>
                        {t('cocreation.pov.checkedSummary', {
                          checked: povResult.checkedClaims,
                          skipped: povResult.skippedUnverifiedQuotes,
                        })}
                      </MessageBarBody>
                    </MessageBar>

                    {povResult.findings.map((finding, idx) => (
                      <article key={`${finding.characterId}-${idx}`} className="cc-pov-finding">
                        <div className="cc-row cc-row--between cc-row--wrap">
                          <strong>{finding.characterName}</strong>
                          <Badge size="small" appearance="tint" color="danger">
                            {t(`cocreation.pov.leakType.${finding.leakType}`)}
                          </Badge>
                        </div>
                        <p className="cc-diff-text">{finding.reason}</p>
                        {finding.suggestion && <p className="cc-muted">{finding.suggestion}</p>}
                      </article>
                    ))}

                    {povResult.boundaryContext && (
                      <div className="cc-scroll-box">
                        <MarkdownView content={povResult.boundaryContext} compact />
                      </div>
                    )}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </PanelBody>
    </PanelShell>
  );
}

export interface VolumeRetrospectiveDrawerProps extends VolumeRetrospectivePanelProps {
  open: boolean;
  onClose: () => void;
}

export function VolumeRetrospectiveDrawer({
  open,
  onClose,
  ...panelProps
}: VolumeRetrospectiveDrawerProps) {
  const storeLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(storeLocale);

  return (
    <AppDrawer
      modalId="cocreation-volume-retrospective-drawer"
      open={open}
      onClose={onClose}
      size="xl"
      iconName="book"
      title={t('cocreation.retro.title')}
      subtitle={t('cocreation.retro.subtitle')}
      data-testid="cocreation-volume-retrospective-drawer"
    >
      <VolumeRetrospectivePanel {...panelProps} embedded />
    </AppDrawer>
  );
}

export default VolumeRetrospectiveDrawer;
