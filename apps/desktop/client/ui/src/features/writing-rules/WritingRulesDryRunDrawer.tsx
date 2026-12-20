import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CONDITIONAL_FEEDBACK_SCOPES,
  type ClosureDesktopApi,
  type ConditionalFeedbackScope,
} from '@closure/shared-contracts';
type DryRunWritingRulesIpcResult = Awaited<
  ReturnType<ClosureDesktopApi['setting']['dryRunWritingRules']>
>;
type WritingRuleDryRunEntryDto = DryRunWritingRulesIpcResult['matchedRules'][number];
import { callDesktop, hasDesktopMethod } from '../../shared/api/callDesktop';
import { Collapsible } from '../../shared/components/Collapsible';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { Badge, Button, Field, FluentIcon, Select, Textarea } from '../../shared/components/fluent';
import { AppDrawer, EmptyState, LoadingState } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';

export interface WritingRulesDryRunChapterOption {
  readonly id: string;
  readonly title?: string;
}

export interface WritingRulesDryRunDrawerProps {
  open: boolean;
  onClose: () => void;
  projectPath: string;
  novelChapters?: readonly WritingRulesDryRunChapterOption[];
}

export function WritingRulesDryRunDrawer({
  open,
  onClose,
  projectPath,
  novelChapters = [],
}: WritingRulesDryRunDrawerProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(resolvedLocale);
  const tRef = useRef(t);
  tRef.current = t;

  const [sampleDraftText, setSampleDraftText] = useState('');
  const [applyTo, setApplyTo] = useState<ConditionalFeedbackScope>('write');
  const [chapterId, setChapterId] = useState('');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DryRunWritingRulesIpcResult | null>(null);

  const reqSeqRef = useRef(0);
  const prevProjectPathRef = useRef(projectPath);

  useEffect(() => {
    if (prevProjectPathRef.current !== projectPath) {
      prevProjectPathRef.current = projectPath;
      reqSeqRef.current += 1;
      setSampleDraftText('');
      setChapterId('');
      setRunning(false);
      setError(null);
      setResult(null);
    }
  }, [projectPath]);

  useEffect(
    () => () => {
      reqSeqRef.current += 1;
    },
    [],
  );

  const handleRun = useCallback(async () => {
    if (!projectPath || running) return;
    if (!hasDesktopMethod('setting', 'dryRunWritingRules')) {
      setError(tRef.current('writing.dryRun.unavailableError'));
      return;
    }
    const seq = ++reqSeqRef.current;
    setRunning(true);
    setError(null);
    try {
      const response = await callDesktop('setting', 'dryRunWritingRules', {
        projectPath,
        sampleDraftText,
        applyTo,
        chapterId: chapterId || null,
        includeEphemeralNote: true,
      });
      if (reqSeqRef.current !== seq) return;
      setResult(response);
    } catch {
      if (reqSeqRef.current !== seq) return;
      setError(tRef.current('writing.dryRun.failedError'));
    } finally {
      if (reqSeqRef.current === seq) setRunning(false);
    }
  }, [applyTo, chapterId, projectPath, running, sampleDraftText]);

  const exclusionLabel = (entry: WritingRuleDryRunEntryDto) =>
    entry.exclusionReason
      ? t(`writing.dryRun.exclusion.${entry.exclusionReason}`)
      : t('writing.dryRun.exclusion.condition_mismatch');

  return (
    <AppDrawer
      open={open}
      onClose={onClose}
      side="right"
      size="lg"
      modalId="writing-rules-dryrun-drawer"
      data-testid="writing-rules-dryrun-drawer"
      iconName="play"
      title={t('writing.dryRun.title')}
      subtitle={t('writing.dryRun.subtitle')}
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--space-md)',
          padding: 'var(--space-md)',
        }}
      >
        <InlineNotice intent="info" data-testid="writing-rules-dryrun-readonly-notice">
          {t('writing.dryRun.readOnlyNotice')}
        </InlineNotice>

        <Field label={t('writing.dryRun.sampleLabel')}>
          <Textarea
            resize="vertical"
            rows={6}
            value={sampleDraftText}
            data-testid="writing-rules-dryrun-sample-input"
            placeholder={t('writing.dryRun.samplePlaceholder')}
            onChange={(_, d) => setSampleDraftText(d.value)}
          />
        </Field>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
            gap: 'var(--space-sm)',
          }}
        >
          <Field label={t('writing.dryRun.scopeLabel')}>
            <Select
              size="small"
              data-testid="writing-rules-dryrun-scope-select"
              value={applyTo}
              onChange={(_, d) => setApplyTo(d.value as ConditionalFeedbackScope)}
            >
              {CONDITIONAL_FEEDBACK_SCOPES.map((scope) => (
                <option key={scope} value={scope}>
                  {t(`conditionalFeedback.scope.${scope}`)}
                </option>
              ))}
            </Select>
          </Field>

          <Field label={t('writing.dryRun.chapterLabel')}>
            <Select
              size="small"
              data-testid="writing-rules-dryrun-chapter-select"
              value={chapterId}
              onChange={(_, d) => setChapterId(d.value)}
            >
              <option value="">{t('writing.dryRun.chapterAllOption')}</option>
              {novelChapters.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  {ch.title || ch.id}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-xs)' }}>
          <Button
            appearance="primary"
            size="small"
            icon={<FluentIcon name="play" />}
            disabled={running || !projectPath}
            data-testid="writing-rules-dryrun-run-btn"
            onClick={() => void handleRun()}
          >
            {t('writing.dryRun.runBtn')}
          </Button>
        </div>

        {error ? (
          <AlertBanner intent="error" compact data-testid="writing-rules-dryrun-error">
            {error}
          </AlertBanner>
        ) : null}

        {running ? (
          <LoadingState label={t('writing.dryRun.runningLabel')} />
        ) : !result ? (
          <EmptyState
            decorated={false}
            iconName="play"
            data-testid="writing-rules-dryrun-empty"
            title={t('writing.dryRun.emptyTitle')}
            description={t('writing.dryRun.emptyDesc')}
          />
        ) : (
          <div
            style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-md)' }}
            data-testid="writing-rules-dryrun-result"
          >
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 'var(--space-xs)',
              }}
            >
              <Badge appearance="tint" size="small" color="success">
                {t('writing.dryRun.matchedCountBadge', { count: result.matchedRules.length })}
              </Badge>
              <Badge appearance="tint" size="small" color="subtle">
                {t('writing.dryRun.excludedCountBadge', { count: result.excludedRules.length })}
              </Badge>
              <Badge appearance="tint" size="small" color="informative">
                {t('writing.dryRun.estimatedTokensBadge', { count: result.estimatedPromptTokens })}
              </Badge>
              {result.ephemeralNoteWouldApply ? (
                <Badge
                  appearance="tint"
                  size="small"
                  color="brand"
                  data-testid="writing-rules-dryrun-ephemeral-badge"
                >
                  {t('writing.dryRun.ephemeralAppliedBadge')}
                </Badge>
              ) : null}
            </div>

            <section style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-xs)' }}>
              <strong style={{ fontWeight: 600 }}>{t('writing.dryRun.matchedHeading')}</strong>
              {result.matchedRules.length === 0 ? (
                <p className="wr-muted-hint">{t('writing.dryRun.matchedEmpty')}</p>
              ) : (
                <div className="wr-hindsight-list" data-testid="writing-rules-dryrun-matched-list">
                  {result.matchedRules.map((entry) => (
                    <div key={entry.ruleId} className="wr-hindsight-card">
                      <div className="wr-stage-card-header">
                        <span className="wr-subpanel-title">{entry.title}</span>
                        <Badge
                          appearance="tint"
                          size="small"
                          color={entry.autoRewriteEligible ? 'brand' : 'subtle'}
                        >
                          {entry.autoRewriteEligible
                            ? t('writing.dryRun.autoRewriteYes')
                            : t('writing.dryRun.autoRewriteNo')}
                        </Badge>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-xs)' }}>
              <strong style={{ fontWeight: 600 }}>{t('writing.dryRun.excludedHeading')}</strong>
              {result.excludedRules.length === 0 ? (
                <p className="wr-muted-hint">{t('writing.dryRun.excludedEmpty')}</p>
              ) : (
                <div className="wr-hindsight-list" data-testid="writing-rules-dryrun-excluded-list">
                  {result.excludedRules.map((entry) => (
                    <div key={entry.ruleId} className="wr-hindsight-card">
                      <div className="wr-stage-card-header">
                        <span className="wr-subpanel-title">{entry.title}</span>
                        <Badge appearance="tint" size="small" color="subtle">
                          {exclusionLabel(entry)}
                        </Badge>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-xs)' }}>
              <strong style={{ fontWeight: 600 }}>{t('writing.dryRun.forbiddenHeading')}</strong>
              {result.forbiddenTermHits.length === 0 ? (
                <p className="wr-muted-hint" data-testid="writing-rules-dryrun-forbidden-empty">
                  {t('writing.dryRun.forbiddenEmpty')}
                </p>
              ) : (
                <div
                  style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-xs)' }}
                  data-testid="writing-rules-dryrun-forbidden-list"
                >
                  {result.forbiddenTermHits.map((hit) => (
                    <Badge key={hit.term} appearance="tint" size="small" color="warning">
                      {t('writing.dryRun.forbiddenHitBadge', {
                        term: hit.term,
                        count: hit.count,
                      })}
                    </Badge>
                  ))}
                </div>
              )}
            </section>

            <Collapsible header={t('writing.dryRun.compiledPreviewToggle')} defaultOpen={false}>
              <pre
                data-testid="writing-rules-dryrun-compiled-preview"
                style={{
                  margin: 0,
                  maxHeight: 240,
                  overflow: 'auto',
                  padding: 'var(--space-xs) var(--space-sm)',
                  borderRadius: 'var(--borderRadiusMedium)',
                  border: '1px solid var(--colorNeutralStroke2)',
                  background: 'var(--colorNeutralBackground1)',
                  whiteSpace: 'pre-wrap',
                  overflowWrap: 'anywhere',
                  fontFamily: 'var(--font-mono)',
                  fontSize: 'var(--fontSizeBase200)',
                }}
              >
                {result.compiledPromptPreview || t('writing.dryRun.compiledPreviewEmpty')}
              </pre>
            </Collapsible>
          </div>
        )}
      </div>
    </AppDrawer>
  );
}

export default WritingRulesDryRunDrawer;
