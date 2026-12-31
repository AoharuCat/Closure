import path from 'node:path';
import {
  foldPathForDenyOrKey,
  type DeepReadingSessionSummary,
  type DeepReadingTurnView,
  type InquirySourceCitationView,
  type ReadingDagEdge,
  type ReadingDagGraphSnapshot,
  type ReadingDagTurn,
} from '@closure/shared-contracts';
import { getAgentSession, listSessions, loadSessionMeta } from '@closure/desktop-agent';
import { getLogger } from '@closure/shell-core/logger';
import { stripRestrictedTextBlocks } from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import type { DeepInquirySqliteStore } from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';
import { resolveSessionTrackScope } from '../../ipc/dualTrackShellHelpers';

const ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const MAX_NOTES_EXCERPT_CHARS = 3200;
const SAFE_SOURCE_SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

interface SessionOwnershipCandidate {
  readonly projectPath?: string;
  readonly sessionRole?: string;
  readonly parentId?: string;
  readonly parentSessionId?: string;
}

export type SourceSessionLookupFn = (
  sessionId: string,
  projectPath?: string,
) => SessionOwnershipCandidate | undefined;

export interface NotifyLeaderReadingTurnInput {
  readonly projectRoot: string;
  readonly store?: DeepInquirySqliteStore;
  readonly session: DeepReadingSessionSummary;
  readonly turn: DeepReadingTurnView;
  readonly sourceSessionId?: string;
  readonly isInitialTurn: boolean;
  readonly manualSync?: boolean;
  readonly allowAdultOverride?: boolean;
  readonly isSessionAdultRestricted?: () => boolean;
}

function isChildSessionCandidate(candidate: SessionOwnershipCandidate): boolean {
  return (
    candidate.sessionRole === 'child' ||
    Boolean(candidate.parentId?.trim()) ||
    Boolean(candidate.parentSessionId?.trim())
  );
}

function isSameProjectRoot(expectedKey: string, candidateProjectPath?: string): boolean {
  if (!candidateProjectPath?.trim()) return false;
  return foldPathForDenyOrKey(path.resolve(candidateProjectPath)) === expectedKey;
}

/**
 * Authoritative Fail-Closed session ownership check: verifies that `sourceSessionId`
 * belongs to `projectRoot` and is NOT a child subagent session before persisting or waking.
 */
export function validateReadingSourceSessionOwnership(
  projectRoot: string,
  sourceSessionId: string,
  runtimeLookup?: SourceSessionLookupFn,
):
  | { readonly ok: true; readonly sessionId: string }
  | { readonly ok: false; readonly error: string } {
  const trimmed = sourceSessionId.trim();
  if (!trimmed || trimmed.includes('..') || !SAFE_SOURCE_SESSION_ID_RE.test(trimmed)) {
    return { ok: false, error: 'reading-source-session-invalid' };
  }
  const resolvedRoot = path.resolve(projectRoot);
  const expectedKey = foldPathForDenyOrKey(resolvedRoot);

  // 1) Check live in-memory session first so cross-project live IDs are immediately rejected.
  const live = (getAgentSession(trimmed) ?? runtimeLookup?.(trimmed)) as
    | SessionOwnershipCandidate
    | undefined;
  if (live) {
    if (isChildSessionCandidate(live)) {
      return { ok: false, error: 'reading-source-session-child-forbidden' };
    }
    if (live.projectPath?.trim()) {
      if (!isSameProjectRoot(expectedKey, live.projectPath)) {
        return { ok: false, error: 'cross-project-source-session-forbidden' };
      }
      return { ok: true, sessionId: trimmed };
    }
  }

  // 2) Project-scoped runtime lookup (if runtime injected).
  const scopedRuntime = runtimeLookup?.(trimmed, resolvedRoot);
  if (scopedRuntime) {
    if (isChildSessionCandidate(scopedRuntime)) {
      return { ok: false, error: 'reading-source-session-child-forbidden' };
    }
    if (
      scopedRuntime.projectPath?.trim() &&
      !isSameProjectRoot(expectedKey, scopedRuntime.projectPath)
    ) {
      return { ok: false, error: 'cross-project-source-session-forbidden' };
    }
    return { ok: true, sessionId: trimmed };
  }

  // 3) Pure read-only disk session metadata / index lookup under `projectRoot`.
  const diskMeta = loadSessionMeta(resolvedRoot, trimmed) as SessionOwnershipCandidate | undefined;
  if (diskMeta) {
    if (isChildSessionCandidate(diskMeta)) {
      return { ok: false, error: 'reading-source-session-child-forbidden' };
    }
    if (diskMeta.projectPath?.trim() && !isSameProjectRoot(expectedKey, diskMeta.projectPath)) {
      return { ok: false, error: 'cross-project-source-session-forbidden' };
    }
    return { ok: true, sessionId: trimmed };
  }

  try {
    const persisted = listSessions(resolvedRoot).find((s) => s.id === trimmed);
    if (persisted) {
      if (isChildSessionCandidate(persisted)) {
        return { ok: false, error: 'reading-source-session-child-forbidden' };
      }
      if (persisted.projectPath?.trim() && !isSameProjectRoot(expectedKey, persisted.projectPath)) {
        return { ok: false, error: 'cross-project-source-session-forbidden' };
      }
      return { ok: true, sessionId: trimmed };
    }
  } catch {
    /* Fail-Closed below */
  }

  return { ok: false, error: 'cross-project-source-session-forbidden' };
}

function clampNotesExcerpt(raw: string, maxChars = MAX_NOTES_EXCERPT_CHARS): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  let end = maxChars;
  if (end > 0 && /[\uD800-\uDBFF]/.test(trimmed[end - 1]!)) end -= 1;
  return `${trimmed.slice(0, end)}\n…（已截断，完整笔记请调 deep_reading_read 读取）`;
}

function formatVerifiedCitationsBlock(citations: readonly InquirySourceCitationView[]): string[] {
  const verified = citations.filter(
    (c) => c.verifyStatus === 'on_page' || c.verifyStatus === 'elsewhere',
  );
  if (verified.length === 0) return [];
  return [
    '- 已核验双页标引文：',
    ...verified.slice(0, 6).map((c) => {
      const pagePart =
        c.physicalPage !== undefined
          ? `物理 p.${c.physicalPage}${c.printedPage ? ` / 印刷 p.${c.printedPage}` : ''}`
          : '页码未标注';
      const excerpt = c.quoteExcerpt.replace(/\s+/g, ' ').trim().slice(0, 140);
      return `  · [${c.verifyStatus}] 《${c.docTitle}》（${pagePart}）：「${excerpt}」`;
    }),
  ];
}

/**
 * Dispatches a Deep Reading completion / manual-sync event to the bound Leader session
 * via `runtime.notifyLeaderEvent(..., { kind: 'bg_completed_event', ... })`.
 * Enforces same-project non-child session ownership and target-session-scoped Fail-Closed
 * `EffectiveRatingTrack` adult isolation; never throws to callers.
 */
export async function notifyLeaderReadingTurnEvent(
  input: NotifyLeaderReadingTurnInput,
): Promise<boolean> {
  const targetSessionId = (input.sourceSessionId ?? input.session.sourceSessionId)?.trim();
  if (!targetSessionId) return false;

  let runtime:
    | {
        notifyLeaderEvent?: (sid: string, payload: Record<string, unknown>) => Promise<boolean>;
        getSession?: SourceSessionLookupFn;
      }
    | undefined;
  try {
    const agentIpcMod = await import('../../ipc/agentIpc/runLeaseRegistry');
    const getRuntime = (agentIpcMod as { getAgentRuntime?: () => unknown }).getAgentRuntime;
    runtime = (typeof getRuntime === 'function' ? getRuntime() : undefined) as typeof runtime;
  } catch {
    return false;
  }
  if (!runtime || typeof runtime.notifyLeaderEvent !== 'function') return false;

  const ownership = validateReadingSourceSessionOwnership(
    input.projectRoot,
    targetSessionId,
    runtime.getSession?.bind(runtime),
  );
  if (!ownership.ok) {
    getLogger().warn(
      {
        sessionId: input.session.sessionId,
        turnId: input.turn.turnId,
        sourceSessionId: targetSessionId,
        reason: ownership.error,
      },
      'deep-reading: blocked wakeup to non-owned or child sourceSessionId',
    );
    return false;
  }

  let allowAdult = false;
  try {
    if (!isShowcaseSandboxTarget({ projectDir: input.projectRoot })) {
      const sessionScope = resolveSessionTrackScope(input.projectRoot, targetSessionId);
      allowAdult = resolveProjectEffectiveRatingTrack(input.projectRoot, {
        ...(sessionScope.trackScope ? { sessionTrackScope: sessionScope.trackScope } : {}),
        ...(sessionScope.boundChapterId ? { targetChapterId: sessionScope.boundChapterId } : {}),
      }).allowAdult;
    }
  } catch {
    return false;
  }
  if (input.allowAdultOverride === false) allowAdult = false;

  if (!allowAdult) {
    try {
      if (input.isSessionAdultRestricted?.()) {
        getLogger().info(
          {
            sessionId: input.session.sessionId,
            turnId: input.turn.turnId,
            sourceSessionId: targetSessionId,
          },
          'deep-reading: suppressed adult-restricted wakeup notification on non-adult target session',
        );
        return false;
      }
    } catch {
      return false;
    }
  }

  const sanitize = (text: string): string =>
    allowAdult ? text : stripRestrictedTextBlocks(text, ADULT_PRUNE);

  const safeTitle = sanitize(input.session.title || '深度共读');
  const primaryDoc = sanitize(input.session.docIds[0] ?? '未命名文档');
  const pageRange = input.turn.pageRangeLabel ? sanitize(input.turn.pageRangeLabel) : undefined;
  const safeNotes = clampNotesExcerpt(sanitize(input.turn.notesMarkdown));
  const safeCitations = formatVerifiedCitationsBlock(
    input.turn.citations.map((c) => ({
      ...c,
      docTitle: sanitize(c.docTitle),
      quoteExcerpt: sanitize(c.quoteExcerpt),
    })),
  );

  const userContent = [
    `[系统通知：深度共读已完成 · sessionId=${input.session.sessionId} · 轮次=${input.turn.turnId}]`,
    ...(input.manualSync ? ['- 触发方式：作者手动将该共读轮次同步回当前对话'] : []),
    `- 共读标题：${safeTitle}`,
    `- 主文档与页段：${primaryDoc}${pageRange ? `（${pageRange}）` : ''}`,
    `- 执行动作：${input.turn.actionKind}`,
    '- 关键笔记摘录：',
    safeNotes,
    ...safeCitations,
    `请为作者简明梳理本次深度共读的核心发现与创作启发，并主动询问或建议下一步创作动作；若需查阅完整笔记或历史轮次，请调用 \`deep_reading_read({ sessionId: "${input.session.sessionId}" })\`。`,
  ].join('\n');

  const dedupeKey = input.manualSync
    ? `deep-read-sync:${input.session.sessionId}:${input.turn.turnId}:${Date.now()}`
    : `deep-read:${input.session.sessionId}:${input.turn.turnId}`;
  const digest = sanitize(
    `${safeTitle} · ${input.turn.actionKind}${pageRange ? ` (${pageRange})` : ''}`,
  ).slice(0, 120);

  try {
    return await runtime.notifyLeaderEvent(targetSessionId, {
      kind: 'bg_completed_event',
      dedupeKey,
      bgInfo: {
        taskId: input.session.sessionId,
        role: 'deep-read',
        childSessionId: input.session.sessionId,
        digest,
      },
      userContent,
      logMeta: {
        sessionId: input.session.sessionId,
        turnId: input.turn.turnId,
        projectPath: path.resolve(input.projectRoot),
      },
    });
  } catch (err) {
    getLogger().warn(
      {
        sessionId: input.session.sessionId,
        turnId: input.turn.turnId,
        sourceSessionId: targetSessionId,
        err: err instanceof Error ? err.message : String(err),
      },
      'deep-reading: failed to notify source leader session',
    );
    return false;
  }
}

export function buildReadingDagGraphSnapshotFromStore(
  session: DeepReadingSessionSummary,
  turns: readonly ReadingDagTurn[],
): ReadingDagGraphSnapshot {
  const turnIds = new Set(turns.map((t) => t.turnId));
  const edgeMap = new Map<string, ReadingDagEdge>();
  const hasChild = new Set<string>();
  const lensesSet = new Set<string>();
  let forkCount = 0;
  let compareCount = 0;
  let rereadCount = 0;
  let presupposeCount = 0;

  for (const turn of turns) {
    if (turn.lens?.trim()) lensesSet.add(turn.lens.trim());
    if (turn.derivesKind === 'fork') forkCount += 1;
    else if (turn.derivesKind === 'compare') compareCount += 1;
    else if (turn.derivesKind === 'reread') rereadCount += 1;
    else if (turn.derivesKind === 'presuppose') presupposeCount += 1;

    const explicitEdges =
      turn.relationEdges.length > 0
        ? turn.relationEdges
        : turn.parentTurnIds.map(
            (pid): ReadingDagEdge => ({
              fromTurnId: pid,
              toTurnId: turn.turnId,
              kind: turn.derivesKind,
              ...(turn.lens ? { lens: turn.lens } : {}),
            }),
          );
    for (const edge of explicitEdges) {
      if (!turnIds.has(edge.fromTurnId) || !turnIds.has(edge.toTurnId)) continue;
      const key = `${edge.fromTurnId}->${edge.toTurnId}:${edge.kind}:${edge.lens ?? ''}`;
      if (!edgeMap.has(key)) edgeMap.set(key, edge);
      hasChild.add(edge.fromTurnId);
    }
    for (const pid of turn.parentTurnIds) {
      if (turnIds.has(pid)) hasChild.add(pid);
    }
  }

  const rootTurnIds = turns
    .filter((t) => t.parentTurnIds.filter((pid) => turnIds.has(pid)).length === 0)
    .map((t) => t.turnId);
  const leafTurnIds = turns.filter((t) => !hasChild.has(t.turnId)).map((t) => t.turnId);

  return {
    sessionId: session.sessionId,
    title: session.title,
    docIds: [...session.docIds],
    status: session.status,
    turnCount: turns.length,
    rootTurnIds,
    leafTurnIds,
    lenses: [...lensesSet],
    forkCount,
    compareCount,
    rereadCount,
    presupposeCount,
    turns: [...turns],
    edges: [...edgeMap.values()],
    updatedAtMs: session.updatedAtMs,
  };
}

export function formatParentTurnContext(label: string, turn: ReadingDagTurn): string {
  const lensTag = turn.lens ? ` · 透镜：${turn.lens}` : '';
  const pageTag = turn.pageRangeLabel ? ` · 页段：${turn.pageRangeLabel}` : '';
  return [
    `### ${label}（\`${turn.turnId}\` · ${turn.actionKind}${lensTag}${pageTag}）`,
    turn.notesMarkdown.slice(0, 4_000),
  ].join('\n');
}

export function formatActiveReadingGraphSummaryLines(
  snapshots: readonly ReadingDagGraphSnapshot[],
): string[] {
  return snapshots.map((g) => {
    const dagParts: string[] = [];
    if (g.forkCount > 0) dagParts.push(`fork:${g.forkCount}`);
    if (g.compareCount > 0) dagParts.push(`compare:${g.compareCount}`);
    if (g.rereadCount > 0) dagParts.push(`reread:${g.rereadCount}`);
    if (g.presupposeCount > 0) dagParts.push(`presuppose:${g.presupposeCount}`);
    const lensPart = g.lenses.length > 0 ? ` · 透镜[${g.lenses.slice(0, 4).join('/')}]` : '';
    const dagBadge = dagParts.length > 0 ? ` (${dagParts.join(', ')})` : '';
    return `- 《${g.title}》(\`${g.sessionId}\`, ${g.status})：${g.turnCount} 节点 / ${g.edges.length} 边 / ${g.leafTurnIds.length} 活跃分支${dagBadge}${lensPart}`;
  });
}

export function buildReadingTurnSummaryPayload(input: {
  readonly session: DeepReadingSessionSummary;
  readonly outline?: Array<{ title: string; physicalPage: number; printedPage?: string }>;
  readonly formattedText?: string;
  readonly firstPhysicalPage?: number;
  readonly firstPrintedPage?: string;
  readonly turns: DeepReadingTurnView[];
}) {
  return {
    ok: true,
    session: input.session,
    ...(input.outline ? { outline: input.outline } : {}),
    ...(input.formattedText ? { currentPageText: input.formattedText } : {}),
    ...(input.firstPhysicalPage !== undefined
      ? { currentPhysicalPage: input.firstPhysicalPage }
      : {}),
    ...(input.firstPrintedPage !== undefined ? { currentPrintedPage: input.firstPrintedPage } : {}),
    turns: input.turns,
  };
}

export function buildReadingTurnEdges(input: {
  readonly newTurnId: string;
  readonly existingTurns: readonly DeepReadingTurnView[];
  readonly parentTurnIds?: readonly string[];
  readonly derivesKind?: ReadingDagTurn['derivesKind'];
  readonly lens?: string;
  readonly edgeLabel?: string;
}): {
  readonly derivesKind: ReadingDagTurn['derivesKind'];
  readonly parentTurnIds: string[];
  readonly lens?: string;
  readonly relationEdges: ReadingDagEdge[];
} {
  const derivesKind = input.derivesKind ?? 'linear';
  const parentTurnIds =
    input.parentTurnIds !== undefined
      ? [
          ...new Set(
            input.parentTurnIds.filter((id) => typeof id === 'string' && id.trim().length > 0),
          ),
        ]
      : input.existingTurns.length > 0
        ? [input.existingTurns[input.existingTurns.length - 1]!.turnId]
        : [];
  const lens = input.lens?.trim() || undefined;
  const edgeLabel = input.edgeLabel?.trim() || undefined;
  const relationEdges: ReadingDagEdge[] = parentTurnIds.map((fromTurnId) => ({
    fromTurnId,
    toTurnId: input.newTurnId,
    kind: derivesKind,
    ...(lens ? { lens } : {}),
    ...(edgeLabel ? { label: edgeLabel } : {}),
  }));
  return { derivesKind, parentTurnIds, ...(lens ? { lens } : {}), relationEdges };
}
