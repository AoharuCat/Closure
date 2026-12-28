/**
 * Wave 10 Batch 10.2 · 官方指南与题材库视图（34 篇内置 craft-kb + AI research/ + 用户覆写）。
 * 严格遵守 allowAdult 双轨隔离（全龄项目永不展示 adult_only 文档）。
 */
import { useMemo, useState } from 'react';
import {
  CRAFT_TYPE_VOCAB,
  type CraftKbDocSource,
  type CraftKbDocSummary,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  Select,
  ToggleButton,
  Tooltip,
} from '../../shared/components/fluent';
import { PanelBody, PanelEmpty, PanelError, PanelLoading } from '../../shared/components/panel';
import { StaggerGroup } from '../../shared/components/motion';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';

export interface CraftGuidesViewProps {
  docs: CraftKbDocSummary[];
  loading: boolean;
  error: string | null;
  selectedDocId: string | null;
  pinnedDocIds: readonly string[];
  recommendedDocIds: ReadonlySet<string>;
  hasProject: boolean;
  onSelectDoc: (docId: string) => void;
  onTogglePin: (docId: string) => void;
  onRetry: () => void;
}

const SOURCE_OPTIONS: ReadonlyArray<CraftKbDocSource> = [
  'bundled',
  'user_overlay',
  'user_research',
  'decon',
];

export function craftDocTypeLabel(
  craftType: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const key = `craft.hub.docType.${craftType}`;
  const translated = t(key);
  return translated === key ? craftType : translated;
}

export function craftDocSourceLabel(
  source: CraftKbDocSource,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  return t(`craft.hub.source.${source}`);
}

export function sanitizeCraftGuideSummary(
  summary: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  return summary
    .replace(/\bCognitionGraph\b/g, t('craft.hub.terms.cognitionGraph'))
    .replace(/\bindependentAgenda\b/g, t('craft.hub.terms.independentAgenda'))
    .replace(
      /roleTag\s*\/\s*speechTic\s*\/\s*oneLineAnchor/g,
      t('craft.hub.terms.voiceAnchorFields'),
    )
    .replace(/\broleTag\b/g, t('craft.hub.terms.roleTag'))
    .replace(/\bspeechTic\b/g, t('craft.hub.terms.speechTic'))
    .replace(/\boneLineAnchor\b/g, t('craft.hub.terms.oneLineAnchor'))
    .replace(/\bnpcAutonomy\b/g, t('craft.hub.terms.npcAutonomy'))
    .replace(/\bdramaticMisalignment\b/g, t('craft.hub.terms.dramaticMisalignment'))
    .replace(
      /\bantiDeusExMachinaAndSanderson\b/g,
      t('craft.hub.terms.antiDeusExMachinaAndSanderson'),
    )
    .replace(/\bcadenceChapters\b/g, t('craft.hub.terms.cadenceChapters'));
}

export function CraftGuidesView({
  docs,
  loading,
  error,
  selectedDocId,
  pinnedDocIds,
  recommendedDocIds,
  hasProject,
  onSelectDoc,
  onTogglePin,
  onRetry,
}: CraftGuidesViewProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [sourceFilter, setSourceFilter] = useState<string>('all');
  const [pinnedOnly, setPinnedOnly] = useState(false);

  const pinnedSet = useMemo(() => new Set(pinnedDocIds), [pinnedDocIds]);

  const filteredDocs = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = docs.filter((doc) => {
      if (typeFilter !== 'all' && doc.craftType !== typeFilter) return false;
      if (sourceFilter !== 'all' && doc.source !== sourceFilter) return false;
      if (pinnedOnly && !pinnedSet.has(doc.id)) return false;
      if (q) {
        const hay = [
          doc.id,
          doc.title,
          doc.craftType,
          doc.summary ?? '',
          doc.tags.join(' '),
          doc.genreTags.join(' '),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return [...list].sort((a, b) => {
      const aPin = pinnedSet.has(a.id) ? 1 : 0;
      const bPin = pinnedSet.has(b.id) ? 1 : 0;
      if (aPin !== bPin) return bPin - aPin;
      const aRec = recommendedDocIds.has(a.id) ? 1 : 0;
      const bRec = recommendedDocIds.has(b.id) ? 1 : 0;
      if (aRec !== bRec) return bRec - aRec;
      const aOver = a.hasUserOverlay ? 1 : 0;
      const bOver = b.hasUserOverlay ? 1 : 0;
      if (aOver !== bOver) return bOver - aOver;
      return a.craftType.localeCompare(b.craftType) || a.title.localeCompare(b.title);
    });
  }, [docs, query, typeFilter, sourceFilter, pinnedOnly, pinnedSet, recommendedDocIds]);

  const overlayCount = useMemo(() => docs.filter((d) => d.hasUserOverlay).length, [docs]);

  return (
    <div className="craft-hub-section" data-craft-hub-view="guides">
      <div className="craft-hub-filterbar">
        <Input
          size="small"
          className="craft-hub-search"
          contentBefore={<FluentIcon name="search" />}
          placeholder={t('craft.hub.guides.searchPlaceholder')}
          value={query}
          onChange={(_e, data) => setQuery(data.value)}
          data-craft-guides-search="true"
        />
        <Select
          appearance="outline"
          size="small"
          className="materials-form-select craft-hub-select"
          aria-label={t('craft.hub.guides.filterType')}
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value)}
          data-craft-guides-type-filter="true"
        >
          <option value="all">{t('craft.hub.guides.allTypes')}</option>
          {CRAFT_TYPE_VOCAB.map((entry) => (
            <option key={entry.value} value={entry.value}>
              {craftDocTypeLabel(entry.value, t)}
            </option>
          ))}
        </Select>
        <Select
          appearance="outline"
          size="small"
          className="materials-form-select craft-hub-select"
          aria-label={t('craft.hub.guides.filterSource')}
          value={sourceFilter}
          onChange={(e) => setSourceFilter(e.target.value)}
          data-craft-guides-source-filter="true"
        >
          <option value="all">{t('craft.hub.guides.allSources')}</option>
          {SOURCE_OPTIONS.map((src) => (
            <option key={src} value={src}>
              {craftDocSourceLabel(src, t)}
            </option>
          ))}
        </Select>
        {hasProject && (
          <ToggleButton
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="pin" />}
            checked={pinnedOnly}
            onClick={() => setPinnedOnly((v) => !v)}
            data-craft-guides-pinned-filter="true"
          >
            {t('craft.hub.guides.pinnedOnly', { count: pinnedDocIds.length })}
          </ToggleButton>
        )}
        <span className="craft-hub-count" data-craft-guides-count={filteredDocs.length}>
          {t('craft.hub.guides.summaryCount', {
            shown: filteredDocs.length,
            total: docs.length,
            overlays: overlayCount,
          })}
        </span>
      </div>

      <PanelBody
        flush
        fadeEdges={false}
        className="materials-listwrap"
        stateKey={
          error !== null
            ? 'error'
            : loading && docs.length === 0
              ? 'loading'
              : filteredDocs.length === 0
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
        {loading && docs.length === 0 && (
          <PanelLoading
            className="materials-state"
            rows={5}
            twoLine
            label={t('craft.list.loading')}
          />
        )}
        {!loading && error === null && filteredDocs.length === 0 && (
          <PanelEmpty
            className="materials-state"
            data-craft-empty="guides"
            iconName="book"
            decorated={false}
            title={
              docs.length === 0 ? t('craft.hub.guides.empty') : t('craft.hub.guides.filterEmpty')
            }
          />
        )}
        {filteredDocs.length > 0 && (
          <div className="materials-list craft-hub-list" role="list">
            <StaggerGroup distance={4}>
              {filteredDocs.map((doc) => {
                const isSelected = selectedDocId === doc.id;
                const isPinned = pinnedSet.has(doc.id);
                const isRecommended = recommendedDocIds.has(doc.id);
                return (
                  <div
                    key={doc.id}
                    role="listitem"
                    className={`craft-hub-row${isSelected ? ' is-selected' : ''}`}
                    data-craft-guide-id={doc.id}
                    data-craft-guide-rating={doc.ratingScope}
                    tabIndex={0}
                    onClick={() => onSelectDoc(doc.id)}
                    onKeyDown={(e) => {
                      if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
                        e.preventDefault();
                        onSelectDoc(doc.id);
                      }
                    }}
                  >
                    <div className="craft-hub-row-main">
                      <div className="craft-hub-row-head">
                        <span className="craft-hub-row-title">{doc.title}</span>
                        <Badge size="small" appearance="tint" color="informative">
                          {craftDocTypeLabel(doc.craftType, t)}
                        </Badge>
                        {(doc.hasUserOverlay || doc.source !== 'bundled') && (
                          <Badge
                            size="small"
                            appearance={doc.hasUserOverlay ? 'filled' : 'tint'}
                            color={doc.hasUserOverlay ? 'brand' : 'subtle'}
                          >
                            {doc.hasUserOverlay
                              ? t('craft.hub.guides.overlayBadge')
                              : craftDocSourceLabel(doc.source, t)}
                          </Badge>
                        )}
                        {isPinned && (
                          <Badge
                            size="small"
                            appearance="tint"
                            color="brand"
                            data-craft-guide-pinned="true"
                          >
                            {t('craft.hub.guides.pinnedBadge')}
                          </Badge>
                        )}
                        {isRecommended && !isPinned && !doc.hasUserOverlay && (
                          <Badge size="small" appearance="tint" color="success">
                            {t('craft.hub.guides.recommendedBadge')}
                          </Badge>
                        )}
                        {doc.ratingScope === 'adult_only' && (
                          <Badge size="small" appearance="tint" color="warning">
                            {t('craft.hub.guides.adultBadge')}
                          </Badge>
                        )}
                      </div>
                      {doc.summary && (
                        <p className="craft-hub-row-summary">
                          {sanitizeCraftGuideSummary(doc.summary, t)}
                        </p>
                      )}
                      {(doc.genreTags.length > 0 || doc.tags.length > 0) &&
                        (() => {
                          const hideAsciiSlugTags = resolvedLocale.startsWith('zh'); // i18n-guard-allow: hide ASCII duplicate slug tags on Chinese UI
                          const seen = new Set<string>();
                          const chips: Array<{ key: string; label: string; isGenre: boolean }> = [];
                          for (const g of doc.genreTags) {
                            const clean = g.replace(/^#+/, '').trim();
                            const norm = clean.toLowerCase();
                            if (!clean || seen.has(norm)) continue;
                            seen.add(norm);
                            chips.push({ key: `g:${clean}`, label: clean, isGenre: true });
                            if (chips.length >= 2) break;
                          }
                          if (chips.length < 2) {
                            for (const tag of doc.tags) {
                              const clean = tag.replace(/^#+/, '').trim();
                              const norm = clean.toLowerCase();
                              if (!clean || seen.has(norm)) continue;
                              if (hideAsciiSlugTags && /^[a-z][a-z0-9_-]*$/i.test(clean)) continue;
                              seen.add(norm);
                              chips.push({ key: `t:${clean}`, label: clean, isGenre: false });
                              if (chips.length >= 2) break;
                            }
                          }
                          if (chips.length === 0) return null;
                          return (
                            <div className="craft-hub-row-tags">
                              {chips.map((chip) => (
                                <span
                                  key={chip.key}
                                  className={
                                    chip.isGenre
                                      ? 'materials-chip materials-chip--tier'
                                      : 'materials-chip'
                                  }
                                >
                                  {chip.label}
                                </span>
                              ))}
                            </div>
                          );
                        })()}
                    </div>
                    {hasProject && (
                      <div className="craft-hub-row-actions">
                        <Tooltip
                          label={
                            isPinned
                              ? t('craft.hub.guides.unpinAction')
                              : t('craft.hub.guides.pinAction')
                          }
                          placement="top"
                        >
                          <Button
                            type="button"
                            size="small"
                            appearance="subtle"
                            icon={<FluentIcon name="pin" filled={isPinned} />}
                            className={`materials-iconbtn${isPinned ? ' materials-iconbtn--active' : ''}`}
                            aria-label={
                              isPinned
                                ? t('craft.hub.guides.unpinAction')
                                : t('craft.hub.guides.pinAction')
                            }
                            data-craft-guide-pin-btn={doc.id}
                            onClick={(e) => {
                              e.stopPropagation();
                              onTogglePin(doc.id);
                            }}
                          />
                        </Tooltip>
                      </div>
                    )}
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
