import { useMemo } from 'react';
import { Badge, FluentIcon } from '../../../shared/components/fluent';
import type {
  ActiveSuppressionAlert,
  ExtendedNovelChapterMeta,
} from './referenceDrawerProjections';
import './directorReferenceCards.css';

interface InfoEntryRaw {
  id?: unknown;
  sceneRef?: unknown;
  episodeId?: unknown;
  reveal?: unknown;
  withhold?: unknown;
  dramaticIrony?: unknown;
  notes?: unknown;
  ratingScope?: unknown;
  rating_scope?: unknown;
  adultOnly?: unknown;
  adult_only?: unknown;
  distributionMode?: unknown;
  tags?: unknown;
  directive?: { mode?: unknown; forbiddenMoves?: unknown; target?: unknown };
}

interface NormalizedInfoRow {
  key: string;
  label: string;
  detail?: string;
}

export interface InfoReleaseForbiddenCardProps {
  infoReleaseMap?: unknown;
  activeChapter?: ExtendedNovelChapterMeta | null;
  activeSuppressions: readonly ActiveSuppressionAlert[];
  allowAdult: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

function cleanStrings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());
}

function isAdultOnlyInfoEntry(entry: InfoEntryRaw): boolean {
  if (
    entry.ratingScope === 'adult_only' ||
    entry.rating_scope === 'adult_only' ||
    entry.adultOnly === true ||
    entry.adult_only === true ||
    entry.distributionMode === 'internal_unlocked'
  ) {
    return true;
  }
  return (
    Array.isArray(entry.tags) && entry.tags.some((tag) => tag === 'adult_only' || tag === 'r18')
  );
}

function matchesActiveChapter(
  entry: InfoEntryRaw,
  chapter: ExtendedNovelChapterMeta | null | undefined,
): boolean {
  if (!chapter) return true;
  const epIds = new Set<string>(
    [chapter.episodeId, ...(chapter.episodeRefs ?? [])].filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    ),
  );
  const entryEpId = typeof entry.episodeId === 'string' ? entry.episodeId.trim() : '';
  const sceneRef = typeof entry.sceneRef === 'string' ? entry.sceneRef.trim() : '';
  if (entryEpId) return epIds.has(entryEpId) || entryEpId === chapter.id;
  if (!sceneRef) return true;
  if (sceneRef === chapter.id || sceneRef.includes(chapter.id) || epIds.has(sceneRef)) return true;
  for (const epId of epIds) {
    if (sceneRef.includes(epId)) return true;
  }
  return false;
}

function InfoRowGroup({
  testId,
  label,
  tone,
  rows,
}: {
  testId: string;
  label: string;
  tone: 'is-forbidden' | 'is-suspense' | 'is-mislead';
  rows: readonly NormalizedInfoRow[];
}) {
  if (rows.length === 0) return null;
  return (
    <div data-testid={testId}>
      <p className="director-ref-group-label">{label}</p>
      <ul className="director-ref-list">
        {rows.map((row) => (
          <li key={row.key} className={`director-ref-item ${tone}`}>
            <span className="director-ref-item__title">{row.label}</span>
            {row.detail && <span className="director-ref-item__desc">{row.detail}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function InfoReleaseForbiddenCard({
  infoReleaseMap,
  activeChapter,
  activeSuppressions,
  allowAdult,
  t,
}: InfoReleaseForbiddenCardProps) {
  const groups = useMemo(() => {
    const forbidden: NormalizedInfoRow[] = activeSuppressions.map((sup) => ({
      key: `sup-${sup.id}`,
      label: sup.arcName || sup.cardName,
      detail: [sup.rangeLabel, sup.reason].filter(Boolean).join(' · '),
    }));
    const suspense: NormalizedInfoRow[] = [];
    const mislead: NormalizedInfoRow[] = [];

    const rawEntries =
      infoReleaseMap && typeof infoReleaseMap === 'object' && !Array.isArray(infoReleaseMap)
        ? (infoReleaseMap as { entries?: unknown }).entries
        : undefined;

    if (Array.isArray(rawEntries)) {
      rawEntries.forEach((raw, idx) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
        const entry = raw as InfoEntryRaw;
        if (
          (!allowAdult && isAdultOnlyInfoEntry(entry)) ||
          !matchesActiveChapter(entry, activeChapter)
        ) {
          return;
        }
        const baseId =
          typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `e-${idx}`;
        const note =
          typeof entry.notes === 'string' && entry.notes.trim() ? entry.notes.trim() : undefined;
        const mode = typeof entry.directive?.mode === 'string' ? entry.directive.mode.trim() : '';
        const target =
          typeof entry.directive?.target === 'string' && entry.directive.target.trim()
            ? entry.directive.target.trim()
            : note;

        cleanStrings(entry.withhold).forEach((item, i) => {
          forbidden.push({ key: `${baseId}-wh-${i}`, label: item, detail: note });
        });
        cleanStrings(entry.directive?.forbiddenMoves).forEach((item, i) => {
          forbidden.push({ key: `${baseId}-fm-${i}`, label: item, detail: note });
        });
        cleanStrings(entry.dramaticIrony).forEach((item, i) => {
          suspense.push({ key: `${baseId}-di-${i}`, label: item, detail: note });
        });
        if ((mode === 'sustain_unknown' || mode === 'method_foreseen') && target) {
          suspense.push({
            key: `${baseId}-mode-${mode}`,
            label: target,
            detail: t(
              mode === 'sustain_unknown'
                ? 'writingPage.directorRef.infoModeSuspense'
                : 'writingPage.directorRef.infoModeMethodHold',
            ),
          });
        }
        if (mode === 'subjective_mislead') {
          const misleadTarget = target || cleanStrings(entry.reveal)[0];
          if (misleadTarget) {
            mislead.push({
              key: `${baseId}-mislead`,
              label: misleadTarget,
              detail:
                note && note !== misleadTarget
                  ? note
                  : t('writingPage.directorRef.infoModeMislead'),
            });
          }
        }
      });
    }
    return { forbidden, suspense, mislead };
  }, [infoReleaseMap, activeChapter, activeSuppressions, allowAdult, t]);

  const totalCount = groups.forbidden.length + groups.suspense.length + groups.mislead.length;
  if (totalCount === 0) return null;

  return (
    <section
      className="director-ref-card"
      data-testid="director-info-release-card"
      aria-label={t('writingPage.directorRef.infoReleaseTitle')}
    >
      <header className="director-ref-card__head">
        <FluentIcon name="eye" width={14} height={14} />
        <h4 className="director-ref-card__title">
          {t('writingPage.directorRef.infoReleaseTitle')}
        </h4>
        <Badge
          size="small"
          appearance="tint"
          color={groups.forbidden.length > 0 ? 'warning' : 'subtle'}
        >
          {totalCount}
        </Badge>
      </header>
      <InfoRowGroup
        testId="director-info-forbidden-group"
        label={t('writingPage.directorRef.infoForbiddenGroup')}
        tone="is-forbidden"
        rows={groups.forbidden}
      />
      <InfoRowGroup
        testId="director-info-suspense-group"
        label={t('writingPage.directorRef.infoSuspenseGroup')}
        tone="is-suspense"
        rows={groups.suspense}
      />
      <InfoRowGroup
        testId="director-info-mislead-group"
        label={t('writingPage.directorRef.infoMisleadGroup')}
        tone="is-mislead"
        rows={groups.mislead}
      />
    </section>
  );
}
