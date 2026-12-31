import { randomUUID } from 'node:crypto';
import {
  formatActiveMethodologyKeepAliveNote,
  parseActiveMethodologyKeepAliveNote,
  resolveActiveSkillLayers,
  type ActiveSkillMetadata,
} from '../activeSkillState';
import {
  countMethodologyAnsweredAskAuthors,
  hasMethodologyNudgeInCurrentRound,
  hasMethodologyUnansweredAskAuthor,
} from '../methodologyDiscipline';
import { getSession } from '../../agent/session';
import { buildSkillCatalog } from '../../skill/catalog';
import { renderSkillPayload } from '../../skill/payload';
import { createDefaultContextState, prepareContext } from '../../context/contextManager';
import type { SummarizationGenerateFn } from '../../context/summarizer';
import type { SessionMessage } from '../../types';
import { skillScopeForProject } from './messagesAndAttachments';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export type ManualCompactionFailureReason =
  | 'session-not-found'
  | 'session-running'
  | 'empty-session'
  | 'no-compactable-messages'
  | 'native-compaction-refused'
  | 'summarization-failed'
  | 'source-changed-or-aborted'
  | 'persistence-failed';

export interface ManualCompactionOutcome {
  readonly ok: boolean;
  readonly reason?: ManualCompactionFailureReason;
  readonly detail?: string;
  readonly compactedCount?: number;
  readonly timestamp: number;
}

export type ManualCompactionPublicReason =
  | 'session-not-found'
  | 'session-running'
  | 'project-busy'
  | 'no-compactable-messages'
  | 'native-compaction-refused'
  | 'error';

export interface ManualCompactionStructuredResult {
  readonly ok: boolean;
  readonly compactedCount?: number;
  readonly reason?: ManualCompactionPublicReason;
  readonly detail?: string;
}

const DIRECT_PUBLIC_REASONS = new Set<string>([
  'session-not-found',
  'session-running',
  'no-compactable-messages',
  'native-compaction-refused',
]);

export const toPublicManualCompactionReason = (
  reason: ManualCompactionFailureReason,
): ManualCompactionPublicReason =>
  reason === 'empty-session'
    ? 'no-compactable-messages'
    : DIRECT_PUBLIC_REASONS.has(reason)
      ? (reason as ManualCompactionPublicReason)
      : 'error';

const lastManualCompactionOutcomes = new Map<string, ManualCompactionOutcome>();

export function getLastManualCompactionOutcome(
  sessionId: string,
): ManualCompactionOutcome | undefined {
  return lastManualCompactionOutcomes.get(sessionId);
}

export function recordManualCompactionOutcome(
  sessionId: string,
  outcome: Omit<ManualCompactionOutcome, 'timestamp'>,
): ManualCompactionOutcome {
  if (!lastManualCompactionOutcomes.has(sessionId) && lastManualCompactionOutcomes.size >= 64) {
    const oldest = lastManualCompactionOutcomes.keys().next().value;
    if (oldest !== undefined) lastManualCompactionOutcomes.delete(oldest);
  }
  const full: ManualCompactionOutcome = { ...outcome, timestamp: Date.now() };
  lastManualCompactionOutcomes.set(sessionId, full);
  return full;
}

export function preserveActiveMethodologyAcrossCompaction(input: {
  readonly preCompactMessages: readonly SessionMessage[];
  readonly retained: SessionMessage[];
  readonly preCompactMethodology: ActiveSkillMetadata | undefined;
}): SessionMessage[] {
  const { preCompactMessages, retained, preCompactMethodology } = input;
  if (!preCompactMethodology) return retained;

  const postCompactMethodology = resolveActiveSkillLayers(retained).methodology;
  const preAnswered = countMethodologyAnsweredAskAuthors(preCompactMessages);
  const existingAnswered = countMethodologyAnsweredAskAuthors(retained);
  const preHasUnanswered = hasMethodologyUnansweredAskAuthor(preCompactMessages);
  const existingHasUnanswered = hasMethodologyUnansweredAskAuthor(retained);
  const preHasNudge = hasMethodologyNudgeInCurrentRound(preCompactMessages);
  const existingHasNudge = hasMethodologyNudgeInCurrentRound(retained);

  const lostMethodologyState =
    postCompactMethodology === undefined ||
    existingAnswered < preAnswered ||
    (preHasUnanswered && !existingHasUnanswered) ||
    (preHasNudge && !existingHasNudge);
  if (!lostMethodologyState) return retained;

  let prefix: SessionMessage[];
  let suffix: SessionMessage[];
  if (postCompactMethodology === undefined) {
    prefix = [];
    suffix = retained;
  } else {
    const anchorMsg = retained[postCompactMethodology.messageIndex];
    const isExistingKeepAlive =
      anchorMsg !== undefined && parseActiveMethodologyKeepAliveNote(anchorMsg) !== undefined;
    if (isExistingKeepAlive) {
      prefix = retained.slice(0, postCompactMethodology.messageIndex);
      suffix = retained.slice(postCompactMethodology.messageIndex + 1);
    } else {
      let insertAt = postCompactMethodology.messageIndex + 1;
      while (insertAt < retained.length && retained[insertAt]?.role === 'tool') insertAt += 1;
      prefix = retained.slice(0, insertAt);
      suffix = retained.slice(insertAt);
    }
  }

  const zeroSeedProbe: SessionMessage = {
    id: '__keepalive_suffix_probe__',
    role: 'user',
    kind: 'session_state_note',
    content: formatActiveMethodologyKeepAliveNote({
      skill: preCompactMethodology,
      answeredAskAuthorCount: 0,
      historyHasUnansweredAskAuthor: false,
      hasNudge: false,
    }),
    createdAt: 0,
  };
  const suffixWithProbe = [zeroSeedProbe, ...suffix];
  const suffixAnswered = countMethodologyAnsweredAskAuthors(suffixWithProbe);
  const suffixHasUnanswered = hasMethodologyUnansweredAskAuthor(suffixWithProbe);
  const suffixHasNudge = hasMethodologyNudgeInCurrentRound(suffixWithProbe);

  const keepAliveNote: SessionMessage = {
    id: randomUUID(),
    role: 'user',
    kind: 'session_state_note',
    retention: 'critical',
    content: formatActiveMethodologyKeepAliveNote({
      skill: preCompactMethodology,
      answeredAskAuthorCount: Math.max(0, preAnswered - suffixAnswered),
      historyHasUnansweredAskAuthor: preHasUnanswered && !suffixHasUnanswered,
      hasNudge: preHasNudge && !suffixHasNudge,
    }),
    createdAt: Date.now(),
  };

  return [...prefix, keepAliveNote, ...suffix];
}

export async function prepareSessionContextWithCompaction(input: {
  sessionId: string;
  systemPrompt: string;
  skillRegistry?: WorkflowRuntimeContext['skillRegistry'];
  generate: SummarizationGenerateFn;
  abort: AbortSignal;
  contextWindowTokens?: number;
  recentChapterTail?: string;
  nativeDurableActive?: boolean;
  externalSkillRoots?: string[];
}) {
  const session = getSession(input.sessionId);
  if (!session) throw new Error('session not found');
  if (input.nativeDurableActive) {
    return {
      systemPrompt: input.systemPrompt,
      messages: session.messages,
      contextState: session.contextState ?? createDefaultContextState(),
      pruningOccurred: false,
      prunedCount: 0,
      compactionOccurred: false,
      compactedCount: 0,
      rehydrationApplied: false,
    };
  }
  const prevMessages = session.messages;
  const preCompactMethodology = resolveActiveSkillLayers(prevMessages).methodology?.skill;
  const skillName = session.skillRunState?.skill ?? preCompactMethodology?.name;
  let skillObj =
    skillName && input.skillRegistry
      ? input.skillRegistry.get(skillName, skillScopeForProject(session.projectPath))
      : undefined;
  if (!skillObj && skillName) {
    try {
      const catalog = await buildSkillCatalog(session.projectPath, input.externalSkillRoots ?? []);
      skillObj = catalog.skills.find((s) => s.name === skillName);
    } catch {
      // Best-effort fallback when skillRegistry has not been synced yet.
    }
  }
  const prepared = await prepareContext({
    sessionId: input.sessionId,
    systemPrompt: input.systemPrompt,
    messages: prevMessages,
    contextState: session.contextState ?? createDefaultContextState(),
    pinnedContext: session.pinnedContext,
    generate: input.generate,
    abort: input.abort,
    contextWindowTokens: input.contextWindowTokens,
    ...(skillObj
      ? { activeSkillName: skillObj.name, activeSkillContent: renderSkillPayload(skillObj) }
      : {}),
    ...(input.recentChapterTail ? { recentChapterTail: input.recentChapterTail } : {}),
  });
  let finalMessages = prepared.messages;
  if (prepared.compactionOccurred && preCompactMethodology) {
    finalMessages = preserveActiveMethodologyAcrossCompaction({
      preCompactMessages: prevMessages,
      retained: finalMessages,
      preCompactMethodology,
    });
  }
  if (prepared.compactionOccurred || prepared.pruningOccurred) {
    session.messages = finalMessages;
    session.contextState = prepared.contextState;
    session.updatedAt = Date.now();
  }
  return finalMessages === prepared.messages ? prepared : { ...prepared, messages: finalMessages };
}
