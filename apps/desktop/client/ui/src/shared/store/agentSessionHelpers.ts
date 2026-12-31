import type {
  BalancedAskCategory,
  ParticipationGear,
  WorkbenchState,
} from '@closure/shared-contracts';
import {
  BALANCED_ASK_CATEGORIES_DEFAULT,
  PARTICIPATION_GEAR_DEFAULT,
  TRUST_ADJUDICATION_DEFAULT,
} from '@closure/shared-contracts';
import type { AgentMessage, AgentSessionMeta, CompactSessionOutcome } from '../api/agent';
import { omitSessionRetryKey } from './agentModelRetry';
import { translate } from '../i18n/useI18n';
import { renderAgentErrorMessage } from '../utils/agentErrorDisplay';
import {
  deriveSessionBadge,
  getSessionProject,
  type AgentRunState,
  type BadgeStateInput,
} from './agentEvents';
import { normalizeProjectPathForCompare, sameProjectPath } from './projectRunBusy';
import { readTypedStorage, storage, STORAGE_KEYS, writeTypedStorage } from './storage';
import type { AgentBehaviorMode, AgentMode, DefaultWorkbenchModePreference } from './types';

export const AGENT_MODE_KEY = 'agentMode';
const VALID_MODES: AgentMode[] = ['discussion', 'execution', 'readonly', 'suggest', 'auto'];
export function readPersistedMode(): AgentMode {
  const v = storage.getString(AGENT_MODE_KEY, 'execution') as AgentMode;
  return VALID_MODES.includes(v) ? v : 'execution';
}

export const DEFAULT_WORKBENCH_MODE_KEY = 'defaultWorkbenchMode';
const VALID_DEFAULT_WORKBENCH_MODES: DefaultWorkbenchModePreference[] = [
  'remember',
  'execution',
  'discussion',
];
export function readPersistedDefaultWorkbenchMode(): DefaultWorkbenchModePreference {
  const v = storage.getString(
    DEFAULT_WORKBENCH_MODE_KEY,
    'remember',
  ) as DefaultWorkbenchModePreference;
  return VALID_DEFAULT_WORKBENCH_MODES.includes(v) ? v : 'remember';
}

/** Normalize legacy/current agent modes into the two-state workbench shield mode. */
export function normalizeWorkbenchMode(
  mode: AgentMode | string | null | undefined,
): WorkbenchState {
  if (mode === 'discussion' || mode === 'suggest' || mode === 'readonly') {
    return 'discussion';
  }
  return 'execution';
}

/** Resolve initial workbench mode for a new empty/draft session. */
export function resolveNewSessionWorkbenchMode(
  defaultPref: DefaultWorkbenchModePreference,
  lastChoice: AgentMode | string | null | undefined,
): WorkbenchState {
  if (defaultPref === 'execution') return 'execution';
  if (defaultPref === 'discussion') return 'discussion';
  return normalizeWorkbenchMode(lastChoice);
}

/** Resolve next draft mode for a project, forcing 00000 sandbox to discussion. */
export function resolveProjectDraftWorkbenchMode(
  project: unknown,
  defaultPref: DefaultWorkbenchModePreference,
): WorkbenchState {
  return isSandboxShowcaseProject(project)
    ? 'discussion'
    : resolveNewSessionWorkbenchMode(defaultPref, readPersistedMode());
}

/** Persist and compute whether changing defaultWorkbenchMode syncs the open empty draft. */
export function applyDefaultWorkbenchModePref(
  pref: DefaultWorkbenchModePreference,
  state: {
    agentSessionId: string | null;
    activeSessionRunning: boolean;
    agentMessages: ReadonlyArray<unknown>;
    currentProject: unknown;
  },
): { normalized: DefaultWorkbenchModePreference; syncMode?: WorkbenchState } {
  const normalized: DefaultWorkbenchModePreference =
    pref === 'execution' || pref === 'discussion' ? pref : 'remember';
  storage.set(DEFAULT_WORKBENCH_MODE_KEY, normalized);
  if (
    !state.agentSessionId &&
    !state.activeSessionRunning &&
    state.agentMessages.length === 0 &&
    !isSandboxShowcaseProject(state.currentProject)
  ) {
    return {
      normalized,
      syncMode: resolveNewSessionWorkbenchMode(normalized, readPersistedMode()),
    };
  }
  return { normalized };
}

export function readInitialAgentPreferences() {
  const initialDefaultWorkbenchMode = readPersistedDefaultWorkbenchMode();
  return {
    initialDefaultWorkbenchMode,
    initialMode: resolveNewSessionWorkbenchMode(initialDefaultWorkbenchMode, readPersistedMode()),
    initialBehavior: readPersistedBehavior(),
    initialCreation: readPersistedCreation(),
    initialGear: readPersistedGear(),
    initialGearCategories: readPersistedGearCategories(),
    initialTrust: readPersistedTrust(),
  };
}

function omitRecordKey<T>(rec: Record<string, T>, key: string): Record<string, T> | undefined {
  if (!(key in rec)) return undefined;
  const next = { ...rec };
  delete next[key];
  return next;
}

export function omitPerRunSessionMaps<
  T extends {
    modelFallbackNotices: Record<string, unknown>;
    modelSelectionNotices: Record<string, unknown>;
    activeModelBySession: Record<string, unknown>;
    bridgeNoticesBySession: Record<string, unknown>;
    contextUsageBySession: Record<string, unknown>;
    runOutcomeBySession: Record<string, unknown>;
    modelRetryBySession: Record<string, unknown>;
  },
>(s: T, sid: string): Partial<T> | null {
  const patch: Record<string, unknown> = {};
  for (const key of [
    'modelFallbackNotices',
    'modelSelectionNotices',
    'activeModelBySession',
    'bridgeNoticesBySession',
    'contextUsageBySession',
    'runOutcomeBySession',
  ] as const) {
    const next = omitRecordKey(s[key], sid);
    if (next) patch[key] = next;
  }
  const nextRetry = omitSessionRetryKey(
    s.modelRetryBySession as Parameters<typeof omitSessionRetryKey>[0],
    sid,
  );
  if (nextRetry) patch.modelRetryBySession = nextRetry;
  return Object.keys(patch).length > 0 ? (patch as Partial<T>) : null;
}

export function isSandboxShowcaseProject(project: unknown): boolean {
  if (!project || typeof project !== 'object') return false;
  const rec = project as { isSandboxShowcase?: boolean; projectId?: string };
  return Boolean(rec.isSandboxShowcase) || rec.projectId === '00000';
}

export const AGENT_BEHAVIOR_KEY = 'agentBehaviorMode';
const VALID_BEHAVIORS: AgentBehaviorMode[] = ['normal', 'discuss', 'plan'];
export function readPersistedBehavior(): AgentBehaviorMode {
  const v = storage.getString(AGENT_BEHAVIOR_KEY, 'normal') as AgentBehaviorMode;
  return VALID_BEHAVIORS.includes(v) ? v : 'normal';
}

export const AGENT_CREATION_KEY = 'agentCreationMode';
export function readPersistedCreation(): boolean {
  return storage.get<boolean>(AGENT_CREATION_KEY, false) === true;
}

export const AGENT_GEAR_KEY = 'agentParticipationGear';
const VALID_GEARS: ParticipationGear[] = ['smart', 'steer', 'balanced', 'hands_off'];
export function readPersistedGear(): ParticipationGear {
  const v = storage.getString(AGENT_GEAR_KEY, PARTICIPATION_GEAR_DEFAULT) as ParticipationGear;
  return VALID_GEARS.includes(v) ? v : PARTICIPATION_GEAR_DEFAULT;
}

export const AGENT_GEAR_CATEGORIES_KEY = 'agentBalancedAskCategories';
export function readPersistedGearCategories(): BalancedAskCategory[] {
  const v = storage.get<BalancedAskCategory[]>(
    AGENT_GEAR_CATEGORIES_KEY,
    BALANCED_ASK_CATEGORIES_DEFAULT,
  );
  return Array.isArray(v) && v.every((c) => BALANCED_ASK_CATEGORIES_DEFAULT.includes(c))
    ? v
    : BALANCED_ASK_CATEGORIES_DEFAULT;
}

export const AGENT_TRUST_KEY = 'agentTrustAdjudication';
export function readPersistedTrust(): boolean {
  return storage.get<boolean>(AGENT_TRUST_KEY, TRUST_ADJUDICATION_DEFAULT) === true;
}

/**
 * Options that differ from the contract defaults → the value to sync to the
 * backend session; undefined = still default, skip the IPC payload (create-session
 * only carries the gear itself). Exported for tests.
 */
export function gearOptionsIfChanged(
  categories: BalancedAskCategory[],
  trustAdjudication: boolean,
  explicitSync = false,
): { balancedAskCategories: BalancedAskCategory[]; trustAdjudication: boolean } | undefined {
  const categoriesAreDefault =
    categories.length === BALANCED_ASK_CATEGORIES_DEFAULT.length &&
    BALANCED_ASK_CATEGORIES_DEFAULT.every((c) => categories.includes(c));
  const isDefault = categoriesAreDefault && trustAdjudication === TRUST_ADJUDICATION_DEFAULT;
  if (isDefault && !explicitSync) return undefined;
  return { balancedAskCategories: categories, trustAdjudication };
}

const COMPACT_TRANSFER_OVERFLOW_RE =
  /cli-acp-input-transfer-unqualified|cli-acp-native-compaction-required|native compaction required|lcm view overflow|model request admission denied[\s\S]*?(?:exceeds window|overflow|required baseline)|exceeds(?: model)? context window/i;
const COMPACT_ABORTED_RE =
  /\b(?:manual-compaction-stopped|native-compaction-failed:(?:aborted|cancell?ed))\b|(?:this|the)\s+operation\s+was\s+aborted|\bsignal\s+is\s+aborted\b/i;

export function resolveCompactFailureToast(
  outcome: CompactSessionOutcome,
  locale: string,
): { message: string; variant: 'info' | 'warning' | 'error'; duration: number } | null {
  if (outcome.ok) return null;
  const t = (key: string, vars?: Record<string, string | number>) => translate(locale, key, vars);
  switch (outcome.reason) {
    case 'session-not-found':
      return { message: t('agent.compactSessionNotFound'), variant: 'warning', duration: 4000 };
    case 'session-running':
      return { message: t('agent.compactSessionRunning'), variant: 'warning', duration: 4000 };
    case 'project-busy':
      return { message: t('agent.compactProjectBusy'), variant: 'warning', duration: 4000 };
    case 'no-compactable-messages':
      return { message: t('agent.compactNoCompactableMessages'), variant: 'info', duration: 3500 };
    case 'native-compaction-refused':
    case 'error':
    default: {
      const raw = outcome.detail?.trim();
      if (raw) {
        if (/project-restore-in-progress/i.test(raw))
          return { message: t('agent.compactProjectBusy'), variant: 'warning', duration: 4000 };
        if (COMPACT_ABORTED_RE.test(raw))
          return { message: t('agent.compactAborted'), variant: 'info', duration: 3500 };
        if (/\bnative-manual-compaction-session-unavailable\b/i.test(raw))
          return { message: t('agent.compactSessionNotFound'), variant: 'warning', duration: 4000 };
        if (/\bnative-manual-compaction-source-stale\b/i.test(raw))
          return { message: t('agent.compactSourceChanged'), variant: 'warning', duration: 4500 };
        if (/\b(?:manual-compaction-not-wired|invalid-compaction-outcome)\b/i.test(raw))
          return {
            message: t('agent.compactServiceUnavailable'),
            variant: 'error',
            duration: 5000,
          };
        if (COMPACT_TRANSFER_OVERFLOW_RE.test(raw))
          return {
            message: t('agent.compactTransferLimitExceeded'),
            variant: 'error',
            duration: 6000,
          };
        const formatted = renderAgentErrorMessage(raw, (key) => translate(locale, key));
        return {
          message: t('agent.compactFailedWithReason', { reason: formatted }),
          variant: 'error',
          duration: 5000,
        };
      }
      return { message: t('agent.compactFailed'), variant: 'error', duration: 4000 };
    }
  }
}

export function extractWorldConstitutionPatchData(
  metadata: unknown,
): Record<string, unknown> | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const meta = metadata as Record<string, unknown>;
  const directWorldSetting =
    meta.world_setting &&
    typeof meta.world_setting === 'object' &&
    !Array.isArray(meta.world_setting)
      ? (meta.world_setting as Record<string, unknown>)
      : null;
  if (directWorldSetting) return directWorldSetting;

  const wcp =
    meta.worldConstitutionPatch &&
    typeof meta.worldConstitutionPatch === 'object' &&
    !Array.isArray(meta.worldConstitutionPatch)
      ? (meta.worldConstitutionPatch as Record<string, unknown>)
      : null;
  if (!wcp) return null;
  if (wcp.data && typeof wcp.data === 'object' && !Array.isArray(wcp.data)) {
    return wcp.data as Record<string, unknown>;
  }
  if (Array.isArray(wcp.world_constitution)) {
    return wcp;
  }
  return null;
}

export type PendingQuestionLike = {
  questionId?: string;
  nativeRecovery?: unknown;
};

export function isRecoveredPendingQuestion(question: PendingQuestionLike | undefined): boolean {
  if (!question) return false;
  if (question.nativeRecovery !== undefined) return true;
  return (
    typeof question.questionId === 'string' && question.questionId.startsWith('native-recovery:')
  );
}

export function hasOnlyRecoveredPendingQuestions(
  questions: ReadonlyArray<PendingQuestionLike> | undefined,
): boolean {
  return (
    Array.isArray(questions) &&
    questions.length > 0 &&
    questions.every((question) => isRecoveredPendingQuestion(question))
  );
}

export function isWaitingOrPausedSessionStatus(status: string | undefined | null): boolean {
  return status === 'waiting-for-question' || status === 'paused' || status === 'interrupted';
}

export function isProjectRunActive(s: {
  agentRunStates: Record<string, AgentRunState>;
  currentProject: { path?: string } | null;
  pendingQuestionsBySession?: Record<string, ReadonlyArray<PendingQuestionLike> | undefined>;
}): boolean {
  const projectPath = s.currentProject?.path;
  return Object.values(s.agentRunStates).some(
    (r) =>
      r.phase === 'running' &&
      r.sessionRole !== 'child' &&
      (r.projectPath === undefined || sameProjectPath(r.projectPath, projectPath)) &&
      !hasOnlyRecoveredPendingQuestions(s.pendingQuestionsBySession?.[r.sessionId]),
  );
}

type NativeForkView = {
  agentSessionId: string | null;
  agentMessages: AgentMessage[];
  activeSessionRunning: boolean;
  sessionSwitching: boolean;
  agentRunStates: Record<string, AgentRunState>;
  currentProject: { path?: string } | null;
  agentSessions?: Array<Pick<AgentSessionMeta, 'id' | 'projectPath'>>;
  nativeAuthorReadBySession?: Record<string, { status: 'loading' | 'ready' | 'error' } | undefined>;
} & Partial<BadgeStateInput>;

/** The native entry is a locator, not authority. The main operation revalidates ownership and the cutoff. */
export function nativeForkTarget(
  state: NativeForkView,
  displayed: AgentMessage,
):
  | { ok: true; sessionId: string; message: AgentMessage }
  | { ok: false; reason: 'busy' | 'no-anchor' } {
  const sessionId = state.agentSessionId;
  if (!sessionId || !state.currentProject?.path) return { ok: false, reason: 'no-anchor' };
  const recordedProject = getSessionProject(sessionId);
  const listedProject = state.agentSessions?.find(
    (session) => session.id === sessionId,
  )?.projectPath;
  if (
    (recordedProject && !sameProjectPath(recordedProject, state.currentProject.path)) ||
    (listedProject && !sameProjectPath(listedProject, state.currentProject.path))
  )
    return { ok: false, reason: 'no-anchor' };
  if (
    state.activeSessionRunning ||
    state.sessionSwitching ||
    deriveSessionBadge(
      {
        agentRunStates: state.agentRunStates,
        pendingToolConfirmBySession: state.pendingToolConfirmBySession ?? {},
        pendingDiffsBySession: state.pendingDiffsBySession ?? {},
        pendingPatchBySession: state.pendingPatchBySession ?? {},
        pendingQuestionsBySession: state.pendingQuestionsBySession,
      },
      sessionId,
    ) !== 'idle'
  )
    return { ok: false, reason: 'busy' };
  const matches = state.agentMessages.filter((message) => message.id === displayed.id);
  const message = matches.length === 1 ? matches[0] : undefined;
  if (
    typeof message?.nativeEntryId !== 'string' ||
    !message.nativeEntryId.trim() ||
    message.nativeEntryId !== displayed.nativeEntryId ||
    message.role !== displayed.role ||
    message.streaming === true ||
    displayed.streaming === true ||
    (message.childSource !== undefined && message.childSource.childSessionId !== sessionId) ||
    (displayed.childSource !== undefined && displayed.childSource.childSessionId !== sessionId)
  )
    return { ok: false, reason: 'no-anchor' };
  return { ok: true, sessionId, message };
}

const SESSION_TITLE_OVERRIDES_STORAGE_KEY = STORAGE_KEYS.agentSessionTitles;

function normalizeSessionTitleProjectKey(projectPath: string | undefined): string {
  return normalizeProjectPathForCompare(projectPath ?? '');
}

function readAllSessionTitleOverrides(): Record<string, Record<string, string>> {
  try {
    const raw = readTypedStorage(SESSION_TITLE_OVERRIDES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, Record<string, string>>)
      : {};
  } catch {
    return {};
  }
}

function readSessionTitleOverrides(projectPath: string | undefined): Record<string, string> {
  const key = normalizeSessionTitleProjectKey(projectPath);
  if (!key) return {};
  const all = readAllSessionTitleOverrides();
  const bucket = all[key];
  return bucket && typeof bucket === 'object' ? bucket : {};
}

export function writeSessionTitleOverride(
  projectPath: string | undefined,
  sessionId: string,
  title: string | null,
): void {
  const key = normalizeSessionTitleProjectKey(projectPath);
  if (!key || !sessionId) return;
  try {
    const all = readAllSessionTitleOverrides();
    const bucket = { ...(all[key] ?? {}) };
    if (title === null) {
      delete bucket[sessionId];
    } else {
      bucket[sessionId] = title;
    }
    if (Object.keys(bucket).length === 0) {
      delete all[key];
    } else {
      all[key] = bucket;
    }
    writeTypedStorage(SESSION_TITLE_OVERRIDES_STORAGE_KEY, JSON.stringify(all));
  } catch {
    /* ignore storage quota / private mode errors */
  }
}

export function applySessionTitleOverrides(
  projectPath: string | undefined,
  sessions: AgentSessionMeta[],
): AgentSessionMeta[] {
  const overrides = readSessionTitleOverrides(projectPath);
  if (Object.keys(overrides).length === 0) return sessions;
  return sessions.map((sess) => {
    // Authoritative main-process persisted titles (manual or auto) always win over legacy localStorage cache.
    if (sess.titleSource === 'manual' || sess.titleSource === 'auto') return sess;
    const customTitle = overrides[sess.id];
    return typeof customTitle === 'string' && customTitle.trim().length > 0
      ? { ...sess, title: customTitle }
      : sess;
  });
}

type ChainSnap = { runId?: string; status?: string; updatedAt?: number };
type SnapMap<T> = Record<string, T> | undefined;
const isTermChain = (s?: string) => s === 'error' || s === 'aborted' || s === 'interrupted';
export function isPreTurnStaleChainRun(run?: ChainSnap, snap?: ChainSnap): boolean {
  if (!run || !snap || !isTermChain(run.status)) return false;
  if (run === snap) return true;
  return (
    run.runId !== undefined &&
    run.runId === snap.runId &&
    run.status === snap.status &&
    run.updatedAt === snap.updatedAt
  );
}
export function capturePreTurnStaleChain<T extends ChainSnap>(
  chains: SnapMap<T>,
  map: SnapMap<T>,
  sid: string,
): SnapMap<T> {
  const cur = chains?.[sid];
  const base = map ?? {};
  if (cur && isTermChain(cur.status)) return base[sid] === cur ? map : { ...base, [sid]: cur };
  return sid in base ? omitRecordKey(base, sid) : map;
}
export function clearPreTurnStaleChain<T>(map: SnapMap<T>, sid: string): SnapMap<T> {
  return map && sid in map ? omitRecordKey(map, sid) : map;
}
