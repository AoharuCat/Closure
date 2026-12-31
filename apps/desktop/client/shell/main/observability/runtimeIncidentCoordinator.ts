import {
  MAX_AUTO_RESUME_ATTEMPTS,
  type RuntimeIncidentActionKind,
  type RuntimeIncidentCardPayload,
  type RuntimeIncidentCategory,
  type RuntimeIncidentInput,
  type RuntimeIncidentRecord,
  type RuntimeIncidentSubsystem,
  type RuntimeIncidentTier,
} from '@closure/shared-contracts';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  classifyProviderFailureCategory,
  registerRuntimeIncidentListener,
} from '@closure/shell-core/observability/incidentSink';
import {
  RuntimeIncidentInbox,
  assertSafeIncidentPayload,
  getRuntimeIncidentInbox,
  normalizeIncidentProjectKey,
  sanitizeIncidentFields,
} from './runtimeIncidentInbox';

export type RuntimeIncidentPermissionMode =
  'readonly' | 'discussion' | 'suggest' | 'execution' | 'auto';
export type RuntimeIncidentActionTaken =
  | 'suppressed'
  | 'auto-resumed'
  | 'woke-leader'
  | 'queued-for-session-state'
  | 'surfaced-local-card';

export interface RuntimeIncidentAutoResumeResult {
  readonly ok: boolean;
  readonly stillRunning?: boolean;
  readonly exhausted?: boolean;
  readonly forbidden?: boolean;
  readonly error?: string;
  readonly errorCategory?: RuntimeIncidentCategory;
}
export type RuntimeIncidentAutoResumeHandler = (
  record: RuntimeIncidentRecord,
  input: RuntimeIncidentInput,
) => Promise<RuntimeIncidentAutoResumeResult> | RuntimeIncidentAutoResumeResult;

export interface RuntimeIncidentWakeLeaderRequest {
  readonly projectPath?: string;
  readonly sessionId?: string;
  readonly incidents: readonly RuntimeIncidentRecord[];
  readonly prompt: string;
  readonly reason: 'auto-resume-started' | 'incident-report';
}
export interface RuntimeIncidentWakeLeaderResult {
  readonly delivered: boolean;
  readonly queued?: boolean;
  readonly busy?: boolean;
  readonly failed?: boolean;
  readonly error?: string;
  readonly errorCategory?: RuntimeIncidentCategory;
}

type SessionFn<T> = (projectPath: string | undefined, sessionId: string | undefined) => T;
type HandlerMap = Partial<Record<RuntimeIncidentSubsystem, RuntimeIncidentAutoResumeHandler>>;
type WakeFn = (
  req: RuntimeIncidentWakeLeaderRequest,
) => Promise<RuntimeIncidentWakeLeaderResult> | RuntimeIncidentWakeLeaderResult;

export interface RuntimeIncidentCoordinatorHooks {
  readonly inbox?: RuntimeIncidentInbox;
  readonly isShowcaseSandbox?: (projectPath?: string) => boolean;
  readonly resolveAllowAdult?: (projectPath?: string) => boolean;
  readonly resolveSessionPermissionMode?: SessionFn<RuntimeIncidentPermissionMode | undefined>;
  readonly isLeaderBusy?: SessionFn<boolean>;
  readonly wakeLeader?: WakeFn;
  readonly emitLocalIncidentCard?: (card: RuntimeIncidentCardPayload) => void;
  readonly autoResumeHandlers?: HandlerMap;
  readonly now?: () => number;
}

export interface RuntimeIncidentDispatchResult {
  readonly suppressed: boolean;
  readonly deduplicated: boolean;
  readonly effectiveTier?: RuntimeIncidentTier;
  readonly actionTaken: RuntimeIncidentActionTaken;
  readonly record?: RuntimeIncidentRecord;
  readonly localCard?: RuntimeIncidentCardPayload;
  readonly autoResumeResult?: RuntimeIncidentAutoResumeResult;
  readonly wakeResult?: RuntimeIncidentWakeLeaderResult;
}

const HARD_D_PROVIDER = new Set(
  'auth,quota,credits-exhausted,account-disabled,verification-required,network'.split(','),
);
const HARD_D_CATS = new Set([...HARD_D_PROVIDER, 'sandbox']);
const NEVER_RETRY = new Set(
  'image-studio,chapter-chain-resume,decon,document-parse,storage,safe-delete,git,deep-inquiry-branch,cocreation'.split(
    ',',
  ),
);
const PASSIVE_C = new Set(
  'vector-index,reranker,web-search,backup,methodology,hindsight,tavern-sandbox'.split(','),
);
const A_SUBS = new Set('deep-inquiry,chapter-chain,bg-agent'.split(','));
const FATAL_RE =
  /(?:cli-acp-credits-exhausted|cli-acp-quota-reached|cli-acp-account-disabled|cli-acp-verification-required|SHOWCASE_SANDBOX_READONLY_ERROR)/i;

const isReadOnly = (m?: RuntimeIncidentPermissionMode) => m === 'readonly' || m === 'discussion';
const tryBool = (fn: () => boolean) => {
  try {
    return fn();
  } catch {
    return false;
  }
};
const defaultSandbox = (p?: string) =>
  tryBool(() => Boolean(p?.trim() && isShowcaseSandboxTarget({ projectPath: p })));
const defaultAllowAdult = (p?: string) =>
  tryBool(() => Boolean(p?.trim() && resolveProjectEffectiveRatingTrack(p).allowAdult));

export function inferIncidentActions(
  input: Pick<RuntimeIncidentInput, 'subsystem' | 'category' | 'actions'>,
): RuntimeIncidentActionKind[] {
  if (input.actions && input.actions.length > 0) return [...input.actions];
  if (input.category === 'sandbox' || input.subsystem === 'sandbox') return ['dismiss'];
  const primary: RuntimeIncidentActionKind =
    input.subsystem === 'deep-inquiry' || input.subsystem === 'deep-inquiry-branch'
      ? 'resume_deep_inquiry'
      : input.subsystem === 'chapter-chain' || input.subsystem === 'chapter-chain-resume'
        ? 'resume_chapter_chain'
        : input.subsystem === 'decon'
          ? 'resume_decon'
          : input.subsystem === 'bg-agent'
            ? ('resume_bg_task' as RuntimeIncidentActionKind)
            : 'retry_manual';
  if (input.category === 'network') return [primary, 'open_network_settings', 'dismiss'];
  if (HARD_D_PROVIDER.has(input.category) || input.category === 'provider')
    return [primary, 'open_model_settings', 'dismiss'];
  return [primary, 'dismiss'];
}

export function resolveBaseIncidentTier(
  input: RuntimeIncidentInput,
  circuitOpen: boolean,
): RuntimeIncidentTier {
  if (
    HARD_D_CATS.has(input.category) ||
    input.subsystem === 'dialogue' ||
    input.subsystem === 'sandbox' ||
    FATAL_RE.test(`${input.errorCode ?? ''} ${input.errorMessage ?? ''}`) ||
    (input.subsystem === 'provider' && (circuitOpen || input.tier === 'D'))
  )
    return 'D';
  if (PASSIVE_C.has(input.subsystem)) return 'C';
  if (input.subsystem === 'atlas') return input.category === 'conflict' ? 'B' : 'C';
  if (input.subsystem === 'council') return input.tier === 'B' ? 'B' : 'C';
  if (input.subsystem === 'tool-gateway')
    return input.tier === 'D' || input.tier === 'B' ? input.tier : 'C';
  if (NEVER_RETRY.has(input.subsystem)) return 'B';
  if (A_SUBS.has(input.subsystem)) {
    if (input.persistedOutput === true) return 'B';
    return input.subsystem === 'chapter-chain'
      ? input.recoverable === true
        ? 'A'
        : 'B'
      : input.recoverable === false
        ? 'B'
        : 'A';
  }
  return input.tier ?? 'B';
}

function buildWakePrompt(
  r: RuntimeIncidentRecord,
  reason: 'auto-resume-started' | 'incident-report',
): string {
  const prog = r.artifactProgress ? `\n已保存进度：${r.artifactProgress}` : '';
  const ref = r.runId ? `\n关联运行 ID：${r.runId}` : r.taskId ? `\n关联任务 ID：${r.taskId}` : '';
  if (reason === 'auto-resume-started') {
    return `[系统异常简报 · 已自动触发第 1 次断点续跑 | ${r.subsystem}]\n标题：${r.title}\n原因：${r.summary}${prog}${ref}\n请简明告知作者异常原因与当前自动续跑状态（若再次失败将停止自动重试并等待作者确认）。`;
  }
  const note =
    r.autoResumeState === 'exhausted'
      ? '注意：系统已达自动续跑上限（1 次），已熔断停止自动重试，请向作者汇报原因与建议动作。'
      : r.subsystem === 'image-studio'
        ? '注意：生图任务严禁自动重试（防止重复扣费），请向作者说明状态并由作者决定后续操作。'
        : '请简明向作者汇报本次异常、已保存进度与下一步可选动作（严禁擅自重试破坏性或计费任务）。';
  return `[系统异常简报 · ${r.tier} 档 | ${r.subsystem}]\n标题：${r.title}\n详情：${r.summary}${prog}${ref}\n${note}`;
}

function buildLocalCard(
  r: RuntimeIncidentRecord,
  allowAdult: boolean,
  tier: RuntimeIncidentTier,
): RuntimeIncidentCardPayload {
  const clean = sanitizeIncidentFields(
    r,
    !allowAdult,
    '任务执行异常，请检查模型配置或稍后手动恢复。',
  );
  const actions = r.actions.length > 0 ? [...r.actions] : inferIncidentActions(r);
  const base = {
    incidentId: r.incidentId,
    subsystem: r.subsystem,
    tier,
    severity: r.severity,
    category: r.category,
    occurrences: r.occurrences,
    autoResumeState: r.autoResumeState,
    actions,
    createdAtMs: r.lastSeenAtMs,
  };
  const card: RuntimeIncidentCardPayload = { ...base, ...clean };
  if (r.projectPath) card.projectPath = r.projectPath;
  if (r.sessionId) card.sessionId = r.sessionId;
  if (r.runId) card.runId = r.runId;
  if (r.taskId) card.taskId = r.taskId;
  if (r.errorCode) card.errorCode = r.errorCode;
  if (assertSafeIncidentPayload(card)) return card;
  return {
    ...base,
    title: '运行时任务异常',
    summary: '检测到敏感字段已自动脱敏，请在设置或日志中排查后手动重试。',
    actions: inferIncidentActions(r),
  };
}

const mkRes = (
  actionTaken: RuntimeIncidentActionTaken,
  deduplicated: boolean,
  extra: Partial<RuntimeIncidentDispatchResult> = {},
): RuntimeIncidentDispatchResult => ({
  suppressed: actionTaken === 'suppressed',
  deduplicated,
  actionTaken,
  ...extra,
});

export class RuntimeIncidentCoordinator {
  private readonly inbox: RuntimeIncidentInbox;
  private hooks: RuntimeIncidentCoordinatorHooks;
  private readonly handlers = new Map<RuntimeIncidentSubsystem, RuntimeIncidentAutoResumeHandler>();
  private readonly attempts = new Map<string, number>();
  private readonly inFlight = new Set<string>();
  private unsub?: () => void;

  constructor(hooks: RuntimeIncidentCoordinatorHooks = {}) {
    this.inbox = hooks.inbox ?? getRuntimeIncidentInbox();
    this.hooks = { ...hooks };
    this.applyHandlers(hooks.autoResumeHandlers);
  }
  private applyHandlers(map?: HandlerMap): void {
    for (const [sub, fn] of Object.entries(map ?? {}))
      if (fn) this.handlers.set(sub as RuntimeIncidentSubsystem, fn);
  }
  getInbox = () => this.inbox;
  setHooks(patch: Partial<RuntimeIncidentCoordinatorHooks>): void {
    this.hooks = { ...this.hooks, ...patch };
    this.applyHandlers(patch.autoResumeHandlers);
  }
  registerAutoResumeHandler(
    sub: RuntimeIncidentSubsystem,
    fn: RuntimeIncidentAutoResumeHandler,
  ): () => void {
    this.handlers.set(sub, fn);
    return () => {
      if (this.handlers.get(sub) === fn) this.handlers.delete(sub);
    };
  }
  resetAutoResumeCount(
    projectPath: string | undefined,
    sub: RuntimeIncidentSubsystem,
    targetId: string,
  ): void {
    this.attempts.delete(`${normalizeIncidentProjectKey(projectPath)}|${sub}|${targetId}`);
    this.inbox.resetRunAutoResumeCount(projectPath, sub, targetId);
  }
  start(): () => void {
    this.stop();
    this.unsub = registerRuntimeIncidentListener((input) => void this.handleIncident(input));
    return () => this.stop();
  }
  stop(): void {
    this.unsub?.();
    this.unsub = undefined;
  }

  async handleIncident(input: RuntimeIncidentInput): Promise<RuntimeIncidentDispatchResult> {
    const nowMs = input.createdAtMs ?? this.hooks.now?.() ?? Date.now();
    if (HARD_D_PROVIDER.has(input.category)) {
      this.inbox.recordProviderOutcome({
        success: false,
        errorKind: input.category,
        errorMessage: input.errorMessage ?? input.errorCode,
        internalCompactionHandoff: input.internalCompactionHandoff,
        timestampMs: nowMs,
      });
    }
    const sandbox = (this.hooks.isShowcaseSandbox ?? defaultSandbox)(input.projectPath);
    const allowAdult = (this.hooks.resolveAllowAdult ?? defaultAllowAdult)(input.projectPath);
    const mode = this.hooks.resolveSessionPermissionMode?.(input.projectPath, input.sessionId);
    const circuitOpen = this.inbox.isProviderCircuitOpen(nowMs);
    const tier = resolveBaseIncidentTier(input, circuitOpen);

    const { record, deduplicated, suppressed } = this.inbox.recordIncident(
      input,
      tier,
      inferIncidentActions(input),
    );
    if (suppressed || !record) return mkRes('suppressed', false);
    if (tier === 'C')
      return mkRes('queued-for-session-state', deduplicated, { effectiveTier: 'C', record });

    if (tier === 'D' || sandbox || isReadOnly(mode) || circuitOpen) {
      const rec =
        tier === 'A' && (sandbox || isReadOnly(mode))
          ? (this.inbox.markIncidentAutoResume(
              record.projectPath,
              record.incidentId,
              'forbidden',
              record.autoResumeCount,
            ) ?? record)
          : record;
      return this.surfaceCard(rec, allowAdult, deduplicated, 'D');
    }
    return tier === 'A'
      ? this.handleTierA(input, record, allowAdult, deduplicated)
      : this.wakeLeader(record, 'incident-report', allowAdult, deduplicated);
  }

  private async handleTierA(
    input: RuntimeIncidentInput,
    rec: RuntimeIncidentRecord,
    allowAdult: boolean,
    dedup: boolean,
  ): Promise<RuntimeIncidentDispatchResult> {
    const target = input.runId ?? input.taskId ?? rec.dedupeKey;
    const key = `${normalizeIncidentProjectKey(input.projectPath)}|${input.subsystem}|${target}`;
    const prior = Math.max(
      input.autoResumeCount ?? 0,
      rec.autoResumeCount,
      this.attempts.get(key) ?? 0,
    );
    const handler = this.handlers.get(input.subsystem);
    const mark = (s: RuntimeIncidentRecord['autoResumeState'], n: number) =>
      this.inbox.markIncidentAutoResume(rec.projectPath, rec.incidentId, s, n) ?? rec;

    if (!handler || prior >= MAX_AUTO_RESUME_ATTEMPTS || this.inFlight.has(key)) {
      const st = prior >= MAX_AUTO_RESUME_ATTEMPTS ? 'exhausted' : 'none';
      return this.wakeLeader(mark(st, prior), 'incident-report', allowAdult, dedup);
    }
    const next = prior + 1;
    this.attempts.set(key, next);
    this.inFlight.add(key);
    const retrying = mark('retrying', next);
    let autoRes: RuntimeIncidentAutoResumeResult;
    try {
      autoRes = await handler(retrying, input);
    } catch (err) {
      autoRes = { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      this.inFlight.delete(key);
    }

    if (autoRes.ok) {
      const updated = mark(autoRes.stillRunning === false ? 'succeeded' : 'retrying', next);
      const wake = await this.wakeLeader(updated, 'auto-resume-started', allowAdult, dedup);
      const actionTaken =
        wake.actionTaken === 'surfaced-local-card' ? 'surfaced-local-card' : 'auto-resumed';
      return {
        ...wake,
        effectiveTier: wake.effectiveTier === 'D' ? 'D' : 'A',
        actionTaken,
        autoResumeResult: autoRes,
      };
    }
    const failedRec = mark(autoRes.forbidden ? 'forbidden' : 'exhausted', next);
    const follow =
      autoRes.errorCategory && HARD_D_CATS.has(autoRes.errorCategory)
        ? this.surfaceCard(failedRec, allowAdult, dedup, 'D')
        : await this.wakeLeader(failedRec, 'incident-report', allowAdult, dedup);
    return { ...follow, autoResumeResult: autoRes };
  }

  private async wakeLeader(
    rec: RuntimeIncidentRecord,
    reason: 'auto-resume-started' | 'incident-report',
    allowAdult: boolean,
    dedup: boolean,
  ): Promise<RuntimeIncidentDispatchResult> {
    const nowMs = this.hooks.now?.() ?? Date.now();
    if (this.inbox.isProviderCircuitOpen(nowMs))
      return this.surfaceCard(rec, allowAdult, dedup, 'D');
    const busy = this.hooks.isLeaderBusy?.(rec.projectPath, rec.sessionId);
    if ((rec.adultRestricted && !allowAdult) || busy || !this.hooks.wakeLeader) {
      return mkRes('queued-for-session-state', dedup, { effectiveTier: 'B', record: rec });
    }
    let wakeResult: RuntimeIncidentWakeLeaderResult;
    try {
      wakeResult = await this.hooks.wakeLeader({
        projectPath: rec.projectPath,
        sessionId: rec.sessionId,
        incidents: [rec],
        prompt: buildWakePrompt(rec, reason),
        reason,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errCat = classifyProviderFailureCategory(undefined, msg) ?? 'provider';
      wakeResult = { delivered: false, failed: true, error: msg, errorCategory: errCat };
    }
    if (wakeResult.delivered) {
      this.inbox.markIncidentsReported(rec.projectPath, [rec.incidentId]);
      return mkRes('woke-leader', dedup, {
        effectiveTier: 'B',
        record: { ...rec, status: 'reported' },
        wakeResult,
      });
    }
    if (wakeResult.queued || wakeResult.busy) {
      return mkRes('queued-for-session-state', dedup, {
        effectiveTier: 'B',
        record: rec,
        wakeResult,
      });
    }
    if (wakeResult.failed || wakeResult.error) {
      this.inbox.recordProviderOutcome({
        success: false,
        errorKind: wakeResult.errorCategory ?? 'server',
        errorMessage: wakeResult.error,
        timestampMs: nowMs,
      });
      return { ...this.surfaceCard(rec, allowAdult, dedup, 'D'), wakeResult };
    }
    return mkRes('queued-for-session-state', dedup, {
      effectiveTier: 'B',
      record: rec,
      wakeResult,
    });
  }

  private surfaceCard(
    rec: RuntimeIncidentRecord,
    allowAdult: boolean,
    dedup: boolean,
    tier: RuntimeIncidentTier,
  ): RuntimeIncidentDispatchResult {
    if (rec.adultRestricted && !allowAdult)
      return mkRes('suppressed', dedup, { effectiveTier: tier });
    const card = buildLocalCard(rec, allowAdult, tier);
    this.inbox.markIncidentsSurfacedLocally(rec.projectPath, [rec.incidentId]);
    try {
      this.hooks.emitLocalIncidentCard?.(card);
    } catch {
      /* isolate UI sink */
    }
    return mkRes('surfaced-local-card', dedup, {
      effectiveTier: tier,
      record: { ...rec, status: 'surfaced_locally', tier },
      localCard: card,
    });
  }
}

let sharedCoordinator: RuntimeIncidentCoordinator | undefined;
export const createRuntimeIncidentCoordinator = (hooks?: RuntimeIncidentCoordinatorHooks) =>
  new RuntimeIncidentCoordinator(hooks);
export const getSharedRuntimeIncidentCoordinator = (): RuntimeIncidentCoordinator =>
  (sharedCoordinator ??= new RuntimeIncidentCoordinator({ inbox: getRuntimeIncidentInbox() }));
export function installRuntimeIncidentCoordinator(
  hooks?: RuntimeIncidentCoordinatorHooks,
): () => void {
  const c = getSharedRuntimeIncidentCoordinator();
  if (hooks) c.setHooks(hooks);
  return c.start();
}
