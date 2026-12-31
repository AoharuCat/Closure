/**
 * MIT License — Copyright (c) 2026 yuanbw2025 (storyforge)
 * Adapted from StoryForge v4.0.9 `src/lib/knowledge-ledger/knowledge-ledger.ts` for Closure `.closure/project.sqlite`.
 *
 * 4-Verb Closed-Set Zero-Hallucination POV Cognition Ledger & Audit:
 * - Strictly enforces the closed verb set: `'witnessed' | 'told' | 'inferred' | 'discovered'`;
 * - Projects character knowledge strictly BEFORE `chapterTimeHorizon` using canonical narrative
 *   chapter ordering (`chapterOrder`), preventing omniscient future-chapter leakage;
 * - Enforces Fail-Closed dual-track `ratingScope` (`general` vs `adult_only`) isolation;
 * - Audits closed-set character cognition claims with verbatim text grounding to catch omniscient spoilers.
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { EffectiveRatingTrack, RatingScope } from '@closure/shared-contracts';
import { appendLedgerEvent, resolveAllowedRatingScopes } from './projectLedgerEvents';
import { resolveNarrativeOrderMap } from './projectLedgerTemporal';

export const POV_KNOWLEDGE_VERBS = ['witnessed', 'told', 'inferred', 'discovered'] as const;

export type PovKnowledgeVerb = (typeof POV_KNOWLEDGE_VERBS)[number];
export type PovKnowledgeStatus = 'candidate' | 'confirmed' | 'rejected';

const POV_VERB_SET: ReadonlySet<string> = new Set(POV_KNOWLEDGE_VERBS);

export function isValidPovKnowledgeVerb(raw: unknown): raw is PovKnowledgeVerb {
  return typeof raw === 'string' && POV_VERB_SET.has(raw);
}

export interface PovKnowledgeEventRecord {
  readonly eventId: string;
  readonly projectId: string;
  readonly characterId: string;
  readonly characterName: string;
  readonly knowledgeKey: string;
  readonly statement: string;
  readonly verb: PovKnowledgeVerb;
  /** Optional mistaken belief held by the character (when inferred/told inaccurately). */
  readonly belief: string | null;
  readonly sourceChapterId: string | null;
  readonly sourceQuote: string | null;
  readonly status: PovKnowledgeStatus;
  readonly ratingScope: RatingScope;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface RecordPovKnowledgeInput {
  readonly eventId?: string;
  readonly projectId: string;
  readonly characterId: string;
  readonly characterName: string;
  readonly knowledgeKey: string;
  readonly statement: string;
  readonly verb: PovKnowledgeVerb;
  readonly belief?: string | null;
  readonly sourceChapterId?: string | null;
  readonly sourceQuote?: string | null;
  /** Optional canonical chapter sequence or explicit numeric ordinal to stamp `chapter_order` on the ledger event. */
  readonly chapterOrder?: readonly string[];
  readonly chapterOrdinal?: number | null;
  readonly status?: PovKnowledgeStatus;
  readonly ratingScope?: RatingScope;
  readonly nowMs?: number;
}

export interface ProjectedCharacterKnowledge {
  readonly characterId: string;
  readonly characterName: string;
  readonly knowledgeKey: string;
  readonly statement: string;
  readonly verb: PovKnowledgeVerb;
  readonly state: 'known' | 'mistaken';
  readonly belief: string | null;
  readonly acquiredChapterId: string | null;
  readonly evidence: readonly PovKnowledgeEventRecord[];
}

export interface PovCognitionClaim {
  readonly characterId: string;
  readonly characterName: string;
  readonly knowledgeKey: string;
  /** Verbatim quote from the drafted chapter proving the character acted on or revealed this knowledge. */
  readonly quote: string;
}

export interface PovOmniscientFinding {
  readonly severity: 'hard';
  readonly category: 'pov-cognition-boundary';
  readonly characterId: string;
  readonly characterName: string;
  readonly knowledgeKey: string;
  readonly quote: string;
  readonly leakType: 'unacquired-knowledge' | 'mistaken-belief-violation';
  readonly reason: string;
  readonly suggestion: string;
  readonly evidenceEventIds: readonly string[];
}

export interface PovAuditResult {
  readonly ok: boolean;
  readonly findings: PovOmniscientFinding[];
  readonly checkedClaims: number;
  readonly skippedUnverifiedQuotes: number;
}

function normalizeScope(scope?: RatingScope): RatingScope {
  return scope === 'adult_only' ? 'adult_only' : 'general';
}

function rowToKnowledgeEvent(row: Record<string, unknown>): PovKnowledgeEventRecord {
  const rawVerb = String(row.verb ?? '');
  if (!isValidPovKnowledgeVerb(rawVerb)) {
    throw new Error(`pov-ledger/invalid-stored-verb:${rawVerb}`);
  }
  return {
    eventId: String(row.event_id),
    projectId: String(row.project_id),
    characterId: String(row.character_id),
    characterName: String(row.character_name),
    knowledgeKey: String(row.knowledge_key),
    statement: String(row.statement),
    verb: rawVerb,
    belief: row.belief == null ? null : String(row.belief),
    sourceChapterId: row.source_chapter_id == null ? null : String(row.source_chapter_id),
    sourceQuote: row.source_quote == null ? null : String(row.source_quote),
    status: row.status as PovKnowledgeStatus,
    ratingScope: normalizeScope(row.rating_scope as RatingScope),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

/**
 * Record a POV knowledge acquisition event into `project_knowledge_events`.
 * Strictly validates that `verb` belongs to the 4-verb closed set
 * (`witnessed` / `told` / `inferred` / `discovered`) and rejects any out-of-set verb.
 */
export function recordPovKnowledgeEvent(
  db: Database.Database,
  input: RecordPovKnowledgeInput,
): PovKnowledgeEventRecord {
  if (!isValidPovKnowledgeVerb(input.verb)) {
    throw new Error(
      `pov-ledger/invalid-verb:${String(input.verb)}; allowed=${POV_KNOWLEDGE_VERBS.join(',')}`,
    );
  }
  const characterId = input.characterId.trim();
  const knowledgeKey = input.knowledgeKey.trim();
  const statement = input.statement.trim();
  if (!characterId || !knowledgeKey || !statement) {
    throw new Error('pov-ledger/missing-required-fields');
  }

  const now = input.nowMs ?? Date.now();
  const eventId = input.eventId?.trim() || `ke_${randomUUID()}`;
  const status: PovKnowledgeStatus = input.status ?? 'candidate';
  const ratingScope = normalizeScope(input.ratingScope);
  const belief = input.belief?.trim() || null;

  const tx = db.transaction((): PovKnowledgeEventRecord => {
    db.prepare(
      `INSERT INTO project_knowledge_events (
         event_id, project_id, character_id, character_name, knowledge_key, statement,
         verb, belief, source_chapter_id, source_quote, status, rating_scope,
         created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      eventId,
      input.projectId,
      characterId,
      input.characterName.trim() || characterId,
      knowledgeKey,
      statement,
      input.verb,
      belief,
      input.sourceChapterId ?? null,
      input.sourceQuote ?? null,
      status,
      ratingScope,
      now,
      now,
    );

    const resolvedChapterOrder =
      input.chapterOrdinal !== undefined
        ? input.chapterOrdinal
        : input.sourceChapterId != null && input.chapterOrder
          ? (resolveNarrativeOrderMap(input.chapterOrder).get(input.sourceChapterId) ?? null)
          : null;

    appendLedgerEvent(db, {
      projectId: input.projectId,
      entityKind: 'knowledge_event',
      entityId: eventId,
      chapterId: input.sourceChapterId ?? null,
      chapterOrder: resolvedChapterOrder,
      actor: status === 'confirmed' ? 'author' : 'ai',
      opType: `knowledge_event.${status}`,
      ratingScope,
      payload: {
        characterId,
        knowledgeKey,
        verb: input.verb,
        belief,
        sourceChapterId: input.sourceChapterId ?? null,
      },
      createdAtMs: now,
    });

    return {
      eventId,
      projectId: input.projectId,
      characterId,
      characterName: input.characterName.trim() || characterId,
      knowledgeKey,
      statement,
      verb: input.verb,
      belief,
      sourceChapterId: input.sourceChapterId ?? null,
      sourceQuote: input.sourceQuote ?? null,
      status,
      ratingScope,
      createdAtMs: now,
      updatedAtMs: now,
    };
  });

  return tx();
}

export function confirmPovKnowledgeEvent(
  db: Database.Database,
  eventId: string,
  nowMs = Date.now(),
  options?: {
    projectId?: string;
    chapterOrder?: readonly string[];
    chapterOrdinal?: number | null;
  },
): boolean {
  const tx = db.transaction((): boolean => {
    const row = options?.projectId
      ? (db
          .prepare('SELECT * FROM project_knowledge_events WHERE event_id = ? AND project_id = ?')
          .get(eventId, options.projectId) as Record<string, unknown> | undefined)
      : (db.prepare('SELECT * FROM project_knowledge_events WHERE event_id = ?').get(eventId) as
          | Record<string, unknown>
          | undefined);
    if (!row) return false;
    const entry = rowToKnowledgeEvent(row);
    if (entry.status !== 'candidate') return false;
    const res = db
      .prepare(
        `UPDATE project_knowledge_events
         SET status = 'confirmed', updated_at_ms = ?
         WHERE event_id = ? AND project_id = ? AND status = 'candidate'`,
      )
      .run(nowMs, eventId, entry.projectId);
    if (res.changes === 0) return false;
    const resolvedChapterOrder =
      options?.chapterOrdinal !== undefined
        ? options.chapterOrdinal
        : entry.sourceChapterId != null && options?.chapterOrder
          ? (resolveNarrativeOrderMap(options.chapterOrder).get(entry.sourceChapterId) ?? null)
          : null;
    appendLedgerEvent(db, {
      projectId: entry.projectId,
      entityKind: 'knowledge_event',
      entityId: entry.eventId,
      chapterId: entry.sourceChapterId,
      chapterOrder: resolvedChapterOrder,
      actor: 'author',
      opType: 'knowledge_event.confirm',
      ratingScope: entry.ratingScope,
      payload: {
        characterId: entry.characterId,
        knowledgeKey: entry.knowledgeKey,
        verb: entry.verb,
      },
      createdAtMs: nowMs,
    });
    return true;
  });
  return tx();
}

export function rejectPovKnowledgeEvent(
  db: Database.Database,
  eventId: string,
  nowMs = Date.now(),
  options?: {
    projectId?: string;
    chapterOrder?: readonly string[];
    chapterOrdinal?: number | null;
  },
): boolean {
  const tx = db.transaction((): boolean => {
    const row = options?.projectId
      ? (db
          .prepare('SELECT * FROM project_knowledge_events WHERE event_id = ? AND project_id = ?')
          .get(eventId, options.projectId) as Record<string, unknown> | undefined)
      : (db.prepare('SELECT * FROM project_knowledge_events WHERE event_id = ?').get(eventId) as
          | Record<string, unknown>
          | undefined);
    if (!row) return false;
    const entry = rowToKnowledgeEvent(row);
    if (entry.status !== 'candidate') return false;
    const res = db
      .prepare(
        `UPDATE project_knowledge_events
         SET status = 'rejected', updated_at_ms = ?
         WHERE event_id = ? AND project_id = ? AND status = 'candidate'`,
      )
      .run(nowMs, eventId, entry.projectId);
    if (res.changes === 0) return false;
    const resolvedChapterOrder =
      options?.chapterOrdinal !== undefined
        ? options.chapterOrdinal
        : entry.sourceChapterId != null && options?.chapterOrder
          ? (resolveNarrativeOrderMap(options.chapterOrder).get(entry.sourceChapterId) ?? null)
          : null;
    appendLedgerEvent(db, {
      projectId: entry.projectId,
      entityKind: 'knowledge_event',
      entityId: entry.eventId,
      chapterId: entry.sourceChapterId,
      chapterOrder: resolvedChapterOrder,
      actor: 'author',
      opType: 'knowledge_event.reject',
      ratingScope: entry.ratingScope,
      payload: {
        characterId: entry.characterId,
        knowledgeKey: entry.knowledgeKey,
        verb: entry.verb,
      },
      createdAtMs: nowMs,
    });
    return true;
  });
  return tx();
}

/**
 * Project confirmed character knowledge strictly BEFORE the target chapter horizon.
 * - Baseline knowledge (`sourceChapterId === null`) applies prior to chapter 0;
 * - Events at or after `chapterTimeHorizon` are excluded by default (`includeHorizonChapter = false`),
 *   matching StoryForge's strict pre-chapter POV boundary (set `includeHorizonChapter = true` for post-chapter state);
 * - Enforces dual-track `ratingScope` fail-closed isolation.
 */
export function projectCharacterKnowledgeAtHorizon(
  db: Database.Database,
  options: {
    readonly projectId: string;
    readonly chapterOrder: readonly string[];
    readonly atChapterId?: string;
    readonly chapterTimeHorizon?: number;
    readonly includeHorizonChapter?: boolean;
    readonly characterId?: string;
    readonly targetTrack?: EffectiveRatingTrack;
    readonly ratingScope?: RatingScope;
  },
): ProjectedCharacterKnowledge[] {
  const orderOf = resolveNarrativeOrderMap(options.chapterOrder);
  const targetOrdinal =
    options.atChapterId !== undefined
      ? orderOf.get(options.atChapterId)
      : options.chapterTimeHorizon;
  if (targetOrdinal === undefined || targetOrdinal < 0) return [];

  const allowedScopes = resolveAllowedRatingScopes(options);
  const clauses = ['project_id = ?', "status = 'confirmed'"];
  const params: unknown[] = [options.projectId];

  if (options.characterId) {
    clauses.push('character_id = ?');
    params.push(options.characterId);
  }
  if (allowedScopes.length === 1) {
    clauses.push('rating_scope = ?');
    params.push(allowedScopes[0]);
  }

  const rows = db
    .prepare(
      `SELECT * FROM project_knowledge_events
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at_ms ASC, event_id ASC`,
    )
    .all(...params) as Array<Record<string, unknown>>;

  const inclusive = options.includeHorizonChapter === true;
  const eligible = rows
    .map(rowToKnowledgeEvent)
    .filter((entry) => {
      if (entry.sourceChapterId == null) return true;
      const ord = orderOf.get(entry.sourceChapterId);
      if (ord === undefined) return false;
      return inclusive ? ord <= targetOrdinal : ord < targetOrdinal;
    })
    .sort((a, b) => {
      const aOrd =
        a.sourceChapterId == null
          ? -1
          : (orderOf.get(a.sourceChapterId) ?? Number.MAX_SAFE_INTEGER);
      const bOrd =
        b.sourceChapterId == null
          ? -1
          : (orderOf.get(b.sourceChapterId) ?? Number.MAX_SAFE_INTEGER);
      return aOrd - bOrd || a.createdAtMs - b.createdAtMs || a.eventId.localeCompare(b.eventId);
    });

  const projected = new Map<string, ProjectedCharacterKnowledge>();
  for (const entry of eligible) {
    const key = `${entry.characterId}\0${entry.knowledgeKey}`;
    const prev = projected.get(key);
    const isMistaken = entry.belief !== null && entry.belief.length > 0;
    projected.set(key, {
      characterId: entry.characterId,
      characterName: entry.characterName,
      knowledgeKey: entry.knowledgeKey,
      statement: entry.statement,
      verb: entry.verb,
      state: isMistaken ? 'mistaken' : 'known',
      belief: entry.belief,
      acquiredChapterId: entry.sourceChapterId,
      evidence: [...(prev?.evidence ?? []), entry],
    });
  }

  return [...projected.values()].sort(
    (a, b) =>
      a.characterName.localeCompare(b.characterName) ||
      a.knowledgeKey.localeCompare(b.knowledgeKey),
  );
}

/**
 * Deterministic zero-hallucination POV audit:
 * Checks closed-set character cognition claims against `projected` knowledge at `chapterTimeHorizon`.
 * Every claim must carry a verbatim `quote` present in `chapterText`; claims referencing knowledge not yet
 * acquired via one of the 4 closed verbs (`witnessed` / `told` / `inferred` / `discovered`) before the
 * horizon—or contradicting an active mistaken belief—are flagged as hard omniscient spoiler leaks.
 */
export function auditPovOmniscientLeaks(
  chapterText: string,
  claims: readonly PovCognitionClaim[],
  projected: readonly ProjectedCharacterKnowledge[],
): PovAuditResult {
  const knownByKey = new Map<string, ProjectedCharacterKnowledge>();
  for (const item of projected) {
    knownByKey.set(`${item.characterId}\0${item.knowledgeKey}`, item);
  }

  const findings: PovOmniscientFinding[] = [];
  const seen = new Set<string>();
  let checkedClaims = 0;
  let skippedUnverifiedQuotes = 0;

  for (const claim of claims) {
    const quote = claim.quote.trim();
    if (!quote || !chapterText.includes(quote)) {
      skippedUnverifiedQuotes += 1;
      continue;
    }
    const characterId = claim.characterId.trim();
    const knowledgeKey = claim.knowledgeKey.trim();
    const characterName = claim.characterName.trim() || characterId;
    const dedupeKey = `${characterId}\0${knowledgeKey}\0${quote}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    checkedClaims += 1;

    const state = knownByKey.get(`${characterId}\0${knowledgeKey}`);
    if (state?.state === 'known') {
      continue;
    }

    if (state?.state === 'mistaken') {
      findings.push({
        severity: 'hard',
        category: 'pov-cognition-boundary',
        characterId,
        characterName,
        knowledgeKey,
        quote,
        leakType: 'mistaken-belief-violation',
        reason: `Character "${characterName}" holds a mistaken belief ("${state.belief}") about "${knowledgeKey}" at this chapter horizon, yet the passage acts on the true fact.`,
        suggestion:
          'Align the passage with the character’s current mistaken belief or add a prior correction event.',
        evidenceEventIds: state.evidence.map((e) => e.eventId),
      });
    } else {
      findings.push({
        severity: 'hard',
        category: 'pov-cognition-boundary',
        characterId,
        characterName,
        knowledgeKey,
        quote,
        leakType: 'unacquired-knowledge',
        reason: `Omniscient leak: "${characterName}" has not witnessed, been told, inferred, or discovered "${knowledgeKey}" prior to this chapter horizon.`,
        suggestion:
          'Remove the premature reveal or record an explicit prior acquisition event (witnessed/told/inferred/discovered).',
        evidenceEventIds: [],
      });
    }
  }

  return {
    ok: findings.length === 0,
    findings,
    checkedClaims,
    skippedUnverifiedQuotes,
  };
}

/**
 * Format projected POV boundaries for prompt injection (L1/L2).
 */
export function formatPovKnowledgeBoundaryContext(
  projected: readonly ProjectedCharacterKnowledge[],
  maxItems = 80,
): string {
  if (projected.length === 0) return '';
  const lines = ['[POV Knowledge Boundaries — Write Strictly Within Character Cognition]'];
  for (const item of projected.slice(0, maxItems)) {
    if (item.state === 'known') {
      lines.push(
        `- ${item.characterName} (${item.verb}) [${item.knowledgeKey}]: ${item.statement}`,
      );
    } else {
      lines.push(
        `- ${item.characterName} (mistaken via ${item.verb}) [${item.knowledgeKey}]: believes "${item.belief}" (truth: ${item.statement})`,
      );
    }
  }
  return lines.join('\n');
}
