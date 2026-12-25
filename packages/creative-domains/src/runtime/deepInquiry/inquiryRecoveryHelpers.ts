import { existsSync } from 'node:fs';
import {
  DEEP_INQUIRY_BRANCH_PREFIX,
  MAX_AUTO_RESUME_ATTEMPTS,
  type EffectiveRatingTrack,
  type InquirySisterCardView,
  type RuntimeIncidentActionKind,
  type RuntimeIncidentCategory,
} from '@closure/shared-contracts';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  classifyProviderFailureCategory,
  emitRuntimeIncident,
} from '@closure/shell-core/observability/incidentSink';
import type { ShadowWorkspaceRegistration } from './branchShadowWorkspace';
import type { DeepInquirySqliteStore, StoredInquiryRunConfig } from './sqliteStore';

const NON_RECOVERABLE_ERROR_RE =
  /(?:SHOWCASE_SANDBOX_READONLY_ERROR|author-cancelled|author-stopped|author-paused|unauthorized|invalid[\s_-]*api[\s_-]*key|401\b|403\b|forbidden|cli-acp-credits-exhausted|cli-acp-quota-reached|cli-acp-account-disabled|cli-acp-verification-required|insufficient[\s_-]*quota|quota[\s_-]*exceeded|billing[\s_-]*hard[\s_-]*limit)/i;

const NETWORK_ERROR_RE =
  /(?:econnrefused|econnreset|enotfound|etimedout|enetunreach|fetch\s+failed|network\s+error|socket\s+hang\s+up|offline)/i;

const AUTH_ERROR_RE = /(?:unauthorized|invalid[\s_-]*api[\s_-]*key|authentication|401\b|403\b)/i;

export interface DeepInquiryResumeBranchDeps {
  readonly assertCanAutoResume?: (projectRoot: string) => void;
  readonly resolveEffectiveRatingTrack: (projectRoot: string) => EffectiveRatingTrack;
  readonly resolveShadowWorkspaceContext: (dirPath: string) => ShadowWorkspaceRegistration | null;
  readonly rehydrateShadowWorkspaceRegistration?: (
    reg: ShadowWorkspaceRegistration,
  ) => ShadowWorkspaceRegistration | null;
  readonly cleanupShadowBranchWorkspace: (params: {
    mainProjectPath: string;
    runId: string;
    shadowWorkspacePath?: string;
  }) => Promise<void>;
  readonly createShadowBranchWorkspace: (params: {
    mainProjectPath: string;
    runId: string;
    effectiveRatingTrack: EffectiveRatingTrack;
  }) => Promise<ShadowWorkspaceRegistration>;
}

export function classifyDeepInquiryErrorCategory(errMessage: string): RuntimeIncidentCategory {
  if (/SHOWCASE_SANDBOX_READONLY_ERROR/i.test(errMessage)) return 'sandbox';
  const providerCat = classifyProviderFailureCategory(undefined, errMessage, false);
  if (providerCat && providerCat !== 'provider') return providerCat;
  if (AUTH_ERROR_RE.test(errMessage)) return 'auth';
  if (NETWORK_ERROR_RE.test(errMessage)) return 'network';
  if (/timeout|timed\s+out/i.test(errMessage)) return 'timeout';
  return 'task_failed';
}

export function isRecoverableDeepInquiryError(errMessage: string): boolean {
  if (!errMessage.trim()) return true;
  if (NON_RECOVERABLE_ERROR_RE.test(errMessage)) return false;
  const cat = classifyDeepInquiryErrorCategory(errMessage);
  return (
    cat !== 'auth' &&
    cat !== 'quota' &&
    cat !== 'credits-exhausted' &&
    cat !== 'account-disabled' &&
    cat !== 'verification-required' &&
    cat !== 'sandbox'
  );
}

export function shouldPreserveShadowWorkspaceOnError(params: {
  store: DeepInquirySqliteStore;
  runId: string;
  errMessage: string;
}): boolean {
  const { store, runId, errMessage } = params;
  const meta = store.getRunBranchMetadata(runId);
  if (!meta || meta.workspaceMode !== 'branch_workspace') return false;
  if (meta.mergeStatus === 'merged' || meta.mergeStatus === 'discarded') return false;
  if (meta.commitCount > 0) return true;
  if (classifyDeepInquiryErrorCategory(errMessage) === 'network') return true;
  if (!isRecoverableDeepInquiryError(errMessage)) return false;
  const autoCount = store.getRunConfig(runId)?.autoResumeCount ?? 0;
  return autoCount < MAX_AUTO_RESUME_ATTEMPTS;
}

export function reportDeepInquiryFailureIncident(params: {
  projectRoot: string;
  runId: string;
  store: DeepInquirySqliteStore;
  errMessage: string;
  persistedOutput?: boolean;
}): void {
  const { projectRoot, runId, store, errMessage, persistedOutput } = params;
  const summary = store.getRunSummary(runId);
  const config = store.getRunConfig(runId);
  const cards = store.listCards(runId);
  const nodes = store.listNodes(runId);
  const completedCards = cards.filter((c) => c.status === 'completed').length;
  const artifactProgress =
    cards.length > 0
      ? `已封存 ${completedCards}/${cards.length} 张卡片`
      : nodes.length > 0
        ? `已生成 ${nodes.length} 个推演节点`
        : undefined;
  const category = classifyDeepInquiryErrorCategory(errMessage);
  const recoverable = isRecoverableDeepInquiryError(errMessage);
  const sessionId = config?.sourceSessionId ?? summary?.sourceSessionId;
  const actions: RuntimeIncidentActionKind[] | undefined =
    category === 'sandbox'
      ? ['dismiss']
      : category === 'network'
        ? ['resume_deep_inquiry', 'open_network_settings', 'dismiss']
        : recoverable
          ? ['resume_deep_inquiry', 'dismiss']
          : undefined;

  emitRuntimeIncident({
    projectPath: projectRoot,
    ...(sessionId ? { sessionId } : {}),
    subsystem: 'deep-inquiry',
    category,
    ...(category === 'network' ? { tier: 'D' as const } : {}),
    title: summary?.title ? `深度推演失败：${summary.title}` : '深度推演执行失败',
    summary: errMessage.trim().slice(0, 400) || '深度推演图循环异常中断',
    errorMessage: errMessage.trim().slice(0, 600),
    runId,
    ...(artifactProgress ? { artifactProgress } : {}),
    ...(persistedOutput !== undefined ? { persistedOutput } : {}),
    recoverable,
    autoResumeCount: config?.autoResumeCount ?? 0,
    actions,
  });
}

const HARD_PROVIDER_CATS = new Set<RuntimeIncidentCategory>([
  'auth',
  'quota',
  'credits-exhausted',
  'account-disabled',
  'verification-required',
  'network',
]);

export function reportDeepInquiryBranchWriterFailure(params: {
  projectRoot: string;
  runId: string;
  store: DeepInquirySqliteStore;
  config: StoredInquiryRunConfig;
  error?: string;
}): boolean {
  const { projectRoot, runId, store, config, error } = params;
  const summary = store.getRunSummary(runId);
  const sessionId = config.sourceSessionId ?? summary?.sourceSessionId;
  const errText = error?.trim() || 'writer failed';
  const category = classifyDeepInquiryErrorCategory(errText);
  const isNetwork = category === 'network';
  const isHardProvider = HARD_PROVIDER_CATS.has(category);
  emitRuntimeIncident({
    projectPath: projectRoot,
    ...(sessionId ? { sessionId } : {}),
    subsystem: 'deep-inquiry-branch',
    category,
    tier: isHardProvider ? 'D' : 'B',
    title: summary?.title
      ? isNetwork
        ? `影子分支写手因网络/地区受限暂停：${summary.title}`
        : `影子分支写手失败已回退：${summary.title}`
      : isNetwork
        ? '影子分支写手因网络/地区受限暂停'
        : '影子分支写手失败已回退',
    summary: isNetwork
      ? `影子分支自动落盘因网络/地区受限中断（${errText}），已保留影子分支与推演报告，切换代理节点后可一键继续。`
      : `影子分支自动落盘未成功（${errText}），已保留推演报告并回退标准候选流程。`,
    errorMessage: errText.slice(0, 600),
    runId,
    recoverable: isNetwork,
    actions: isNetwork
      ? ['resume_deep_inquiry', 'open_network_settings', 'dismiss']
      : isHardProvider
        ? ['resume_deep_inquiry', 'open_model_settings', 'dismiss']
        : ['dismiss'],
  });
  return isNetwork;
}

export function reportDeepInquiryPartialRunFailure(
  ctx: {
    readonly projectRoot: string;
    readonly runId: string;
    readonly store: DeepInquirySqliteStore;
    readonly deferTerminalCompletionForBranch?: boolean;
    readonly releaseActiveController: () => void;
  },
  failedNodes: ReadonlyArray<{ readonly errorReason?: string }>,
  flags?: { budgetExhausted?: boolean; stallTriggered?: boolean; finalStatus?: string },
): string {
  if (flags?.finalStatus === 'partial' && failedNodes.length > 0) {
    if (!ctx.deferTerminalCompletionForBranch) ctx.releaseActiveController();
    const errMessage =
      failedNodes.map((n) => n.errorReason).find(Boolean) ||
      `${failedNodes.length} 个推演节点执行失败`;
    reportDeepInquiryFailureIncident({
      projectRoot: ctx.projectRoot,
      runId: ctx.runId,
      store: ctx.store,
      errMessage,
      persistedOutput: true,
    });
  }
  return [
    flags?.budgetExhausted && '触及动态租约软预算上限',
    flags?.stallTriggered && '检测到连续无进展早停保护',
    failedNodes.length > 0 && `${failedNodes.length} 个节点执行失败`,
  ]
    .filter(Boolean)
    .join('、');
}

export function reportDeepReadingModelFailureIfHard(
  projectRoot: string,
  sessionId: string,
  title: string | undefined,
  err: unknown,
): string {
  const errMessage = err instanceof Error ? err.message : String(err);
  const category = classifyProviderFailureCategory(undefined, errMessage, false);
  if (!category || !HARD_PROVIDER_CATS.has(category)) return errMessage;
  const isNetwork = category === 'network';
  emitRuntimeIncident({
    projectPath: projectRoot,
    subsystem: 'provider',
    category,
    tier: 'D',
    runId: sessionId,
    title: title ? `深度共读模型请求失败：${title}` : '深度共读模型请求失败',
    summary: errMessage.trim().slice(0, 400) || '深度共读模型请求异常',
    errorMessage: errMessage.trim().slice(0, 600),
    recoverable: isNetwork,
    actions: isNetwork ? ['open_network_settings', 'dismiss'] : ['open_model_settings', 'dismiss'],
  });
  return errMessage;
}

export const NON_RECOVERABLE_INTERRUPTED_CARD_REASONS: ReadonlySet<string> = new Set([
  'author-cancelled',
  'reframed-by-author-ruling',
  'cancelled-by-plan-change',
  'branch-pruned',
  'pruned-by-plan-change',
]);

export function isNonRecoverableInterruptedCardReason(errorReason: string | undefined): boolean {
  const normalized = errorReason?.trim().toLowerCase();
  if (!normalized) return false;
  return NON_RECOVERABLE_INTERRUPTED_CARD_REASONS.has(normalized);
}

export function isCardRecoverableOnResume(card: InquirySisterCardView): boolean {
  if (card.status === 'error' || card.status === 'running' || card.status === 'retrying') {
    return true;
  }
  if (card.status === 'interrupted') {
    return !isNonRecoverableInterruptedCardReason(card.errorReason);
  }
  return false;
}

export async function ensureShadowWorkspaceReadyForResume(params: {
  projectRoot: string;
  runId: string;
  store: DeepInquirySqliteStore;
  deps: DeepInquiryResumeBranchDeps;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { projectRoot, runId, store, deps } = params;
  const meta = store.getRunBranchMetadata(runId);
  if (!meta || meta.workspaceMode !== 'branch_workspace') return { ok: true };
  if (meta.mergeStatus === 'merged' || meta.mergeStatus === 'discarded') return { ok: true };

  const existingPath = meta.shadowWorkspacePath;
  if (existingPath && existsSync(existingPath)) {
    let reg = deps.resolveShadowWorkspaceContext(existingPath);
    if (!reg && deps.rehydrateShadowWorkspaceRegistration) {
      const summary = store.getRunSummary(runId);
      reg = deps.rehydrateShadowWorkspaceRegistration({
        shadowWorkspacePath: existingPath,
        mainProjectPath: projectRoot,
        parentProjectId: '',
        runId,
        branchName: meta.branchName ?? `${DEEP_INQUIRY_BRANCH_PREFIX}${runId}`,
        effectiveRatingTrack: summary?.ratingTrack ?? deps.resolveEffectiveRatingTrack(projectRoot),
        baseCommitOid: meta.baseCommitOid ?? 'unknown',
        headCommitOid: meta.headCommitOid ?? meta.baseCommitOid ?? 'unknown',
        materialsSourcePath: null,
        createdAt: new Date(summary?.createdAtMs ?? Date.now()).toISOString(),
      });
    }
    if (reg !== null) {
      if (meta.mergeStatus !== 'active') {
        store.updateRunBranchMetadata(runId, { mergeStatus: 'active' });
      }
      return { ok: true };
    }
  }

  try {
    await deps.cleanupShadowBranchWorkspace({
      mainProjectPath: projectRoot,
      runId,
      ...(existingPath ? { shadowWorkspacePath: existingPath } : {}),
    });
  } catch {
    // Best-effort stale shadow cleanup before idempotent recreate.
  }

  try {
    const reg = await deps.createShadowBranchWorkspace({
      mainProjectPath: projectRoot,
      runId,
      effectiveRatingTrack: deps.resolveEffectiveRatingTrack(projectRoot),
    });
    store.updateRunBranchMetadata(runId, {
      branchName: reg.branchName,
      baseCommitOid: reg.baseCommitOid,
      headCommitOid: reg.headCommitOid,
      shadowWorkspacePath: reg.shadowWorkspacePath,
      mergeStatus: 'active',
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function prepareDeepInquiryResume(params: {
  projectRoot: string;
  runId: string;
  store: DeepInquirySqliteStore;
  deps: DeepInquiryResumeBranchDeps;
  autoResume?: boolean;
  nowMs?: number;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { projectRoot, runId, store, deps, autoResume } = params;
  const nowMs = params.nowMs ?? Date.now();
  const config = store.getRunConfig(runId);
  const currentCount = config?.autoResumeCount ?? 0;

  if (autoResume === true) {
    deps.assertCanAutoResume?.(projectRoot);
    if (currentCount >= MAX_AUTO_RESUME_ATTEMPTS) {
      return { ok: false, error: 'auto-resume-limit-reached' };
    }
  }

  const branchReady = await ensureShadowWorkspaceReadyForResume({
    projectRoot,
    runId,
    store,
    deps,
  });
  if (!branchReady.ok) return branchReady;

  const nextConfig: StoredInquiryRunConfig | undefined = config
    ? autoResume === true
      ? { ...config, autoResumeCount: currentCount + 1, lastAutoResumeAtMs: nowMs }
      : { ...config, autoResumeCount: 0, lastAutoResumeAtMs: undefined }
    : undefined;

  for (const node of store.listNodes(runId)) {
    if (
      node.status === 'error' ||
      node.status === 'running' ||
      node.status === 'retrying' ||
      node.lifecycleState === 'failed' ||
      node.lifecycleState === 'partial'
    ) {
      store.upsertNode({
        ...node,
        status: 'pending',
        lifecycleState: 'planning',
        errorReason: undefined,
        summaryExcerpt: undefined,
        updatedAtMs: nowMs,
      });
    } else if (
      node.status === 'completed' ||
      node.status === 'pending' ||
      node.status === 'blocked'
    ) {
      store.upsertNode({
        ...node,
        status: node.status,
        summaryExcerpt: node.summaryExcerpt,
        updatedAtMs: node.updatedAtMs,
      });
    }
  }

  const cancelledNodeIds = new Set(
    store
      .listNodes(runId)
      .filter((n) => n.lifecycleState === 'cancelled')
      .map((n) => n.nodeId),
  );
  const recoveredCardNodeIds = new Set<string>();
  for (const card of store.listCards(runId)) {
    if (cancelledNodeIds.has(card.nodeId)) continue;
    if (isCardRecoverableOnResume(card)) {
      store.upsertCard({
        ...card,
        status: 'pending',
        errorReason: undefined,
        retryState: undefined,
        updatedAtMs: nowMs,
      });
      recoveredCardNodeIds.add(card.nodeId);
    } else if (card.status === 'pending') {
      recoveredCardNodeIds.add(card.nodeId);
    }
  }
  for (const node of store.listNodes(runId)) {
    if (!recoveredCardNodeIds.has(node.nodeId)) continue;
    if (node.lifecycleState === 'cancelled' || node.lifecycleState === 'awaiting_author') continue;
    if (node.lifecycleState === 'completed' || node.status === 'completed') {
      store.upsertNode({
        ...node,
        status: 'pending',
        lifecycleState: 'deciding',
        errorReason: undefined,
        retryState: undefined,
        updatedAtMs: nowMs,
      });
    }
  }

  store.updateRun(runId, {
    status: 'running',
    pendingAuthorDecisionCount: 0,
    ...(nextConfig ? { config: nextConfig } : {}),
  });
  return { ok: true };
}

export function rehydrateProjectShadowWorkspacesFromStore(params: {
  readonly projectRoot: string;
  readonly store: DeepInquirySqliteStore;
  readonly resolveEffectiveRatingTrack: (projectRoot: string) => EffectiveRatingTrack;
  readonly resolveShadowWorkspaceContext: (dirPath: string) => ShadowWorkspaceRegistration | null;
  readonly rehydrateShadowWorkspaceRegistration: (
    reg: ShadowWorkspaceRegistration,
  ) => ShadowWorkspaceRegistration | null;
}): number {
  if (isShowcaseSandboxTarget({ projectDir: params.projectRoot })) return 0;
  let count = 0;
  for (const run of params.store.listRuns()) {
    const meta = run.branchMetadata;
    if (!meta || meta.workspaceMode !== 'branch_workspace') continue;
    if (meta.mergeStatus === 'merged' || meta.mergeStatus === 'discarded') continue;
    const shadowPath = meta.shadowWorkspacePath;
    if (!shadowPath || !existsSync(shadowPath)) continue;
    if (params.resolveShadowWorkspaceContext(shadowPath) !== null) continue;
    const ok = params.rehydrateShadowWorkspaceRegistration({
      shadowWorkspacePath: shadowPath,
      mainProjectPath: params.projectRoot,
      parentProjectId: '',
      runId: run.runId,
      branchName: meta.branchName ?? `${DEEP_INQUIRY_BRANCH_PREFIX}${run.runId}`,
      effectiveRatingTrack:
        run.ratingTrack ?? params.resolveEffectiveRatingTrack(params.projectRoot),
      baseCommitOid: meta.baseCommitOid ?? 'unknown',
      headCommitOid: meta.headCommitOid ?? meta.baseCommitOid ?? 'unknown',
      materialsSourcePath: null,
      createdAt: new Date(run.createdAtMs).toISOString(),
    });
    if (ok) count += 1;
  }
  return count;
}
