import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import type { PreWriteValveResult } from '@closure/shared-contracts';
import { isShowcaseSandboxPath } from '../runtime/drawVariants';
import type { ToolResult } from '../types';

export const READINESS_SKIP_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_ACTIVE_CHALLENGES = 256;

export const UNSKIPPABLE_PREWRITE_CHECK_IDS: ReadonlySet<string> = new Set([
  'foundation.text_model_configured',
]);

export interface ReadinessSkipMissingCheck {
  readonly checkId: string;
  readonly domain: string;
  readonly remediationTrack: string;
  readonly summaryZh: string;
}

export interface ReadinessSkipChallengeRecord {
  readonly confirmToken: string;
  readonly scopeKey: string;
  readonly chapterKey: string;
  readonly episodeId: string;
  readonly chapterNumber: number;
  readonly missingChecksDigest: string;
  readonly issuedAtUserTurnBoundary: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export type ReadinessSkipVerifyFailureCode =
  | 'missing-token'
  | 'missing-reason'
  | 'invalid-or-consumed-token'
  | 'expired-token'
  | 'scope-mismatch'
  | 'chapter-mismatch'
  | 'checks-changed'
  | 'requires-author-turn-confirmation'
  | 'unskippable-check-present'
  | 'sandbox-skip-forbidden';

export type ReadinessSkipVerifyResult =
  | { readonly ok: true; readonly confirmToken: string; readonly reason: string }
  | { readonly ok: false; readonly failureCode: ReadinessSkipVerifyFailureCode };

const activeChallenges = new Map<string, ReadinessSkipChallengeRecord>();

function normalizeScopeKey(sessionId: string, projectPath: string): string {
  const normPath = path
    .resolve(projectPath || '.')
    .replace(/\\/g, '/')
    .toLowerCase();
  return `${sessionId.trim()}::${normPath}`;
}

function normalizeChapterKey(episodeId: string, chapterNumber: number): string {
  return `${chapterNumber}::${episodeId.trim()}`;
}

function pruneChallenges(nowMs: number): void {
  for (const [token, rec] of activeChallenges) {
    if (nowMs >= rec.expiresAt) {
      activeChallenges.delete(token);
    }
  }
  while (activeChallenges.size > MAX_ACTIVE_CHALLENGES) {
    const oldest = activeChallenges.keys().next().value;
    if (oldest === undefined) break;
    activeChallenges.delete(oldest);
  }
}

export function __clearReadinessSkipChallengesForTest(): void {
  activeChallenges.clear();
}

export function buildReadinessSkipDigest(input: {
  readonly missingChecks: readonly ReadinessSkipMissingCheck[];
  readonly legacyReadiness?: string;
  readonly missingSceneGate?: boolean;
}): string {
  const canonical = {
    checks: [...input.missingChecks]
      .map((c) => `${c.domain}|${c.checkId}|${c.remediationTrack}`)
      .sort(),
    legacyReadiness: input.legacyReadiness ?? null,
    missingSceneGate: input.missingSceneGate === true,
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex').slice(0, 24);
}

export function issueReadinessSkipChallenge(input: {
  readonly sessionId: string;
  readonly projectPath: string;
  readonly episodeId: string;
  readonly chapterNumber: number;
  readonly missingChecksDigest: string;
  readonly userTurnBoundary?: number;
  readonly nowMs?: number;
  readonly ttlMs?: number;
}): ReadinessSkipChallengeRecord {
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = input.ttlMs ?? READINESS_SKIP_CHALLENGE_TTL_MS;
  pruneChallenges(nowMs);
  const confirmToken = `rskip_${randomBytes(16).toString('hex')}`;
  const issuedAtUserTurnBoundary =
    typeof input.userTurnBoundary === 'number' && Number.isFinite(input.userTurnBoundary)
      ? Math.max(0, Math.floor(input.userTurnBoundary))
      : 0;
  const record: ReadinessSkipChallengeRecord = {
    confirmToken,
    scopeKey: normalizeScopeKey(input.sessionId, input.projectPath),
    chapterKey: normalizeChapterKey(input.episodeId, input.chapterNumber),
    episodeId: input.episodeId.trim(),
    chapterNumber: input.chapterNumber,
    missingChecksDigest: input.missingChecksDigest,
    issuedAtUserTurnBoundary,
    issuedAt: nowMs,
    expiresAt: nowMs + ttlMs,
  };
  activeChallenges.set(confirmToken, record);
  pruneChallenges(nowMs);
  return record;
}

export function consumeReadinessSkipChallenge(input: {
  readonly token?: string;
  readonly reason?: string;
  readonly sessionId: string;
  readonly projectPath: string;
  readonly episodeId: string;
  readonly chapterNumber: number;
  readonly missingChecksDigest: string;
  readonly currentUserTurnCount?: number;
  readonly nowMs?: number;
}): ReadinessSkipVerifyResult {
  const nowMs = input.nowMs ?? Date.now();
  const token = input.token?.trim() ?? '';
  if (!token) return { ok: false, failureCode: 'missing-token' };

  const reason = input.reason?.trim() ?? '';
  const record = activeChallenges.get(token);
  if (!record) return { ok: false, failureCode: 'invalid-or-consumed-token' };

  if (nowMs >= record.expiresAt) {
    activeChallenges.delete(token);
    return { ok: false, failureCode: 'expired-token' };
  }
  if (record.scopeKey !== normalizeScopeKey(input.sessionId, input.projectPath)) {
    return { ok: false, failureCode: 'scope-mismatch' };
  }
  if (record.chapterKey !== normalizeChapterKey(input.episodeId, input.chapterNumber)) {
    return { ok: false, failureCode: 'chapter-mismatch' };
  }
  if (record.missingChecksDigest !== input.missingChecksDigest) {
    return { ok: false, failureCode: 'checks-changed' };
  }
  // Cross-turn author boundary guard: prevent AI from self-confirming within the same author turn.
  if (
    typeof input.currentUserTurnCount === 'number' &&
    Number.isFinite(input.currentUserTurnCount) &&
    input.currentUserTurnCount <= record.issuedAtUserTurnBoundary
  ) {
    return { ok: false, failureCode: 'requires-author-turn-confirmation' };
  }
  if (!reason) {
    return { ok: false, failureCode: 'missing-reason' };
  }

  activeChallenges.delete(token);
  return { ok: true, confirmToken: token, reason };
}

export function collectReadinessSkipMissingChecks(input: {
  readonly valveResult?: PreWriteValveResult;
  readonly missingSceneGate: boolean;
  readonly legacyReadiness?: string;
  readonly legacyMissing?: string;
}): ReadinessSkipMissingCheck[] {
  const items: ReadinessSkipMissingCheck[] = [];
  const seen = new Set<string>();
  const push = (item: ReadinessSkipMissingCheck) => {
    if (seen.has(item.checkId)) return;
    seen.add(item.checkId);
    items.push(item);
  };
  for (const failed of input.valveResult?.failedChecks ?? []) {
    push({
      checkId: failed.checkId,
      domain: failed.domain,
      remediationTrack: failed.remediationTrack,
      summaryZh: failed.summaryZh,
    });
  }
  if (input.missingSceneGate) {
    push({
      checkId: 'plot.episode_scenes',
      domain: 'plot_hierarchy',
      remediationTrack: 'auto_remediable_by_leader',
      summaryZh:
        '本章在 scene_graph 中尚无持久化真实分场节点（1A 缺场门禁），跳过将降级信息释放、伏笔场景锚点与 Atlas 空间绑定精度。',
    });
  }
  if (input.legacyReadiness && input.legacyReadiness !== 'ready' && items.length === 0) {
    push({
      checkId: `legacy.${input.legacyReadiness}`,
      domain: 'plot_hierarchy',
      remediationTrack: 'requires_author_input',
      summaryZh:
        input.legacyMissing || `基础写前 Brief 就绪检查未通过（${input.legacyReadiness}）。`,
    });
  }
  return items;
}

export function collectUnskippablePreWriteCheckIds(
  valveResult: PreWriteValveResult | undefined,
  missingChecks: readonly ReadinessSkipMissingCheck[],
): string[] {
  const ids = new Set<string>();
  for (const failed of valveResult?.failedChecks ?? []) {
    if (
      UNSKIPPABLE_PREWRITE_CHECK_IDS.has(failed.checkId) ||
      failed.details?.unskippable === true
    ) {
      ids.add(failed.checkId);
    }
  }
  for (const item of missingChecks) {
    if (UNSKIPPABLE_PREWRITE_CHECK_IDS.has(item.checkId)) ids.add(item.checkId);
  }
  return [...ids];
}

export function resolveAiReadinessSkipGate(input: {
  readonly toolTitle: string;
  readonly sessionId: string;
  readonly projectPath: string;
  readonly episodeId: string;
  readonly chapterNumber: number;
  readonly isManualAuthorOrigin: boolean;
  readonly currentUserTurnCount?: number;
  readonly isSandboxProject?: boolean;
  readonly skipReadinessValve?: boolean;
  readonly skipReadinessConfirmToken?: string;
  readonly skipReadinessConfirmReason?: string;
  readonly valveResult?: PreWriteValveResult;
  readonly missingSceneGate: boolean;
  readonly legacyReadiness?: string;
  readonly legacyMissing?: string;
  readonly nowMs?: number;
  readonly ttlMs?: number;
}):
  | { readonly action: 'not-applicable' }
  | {
      readonly action: 'allow';
      readonly audit: {
        readonly origin: 'manual-author' | 'ai-confirmed' | 'no-missing-checks';
        readonly reason?: string;
        readonly missingChecksDigest?: string;
      };
    }
  | {
      readonly action: 'hard-block';
      readonly failureCode: 'unskippable-check-present' | 'sandbox-skip-forbidden';
      readonly toolResult: ToolResult;
    }
  | { readonly action: 'challenge'; readonly toolResult: ToolResult } {
  if (input.skipReadinessValve !== true) {
    return { action: 'not-applicable' };
  }

  // Hard line 1: 00000 showcase sandbox never allows skipping pre-write gates.
  if (input.isSandboxProject === true || isShowcaseSandboxPath(input.projectPath)) {
    return {
      action: 'hard-block',
      failureCode: 'sandbox-skip-forbidden',
      toolResult: {
        title: input.toolTitle,
        output:
          '【写前硬拦截·沙盒保护】00000 展示沙盒项目禁止通过 skipReadinessValve 跳过写前护栏直接开写。',
        metadata: {
          status: 'prewrite-readiness-blocked',
          type: 'prewrite-readiness-blocked',
          failureCode: 'sandbox-skip-forbidden',
          episodeId: input.episodeId,
          chapterNumber: input.chapterNumber,
          ...(input.valveResult ? { readinessValve: input.valveResult } : {}),
        },
      },
    };
  }

  const missingChecks = collectReadinessSkipMissingChecks({
    valveResult: input.valveResult,
    missingSceneGate: input.missingSceneGate,
    legacyReadiness: input.legacyReadiness,
    legacyMissing: input.legacyMissing,
  });

  // Hard line 2: Unskippable foundation checks (e.g. `foundation.text_model_configured`) cannot be skipped even with token or manual origin.
  const unskippableCheckIds = collectUnskippablePreWriteCheckIds(input.valveResult, missingChecks);
  if (unskippableCheckIds.length > 0) {
    return {
      action: 'hard-block',
      failureCode: 'unskippable-check-present',
      toolResult: {
        title: input.toolTitle,
        output: [
          `【写前硬拦截·不可跳过】第 ${input.chapterNumber} 章（${input.episodeId}）存在不可跳过的底座阻断项：${unskippableCheckIds.join('、')}。`,
          '未配置可用的文本生成模型时无法启动写章链路，即使携带跳过令牌也必须先前往「设置 → 模型」完成配置。',
        ].join('\n'),
        metadata: {
          status: 'prewrite-readiness-blocked',
          type: 'prewrite-readiness-blocked',
          failureCode: 'unskippable-check-present',
          unskippableCheckIds,
          missingChecks,
          episodeId: input.episodeId,
          chapterNumber: input.chapterNumber,
          ...(input.valveResult ? { readinessValve: input.valveResult } : {}),
        },
      },
    };
  }

  if (input.isManualAuthorOrigin) {
    return { action: 'allow', audit: { origin: 'manual-author' } };
  }
  if (missingChecks.length === 0) {
    return { action: 'allow', audit: { origin: 'no-missing-checks' } };
  }

  const missingChecksDigest = buildReadinessSkipDigest({
    missingChecks,
    legacyReadiness: input.legacyReadiness,
    missingSceneGate: input.missingSceneGate,
  });

  const verified = consumeReadinessSkipChallenge({
    token: input.skipReadinessConfirmToken,
    reason: input.skipReadinessConfirmReason,
    sessionId: input.sessionId,
    projectPath: input.projectPath,
    episodeId: input.episodeId,
    chapterNumber: input.chapterNumber,
    missingChecksDigest,
    currentUserTurnCount: input.currentUserTurnCount,
    nowMs: input.nowMs,
  });
  if (verified.ok) {
    return {
      action: 'allow',
      audit: {
        origin: 'ai-confirmed',
        reason: verified.reason,
        missingChecksDigest,
      },
    };
  }

  const existingActive =
    verified.failureCode === 'requires-author-turn-confirmation' && input.skipReadinessConfirmToken
      ? activeChallenges.get(input.skipReadinessConfirmToken.trim())
      : undefined;
  const challenge =
    existingActive ??
    issueReadinessSkipChallenge({
      sessionId: input.sessionId,
      projectPath: input.projectPath,
      episodeId: input.episodeId,
      chapterNumber: input.chapterNumber,
      missingChecksDigest,
      userTurnBoundary: input.currentUserTurnCount,
      nowMs: input.nowMs,
      ttlMs: input.ttlMs,
    });
  const ttlSeconds = Math.max(1, Math.round((challenge.expiresAt - challenge.issuedAt) / 1000));
  const riskNotice =
    '跳过写前就绪阀门/1A缺场门禁可能导致文风未定型、设定脱节、伏笔/信息释放锚点缺失或前序世界状态断层。';
  const sameTurnRejected = verified.failureCode === 'requires-author-turn-confirmation';
  const priorNote = sameTurnRejected
    ? '（同轮自跳已硬拒：必须等待真实作者点击确认或下一轮明确回复后方可放行）'
    : input.skipReadinessConfirmToken || input.skipReadinessConfirmReason
      ? `（上次二次确认未通过：${verified.failureCode}，已重新签发一次性令牌）`
      : '';

  const lines = [
    `【需真实作者显式确认】第 ${input.chapterNumber} 章（${input.episodeId}）试图以 skipReadinessValve=true 跳过写前就绪护栏${priorNote}。`,
    `缺失维度（共 ${missingChecks.length} 项）：`,
    ...missingChecks.map(
      (item) =>
        `  - [${item.domain}] ${item.checkId}（${item.remediationTrack}）：${item.summaryZh}`,
    ),
    `风险提示：${riskNotice}`,
    sameTurnRejected
      ? '禁止在同一回合内由 AI 自行回填令牌重试！请立即向作者展示上述缺失项与风险，等待作者在拦截卡片点击「已知风险，跳过护栏直接开写」或在下一轮明确回复确认跳过。'
      : '请先向作者清晰说明上述缺失项与风险，由作者决定先补齐，或在拦截卡片点击确认 / 下一轮明确回复确认跳过后再携带一次性令牌调用：',
    `  skipReadinessValve: true, skipReadinessConfirmToken: "${challenge.confirmToken}", skipReadinessConfirmReason: "<说明作者明确要求跳过的依据与风险确认>"`,
    `（该令牌绑定当前会话/项目、第 ${input.chapterNumber} 章与作者回合边界，${ttlSeconds} 秒内单次有效。）`,
  ];

  return {
    action: 'challenge',
    toolResult: {
      title: input.toolTitle,
      output: lines.join('\n'),
      metadata: {
        status: 'prewrite-skip-confirmation-required',
        type: 'prewrite-skip-confirmation-required',
        ...(sameTurnRejected ? { failureCode: 'requires-author-turn-confirmation' } : {}),
        confirmToken: challenge.confirmToken,
        expiresAt: challenge.expiresAt,
        ttlSeconds,
        issuedAtUserTurnBoundary: challenge.issuedAtUserTurnBoundary,
        episodeId: input.episodeId,
        chapterNumber: input.chapterNumber,
        missingChecksDigest,
        missingChecks,
        riskNotice,
        ...(input.skipReadinessConfirmToken || input.skipReadinessConfirmReason
          ? { priorRejectionReason: verified.failureCode }
          : {}),
        ...(input.valveResult ? { readinessValve: input.valveResult } : {}),
      },
    },
  };
}
