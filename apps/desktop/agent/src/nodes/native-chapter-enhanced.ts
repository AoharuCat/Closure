import { createHash } from 'node:crypto';
import type {
  ChapterAcceptArtifact,
  ChapterDistributionPolicy,
  Json,
  NativeDialoguePorts,
  PiNativeEnhancedGoalConsumer,
  PiNativeEnhancedGoalRunInput,
  PiNativeOperationRef,
  RevisionIntent,
  SelectionAnchor,
} from '@closure/shared-contracts';
import { enhancedHash } from '../runtime/enhancedGeneration/value';
import { runWithNativeChapterEnhancedAttempt } from './native-chapter-operation';
import type { ChapterAuthorReference } from '../types';
import { recountDraftWordCount } from './chapter-nodes';
import { resolveEpisodeId } from './nodeArtifactHelpers';
import {
  extractChapterRuleOverrides,
  loadProjectWritingRulesSync,
} from '../writing-rules/projectRulesLoader';
import {
  projectWritingRulesForTvd,
  resolveAdultModelRoutingHint,
  type AdultModelRoutingHint,
  type TvdProjectedRuleAssertions,
} from '../writing-rules/welfareAndIntimacyCompiler';
import {
  formatCanonicalVisualEvidenceTextBlock,
  normalizeCanonicalVisualEvidence,
} from './visual-canon-evidence';

export const CHAPTER_ENHANCED_CONTEXT_MARKER = '<!-- closure-chapter-enhanced-context:v1 -->';
const TVD_MATERIAL_SENSITIVE_LABEL_RE = /(?:R18|S4|色情|情色|裸露)/giu;

function sha256Utf8(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sanitizeTvdMaterialText(raw: string): string {
  return raw.replace(TVD_MATERIAL_SENSITIVE_LABEL_RE, '[redacted-label]');
}

function truncateExcerpt(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…`;
}

export interface ChapterSelectionReviseSpec {
  /** Full chapter prose before selection replacement (UTF-16 string). */
  readonly baseContent: string;
  /** Exact UTF-16 start offset of the selected region in `baseContent` (inclusive). */
  readonly startOffset: number;
  /** Exact UTF-16 end offset of the selected region in `baseContent` (exclusive). */
  readonly endOffset: number;
  /** Exact original selected text (`baseContent.slice(startOffset, endOffset)`). */
  readonly originalSelection: string;
  /** SHA-256 of the UTF-8 bytes preceding `startOffset` (must remain byte-identical). */
  readonly prefixSha256: string;
  /** SHA-256 of the UTF-8 bytes following `endOffset` (must remain byte-identical). */
  readonly suffixSha256: string;
  /** Preserved chapter title (immutable in selection-revise mode). */
  readonly baseTitle: string;
}

export interface ChapterEnhancedMaterialAugmentation {
  readonly sourceHash: string;
  readonly rawTextSha256: string;
  readonly suffix: string;
}

export interface ChapterEnhancedContextMaterial {
  readonly version: 1;
  readonly chapterId: string;
  readonly episodeId?: string;
  readonly writingRulesTvd?: TvdProjectedRuleAssertions;
  readonly adultModelRoutingHint?: AdultModelRoutingHint;
  readonly chapterImportance?: {
    readonly tier?: string;
    readonly score?: number;
    readonly reasons?: readonly string[];
    readonly autoTriggered?: boolean;
  };
  readonly authorLocks?: readonly string[];
  readonly plotV3?: {
    readonly goal?: string;
    readonly beats?: readonly string[];
    readonly plotRulerCurves?: string;
    readonly episodeAnchors?: string;
    readonly promiseTasks?: readonly string[];
  };
  readonly atlasTactical?: {
    readonly spatialPacket?: string;
    readonly fogBoundaries?: readonly string[];
  };
  readonly wave9aUndercurrents?: {
    readonly undercurrentCollisions?: readonly string[];
    readonly sceneAgendaSubtexts?: readonly string[];
    readonly actorAgendaClocks?: readonly string[];
  };
  readonly canonicalVisualEvidence?: string;
  readonly workingStyle?: Readonly<Record<string, unknown>>;
  readonly selectionRevise?: {
    readonly startOffset: number;
    readonly endOffset: number;
    readonly originalSelection: string;
    readonly prefixExcerpt: string;
    readonly suffixExcerpt: string;
  };
  /** Sanitized, zero-sensitive-tag structured projection injected as qualified TVD material. */
  readonly text: string;
  readonly sha256: string;
}

export interface NativeEnhancedChapterDescriptor {
  readonly version: 1;
  readonly input: Omit<PiNativeEnhancedGoalRunInput, 'abort' | 'validateSource'>;
  readonly chapterId: string;
  readonly runId: string;
  readonly author: ChapterAuthorReference;
  readonly requirement: string;
  readonly nowISO: string;
  /** Delivery mode: execution lands directly to disk; discussion-candidate delivers pending PatchReview artifact. */
  readonly deliveryMode?: 'execution' | 'discussion-candidate';
  /** Optional selection-level revise contract (`{ replacement }` + zero outer-byte mutation). */
  readonly selectionRevise?: ChapterSelectionReviseSpec;
  /** Sanitized Wave 7–9B & WritingRules context projection injected into TVD materials. */
  readonly contextMaterial?: ChapterEnhancedContextMaterial;
  /** Tamper-checked suffix bindings applied to SourceLifecycle-qualified chapter materials. */
  readonly materialAugmentations?: readonly ChapterEnhancedMaterialAugmentation[];
}

export const NATIVE_CHAPTER_ENHANCED_FIELDS = Object.freeze([
  Object.freeze({ name: 'title', type: 'string' as const }),
  Object.freeze({ name: 'content', type: 'string' as const }),
]);

export const NATIVE_CHAPTER_SELECTION_REVISE_FIELDS = Object.freeze([
  Object.freeze({ name: 'replacement', type: 'string' as const }),
]);

/** Locate exact selection range for `{ replacement }` mode; returns undefined if not uniquely locatable. */
export function resolveChapterSelectionReviseSpec(input: {
  readonly baseTitle: string;
  readonly baseContent: string;
  readonly revisionIntent: unknown;
}): ChapterSelectionReviseSpec | undefined {
  if (!input.baseContent || typeof input.baseContent !== 'string') return undefined;
  if (!input.revisionIntent || typeof input.revisionIntent !== 'object') return undefined;
  const intent = input.revisionIntent as Partial<RevisionIntent>;
  const anchor = intent.scope?.anchor as Partial<SelectionAnchor> | undefined;
  if (!anchor || typeof anchor.quote !== 'string' || anchor.quote.length === 0) return undefined;

  const { baseContent } = input;
  const quote = anchor.quote;
  let startOffset = -1;
  let endOffset = -1;

  const hint = anchor.rangeHint;
  if (
    hint &&
    typeof hint.from === 'number' &&
    typeof hint.to === 'number' &&
    Number.isSafeInteger(hint.from) &&
    Number.isSafeInteger(hint.to) &&
    hint.from >= 0 &&
    hint.to >= hint.from &&
    hint.to <= baseContent.length &&
    baseContent.slice(hint.from, hint.to) === quote
  ) {
    startOffset = hint.from;
    endOffset = hint.to;
  } else {
    const matches: number[] = [];
    let cursor = 0;
    while (cursor <= baseContent.length) {
      const idx = baseContent.indexOf(quote, cursor);
      if (idx === -1) break;
      matches.push(idx);
      cursor = idx + 1;
    }
    if (matches.length === 1) {
      startOffset = matches[0]!;
      endOffset = startOffset + quote.length;
    } else if (matches.length > 1) {
      const prefix = typeof anchor.prefix === 'string' ? anchor.prefix : '';
      const suffix = typeof anchor.suffix === 'string' ? anchor.suffix : '';
      const filtered = matches.filter((pos) => {
        const prefixOk =
          !prefix || baseContent.slice(Math.max(0, pos - prefix.length), pos) === prefix;
        const suffixOk =
          !suffix ||
          baseContent.slice(pos + quote.length, pos + quote.length + suffix.length) === suffix;
        return prefixOk && suffixOk;
      });
      if (filtered.length === 1) {
        startOffset = filtered[0]!;
        endOffset = startOffset + quote.length;
      } else if (filtered.length > 1 && hint && typeof hint.from === 'number') {
        filtered.sort((a, b) => Math.abs(a - hint.from) - Math.abs(b - hint.from));
        startOffset = filtered[0]!;
        endOffset = startOffset + quote.length;
      }
    }
  }

  if (startOffset < 0 || endOffset < startOffset || endOffset > baseContent.length) {
    return undefined;
  }

  const prefix = baseContent.slice(0, startOffset);
  const suffix = baseContent.slice(endOffset);
  return Object.freeze({
    baseContent,
    startOffset,
    endOffset,
    originalSelection: quote,
    prefixSha256: sha256Utf8(prefix),
    suffixSha256: sha256Utf8(suffix),
    baseTitle: input.baseTitle,
  });
}

export type ChapterSelectionOuterByteCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: 'prefix-bytes-mutated' | 'suffix-bytes-mutated' | 'merged-length-mismatch';
    };

/**
 * Mechanical byte-level assertion guaranteeing ZERO mutation to every byte outside `[startOffset, endOffset)`.
 */
export function assertChapterSelectionOuterBytesUnchanged(
  spec: ChapterSelectionReviseSpec,
  mergedContent: string,
  replacement: string,
): ChapterSelectionOuterByteCheckResult {
  const expectedPrefix = spec.baseContent.slice(0, spec.startOffset);
  const expectedSuffix = spec.baseContent.slice(spec.endOffset);
  if (!mergedContent.startsWith(expectedPrefix)) {
    return { ok: false, code: 'prefix-bytes-mutated' };
  }
  const actualPrefix = mergedContent.slice(0, expectedPrefix.length);
  if (actualPrefix !== expectedPrefix || sha256Utf8(actualPrefix) !== spec.prefixSha256) {
    return { ok: false, code: 'prefix-bytes-mutated' };
  }
  if (!mergedContent.endsWith(expectedSuffix)) {
    return { ok: false, code: 'suffix-bytes-mutated' };
  }
  const actualSuffix = mergedContent.slice(mergedContent.length - expectedSuffix.length);
  if (actualSuffix !== expectedSuffix || sha256Utf8(actualSuffix) !== spec.suffixSha256) {
    return { ok: false, code: 'suffix-bytes-mutated' };
  }
  const expectedLen = expectedPrefix.length + replacement.length + expectedSuffix.length;
  if (mergedContent.length !== expectedLen) {
    return { ok: false, code: 'merged-length-mismatch' };
  }
  return { ok: true };
}

/** Splice `{ replacement }` into `spec.baseContent` and assert zero mutation outside the selection. */
export function applyChapterSelectionReplacement(
  spec: ChapterSelectionReviseSpec,
  replacement: string,
): string {
  const prefix = spec.baseContent.slice(0, spec.startOffset);
  const suffix = spec.baseContent.slice(spec.endOffset);
  const merged = `${prefix}${replacement}${suffix}`;
  const check = assertChapterSelectionOuterBytesUnchanged(spec, merged, replacement);
  if (!check.ok) {
    throw new Error(`native-chapter-enhanced-selection-outer-bytes-mutated:${check.code}`);
  }
  return merged;
}

/**
 * Extract the exact replacement slice from a full chapter candidate, failing closed (`undefined`)
 * if any byte outside the selection span was modified.
 */
export function extractSelectionReplacementFromCandidate(
  spec: ChapterSelectionReviseSpec,
  candidateContent: string,
): string | undefined {
  const expectedPrefix = spec.baseContent.slice(0, spec.startOffset);
  const expectedSuffix = spec.baseContent.slice(spec.endOffset);
  if (candidateContent.length < expectedPrefix.length + expectedSuffix.length) {
    return undefined;
  }
  const replacementEnd = candidateContent.length - expectedSuffix.length;
  const replacement = candidateContent.slice(expectedPrefix.length, replacementEnd);
  const check = assertChapterSelectionOuterBytesUnchanged(spec, candidateContent, replacement);
  return check.ok ? replacement : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asStringArray(value: unknown, limit = 16): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (out.length >= limit) break;
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim());
    }
  }
  return out;
}

/**
 * Build a sanitized, zero-sensitive-tag structured Wave 7–9B + WritingRules context projection
 * for chapter enhanced generation (TVD workspace material & routing hints).
 */
export function buildChapterEnhancedContextMaterial(input: {
  readonly projectPath: string;
  readonly chapterId: string;
  readonly artifacts: Readonly<Record<string, unknown>>;
  readonly currentWriterModelId?: string | null;
  readonly userExplicitlyToggledTvd?: boolean;
  readonly selectionRevise?: ChapterSelectionReviseSpec;
}): ChapterEnhancedContextMaterial {
  const episodeId = resolveEpisodeId(input.artifacts['chapter_brief_input']);
  const writingRules = loadProjectWritingRulesSync(
    input.projectPath,
    input.artifacts as Record<string, unknown>,
  );
  const chapterOverrides = extractChapterRuleOverrides(input.artifacts as Record<string, unknown>, {
    projectPath: input.projectPath,
    chapterId: input.chapterId,
    episodeId,
  });
  const effectiveDistributionPolicy:
    | Pick<ChapterDistributionPolicy, 'distributionMode'>
    | undefined = chapterOverrides?.distributionPolicy
    ? { distributionMode: chapterOverrides.distributionPolicy.distributionMode }
    : undefined;

  const writingRulesTvd = writingRules
    ? projectWritingRulesForTvd(writingRules, {
        ...(input.userExplicitlyToggledTvd !== undefined
          ? { userExplicitlyToggledTvd: input.userExplicitlyToggledTvd }
          : {}),
        ...(effectiveDistributionPolicy ? { distributionPolicy: effectiveDistributionPolicy } : {}),
      })
    : undefined;

  const adultModelRoutingHint = writingRules
    ? resolveAdultModelRoutingHint(
        writingRules,
        effectiveDistributionPolicy,
        input.currentWriterModelId,
      )
    : undefined;

  // 1. S/A/B/C chapter importance
  const rawImportance = asRecord(input.artifacts['chapter_importance']);
  const chapterImportance = rawImportance
    ? {
        ...(typeof rawImportance.tier === 'string' ? { tier: rawImportance.tier } : {}),
        ...(typeof rawImportance.score === 'number' ? { score: rawImportance.score } : {}),
        ...(Array.isArray(rawImportance.reasons)
          ? { reasons: asStringArray(rawImportance.reasons, 8) }
          : {}),
        ...(typeof rawImportance.autoTriggered === 'boolean'
          ? { autoTriggered: rawImportance.autoTriggered }
          : {}),
      }
    : undefined;

  // 2. brief.compiled / chapter_brief
  const brief =
    asRecord(input.artifacts['chapter_brief']) ?? asRecord(input.artifacts['brief.compiled']);
  const preloaded = asRecord(brief?.preloadedSections);

  // 3. AuthorLock redlines (locked asset cards + locked story decisions + brief constraints)
  const authorLocks: string[] = [];
  const rawAssetCards = input.artifacts['asset_cards'];
  if (Array.isArray(rawAssetCards)) {
    for (const card of rawAssetCards) {
      const rec = asRecord(card);
      if (!rec) continue;
      const locked =
        rec.authorLock === true ||
        rec.locked === true ||
        asRecord(rec.author_lock)?.locked === true;
      if (!locked) continue;
      const name =
        typeof rec.name === 'string' ? rec.name : typeof rec.id === 'string' ? rec.id : 'card';
      const core =
        typeof rec.core_identity === 'string'
          ? rec.core_identity
          : typeof rec.summary === 'string'
            ? rec.summary
            : '';
      authorLocks.push(core ? `${name}: ${truncateExcerpt(core, 160)}` : `${name} [locked]`);
      if (authorLocks.length >= 12) break;
    }
  }
  const rawDecisions = input.artifacts['story_decisions'];
  if (Array.isArray(rawDecisions)) {
    for (const dec of rawDecisions) {
      const rec = asRecord(dec);
      if (!rec) continue;
      if (rec.locked === true || rec.hard === true || rec.authorLock === true) {
        const text =
          typeof rec.decision === 'string'
            ? rec.decision
            : typeof rec.summary === 'string'
              ? rec.summary
              : typeof rec.content === 'string'
                ? rec.content
                : '';
        if (text) authorLocks.push(`decision: ${truncateExcerpt(text, 160)}`);
      }
      if (authorLocks.length >= 16) break;
    }
  }
  for (const constraint of asStringArray(brief?.constraints, 8)) {
    authorLocks.push(`constraint: ${truncateExcerpt(constraint, 160)}`);
  }

  // 4. Plot V3 (goal, plotPoints, promiseTasks, curves/plotRuler, episodeAnchors)
  const plotBeats: string[] = [];
  if (Array.isArray(brief?.plotPoints)) {
    for (const pt of brief.plotPoints.slice(0, 12)) {
      const rec = asRecord(pt);
      if (rec && typeof rec.summary === 'string') {
        plotBeats.push(truncateExcerpt(rec.summary, 180));
      } else if (typeof pt === 'string' && pt.trim()) {
        plotBeats.push(truncateExcerpt(pt, 180));
      }
    }
  }
  const promiseTasks: string[] = [];
  if (Array.isArray(brief?.promiseTasks)) {
    for (const task of brief.promiseTasks.slice(0, 10)) {
      const rec = asRecord(task);
      if (rec) {
        const title =
          typeof rec.title === 'string'
            ? rec.title
            : typeof rec.promiseId === 'string'
              ? rec.promiseId
              : '';
        const action =
          typeof rec.action === 'string'
            ? rec.action
            : typeof rec.kind === 'string'
              ? rec.kind
              : '';
        const desc =
          typeof rec.instruction === 'string'
            ? rec.instruction
            : typeof rec.note === 'string'
              ? rec.note
              : '';
        const line = [action, title, desc].filter(Boolean).join(' · ');
        if (line) promiseTasks.push(truncateExcerpt(line, 160));
      }
    }
  }
  const plotV3Goal =
    typeof brief?.goal === 'string' && brief.goal.trim()
      ? truncateExcerpt(brief.goal, 400)
      : undefined;
  const plotRulerCurves =
    typeof preloaded?.curves === 'string' && preloaded.curves.trim()
      ? truncateExcerpt(preloaded.curves, 900)
      : undefined;
  const episodeAnchors =
    typeof preloaded?.episodeAnchors === 'string' && preloaded.episodeAnchors.trim()
      ? truncateExcerpt(preloaded.episodeAnchors, 900)
      : undefined;
  const plotV3 =
    plotV3Goal || plotBeats.length || plotRulerCurves || episodeAnchors || promiseTasks.length
      ? {
          ...(plotV3Goal ? { goal: plotV3Goal } : {}),
          ...(plotBeats.length ? { beats: plotBeats } : {}),
          ...(plotRulerCurves ? { plotRulerCurves } : {}),
          ...(episodeAnchors ? { episodeAnchors } : {}),
          ...(promiseTasks.length ? { promiseTasks } : {}),
        }
      : undefined;

  // 5. Atlas spatial tactical packet & fog boundaries
  const fogBoundaries = [
    ...asStringArray(brief?.mustHide, 16),
    ...asStringArray(input.artifacts['atlas_fog_boundaries'], 16),
  ];
  const uniqueFogBoundaries = [...new Set(fogBoundaries)];
  const spatialPacketObj = brief?.spatialTacticalPacket;
  const spatialPacketText =
    spatialPacketObj !== undefined
      ? truncateExcerpt(
          typeof spatialPacketObj === 'string'
            ? spatialPacketObj
            : JSON.stringify(spatialPacketObj),
          1200,
        )
      : undefined;
  const atlasTactical =
    spatialPacketText || uniqueFogBoundaries.length > 0
      ? {
          ...(spatialPacketText ? { spatialPacket: spatialPacketText } : {}),
          ...(uniqueFogBoundaries.length > 0 ? { fogBoundaries: uniqueFogBoundaries } : {}),
        }
      : undefined;

  const undercurrentCollisions: string[] = [];
  if (Array.isArray(brief?.undercurrentCollisions)) {
    for (const item of brief.undercurrentCollisions.slice(0, 8)) {
      const rec = asRecord(item);
      if (rec) {
        const line = [rec.title ?? rec.id, rec.summary ?? rec.collision ?? rec.description]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .join(': ');
        if (line) undercurrentCollisions.push(truncateExcerpt(line, 200));
      } else if (typeof item === 'string' && item.trim()) {
        undercurrentCollisions.push(truncateExcerpt(item, 200));
      }
    }
  }
  const sceneAgendaSubtexts: string[] = [];
  if (Array.isArray(brief?.sceneAgendaSubtexts)) {
    for (const item of brief.sceneAgendaSubtexts.slice(0, 8)) {
      const rec = asRecord(item);
      if (rec) {
        const line = [
          rec.character ?? rec.actorId ?? rec.sceneId,
          rec.subtext ?? rec.hiddenAgenda ?? rec.directive,
        ]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .join(': ');
        if (line) sceneAgendaSubtexts.push(truncateExcerpt(line, 200));
      } else if (typeof item === 'string' && item.trim()) {
        sceneAgendaSubtexts.push(truncateExcerpt(item, 200));
      }
    }
  }
  const actorAgendaClocks: string[] = [];
  const simSheet = asRecord(brief?.worldSimulationSheet);
  const rawClocks = simSheet?.actorAgendaClocks ?? input.artifacts['actor_agenda_clocks'];
  if (Array.isArray(rawClocks)) {
    for (const item of rawClocks.slice(0, 8)) {
      const rec = asRecord(item);
      if (rec) {
        const line = [rec.actorId ?? rec.name, rec.goal ?? rec.agenda ?? rec.status]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .join(': ');
        if (line) actorAgendaClocks.push(truncateExcerpt(line, 160));
      }
    }
  }
  const wave9aUndercurrents =
    undercurrentCollisions.length || sceneAgendaSubtexts.length || actorAgendaClocks.length
      ? {
          ...(undercurrentCollisions.length ? { undercurrentCollisions } : {}),
          ...(sceneAgendaSubtexts.length ? { sceneAgendaSubtexts } : {}),
          ...(actorAgendaClocks.length ? { actorAgendaClocks } : {}),
        }
      : undefined;

  // 7. CanonicalVisualEvidence
  let canonicalVisualEvidence: string | undefined;
  const rawVisual = input.artifacts['canonical_visual_evidence'];
  if (rawVisual !== undefined) {
    try {
      const normalized = normalizeCanonicalVisualEvidence(rawVisual, {
        modelSupportsVision: false,
      });
      const formatted = normalized
        ? formatCanonicalVisualEvidenceTextBlock(normalized, 'writer')
        : '';
      if (formatted && formatted.trim()) {
        canonicalVisualEvidence = truncateExcerpt(formatted, 1000);
      } else {
        const rec = asRecord(rawVisual);
        if (rec && rec.spoilerFirewallApplied !== false) {
          const fallback =
            typeof rec.fallbackTextSummary === 'string' && rec.fallbackTextSummary.trim()
              ? rec.fallbackTextSummary.trim()
              : Array.isArray(rec.entries) && rec.entries.length > 0
                ? rec.entries
                    .slice(0, 6)
                    .map((item) => {
                      const entry = asRecord(item);
                      if (!entry) return '';
                      const subject =
                        typeof entry.subjectName === 'string'
                          ? entry.subjectName
                          : typeof entry.name === 'string'
                            ? entry.name
                            : '';
                      const summary = typeof entry.summary === 'string' ? entry.summary : '';
                      return [subject, summary].filter(Boolean).join(': ');
                    })
                    .filter(Boolean)
                    .join('; ')
                : '';
          if (fallback) canonicalVisualEvidence = truncateExcerpt(fallback, 1000);
        }
      }
    } catch {
      if (typeof rawVisual === 'string' && rawVisual.trim()) {
        canonicalVisualEvidence = truncateExcerpt(rawVisual, 1000);
      }
    }
  }

  // 8. WorkingStyle (creative_preferences)
  const rawWorkingStyle = asRecord(input.artifacts['creative_preferences']);
  const workingStyle = rawWorkingStyle ? structuredClone(rawWorkingStyle) : undefined;

  // 9. Selection revise boundaries (when active)
  const selectionReviseSummary = input.selectionRevise
    ? {
        startOffset: input.selectionRevise.startOffset,
        endOffset: input.selectionRevise.endOffset,
        originalSelection: input.selectionRevise.originalSelection,
        prefixExcerpt: input.selectionRevise.baseContent.slice(
          Math.max(0, input.selectionRevise.startOffset - 240),
          input.selectionRevise.startOffset,
        ),
        suffixExcerpt: input.selectionRevise.baseContent.slice(
          input.selectionRevise.endOffset,
          Math.min(input.selectionRevise.baseContent.length, input.selectionRevise.endOffset + 240),
        ),
      }
    : undefined;

  // Assemble sanitized deterministic text block for TVD workspace material
  const lines: string[] = [];
  if (writingRulesTvd && writingRulesTvd.styleAssertions.length > 0) {
    lines.push(`[WritingRulesCraftAssertions] ${writingRulesTvd.styleAssertions.join(' | ')}`);
  }
  if (chapterImportance && (chapterImportance.tier || chapterImportance.score !== undefined)) {
    lines.push(
      `[ChapterImportance] tier=${chapterImportance.tier ?? 'unknown'} score=${chapterImportance.score ?? 0}` +
        (chapterImportance.reasons?.length
          ? ` reasons=${chapterImportance.reasons.join('; ')}`
          : ''),
    );
  }
  if (authorLocks.length > 0) {
    lines.push(`[AuthorLocks]\n- ${authorLocks.join('\n- ')}`);
  }
  if (plotV3) {
    const plotLines: string[] = [];
    if (plotV3.goal) plotLines.push(`goal: ${plotV3.goal}`);
    if (plotV3.beats?.length) plotLines.push(`beats:\n  - ${plotV3.beats.join('\n  - ')}`);
    if (plotV3.promiseTasks?.length)
      plotLines.push(`promises:\n  - ${plotV3.promiseTasks.join('\n  - ')}`);
    if (plotV3.plotRulerCurves) plotLines.push(`curves: ${plotV3.plotRulerCurves}`);
    if (plotV3.episodeAnchors) plotLines.push(`anchors: ${plotV3.episodeAnchors}`);
    if (plotLines.length > 0) lines.push(`[PlotV3]\n${plotLines.join('\n')}`);
  }
  if (atlasTactical) {
    const atlasLines: string[] = [];
    if (atlasTactical.spatialPacket) atlasLines.push(`tactical: ${atlasTactical.spatialPacket}`);
    if (atlasTactical.fogBoundaries?.length)
      atlasLines.push(`fogBoundaries:\n  - ${atlasTactical.fogBoundaries.join('\n  - ')}`);
    if (atlasLines.length > 0) lines.push(`[AtlasTacticalAndFog]\n${atlasLines.join('\n')}`);
  }
  if (wave9aUndercurrents) {
    const w9Lines: string[] = [];
    if (wave9aUndercurrents.undercurrentCollisions?.length) {
      w9Lines.push(`collisions:\n  - ${wave9aUndercurrents.undercurrentCollisions.join('\n  - ')}`);
    }
    if (wave9aUndercurrents.sceneAgendaSubtexts?.length) {
      w9Lines.push(`subtexts:\n  - ${wave9aUndercurrents.sceneAgendaSubtexts.join('\n  - ')}`);
    }
    if (wave9aUndercurrents.actorAgendaClocks?.length) {
      w9Lines.push(`clocks:\n  - ${wave9aUndercurrents.actorAgendaClocks.join('\n  - ')}`);
    }
    if (w9Lines.length > 0) lines.push(`[Wave9AUndercurrents]\n${w9Lines.join('\n')}`);
  }
  if (canonicalVisualEvidence) {
    lines.push(`[CanonicalVisualEvidence]\n${canonicalVisualEvidence}`);
  }
  if (workingStyle) {
    lines.push(`[WorkingStyle]\n${truncateExcerpt(JSON.stringify(workingStyle), 500)}`);
  }
  if (selectionReviseSummary) {
    lines.push(
      `[SelectionReviseContract]\nstartOffset=${selectionReviseSummary.startOffset} endOffset=${selectionReviseSummary.endOffset}\n` +
        `prefixContext=${JSON.stringify(selectionReviseSummary.prefixExcerpt)}\n` +
        `originalSelection=${JSON.stringify(selectionReviseSummary.originalSelection)}\n` +
        `suffixContext=${JSON.stringify(selectionReviseSummary.suffixExcerpt)}\n` +
        `outputRule=Emit only the replacement string in Data.replacement; bytes outside [startOffset, endOffset) are mechanically locked.`,
    );
  }

  const text = sanitizeTvdMaterialText(lines.join('\n\n'));
  const sha256 = sha256Utf8(text);

  return Object.freeze({
    version: 1 as const,
    chapterId: input.chapterId,
    ...(episodeId ? { episodeId } : {}),
    ...(writingRulesTvd ? { writingRulesTvd } : {}),
    ...(adultModelRoutingHint ? { adultModelRoutingHint } : {}),
    ...(chapterImportance ? { chapterImportance } : {}),
    ...(authorLocks.length > 0 ? { authorLocks } : {}),
    ...(plotV3 ? { plotV3 } : {}),
    ...(atlasTactical ? { atlasTactical } : {}),
    ...(wave9aUndercurrents ? { wave9aUndercurrents } : {}),
    ...(canonicalVisualEvidence ? { canonicalVisualEvidence } : {}),
    ...(workingStyle ? { workingStyle } : {}),
    ...(selectionReviseSummary ? { selectionRevise: selectionReviseSummary } : {}),
    text,
    sha256,
  });
}

/**
 * Attach the sanitized Wave 7–9B & WritingRules context material to the first `project-document`
 * SourceLifecycle material so Shell's `qualifySource` remains 100% current while TVD solver &
 * evaluator receive the full structured context with tamper-proof raw-file SHA-256 verification.
 */
export function augmentChapterEnhancedMaterials(
  materials: PiNativeEnhancedGoalRunInput['materials'],
  contextMaterial: ChapterEnhancedContextMaterial | undefined,
): {
  readonly materials: PiNativeEnhancedGoalRunInput['materials'];
  readonly augmentations: readonly ChapterEnhancedMaterialAugmentation[];
} {
  if (!contextMaterial || !contextMaterial.text.trim() || materials.length === 0) {
    return { materials, augmentations: [] };
  }
  const targetIdx = materials.findIndex((item) => item.source.domain === 'project-document');
  if (targetIdx < 0) {
    return { materials, augmentations: [] };
  }
  const target = materials[targetIdx]!;
  const suffix = `\n\n${CHAPTER_ENHANCED_CONTEXT_MARKER}\n${contextMaterial.text}`;
  const augmented = materials.map((item, idx) =>
    idx === targetIdx
      ? { source: structuredClone(item.source), text: `${item.text}${suffix}` }
      : item,
  );
  const augmentations: ChapterEnhancedMaterialAugmentation[] = [
    Object.freeze({
      sourceHash: enhancedHash(target.source),
      rawTextSha256: sha256Utf8(target.text),
      suffix,
    }),
  ];
  return { materials: augmented, augmentations };
}

/** The fixed chapter/run/decision envelope is native state, never solver-editable Data. */
export function nativeChapterEnhancedData(
  candidate: ChapterAcceptArtifact,
  selectionRevise?: ChapterSelectionReviseSpec,
): Readonly<Record<string, Json>> {
  if (
    typeof candidate.candidate.title !== 'string' ||
    typeof candidate.candidate.content !== 'string'
  ) {
    throw new Error('native-chapter-enhanced-candidate-invalid');
  }
  if (selectionRevise) {
    const replacement = extractSelectionReplacementFromCandidate(
      selectionRevise,
      candidate.candidate.content,
    );
    if (replacement === undefined) {
      throw new Error('native-chapter-enhanced-selection-outer-bytes-mutated');
    }
    return Object.freeze({ replacement });
  }
  return Object.freeze({ title: candidate.candidate.title, content: candidate.candidate.content });
}

export interface NativeChapterEnhancedConsumerOptions {
  readonly input: PiNativeEnhancedGoalRunInput;
  readonly chapterId: string;
  /** Native chapter identity remains available even when normal content generation terminates without a candidate. */
  readonly publicationTarget: () => Pick<
    ChapterAcceptArtifact,
    'chapterId' | 'runId' | 'storyDecisions'
  >;
  /** Loaded from the original durable chapter checkpoint on a cold restore. */
  readonly candidate?: ChapterAcceptArtifact;
  /**
   * When normal chapter-chain already produced an accepted candidate prior to entering enhanced mode,
   * pass it here so the host evaluates the existing draft before `taggedRetry` / `tvd` (B-04 fix).
   */
  readonly initialOutcomeCandidate?: ChapterAcceptArtifact;
  /** Optional selection-level revise contract (`{ replacement }` + zero outer-byte mutation). */
  readonly selectionRevise?: ChapterSelectionReviseSpec;
  /** Tamper-checked suffixes appended onto SourceLifecycle-qualified materials. */
  readonly materialAugmentations?: readonly ChapterEnhancedMaterialAugmentation[];
  /** Run the original full candidate chapter flow. Only content termination returns undefined; technical failures throw. */
  readonly normal: (
    input: Parameters<PiNativeEnhancedGoalConsumer['normal']>[0],
  ) => Promise<
    | ChapterAcceptArtifact
    | { readonly kind: 'failed'; readonly safetyRefusal?: boolean }
    | undefined
  >;
  readonly operation: () => PiNativeOperationRef | undefined;
  readonly executeTool: PiNativeEnhancedGoalConsumer['executeTool'];
  readonly resolveTools?: PiNativeEnhancedGoalConsumer['resolveTools'];
  readonly prepareSolverTools?: PiNativeEnhancedGoalConsumer['prepareSolverTools'];
  readonly readMaterial: NonNullable<PiNativeEnhancedGoalConsumer['readMaterial']>;
  readonly publish: (candidate: ChapterAcceptArtifact, candidateSha256: string) => Promise<Json>;
  readonly validatePublished: (candidate: ChapterAcceptArtifact, receipt: Json) => Promise<boolean>;
  readonly reconcilePublication: (
    candidate: ChapterAcceptArtifact,
    candidateSha256: string,
  ) => ReturnType<NonNullable<PiNativeEnhancedGoalConsumer['reconcilePublication']>>;
  readonly preparePublishedRevision?: (
    candidate: ChapterAcceptArtifact,
    candidateSha256: string,
    receipt: Json,
  ) => Promise<boolean>;
  readonly continueAfterCompleted?: () => Promise<void>;
}

export interface NativeChapterEnhancedGoalConsumer extends PiNativeEnhancedGoalConsumer {
  /** Present when an accepted initial chapter draft already exists prior to enhanced evaluation. */
  readonly initialOutcome?: {
    readonly kind: 'candidate';
    readonly data: Readonly<Record<string, Json>>;
    readonly operation?: PiNativeOperationRef;
  };
}

/** A chapter adapter only. Native owns selection, validation, budgets, effects and the solver child. */
export function createNativeChapterEnhancedConsumer(
  options: NativeChapterEnhancedConsumerOptions,
): NativeChapterEnhancedGoalConsumer {
  const materials = structuredClone(options.input.materials);
  const augmentationsBySourceHash = new Map(
    (options.materialAugmentations ?? []).map((entry) => [entry.sourceHash, entry]),
  );
  const selectionRevise = options.selectionRevise;
  let envelope = options.candidate && structuredClone(options.candidate);
  const acceptEnvelope = (candidate: ChapterAcceptArtifact) => {
    if (
      candidate.chapterId !== options.chapterId ||
      !candidate.runId ||
      (envelope && candidate.runId !== envelope.runId)
    ) {
      throw new Error('native-chapter-enhanced-original-changed');
    }
    if (!selectionRevise || candidate.candidate.content.length > 0) {
      if (
        typeof candidate.candidate.title !== 'string' ||
        typeof candidate.candidate.content !== 'string'
      ) {
        throw new Error('native-chapter-enhanced-candidate-invalid');
      }
    }
    envelope = structuredClone(candidate);
  };
  if (envelope) acceptEnvelope(envelope);
  const candidateFrom = (data: Readonly<Record<string, Json>>): ChapterAcceptArtifact => {
    const target = options.publicationTarget();
    if (!target || target.chapterId !== options.chapterId || !target.runId) {
      throw new Error('native-chapter-enhanced-target-unavailable');
    }
    if (selectionRevise) {
      if (Object.keys(data).length !== 1 || typeof data.replacement !== 'string') {
        throw new Error('native-chapter-enhanced-data-invalid');
      }
      const mergedContent = applyChapterSelectionReplacement(selectionRevise, data.replacement);
      return {
        chapterId: target.chapterId,
        runId: target.runId,
        ...(target.storyDecisions
          ? { storyDecisions: structuredClone(target.storyDecisions) }
          : {}),
        candidate: {
          title: selectionRevise.baseTitle,
          content: mergedContent,
          wordCount: recountDraftWordCount(mergedContent),
        },
      };
    }
    if (
      Object.keys(data).length !== 2 ||
      typeof data.title !== 'string' ||
      typeof data.content !== 'string'
    ) {
      throw new Error('native-chapter-enhanced-data-invalid');
    }
    return {
      chapterId: target.chapterId,
      runId: target.runId,
      ...(target.storyDecisions ? { storyDecisions: structuredClone(target.storyDecisions) } : {}),
      candidate: {
        title: data.title,
        content: data.content,
        wordCount:
          envelope &&
          data.content === envelope.candidate.content &&
          envelope.candidate.wordCount !== undefined
            ? envelope.candidate.wordCount
            : recountDraftWordCount(data.content),
      },
    };
  };

  let initialOutcome: NativeChapterEnhancedGoalConsumer['initialOutcome'];
  if (
    options.initialOutcomeCandidate &&
    options.initialOutcomeCandidate.candidate.content.trim().length > 0
  ) {
    try {
      const initialData = nativeChapterEnhancedData(
        options.initialOutcomeCandidate,
        selectionRevise,
      );
      const op = options.operation();
      initialOutcome = Object.freeze({
        kind: 'candidate' as const,
        data: initialData,
        ...(op ? { operation: op } : {}),
      });
    } catch {
      initialOutcome = undefined;
    }
  }

  return {
    ...(initialOutcome ? { initialOutcome } : {}),
    async normal(input) {
      options.input.abort.throwIfAborted();
      await options.input.validateSource();
      const candidate = await runWithNativeChapterEnhancedAttempt(
        options.input.role,
        input.attempt,
        () => options.normal(input),
      );
      options.input.abort.throwIfAborted();
      await options.input.validateSource();
      if (!candidate) return { kind: 'failed' };
      if ('kind' in candidate && candidate.kind === 'failed') {
        return candidate.safetyRefusal
          ? { kind: 'failed', safetyRefusal: true }
          : { kind: 'failed' };
      }
      const artifact = candidate as ChapterAcceptArtifact;
      acceptEnvelope(artifact);
      const operation = options.operation();
      return {
        kind: 'candidate',
        data: nativeChapterEnhancedData(artifact, selectionRevise),
        ...(operation ? { operation } : {}),
      };
    },
    executeTool: options.executeTool,
    ...(options.resolveTools ? { resolveTools: options.resolveTools } : {}),
    ...(options.prepareSolverTools ? { prepareSolverTools: options.prepareSolverTools } : {}),
    async readMaterial(source) {
      options.input.abort.throwIfAborted();
      const sourceHash = enhancedHash(source);
      const admitted = materials.find((material) => enhancedHash(material.source) === sourceHash);
      if (!admitted) throw new Error('native-chapter-enhanced-material-not-admitted');
      const actual = await options.readMaterial(source);
      options.input.abort.throwIfAborted();
      const augmentation = augmentationsBySourceHash.get(sourceHash);
      if (augmentation) {
        if (
          !actual.complete ||
          enhancedHash(actual.source) !== sourceHash ||
          sha256Utf8(actual.text) !== augmentation.rawTextSha256 ||
          `${actual.text}${augmentation.suffix}` !== admitted.text
        ) {
          throw new Error('native-chapter-enhanced-material-changed');
        }
        return { source: actual.source, text: admitted.text, complete: true };
      }
      if (
        !actual.complete ||
        enhancedHash(actual.source) !== sourceHash ||
        actual.text !== admitted.text
      ) {
        throw new Error('native-chapter-enhanced-material-changed');
      }
      return actual;
    },
    async publish({ data, candidateSha256 }) {
      if (enhancedHash(data) !== candidateSha256)
        throw new Error('native-chapter-enhanced-publication-binding');
      options.input.abort.throwIfAborted();
      await options.input.validateSource();
      return options.publish(candidateFrom(data), candidateSha256);
    },
    validatePublished: ({ data, receipt }) =>
      options.validatePublished(candidateFrom(data), receipt),
    reconcilePublication({ data, candidateSha256 }) {
      if (enhancedHash(data) !== candidateSha256)
        throw new Error('native-chapter-enhanced-publication-binding');
      return options.reconcilePublication(candidateFrom(data), candidateSha256);
    },
    ...(options.preparePublishedRevision
      ? {
          async preparePublishedRevision({ data, candidateSha256, receipt }) {
            if (enhancedHash(data) !== candidateSha256)
              throw new Error('native-chapter-enhanced-publication-binding');
            options.input.abort.throwIfAborted();
            return options.preparePublishedRevision!(candidateFrom(data), candidateSha256, receipt);
          },
        }
      : {}),
    ...(options.continueAfterCompleted
      ? { continueAfterCompleted: options.continueAfterCompleted }
      : {}),
  };
}

export async function runNativeChapterEnhancedGoal(
  ports: NativeDialoguePorts,
  options: NativeChapterEnhancedConsumerOptions,
) {
  if (!ports.runNativeEnhancedGoal) throw new Error('native-chapter-enhanced-host-unavailable');
  return ports.runNativeEnhancedGoal(options.input, createNativeChapterEnhancedConsumer(options));
}
