import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import type { PreWriteValveResult } from '@closure/shared-contracts';
import type { ToolResult } from '../types';

export const READINESS_SKIP_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_ACTIVE_CHALLENGES = 256;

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
  | 'checks-changed';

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
  readonly nowMs?: number;
  readonly ttlMs?: number;
}): ReadinessSkipChallengeRecord {
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = input.ttlMs ?? READINESS_SKIP_CHALLENGE_TTL_MS;
  pruneChallenges(nowMs);
  const confirmToken = `rskip_${randomBytes(16).toString('hex')}`;
  const record: ReadinessSkipChallengeRecord = {
    confirmToken,
    scopeKey: normalizeScopeKey(input.sessionId, input.projectPath),
    chapterKey: normalizeChapterKey(input.episodeId, input.chapterNumber),
    episodeId: input.episodeId.trim(),
    chapterNumber: input.chapterNumber,
    missingChecksDigest: input.missingChecksDigest,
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

export function resolveAiReadinessSkipGate(input: {
  readonly toolTitle: string;
  readonly sessionId: string;
  readonly projectPath: string;
  readonly episodeId: string;
  readonly chapterNumber: number;
  readonly isManualAuthorOrigin: boolean;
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
  | { readonly action: 'challenge'; readonly toolResult: ToolResult } {
  if (input.skipReadinessValve !== true) {
    return { action: 'not-applicable' };
  }
  if (input.isManualAuthorOrigin) {
    return { action: 'allow', audit: { origin: 'manual-author' } };
  }

  const missingChecks = collectReadinessSkipMissingChecks({
    valveResult: input.valveResult,
    missingSceneGate: input.missingSceneGate,
    legacyReadiness: input.legacyReadiness,
    legacyMissing: input.legacyMissing,
  });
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

  const challenge = issueReadinessSkipChallenge({
    sessionId: input.sessionId,
    projectPath: input.projectPath,
    episodeId: input.episodeId,
    chapterNumber: input.chapterNumber,
    missingChecksDigest,
    nowMs: input.nowMs,
    ttlMs: input.ttlMs,
  });
  const ttlSeconds = Math.max(1, Math.round((challenge.expiresAt - challenge.issuedAt) / 1000));
  const riskNotice =
    '跳过写前就绪阀门/1A缺场门禁可能导致设定脱节、伏笔/信息释放锚点缺失或前序世界状态断层。';
  const priorNote =
    input.skipReadinessConfirmToken || input.skipReadinessConfirmReason
      ? `（上次二次确认未通过：${verified.failureCode}，已重新签发一次性令牌）`
      : '';

  const lines = [
    `【需自主二次确认】检测到 AI 试图以 skipReadinessValve=true 跳过第 ${input.chapterNumber} 章（${input.episodeId}）的写前就绪门禁${priorNote}。`,
    `缺失维度（共 ${missingChecks.length} 项）：`,
    ...missingChecks.map(
      (item) =>
        `  - [${item.domain}] ${item.checkId}（${item.remediationTrack}）：${item.summaryZh}`,
    ),
    `风险提示：${riskNotice}`,
    `请先自主复核对话上下文：确认作者是否确实明确下达了“跳过就绪检查/无分场直接开写”的指令；若作者未要求跳过，应优先补齐上述缺口。`,
    `若已确认作者明确要求跳过，请填写具体理由并携带一次性令牌二次调用：`,
    `  skipReadinessValve: true, skipReadinessConfirmToken: "${challenge.confirmToken}", skipReadinessConfirmReason: "<说明作者明确要求跳过的依据与风险确认>"`,
    `（该令牌绑定当前会话/项目、第 ${input.chapterNumber} 章与当前缺口摘要，${ttlSeconds} 秒内单次有效。）`,
  ];

  return {
    action: 'challenge',
    toolResult: {
      title: input.toolTitle,
      output: lines.join('\n'),
      metadata: {
        status: 'prewrite-skip-confirmation-required',
        type: 'prewrite-skip-confirmation-required',
        confirmToken: challenge.confirmToken,
        expiresAt: challenge.expiresAt,
        ttlSeconds,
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
