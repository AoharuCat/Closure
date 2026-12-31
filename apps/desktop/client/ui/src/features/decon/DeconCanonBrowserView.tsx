import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, FluentIcon, Input, ToggleButton } from '../../shared/components/fluent';
import { PanelEmpty } from '../../shared/components/panel';
import { VirtualList } from '../../shared/components/VirtualList';
import { deconQuerySlice, hasDeconQuerySlice } from '../../shared/api/decon';
import type { useDeconStore } from '../../shared/store/deconStore';
import { isDeconCanonPayloadLike } from './deconView';
import { DeconCanonEntryCard, renderDeconTruncatedHint } from './DeconCanonEntryCard';

export { renderDeconTruncatedHint };

export type DeconDetailData = NonNullable<ReturnType<typeof useDeconStore.getState>['deconDetail']>;
export type DeconCanonEntryList = DeconDetailData['canon'];
export type DeconTranslateFn = (key: string, vars?: Record<string, string | number>) => string;

type CanonFlatRow =
  | { kind: 'header'; key: string; domain: string; count: number }
  | { kind: 'entry'; key: string; domain: string; entry: DeconCanonEntryList[number] };
const CANON_PAGE_SIZE = 40;
const CANON_DOMAINS = ['world', 'rule', 'character', 'tone', 'timeline', 'relationship'] as const;
type CanonDomain = (typeof CANON_DOMAINS)[number];

export interface DeconCanonBrowserViewProps {
  jobId?: string;
  projectPath?: string;
  projectId?: string;
  canon: DeconCanonEntryList;
  canonDomainFilter: string;
  onSelectDomainFilter: (domain: string) => void;
  canonAiView: boolean;
  onToggleAiView: () => void;
  t: DeconTranslateFn;
}

export const DeconCanonBrowserView = memo(function DeconCanonBrowserView({
  jobId,
  projectPath,
  projectId,
  canon,
  canonDomainFilter,
  onSelectDomainFilter,
  canonAiView,
  onToggleAiView,
  t,
}: DeconCanonBrowserViewProps) {
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [slicedItems, setSlicedItems] = useState<DeconCanonEntryList | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const reqSeqRef = useRef(0);
  const useSlice = Boolean(jobId) && hasDeconQuerySlice();

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const loadCanonSlice = useCallback(
    async (offset: number, append: boolean) => {
      if (!jobId || !hasDeconQuerySlice()) return;
      const seq = ++reqSeqRef.current;
      setLoading(true);
      try {
        const res = await deconQuerySlice({
          jobId,
          slice: 'canon',
          offset,
          limit: CANON_PAGE_SIZE,
          ...(canonDomainFilter !== 'all' &&
          CANON_DOMAINS.includes(canonDomainFilter as CanonDomain)
            ? { domain: canonDomainFilter as CanonDomain }
            : {}),
          ...(debouncedSearch ? { search: debouncedSearch } : {}),
          ...(projectPath ? { projectPath } : {}),
          ...(projectId ? { projectId } : {}),
        });
        if (seq !== reqSeqRef.current) return;
        if (res.ok && res.slice === 'canon') {
          setSlicedItems((prev) => (append && prev ? [...prev, ...res.items] : res.items));
          setHasMore(res.hasMore);
        } else if (!append) {
          setSlicedItems(null);
          setHasMore(false);
        }
      } catch {
        if (seq === reqSeqRef.current && !append) {
          setSlicedItems(null);
          setHasMore(false);
        }
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [jobId, canonDomainFilter, debouncedSearch, projectPath, projectId],
  );

  useEffect(() => {
    if (!useSlice) {
      setSlicedItems(null);
      setHasMore(false);
      return;
    }
    void loadCanonSlice(0, false);
  }, [useSlice, loadCanonSlice]);

  const sourceCanon = useSlice && slicedItems !== null ? slicedItems : canon;
  const { domains, knownCharNames, flatRows, effectiveDomain, domainEntries } = useMemo(() => {
    const q = !useSlice || slicedItems === null ? debouncedSearch.toLowerCase() : '';
    const map = new Map<string, DeconCanonEntryList>();
    const names: string[] = [];
    for (const entry of sourceCanon) {
      if (q && !entry.name.toLowerCase().includes(q) && !entry.domain.toLowerCase().includes(q)) {
        continue;
      }
      const bucket = map.get(entry.domain) ?? [];
      bucket.push(entry);
      map.set(entry.domain, bucket);
      if (entry.domain === 'character') {
        names.push(entry.name);
        if (isDeconCanonPayloadLike(entry.payload) && Array.isArray(entry.payload.aliases)) {
          for (const a of entry.payload.aliases) {
            if (typeof a === 'string' && a.trim().length > 0) names.push(a);
          }
        }
      }
    }
    const entries = [...map.entries()];
    const eff =
      canonDomainFilter === 'all' || map.has(canonDomainFilter) ? canonDomainFilter : 'all';
    const filtered = eff === 'all' ? entries : entries.filter(([d]) => d === eff);
    const rows: CanonFlatRow[] = [];
    for (const [domain, list] of filtered) {
      rows.push({ kind: 'header', key: `hdr:${domain}`, domain, count: list.length });
      for (const entry of list) {
        rows.push({ kind: 'entry', key: `ent:${domain}:${entry.name}`, domain, entry });
      }
    }
    return {
      domains: map,
      knownCharNames: names,
      flatRows: rows,
      effectiveDomain: eff,
      domainEntries: entries,
    };
  }, [sourceCanon, useSlice, slicedItems, debouncedSearch, canonDomainFilter]);

  const hasActiveFilter =
    search.trim().length > 0 || debouncedSearch.length > 0 || canonDomainFilter !== 'all';
  const showFullEmpty =
    !hasActiveFilter &&
    canon.length === 0 &&
    (!useSlice || (slicedItems !== null && slicedItems.length === 0));

  if (showFullEmpty) {
    return (
      <PanelEmpty
        className="materials-state"
        data-decon-tab-empty="canon"
        iconName="book"
        decorated={false}
        title={t('decon.output.canonEmpty')}
      />
    );
  }

  return (
    <div className="decon-canonbrowse" data-decon-canon-domains={domains.size}>
      <div className="decon-canontoolbar">
        <div className="decon-canonfilters">
          <ToggleButton
            type="button"
            size="small"
            appearance="subtle"
            checked={effectiveDomain === 'all'}
            className={`materials-crafttag decon-dimchip${effectiveDomain === 'all' ? ' is-active' : ''}`}
            onClick={() => onSelectDomainFilter('all')}
          >
            {t('decon.canonCard.allDomains')} · {sourceCanon.length}
          </ToggleButton>
          {domainEntries.map(([domain, entries]) => (
            <ToggleButton
              key={domain}
              type="button"
              size="small"
              appearance="subtle"
              checked={effectiveDomain === domain}
              className={`materials-crafttag decon-dimchip${effectiveDomain === domain ? ' is-active' : ''}`}
              onClick={() => onSelectDomainFilter(domain)}
            >
              {t(`decon.canonDomain.${domain}`)} · {entries.length}
            </ToggleButton>
          ))}
        </div>
        <Input
          size="small"
          className="decon-canon-search"
          contentBefore={<FluentIcon name="search" />}
          placeholder={t('decon.canonCard.searchPlaceholder')}
          value={search}
          data-decon-field="canon-search"
          onChange={(_e, data) => setSearch(data.value)}
        />
        <ToggleButton
          type="button"
          size="small"
          appearance="subtle"
          checked={canonAiView}
          icon={<FluentIcon name="code" />}
          className={`materials-crafttag decon-dimchip${canonAiView ? ' is-active' : ''}`}
          onClick={onToggleAiView}
          data-decon-canon-view={canonAiView ? 'ai' : 'human'}
        >
          {t('decon.canonCard.aiView')}
        </ToggleButton>
      </div>
      <VirtualList
        className="decon-canonvlist"
        items={flatRows}
        measureDynamic
        estimateSize={(i) => (flatRows[i]?.kind === 'header' ? 32 : 140)}
        scrollMode="ancestor"
        getItemKey={(row) => row.key}
        footer={
          flatRows.length === 0 && !loading ? (
            <div
              className="materials-empty decon-filter-empty"
              data-decon-canon-empty-filter="true"
            >
              {t('decon.output.filterEmpty')}
            </div>
          ) : useSlice && hasMore ? (
            <div className="decon-canon-more">
              <Button
                size="small"
                appearance="secondary"
                disabled={loading}
                onClick={() => void loadCanonSlice(slicedItems?.length ?? 0, true)}
              >
                {t('decon.action.loadMore')}
              </Button>
            </div>
          ) : undefined
        }
        renderItem={(row) =>
          row.kind === 'header' ? (
            <div key={row.key} className="craft-grouphead decon-canon-grouphead">
              <span className="craft-grouphead-name">
                {t('decon.review.canonEntries', {
                  domain: t(`decon.canonDomain.${row.domain}`),
                  count: row.count,
                })}
              </span>
            </div>
          ) : (
            <DeconCanonEntryCard
              key={row.key}
              domain={row.domain}
              entry={row.entry}
              canonAiView={canonAiView}
              knownCharNames={knownCharNames}
              t={t}
            />
          )
        }
      />
    </div>
  );
});
