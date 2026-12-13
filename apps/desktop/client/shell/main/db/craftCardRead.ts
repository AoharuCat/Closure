import { craftCardSchema, type CraftCard } from '@closure/shared-contracts';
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
