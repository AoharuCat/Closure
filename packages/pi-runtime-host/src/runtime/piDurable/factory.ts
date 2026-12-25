import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import {
  CompactionTask,
  Harness,
  createRegistry,
  defineExtension,
  hook,
} from '@earendil-works/pi-durable';
import type {
  Harness as HarnessType,
  HarnessOptions,
  HarnessSettings,
  Registry,
  Report,
} from '@earendil-works/pi-durable';
import { getLogger } from '@closure/shell-core/logger';
import { resolveDefaultPiRetryPolicy } from '@closure/shell-core/model/modelRetryContext';
import { DEFAULT_TRANSIENT_MAX_RETRIES } from '@closure/model-protocols';
import type { Models } from '@earendil-works/pi-ai';
import {
  createResearchSummaryOriginObserver,
  researchSummaryCoverage,
  RESEARCH_SUMMARY_MEMO,
} from './nativeResearchSummaryOrigin';
import {
  PiCompactionTracker,
  PiStalePlacementError,
  type PiCompactionMatchRef,
} from './compaction';
import { SELECT_COMPACTION_STAGING_SQL, type CompactionStagingRow } from './compactionStagingStore';
import { PiDomainGate, type DomainBoundaryPolicy, type DomainGateOptions } from './boundary';
import { ClosurePiAuthority, PiAdmissionAuthorityError } from './authority';
import type { BetterSqliteAdapter } from './sqliteAdapter';
import type { PiNativeOwnerScope } from '@closure/shared-contracts';
import type { OwnerFence } from './ownerFence';
import type { HostFactBuffer } from './hostFacts';
import { openClosurePiStorage, type ClosurePiStorageOptions } from './storage';
import { GatewayServicesOptions, PiGatewayServices } from './gatewayServices';
import { wrapModelsForAdmission, type WrappedModels } from './models';
import type { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import { applyClosureLcmSchema, openClosureLcmLayer } from '../lcm';
import type { ClosureLcmLayer, LcmHostBudgets, LcmProjectKbPort, LcmRerankPort } from '../lcm';

// Single assembly point for per-project pi-durable runtimes (fenced storage, admission/boundary hooks, LCM, Harness).
export const CLOSURE_KERNEL_EXTENSION_NAME = 'closure.kernel';

export interface ClosurePiDurableOptions {
  /** per-project `.closure/runtime/pi-durable.sqlite` 路径（shell 持有；agent 只见注入合同）。 */
  readonly dbPath: string;
  readonly openMode?: ClosurePiStorageOptions['openMode'];
  /** 宿主 owner 身份（第二窗口同 owner；跨进程 CAS takeover 见 ownerFence）。 */
  readonly ownerId: string;
  readonly leaseDurationMs?: number;
  readonly busyTimeoutMs?: number;
  /** D-PORT-02 绑定与 boundary 日志的当前 actor。 */
  readonly actor: string;
  /** G1-I01：宿主 authority 行的默认 project 路径（binding 记录）。 */
  readonly projectPath?: string;
  /** Exact namespace owner scope; global-material factories must supply it. */
  readonly ownerScope?: PiNativeOwnerScope;
  /** Namespace guard before host migration/replay; global owners use this fail-closed seam. */
  readonly beforeHostSchema?: ClosurePiStorageOptions['beforeHostSchema'];
  /** Main-owned namespace metadata, committed before upstream storage/Harness opens. */
  readonly initializeOwnerBinding?: ClosurePiStorageOptions['extraSchema'];
  /** 宿主提供的 pi-ai Models 集合（D1 验证用 faux/注入实例；产品接 shell 网关适配在 D3）。 */
  readonly models: Models;
  /** D-PORT-01 预算/策略硬门（fail-closed）。 */
  readonly modelAdmissionGuard?: GatewayServicesOptions['modelAdmissionGuard'];
  readonly workbenchLeafGuard?: GatewayServicesOptions['workbenchLeafGuard'];
  /** Optional post-settle diagnostic hook invoked before native error/terminal propagation. */
  readonly onAttemptSettled?: GatewayServicesOptions['onAttemptSettled'];
  /** Resolves originating-run budget domain inside fenced admission transactions. */
  readonly attemptRunBudget?: GatewayServicesOptions['attemptRunBudget'];
  readonly prepareModelBudgetInTx?: GatewayServicesOptions['prepareModelBudgetInTx'];
  /** Main-only projection of immutable compaction sources before admission/dispatch. */
  readonly projectCompactionRequest?: Parameters<typeof wrapModelsForAdmission>[3];
  /** Reads in-flight run-budget block for binding staging and reseed checks. */
  readonly runBudgetOf?: DomainGateOptions['runBudgetOf'];
  /** D-PORT-03 可注入领域策略（final/tools 屏障的 end/wait/hold）。 */
  readonly boundaryPolicy?: DomainBoundaryPolicy;
  /** 宿主 registry（默认新建并安装 closure.kernel）；host 传入时同样确保 kernel 已装。 */
  readonly registry?: Registry;
  readonly settings?: HarnessSettings;
  readonly env?: HarnessOptions['env'];
  readonly conversationCreated?: HarnessOptions['conversationCreated'];
  readonly onReport?: HarnessOptions['onReport'];
  readonly now?: () => number;
  /** Chord Context（默认 BACKGROUND_CONTEXT；测试可注入受控 context）。 */
  readonly context?: Context;
  /** Optional Tier-2 LCM derived index layer (omitted = native stock compaction only). */
  readonly lcm?: {
    readonly projectPath: string;
    readonly budgets?: LcmHostBudgets;
    readonly projectKbSearch?: LcmProjectKbPort;
    readonly rerank?: LcmRerankPort;
  };
}

export interface ClosurePiDurableRuntime {
  readonly harness: HarnessType;
  readonly storage: SqliteStorage;
  readonly adapter: BetterSqliteAdapter;
  readonly owner: OwnerFence;
  readonly services: PiGatewayServices;
  readonly gate: PiDomainGate;
  readonly compaction: PiCompactionTracker;
  readonly authority: ClosurePiAuthority;
  readonly facts: HostFactBuffer;
  /** M4 LCM 派生索引层（options.lcm 缺省时 undefined；端口面见 ../lcm）。 */
  readonly lcm: ClosureLcmLayer | undefined;
  /** 已包装（D-PORT-01）的 models；Harness 内部消费的就是它。 */
  readonly models: WrappedModels;
  readonly registry: Registry;
  readonly close: (priorDrainErrors?: readonly unknown[]) => Promise<void>;
}

export async function openClosurePiDurableRuntime(
  options: ClosurePiDurableOptions,
): Promise<ClosurePiDurableRuntime> {
  if (options.ownerScope?.kind === 'global-materials' && options.projectPath !== undefined)
    throw new Error('global-material-project-path-forbidden');
  if (options.ownerScope?.kind === 'global-materials' && options.beforeHostSchema === undefined)
    throw new Error('global-material-store-preflight-required');
  if (
    options.ownerScope?.kind === 'project' &&
    options.ownerScope.projectPath !== options.projectPath
  )
    throw new Error('project-owner-scope-mismatch');
  const now = options.now ?? Date.now;
  const opened = await openClosurePiStorage({
    dbPath: options.dbPath,
    // 默认 existing-only（MR-1 纪律：恢复只开已存在的库；首个接纳显式 create）。
    openMode: options.openMode ?? 'existing-only',
    ownerId: options.ownerId,
    leaseDurationMs: options.leaseDurationMs,
    busyTimeoutMs: options.busyTimeoutMs,
    now,
    beforeHostSchema: (tx) => {
      const hasOwnerBinding =
        tx.getSync(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_pi_native_owner_binding'",
        ) !== undefined;
      if (
        options.ownerScope?.kind !== 'global-materials' &&
        hasOwnerBinding &&
        tx.getSync('SELECT 1 FROM closure_pi_native_owner_binding WHERE singleton=1') !== undefined
      )
        throw new Error('project-runtime-global-store-forbidden');
      options.beforeHostSchema?.(tx);
    },
    // beforeCommit/onRollback 在 services/gate/tracker 就绪后重设（见下）。
    // M4 LCM：closure_lcm_* v1 与宿主 schema 同一事务原子应用（独立版本线）。
    extraSchema: (tx, nowMs) => {
      if (options.lcm !== undefined) applyClosureLcmSchema(tx, nowMs);
      options.initializeOwnerBinding?.(tx, nowMs);
    },
  });
  const { adapter, storage, fence, facts } = opened;
  const finishConnectionClose = adapter.deferCloseUntilDrained();

  let runtime: ClosurePiDurableRuntime | undefined;
  let summaryOrigins: ReturnType<typeof createResearchSummaryOriginObserver> | undefined;
  try {
    if (options.projectPath !== undefined)
      summaryOrigins = createResearchSummaryOriginObserver(
        options.dbPath,
        options.actor,
        options.projectPath,
      );
    // G1-I01：唯一 authority 实例——services（model/leaf intent 提交）与 gate（admission
    // 镜像初判 + drain 断言）、compaction（placement 资格校验）共用同一镜像与签发面。
    const authority = new ClosurePiAuthority(adapter, {
      defaultActor: options.actor,
      existingConversationIds: adapter.transactionSync((tx) =>
        tx.allSync<{ id: number }>('SELECT id FROM conversations').map((row) => String(row.id)),
      ),
      ...(options.projectPath === undefined ? {} : { defaultProjectPath: options.projectPath }),
      ...(options.ownerScope === undefined ? {} : { defaultOwnerScope: options.ownerScope }),
      now,
    });
    const services = new PiGatewayServices(adapter, {
      projectPath: options.projectPath,
      expectedOwnerScope: options.ownerScope,
      actor: options.actor,
      authority,
      modelAdmissionGuard: options.modelAdmissionGuard,
      workbenchLeafGuard: options.workbenchLeafGuard,
      onAttemptSettled: options.onAttemptSettled,
      attemptRunBudget: options.attemptRunBudget,
      prepareModelBudgetInTx: options.prepareModelBudgetInTx,
      now,
    });
    const gate = new PiDomainGate({
      services,
      facts,
      actor: options.actor,
      projectPath: options.projectPath,
      ownerScope: options.ownerScope,
      policy: options.boundaryPolicy,
      runBudgetOf: options.runBudgetOf,
      now,
    });
    const compaction = new PiCompactionTracker({
      authority,
      actor: options.actor,
      projectPath: options.projectPath,
      ownerScope: options.ownerScope,
      adapter,
    });

    const bindingRows = await adapter.all<{
      conversation_id: string;
      request_id: string;
      payload_hash: string;
      binding_json: string | null;
    }>('SELECT conversation_id, request_id, payload_hash, binding_json FROM closure_pi_bindings');
    gate.hydrate(bindingRows);
    compaction.hydrate(await adapter.all<CompactionStagingRow>(SELECT_COMPACTION_STAGING_SQL));

    const lcm =
      options.lcm === undefined
        ? undefined
        : openClosureLcmLayer({
            adapter,
            projectPath: options.lcm.projectPath,
            budgets: options.lcm.budgets,
            projectKbSearch: options.lcm.projectKbSearch,
            rerank: options.lcm.rerank,
          });

    // correlate 匹配成功的 staging 消费推迟到 afterCommit（G1-I02：ROLLBACK 不丢 staging）。
    let matchedCompactionRefs: PiCompactionMatchRef[] = [];
    adapter.setTransactionHooks({
      fenceGuard: (tx) => fence.guard(tx),
      beforeCommit: (tx) => {
        matchedCompactionRefs = compaction.correlate(tx, now());
        // Uncaught LCM/host errors fail closed and roll back the entire placement batch.
        lcm?.recordPlacements(tx, now());
        authority.ensureConversationAuthorities(tx, now());
        facts.drain(tx);
        gate.commitFlushed();
        summaryOrigins?.observe(tx, now());
      },
      afterCommit: () => {
        compaction.consumeMatched(matchedCompactionRefs);
        matchedCompactionRefs = [];
        lcm?.commitPlacements();
        authority.commitSeeds();
      },
      onRollback: () => {
        matchedCompactionRefs = [];
        facts.discard();
        gate.rollbackStagedBindings();
        compaction.noteRollback();
        authority.rollbackSeeds();
        lcm?.rollback();
      },
      // Typed domain refusals record boundary audit rows; infrastructure/COMMIT failures latch fail-closed.
      onCriticalFailure: (phase, error, write) => {
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof PiStalePlacementError) {
          write((tx) => {
            tx.runSync(
              `INSERT INTO closure_pi_boundary (conversation_id, kind, action, reason, detail_json, decided_at_ms)
               VALUES (?, 'compaction-placement', 'hold', ?, ?, ?)`,
              error.conversationId,
              `stale-placement: ${message}`,
              JSON.stringify(error.detail),
              now(),
            );
          });
          return;
        }
        if (error instanceof PiAdmissionAuthorityError) {
          write((tx) => {
            tx.runSync(
              `INSERT INTO closure_pi_boundary (conversation_id, kind, action, reason, detail_json, decided_at_ms)
               VALUES (?, 'admission-authority', 'hold', ?, ?, ?)`,
              error.scopeId ?? '<unknown>',
              `authority-${error.code}: ${message}`,
              JSON.stringify({
                code: error.code,
                detail: error.detail,
                scope: error.scope,
                scopeId: error.scopeId,
              }),
              now(),
            );
          });
          return;
        }
        // tx 变体镜像先行（本进程立即拒绝），持久行经 direct 短事务落库。
        write((tx) => services.latchAdmission(`critical-save-failed(${phase}): ${message}`, tx));
      },
    });

    const models = wrapModelsForAdmission(
      options.models,
      services,
      compaction,
      options.projectCompactionRequest,
    );

    const registry = options.registry ?? createRegistry();
    registry.install(
      defineExtension({
        name: CLOSURE_KERNEL_EXTENSION_NAME,
        hooks: [
          hook(CompactionTask, {
            beforeCompact: async (info, api, hookContext) => {
              const coverage = await adapter.transactionSyncQueued((tx) =>
                researchSummaryCoverage(
                  tx,
                  String(api.conversationId),
                  String(api.taskId),
                  info.entries.map((entry) => String(entry.id)),
                  String(info.firstKept),
                ),
              );
              if (coverage !== undefined)
                await api.memo(RESEARCH_SUMMARY_MEMO, coverage, hookContext);
              // Stage compaction coverage keyed by taskId (matching summarize carrier.task).
              const compactObs = {
                conversationId: String(api.conversationId),
                taskId: String(api.taskId),
                reason: info.reason,
                entryIds: info.entries.map((entry) => String(entry.id)),
                firstKept: String(info.firstKept),
                now: now(),
              };
              await compaction.stageQueued(compactObs);
              lcm?.observeCompact(compactObs);
              return undefined;
            },
          }),
        ],
      }),
    );

    // settings 显式 extensions 数组时并入 kernel（缺省 selection 已含全部 installed）。
    // 统一将 pi-durable 内置 HTTP 瞬态重试上限对齐到 DEFAULT_TRANSIENT_MAX_RETRIES (7 次)，
    // 与外部 direct HTTP / CLI 保持一致且零双层叠加（piTextCarrier 在 native 路径下保持单次物理请求）。
    const defaultRetryPolicy = resolveDefaultPiRetryPolicy(DEFAULT_TRANSIENT_MAX_RETRIES);
    const mergedSettings: HarnessSettings =
      options.settings === undefined
        ? { retry: defaultRetryPolicy }
        : {
            ...settingsWithKernel(options.settings, registry),
            retry: options.settings.retry ?? defaultRetryPolicy,
          };

    const harnessOptions: HarnessOptions = {
      models,
      // Explicit host identity overrides Pi Durable's default attribution.
      identity: { userAgent: { custom: 'Closure/0.5.0' }, attribution: null },
      registry,
      settings: mergedSettings,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.conversationCreated === undefined
        ? {}
        : { conversationCreated: options.conversationCreated }),
      onReport: (report) => {
        logPiDurableReport(report, options.projectPath);
        options.onReport?.(report);
      },
      now,
      domainBoundary: gate.asHook(),
    };

    const context = options.context ?? BACKGROUND_CONTEXT;
    const harness = await Harness.open(storage, harnessOptions, context);

    let closing: Promise<void> | undefined;
    let retainLease = false;
    runtime = {
      harness,
      storage,
      adapter,
      owner: fence,
      services,
      gate,
      compaction,
      authority,
      facts,
      lcm,
      models,
      registry,
      close: (priorDrainErrors = []) => {
        // The owning caller retains/reports its resource errors. They veto
        // release without misreporting successful connection closure as failed.
        if (priorDrainErrors.length !== 0) retainLease = true;
        if (closing !== undefined) return closing;
        let resolveClosing!: () => void;
        let rejectClosing!: (error: unknown) => void;
        // Publish before Harness.close can synchronously report/reenter. Keep
        // its synchronous admission seal; every caller joins this whole close.
        closing = new Promise<void>((resolve, reject) => {
          resolveClosing = resolve;
          rejectClosing = reject;
        });
        void (async () => {
          const errors: unknown[] = [];
          // Actual upstream close seals synchronously, joins tasks and admitted
          // commits, then closes Storage. Always join the public terminal outcome,
          // even if the caller context or an earlier storage failure rejected close.
          try {
            await harness.close(context);
          } catch (error) {
            errors.push(error);
          }
          const end = await harness.closed;
          if (end.kind === 'failed') errors.push(end.error);
          try {
            summaryOrigins?.close();
          } catch (error) {
            errors.push(error);
          }
          try {
            await lcm?.close();
          } catch (error) {
            errors.push(error);
          }
          try {
            await finishConnectionClose(
              errors.length === 0 && !retainLease
                ? (tx) => {
                    // Later/reentrant callers may veto even after finalization was
                    // queued. Observe the monotonic veto at the actual terminal CAS.
                    if (!retainLease) fence.relinquish(tx);
                  }
                : undefined,
            );
          } catch (error) {
            errors.push(error);
          }
          if (errors.length) throw new AggregateError(errors, 'native-runtime-close-failed');
        })().then(resolveClosing, rejectClosing);
        return closing;
      },
    };
    return runtime;
  } catch (error) {
    summaryOrigins?.close();
    if (runtime !== undefined) await runtime.close().catch(() => undefined);
    else await finishConnectionClose().catch(() => undefined);
    throw error;
  }
}

function settingsWithKernel(settings: HarnessSettings, registry: Registry): HarnessSettings {
  const kernel = registry.snapshot().extension(CLOSURE_KERNEL_EXTENSION_NAME);
  if (kernel === undefined) return settings;
  const extensions = settings.extensions;
  if (extensions === undefined || extensions.some((e) => e.name === CLOSURE_KERNEL_EXTENSION_NAME))
    return settings;
  return { ...settings, extensions: [kernel, ...extensions] };
}

const SEVERE_REPORT_KINDS = new Set([
  'storage_failed',
  'task_faulted',
  'migration_failed',
  'host_error',
]);

function safeErrorSummary(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return String(err);
  } catch {
    return '[unstringifiable error]';
  }
}

function logPiDurableReport(report: Report, projectPath?: string): void {
  try {
    const err = report.error;
    const errorCode =
      err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : undefined;
    const fields: Record<string, unknown> = {
      component: 'pi-durable',
      kind: report.kind,
      err,
      errorSummary: safeErrorSummary(err),
      ...(errorCode ? { errorCode } : {}),
      ...(projectPath ? { projectPath } : {}),
      ...('reason' in report ? { reportReason: report.reason } : {}),
      ...('extension' in report && report.extension ? { extension: report.extension } : {}),
      ...('callback' in report ? { callback: report.callback } : {}),
      ...('task' in report && report.task
        ? {
            taskId: String(report.task.id),
            taskKind: report.task.kind,
            conversationId: String(report.task.conversationId),
          }
        : {}),
    };
    const logger = getLogger();
    if (SEVERE_REPORT_KINDS.has(report.kind)) {
      logger.error(fields, 'pi-durable runtime reported error');
    } else {
      logger.warn(fields, 'pi-durable runtime reported warning');
    }
  } catch {
    // Logging must never block or suppress report propagation.
  }
}

export function isClosurePiRuntimeAdapterClosed(runtime: ClosurePiDurableRuntime): boolean {
  return (runtime.adapter as unknown as { readonly closed?: boolean }).closed === true;
}
