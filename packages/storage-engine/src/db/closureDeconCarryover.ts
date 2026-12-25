import { createHash } from 'node:crypto';
import {
  deconChapterFactsSchema,
  deconPassSchema,
  deconPassStateSchema,
  type DeconChapterFacts,
  type DeconFacts,
  type DeconPassState,
  type DeconSpan,
} from '@closure/shared-contracts';
import { getDb } from './index';
import { getLogger } from '@closure/shell-core/logger';

export interface DeconCarryoverBlock {
  readonly start: number;
  readonly end: number;
}

export interface DeconCarryoverChapter {
  index: number;
  charStart: number;
  charEnd: number;
}

export interface DeconCarryoverInput {
  materialRef: string;
  newDerivedHash: string;
  newDerived: string;
  newChapters: readonly DeconCarryoverChapter[];
  newBlocks: readonly DeconCarryoverBlock[];
  /** Optional explicit source derived_hash to strictly bind carryover to a specific prior revision. */
  oldDerivedHash?: string;
  oldDerived?: string;
  oldChapters?: readonly DeconCarryoverChapter[];
  oldBlocks?: readonly DeconCarryoverBlock[];
}

export interface DeconCarryoverResult {
  carriedChapters: number[];
  skippedChapters: number[];
}

interface CarryoverFactsSqlRow {
  material_ref: string;
  derived_hash: string;
  chapter_index: number;
  facts_json: string;
}

interface PassStateSqlRow {
  job_id: string;
  pass: string;
  unit: string;
  status: string;
  output_ref: string | null;
  output_hash: string | null;
  error_kind?: string | null;
  error_note?: string | null;
  updated_at: string;
}

const stripWs = (text: string): string => text.replace(/\s+/g, '');
const isQuoteInSpanText = (quote: string, spanText: string): boolean => {
  const q = stripWs(quote);
  return q.length > 0 && stripWs(spanText).includes(q);
};

/** Deterministic content hash for a single chapter slice, used for cross-revision carryover. */
export function computeChapterContentHash(chapterText: string): string {
  const normalized = chapterText.replace(/\r\n/g, '\n').trim();
  return `sha256:${createHash('sha256').update(normalized, 'utf8').digest('hex')}`;
}

/** Shift a span into the new chapter coordinate frame and verify block + quote anchors. */
export function shiftAndVerifyDeconSpan(
  span: DeconSpan,
  deltaChar: number,
  deltaPara: number,
  newChapter: DeconCarryoverChapter,
  newDerived: string,
  newBlocks: readonly DeconCarryoverBlock[],
  oldDerived?: string,
): DeconSpan | null {
  const charStart = span.charStart + deltaChar;
  const charEnd = span.charEnd + deltaChar;
  const paraStart = span.paraStart + deltaPara;
  const paraEnd = span.paraEnd + deltaPara;
  if (
    charStart < newChapter.charStart ||
    charEnd > newChapter.charEnd ||
    charStart >= charEnd ||
    paraStart < 0 ||
    paraEnd <= paraStart ||
    paraEnd > newBlocks.length
  )
    return null;
  if (newBlocks[paraStart].start !== charStart || newBlocks[paraEnd - 1].end !== charEnd)
    return null;
  const newSpanText = newDerived.slice(charStart, charEnd);
  if (stripWs(newSpanText).length === 0) return null;
  const expectedQuote =
    oldDerived !== undefined ? oldDerived.slice(span.charStart, span.charEnd) : newSpanText;
  const targetHaystack =
    oldDerived !== undefined
      ? newSpanText
      : newDerived.slice(newChapter.charStart, newChapter.charEnd);
  if (!isQuoteInSpanText(expectedQuote, targetHaystack)) return null;
  return { chapterIndex: newChapter.index, charStart, charEnd, paraStart, paraEnd };
}

function shiftSpanList<T extends { span: DeconSpan }>(
  items: readonly T[],
  shift: (span: DeconSpan) => DeconSpan | null,
): T[] | null {
  const out: T[] = [];
  for (const item of items) {
    const next = shift(item.span);
    if (next === null) return null;
    out.push({ ...item, span: next });
  }
  return out;
}

function shiftFacts(
  facts: DeconFacts,
  deltaChar: number,
  deltaPara: number,
  newChapter: DeconCarryoverChapter,
  newDerived: string,
  newBlocks: readonly DeconCarryoverBlock[],
  oldDerived?: string,
): DeconFacts | null {
  const shift = (span: DeconSpan) =>
    shiftAndVerifyDeconSpan(
      span,
      deltaChar,
      deltaPara,
      newChapter,
      newDerived,
      newBlocks,
      oldDerived,
    );
  const entities = shiftSpanList(facts.entities, shift);
  const events = shiftSpanList(facts.events, shift);
  const relationshipEdges = shiftSpanList(facts.relationshipEdges, shift);
  const foreshadowPlanted = shiftSpanList(facts.foreshadowPlanted, shift);
  const infoGap = shiftSpanList(facts.infoGap, shift);
  if (!entities || !events || !relationshipEdges || !foreshadowPlanted || !infoGap) return null;
  return {
    synopsis: facts.synopsis,
    entities,
    events,
    relationshipEdges,
    foreshadowPlanted,
    infoGap,
  };
}

function chapterBlockBounds(
  blocks: readonly DeconCarryoverBlock[],
  chapters: readonly DeconCarryoverChapter[],
): Array<{ first: number; last: number } | null> {
  const out: Array<{ first: number; last: number } | null> = [];
  let cursor = 0;
  for (const ch of chapters) {
    while (cursor < blocks.length && blocks[cursor]!.end <= ch.charStart) cursor += 1;
    let first = -1;
    let last = -1;
    for (let i = cursor; i < blocks.length && blocks[i]!.start < ch.charEnd; i += 1) {
      if (blocks[i]!.end > ch.charStart) {
        if (first === -1) first = i;
        last = i;
      }
    }
    out.push(first === -1 ? null : { first, last });
  }
  return out;
}

function collectFactSpans(facts: DeconFacts): DeconSpan[] {
  return [
    ...facts.entities.map((i) => i.span),
    ...facts.events.map((i) => i.span),
    ...facts.relationshipEdges.map((i) => i.span),
    ...facts.foreshadowPlanted.map((i) => i.span),
    ...facts.infoGap.map((i) => i.span),
  ];
}

/**
 * Infer exact (deltaChar, deltaPara) when old chapter bounds are unavailable (e.g. post-reingest).
 * Matches all fact spans against the new chapter's paragraph blocks and corroborates via `isQuoteInSpanText`;
 * fails closed (returns null) unless a unique verified alignment exists.
 */
function inferAndShiftFactsInChapter(
  facts: DeconFacts,
  newChapter: DeconCarryoverChapter,
  newBounds: { first: number; last: number } | null,
  newDerived: string,
  newBlocks: readonly DeconCarryoverBlock[],
): DeconFacts | null {
  const spans = collectFactSpans(facts);
  if (spans.length === 0) return facts;
  if (newBounds === null) return null;

  const anchor = spans[0]!;
  const spanParaLen = anchor.paraEnd - anchor.paraStart;
  const spanCharLen = anchor.charEnd - anchor.charStart;
  if (spanParaLen <= 0 || spanCharLen <= 0) return null;

  const matches: Array<{ shifted: DeconFacts; quoteScore: number }> = [];
  for (let p = newBounds.first; p <= newBounds.last - spanParaLen + 1; p += 1) {
    const startBlock = newBlocks[p]!;
    const endBlock = newBlocks[p + spanParaLen - 1]!;
    if (endBlock.end - startBlock.start !== spanCharLen) continue;
    const deltaPara = p - anchor.paraStart;
    const deltaChar = startBlock.start - anchor.charStart;
    const shifted = shiftFacts(facts, deltaChar, deltaPara, newChapter, newDerived, newBlocks);
    if (shifted === null) continue;
    let quoteScore = 0;
    for (const ent of shifted.entities) {
      const spanText = newDerived.slice(ent.span.charStart, ent.span.charEnd);
      if (isQuoteInSpanText(ent.name, spanText)) quoteScore += 1;
    }
    matches.push({ shifted, quoteScore });
  }
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0]!.shifted;
  matches.sort((a, b) => b.quoteScore - a.quoteScore);
  if (matches[0]!.quoteScore > 0 && matches[0]!.quoteScore > matches[1]!.quoteScore) {
    return matches[0]!.shifted;
  }
  return null;
}

/** Carry over chapter facts across derived_hash revisions when chapter content hashes match. */
export function carryoverDeconChapterFacts(input: DeconCarryoverInput): DeconCarryoverResult {
  const db = getDb();
  const carriedChapters: number[] = [];
  const skippedChapters: number[] = [];
  if (input.newChapters.length === 0) return { carriedChapters, skippedChapters };
  const existingStmt = db.prepare(
    'SELECT 1 FROM closure_decon_facts WHERE material_ref=? AND derived_hash=? AND chapter_index=?',
  );
  const lookupExactStmt = db.prepare(
    `SELECT material_ref, derived_hash, chapter_index, facts_json FROM closure_decon_facts
     WHERE material_ref=? AND chapter_content_hash=? AND derived_hash=? ORDER BY chapter_index ASC`,
  );
  const lookupAnyStmt = db.prepare(
    `SELECT material_ref, derived_hash, chapter_index, facts_json FROM closure_decon_facts
     WHERE material_ref=? AND chapter_content_hash=? AND derived_hash != ? ORDER BY rowid DESC, chapter_index ASC`,
  );
  const insertStmt = db.prepare(
    `INSERT INTO closure_decon_facts (material_ref, derived_hash, chapter_index, facts_json, chapter_content_hash)
     VALUES (?,?,?,?,?) ON CONFLICT(material_ref, derived_hash, chapter_index) DO UPDATE SET
       facts_json=excluded.facts_json, chapter_content_hash=excluded.chapter_content_hash`,
  );
  const newBoundsList = chapterBlockBounds(input.newBlocks, input.newChapters);
  const oldMetaByChapter = new Map<
    number,
    { ch: DeconCarryoverChapter; firstPara: number | null }
  >();
  if (input.oldChapters && input.oldBlocks) {
    const oldBounds = chapterBlockBounds(input.oldBlocks, input.oldChapters);
    for (let i = 0; i < input.oldChapters.length; i += 1)
      oldMetaByChapter.set(input.oldChapters[i].index, {
        ch: input.oldChapters[i],
        firstPara: oldBounds[i]?.first ?? null,
      });
  }
  db.transaction(() => {
    for (let i = 0; i < input.newChapters.length; i += 1) {
      const ch = input.newChapters[i];
      if (existingStmt.get(input.materialRef, input.newDerivedHash, ch.index) !== undefined)
        continue;
      const chHash = computeChapterContentHash(input.newDerived.slice(ch.charStart, ch.charEnd));
      const candidates = (
        input.oldDerivedHash !== undefined && input.oldDerivedHash !== input.newDerivedHash
          ? lookupExactStmt.all(input.materialRef, chHash, input.oldDerivedHash)
          : lookupAnyStmt.all(input.materialRef, chHash, input.newDerivedHash)
      ) as CarryoverFactsSqlRow[];
      if (candidates.length === 0) continue;
      let carried = false;
      const newBounds = newBoundsList[i] ?? null;
      for (const row of candidates) {
        let parsed: DeconChapterFacts;
        try {
          parsed = deconChapterFactsSchema.parse({
            materialRef: row.material_ref,
            derivedHash: row.derived_hash,
            chapterIndex: row.chapter_index,
            facts: JSON.parse(row.facts_json),
          });
        } catch {
          continue;
        }
        const oldMeta = oldMetaByChapter.get(row.chapter_index);
        const shifted = oldMeta
          ? shiftFacts(
              parsed.facts,
              ch.charStart - oldMeta.ch.charStart,
              oldMeta.firstPara !== null && newBounds !== null
                ? newBounds.first - oldMeta.firstPara
                : 0,
              ch,
              input.newDerived,
              input.newBlocks,
              input.oldDerived,
            )
          : inferAndShiftFactsInChapter(
              parsed.facts,
              ch,
              newBounds,
              input.newDerived,
              input.newBlocks,
            );
        if (shifted === null) continue;
        insertStmt.run(
          input.materialRef,
          input.newDerivedHash,
          ch.index,
          JSON.stringify(shifted),
          chHash,
        );
        carriedChapters.push(ch.index);
        carried = true;
        break;
      }
      if (!carried) skippedChapters.push(ch.index);
    }
  })();
  return { carriedChapters, skippedChapters };
}

/** Reset targeted (or all) skipped_error pass_state rows back to pending for retry. */
export function resetSkippedDeconPassStates(
  jobId: string,
  units: ReadonlyArray<{ pass: string; unit: string }> | 'all',
  updatedAt: string = new Date().toISOString(),
): Array<{ pass: string; unit: string }> {
  const db = getDb();
  const reset: Array<{ pass: string; unit: string }> = [];
  db.transaction(() => {
    if (units === 'all') {
      const rows = db
        .prepare(
          "SELECT pass, unit FROM closure_decon_pass_state WHERE job_id=? AND status='skipped_error' ORDER BY pass ASC, unit ASC",
        )
        .all(jobId) as Array<{ pass: string; unit: string }>;
      if (rows.length === 0) return;
      db.prepare(
        "UPDATE closure_decon_pass_state SET status='pending', output_ref=NULL, output_hash=NULL, error_kind=NULL, error_note=NULL, updated_at=? WHERE job_id=? AND status='skipped_error'",
      ).run(updatedAt, jobId);
      reset.push(...rows);
      return;
    }
    const stmt = db.prepare(
      "UPDATE closure_decon_pass_state SET status='pending', output_ref=NULL, output_hash=NULL, error_kind=NULL, error_note=NULL, updated_at=? WHERE job_id=? AND pass=? AND unit=? AND status='skipped_error'",
    );
    for (const item of units) {
      if (stmt.run(updatedAt, jobId, item.pass, item.unit).changes > 0)
        reset.push({ pass: item.pass, unit: item.unit });
    }
  })();
  return reset;
}

/** Force-mark a specific pass×unit as skipped_error so the pipeline can bypass a blocking failure. */
export function markDeconPassStateForceSkipped(
  jobId: string,
  unit: { pass: string; unit: string; note?: string },
  updatedAt: string = new Date().toISOString(),
): boolean {
  if (!deconPassSchema.safeParse(unit.pass).success || !unit.unit.trim()) return false;
  getDb()
    .prepare(
      `INSERT INTO closure_decon_pass_state (job_id, pass, unit, status, output_ref, output_hash, error_kind, error_note, updated_at)
       VALUES (?,?,?,'skipped_error',NULL,NULL,NULL,?,?)
       ON CONFLICT(job_id, pass, unit) DO UPDATE SET
         status='skipped_error', output_ref=NULL, output_hash=NULL, error_note=excluded.error_note, updated_at=excluded.updated_at`,
    )
    .run(jobId, unit.pass, unit.unit, unit.note?.trim() || 'force-skipped', updatedAt);
  return true;
}

/** List all skipped_error pass_state rows for a job. */
export function listSkippedDeconPassStates(jobId: string): DeconPassState[] {
  const rows = getDb()
    .prepare(
      "SELECT * FROM closure_decon_pass_state WHERE job_id=? AND status='skipped_error' ORDER BY pass ASC, unit ASC",
    )
    .all(jobId) as PassStateSqlRow[];
  return rows.flatMap((r) => {
    try {
      return [
        deconPassStateSchema.parse({
          jobId: r.job_id,
          pass: r.pass,
          unit: r.unit,
          status: r.status,
          outputRef: r.output_ref,
          outputHash: r.output_hash,
          ...(r.error_kind ? { errorKind: r.error_kind } : {}),
          ...(r.error_note ? { errorNote: r.error_note } : {}),
          updatedAt: r.updated_at,
        }),
      ];
    } catch (err) {
      getLogger().warn(
        { table: 'closure_decon_pass_state', jobId: r.job_id, err },
        'closure-decon: malformed skipped row',
      );
      return [];
    }
  });
}
