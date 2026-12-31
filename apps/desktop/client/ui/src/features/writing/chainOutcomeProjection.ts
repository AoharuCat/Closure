import { isTerminalUnresumableChapterErrorMessage } from '@closure/shared-contracts';
import type { ChainRunState } from '../../shared/store/chainStreamBuffer';
import type { TimelineNodeEntry } from '../../shared/store/chainTimeline';
import { renderAgentErrorMessage } from '../../shared/utils/agentErrorDisplay';

/** 数值计数行（机械汇总——世界事件五轴合计 / 伏笔登记动作数）。 */
export type OutcomeCountRow = { metric: 'worldEvents' | 'promises'; count: number };

/**
 * 预渲染行透传（line kind 两 locale 同显——D-f 拍板；弧节拍/章摘要/反哺/反馈台账与精简链
 * 提取结算摘要的 agent 侧产出是预渲染串，不解析不重排）。promiseNote = promise 涌现无动作降级帧。
 */
export type OutcomeNoteRow = {
  metric:
    | 'chapterSummary'
    | 'arcBeats'
    | 'storySync'
    | 'feedbackLedger'
    | 'promiseNote'
    | 'compactExtract'
    | 'compactSettle';
  line: string;
};

export type OutcomeRows = {
  /** 正文行（chapterId 可解析到章 + sections[0].contentFile 时；null = 映射缺省不造数）。 */
  prose: { chapterId: string; path: string } | null;
  counts: OutcomeCountRow[];
  notes: OutcomeNoteRow[];
};

const OUTCOME_WORLD_EXTRACTOR_IDS = [
  'world-extractor-physical',
  'world-extractor-cognitive',
  'world-extractor-emotional',
  'world-extractor-relational',
  'world-extractor-factional',
] as const;

function lastEntryOfNode(
  entries: TimelineNodeEntry[],
  nodeId: string,
): TimelineNodeEntry | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].nodeId === nodeId) return entries[i];
  }
  return undefined;
}

function noteRowOf(
  entries: TimelineNodeEntry[],
  nodeId: string,
  metric: OutcomeNoteRow['metric'],
): OutcomeNoteRow | null {
  const entry = lastEntryOfNode(entries, nodeId);
  if (entry?.summary?.kind !== 'line') return null;
  return { metric, line: entry.summary.line };
}

/**
 * completed 终态的落盘清单投影：按实际获得字段投影，缺不造数（design §6.2）。
 */
export function projectOutcomeRows(input: {
  entries: TimelineNodeEntry[];
  pendingChapterCandidateChapterId?: string | null;
  pausedChapterId?: string;
  novelChapters: Array<{ id: string; sections?: Array<{ contentFile?: unknown }> | unknown }>;
}): OutcomeRows {
  const { entries } = input;
  const chapterId = input.pendingChapterCandidateChapterId ?? input.pausedChapterId ?? null;
  let prose: OutcomeRows['prose'] = null;
  if (chapterId !== null) {
    const chapter = input.novelChapters.find((ch) => ch.id === chapterId);
    const sections = chapter?.sections;
    const first = Array.isArray(sections) ? sections[0] : undefined;
    const contentFile =
      first != null &&
      typeof first === 'object' &&
      typeof (first as { contentFile?: unknown }).contentFile === 'string'
        ? (first as { contentFile: string }).contentFile
        : undefined;
    if (contentFile !== undefined && contentFile.length > 0)
      prose = { chapterId, path: contentFile };
  }

  let worldEvents = 0;
  let worldSeen = false;
  for (const nodeId of OUTCOME_WORLD_EXTRACTOR_IDS) {
    const summary = lastEntryOfNode(entries, nodeId)?.summary;
    if (summary?.kind === 'items') {
      worldSeen = true;
      worldEvents += summary.total;
    }
  }

  const promiseEntry = lastEntryOfNode(entries, 'promise-emergence-node');
  const promiseItems = promiseEntry?.summary?.kind === 'items' ? promiseEntry.summary : null;
  const promiseNote =
    promiseEntry?.summary?.kind === 'line'
      ? ({ metric: 'promiseNote', line: promiseEntry.summary.line } as OutcomeNoteRow)
      : null;

  const notes: OutcomeNoteRow[] = [];
  const summaryNote = noteRowOf(entries, 'chapter-summary-node', 'chapterSummary');
  if (summaryNote) notes.push(summaryNote);
  const arcNote = noteRowOf(entries, 'arc-emergence-node', 'arcBeats');
  if (arcNote) notes.push(arcNote);
  if (promiseNote) notes.push(promiseNote);
  const syncNote = noteRowOf(entries, 'story-sync-agent', 'storySync');
  if (syncNote) notes.push(syncNote);
  const feedbackNote = noteRowOf(entries, 'feedback-ledger-node', 'feedbackLedger');
  if (feedbackNote) notes.push(feedbackNote);
  const compactExtractNote = noteRowOf(entries, 'post-write-extract', 'compactExtract');
  if (compactExtractNote) notes.push(compactExtractNote);
  const compactSettleNote = noteRowOf(entries, 'post-write-settle', 'compactSettle');
  if (compactSettleNote) notes.push(compactSettleNote);

  const counts: OutcomeCountRow[] = [];
  if (worldSeen) counts.push({ metric: 'worldEvents', count: worldEvents });
  if (promiseItems) counts.push({ metric: 'promises', count: promiseItems.total });

  return { prose, counts, notes };
}

/** error 终态的失败明细投影：error/blocked 终态 entry 的 line 帧按到达序透传。 */
export function projectOutcomeErrorLines(entries: TimelineNodeEntry[]): string[] {
  const lines: string[] = [];
  for (const entry of entries) {
    if (entry.status !== 'error' && entry.status !== 'blocked') continue;
    if (entry.summary?.kind === 'line') lines.push(entry.summary.line);
  }
  return lines;
}

const AUTHORITY_REVOKED_ERROR_RE =
  /native-original-request-live-owner-unavailable|workbench-ancestor-conversation-cancelled|workbench-legacy-resume-execution-authority-required|durable native cancel-basis revoked/;

export function isAuthorityRevokedErrorLine(line: string): boolean {
  return AUTHORITY_REVOKED_ERROR_RE.test(line);
}

export function isTerminalUnresumableErrorLine(line: string): boolean {
  return AUTHORITY_REVOKED_ERROR_RE.test(line) || isTerminalUnresumableChapterErrorMessage(line);
}

/** Single-source checkpoint resumability predicate shared by ChainOutcome and ChainRunCard. */
export function canContinueChainFromCheckpoint(input: {
  run: Pick<
    ChainRunState,
    | 'status'
    | 'resumable'
    | 'completedNodeCount'
    | 'completedNodes'
    | 'partialDraftSaved'
    | 'draftText'
    | 'streamText'
  >;
  terminalUnresumable: boolean;
}): boolean {
  const { run, terminalUnresumable } = input;
  if (terminalUnresumable) return false;
  const completedStepCount = run.completedNodeCount ?? run.completedNodes?.length ?? 0;
  return (
    run.resumable === true ||
    (run.status !== 'error' &&
      run.resumable !== false &&
      (completedStepCount > 0 ||
        run.partialDraftSaved === true ||
        Boolean(run.draftText) ||
        Boolean(run.streamText)))
  );
}

export function isBrokenCurrentCheckpointErrorLine(line: string): boolean {
  return /\bnative-chapter-checkpoint-(?:current-unavailable|terminal)\b/i.test(line);
}

export function isFrozenChainStatus(status: string | undefined): boolean {
  return (
    status === 'completed' ||
    status === 'error' ||
    status === 'aborted' ||
    status === 'paused' ||
    status === 'interrupted'
  );
}

/** Freezes elapsed end at completed entry timestamps when paused/terminal so unrelated updates never tick the clock. */
export function resolveChainElapsedEnd(
  status: string,
  runUpdatedAt: number | undefined,
  timeline: { entries: TimelineNodeEntry[]; runEnded?: boolean; updatedAt?: number } | undefined,
  now: number,
): number {
  const frozen = isFrozenChainStatus(status) || timeline?.runEnded === true;
  if (!frozen) return now;
  const entries = timeline?.entries ?? [];
  if (entries.length > 0 && entries.every((e) => typeof e.completedAt === 'number')) {
    return Math.max(...entries.map((e) => e.completedAt as number));
  }
  return runUpdatedAt ?? timeline?.updatedAt ?? now;
}

export function humanizeOutcomeErrorLine(line: string, t: (key: string) => string): string {
  const prefixMatch = line.match(/^(节点(?:失败|受阻)[：:]\s*|Node (?:failed|blocked):\s*)/i);
  const prefix = prefixMatch ? prefixMatch[1] : '';
  const body = prefix ? line.slice(prefix.length) : line;
  if (isAuthorityRevokedErrorLine(body))
    return `${prefix}${t('writing.outcome.errAuthorityRevoked')}`;
  if (/Harness is closed/i.test(body)) return `${prefix}${t('writing.outcome.errHarnessClosed')}`;
  if (/read-context-chapter-unresolved/i.test(body))
    return `${prefix}${t('writing.outcome.errChapterUnresolved')}`;
  const localized = renderAgentErrorMessage(body, t);
  return localized && localized !== body ? `${prefix}${localized}` : line;
}

export function buildOutcomeDiagnosticText(
  sessionId: string,
  run: ChainRunState,
  rawErrorLines: readonly string[],
): string {
  const errorNodeId = run.errorNodeId ?? run.currentNodeId;
  return [
    `chain session: ${sessionId}`,
    `status: ${run.status}`,
    `errorNode: ${errorNodeId ?? 'unknown'}`,
    `completedNodes: ${run.completedNodes.join(', ') || '(none)'}`,
    ...rawErrorLines.map((line) => `error: ${line}`),
  ].join('\n');
}
