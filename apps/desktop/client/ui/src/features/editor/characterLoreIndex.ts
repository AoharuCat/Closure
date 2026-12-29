import type { CharacterNamingProfile, CharacterNamingTier } from '@closure/shared-contracts';
import type {
  CharacterLoreCognitionOverlay,
  CharacterLoreEntry,
  CharacterLoreHiddenMasquerade,
  CharacterLoreIndex,
  CharacterLoreTermBinding,
} from './characterLoreHoverExtension';

const ASCII_WORD_RE = /^[A-Za-z0-9][A-Za-z0-9'_-]*$/;
const NAME_SEGMENT_SPLIT_RE = /[·・•‧\-–—\s]+/;

export interface PreparedCharacterLoreCard {
  cardId: string;
  name: string;
  aliases: string[];
  publicExplicitTerms: string[];
  hiddenTermSet: Set<string>;
  hiddenTermLowerSet: Set<string>;
  derivedTerms: string[];
  tier?: CharacterNamingTier;
  namingProfile?: CharacterNamingProfile;
  summary?: string;
  occupation?: string;
  faction?: string;
  hiddenMasquerades: CharacterLoreHiddenMasquerade[];
  cognition?: CharacterLoreCognitionOverlay;
}

/**
 * Extracts derived short-name lookup terms (e.g. dot-separated given/family segments
 * and `namingProfile.derivedTerms`) with length >= 2, excluding the exact primary `name`.
 */
export function extractDerivedShortNameTerms(
  name: string,
  namingProfile?: CharacterNamingProfile,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string) => {
    const val = raw.trim();
    if (val.length < 2 || val === name) return;
    const lower = val.toLocaleLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    out.push(val);
  };
  for (const part of name.split(NAME_SEGMENT_SPLIT_RE)) {
    push(part);
  }
  if (namingProfile?.derivedTerms) {
    for (const term of namingProfile.derivedTerms) {
      push(term);
    }
  }
  return out;
}

/**
 * Performs cross-card disambiguation for derived short-name terms and builds the
 * globally length-sorted lore binding index:
 * - Drops any derived term colliding across >= 2 distinct cards.
 * - Drops any derived term matching another card's explicit name / alias / hidden masquerade.
 * - Preserves hidden masquerade anti-spoiler precedence (never leaks into `entry.aliases`).
 */
export function finalizeCharacterLoreIndex(
  prepared: readonly PreparedCharacterLoreCard[],
): CharacterLoreIndex {
  const explicitOwners = new Map<string, Set<string>>();
  const derivedOwners = new Map<string, Set<string>>();
  const recordOwner = (map: Map<string, Set<string>>, lowerTerm: string, cardId: string) => {
    let owners = map.get(lowerTerm);
    if (!owners) {
      owners = new Set<string>();
      map.set(lowerTerm, owners);
    }
    owners.add(cardId);
  };

  for (const item of prepared) {
    for (const t of item.publicExplicitTerms) {
      recordOwner(explicitOwners, t.toLocaleLowerCase(), item.cardId);
    }
    for (const t of item.hiddenTermSet) {
      recordOwner(explicitOwners, t.toLocaleLowerCase(), item.cardId);
    }
    for (const t of item.derivedTerms) {
      recordOwner(derivedOwners, t.toLocaleLowerCase(), item.cardId);
    }
  }

  const entries: CharacterLoreEntry[] = [];
  const bindings: CharacterLoreTermBinding[] = [];

  for (const item of prepared) {
    const safeDerivedTerms = item.derivedTerms.filter((term) => {
      const lower = term.toLocaleLowerCase();
      if ((derivedOwners.get(lower)?.size ?? 0) >= 2) return false;
      const expOwners = explicitOwners.get(lower);
      if (expOwners) {
        for (const ownerId of expOwners) {
          if (ownerId !== item.cardId) return false;
        }
      }
      return true;
    });

    const allTerms = Array.from(
      new Set([...item.publicExplicitTerms, ...safeDerivedTerms, ...item.hiddenTermSet]),
    ).sort((a, b) => b.length - a.length);

    if (allTerms.length === 0) continue;

    const entry: CharacterLoreEntry = {
      cardId: item.cardId,
      name: item.name,
      aliases: item.aliases,
      terms: allTerms,
      ...(item.tier ? { tier: item.tier } : {}),
      ...(item.namingProfile ? { namingProfile: item.namingProfile } : {}),
      ...(item.summary ? { summary: item.summary } : {}),
      ...(item.occupation ? { occupation: item.occupation } : {}),
      ...(item.faction ? { faction: item.faction } : {}),
      hiddenMasquerades: item.hiddenMasquerades,
      ...(item.cognition ? { cognition: item.cognition } : {}),
    };

    entries.push(entry);

    for (const term of allTerms) {
      const lowerTerm = term.toLocaleLowerCase();
      bindings.push({
        term,
        lowerTerm,
        isAsciiWord: ASCII_WORD_RE.test(term),
        isHiddenMasqueradeTerm: item.hiddenTermLowerSet.has(lowerTerm),
        entry,
      });
    }
  }

  bindings.sort((a, b) => b.term.length - a.term.length);
  return { entries, bindings };
}
