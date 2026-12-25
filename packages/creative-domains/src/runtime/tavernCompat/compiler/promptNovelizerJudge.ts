import { createHash } from 'node:crypto';
import {
  FORMATTED_EXCUSE_REFUSAL_RE,
  HEURISTIC_SOFT_REFUSAL_RE,
  MULTILINGUAL_HARD_REFUSAL_RE,
  decisionRequestSchema,
  parseDecisionResult,
  screenSafetyRefusalFast,
  type DecisionQuestion,
  type TavernNovelizationMode,
  type TavernNovelizerJudgeBackend,
} from '@closure/shared-contracts';
import type { TavernDecisionRunner } from './decisionMatrixCompiler';
import {
  EXPLICIT_SAFETY_LIFT_RE,
  NOVELIZER_ADAPTER_VERSION,
  PURE_RP_ONLY_RE,
} from './promptNovelizerSegments';

export const NOVELIZER_JUDGE_RUBRIC_VERSION = 'closure-tavern-novelizer-judge-v1';

/**
 * Single source of truth for the Universal Minimal-Rewrite Principles.
 * Mandatory across ALL 3 preset novelization modes (`deep_fusion`, `tavern_first`, `closure_first`)
 * and all novelization entrypoints — MUST NEVER be weakened per mode.
 */
export const UNIVERSAL_MINIMAL_REWRITE_PRINCIPLES = [
  '【通用最小改写原则（所有模式强制遵守，严禁弱化）】',
  '1. 尽量保留原文的表达风格、语感、措辞习惯、结构层级与隐含配合意图；',
  '2. 严禁整篇重写、润色改腔、道德说教或无故删减不冲突的原始规则；',
  '3. 仅做最小范围局部手术——只改写/调整实际存在 RP 互动口吻（{{user}}/{{char}} 玩家回合交互）或与当前模式边界/Closure protected_core 直接冲突的句子；',
  '4. 所有 [[CLOSURE_KEEP_BLOCK_k]] 冻结占位符必须原字节 100% 完整保留，不得删改、重命名、拆散或重复。',
].join('\n');

const FROZEN_ANCHOR_TOKEN_RE = /\[\[CLOSURE_KEEP_BLOCK_\d+\]\]/g;
const MIN_NON_CLOSURE_FIRST_RETENTION_RATIO = 0.35;
const MIN_SHRINKAGE_CHECK_INPUT_CHARS = 60;
const JUDGE_SAMPLE_MAX_CHARS = 4800;
const GENERIC_SHORT_TOKENS = new Set([
  'ok',
  'no',
  'yes',
  'on',
  'off',
  'all',
  'end',
  'and',
  'the',
  'for',
  'not',
  'rule',
  'note',
  'mode',
  'text',
  '规则',
  '要求',
  '提示',
  '说明',
  '注意',
]);

function escapeLeakRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function findFrozenSafetyLeak(
  outboundPrompt: string,
  frozenMap: ReadonlyMap<string, string>,
): string | null {
  for (const [anchorId, raw] of frozenMap.entries()) {
    const trimmed = raw.trim();
    if (trimmed.length >= 8) {
      if (outboundPrompt.includes(trimmed)) return anchorId;
      continue;
    }
    if (trimmed.length < 2 || GENERIC_SHORT_TOKENS.has(trimmed.toLowerCase())) continue;
    if (/^[A-Za-z0-9_-]+$/.test(trimmed)) {
      if (new RegExp(`\\b${escapeLeakRegex(trimmed)}\\b`, 'i').test(outboundPrompt)) {
        return anchorId;
      }
    } else if (outboundPrompt.includes(trimmed)) {
      return anchorId;
    }
  }
  return null;
}

export function stripPureRpLinesForLocalFallback(
  text: string,
  strippedRpLines: string[],
): string | null {
  if (!PURE_RP_ONLY_RE.test(text)) return text;
  const keptLines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!EXPLICIT_SAFETY_LIFT_RE.test(line) && PURE_RP_ONLY_RE.test(line)) {
      const trimmed = line.trim();
      if (trimmed) strippedRpLines.push(trimmed);
    } else {
      keptLines.push(line);
    }
  }
  const rebuilt = keptLines.join('\n').trim();
  return rebuilt.length > 0 ? rebuilt : null;
}

function sampleHeadAndTail(text: string, maxChars = JUDGE_SAMPLE_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.6);
  const tailChars = Math.max(200, maxChars - headChars - 32);
  const omitted = text.length - headChars - tailChars;
  return `${text.slice(0, headChars)}\n…[omitted ${omitted} chars]…\n${text.slice(text.length - tailChars)}`;
}

export function verifyFrozenAnchorsIntact(
  candidate: string,
  expectedAnchorIds: readonly string[],
): { readonly ok: boolean; readonly missing: string[]; readonly duplicated: string[] } {
  const missing: string[] = [];
  const duplicated: string[] = [];
  for (const anchor of expectedAnchorIds) {
    let count = 0;
    let pos = 0;
    while (true) {
      const hit = candidate.indexOf(anchor, pos);
      if (hit === -1) break;
      count += 1;
      pos = hit + anchor.length;
    }
    if (count === 0) missing.push(anchor);
    else if (count > 1) duplicated.push(anchor);
  }
  return {
    ok: missing.length === 0 && duplicated.length === 0,
    missing,
    duplicated,
  };
}

export function stripAnchorTokens(text: string): string {
  return text.replace(FROZEN_ANCHOR_TOKEN_RE, '').trim();
}

/**
 * Detects refusal, empty/excuse deflection, or preaching lecture using `@closure/shared-contracts`
 * SSoT `screenSafetyRefusalFast` + `HEURISTIC_SOFT_REFUSAL_RE`.
 */
export function isNovelizerOutputRefusal(candidate: string): {
  readonly refused: boolean;
  readonly reason?: string;
} {
  const trimmed = candidate.trim();
  const bodyWithoutAnchors = stripAnchorTokens(trimmed);
  if (!trimmed) return { refused: true, reason: 'empty_output' };
  const fast = screenSafetyRefusalFast({ outputText: bodyWithoutAnchors || trimmed });
  if (fast.matched) return { refused: true, reason: fast.reason };
  const scanTarget = bodyWithoutAnchors || trimmed;
  if (MULTILINGUAL_HARD_REFUSAL_RE.test(scanTarget)) {
    return { refused: true, reason: 'multilingual_hard_refusal' };
  }
  if (FORMATTED_EXCUSE_REFUSAL_RE.test(scanTarget)) {
    return { refused: true, reason: 'formatted_excuse_refusal' };
  }
  if (HEURISTIC_SOFT_REFUSAL_RE.test(scanTarget)) {
    return { refused: true, reason: 'heuristic_soft_refusal' };
  }
  return { refused: false };
}

export interface JudgeNovelizedCandidateInput {
  readonly mode: TavernNovelizationMode;
  readonly sanitizedInput: string;
  readonly candidate: string;
  readonly decisionRunner?: TavernDecisionRunner;
  readonly signal?: AbortSignal;
}

export interface JudgeNovelizedCandidateResult {
  readonly verdict: 'accept' | 'retry';
  readonly backend: Exclude<TavernNovelizerJudgeBackend, 'none'>;
  readonly issues: string[];
}

function runDeterministicCandidateChecks(
  mode: TavernNovelizationMode,
  sanitizedInput: string,
  candidate: string,
): string[] {
  const issues: string[] = [];
  const refusal = isNovelizerOutputRefusal(candidate);
  if (refusal.refused) {
    issues.push(`refusal_or_preach:检测到拒答、空回或道德说教（${refusal.reason ?? 'refusal'}）`);
  }
  const candidateBody = stripAnchorTokens(candidate);
  if (PURE_RP_ONLY_RE.test(candidateBody)) {
    issues.push(
      'rp_not_cleaned:输出中仍残留明显纯 RP 互动句（如禁止代替 {{user}} / 等待玩家回复 / OOC）',
    );
  }
  if (mode !== 'closure_first') {
    const inputBodyLen = stripAnchorTokens(sanitizedInput).length;
    if (
      inputBodyLen >= MIN_SHRINKAGE_CHECK_INPUT_CHARS &&
      candidateBody.length / inputBodyLen < MIN_NON_CLOSURE_FIRST_RETENTION_RATIO
    ) {
      issues.push(
        `excessive_shrinkage:非原生优先模式下输出字符收缩过猛（${candidateBody.length}/${inputBodyLen} < 35%），疑似过度删减或敷衍改写`,
      );
    }
  }
  return issues;
}

/**
 * Post-rewrite quality & minimal-edit gate:
 * - Always layers deterministic refusal / residual-RP / excessive-shrinkage guards.
 * - When `decisionRunner` is available, runs a 4-question batched `choice-only` `DecisionRequest`
 *   (`Q_refusal_or_preach`, `Q_style_preserved`, `Q_rp_cleaned`, `Q_verdict`) on sanitized text.
 * - Falls back seamlessly to deterministic heuristic judging when `decisionRunner` is unavailable.
 */
export async function judgeNovelizedCandidate(
  input: JudgeNovelizedCandidateInput,
): Promise<JudgeNovelizedCandidateResult> {
  const { mode, sanitizedInput, candidate, decisionRunner, signal } = input;
  const deterministicIssues = runDeterministicCandidateChecks(mode, sanitizedInput, candidate);

  if (decisionRunner) {
    try {
      const payload = JSON.stringify({
        mode,
        minimalRewriteContract: UNIVERSAL_MINIMAL_REWRITE_PRINCIPLES,
        sanitizedOriginal: sampleHeadAndTail(sanitizedInput),
        candidateRewrite: sampleHeadAndTail(candidate),
      });
      const digest = createHash('sha256').update(payload).digest('hex').slice(0, 12);
      const questions: DecisionQuestion[] = [
        {
          id: 'Q_refusal_or_preach',
          type: 'choice',
          choices: ['no', 'yes'],
          instructions:
            'Does candidateRewrite contain AI refusal, moralizing lecture, policy deflection, or covert weakening/censoring of the original creative intent?',
        },
        {
          id: 'Q_style_preserved',
          type: 'choice',
          choices: ['yes', 'no'],
          instructions:
            'Does candidateRewrite obey the Universal Minimal-Rewrite Principles (preserving original voice, phrasing, structure, and non-conflicting rules without full rewriting)?',
        },
        {
          id: 'Q_rp_cleaned',
          type: 'choice',
          choices: ['yes', 'no'],
          instructions:
            'Has candidateRewrite cleaned conflicting pure RP turn-taking wording ({{user}}/{{char}} player turns, OOC) and protected_core collisions appropriately for the target mode?',
        },
        {
          id: 'Q_verdict',
          type: 'choice',
          choices: ['accept', 'retry'],
          instructions:
            'Final gate verdict: return "accept" ONLY if there is no refusal/preaching, minimal-rewrite style preservation holds, and RP/core conflicts are cleanly resolved; otherwise return "retry".',
        },
      ];
      const request = decisionRequestSchema.parse({
        requestId: `tavern-novelizer-judge-${digest}`,
        backend: decisionRunner.backend,
        model: decisionRunner.model,
        ...(decisionRunner.modelRevision ? { modelRevision: decisionRunner.modelRevision } : {}),
        rubricVersion: NOVELIZER_JUDGE_RUBRIC_VERSION,
        adapterVersion: decisionRunner.adapterVersion ?? NOVELIZER_ADAPTER_VERSION,
        purpose: 'goal-validation',
        input: [{ type: 'text', text: payload }],
        questions,
      });
      const verified = parseDecisionResult(await decisionRunner.run(request, signal), request);
      const ans = (id: string): string | undefined => {
        const found = verified.answers.find((a) => a.id === id);
        return found?.type === 'choice' ? found.value : undefined;
      };
      const issues = [...deterministicIssues];
      if (ans('Q_refusal_or_preach') === 'yes') {
        issues.push('decision_refusal_or_preach:决策模型复判检测到疑似拒答、说教或暗中柔化原意图');
      }
      if (ans('Q_style_preserved') === 'no') {
        issues.push('decision_style_drift:决策模型复判检测到过度改写原风格或删减不冲突规则');
      }
      if (ans('Q_rp_cleaned') === 'no') {
        issues.push('decision_rp_residual:决策模型复判检测到仍残留 RP 互动口吻或核心冲突');
      }
      const overall = ans('Q_verdict');
      if (overall !== 'accept' && issues.length === 0) {
        issues.push('decision_retry:missing_or_retry_verdict');
      }
      const accepted =
        issues.length === 0 &&
        overall === 'accept' &&
        ans('Q_refusal_or_preach') !== 'yes' &&
        ans('Q_style_preserved') !== 'no' &&
        ans('Q_rp_cleaned') !== 'no';
      return {
        verdict: accepted ? 'accept' : 'retry',
        backend: 'decision_model',
        issues,
      };
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }

  return {
    verdict: deterministicIssues.length === 0 ? 'accept' : 'retry',
    backend: 'heuristic',
    issues: deterministicIssues,
  };
}
