import {
  readGrowthCurves,
  truncateCompactText,
  type BriefCharacterProgression,
} from '@closure/shared-contracts';

export interface PlanReviewRulePatches {
  mustHideAdditions: string[];
  doNotWriteAdditions: string[];
  constraintPatches: string[];
  progressionDirectives: string[];
}

export interface RecompileHintItem {
  dimension: string;
  grounding: string;
  note: string;
}

export interface EpisodeProgressionSource {
  id?: string;
  character_progressions?: unknown;
}

const CROSS_EPISODE_TURNING_POINT_SUFFIX =
  '（跨集转折，仅限本章场次承担部分，跨集后续事件留待对应章节）';

const PROGRESSION_FIELD_TOKEN_RE =
  /(?:chapterBrief\s*\.\s*characterProgressions|characterProgressions|character_progressions|turningPoint|turning_point)/i;

const PROGRESSION_META_VERB_RE =
  /(?:修改|删除|移除|替换|重写|清空|更新|删掉|去掉|修正|裁剪|降级|剥离|省略|改为|改写为|不得写入|不要写进|从[^。；\n]{0,20}(?:移除|删除|剔除|剥离))/;

const TURNING_POINT_TOKEN_RE = /(?:turningPoint|turning_point|转折点|成长转折)/i;
const REMOVE_ACTION_RE = /(?:删除|移除|清空|去掉|剥离|删去|删掉|省略|剔除)/;
const DEFER_OR_FORBID_RE =
  /(?:不得|禁止|严禁|不要|不可|勿写|推迟|留待|跨集|不属于本章|本章不发生|延后|暂不|不要提前|禁止提前|不得提前)/;

const REPLACEMENT_EXTRACT_RE =
  /(?:改为|修改为|替换为|改写为|更新为|修正为)\s*[「『"“]?([^」』"”。；\n]{2,140})[」』"”]?/;

function toNormalizedEpisodeIds(episodeIdOrIds: string | readonly string[] | undefined): string[] {
  if (typeof episodeIdOrIds === 'string') {
    const trimmed = episodeIdOrIds.trim();
    return trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(episodeIdOrIds)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of episodeIdOrIds) {
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function appendDedup(target: string[], seen: Set<string>, values: unknown): void {
  if (!Array.isArray(values)) return;
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    target.push(trimmed);
  }
}

/**
 * Annotates a growth-curve turning point when its linked_episode_ids span episodes
 * beyond the current chapter target set so writers and reviewers do not treat
 * multi-episode turning points as single-chapter mandatory completions.
 */
export function annotateMultiEpisodeTurningPoint(
  turningPoint: string,
  linkedEpisodeIds: readonly unknown[],
  targetSet: ReadonlySet<string>,
): string {
  const uniqueLinked = toNormalizedEpisodeIds(
    linkedEpisodeIds.filter((id): id is string => typeof id === 'string'),
  );
  const hasOtherEpisode = uniqueLinked.some((id) => !targetSet.has(id));
  if (uniqueLinked.length <= 1 || !hasOtherEpisode) {
    return turningPoint;
  }
  if (turningPoint.includes('跨集转折，仅限本章场次承担部分')) {
    return turningPoint;
  }
  return `${turningPoint}${CROSS_EPISODE_TURNING_POINT_SUFFIX}`;
}

/**
 * Compiles structured characterProgressions from episode_outlines, optional growth_curve,
 * and optional asset_cards. Multi-episode turning points receive a chapter-scope suffix.
 */
export function compileCharacterProgressions(
  episodeOutlines: readonly EpisodeProgressionSource[],
  episodeIdOrIds: string | readonly string[] | undefined,
  growthCurveRaw: unknown,
  assetCardsRaw: unknown,
): BriefCharacterProgression[] | undefined {
  const targetIds = toNormalizedEpisodeIds(episodeIdOrIds);
  if (targetIds.length === 0) return undefined;
  const targetSet = new Set(targetIds);
  const progressions: unknown[] = [];
  for (const epId of targetIds) {
    const ep = episodeOutlines.find((item) => item?.id === epId);
    if (ep && Array.isArray(ep.character_progressions)) {
      progressions.push(...ep.character_progressions);
    }
  }
  if (progressions.length === 0) return undefined;

  const turningPointByCharacter = new Map<string, string>();
  for (const curve of readGrowthCurves(growthCurveRaw) ?? []) {
    if (turningPointByCharacter.has(curve.character_id)) continue;
    const tps = Array.isArray(curve.turning_points) ? curve.turning_points : [];
    const hit = tps.find(
      (tp) =>
        Array.isArray(tp?.linked_episode_ids) &&
        tp.linked_episode_ids.some((linkedId) => targetSet.has(linkedId)) &&
        typeof tp.turning_point === 'string' &&
        tp.turning_point.length > 0,
    );
    if (hit) {
      turningPointByCharacter.set(
        curve.character_id,
        annotateMultiEpisodeTurningPoint(hit.turning_point, hit.linked_episode_ids, targetSet),
      );
    }
  }

  const nameByCharacterId = new Map<string, string>();
  if (Array.isArray(assetCardsRaw)) {
    for (const card of assetCardsRaw) {
      if (!card || typeof card !== 'object') continue;
      const c = card as { type?: unknown; id?: unknown; name?: unknown };
      if (c.type !== 'character') continue;
      if (typeof c.id !== 'string' || c.id.length === 0) continue;
      if (typeof c.name === 'string' && c.name.length > 0 && !nameByCharacterId.has(c.id)) {
        nameByCharacterId.set(c.id, c.name);
      }
    }
  }

  const out: BriefCharacterProgression[] = [];
  for (const progression of progressions) {
    if (!progression || typeof progression !== 'object') continue;
    const { characterId, from, to } = progression as {
      characterId?: unknown;
      from?: unknown;
      to?: unknown;
    };
    if (typeof characterId !== 'string' || characterId.length === 0) continue;
    if (typeof from !== 'string' || typeof to !== 'string') continue;
    const entry: BriefCharacterProgression = { characterId, from, to };
    const name = nameByCharacterId.get(characterId);
    if (name !== undefined) entry.characterName = name;
    const turningPoint = turningPointByCharacter.get(characterId);
    if (turningPoint !== undefined) entry.turningPoint = turningPoint;
    out.push(entry);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Returns true when a review patch or note is a compiler meta-instruction aimed at editing
 * `chapterBrief.characterProgressions` / `turningPoint` rather than a writer-facing prose rule.
 */
export function isCharacterProgressionMetaInstruction(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/chapterBrief\s*\.\s*characterProgressions/i.test(trimmed)) return true;
  return PROGRESSION_FIELD_TOKEN_RE.test(trimmed) && PROGRESSION_META_VERB_RE.test(trimmed);
}

/**
 * Extracts structured rule patches from `plan_review` (`verdict === 'revise'`) hard findings.
 * Meta-instructions targeting `characterProgressions` are routed to `progressionDirectives`
 * instead of polluting writer-facing `doNotWrite` / `constraintPatches`.
 */
export function collectPlanReviewRulePatches(planReview: unknown): PlanReviewRulePatches {
  const mustHideAdditions: string[] = [];
  const doNotWriteAdditions: string[] = [];
  const constraintPatches: string[] = [];
  const progressionDirectives: string[] = [];
  if (!planReview || typeof planReview !== 'object' || Array.isArray(planReview)) {
    return { mustHideAdditions, doNotWriteAdditions, constraintPatches, progressionDirectives };
  }
  const review = planReview as { verdict?: unknown; findings?: unknown };
  if (
    (review.verdict !== 'revise' && review.verdict !== 'escalate') ||
    !Array.isArray(review.findings)
  ) {
    return { mustHideAdditions, doNotWriteAdditions, constraintPatches, progressionDirectives };
  }
  const seenHide = new Set<string>();
  const seenDoNot = new Set<string>();
  const seenPatch = new Set<string>();
  const seenProg = new Set<string>();

  const routeWriterOrProgression = (values: unknown, target: string[], seen: Set<string>) => {
    if (!Array.isArray(values)) return;
    for (const raw of values) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (isCharacterProgressionMetaInstruction(trimmed)) {
        if (!seenProg.has(trimmed)) {
          seenProg.add(trimmed);
          progressionDirectives.push(trimmed);
        }
        continue;
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        target.push(trimmed);
      }
    }
  };

  for (const raw of review.findings) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const f = raw as {
      severity?: unknown;
      dimension?: unknown;
      grounding?: unknown;
      note?: unknown;
      mustHideAdditions?: unknown;
      doNotWriteAdditions?: unknown;
      constraintPatches?: unknown;
    };
    if (f.severity !== 'hard') continue;
    const beforeCount = seenHide.size + seenDoNot.size + seenPatch.size + seenProg.size;
    appendDedup(mustHideAdditions, seenHide, f.mustHideAdditions);
    routeWriterOrProgression(f.doNotWriteAdditions, doNotWriteAdditions, seenDoNot);
    routeWriterOrProgression(f.constraintPatches, constraintPatches, seenPatch);
    const afterCount = seenHide.size + seenDoNot.size + seenPatch.size + seenProg.size;
    if (afterCount === beforeCount && typeof f.note === 'string' && f.note.trim()) {
      const note = f.note.trim();
      if (isCharacterProgressionMetaInstruction(note)) {
        if (!seenProg.has(note)) {
          seenProg.add(note);
          progressionDirectives.push(note);
        }
      } else {
        const dim =
          typeof f.dimension === 'string' && f.dimension.trim() ? f.dimension.trim() : 'review';
        const fallback = `[审核修订约束:${dim}] ${truncateCompactText(note, 160)}`;
        if (!seenPatch.has(fallback)) {
          seenPatch.add(fallback);
          constraintPatches.push(fallback);
        }
      }
    }
  }
  return { mustHideAdditions, doNotWriteAdditions, constraintPatches, progressionDirectives };
}

function extractMeaningfulTerms(text: string): string[] {
  const cleaned = text
    .replace(CROSS_EPISODE_TURNING_POINT_SUFFIX, '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[^\u4e00-\u9fffA-Za-z0-9]+/g, ' ')
    .trim();
  if (!cleaned) return [];
  const terms: string[] = [];
  for (const token of cleaned.split(/\s+/)) {
    if (token.length < 3) continue;
    if (/^[\u4e00-\u9fff]+$/.test(token)) {
      if (token.length <= 4) {
        terms.push(token);
      } else {
        for (let i = 0; i <= token.length - 4; i += 2) {
          terms.push(token.slice(i, i + 4));
        }
      }
    } else if (token.length >= 4) {
      terms.push(token.toLowerCase());
    }
  }
  return terms;
}

function findNonOverlappingRuleSpan(
  ruleLower: string,
  term: string,
  usedSpans: Array<readonly [number, number]>,
): readonly [number, number] | null {
  let fromIndex = 0;
  while (fromIndex <= ruleLower.length - term.length) {
    const idx = ruleLower.indexOf(term, fromIndex);
    if (idx < 0) return null;
    const end = idx + term.length;
    const overlaps = usedSpans.some(([s, e]) => idx < e && end > s);
    if (!overlaps) return [idx, end];
    fromIndex = idx + 1;
  }
  return null;
}

function countNonOverlappingFeatureHits(candidateText: string, ruleLower: string): number {
  const cleaned = candidateText
    .replace(CROSS_EPISODE_TURNING_POINT_SUFFIX, '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[^\u4e00-\u9fffA-Za-z0-9]+/g, ' ')
    .trim();
  if (!cleaned) return 0;
  const usedRuleSpans: Array<readonly [number, number]> = [];
  let hits = 0;
  for (const token of cleaned.split(/\s+/)) {
    if (token.length < 3) continue;
    if (/^[\u4e00-\u9fff]+$/.test(token)) {
      if (token.length <= 4) {
        const span = findNonOverlappingRuleSpan(ruleLower, token, usedRuleSpans);
        if (span) {
          usedRuleSpans.push(span);
          hits += 1;
          if (hits >= 2) return hits;
        }
      } else {
        let i = 0;
        while (i <= token.length - 4) {
          const sub = token.slice(i, i + 4);
          const span = findNonOverlappingRuleSpan(ruleLower, sub, usedRuleSpans);
          if (span) {
            usedRuleSpans.push(span);
            hits += 1;
            if (hits >= 2) return hits;
            i += 4;
          } else {
            i += 1;
          }
        }
      }
    } else if (token.length >= 4) {
      const lower = token.toLowerCase();
      const span = findNonOverlappingRuleSpan(ruleLower, lower, usedRuleSpans);
      if (span) {
        usedRuleSpans.push(span);
        hits += 1;
        if (hits >= 2) return hits;
      }
    }
  }
  return hits;
}

function hasLexicalConflict(
  candidateText: string,
  ruleText: string,
  options?: { strictDropThreshold?: boolean },
): boolean {
  if (!candidateText.trim() || !ruleText.trim()) return false;
  if (!DEFER_OR_FORBID_RE.test(ruleText) && !REMOVE_ACTION_RE.test(ruleText)) return false;
  const quotedMatches = [...ruleText.matchAll(/[「『"“]([^」』"”]{2,40})[」』"”]/g)];
  for (const m of quotedMatches) {
    const phrase = m[1]?.trim();
    if (phrase && candidateText.includes(phrase)) return true;
  }
  const ruleLower = ruleText.toLowerCase();
  if (options?.strictDropThreshold) {
    return countNonOverlappingFeatureHits(candidateText, ruleLower) >= 2;
  }
  const candidateLower = candidateText.toLowerCase();
  const terms = extractMeaningfulTerms(candidateText);
  if (terms.length === 0) return false;
  let hits = 0;
  for (const term of terms) {
    if (ruleLower.includes(term) && candidateLower.includes(term)) {
      hits += 1;
      if (hits >= 1 && term.length >= 4) return true;
      if (hits >= 2) return true;
    }
  }
  return false;
}

function directiveTargetsEntry(
  text: string,
  entry: BriefCharacterProgression,
  allEntries: readonly BriefCharacterProgression[],
): boolean {
  if (text.includes(entry.characterId)) return true;
  if (entry.characterName && text.includes(entry.characterName)) return true;
  const mentionsAnyKnownChar = allEntries.some(
    (other) =>
      text.includes(other.characterId) ||
      (other.characterName !== undefined && text.includes(other.characterName)),
  );
  return !mentionsAnyKnownChar;
}

/**
 * Reconciles compiled `characterProgressions` with Pass 2 `plan_review` directives,
 * `recompileHints`, and writer-facing `doNotWrite` / `mustHide` additions so the
 * resulting `chapterBrief` never contradicts its own prohibitions.
 */
export function reconcileCharacterProgressionsWithPlanReview(input: {
  characterProgressions: readonly BriefCharacterProgression[] | undefined;
  revisePatches: PlanReviewRulePatches;
  recompileHints: readonly RecompileHintItem[];
}): BriefCharacterProgression[] | undefined {
  const { characterProgressions, revisePatches, recompileHints } = input;
  if (!characterProgressions || characterProgressions.length === 0) {
    return undefined;
  }

  const hintProgressionDirectives = recompileHints
    .map((h) => h.note.trim())
    .filter((note) => isCharacterProgressionMetaInstruction(note));
  const allProgressionDirectives = Array.from(
    new Set([...revisePatches.progressionDirectives, ...hintProgressionDirectives]),
  );
  const allForbidRules = [
    ...revisePatches.doNotWriteAdditions,
    ...revisePatches.mustHideAdditions,
    ...revisePatches.constraintPatches,
    ...recompileHints.map((h) => h.note),
  ];

  if (allProgressionDirectives.length === 0 && allForbidRules.length === 0) {
    return [...characterProgressions];
  }

  const reconciled: BriefCharacterProgression[] = [];
  for (const rawEntry of characterProgressions) {
    let entry: BriefCharacterProgression | null = { ...rawEntry };

    for (const directive of allProgressionDirectives) {
      if (!entry) break;
      if (!directiveTargetsEntry(directive, entry, characterProgressions)) continue;
      const targetsTurningPoint = TURNING_POINT_TOKEN_RE.test(directive);
      const replacementMatch = directive.match(REPLACEMENT_EXTRACT_RE);
      if (replacementMatch?.[1]) {
        const replacement = replacementMatch[1].trim();
        if (replacement.length > 0) {
          if (targetsTurningPoint) {
            entry = { ...entry, turningPoint: replacement };
          } else {
            const { turningPoint: _dropTp, ...rest } = entry;
            entry = { ...rest, to: replacement };
          }
          continue;
        }
      }
      if (REMOVE_ACTION_RE.test(directive)) {
        if (targetsTurningPoint) {
          const { turningPoint: _dropTp, ...rest } = entry;
          entry = rest;
        } else {
          entry = null;
        }
        continue;
      }
      if (targetsTurningPoint && entry.turningPoint) {
        const { turningPoint: _dropTp, ...rest } = entry;
        entry = rest;
      } else if (DEFER_OR_FORBID_RE.test(directive) && entry.turningPoint) {
        const { turningPoint: _dropTp, ...rest } = entry;
        entry = rest;
      }
    }

    if (!entry) continue;

    if (
      entry.turningPoint &&
      allForbidRules.some(
        (rule) =>
          directiveTargetsEntry(rule, entry!, characterProgressions) &&
          hasLexicalConflict(entry!.turningPoint!, rule),
      )
    ) {
      const { turningPoint: _dropTp, ...rest } = entry;
      entry = rest;
    }

    if (
      allForbidRules.some(
        (rule) =>
          directiveTargetsEntry(rule, entry!, characterProgressions) &&
          hasLexicalConflict(entry!.to, rule, { strictDropThreshold: true }),
      )
    ) {
      continue;
    }

    reconciled.push(entry);
  }

  return reconciled.length > 0 ? reconciled : undefined;
}
