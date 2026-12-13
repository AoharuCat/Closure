import type {
  TavernOverlapAssessment,
  TavernOverlapKind,
  TavernPluginTier,
} from '@closure/shared-contracts';
import {
  CLOSURE_NATIVE_FEATURE_KEYS,
  COMPLEMENTARY_META_PATTERNS,
  OVERLAP_PATTERNS,
  PROMPT_REWRITE_PATTERNS,
  TRANSPORT_PATTERNS,
  type SignalPattern,
} from './overlapPatterns';

export { CLOSURE_NATIVE_FEATURE_KEYS };
export type { TavernOverlapAssessment, TavernOverlapKind, TavernPluginTier };

/**
 * R9 Four-Class Plugin Stratification & 6 Native-Overlap Detector (0-LLM static + optional decision hook).
 *
 * Pure Node/TypeScript (zero Electron dependency).
 * Returns strict `TavernOverlapAssessment` DTOs matching `@closure/shared-contracts`.
 * Classifies user-imported SillyTavern presets & scripts into:
 * - `class1_transport`: model fetch/SSE/sanitization/anti-truncation transport plugins (e.g. Twintail v5.2.15)
 * - `class2_prompt_rewrite`: prompt presets & pre/post prompt-rewriting micro-scripts (e.g. Huluhulu 615-line script)
 * - `class3_complementary`: benign complementary helper plugins (e.g. outfit/costume designer)
 * - `class4_native_overlap`: plugins overlapping Closure's 6 native subsystems
 *   (`memory_rag` | `world_map` | `state_var_db` | `outline_structure` | `image_gen` | `auto_rewrite`).
 */

export interface TavernOverlapScanInput {
  readonly name?: string | null;
  readonly filename?: string | null;
  readonly description?: string | null;
  readonly code?: string | null;
  /** True when the imported asset is a declarative ST preset JSON (or preset-embedded regex/prompts). */
  readonly isPresetAsset?: boolean;
  /** Optional button names declared in `button.buttons`. */
  readonly buttonNames?: readonly string[];
}

export interface TavernOverlapDecisionReviewInput {
  readonly scanInput: {
    readonly name: string;
    readonly filename: string;
    readonly description: string;
    readonly codeSample: string;
    readonly isPresetAsset: boolean;
  };
  readonly staticAssessment: TavernOverlapAssessment;
}

export interface TavernOverlapDecisionReviewOutput {
  readonly tier?: TavernPluginTier;
  readonly overlapKinds?: readonly TavernOverlapKind[];
  readonly confidence?: number;
  readonly summary?: string;
}

/** Optional local decision model (`llama-systemone`) review hook for borderline cases. */
export type TavernOverlapDecisionReviewer = (
  input: TavernOverlapDecisionReviewInput,
  signal?: AbortSignal,
) => Promise<TavernOverlapDecisionReviewOutput | null | undefined>;

export interface AssessPluginOverlapOptions {
  readonly decisionReviewer?: TavernOverlapDecisionReviewer;
  readonly forceDecisionReview?: boolean;
  readonly decisionTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

/**
 * Strip single-line comments, block comments, and defensive tag-skip regex literals
 * (such as `PROTECTED_RX = /...<UpdateVariable>.../` in prompt scripts) so incidental
 * compatibility mentions never cause false-positive Class 4 hits.
 */
function stripIncidentalCodeNoise(rawCode: string): string {
  if (!rawCode) return '';
  const bounded =
    rawCode.length > 240_000 ? `${rawCode.slice(0, 120_000)}\n${rawCode.slice(-120_000)}` : rawCode;
  return bounded
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/[^\r\n]*/g, '$1 ')
    .replace(/\bPROTECTED_RX\s*=\s*\/[^\r\n]+\/[gimsuy]*/g, ' ');
}

function evaluatePatterns(
  patterns: readonly SignalPattern[],
  metaText: string,
  cleanCode: string,
): { score: number; matched: string[] } {
  let score = 0;
  const matched: string[] = [];
  for (const p of patterns) {
    let hit = false;
    if (p.target === 'meta') {
      hit = metaText.length > 0 && p.regex.test(metaText);
    } else if (p.target === 'code') {
      hit = cleanCode.length > 0 && p.regex.test(cleanCode);
    } else {
      hit =
        (metaText.length > 0 && p.regex.test(metaText)) ||
        (cleanCode.length > 0 && p.regex.test(cleanCode));
    }
    if (hit) {
      score += p.weight;
      matched.push(p.id);
    }
  }
  return { score, matched };
}

export function getNativeReplacementHintKey(
  overlapKinds: readonly TavernOverlapKind[],
): string | undefined {
  if (overlapKinds.length === 0) return undefined;
  return overlapKinds.map((k) => CLOSURE_NATIVE_FEATURE_KEYS[k]).join(',');
}

/**
 * Pure 0-LLM deterministic static classifier for R9 four-class stratification
 * and 6-category native overlap detection.
 */
export function detectPluginOverlapStatic(input: TavernOverlapScanInput): TavernOverlapAssessment {
  const name = (input.name ?? '').trim();
  const filename = (input.filename ?? '').trim();
  const description = (input.description ?? '').trim();
  const buttons = (input.buttonNames ?? []).filter(
    (b) => typeof b === 'string' && b.trim().length > 0,
  );
  const metaText = [name, filename, description, ...buttons].filter(Boolean).join('\n');
  const rawCode = typeof input.code === 'string' ? input.code : '';
  const cleanCode = stripIncidentalCodeNoise(rawCode);

  const transportEval = evaluatePatterns(TRANSPORT_PATTERNS, metaText, cleanCode);
  const promptEval = evaluatePatterns(PROMPT_REWRITE_PATTERNS, metaText, cleanCode);
  const complementaryEval = evaluatePatterns(COMPLEMENTARY_META_PATTERNS, metaText, cleanCode);

  const overlapHits: Array<{
    kind: TavernOverlapKind;
    score: number;
    matched: string[];
  }> = [];

  for (const kind of Object.keys(OVERLAP_PATTERNS) as TavernOverlapKind[]) {
    const res = evaluatePatterns(OVERLAP_PATTERNS[kind], metaText, cleanCode);
    if (res.score >= 5) {
      overlapHits.push({ kind, score: res.score, matched: res.matched });
    }
  }

  if (input.isPresetAsset && cleanCode.length === 0 && overlapHits.length === 0) {
    return {
      tier: 'class2_prompt_rewrite',
      overlapKinds: [],
      confidence: 0.95,
      source: 'heuristic',
      matchedSignals: ['declarative_preset_asset'],
      recommendDiscourage: false,
      summary: 'Declarative SillyTavern prompt preset classified as Class 2 prompt/rewrite asset.',
    };
  }

  const maxOverlapScore = overlapHits.reduce((m, item) => Math.max(m, item.score), 0);

  // Strong transport plugins (e.g. Twintail v5.2.15) are Class 1 first-class citizens even if
  // their code contains defensive compatibility helpers for third-party tags.
  const isStrongTransport =
    transportEval.score >= 9 ||
    (transportEval.matched.includes('fetch_monkey_patch') &&
      (transportEval.matched.includes('llm_chat_endpoint_rx') ||
        transportEval.matched.includes('sse_stream_decoder')));

  if (isStrongTransport && maxOverlapScore < 9) {
    return {
      tier: 'class1_transport',
      overlapKinds: [],
      confidence: Math.min(0.98, 0.72 + transportEval.score * 0.02),
      source: 'heuristic',
      matchedSignals: transportEval.matched,
      recommendDiscourage: false,
      summary:
        'Detected model fetch/SSE transport interception and protocol stream processing (Class 1).',
    };
  }

  if (overlapHits.length > 0) {
    overlapHits.sort((a, b) => b.score - a.score);
    const overlapKinds = overlapHits.map((h) => h.kind);
    const nativeReplacementHint = getNativeReplacementHintKey(overlapKinds);
    return {
      tier: 'class4_native_overlap',
      overlapKinds,
      confidence: Math.min(0.97, 0.68 + maxOverlapScore * 0.03),
      source: 'heuristic',
      matchedSignals: overlapHits.flatMap((h) => h.matched),
      ...(nativeReplacementHint ? { nativeReplacementHint } : {}),
      recommendDiscourage: true,
      summary: `Detected overlap with Closure native capabilities: ${overlapKinds.join(', ')}.`,
    };
  }

  if (transportEval.score >= 5 && transportEval.score >= promptEval.score) {
    return {
      tier: 'class1_transport',
      overlapKinds: [],
      confidence: Math.min(0.92, 0.65 + transportEval.score * 0.03),
      source: 'heuristic',
      matchedSignals: transportEval.matched,
      recommendDiscourage: false,
      summary: 'Detected model transport or stream rewriting features (Class 1).',
    };
  }

  if (promptEval.score >= 5 || (input.isPresetAsset && promptEval.score >= 2)) {
    return {
      tier: 'class2_prompt_rewrite',
      overlapKinds: [],
      confidence: Math.min(0.95, 0.68 + promptEval.score * 0.03),
      source: 'heuristic',
      matchedSignals: promptEval.matched,
      recommendDiscourage: false,
      summary: 'Detected prompt-ready/message-formatter rewriting micro-script (Class 2).',
    };
  }

  return {
    tier: 'class3_complementary',
    overlapKinds: [],
    confidence: complementaryEval.score > 0 ? 0.86 : 0.72,
    source: 'heuristic',
    matchedSignals:
      complementaryEval.matched.length > 0 ? complementaryEval.matched : ['no_native_overlap'],
    recommendDiscourage: false,
    summary:
      'No Closure native capability overlap detected; classified as complementary helper (Class 3).',
  };
}

/**
 * Full R9 overlap assessment: executes 0-LLM static scan first, then optionally consults
 * the local decision model review hook for low-confidence/borderline plugins (with
 * fail-open fallback to the deterministic static result).
 */
export async function assessPluginOverlap(
  input: TavernOverlapScanInput,
  options: AssessPluginOverlapOptions = {},
): Promise<TavernOverlapAssessment> {
  const staticAssessment = detectPluginOverlapStatic(input);
  const reviewer = options.decisionReviewer;
  const shouldReview =
    typeof reviewer === 'function' &&
    (options.forceDecisionReview === true || staticAssessment.confidence < 0.8);

  if (!shouldReview) {
    return staticAssessment;
  }

  const rawCode = typeof input.code === 'string' ? input.code : '';
  const codeSample =
    rawCode.length > 4_000
      ? `${rawCode.slice(0, 2_500)}\n/* ... */\n${rawCode.slice(-1_500)}`
      : rawCode;

  const timeoutMs = options.decisionTimeoutMs ?? 5_000;
  const controller = new AbortController();
  const onParentAbort = (): void => controller.abort(options.signal?.reason);
  if (options.signal) {
    if (options.signal.aborted) return staticAssessment;
    options.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error('decision-review-timeout')), timeoutMs);

  try {
    const reviewed = await reviewer(
      {
        scanInput: {
          name: (input.name ?? '').trim(),
          filename: (input.filename ?? '').trim(),
          description: (input.description ?? '').trim(),
          codeSample,
          isPresetAsset: Boolean(input.isPresetAsset),
        },
        staticAssessment,
      },
      controller.signal,
    );

    if (!reviewed || !reviewed.tier) {
      return staticAssessment;
    }

    const nextOverlapKinds: TavernOverlapKind[] =
      reviewed.tier === 'class4_native_overlap'
        ? [
            ...(reviewed.overlapKinds && reviewed.overlapKinds.length > 0
              ? reviewed.overlapKinds
              : staticAssessment.overlapKinds),
          ]
        : [];
    const nativeReplacementHint = getNativeReplacementHintKey(nextOverlapKinds);

    return {
      tier: reviewed.tier,
      overlapKinds: nextOverlapKinds,
      confidence:
        typeof reviewed.confidence === 'number' && Number.isFinite(reviewed.confidence)
          ? Math.max(0, Math.min(1, reviewed.confidence))
          : staticAssessment.confidence,
      source: 'decision_model',
      matchedSignals: [...staticAssessment.matchedSignals, 'decision_model_review'],
      ...(nativeReplacementHint ? { nativeReplacementHint } : {}),
      recommendDiscourage: reviewed.tier === 'class4_native_overlap',
      summary: reviewed.summary?.trim() || staticAssessment.summary,
    };
  } catch {
    return staticAssessment;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onParentAbort);
  }
}
