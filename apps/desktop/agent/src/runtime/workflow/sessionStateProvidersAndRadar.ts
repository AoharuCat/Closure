import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { getSession } from '../../agent/session';
import { listSessions } from '../../agent/persistence';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  RUNTIME_INCIDENT_SUMMARY_MAX_BYTES,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import type { LiveInquiryTreeBriefSummary } from './types/sessionInputTypes';

export type LiveInquiryTreeSummaryProvider = (
  projectPath: string,
) => Promise<LiveInquiryTreeBriefSummary | null> | LiveInquiryTreeBriefSummary | null;
let registeredLiveInquiryTreeProvider: LiveInquiryTreeSummaryProvider | null = null;
export function registerLiveInquiryTreeProvider(p: LiveInquiryTreeSummaryProvider | null): void {
  registeredLiveInquiryTreeProvider = p;
}
export function getLiveInquiryTreeProvider(): LiveInquiryTreeSummaryProvider | null {
  return registeredLiveInquiryTreeProvider;
}

export interface PendingInquiryBranchSummary {
  readonly runId: string;
  readonly title?: string;
  readonly branchName: string;
  readonly mergeStatus: 'ready_clean' | 'ready_conflict' | 'active' | 'failed';
  readonly conflictCount?: number;
  readonly lockedConflictCount?: number;
  readonly changedFileCount?: number;
}
export type PendingInquiryBranchesProvider = (
  projectPath: string,
) =>
  | Promise<readonly PendingInquiryBranchSummary[] | null>
  | readonly PendingInquiryBranchSummary[]
  | null;
let registeredPendingInquiryBranchesProvider: PendingInquiryBranchesProvider | null = null;
export function registerPendingInquiryBranchesProvider(
  p: PendingInquiryBranchesProvider | null,
): void {
  registeredPendingInquiryBranchesProvider = p;
}
export function getPendingInquiryBranchesProvider(): PendingInquiryBranchesProvider | null {
  return registeredPendingInquiryBranchesProvider;
}

export interface HindsightOpinionsBlockQuery {
  readonly projectPath: string;
  readonly chapterId?: string | null;
  readonly maxChars?: number;
}
export type HindsightOpinionsBlockProvider = (
  query: HindsightOpinionsBlockQuery,
) => Promise<string | null | undefined> | string | null | undefined;
let registeredHindsightOpinionsProvider: HindsightOpinionsBlockProvider | null = null;
export function registerHindsightOpinionsProvider(p: HindsightOpinionsBlockProvider | null): void {
  registeredHindsightOpinionsProvider = p;
}
export function getHindsightOpinionsProvider(): HindsightOpinionsBlockProvider | null {
  return registeredHindsightOpinionsProvider;
}

export interface RuntimeIncidentSessionSummary {
  readonly incidentIds: readonly string[];
  readonly markdown: string;
}
export type RuntimeIncidentsProvider = (
  projectPath: string,
  sessionId?: string,
) => Promise<RuntimeIncidentSessionSummary | null> | RuntimeIncidentSessionSummary | null;
export interface RuntimeIncidentAgentHooks {
  readonly markIncidentsReported?: (projectPath: string, incidentIds: readonly string[]) => void;
  readonly onDialogueStreamError?: (info: {
    readonly projectPath?: string;
    readonly sessionId: string;
    readonly errorMessage: string;
    readonly messageKind?: string;
  }) => void;
  readonly onBgTaskFailed?: (info: {
    readonly projectPath?: string;
    readonly parentSessionId: string;
    readonly taskId: string;
    readonly role: string;
    readonly error: string;
    readonly notify?: 'toast' | 'wake' | 'silent';
    readonly autoResumeCount: number;
  }) => boolean | void;
}
let registeredRuntimeIncidentsProvider: RuntimeIncidentsProvider | null = null;
let registeredRuntimeIncidentAgentHooks: RuntimeIncidentAgentHooks | null = null;
const injectedRuntimeIncidentsBySession = new Map<string, string[]>();
export const registerRuntimeIncidentsProvider = (p: RuntimeIncidentsProvider | null): void => {
  registeredRuntimeIncidentsProvider = p;
};
export const getRuntimeIncidentsProvider = (): RuntimeIncidentsProvider | null =>
  registeredRuntimeIncidentsProvider;
export const registerRuntimeIncidentAgentHooks = (h: RuntimeIncidentAgentHooks | null): void => {
  registeredRuntimeIncidentAgentHooks = h;
};
export const getRuntimeIncidentAgentHooks = (): RuntimeIncidentAgentHooks | null =>
  registeredRuntimeIncidentAgentHooks;
export const peekInjectedRuntimeIncidentIds = (sessionId: string): readonly string[] =>
  injectedRuntimeIncidentsBySession.get(sessionId) ?? [];
export function takeInjectedRuntimeIncidentIds(sessionId: string): string[] {
  const ids = injectedRuntimeIncidentsBySession.get(sessionId) ?? [];
  injectedRuntimeIncidentsBySession.delete(sessionId);
  return ids;
}
export function setInjectedRuntimeIncidentIds(sessionId: string, ids: string[]): void {
  if (ids.length > 0) injectedRuntimeIncidentsBySession.set(sessionId, ids);
  else injectedRuntimeIncidentsBySession.delete(sessionId);
}
export function clearInjectedRuntimeIncidentIds(sessionId?: string): void {
  if (sessionId) injectedRuntimeIncidentsBySession.delete(sessionId);
  else injectedRuntimeIncidentsBySession.clear();
}

export function clampIncidentMarkdownBytes(
  raw: string,
  maxBytes = RUNTIME_INCIDENT_SUMMARY_MAX_BYTES,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const header = '【运行时异常简报（Incident Inbox）】';
  const text = trimmed.startsWith(header) ? trimmed : `${header}\n${trimmed}`;
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  for (let used = 0, i = 0; i < text.length; ) {
    const ch = String.fromCodePoint(text.codePointAt(i)!);
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > Math.max(0, maxBytes - 3)) break;
    out += ch;
    used += b;
    i += ch.length;
  }
  return `${out}…`;
}

export const sanitizeInline = (value: string): string => value.replace(/[\r\n\t]+/g, ' ').trim();

export function extractPinnedCraftGuideIdsFromDoc(
  doc: Record<string, unknown> | undefined,
): string[] {
  if (!doc || typeof doc !== 'object') return [];
  const prefs = doc.creative_preferences;
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) return [];
  const raw = (prefs as Record<string, unknown>).pinnedCraftGuideIds;
  if (!Array.isArray(raw)) return [];
  return [
    ...new Set(
      raw
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim()),
    ),
  ].slice(0, 12);
}

const PINNED_CRAFT_REMINDER_MAX_CHARS = 300;

export function formatPinnedCraftGuideReminder(pinnedIds: readonly string[]): string {
  const clean = Array.from(
    new Set(pinnedIds.map((id) => id.replace(/[\r\n\t]+/g, ' ').trim()).filter(Boolean)),
  );
  if (clean.length === 0) return '';
  const prefix = '【已钉选手艺指南】';
  const suffix = '（search_craft 已优先置顶，可 mode="read" 直读）';
  const bodyBudget = Math.max(24, PINNED_CRAFT_REMINDER_MAX_CHARS - prefix.length - suffix.length);
  const kept: string[] = [];
  let used = 0;
  for (const id of clean) {
    const token = kept.length > 0 ? `、${id}` : id;
    if (used + token.length > bodyBudget) break;
    kept.push(id);
    used += token.length;
  }
  const rest = clean.length - kept.length;
  const listText = rest > 0 ? `${kept.join('、')} 等${clean.length}篇` : kept.join('、');
  return `${prefix}${listText}${suffix}`.slice(0, PINNED_CRAFT_REMINDER_MAX_CHARS);
}

export interface ProjectSessionRadarItem {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly sessionRole?: 'primary' | 'child' | 'fork';
  readonly messageCount: number;
  readonly updatedAt: number;
  readonly relativeUpdatedAt: string;
}
export interface ProjectSessionRadarSummary {
  readonly totalSessions: number;
  readonly otherCount: number;
  readonly otherSessions: readonly ProjectSessionRadarItem[];
}
const RADAR_STUB_CHAIN_AGENT_NAMES = new Set(['chapter-chain-dogfood', 'chapter-reextract']);
const RADAR_MAX_OTHER_SESSIONS = 5;
function isRadarSessionDeletedOnDisk(projectPath: string, sessionId: string): boolean {
  if (!sessionId || /[\\/\x00-\x1f\x7f]|\.\./.test(sessionId)) return true;
  const root = path.resolve(projectPath);
  return [WORKSPACE_DIRECTORY_NAME, LEGACY_WORKSPACE_DIRECTORY_NAME].some((dirName) =>
    existsSync(path.join(root, dirName, 'sessions', `${sessionId}.jsonl.deleted`)),
  );
}
function formatStableRelativeAge(updatedAtMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0) return '未知时间';
  const mins = Math.floor(Math.max(0, nowMs - updatedAtMs) / 60_000);
  if (mins < 5) return '刚刚';
  if (mins < 30) return '半小时内';
  if (mins < 60) return '1小时内';
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}小时前`;
  const days = Math.floor(hours / 24);
  if (days === 1) return '昨天';
  return days < 30 ? `${days}天前` : new Date(updatedAtMs).toISOString().slice(0, 10);
}
/** Pure read-only loader for realtime project session radar (zero DB creation / disk writes). */
export function loadProjectSessionRadarForLeader(
  projectPath: string,
  currentSessionId: string,
  nowMs = Date.now(),
): ProjectSessionRadarSummary | null {
  if (!projectPath || !projectPath.trim()) return null;
  try {
    const eligible = listSessions(projectPath).filter(
      (s) =>
        Boolean(s.id) &&
        s.sessionRole !== 'child' &&
        !RADAR_STUB_CHAIN_AGENT_NAMES.has(s.agentName) &&
        !isRadarSessionDeletedOnDisk(projectPath, s.id),
    );
    const others = eligible
      .filter((s) => s.id !== currentSessionId)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    if (others.length === 0) return null;
    const totalSessions = eligible.some((s) => s.id === currentSessionId)
      ? eligible.length
      : eligible.length + 1;
    return {
      totalSessions,
      otherCount: others.length,
      otherSessions: others.slice(0, RADAR_MAX_OTHER_SESSIONS).map((s) => {
        const live = getSession(s.id);
        return {
          id: s.id,
          title: (s.title || s.id).trim(),
          status: live?.status ?? s.status ?? 'idle',
          ...(s.sessionRole ? { sessionRole: s.sessionRole } : {}),
          messageCount: live ? Math.max(s.messageCount, live.messages.length) : s.messageCount,
          updatedAt: s.updatedAt,
          relativeUpdatedAt: formatStableRelativeAge(s.updatedAt, nowMs),
        };
      }),
    };
  } catch {
    return null;
  }
}

export function detectProjectHasResearchOrDeepInquiry(
  projectPath: string,
  messages: {
    toolCalls?: { id: string; name: string }[];
    toolResults?: { toolCallId: string; toolName: string; metadata?: Record<string, unknown> }[];
  }[],
  hasActiveInquiryOrBranches: boolean,
): boolean {
  if (hasActiveInquiryOrBranches) return true;
  const failed = new Set<string>();
  for (const msg of messages) {
    for (const tr of msg.toolResults ?? []) {
      if (tr.metadata?.ok === false || Boolean(tr.metadata?.error)) failed.add(tr.toolCallId);
    }
  }
  const isDeepInquiryTool = (name: string) =>
    name === 'deep_inquiry_start' || name === 'deep_inquiry_read';
  for (const msg of messages) {
    if ((msg.toolCalls ?? []).some((tc) => isDeepInquiryTool(tc.name) && !failed.has(tc.id)))
      return true;
    if (
      (msg.toolResults ?? []).some(
        (tr) => isDeepInquiryTool(tr.toolName) && !failed.has(tr.toolCallId),
      )
    )
      return true;
  }
  if (projectPath) {
    try {
      const researchDir = path.join(projectPath, 'research');
      if (existsSync(researchDir) && readdirSync(researchDir).some((n) => !n.startsWith('.')))
        return true;
    } catch {
      /* ignore unreadable research dir */
    }
  }
  return false;
}
