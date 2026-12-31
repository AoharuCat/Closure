import { useMemo } from 'react';
import { isRecord } from '@closure/shared-contracts/atlas';
import {
  BUILTIN_ATLAS_GENRE_PRESETS,
  resolveAtlasGenrePresetForGenres,
  type AtlasGenrePreset,
} from '@closure/shared-contracts';
import { useAppStore } from '../../../shared/store/appStore';
import { useWorldStateStore } from '../../../shared/store/worldStateStore';
import { detectBookPlacesAndClues } from '../AtlasOnboardingGuide';
import type {
  TemporalChapterTick,
  TemporalCharacterOption,
  TemporalVolumeBand,
} from '../AtlasTemporalBar';
import type { AtlasProjectedMetricConfig } from './atlasEditorTypes';

export interface AtlasCharacterRoleInfo {
  name: string;
  role: 'protagonist' | 'ally' | 'rival';
  locationRef?: string;
}

export function useAtlasEcosystemProjection(
  projectedMetricConfig: AtlasProjectedMetricConfig | null,
) {
  const creativeFields = useAppStore((s) => s.creativeFields);
  const sceneGraphCommitted = useAppStore((s) => s.sceneGraphCommitted);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const activeChapterId = useAppStore((s) => s.activeChapterId);
  const worldSliceDetail = useWorldStateStore((s) => s.worldSliceDetail);
  const worldCustomTableDetail = useWorldStateStore((s) => s.worldCustomTableDetail);
  const worldCustomTables = useWorldStateStore((s) => s.worldCustomTables);
  const worldSimDashboard = useWorldStateStore((s) => s.worldSimDashboard);
  const loadWorldSimDashboard = useWorldStateStore((s) => s.loadWorldSimDashboard);

  const bookGenreTags = useMemo(() => {
    const brief = creativeFields.creative_brief;
    if (!isRecord(brief)) return [] as string[];
    const out: string[] = [];
    if (Array.isArray(brief.genre_tags)) {
      for (const item of brief.genre_tags) {
        if (typeof item === 'string' && item.trim()) out.push(item.trim());
      }
    }
    if (
      typeof brief.genre === 'string' &&
      brief.genre.trim() &&
      !out.includes(brief.genre.trim())
    ) {
      out.push(brief.genre.trim());
    }
    return out;
  }, [creativeFields.creative_brief]);

  const recommendedAtlasPreset = useMemo(
    () => resolveAtlasGenrePresetForGenres(bookGenreTags),
    [bookGenreTags],
  );

  const rankedAtlasPresets = useMemo<readonly AtlasGenrePreset[]>(() => {
    const rest = BUILTIN_ATLAS_GENRE_PRESETS.filter(
      (item) => item.presetId !== recommendedAtlasPreset.presetId,
    );
    return [recommendedAtlasPreset, ...rest];
  }, [recommendedAtlasPreset]);

  const { temporalChapters, temporalVolumes, episodeOrdinalById } = useMemo(() => {
    const chList: TemporalChapterTick[] = [];
    const volList: TemporalVolumeBand[] = [];
    const epOrdMap = new Map<string, number>();

    const outline = creativeFields.outline;
    const phases = isRecord(outline) && Array.isArray(outline.phases) ? outline.phases : [];
    const phaseRanges: Array<{ index: number; title: string; start?: number; end?: number }> =
      phases.map((phase, idx) => {
        const rec = isRecord(phase) ? phase : {};
        const title =
          typeof rec.title === 'string' && rec.title.trim()
            ? rec.title.trim()
            : typeof rec.name === 'string' && rec.name.trim()
              ? rec.name.trim()
              : `#${idx + 1}`;
        const start = typeof rec.startChapter === 'number' ? rec.startChapter : undefined;
        const end = typeof rec.endChapter === 'number' ? rec.endChapter : undefined;
        return { index: idx, title, start, end };
      });

    const resolveVolumeIndex = (ordinal: number, total: number): number => {
      if (phaseRanges.length === 0) return 0;
      const matched = phaseRanges.find(
        (p) =>
          p.start !== undefined && p.end !== undefined && ordinal >= p.start && ordinal <= p.end,
      );
      if (matched) return matched.index;
      const perVol = Math.max(1, Math.ceil(total / phaseRanges.length));
      return Math.min(phaseRanges.length - 1, Math.floor((ordinal - 1) / perVol));
    };

    const rawStemRe = /^(?:ch|chap|chapter|ep|episode)[-_ ]?\d+(?:\.[a-z0-9]+)?$/i;
    const isRawChapterStem = (value: string | undefined, id?: string): boolean => {
      const trimmed = value?.trim();
      if (!trimmed) return true;
      if (rawStemRe.test(trimmed)) return true;
      if (
        id &&
        trimmed.toLowerCase() === id.trim().toLowerCase() &&
        /^[a-z0-9_.-]+$/i.test(trimmed)
      )
        return true;
      return false;
    };

    const rawEps = creativeFields.episode_outlines;
    const outlineEps: unknown[] = Array.isArray(rawEps)
      ? rawEps
      : isRecord(rawEps) && Array.isArray(rawEps.episodes)
        ? rawEps.episodes
        : (sceneGraphCommitted?.episodeOutlines ?? []);
    const epTitleById = new Map<string, string>();
    const epTitleByOrdinal = new Map<number, string>();
    outlineEps.forEach((ep, idx) => {
      if (!isRecord(ep)) return;
      const ord =
        typeof ep.ordinal === 'number'
          ? ep.ordinal
          : typeof ep.chapterOrdinal === 'number'
            ? ep.chapterOrdinal
            : typeof ep.index === 'number'
              ? ep.index
              : idx + 1;
      const id =
        typeof ep.episodeId === 'string' ? ep.episodeId : typeof ep.id === 'string' ? ep.id : '';
      const epTitle = typeof ep.title === 'string' ? ep.title.trim() : '';
      if (epTitle && !isRawChapterStem(epTitle, id)) {
        if (id) epTitleById.set(id, epTitle);
        if (!epTitleByOrdinal.has(ord)) epTitleByOrdinal.set(ord, epTitle);
      }
    });

    if (novelChapters.length > 0) {
      const sorted = [...novelChapters].sort((a, b) => a.sortOrder - b.sortOrder);
      sorted.forEach((ch, idx) => {
        const ord = idx + 1;
        const volIdx = resolveVolumeIndex(ord, sorted.length);
        const resolvedTitle = !isRawChapterStem(ch.title, ch.id)
          ? ch.title.trim()
          : (epTitleById.get(ch.id) ?? epTitleByOrdinal.get(ord) ?? '');
        chList.push({
          ordinal: ord,
          chapterId: ch.id,
          title: resolvedTitle,
          volumeIndex: volIdx,
          volumeTitle: phaseRanges[volIdx]?.title,
          displayNumber: ch.displayNumber,
        });
        epOrdMap.set(ch.id, ord);
      });
    } else {
      outlineEps.forEach((ep, idx) => {
        if (!isRecord(ep)) return;
        const ord =
          typeof ep.ordinal === 'number'
            ? ep.ordinal
            : typeof ep.chapterOrdinal === 'number'
              ? ep.chapterOrdinal
              : typeof ep.index === 'number'
                ? ep.index
                : idx + 1;
        const id =
          typeof ep.episodeId === 'string'
            ? ep.episodeId
            : typeof ep.id === 'string'
              ? ep.id
              : `ep-${ord}`;
        const rawTitle = typeof ep.title === 'string' ? ep.title.trim() : '';
        const title = isRawChapterStem(rawTitle, id) ? '' : rawTitle;
        const volIdx = resolveVolumeIndex(ord, outlineEps.length);
        chList.push({
          ordinal: ord,
          chapterId: id,
          title,
          volumeIndex: volIdx,
          volumeTitle: phaseRanges[volIdx]?.title,
        });
        epOrdMap.set(id, ord);
      });
    }

    if (chList.length > 0) {
      const byVol = new Map<number, { title: string; start: number; end: number }>();
      for (const ch of chList) {
        const cur = byVol.get(ch.volumeIndex);
        if (!cur) {
          byVol.set(ch.volumeIndex, {
            title: ch.volumeTitle ?? `#${ch.volumeIndex + 1}`,
            start: ch.ordinal,
            end: ch.ordinal,
          });
        } else {
          cur.start = Math.min(cur.start, ch.ordinal);
          cur.end = Math.max(cur.end, ch.ordinal);
        }
      }
      for (const [volumeIndex, band] of [...byVol.entries()].sort((a, b) => a[0] - b[0])) {
        volList.push({
          volumeIndex,
          title: band.title,
          startOrdinal: band.start,
          endOrdinal: band.end,
        });
      }
    }

    return { temporalChapters: chList, temporalVolumes: volList, episodeOrdinalById: epOrdMap };
  }, [creativeFields, novelChapters, sceneGraphCommitted]);

  const { bookCharacters, characterRoles, factionLabelsById } = useMemo(() => {
    const chars: TemporalCharacterOption[] = [];
    const roles = new Map<string, AtlasCharacterRoleInfo>();
    const factions = new Map<string, string>();
    const rawCards = creativeFields.asset_cards;
    const cardList: unknown[] = Array.isArray(rawCards)
      ? rawCards
      : isRecord(rawCards) && Array.isArray(rawCards.cards)
        ? rawCards.cards
        : isRecord(rawCards) && Array.isArray(rawCards.items)
          ? rawCards.items
          : [];
    for (const item of cardList) {
      if (!isRecord(item)) continue;
      const cardType = String(item.type ?? item.cardType ?? item.category ?? '').toLowerCase();
      const id =
        typeof item.id === 'string' ? item.id : typeof item.cardId === 'string' ? item.cardId : '';
      const name =
        typeof item.name === 'string'
          ? item.name
          : typeof item.title === 'string'
            ? item.title
            : '';
      if (!id || !name) continue;
      if (cardType === 'character') {
        chars.push({ id, name });
        const roleStr = String(item.role ?? item.archetype ?? item.stance ?? '').toLowerCase();
        const role: 'protagonist' | 'ally' | 'rival' =
          /(protagonist|hero|lead|主角|男主|女主)/i.test(roleStr)
            ? 'protagonist'
            : /(antagonist|villain|rival|enemy|反派|宿敌|敌对)/i.test(roleStr)
              ? 'rival'
              : 'ally';
        const locRef =
          typeof item.currentLocationId === 'string'
            ? item.currentLocationId
            : typeof item.locationId === 'string'
              ? item.locationId
              : undefined;
        roles.set(id, { name, role, locationRef: locRef });
      } else if (cardType === 'organization' || cardType === 'faction') {
        factions.set(id, name);
      }
    }
    return { bookCharacters: chars, characterRoles: roles, factionLabelsById: factions };
  }, [creativeFields.asset_cards]);

  const promiseRevealOrdinalById = useMemo(() => {
    const map = new Map<string, number | undefined>();
    const registry: unknown = sceneGraphCommitted?.promiseRegistry;
    const items: unknown[] =
      isRecord(registry) && Array.isArray(registry.promises)
        ? registry.promises
        : isRecord(registry) && Array.isArray(registry.items)
          ? registry.items
          : [];
    for (const entry of items) {
      if (!isRecord(entry) || typeof entry.id !== 'string') continue;
      const status = String(entry.status ?? '').toLowerCase();
      const resolved =
        status === 'paid_off' ||
        status === 'resolved' ||
        status === 'fulfilled' ||
        status === 'revealed';
      if (!resolved) {
        map.set(entry.id, undefined);
        continue;
      }
      const ord =
        typeof entry.resolvedAtOrdinal === 'number'
          ? entry.resolvedAtOrdinal
          : typeof entry.paidOffAtOrdinal === 'number'
            ? entry.paidOffAtOrdinal
            : typeof entry.resolvedEpisodeId === 'string'
              ? episodeOrdinalById.get(entry.resolvedEpisodeId)
              : undefined;
      map.set(entry.id, ord);
    }
    return map;
  }, [sceneGraphCommitted, episodeOrdinalById]);

  const storyUnitTitleById = useMemo(() => {
    const map = new Map<string, string>();
    const outline = creativeFields.outline;
    if (!isRecord(outline)) return map;
    const collectUnits = (list: unknown) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (!isRecord(item)) continue;
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        const title = typeof item.title === 'string' ? item.title.trim() : '';
        if (id && title && !map.has(id)) map.set(id, title);
      }
    };
    if (Array.isArray(outline.phases)) {
      for (const phase of outline.phases) {
        if (isRecord(phase)) collectUnits(phase.story_units);
      }
    }
    collectUnits(outline.story_units);
    return map;
  }, [creativeFields.outline]);

  const resolvedProjectedMetric = useMemo(() => {
    if (!projectedMetricConfig) return null;
    const colKey = projectedMetricConfig.metricColumn;
    let label = projectedMetricConfig.metricLabel?.trim() || '';
    let unit: string | undefined;

    const findColInDef = (def: unknown): { label?: string; unit?: string } | undefined => {
      if (!isRecord(def) || !Array.isArray(def.columns)) return undefined;
      for (const col of def.columns) {
        if (!isRecord(col) || col.key !== colKey) continue;
        return {
          ...(typeof col.label === 'string' && col.label.trim() ? { label: col.label.trim() } : {}),
          ...(typeof col.unit === 'string' && col.unit.trim() ? { unit: col.unit.trim() } : {}),
        };
      }
      return undefined;
    };

    const detail: unknown = worldCustomTableDetail;
    const detailDef =
      isRecord(detail) && isRecord(detail.def)
        ? detail.def
        : isRecord(detail) && isRecord(detail.detail) && isRecord(detail.detail.def)
          ? detail.detail.def
          : undefined;
    const detailCol = findColInDef(detailDef);
    if (detailCol) {
      if (!label && detailCol.label) label = detailCol.label;
      if (!unit && detailCol.unit) unit = detailCol.unit;
    }

    if (!label || !unit) {
      const matchedTable = worldCustomTables.find(
        (tbl) => tbl.tableId === projectedMetricConfig.tableId,
      );
      const summaryCol = findColInDef(matchedTable?.def);
      if (summaryCol) {
        if (!label && summaryCol.label) label = summaryCol.label;
        if (!unit && summaryCol.unit) unit = summaryCol.unit;
      }
    }

    return {
      key: colKey,
      label: label || colKey,
      unit,
    };
  }, [projectedMetricConfig, worldCustomTableDetail, worldCustomTables]);

  const metricByEntityId = useMemo(() => {
    const map = new Map<string, string>();
    if (!projectedMetricConfig || !resolvedProjectedMetric) return map;
    const detail: unknown = worldCustomTableDetail;
    const detailDef =
      isRecord(detail) && isRecord(detail.def)
        ? detail.def
        : isRecord(detail) && isRecord(detail.detail) && isRecord(detail.detail.def)
          ? detail.detail.def
          : undefined;
    const locColKey =
      isRecord(detailDef) &&
      isRecord(detailDef.spatialBinding) &&
      typeof detailDef.spatialBinding.locationColumnKey === 'string'
        ? detailDef.spatialBinding.locationColumnKey
        : undefined;
    const rows: unknown[] =
      isRecord(detail) && Array.isArray(detail.rows)
        ? detail.rows
        : isRecord(detail) && isRecord(detail.detail) && Array.isArray(detail.detail.rows)
          ? detail.detail.rows
          : [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const cells = isRecord(row.values) ? row.values : isRecord(row.cells) ? row.cells : row;
      const locCellVal =
        locColKey && typeof cells[locColKey] === 'string' ? cells[locColKey].trim() : undefined;
      const entityId =
        locCellVal ||
        (typeof row.entityId === 'string' ? row.entityId : undefined) ||
        (typeof row.locationId === 'string' ? row.locationId : undefined) ||
        (typeof row.subjectId === 'string' ? row.subjectId : undefined) ||
        (typeof row.rowKey === 'string' ? row.rowKey : undefined) ||
        (typeof row.id === 'string' ? row.id : undefined);
      if (!entityId) continue;
      const val = cells[projectedMetricConfig.metricColumn];
      if (val !== undefined && val !== null && String(val).trim()) {
        const unitSuffix = resolvedProjectedMetric.unit ? resolvedProjectedMetric.unit : '';
        map.set(entityId, `${resolvedProjectedMetric.label}: ${String(val)}${unitSuffix}`);
      }
    }
    return map;
  }, [projectedMetricConfig, resolvedProjectedMetric, worldCustomTableDetail]);

  const detectedBook = useMemo(() => detectBookPlacesAndClues(creativeFields), [creativeFields]);

  return {
    activeChapterId,
    worldSliceDetail,
    worldSimDashboard,
    loadWorldSimDashboard,
    bookGenreTags,
    recommendedAtlasPreset,
    rankedAtlasPresets,
    temporalChapters,
    temporalVolumes,
    episodeOrdinalById,
    bookCharacters,
    characterRoles,
    factionLabelsById,
    promiseRevealOrdinalById,
    storyUnitTitleById,
    resolvedProjectedMetric,
    metricByEntityId,
    detectedBook,
  };
}
