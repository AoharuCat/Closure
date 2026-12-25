import { craftCardSchema, type CraftCard, type CraftTeaching } from '@closure/shared-contracts';
import { getDb } from './index';
import { normalizeCraftRatingScope } from './craftMd';

export interface CraftCardSqlRow {
  card_id: string;
  category: string;
  term_id: string;
  title: string;
  claim_json: string;
  tags_json: string;
  teachings_json: string;
  dispute: number;
  status: string;
  reject_reason: string | null;
  confidence: number;
  claim_model: string | null;
  claim_dim: number | null;
  rating_scope?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CraftCardRow {
  card: CraftCard;
  claimModel: string | null;
  claimDim: number | null;
  ratingScope: 'general' | 'adult_only';
}

export const CRAFT_CARD_COLS =
  'card_id, category, term_id, title, claim_json, tags_json, teachings_json, dispute, status, reject_reason, confidence, claim_model, claim_dim, rating_scope, created_at, updated_at';

export function rowToCraftCardRow(r: CraftCardSqlRow): CraftCardRow | null {
  try {
    const card = craftCardSchema.parse({
      cardId: r.card_id,
      category: r.category,
      termId: r.term_id,
      title: r.title,
      claim: JSON.parse(r.claim_json),
      tags: JSON.parse(r.tags_json),
      teachings: JSON.parse(r.teachings_json),
      dispute: r.dispute === 1,
      status: r.status,
      rejectReason: r.reject_reason,
      confidence: r.confidence,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    });
    return {
      card,
      claimModel: r.claim_model,
      claimDim: r.claim_dim,
      ratingScope: normalizeCraftRatingScope(r.rating_scope),
    };
  } catch {
    return null;
  }
}

export function getCraftCard(cardId: string): CraftCard | null {
  const row = getDb()
    .prepare(`SELECT ${CRAFT_CARD_COLS} FROM closure_craft_card WHERE card_id=?`)
    .get(cardId) as CraftCardSqlRow | undefined;
  return row === undefined ? null : (rowToCraftCardRow(row)?.card ?? null);
}

export function getCraftCardRow(cardId: string): CraftCardRow | null {
  const row = getDb()
    .prepare(`SELECT ${CRAFT_CARD_COLS} FROM closure_craft_card WHERE card_id=?`)
    .get(cardId) as CraftCardSqlRow | undefined;
  return row === undefined ? null : rowToCraftCardRow(row);
}

let craftCardEntryRewriter: ((cardId: string) => boolean) | null = null;

/**
 * Registers the entry-row rewriter implemented by `closureCraftCardRepository.ts`
 * so `markCraftTeachingsStaleByMaterial` can live in this lower leaf without creating
 * a `materialIndexer <-> closureCraftCardRepository` cycle.
 */
export function registerCraftCardEntryRewriter(fn: ((cardId: string) => boolean) | null): void {
  craftCardEntryRewriter = fn;
}

function escapeCraftLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Marks every teaching referencing `materialId` as `stale=true` (moved from
 * `closureCraftCardRepository.ts` to break the intra-`db/` 3-node import cycle).
 */
export function markCraftTeachingsStaleByMaterial(materialId: string): number {
  const db = getDb();
  const rows = db
    .prepare(
      "SELECT card_id, teachings_json FROM closure_craft_card WHERE teachings_json LIKE ? ESCAPE '\\'",
    )
    .all(`%${escapeCraftLike(materialId)}%`) as Array<{
    card_id: string;
    teachings_json: string;
  }>;
  const update = db.prepare(
    'UPDATE closure_craft_card SET teachings_json=?, updated_at=? WHERE card_id=?',
  );
  let touched = 0;
  db.transaction(() => {
    for (const r of rows) {
      try {
        const teachings = JSON.parse(r.teachings_json) as CraftTeaching[];
        if (!Array.isArray(teachings)) continue;
        let changed = false;
        const next = teachings.map((t) => {
          if (
            t !== null &&
            typeof t === 'object' &&
            t.materialId === materialId &&
            t.stale !== true
          ) {
            changed = true;
            return { ...t, stale: true };
          }
          return t;
        });
        if (!changed) continue;
        update.run(JSON.stringify(next), new Date().toISOString(), r.card_id);
        if (next.some((t) => t?.evidenceKind === 'media')) craftCardEntryRewriter?.(r.card_id);
        touched += 1;
      } catch {
        // tolerant row convention: skip malformed JSON rows
      }
    }
  })();
  return touched;
}
