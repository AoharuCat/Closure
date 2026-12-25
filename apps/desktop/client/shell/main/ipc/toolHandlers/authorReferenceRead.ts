import {
  catalogEntriesRequestSchema,
  getEntryRequestSchema,
  isAdultOnlyAssetCard,
  resolveCardVisibility,
  resolveChapterIdForEpisode,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { isDbOpen } from '@closure/storage-engine/db';
import {
  getCatalogEntry,
  listAdultCatalogEntryIds,
  listCatalogEntries,
  type CatalogEntryDetail,
} from '@closure/storage-engine/db/catalogRepository';
import { canonicalAssetCardBody } from '../../db/assetCardSource';
import { qualifyWriterEntries } from '../../db/vectorIntegration';
import {
  queryMentionLedger,
  readMentionBasisJson,
} from '@closure/storage-engine/db/mentionLedgerRepository';
import {
  qualifyMentionEpisode,
  assertMentionSnapshotCurrent,
  MentionValidationRequest,
} from '../../db/mentionSourceQualification';
import {
  enrichFactsWithEpisodeRefs,
  isFutureExclusiveAssetCard,
  NarrativeReadScope,
  stripAdultFieldsFromAssetCard,
} from '../../db/narrativeReadQualification';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { collectAdultProjectEpisodeIds } from '../../db/worldStateRepository';
import { observeSourceLive } from '../../fs/sourceObserver';
import { readNativeChapterProjectDocumentWithSha } from '../../runtime/nativeChapterSourceReceipt';
import { readReadContextProjectFacts } from '@closure/storage-engine/fs/readContextProjectFacts';
import { detectShardedProjectOnDisk, loadProjectReadonly } from '../../sync';
import { resolveSessionTrackScope } from '../dualTrackShellHelpers';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import path from 'node:path';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { researchArchiveRead } from './researchArchiveRead';
import type { ToolExecuteResponse, ToolHandler, ToolHandlerContext } from './types';

const ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const ADULT_SETTING_ID_RE = /(?:^|:|\/)r18(?:\/|$)/i;
const COLD_START_PREFIX =
  '_冷启动静态设定参考（0 章节筹备态）；当前项目尚无已写章节，仅读取静态设定卡目录/全文。_\n';
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
function tryOr<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function readDiskAssetCards(dir: string): Record<string, unknown>[] {
  const doc =
    tryOr(() => loadProjectReadonly(dir) as Record<string, unknown> | null, null) ??
    (!detectShardedProjectOnDisk(dir)
      ? tryOr(() => readNativeChapterProjectDocumentWithSha(dir).doc, null)
      : null);
  return (Array.isArray(doc?.asset_cards) ? doc.asset_cards : []).filter(
    (v): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v)),
  );
}

/** Single-source Fail-Closed detector for 0-chapter cold-start projects (single-file & sharded v2). */
export function isColdStartZeroChapterProject(dir: string): boolean {
  const facts = readReadContextProjectFacts(dir);
  if (facts === undefined || (facts.novelChapters?.length ?? 0) > 0) return false;
  return tryOr(() => {
    const doc = loadProjectReadonly(dir);
    return !((doc?.novel?.chapters?.length ?? 0) > 0 || (!doc && detectShardedProjectOnDisk(dir)));
  }, false);
}

const isAdultBlockedEntry = (
  id: string,
  name: string,
  allowAdult: boolean,
  blocked: ReadonlySet<string>,
) =>
  blocked.has(id) ||
  (!allowAdult &&
    (ADULT_SETTING_ID_RE.test(id) || stripRestrictedTextBlocks(name, ADULT_PRUNE_OPTS) !== name));

function loadColdStartStaticCards(
  dir: string,
  allowAdult: boolean,
  blocked: ReadonlySet<string>,
): CatalogEntryDetail[] {
  const schema = allowAdult ? null : tryOr(() => readCardSchemaOptionalSync(dir), null);
  const out: CatalogEntryDetail[] = [];
  const seen = new Set<string>();
  for (const rec of readDiskAssetCards(dir)) {
    const entryId = str(rec.id),
      entryType = str(rec.type),
      name = typeof rec.name === 'string' ? rec.name : '';
    if (!entryId || !entryType || !name || seen.has(entryId)) continue;
    seen.add(entryId);
    const deny =
      !allowAdult &&
      (isAdultBlockedEntry(entryId, name, false, blocked) ||
        isAdultOnlyAssetCard(rec, schema) ||
        isRestrictedJsonRecord(rec, ADULT_PRUNE_OPTS));
    if (deny) continue;
    const stripped = allowAdult ? rec : stripAdultFieldsFromAssetCard(rec, schema);
    if (!stripped) continue;
    const eff = allowAdult ? stripped : pruneRestrictedJsonValue(stripped, ADULT_PRUNE_OPTS);
    const rawSum = str(eff.summary);
    const summaryText = !rawSum
      ? null
      : allowAdult
        ? rawSum
        : stripRestrictedTextBlocks(rawSum, ADULT_PRUNE_OPTS) || null;
    const bodyText = tryOr(() => canonicalAssetCardBody(eff), JSON.stringify(eff));
    const status = str(eff.status) || 'draft';
    const visibility = resolveCardVisibility(eff);
    out.push({ entryId, entryType, name, summaryText, bodyText, status, visibility });
  }
  return out.sort(
    (a, b) => a.entryType.localeCompare(b.entryType) || a.entryId.localeCompare(b.entryId),
  );
}

async function handleColdStartStaticCatalogRead(
  toolId: 'catalog_entries' | 'get_entry',
  ctx: ToolHandlerContext,
  read: ToolHandler,
): Promise<ToolExecuteResponse> {
  const dir = ctx.projectDir;
  const isShowcase = isShowcaseSandboxTarget({ projectDir: dir });
  const { trackScope: sessionTrackScope } = resolveSessionTrackScope(dir, ctx.sessionId);
  const trackOpts = sessionTrackScope ? { sessionTrackScope } : undefined;
  const allowAdult = !isShowcase && resolveProjectEffectiveRatingTrack(dir, trackOpts).allowAdult;
  const pid = !isShowcase && isDbOpen() ? getProject(path.resolve(dir))?.projectId : undefined;
  const adultIds =
    !allowAdult && pid ? collectAdultArchiveExclusions(dir, pid).adultEntryIds : new Set<string>();
  const meta = {
    domain: 'cold-start-static-reference',
    coldStartNoChapters: true,
    historicalQualification: 'unverified',
    semanticVerification: 'unverified',
    allowAdult,
  };
  const wrap = (res: ToolExecuteResponse): ToolExecuteResponse => ({
    ...res,
    output: res.metadata?.ok === true ? `${COLD_START_PREFIX}${res.output}` : res.output,
    metadata: { ...res.metadata, ...meta },
  });
  const bad = (msg: string) => ({
    title: toolId,
    output: `参数无效: ${msg}`,
    metadata: { ok: false, reason: 'invalid_params' },
  });
  if (toolId === 'catalog_entries') {
    const parsed = catalogEntriesRequestSchema.safeParse(ctx.params ?? {});
    if (!parsed.success) return bad(parsed.error.message);
    const p = parsed.data;
    if (pid) {
      const dbRes = await read(ctx);
      if (dbRes.metadata?.ok !== true || Number(dbRes.metadata?.total ?? 0) > 0) return wrap(dbRes);
    }
    const cards = loadColdStartStaticCards(dir, allowAdult, adultIds).filter(
      (c) =>
        (!p.entry_type || c.entryType === p.entry_type) &&
        (!p.status || c.status === p.status) &&
        (!p.visibility || c.visibility === p.visibility),
    );
    const offset = p.offset ?? 0;
    const total = cards.length;
    const rows = cards.slice(offset, offset + p.limit).map((r) => {
      const s = r.summaryText;
      const summaryLine = s && s.length > 60 ? `${s.slice(0, 60)}…` : (s ?? undefined);
      return summaryLine
        ? { entryId: r.entryId, entryType: r.entryType, name: r.name, summaryLine }
        : { entryId: r.entryId, entryType: r.entryType, name: r.name };
    });
    const range = `共 ${total} 条，本页第 ${offset + 1}-${offset + rows.length} 条`;
    const tail =
      total > offset + rows.length
        ? `——还有更多，翻下一页传 offset=${offset + p.limit}`
        : '（已到末页）';
    const label = [p.entry_type, p.status, p.visibility].filter(Boolean).join(' / ');
    const lines = rows
      .map(
        (r) =>
          `- ${r.entryId} · ${r.name}（${r.entryType}）${r.summaryLine ? ` —— ${r.summaryLine}` : ''}`,
      )
      .join('\n');
    const output =
      total === 0
        ? '没有匹配的条目。可放宽过滤条件（entry_type/status），或先确认项目已建立设定卡/设定文档。'
        : rows.length === 0 && offset > 0
          ? `offset=${offset} 已超出范围——过滤后共 ${total} 条。`
          : `## 实体目录${label ? `（${label}）` : ''}\n${lines}\n_${range}${tail}。_\n_看某条的完整内容用 get_entry（传 entry_id）。_`;
    const md = { ok: true, total, count: rows.length, offset, limit: p.limit, rows };
    return wrap({ title: `catalog_entries (${total})`, output, metadata: md });
  }
  const parsed = getEntryRequestSchema.safeParse(ctx.params ?? {});
  if (!parsed.success) return bad(parsed.error.message);
  const entryId = parsed.data.entry_id;
  if (pid) {
    const dbRes = await read(ctx);
    if (dbRes.metadata?.ok === true || dbRes.metadata?.reason !== 'entry_not_found')
      return wrap(dbRes);
  }
  const f = loadColdStartStaticCards(dir, allowAdult, adultIds).find((c) => c.entryId === entryId);
  if (!f) {
    const output = `条目 ${entryId} 不存在（或不在当前允许的设定范围内）。可先用 catalog_entries 翻目录确认 id。`;
    const md = { ok: false, reason: 'entry_not_found', entryId };
    return wrap({ title: `get_entry: ${entryId}`, output, metadata: md });
  }
  const output = `## ${f.name}（${f.entryType}）\n状态: ${f.status ?? '（无状态概念——设定散文/参考文档）'} · 可见性: ${f.visibility}\n出场: 出场账未建立（该实体暂无登场/提及记录，或账目未随写作建立）\n简述: ${f.summaryText ?? '（未生成）'}\n\n${f.bodyText}`;
  const md = { ok: true, entryId: f.entryId, detail: f, mentionStats: {} };
  return wrap({ title: `get_entry: ${f.entryId}`, output, metadata: md });
}

function collectAdultArchiveExclusions(projectDir: string, projectId: string) {
  const adultEntryIds = listAdultCatalogEntryIds(projectId);
  const adultEpisodeIds = collectAdultProjectEpisodeIds(projectDir);
  const schema = tryOr(() => readCardSchemaOptionalSync(projectDir), null);
  for (const rec of readDiskAssetCards(projectDir)) {
    const id = str(rec.id);
    if (id && (isAdultOnlyAssetCard(rec, schema) || isRestrictedJsonRecord(rec, ADULT_PRUNE_OPTS)))
      adultEntryIds.add(id);
  }
  return { adultEntryIds, adultEpisodeIds };
}

export type BoundedAuthorConstraint =
  | { readonly bounded: false }
  | {
      readonly bounded: true;
      readonly context: NativeReadContext;
      readonly targetOrdinal: number;
      readonly allowedEpisodeIds: ReadonlySet<string>;
      readonly maxEpisodeIndex?: number;
      readonly chapterOrdinalById: ReadonlyMap<string, number>;
      readonly excludedCardIds: ReadonlySet<string>;
    };

/** Resolve chapter-bounded author truncation bounds without expanding access for reader/character POVs. */
export function resolveBoundedAuthorConstraint(
  projectDir: string,
  context: NativeReadContext | undefined,
): BoundedAuthorConstraint {
  if (!context || context.h.kind !== 'chapter-bounded' || context.pov.kind !== 'author')
    return { bounded: false };
  const orderedIds = context.presentationOrder.orderedEpisodeIds;
  const targetOrdinal = context.h.targetOrdinal;
  const allowedEpisodeIds = new Set(orderedIds.slice(0, targetOrdinal + 1));
  const facts = enrichFactsWithEpisodeRefs(projectDir, readReadContextProjectFacts(projectDir));
  const chapterOrdinalById = new Map<string, number>();
  const outlineIndexByEpisode = new Map<string, number>(
    (facts?.episodeOutlines ?? []).map((ep) => [ep.id, ep.index]),
  );
  let maxEpisodeIndex: number | undefined;
  for (const [ordinal, epId] of orderedIds.entries()) {
    if (ordinal <= targetOrdinal) {
      const epIdx = outlineIndexByEpisode.get(epId);
      if (epIdx !== undefined && (maxEpisodeIndex === undefined || epIdx > maxEpisodeIndex))
        maxEpisodeIndex = epIdx;
    }
    const explicit = (facts?.novelChapters ?? []).filter((ch) => ch.episodeRefs?.includes(epId));
    if (explicit.length > 0) {
      for (const ch of explicit)
        if (!chapterOrdinalById.has(ch.id)) chapterOrdinalById.set(ch.id, ordinal);
    } else {
      const chId = resolveChapterIdForEpisode(
        facts?.episodeOutlines,
        facts?.novelChapters,
        epId,
        undefined,
      );
      if (chId !== undefined && !chapterOrdinalById.has(chId))
        chapterOrdinalById.set(chId, ordinal);
    }
  }
  const excludedCardIds = new Set<string>();
  for (const raw of readDiskAssetCards(projectDir)) {
    if (!raw || typeof raw !== 'object') continue;
    const id = (raw as { id?: unknown }).id;
    if (typeof id === 'string' && isFutureExclusiveAssetCard(raw, context, chapterOrdinalById))
      excludedCardIds.add(id);
  }
  return {
    bounded: true,
    context,
    targetOrdinal,
    allowedEpisodeIds,
    maxEpisodeIndex,
    chapterOrdinalById,
    excludedCardIds,
  };
}

/** Current cards/ledgers lack historical disclosure/source closure. They are
 * navigation references in whole-book author mode or chapter-bounded author mode (<= targetChapter). */
export function authorReferenceRead(toolId: string, read: ToolHandler): ToolHandler {
  return async (ctx) => {
    const { projectDir: dir, abort } = ctx;
    try {
      abort.throwIfAborted();
      const isCatalog = toolId === 'catalog_entries' || toolId === 'get_entry';
      if (isCatalog && ctx.readContext === undefined && isColdStartZeroChapterProject(dir))
        return await handleColdStartStaticCatalogRead(toolId, ctx, read);
      const projectId = getProject(path.resolve(dir))?.projectId;
      if (!projectId) throw new Error('project-not-registered');
      const scope = await NarrativeReadScope.open(projectId, ctx);
      if (!scope.planning && !scope.boundedAuthor)
        throw new Error('historical-source-closure-unavailable');
      const constraint = resolveBoundedAuthorConstraint(dir, scope.context);
      if (toolId === 'query_mentions' && ctx.params.view === 'gap_stats')
        throw new Error('mention-time-source-closure-unavailable');
      const work = {
        namespace: 'project' as const,
        registryId: projectId,
        workId: scope.context.workId,
      };
      const source = observeSourceLive(
        dir,
        { work, domain: 'project-document', sourceId: 'project.yaml' },
        abort,
      );
      if (!source.ok || !(await scope.qualifyRefs([source.observation.ref])))
        throw new Error('author-reference-source-unavailable');
      await scope.revalidate();
      let catalog: { basis: unknown; assertCurrent: () => void } | undefined;
      if (isCatalog) {
        const params =
          toolId === 'catalog_entries' ? catalogEntriesRequestSchema.parse(ctx.params) : undefined;
        const entry = toolId === 'get_entry' ? getEntryRequestSchema.parse(ctx.params) : undefined;
        const allowAdult =
          scope.effectiveRatingTrack.allowAdult && !isShowcaseSandboxTarget({ projectDir: dir });
        const adultExclusions = allowAdult
          ? { adultEntryIds: new Set<string>(), adultEpisodeIds: new Set<string>() }
          : collectAdultArchiveExclusions(dir, projectId);
        const excludedIds = new Set<string>([
          ...(constraint.bounded ? constraint.excludedCardIds : []),
          ...(allowAdult ? [] : adultExclusions.adultEntryIds),
        ]);
        const isBlocked = (r: { entryId: string; name: string }) =>
          isAdultBlockedEntry(r.entryId, r.name, allowAdult, excludedIds);
        const selection = () => {
          if (!params) {
            const eid = entry!.entry_id;
            if (excludedIds.has(eid) || (!allowAdult && ADULT_SETTING_ID_RE.test(eid)))
              return undefined;
            const found = getCatalogEntry(projectId, eid, { allowAdult });
            return found && !isBlocked(found) ? found : undefined;
          }
          const off = params.offset ?? 0;
          const base = {
            entryType: params.entry_type,
            status: params.status,
            visibility: params.visibility,
            allowAdult,
          };
          if (excludedIds.size > 0 || !allowAdult) {
            const filtered = listCatalogEntries(projectId, {
              ...base,
              offset: 0,
              limit: 10000,
            }).rows.filter((r) => !isBlocked(r));
            return { total: filtered.length, rows: filtered.slice(off, off + params.limit) };
          }
          return listCatalogEntries(projectId, { ...base, offset: off, limit: params.limit });
        };
        const selected = selection();
        const rows =
          toolId === 'catalog_entries'
            ? (selected as ReturnType<typeof listCatalogEntries>).rows
            : selected
              ? [selected as NonNullable<ReturnType<typeof getCatalogEntry>>]
              : [];
        const ids = rows.map((row) => row.entryId);
        const sources: Array<{ id: string; proof: string; assertCurrent: () => void }> = [];
        const qualified = await qualifyWriterEntries('entry', ids, abort, (v) => sources.push(v));
        const ledger = () => {
          let all = ids.flatMap((entryId) => queryMentionLedger(projectId, { entryId }));
          if (!allowAdult && adultExclusions.adultEpisodeIds.size > 0)
            all = all.filter((row) => !adultExclusions.adultEpisodeIds.has(row.episodeId));
          return constraint.bounded
            ? all.filter((r) => constraint.allowedEpisodeIds.has(r.episodeId))
            : all;
        };
        const mentions = ledger();
        const req = new MentionValidationRequest();
        const scans: Array<{
          episodeId: string;
          snapshot: string;
          qualification: Awaited<ReturnType<typeof qualifyMentionEpisode>>;
        }> = [];
        let complete = qualified.length === ids.length;
        for (const epId of new Set(mentions.map((row) => row.episodeId))) {
          const snapshot = readMentionBasisJson(projectId, epId);
          const q = await qualifyMentionEpisode(projectId, dir, epId, abort, req);
          if (!snapshot || q.byteAssembly !== 'current' || q.nativeCompletion !== 'confirmed')
            complete = false;
          else scans.push({ episodeId: epId, snapshot, qualification: q });
        }
        if (complete)
          catalog = {
            basis: {
              selection: selected,
              sources: sources.map(({ id, proof }) => ({ id, proof })),
              mentions,
              scans,
            },
            assertCurrent: () => {
              scope.assertArchiveSourcesCurrent();
              if (
                JSON.stringify(selection()) !== JSON.stringify(selected) ||
                JSON.stringify(ledger()) !== JSON.stringify(mentions)
              )
                throw new Error('archive-catalog-selection-changed');
              for (const s of sources) s.assertCurrent();
              for (const sc of scans)
                assertMentionSnapshotCurrent(
                  projectId,
                  dir,
                  sc.episodeId,
                  sc.snapshot,
                  abort,
                  sc.qualification.nativeReceipt,
                  req,
                );
            },
          };
      }
      const result = await read(ctx);
      await scope.revalidate();
      const prevDelivery = ctx.assertSourceOccurrenceDelivery;
      ctx.assertSourceOccurrenceDelivery = () => {
        prevDelivery?.();
        scope.assertSourcesCurrent();
      };
      const prefix = scope.planning
        ? '_作者全览参考；以下当前目录、计划或派生记录未经历史事实核实。_\n'
        : '_作者有界参考（≤目标章）；以下当前目录、计划或派生记录未经历史事实核实，已按目标章截断。_\n';
      const meta = {
        ...result.metadata,
        domain: 'author-plan-reference',
        historicalQualification: 'unverified',
        sourceRef: source.observation.ref,
        semanticVerification: 'unverified',
      };
      const response = { ...result, output: `${prefix}${result.output}`, metadata: meta };
      if (result.metadata?.ok !== true) return response;
      const assertArchive = () => scope.assertArchiveSourcesCurrent();
      const archive = (recipe: string, basis: unknown, guard: () => void) =>
        researchArchiveRead(ctx, toolId, response, recipe, basis, guard);
      if (catalog)
        return archive('qualified-author-catalog-query:v1', catalog.basis, catalog.assertCurrent);
      if (toolId === 'query_arc')
        return archive(
          'qualified-author-arc-query:v2',
          { context: scope.archiveReadBasis().context, selection: result.metadata },
          assertArchive,
        );
      if (toolId !== 'query_promise') return response;
      return archive(
        'author-ledger-reference:v1',
        {
          source: source.observation.ref,
          qualification: scope.archiveReadBasis(),
          projection: result.metadata,
        },
        assertArchive,
      );
    } catch (error) {
      abort.throwIfAborted();
      const gap = error instanceof Error ? error.message : 'source-check-failed';
      const md = {
        ok: false,
        reason: 'read-source-qualification-unavailable',
        gap,
        historicalQualification: 'unverified',
      };
      return {
        title: toolId,
        output:
          '此查询缺少当前阅读范围内的完整来源与历史资格，暂不能提供正文、名称或汇总。请使用合格原文查询，或明确选择全书作者规划参考。',
        metadata: md,
      };
    }
  };
}
