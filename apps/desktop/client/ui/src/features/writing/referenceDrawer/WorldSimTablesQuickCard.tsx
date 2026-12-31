import { useEffect, useMemo, useState } from 'react';
import {
  doesEffectiveRatingTrackAllowAdult,
  type CustomWorldTableSummary,
  type EffectiveRatingTrack,
  type RatingScope,
} from '@closure/shared-contracts';
import { callDesktop, hasDesktopMethod } from '../../../shared/api/callDesktop';
import { Badge, Button, FluentIcon } from '../../../shared/components/fluent';
import { useI18n } from '../../../shared/i18n/useI18n';
import { useAppStore } from '../../../shared/store/appStore';

export interface WorldSimUndercurrentSummaryItem {
  readonly id: string;
  readonly title: string;
  readonly status?: string;
  readonly summary?: string;
  readonly ratingScope?: RatingScope;
  readonly rail?: 'general' | 'adult_only';
  readonly isAdultOnly?: boolean;
}

export interface WorldSimTablesQuickCardProps {
  projectId: string | null;
  effectiveRatingTrack?: EffectiveRatingTrack;
  undercurrents?: readonly WorldSimUndercurrentSummaryItem[];
  isDemoSandbox?: boolean;
  onOpenWorldSandbox?: () => void;
}

const SHORT_STATUS_MAX_LEN = 14;

function isAdultRestricted(item: {
  ratingScope?: RatingScope | string;
  rail?: string;
  isAdultOnly?: boolean;
}): boolean {
  return (
    item.isAdultOnly === true || item.ratingScope === 'adult_only' || item.rail === 'adult_only'
  );
}

function tableNameOf(table: CustomWorldTableSummary): string {
  const defName = table.def?.name?.trim();
  return defName || table.tableId;
}

/**
 * Strictly read-only quick card inside WritingPage director reference drawer.
 * Displays a compact summary of project custom value tables and active world undercurrents,
 * strictly enforcing Fail-Closed `EffectiveRatingTrack` filtering.
 */
export function WorldSimTablesQuickCard({
  projectId,
  effectiveRatingTrack = 'all_ages',
  undercurrents = [],
  isDemoSandbox = false,
  onOpenWorldSandbox,
}: WorldSimTablesQuickCardProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const setActivePage = useAppStore((s) => s.setActivePage);
  const { t } = useI18n(resolvedLocale);
  const [tables, setTables] = useState<readonly CustomWorldTableSummary[]>([]);
  const [loading, setLoading] = useState(false);

  const allowAdult = doesEffectiveRatingTrackAllowAdult(effectiveRatingTrack);

  useEffect(() => {
    if (!projectId || !hasDesktopMethod('world', 'worldCustomTablesList')) {
      setTables([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const res = await callDesktop('world', 'worldCustomTablesList', { projectId });
        if (!cancelled) {
          setTables(Array.isArray(res?.tables) ? res.tables : []);
        }
      } catch {
        if (!cancelled) setTables([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const visibleTables = useMemo(() => {
    const filtered = tables.filter((item) => {
      if (allowAdult) return true;
      const meta = item as CustomWorldTableSummary & {
        ratingScope?: string;
        rail?: string;
        isAdultOnly?: boolean;
      };
      return !isAdultRestricted(meta);
    });
    return filtered.slice(0, 4);
  }, [tables, allowAdult]);

  const visibleUndercurrents = useMemo(() => {
    const filtered = undercurrents.filter((item) => allowAdult || !isAdultRestricted(item));
    return filtered.slice(0, 3);
  }, [undercurrents, allowAdult]);

  const handleOpenSandbox = () => {
    if (onOpenWorldSandbox) {
      onOpenWorldSandbox();
      return;
    }
    setActivePage('world_sandbox');
  };

  const hasContent = visibleTables.length > 0 || visibleUndercurrents.length > 0;

  return (
    <section
      className="writing-ref-card"
      data-testid="world-sim-tables-quick-card"
      data-rating-track={effectiveRatingTrack}
      data-readonly="true"
      aria-label={t('writingPage.directorRef.tablesCardTitle')}
    >
      <header className="writing-ref-card-head">
        <FluentIcon name="table" width={14} height={14} />
        <h4 className="writing-ref-card-title">{t('writingPage.directorRef.tablesCardTitle')}</h4>
        {isDemoSandbox && (
          <Badge size="small" appearance="outline" color="subtle">
            {t('writingPage.directorRef.readonlyTag')}
          </Badge>
        )}
        <Button
          size="small"
          appearance="subtle"
          data-testid="world-sim-quick-open-sandbox"
          onClick={handleOpenSandbox}
        >
          {t('writingPage.directorRef.openWorldSandboxBtn')}
        </Button>
      </header>

      {!hasContent ? (
        <p className="writing-ref-card-empty" data-testid="world-sim-tables-empty">
          {loading
            ? t('writingPage.directorRef.tablesLoading')
            : t('writingPage.directorRef.tablesEmpty')}
        </p>
      ) : (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--space-xs)',
          }}
        >
          {visibleTables.length > 0 && (
            <div className="writing-ref-subblock" data-testid="world-sim-quick-tables-list">
              <h5 className="writing-ref-subheading">
                {t('writingPage.directorRef.tablesSubheading', { count: visibleTables.length })}
              </h5>
              <ul className="writing-ref-compact-list">
                {visibleTables.map((item) => (
                  <li
                    key={item.tableId}
                    className="writing-ref-compact-item"
                    style={{ alignItems: 'center', gap: 'var(--space-2xs)' }}
                  >
                    <span className="writing-ref-char-name">{tableNameOf(item)}</span>
                    <span
                      className="writing-ref-tag"
                      style={{
                        borderRadius: 'var(--radius-sm)',
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {t('writingPage.directorRef.tableRowCount', { count: item.rowCount })}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {visibleUndercurrents.length > 0 && (
            <div className="writing-ref-subblock" data-testid="world-sim-quick-undercurrents-list">
              <h5 className="writing-ref-subheading">
                {t('writingPage.directorRef.undercurrentsSubheading', {
                  count: visibleUndercurrents.length,
                })}
              </h5>
              <ul className="writing-ref-compact-list">
                {visibleUndercurrents.map((item) => {
                  const trimmedStatus = item.status?.trim() ?? '';
                  const isCompactStatus =
                    trimmedStatus.length > 0 && trimmedStatus.length <= SHORT_STATUS_MAX_LEN;
                  const isLongStatus = trimmedStatus.length > SHORT_STATUS_MAX_LEN;
                  return (
                    <li
                      key={item.id}
                      className="writing-ref-compact-item director-ref-undercurrent-item"
                      data-undercurrent-item={item.id}
                    >
                      <div className="director-ref-undercurrent-head">
                        <span className="writing-ref-char-name">{item.title}</span>
                        {isCompactStatus && (
                          <Badge size="small" appearance="tint" color="informative">
                            {trimmedStatus}
                          </Badge>
                        )}
                      </div>
                      {isLongStatus && (
                        <span className="director-ref-undercurrent-status">{trimmedStatus}</span>
                      )}
                      {item.summary && (
                        <span className="writing-ref-compact-desc">{item.summary}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
