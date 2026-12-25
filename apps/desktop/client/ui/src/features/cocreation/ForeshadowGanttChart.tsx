import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  Badge,
  Button,
  Field,
  FluentIcon,
  Input,
  Select,
  Textarea,
} from '../../shared/components/fluent';
import { AppDrawer, EmptyState, LoadingState, showAppToast } from '../../shared/components/shells';
import {
  getForeshadowGantt,
  hasWorldContinuityBridge,
  upsertForeshadowItem,
  type ForeshadowGanttProjectionDto,
  type ForeshadowKindDto,
  type ForeshadowStatusDto,
} from '../../shared/api/cocreationKernel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { canonicalProjectKey } from '../../shared/store/canonicalProjectPath';
import type { NovelChapterMeta } from '../../shared/store/novelChapterTypes';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { clampPercent, localizeCocreationError } from './helpers';
import './cocreation.css';
import { AlertBanner } from '../../shared/components/feedback';

export interface ForeshadowGanttChartProps {
  projectPath?: string;
  projectId?: string;
  sessionId?: string;
  currentChapterId?: string | null;
  currentChapterOrder: number;
  totalChapters?: number;
  readOnly?: boolean;
  onMutated?: () => void;
}

const KINDS: readonly ForeshadowKindDto[] = ['foreshadow', 'promise', 'info_gap', 'mystery'];
const STATUSES: readonly ForeshadowStatusDto[] = [
  'planted',
  'echoed',
  'overdue',
  'resolved',
  'abandoned',
];

function resolveBarVariant(
  kind: ForeshadowKindDto,
  status: ForeshadowStatusDto,
  isOverdue: boolean,
): string {
  if (isOverdue || status === 'overdue') return 'overdue';
  if (kind === 'info_gap' && status !== 'resolved' && status !== 'abandoned') return 'info_gap';
  return status;
}

/**
 * Resolve the true chapter ID matching the user-entered 1-based `plantedChapterOrder`
 * so retro-recording an earlier chapter's foreshadow (e.g. Ch.3 while editing Ch.10)
 * never misbinds `currentChapterId` (`ch-10`) onto `plantedChapter`.
 */
export function resolvePlantedChapterId(params: {
  plantedChapterOrder: number;
  currentChapterOrder: number;
  currentChapterId: string | null;
  chapters: readonly Pick<NovelChapterMeta, 'id' | 'sortOrder' | 'displayNumber'>[];
}): string | null {
  const normalizedCurrent =
    Number.isFinite(params.currentChapterOrder) && params.currentChapterOrder >= 1
      ? Math.floor(params.currentChapterOrder)
      : 1;
  const normalizedPlanted = Number.isFinite(params.plantedChapterOrder)
    ? Math.max(1, Math.floor(params.plantedChapterOrder))
    : normalizedCurrent;

  if (normalizedPlanted === normalizedCurrent && params.currentChapterId) {
    return params.currentChapterId;
  }

  if (params.chapters.length > 0) {
    const ordered = params.chapters.every(
      (ch) => typeof ch.sortOrder === 'number' && Number.isFinite(ch.sortOrder),
    )
      ? [...params.chapters].sort((a, b) => a.sortOrder - b.sortOrder)
      : params.chapters;

    const byIndex = ordered[normalizedPlanted - 1];
    if (byIndex?.id) return byIndex.id;

    const targetDisplay = String(normalizedPlanted);
    const byDisplay = ordered.find((ch) => ch.displayNumber?.trim() === targetDisplay);
    if (byDisplay?.id) return byDisplay.id;
  }

  return normalizedPlanted === normalizedCurrent ? params.currentChapterId : null;
}

export function ForeshadowGanttChart({
  projectPath: explicitProjectPath,
  projectId: explicitProjectId,
  sessionId: explicitSessionId,
  currentChapterId = null,
  currentChapterOrder,
  totalChapters,
  readOnly = false,
  onMutated,
}: ForeshadowGanttChartProps) {
  const storeLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const storeProjectPath = useAppStore((s) => s.currentProject?.path ?? '');
  const storeProjectId = useAppStore((s) => s.currentProject?.projectId ?? undefined);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const { t } = useI18n(storeLocale);

  const projectPath = explicitProjectPath ?? storeProjectPath;
  const projectId = explicitProjectId ?? storeProjectId;
  // Strictly preserve author-direct GUI semantics: only bind `sessionId` when explicitly provided.
  const sessionId = explicitSessionId;
  const bridgeReady = hasWorldContinuityBridge();
  const normalizedCurrentOrder = Math.max(1, Math.floor(currentChapterOrder || 1));

  const projectChapters = useMemo(
    () =>
      !storeProjectPath || sameProjectPath(projectPath, storeProjectPath) ? novelChapters : [],
    [novelChapters, projectPath, storeProjectPath],
  );
  const chapterCount = projectChapters.length;

  const [gantt, setGantt] = useState<ForeshadowGanttProjectionDto | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [showForm, setShowForm] = useState(false);
  const [kind, setKind] = useState<ForeshadowKindDto>('foreshadow');
  const [status, setStatus] = useState<ForeshadowStatusDto>('planted');
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [plantedOrder, setPlantedOrder] = useState(String(normalizedCurrentOrder));
  const [deadlineOrder, setDeadlineOrder] = useState('');
  const [holderCharacter, setHolderCharacter] = useState('');
  const [saving, setSaving] = useState(false);

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const scopeEpochRef = useRef(0);
  const activeProjectPathRef = useRef(projectPath);
  activeProjectPathRef.current = projectPath;
  const prevProjectKeyRef = useRef<string | null>(canonicalProjectKey(projectPath));
  const plantedOrderDirtyRef = useRef(false);
  const chapterScopeKey = `${currentChapterId ?? ''}\0${normalizedCurrentOrder}`;
  const prevChapterScopeKeyRef = useRef(chapterScopeKey);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      scopeEpochRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const nextProjectKey = canonicalProjectKey(projectPath);
    if (nextProjectKey !== prevProjectKeyRef.current) {
      prevProjectKeyRef.current = nextProjectKey;
      prevChapterScopeKeyRef.current = chapterScopeKey;
      scopeEpochRef.current += 1;
      reqSeqRef.current += 1;
      plantedOrderDirtyRef.current = false;
      setGantt(null);
      setSelectedId(null);
      setLoading(false);
      setError(null);
      setShowForm(false);
      setKind('foreshadow');
      setStatus('planted');
      setTitle('');
      setSummary('');
      setPlantedOrder(String(normalizedCurrentOrder));
      setDeadlineOrder('');
      setHolderCharacter('');
      setSaving(false);
    }
  }, [chapterScopeKey, normalizedCurrentOrder, projectPath]);

  useEffect(() => {
    if (chapterScopeKey !== prevChapterScopeKeyRef.current) {
      prevChapterScopeKeyRef.current = chapterScopeKey;
      plantedOrderDirtyRef.current = false;
      setPlantedOrder(String(normalizedCurrentOrder));
    } else if (!plantedOrderDirtyRef.current) {
      setPlantedOrder(String(normalizedCurrentOrder));
    }
  }, [chapterScopeKey, normalizedCurrentOrder]);

  const handleCloseForm = useCallback(() => {
    setShowForm(false);
    plantedOrderDirtyRef.current = false;
    setPlantedOrder(String(normalizedCurrentOrder));
  }, [normalizedCurrentOrder]);

  const handleToggleForm = useCallback(() => {
    setShowForm((prev) => {
      const next = !prev;
      plantedOrderDirtyRef.current = false;
      setPlantedOrder(String(normalizedCurrentOrder));
      return next;
    });
  }, [normalizedCurrentOrder]);

  const loadGantt = useCallback(async () => {
    if (!projectPath || !hasWorldContinuityBridge()) return;
    const reqSeq = ++reqSeqRef.current;
    const capturedScopeEpoch = scopeEpochRef.current;
    const capturedPath = projectPath;
    const startedWithStoreProject = Boolean(useAppStore.getState().currentProject?.path);
    const isStillCurrent = () =>
      mountedRef.current &&
      reqSeq === reqSeqRef.current &&
      capturedScopeEpoch === scopeEpochRef.current &&
      sameProjectPath(activeProjectPathRef.current, capturedPath) &&
      (!startedWithStoreProject ||
        explicitProjectPath !== undefined ||
        sameProjectPath(useAppStore.getState().currentProject?.path, capturedPath));

    setLoading(true);
    setError(null);
    try {
      const projection = await getForeshadowGantt({
        projectPath: capturedPath,
        projectId,
        currentChapterOrder: normalizedCurrentOrder,
        totalChapters: Math.max(totalChapters ?? chapterCount, normalizedCurrentOrder, 1),
        targetChapterId: currentChapterId,
      });
      if (!isStillCurrent()) return;
      setGantt(projection);
      setSelectedId((prev) => {
        if (prev && projection.rows.some((r) => r.itemId === prev)) return prev;
        return projection.rows[0]?.itemId ?? null;
      });
    } catch (err) {
      if (!isStillCurrent()) return;
      setError(localizeCocreationError(err, t, 'cocreation.common.loadFailed'));
    } finally {
      if (isStillCurrent()) {
        setLoading(false);
      }
    }
  }, [
    chapterCount,
    currentChapterId,
    explicitProjectPath,
    normalizedCurrentOrder,
    projectId,
    projectPath,
    t,
    totalChapters,
  ]);

  useEffect(() => {
    void loadGantt();
  }, [loadGantt]);

  const selectedRow = useMemo(
    () => gantt?.rows.find((r) => r.itemId === selectedId) ?? null,
    [gantt?.rows, selectedId],
  );

  const cursorPercent = useMemo(() => {
    if (!gantt) return 0;
    const span = Math.max(1, gantt.maxChapter - gantt.minChapter + 1);
    return clampPercent(((gantt.currentChapterOrder - gantt.minChapter) / span) * 100);
  }, [gantt]);

  const handleSaveItem = useCallback(async () => {
    if (!projectPath || readOnly || !title.trim()) return;
    const capturedScopeEpoch = scopeEpochRef.current;
    const capturedPath = projectPath;
    const startedWithStoreProject = Boolean(useAppStore.getState().currentProject?.path);
    const isScopeStillCurrent = () =>
      mountedRef.current &&
      capturedScopeEpoch === scopeEpochRef.current &&
      sameProjectPath(activeProjectPathRef.current, capturedPath) &&
      (!startedWithStoreProject ||
        explicitProjectPath !== undefined ||
        sameProjectPath(useAppStore.getState().currentProject?.path, capturedPath));

    setSaving(true);
    setError(null);
    try {
      const parsedPlanted = Math.max(
        1,
        Number.parseInt(plantedOrder, 10) || normalizedCurrentOrder || 1,
      );
      const parsedDeadline = deadlineOrder.trim()
        ? Math.max(parsedPlanted, Number.parseInt(deadlineOrder, 10) || parsedPlanted)
        : null;
      const resolvedPlantedChapter = resolvePlantedChapterId({
        plantedChapterOrder: parsedPlanted,
        currentChapterOrder: normalizedCurrentOrder,
        currentChapterId,
        chapters: projectChapters,
      });

      await upsertForeshadowItem({
        projectPath: capturedPath,
        projectId,
        ...(sessionId ? { sessionId } : {}),
        kind,
        title: title.trim(),
        summary: summary.trim() || undefined,
        plantedChapter: resolvedPlantedChapter,
        plantedChapterOrder: parsedPlanted,
        deadlineChapterOrder: parsedDeadline,
        holderCharacter: holderCharacter.trim() || null,
        status,
        actor: 'author',
        targetChapterId: currentChapterId,
      });
      if (!isScopeStillCurrent()) return;
      setTitle('');
      setSummary('');
      setPlantedOrder(String(normalizedCurrentOrder));
      plantedOrderDirtyRef.current = false;
      setDeadlineOrder('');
      setHolderCharacter('');
      setShowForm(false);
      showAppToast({ level: 'success', message: t('cocreation.foreshadow.toast.saved') });
      await loadGantt();
      if (!isScopeStillCurrent()) return;
      onMutated?.();
    } catch (err) {
      if (!isScopeStillCurrent()) return;
      const msg = localizeCocreationError(err, t, 'cocreation.common.actionFailed');
      setError(msg);
      showAppToast({ level: 'error', message: msg });
    } finally {
      if (mountedRef.current && capturedScopeEpoch === scopeEpochRef.current) {
        setSaving(false);
      }
    }
  }, [
    currentChapterId,
    deadlineOrder,
    explicitProjectPath,
    holderCharacter,
    kind,
    loadGantt,
    normalizedCurrentOrder,
    onMutated,
    plantedOrder,
    projectChapters,
    projectId,
    projectPath,
    readOnly,
    sessionId,
    status,
    summary,
    t,
    title,
  ]);

  if (!bridgeReady || !projectPath) {
    return (
      <EmptyState
        iconName="pin"
        decorated={false}
        title={t('cocreation.common.bridgeUnavailableTitle')}
        description={t('cocreation.common.bridgeUnavailableDesc')}
      />
    );
  }

  return (
    <div className="cc-stack" data-testid="cocreation-foreshadow-gantt">
      <div className="cc-row cc-row--between cc-row--wrap">
        <div className="cc-chip-list">
          <Badge size="small" appearance="tint" color="informative">
            {t('cocreation.foreshadow.legend.planted')}
          </Badge>
          <Badge size="small" appearance="tint" color="success">
            {t('cocreation.foreshadow.legend.resolved')}
          </Badge>
          <Badge size="small" appearance="tint" color="danger">
            {t('cocreation.foreshadow.legend.overdue')}
          </Badge>
          <Badge size="small" appearance="tint" color="brand">
            {t('cocreation.foreshadow.legend.infoGap')}
          </Badge>
        </div>
        <div className="cc-row">
          {!readOnly && (
            <Button
              size="small"
              appearance={showForm ? 'primary' : 'secondary'}
              icon={<FluentIcon name="add" />}
              data-testid="gantt-toggle-add-btn"
              onClick={handleToggleForm}
            >
              {t('cocreation.foreshadow.addButton')}
            </Button>
          )}
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="refresh" />}
            aria-label={t('cocreation.common.refresh')}
            disabled={loading}
            onClick={() => void loadGantt()}
          />
        </div>
      </div>

      {error && (
        <AlertBanner intent="error" role="alert">
          {error}
        </AlertBanner>
      )}

      {showForm && !readOnly && (
        <section className="cc-surface-card cc-surface-card--opaque" data-testid="gantt-add-form">
          <h3 className="cc-section-title">
            <FluentIcon name="pin" />
            {t('cocreation.foreshadow.formTitle')}
          </h3>
          <div className="cc-field-grid">
            <Field label={t('cocreation.foreshadow.field.title')} required>
              <Input
                value={title}
                onChange={(_, data) => setTitle(data.value)}
                placeholder={t('cocreation.foreshadow.field.titlePlaceholder')}
                data-testid="gantt-title-input"
              />
            </Field>
            <Field label={t('cocreation.foreshadow.field.kind')}>
              <Select
                aria-label={t('cocreation.foreshadow.field.kind')}
                value={kind}
                onChange={(_, data) => setKind(data.value as ForeshadowKindDto)}
              >
                {KINDS.map((k) => (
                  <option key={k} value={k}>
                    {t(`cocreation.foreshadow.kind.${k}`)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={t('cocreation.foreshadow.field.plantedChapter')}>
              <Input
                type="number"
                min={1}
                value={plantedOrder}
                data-testid="gantt-planted-order-input"
                onChange={(_, data) => {
                  plantedOrderDirtyRef.current = true;
                  setPlantedOrder(data.value);
                }}
              />
            </Field>
            <Field label={t('cocreation.foreshadow.field.deadlineChapter')}>
              <Input
                type="number"
                min={1}
                value={deadlineOrder}
                placeholder={t('cocreation.foreshadow.field.deadlinePlaceholder')}
                onChange={(_, data) => setDeadlineOrder(data.value)}
              />
            </Field>
            <Field label={t('cocreation.foreshadow.field.holderCharacter')}>
              <Input
                value={holderCharacter}
                placeholder={t('cocreation.foreshadow.field.holderPlaceholder')}
                onChange={(_, data) => setHolderCharacter(data.value)}
              />
            </Field>
            <Field label={t('cocreation.foreshadow.field.status')}>
              <Select
                aria-label={t('cocreation.foreshadow.field.status')}
                value={status}
                onChange={(_, data) => setStatus(data.value as ForeshadowStatusDto)}
              >
                {STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {t(`cocreation.foreshadow.status.${s}`)}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <Field label={t('cocreation.foreshadow.field.summary')}>
            <Textarea
              rows={2}
              value={summary}
              placeholder={t('cocreation.foreshadow.field.summaryPlaceholder')}
              onChange={(_, data) => setSummary(data.value)}
            />
          </Field>
          <div className="cc-row cc-row--between">
            <span className="cc-muted">{t('cocreation.foreshadow.formHint')}</span>
            <div className="cc-row">
              <Button size="small" onClick={handleCloseForm}>
                {t('cocreation.common.cancel')}
              </Button>
              <Button
                size="small"
                appearance="primary"
                disabled={saving || !title.trim()}
                data-testid="gantt-submit-btn"
                onClick={() => void handleSaveItem()}
              >
                {saving ? t('cocreation.common.saving') : t('cocreation.common.save')}
              </Button>
            </div>
          </div>
        </section>
      )}

      {loading ? (
        <LoadingState variant="skeleton" rows={4} label={t('cocreation.common.loading')} />
      ) : !gantt || gantt.rows.length === 0 ? (
        <EmptyState
          iconName="pin"
          decorated={false}
          title={t('cocreation.foreshadow.emptyTitle')}
          description={t('cocreation.foreshadow.emptyDesc')}
          primaryAction={
            !readOnly
              ? {
                  label: t('cocreation.foreshadow.addButton'),
                  onClick: () => {
                    plantedOrderDirtyRef.current = false;
                    setPlantedOrder(String(normalizedCurrentOrder));
                    setShowForm(true);
                  },
                }
              : undefined
          }
        />
      ) : (
        <>
          <div
            className="cc-gantt"
            role="region"
            aria-label={t('cocreation.foreshadow.ganttTitle')}
          >
            <div className="cc-gantt__header">
              <span>{t('cocreation.foreshadow.threadColumn')}</span>
              <div className="cc-gantt__axis">
                <span>{t('cocreation.common.chapterNumber', { order: gantt.minChapter })}</span>
                <span>
                  {t('cocreation.foreshadow.currentCursor', { order: gantt.currentChapterOrder })}
                </span>
                <span>{t('cocreation.common.chapterNumber', { order: gantt.maxChapter })}</span>
              </div>
            </div>
            <div className="cc-gantt__rows" data-testid="gantt-rows">
              {gantt.rows.map((row) => {
                const variant = resolveBarVariant(row.kind, row.status, row.isOverdue);
                const selected = row.itemId === selectedId;
                const trackStyle = { '--gantt-cursor': `${cursorPercent}%` } as CSSProperties;
                const barStyle = {
                  '--gantt-start': `${clampPercent(row.startPercent)}%`,
                  '--gantt-width': `${clampPercent(row.widthPercent)}%`,
                } as CSSProperties;
                return (
                  <Button
                    appearance="transparent"
                    size="small"
                    key={row.itemId}
                    type="button"
                    className={`cc-gantt__row${selected ? ' cc-gantt__row--selected' : ''}`}
                    data-testid={`gantt-row-${row.itemId}`}
                    onClick={() => setSelectedId(row.itemId)}
                  >
                    <span className="cc-gantt__label">
                      <span className="cc-gantt__title" title={row.title}>
                        {row.title}
                      </span>
                      <span className="cc-gantt__meta">
                        <span>{t(`cocreation.foreshadow.kind.${row.kind}`)}</span>
                        {row.holderCharacter && (
                          <Badge size="small" appearance="tint" color="brand">
                            {t('cocreation.foreshadow.holderBadge', { name: row.holderCharacter })}
                          </Badge>
                        )}
                      </span>
                    </span>
                    <span className="cc-gantt__track" style={trackStyle}>
                      <span className="cc-gantt__cursor" aria-hidden="true" />
                      <span
                        className={`cc-gantt__bar cc-gantt__bar--${variant}`}
                        style={barStyle}
                        data-gantt-variant={variant}
                      >
                        {t('cocreation.foreshadow.spanLabel', {
                          start: row.startChapter,
                          end: row.endChapter,
                        })}
                      </span>
                    </span>
                  </Button>
                );
              })}
            </div>
          </div>

          {selectedRow && (
            <section className="cc-surface-card" data-testid="gantt-selected-detail">
              <div className="cc-row cc-row--between cc-row--wrap">
                <span className="cc-section-title">{selectedRow.title}</span>
                <div className="cc-chip-list">
                  <Badge size="small" appearance="tint" color="brand">
                    {t(`cocreation.foreshadow.kind.${selectedRow.kind}`)}
                  </Badge>
                  <Badge
                    size="small"
                    appearance="tint"
                    color={
                      selectedRow.isOverdue
                        ? 'danger'
                        : selectedRow.status === 'resolved'
                          ? 'success'
                          : 'subtle'
                    }
                  >
                    {t(`cocreation.foreshadow.status.${selectedRow.status}`)}
                  </Badge>
                  {selectedRow.holderCharacter && (
                    <Badge size="small" appearance="outline" color="informative">
                      {t('cocreation.foreshadow.holderBadge', {
                        name: selectedRow.holderCharacter,
                      })}
                    </Badge>
                  )}
                </div>
              </div>
              <p className="cc-muted">
                {t('cocreation.foreshadow.detailLine', {
                  start: selectedRow.startChapter,
                  end: selectedRow.endChapter,
                  span: selectedRow.spanChapters,
                })}
                {selectedRow.deadlineChapter !== null
                  ? ` · ${t('cocreation.foreshadow.deadlineNote', { chapter: selectedRow.deadlineChapter })}`
                  : ''}
              </p>
            </section>
          )}
        </>
      )}
    </div>
  );
}

export interface ForeshadowGanttDrawerProps extends ForeshadowGanttChartProps {
  open: boolean;
  onClose: () => void;
}

export function ForeshadowGanttDrawer({
  open,
  onClose,
  ...chartProps
}: ForeshadowGanttDrawerProps) {
  const storeLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(storeLocale);

  return (
    <AppDrawer
      modalId="cocreation-foreshadow-gantt-drawer"
      open={open}
      onClose={onClose}
      size="xl"
      iconName="pin"
      title={t('cocreation.foreshadow.ganttTitle')}
      subtitle={t('cocreation.foreshadow.ganttSubtitle')}
      data-testid="cocreation-foreshadow-gantt-drawer"
    >
      <ForeshadowGanttChart {...chartProps} />
    </AppDrawer>
  );
}

export default ForeshadowGanttDrawer;
