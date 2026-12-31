import path from 'node:path';
import {
  deepReadingReadToolInputSchema,
  deepReadingStartToolInputSchema,
  foldPathForDenyOrKey,
  type DeepReadingTurnView,
} from '@closure/shared-contracts';
import { currentChainNodeScope, getAgentSession } from '@closure/desktop-agent';
import { sliceTextByUtf8Budget } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpMcpPayloadGuard';
import { assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import { stripRestrictedTextBlocks } from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { resolveAuthoritativeInquiryTrack } from '@closure/creative-domains/runtime/deepInquiry/deepInquiryDualTrackGuard';
import { payloadHasAdultOnlyContent } from '../../runtime/deepInquiry/inquiryGraphV20';
import {
  getDeepReadingDetail,
  listDeepReadingSessions,
  startDeepReadingSession,
} from '../../runtime/deepInquiry/readingEngine';
import { valueContainsAdultSignal } from './creativeFieldDualTrackGuard';
import { effectApplied } from './effectEvidence';
import type { ToolExecuteResponse, ToolHandler } from './types';

const ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const DEFAULT_READ_MAX_CHARS = 3200;
const READ_PAGE_MAX_UTF8_BYTES = 10_500;

function failReadingTool(
  title: string,
  output: string,
  error: string,
  extra?: Record<string, unknown>,
): ToolExecuteResponse {
  return {
    title,
    output,
    metadata: { ok: false, error, ...(extra ?? {}) },
  };
}

function assertNotInChapterChainForReading(): void {
  if (currentChainNodeScope() != null) {
    throw new Error('deep-inquiry-tools-forbidden-in-chapter-chain');
  }
}

function isReadingSessionReadonly(sessionId: string, projectDir: string): boolean {
  const trimmed = sessionId.trim();
  if (!trimmed) return false;
  try {
    const session = getAgentSession(trimmed);
    if (!session) return false;
    if (session.projectPath) {
      const a = foldPathForDenyOrKey(path.resolve(session.projectPath));
      const b = foldPathForDenyOrKey(path.resolve(projectDir));
      if (a !== b) return true;
    }
    if ((session as { capabilityMode?: unknown }).capabilityMode === 'readonly') return true;
    return session.permissionMode === 'readonly';
  } catch {
    return false;
  }
}

function sanitizeForReading(text: string, allowAdult: boolean): string {
  return allowAdult ? text : stripRestrictedTextBlocks(text, ADULT_PRUNE);
}

function formatTurnMarkdown(turn: DeepReadingTurnView, idx: number, allowAdult: boolean): string {
  const pagePart = turn.pageRangeLabel ? `（${turn.pageRangeLabel}）` : '';
  const verifiedCitations = turn.citations.filter(
    (c) => c.verifyStatus === 'on_page' || c.verifyStatus === 'elsewhere',
  );
  const lines = [
    `## Turn ${idx + 1} [${turn.turnId}] · ${turn.actionKind}${pagePart}`,
    sanitizeForReading(turn.notesMarkdown, allowAdult),
  ];
  if (verifiedCitations.length > 0) {
    lines.push(
      '',
      '### 核验双页标引文',
      ...verifiedCitations.slice(0, 6).map((c) => {
        const pg =
          c.physicalPage !== undefined
            ? `物理 p.${c.physicalPage}${c.printedPage ? ` / 印刷 p.${c.printedPage}` : ''}`
            : '页码未标注';
        return `- [${c.verifyStatus}] 《${sanitizeForReading(c.docTitle, allowAdult)}》（${pg}）：${sanitizeForReading(c.quoteExcerpt, allowAdult).slice(0, 140)}`;
      }),
    );
  }
  return lines.join('\n');
}

export const deepReadingStartHandler: ToolHandler = async ({
  params,
  projectDir,
  sessionId,
  readContext,
}) => {
  assertNotInChapterChainForReading();
  assertNotShowcaseSandboxWrite({ projectDir });
  assertNotShowcaseSandboxBilling({ projectDir });
  assertWritableSafePath(projectDir);

  if (readContext?.pov?.kind !== undefined && readContext.pov.kind !== 'author') {
    return failReadingTool(
      'deep_reading_start',
      '深度共读仅支持作者视角（author POV）发起。',
      'author-plan-scope-required',
    );
  }
  if (isReadingSessionReadonly(sessionId, projectDir)) {
    return failReadingTool(
      'deep_reading_start',
      '当前会话处于只读模式，禁止发起会写盘与计费的深度共读会话。',
      'readonly-session-forbidden',
    );
  }

  const parsed = deepReadingStartToolInputSchema.safeParse(params);
  if (!parsed.success) {
    return failReadingTool(
      'deep_reading_start',
      `启动深度共读参数无效：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
      parsed.error.message,
    );
  }

  const resolvedTrack = resolveAuthoritativeInquiryTrack({
    projectPath: projectDir,
    requestedTrack: parsed.data.requestedTrack,
    targetChapterId: parsed.data.targetChapterId,
    readContext,
  });
  if (
    !resolvedTrack.allowAdult &&
    (payloadHasAdultOnlyContent(parsed.data) || valueContainsAdultSignal(parsed.data))
  ) {
    return failReadingTool(
      'deep_reading_start',
      '当前处于全龄/公开轨，禁止在深度共读入参中注入成人受限内容或引用受限资料。',
      'dual-track-isolated',
    );
  }

  // Leader directly receives the full Turn-1 reading result as tool output in this turn;
  // pass skipAutoWakeup=true so we never trigger a redundant self-wakeup bg_completed_event loop.
  const res = await startDeepReadingSession({
    ...parsed.data,
    projectPath: projectDir,
    ...(sessionId.trim() ? { sourceSessionId: sessionId.trim() } : {}),
    ...(readContext ? { readContext } : {}),
    allowAdult: resolvedTrack.allowAdult,
    skipAutoWakeup: true,
  });

  if (!res.ok || !res.session) {
    return failReadingTool(
      'deep_reading_start (failed)',
      `启动深度共读失败：${res.error ?? 'unknown error'}`,
      res.error ?? 'unknown error',
    );
  }

  const firstTurn = res.turns[0];
  const rawNotes = firstTurn
    ? sanitizeForReading(firstTurn.notesMarkdown, resolvedTrack.allowAdult)
    : '';
  const excerpt =
    rawNotes.length > 3200
      ? `${rawNotes.slice(0, 3200)}\n…（已截断，完整笔记请调用 deep_reading_read({ sessionId: "${res.session.sessionId}" })）`
      : rawNotes;
  const verifiedCitations = (firstTurn?.citations ?? []).filter(
    (c) => c.verifyStatus === 'on_page' || c.verifyStatus === 'elsewhere',
  );

  const lines = [
    `已启动深度共读会话：sessionId=${res.session.sessionId}`,
    `- 标题：${sanitizeForReading(res.session.title, resolvedTrack.allowAdult)}`,
    `- 共读文档：${res.session.docIds.join('、')}`,
    ...(firstTurn?.pageRangeLabel ? [`- 首轮页段：${firstTurn.pageRangeLabel}`] : []),
    `- 动作：${firstTurn?.actionKind ?? res.session.currentAction ?? 'overview'}（共 ${res.turns.length} 轮）`,
    ...(excerpt ? ['', '### 首轮共读精析摘要', excerpt] : []),
    ...(verifiedCitations.length > 0
      ? [
          '',
          '### 核验双页标引文',
          ...verifiedCitations.slice(0, 5).map((c) => {
            const pg =
              c.physicalPage !== undefined
                ? `物理 p.${c.physicalPage}${c.printedPage ? ` / 印刷 p.${c.printedPage}` : ''}`
                : '页码未标注';
            return `- [${c.verifyStatus}] 《${sanitizeForReading(c.docTitle, resolvedTrack.allowAdult)}》（${pg}）：${sanitizeForReading(c.quoteExcerpt, resolvedTrack.allowAdult).slice(0, 140)}`;
          }),
        ]
      : []),
    '',
    `提示：作者可在「深度共读」工作台继续执行 8 动作精读或发回对话；如需回读完整笔记，可调用 deep_reading_read({ sessionId: "${res.session.sessionId}" })。`,
  ];

  return {
    title: `deep_reading_start: ${res.session.sessionId}`,
    output: lines.join('\n'),
    metadata: {
      ok: true,
      sessionId: res.session.sessionId,
      session: res.session,
      turnCount: res.turns.length,
      ...(firstTurn ? { firstTurnId: firstTurn.turnId } : {}),
    },
    ...effectApplied('deep_reading_start'),
  };
};

export const deepReadingReadHandler: ToolHandler = async ({ params, projectDir, readContext }) => {
  assertNotInChapterChainForReading();
  const effectiveReadContext =
    readContext && readContext.h?.kind !== 'unavailable' ? readContext : undefined;
  if (effectiveReadContext?.pov?.kind !== undefined && effectiveReadContext.pov.kind !== 'author') {
    return failReadingTool(
      'deep_reading_read',
      '深度共读记录仅支持作者视角（author POV）读取。',
      'author-plan-scope-required',
      { reason: 'author-plan-scope-required', readContextStatus: 'unavailable' },
    );
  }

  const rawSessionId =
    params && typeof params === 'object'
      ? (params as { sessionId?: unknown }).sessionId
      : undefined;
  if (
    rawSessionId === undefined ||
    (typeof rawSessionId === 'string' && rawSessionId.trim() === '')
  ) {
    const listed = listDeepReadingSessions({
      projectPath: projectDir,
      readContext: effectiveReadContext,
    });
    const sessions = listed.sessions.slice(0, 20).map((s) => ({
      sessionId: s.sessionId,
      title: s.title,
      docIds: s.docIds,
      status: s.status,
      turnCount: s.turnCount,
      ...(s.currentAction ? { currentAction: s.currentAction } : {}),
      ...(s.sourceSessionId ? { sourceSessionId: s.sourceSessionId } : {}),
      updatedAt: new Date(s.updatedAtMs).toISOString(),
    }));
    const lines =
      sessions.length === 0
        ? ['当前项目暂无可读深度共读会话记录。']
        : [
            `当前项目深度共读会话列表（共 ${listed.sessions.length} 条，展示最近 ${sessions.length} 条）：`,
            ...sessions.map(
              (s) =>
                `- ${s.sessionId}｜《${s.title}》｜docs=[${s.docIds.join(', ')}]｜status=${s.status}｜turns=${s.turnCount}${s.sourceSessionId ? `｜src=${s.sourceSessionId.slice(0, 8)}` : ''}｜updated=${s.updatedAt}`,
            ),
          ];
    return {
      title: `deep_reading_read: list (${sessions.length})`,
      output: lines.join('\n'),
      metadata: { ok: true, mode: 'list', totalCount: listed.sessions.length, sessions },
    };
  }

  const parsed = deepReadingReadToolInputSchema.safeParse(params);
  if (!parsed.success || !parsed.data.sessionId) {
    return failReadingTool(
      'deep_reading_read',
      `读取深度共读参数无效：${parsed.success ? '缺少 sessionId' : (parsed.error.issues[0]?.message ?? parsed.error.message)}`,
      parsed.success ? 'missing-session-id' : parsed.error.message,
    );
  }

  const readTrack = resolveProjectEffectiveRatingTrack(projectDir, {
    readContext: effectiveReadContext,
  });
  const allowAdult = !isShowcaseSandboxTarget({ projectDir }) && readTrack.allowAdult;
  const detail = getDeepReadingDetail({
    projectPath: projectDir,
    sessionId: parsed.data.sessionId,
    readContext: effectiveReadContext,
  });
  if (!detail.ok || !detail.session || (!allowAdult && payloadHasAdultOnlyContent(detail))) {
    const notFoundMsg = `未找到共读会话：${parsed.data.sessionId}`;
    return failReadingTool(
      `deep_reading_read: ${parsed.data.sessionId} (not found)`,
      notFoundMsg,
      notFoundMsg,
    );
  }

  const selectedTurns = parsed.data.turnId
    ? detail.turns.filter((t) => t.turnId === parsed.data.turnId)
    : detail.turns;
  if (parsed.data.turnId && selectedTurns.length === 0) {
    return failReadingTool(
      `deep_reading_read: ${parsed.data.sessionId}`,
      `未在该共读会话中找到轮次：${parsed.data.turnId}`,
      'turn-not-found',
    );
  }

  const fullBody =
    selectedTurns.length > 0
      ? selectedTurns.map((t, idx) => formatTurnMarkdown(t, idx, allowAdult)).join('\n\n---\n\n')
      : '（该共读会话尚无已完成的笔记轮次）';

  const totalChars = fullBody.length;
  const safeOffset = Math.min(Math.max(0, Math.floor(parsed.data.offsetChar ?? 0)), totalChars);
  const requestedMaxChars = Math.max(
    500,
    Math.min(24_000, Math.floor(parsed.data.maxChars ?? DEFAULT_READ_MAX_CHARS)),
  );
  const remaining = fullBody.slice(safeOffset);
  const sliced = sliceTextByUtf8Budget(remaining, requestedMaxChars, READ_PAGE_MAX_UTF8_BYTES, {
    preferLineBoundary: true,
  });
  let keptChars = sliced.keptChars;
  let sliceText = sliced.text;
  if (remaining.length > 0 && keptChars === 0) {
    keptChars = /[\uD800-\uDBFF]/.test(remaining[0]!) && remaining.length > 1 ? 2 : 1;
    sliceText = remaining.slice(0, keptChars);
  }
  const nextOffsetChar = safeOffset + keptChars;
  const hasMore = nextOffsetChar < totalChars;

  const header = [
    `# 深度共读笔记：${sanitizeForReading(detail.session.title, allowAdult)}`,
    `- sessionId=${detail.session.sessionId} · 状态=${detail.session.status} · 轮次=${detail.turns.length} · 文档=${detail.session.docIds.join('、')}`,
    ...(detail.session.sourceSessionId ? [`- 来源对话：${detail.session.sourceSessionId}`] : []),
  ].join('\n');
  const footer = hasMore
    ? `[分页信息：offsetChar=${safeOffset} | returnedChars=${keptChars} | totalChars=${totalChars} | hasMore=true | nextOffsetChar=${nextOffsetChar}。续读请调 deep_reading_read({ sessionId: "${detail.session.sessionId}", offsetChar: ${nextOffsetChar}, maxChars: ${requestedMaxChars}${parsed.data.turnId ? `, turnId: "${parsed.data.turnId}"` : ''} })。]`
    : `[分页信息：offsetChar=${safeOffset} | returnedChars=${keptChars} | totalChars=${totalChars} | hasMore=false（已读完）。]`;

  return {
    title: `deep_reading_read: ${detail.session.sessionId}`,
    output: sanitizeForReading(`${header}\n\n${sliceText}\n\n${footer}`, allowAdult),
    metadata: {
      ok: true,
      sessionId: detail.session.sessionId,
      session: detail.session,
      turnCount: detail.turns.length,
      offsetChar: safeOffset,
      returnedChars: keptChars,
      totalChars,
      hasMore,
      ...(hasMore ? { nextOffsetChar } : {}),
    },
  };
};
