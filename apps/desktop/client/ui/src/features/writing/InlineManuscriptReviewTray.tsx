import { useEffect, useMemo, useRef, useState } from 'react';
import { Collapsible } from '../../shared/components/Collapsible';
import { InlineNotice } from '../../shared/components/feedback';
import { Badge, Button, FluentIcon, Textarea } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { sanitizeEscalateTextForAuthor } from '../agent-panel/questionDisplayFormat';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import {
  countQuoteMatches,
  resolveReviewDimensionLabel,
  type InlineReviewAnnotation,
  type InlineReviewDecision,
} from './inlineReviewAnnotations';
import './writingReviewCards.css';

export interface InlineManuscriptReviewTrayProps {
  annotations: readonly InlineReviewAnnotation[];
  /** Optional current manuscript body used to verify unique quote matches before direct accept. */
  chapterContent?: string;
  activeAnnotationId?: string | null;
  onSelectAnnotation?: (id: string) => void;
  onAccept?: (
    annotation: InlineReviewAnnotation,
    replacementText: string,
  ) => void | boolean | Promise<void | boolean>;
  onDismiss?: (annotation: InlineReviewAnnotation) => void;
  onEditSave?: (
    annotation: InlineReviewAnnotation,
    editedText: string,
  ) => void | boolean | Promise<void | boolean>;
  decisions?: Readonly<Record<string, InlineReviewDecision>>;
  readOnlySandbox?: boolean;
  className?: string;
}

export function InlineManuscriptReviewTray({
  annotations,
  chapterContent,
  activeAnnotationId,
  onSelectAnnotation,
  onAccept,
  onDismiss,
  onEditSave,
  decisions: controlledDecisions,
  readOnlySandbox: readOnlyProp,
  className,
}: InlineManuscriptReviewTrayProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const { t, tOr } = useI18n(resolvedLocale);

  const [localDecisions, setLocalDecisions] = useState<Record<string, InlineReviewDecision>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftText, setDraftText] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const effectiveSandbox = readOnlyProp ?? isSandboxShowcaseMeta(currentProject);
  const decisions = controlledDecisions ?? localDecisions;

  const { pending, resolved } = useMemo(() => {
    const p: InlineReviewAnnotation[] = [];
    const r: InlineReviewAnnotation[] = [];
    for (const item of annotations) {
      if (decisions[item.id]) r.push(item);
      else p.push(item);
    }
    return { pending: p, resolved: r };
  }, [annotations, decisions]);

  const annotationsKey = useMemo(() => annotations.map((a) => a.id).join('\0'), [annotations]);
  const [collapsed, setCollapsed] = useState(() => pending.length > 1 && !activeAnnotationId);
  const prevAnnotationsKeyRef = useRef(annotationsKey);

  useEffect(() => {
    if (prevAnnotationsKeyRef.current !== annotationsKey) {
      prevAnnotationsKeyRef.current = annotationsKey;
      setCollapsed(pending.length > 1 && !activeAnnotationId);
    }
  }, [annotationsKey, pending.length, activeAnnotationId]);

  useEffect(() => {
    if (activeAnnotationId) setCollapsed(false);
  }, [activeAnnotationId]);

  if (annotations.length === 0) return null;

  const setLocalDecision = (id: string, decision: InlineReviewDecision | null) => {
    if (controlledDecisions !== undefined) return;
    setLocalDecisions((prev) => {
      if (decision === null) {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      }
      return { ...prev, [id]: decision };
    });
  };

  const resolveMatchIssueKey = (item: InlineReviewAnnotation): string | null => {
    if (!item.quote.trim()) return 'writingPage.directorReview.manualLocateOnly';
    if (chapterContent !== undefined) {
      const locationHint = [item.location, item.explanation].filter(Boolean).join(' ');
      const hits = countQuoteMatches(chapterContent, item.quote, locationHint);
      if (hits === 0) return 'writingPage.directorReview.notFoundHint';
      if (hits > 1) return 'writingPage.directorReview.ambiguousMatchHint';
    }
    return null;
  };

  const handleAccept = async (item: InlineReviewAnnotation) => {
    if (effectiveSandbox || busyId || resolveMatchIssueKey(item) !== null) return;
    const replacement = item.suggestion?.trim() || item.quote;
    setBusyId(item.id);
    try {
      const ok = await onAccept?.(item, replacement);
      if (ok === false) return;
      setLocalDecision(item.id, { status: 'accepted', appliedText: replacement });
    } finally {
      setBusyId(null);
    }
  };

  const handleDismiss = (item: InlineReviewAnnotation) => {
    if (busyId) return;
    onDismiss?.(item);
    setLocalDecision(item.id, { status: 'dismissed' });
    if (editingId === item.id) {
      setEditingId(null);
      setDraftText('');
    }
  };

  const beginEdit = (item: InlineReviewAnnotation) => {
    if (effectiveSandbox) return;
    setEditingId(item.id);
    setDraftText(item.suggestion?.trim() || item.quote);
    onSelectAnnotation?.(item.id);
  };

  const saveEdit = async (item: InlineReviewAnnotation) => {
    if (effectiveSandbox || busyId || resolveMatchIssueKey(item) !== null) return;
    const nextText = draftText.trim();
    if (!nextText) return;
    setBusyId(item.id);
    try {
      const ok = await onEditSave?.(item, nextText);
      if (ok === false) return;
      setLocalDecision(item.id, { status: 'edited', appliedText: nextText });
      setEditingId(null);
      setDraftText('');
    } finally {
      setBusyId(null);
    }
  };

  const trayClass = [
    'inline-review-tray',
    collapsed ? 'inline-review-tray--collapsed' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <section
      className={trayClass}
      aria-label={t('writingPage.directorReview.inlineTrayTitle')}
      data-testid="inline-manuscript-review-tray"
    >
      <div className="inline-review-tray__head">
        <span className="inline-review-tray__title">
          <FluentIcon name="review" width={14} height={14} />
          {t('writingPage.directorReview.inlineTrayTitle')}
        </span>
        <div className="inline-review-tray__head-actions">
          {pending.length > 0 ? (
            <Badge appearance="tint" color="subtle" size="small" shape="rounded">
              {t('writingPage.directorReview.pendingCount', { count: pending.length })}
            </Badge>
          ) : null}
          <Button
            appearance="subtle"
            size="small"
            type="button"
            icon={
              <FluentIcon name={collapsed ? 'chevronDown' : 'chevronUp'} width={12} height={12} />
            }
            aria-expanded={!collapsed}
            data-testid="inline-review-tray-toggle"
            onClick={() => setCollapsed((prev) => !prev)}
          >
            {t(collapsed ? 'agent.insight.expand' : 'agent.insight.collapse')}
          </Button>
        </div>
      </div>

      {!collapsed ? (
        <>
          {effectiveSandbox ? (
            <InlineNotice intent="warning" compact data-testid="inline-review-sandbox-notice">
              {t('writingPage.directorReview.sandboxReadonlyHint')}
            </InlineNotice>
          ) : null}

          {pending.map((item) => {
            const isBlock = item.severity === 'block';
            const isActive = activeAnnotationId === item.id;
            const isEditing = editingId === item.id;
            const matchIssueKey = resolveMatchIssueKey(item);
            const dimLabel = resolveReviewDimensionLabel(item.dimension, t, tOr);
            const displayLocation = item.location
              ? sanitizeEscalateTextForAuthor(item.location)
              : '';
            const displayExplanation = sanitizeEscalateTextForAuthor(item.explanation);
            return (
              <article
                key={item.id}
                className={`inline-review-card inline-review-card--${item.severity}${isActive ? ' is-active' : ''}`}
                data-testid="inline-review-card"
                data-annotation-id={item.id}
                data-severity={item.severity}
                onClick={() => onSelectAnnotation?.(item.id)}
              >
                <div className="inline-review-card__head">
                  <div className="inline-review-card__meta">
                    <span className="inline-review-card__dim">{dimLabel}</span>
                    {displayLocation ? <span>{displayLocation}</span> : null}
                  </div>
                  <Badge
                    appearance="tint"
                    color={isBlock ? 'danger' : 'warning'}
                    size="small"
                    shape="rounded"
                  >
                    {t(
                      isBlock
                        ? 'writingPage.directorReview.severityBlock'
                        : 'writingPage.directorReview.severityWarn',
                    )}
                  </Badge>
                </div>

                <p className="inline-review-card__explanation">{displayExplanation}</p>

                {matchIssueKey ? (
                  <InlineNotice
                    intent="warning"
                    compact
                    data-testid={`inline-review-match-notice-${item.id}`}
                  >
                    {t(matchIssueKey)}
                  </InlineNotice>
                ) : null}

                {item.quote || item.suggestion ? (
                  <div className="inline-review-diff">
                    {item.quote ? (
                      <p className="inline-review-diff__line inline-review-diff__line--old">
                        {item.quote}
                      </p>
                    ) : null}
                    {item.suggestion ? (
                      <p className="inline-review-diff__line inline-review-diff__line--new">
                        {item.suggestion}
                      </p>
                    ) : null}
                  </div>
                ) : null}

                {isEditing ? (
                  <div className="inline-review-card__edit" onClick={(e) => e.stopPropagation()}>
                    <Textarea
                      size="small"
                      rows={3}
                      value={draftText}
                      disabled={effectiveSandbox || busyId === item.id}
                      aria-label={t('writingPage.directorReview.editPlaceholder')}
                      placeholder={t('writingPage.directorReview.editPlaceholder')}
                      onChange={(_, d) => setDraftText(d.value)}
                    />
                    <div className="inline-review-card__actions">
                      <Button
                        appearance="subtle"
                        size="small"
                        type="button"
                        onClick={() => {
                          setEditingId(null);
                          setDraftText('');
                        }}
                      >
                        {t('writingPage.directorReview.cancelBtn')}
                      </Button>
                      <Button
                        appearance="primary"
                        size="small"
                        type="button"
                        disabled={
                          effectiveSandbox ||
                          matchIssueKey !== null ||
                          !draftText.trim() ||
                          busyId === item.id
                        }
                        data-testid={`inline-review-save-${item.id}`}
                        onClick={() => void saveEdit(item)}
                      >
                        {t('writingPage.directorReview.saveEditBtn')}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="inline-review-card__actions" onClick={(e) => e.stopPropagation()}>
                    <Button
                      appearance="subtle"
                      size="small"
                      type="button"
                      disabled={busyId === item.id}
                      data-testid={`inline-review-dismiss-${item.id}`}
                      onClick={() => handleDismiss(item)}
                    >
                      {t('writingPage.directorReview.keepOriginalBtn')}
                    </Button>
                    <Button
                      appearance="secondary"
                      size="small"
                      type="button"
                      disabled={effectiveSandbox || matchIssueKey !== null || busyId === item.id}
                      data-testid={`inline-review-edit-${item.id}`}
                      onClick={() => beginEdit(item)}
                    >
                      {t('writingPage.directorReview.editBtn')}
                    </Button>
                    <Button
                      appearance="primary"
                      size="small"
                      type="button"
                      disabled={
                        effectiveSandbox ||
                        matchIssueKey !== null ||
                        busyId === item.id ||
                        !item.suggestion
                      }
                      data-testid={`inline-review-accept-${item.id}`}
                      onClick={() => void handleAccept(item)}
                    >
                      {t('writingPage.directorReview.acceptBtn')}
                    </Button>
                  </div>
                )}
              </article>
            );
          })}

          {resolved.length > 0 ? (
            <Collapsible
              defaultOpen={false}
              className="five-signal-pass-fold"
              headerClassName="five-signal-pass-fold__head"
              bodyClassName="inline-review-resolved"
              header={
                <span>
                  {t('writingPage.directorReview.resolvedSummary', { count: resolved.length })}
                </span>
              }
            >
              {resolved.map((item) => {
                const decision = decisions[item.id];
                return (
                  <div key={item.id} className="five-signal-row five-signal-row--pass">
                    <span className="five-signal-row__name">
                      {resolveReviewDimensionLabel(item.dimension, t, tOr)}
                    </span>
                    <span>
                      {decision?.status === 'accepted'
                        ? t('writingPage.directorReview.statusAccepted')
                        : decision?.status === 'edited'
                          ? t('writingPage.directorReview.statusEdited')
                          : t('writingPage.directorReview.statusDismissed')}
                    </span>
                  </div>
                );
              })}
            </Collapsible>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
