import { useId, useMemo, useState, type KeyboardEvent } from 'react';
import {
  RATING_SCOPE_TAGS,
  type CommitmentRevisionEntry,
  type RatingScopeTag,
} from '@closure/shared-contracts';
import { Badge, Button, Field, FluentIcon, Input, Select } from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { SpringCollapse } from '../../shared/components/motion';
import { useAppStore } from '../../shared/store/appStore';
import { randomUUID } from '../../shared/util/id';
import { resolveUiAllowAdult } from '../craft/craftHubNavigation';
import { AutoGrowTextarea } from '../outline/AutoGrowTextarea';
import { notifySandboxReadonly } from '../tour/sandboxGuard';
import { humanizeCommitmentType } from './genreContractHelpers';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface CommitmentRefItem {
  id?: string;
  type: string;
  content: string;
}

export interface CommitmentRevisionsSectionProps {
  commitments: readonly CommitmentRefItem[];
  projectPath?: string;
  isReadOnly: boolean;
  resolvedLocale: string;
  t: Translate;
}

const MAX_CONTENT_LEN = 600;
const MAX_REASON_LEN = 400;

function readRevisions(rawBrief: unknown): CommitmentRevisionEntry[] {
  const brief =
    rawBrief && typeof rawBrief === 'object' ? (rawBrief as Record<string, unknown>) : null;
  if (!Array.isArray(brief?.commitment_revisions)) return [];
  return brief.commitment_revisions.filter(
    (entry): entry is CommitmentRevisionEntry =>
      Boolean(entry) &&
      typeof entry === 'object' &&
      typeof (entry as CommitmentRevisionEntry).id === 'string' &&
      typeof (entry as CommitmentRevisionEntry).content === 'string' &&
      typeof (entry as CommitmentRevisionEntry).reason === 'string',
  );
}

function getCommitmentOptionId(item: CommitmentRefItem, index: number): string {
  return item.id && item.id.trim().length > 0 ? item.id.trim() : `commitment:${index + 1}`;
}

function formatRevisionTime(iso: string | undefined, locale: string): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(parsed));
  } catch {
    return iso;
  }
}

const metaRowStyle = {
  display: 'flex',
  flexWrap: 'wrap' as const,
  gap: 'var(--space-2xs)',
  alignItems: 'center',
};

const formStackStyle = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 'var(--space-xs)',
};

export function CommitmentRevisionsSection({
  commitments,
  projectPath,
  isReadOnly,
  resolvedLocale,
  t,
}: CommitmentRevisionsSectionProps) {
  const localId = useId();
  const rawBrief = useAppStore((s) => s.creativeFields.creative_brief);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const currentProject = useAppStore((s) => s.currentProject);
  const projectWritingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const updateField = useAppStore((s) => s.updateField);

  const allowAdult = useMemo(
    () => resolveUiAllowAdult(currentProject, projectWritingRulesByPath),
    [currentProject, projectWritingRulesByPath],
  );

  const [expanded, setExpanded] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [supersedesId, setSupersedesId] = useState('');
  const [chapterId, setChapterId] = useState('');
  const [content, setContent] = useState('');
  const [reason, setReason] = useState('');
  const [ratingScope, setRatingScope] = useState<RatingScopeTag>('general');

  const [prevProjectPath, setPrevProjectPath] = useState(projectPath);
  if (prevProjectPath !== projectPath) {
    setPrevProjectPath(projectPath);
    setExpanded(false);
    setFormOpen(false);
  }

  const allRevisions = useMemo(() => readRevisions(rawBrief), [rawBrief]);

  // Fail-closed: hide adult_only revisions completely when adult track is not enabled.
  const visibleRevisions = useMemo(() => {
    const filtered = allowAdult
      ? allRevisions
      : allRevisions.filter((rev) => rev.ratingScope !== 'adult_only');
    return filtered
      .map((rev, idx) => ({ rev, idx, ts: rev.createdAtIso ? Date.parse(rev.createdAtIso) : NaN }))
      .sort((a, b) => {
        const aValid = !Number.isNaN(a.ts);
        const bValid = !Number.isNaN(b.ts);
        if (aValid && bValid && a.ts !== b.ts) return b.ts - a.ts;
        if (aValid !== bValid) return bValid ? 1 : -1;
        return b.idx - a.idx;
      })
      .map((entry) => entry.rev);
  }, [allRevisions, allowAdult]);

  const chapterLabelById = useMemo(() => {
    const map = new Map<string, string>();
    const sorted = [...novelChapters].sort((a, b) => a.sortOrder - b.sortOrder);
    for (const ch of sorted) {
      const num = ch.displayNumber?.trim() || String(ch.sortOrder + 1);
      map.set(ch.id, `${num} · ${ch.title}`);
    }
    return map;
  }, [novelChapters]);

  const sortedChapters = useMemo(
    () => [...novelChapters].sort((a, b) => a.sortOrder - b.sortOrder),
    [novelChapters],
  );

  const commitmentLabelById = useMemo(() => {
    const map = new Map<string, string>();
    commitments.forEach((c, idx) => {
      const id = getCommitmentOptionId(c, idx);
      const label = humanizeCommitmentType(c.type, t);
      const preview = c.content.trim().slice(0, 24);
      map.set(id, preview ? `${label} · ${preview}` : label);
    });
    return map;
  }, [commitments, t]);

  const resetForm = () => {
    setSupersedesId('');
    setChapterId('');
    setContent('');
    setReason('');
    setRatingScope('general');
    setFormOpen(false);
  };

  const handleSubmit = () => {
    if (isReadOnly) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const trimmedContent = content.trim().slice(0, MAX_CONTENT_LEN);
    const trimmedReason = reason.trim().slice(0, MAX_REASON_LEN);
    if (!trimmedContent || !trimmedReason) return;

    const entry: CommitmentRevisionEntry = {
      id: `crev-${randomUUID()}`,
      content: trimmedContent,
      reason: trimmedReason,
      createdAtIso: new Date().toISOString(),
      ...(supersedesId ? { supersedesCommitmentId: supersedesId } : {}),
      ...(chapterId ? { effectiveFromChapterId: chapterId } : {}),
      ...(allowAdult ? { ratingScope } : {}),
    };

    const baseBrief =
      rawBrief && typeof rawBrief === 'object' ? (rawBrief as Record<string, unknown>) : {};
    // Preserve all existing revisions including any hidden adult_only entries.
    updateField('creative_brief', {
      ...baseBrief,
      rawRequirement: typeof baseBrief.rawRequirement === 'string' ? baseBrief.rawRequirement : '',
      commitment_revisions: [...allRevisions, entry],
    });
    resetForm();
  };

  const handleFormKeyDown = (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      resetForm();
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const bodyId = `${localId}-revisions-body`;
  const canSave = content.trim().length > 0 && reason.trim().length > 0;

  return (
    <div className="overview-contract-group" data-testid="overview-commitment-revisions-section">
      <div className="overview-contract-group__head">
        <div className="overview-setup-deck__title-row">
          <span className="overview-contract-label">{t('overview.contractRevisionsTitle')}</span>
          {visibleRevisions.length > 0 && (
            <Badge
              size="small"
              appearance="tint"
              color="informative"
              data-testid="overview-commitment-revisions-badge"
            >
              {t('overview.contractRevisionsCount', { count: visibleRevisions.length })}
            </Badge>
          )}
        </div>
        <Button
          size="small"
          appearance="subtle"
          data-testid="overview-commitment-revisions-toggle"
          aria-expanded={expanded}
          aria-controls={expanded ? bodyId : undefined}
          icon={
            <FluentIcon
              name="chevronDown"
              className={`overview-chevron${expanded ? ' is-open' : ''}`}
            />
          }
          iconPosition="after"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? t('overview.philosophy.collapse') : t('overview.philosophy.expand')}
        </Button>
      </div>

      <SpringCollapse open={expanded} id={bodyId} className="overview-collapse-host">
        <div style={formStackStyle}>
          {!isReadOnly && (
            <div className="overview-contract-group__head">
              <Button
                size="small"
                appearance="secondary"
                icon={<FluentIcon name="add" />}
                data-testid="overview-commitment-revision-add-open-btn"
                onClick={() => setFormOpen((prev) => !prev)}
              >
                {t('overview.contractRevisionAddBtn')}
              </Button>
            </div>
          )}

          <SpringCollapse open={!isReadOnly && formOpen} className="overview-collapse-host">
            <div
              className="overview-contract-editor-card"
              data-testid="overview-commitment-revision-form"
            >
              <div style={formStackStyle}>
                <Field label={t('overview.contractRevisionSupersedesLabel')}>
                  <Select
                    size="small"
                    data-testid="overview-commitment-revision-supersedes"
                    value={supersedesId}
                    onChange={(_, d) => setSupersedesId(d.value)}
                  >
                    <option value="">{t('overview.contractRevisionSupersedesNone')}</option>
                    {commitments.map((c, idx) => {
                      const optId = getCommitmentOptionId(c, idx);
                      return (
                        <option key={optId} value={optId}>
                          {commitmentLabelById.get(optId) ?? optId}
                        </option>
                      );
                    })}
                  </Select>
                </Field>

                <Field label={t('overview.contractRevisionChapterLabel')}>
                  <Select
                    size="small"
                    data-testid="overview-commitment-revision-chapter"
                    value={chapterId}
                    onChange={(_, d) => setChapterId(d.value)}
                  >
                    <option value="">{t('overview.contractRevisionChapterNone')}</option>
                    {sortedChapters.map((ch) => (
                      <option key={ch.id} value={ch.id}>
                        {chapterLabelById.get(ch.id) ?? ch.title}
                      </option>
                    ))}
                  </Select>
                </Field>

                <Field label={t('overview.contractRevisionContentLabel')} required>
                  <AutoGrowTextarea
                    size="small"
                    rows={2}
                    maxLength={MAX_CONTENT_LEN}
                    className="overview-contract-editor__textarea"
                    textareaTestId="overview-commitment-revision-content"
                    placeholder={t('overview.contractRevisionContentPlaceholder')}
                    value={content}
                    onChange={(_, d) => setContent(d.value)}
                    onKeyDown={handleFormKeyDown}
                  />
                </Field>

                <Field label={t('overview.contractRevisionReasonLabel')} required>
                  <Input
                    size="small"
                    maxLength={MAX_REASON_LEN}
                    data-testid="overview-commitment-revision-reason"
                    placeholder={t('overview.contractRevisionReasonPlaceholder')}
                    value={reason}
                    onChange={(_, d) => setReason(d.value)}
                    onKeyDown={handleFormKeyDown}
                  />
                </Field>

                {allowAdult && (
                  <Field label={t('overview.contractRevisionScopeLabel')}>
                    <SegmentedControl
                      size="sm"
                      aria-label={t('overview.contractRevisionScopeLabel')}
                      value={ratingScope}
                      onChange={(val) => setRatingScope(val as RatingScopeTag)}
                      options={RATING_SCOPE_TAGS.map((scope) => ({
                        value: scope,
                        label:
                          scope === 'adult_only'
                            ? t('overview.contractRevisionScopeAdult')
                            : t('overview.contractRevisionScopeGeneral'),
                        testId: `overview-commitment-revision-scope-${scope}`,
                      }))}
                    />
                  </Field>
                )}

                <div className="overview-contract-editor__actions">
                  <span className="overview-contract-editor__hint">
                    {t('overview.contractEditShortcutHint')}
                  </span>
                  <div className="overview-contract-editor__btns">
                    <Button
                      size="small"
                      appearance="subtle"
                      data-testid="overview-commitment-revision-cancel-btn"
                      onClick={resetForm}
                    >
                      {t('overview.contractCancel')}
                    </Button>
                    <Button
                      size="small"
                      appearance="primary"
                      disabled={!canSave}
                      data-testid="overview-commitment-revision-save-btn"
                      onClick={handleSubmit}
                    >
                      {t('overview.contractRevisionSaveBtn')}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          </SpringCollapse>

          {visibleRevisions.length > 0 ? (
            <ul
              className="overview-contract-rules"
              data-testid="overview-commitment-revisions-list"
            >
              {visibleRevisions.map((rev) => {
                const chapterLabel = rev.effectiveFromChapterId
                  ? (chapterLabelById.get(rev.effectiveFromChapterId) ?? rev.effectiveFromChapterId)
                  : null;
                const targetLabel = rev.supersedesCommitmentId
                  ? (commitmentLabelById.get(rev.supersedesCommitmentId) ??
                    rev.supersedesCommitmentId)
                  : null;
                const timeLabel = formatRevisionTime(rev.createdAtIso, resolvedLocale);
                return (
                  <li
                    key={rev.id}
                    className="overview-contract-rule"
                    data-testid={`overview-commitment-revision-item-${rev.id}`}
                  >
                    <div className="overview-contract-rule__copy">
                      <p className="overview-contract-rule-text">{rev.content}</p>
                      <span className="overview-philosophy__hint">
                        {t('overview.contractRevisionReasonPrefix', { reason: rev.reason })}
                      </span>
                      <div style={metaRowStyle}>
                        {chapterLabel && (
                          <Badge size="small" appearance="outline" color="subtle">
                            {t('overview.contractRevisionChapterTag', { chapter: chapterLabel })}
                          </Badge>
                        )}
                        {targetLabel && (
                          <Badge size="small" appearance="tint" color="brand">
                            {t('overview.contractRevisionSupersedesTag', { target: targetLabel })}
                          </Badge>
                        )}
                        {allowAdult && rev.ratingScope === 'adult_only' && (
                          <Badge size="small" appearance="tint" color="warning">
                            {t('overview.contractRevisionScopeAdult')}
                          </Badge>
                        )}
                        {timeLabel && (
                          <span className="overview-philosophy__hint">{timeLabel}</span>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="overview-empty-hint">{t('overview.contractRevisionsEmpty')}</p>
          )}
        </div>
      </SpringCollapse>
    </div>
  );
}
