import {
  catalogEntriesRequestSchema,
  getEntryRequestSchema,
  isAdultOnlyAssetCard,
  resolveChapterIdForEpisode,
  type NativeReadContext,
} from '@closure/shared-contracts';
import {
  getCatalogEntry,
  listAdultCatalogEntryIds,
  listCatalogEntries,
} from '../../db/catalogRepository';
import { qualifyWriterEntries } from '../../db/vectorIntegration';
import { queryMentionLedger, readMentionBasisJson } from '../../db/mentionLedgerRepository';
import {
  qualifyMentionEpisode,
  assertMentionSnapshotCurrent,
  MentionValidationRequest,
} from '../../db/mentionSourceQualification';
import {
  enrichFactsWithEpisodeRefs,
  isFutureExclusiveAssetCard,
  NarrativeReadScope,
} from '../../db/narrativeReadQualification';
import { getProject } from '../../db/projectRepository';
import { collectAdultProjectEpisodeIds } from '../../db/worldStateRepository';
import { observeSourceLive } from '../../fs/sourceObserver';
import { readNativeChapterProjectDocumentWithSha } from '../../runtime/nativeChapterSourceReceipt';
import { readReadContextProjectFacts } from '../../runtime/piDurable/readContextProjectFacts';
import { isShowcaseSandboxTarget } from '../showcaseExecutionPolicy';
import path from 'node:path';
import { readCardSchemaOptionalSync } from './cardSchemaAndGraphHandlers';
import { isRestrictedJsonRecord, stripRestrictedTextBlocks } from './restrictedBlockSanitizer';
import { researchArchiveRead } from './researchArchiveRead';
import type { ToolHandler } from './types';

const ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const ADULT_SETTING_ID_RE = /(?:^|:|\/)r18(?:\/|$)/i;

function collectAdultArchiveExclusions(
  projectDir: string,
  projectId: string,
): {
  adultEntryIds: Set<string>;
  adultEpisodeIds: Set<string>;
} {
  const adultEntryIds = listAdultCatalogEntryIds(projectId);
  const adultEpisodeIds = collectAdultProjectEpisodeIds(projectDir);
  try {
    const cardSchema = readCardSchemaOptionalSync(projectDir);
    const doc = readNativeChapterProjectDocumentWithSha(projectDir).doc;
    for (const raw of Array.isArray(doc.asset_cards) ? doc.asset_cards : []) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (
        id &&
        (isAdultOnlyAssetCard(rec, cardSchema) || isRestrictedJsonRecord(rec, ADULT_PRUNE_OPTS))
      ) {
        adultEntryIds.add(id);
      }
    }
  } catch {
    /* unreadable project.yaml falls back to SQL adult entries */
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
  if (!context || context.h.kind !== 'chapter-bounded' || context.pov.kind !== 'author') {
    return { bounded: false };
  }
  const orderedIds = context.presentationOrder.orderedEpisodeIds;
  const targetOrdinal = context.h.targetOrdinal;
  const allowedEpisodeIds = new Set(orderedIds.slice(0, targetOrdinal + 1));
  const facts = enrichFactsWithEpisodeRefs(projectDir, readReadContextProjectFacts(projectDir));
  const chapterOrdinalById = new Map<string, number>();
  const outlineIndexByEpisode = new Map<string, number>();
  for (const ep of facts?.episodeOutlines ?? []) {
    outlineIndexByEpisode.set(ep.id, ep.index);
  }
  let maxEpisodeIndex: number | undefined;
  for (const [ordinal, epId] of orderedIds.entries()) {
    if (ordinal <= targetOrdinal) {
      const epIdx = outlineIndexByEpisode.get(epId);
      if (epIdx !== undefined && (maxEpisodeIndex === undefined || epIdx > maxEpisodeIndex)) {
        maxEpisodeIndex = epIdx;
      }
    }
    const explicit = (facts?.novelChapters ?? []).filter(
      (ch) => Array.isArray(ch.episodeRefs) && ch.episodeRefs.includes(epId),
    );
    if (explicit.length > 0) {
      for (const ch of explicit) {
        if (!chapterOrdinalById.has(ch.id)) chapterOrdinalById.set(ch.id, ordinal);
      }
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
  try {
    const doc = readNativeChapterProjectDocumentWithSha(projectDir).doc;
    const cards = Array.isArray(doc.asset_cards) ? doc.asset_cards : [];
    for (const raw of cards) {
      if (!raw || typeof raw !== 'object') continue;
      const id = (raw as { id?: unknown }).id;
      if (typeof id === 'string' && isFutureExclusiveAssetCard(raw, context, chapterOrdinalById)) {
        excludedCardIds.add(id);
      }
    }
  } catch {
    // Missing or unreadable project.yaml leaves excludedCardIds empty.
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
    try {
      ctx.abort.throwIfAborted();
      const projectId = getProject(path.resolve(ctx.projectDir))?.projectId;
      if (!projectId) throw new Error('project-not-registered');
      const scope = await NarrativeReadScope.open(projectId, ctx);
      if (!scope.planning && !scope.boundedAuthor)
        throw new Error('historical-source-closure-unavailable');
      const constraint = resolveBoundedAuthorConstraint(ctx.projectDir, scope.context);
      // The old gap aggregate queries unbounded world patches and invents a
      // latest-time anchor. Author-plan navigation cannot qualify that operation.
      if (toolId === 'query_mentions' && ctx.params.view === 'gap_stats')
        throw new Error('mention-time-source-closure-unavailable');
      const source = observeSourceLive(
        ctx.projectDir,
        {
          work: { namespace: 'project', registryId: projectId, workId: scope.context.workId },
          domain: 'project-document',
          sourceId: 'project.yaml',
        },
        ctx.abort,
      );
      if (!source.ok || !(await scope.qualifyRefs([source.observation.ref])))
        throw new Error('author-reference-source-unavailable');
      await scope.revalidate();
      let catalog: { basis: unknown; assertCurrent: () => void } | undefined;
      if (toolId === 'catalog_entries' || toolId === 'get_entry') {
        const params =
          toolId === 'catalog_entries' ? catalogEntriesRequestSchema.parse(ctx.params) : undefined;
        const entry = toolId === 'get_entry' ? getEntryRequestSchema.parse(ctx.params) : undefined;
        const allowAdult =
          scope.effectiveRatingTrack.allowAdult &&
          !isShowcaseSandboxTarget({ projectDir: ctx.projectDir });
        const adultExclusions = allowAdult
          ? { adultEntryIds: new Set<string>(), adultEpisodeIds: new Set<string>() }
          : collectAdultArchiveExclusions(ctx.projectDir, projectId);
        const excludedIds = new Set<string>([
          ...(constraint.bounded ? constraint.excludedCardIds : []),
          ...(allowAdult ? [] : adultExclusions.adultEntryIds),
        ]);
        const isBlocked = (r: { entryId: string; name: string }) =>
          excludedIds.has(r.entryId) ||
          (!allowAdult &&
            (ADULT_SETTING_ID_RE.test(r.entryId) ||
              stripRestrictedTextBlocks(r.name, ADULT_PRUNE_OPTS) !== r.name));
        const selection = () => {
          if (!params) {
            if (
              excludedIds.has(entry!.entry_id) ||
              (!allowAdult && ADULT_SETTING_ID_RE.test(entry!.entry_id))
            )
              return undefined;
            const found = getCatalogEntry(projectId, entry!.entry_id, { allowAdult });
            return found && !isBlocked(found) ? found : undefined;
          }
          const off = params.offset ?? 0;
          if (excludedIds.size > 0 || !allowAdult) {
            const all = listCatalogEntries(projectId, {
              entryType: params.entry_type,
              status: params.status,
              visibility: params.visibility,
              allowAdult,
              offset: 0,
              limit: 10000,
            });
            const filtered = all.rows.filter((r) => !isBlocked(r));
            return { total: filtered.length, rows: filtered.slice(off, off + params.limit) };
          }
          return listCatalogEntries(projectId, {
            entryType: params.entry_type,
            status: params.status,
            visibility: params.visibility,
            allowAdult,
            offset: off,
            limit: params.limit,
          });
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
        const qualified = await qualifyWriterEntries('entry', ids, ctx.abort, (value) =>
          sources.push(value),
        );
        const ledger = () => {
          let all = ids.flatMap((entryId) => queryMentionLedger(projectId, { entryId }));
          if (!allowAdult && adultExclusions.adultEpisodeIds.size > 0)
            all = all.filter((row) => !adultExclusions.adultEpisodeIds.has(row.episodeId));
          return constraint.bounded
            ? all.filter((row) => constraint.allowedEpisodeIds.has(row.episodeId))
            : all;
        };
        const mentions = ledger();
        const request = new MentionValidationRequest();
        const scans: Array<{
          episodeId: string;
          snapshot: string;
          qualification: Awaited<ReturnType<typeof qualifyMentionEpisode>>;
        }> = [];
        let complete = qualified.length === ids.length;
        for (const episodeId of new Set(mentions.map((row) => row.episodeId))) {
          const snapshot = readMentionBasisJson(projectId, episodeId);
          const qualification = await qualifyMentionEpisode(
            projectId,
            ctx.projectDir,
            episodeId,
            ctx.abort,
            request,
          );
          if (
            !snapshot ||
            qualification.byteAssembly !== 'current' ||
            qualification.nativeCompletion !== 'confirmed'
          )
            complete = false;
          else scans.push({ episodeId, snapshot, qualification });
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
              for (const source of sources) source.assertCurrent();
              for (const scan of scans)
                assertMentionSnapshotCurrent(
                  projectId,
                  ctx.projectDir,
                  scan.episodeId,
                  scan.snapshot,
                  ctx.abort,
                  scan.qualification.nativeReceipt,
                  request,
                );
            },
          };
      }
      const result = await read(ctx);
      await scope.revalidate();
      const previousDelivery = ctx.assertSourceOccurrenceDelivery;
      ctx.assertSourceOccurrenceDelivery = () => {
        previousDelivery?.();
        scope.assertSourcesCurrent();
      };
      const prefix = scope.planning
        ? '_作者全览参考；以下当前目录、计划或派生记录未经历史事实核实。_\n'
        : '_作者有界参考（≤目标章）；以下当前目录、计划或派生记录未经历史事实核实，已按目标章截断。_\n';
      const response = {
        ...result,
        output: `${prefix}${result.output}`,
        metadata: {
          ...result.metadata,
          domain: 'author-plan-reference',
          historicalQualification: 'unverified',
          sourceRef: source.observation.ref,
          semanticVerification: 'unverified',
        },
      };
      if (result.metadata?.ok !== true) return response;
      if (catalog)
        return researchArchiveRead(
          ctx,
          toolId,
          response,
          'qualified-author-catalog-query:v1',
          catalog.basis,
          catalog.assertCurrent,
        );
      if (toolId === 'query_arc')
        return researchArchiveRead(
          ctx,
          toolId,
          response,
          'qualified-author-arc-query:v2',
          // The actual readonly query reruns its full filter/order/window on
          // reuse. Compare its actual selection metadata, not an unrelated YAML
          // revision. The qualified full source stays in the native response and
          // this live final guard; neither metadata nor hashes grant a read.
          { context: scope.archiveReadBasis().context, selection: result.metadata },
          () => scope.assertArchiveSourcesCurrent(),
        );
      if (!['query_arc', 'query_promise'].includes(toolId)) return response;
      return researchArchiveRead(
        ctx,
        toolId,
        response,
        'author-ledger-reference:v1',
        {
          source: source.observation.ref,
          qualification: scope.archiveReadBasis(),
          projection: result.metadata,
        },
        () => scope.assertArchiveSourcesCurrent(),
      );
    } catch (error) {
      ctx.abort.throwIfAborted();
      return {
        title: toolId,
        output:
          '此查询缺少当前阅读范围内的完整来源与历史资格，暂不能提供正文、名称或汇总。请使用合格原文查询，或明确选择全书作者规划参考。',
        metadata: {
          ok: false,
          reason: 'read-source-qualification-unavailable',
          gap: error instanceof Error ? error.message : 'source-check-failed',
          historicalQualification: 'unverified',
        },
      };
    }
  };
}
