import { isAdultOnlyAssetCard, type CardSchemaSpec } from '@closure/shared-contracts';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';

export const DEFAULT_PROP_STALE_CHAPTER_GAP = 8;

export type PropCustodySignalKind = 'custody_split' | 'stale_appearance';

export interface PropCustodyChapterRef {
  order: number;
  title?: string;
  summary?: string;
  body?: string;
  mentionedIds?: readonly string[];
  mentionedNames?: readonly string[];
}

export interface PropCustodyAlertItem {
  id: string;
  kind: PropCustodySignalKind;
  propId: string;
  propName: string;
  ownerId?: string;
  ownerLabel?: string;
  holderId?: string;
  holderLabel?: string;
  lastMentionChapterOrder?: number;
  chapterGap?: number;
  neverMentioned?: boolean;
}

const isAdultFlag = (v: unknown): boolean =>
  v === 'adult_native_r18' || v === 'dual_track_hybrid' || v === 'r18';

/** Mirrors `resolveSettingAdultUnlocked` (Fail-Closed: defaults to `false`). */
export function resolveRadarAllowAdult(input: {
  project: unknown;
  writingRulesProfile?: string | null;
}): boolean {
  const profile =
    typeof input.writingRulesProfile === 'string'
      ? input.writingRulesProfile.trim().toLowerCase()
      : '';
  // Fail-Closed: 00000 sandbox showcase and explicit public_serialized always block adult cards.
  if (isSandboxShowcaseMeta(input.project) || profile === 'public_serialized') return false;
  if (isAdultFlag(profile)) return true;
  if (!input.project || typeof input.project !== 'object') return false;
  const proj = input.project as {
    projectContentMode?: unknown;
    contentMode?: unknown;
    contentRating?: { mode?: unknown; r18?: unknown };
    ratingMode?: unknown;
  };
  return (
    isAdultFlag(proj.projectContentMode ?? proj.contentMode) ||
    Boolean(proj.contentRating?.r18) ||
    isAdultFlag(proj.contentRating?.mode ?? proj.ratingMode)
  );
}

const normRef = (raw: unknown): string => (typeof raw === 'string' ? raw.trim().toLowerCase() : '');
const trimStr = (raw: unknown): string => (typeof raw === 'string' ? raw.trim() : '');
const readStrList = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.map(trimStr).filter(Boolean) : [];

function isPropMentioned(
  chapter: PropCustodyChapterRef,
  propId: string,
  terms: readonly string[],
): boolean {
  const normId = normRef(propId);
  if (normId && chapter.mentionedIds?.some((m) => normRef(m) === normId)) return true;
  if (chapter.mentionedNames) {
    const names = new Set(chapter.mentionedNames.map(normRef).filter(Boolean));
    if (terms.some((term) => names.has(term))) return true;
  }
  const haystack = `${chapter.title ?? ''}\n${chapter.summary ?? ''}\n${chapter.body ?? ''}`
    .trim()
    .toLowerCase();
  if (!haystack) return false;
  return (
    terms.some((t) => haystack.includes(t)) || (normId.length >= 3 && haystack.includes(normId))
  );
}

export function scanPropCustodyAlerts(input: {
  assetCards: unknown;
  chapters: readonly PropCustodyChapterRef[];
  allowAdult: boolean;
  cardSchema?: CardSchemaSpec | null;
  staleChapterGap?: number;
}): PropCustodyAlertItem[] {
  if (!Array.isArray(input.assetCards) || input.assetCards.length === 0) return [];
  const gapThreshold =
    typeof input.staleChapterGap === 'number' &&
    Number.isFinite(input.staleChapterGap) &&
    input.staleChapterGap > 0
      ? Math.floor(input.staleChapterGap)
      : DEFAULT_PROP_STALE_CHAPTER_GAP;

  // Dual-track conservation: strip all adult cards before resolving names or prop alerts.
  const visibleCards = input.assetCards.filter(
    (raw): raw is Record<string, unknown> =>
      Boolean(raw && typeof raw === 'object' && !Array.isArray(raw)) &&
      (input.allowAdult || !isAdultOnlyAssetCard(raw, input.cardSchema)),
  );

  const charById = new Map<string, { id: string; name: string }>();
  const charByName = new Map<string, { id: string; name: string }>();
  for (const card of visibleCards) {
    if (card.type !== 'character') continue;
    const id = trimStr(card.id);
    const name = trimStr(card.name);
    if (!id || !name) continue;
    const entry = { id, name };
    charById.set(id.toLowerCase(), entry);
    charByName.set(name.toLowerCase(), entry);
  }

  const resolvePerson = (rawRef: string): { key: string; label: string } => {
    const low = rawRef.toLowerCase();
    const matched = charById.get(low) ?? charByName.get(low);
    return matched
      ? { key: `id:${matched.id.toLowerCase()}`, label: matched.name }
      : { key: `txt:${low}`, label: rawRef };
  };

  const validChapters = input.chapters.filter((ch) => Number.isFinite(ch.order));
  const horizonOrder = validChapters.length ? Math.max(...validChapters.map((c) => c.order)) : null;

  const alerts: PropCustodyAlertItem[] = [];
  for (const card of visibleCards) {
    if (card.type !== 'prop') continue;
    const propId = trimStr(card.id);
    if (!propId) continue;
    const propName = trimStr(card.name) || propId;
    const basics =
      card.basics && typeof card.basics === 'object' && !Array.isArray(card.basics)
        ? (card.basics as Record<string, unknown>)
        : {};
    const ownerId = trimStr(basics.ownerId);
    const holderId = trimStr(basics.holderId);

    if (ownerId && holderId) {
      const owner = resolvePerson(ownerId);
      const holder = resolvePerson(holderId);
      if (owner.key !== holder.key) {
        alerts.push({
          id: `split:${propId}`,
          kind: 'custody_split',
          propId,
          propName,
          ownerId,
          ownerLabel: owner.label,
          holderId,
          holderLabel: holder.label,
        });
      }
    }

    const isKeyProp = Boolean(ownerId || holderId || card.tier === 'core');
    if (!isKeyProp || horizonOrder === null || validChapters.length === 0) continue;
    const terms = [propName, ...readStrList(basics.aliases)]
      .map(normRef)
      .filter((t) => t.length >= 2);
    let lastMentionOrder: number | undefined;
    for (const ch of validChapters) {
      if (
        isPropMentioned(ch, propId, terms) &&
        (lastMentionOrder === undefined || ch.order > lastMentionOrder)
      ) {
        lastMentionOrder = ch.order;
      }
    }
    const chapterGap =
      lastMentionOrder !== undefined
        ? Math.max(0, horizonOrder - lastMentionOrder)
        : Math.max(horizonOrder, validChapters.length);
    if (chapterGap >= gapThreshold) {
      alerts.push({
        id: `stale:${propId}`,
        kind: 'stale_appearance',
        propId,
        propName,
        chapterGap,
        ...(lastMentionOrder !== undefined
          ? { lastMentionChapterOrder: lastMentionOrder }
          : { neverMentioned: true }),
      });
    }
  }

  return alerts.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'custody_split' ? -1 : 1;
    const gapDiff = (b.chapterGap ?? 0) - (a.chapterGap ?? 0);
    return gapDiff !== 0 ? gapDiff : a.propName.localeCompare(b.propName);
  });
}
