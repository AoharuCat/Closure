/**
 * MIT License — Copyright (c) 2026 yuanbw2025 (storyforge)
 * Adapted from StoryForge v4.0.9 `src/lib/fact-ledger/fact-ledger.ts` for Closure `.closure/project.sqlite`.
 *
 * Out-of-order chapter insertion temporal interval Supersede engine:
 * - Resolves valid intervals `[validFromChapterId, validToChapterId)` strictly by canonical narrative chapter
 *   order (`chapterOrderList`), NEVER by wall-clock write timestamps;
 * - Inserting chapter 2 after chapters 1 and 3 are already confirmed accurately shortens chapter 1's interval
 *   to `[ch1, ch2)` and bounds chapter 2 to `[ch2, ch3)` (`superseded` historical canon);
 * - Respects author locks (`locked = true` -> `'locked-conflict'`), leaves `event` facts unsuperseded,
 *   and enforces `chapterTimeHorizon` anti-spoiler & dual-track `ratingScope` fail-closed isolation.
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { EffectiveRatingTrack, RatingScope } from '@closure/shared-contracts';
import { appendLedgerEvent, resolveAllowedRatingScopes } from './projectLedgerEvents';

export type TemporalFactKind = 'state' | 'event';
export type TemporalFactStatus = 'candidate' | 'confirmed' | 'superseded' | 'rejected';

export interface TemporalFactRecord {
  readonly factId: string;
  readonly projectId: string;
  readonly worldGroupId: string | null;
  readonly subjectKey: string;
  readonly subjectName: string;
  readonly predicate: string;
  readonly factKind: TemporalFactKind;
  readonly value: string;
  readonly sourceChapterId: string | null;
  readonly sourceQuote: string | null;
  readonly validFromChapterId: string | null;
  readonly validToChapterId: string | null;
  readonly status: TemporalFactStatus;
  readonly locked: boolean;
  readonly supersedesFactId: string | null;
  readonly ratingScope: RatingScope;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface ProposeTemporalFactInput {
  readonly factId?: string;
  readonly projectId: string;
  readonly worldGroupId?: string | null;
  readonly subjectKey: string;
  readonly subjectName: string;
  readonly predicate: string;
  readonly factKind: TemporalFactKind;
  readonly value: string;
  readonly sourceChapterId?: string | null;
  readonly sourceQuote?: string | null;
  readonly validFromChapterId?: string | null;
  readonly validToChapterId?: string | null;
  /** Optional canonical chapter sequence or explicit numeric ordinal to stamp `chapter_order` on the ledger event. */
  readonly chapterOrder?: readonly string[];
  readonly chapterOrdinal?: number | null;
  readonly locked?: boolean;
  readonly ratingScope?: RatingScope;
  readonly nowMs?: number;
}

export interface ConfirmTemporalFactResult {
  readonly confirmed: boolean;
  readonly status?: TemporalFactStatus;
  readonly validToChapterId?: string | null;
  readonly supersededFactIds: string[];
  readonly reason?: 'missing' | 'invalid-status' | 'locked-conflict' | 'invalid-range';
}

export interface QueryTemporalFactsAtChapterOptions {
  readonly projectId: string;
  /** Canonical narrative chapter order from first chapter to last chapter. */
  readonly chapterOrder: readonly string[];
  /** Target chapter ID or 0-based narrative ordinal horizon (inclusive). */
  readonly atChapterId?: string;
  readonly chapterTimeHorizon?: number;
  readonly subjectKey?: string;
  readonly predicate?: string;
  readonly worldGroupId?: string | null;
  readonly targetTrack?: EffectiveRatingTrack;
  readonly ratingScope?: RatingScope;
}

function normalizeScope(scope?: RatingScope): RatingScope {
  return scope === 'adult_only' ? 'adult_only' : 'general';
}

function rowToTemporalFact(row: Record<string, unknown>): TemporalFactRecord {
  return {
    factId: String(row.fact_id),
    projectId: String(row.project_id),
    worldGroupId: row.world_group_id == null ? null : String(row.world_group_id),
    subjectKey: String(row.subject_key),
    subjectName: String(row.subject_name),
    predicate: String(row.predicate),
    factKind: row.fact_kind === 'event' ? 'event' : 'state',
    value: String(row.value),
    sourceChapterId: row.source_chapter_id == null ? null : String(row.source_chapter_id),
    sourceQuote: row.source_quote == null ? null : String(row.source_quote),
    validFromChapterId:
      row.valid_from_chapter_id == null ? null : String(row.valid_from_chapter_id),
    validToChapterId: row.valid_to_chapter_id == null ? null : String(row.valid_to_chapter_id),
    status: row.status as TemporalFactStatus,
    locked: Number(row.locked) === 1,
    supersedesFactId: row.supersedes_fact_id == null ? null : String(row.supersedes_fact_id),
    ratingScope: normalizeScope(row.rating_scope as RatingScope),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

/**
 * Build canonical narrative order index map: `chapterId -> 0-based narrative position`.
 */
export function resolveNarrativeOrderMap(chapterOrder: readonly string[]): Map<string, number> {
  const orderOf = new Map<string, number>();
  for (let i = 0; i < chapterOrder.length; i++) {
    const id = chapterOrder[i]?.trim();
    if (id && !orderOf.has(id)) {
      orderOf.set(id, i);
    }
  }
  return orderOf;
}

function computeChapterRange(
  fact: Pick<TemporalFactRecord, 'validFromChapterId' | 'validToChapterId'>,
  orderOf: ReadonlyMap<string, number>,
): { from: number; to: number } | null {
  const from = fact.validFromChapterId == null ? -1 : orderOf.get(fact.validFromChapterId);
  const to = fact.validToChapterId == null ? Infinity : orderOf.get(fact.validToChapterId);
  if (from === undefined || to === undefined || from >= to) {
    return null;
  }
  return { from, to };
}

export interface TemporalFactQuoteStaleCheck {
  readonly stale: boolean;
  readonly reason: 'current' | 'no-quote' | 'missing-chapter-text' | 'quote-not-found';
}

/**
 * Verbatim `sourceQuote` stale verification against current chapter text (normalizing CRLF -> LF).
 */
export function verifyTemporalFactSourceQuoteStale(
  fact: Pick<TemporalFactRecord, 'sourceQuote'>,
  currentChapterText: string | null | undefined,
): TemporalFactQuoteStaleCheck {
  const quote = fact.sourceQuote?.replace(/\r\n?/g, '\n').trim() ?? '';
  if (!quote) {
    return { stale: false, reason: 'no-quote' };
  }
  if (typeof currentChapterText !== 'string') {
    return { stale: true, reason: 'missing-chapter-text' };
  }
  const normalizedBody = currentChapterText.replace(/\r\n?/g, '\n');
  if (!normalizedBody.includes(quote)) {
    return { stale: true, reason: 'quote-not-found' };
  }
  return { stale: false, reason: 'current' };
}

function isCanonTemporalFact(fact: TemporalFactRecord): boolean {
  return fact.status === 'confirmed' || fact.status === 'superseded';
}

/**
 * Write an extracted or proposed temporal fact as `status = 'candidate'`.
 * Candidates never alter Canon until explicitly confirmed via `confirmTemporalFact`.
 */
export function proposeTemporalFactCandidate(
  db: Database.Database,
  input: ProposeTemporalFactInput,
): TemporalFactRecord {
  const now = input.nowMs ?? Date.now();
  const factId = input.factId?.trim() || `tf_${randomUUID()}`;
  const validFrom =
    input.validFromChapterId !== undefined
      ? input.validFromChapterId
      : (input.sourceChapterId ?? null);
  const validTo = input.validToChapterId ?? null;
  const ratingScope = normalizeScope(input.ratingScope);

  const tx = db.transaction((): TemporalFactRecord => {
    db.prepare(
      `INSERT INTO project_temporal_facts (
         fact_id, project_id, world_group_id, subject_key, subject_name, predicate,
         fact_kind, value, source_chapter_id, source_quote, valid_from_chapter_id,
         valid_to_chapter_id, status, locked, supersedes_fact_id, rating_scope,
         created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'candidate', ?, NULL, ?, ?, ?)`,
    ).run(
      factId,
      input.projectId,
      input.worldGroupId ?? null,
      input.subjectKey,
      input.subjectName,
      input.predicate,
      input.factKind,
      input.value,
      input.sourceChapterId ?? null,
      input.sourceQuote ?? null,
      validFrom,
      validTo,
      input.locked ? 1 : 0,
      ratingScope,
      now,
      now,
    );

    const record: TemporalFactRecord = {
      factId,
      projectId: input.projectId,
      worldGroupId: input.worldGroupId ?? null,
      subjectKey: input.subjectKey,
      subjectName: input.subjectName,
      predicate: input.predicate,
      factKind: input.factKind,
      value: input.value,
      sourceChapterId: input.sourceChapterId ?? null,
      sourceQuote: input.sourceQuote ?? null,
      validFromChapterId: validFrom,
      validToChapterId: validTo,
      status: 'candidate',
      locked: Boolean(input.locked),
      supersedesFactId: null,
      ratingScope,
      createdAtMs: now,
      updatedAtMs: now,
    };

    const resolvedChapterOrder =
      input.chapterOrdinal !== undefined
        ? input.chapterOrdinal
        : validFrom != null && input.chapterOrder
          ? (resolveNarrativeOrderMap(input.chapterOrder).get(validFrom) ?? null)
          : null;

    appendLedgerEvent(db, {
      projectId: input.projectId,
      entityKind: 'temporal_fact',
      entityId: factId,
      chapterId: validFrom,
      chapterOrder: resolvedChapterOrder,
      actor: 'ai',
      opType: 'temporal_fact.propose',
      ratingScope,
      payload: {
        subjectKey: input.subjectKey,
        predicate: input.predicate,
        factKind: input.factKind,
        value: input.value,
        validFromChapterId: validFrom,
      },
      createdAtMs: now,
    });

    return record;
  });

  return tx();
}

/**
 * Confirm a temporal fact candidate into Canon using StoryForge MIT narrative-order
 * interval Supersede semantics:
 * - For `factKind === 'state'`, inspects all existing Canon (`confirmed` + bounded historical `superseded`)
 *   matching `(projectId, worldGroupId, subjectKey, predicate, ratingScope)`:
 *   1. If a later transition exists after `range.from`, bounds this newly inserted fact's `validToChapterId`
 *      to the earliest later transition's `validFromChapterId` and marks it `'superseded'` (bounded historical Canon);
 *   2. For every earlier Canon fact covering `range.from` (`prior.from <= range.from && prior.to > range.from`),
 *      rejects with `'locked-conflict'` if any prior is `locked`, otherwise shortens `prior.validToChapterId`
 *      to `fact.validFromChapterId` and marks it `'superseded'`.
 * - For `factKind === 'event'`, confirms without superseding prior events.
 */
export function confirmTemporalFact(
  db: Database.Database,
  input: {
    readonly factId: string;
    readonly projectId?: string;
    readonly chapterOrder: readonly string[];
    readonly lockOnConfirm?: boolean;
    readonly nowMs?: number;
  },
): ConfirmTemporalFactResult {
  const now = input.nowMs ?? Date.now();
  const orderOf = resolveNarrativeOrderMap(input.chapterOrder);

  const tx = db.transaction((): ConfirmTemporalFactResult => {
    const row = input.projectId
      ? (db
          .prepare('SELECT * FROM project_temporal_facts WHERE fact_id = ? AND project_id = ?')
          .get(input.factId, input.projectId) as Record<string, unknown> | undefined)
      : (db.prepare('SELECT * FROM project_temporal_facts WHERE fact_id = ?').get(input.factId) as
          | Record<string, unknown>
          | undefined);
    if (!row) {
      return { confirmed: false, supersededFactIds: [], reason: 'missing' };
    }
    const fact = rowToTemporalFact(row);
    if (fact.status !== 'candidate') {
      return { confirmed: false, supersededFactIds: [], reason: 'invalid-status' };
    }

    const range = computeChapterRange(fact, orderOf);
    if (!range) {
      return { confirmed: false, supersededFactIds: [], reason: 'invalid-range' };
    }

    let validToChapterId = fact.validToChapterId;
    let supersedesFactId = fact.supersedesFactId;
    let confirmedStatus: TemporalFactStatus = 'confirmed';
    const supersededFactIds: string[] = [];

    if (fact.factKind === 'state') {
      const siblingRows = db
        .prepare(
          `SELECT * FROM project_temporal_facts
           WHERE project_id = ? AND subject_key = ? AND predicate = ?
             AND rating_scope = ? AND fact_id != ?
             AND status IN ('confirmed', 'superseded')`,
        )
        .all(
          fact.projectId,
          fact.subjectKey,
          fact.predicate,
          fact.ratingScope,
          fact.factId,
        ) as Array<Record<string, unknown>>;

      const priors = siblingRows
        .map(rowToTemporalFact)
        .filter(
          (prior) =>
            (prior.worldGroupId ?? null) === (fact.worldGroupId ?? null) &&
            isCanonTemporalFact(prior),
        );

      const priorRanges: Array<{ prior: TemporalFactRecord; range: { from: number; to: number } }> =
        [];
      const orphanedConfirmedPriors: TemporalFactRecord[] = [];
      const openEndedValidToPriorIds = new Set<string>();
      for (const prior of priors) {
        const priorRange = computeChapterRange(prior, orderOf);
        if (!priorRange) {
          // Skip historical superseded rows referencing deleted chapters so they never jam new confirmations.
          if (prior.status === 'superseded') {
            continue;
          }
          if (prior.status === 'confirmed') {
            // Retire stale confirmed rows whose valid_from_chapter_id was removed from canonical chapterOrder
            // (e.g. external chapter deletion or external git checkout) so they never jam future confirmations.
            if (prior.validFromChapterId !== null && !orderOf.has(prior.validFromChapterId)) {
              orphanedConfirmedPriors.push(prior);
              continue;
            }
            // When valid_from is still valid (or baseline null) but valid_to_chapter_id was removed externally,
            // treat the stale end boundary as open-ended so supersede/lock checks apply without jamming.
            if (prior.validToChapterId !== null && !orderOf.has(prior.validToChapterId)) {
              const effectiveFrom =
                prior.validFromChapterId == null ? -1 : orderOf.get(prior.validFromChapterId);
              if (effectiveFrom !== undefined) {
                priorRanges.push({ prior, range: { from: effectiveFrom, to: Infinity } });
                openEndedValidToPriorIds.add(prior.factId);
                continue;
              }
            }
          }
          return { confirmed: false, supersededFactIds: [], reason: 'invalid-range' };
        }
        priorRanges.push({ prior, range: priorRange });
      }

      // 1. Out-of-order insertion bounding: find the earliest subsequent transition that bounds this fact.
      for (const item of priorRanges) {
        if (
          item.range.from > range.from &&
          item.range.from < range.to &&
          item.range.to > item.range.from
        ) {
          range.to = item.range.from;
          validToChapterId = item.prior.validFromChapterId;
          confirmedStatus = 'superseded';
        }
      }

      // 2. Handle earlier/same-start active/historical Canon intervals spanning across `range.from`:
      //    - Strictly earlier (`prior.from < range.from`, so `fact.validFromChapterId !== null`):
      //      shorten `valid_to_chapter_id = fact.validFromChapterId` and mark `'superseded'` to preserve history.
      //    - Same start (`prior.from === range.from`, notably baseline `validFromChapterId === null` / `-1`):
      //      no valid prefix remains, and writing `valid_to_chapter_id = NULL` with `status = 'superseded'`
      //      would resurrect the old baseline as `[-1, Infinity)` across every chapter. Retire it into
      //      `'rejected'` (the non-Canon terminal status permitted by `project_temporal_facts`'s CHECK constraint).
      const affected = priorRanges.filter(
        (item) =>
          item.range.from <= range.from && item.range.to > range.from && range.to > range.from,
      );
      if (affected.some((item) => item.prior.locked)) {
        return { confirmed: false, supersededFactIds: [], reason: 'locked-conflict' };
      }

      const subsumed: typeof priorRanges = [];
      const closable: typeof priorRanges = [];
      for (const item of affected) {
        if (item.range.from === range.from || fact.validFromChapterId === null) {
          subsumed.push(item);
        } else {
          closable.push(item);
        }
      }

      if (closable.length > 0) {
        const updatePriorStmt = db.prepare(
          `UPDATE project_temporal_facts
           SET valid_to_chapter_id = ?, status = 'superseded', updated_at_ms = ?
           WHERE fact_id = ?`,
        );
        for (const { prior } of closable) {
          updatePriorStmt.run(fact.validFromChapterId, now, prior.factId);
          supersededFactIds.push(prior.factId);
          supersedesFactId ??= prior.factId;
        }
      }

      if (subsumed.length > 0) {
        const retireSubsumedStmt = db.prepare(
          `UPDATE project_temporal_facts
           SET status = 'rejected', updated_at_ms = ?
           WHERE fact_id = ?`,
        );
        for (const { prior } of subsumed) {
          retireSubsumedStmt.run(now, prior.factId);
          supersededFactIds.push(prior.factId);
          supersedesFactId ??= prior.factId;
        }
      }

      if (orphanedConfirmedPriors.length > 0) {
        const retireOrphanStmt = db.prepare(
          `UPDATE project_temporal_facts
           SET status = 'rejected', updated_at_ms = ?
           WHERE fact_id = ?`,
        );
        for (const orphan of orphanedConfirmedPriors) {
          retireOrphanStmt.run(now, orphan.factId);
        }
      }

      if (openEndedValidToPriorIds.size > 0) {
        const updatedIds = new Set(supersededFactIds);
        const clearDanglingValidToStmt = db.prepare(
          `UPDATE project_temporal_facts
           SET valid_to_chapter_id = NULL, updated_at_ms = ?
           WHERE fact_id = ?`,
        );
        for (const factId of openEndedValidToPriorIds) {
          if (!updatedIds.has(factId)) {
            clearDanglingValidToStmt.run(now, factId);
          }
        }
      }
    }

    const nextLocked = input.lockOnConfirm ? 1 : fact.locked ? 1 : 0;
    db.prepare(
      `UPDATE project_temporal_facts
       SET status = ?, valid_to_chapter_id = ?, supersedes_fact_id = ?, locked = ?, updated_at_ms = ?
       WHERE fact_id = ?`,
    ).run(confirmedStatus, validToChapterId, supersedesFactId, nextLocked, now, fact.factId);

    appendLedgerEvent(db, {
      projectId: fact.projectId,
      entityKind: 'temporal_fact',
      entityId: fact.factId,
      chapterId: fact.validFromChapterId,
      chapterOrder:
        fact.validFromChapterId != null ? (orderOf.get(fact.validFromChapterId) ?? null) : null,
      actor: 'author',
      opType: 'temporal_fact.confirm',
      ratingScope: fact.ratingScope,
      payload: {
        status: confirmedStatus,
        validFromChapterId: fact.validFromChapterId,
        validToChapterId,
        supersededFactIds,
        locked: nextLocked === 1,
      },
      createdAtMs: now,
    });

    return {
      confirmed: true,
      status: confirmedStatus,
      validToChapterId,
      supersededFactIds,
    };
  });

  return tx();
}

export function rejectTemporalFact(
  db: Database.Database,
  factId: string,
  nowMs = Date.now(),
  options?: { projectId?: string; chapterOrdinal?: number | null },
): boolean {
  const tx = db.transaction((): boolean => {
    const row = options?.projectId
      ? (db
          .prepare('SELECT * FROM project_temporal_facts WHERE fact_id = ? AND project_id = ?')
          .get(factId, options.projectId) as Record<string, unknown> | undefined)
      : (db.prepare('SELECT * FROM project_temporal_facts WHERE fact_id = ?').get(factId) as
          | Record<string, unknown>
          | undefined);
    if (!row) return false;
    const fact = rowToTemporalFact(row);
    if (fact.status !== 'candidate' || fact.locked) return false;
    const res = db
      .prepare(
        `UPDATE project_temporal_facts SET status = 'rejected', updated_at_ms = ? WHERE fact_id = ? AND project_id = ?`,
      )
      .run(nowMs, factId, fact.projectId);
    if (res.changes === 0) return false;
    appendLedgerEvent(db, {
      projectId: fact.projectId,
      entityKind: 'temporal_fact',
      entityId: fact.factId,
      chapterId: fact.validFromChapterId,
      chapterOrder: options?.chapterOrdinal ?? null,
      actor: 'author',
      opType: 'temporal_fact.reject',
      ratingScope: fact.ratingScope,
      payload: {
        subjectKey: fact.subjectKey,
        predicate: fact.predicate,
        value: fact.value,
      },
      createdAtMs: nowMs,
    });
    return true;
  });
  return tx();
}

export function setTemporalFactLock(
  db: Database.Database,
  factId: string,
  locked: boolean,
  nowMs = Date.now(),
  options?: { projectId?: string },
): boolean {
  const res = options?.projectId
    ? db
        .prepare(
          'UPDATE project_temporal_facts SET locked = ?, updated_at_ms = ? WHERE fact_id = ? AND project_id = ?',
        )
        .run(locked ? 1 : 0, nowMs, factId, options.projectId)
    : db
        .prepare(
          'UPDATE project_temporal_facts SET locked = ?, updated_at_ms = ? WHERE fact_id = ?',
        )
        .run(locked ? 1 : 0, nowMs, factId);
  return res.changes > 0;
}

/**
 * Query active Canon facts at a given narrative chapter horizon `[validFrom <= horizon < validTo]`.
 * Strictly enforces:
 * - Anti-spoiler horizon: never returns facts starting after the target chapter;
 * - Dual-track isolation: `general` track never sees `adult_only` facts;
 * - Canonical narrative order (immune to out-of-order insertion timestamps).
 */
export function queryTemporalFactsAtChapter(
  db: Database.Database,
  options: QueryTemporalFactsAtChapterOptions,
): TemporalFactRecord[] {
  const orderOf = resolveNarrativeOrderMap(options.chapterOrder);
  const targetOrdinal =
    options.atChapterId !== undefined
      ? orderOf.get(options.atChapterId)
      : options.chapterTimeHorizon;
  if (targetOrdinal === undefined || targetOrdinal < 0) return [];

  const allowedScopes = resolveAllowedRatingScopes(options);
  const clauses = ['project_id = ?', "status IN ('confirmed', 'superseded')"];
  const params: unknown[] = [options.projectId];

  if (options.subjectKey) {
    clauses.push('subject_key = ?');
    params.push(options.subjectKey);
  }
  if (options.predicate) {
    clauses.push('predicate = ?');
    params.push(options.predicate);
  }
  if (allowedScopes.length === 1) {
    clauses.push('rating_scope = ?');
    params.push(allowedScopes[0]);
  }

  const rows = db
    .prepare(
      `SELECT * FROM project_temporal_facts
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at_ms ASC, fact_id ASC`,
    )
    .all(...params) as Array<Record<string, unknown>>;

  const active: Array<{ fact: TemporalFactRecord; from: number }> = [];
  for (const raw of rows) {
    const fact = rowToTemporalFact(raw);
    if (
      options.worldGroupId !== undefined &&
      (fact.worldGroupId ?? null) !== options.worldGroupId
    ) {
      continue;
    }
    let range = computeChapterRange(fact, orderOf);
    if (
      !range &&
      fact.status === 'confirmed' &&
      fact.validToChapterId !== null &&
      !orderOf.has(fact.validToChapterId)
    ) {
      const effectiveFrom =
        fact.validFromChapterId == null ? -1 : orderOf.get(fact.validFromChapterId);
      if (effectiveFrom !== undefined) {
        range = { from: effectiveFrom, to: Infinity };
      }
    }
    if (!range) continue;
    // Active at targetOrdinal iff validFrom <= targetOrdinal < validTo
    if (range.from <= targetOrdinal && targetOrdinal < range.to) {
      active.push({ fact, from: range.from });
    }
  }

  active.sort((a, b) => a.from - b.from || a.fact.subjectKey.localeCompare(b.fact.subjectKey));
  return active.map((entry) => entry.fact);
}
