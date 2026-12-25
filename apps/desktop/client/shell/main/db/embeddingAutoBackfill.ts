/**
 * 知识库向量索引后台自动补建协调器（非阻塞 / 防重入 / 防死循环 / 守 00000 沙盒边界）。
 *
 * 解决两类实测缺口：
 * 1. 应用启动后若向量模型尚未就绪（或延后下载/加载/切换云端）、或先前扫中部分条目超时/中断，
 *    产生待补条目（`pending > 0` / `degraded`）后不再有后续自动补建；
 * 2. 用户进入「设置 › 知识库索引」看到有待补条目但当前未在扫时，温和唤醒一次后台低优先级分批补建，
 *    同步占闸使 UI 立即进入平滑「重建中…」轮询态，绝不阻塞主进程与渲染页。
 *
 * 硬边界：
 * - 无可用向量模型（`!vectorIntegrationAvailable()` 或 `model === null`）直接返回 `false`，零报错、零空转；
 * - 已有在途扫（`isEmbeddingSweepInflight()`）直接返回 `false`，绝不重入或并发争抢本地 ONNX/SQLite；
 * - `00000` 示范书沙盒严禁写入任何项目级补建，仅允许全局 craft-kb 补建；
 * - 同 `(modelId, scope, pending)` 签名若未能减少待补数，进入指数退避冷却（60s→10m），杜绝死循环；
 * - 仅在 `isDbOpen()` 时触碰 SQLite，严禁在退出阶段懒开 DB。
 */
import { isDbOpen, getDb } from '@closure/storage-engine/db';
import {
  isEmbeddingSweepInflight,
  startBackgroundEmbeddingSweep,
} from '@closure/storage-engine/db/embeddingSweepGate';
import {
  reconcileVectorPayloads,
  vectorIntegrationAvailable,
  vectorIntegrationDescriptor,
} from './vectorIntegration';
import { rebuildProjectVectorSources, rebuildRegisteredVectorSources } from './vectorRebuild';
import { reindexAllCraft, scanAndReindexCraftKb } from './closureCraftIndexer';
import {
  getProjectById,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '@closure/storage-engine/db/projectRepository';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { getLogger } from '@closure/shell-core/logger';

const MIN_RETRIGGER_COOLDOWN_MS = 5_000;
const BASE_STALLED_COOLDOWN_MS = 60_000;
const MAX_STALLED_COOLDOWN_MS = 10 * 60_000;

interface AutoBackfillCooldownState {
  modelId: string;
  signature: string;
  completedAt: number;
  stalledAttempts: number;
}

let cooldownState: AutoBackfillCooldownState | null = null;

export interface PendingAutoBackfillRequest {
  reason: 'index-status' | 'provider-ready';
  configuredModelId?: string | null;
  craftPending: number;
  craftDegraded?: boolean;
  projectId?: string | null;
  storyPending?: number;
  storyDegraded?: boolean;
  /** True when triggered by provider activation without a specific open project scope. */
  discoverAllRegistered?: boolean;
  signal?: AbortSignal;
}

/** Reset auto-backfill cooldown (called when user triggers an explicit manual rebuild, and in tests). */
export function resetAutoBackfillCooldown(): void {
  cooldownState = null;
}

function readSqlPendingCount(
  table: 'closure_craft_entry' | 'closure_entry',
  projectId?: string | null,
): number {
  if (!isDbOpen()) return 0;
  try {
    const db = getDb();
    if (table === 'closure_craft_entry') {
      const row = db
        .prepare('SELECT COUNT(*) AS n FROM closure_craft_entry WHERE content_hash IS NULL')
        .get() as { n?: number } | undefined;
      return Number(row?.n ?? 0);
    }
    if (projectId) {
      const row = db
        .prepare(
          'SELECT COUNT(*) AS n FROM closure_entry WHERE project_id=? AND content_hash IS NULL',
        )
        .get(projectId) as { n?: number } | undefined;
      return Number(row?.n ?? 0);
    }
    const row = db
      .prepare(
        'SELECT COUNT(*) AS n FROM closure_entry WHERE project_id != ? AND content_hash IS NULL',
      )
      .get(SHOWCASE_SANDBOX_PROJECT_ID) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

function resolveEligibleProjectId(projectId: string | null | undefined): string | null {
  if (!projectId || projectId === SHOWCASE_SANDBOX_PROJECT_ID) return null;
  const registration = getProjectById(projectId);
  const projectPath = registration?.path;
  if (!projectPath || registration.deletedAt !== undefined) return null;
  if (isShowcaseSandboxTarget({ projectId, projectPath })) return null;
  return projectId;
}

function isWithinCooldown(modelId: string, signature: string, nowMs: number): boolean {
  if (!cooldownState) return false;
  if (cooldownState.modelId !== modelId) {
    // Embedding model changed — immediately allow auto-backfill for the new space.
    cooldownState = null;
    return false;
  }
  const elapsed = nowMs - cooldownState.completedAt;
  if (elapsed < 0) return false;
  if (cooldownState.signature === signature && cooldownState.stalledAttempts > 0) {
    const backoff = Math.min(
      MAX_STALLED_COOLDOWN_MS,
      BASE_STALLED_COOLDOWN_MS * 2 ** (cooldownState.stalledAttempts - 1),
    );
    return elapsed < backoff;
  }
  return elapsed < MIN_RETRIGGER_COOLDOWN_MS;
}

/**
 * 检测到存在待补条目且当前向量模型可用时，温和唤醒一次后台低优先级分批补建。
 *
 * @returns `true` 表示本次已成功占闸并排入后台（`isEmbeddingSweepInflight()` 立即可见为 `true`）；
 *          `false` 表示无需补建、无模型、已有在途扫、处于退避冷却或仅涉及只读沙盒。
 */
export function schedulePendingIndexAutoBackfill(input: PendingAutoBackfillRequest): boolean {
  if (input.signal?.aborted) return false;
  if (!isDbOpen()) return false;
  if (!vectorIntegrationAvailable()) return false;
  const modelId = input.configuredModelId ?? vectorIntegrationDescriptor()?.model ?? null;
  if (!modelId) return false;
  if (isEmbeddingSweepInflight()) return false;

  const eligibleProjectId = resolveEligibleProjectId(input.projectId);
  const craftPending = Math.max(0, input.craftPending);
  const storyPending = eligibleProjectId ? Math.max(0, input.storyPending ?? 0) : 0;
  const needCraft = craftPending > 0 || input.craftDegraded === true;
  const needStory =
    eligibleProjectId !== null && (storyPending > 0 || input.storyDegraded === true);
  const needGlobalDiscovery =
    input.discoverAllRegistered === true && (craftPending > 0 || (input.storyPending ?? 0) > 0);

  if (!needCraft && !needStory && !needGlobalDiscovery) return false;

  const signature = [
    modelId,
    needGlobalDiscovery ? 'all' : 'scoped',
    `craft:${craftPending}:${needCraft ? 1 : 0}`,
    `story:${eligibleProjectId ?? ''}:${storyPending}:${needStory ? 1 : 0}`,
  ].join('|');

  const nowMs = Date.now();
  if (isWithinCooldown(modelId, signature, nowMs)) return false;

  const sqlPendingBefore =
    (needCraft || needGlobalDiscovery ? readSqlPendingCount('closure_craft_entry') : 0) +
    (needStory
      ? readSqlPendingCount('closure_entry', eligibleProjectId)
      : needGlobalDiscovery
        ? readSqlPendingCount('closure_entry')
        : 0);

  const started = startBackgroundEmbeddingSweep(
    async () => {
      if (input.signal?.aborted || !isDbOpen() || !vectorIntegrationAvailable()) return;
      getLogger().info(
        {
          reason: input.reason,
          modelId,
          needCraft,
          needStory,
          projectId: eligibleProjectId,
          discoverAllRegistered: needGlobalDiscovery,
        },
        'kb index auto-backfill started in background',
      );

      let completedNormally = false;
      try {
        if (needGlobalDiscovery) {
          await reconcileVectorPayloads();
          if (input.signal?.aborted || !isDbOpen() || !vectorIntegrationAvailable()) return;
          await rebuildRegisteredVectorSources({ force: false, signal: input.signal });
        } else {
          if (needCraft) {
            await scanAndReindexCraftKb({ signal: input.signal });
            if (input.signal?.aborted || !isDbOpen() || !vectorIntegrationAvailable()) return;
            await reindexAllCraft({ force: false, signal: input.signal });
          }
          if (needStory && eligibleProjectId) {
            if (input.signal?.aborted || !isDbOpen() || !vectorIntegrationAvailable()) return;
            await rebuildProjectVectorSources(eligibleProjectId, {
              force: false,
              signal: input.signal,
            });
          }
        }
        completedNormally = true;
      } finally {
        if (completedNormally && !input.signal?.aborted && isDbOpen()) {
          const sqlPendingAfter =
            (needCraft || needGlobalDiscovery ? readSqlPendingCount('closure_craft_entry') : 0) +
            (needStory
              ? readSqlPendingCount('closure_entry', eligibleProjectId)
              : needGlobalDiscovery
                ? readSqlPendingCount('closure_entry')
                : 0);
          const stillUnresolved =
            (sqlPendingAfter > 0 && sqlPendingAfter >= sqlPendingBefore) ||
            (sqlPendingBefore === 0 &&
              (craftPending > 0 || storyPending > 0 || needCraft || needStory));
          const prevStalled =
            cooldownState &&
            cooldownState.modelId === modelId &&
            cooldownState.signature === signature
              ? cooldownState.stalledAttempts
              : 0;
          cooldownState = {
            modelId,
            signature,
            completedAt: Date.now(),
            stalledAttempts: stillUnresolved ? prevStalled + 1 : 0,
          };
          getLogger().info(
            {
              reason: input.reason,
              modelId,
              projectId: eligibleProjectId,
              sqlPendingBefore,
              sqlPendingAfter,
              stalledAttempts: cooldownState.stalledAttempts,
            },
            'kb index auto-backfill pass finished',
          );
        }
      }
    },
    (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      const prevStalled =
        cooldownState && cooldownState.modelId === modelId && cooldownState.signature === signature
          ? cooldownState.stalledAttempts
          : 0;
      cooldownState = {
        modelId,
        signature,
        completedAt: Date.now(),
        stalledAttempts: prevStalled + 1,
      };
      getLogger().warn(
        { err: msg, reason: input.reason, projectId: eligibleProjectId },
        'kb index auto-backfill failed',
      );
    },
  );

  return started;
}

/**
 * 向量模型从不可用转为就绪（例如用户稍后下载/加载本地模型或连接云端模型）时的轻量触发入口：
 * 快速检查 SQLite 是否存在待补行（排除 `00000` 沙盒），有则非阻塞调度一次全量注册源增量补建。
 */
export function scheduleAutoBackfillIfPendingOnProviderReady(options?: {
  signal?: AbortSignal;
}): boolean {
  if (options?.signal?.aborted) return false;
  if (!isDbOpen() || !vectorIntegrationAvailable() || isEmbeddingSweepInflight()) return false;
  const modelId = vectorIntegrationDescriptor()?.model ?? null;
  if (!modelId) return false;

  let craftTotal = 0;
  let craftPending = 0;
  let storyPending = 0;
  try {
    const db = getDb();
    craftTotal = Number(
      (
        db.prepare('SELECT COUNT(*) AS n FROM closure_craft_entry').get() as
          | { n?: number }
          | undefined
      )?.n ?? 0,
    );
    craftPending = readSqlPendingCount('closure_craft_entry');
    storyPending = readSqlPendingCount('closure_entry');
  } catch {
    return false;
  }

  // Fresh install with 0 craft entries also needs initial indexing once model becomes ready.
  const effectiveCraftPending = craftPending > 0 ? craftPending : craftTotal === 0 ? 1 : 0;
  if (effectiveCraftPending === 0 && storyPending === 0) return false;

  return schedulePendingIndexAutoBackfill({
    reason: 'provider-ready',
    configuredModelId: modelId,
    craftPending: effectiveCraftPending,
    storyPending,
    discoverAllRegistered: true,
    signal: options?.signal,
  });
}
