import {
  DEFAULT_DIFF_EXTRACT_MIN_CHARS,
  DEFAULT_DIFF_EXTRACT_MIN_DELETED_SENTENCES,
  type RatingScope,
  type StyleDiffRecordInput,
  type StyleDiffTasteSuggestionDto,
} from '@closure/shared-contracts';
import type { StyleRevisionPair } from '@closure/desktop-agent';
import {
  createEditDiffTasteThrottleState,
  evaluateEditDiffTasteSuggestion,
  measureEffectiveEditDiff,
  normalizeHindsightFingerprint,
  openProjectHindsightDb,
  rejectEditDiffTasteSuggestion,
  retainHindsightMemory,
  type EditDiffTasteThrottleState,
} from '@closure/storage-engine/runtime/hindsight';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { notifyUI } from '@closure/shell-core/core/toolNotify';

const editDiffTasteThrottles = new Map<string, EditDiffTasteThrottleState>();

function getEditDiffTasteThrottle(projectPath: string): EditDiffTasteThrottleState {
  const key = projectPath.trim().toLowerCase();
  let state = editDiffTasteThrottles.get(key);
  if (!state) {
    state = createEditDiffTasteThrottleState();
    editDiffTasteThrottles.set(key, state);
  }
  return state;
}

function normalizeTastePatternToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
}

/** Stable cross-chapter pattern key decoupled from per-edit `pair.id` / chapterId / contentHash. */
export function deriveStableEditDiffPatternKey(pair: {
  readonly authorNote?: string;
  readonly signals: Omit<StyleRevisionPair['signals'], 'inferredTraits'> & {
    readonly inferredTraits: readonly string[];
  };
}): string {
  const primaryTrait = pair.signals.inferredTraits[0]?.trim();
  if (primaryTrait) {
    const norm = normalizeTastePatternToken(primaryTrait);
    if (norm) return `trait:${norm}`;
  }
  const note = pair.authorNote?.trim();
  if (note) {
    const norm = normalizeTastePatternToken(note);
    if (norm) return `note:${norm}`;
  }
  const s = pair.signals;
  const tags = [s.charDelta < 0 ? 'trim' : s.charDelta > 0 ? 'expand' : 'rewrite'];
  if (s.avgSentenceLengthDelta <= -1.5) tags.push('shorter_sentence');
  else if (s.avgSentenceLengthDelta >= 1.5) tags.push('longer_sentence');
  if (s.dialogueRatioDelta >= 0.04) tags.push('more_dialogue');
  else if (s.dialogueRatioDelta <= -0.04) tags.push('less_dialogue');
  if (s.slopScoreReduction > 0) tags.push('less_slop');
  return `shape:${tags.join('_')}`;
}

export function evaluateAndRetainEditDiffTaste(params: {
  readonly input: StyleDiffRecordInput;
  readonly pair: StyleRevisionPair;
  readonly existing: readonly StyleRevisionPair[];
  readonly allowAdult: boolean;
  readonly targetScope: RatingScope;
}): StyleDiffTasteSuggestionDto | undefined {
  const { input, pair, existing, allowAdult, targetScope } = params;
  const effectiveChapterId = input.sourceChapterId?.trim() || input.targetChapterId?.trim() || '';
  if (isShowcaseSandboxTarget(input.projectPath) || !effectiveChapterId) return undefined;
  try {
    const hsDb = openProjectHindsightDb(input.projectPath);
    const patternKey = deriveStableEditDiffPatternKey(pair);
    const proposedContent =
      input.authorNote?.trim() ||
      pair.signals.inferredTraits[0]?.trim() ||
      pair.afterText.slice(0, 120);
    const throttleState = getEditDiffTasteThrottle(input.projectPath);
    const fp = normalizeHindsightFingerprint(`diff_taste:${patternKey}`);
    if (!throttleState.occurrencesByPattern.has(fp)) {
      const priorCount = existing.filter((p) => {
        if (
          p.id === pair.id ||
          p.status === 'rejected' ||
          deriveStableEditDiffPatternKey(p) !== patternKey
        )
          return false;
        const d = measureEffectiveEditDiff(p.beforeText, p.afterText);
        return (
          d.effectiveCharDelta >= DEFAULT_DIFF_EXTRACT_MIN_CHARS ||
          d.deletedFullSentences >= DEFAULT_DIFF_EXTRACT_MIN_DELETED_SENTENCES
        );
      }).length;
      if (priorCount > 0) throttleState.occurrencesByPattern.set(fp, priorCount);
    }
    const evalRes = evaluateEditDiffTasteSuggestion(hsDb, {
      chapterId: effectiveChapterId,
      beforeText: input.beforeText,
      afterText: input.afterText,
      patternKey,
      proposedContent,
      allowAdult,
      ratingScope: targetScope,
      throttleState,
    });
    let unitId: string | undefined;
    let persistedCandidate = false;
    if (evalRes.status === 'ready_to_suggest') {
      const retained = retainHindsightMemory(input.projectPath, {
        content: `[待确认偏好建议] ${proposedContent}`,
        source: 'author_edit_diff',
        domain: 'author_taste',
        scope: evalRes.effectiveScope,
        ratingScope: evalRes.effectiveRatingScope,
        chapterId: evalRes.effectiveScope === 'chapter' ? effectiveChapterId : null,
        canonicalKey: `author_taste:diff_candidate:${patternKey}`,
        patternSignature: `diff_taste:${patternKey}`,
        confidence: 0.65,
        asDirective: false,
        evidenceIds: [`style_diff:${pair.id}`, 'pending_confirm:author_edit_diff'],
      });
      unitId = retained.unit.unitId;
      persistedCandidate = true;
      notifyUI({ type: 'hindsight:changed', projectPath: input.projectPath });
    }
    return {
      status: evalRes.status,
      patternKey,
      occurrences: evalRes.occurrences,
      proposedContent,
      ratingScope: evalRes.effectiveRatingScope,
      scope: evalRes.effectiveScope,
      ...(unitId ? { unitId } : {}),
      ...(persistedCandidate ? { persistedCandidate } : {}),
    };
  } catch {
    /* Non-blocking best-effort edit-diff taste gate evaluation. */
    return undefined;
  }
}

export function tombstoneRejectedEditDiffTaste(
  projectPath: string,
  matchedPair: StyleRevisionPair | undefined,
  sampleId: string,
): void {
  if (isShowcaseSandboxTarget(projectPath)) return;
  try {
    const hsDb = openProjectHindsightDb(projectPath);
    const tombstoneKey = matchedPair ? deriveStableEditDiffPatternKey(matchedPair) : sampleId;
    rejectEditDiffTasteSuggestion(hsDb, tombstoneKey, 'author_rejected_style_diff');
    const res = hsDb
      .prepare(
        `UPDATE hs_memory_units SET status = 'retracted', updated_at_ms = ?
         WHERE status = 'active' AND source = 'author_edit_diff' AND (pattern_signature = ? OR canonical_key = ?)`,
      )
      .run(Date.now(), `diff_taste:${tombstoneKey}`, `author_taste:diff_candidate:${tombstoneKey}`);
    if (res.changes > 0) notifyUI({ type: 'hindsight:changed', projectPath });
  } catch {
    /* Non-blocking best-effort tombstone write. */
  }
}
