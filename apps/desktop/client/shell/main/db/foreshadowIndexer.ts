/**
 * Story 6.4 D3 foreshadow lifecycle 派生索引（mirror relationIndexer 物化模式）。
 *
 * 物化 project.yaml promise_registry → closure_foreshadow。promise 的 plant/resolve 在 beats
 * （promiseBeat kind=plant/payoff + sceneRef），物化时派生成 plant_ref/resolve_ref。
 *
 * status 存储态（open/fulfilled/abandoned，mirror 6.5）；派生阶段（planted/echoed/paid_off）不存
 * （消费时算，mirror 6.5 derivePromiseStage 哲学）。可 drop 重建（派生索引）。
 *
 * 范式判据（ADR-3）：物化 = 纯代码汇编（yaml → 派生索引），无 LLM/无语义裁判。
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  detectConservativeRatingScope,
  doesEffectiveRatingTrackAllowAdult,
  hasExplicitR18Tag,
  isAdultOnlyAssetCard,
  promiseRegistrySchema,
  shouldExcludeChapterFromTrack,
  type EffectiveRatingTrack,
  type ForeshadowFooterReminderDto,
  type ForeshadowFooterReminderIpcInput,
  type ForeshadowGanttIpcInput,
  type ForeshadowGanttProjectionDto,
  type PromiseBeat,
  type PromiseEntry,
  type PromiseRegistry,
  type RatingScope,
  type UpsertForeshadowIpcInput,
  type UpsertForeshadowIpcResult,
} from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import { getLogger } from '@closure/shell-core/logger';
import {
  isProjectSqliteDatabaseOpen,
  migrateLegacyProjectIdInProjectDb,
  openProjectSqliteDatabase,
  resolveAuthoritativeProjectId,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import {
  appendLedgerEvent,
  type LedgerActor,
} from '@closure/storage-engine/db/projectLedgerEvents';
import {
  FORESHADOW_KINDS,
  FORESHADOW_LOCKABLE_FIELDS,
  listForeshadowItems,
  projectFooterForeshadowReminderFromRecords,
  projectForeshadowGanttRowsFromRecords,
  syncForeshadowProjectionFromRecords,
  type ForeshadowItemRecord,
  type ForeshadowKind,
  type ForeshadowLockableField,
  type ForeshadowStatus,
} from '@closure/storage-engine/foreshadow/foreshadowLedgerService';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  assertNotShowcaseSandboxWrite,
  buildProjectChapterTrackMap,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  hasAdultRestrictedTextContent,
  isRestrictedJsonRecord,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { createEmptyProjectDocument, loadProject, onFieldEdited } from '../sync';
import type { ResolvedSecurityScope } from '@closure/shell-core/security/securityAndScopeMiddleware';

const ADULT_ONLY_RECORD_OPTS = { stripAdultOnly: true, stripAuthorOnly: false } as const;

export interface ForeshadowHit {
  foreshadowId: string;
  title: string;
  summary: string;
  status: string;
  category: string | null;
  importance: number;
  entryId: string | null;
  plantRef: string | null;
  resolveRef: string | null;
  deadlineEpisodeId: string | null;
  ratingScope?: RatingScope;
}

export interface FindOpenForeshadowsOptions {
  readonly allowAdult?: boolean;
  readonly targetTrack?: EffectiveRatingTrack;
  readonly projectDir?: string;
}

type ForeshadowRow = {
  foreshadow_id: string;
  title: string;
  summary: string;
  status: string;
  category: string | null;
  importance: number;
  entry_id: string | null;
  plant_ref: string | null;
  resolve_ref: string | null;
  deadline_episode_id: string | null;
  rating_scope?: string | null;
};

interface AdultReferenceContext {
  readonly cardTokens: ReadonlySet<string>;
  readonly episodeOrChapterIds: ReadonlySet<string>;
  readonly sceneIds: ReadonlySet<string>;
  readonly chapterOrders: ReadonlySet<number>;
}

function ensureClosureForeshadowRatingScopeColumn(db: ReturnType<typeof getDb>): void {
  try {
    const cols = db.pragma('table_info(closure_foreshadow)') as { name: string }[];
    if (cols.length > 0 && !cols.some((c) => c.name === 'rating_scope')) {
      db.exec(
        "ALTER TABLE closure_foreshadow ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general'",
      );
    }
  } catch {
    // Table may not exist yet in isolated mock DBs.
  }
}

function addNonEmptyLower(set: Set<string>, value: unknown): void {
  if (typeof value !== 'string') return;
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length > 0) set.add(trimmed);
}

function buildAdultReferenceContext(
  doc: Record<string, unknown> | null | undefined,
  projectDir?: string,
): AdultReferenceContext {
  const cardTokens = new Set<string>();
  const episodeOrChapterIds = new Set<string>();
  const sceneIds = new Set<string>();
  const chapterOrders = new Set<number>();

  if (projectDir && projectDir.trim()) {
    try {
      for (const [chId, meta] of buildProjectChapterTrackMap(path.resolve(projectDir)).entries()) {
        if (shouldExcludeChapterFromTrack(meta, 'all_ages')) {
          episodeOrChapterIds.add(chId);
        }
      }
    } catch {
      // ignore unreadable chapter track map
    }
  }

  if (doc && typeof doc === 'object') {
    const cards = Array.isArray(doc.asset_cards) ? doc.asset_cards : [];
    for (const rawCard of cards) {
      if (!rawCard || typeof rawCard !== 'object') continue;
      const card = rawCard as Record<string, unknown>;
      if (!isAdultOnlyAssetCard(card) && !isRestrictedJsonRecord(card, ADULT_ONLY_RECORD_OPTS))
        continue;
      addNonEmptyLower(cardTokens, card.id);
      addNonEmptyLower(cardTokens, card.name);
      const basics =
        card.basics && typeof card.basics === 'object'
          ? (card.basics as Record<string, unknown>)
          : undefined;
      if (Array.isArray(basics?.aliases)) {
        for (const alias of basics.aliases) addNonEmptyLower(cardTokens, alias);
      }
      const identity =
        card.identity && typeof card.identity === 'object'
          ? (card.identity as Record<string, unknown>)
          : undefined;
      if (Array.isArray(identity?.aliases)) {
        for (const alias of identity.aliases) addNonEmptyLower(cardTokens, alias);
      }
      if (Array.isArray(card.masqueradeIdentities)) {
        for (const masq of card.masqueradeIdentities) {
          if (masq && typeof masq === 'object') {
            addNonEmptyLower(cardTokens, (masq as Record<string, unknown>).aliasName);
            addNonEmptyLower(cardTokens, (masq as Record<string, unknown>).name);
          }
        }
      }
    }

    const epIndexById = new Map<string, number>();
    const epIdByIndex = new Map<number, string>();
    const episodes = Array.isArray(doc.episode_outlines) ? doc.episode_outlines : [];
    episodes.forEach((rawEp, idx) => {
      if (!rawEp || typeof rawEp !== 'object') return;
      const ep = rawEp as Record<string, unknown>;
      const id = typeof ep.id === 'string' ? ep.id.trim() : '';
      const order = typeof ep.index === 'number' && ep.index >= 0 ? ep.index + 1 : idx + 1;
      if (id) {
        epIndexById.set(id, order);
        if (typeof ep.index === 'number') epIdByIndex.set(ep.index, id);
      }
      if (isRestrictedJsonRecord(ep, ADULT_ONLY_RECORD_OPTS)) {
        if (id) episodeOrChapterIds.add(id);
        chapterOrders.add(order);
      }
    });

    const novel =
      doc.novel && typeof doc.novel === 'object'
        ? (doc.novel as Record<string, unknown>)
        : undefined;
    const chapters = Array.isArray(novel?.chapters) ? novel.chapters : [];
    chapters.forEach((rawCh, idx) => {
      if (!rawCh || typeof rawCh !== 'object') return;
      const ch = rawCh as Record<string, unknown>;
      const chId = typeof ch.id === 'string' ? ch.id.trim() : '';
      const order =
        typeof ch.sort_order === 'number' && ch.sort_order >= 0 ? ch.sort_order + 1 : idx + 1;
      const epRefs: string[] = [];
      if (Array.isArray(ch.episodeRefs)) {
        for (const ref of ch.episodeRefs) {
          if (typeof ref === 'string' && ref.trim()) epRefs.push(ref.trim());
        }
      }
      if (typeof ch.episode_ref === 'string' && ch.episode_ref.trim()) {
        epRefs.push(ch.episode_ref.trim());
      }
      const isAdultCh =
        (chId && episodeOrChapterIds.has(chId)) ||
        epRefs.some((ref) => episodeOrChapterIds.has(ref)) ||
        isRestrictedJsonRecord(ch, ADULT_ONLY_RECORD_OPTS);
      if (isAdultCh) {
        if (chId) episodeOrChapterIds.add(chId);
        chapterOrders.add(order);
        for (const ref of epRefs) {
          episodeOrChapterIds.add(ref);
          const epOrder = epIndexById.get(ref);
          if (epOrder !== undefined) chapterOrders.add(epOrder);
        }
        if (epRefs.length === 0 && typeof ch.sort_order === 'number') {
          const mappedEp = epIdByIndex.get(ch.sort_order);
          if (mappedEp) episodeOrChapterIds.add(mappedEp);
        }
      }
    });

    const sceneGraph =
      doc.scene_graph && typeof doc.scene_graph === 'object'
        ? (doc.scene_graph as Record<string, unknown>)
        : undefined;
    const nodes = Array.isArray(sceneGraph?.nodes) ? sceneGraph.nodes : [];
    for (const rawNode of nodes) {
      if (!rawNode || typeof rawNode !== 'object') continue;
      const node = rawNode as Record<string, unknown>;
      const nodeId = typeof node.id === 'string' ? node.id.trim() : '';
      const nodeEpId = typeof node.episodeId === 'string' ? node.episodeId.trim() : '';
      if (
        nodeId &&
        ((nodeEpId && episodeOrChapterIds.has(nodeEpId)) ||
          isRestrictedJsonRecord(node, ADULT_ONLY_RECORD_OPTS))
      ) {
        sceneIds.add(nodeId);
      }
    }
  }

  return { cardTokens, episodeOrChapterIds, sceneIds, chapterOrders };
}

function matchesAdultRef(
  value: string | null | undefined,
  adultCtx: AdultReferenceContext,
): boolean {
  if (!value || !value.trim()) return false;
  const trimmed = value.trim();
  const stripped = trimmed.replace(/\.md$/i, '');
  return (
    adultCtx.episodeOrChapterIds.has(trimmed) ||
    adultCtx.episodeOrChapterIds.has(stripped) ||
    adultCtx.sceneIds.has(trimmed)
  );
}

function matchesAdultCardToken(
  value: string | null | undefined,
  adultCtx: AdultReferenceContext,
): boolean {
  if (!value || !value.trim()) return false;
  return adultCtx.cardTokens.has(value.trim().toLowerCase());
}

function resolvePromiseRatingScope(
  p: PromiseEntry,
  ownBeats: readonly PromiseBeat[],
  adultCtx: AdultReferenceContext,
): RatingScope {
  const { userNotes, meta } = parseLedgerMeta(p.notes);
  if (meta.ratingScope === 'adult_only') return 'adult_only';
  if (hasExplicitR18Tag(p.tags)) return 'adult_only';
  if (isRestrictedJsonRecord(p as unknown as Record<string, unknown>, ADULT_ONLY_RECORD_OPTS)) {
    return 'adult_only';
  }
  const combinedText = [p.title, p.summary, p.payoffExpectation, userNotes]
    .filter(Boolean)
    .join('\n');
  if (hasAdultRestrictedTextContent(combinedText)) return 'adult_only';
  if (
    detectConservativeRatingScope({
      explicitScope: meta.ratingScope,
      title: p.title,
      tags: p.tags,
      text: [p.summary, p.payoffExpectation, userNotes].filter(Boolean).join('\n'),
    }) === 'adult_only'
  ) {
    return 'adult_only';
  }
  if (
    matchesAdultCardToken(meta.holderCharacter, adultCtx) ||
    (Array.isArray(meta.secretFromCharacters) &&
      meta.secretFromCharacters.some((c) => matchesAdultCardToken(c, adultCtx))) ||
    p.related_asset_ids.some((id) => matchesAdultCardToken(id, adultCtx))
  ) {
    return 'adult_only';
  }
  if (
    matchesAdultRef(meta.plantedChapter, adultCtx) ||
    matchesAdultRef(p.resolvedChapter, adultCtx) ||
    matchesAdultRef(p.deadlineEpisodeId, adultCtx) ||
    (typeof meta.plantedChapterOrder === 'number' &&
      adultCtx.chapterOrders.has(meta.plantedChapterOrder)) ||
    (typeof meta.resolvedChapterOrder === 'number' &&
      adultCtx.chapterOrders.has(meta.resolvedChapterOrder)) ||
    (typeof meta.deadlineChapterOrder === 'number' &&
      adultCtx.chapterOrders.has(meta.deadlineChapterOrder))
  ) {
    return 'adult_only';
  }
  for (const beat of ownBeats) {
    if (matchesAdultRef(beat.episodeId, adultCtx) || matchesAdultRef(beat.sceneRef, adultCtx)) {
      return 'adult_only';
    }
    const beatText = [beat.note, beat.grounding].filter(Boolean).join('\n');
    if (
      beatText &&
      (hasAdultRestrictedTextContent(beatText) ||
        detectConservativeRatingScope({ text: beatText }) === 'adult_only')
    ) {
      return 'adult_only';
    }
  }
  return 'general';
}

/**
 * 物化 promise_registry → closure_foreshadow（全量替换 per project：删旧+插新，幂等）。
 *
 * @param registry   promise_registry creative field（promises + beats）。undefined/空 → 清空索引。
 * @param projectId  项目 scope。
 * @returns          写入的 promise 数。
 */
export function reindexForeshadowRegistry(
  registry: PromiseRegistry | undefined,
  projectId: string,
  options?: {
    readonly projectDir?: string;
    readonly projectDoc?: Record<string, unknown> | null;
    readonly skipProjectSqliteSync?: boolean;
  },
): number {
  const db = getDb();
  ensureClosureForeshadowRatingScopeColumn(db);
  const isShowcase = isShowcaseSandboxTarget(options?.projectDir ?? projectId);
  const adultCtx = buildAdultReferenceContext(options?.projectDoc, options?.projectDir);
  let written = 0;
  if (!registry || !Array.isArray(registry.promises) || registry.promises.length === 0) {
    db.prepare('DELETE FROM closure_foreshadow WHERE project_id = ?').run(projectId);
  } else {
    const beats = registry.beats ?? [];
    const beatsByPromise = new Map<string, PromiseBeat[]>();
    for (const b of beats) {
      const list = beatsByPromise.get(b.promiseId) ?? [];
      list.push(b);
      beatsByPromise.set(b.promiseId, list);
    }
    db.transaction(() => {
      db.prepare('DELETE FROM closure_foreshadow WHERE project_id = ?').run(projectId);
      const stmt = db.prepare(`
        INSERT INTO closure_foreshadow
          (foreshadow_id, project_id, title, summary, status, category, importance,
           entry_id, plant_ref, resolve_ref, deadline_episode_id, rating_scope, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
      `);
      for (const p of registry.promises) {
        const ownBeats = beatsByPromise.get(p.id) ?? [];
        const ratingScope = resolvePromiseRatingScope(p, ownBeats, adultCtx);
        if (isShowcase && ratingScope === 'adult_only') {
          continue;
        }
        const plantRef = ownBeats.find((b) => b.kind === 'plant')?.sceneRef ?? null;
        const resolveRef = ownBeats.find((b) => b.kind === 'payoff')?.sceneRef ?? null;
        stmt.run(
          p.id,
          projectId,
          p.title,
          p.summary,
          p.status,
          p.category ?? null,
          p.importance,
          p.related_asset_ids[0] ?? null,
          plantRef,
          resolveRef,
          p.deadlineEpisodeId ?? null,
          ratingScope,
        );
        written += 1;
      }
    })();
  }
  if (options?.projectDir && !isShowcase && !options.skipProjectSqliteSync) {
    try {
      const doc = options.projectDoc ?? {
        promise_registry: registry ?? { promises: [], beats: [] },
      };
      const authId = resolveAuthoritativeProjectId(options.projectDir, projectId);
      const records = projectPromiseRegistryToForeshadowRecords(
        doc,
        authId,
        Date.now(),
        options.projectDir,
      );
      if (
        records.length > 0 ||
        isProjectSqliteDatabaseOpen(options.projectDir) ||
        existsSync(resolveProjectSqlitePath(options.projectDir))
      ) {
        const pDb = openProjectSqliteDatabase(options.projectDir);
        migrateLegacyProjectIdInProjectDb(pDb, options.projectDir, authId);
        syncForeshadowProjectionFromRecords(pDb, authId, records);
      }
    } catch {
      /* Best-effort project.sqlite projection sync */
    }
  }
  return written;
}

/**
 * 查 open（未回收）伏笔——供召回作种子/过滤（AC6）。
 *
 * Fail-Closed 双轨与 `00000` 沙盒守卫：默认 `allowAdult = false`，未显式授权成人轨或处于
 * `00000` 示范书沙盒时严禁返回 `adult_only` 伏笔。
 *
 * @param projectId   项目 scope。
 * @param atEpisodeId 可选：只返该 episode 相关的 open 伏笔（deadline_episode_id IS NULL OR = atEpisodeId）。
 * @param options     双轨/沙盒控制参数（省略则默认 Fail-Closed 全龄过滤）。
 * @returns           ForeshadowHit[]（importance 降序；空 = 无 open 伏笔）。
 */
export function findOpenForeshadows(
  projectId: string,
  atEpisodeId?: string,
  options?: FindOpenForeshadowsOptions,
): ForeshadowHit[] {
  const db = getDb();
  ensureClosureForeshadowRatingScopeColumn(db);
  const isShowcase = isShowcaseSandboxTarget(options?.projectDir ?? projectId);
  const allowAdult = isShowcase
    ? false
    : options?.targetTrack !== undefined
      ? doesEffectiveRatingTrackAllowAdult(options.targetTrack)
      : options?.allowAdult !== undefined
        ? options.allowAdult === true
        : options?.projectDir
          ? resolveProjectEffectiveRatingTrack(options.projectDir).allowAdult
          : false;
  try {
    const scopeClause = allowAdult ? '' : " AND COALESCE(rating_scope, 'general') != 'adult_only'";
    const rows = atEpisodeId
      ? (db
          .prepare(
            `SELECT * FROM closure_foreshadow WHERE project_id = ? AND status = 'open'
             AND (deadline_episode_id IS NULL OR deadline_episode_id = ?)${scopeClause}
             ORDER BY importance DESC`,
          )
          .all(projectId, atEpisodeId) as ForeshadowRow[])
      : (db
          .prepare(
            `SELECT * FROM closure_foreshadow WHERE project_id = ? AND status = 'open'${scopeClause}
             ORDER BY importance DESC`,
          )
          .all(projectId) as ForeshadowRow[]);
    const filtered = allowAdult
      ? rows
      : rows.filter((r) => {
          if (r.rating_scope === 'adult_only') return false;
          if (hasAdultRestrictedTextContent(r.title) || hasAdultRestrictedTextContent(r.summary))
            return false;
          return (
            detectConservativeRatingScope({ title: r.title, text: r.summary }) !== 'adult_only'
          );
        });
    return filtered.map((r) => ({
      foreshadowId: r.foreshadow_id,
      title: r.title,
      summary: r.summary,
      status: r.status,
      category: r.category,
      importance: r.importance,
      entryId: r.entry_id,
      plantRef: r.plant_ref,
      resolveRef: r.resolve_ref,
      deadlineEpisodeId: r.deadline_episode_id,
      ratingScope: r.rating_scope === 'adult_only' ? 'adult_only' : 'general',
    }));
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), projectId },
      'findOpenForeshadows failed → empty',
    );
    return [];
  }
}

// ── Single-Source-of-Truth Bridge: `project.yaml:promise_registry` -> `project_foreshadow_items` ──

const LEDGER_META_RE = /\n?<!-- closure-foreshadow-meta:(\{[\s\S]*?\}) -->$/;
const VALID_KINDS = new Set<string>(FORESHADOW_KINDS);
const VALID_LOCKABLE = new Set<string>(FORESHADOW_LOCKABLE_FIELDS);

interface PromiseLedgerMeta {
  kind?: ForeshadowKind;
  status?: ForeshadowStatus;
  plantedChapter?: string | null;
  plantedChapterOrder?: number;
  resolvedChapterOrder?: number | null;
  deadlineChapterOrder?: number | null;
  holderCharacter?: string | null;
  secretFromCharacters?: string[];
  volumeId?: string | null;
  lockedFields?: ForeshadowLockableField[];
  ratingScope?: RatingScope;
  rawImportance?: number;
  emptySummary?: boolean;
}

function parseLedgerMeta(notes: string | undefined): {
  userNotes: string;
  meta: PromiseLedgerMeta;
} {
  if (!notes) return { userNotes: '', meta: {} };
  const match = LEDGER_META_RE.exec(notes);
  if (!match?.[1]) return { userNotes: notes, meta: {} };
  const userNotes = notes.slice(0, match.index).trimEnd();
  try {
    const parsed = JSON.parse(match[1]) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { userNotes, meta: parsed as PromiseLedgerMeta };
    }
  } catch {
    /* ignore malformed meta comment */
  }
  return { userNotes, meta: {} };
}

function attachLedgerMeta(userNotes: string, meta: PromiseLedgerMeta): string {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)) clean[k] = v;
  }
  const suffix = `<!-- closure-foreshadow-meta:${JSON.stringify(clean)} -->`;
  return userNotes ? `${userNotes}\n${suffix}` : suffix;
}

interface NarrativeOrderMaps {
  idToOrder: Map<string, number>;
  orderToEpisodeId: Map<number, string>;
  episodeIds: Set<string>;
  chapterIdToEpisodeId: Map<string, string>;
  sceneIdToEpisodeId: Map<string, string>;
  episodeIdToFirstSceneId: Map<string, string>;
}

function buildNarrativeOrderMaps(
  doc: Record<string, unknown> | null | undefined,
): NarrativeOrderMaps {
  const idToOrder = new Map<string, number>();
  const orderToEpisodeId = new Map<number, string>();
  const episodeIds = new Set<string>();
  const chapterIdToEpisodeId = new Map<string, string>();
  const sceneIdToEpisodeId = new Map<string, string>();
  const episodeIdToFirstSceneId = new Map<string, string>();

  if (Array.isArray(doc?.episode_outlines)) {
    (doc.episode_outlines as unknown[]).forEach((raw, idx) => {
      if (!raw || typeof raw !== 'object') return;
      const ep = raw as { id?: unknown; index?: unknown };
      if (typeof ep.id === 'string' && ep.id.trim()) {
        const epId = ep.id.trim();
        const order = typeof ep.index === 'number' && ep.index >= 0 ? ep.index + 1 : idx + 1;
        idToOrder.set(epId, order);
        orderToEpisodeId.set(order, epId);
        episodeIds.add(epId);
      }
    });
  }
  const novel = doc?.novel as { chapters?: unknown[] } | undefined;
  if (Array.isArray(novel?.chapters)) {
    novel.chapters.forEach((raw, idx) => {
      if (!raw || typeof raw !== 'object') return;
      const ch = raw as {
        id?: unknown;
        sort_order?: unknown;
        episodeRefs?: unknown;
        episode_ref?: unknown;
      };
      if (typeof ch.id === 'string' && ch.id.trim()) {
        const chId = ch.id.trim();
        const order =
          typeof ch.sort_order === 'number' && ch.sort_order >= 0 ? ch.sort_order + 1 : idx + 1;
        idToOrder.set(chId, order);
        const explicitEp =
          (Array.isArray(ch.episodeRefs)
            ? ch.episodeRefs
                .find((r): r is string => typeof r === 'string' && r.trim().length > 0)
                ?.trim()
            : undefined) ??
          (typeof ch.episode_ref === 'string' && ch.episode_ref.trim().length > 0
            ? ch.episode_ref.trim()
            : undefined);
        const mappedEp = explicitEp ?? orderToEpisodeId.get(order);
        if (mappedEp) chapterIdToEpisodeId.set(chId, mappedEp);
      }
    });
  }
  const sceneGraph = doc?.scene_graph as { nodes?: unknown[] } | undefined;
  if (Array.isArray(sceneGraph?.nodes)) {
    for (const rawNode of sceneGraph.nodes) {
      if (!rawNode || typeof rawNode !== 'object') continue;
      const node = rawNode as { id?: unknown; episodeId?: unknown };
      const nodeId = typeof node.id === 'string' ? node.id.trim() : '';
      const nodeEpId = typeof node.episodeId === 'string' ? node.episodeId.trim() : '';
      if (nodeId && nodeEpId) {
        sceneIdToEpisodeId.set(nodeId, nodeEpId);
        if (!episodeIdToFirstSceneId.has(nodeEpId)) {
          episodeIdToFirstSceneId.set(nodeEpId, nodeId);
        }
      }
    }
  }
  return {
    idToOrder,
    orderToEpisodeId,
    episodeIds,
    chapterIdToEpisodeId,
    sceneIdToEpisodeId,
    episodeIdToFirstSceneId,
  };
}

function resolveRefToEpisodeAndScene(
  maps: NarrativeOrderMaps,
  ref: string,
): { episodeId?: string; sceneRef?: string } {
  const clean = ref.trim();
  if (!clean) return {};
  if (maps.sceneIdToEpisodeId.has(clean)) {
    return { episodeId: maps.sceneIdToEpisodeId.get(clean), sceneRef: clean };
  }
  if (maps.episodeIds.has(clean)) {
    return { episodeId: clean, sceneRef: maps.episodeIdToFirstSceneId.get(clean) };
  }
  const normalizedCh = clean.replace(/\.md$/i, '');
  const mappedEp =
    maps.chapterIdToEpisodeId.get(clean) ?? maps.chapterIdToEpisodeId.get(normalizedCh);
  if (mappedEp) {
    return { episodeId: mappedEp, sceneRef: maps.episodeIdToFirstSceneId.get(mappedEp) };
  }
  return {};
}

function patchPromiseBeatInPlace(
  beats: PromiseBeat[],
  options: {
    promiseId: string;
    kind: 'plant' | 'payoff';
    targetChapter: string | null;
    prevChapter: string | null;
    explicitlyCleared: boolean;
    maps: NarrativeOrderMaps;
    nowIso: string;
  },
): PromiseBeat[] {
  const { promiseId, kind, targetChapter, prevChapter, explicitlyCleared, maps, nowIso } = options;
  const firstIdx = beats.findIndex((b) => b.promiseId === promiseId && b.kind === kind);

  if (!targetChapter) {
    if (explicitlyCleared && firstIdx >= 0) {
      return beats.filter((_, idx) => idx !== firstIdx);
    }
    return beats;
  }

  const resolved = resolveRefToEpisodeAndScene(maps, targetChapter);
  if (firstIdx >= 0) {
    const prevBeat = beats[firstIdx]!;
    const prevEpisodeId =
      prevBeat.episodeId ??
      (prevBeat.sceneRef ? maps.sceneIdToEpisodeId.get(prevBeat.sceneRef) : undefined);
    const sameEpisode =
      resolved.episodeId !== undefined
        ? prevEpisodeId === resolved.episodeId
        : prevChapter === targetChapter || prevBeat.sceneRef === targetChapter;
    const nextSceneRef = sameEpisode ? prevBeat.sceneRef : (resolved.sceneRef ?? targetChapter);
    const nextEpisodeId =
      resolved.episodeId ??
      (sameEpisode && prevBeat.episodeId && maps.episodeIds.has(prevBeat.episodeId)
        ? prevBeat.episodeId
        : undefined);
    const updatedBeat: PromiseBeat = {
      ...prevBeat,
      sceneRef: nextSceneRef,
    };
    if (nextEpisodeId) {
      updatedBeat.episodeId = nextEpisodeId;
    } else {
      delete updatedBeat.episodeId;
    }
    return beats.map((b, idx) => (idx === firstIdx ? updatedBeat : b));
  }

  const createdBeat: PromiseBeat = {
    id: `beat_${kind}_${promiseId}`,
    promiseId,
    sceneRef: resolved.sceneRef ?? targetChapter,
    ...(resolved.episodeId ? { episodeId: resolved.episodeId } : {}),
    kind,
    created_at: nowIso,
  };
  return [...beats, createdBeat];
}

function mapCategoryToKind(
  category: string | undefined,
  metaKind: ForeshadowKind | undefined,
): ForeshadowKind {
  if (category && VALID_KINDS.has(category)) return category as ForeshadowKind;
  if (metaKind && VALID_KINDS.has(metaKind)) return metaKind;
  if (category === 'setup_payoff') return 'foreshadow';
  if (category === 'prophecy') return 'mystery';
  return 'promise';
}

/**
 * Unidirectionally projects `project.yaml:promise_registry` into `ForeshadowItemRecord[]`.
 * Native `PromiseEntry` fields ALWAYS take precedence over cached metadata comments.
 */
export function projectPromiseRegistryToForeshadowRecords(
  doc: Record<string, unknown> | null | undefined,
  projectId: string,
  nowMs = Date.now(),
  projectDir?: string,
): ForeshadowItemRecord[] {
  const rawRegistry = doc?.promise_registry;
  if (!rawRegistry || typeof rawRegistry !== 'object') return [];
  const parsed = promiseRegistrySchema.safeParse(rawRegistry);
  if (!parsed.success) return [];
  const registry = parsed.data;
  const maps = buildNarrativeOrderMaps(doc);
  const { idToOrder } = maps;
  const adultCtx = buildAdultReferenceContext(doc, projectDir);
  const beatsByPromise = new Map<string, PromiseBeat[]>();
  for (const b of registry.beats) {
    const arr = beatsByPromise.get(b.promiseId) ?? [];
    arr.push(b);
    beatsByPromise.set(b.promiseId, arr);
  }

  return registry.promises.map((p) => {
    const { meta } = parseLedgerMeta(p.notes);
    const ownBeats = beatsByPromise.get(p.id) ?? [];
    const plantBeat = ownBeats.find((b) => b.kind === 'plant');
    const payoffBeat = ownBeats.find((b) => b.kind === 'payoff');
    const hasEchoBeat = ownBeats.some((b) => b.kind === 'advance' || b.kind === 'setback');

    const kind = mapCategoryToKind(p.category, meta.kind);
    let status: ForeshadowStatus;
    if (p.status === 'fulfilled') status = 'resolved';
    else if (p.status === 'abandoned') status = 'abandoned';
    else if (meta.status === 'overdue') status = 'overdue';
    else if (hasEchoBeat || meta.status === 'echoed') status = 'echoed';
    else status = 'planted';

    const metaPlantedEp = meta.plantedChapter
      ? resolveRefToEpisodeAndScene(maps, meta.plantedChapter).episodeId
      : undefined;
    const plantBeatEp =
      plantBeat?.episodeId ??
      (plantBeat?.sceneRef ? maps.sceneIdToEpisodeId.get(plantBeat.sceneRef) : undefined);
    const plantedChapter =
      meta.plantedChapter && plantBeatEp && metaPlantedEp === plantBeatEp
        ? meta.plantedChapter
        : (plantBeat?.episodeId ?? plantBeat?.sceneRef ?? meta.plantedChapter ?? null);
    const plantedOrderFromDoc = plantedChapter ? idToOrder.get(plantedChapter) : undefined;
    const plantedChapterOrder =
      plantedOrderFromDoc !== undefined
        ? plantedOrderFromDoc
        : typeof meta.plantedChapterOrder === 'number' && Number.isFinite(meta.plantedChapterOrder)
          ? Math.max(0, Math.floor(meta.plantedChapterOrder))
          : 1;

    const resolvedChapter =
      status === 'resolved' || p.resolvedChapter
        ? (p.resolvedChapter ?? payoffBeat?.episodeId ?? payoffBeat?.sceneRef ?? null)
        : null;
    const resolvedOrderFromDoc = resolvedChapter ? idToOrder.get(resolvedChapter) : undefined;
    const resolvedChapterOrder =
      resolvedOrderFromDoc !== undefined
        ? resolvedOrderFromDoc
        : status === 'resolved' && typeof meta.resolvedChapterOrder === 'number'
          ? Math.max(0, Math.floor(meta.resolvedChapterOrder))
          : null;

    const deadlineOrderFromDoc = p.deadlineEpisodeId
      ? idToOrder.get(p.deadlineEpisodeId)
      : undefined;
    const deadlineChapterOrder =
      deadlineOrderFromDoc !== undefined
        ? deadlineOrderFromDoc
        : typeof meta.deadlineChapterOrder === 'number'
          ? Math.max(0, Math.floor(meta.deadlineChapterOrder))
          : null;

    const rawImp = meta.rawImportance;
    const importance =
      typeof rawImp === 'number' &&
      Number.isFinite(rawImp) &&
      Math.abs((rawImp > 1 ? rawImp / 100 : rawImp) - p.importance) < 0.02
        ? rawImp
        : Math.round(p.importance * 100);

    const ratingScope: RatingScope = resolvePromiseRatingScope(p, ownBeats, adultCtx);
    const lockedFields = Array.isArray(meta.lockedFields)
      ? [
          ...new Set(
            meta.lockedFields.filter((f): f is ForeshadowLockableField => VALID_LOCKABLE.has(f)),
          ),
        ].sort()
      : [];
    const secretFromCharacters = Array.isArray(meta.secretFromCharacters)
      ? meta.secretFromCharacters.filter((s): s is string => typeof s === 'string')
      : [];
    const parsedUpdated = p.updated_at ? Date.parse(p.updated_at) : Number.NaN;
    const updatedAtMs = Number.isFinite(parsedUpdated) ? parsedUpdated : nowMs;

    return {
      itemId: p.id,
      projectId,
      kind,
      title: p.title,
      summary: meta.emptySummary && p.summary === p.title ? '' : p.summary,
      plantedChapter,
      plantedChapterOrder,
      resolvedChapter,
      resolvedChapterOrder,
      deadlineChapterOrder,
      holderCharacter: typeof meta.holderCharacter === 'string' ? meta.holderCharacter : null,
      secretFromCharacters,
      status,
      importance,
      volumeId: typeof meta.volumeId === 'string' ? meta.volumeId : null,
      lockedFields,
      ratingScope,
      updatedAtMs,
    };
  });
}

function projectionSignature(records: readonly ForeshadowItemRecord[]): string {
  return [...records]
    .sort((a, b) => a.itemId.localeCompare(b.itemId))
    .map((r) =>
      [
        r.itemId,
        r.kind,
        r.title,
        r.summary,
        r.plantedChapter ?? '',
        r.plantedChapterOrder,
        r.resolvedChapter ?? '',
        r.resolvedChapterOrder ?? '',
        r.deadlineChapterOrder ?? '',
        r.holderCharacter ?? '',
        r.secretFromCharacters.join(','),
        r.status,
        r.importance,
        r.volumeId ?? '',
        r.lockedFields.join(','),
        r.ratingScope,
      ].join('\u001f'),
    )
    .join('\u001e');
}

/**
 * Ensures `project.sqlite:project_foreshadow_items` matches authoritative `project.yaml:promise_registry`.
 * Returns `null` only when `project.yaml` has no `promise_registry` (legacy/isolated SQLite test fallback).
 * Never writes disk for `00000` showcase sandbox.
 */
export function ensureForeshadowProjectionFromProjectYaml(
  projectPath: string,
  explicitProjectId?: string,
): { projectId: string; records: ForeshadowItemRecord[] } | null {
  let doc: Record<string, unknown> | null = null;
  try {
    doc = loadProject(projectPath) as Record<string, unknown> | null;
  } catch {
    return null;
  }
  if (!doc || doc.promise_registry === undefined) return null;
  const projectId = resolveAuthoritativeProjectId(projectPath, explicitProjectId);
  const records = projectPromiseRegistryToForeshadowRecords(
    doc,
    projectId,
    Date.now(),
    projectPath,
  );
  if (isShowcaseSandboxTarget(projectPath)) {
    return { projectId, records };
  }

  try {
    let existingRows: ForeshadowItemRecord[] = [];
    const dbOpen = isProjectSqliteDatabaseOpen(projectPath);
    const dbPath = resolveProjectSqlitePath(projectPath);
    const dbExists = dbOpen || existsSync(dbPath);
    if (dbExists) {
      const readDb = dbOpen
        ? openProjectSqliteDatabase(projectPath)
        : openProjectSqliteDatabase(projectPath, { readonly: true });
      try {
        existingRows = listForeshadowItems(readDb, { projectId, targetTrack: 'adult_only' });
      } catch {
        existingRows = [];
      } finally {
        if (!dbOpen) {
          try {
            readDb.close();
          } catch {
            /* noop */
          }
        }
      }
    }
    const needsSync =
      (records.length > 0 && !dbExists) ||
      projectionSignature(existingRows) !== projectionSignature(records);
    if (needsSync && (records.length > 0 || dbExists)) {
      const rwDb = openProjectSqliteDatabase(projectPath);
      migrateLegacyProjectIdInProjectDb(rwDb, projectPath, projectId);
      syncForeshadowProjectionFromRecords(rwDb, projectId, records);
    }
  } catch {
    // Best-effort SQLite projection refresh; authoritative in-memory records still returned.
  }
  return { projectId, records };
}

/**
 * Authoritative single-source upsert: writes `project.yaml:promise_registry` under `withProjectLock`,
 * then unidirectionally projects to `project.sqlite:project_foreshadow_items` (+ `closure_foreshadow`).
 */
export async function upsertForeshadowViaPromiseRegistry(
  input: UpsertForeshadowIpcInput,
  scope: ResolvedSecurityScope,
): Promise<UpsertForeshadowIpcResult> {
  assertNotShowcaseSandboxWrite(input.projectPath);
  const allowAdult = doesEffectiveRatingTrackAllowAdult(scope.ratingTrack.track);
  if (input.ratingScope === 'adult_only' && !allowAdult) {
    throw new Error(
      `cocreation-kernel: rating-track-blocked (cannot write adult_only foreshadow on track "${scope.ratingTrack.track}")`,
    );
  }
  const requestedScope: RatingScope | undefined =
    input.ratingScope === undefined
      ? undefined
      : input.ratingScope === 'adult_only' && allowAdult
        ? 'adult_only'
        : 'general';
  const projectId = resolveAuthoritativeProjectId(input.projectPath, input.projectId);
  const actor: LedgerActor = input.actor ?? 'author';
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return withProjectLock(input.projectPath, () => {
    const existingDoc = loadProject(input.projectPath) as Record<string, any> | null;
    if (!existingDoc && existsSync(path.join(input.projectPath, 'project.yaml'))) {
      throw new Error('foreshadow/corrupt-project-yaml');
    }
    if (existingDoc?.field_metadata?.promise_registry?.locked === true) {
      throw new Error('Field promise_registry is locked and cannot be edited');
    }
    const baseDoc: Record<string, any> = existingDoc
      ? structuredClone(existingDoc)
      : (createEmptyProjectDocument(
          path.basename(input.projectPath) || 'untitled',
          'novel',
        ) as Record<string, any>);
    const registry = promiseRegistrySchema.parse(baseDoc.promise_registry ?? {});
    const adultCtx = buildAdultReferenceContext(baseDoc, input.projectPath);
    const maps = buildNarrativeOrderMaps(baseDoc);
    const itemId = input.itemId?.trim() || `fs_${randomUUID()}`;
    const existingRecords = projectPromiseRegistryToForeshadowRecords(
      baseDoc,
      projectId,
      nowMs,
      input.projectPath,
    );
    const prev = existingRecords.find((r) => r.itemId === itemId) ?? null;

    if (!allowAdult) {
      if (prev?.ratingScope === 'adult_only') {
        throw new Error(
          `cocreation-kernel: rating-track-blocked (cannot modify adult_only foreshadow on track "${scope.ratingTrack.track}")`,
        );
      }
      const incomingText = [input.title, input.summary]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .join('\n');
      if (
        incomingText &&
        (hasAdultRestrictedTextContent(incomingText) ||
          detectConservativeRatingScope({ title: input.title, text: input.summary }) ===
            'adult_only')
      ) {
        throw new Error(
          `cocreation-kernel: rating-track-blocked (adult content rejected on track "${scope.ratingTrack.track}")`,
        );
      }
      if (
        matchesAdultCardToken(input.holderCharacter, adultCtx) ||
        (Array.isArray(input.secretFromCharacters) &&
          input.secretFromCharacters.some((c) => matchesAdultCardToken(c, adultCtx)))
      ) {
        throw new Error(
          `cocreation-kernel: rating-track-blocked (cannot bind adult_only character on track "${scope.ratingTrack.track}")`,
        );
      }
      if (
        matchesAdultRef(input.plantedChapter, adultCtx) ||
        matchesAdultRef(input.resolvedChapter, adultCtx) ||
        (typeof input.plantedChapterOrder === 'number' &&
          adultCtx.chapterOrders.has(input.plantedChapterOrder)) ||
        (typeof input.resolvedChapterOrder === 'number' &&
          adultCtx.chapterOrders.has(input.resolvedChapterOrder)) ||
        (typeof input.deadlineChapterOrder === 'number' &&
          adultCtx.chapterOrders.has(input.deadlineChapterOrder))
      ) {
        throw new Error(
          `cocreation-kernel: rating-track-blocked (cannot bind adult_only chapter on track "${scope.ratingTrack.track}")`,
        );
      }
    }

    const lockedSet = new Set<ForeshadowLockableField>(prev?.lockedFields ?? []);
    const blockedLockedFields: ForeshadowLockableField[] = [];
    const resolveField = <T>(
      field: ForeshadowLockableField,
      incoming: T | undefined,
      fallback: T,
      aliasLocks: readonly ForeshadowLockableField[] = [],
    ): T => {
      if (incoming === undefined) return fallback;
      const isLocked = lockedSet.has(field) || aliasLocks.some((a) => lockedSet.has(a));
      const changed =
        Array.isArray(incoming) && Array.isArray(fallback)
          ? JSON.stringify(incoming) !== JSON.stringify(fallback)
          : incoming !== fallback;
      if (actor === 'ai' && prev && isLocked && changed) {
        blockedLockedFields.push(field);
        return fallback;
      }
      return incoming;
    };

    const nextLockedFields: ForeshadowLockableField[] =
      actor === 'author' && input.lockedFields !== undefined
        ? [
            ...new Set(
              input.lockedFields.filter((f): f is ForeshadowLockableField => VALID_LOCKABLE.has(f)),
            ),
          ].sort()
        : [...(prev?.lockedFields ?? [])];

    const nextRecord: ForeshadowItemRecord = {
      itemId,
      projectId,
      kind: resolveField('kind', input.kind, prev?.kind ?? input.kind),
      title: resolveField('title', input.title, prev?.title ?? input.title),
      summary: resolveField('summary', input.summary, prev?.summary ?? ''),
      plantedChapter: resolveField(
        'plantedChapter',
        input.plantedChapter,
        prev?.plantedChapter ?? null,
      ),
      plantedChapterOrder: resolveField(
        'plantedChapterOrder',
        input.plantedChapterOrder,
        prev?.plantedChapterOrder ?? input.plantedChapterOrder,
        ['plantedChapter'],
      ),
      resolvedChapter: resolveField(
        'resolvedChapter',
        input.resolvedChapter,
        prev?.resolvedChapter ?? null,
      ),
      resolvedChapterOrder: resolveField(
        'resolvedChapterOrder',
        input.resolvedChapterOrder,
        prev?.resolvedChapterOrder ?? null,
        ['resolvedChapter'],
      ),
      deadlineChapterOrder: resolveField(
        'deadlineChapterOrder',
        input.deadlineChapterOrder,
        prev?.deadlineChapterOrder ?? null,
      ),
      holderCharacter: resolveField(
        'holderCharacter',
        input.holderCharacter,
        prev?.holderCharacter ?? null,
      ),
      secretFromCharacters: resolveField(
        'secretFromCharacters',
        input.secretFromCharacters !== undefined ? [...input.secretFromCharacters] : undefined,
        prev?.secretFromCharacters ?? [],
        ['holderCharacter'],
      ),
      status: resolveField('status', input.status, prev?.status ?? 'planted'),
      importance: resolveField('importance', input.importance, prev?.importance ?? 50),
      volumeId: resolveField('volumeId', input.volumeId, prev?.volumeId ?? null),
      lockedFields: nextLockedFields,
      ratingScope:
        resolveField('ratingScope', requestedScope, prev?.ratingScope ?? 'general') === 'adult_only'
          ? 'adult_only'
          : 'general',
      updatedAtMs: nowMs,
    };

    const { orderToEpisodeId } = maps;
    const prevEntry = registry.promises.find((p) => p.id === itemId);
    const { userNotes } = parseLedgerMeta(prevEntry?.notes);
    const normalizedImp = Math.max(
      0,
      Math.min(1, nextRecord.importance > 1 ? nextRecord.importance / 100 : nextRecord.importance),
    );
    const promiseStatus: PromiseEntry['status'] =
      nextRecord.status === 'resolved'
        ? 'fulfilled'
        : nextRecord.status === 'abandoned'
          ? 'abandoned'
          : 'open';
    const baseTags = (prevEntry?.tags ?? []).filter((t) => !hasExplicitR18Tag([t]));
    const nextTags = nextRecord.ratingScope === 'adult_only' ? [...baseTags, 'R18'] : baseTags;
    const deadlineEpId =
      nextRecord.deadlineChapterOrder !== null
        ? (orderToEpisodeId.get(nextRecord.deadlineChapterOrder) ?? prevEntry?.deadlineEpisodeId)
        : undefined;
    const nextEntry: PromiseEntry = {
      id: itemId,
      title: nextRecord.title,
      summary: nextRecord.summary.trim() || nextRecord.title,
      ...(prevEntry?.payoffExpectation ? { payoffExpectation: prevEntry.payoffExpectation } : {}),
      status: promiseStatus,
      ...(nextRecord.resolvedChapter ? { resolvedChapter: nextRecord.resolvedChapter } : {}),
      statusOrigin:
        promiseStatus === 'open'
          ? (prevEntry?.statusOrigin ?? 'legacy-unknown')
          : actor === 'author'
            ? 'author'
            : 'legacy-unknown',
      paused: promiseStatus === 'open' ? Boolean(prevEntry?.paused) : false,
      importance: normalizedImp,
      category: nextRecord.kind,
      tags: nextTags,
      ...(prevEntry?.factKey ? { factKey: prevEntry.factKey } : {}),
      ...(prevEntry?.cadenceChapters !== undefined
        ? { cadenceChapters: prevEntry.cadenceChapters }
        : {}),
      ...(deadlineEpId ? { deadlineEpisodeId: deadlineEpId } : {}),
      source_type: prevEntry?.source_type ?? (actor === 'ai' ? 'agent' : 'manual'),
      related_asset_ids: prevEntry?.related_asset_ids ?? [],
      related_promise_ids: prevEntry?.related_promise_ids ?? [],
      notes: attachLedgerMeta(userNotes, {
        kind: nextRecord.kind,
        status: nextRecord.status,
        plantedChapter: nextRecord.plantedChapter,
        plantedChapterOrder: nextRecord.plantedChapterOrder,
        resolvedChapterOrder: nextRecord.resolvedChapterOrder,
        deadlineChapterOrder: nextRecord.deadlineChapterOrder,
        holderCharacter: nextRecord.holderCharacter,
        secretFromCharacters: [...nextRecord.secretFromCharacters],
        volumeId: nextRecord.volumeId,
        lockedFields: [...nextRecord.lockedFields],
        ratingScope: nextRecord.ratingScope,
        rawImportance: nextRecord.importance,
        ...(nextRecord.summary.trim().length === 0 ? { emptySummary: true } : {}),
      }),
      autoFulfill: prevEntry?.autoFulfill ?? true,
      sourceRefs: prevEntry?.sourceRefs ?? [],
      created_at: prevEntry?.created_at ?? nowIso,
      updated_at: nowIso,
    };

    const nextPromises = prevEntry
      ? registry.promises.map((p) => (p.id === itemId ? nextEntry : p))
      : [...registry.promises, nextEntry];

    let nextBeats = [...registry.beats];
    nextBeats = patchPromiseBeatInPlace(nextBeats, {
      promiseId: itemId,
      kind: 'plant',
      targetChapter: nextRecord.plantedChapter,
      prevChapter: prev?.plantedChapter ?? null,
      explicitlyCleared: input.plantedChapter === null,
      maps,
      nowIso,
    });
    nextBeats = patchPromiseBeatInPlace(nextBeats, {
      promiseId: itemId,
      kind: 'payoff',
      targetChapter: nextRecord.resolvedChapter,
      prevChapter: prev?.resolvedChapter ?? null,
      explicitlyCleared: input.resolvedChapter === null,
      maps,
      nowIso,
    });

    if (!allowAdult) {
      const ownNextBeats = nextBeats.filter((b) => b.promiseId === itemId);
      if (resolvePromiseRatingScope(nextEntry, ownNextBeats, adultCtx) === 'adult_only') {
        throw new Error(
          `cocreation-kernel: rating-track-blocked (cannot persist adult_only foreshadow on track "${scope.ratingTrack.track}")`,
        );
      }
    }

    const nextRegistry: PromiseRegistry = {
      ...registry,
      promises: nextPromises,
      beats: nextBeats,
      version: (registry.version ?? 0) + 1,
      updatedBy: actor === 'ai' ? 'agent' : 'user',
    };

    onFieldEdited(input.projectPath, 'promise_registry', nextRegistry, {
      source: actor === 'ai' ? 'agent' : 'user',
      reason: prev ? `更新伏笔 ${nextRecord.title}` : `新增伏笔 ${nextRecord.title}`,
    });

    const savedDoc = (loadProject(input.projectPath) as Record<string, any> | null) ?? {
      ...baseDoc,
      promise_registry: nextRegistry,
    };
    const allProjected = projectPromiseRegistryToForeshadowRecords(
      savedDoc,
      projectId,
      nowMs,
      input.projectPath,
    );
    const db = openProjectSqliteDatabase(input.projectPath);
    migrateLegacyProjectIdInProjectDb(db, input.projectPath, projectId);
    syncForeshadowProjectionFromRecords(db, projectId, allProjected);
    const persisted = allProjected.find((r) => r.itemId === itemId) ?? nextRecord;
    appendLedgerEvent(db, {
      projectId,
      entityKind: 'foreshadow',
      entityId: nextRecord.itemId,
      chapterId: nextRecord.resolvedChapter ?? nextRecord.plantedChapter,
      chapterOrder: nextRecord.resolvedChapterOrder ?? nextRecord.plantedChapterOrder,
      actor,
      opType: prev ? 'foreshadow.update' : 'foreshadow.create',
      ratingScope: persisted.ratingScope,
      payload: {
        kind: nextRecord.kind,
        status: nextRecord.status,
        holderCharacter: nextRecord.holderCharacter,
        blockedLockedFields,
      },
      createdAtMs: nowMs,
    });
    try {
      reindexForeshadowRegistry(nextRegistry, projectId, {
        projectDir: input.projectPath,
        projectDoc: savedDoc as Record<string, unknown>,
        skipProjectSqliteSync: true,
      });
    } catch {
      /* projects.db may be uninitialized in isolated tests */
    }

    return {
      record: persisted as unknown as Record<string, unknown>,
      blockedLockedFields,
    };
  });
}

export function getForeshadowFooterReminderFromSource(
  input: ForeshadowFooterReminderIpcInput,
  scope: ResolvedSecurityScope,
  fallback: (
    input: ForeshadowFooterReminderIpcInput,
    scope: ResolvedSecurityScope,
  ) => ForeshadowFooterReminderDto,
): ForeshadowFooterReminderDto {
  const synced = ensureForeshadowProjectionFromProjectYaml(input.projectPath, input.projectId);
  if (!synced) return fallback(input, scope);
  return projectFooterForeshadowReminderFromRecords(synced.records, {
    currentChapterOrder: input.currentChapterOrder,
    lookaheadChapters: input.lookaheadChapters,
    targetTrack: scope.ratingTrack.track,
  });
}

export function getForeshadowGanttFromSource(
  input: ForeshadowGanttIpcInput,
  scope: ResolvedSecurityScope,
  fallback: (
    input: ForeshadowGanttIpcInput,
    scope: ResolvedSecurityScope,
  ) => ForeshadowGanttProjectionDto,
): ForeshadowGanttProjectionDto {
  const synced = ensureForeshadowProjectionFromProjectYaml(input.projectPath, input.projectId);
  if (!synced) return fallback(input, scope);
  return projectForeshadowGanttRowsFromRecords(synced.records, {
    currentChapterOrder: input.currentChapterOrder,
    totalChapters: input.totalChapters,
    chapterTimeHorizon: input.chapterTimeHorizon,
    targetTrack: scope.ratingTrack.track,
  });
}
