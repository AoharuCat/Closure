/**
 * Wave 10 Batch 10.2 · 跨书个人预设包列表视图。
 * 展示用户在任意作品中保存的文风/护栏/节奏标尺/设定卡/系统表/拆书整包/反套话词库预设。
 */
import { useMemo, useState } from 'react';
import type { PresetHubPackKind, PresetHubPackRecord } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Input, Select } from '../../shared/components/fluent';
import { PanelBody, PanelEmpty, PanelError, PanelLoading } from '../../shared/components/panel';
import { StaggerGroup } from '../../shared/components/motion';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';

export interface CraftPacksViewProps {
  packs: PresetHubPackRecord[];
  loading: boolean;
  error: string | null;
  selectedPackId: string | null;
  onSelectPack: (packId: string) => void;
  onRetry: () => void;
}

export type PackFilterKind = 'all' | PresetHubPackKind | 'decon_bundle';

const PACK_KIND_OPTIONS: ReadonlyArray<Exclude<PackFilterKind, 'all'>> = [
  'writing_rules',
  'guardrails',
  'plot_ruler',
  'card_schema',
  'custom_table',
  'decon_bundle',
  'genre_bundle',
  'anti_cliche_wordbank',
  'world_sim',
  'atlas',
];

export function isDeconBundlePack(pack: PresetHubPackRecord): boolean {
  return (
    pack.payload !== null &&
    typeof pack.payload === 'object' &&
    (pack.payload as Record<string, unknown>).bundleOrigin === 'decon_bundle'
  );
}

export function packKindLabel(
  packOrKind: PresetHubPackRecord | Exclude<PackFilterKind, 'all'>,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (typeof packOrKind !== 'string') {
    if (isDeconBundlePack(packOrKind)) {
      return t('craft.hub.packs.kind.decon_bundle');
    }
    return t(`craft.hub.packs.kind.${packOrKind.kind}`);
  }
  return t(`craft.hub.packs.kind.${packOrKind}`);
}

export function CraftPacksView({
  packs,
  loading,
  error,
  selectedPackId,
  onSelectPack,
  onRetry,
}: CraftPacksViewProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<PackFilterKind>('all');

  const filteredPacks = useMemo(() => {
    const q = query.trim().toLowerCase();
    return packs.filter((pack) => {
      if (kindFilter === 'decon_bundle') {
        if (!isDeconBundlePack(pack)) return false;
      } else if (kindFilter !== 'all' && pack.kind !== kindFilter) {
        return false;
      }
      if (q) {
        const hay = [
          pack.packId,
          pack.name,
          pack.kind,
          pack.description ?? '',
          pack.genreTags.join(' '),
          pack.sourceProjectName ?? '',
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [packs, query, kindFilter]);

  return (
    <div className="craft-hub-section" data-craft-hub-view="packs">
      <div className="craft-hub-filterbar">
        <Input
          size="small"
          className="craft-hub-search"
          contentBefore={<FluentIcon name="search" />}
          placeholder={t('craft.hub.packs.searchPlaceholder')}
          value={query}
          onChange={(_e, data) => setQuery(data.value)}
          data-craft-packs-search="true"
        />
        <Select
          appearance="outline"
          size="small"
          className="materials-form-select craft-hub-select"
          aria-label={t('craft.hub.packs.filterKind')}
          value={kindFilter}
          onChange={(e) => setKindFilter(e.target.value as PackFilterKind)}
          data-craft-packs-kind-filter="true"
        >
          <option value="all">{t('craft.hub.packs.allKinds')}</option>
          {PACK_KIND_OPTIONS.map((kind) => (
            <option key={kind} value={kind}>
              {packKindLabel(kind, t)}
            </option>
          ))}
        </Select>
        <span className="craft-hub-count" data-craft-packs-count={filteredPacks.length}>
          {t('craft.hub.packs.summaryCount', { count: filteredPacks.length })}
        </span>
      </div>

      <PanelBody
        flush
        fadeEdges={false}
        className="materials-listwrap"
        stateKey={
          error !== null
            ? 'error'
            : loading && packs.length === 0
              ? 'loading'
              : filteredPacks.length === 0
                ? 'empty'
                : 'ready'
        }
      >
        {error !== null && (
          <PanelError
            className="materials-state"
            title={t('craft.list.error', { message: error })}
            onRetry={onRetry}
            retryLabel={t('craft.action.refresh')}
          />
        )}
        {loading && packs.length === 0 && (
          <PanelLoading
            className="materials-state"
            rows={4}
            twoLine
            label={t('craft.list.loading')}
          />
        )}
        {!loading && error === null && filteredPacks.length === 0 && (
          <PanelEmpty
            className="materials-state"
            data-craft-empty="packs"
            iconName="archive"
            decorated={false}
            title={
              packs.length === 0 ? t('craft.hub.packs.empty') : t('craft.hub.packs.filterEmpty')
            }
            actions={
              packs.length === 0 ? (
                <div className="craft-empty-actions">
                  <Button
                    type="button"
                    size="small"
                    appearance="secondary"
                    icon={<FluentIcon name="edit" />}
                    onClick={() => useAppStore.getState().setActivePage('writing_rules')}
                  >
                    {t('craft.hub.packs.openWritingRules')}
                  </Button>
                  <Button
                    type="button"
                    size="small"
                    appearance="outline"
                    icon={<FluentIcon name="book" />}
                    onClick={() => useAppStore.getState().setActivePage('decon')}
                  >
                    {t('craft.hub.packs.openDecon')}
                  </Button>
                </div>
              ) : undefined
            }
          />
        )}
        {filteredPacks.length > 0 && (
          <div className="materials-list craft-hub-list" role="list">
            <StaggerGroup distance={4}>
              {filteredPacks.map((pack) => {
                const isSelected = selectedPackId === pack.packId;
                const updatedText = (() => {
                  try {
                    return new Date(pack.updatedAt).toLocaleDateString(resolvedLocale || undefined);
                  } catch {
                    return pack.updatedAt;
                  }
                })();
                return (
                  <div
                    key={pack.packId}
                    role="listitem"
                    className={`craft-hub-row${isSelected ? ' is-selected' : ''}`}
                    data-craft-pack-id={pack.packId}
                    data-craft-pack-kind={isDeconBundlePack(pack) ? 'decon_bundle' : pack.kind}
                    tabIndex={0}
                    onClick={() => onSelectPack(pack.packId)}
                    onKeyDown={(e) => {
                      if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
                        e.preventDefault();
                        onSelectPack(pack.packId);
                      }
                    }}
                  >
                    <div className="craft-hub-row-main">
                      <div className="craft-hub-row-head">
                        <span className="craft-hub-row-title">{pack.name}</span>
                        <Badge size="small" appearance="tint" color="brand">
                          {packKindLabel(pack, t)}
                        </Badge>
                        {pack.sourceProjectName && (
                          <Badge
                            size="small"
                            appearance="tint"
                            color="subtle"
                            className="craft-hub-row-project-badge"
                            title={t('craft.hub.packs.fromProject', {
                              project: pack.sourceProjectName,
                            })}
                          >
                            <span className="craft-hub-row-project-badge-text">
                              {t('craft.hub.packs.fromProject', {
                                project: pack.sourceProjectName,
                              })}
                            </span>
                          </Badge>
                        )}
                        {pack.ratingScope === 'adult_only' && (
                          <Badge size="small" appearance="tint" color="warning">
                            {t('craft.hub.guides.adultBadge')}
                          </Badge>
                        )}
                      </div>
                      {pack.description && (
                        <p className="craft-hub-row-summary">{pack.description}</p>
                      )}
                      <div className="craft-hub-row-tags">
                        <span className="materials-chip materials-chip--muted">{updatedText}</span>
                        {pack.genreTags.map((tag) => (
                          <span key={tag} className="materials-chip materials-chip--tier">
                            {tag}
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>
                );
              })}
            </StaggerGroup>
          </div>
        )}
      </PanelBody>
    </div>
  );
}
