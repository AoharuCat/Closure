import path from 'node:path';
import {
  DEFAULT_DEPICTION_COOLDOWN_CHAPTERS,
  DEFAULT_DEPICTION_FADING_MINOR_CHAPTERS,
  DEFAULT_DEPICTION_FADING_REGULAR_CHAPTERS,
  getDriftLedgerInputSchema,
  listDepictionExposureInputSchema,
  resetDepictionExposureInputSchema,
  resetDriftLedgerInputSchema,
  shouldExcludeChapterFromTrack,
  type DepictionExposureItemDto,
  type DriftLedgerEntryDto,
  type GetDriftLedgerInput,
  type GetDriftLedgerResult,
  type ListDepictionExposureInput,
  type ListDepictionExposureResult,
  type ResetDepictionExposureInput,
  type ResetDepictionExposureResult,
  type ResetDriftLedgerInput,
  type ResetDriftLedgerResult,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  DRIFT_LEDGER_VERSION,
  computeDriftReportFromWindow,
  driftLedgerPath,
  loadStyleCardBaselineSync,
  readDriftLedgerSync,
  removeChapterFromDriftLedger,
} from '@closure/desktop-agent';
import {
  countIndexedDepictionChapters,
  deleteProjectDepictionExposures,
  listProjectDepictionExposureRows,
  type DepictionExposureRecord,
} from '@closure/storage-engine';
import {
  isProjectSqliteDatabaseOpen,
  openProjectSqliteDatabase,
  resolveAuthoritativeProjectId,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import { readProjectDocumentRecordSync } from '@closure/storage-engine/sync/projectShardedReader';
import { existsAsync } from '@closure/storage-engine/fs/asyncAtomicFs';
import { buildProjectChapterTrackMap } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { stripRestrictedTextBlocks } from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  buildNarrativeOrderMapFromProject,
  hasSqliteTableSafe,
  loadProjectEntitiesAndIndulgencesForExposure,
} from '../db/derivedIndexExposureHelper';
import { createDomainActionRegistrar, type DomainActionContext } from '../security/domainAction';
import { collectAdultAssetCardIds } from './worldIpc';
import {
  resolveShowcaseDepictionExposureOrEmpty,
  resolveShowcaseDriftLedger,
} from './showcaseAuthorialSeed';

type DepictionDriftCtx = Pick<
  DomainActionContext,
  'projectPath' | 'allowAdult' | 'isShowcaseSandbox'
>;

const ADULT_PRUNE_OPTS = { stripAuthorOnly: true, stripAdultOnly: true } as const;

const normalizeChapterKey = (chapterId: string): string => chapterId.trim().replace(/\.md$/i, '');

function resolveScopedProject(ctx: DepictionDriftCtx, inputPath: string) {
  return {
    projectPath: path.resolve(ctx.projectPath ?? inputPath),
    allowAdult: ctx.allowAdult === true && !ctx.isShowcaseSandbox,
  };
}

function collectAdultChapterIdSet(projectPath: string): Set<string> {
  const out = new Set<string>();
  try {
    for (const [id, meta] of buildProjectChapterTrackMap(projectPath).entries()) {
      if (shouldExcludeChapterFromTrack(meta, 'all_ages')) out.add(id).add(normalizeChapterKey(id));
    }
  } catch {}
  return out;
}

function loadChapterTitlesMap(projectPath: string): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const doc = readProjectDocumentRecordSync(projectPath) as {
      novel?: { chapters?: Array<{ id?: string; title?: string }> };
    } | null;
    for (const ch of doc?.novel?.chapters ?? [])
      if (typeof ch?.id === 'string' && typeof ch?.title === 'string' && ch.title.trim())
        out.set(ch.id.trim(), ch.title.trim());
  } catch {}
  return out;
}

async function openExposureDb(projectPath: string, readonly: boolean) {
  if (!(await existsAsync(resolveProjectSqlitePath(projectPath))))
    return { db: null, dispose: () => {} };
  try {
    if (isProjectSqliteDatabaseOpen(projectPath))
      return { db: openProjectSqliteDatabase(projectPath), dispose: () => {} };
    const db = openProjectSqliteDatabase(projectPath, readonly ? { readonly: true } : undefined);
    return {
      db,
      dispose: () => {
        if (readonly && db.open) {
          try {
            db.close();
          } catch {}
        }
      },
    };
  } catch {
    return { db: null, dispose: () => {} };
  }
}

function matchesAdultId(id: string | undefined, adultIds: ReadonlySet<string>): boolean {
  if (!id || adultIds.size === 0) return false;
  if (adultIds.has(id)) return true;
  const colon = id.indexOf(':');
  return colon > 0 && adultIds.has(id.slice(colon + 1));
}

function buildEntityNameLookup(
  projectPath: string,
  allowAdult: boolean,
  adultEntityIds: ReadonlySet<string>,
) {
  const visible = loadProjectEntitiesAndIndulgencesForExposure(projectPath, allowAdult);
  const nameById = new Map<string, string>();
  for (const e of visible.entities)
    if (allowAdult || !matchesAdultId(e.entityId, adultEntityIds))
      nameById.set(e.entityId, e.name || e.entityId);
  for (const ind of visible.indulgences)
    if (allowAdult || ind.ratingScope !== 'adult_only')
      nameById.set(`indulgence:${ind.id}`, ind.title || ind.id);
  const adultIndulgenceIds = new Set<string>();
  if (!allowAdult) {
    for (const ind of loadProjectEntitiesAndIndulgencesForExposure(projectPath, true).indulgences)
      if (ind.ratingScope === 'adult_only')
        adultIndulgenceIds.add(`indulgence:${ind.id}`).add(ind.id);
  }
  return { nameById, minorIds: new Set(visible.minorEntityIds), adultIndulgenceIds };
}

function collectExcludedExposureEntityIds(
  db: ReturnType<typeof openProjectSqliteDatabase>,
  projectId: string,
  adultCards: ReadonlySet<string>,
  adultIndulgenceIds: ReadonlySet<string>,
): string[] {
  const excluded = new Set<string>([...adultCards, ...adultIndulgenceIds]);
  if (excluded.size === 0) return [];
  const rows = db
    .prepare('SELECT DISTINCT entity_id FROM project_depiction_exposure WHERE project_id = ?')
    .all(projectId) as Array<{ entity_id?: string }>;
  for (const { entity_id: eid } of rows)
    if (eid && (matchesAdultId(eid, adultCards) || matchesAdultId(eid, adultIndulgenceIds)))
      excluded.add(eid);
  return [...excluded];
}

function buildEmptyDriftResult(
  allowAdult: boolean,
  updatedAt: string,
  windowSize: number,
  baseline: ReturnType<typeof loadStyleCardBaselineSync>,
): GetDriftLedgerResult {
  return {
    allowAdult,
    updatedAt,
    windowSize,
    totalEntries: 0,
    recentEntries: [],
    hasStyleCardBaseline: baseline !== null,
    driftScore: 0,
    status: baseline ? 'aligned' : 'no_baseline',
    baseline,
    windowAverages: null,
    deltas: null,
    warnings: [],
  };
}

export async function executeListDepictionExposure(
  ctx: DepictionDriftCtx,
  input: ListDepictionExposureInput,
): Promise<ListDepictionExposureResult> {
  const { projectPath, allowAdult } = resolveScopedProject(ctx, input.projectPath);
  const projectId = resolveAuthoritativeProjectId(projectPath);
  if (ctx.isShowcaseSandbox)
    return resolveShowcaseDepictionExposureOrEmpty(projectPath, projectId, input);
  const narrativeOrderMap = buildNarrativeOrderMapFromProject(projectPath);
  const adultChapterIds = allowAdult ? new Set<string>() : collectAdultChapterIdSet(projectPath);
  const adultEntityIds = allowAdult ? new Set<string>() : collectAdultAssetCardIds(projectPath);
  const { nameById, minorIds, adultIndulgenceIds } = buildEntityNameLookup(
    projectPath,
    allowAdult,
    adultEntityIds,
  );
  const visibleChapterIds = Object.keys(narrativeOrderMap).filter(
    (id) => allowAdult || !adultChapterIds.has(normalizeChapterKey(id)),
  );
  const maxVisibleOrd = visibleChapterIds.reduce(
    (max, chId) => Math.max(max, narrativeOrderMap[chId] ?? 0),
    0,
  );
  const referenceOrd = maxVisibleOrd + 1;

  const { db, dispose } = await openExposureDb(projectPath, true);
  try {
    let indexedChapters = 0;
    const items: DepictionExposureItemDto[] = [];
    if (db && hasSqliteTableSafe(db, 'project_depiction_exposure')) {
      indexedChapters = countIndexedDepictionChapters(db, {
        projectId,
        allowAdult,
        visibleChapterIds,
      });
      const rawRows = listProjectDepictionExposureRows(db, {
        projectId,
        allowAdult,
        ...(input.entityId ? { entityId: input.entityId } : {}),
        ...(input.chapterId ? { chapterId: input.chapterId } : {}),
        ...(input.facetKind ? { facetKind: input.facetKind } : {}),
      });
      const grouped = new Map<string, DepictionExposureRecord[]>();
      for (const row of rawRows) {
        if (!allowAdult) {
          if (
            row.ratingScope === 'adult_only' ||
            adultChapterIds.has(normalizeChapterKey(row.chapterId)) ||
            matchesAdultId(row.entityId, adultEntityIds) ||
            matchesAdultId(row.entityId, adultIndulgenceIds)
          )
            continue;
          const cleanedExcerpt = stripRestrictedTextBlocks(row.excerpt, ADULT_PRUNE_OPTS).trim();
          if (row.excerpt.trim() && !cleanedExcerpt) continue;
        }
        const key = `${row.entityId}::${row.facetId}`;
        const bucket = grouped.get(key);
        if (bucket) bucket.push(row);
        else grouped.set(key, [row]);
      }
      for (const [key, rows] of grouped.entries()) {
        const sorted = [...rows].sort(
          (a, b) =>
            (narrativeOrderMap[b.chapterId] ?? 0) - (narrativeOrderMap[a.chapterId] ?? 0) ||
            b.updatedAtMs - a.updatedAtMs,
        );
        const latest = sorted[0]!;
        const lastOrd = narrativeOrderMap[latest.chapterId];
        const distance = typeof lastOrd === 'number' ? Math.max(0, referenceOrd - lastOrd) : 0;
        const fadingThreshold = minorIds.has(latest.entityId)
          ? DEFAULT_DEPICTION_FADING_MINOR_CHAPTERS
          : DEFAULT_DEPICTION_FADING_REGULAR_CHAPTERS;
        const chapterIds = [...new Set(sorted.map((r) => r.chapterId))];
        const chapterIndices = chapterIds
          .map((id) => narrativeOrderMap[id])
          .filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
          .sort((a, b) => a - b);
        const excerpt = allowAdult
          ? latest.excerpt
          : stripRestrictedTextBlocks(latest.excerpt, ADULT_PRUNE_OPTS).trim();
        items.push({
          key,
          entityId: latest.entityId,
          entityName: nameById.get(latest.entityId) ?? latest.entityId,
          facetId: latest.facetId,
          facetKind: latest.facetKind,
          exposureCount: chapterIds.length,
          cooledDown: distance <= DEFAULT_DEPICTION_COOLDOWN_CHAPTERS,
          freshnessState: distance >= fadingThreshold ? 'fading' : 'fresh',
          narrativeDistance: distance,
          lastChapterId: latest.chapterId,
          lastChapterIndex: typeof lastOrd === 'number' ? lastOrd : null,
          chapterIndices,
          chapterIds,
          lastExcerpt: excerpt,
          povTrack: latest.povTrack,
          inStoryTimeAnchor: latest.inStoryTimeAnchor,
          ratingScope: latest.ratingScope,
          updatedAtMs: latest.updatedAtMs,
        });
      }
      items.sort(
        (a, b) =>
          Number(b.cooledDown) - Number(a.cooledDown) ||
          b.exposureCount - a.exposureCount ||
          b.updatedAtMs - a.updatedAtMs,
      );
    }
    return {
      projectId,
      allowAdult,
      totalChapters: visibleChapterIds.length,
      indexedChapters,
      cooldownChapters: DEFAULT_DEPICTION_COOLDOWN_CHAPTERS,
      totalItems: items.length,
      cooledDownCount: items.filter((item) => item.cooledDown).length,
      items,
    };
  } finally {
    dispose();
  }
}

export async function executeResetDepictionExposure(
  ctx: DepictionDriftCtx,
  input: ResetDepictionExposureInput,
): Promise<ResetDepictionExposureResult> {
  const { projectPath, allowAdult } = resolveScopedProject(ctx, input.projectPath);
  const projectId = resolveAuthoritativeProjectId(projectPath);
  let entityId = input.entityId;
  let facetId = input.facetId;
  if (input.key && !entityId) {
    const sep = input.key.indexOf('::');
    entityId = sep > 0 ? input.key.slice(0, sep) : input.key;
    if (sep > 0) facetId = input.key.slice(sep + 2) || undefined;
  }

  let deletedCount = 0;
  const { db, dispose } = await openExposureDb(projectPath, false);
  try {
    if (db && hasSqliteTableSafe(db, 'project_depiction_exposure')) {
      const excludedChapterIds = allowAdult
        ? undefined
        : [...collectAdultChapterIdSet(projectPath)];
      const adultCards = allowAdult ? new Set<string>() : collectAdultAssetCardIds(projectPath);
      const { adultIndulgenceIds } = buildEntityNameLookup(projectPath, allowAdult, adultCards);
      const isTargetedAdult =
        !allowAdult &&
        Boolean(
          entityId &&
            (matchesAdultId(entityId, adultCards) || matchesAdultId(entityId, adultIndulgenceIds)),
        );
      if (!isTargetedAdult) {
        const excludedEntityIds = allowAdult
          ? undefined
          : collectExcludedExposureEntityIds(db, projectId, adultCards, adultIndulgenceIds);
        deletedCount = deleteProjectDepictionExposures(db, {
          projectId,
          allowAdult,
          clearAll: input.clearAll === true,
          ...(entityId ? { entityId } : {}),
          ...(facetId ? { facetId } : {}),
          ...(input.chapterId ? { chapterId: input.chapterId } : {}),
          ...(excludedChapterIds?.length ? { excludedChapterIds } : {}),
          ...(excludedEntityIds?.length ? { excludedEntityIds } : {}),
        });
      }
    }
  } finally {
    dispose();
  }
  return {
    ok: true,
    deletedCount,
    state: await executeListDepictionExposure(ctx, { projectPath }),
  };
}

export function executeGetDriftLedger(
  ctx: DepictionDriftCtx,
  input: GetDriftLedgerInput,
): GetDriftLedgerResult {
  const { projectPath, allowAdult } = resolveScopedProject(ctx, input.projectPath);
  const windowSize = Math.max(1, Math.min(20, Math.trunc(input.windowSize ?? 5)));
  if (ctx.isShowcaseSandbox)
    return (
      resolveShowcaseDriftLedger(projectPath, windowSize) ??
      buildEmptyDriftResult(false, '', windowSize, null)
    );

  const ledger = readDriftLedgerSync(projectPath);
  const adultChapterIds = allowAdult ? new Set<string>() : collectAdultChapterIdSet(projectPath);
  const visibleEntries = allowAdult
    ? ledger.entries
    : ledger.entries.filter((e) => !adultChapterIds.has(normalizeChapterKey(e.chapterId)));
  const narrativeOrderMap = buildNarrativeOrderMapFromProject(projectPath);
  const chapterTitles = loadChapterTitlesMap(projectPath);
  const recentRaw = visibleEntries.slice(-windowSize);
  const recentEntries: DriftLedgerEntryDto[] = recentRaw.map((entry) => {
    const chKey = normalizeChapterKey(entry.chapterId);
    const ord = narrativeOrderMap[entry.chapterId] ?? narrativeOrderMap[chKey];
    const title = chapterTitles.get(entry.chapterId) ?? chapterTitles.get(chKey);
    return {
      ...entry,
      chapterIndex: typeof ord === 'number' ? ord : null,
      ...(title ? { chapterTitle: title } : {}),
    };
  });

  const baseline = loadStyleCardBaselineSync(projectPath);
  if (recentRaw.length === 0) {
    return buildEmptyDriftResult(
      allowAdult,
      allowAdult ? ledger.updatedAt : '',
      windowSize,
      baseline,
    );
  }
  const report = computeDriftReportFromWindow(recentRaw, baseline, windowSize, visibleEntries);
  return {
    allowAdult,
    updatedAt: allowAdult ? ledger.updatedAt : (recentRaw[recentRaw.length - 1]?.recordedAt ?? ''),
    windowSize: report.windowSize,
    totalEntries: visibleEntries.length,
    recentEntries,
    hasStyleCardBaseline: report.hasStyleCardBaseline,
    driftScore: report.driftScore,
    status: report.status,
    baseline: report.baseline,
    windowAverages: report.windowAverages,
    deltas: report.deltas,
    warnings: report.warnings,
  };
}

export async function executeResetDriftLedger(
  ctx: DepictionDriftCtx,
  input: ResetDriftLedgerInput,
): Promise<ResetDriftLedgerResult> {
  const { projectPath, allowAdult } = resolveScopedProject(ctx, input.projectPath);
  const adultChapterIds = allowAdult ? new Set<string>() : collectAdultChapterIdSet(projectPath);
  const filePath = driftLedgerPath(projectPath);
  let clearedCount = 0;

  if (input.chapterId) {
    const normId = normalizeChapterKey(input.chapterId);
    if (allowAdult || !adultChapterIds.has(normId)) {
      clearedCount = removeChapterFromDriftLedger(projectPath, normId, {
        isShowcaseSandbox: ctx.isShowcaseSandbox,
      }).removedCount;
    }
  } else if (await existsAsync(filePath)) {
    const existing = readDriftLedgerSync(projectPath);
    const retainedEntries = allowAdult
      ? []
      : existing.entries.filter((e) => adultChapterIds.has(normalizeChapterKey(e.chapterId)));
    clearedCount = existing.entries.length - retainedEntries.length;
    if (clearedCount > 0) {
      const payload = {
        version: DRIFT_LEDGER_VERSION,
        updatedAt: new Date().toISOString(),
        entries: retainedEntries,
      };
      atomicWriteFileSync(filePath, JSON.stringify(payload, null, 2), 'utf-8');
    }
  }
  return { ok: true, clearedCount, state: executeGetDriftLedger(ctx, { projectPath }) };
}

export function registerDepictionAndDriftIpc(): void {
  const reg = createDomainActionRegistrar({
    frame: 'main',
    auth: 'project-bound',
    syncPrecheck: true,
  });
  reg.action<[ListDepictionExposureInput], ListDepictionExposureResult>({
    channel: 'world:list-depiction-exposure',
    schema: listDepictionExposureInputSchema,
    pathScope: 'read',
    dualTrack: 'resolve',
    handler: executeListDepictionExposure,
  });
  reg.action<[ResetDepictionExposureInput], ResetDepictionExposureResult>({
    channel: 'world:reset-depiction-exposure',
    schema: resetDepictionExposureInputSchema,
    sandboxWrite: 'write',
    pathScope: 'write',
    dualTrack: 'resolve',
    projectLock: true,
    handler: executeResetDepictionExposure,
  });
  reg.action<[GetDriftLedgerInput], GetDriftLedgerResult>({
    channel: 'world:get-drift-ledger',
    schema: getDriftLedgerInputSchema,
    pathScope: 'read',
    dualTrack: 'resolve',
    handler: executeGetDriftLedger,
  });
  reg.action<[ResetDriftLedgerInput], ResetDriftLedgerResult>({
    channel: 'world:reset-drift-ledger',
    schema: resetDriftLedgerInputSchema,
    sandboxWrite: 'write',
    pathScope: 'write',
    dualTrack: 'resolve',
    projectLock: true,
    handler: executeResetDriftLedger,
  });
}
