import {
  isAdultOnlyAssetCard,
  type CardSchemaSpec,
  type CharacterAddressEntry,
  type CharacterNamingProfile,
  type CharacterNamingTier,
} from '@closure/shared-contracts';

/** Hover dwell before opening character lore card (prevents accidental popups while sweeping cursor). */
export const CHARACTER_LORE_HOVER_DELAY_MS = 260;

/** Grace window allowing the cursor to bridge from hovered prose text onto the floating lore card. */
export const CHARACTER_LORE_CLOSE_GRACE_MS = 160;

export interface CharacterLoreHiddenMasquerade {
  codename: string;
  status: 'tightly_hidden' | 'suspected_tension' | 'revealed' | 'feigned_death_retired';
  layer: 'surface_mundane' | 'mid_alias' | 'hidden_mastermind';
  publicMask?: string;
}

export interface CharacterLoreCognitionOverlay {
  knownFacts?: string[];
  blindspots?: string[];
  subtextTension?: string;
}

export interface CharacterLoreEntry {
  cardId: string;
  name: string;
  aliases: string[];
  terms: string[];
  tier?: CharacterNamingTier;
  namingProfile?: CharacterNamingProfile;
  summary?: string;
  occupation?: string;
  faction?: string;
  hiddenMasquerades: CharacterLoreHiddenMasquerade[];
  cognition?: CharacterLoreCognitionOverlay;
}

export interface CharacterLoreTermBinding {
  term: string;
  lowerTerm: string;
  isAsciiWord: boolean;
  isHiddenMasqueradeTerm: boolean;
  entry: CharacterLoreEntry;
}

export interface CharacterLoreIndex {
  entries: CharacterLoreEntry[];
  bindings: CharacterLoreTermBinding[];
}

export interface CharacterLoreHit {
  entry: CharacterLoreEntry;
  matchedTerm: string;
  matchedHiddenMasquerade: boolean;
}

const ASCII_WORD_RE = /^[A-Za-z0-9][A-Za-z0-9'_-]*$/;
const ASCII_WORD_CHAR_RE = /[A-Za-z0-9_]/;
const VALID_TIERS = new Set<string>(['S', 'A', 'B', 'C']);

function cleanStr(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cleanStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const val = cleanStr(item);
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

function extractNamingProfile(raw: unknown): CharacterNamingProfile | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: CharacterNamingProfile = {};
  if (typeof rec.tier === 'string' && VALID_TIERS.has(rec.tier)) {
    out.tier = rec.tier as CharacterNamingTier;
  }
  const paradigm = cleanStr(rec.paradigm);
  if (paradigm) out.paradigm = paradigm;
  const cultureLock = cleanStr(rec.cultureLock);
  if (cultureLock) out.cultureLock = cultureLock;
  const originLanguageName = cleanStr(rec.originLanguageName);
  if (originLanguageName) out.originLanguageName = originLanguageName;
  const etymology = cleanStr(rec.etymology);
  if (etymology) out.etymology = etymology;
  const phoneticNote = cleanStr(rec.phoneticNote);
  if (phoneticNote) out.phoneticNote = phoneticNote;
  const destinyAnchor = cleanStr(rec.destinyAnchor);
  if (destinyAnchor) out.destinyAnchor = destinyAnchor;
  const closedSetName = cleanStr(rec.closedSetName);
  if (closedSetName) out.closedSetName = closedSetName;
  const closedSetSeat = cleanStr(rec.closedSetSeat);
  if (closedSetSeat) out.closedSetSeat = closedSetSeat;
  const deprecatedNames = cleanStringArray(rec.deprecatedNames);
  if (deprecatedNames.length > 0) out.deprecatedNames = deprecatedNames;
  const derivedTerms = cleanStringArray(rec.derivedTerms);
  if (derivedTerms.length > 0) out.derivedTerms = derivedTerms;
  if (Array.isArray(rec.addressMatrix)) {
    const matrix: CharacterAddressEntry[] = [];
    for (const item of rec.addressMatrix) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const m = item as Record<string, unknown>;
      const speakerLabel = cleanStr(m.speakerLabel);
      const address = cleanStr(m.address);
      if (!speakerLabel || !address) continue;
      const speakerId = cleanStr(m.speakerId);
      const context = cleanStr(m.context);
      matrix.push({
        ...(speakerId ? { speakerId } : {}),
        speakerLabel,
        address,
        ...(context ? { context } : {}),
      });
    }
    if (matrix.length > 0) out.addressMatrix = matrix;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function extractHiddenMasquerades(raw: unknown): {
  hidden: CharacterLoreHiddenMasquerade[];
  hiddenTerms: string[];
  publicTerms: string[];
} {
  if (!Array.isArray(raw)) return { hidden: [], hiddenTerms: [], publicTerms: [] };
  const hidden: CharacterLoreHiddenMasquerade[] = [];
  const hiddenTerms: string[] = [];
  const publicTerms: string[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const codename = cleanStr(rec.codename);
    if (!codename) continue;
    const rawStatus = rec.status;
    const status: CharacterLoreHiddenMasquerade['status'] =
      rawStatus === 'suspected_tension' || rawStatus === 'suspected'
        ? 'suspected_tension'
        : rawStatus === 'revealed' || rawStatus === 'exposed'
          ? 'revealed'
          : rawStatus === 'feigned_death_retired'
            ? 'feigned_death_retired'
            : 'tightly_hidden';
    const rawLayer = rec.layer;
    const layer: CharacterLoreHiddenMasquerade['layer'] =
      rawLayer === 'surface_mundane' || rawLayer === 'hidden_mastermind' ? rawLayer : 'mid_alias';
    const publicMask = cleanStr(rec.publicMask);
    const isHidden =
      status === 'tightly_hidden' ||
      status === 'suspected_tension' ||
      (layer === 'hidden_mastermind' && status !== 'revealed');
    if (isHidden) {
      hidden.push({
        codename,
        status,
        layer,
        ...(publicMask ? { publicMask } : {}),
      });
      if (codename.length >= 2) hiddenTerms.push(codename);
    } else if (codename.length >= 2) {
      publicTerms.push(codename);
    }
  }
  return { hidden, hiddenTerms, publicTerms };
}

export interface BuildCharacterLoreIndexOptions {
  /**
   * Authoritative dual-track gate (Fail-Closed: defaults to `false`).
   * When `false`, adult-only / R18 character cards are strictly excluded so
   * all-ages / sandbox prose never surfaces hidden adult character lore.
   */
  allowAdult?: boolean;
  /** Optional project custom card schema for adult custom category checks. */
  cardSchema?: CardSchemaSpec | null;
  /** Optional chapter-scoped character cognition blindspots and subtext tension. */
  cognitionByCardId?: Readonly<Record<string, CharacterLoreCognitionOverlay>>;
}

/**
 * Builds an immutable character-name lookup index from `creativeFields.asset_cards`.
 *
 * Performance & safety invariants:
 * - Called strictly inside `useMemo([rawAssetCards, allowAdult])` (never per keystroke).
 * - Fail-Closed dual-track gate: excludes adult-only character cards unless `allowAdult === true`.
 * - Hidden masquerade codenames strictly take precedence over `basics.aliases` / `identity.aliases`
 *   (only excluding the public primary `name`), preventing anti-spoiler suppression or fallback leaks.
 * - Excludes single-character names/aliases (`term.length < 2`) to avoid false triggers.
 * - Sorts bindings globally by term length descending so longer names always win.
 */
export function buildCharacterLoreIndex(
  rawAssetCards: unknown,
  options?: BuildCharacterLoreIndexOptions,
): CharacterLoreIndex {
  if (!Array.isArray(rawAssetCards) || rawAssetCards.length === 0) {
    return { entries: [], bindings: [] };
  }

  const allowAdult = options?.allowAdult === true;
  const cardSchema = options?.cardSchema ?? null;
  const entries: CharacterLoreEntry[] = [];
  const bindings: CharacterLoreTermBinding[] = [];

  for (const rawCard of rawAssetCards) {
    if (!rawCard || typeof rawCard !== 'object' || Array.isArray(rawCard)) continue;
    const card = rawCard as Record<string, unknown>;
    if (card.type !== 'character') continue;
    if (!allowAdult && isAdultOnlyAssetCard(card, cardSchema)) continue;
    const cardId = cleanStr(card.id);
    const name = cleanStr(card.name);
    if (!cardId || !name) continue;

    const basics =
      card.basics && typeof card.basics === 'object' && !Array.isArray(card.basics)
        ? (card.basics as Record<string, unknown>)
        : null;
    const identity =
      card.identity && typeof card.identity === 'object' && !Array.isArray(card.identity)
        ? (card.identity as Record<string, unknown>)
        : null;

    const namingProfile = extractNamingProfile(card.namingProfile);
    const fallbackTier =
      typeof card.characterTier === 'string' && VALID_TIERS.has(card.characterTier)
        ? (card.characterTier as CharacterNamingTier)
        : undefined;
    const tier = namingProfile?.tier ?? fallbackTier;

    const {
      hidden: hiddenMasquerades,
      hiddenTerms,
      publicTerms,
    } = extractHiddenMasquerades(card.masqueradeIdentities);

    const lowerName = name.toLocaleLowerCase();
    const hiddenCodenameLowerSet = new Set(
      hiddenMasquerades
        .map((m) => m.codename.toLocaleLowerCase())
        .filter((lower) => lower !== lowerName),
    );
    const hiddenTermSet = new Set(
      hiddenTerms.filter((t) => t.length >= 2 && t.toLocaleLowerCase() !== lowerName),
    );
    const hiddenTermLowerSet = new Set(Array.from(hiddenTermSet, (t) => t.toLocaleLowerCase()));

    const rawAliases = [
      ...cleanStringArray(basics?.aliases),
      ...cleanStringArray(identity?.aliases),
    ];
    const aliases = Array.from(new Set(rawAliases)).filter(
      (a) => a !== name && !hiddenCodenameLowerSet.has(a.toLocaleLowerCase()),
    );

    const publicCandidateTerms = Array.from(
      new Set(
        [name, ...aliases, ...publicTerms].filter(
          (t) => t.length >= 2 && !hiddenTermLowerSet.has(t.toLocaleLowerCase()),
        ),
      ),
    );
    const allTerms = Array.from(new Set([...publicCandidateTerms, ...hiddenTermSet])).sort(
      (a, b) => b.length - a.length,
    );

    if (allTerms.length === 0) continue;

    const summary = cleanStr(card.summary);
    const occupation = cleanStr(basics?.occupation);
    const faction = cleanStr(basics?.faction);

    const rawCognition =
      options?.cognitionByCardId && Object.hasOwn(options.cognitionByCardId, cardId)
        ? options.cognitionByCardId[cardId]
        : undefined;
    const knownFacts = rawCognition ? cleanStringArray(rawCognition.knownFacts) : [];
    const blindspots = rawCognition ? cleanStringArray(rawCognition.blindspots) : [];
    const subtextTension = rawCognition ? cleanStr(rawCognition.subtextTension) : undefined;
    const cognition: CharacterLoreCognitionOverlay | undefined =
      knownFacts.length > 0 || blindspots.length > 0 || subtextTension
        ? {
            ...(knownFacts.length > 0 ? { knownFacts } : {}),
            ...(blindspots.length > 0 ? { blindspots } : {}),
            ...(subtextTension ? { subtextTension } : {}),
          }
        : undefined;

    const entry: CharacterLoreEntry = {
      cardId,
      name,
      aliases,
      terms: allTerms,
      ...(tier ? { tier } : {}),
      ...(namingProfile ? { namingProfile } : {}),
      ...(summary ? { summary } : {}),
      ...(occupation ? { occupation } : {}),
      ...(faction ? { faction } : {}),
      hiddenMasquerades,
      ...(cognition ? { cognition } : {}),
    };

    entries.push(entry);

    for (const term of allTerms) {
      const lowerTerm = term.toLocaleLowerCase();
      bindings.push({
        term,
        lowerTerm,
        isAsciiWord: ASCII_WORD_RE.test(term),
        isHiddenMasqueradeTerm: hiddenTermLowerSet.has(lowerTerm),
        entry,
      });
    }
  }

  bindings.sort((a, b) => b.term.length - a.term.length);
  return { entries, bindings };
}

function hasAsciiWordBoundaries(text: string, start: number, end: number): boolean {
  if (start > 0 && ASCII_WORD_CHAR_RE.test(text[start - 1]!)) return false;
  if (end < text.length && ASCII_WORD_CHAR_RE.test(text[end]!)) return false;
  return true;
}

/**
 * Resolves the longest matching character binding spanning `offset` inside a single text node.
 */
export function findCharacterLoreAtOffset(
  text: string,
  offset: number,
  index: CharacterLoreIndex,
): CharacterLoreHit | null {
  if (!text || index.bindings.length === 0) return null;
  if (offset < 0 || offset > text.length) return null;

  const lowerText = text.toLocaleLowerCase();
  for (const binding of index.bindings) {
    const len = binding.lowerTerm.length;
    if (len > lowerText.length) continue;

    // Limit scan window around `offset` to O(termLen) instead of scanning huge paragraphs.
    const windowStart = Math.max(0, offset - len);
    const windowEnd = Math.min(lowerText.length, offset + len);
    let searchFrom = windowStart;
    while (searchFrom <= windowEnd - len) {
      const hitIdx = lowerText.indexOf(binding.lowerTerm, searchFrom);
      if (hitIdx < 0 || hitIdx > offset) break;
      const hitEnd = hitIdx + len;
      if (
        offset >= hitIdx &&
        offset <= hitEnd &&
        (!binding.isAsciiWord || hasAsciiWordBoundaries(text, hitIdx, hitEnd))
      ) {
        return {
          entry: binding.entry,
          matchedTerm: binding.term,
          matchedHiddenMasquerade: binding.isHiddenMasqueradeTerm,
        };
      }
      searchFrom = hitIdx + 1;
    }
  }
  return null;
}

/**
 * Resolves a hovered character name directly from the text node under the pointer.
 * Zero full-document scans; cleanly falls back to element text in jsdom test environments.
 */
export function findCharacterLoreAtPointer(
  clientX: number,
  clientY: number,
  target: EventTarget | null,
  index: CharacterLoreIndex,
): CharacterLoreHit | null {
  if (index.bindings.length === 0 || typeof document === 'undefined') return null;

  let text: string | null = null;
  let offset: number | null = null;

  const docAny = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  if (typeof docAny.caretPositionFromPoint === 'function') {
    const pos = docAny.caretPositionFromPoint(clientX, clientY);
    if (pos?.offsetNode && pos.offsetNode.nodeType === Node.TEXT_NODE) {
      text = pos.offsetNode.textContent ?? '';
      offset = pos.offset;
    }
  } else if (typeof docAny.caretRangeFromPoint === 'function') {
    const range = docAny.caretRangeFromPoint(clientX, clientY);
    if (range?.startContainer && range.startContainer.nodeType === Node.TEXT_NODE) {
      text = range.startContainer.textContent ?? '';
      offset = range.startOffset;
    }
  }

  if (text !== null && offset !== null) {
    return findCharacterLoreAtOffset(text, offset, index);
  }

  // Fallback for environments without caretRangeFromPoint / caretPositionFromPoint (e.g. jsdom).
  if (target instanceof HTMLElement) {
    const targetText = target.textContent ?? '';
    if (!targetText) return null;
    const explicitOffset = target.dataset?.loreOffset;
    if (explicitOffset !== undefined) {
      const parsed = Number(explicitOffset);
      if (Number.isFinite(parsed)) {
        return findCharacterLoreAtOffset(targetText, parsed, index);
      }
    }
    const lowerTarget = targetText.toLocaleLowerCase();
    for (const binding of index.bindings) {
      const idx = lowerTarget.indexOf(binding.lowerTerm);
      if (idx < 0) continue;
      if (
        !binding.isAsciiWord ||
        hasAsciiWordBoundaries(targetText, idx, idx + binding.lowerTerm.length)
      ) {
        return {
          entry: binding.entry,
          matchedTerm: binding.term,
          matchedHiddenMasquerade: binding.isHiddenMasqueradeTerm,
        };
      }
    }
  }

  return null;
}

export function computeLoreTooltipPosition(
  anchorX: number,
  anchorY: number,
  viewportWidth: number,
  viewportHeight: number,
  cardWidth = 340,
  cardHeight = 260,
): { left: number; top: number; placement: 'below' | 'above' } {
  const margin = 12;
  const maxLeft = Math.max(margin, viewportWidth - cardWidth - margin);
  const left = Math.max(margin, Math.min(anchorX + 10, maxLeft));

  const belowTop = anchorY + 14;
  if (belowTop + cardHeight <= viewportHeight - margin || anchorY - cardHeight - 14 < margin) {
    const clampedTop = Math.max(
      margin,
      Math.min(belowTop, Math.max(margin, viewportHeight - cardHeight - margin)),
    );
    return { left, top: clampedTop, placement: 'below' };
  }
  const aboveTop = Math.max(margin, anchorY - cardHeight - 14);
  return { left, top: aboveTop, placement: 'above' };
}
