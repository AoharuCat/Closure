import { isPlainRecord } from '../../utils/pureHelpers';
import type { CardSchemaSpec } from '../card-schema';
import { preserveTypedLegacyFields } from '../legacy-fields';
import {
  type LockedCardMutationCheckResult,
  deleteValueAtDotPath,
  getValueAtDotPath,
  setValueAtDotPath,
} from './assetCardLockGuard';
import {
  assetCardSchema,
  type AssetCard,
  type AssetCardAction,
  type AssetCardAiSupplement,
  type AssetCardAiSupplementSource,
  type AssetCardLockScope,
  type AssetCardMutationActor,
} from './assetCardUnionSchema';

export interface ApplyAssetCardActionsOptions {
  actor?: AssetCardMutationActor;
  sourceChapterRef?: string;
  sourceChapterDisplayNumber?: string;
  now?: string;
  cardSchema?: CardSchemaSpec | null;
}

export interface BlockedAssetCardMutation {
  blocked: true;
  code: 'LOCKED_CARD_PROTECTED';
  op: AssetCardAction['op'];
  cardId: string;
  cardName: string;
  lockScope: AssetCardLockScope;
  blockedPaths: string[];
  reason: string;
}

export interface StrippedAssetCardMutation {
  cardId: string;
  cardName: string;
  lockScope: AssetCardLockScope;
  strippedPaths: string[];
  appliedPaths: string[];
}

export interface IgnoredAssetCardUnknownFields {
  cardId: string;
  cardName: string;
  ignoredPaths: string[];
}

export interface ApplyAssetCardActionsGuardResult {
  cards: AssetCard[];
  blocked: BlockedAssetCardMutation[];
  stripped: StrippedAssetCardMutation[];
  hasBlocked: boolean;
  ignoredUnknownFields?: IgnoredAssetCardUnknownFields[];
}

/** Collect non-schema paths stripped by Zod (excluding `legacyFields` and `undefined` values). */
export function collectAssetCardStrippedFields(
  raw: unknown,
  parsed: unknown,
  prefix = '',
): string[] {
  if (Array.isArray(raw) && Array.isArray(parsed)) {
    return raw.flatMap((v, i) =>
      collectAssetCardStrippedFields(v, parsed[i], prefix ? `${prefix}[${i}]` : `[${i}]`),
    );
  }
  if (!isPlainRecord(raw) || !isPlainRecord(parsed)) return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'legacyFields' || value === undefined) continue;
    const next = prefix ? `${prefix}.${key}` : key;
    if (key in parsed) out.push(...collectAssetCardStrippedFields(value, parsed[key], next));
    else out.push(next);
  }
  return out;
}

export function buildFieldUpdateAiSupplement(
  existingCard: AssetCard,
  appliedPaths: readonly string[],
  source: AssetCardAiSupplementSource,
  options: ApplyAssetCardActionsOptions,
  timestamp: string,
): AssetCardAiSupplement {
  const prevSup = existingCard.aiSupplement;
  const carryPending = Boolean(prevSup?.pendingReview && prevSup.kind === 'field_update');
  const chapterRef =
    options.sourceChapterRef ?? (carryPending ? prevSup?.sourceChapterRef : undefined);
  const chapterDisplay =
    options.sourceChapterDisplayNumber ??
    (carryPending ? prevSup?.sourceChapterDisplayNumber : undefined);
  if (prevSup?.pendingReview && prevSup.kind === 'new_card') {
    return {
      ...prevSup,
      pendingReview: true,
      kind: 'new_card',
      source: prevSup.source,
      ...(options.sourceChapterRef !== undefined
        ? { sourceChapterRef: options.sourceChapterRef }
        : {}),
      ...(options.sourceChapterDisplayNumber !== undefined
        ? { sourceChapterDisplayNumber: options.sourceChapterDisplayNumber }
        : {}),
      updatedAt: timestamp,
    };
  }

  const alreadyTracked = new Set<string>(carryPending ? (prevSup?.updatedPaths ?? []) : []);
  const previousSnapshot: Record<string, unknown> =
    carryPending && isPlainRecord(prevSup?.previousSnapshot)
      ? structuredClone(prevSup!.previousSnapshot!)
      : {};
  const mergedPaths = carryPending ? [...(prevSup?.updatedPaths ?? [])] : [];
  for (const path of appliedPaths) {
    if (alreadyTracked.has(path)) continue;
    alreadyTracked.add(path);
    mergedPaths.push(path);
    const oldVal = getValueAtDotPath(existingCard, path);
    if (oldVal !== undefined) previousSnapshot[path] = structuredClone(oldVal);
  }
  return {
    pendingReview: true,
    kind: 'field_update',
    source,
    ...(chapterRef !== undefined ? { sourceChapterRef: chapterRef } : {}),
    ...(chapterDisplay !== undefined ? { sourceChapterDisplayNumber: chapterDisplay } : {}),
    updatedPaths: mergedPaths,
    previousSnapshot,
    updatedAt: timestamp,
  };
}

export function revertCardAiSupplement(
  card: AssetCard,
): { kind: 'remove' } | { kind: 'replace'; card: AssetCard } {
  const sup = card.aiSupplement;
  if (!sup) {
    return { kind: 'replace', card };
  }
  if (sup.kind === 'new_card') {
    return { kind: 'remove' };
  }
  const clone = structuredClone(card) as unknown as Record<string, unknown>;
  const snapshot = isPlainRecord(sup.previousSnapshot) ? sup.previousSnapshot : {};
  const rootContainersInSnapshot = new Set<string>(
    Object.keys(snapshot).map((k) => k.split('.')[0]),
  );
  const pathsToRevert = new Set<string>([...(sup.updatedPaths ?? []), ...Object.keys(snapshot)]);
  for (const path of pathsToRevert) {
    if (Object.prototype.hasOwnProperty.call(snapshot, path) && snapshot[path] !== undefined) {
      setValueAtDotPath(clone, path, structuredClone(snapshot[path]));
    } else {
      deleteValueAtDotPath(clone, path, rootContainersInSnapshot);
    }
  }
  delete clone.aiSupplement;
  return {
    kind: 'replace',
    card: preserveTypedLegacyFields(clone, assetCardSchema) as AssetCard,
  };
}
