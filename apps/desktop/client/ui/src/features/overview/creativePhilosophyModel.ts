import {
  isCharacterDesignSchoolId,
  normalizeCreativePhilosophyArchetypes,
  type CharacterDesignSchoolId,
  type CreativePhilosophy,
  type CreativePhilosophyTriageNotes,
} from '@closure/shared-contracts';

export const MAX_PHILOSOPHY_ARCHETYPES = 3;
export const MAX_CORE_PROSE_RUBRICS = 2;
export const MAX_CHARACTER_DESIGN_SCHOOLS = 2;

export const TEXT_FIELD_LIMITS = {
  themePhrase: 200,
  controllingIdea: 800,
  rawColloquialSeed: 1200,
  targetClimaxAnchor: 800,
  emotionalRedline: 800,
  expressionLightSource: 600,
  volumeMixNotes: 1200,
} as const;

export const TRIAGE_FIELD_LIMIT = 400;
export const TRIAGE_KEYS = ['origin', 'enjoys', 'excels'] as const;

export type PhilosophyTextKey = keyof typeof TEXT_FIELD_LIMITS;
export type EditablePhilosophyTextKey = Exclude<PhilosophyTextKey, 'expressionLightSource'>;
export type TriageKey = (typeof TRIAGE_KEYS)[number];
export type DraftFieldKey = EditablePhilosophyTextKey | `triage_${TriageKey}`;

/** Deduplicate and validate character design school IDs, preserving `[primary, secondary]` order. */
export function normalizeCharacterDesignSchools(
  raw: readonly unknown[] | undefined,
): CharacterDesignSchoolId[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: CharacterDesignSchoolId[] = [];
  const seen = new Set<CharacterDesignSchoolId>();
  for (const item of raw) {
    if (isCharacterDesignSchoolId(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
      if (out.length >= MAX_CHARACTER_DESIGN_SCHOOLS) break;
    }
  }
  return out;
}

export function sanitizeCreativePhilosophy(
  raw: CreativePhilosophy | undefined,
): CreativePhilosophy | undefined {
  if (!raw) return undefined;
  const next: CreativePhilosophy = {};
  const normalizedArchetypes = normalizeCreativePhilosophyArchetypes(raw.archetypes).slice(
    0,
    MAX_PHILOSOPHY_ARCHETYPES,
  );
  if (normalizedArchetypes.length > 0) {
    next.archetypes = normalizedArchetypes;
  }
  const normalizedSchools = normalizeCharacterDesignSchools(raw.characterDesignSchools);
  if (normalizedSchools.length > 0) {
    next.characterDesignSchools = normalizedSchools;
  }
  if (raw.openingMode) {
    next.openingMode = raw.openingMode;
  }
  for (const key of Object.keys(TEXT_FIELD_LIMITS) as PhilosophyTextKey[]) {
    const val = raw[key]?.trim();
    if (val) {
      next[key] = val.slice(0, TEXT_FIELD_LIMITS[key]);
    }
  }
  if (raw.triageNotes && typeof raw.triageNotes === 'object') {
    const nextTriage: CreativePhilosophyTriageNotes = {};
    for (const key of TRIAGE_KEYS) {
      const val = raw.triageNotes[key]?.trim();
      if (val) {
        nextTriage[key] = val.slice(0, TRIAGE_FIELD_LIMIT);
      }
    }
    if (Object.keys(nextTriage).length > 0) {
      next.triageNotes = nextTriage;
    }
  }
  if (typeof raw.authorConfirmed === 'boolean') {
    next.authorConfirmed = raw.authorConfirmed;
  }
  if (raw.coreProseRubrics && raw.coreProseRubrics.length > 0) {
    const cleaned = raw.coreProseRubrics
      .map((item) => item.trim().slice(0, 200))
      .filter(Boolean)
      .slice(0, MAX_CORE_PROSE_RUBRICS);
    if (cleaned.length > 0) {
      next.coreProseRubrics = cleaned;
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}
