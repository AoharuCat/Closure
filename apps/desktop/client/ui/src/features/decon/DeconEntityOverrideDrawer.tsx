import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DeconDictionaryEntry,
  DeconEffectiveEntity,
  DeconMutateEntityOverrideInput,
} from '@closure/shared-contracts';
import { Badge, Button, Checkbox, FluentIcon, Input } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { SpringCollapse } from '../../shared/components/motion';
import { useRetainedValue } from '../../shared/hooks/useRetainedValue';
import { SegmentedControl, type SegmentedOption } from '../../shared/components/SegmentedControl';
import { AppDrawer, requestConfirm, showAppToast } from '../../shared/components/shells';
import { VirtualList } from '../../shared/components/VirtualList';
import {
  deconMutateEntityOverride,
  deconQuerySlice,
  hasDeconMutateEntityOverride,
  hasDeconQuerySlice,
} from '../../shared/api/decon';
import type { DeconTranslateFn } from './DeconCanonBrowserView';
import {
  DECON_ENTITY_TYPES,
  DeconEntityInlineEditor,
  type DeconEntityType,
} from './DeconEntityInlineEditor';

type TypeFilter = 'all' | DeconEntityType;
const PAGE_SIZE = 50;
const DICT_PAGE_LIMIT = 100;
const DICT_PREVIEW_CAP = 500;

export interface DeconEntityOverrideDrawerProps {
  open: boolean;
  onClose: () => void;
  jobId: string | null;
  projectPath?: string;
  projectId?: string;
  readOnly?: boolean;
  onMutated?: () => void;
  t: DeconTranslateFn;
}

export function DeconEntityOverrideDrawer({
  open,
  onClose,
  jobId,
  projectPath,
  projectId,
  readOnly = false,
  onMutated,
  t,
}: DeconEntityOverrideDrawerProps) {
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [includeIgnored, setIncludeIgnored] = useState(false);
  const [items, setItems] = useState<DeconEffectiveEntity[]>([]);
  const [dictEntries, setDictEntries] = useState<DeconDictionaryEntry[] | null>(null);
  const [totalCount, setTotalCount] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [overrideCount, setOverrideCount] = useState(0);
  const [ignoredCount, setIgnoredCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [stalePasses, setStalePasses] = useState<string[]>([]);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const retainedJobId = useRetainedValue(jobId);
  const reqSeqRef = useRef(0);
  const dictForJobRef = useRef<string | null>(null);

  const canQuery = Boolean(jobId) && hasDeconQuerySlice();
  const canWrite = !readOnly && Boolean(jobId) && hasDeconMutateEntityOverride();

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (open) {
      dictForJobRef.current = null;
      setDictEntries(null);
      setSelectedName(null);
    }
  }, [open, jobId]);

  const fetchDictionaryPreview = useCallback(
    async (targetJobId: string, seq: number): Promise<DeconDictionaryEntry[]> => {
      const collected: DeconDictionaryEntry[] = [];
      let dictOffset = 0;
      while (collected.length < DICT_PREVIEW_CAP) {
        const dRes = await deconQuerySlice({
          jobId: targetJobId,
          slice: 'dictionary',
          offset: dictOffset,
          limit: DICT_PAGE_LIMIT,
          ...(projectPath ? { projectPath } : {}),
          ...(projectId ? { projectId } : {}),
        });
        if (seq !== reqSeqRef.current || !dRes.ok || dRes.slice !== 'dictionary') break;
        collected.push(...dRes.items);
        if (!dRes.hasMore || dRes.items.length === 0) break;
        dictOffset += dRes.items.length;
      }
      return collected.slice(0, DICT_PREVIEW_CAP);
    },
    [projectPath, projectId],
  );

  const loadSlice = useCallback(
    async (offset: number, append: boolean) => {
      if (!open || !jobId || !hasDeconQuerySlice()) return;
      if (
        !append &&
        offset === 0 &&
        dictForJobRef.current === jobId &&
        (typeFilter !== 'all' || Boolean(debouncedSearch))
      ) {
        return;
      }
      const seq = ++reqSeqRef.current;
      setLoading(true);
      try {
        const res = await deconQuerySlice({
          jobId,
          slice: 'entities',
          offset,
          limit: PAGE_SIZE,
          ...(typeFilter !== 'all' ? { type: typeFilter } : {}),
          ...(debouncedSearch ? { search: debouncedSearch } : {}),
          ...(includeIgnored ? { includeIgnored: true } : {}),
          ...(projectPath ? { projectPath } : {}),
          ...(projectId ? { projectId } : {}),
        });
        if (seq !== reqSeqRef.current) return;
        if (res.ok && res.slice === 'entities') {
          const isUnfilteredEmpty =
            !append &&
            offset === 0 &&
            res.totalCount === 0 &&
            res.overrideCount === 0 &&
            res.ignoredCount === 0 &&
            typeFilter === 'all' &&
            !debouncedSearch;
          if (isUnfilteredEmpty) {
            const preview = await fetchDictionaryPreview(jobId, seq);
            if (seq !== reqSeqRef.current) return;
            if (preview.length > 0) {
              dictForJobRef.current = jobId;
              setDictEntries(preview);
              setItems([]);
              setTotalCount(preview.length);
              setHasMore(false);
              setOverrideCount(0);
              setIgnoredCount(0);
              return;
            }
          }
          dictForJobRef.current = null;
          setDictEntries(null);
          setItems((prev) => (append ? [...prev, ...res.items] : res.items));
          setTotalCount(res.totalCount);
          setHasMore(res.hasMore);
          setOverrideCount(res.overrideCount);
          setIgnoredCount(res.ignoredCount);
        } else if (!append) {
          dictForJobRef.current = null;
          setDictEntries(null);
          setItems([]);
          setTotalCount(0);
          setHasMore(false);
        }
      } catch {
        if (seq === reqSeqRef.current && !append) {
          dictForJobRef.current = null;
          setDictEntries(null);
          setItems([]);
          setHasMore(false);
        }
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [
      open,
      jobId,
      typeFilter,
      debouncedSearch,
      includeIgnored,
      projectPath,
      projectId,
      fetchDictionaryPreview,
    ],
  );

  useEffect(() => {
    if (open) void loadSlice(0, false);
  }, [open, loadSlice]);

  const typeOptions = useMemo<readonly SegmentedOption<TypeFilter>[]>(
    () => [
      { value: 'all', label: t('decon.entityDrawer.typeAll') },
      ...DECON_ENTITY_TYPES.map((type) => ({ value: type, label: t(`decon.entityType.${type}`) })),
    ],
    [t],
  );

  const isDictPreview = dictEntries !== null;
  const filteredDictEntries = useMemo(() => {
    if (!dictEntries) return [];
    const q = search.trim().toLowerCase();
    return dictEntries.filter(
      (entry) =>
        (typeFilter === 'all' || entry.type === typeFilter) &&
        (!q || entry.name.toLowerCase().includes(q)),
    );
  }, [dictEntries, typeFilter, search]);
  const displayCount = isDictPreview ? filteredDictEntries.length : totalCount;
  const listEmpty = isDictPreview ? filteredDictEntries.length === 0 : items.length === 0;

  const mergeCandidates = useMemo(
    () => items.filter((e) => e.canonicalName !== selectedName && !e.overrideState?.ignored),
    [items, selectedName],
  );

  const runMutate = async (payload: DeconMutateEntityOverrideInput, successKey: string) => {
    if (!canWrite || mutating) return;
    setMutating(true);
    try {
      const res = await deconMutateEntityOverride({
        ...payload,
        ...(projectPath ? { projectPath } : {}),
        ...(projectId ? { projectId } : {}),
      });
      if (!res.ok) {
        showAppToast({
          level: 'error',
          message: res.message || t('decon.entityDrawer.saveFailed'),
        });
        return;
      }
      setOverrideCount(res.overrideCount);
      setIgnoredCount(res.ignoredCount);
      setStalePasses(res.downstreamStalePasses);
      showAppToast({ level: 'success', message: t(successKey) });
      onMutated?.();
      await loadSlice(0, false);
    } catch {
      showAppToast({ level: 'error', message: t('decon.entityDrawer.saveFailed') });
    } finally {
      setMutating(false);
    }
  };

  const handleMerge = async (source: DeconEffectiveEntity, targetName: string) => {
    if (!jobId || !targetName || targetName === source.canonicalName) return;
    const ok = await requestConfirm({
      title: t('decon.entityDrawer.mergeConfirmTitle'),
      message: t('decon.entityDrawer.mergeConfirmBody', {
        from: source.canonicalName,
        to: targetName,
      }),
      confirmLabel: t('decon.entityDrawer.mergeAction'),
    });
    if (!ok) return;
    await runMutate(
      {
        jobId,
        action: 'upsert_merge',
        sourceCanonical: source.overrideState?.sourceCanonical ?? source.canonicalName,
        targetName,
      },
      'decon.entityDrawer.mergedToast',
    );
    setSelectedName(targetName);
  };

  const handleResetAll = async () => {
    if (!jobId || overrideCount === 0) return;
    const ok = await requestConfirm({
      title: t('decon.entityDrawer.resetAllConfirmTitle'),
      message: t('decon.entityDrawer.resetAllConfirmBody', { count: overrideCount }),
      confirmLabel: t('decon.entityDrawer.resetAll'),
      variant: 'danger',
    });
    if (!ok) return;
    await runMutate({ jobId, action: 'reset_all' }, 'decon.entityDrawer.resetAllToast');
    setSelectedName(null);
  };

  return (
    <AppDrawer
      modalId="decon-entity-override-drawer"
      open={open}
      onClose={onClose}
      side="right"
      size="lg"
      iconName="people"
      title={t('decon.entityDrawer.title')}
      subtitle={t('decon.entityDrawer.subtitle', {
        total: displayCount,
        overridden: isDictPreview ? 0 : overrideCount,
        ignored: isDictPreview ? 0 : ignoredCount,
      })}
      data-testid="decon-entity-override-drawer"
      headerActions={
        overrideCount > 0 ? (
          <Button
            size="small"
            appearance="subtle"
            disabled={!canWrite || mutating}
            data-decon-action="entity-reset-all"
            onClick={() => void handleResetAll()}
          >
            {t('decon.entityDrawer.resetAll')}
          </Button>
        ) : undefined
      }
    >
      <div className="decon-entity-drawer">
        {readOnly && (
          <InlineNotice intent="info" compact data-testid="decon-entity-readonly-notice">
            {t('decon.entityDrawer.readOnlyNotice')}
          </InlineNotice>
        )}
        {isDictPreview && (
          <InlineNotice intent="info" compact data-testid="decon-entity-dict-preview-notice">
            {t('decon.entityDrawer.dictionaryPreviewNotice')}
          </InlineNotice>
        )}
        {stalePasses.length > 0 && (
          <InlineNotice intent="warning" compact data-testid="decon-entity-stale-notice">
            {t('decon.entityDrawer.stalePassesNotice', { count: stalePasses.length })}
          </InlineNotice>
        )}
        <div className="decon-entity-toolbar">
          <Input
            size="small"
            className="decon-unit-filter"
            contentBefore={<FluentIcon name="search" />}
            placeholder={t('decon.entityDrawer.searchPlaceholder')}
            value={search}
            data-decon-field="entity-search"
            onChange={(_e, data) => setSearch(data.value)}
          />
          <SegmentedControl<TypeFilter>
            options={typeOptions}
            value={typeFilter}
            onChange={setTypeFilter}
            size="sm"
            variant="compact"
            aria-label={t('decon.entityDrawer.typeFilterAria')}
            data-testid="decon-entity-type-filter"
          />
          {!isDictPreview && (
            <Checkbox
              label={t('decon.entityDrawer.showIgnored')}
              checked={includeIgnored}
              onChange={(_e, data) => setIncludeIgnored(Boolean(data.checked))}
            />
          )}
        </div>
        {!canQuery ? (
          <div className="materials-empty decon-filter-empty">{t('decon.entityDrawer.empty')}</div>
        ) : isDictPreview ? (
          <VirtualList
            className="decon-entity-list"
            items={filteredDictEntries}
            estimateSize={48}
            scrollMode="self"
            getItemKey={(entry) => `${entry.type}:${entry.name}`}
            renderItem={(entry) => (
              <div
                key={`${entry.type}:${entry.name}`}
                className="decon-entity-row"
                data-decon-entity-dict-row={entry.name}
              >
                <div className="decon-entity-row-head">
                  <span className="decon-entity-row-title">{entry.name}</span>
                  <span className="decon-entity-row-badges">
                    <Badge size="small" appearance="tint" color="subtle">
                      {t(`decon.entityType.${entry.type}`)}
                    </Badge>
                  </span>
                </div>
              </div>
            )}
          />
        ) : (
          <VirtualList
            className="decon-entity-list"
            items={items}
            estimateSize={64}
            scrollMode="self"
            getItemKey={(entity) => entity.canonicalName}
            footer={
              hasMore ? (
                <div className="decon-entity-more">
                  <Button
                    size="small"
                    appearance="secondary"
                    disabled={loading}
                    onClick={() => void loadSlice(items.length, true)}
                  >
                    {t('decon.action.loadMore')}
                  </Button>
                </div>
              ) : undefined
            }
            renderItem={(entity) => {
              const isSelected = selectedName === entity.canonicalName;
              const isIgnored = entity.overrideState?.ignored === true;
              const isOverridden = entity.overrideState?.overridden === true;
              return (
                <div
                  key={entity.canonicalName}
                  className={`decon-entity-row${isSelected ? ' is-selected' : ''}${isIgnored ? ' is-ignored' : ''}`}
                  data-decon-entity-row={entity.canonicalName}
                >
                  <Button
                    size="small"
                    appearance="subtle"
                    className="decon-entity-row-head"
                    onClick={() =>
                      setSelectedName((prev) =>
                        prev === entity.canonicalName ? null : entity.canonicalName,
                      )
                    }
                  >
                    <span className="decon-entity-row-title">{entity.canonicalName}</span>
                    <span className="decon-entity-row-badges">
                      <Badge size="small" appearance="tint" color="subtle">
                        {t(`decon.entityType.${entity.type}`)}
                      </Badge>
                      {isIgnored ? (
                        <Badge size="small" appearance="tint" color="warning">
                          {t('decon.entityDrawer.badgeIgnored')}
                        </Badge>
                      ) : isOverridden ? (
                        <Badge size="small" appearance="tint" color="brand">
                          {t('decon.entityDrawer.badgeEdited')}
                        </Badge>
                      ) : null}
                    </span>
                  </Button>
                  <SpringCollapse open={isSelected}>
                    {retainedJobId ? (
                      <DeconEntityInlineEditor
                        jobId={retainedJobId}
                        entity={entity}
                        mergeCandidates={mergeCandidates}
                        canWrite={canWrite}
                        mutating={mutating}
                        onMutate={runMutate}
                        onMerge={handleMerge}
                        t={t}
                      />
                    ) : null}
                  </SpringCollapse>
                </div>
              );
            }}
          />
        )}
        {!loading && canQuery && listEmpty && (
          <div className="materials-empty decon-filter-empty">{t('decon.entityDrawer.empty')}</div>
        )}
      </div>
    </AppDrawer>
  );
}
