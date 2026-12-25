/** Bridge between book-deconstruction outputs and the character design school/arc taxonomy. */
import { scanDeconProperNounLeaks, type DeconProperNounLeakHit } from '@closure/desktop-agent';
import {
  CHARACTER_ARC_TYPES,
  CHARACTER_ARC_TYPE_LABELS,
  CHARACTER_DESIGN_SCHOOL_IDS,
  isCharacterDesignSchoolId,
  recommendCharacterDesignSchools,
  type CharacterArcType,
  type DeconJob,
} from '@closure/shared-contracts';
import {
  getEffectiveDeconDictionary as resolveOverlaidDeconDictionary,
  listEffectiveDeconEntities as resolveOverlaidDeconEntities,
} from '@closure/storage-engine/db/closure-decon';
import { getEffectiveDeconDictionary, listEffectiveDeconEntities } from './p1ScopedStore';
import {
  anonymizeDeconCraftText,
  type DeconNamedEntityKind,
  type DeconNamedEntityRef,
} from './adaptiveDeconSplit';

export const DECON_SCHOOL_TAG_PREFIX = 'school:' as const;
export const DECON_ARC_TAG_PREFIX = 'arc:' as const;
const CHARACTER_ARC_TYPE_SET: ReadonlySet<string> = new Set(CHARACTER_ARC_TYPES);
export const DECON_RENSHE_CONTROLLED_TAG_GUIDE = `受控标签（仅限以下值，勿拼写变体）：流派=${CHARACTER_DESIGN_SCHOOL_IDS.map((id) => `school:${id}`).join('|')}；弧型=${CHARACTER_ARC_TYPES.map((id) => `arc:${id}`).join('|')}。`;

export function isCharacterArcType(value: unknown): value is CharacterArcType {
  return typeof value === 'string' && CHARACTER_ARC_TYPE_SET.has(value);
}

export interface SanitizedRensheCraftTextResult {
  readonly text: string;
  readonly replacements: Readonly<Record<string, string>>;
  readonly replacedCount: number;
  readonly remainingLeaks: readonly DeconProperNounLeakHit[];
  readonly clean: boolean;
}

export interface EnrichRensheCraftCardTagsInput {
  readonly dimensionId: string;
  readonly tags: readonly string[];
  readonly genre?: string;
  readonly genreTags?: readonly string[];
  readonly textHint?: string;
}

export interface DeconCharacterCanonInput {
  readonly coreTrauma?: string | null;
  readonly pillars?: string | null;
  readonly voiceAnchors?: string | null;
  readonly antiVoice?: string | null;
  readonly neverDo?: string | null;
  readonly arc?: string | null;
}

export interface DeconCharacterSoulLensProjection {
  readonly readOnly: true;
  readonly coreTrauma: string | null;
  readonly pillars: string | null;
  readonly voiceAnchors: string | null;
  readonly antiVoice: string | null;
  readonly neverDo: string | null;
  readonly arc: string | null;
  readonly inferredArcType: CharacterArcType | null;
  readonly replacedCount: number;
  readonly remainingLeaks: readonly DeconProperNounLeakHit[];
  readonly clean: boolean;
}
function toNamedEntityRefs(
  entityNames: readonly (string | DeconNamedEntityRef)[],
): DeconNamedEntityRef[] {
  const byKey = new Map<string, DeconNamedEntityRef>();
  for (const item of entityNames) {
    const ref: DeconNamedEntityRef =
      typeof item === 'string'
        ? { name: item.trim(), kind: 'character' }
        : { ...item, name: item.name.trim() };
    if (ref.name.length < 2 || byKey.has(ref.name)) continue;
    const aliases = ref.aliases?.map((a) => a.trim()).filter((a) => a.length >= 2);
    byKey.set(ref.name, {
      name: ref.name,
      kind: ref.kind,
      ...(aliases?.length ? { aliases } : {}),
    });
  }
  return [...byKey.values()];
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const placeholderForKind = (k: DeconNamedEntityKind): string =>
  k === 'location' ? '[地点]' : k === 'faction' ? '[势力]' : k === 'item' ? '[器物]' : '[角色]';

/** Scrub original proper nouns and confirm zero residual leaks via case-insensitive scan. */
export function sanitizeRensheCraftTextWithEntityGuard(
  text: string,
  entityNames: readonly (string | DeconNamedEntityRef)[],
): SanitizedRensheCraftTextResult {
  if (!text) return { text, replacements: {}, replacedCount: 0, remainingLeaks: [], clean: true };
  const refs = toNamedEntityRefs(entityNames);
  if (refs.length === 0)
    return { text, replacements: {}, replacedCount: 0, remainingLeaks: [], clean: true };
  const anon = anonymizeDeconCraftText(text, refs);
  const properNouns = refs.flatMap((r) => [r.name, ...(r.aliases ?? [])]);
  let output = anon.anonymizedText;
  let replacedCount = anon.replacedCount;
  const replacements: Record<string, string> = { ...anon.replacements };

  let leaks = scanDeconProperNounLeaks(output, properNouns, []);
  if (leaks.length > 0) {
    const kindByLower = new Map<string, DeconNamedEntityKind>();
    for (const ref of refs) {
      kindByLower.set(ref.name.toLowerCase(), ref.kind);
      for (const alias of ref.aliases ?? []) kindByLower.set(alias.toLowerCase(), ref.kind);
    }
    for (const hit of [...leaks].sort((a, b) => b.term.length - a.term.length)) {
      const placeholder = placeholderForKind(
        kindByLower.get(hit.term.toLowerCase()) ?? 'character',
      );
      output = output.replace(new RegExp(escapeRegExp(hit.term), 'gi'), (matched) => {
        replacements[matched] = placeholder;
        replacedCount += 1;
        return placeholder;
      });
    }
    leaks = scanDeconProperNounLeaks(output, properNouns, []);
  }
  return {
    text: output,
    replacements,
    replacedCount,
    remainingLeaks: leaks,
    clean: leaks.length === 0,
  };
}

/** Whitelist `school:*` / `arc:*` tags and backfill `renshe` school priors when missing. */
export function enrichRensheCraftCardTags(input: EnrichRensheCraftCardTagsInput): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const freeTags: string[] = [];
  let hasValidSchool = false;
  const pushUnique = (tag: string) => {
    const key = tag.toLowerCase();
    if (!seen.has(key)) seen.add(key), out.push(tag);
  };
  for (const raw of input.tags) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (lower.startsWith(DECON_SCHOOL_TAG_PREFIX)) {
      const id = lower.slice(DECON_SCHOOL_TAG_PREFIX.length).trim();
      if (isCharacterDesignSchoolId(id)) {
        hasValidSchool = true;
        pushUnique(`${DECON_SCHOOL_TAG_PREFIX}${id}`);
      }
      continue;
    }
    if (lower.startsWith(DECON_ARC_TAG_PREFIX)) {
      const id = lower.slice(DECON_ARC_TAG_PREFIX.length).trim();
      if (isCharacterArcType(id)) pushUnique(`${DECON_ARC_TAG_PREFIX}${id}`);
      continue;
    }
    pushUnique(trimmed);
    if (trimmed.length <= 16) freeTags.push(trimmed);
  }
  if (input.dimensionId === 'renshe' && !hasValidSchool) {
    const candidateTags = [...(input.genreTags ?? []), ...freeTags];
    const hint = input.textHint?.trim();
    if (hint && hint.length <= 24) candidateTags.push(hint);
    for (const schoolId of recommendCharacterDesignSchools({
      genre: input.genre,
      genreTags: candidateTags,
    })) {
      pushUnique(`${DECON_SCHOOL_TAG_PREFIX}${schoolId}`);
    }
  }
  return out;
}

function inferCharacterArcType(arcText: string | null): CharacterArcType | null {
  if (!arcText) return null;
  const lower = arcText.toLowerCase();
  for (const arcId of CHARACTER_ARC_TYPES) if (lower.includes(arcId)) return arcId;
  if (/稳态|flat\s*arc|以定撼众|信念不变/.test(lower)) return 'flat_impact';
  if (/堕落|黑化|异化|拥抱.*谎言/.test(lower)) return 'corruption';
  if (/幻灭|破灭|清醒.*痛/.test(lower)) return 'disillusionment';
  if (/坠落|悲剧.*毁灭|执迷/.test(lower)) return 'fall';
  if (/正向|成长|破妄立真|蜕变/.test(lower)) return 'positive';
  for (const [arcId, label] of Object.entries(CHARACTER_ARC_TYPE_LABELS) as Array<
    [CharacterArcType, string]
  >) {
    const shortLabel = label.split('（')[0];
    if (shortLabel && arcText.includes(shortLabel)) return arcId;
  }
  return null;
}

/** Pure read-only projection of a P2 `character` canon payload into a de-named soul-core lens. */
export function projectDeconCharacterToSoulLens(
  canonPayload: DeconCharacterCanonInput | null | undefined,
  entityNames: readonly (string | DeconNamedEntityRef)[],
): DeconCharacterSoulLensProjection {
  let replacedCount = 0;
  const leakList: DeconProperNounLeakHit[] = [];
  const scrubField = (value: unknown): string | null => {
    if (typeof value !== 'string' || !value.trim()) return null;
    const res = sanitizeRensheCraftTextWithEntityGuard(value.trim(), entityNames);
    replacedCount += res.replacedCount;
    for (const leak of res.remainingLeaks) leakList.push(leak);
    return res.text;
  };
  const arc = scrubField(canonPayload?.arc);
  return Object.freeze({
    readOnly: true as const,
    coreTrauma: scrubField(canonPayload?.coreTrauma),
    pillars: scrubField(canonPayload?.pillars),
    voiceAnchors: scrubField(canonPayload?.voiceAnchors),
    antiVoice: scrubField(canonPayload?.antiVoice),
    neverDo: scrubField(canonPayload?.neverDo),
    arc,
    inferredArcType: inferCharacterArcType(arc),
    replacedCount,
    remainingLeaks: Object.freeze(leakList),
    clean: leakList.length === 0,
  });
}

function mapEntityKind(type: string): DeconNamedEntityKind | null {
  const m: Record<string, DeconNamedEntityKind> = {
    person: 'character',
    place: 'location',
    organization: 'faction',
    item: 'item',
  };
  return m[type] ?? null;
}

/** Collect named entities from effective (scoped or material-level) decon artifacts. */
export function loadDeconEntityRefsForAnonymization(
  job: Pick<DeconJob, 'jobId' | 'materialRef' | 'derivedHash' | 'scope'>,
): DeconNamedEntityRef[] {
  const byName = new Map<string, DeconNamedEntityRef>();
  const add = (name: string, type: string, aliases?: readonly string[]) => {
    const kind = mapEntityKind(type);
    const clean = name.trim();
    if (!kind || clean.length < 2) return;
    const cleanAliases = aliases?.map((a) => a.trim()).filter((a) => a.length >= 2) ?? [];
    const existing = byName.get(clean);
    if (existing) {
      if (cleanAliases.length > 0) {
        const merged = Array.from(new Set([...(existing.aliases ?? []), ...cleanAliases]));
        byName.set(clean, { ...existing, aliases: merged });
      }
      return;
    }
    byName.set(clean, {
      name: clean,
      kind,
      ...(cleanAliases.length ? { aliases: cleanAliases } : {}),
    });
  };
  for (const ent of resolveOverlaidDeconEntities(
    job.materialRef,
    job.derivedHash,
    listEffectiveDeconEntities(job.jobId, job),
  )) {
    add(ent.canonicalName, ent.type, ent.aliases);
  }
  const dict = resolveOverlaidDeconDictionary(
    job.materialRef,
    job.derivedHash,
    getEffectiveDeconDictionary(job.jobId, job),
  );
  if (dict) for (const entry of dict.entries) add(entry.name, entry.type);
  return [...byName.values()];
}
