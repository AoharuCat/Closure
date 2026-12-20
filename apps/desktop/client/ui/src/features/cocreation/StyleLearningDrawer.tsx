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
  Tab,
  TabList,
  Textarea,
} from '../../shared/components/fluent';
import {
  AppDrawer,
  EmptyState,
  LoadingState,
  MarkdownView,
  requestConfirm,
  showAppToast,
} from '../../shared/components/shells';
import { ContentTransition } from '../../shared/components/motion';
import {
  getStyleProfile,
  hasStyleLearningBridge,
  listStyleSamples,
  recordStyleDiff,
  reviewStyleSample,
  type AggregatedStyleProfileDto,
  type StylePairReviewStatusDto,
  type StyleRevisionPairDto,
} from '../../shared/api/cocreationKernel';
import { useModelReadiness } from '../../shared/hooks/useModelReadiness';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { canonicalProjectKey } from '../../shared/store/canonicalProjectPath';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { computeHighlightDiff, localizeCocreationError, localizeStyleTrait } from './helpers';
import './cocreation.css';

export interface StyleLearningDrawerProps {
  open: boolean;
  onClose: () => void;
  projectPath?: string;
  sessionId?: string;
  chapterId?: string | null;
  chapterTitle?: string;
  readOnly?: boolean;
}

type StatusFilter = 'all' | StylePairReviewStatusDto;

const STATUS_BADGE_COLOR: Record<StylePairReviewStatusDto, 'warning' | 'success' | 'subtle'> = {
  pending: 'warning',
  approved: 'success',
  rejected: 'subtle',
};

export function StyleLearningDrawer({
  open,
  onClose,
  projectPath: explicitProjectPath,
  sessionId: explicitSessionId,
  chapterId = null,
  chapterTitle: defaultChapterTitle = '',
  readOnly = false,
}: StyleLearningDrawerProps) {
  const storeLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const storeProjectPath = useAppStore((s) => s.currentProject?.path ?? '');
  const openSettingsSection = useAppStore((s) => s.openSettingsSection);
  const { t } = useI18n(storeLocale);
  const readiness = useModelReadiness({ observeLocalLlama: false });

  const projectPath = explicitProjectPath ?? storeProjectPath;
  // Strictly preserve author-direct GUI semantics: only bind `sessionId` when explicitly provided.
  const sessionId = explicitSessionId;
  const bridgeReady = hasStyleLearningBridge();

  const [filter, setFilter] = useState<StatusFilter>('all');
  const [pairs, setPairs] = useState<readonly StyleRevisionPairDto[]>([]);
  const [profile, setProfile] = useState<AggregatedStyleProfileDto | null>(null);
  const [fewShotPrompt, setFewShotPrompt] = useState('');
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showPrompt, setShowPrompt] = useState(false);

  const [showRecordForm, setShowRecordForm] = useState(false);
  const [draftTitle, setDraftTitle] = useState(defaultChapterTitle);
  const [beforeText, setBeforeText] = useState('');
  const [afterText, setAfterText] = useState('');
  const [authorNote, setAuthorNote] = useState('');
  const [recording, setRecording] = useState(false);
  const wasOpenRef = useRef(false);
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const scopeEpochRef = useRef(0);
  const skipNextLoadForFilterResetRef = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  const activeProjectPathRef = useRef(projectPath);
  activeProjectPathRef.current = projectPath;
  const activeSessionIdRef = useRef(sessionId);
  activeSessionIdRef.current = sessionId;
  const activeChapterIdRef = useRef(chapterId);
  activeChapterIdRef.current = chapterId;

  const scopeKey = `${canonicalProjectKey(projectPath) ?? ''}\0${sessionId ?? ''}`;
  const prevScopeKeyRef = useRef(scopeKey);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      scopeEpochRef.current += 1;
    };
  }, []);

  const resetDrawerState = useCallback((nextDraftTitle: string, skipSameRenderLoad: boolean) => {
    scopeEpochRef.current += 1;
    reqSeqRef.current += 1;
    skipNextLoadForFilterResetRef.current = skipSameRenderLoad;
    setFilter('all');
    setPairs([]);
    setProfile(null);
    setFewShotPrompt('');
    setLoading(false);
    setBusyId(null);
    setError(null);
    setShowPrompt(false);
    setShowRecordForm(false);
    setDraftTitle(nextDraftTitle);
    setBeforeText('');
    setAfterText('');
    setAuthorNote('');
    setRecording(false);
  }, []);

  useEffect(() => {
    const scopeChanged = scopeKey !== prevScopeKeyRef.current;
    const justOpened = open && !wasOpenRef.current;
    const justClosed = !open && wasOpenRef.current;
    prevScopeKeyRef.current = scopeKey;
    wasOpenRef.current = open;

    if (scopeChanged || justClosed) {
      const willTriggerFilterRerender = Boolean(
        open && projectPath && hasStyleLearningBridge() && filter !== 'all',
      );
      resetDrawerState(defaultChapterTitle, willTriggerFilterRerender);
      return;
    }

    if (justOpened) {
      setDraftTitle(defaultChapterTitle);
      setError(null);
    }
  }, [defaultChapterTitle, filter, open, projectPath, resetDrawerState, scopeKey]);

  const loadData = useCallback(async () => {
    if (!projectPath || !hasStyleLearningBridge()) return;
    const reqSeq = ++reqSeqRef.current;
    const capturedScopeEpoch = scopeEpochRef.current;
    const capturedPath = projectPath;
    const capturedSessionId = sessionId;
    const capturedChapterId = chapterId;
    const startedWithStoreProject = Boolean(useAppStore.getState().currentProject?.path);
    const isStillCurrent = () =>
      mountedRef.current &&
      openRef.current &&
      reqSeq === reqSeqRef.current &&
      capturedScopeEpoch === scopeEpochRef.current &&
      sameProjectPath(activeProjectPathRef.current, capturedPath) &&
      activeSessionIdRef.current === capturedSessionId &&
      activeChapterIdRef.current === capturedChapterId &&
      (!startedWithStoreProject ||
        explicitProjectPath !== undefined ||
        sameProjectPath(useAppStore.getState().currentProject?.path, capturedPath));

    setLoading(true);
    setError(null);
    try {
      const [samplesRes, profileRes] = await Promise.all([
        listStyleSamples({
          projectPath: capturedPath,
          ...(filter !== 'all' ? { status: filter } : {}),
          targetChapterId: capturedChapterId,
        }),
        getStyleProfile({
          projectPath: capturedPath,
          targetChapterId: capturedChapterId,
          limit: 3,
          includePending: false,
        }),
      ]);
      if (!isStillCurrent()) return;
      setPairs(samplesRes.pairs);
      setProfile(profileRes.profile);
      setFewShotPrompt(profileRes.fewShotPrompt);
    } catch (err) {
      if (!isStillCurrent()) return;
      setError(localizeCocreationError(err, t, 'cocreation.common.loadFailed'));
    } finally {
      if (isStillCurrent()) {
        setLoading(false);
      }
    }
  }, [chapterId, explicitProjectPath, filter, projectPath, sessionId, t]);

  useEffect(() => {
    if (skipNextLoadForFilterResetRef.current) {
      skipNextLoadForFilterResetRef.current = false;
      return;
    }
    if (open) {
      void loadData();
    }
  }, [loadData, open]);

  const handleReview = useCallback(
    async (id: string, action: 'approve' | 'reject' | 'delete') => {
      if (!projectPath || readOnly) return;
      const capturedScopeEpoch = scopeEpochRef.current;
      const capturedPath = projectPath;
      const capturedSessionId = sessionId;
      const capturedChapterId = chapterId;
      const capturedFilter = filter;
      const startedWithStoreProject = Boolean(useAppStore.getState().currentProject?.path);
      const isScopeStillCurrent = () =>
        mountedRef.current &&
        openRef.current &&
        capturedScopeEpoch === scopeEpochRef.current &&
        sameProjectPath(activeProjectPathRef.current, capturedPath) &&
        activeSessionIdRef.current === capturedSessionId &&
        activeChapterIdRef.current === capturedChapterId &&
        (!startedWithStoreProject ||
          explicitProjectPath !== undefined ||
          sameProjectPath(useAppStore.getState().currentProject?.path, capturedPath));

      if (action === 'delete') {
        const confirmed = await requestConfirm({
          title: t('cocreation.style.deleteConfirmTitle'),
          message: t('cocreation.style.deleteConfirmMessage'),
          confirmLabel: t('cocreation.common.delete'),
          cancelLabel: t('cocreation.common.cancel'),
          variant: 'danger',
        });
        if (!confirmed || !isScopeStillCurrent()) return;
      }

      const reqSeq = ++reqSeqRef.current;
      const isRequestStillCurrent = () => isScopeStillCurrent() && reqSeq === reqSeqRef.current;

      setBusyId(id);
      setError(null);
      try {
        const res = await reviewStyleSample({
          projectPath: capturedPath,
          ...(capturedSessionId ? { sessionId: capturedSessionId } : {}),
          targetChapterId: capturedChapterId,
          id,
          action,
        });
        if (!isScopeStillCurrent()) return;
        if (res.ok) {
          if (isRequestStillCurrent()) {
            const nextPairs =
              capturedFilter === 'all'
                ? res.pairs
                : res.pairs.filter((p) => p.status === capturedFilter);
            setPairs(nextPairs);
          }
          const nextProfile = await getStyleProfile({
            projectPath: capturedPath,
            targetChapterId: capturedChapterId,
            limit: 3,
            includePending: false,
          });
          if (!isScopeStillCurrent()) return;
          if (isRequestStillCurrent()) {
            setProfile(nextProfile.profile);
            setFewShotPrompt(nextProfile.fewShotPrompt);
          }
          showAppToast({
            level: 'success',
            message: t(`cocreation.style.toast.${action}`),
          });
        }
      } catch (err) {
        if (!isScopeStillCurrent()) return;
        const msg = localizeCocreationError(err, t, 'cocreation.common.actionFailed');
        if (isRequestStillCurrent()) {
          setError(msg);
        }
        showAppToast({ level: 'error', message: msg });
      } finally {
        if (mountedRef.current && capturedScopeEpoch === scopeEpochRef.current) {
          setBusyId((prev) => (prev === id ? null : prev));
        }
      }
    },
    [chapterId, explicitProjectPath, filter, projectPath, readOnly, sessionId, t],
  );

  const handleRecordSample = useCallback(async () => {
    if (!projectPath || readOnly) return;
    if (!beforeText.trim() || !afterText.trim()) {
      setError(t('cocreation.style.formValidationEmpty'));
      return;
    }
    const capturedScopeEpoch = scopeEpochRef.current;
    const capturedPath = projectPath;
    const capturedSessionId = sessionId;
    const capturedChapterId = chapterId;
    const startedWithStoreProject = Boolean(useAppStore.getState().currentProject?.path);
    const isScopeStillCurrent = () =>
      mountedRef.current &&
      openRef.current &&
      capturedScopeEpoch === scopeEpochRef.current &&
      sameProjectPath(activeProjectPathRef.current, capturedPath) &&
      activeSessionIdRef.current === capturedSessionId &&
      activeChapterIdRef.current === capturedChapterId &&
      (!startedWithStoreProject ||
        explicitProjectPath !== undefined ||
        sameProjectPath(useAppStore.getState().currentProject?.path, capturedPath));

    setRecording(true);
    setError(null);
    try {
      const res = await recordStyleDiff({
        projectPath: capturedPath,
        ...(capturedSessionId ? { sessionId: capturedSessionId } : {}),
        sourceChapterId: capturedChapterId,
        targetChapterId: capturedChapterId,
        chapterTitle: draftTitle.trim() || t('cocreation.style.untitledSample'),
        beforeText,
        afterText,
        ...(authorNote.trim() ? { authorNote: authorNote.trim() } : {}),
        status: 'pending',
      });
      if (!isScopeStillCurrent()) return;
      if (!res.recorded) {
        showAppToast({ level: 'warning', message: t('cocreation.style.toast.noDiff') });
      } else {
        showAppToast({ level: 'success', message: t('cocreation.style.toast.recorded') });
        setBeforeText('');
        setAfterText('');
        setAuthorNote('');
        setShowRecordForm(false);
        await loadData();
      }
    } catch (err) {
      if (!isScopeStillCurrent()) return;
      const msg = localizeCocreationError(err, t, 'cocreation.common.actionFailed');
      setError(msg);
      showAppToast({ level: 'error', message: msg });
    } finally {
      if (mountedRef.current && capturedScopeEpoch === scopeEpochRef.current) {
        setRecording(false);
      }
    }
  }, [
    afterText,
    authorNote,
    beforeText,
    chapterId,
    draftTitle,
    explicitProjectPath,
    loadData,
    projectPath,
    readOnly,
    sessionId,
    t,
  ]);

  const formattedTraits = useMemo(
    () => (profile?.topTraits ?? []).map((trait) => localizeStyleTrait(trait, t)),
    [profile?.topTraits, t],
  );

  return (
    <AppDrawer
      modalId="cocreation-style-learning-drawer"
      open={open}
      onClose={onClose}
      size="lg"
      iconName="sparkle"
      title={t('cocreation.style.title')}
      subtitle={t('cocreation.style.subtitle')}
      data-testid="cocreation-style-learning-drawer"
      headerActions={
        <>
          {!readOnly && bridgeReady && projectPath && (
            <Button
              size="small"
              appearance={showRecordForm ? 'primary' : 'secondary'}
              icon={<FluentIcon name="add" />}
              data-testid="style-toggle-record-btn"
              onClick={() => setShowRecordForm((v) => !v)}
            >
              {t('cocreation.style.recordButton')}
            </Button>
          )}
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="refresh" />}
            aria-label={t('cocreation.common.refresh')}
            disabled={loading || !bridgeReady || !projectPath}
            onClick={() => void loadData()}
          />
        </>
      }
    >
      <div className="cc-stack">
        {!readiness.textModel.ready && (
          <MessageBar intent="info" layout="multiline">
            <MessageBarBody>{t('cocreation.style.modelStandbyHint')}</MessageBarBody>
            <Button
              size="small"
              appearance="transparent"
              onClick={() => openSettingsSection('model')}
            >
              {t('cocreation.common.openModelSettings')}
            </Button>
          </MessageBar>
        )}

        {error && (
          <MessageBar intent="error" layout="multiline" role="alert">
            <MessageBarBody>{error}</MessageBarBody>
          </MessageBar>
        )}

        {!bridgeReady || !projectPath ? (
          <EmptyState
            iconName="sparkle"
            decorated={false}
            title={t('cocreation.common.bridgeUnavailableTitle')}
            description={t('cocreation.common.bridgeUnavailableDesc')}
          />
        ) : (
          <>
            {profile && (
              <section className="cc-surface-card" data-testid="style-profile-summary">
                <div className="cc-section-header">
                  <h3 className="cc-section-title">
                    <FluentIcon name="dataUsage" />
                    {t('cocreation.style.profileTitle')}
                  </h3>
                  {fewShotPrompt && (
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="eye" />}
                      onClick={() => setShowPrompt((v) => !v)}
                    >
                      {showPrompt
                        ? t('cocreation.style.hideFewShot')
                        : t('cocreation.style.previewFewShot')}
                    </Button>
                  )}
                </div>

                <div className="cc-kpi-grid">
                  <div className="cc-kpi-tile">
                    <span className="cc-kpi-label">{t('cocreation.style.kpi.approved')}</span>
                    <span className="cc-kpi-value cc-kpi-value--success">
                      {profile.approvedPairCount}
                    </span>
                  </div>
                  <div className="cc-kpi-tile">
                    <span className="cc-kpi-label">{t('cocreation.style.kpi.pending')}</span>
                    <span className="cc-kpi-value cc-kpi-value--warning">
                      {profile.pendingPairCount}
                    </span>
                  </div>
                  <div className="cc-kpi-tile">
                    <span className="cc-kpi-label">{t('cocreation.style.kpi.charRatio')}</span>
                    <span className="cc-kpi-value">{profile.avgCharRatio.toFixed(2)}x</span>
                  </div>
                  <div className="cc-kpi-tile">
                    <span className="cc-kpi-label">{t('cocreation.style.kpi.slopReduction')}</span>
                    <span className="cc-kpi-value cc-kpi-value--accent">
                      {-Math.max(0, Math.round(profile.avgSlopScoreReduction)) || 0}
                    </span>
                  </div>
                </div>

                {formattedTraits.length > 0 && (
                  <div className="cc-chip-list">
                    {formattedTraits.map((trait, idx) => (
                      <Badge key={`${trait}-${idx}`} size="small" appearance="tint" color="brand">
                        {trait}
                      </Badge>
                    ))}
                  </div>
                )}

                {showPrompt && fewShotPrompt && (
                  <div className="cc-scroll-box">
                    <MarkdownView content={fewShotPrompt} compact />
                  </div>
                )}
              </section>
            )}

            {showRecordForm && !readOnly && (
              <section
                className="cc-surface-card cc-surface-card--opaque"
                data-testid="style-record-form"
              >
                <h3 className="cc-section-title">
                  <FluentIcon name="edit" />
                  {t('cocreation.style.recordFormTitle')}
                </h3>
                <Field label={t('cocreation.style.chapterTitleLabel')}>
                  <Input
                    value={draftTitle}
                    onChange={(_, data) => setDraftTitle(data.value)}
                    placeholder={t('cocreation.style.chapterTitlePlaceholder')}
                  />
                </Field>
                <div className="cc-diff-grid">
                  <Field label={t('cocreation.style.beforeTextLabel')} required>
                    <Textarea
                      rows={4}
                      value={beforeText}
                      onChange={(_, data) => setBeforeText(data.value)}
                      placeholder={t('cocreation.style.beforeTextPlaceholder')}
                      data-testid="style-before-input"
                    />
                  </Field>
                  <Field label={t('cocreation.style.afterTextLabel')} required>
                    <Textarea
                      rows={4}
                      value={afterText}
                      onChange={(_, data) => setAfterText(data.value)}
                      placeholder={t('cocreation.style.afterTextPlaceholder')}
                      data-testid="style-after-input"
                    />
                  </Field>
                </div>
                <Field label={t('cocreation.style.authorNoteLabel')}>
                  <Input
                    value={authorNote}
                    onChange={(_, data) => setAuthorNote(data.value)}
                    placeholder={t('cocreation.style.authorNotePlaceholder')}
                  />
                </Field>
                <div className="cc-row cc-row--between">
                  <span className="cc-muted">{t('cocreation.style.recordHint')}</span>
                  <div className="cc-row">
                    <Button size="small" onClick={() => setShowRecordForm(false)}>
                      {t('cocreation.common.cancel')}
                    </Button>
                    <Button
                      size="small"
                      appearance="primary"
                      disabled={recording || !beforeText.trim() || !afterText.trim()}
                      data-testid="style-submit-record-btn"
                      onClick={() => void handleRecordSample()}
                    >
                      {recording
                        ? t('cocreation.common.saving')
                        : t('cocreation.style.submitRecord')}
                    </Button>
                  </div>
                </div>
              </section>
            )}

            <div className="cc-row cc-row--between cc-row--wrap">
              <TabList
                size="small"
                selectedValue={filter}
                onTabSelect={(_, data) => setFilter(String(data.value) as StatusFilter)}
              >
                <Tab value="all">{t('cocreation.style.filter.all')}</Tab>
                <Tab value="pending">{t('cocreation.style.filter.pending')}</Tab>
                <Tab value="approved">{t('cocreation.style.filter.approved')}</Tab>
                <Tab value="rejected">{t('cocreation.style.filter.rejected')}</Tab>
              </TabList>
              <Badge size="small" appearance="tint" color="subtle">
                {t('cocreation.style.sampleCount', { count: pairs.length })}
              </Badge>
            </div>

            <ContentTransition
              transitionKey={`${filter}:${loading ? 'loading' : pairs.length === 0 ? 'empty' : 'ready'}`}
              distance={loading ? 0 : 4}
            >
              {loading ? (
                <LoadingState
                  variant="skeleton"
                  rows={3}
                  twoLine
                  label={t('cocreation.common.loading')}
                />
              ) : pairs.length === 0 ? (
                <EmptyState
                  iconName="edit"
                  decorated={false}
                  title={t('cocreation.style.emptyTitle')}
                  description={t('cocreation.style.emptyDesc')}
                  primaryAction={
                    !readOnly
                      ? {
                          label: t('cocreation.style.recordButton'),
                          onClick: () => setShowRecordForm(true),
                        }
                      : undefined
                  }
                />
              ) : (
                <div className="cc-stack" data-testid="style-sample-list">
                  {pairs.map((pair) => {
                    const diff = computeHighlightDiff(pair.beforeText, pair.afterText);
                    const isBusy = busyId === pair.id;
                    return (
                      <article
                        key={pair.id}
                        className={`cc-surface-card${pair.status === 'approved' ? ' cc-surface-card--highlight' : ''}`}
                        data-testid={`style-sample-card-${pair.id}`}
                      >
                        <div className="cc-row cc-row--between cc-row--wrap">
                          <div className="cc-row cc-row--wrap">
                            <span className="cc-section-title">{pair.chapterTitle}</span>
                            <Badge
                              size="small"
                              appearance="tint"
                              color={STATUS_BADGE_COLOR[pair.status]}
                            >
                              {t(`cocreation.style.status.${pair.status}`)}
                            </Badge>
                            <Badge size="small" appearance="tint" color="subtle">
                              {t('cocreation.style.charRatioBadge', {
                                ratio: pair.signals.charRatio.toFixed(2),
                              })}
                            </Badge>
                            {pair.signals.slopScoreReduction > 0 && (
                              <Badge size="small" appearance="tint" color="informative">
                                {t('cocreation.style.slopDropBadge', {
                                  value: Math.round(pair.signals.slopScoreReduction),
                                })}
                              </Badge>
                            )}
                          </div>
                          {!readOnly && (
                            <div className="cc-row">
                              {pair.status !== 'approved' && (
                                <Button
                                  size="small"
                                  appearance="primary"
                                  icon={<FluentIcon name="check" />}
                                  disabled={isBusy}
                                  data-testid={`style-approve-${pair.id}`}
                                  onClick={() => void handleReview(pair.id, 'approve')}
                                >
                                  {t('cocreation.style.approve')}
                                </Button>
                              )}
                              {pair.status !== 'rejected' && (
                                <Button
                                  size="small"
                                  appearance="secondary"
                                  icon={<FluentIcon name="close" />}
                                  disabled={isBusy}
                                  data-testid={`style-reject-${pair.id}`}
                                  onClick={() => void handleReview(pair.id, 'reject')}
                                >
                                  {t('cocreation.style.reject')}
                                </Button>
                              )}
                              <Button
                                size="small"
                                appearance="subtle"
                                icon={<FluentIcon name="delete" />}
                                aria-label={t('cocreation.common.delete')}
                                disabled={isBusy}
                                onClick={() => void handleReview(pair.id, 'delete')}
                              />
                            </div>
                          )}
                        </div>

                        <div className="cc-diff-grid">
                          <div className="cc-diff-pane cc-diff-pane--before">
                            <span className="cc-diff-pane-title">
                              {t('cocreation.style.beforeTextLabel')}
                            </span>
                            <p className="cc-diff-text">
                              {diff.before.map((seg, idx) =>
                                seg.kind === 'removed' ? (
                                  <span key={idx} className="cc-diff-del">
                                    {seg.text}
                                  </span>
                                ) : (
                                  <span key={idx}>{seg.text}</span>
                                ),
                              )}
                            </p>
                          </div>
                          <div className="cc-diff-pane cc-diff-pane--after">
                            <span className="cc-diff-pane-title">
                              {t('cocreation.style.afterTextLabel')}
                            </span>
                            <p className="cc-diff-text">
                              {diff.after.map((seg, idx) =>
                                seg.kind === 'added' ? (
                                  <span key={idx} className="cc-diff-ins">
                                    {seg.text}
                                  </span>
                                ) : (
                                  <span key={idx}>{seg.text}</span>
                                ),
                              )}
                            </p>
                          </div>
                        </div>

                        {(pair.signals.inferredTraits.length > 0 || pair.authorNote) && (
                          <>
                            <Divider />
                            <div className="cc-stack cc-stack--tight">
                              {pair.signals.inferredTraits.length > 0 && (
                                <div className="cc-chip-list">
                                  {pair.signals.inferredTraits.map((trait, idx) => (
                                    <Badge key={idx} size="small" appearance="tint" color="subtle">
                                      {localizeStyleTrait(trait, t)}
                                    </Badge>
                                  ))}
                                </div>
                              )}
                              {pair.authorNote && (
                                <p className="cc-muted">
                                  {t('cocreation.style.notePrefix', { note: pair.authorNote })}
                                </p>
                              )}
                            </div>
                          </>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}
            </ContentTransition>
          </>
        )}
      </div>
    </AppDrawer>
  );
}

export default StyleLearningDrawer;
