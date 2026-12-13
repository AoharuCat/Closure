import { createHash } from 'node:crypto';
import type { NativeReadContext, RatingScope } from '@closure/shared-contracts';
import { estimateTextTokens } from '@closure/shared-contracts';
import { stripStructuredRestrictedBlocks } from '../writing-rules/dualTrackCanonIsolation';
import { normalizeProjectPathKey } from './drawVariants';

/**
 * W3A Phase 2 (#2):
 * 1. Zero-LLM Recall Preview protocol & deterministic assembler (`buildZeroLlmRecallPreview`);
 * 2. Strict 5-slot RAM-only ring buffer `FinalContextInspector` with mandatory secret redaction
 *    and post-redaction Fail-Closed leak assertion (NEVER writes to disk, NEVER retains API keys,
 *    Bearer tokens, cookies, PEM keys, URL credentials, cloud tokens, or StrictSecretVault frames).
 */

export const FINAL_CONTEXT_INSPECTOR_MAX_SLOTS = 5;
const MAX_INSPECTOR_SESSIONS = 32;
const MAX_PAYLOAD_DIGEST_CHARS = 2_000;
const REDACTED_MARKER = '[REDACTED_SECRET]';

export type ContextTierId =
  | 'tier1_system_rules'
  | 'tier2_story_canon_memory'
  | 'tier3_active_task_tools'
  | 'tier4_recent_dialogue_tail';

export interface RecallPreviewCandidate {
  readonly id: string;
  readonly tier: ContextTierId;
  readonly kind:
    | 'chapter'
    | 'asset_card'
    | 'outline'
    | 'promise'
    | 'writing_rule'
    | 'memory'
    | 'craft';
  readonly title: string;
  readonly content: string;
  readonly tags?: readonly string[];
  readonly chapterOrdinal?: number;
  /** Canonical RatingScope (`'general' | 'adult_only'`); legacy `'adult'` mapped to `'adult_only'`; unknown values Fail-Closed. */
  readonly ratingScope?: RatingScope | 'adult';
  readonly authorOnly?: boolean;
  readonly priority?: number;
}

export interface ZeroLlmRecallPreviewRequest {
  readonly query: string;
  readonly candidates: readonly RecallPreviewCandidate[];
  readonly tokenBudget: number;
  readonly readContext?: NativeReadContext;
  /** Main-process Fail-Closed effective adult track flag (ONLY explicit `true` allows adult items). */
  readonly allowAdultTrack?: boolean;
}

export interface RecallPreviewIncludedItem {
  readonly id: string;
  readonly tier: ContextTierId;
  readonly kind: RecallPreviewCandidate['kind'];
  readonly title: string;
  readonly score: number;
  readonly estimatedTokens: number;
  readonly snippet: string;
  readonly contentSha256: string;
}

export interface RecallPreviewExcludedItem {
  readonly id: string;
  readonly title: string;
  readonly reason:
    | 'spoiler-horizon'
    | 'rating-track-general'
    | 'pov-restricted'
    | 'token-budget-overflow'
    | 'empty-content';
  readonly estimatedTokens: number;
}

export interface ZeroLlmRecallPreview {
  readonly llmCalls: 0;
  readonly query: string;
  readonly tokenBudget: number;
  readonly totalEstimatedTokens: number;
  readonly tiers: Readonly<
    Record<
      ContextTierId,
      { readonly itemCount: number; readonly tokens: number; readonly sharePercent: number }
    >
  >;
  readonly included: readonly RecallPreviewIncludedItem[];
  readonly excluded: readonly RecallPreviewExcludedItem[];
  readonly generatedAt: number;
}

// ── Secret Redaction Guard (Fail-Closed, RAM-only) ───────────────────────────

const SECRET_PATTERNS: ReadonlyArray<{
  readonly name: string;
  readonly re: RegExp;
  readonly mode: 'whole' | 'kv' | 'url';
}> = [
  { name: 'vault-frame', re: /\bcsv1:[A-Za-z0-9+/=]{8,}/g, mode: 'whole' },
  {
    name: 'pem-private-key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    mode: 'whole',
  },
  {
    name: 'pem-private-key-header',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
    mode: 'whole',
  },
  {
    name: 'url-basic-auth',
    re: /(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@"'`<>]+):([^/\s@"'`<>]+)@/gi,
    mode: 'url',
  },
  {
    name: 'github-token',
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    mode: 'whole',
  },
  { name: 'aws-access-key', re: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g, mode: 'whole' },
  { name: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, mode: 'whole' },
  { name: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, mode: 'whole' },
  {
    name: 'cookie-header',
    re: /\b(?:Set-)?Cookie\s*[:=]\s*[^\r\n;]{4,}(?:;\s*[^\r\n]+)*/gi,
    mode: 'whole',
  },
  {
    name: 'auth-header',
    re: /\bAuthorization\s*[:=]\s*(?:Basic|Digest|Token|ApiKey)\s+[^\s,\r\n"']{6,}/gi,
    mode: 'whole',
  },
  {
    name: 'openai-anthropic-key',
    re: /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g,
    mode: 'whole',
  },
  { name: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{20,}/g, mode: 'whole' },
  { name: 'novelai-token', re: /\bpst-[A-Za-z0-9_-]{16,}/g, mode: 'whole' },
  {
    name: 'x-api-key',
    re: /(\bx-api-key\s*[:=]\s*["']?)([^"'\s,}\]\r\n]{6,})(["']?)/gi,
    mode: 'kv',
  },
  {
    name: 'secret-kv-pair',
    re: /(["']?(?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|relay[_-]?key|proxy[_-]?password|vault[_-]?key|password|rawToken)["']?\s*[:=]\s*["']?)([^"'\s,}\]]{6,})(["']?)/gi,
    mode: 'kv',
  },
];

export function redactSensitiveText(input: string): {
  readonly text: string;
  readonly redactionCount: number;
} {
  if (!input) return { text: input, redactionCount: 0 };
  let current = input;
  let redactionCount = 0;

  for (const { re, mode } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (mode === 'kv') {
      current = current.replace(re, (_match, prefix: string, value: string, suffix: string) => {
        if (value === REDACTED_MARKER) return `${prefix}${value}${suffix}`;
        redactionCount += 1;
        return `${prefix}${REDACTED_MARKER}${suffix}`;
      });
    } else if (mode === 'url') {
      current = current.replace(re, (_match, proto: string) => {
        redactionCount += 1;
        return `${proto}${REDACTED_MARKER}@`;
      });
    } else {
      current = current.replace(re, () => {
        redactionCount += 1;
        return REDACTED_MARKER;
      });
    }
  }

  return { text: current, redactionCount };
}

export function assertNoSecretLeakInInspectorText(text: string): void {
  if (!text) return;
  const withoutPlaceholders = text.replace(/\[REDACTED_SECRET\]/g, '');
  for (const { name, re } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    const match = re.exec(withoutPlaceholders);
    if (match) {
      throw new Error(`final-context-inspector: secret leak detected (${name})`);
    }
  }
}

/**
 * Safely clip a redacted string to `maxChars` without bisecting a `[REDACTED_SECRET]`
 * placeholder or a UTF-16 surrogate pair.
 */
function clipRedactedSafely(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let cut = maxChars;
  // Avoid bisecting `[REDACTED_SECRET]` marker across the cut boundary
  const searchFrom = Math.max(0, cut - REDACTED_MARKER.length + 1);
  const markerStart = text.indexOf(REDACTED_MARKER, searchFrom);
  if (markerStart !== -1 && markerStart < cut && markerStart + REDACTED_MARKER.length > cut) {
    cut = markerStart;
  }
  // Avoid splitting a UTF-16 surrogate pair
  if (cut > 0) {
    const prevCode = text.charCodeAt(cut - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      cut -= 1;
    }
  }
  return `${text.slice(0, cut)}…[truncated]`;
}

// ── 0-LLM Recall Preview Assembler ───────────────────────────────────────────

function normalizeCandidateRatingScope(raw: unknown): 'general' | 'adult_only' | 'unknown' {
  if (raw === undefined || raw === null || raw === 'general') return 'general';
  if (raw === 'adult_only' || raw === 'adult') return 'adult_only';
  return 'unknown';
}

function tokenizeForRecall(text: string): string[] {
  const cleaned = text.normalize('NFKC').toLowerCase().trim();
  if (!cleaned) return [];
  const words = cleaned.match(/[a-z0-9_]{2,}|[\u4e00-\u9fff]{2,}/g) ?? [];
  const out = new Set<string>(words);
  for (const w of words) {
    if (/^[\u4e00-\u9fff]{3,}$/.test(w)) {
      for (let i = 0; i < w.length - 1; i += 1) {
        out.add(w.slice(i, i + 2));
      }
    }
  }
  return [...out];
}

function scoreCandidate(
  title: string,
  content: string,
  tags: readonly string[] | undefined,
  priority: number | undefined,
  queryTerms: readonly string[],
): number {
  let score = typeof priority === 'number' && Number.isFinite(priority) ? priority : 10;
  if (queryTerms.length === 0) return score;

  const titleLower = title.normalize('NFKC').toLowerCase();
  const bodyLower = content.normalize('NFKC').toLowerCase();
  const tagJoined = (tags ?? []).join(' ').normalize('NFKC').toLowerCase();

  for (const term of queryTerms) {
    if (titleLower.includes(term)) score += 30;
    if (tagJoined.includes(term)) score += 20;
    if (bodyLower.includes(term)) score += 8;
  }
  return score;
}

export function buildZeroLlmRecallPreview(
  request: ZeroLlmRecallPreviewRequest,
): ZeroLlmRecallPreview {
  const allowAdult = request.allowAdultTrack === true;
  const povKind = request.readContext?.pov?.kind;
  const restrictAuthorOnly = povKind === 'character' || povKind === 'reader';
  const boundedOrdinal =
    request.readContext?.h?.kind === 'chapter-bounded'
      ? request.readContext.h.targetOrdinal
      : undefined;
  const sanitizedQuery = redactSensitiveText(request.query).text;
  const queryTerms = tokenizeForRecall(sanitizedQuery);
  // Fail-Closed budget: non-finite (NaN / Infinity) or negative budget collapses to 0.
  const budget =
    typeof request.tokenBudget === 'number' &&
    Number.isFinite(request.tokenBudget) &&
    request.tokenBudget > 0
      ? Math.floor(request.tokenBudget)
      : 0;

  const eligible: Array<{
    candidate: RecallPreviewCandidate;
    sanitizedTitle: string;
    sanitizedContent: string;
    score: number;
    tokens: number;
  }> = [];
  const excluded: RecallPreviewExcludedItem[] = [];

  for (const candidate of request.candidates) {
    const rawTokens = estimateTextTokens(candidate.content);
    const safeTitle = redactSensitiveText(candidate.title).text;
    assertNoSecretLeakInInspectorText(safeTitle);

    const normScope = normalizeCandidateRatingScope(candidate.ratingScope);
    if (normScope === 'unknown' || (normScope === 'adult_only' && !allowAdult)) {
      excluded.push({
        id: candidate.id,
        title: safeTitle,
        reason: 'rating-track-general',
        estimatedTokens: rawTokens,
      });
      continue;
    }
    if (candidate.authorOnly === true && restrictAuthorOnly) {
      excluded.push({
        id: candidate.id,
        title: safeTitle,
        reason: 'pov-restricted',
        estimatedTokens: rawTokens,
      });
      continue;
    }
    if (
      boundedOrdinal !== undefined &&
      candidate.chapterOrdinal !== undefined &&
      candidate.chapterOrdinal > boundedOrdinal
    ) {
      excluded.push({
        id: candidate.id,
        title: safeTitle,
        reason: 'spoiler-horizon',
        estimatedTokens: rawTokens,
      });
      continue;
    }

    const stripped = stripStructuredRestrictedBlocks(candidate.content, {
      stripAuthorOnly: restrictAuthorOnly,
      stripAdultOnly: !allowAdult,
    }).trim();
    const redacted = redactSensitiveText(stripped).text;
    assertNoSecretLeakInInspectorText(redacted);
    if (!redacted) {
      excluded.push({
        id: candidate.id,
        title: safeTitle,
        reason: 'empty-content',
        estimatedTokens: 0,
      });
      continue;
    }

    const tokens = estimateTextTokens(redacted);
    const score = scoreCandidate(
      safeTitle,
      redacted,
      candidate.tags,
      candidate.priority,
      queryTerms,
    );
    eligible.push({
      candidate,
      sanitizedTitle: safeTitle,
      sanitizedContent: redacted,
      score,
      tokens,
    });
  }

  eligible.sort((a, b) => b.score - a.score || a.candidate.id.localeCompare(b.candidate.id));

  const included: RecallPreviewIncludedItem[] = [];
  const tierTotals: Record<ContextTierId, { itemCount: number; tokens: number }> = {
    tier1_system_rules: { itemCount: 0, tokens: 0 },
    tier2_story_canon_memory: { itemCount: 0, tokens: 0 },
    tier3_active_task_tools: { itemCount: 0, tokens: 0 },
    tier4_recent_dialogue_tail: { itemCount: 0, tokens: 0 },
  };
  let usedTokens = 0;

  for (const item of eligible) {
    if (usedTokens + item.tokens > budget) {
      excluded.push({
        id: item.candidate.id,
        title: item.sanitizedTitle,
        reason: 'token-budget-overflow',
        estimatedTokens: item.tokens,
      });
      continue;
    }
    usedTokens += item.tokens;
    tierTotals[item.candidate.tier].itemCount += 1;
    tierTotals[item.candidate.tier].tokens += item.tokens;
    const snippet = clipRedactedSafely(item.sanitizedContent, 180);
    assertNoSecretLeakInInspectorText(snippet);
    included.push({
      id: item.candidate.id,
      tier: item.candidate.tier,
      kind: item.candidate.kind,
      title: item.sanitizedTitle,
      score: item.score,
      estimatedTokens: item.tokens,
      snippet,
      contentSha256: createHash('sha256').update(item.sanitizedContent, 'utf8').digest('hex'),
    });
  }

  const denom = Math.max(1, usedTokens);
  const tiers = {
    tier1_system_rules: {
      ...tierTotals.tier1_system_rules,
      sharePercent: Number(((tierTotals.tier1_system_rules.tokens / denom) * 100).toFixed(1)),
    },
    tier2_story_canon_memory: {
      ...tierTotals.tier2_story_canon_memory,
      sharePercent: Number(((tierTotals.tier2_story_canon_memory.tokens / denom) * 100).toFixed(1)),
    },
    tier3_active_task_tools: {
      ...tierTotals.tier3_active_task_tools,
      sharePercent: Number(((tierTotals.tier3_active_task_tools.tokens / denom) * 100).toFixed(1)),
    },
    tier4_recent_dialogue_tail: {
      ...tierTotals.tier4_recent_dialogue_tail,
      sharePercent: Number(
        ((tierTotals.tier4_recent_dialogue_tail.tokens / denom) * 100).toFixed(1),
      ),
    },
  } as const;

  return {
    llmCalls: 0,
    query: sanitizedQuery,
    tokenBudget: budget,
    totalEstimatedTokens: usedTokens,
    tiers,
    included,
    excluded,
    generatedAt: Date.now(),
  };
}

// ── Strict 5-Slot RAM-Only FinalContextInspector ─────────────────────────────

export interface FinalContextTierEntry {
  readonly tier: ContextTierId;
  readonly tokens: number;
  readonly sharePercent: number;
  readonly itemCount: number;
  readonly labels: readonly string[];
}

export interface FinalContextPrunedEntry {
  readonly label: string;
  readonly reason: string;
  readonly savedTokens: number;
}

export interface FinalContextRecordInput {
  readonly sessionId: string;
  /** Mandatory owning project root (normalized via `normalizeProjectPathKey` to enforce cross-project Fail-Closed isolation). */
  readonly projectPath: string;
  readonly turnId: string;
  readonly compactionEpoch: number;
  readonly contextWindowTokens: number;
  readonly tiers: ReadonlyArray<{
    readonly tier: ContextTierId;
    readonly tokens: number;
    readonly itemCount: number;
    readonly labels: readonly string[];
  }>;
  readonly prunedItems?: readonly FinalContextPrunedEntry[];
  readonly rawPayloadPreview: string;
}

export type FinalContextInspectorRecordInput = FinalContextRecordInput;

export interface FinalContextSnapshot {
  readonly slotSeq: number;
  readonly sessionId: string;
  readonly projectPath: string;
  readonly turnId: string;
  readonly recordedAt: number;
  readonly compactionEpoch: number;
  readonly contextWindowTokens: number;
  readonly totalEstimatedTokens: number;
  readonly utilizationPercent: number;
  readonly tiers: readonly FinalContextTierEntry[];
  readonly prunedItems: readonly FinalContextPrunedEntry[];
  readonly payloadDigest: string;
  readonly payloadSha256: string;
  readonly redactionCount: number;
}

function safeNonNeg(value: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export class FinalContextInspector {
  readonly maxSlots: number;
  private readonly slotsBySession = new Map<string, FinalContextSnapshot[]>();
  private readonly sessionProjectByKey = new Map<string, string>();
  private nextSlotSeq = 1;

  constructor(maxSlots: number = FINAL_CONTEXT_INSPECTOR_MAX_SLOTS) {
    // Hard cap at 5 slots max per contract; non-finite values default cleanly to 5.
    const valid =
      typeof maxSlots === 'number' && Number.isFinite(maxSlots)
        ? Math.floor(maxSlots)
        : FINAL_CONTEXT_INSPECTOR_MAX_SLOTS;
    this.maxSlots = Math.max(1, Math.min(FINAL_CONTEXT_INSPECTOR_MAX_SLOTS, valid));
  }

  /**
   * Fail-Closed project isolation check for read/clear operations.
   * NEVER binds `sessionId -> projectPath` on read/clear (zero first-read-claims-ownership).
   */
  private assertSessionProjectAccess(rawKey: string, projectPath?: string): void {
    if (projectPath === undefined) return;
    if (typeof projectPath !== 'string' || !projectPath.trim()) {
      throw new Error('cocreation-kernel: inspector-project-mismatch');
    }
    const requestedKey = normalizeProjectPathKey(projectPath);
    const boundProject = this.sessionProjectByKey.get(rawKey);
    if (boundProject !== undefined && boundProject !== requestedKey) {
      throw new Error('cocreation-kernel: inspector-project-mismatch');
    }
    const existingSlots = this.slotsBySession.get(rawKey);
    if (
      existingSlots &&
      existingSlots.some((slot) => normalizeProjectPathKey(slot.projectPath) !== requestedKey)
    ) {
      throw new Error('cocreation-kernel: inspector-project-mismatch');
    }
  }

  record(input: FinalContextRecordInput): FinalContextSnapshot {
    if (typeof input.projectPath !== 'string' || !input.projectPath.trim()) {
      throw new Error('cocreation-kernel: inspector-project-path-required');
    }
    const rawKey = input.sessionId.trim() || '__default__';
    const normalizedProject = normalizeProjectPathKey(input.projectPath);
    this.assertSessionProjectAccess(rawKey, normalizedProject);

    let totalRedactions = 0;

    const sessionIdRes = redactSensitiveText(rawKey);
    const turnIdRes = redactSensitiveText(input.turnId);
    totalRedactions += sessionIdRes.redactionCount + turnIdRes.redactionCount;
    assertNoSecretLeakInInspectorText(sessionIdRes.text);
    assertNoSecretLeakInInspectorText(turnIdRes.text);

    const totalEstimatedTokens = input.tiers.reduce((sum, t) => sum + safeNonNeg(t.tokens), 0);
    const denom = Math.max(1, totalEstimatedTokens);
    const windowTokens =
      typeof input.contextWindowTokens === 'number' &&
      Number.isFinite(input.contextWindowTokens) &&
      input.contextWindowTokens >= 1
        ? input.contextWindowTokens
        : 1;

    const sanitizedTiers: FinalContextTierEntry[] = input.tiers.map((t) => {
      const sanitizedLabels = t.labels.map((label) => {
        const res = redactSensitiveText(label);
        totalRedactions += res.redactionCount;
        assertNoSecretLeakInInspectorText(res.text);
        return res.text;
      });
      const tokens = safeNonNeg(t.tokens);
      return {
        tier: t.tier,
        tokens,
        sharePercent: Number(((tokens / denom) * 100).toFixed(1)),
        itemCount: Math.floor(safeNonNeg(t.itemCount)),
        labels: sanitizedLabels,
      };
    });

    const sanitizedPruned: FinalContextPrunedEntry[] = (input.prunedItems ?? []).map((p) => {
      const labelRes = redactSensitiveText(p.label);
      const reasonRes = redactSensitiveText(p.reason);
      totalRedactions += labelRes.redactionCount + reasonRes.redactionCount;
      assertNoSecretLeakInInspectorText(labelRes.text);
      assertNoSecretLeakInInspectorText(reasonRes.text);
      return {
        label: labelRes.text,
        reason: reasonRes.text,
        savedTokens: safeNonNeg(p.savedTokens),
      };
    });

    // Run secret assertion on FULL redacted payload before boundary-safe clipping
    const payloadRes = redactSensitiveText(input.rawPayloadPreview);
    totalRedactions += payloadRes.redactionCount;
    assertNoSecretLeakInInspectorText(payloadRes.text);
    const clippedDigest = clipRedactedSafely(payloadRes.text, MAX_PAYLOAD_DIGEST_CHARS);
    assertNoSecretLeakInInspectorText(clippedDigest);

    const snapshot: FinalContextSnapshot = Object.freeze({
      slotSeq: this.nextSlotSeq++,
      sessionId: sessionIdRes.text,
      projectPath: normalizedProject,
      turnId: turnIdRes.text,
      recordedAt: Date.now(),
      compactionEpoch: Math.floor(safeNonNeg(input.compactionEpoch)),
      contextWindowTokens: windowTokens,
      totalEstimatedTokens,
      utilizationPercent: Number(((totalEstimatedTokens / windowTokens) * 100).toFixed(1)),
      tiers: sanitizedTiers,
      prunedItems: sanitizedPruned,
      payloadDigest: clippedDigest,
      payloadSha256: createHash('sha256').update(payloadRes.text, 'utf8').digest('hex'),
      redactionCount: totalRedactions,
    });

    if (!this.slotsBySession.has(rawKey) && this.slotsBySession.size >= MAX_INSPECTOR_SESSIONS) {
      const oldestSession = this.slotsBySession.keys().next().value;
      if (oldestSession !== undefined) {
        this.slotsBySession.delete(oldestSession);
        this.sessionProjectByKey.delete(oldestSession);
      }
    }

    const ring = this.slotsBySession.get(rawKey) ?? [];
    ring.push(snapshot);
    while (ring.length > this.maxSlots) {
      ring.shift();
    }
    this.slotsBySession.set(rawKey, ring);
    this.sessionProjectByKey.set(rawKey, normalizedProject);
    return snapshot;
  }

  listSlots(sessionId: string, projectPath?: string): readonly FinalContextSnapshot[] {
    const key = sessionId.trim() || '__default__';
    this.assertSessionProjectAccess(key, projectPath);
    return [...(this.slotsBySession.get(key) ?? [])];
  }

  getLatestSlot(sessionId: string, projectPath?: string): FinalContextSnapshot | undefined {
    const slots = this.listSlots(sessionId, projectPath);
    return slots[slots.length - 1];
  }

  clearSession(sessionId: string, projectPath?: string): void {
    const key = sessionId.trim() || '__default__';
    this.assertSessionProjectAccess(key, projectPath);
    this.slotsBySession.delete(key);
    this.sessionProjectByKey.delete(key);
  }

  evictProject(projectPath: string): number {
    if (typeof projectPath !== 'string' || !projectPath.trim()) return 0;
    const targetKey = normalizeProjectPathKey(projectPath);
    const toEvict = new Set<string>();
    for (const [sessionKey, boundProject] of this.sessionProjectByKey.entries()) {
      if (boundProject === targetKey) {
        toEvict.add(sessionKey);
      }
    }
    for (const [sessionKey, slots] of this.slotsBySession.entries()) {
      if (slots.some((slot) => normalizeProjectPathKey(slot.projectPath) === targetKey)) {
        toEvict.add(sessionKey);
      }
    }
    for (const sessionKey of toEvict) {
      this.slotsBySession.delete(sessionKey);
      this.sessionProjectByKey.delete(sessionKey);
    }
    return toEvict.size;
  }

  clearAll(): void {
    this.slotsBySession.clear();
    this.sessionProjectByKey.clear();
  }
}

const defaultInspector = new FinalContextInspector(FINAL_CONTEXT_INSPECTOR_MAX_SLOTS);

export function getDefaultFinalContextInspector(): FinalContextInspector {
  return defaultInspector;
}
