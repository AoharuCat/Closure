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
  Select,
} from '../../shared/components/fluent';
import { AppDrawer, EmptyState, LoadingState, MarkdownView } from '../../shared/components/shells';
import {
  hasRecallPreviewBridge,
  previewZeroLlmRecall,
  type ZeroLlmRecallPreviewIpcResult,
} from '../../shared/api/cocreationKernel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { canonicalProjectKey } from '../../shared/store/canonicalProjectPath';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { clampPercent, localizeCocreationError } from './helpers';
import './cocreation.css';

export interface RecallPreviewDrawerProps {
  open: boolean;
  onClose: () => void;
  projectPath?: string;
  projectId?: string;
  currentChapterId?: string | null;
  currentChapterOrder?: number;
  initialQuery?: string;
}

const TIER_KEYS = ['L0', 'L1', 'L2', 'L3'] as const;
const BUDGET_OPTIONS = [4000, 8000, 16000, 32000] as const;

const CHANNEL_BADGE_COLOR: Record<
  string,
  'brand' | 'informative' | 'success' | 'warning' | 'subtle'
> = {
  fts5: 'brand',
  vec_primary: 'informative',
  vec_residual: 'warning',
  story_graph: 'success',
};

export function RecallPreviewDrawer({
  open,
  onClose,
  projectPath: explicitProjectPath,
  projectId: explicitProjectId,
  currentChapterId = null,
  currentChapterOrder,
  initialQuery = '',
}: RecallPreviewDrawerProps) {
  const storeLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const storeProjectPath = useAppStore((s) => s.currentProject?.path ?? '');
  const storeProjectId = useAppStore((s) => s.currentProject?.projectId ?? undefined);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const { t } = useI18n(storeLocale);

  const projectPath = explicitProjectPath ?? storeProjectPath;
  const projectId = explicitProjectId ?? storeProjectId;
  const bridgeReady = hasRecallPreviewBridge();

  const chapterOrder = useMemo(() => novelChapters.map((ch) => ch.id), [novelChapters]);
  const defaultHorizon = useMemo(() => {
    if (typeof currentChapterOrder === 'number' && Number.isFinite(currentChapterOrder)) {
      return Math.max(0, currentChapterOrder);
    }
    if (currentChapterId) {
      const idx = chapterOrder.indexOf(currentChapterId);
      if (idx >= 0) return idx;
    }
    return Math.max(0, chapterOrder.length - 1);
  }, [chapterOrder, currentChapterId, currentChapterOrder]);

  const [query, setQuery] = useState(initialQuery);
  const [horizon, setHorizon] = useState<number>(defaultHorizon);
  const [tokenBudget, setTokenBudget] = useState<number>(8000);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ZeroLlmRecallPreviewIpcResult | null>(null);
  const [showAssembled, setShowAssembled] = useState(false);
  const composingRef = useRef(false);
  const reqSeqRef = useRef(0);
  const activeProjectPathRef = useRef(projectPath);
  activeProjectPathRef.current = projectPath;
  const prevProjectKeyRef = useRef<string | null>(canonicalProjectKey(projectPath));

  useEffect(() => {
    const nextKey = canonicalProjectKey(projectPath);
    if (nextKey !== prevProjectKeyRef.current) {
      prevProjectKeyRef.current = nextKey;
      reqSeqRef.current += 1;
      setQuery(initialQuery);
      setHorizon(defaultHorizon);
      setLoading(false);
      setError(null);
      setResult(null);
      setShowAssembled(false);
    }
  }, [defaultHorizon, initialQuery, projectPath]);

  useEffect(
    () => () => {
      reqSeqRef.current += 1;
    },
    [],
  );

  useEffect(() => {
    if (open) {
      setHorizon(defaultHorizon);
      if (initialQuery) setQuery(initialQuery);
    }
  }, [defaultHorizon, initialQuery, open]);

  const handleRunPreview = useCallback(async () => {
    if (!projectPath || !hasRecallPreviewBridge()) return;
    const reqSeq = ++reqSeqRef.current;
    const capturedPath = projectPath;
    const startedWithStoreProject = Boolean(useAppStore.getState().currentProject?.path);
    const isStillCurrent = () =>
      reqSeq === reqSeqRef.current &&
      sameProjectPath(activeProjectPathRef.current, capturedPath) &&
      (!startedWithStoreProject ||
        explicitProjectPath !== undefined ||
        sameProjectPath(useAppStore.getState().currentProject?.path, capturedPath));
    setLoading(true);
    setError(null);
    try {
      const res = await previewZeroLlmRecall({
        projectPath: capturedPath,
        projectId,
        query: query.trim(),
        chapterOrder,
        chapterTimeHorizon: horizon,
        tokenBudget,
        targetChapterId: currentChapterId,
      });
      if (!isStillCurrent()) return;
      setResult(res);
    } catch (err) {
      if (!isStillCurrent()) return;
      setError(localizeCocreationError(err, t, 'cocreation.common.loadFailed'));
    } finally {
      if (isStillCurrent()) {
        setLoading(false);
      }
    }
  }, [
    chapterOrder,
    currentChapterId,
    explicitProjectPath,
    horizon,
    projectId,
    projectPath,
    query,
    t,
    tokenBudget,
  ]);

  const channelLabel = useCallback(
    (channel: string) => {
      switch (channel) {
        case 'fts5':
          return t('cocreation.recall.channel.fts5');
        case 'vec_primary':
          return t('cocreation.recall.channel.vecPrimary');
        case 'vec_residual':
          return t('cocreation.recall.channel.vecResidual');
        case 'story_graph':
          return t('cocreation.recall.channel.storyGraph');
        default:
          return channel;
      }
    },
    [t],
  );

  return (
    <AppDrawer
      modalId="cocreation-recall-preview-drawer"
      open={open}
      onClose={onClose}
      size="xl"
      iconName="search"
      title={t('cocreation.recall.title')}
      subtitle={t('cocreation.recall.subtitle')}
      data-testid="cocreation-recall-preview-drawer"
      headerActions={
        <Badge size="small" appearance="tint" color="success">
          {t('cocreation.recall.zeroLlmBadge')}
        </Badge>
      }
    >
      <div className="cc-stack">
        {!bridgeReady || !projectPath ? (
          <EmptyState
            iconName="search"
            decorated={false}
            title={t('cocreation.common.bridgeUnavailableTitle')}
            description={t('cocreation.common.bridgeUnavailableDesc')}
          />
        ) : (
          <>
            <section className="cc-surface-card cc-surface-card--opaque">
              <div className="cc-row cc-row--wrap">
                <div className="cc-grow">
                  <Field label={t('cocreation.recall.queryLabel')}>
                    <Input
                      value={query}
                      contentBefore={<FluentIcon name="search" />}
                      placeholder={t('cocreation.recall.queryPlaceholder')}
                      data-testid="recall-query-input"
                      onChange={(_, data) => setQuery(data.value)}
                      onCompositionStart={() => {
                        composingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        composingRef.current = false;
                      }}
                      onKeyDown={(e) => {
                        if (
                          e.key === 'Enter' &&
                          !composingRef.current &&
                          !e.nativeEvent.isComposing
                        ) {
                          e.preventDefault();
                          void handleRunPreview();
                        }
                      }}
                    />
                  </Field>
                </div>
              </div>

              <div className="cc-field-grid">
                <Field label={t('cocreation.recall.horizonLabel')}>
                  {novelChapters.length > 0 ? (
                    <Select
                      aria-label={t('cocreation.recall.horizonLabel')}
                      value={String(horizon)}
                      data-testid="recall-horizon-select"
                      onChange={(_, data) => setHorizon(Math.max(0, Number(data.value) || 0))}
                    >
                      {novelChapters.map((ch, idx) => (
                        <option key={ch.id} value={String(idx)}>
                          {t('cocreation.recall.horizonChapterOption', {
                            order: idx + 1,
                            title: ch.title || ch.id,
                          })}
                        </option>
                      ))}
                    </Select>
                  ) : (
                    <Input
                      type="number"
                      min={0}
                      value={String(horizon)}
                      aria-label={t('cocreation.recall.horizonLabel')}
                      onChange={(_, data) =>
                        setHorizon(Math.max(0, Number.parseInt(data.value, 10) || 0))
                      }
                    />
                  )}
                </Field>
                <Field label={t('cocreation.recall.budgetLabel')}>
                  <Select
                    aria-label={t('cocreation.recall.budgetLabel')}
                    value={String(tokenBudget)}
                    data-testid="recall-budget-select"
                    onChange={(_, data) => setTokenBudget(Number(data.value) || 8000)}
                  >
                    {BUDGET_OPTIONS.map((budget) => (
                      <option key={budget} value={String(budget)}>
                        {t('cocreation.recall.budgetOption', { tokens: budget })}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>

              <div className="cc-row cc-row--between cc-row--wrap">
                <span className="cc-muted">{t('cocreation.recall.zeroCostHint')}</span>
                <Button
                  appearance="primary"
                  size="small"
                  icon={<FluentIcon name="flash" />}
                  disabled={loading}
                  data-testid="recall-run-preview-btn"
                  onClick={() => void handleRunPreview()}
                >
                  {loading ? t('cocreation.common.loading') : t('cocreation.recall.runPreview')}
                </Button>
              </div>
            </section>

            {error && (
              <MessageBar intent="error" layout="multiline" role="alert">
                <MessageBarBody>{error}</MessageBarBody>
              </MessageBar>
            )}

            {loading ? (
              <LoadingState
                variant="skeleton"
                rows={4}
                twoLine
                label={t('cocreation.common.loading')}
              />
            ) : !result ? (
              <EmptyState
                iconName="search"
                decorated={false}
                title={t('cocreation.recall.idleTitle')}
                description={t('cocreation.recall.idleDesc')}
                primaryAction={{
                  label: t('cocreation.recall.runPreview'),
                  onClick: () => void handleRunPreview(),
                }}
              />
            ) : (
              <div className="cc-stack" data-testid="recall-preview-result">
                <div className="cc-chip-list">
                  <Badge size="small" appearance="tint" color="success">
                    {t('cocreation.recall.llmCallsCount', { count: result.llmCalls })}
                  </Badge>
                  <Badge size="small" appearance="tint" color="brand">
                    {t('cocreation.recall.trackBadge', {
                      track: t(`cocreation.common.track.${result.effectiveRatingTrack}`),
                    })}
                  </Badge>
                  <Badge size="small" appearance="tint" color="informative">
                    {t('cocreation.recall.totalTokensBadge', {
                      tokens: result.totalEstimatedTokens,
                    })}
                  </Badge>
                  <Badge
                    size="small"
                    appearance="tint"
                    color={result.excludedByHorizonOrTrack > 0 ? 'warning' : 'subtle'}
                  >
                    {t('cocreation.recall.excludedBadge', {
                      count: result.excludedByHorizonOrTrack,
                    })}
                  </Badge>
                  <Badge
                    size="small"
                    appearance="tint"
                    color={result.delimitersBalanced ? 'success' : 'danger'}
                  >
                    {result.delimitersBalanced
                      ? t('cocreation.recall.delimitersBalanced')
                      : t('cocreation.recall.delimitersUnbalanced')}
                  </Badge>
                </div>

                <section className="cc-surface-card">
                  <h3 className="cc-section-title">
                    <FluentIcon name="dataUsage" />
                    {t('cocreation.recall.tiersTitle')}
                  </h3>
                  <div className="cc-tier-bars">
                    {TIER_KEYS.map((tierKey) => {
                      const tier = result.tiers[tierKey];
                      const ratio =
                        tier.budgetTokens > 0
                          ? clampPercent((tier.estimatedTokens / tier.budgetTokens) * 100)
                          : 0;
                      return (
                        <div key={tierKey} className="cc-tier-row">
                          <span className="cc-tier-name">
                            {t(`cocreation.recall.tier.${tierKey}`)}
                          </span>
                          <div className="cc-tier-track" aria-hidden="true">
                            <div
                              className={`cc-tier-fill cc-tier-fill--${tierKey}${tier.truncated ? ' cc-tier-fill--truncated' : ''}`}
                              style={{ width: `${ratio}%` }}
                            />
                          </div>
                          <span className="cc-tier-stat">
                            {tier.estimatedTokens} / {tier.budgetTokens}
                            {tier.truncated ? ` (${t('cocreation.recall.truncated')})` : ''}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </section>

                <section className="cc-surface-card">
                  <div className="cc-section-header">
                    <h3 className="cc-section-title">
                      <FluentIcon name="branch" />
                      {t('cocreation.recall.channelsTitle')}
                    </h3>
                    {result.diagnostics.graphFallbackTriggered && (
                      <Badge size="small" appearance="tint" color="warning">
                        {t('cocreation.recall.graphFallback')}
                      </Badge>
                    )}
                  </div>
                  <div className="cc-kpi-grid">
                    <div className="cc-kpi-tile">
                      <span className="cc-kpi-label">{t('cocreation.recall.channel.fts5')}</span>
                      <span className="cc-kpi-value">{result.diagnostics.ftsCount}</span>
                    </div>
                    <div className="cc-kpi-tile">
                      <span className="cc-kpi-label">
                        {t('cocreation.recall.channel.vecPrimary')}
                      </span>
                      <span className="cc-kpi-value">{result.diagnostics.vecPrimaryCount}</span>
                    </div>
                    <div className="cc-kpi-tile">
                      <span className="cc-kpi-label">
                        {t('cocreation.recall.channel.vecResidual')}
                      </span>
                      <span className="cc-kpi-value">{result.diagnostics.vecResidualCount}</span>
                    </div>
                    <div className="cc-kpi-tile">
                      <span className="cc-kpi-label">
                        {t('cocreation.recall.channel.storyGraph')}
                      </span>
                      <span className="cc-kpi-value cc-kpi-value--accent">
                        {result.diagnostics.graphChunkCount}
                      </span>
                    </div>
                  </div>

                  {result.backfilledItemIds.length > 0 && (
                    <div className="cc-stack cc-stack--tight">
                      <span className="cc-muted">
                        {t('cocreation.recall.backfilledTitle', {
                          count: result.backfilledItemIds.length,
                        })}
                      </span>
                      <div className="cc-chip-list">
                        {result.backfilledItemIds.map((id) => (
                          <Badge key={id} size="small" appearance="tint" color="informative">
                            {id}
                          </Badge>
                        ))}
                      </div>
                    </div>
                  )}
                </section>

                <section className="cc-surface-card">
                  <div className="cc-section-header">
                    <h3 className="cc-section-title">
                      <FluentIcon name="library" />
                      {t('cocreation.recall.hitsTitle', { count: result.retrievalHits.length })}
                    </h3>
                  </div>
                  {result.retrievalHits.length === 0 ? (
                    <p className="cc-muted">{t('cocreation.recall.noHits')}</p>
                  ) : (
                    <div className="cc-stack cc-stack--tight" data-testid="recall-hits-list">
                      {result.retrievalHits.map((hit) => (
                        <article key={hit.id} className="cc-hit-card">
                          <div className="cc-row cc-row--between cc-row--wrap">
                            <div className="cc-chip-list">
                              {hit.channels.map((ch) => (
                                <Badge
                                  key={ch}
                                  size="small"
                                  appearance="tint"
                                  color={CHANNEL_BADGE_COLOR[ch] ?? 'subtle'}
                                >
                                  {channelLabel(ch)}
                                </Badge>
                              ))}
                              {hit.chapterOrder !== null && (
                                <Badge size="small" appearance="tint" color="subtle">
                                  {t('cocreation.common.chapterNumber', {
                                    order: hit.chapterOrder + 1,
                                  })}
                                </Badge>
                              )}
                            </div>
                            <span className="cc-mono cc-muted">
                              {t('cocreation.recall.rrfScore', { score: hit.rrfScore.toFixed(3) })}
                            </span>
                          </div>
                          <p className="cc-diff-text">{hit.snippet}</p>
                        </article>
                      ))}
                    </div>
                  )}
                </section>

                {result.promptPreview && (
                  <section className="cc-surface-card">
                    <div className="cc-section-header">
                      <h3 className="cc-section-title">
                        <FluentIcon name="code" />
                        {t('cocreation.recall.assembledPromptTitle')}
                      </h3>
                      <Button
                        size="small"
                        appearance="subtle"
                        icon={<FluentIcon name="eye" />}
                        onClick={() => setShowAssembled((v) => !v)}
                      >
                        {showAssembled
                          ? t('cocreation.common.collapse')
                          : t('cocreation.common.expand')}
                      </Button>
                    </div>
                    {showAssembled && (
                      <>
                        <Divider />
                        <div className="cc-scroll-box cc-scroll-box--tall">
                          <MarkdownView content={result.promptPreview} compact />
                        </div>
                      </>
                    )}
                  </section>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </AppDrawer>
  );
}

export default RecallPreviewDrawer;
