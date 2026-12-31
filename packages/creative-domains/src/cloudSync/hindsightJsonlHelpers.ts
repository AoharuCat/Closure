import type Database from 'better-sqlite3';
import {
  detectConservativeRatingScope,
  HINDSIGHT_DOMAINS,
  type HindsightDomain,
  type HindsightMentalModelKey,
  type HindsightRatingScope,
} from '@closure/shared-contracts';
import type {
  HsDirectiveRow,
  HsMemoryLinkRow,
  HsMemoryUnitRow,
} from '@closure/storage-engine/runtime/hindsight/store';

export interface HsRetractedFingerprintRow {
  readonly fingerprint: string;
  readonly source_unit_id: string | null;
  readonly reason: string | null;
  readonly created_at_ms: number;
}

export type HindsightJsonlRecord =
  | { readonly format_version?: number; readonly type: 'unit'; readonly data: HsMemoryUnitRow }
  | { readonly format_version?: number; readonly type: 'link'; readonly data: HsMemoryLinkRow }
  | { readonly format_version?: number; readonly type: 'directive'; readonly data: HsDirectiveRow }
  | {
      readonly format_version?: number;
      readonly type: 'retracted';
      readonly data: HsRetractedFingerprintRow;
    };

export interface HindsightSyncRatingOptions {
  readonly allowAdult?: boolean;
}

export const HINDSIGHT_JSONL_FORMAT_VERSION = 2 as const;

const KNOWN_HINDSIGHT_DOMAINS: ReadonlySet<string> = new Set(HINDSIGHT_DOMAINS);

export const ALL_HINDSIGHT_MENTAL_MODEL_KEYS: readonly HindsightMentalModelKey[] = Object.freeze([
  'prose_charter',
  'narrative_craft_charter',
  'character_voice_charter',
  'craft_evolution_ledger',
]);

/** Maps unknown cross-version domains to `'narrative_craft'` to avoid old CHECK failures. */
export function normalizeHindsightDomain(domain: unknown): HindsightDomain {
  return typeof domain === 'string' && KNOWN_HINDSIGHT_DOMAINS.has(domain)
    ? (domain as HindsightDomain)
    : 'narrative_craft';
}

function upgradeRatingScope(
  a: HindsightRatingScope,
  b: HindsightRatingScope,
): HindsightRatingScope {
  return a === 'adult_only' || b === 'adult_only' ? 'adult_only' : 'general';
}

export function mergeMemoryUnit(a: HsMemoryUnitRow, b: HsMemoryUnitRow): HsMemoryUnitRow {
  const ratingScope = upgradeRatingScope(a.rating_scope, b.rating_scope);
  const locked = a.locked === 1 || b.locked === 1 ? 1 : 0;
  let winner: HsMemoryUnitRow;
  if (a.status === 'retracted' && b.status !== 'retracted') winner = a;
  else if (b.status === 'retracted' && a.status !== 'retracted') winner = b;
  else if (a.updated_at_ms !== b.updated_at_ms) winner = a.updated_at_ms > b.updated_at_ms ? a : b;
  else if (a.proof_count !== b.proof_count) winner = a.proof_count > b.proof_count ? a : b;
  else winner = a.content >= b.content ? a : b;
  return {
    ...winner,
    rating_scope: ratingScope,
    locked,
    proof_count: Math.max(a.proof_count, b.proof_count),
    created_at_ms: Math.min(a.created_at_ms, b.created_at_ms),
    updated_at_ms: Math.max(a.updated_at_ms, b.updated_at_ms),
  };
}

export function mergeDirective(a: HsDirectiveRow, b: HsDirectiveRow): HsDirectiveRow {
  const ratingScope = upgradeRatingScope(a.rating_scope, b.rating_scope);
  const locked = a.locked === 1 || b.locked === 1 ? 1 : 0;
  let winner: HsDirectiveRow;
  if (a.status === 'retracted' && b.status !== 'retracted') winner = a;
  else if (b.status === 'retracted' && a.status !== 'retracted') winner = b;
  else if (a.updated_at_ms !== b.updated_at_ms) winner = a.updated_at_ms > b.updated_at_ms ? a : b;
  else winner = a.content >= b.content ? a : b;
  return {
    ...winner,
    rating_scope: ratingScope,
    locked,
    priority: Math.max(a.priority, b.priority),
    created_at_ms: Math.min(a.created_at_ms, b.created_at_ms),
    updated_at_ms: Math.max(a.updated_at_ms, b.updated_at_ms),
  };
}

function readHindsightBankKind(db: Database.Database): 'project' | 'global' | null {
  try {
    const row = db.prepare('SELECT bank_kind FROM hs_meta WHERE singleton = 1 LIMIT 1').get() as
      | { bank_kind?: string }
      | undefined;
    if (row?.bank_kind === 'global' || row?.bank_kind === 'project') return row.bank_kind;
  } catch {
    /* table may not exist in synthetic unit test DBs */
  }
  return null;
}

export function resolveAllowAdultForDb(
  db: Database.Database,
  opts?: HindsightSyncRatingOptions,
): boolean {
  if (readHindsightBankKind(db) === 'global') return false;
  return opts?.allowAdult === true;
}

export function isAdultHindsightPayload(row: {
  readonly rating_scope: HindsightRatingScope;
  readonly canonical_key?: string | null;
  readonly content: string;
  readonly positive_replacement?: string | null;
  readonly pattern_signature?: string | null;
  readonly entity_refs_json?: string | null;
}): boolean {
  if (row.rating_scope === 'adult_only') return true;
  const text = [row.content, row.positive_replacement, row.pattern_signature, row.entity_refs_json]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join('\n');
  return (
    detectConservativeRatingScope({
      explicitScope: row.rating_scope,
      name: row.canonical_key ?? undefined,
      text,
    }) === 'adult_only'
  );
}
