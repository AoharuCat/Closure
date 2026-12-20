import type { IpcMainInvokeEvent } from 'electron';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { emitClassifiedTaskFailureIncident } from '../observability/incidentSink';
import { registerGuardedIpc } from '../security/guardedIpc';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  assertSenderBoundToProject,
  isShowcaseSandboxReadonlyError,
  isShowcaseSandboxTarget,
  resolveExecutionPolicy,
  resolveProjectEffectiveRatingTrack,
  resolveSenderWatchedProjectDirSafe,
} from './showcaseExecutionPolicy';
import { canManageAuthorDualTrackProject } from './dualTrackShellHelpers';
import type {
  DeconApproveReviewResult,
  DeconBudget,
  DeconChapterLabels,
  DeconConfirmRerunResult,
  DeconDeleteResult,
  DeconEntityIpc,
  DeconEstimateIpc,
  DeconExportPlotRulerResult,
  DeconExportStyleResult,
  DeconJob,
  DeconJobDetail,
  DeconListPlotRulerSourcesResult,
  DeconPlotRulerSourceItem,
  DeconProductsResult,
  DeconProgressEvent,
  DeconReportKind,
  DeconReportsResult,
  DeconReviewCheckpoint,
  DeconReviewRow,
  DeconTransitionResult,
  InterruptedWorkItem,
  Material,
  RecoverInterruptedWorkFailure,
} from '@closure/shared-contracts';
import {
  DECON_REPORT_KINDS,
  DECON_REVIEW_CHECKPOINTS,
  DECON_TIERS,
  deconBudgetSchema,
  deconChapterLabelsSchema,
  deconExportPlotRulerInputSchema,
  deconListPlotRulerSourcesInputSchema,
  parseDeconMaterialRef,
  deconReportKindSchema,
  deconReviewCheckpointSchema,
  deconStatsPayloadSchema,
  deconStylePayloadSchema,
  detectConservativeRatingScope,
  normalizeSettingMdContent,
} from '@closure/shared-contracts';
import type {
  DeconCreateInput,
  DeconCreateResult,
  DeconStartResult,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { assignmentThinkingControl } from '@closure/desktop-agent';
import {
  deleteDeconJobCascade,
  getDeconDictionary,
  getDeconJob,
  getDeconProduct,
  getDeconReport,
  getDeconReview,
  listDeconEntities,
  listDeconJobs,
  listDeconJobsByMaterial,
  listDeconPassStates,
  listDeconProducts,
  listDeconReportMetas,
  listDeconReviews,
  upsertDeconReview,
} from '../db/closure-decon';
import { listDeconCanonEntries } from '../db/closure-canon';
import { buildChapterHeadings, chapterShortLabel } from '../db/chapterHeadings';
import {
  captureGlobalMaterialAuthorizationForMainFrame,
  getMaterialRow,
} from '../db/materialIndexer';
import type { CapturedGlobalMaterialAuthorization } from '../runtime/piDurable/globalMaterialOwner';
import { getProject, getProjectById, listProjects } from '../db/projectRepository';
import { getLogger } from '../logger';
import {
  DECON_INTERRUPTED_NOTE,
  checkDeconJobFreshness,
  confirmDeconRerun,
  createDeconJob,
  dismissInterruptedDeconJob,
  reconcileOrphanRunningDeconJobs,
  startDeconJob,
  transitionDeconJob,
  type DeconFingerprintPair,
  type DeconJobDeps,
} from '../decon/deconJob';
import {
  DECON_THINKING_TOKEN_FACTOR,
  estimateDeconCost,
  type DeconEstimateThinkingSlot,
} from '../decon/deconBudget';
import {
  cancelInflightDeconPipeline,
  DeconJobGoneError,
  deconErrMsg,
  isDeconPipelineInflight,
  readDeconDerivedTextFor,
  writeDeconCost,
  registerInflightDeconPipeline,
  type DeconPipelineHandle,
} from '../decon/deconRun';
import type { DeconGenerateText } from '../decon/deconLlmCore';
import {
  prepareDeconNativeOperation,
  cancelDeconNativeOperation,
  registerDeconNativeOperation,
  readDeconNativeCost,
} from '../decon/deconNativeOperation';
import { runDeconP1a } from '../decon/p1Dictionary';
import { runDeconP1b } from '../decon/p1Extract';
import { runDeconP1c } from '../decon/p1Aggregate';
import { runDeconP2 } from '../decon/p2Canon';
import { runDeconP3a } from '../decon/p3Label';
import {
  derivePlotRulerFromDeconMetrics,
  recommendGenrePlotRulerPreset,
  runDeconP3b,
  summarizeDeconStatsForPlotRuler,
} from '../decon/p3Metrics';
import { runDeconP4Craft } from '../decon/p4Craft';
import { runDeconP4Style } from '../decon/p4Style';
import {
  runDeconP5BookReading,
  runDeconP5ChapterReview,
  runDeconP5SceneAnnotation,
} from '../decon/p5Output';
import { runDeconP6 } from '../decon/p6Craft';
import { mergeDeconStyleCard } from '../decon/styleExport';
import { registerSelfWrite } from '../fs/projectWatcher';
import { withProjectLock } from '../fs/projectWriteLock';
import { getScopePrefs } from '../imageStudio/communityDictionaryDownloader';
import { sendDeconProgress } from './deconNotify';
import { readTaskModelSlots } from './configIpc';
import { assertSafePath, assertWithinProject, assertWritableSafePath } from './pathGuard';
import { notifyUI } from './toolNotify';

// E10.3a/b 拆解管线 IPC（create/start/pause/cancel/delete/get/list/approve-review/confirm-rerun/
// products/reports/export-style/list-plot-ruler-sources/export-plot-ruler）与主进程双轨/跨项目隔离。

/** 错误消息归一（mirror craftIpc errMsg）。 */
function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── 入参归一（模式 B 坏参 throw 面 mirror materialIpc 的 coerceXxx；变更大面走模式 A 判别联合）──

function coerceJobId(rawInput: unknown): string | undefined {
  if (rawInput === null || typeof rawInput !== 'object') return undefined;
  const jobId = (rawInput as Record<string, unknown>).jobId;
  return typeof jobId === 'string' && jobId.length > 0 ? jobId : undefined;
}

function coerceBudget(raw: unknown): { ok: true; budget: DeconBudget } | { ok: false } {
  if (raw === null || typeof raw !== 'object') return { ok: false };
  const input = raw as Record<string, unknown>;
  const candidate = {
    totalTokens: input.totalTokens === null ? null : input.totalTokens,
    ...(typeof input.perPass === 'object' && input.perPass !== null
      ? { perPass: input.perPass }
      : {}),
  };
  const parsed = deconBudgetSchema.safeParse(candidate);
  return parsed.success ? { ok: true, budget: parsed.data } : { ok: false };
}

function coerceCreateInput(
  rawInput: unknown,
):
  | { ok: true; input: Omit<DeconCreateInput, 'budget'>; budget?: DeconBudget }
  | { ok: false; message: string } {
  if (rawInput === null || typeof rawInput !== 'object')
    return { ok: false, message: 'decon:create 需要 {materialId, tier}' };
  const raw = rawInput as Record<string, unknown>;
  if (typeof raw.materialId !== 'string' || raw.materialId.length === 0) {
    return { ok: false, message: 'decon:create 需要 materialId' };
  }
  if (typeof raw.tier !== 'string' || !(DECON_TIERS as readonly string[]).includes(raw.tier)) {
    return { ok: false, message: `decon:create tier 须为 ${DECON_TIERS.join('|')} 之一` };
  }
  let dimensions: string[] | undefined;
  if (raw.dimensions !== undefined && raw.dimensions !== null) {
    if (
      !Array.isArray(raw.dimensions) ||
      raw.dimensions.some((d) => typeof d !== 'string' || d.length === 0)
    ) {
      return { ok: false, message: 'decon:create dimensions 须为非空字符串数组' };
    }
    dimensions = raw.dimensions as string[];
  }
  let reviewCheckpoints: boolean | undefined;
  if (raw.reviewCheckpoints !== undefined && raw.reviewCheckpoints !== null) {
    if (typeof raw.reviewCheckpoints !== 'boolean') {
      return { ok: false, message: 'decon:create reviewCheckpoints 须为布尔（缺省 = 闸门默认开）' };
    }
    reviewCheckpoints = raw.reviewCheckpoints;
  }
  let budget: DeconBudget | undefined;
  if (raw.budget !== undefined && raw.budget !== null) {
    const coerced = coerceBudget(raw.budget);
    if (!coerced.ok)
      return {
        ok: false,
        message:
          'decon:create budget 形态坏（totalTokens 须为正整数或 null；perPass 须为正整数表）',
      };
    budget = coerced.budget;
  }
  return {
    ok: true,
    input: {
      materialId: raw.materialId,
      tier: raw.tier as DeconCreateInput['tier'],
      dimensions,
      ...(reviewCheckpoints !== undefined ? { reviewCheckpoints } : {}),
    },
    budget,
  };
}

// ── entities mentions 截断投影（CR-9——首 N + 末 N 章 + 总数）──

/** 截断首/末章数（全量走 db 消费面——IPC 面千章 mentions 不整面灌 renderer）。 */
export const DECON_GET_MENTIONS_HEAD = 8;
export const DECON_GET_MENTIONS_TAIL = 8;

/** 章 index → 真实章标短标签；材料缺/派生读失败回落空表。 */
function buildDeconChapterLabels(
  materialRef: string,
  readDerived: (material: Material) => string | null,
): Record<number, string> {
  const parsed = parseDeconMaterialRef(materialRef);
  if (parsed === null) return {};
  const material = getMaterialRow(parsed.materialId);
  if (material === null || material.chapters.length === 0) return {};
  const derived = readDerived(material);
  if (derived === null) return {};
  const headings = buildChapterHeadings(derived, material.chapters);
  const labels: Record<number, string> = {};
  for (const chapter of material.chapters) {
    labels[chapter.index] = chapterShortLabel(headings.get(chapter.index), chapter.index);
  }
  return labels;
}

function projectDeconEntityForIpc(entity: DeconEntityRow): DeconEntityIpc {
  const mentionsTotal = entity.mentions.length;
  if (mentionsTotal <= DECON_GET_MENTIONS_HEAD + DECON_GET_MENTIONS_TAIL) {
    return { ...entity, mentionsTotal, mentionsTruncated: false };
  }
  const sorted = [...entity.mentions].sort((x, y) => x.chapterIndex - y.chapterIndex);
  return {
    ...entity,
    mentions: [
      ...sorted.slice(0, DECON_GET_MENTIONS_HEAD),
      ...sorted.slice(-DECON_GET_MENTIONS_TAIL),
    ],
    mentionsTotal,
    mentionsTruncated: true,
  };
}

type DeconEntityRow = ReturnType<typeof listDeconEntities>[number];

// ── 管线编排（design §9 phases 序列——job 驱动动态构建 + 三闸门插点；A 四 runner 竞态骨架不动）──

/** 管线 deps（各 pass 运行器共用注入面——generateText/readDerivedText/notify/now 结构同形，直接透传）。 */
export interface DeconPipelineDeps {
  generateText?: DeconGenerateText;
  readDerivedText?: (material: Material) => string | null;
  /** 进度事件注入（runDeconPassSequence 包 elapsedMs 后转发给 runner——P1b 逐章 running 面）。 */
  notify?: (event: DeconProgressEvent) => void;
  now?: () => Date;
}

/** 后台管线终态（invoke 回执之外的真相 = pass_state/job 行——本类型只作日志/事件面）。 */
export type DeconPassSequenceResult =
  | { status: 'done' }
  | { status: 'capped'; message: string }
  | { status: 'failed'; message: string }
  | { status: 'stale'; message: string }
  | { status: 'cancelled'; message?: string }
  | { status: 'paused' };

/** runner 结果面（各 pass 结果联合的公共子集——编排层只消费 status/message）。 */
type DeconRunnerResult =
  | { status: 'done' | 'paused' | 'cancelled' }
  | { status: 'capped' | 'failed' | 'stale'; message: string };

/** runner 签名（A 四 runner 与 B runner 同形——结果联合窄化经调用点 cast，mirror A phases）。 */
type DeconPhaseRunner = (jobId: string, deps: DeconPipelineDeps) => Promise<unknown>;

/** 管线步（pass 相位 / 人审闸门插点——B design §6 拍板①）。 */
export type DeconPhaseStep =
  | { kind: 'pass'; pass: string; runner: DeconPhaseRunner }
  | { kind: 'gate'; checkpoint: DeconReviewCheckpoint };

/**
 * 闸门暂停注记（进度事件 **note 面**——CR-10 软提示通道：「待人工确认」的可辨识文案；error 只留给真失败）。
 * F14：不泄漏内部 IPC 通道名（decon:approve-review）——用户面只说「确认后自动继续拆解」。
 */
const DECON_GATE_NOTES: Readonly<Record<DeconReviewCheckpoint, string>> = {
  dictionary: '待人工确认：词典与实体（P1c 产物）——在下方闸门卡确认后自动继续拆解',
  canon: '待人工确认：正典六域（P2 产物）——在下方闸门卡确认后自动继续拆解',
  craft: '待人工确认：手艺层发现（P4 各维 findings）——在下方闸门卡确认后自动继续拆解',
};

/** craft 闸门前置判定：手艺维非空且 P4 有有效 findings 时触发。 */
export function deconCraftGateTriggered(job: Pick<DeconJob, 'dimensions'>, jobId: string): boolean {
  if (!job.dimensions.some((d) => d !== 'style')) return false;
  for (const row of listDeconProducts(jobId)) {
    if (row.pass === 'p4:style' || !row.pass.startsWith('p4:')) continue;
    const findings = (row.payload as { findings?: unknown } | null)?.findings;
    if (Array.isArray(findings) && findings.length > 0) return true;
  }
  return false;
}

/** Builds the ordered decon phase/gate steps dynamically from job dimensions and tier. */
export function buildDeconPhaseSteps(
  dimensions: readonly string[],
  tier?: DeconJob['tier'],
): DeconPhaseStep[] {
  const steps: DeconPhaseStep[] = [
    { kind: 'pass', pass: 'p1a', runner: runDeconP1a as DeconPhaseRunner },
    { kind: 'pass', pass: 'p1b', runner: runDeconP1b as DeconPhaseRunner },
    { kind: 'pass', pass: 'p1c', runner: runDeconP1c as DeconPhaseRunner },
    { kind: 'gate', checkpoint: 'dictionary' },
    { kind: 'pass', pass: 'p2', runner: runDeconP2 as DeconPhaseRunner },
    { kind: 'gate', checkpoint: 'canon' },
    { kind: 'pass', pass: 'p3a', runner: runDeconP3a as DeconPhaseRunner },
    { kind: 'pass', pass: 'p3b', runner: runDeconP3b as DeconPhaseRunner },
  ];
  const craftDims = dimensions.filter((d) => d !== 'style');
  for (const dim of craftDims) {
    steps.push({
      kind: 'pass',
      pass: `p4:${dim}`,
      runner: ((jobId: string, deps: DeconPipelineDeps) =>
        runDeconP4Craft(
          jobId,
          deps,
          dim as Parameters<typeof runDeconP4Craft>[2],
        )) as DeconPhaseRunner,
    });
  }
  if (dimensions.includes('style')) {
    steps.push({ kind: 'pass', pass: 'p4:style', runner: runDeconP4Style as DeconPhaseRunner });
  }
  steps.push({ kind: 'gate', checkpoint: 'craft' });
  // P5 按 tier 分相位（design §9——book_reading coarse+ / chapter_review fine+ / scene_annotation
  // deep；tier 缺省 = 删行竞态 → coarse 下限，首 runner 运行门如实 cancelled）。
  steps.push({
    kind: 'pass',
    pass: 'p5:book_reading',
    runner: runDeconP5BookReading as DeconPhaseRunner,
  });
  if (tier === 'fine' || tier === 'deep') {
    steps.push({
      kind: 'pass',
      pass: 'p5:chapter_review',
      runner: runDeconP5ChapterReview as DeconPhaseRunner,
    });
  }
  if (tier === 'deep') {
    steps.push({
      kind: 'pass',
      pass: 'p5:scene_annotation',
      runner: runDeconP5SceneAnnotation as DeconPhaseRunner,
    });
  }
  // p6 craft 落卡（静态前置 = 手艺维非空；零候选/无内核等运行面判定归 runner——不空停）。
  if (craftDims.length > 0) {
    steps.push({ kind: 'pass', pass: 'p6', runner: runDeconP6 as DeconPhaseRunner });
  }
  return steps;
}

/** 闸门检查：pending 时暂停任务并推送进度；off/approved/缺行或竞争翻态时照常继续。 */
function deconReviewGatePauses(
  jobId: string,
  checkpoint: DeconReviewCheckpoint,
  job: DeconJob | null,
  emit: (event: DeconProgressEvent) => void,
  nowIso: () => string,
): boolean {
  const row = getDeconReview(jobId, checkpoint);
  if (row === null || row.status !== 'pending') return false;
  if (checkpoint === 'craft' && (job === null || !deconCraftGateTriggered(job, jobId)))
    return false;
  const paused = transitionDeconJob(jobId, 'pause', undefined, { now: () => new Date(nowIso()) });
  if (!paused.ok) return false;
  emit({ jobId, status: 'paused', pass: null, note: DECON_GATE_NOTES[checkpoint] });
  return true;
}
const emitDeconFailure = (runId: string, title: string, summary: string) => {
  let projectPath: string | undefined;
  try {
    const parsed = parseDeconMaterialRef(getDeconJob(runId)?.materialRef ?? '');
    projectPath = parsed?.projectId ? getProjectById(parsed.projectId)?.path : undefined;
  } catch {
    /* optional project lookup */
  }
  emitClassifiedTaskFailureIncident({
    projectPath,
    subsystem: 'decon',
    primaryAction: 'resume_decon',
    fallbackTier: 'B',
    recoverable: false,
    runId,
    title,
    summary,
  });
};

/** Runs the full dynamic decon phase sequence with inflight guard, gate pauses, and cancel checks. */
export async function runDeconPassSequence(
  jobId: string,
  deps: DeconPipelineDeps,
  notify: (event: DeconProgressEvent) => void = sendDeconProgress,
): Promise<DeconPassSequenceResult> {
  let cancelledByRegistry = false;
  const handle: DeconPipelineHandle = {
    cancel: () => {
      cancelledByRegistry = true;
    },
  };
  const release = registerInflightDeconPipeline(jobId, handle);
  if (release === null) {
    const message = `拆解会话 ${jobId} 已有在途管线——双管线并发被拒（等待当前管线终态后再 start）`;
    getLogger().warn({ jobId }, `decon pipeline: ${message}`);
    return { status: 'failed', message };
  }
  try {
    const now = deps.now ?? (() => new Date());
    const nowIso = (): string => now().toISOString();
    const startedAtMs = now().getTime();
    const emit = (event: DeconProgressEvent): void => {
      notify({ ...event, elapsedMs: Math.max(0, now().getTime() - startedAtMs) });
    };
    const runnerDeps = { ...deps, notify: emit };
    // phases 动态化（job 驱动——dims + tier）：删行竞态下按空维度集构建——首 runner 的运行门如实报 cancelled。
    const job = getDeconJob(jobId);
    const steps = buildDeconPhaseSteps(job?.dimensions ?? [], job?.tier);
    for (const step of steps) {
      if (cancelledByRegistry)
        return {
          status: 'cancelled',
          message: '拆解会话被取消（在途 delete/materials:delete 握手）',
        };
      if (step.kind === 'gate') {
        if (deconReviewGatePauses(jobId, step.checkpoint, job, emit, nowIso))
          return { status: 'paused' };
        continue;
      }
      const { pass, runner } = step;
      emit({ jobId, status: 'running', pass, unit: null });
      let result: DeconRunnerResult;
      try {
        result = (await runner(jobId, runnerDeps)) as DeconRunnerResult;
      } catch (err) {
        if (err instanceof DeconJobGoneError) {
          // job 已删（在途 delete 级联的 cost 回写中止哨兵）——静默退出，不复活不转移。
          getLogger().warn({ jobId }, 'decon pipeline: job deleted mid-run - exiting silently');
          return { status: 'cancelled', message: err.message };
        }
        const message = `拆解 ${pass} 相位异常：${deconErrMsg(err)}`;
        getLogger().warn({ err: message, jobId }, 'decon pipeline: runner threw');
        transitionDeconJob(jobId, 'fail', message);
        emit({ jobId, status: 'failed', pass: null, error: message });
        emitDeconFailure(jobId, `拆书流水线失败（${pass}）`, message);
        return { status: 'failed', message };
      }
      if (result.status === 'done') continue;
      const hasMessage =
        result.status === 'capped' || result.status === 'failed' || result.status === 'stale';
      emit({
        jobId,
        status: result.status,
        pass: null,
        ...(hasMessage ? { error: (result as { message: string }).message } : {}),
      });
      if (result.status === 'failed') {
        emitDeconFailure(
          jobId,
          `拆书流水线失败（${pass}）`,
          (result as { message: string }).message,
        );
      }
      return result;
    }
    const finish = transitionDeconJob(jobId, 'finish');
    if (!finish.ok) {
      const message = `拆解 pass 已全部完成但 job 终态转移被拒（状态 ${finish.job?.status ?? 'unknown'}）`;
      getLogger().warn({ jobId }, `decon pipeline: ${message}`);
      emit({ jobId, status: 'failed', pass: null, error: message });
      emitDeconFailure(jobId, '拆书流水线终态异常', message);
      return { status: 'failed', message };
    }
    emit({ jobId, status: 'done', pass: null });
    return { status: 'done' };
  } finally {
    release();
  }
}

/** 解析拆解三槽位的 thinking 预估系数表；缺档/读失败回落空表。 */
function resolveDeconThinkingFactors(): Partial<Record<DeconEstimateThinkingSlot, number>> {
  const factors: Partial<Record<DeconEstimateThinkingSlot, number>> = {};
  try {
    const slots = readTaskModelSlots() ?? {};
    for (const slot of ['extraction', 'review-judge', 'writer-draft'] as const) {
      const control = assignmentThinkingControl(slots[slot]);
      if (control !== undefined && control.level !== 'off')
        factors[slot] = DECON_THINKING_TOKEN_FACTOR;
    }
  } catch (err) {
    // CR-15：静默吞错会让 F9③ 的思考口径悄然失效（预估回零思考假设且无人知晓）——warn 落
    // 日志再诚实降级（零思考假设即旧行为，不阻创建）。
    getLogger().warn(
      { err: errMsg(err) },
      'decon:create thinking factor resolution failed (estimate falls back to zero-thinking basis)',
    );
    return {};
  }
  return factors;
}

// ── IPC 工厂（deps 注入，零网络可测——mirror createMaterialIpcHandlers / createCraftIpcHandlers）──

export interface DeconIpcHandlers {
  createDecon(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<DeconCreateResult>;
  startDecon(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<DeconStartResult>;
  pauseDecon(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<DeconTransitionResult>;
  cancelDecon(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<DeconTransitionResult>;
  deleteDecon(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<DeconDeleteResult>;
  getDecon(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<DeconJobDetail | null>;
  listDecon(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<DeconJob[]>;
  approveDeconReview(
    rawInput: unknown,
    event?: IpcMainInvokeEvent,
  ): Promise<DeconApproveReviewResult>;
  confirmRerunDecon(
    rawInput: unknown,
    event?: IpcMainInvokeEvent,
  ): Promise<DeconConfirmRerunResult>;
  productsDecon(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<DeconProductsResult>;
  reportsDecon(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<DeconReportsResult>;
  exportStyleDecon(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<DeconExportStyleResult>;
  listPlotRulerSourcesDecon(
    rawInput: unknown,
    event?: IpcMainInvokeEvent,
  ): Promise<DeconListPlotRulerSourcesResult>;
  exportPlotRulerDecon(
    rawInput: unknown,
    event?: IpcMainInvokeEvent,
  ): Promise<DeconExportPlotRulerResult>;
}

export interface DeconIpcDeps {
  /** 后台管线执行面（生产 = runDeconPassSequence + 生产 LLM 内核；测试注入 mock LLM 版）。 */
  runPipeline?: (
    jobId: string,
    newSourceRevision?: boolean,
    retryUnits?: readonly { pass: string; unit: string }[],
  ) => Promise<DeconPassSequenceResult>;
  now?: () => Date;
  /** 双指纹读取注入（缺省生产 readDeconCurrentFingerprints；测试零 fs/db-material 依赖）。 */
  readCurrentFingerprints?: (materialId: string) => DeconFingerprintPair | null;
  /** 章 label 装配的派生文本读取（缺省生产 readDeconDerivedTextFor；测试零 fs 依赖——CR-1）。 */
  readMaterialDerivedText?: (material: Material) => string | null;
  /** 进度广播注入（缺省 sendDeconProgress；测试 spy）。 */
  notify?: (event: DeconProgressEvent) => void;
  event?: IpcMainInvokeEvent;
}

export function createDeconIpcHandlers(deps: DeconIpcDeps = {}): DeconIpcHandlers {
  const now = deps.now ?? (() => new Date());
  const notify = deps.notify ?? sendDeconProgress;
  const readMaterialDerivedText = deps.readMaterialDerivedText ?? readDeconDerivedTextFor;
  const captureGlobalForDeconJob = (
    job: DeconJob,
    invokeEvent?: IpcMainInvokeEvent,
  ): CapturedGlobalMaterialAuthorization | undefined => {
    const activeEvent = invokeEvent ?? deps.event;
    return parseDeconMaterialRef(job.materialRef)?.scope === 'global' && activeEvent !== undefined
      ? captureGlobalMaterialAuthorizationForMainFrame(activeEvent)
      : undefined;
  };
  const jobDeps: DeconJobDeps = {
    ...(deps.readCurrentFingerprints !== undefined
      ? { readCurrentFingerprints: deps.readCurrentFingerprints }
      : {}),
    now,
  };
  const runPipeline =
    deps.runPipeline ??
    ((
      jobId: string,
      newSourceRevision = false,
      retryUnits?: readonly { pass: string; unit: string }[],
    ) => {
      try {
        const job = getDeconJob(jobId);
        if (job === null) throw new Error('pi operation: decon-job-missing');
        const operation = prepareDeconNativeOperation(
          job,
          newSourceRevision || job.cost.calls === 0,
          retryUnits,
        );
        const releaseOperation = registerDeconNativeOperation(jobId, operation);
        return runDeconPassSequence(
          jobId,
          { notify, generateText: (input) => operation.generateText(input) },
          notify,
        ).finally(releaseOperation);
      } catch (error) {
        const message = errMsg(error);
        transitionDeconJob(jobId, 'fail', message);
        notify({ jobId, status: 'failed', pass: null, error: message });
        emitDeconFailure(jobId, '拆书流水线启动失败', message);
        return Promise.resolve({ status: 'failed', message } as const);
      }
    });

  return {
    /** `decon:create`——建立拆解会话、初始化人审闸门行（失败回滚 job）并返回成本预估。 */
    async createDecon(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<DeconCreateResult> {
      const coerced = coerceCreateInput(rawInput);
      if (!coerced.ok) return { ok: false, error: 'invalid-input', message: coerced.message };
      const input = coerced.input;
      const ctx = resolveDeconAuthoritativeContext(event ?? deps.event, rawInput);
      if (!ctx.ok) {
        return {
          ok: false,
          error: ctx.error === 'invalid-input' ? 'invalid-input' : 'operation-failed',
          message: ctx.message,
        };
      }
      const sourceMaterial = getMaterialRow(input.materialId);
      if (sourceMaterial !== null) {
        const matAuth = authorizeDeconMaterialForContext(sourceMaterial, ctx);
        if (!matAuth.ok) return { ok: false, error: 'operation-failed', message: matAuth.message };
      }
      const created = createDeconJob(
        {
          materialId: input.materialId,
          tier: input.tier,
          ...(input.dimensions !== undefined ? { dimensions: input.dimensions } : {}),
          ...(coerced.budget !== undefined ? { budget: coerced.budget } : {}),
        },
        jobDeps,
      );
      if (!created.ok) {
        return {
          ok: false,
          error: created.error,
          ...(created.inflightJobId !== undefined ? { inflightJobId: created.inflightJobId } : {}),
          message: created.message,
        };
      }
      const reviewStatus: DeconReviewRow['status'] =
        input.reviewCheckpoints === false ? 'off' : 'pending';
      // 闸门行初始化失败须回滚 job 行，避免留下无闸门会话。
      try {
        for (const checkpoint of DECON_REVIEW_CHECKPOINTS) {
          upsertDeconReview({
            jobId: created.job.jobId,
            checkpoint,
            status: reviewStatus,
            note: null,
            updatedAt: now().toISOString(),
          });
        }
      } catch (err) {
        const message = `闸门行初始化失败：${errMsg(err)}`;
        getLogger().warn(
          { err: message, materialId: input.materialId },
          'decon:create review init failed (rolling back job)',
        );
        try {
          deleteDeconJobCascade(created.job.jobId);
        } catch (rollbackErr) {
          getLogger().warn(
            { err: errMsg(rollbackErr), jobId: created.job.jobId },
            'decon:create review init rollback failed (job row may linger gateless)',
          );
        }
        return { ok: false, error: 'operation-failed', message };
      }
      const material = getMaterialRow(input.materialId);
      const stats = {
        chapterCount: material?.chapters.length ?? 0,
        charCount: material?.quality.charCount ?? 0,
      };
      const estimate = estimateDeconCost({
        tier: created.job.tier,
        dimensions: created.job.dimensions,
        stats,
        p1Reusable: created.inheritedP1,
        thinkingBySlot: resolveDeconThinkingFactors(),
      });
      const estimateIpc: DeconEstimateIpc = {
        totalTokens: estimate.totalTokens,
        byPass: estimate.byPass,
      };
      return {
        ok: true,
        job: created.job,
        inheritedP1: created.inheritedP1,
        estimate: estimateIpc,
      };
    },

    /** `decon:start`——幂等启动或续跑拆解管线（budget 仅在非 running 态落库）。 */
    async startDecon(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<DeconStartResult> {
      const jobId = coerceJobId(rawInput);
      if (jobId === undefined)
        return { ok: false, error: 'invalid-input', message: 'decon:start 需要 jobId' };
      let budget: DeconBudget | undefined;
      const rawBudget =
        rawInput !== null && typeof rawInput === 'object'
          ? (rawInput as Record<string, unknown>).budget
          : undefined;
      if (rawBudget !== undefined && rawBudget !== null) {
        const coerced = coerceBudget(rawBudget);
        if (!coerced.ok) {
          return {
            ok: false,
            error: 'invalid-input',
            message:
              'decon:start budget 形态坏（totalTokens 须为正整数或 null；perPass 须为正整数表）',
          };
        }
        budget = coerced.budget;
      }
      const auth = resolveAuthorizedDeconMutationJob(jobId, event ?? deps.event, rawInput);
      if (!auth.ok) {
        return {
          ok: false,
          error: auth.reason === 'forbidden' ? 'operation-failed' : auth.reason,
          message: auth.message,
        };
      }
      const prior = auth.job;
      const retryUnits = ['failed', 'capped', 'paused', 'running'].includes(prior.status)
        ? listDeconPassStates(jobId)
            .filter((row) => ['failed', 'capped', 'running'].includes(row.status))
            .map(({ pass, unit }) => ({ pass, unit }))
        : [];
      const started = startDeconJob(jobId, jobDeps, budget);
      if (!started.ok) {
        return {
          ok: false,
          error: started.error,
          ...(started.job !== undefined ? { job: started.job } : {}),
          message: started.message,
        };
      }
      if (!started.noop) {
        void (retryUnits.length ? runPipeline(jobId, false, retryUnits) : runPipeline(jobId)).catch(
          (err) => {
            getLogger().warn(
              { err: errMsg(err), jobId },
              'decon:start background pipeline threw (belt - per-pass failures already landed in pass_state/job rows)',
            );
          },
        );
      }
      return { ok: true, job: started.job, noop: started.noop };
    },

    /** `decon:pause`——优雅中断（p1b 章边界感知停；state 行保留）。 */
    async pauseDecon(
      rawInput: unknown,
      event?: IpcMainInvokeEvent,
    ): Promise<DeconTransitionResult> {
      const jobId = coerceJobId(rawInput);
      if (jobId === undefined)
        return { ok: false, error: 'invalid-input', message: 'decon:pause 需要 jobId' };
      const auth = resolveAuthorizedDeconMutationJob(jobId, event ?? deps.event, rawInput);
      if (!auth.ok) {
        return {
          ok: false,
          error: auth.reason === 'forbidden' ? 'invalid-state' : auth.reason,
          message: auth.message,
        };
      }
      const result = transitionDeconJob(jobId, 'pause', undefined, jobDeps);
      if (!result.ok)
        return {
          ok: false,
          error: result.error === 'invalid-transition' ? 'invalid-state' : result.error,
          message: result.message,
        };
      notify({ jobId, status: 'paused', pass: null });
      return { ok: true, job: result.job };
    },

    /** `decon:cancel`——终态取消（重拆走新 job）。 */
    async cancelDecon(
      rawInput: unknown,
      event?: IpcMainInvokeEvent,
    ): Promise<DeconTransitionResult> {
      const jobId = coerceJobId(rawInput);
      if (jobId === undefined)
        return { ok: false, error: 'invalid-input', message: 'decon:cancel 需要 jobId' };
      const auth = resolveAuthorizedDeconMutationJob(jobId, event ?? deps.event, rawInput);
      if (!auth.ok) {
        return {
          ok: false,
          error: auth.reason === 'forbidden' ? 'invalid-state' : auth.reason,
          message: auth.message,
        };
      }
      const job = auth.job;
      if (deps.runPipeline === undefined) {
        try {
          await cancelDeconNativeOperation(
            job,
            'author-cancel',
            captureGlobalForDeconJob(job, event),
          );
        } catch (error) {
          return { ok: false, error: 'invalid-state', message: errMsg(error) };
        }
      }
      const result = transitionDeconJob(jobId, 'cancel', undefined, jobDeps);
      if (!result.ok)
        return {
          ok: false,
          error: result.error === 'invalid-transition' ? 'invalid-state' : result.error,
          message: result.message,
        };
      notify({ jobId, status: 'cancelled', pass: null });
      return { ok: true, job: result.job };
    },

    /** `decon:delete`——per-job 级联（job + pass_state + canon；在途握手置取消旗标）。 */
    async deleteDecon(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<DeconDeleteResult> {
      const jobId = coerceJobId(rawInput);
      if (jobId === undefined)
        return { ok: false, error: 'invalid-input', message: 'decon:delete 需要 jobId' };
      const auth = resolveAuthorizedDeconMutationJob(jobId, event ?? deps.event, rawInput);
      if (!auth.ok) {
        return {
          ok: false,
          error: auth.reason === 'forbidden' ? 'operation-failed' : auth.reason,
          message: auth.message,
        };
      }
      const job = auth.job;
      if (deps.runPipeline === undefined) {
        try {
          await cancelDeconNativeOperation(
            job,
            'author-delete',
            captureGlobalForDeconJob(job, event),
          );
        } catch (error) {
          return { ok: false, error: 'operation-failed', message: errMsg(error) };
        }
      }
      cancelInflightDeconPipeline(jobId);
      try {
        deleteDeconJobCascade(jobId);
      } catch (err) {
        getLogger().warn({ err: errMsg(err), jobId }, 'decon:delete cascade failed');
        return { ok: false, error: 'operation-failed', message: errMsg(err) };
      }
      return { ok: true };
    },

    /** `decon:get`——会话详情（人审取数面），叠加主进程跨项目与双轨权威拦截。 */
    async getDecon(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<DeconJobDetail | null> {
      const jobId = coerceJobId(rawInput);
      if (jobId === undefined) return null;
      const activeEvent = event ?? deps.event;
      const ctx = resolveDeconAuthoritativeContext(activeEvent, rawInput);
      if (!ctx.ok) return null;
      const isShowcaseReadonly = isShowcaseReadonlyDeconContext(activeEvent, ctx, rawInput);
      let job = getDeconJob(jobId);
      if (job === null || !authorizeDeconJobForContext(job, ctx).ok) return null;
      let accountingError: string | undefined;
      let projectedNativeCost: DeconJob['cost'] | undefined;
      const isShowcaseProjectJob = isShowcaseSandboxTarget({
        projectId: parseDeconMaterialRef(job.materialRef)?.projectId,
      });
      if (!isShowcaseProjectJob && deps.runPipeline === undefined) {
        try {
          const nativeCost = await readDeconNativeCost(job);
          if (nativeCost !== undefined) {
            // 00000 示范书只读沙盒严禁穿透写全局 SQLite，仅在返回对象内存中投影。
            if (isShowcaseReadonly) projectedNativeCost = nativeCost;
            else writeDeconCost(jobId, job, nativeCost, now().toISOString());
          }
        } catch (error) {
          accountingError = `原生用量尚未核实：${errMsg(error)}`;
          getLogger().warn(
            { err: errMsg(error), jobId },
            'decon:get native cost projection refused - prior display retained',
          );
        }
      }
      job = getDeconJob(jobId);
      if (job === null || !authorizeDeconJobForContext(job, ctx).ok) return null;
      const reviews = listDeconReviews(jobId);
      const chapterLabels = buildDeconChapterLabels(job.materialRef, readMaterialDerivedText);
      const freshness = checkDeconJobFreshness(
        job,
        isShowcaseReadonly ? { ...jobDeps, readonly: true } : jobDeps,
      );
      const currentJob = getDeconJob(jobId);
      if (currentJob === null) return null;
      const jobWithCost =
        projectedNativeCost === undefined
          ? currentJob
          : { ...currentJob, cost: projectedNativeCost };
      const liveJob =
        accountingError === undefined
          ? jobWithCost
          : {
              ...jobWithCost,
              error: jobWithCost.error?.trim()
                ? `${jobWithCost.error}\n${accountingError}`
                : accountingError,
            };
      if (!freshness.fresh) {
        return {
          job: liveJob,
          passStates: listDeconPassStates(jobId),
          chapterLabels,
          fresh: false,
          freshReason: freshness.reason,
          canon: [],
          dictionary: null,
          entities: [],
          reviews,
          reportCounts: {},
        };
      }
      const entities = listDeconEntities(job.materialRef, job.derivedHash).map(
        projectDeconEntityForIpc,
      );
      const reportCounts: Record<string, number> = {};
      for (const meta of listDeconReportMetas(jobId))
        reportCounts[meta.kind] = (reportCounts[meta.kind] ?? 0) + 1;
      return {
        job: liveJob,
        passStates: listDeconPassStates(jobId),
        chapterLabels,
        fresh: true,
        canon: listDeconCanonEntries(jobId),
        dictionary: getDeconDictionary(job.materialRef, job.derivedHash),
        entities,
        reviews,
        reportCounts,
      };
    },

    /** `decon:list`——清单（按当前活动/指定项目做跨项目隔离，并按权威双轨过滤 adult_only 任务）。 */
    async listDecon(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<DeconJob[]> {
      const activeEvent = event ?? deps.event;
      const ctx = resolveDeconAuthoritativeContext(activeEvent, rawInput);
      if (!ctx.ok) return [];
      const isShowcaseReadonly = isShowcaseReadonlyDeconContext(activeEvent, ctx, rawInput);
      if (!isShowcaseReadonly) {
        reconcileOrphanRunningDeconJobs(isDeconPipelineInflight);
      }
      const materialId =
        rawInput !== null &&
        typeof rawInput === 'object' &&
        typeof (rawInput as Record<string, unknown>).materialId === 'string'
          ? ((rawInput as Record<string, unknown>).materialId as string)
          : undefined;
      const jobs = materialId !== undefined ? listDeconJobsByMaterial(materialId) : listDeconJobs();
      return jobs.filter((job) => authorizeDeconJobForContext(job, ctx).ok);
    },

    /** `decon:approve-review`——确认 pending 闸门行并由本 handler 唯一发起续跑（UI 侧不重复发 start）。 */
    async approveDeconReview(
      rawInput: unknown,
      event?: IpcMainInvokeEvent,
    ): Promise<DeconApproveReviewResult> {
      const raw =
        rawInput !== null && typeof rawInput === 'object'
          ? (rawInput as Record<string, unknown>)
          : null;
      const jobId =
        raw !== null && typeof raw.jobId === 'string' && raw.jobId.length > 0 ? raw.jobId : null;
      const checkpointParsed =
        raw !== null && typeof raw.checkpoint === 'string'
          ? deconReviewCheckpointSchema.safeParse(raw.checkpoint)
          : null;
      if (jobId === null || checkpointParsed === null || !checkpointParsed.success) {
        return {
          ok: false,
          error: 'invalid-input',
          message: 'decon:approve-review 需要 {jobId, checkpoint（dictionary|canon|craft）}',
        };
      }
      const checkpoint = checkpointParsed.data;
      const auth = resolveAuthorizedDeconMutationJob(jobId, event ?? deps.event, rawInput);
      if (!auth.ok) {
        return {
          ok: false,
          error: auth.reason === 'forbidden' ? 'invalid-state' : auth.reason,
          message: auth.message,
        };
      }
      const row = getDeconReview(jobId, checkpoint);
      if (row === null) {
        return {
          ok: false,
          error: 'invalid-state',
          message: `闸门行 ${checkpoint} 不存在（会话创建早于闸门机制——本会话不设闸）`,
        };
      }
      if (row.status !== 'pending') {
        return {
          ok: false,
          error: 'invalid-state',
          message: `闸门 ${checkpoint} 状态为 ${row.status}（仅 pending 可确认）`,
        };
      }
      const approved: DeconReviewRow = {
        ...row,
        status: 'approved',
        updatedAt: now().toISOString(),
      };
      upsertDeconReview(approved);
      const started = startDeconJob(jobId, jobDeps);
      if (!started.ok) {
        return {
          ok: false,
          error: 'invalid-state',
          message: `闸门已确认但续跑被拒：${started.message}`,
        };
      }
      if (!started.noop) {
        void runPipeline(jobId).catch((err) => {
          getLogger().warn(
            { err: errMsg(err), jobId },
            'decon:approve-review background pipeline threw (belt - per-pass failures already landed in pass_state/job rows)',
          );
        });
      }
      return { ok: true, review: approved };
    },

    /** `decon:confirm-rerun`——stale 会话刷新双指纹复位台账并自动续跑。 */
    async confirmRerunDecon(
      rawInput: unknown,
      event?: IpcMainInvokeEvent,
    ): Promise<DeconConfirmRerunResult> {
      const jobId = coerceJobId(rawInput);
      if (jobId === undefined)
        return { ok: false, error: 'invalid-input', message: 'decon:confirm-rerun 需要 jobId' };
      const auth = resolveAuthorizedDeconMutationJob(jobId, event ?? deps.event, rawInput);
      if (!auth.ok) {
        return {
          ok: false,
          error: auth.reason === 'forbidden' ? 'invalid-state' : auth.reason,
          message: auth.message,
        };
      }
      const confirmed = confirmDeconRerun(jobId, jobDeps);
      if (!confirmed.ok) {
        return {
          ok: false,
          error: confirmed.error,
          ...(confirmed.job !== undefined ? { job: confirmed.job } : {}),
          message: confirmed.message,
        };
      }
      const started = startDeconJob(jobId, jobDeps);
      if (!started.ok) {
        return {
          ok: false,
          error: 'invalid-state',
          job: started.job,
          message: `已确认重跑但续跑被拒：${started.message}`,
        };
      }
      if (!started.noop) {
        void runPipeline(jobId, true).catch((err) => {
          getLogger().warn(
            { err: errMsg(err), jobId },
            'decon:confirm-rerun background pipeline threw (belt - per-pass failures already landed in pass_state/job rows)',
          );
        });
      }
      return { ok: true, job: started.job };
    },

    /** `decon:products`——product 读面，叠加主进程跨项目与双轨拦截。 */
    async productsDecon(
      rawInput: unknown,
      event?: IpcMainInvokeEvent,
    ): Promise<DeconProductsResult> {
      const raw =
        rawInput !== null && typeof rawInput === 'object'
          ? (rawInput as Record<string, unknown>)
          : null;
      const jobId =
        raw !== null && typeof raw.jobId === 'string' && raw.jobId.length > 0 ? raw.jobId : null;
      const pass =
        raw !== null && typeof raw.pass === 'string' && raw.pass.length > 0 ? raw.pass : undefined;
      const passStem =
        raw !== null && typeof raw.passStem === 'string' && raw.passStem.length > 0
          ? raw.passStem
          : undefined;
      const unit =
        raw !== null && typeof raw.unit === 'string' && raw.unit.length > 0 ? raw.unit : undefined;
      if (jobId === null) return { fresh: true, products: [] };
      const activeEvent = event ?? deps.event;
      const ctx = resolveDeconAuthoritativeContext(activeEvent, rawInput);
      if (!ctx.ok) return { fresh: true, products: [] };
      const isShowcaseReadonly = isShowcaseReadonlyDeconContext(activeEvent, ctx, rawInput);
      const job = getDeconJob(jobId);
      if (job === null || !authorizeDeconJobForContext(job, ctx).ok)
        return { fresh: true, products: [] };
      const freshness = checkDeconJobFreshness(
        job,
        isShowcaseReadonly ? { ...jobDeps, readonly: true } : jobDeps,
      );
      if (!freshness.fresh) return { fresh: false, freshReason: freshness.reason, products: [] };
      const products =
        passStem === undefined
          ? listDeconProducts(jobId, pass, unit)
          : listDeconProducts(jobId, pass, unit).filter((p) => p.pass.startsWith(passStem));
      return { fresh: true, products };
    },

    /** `decon:reports`——报告读面双形态，叠加坏 kind 拒收与主进程跨项目/双轨拦截。 */
    async reportsDecon(rawInput: unknown, event?: IpcMainInvokeEvent): Promise<DeconReportsResult> {
      const raw =
        rawInput !== null && typeof rawInput === 'object'
          ? (rawInput as Record<string, unknown>)
          : null;
      const jobId =
        raw !== null && typeof raw.jobId === 'string' && raw.jobId.length > 0 ? raw.jobId : null;
      const kindRaw = raw !== null && typeof raw.kind === 'string' ? raw.kind : null;
      const unit =
        raw !== null && typeof raw.unit === 'string' && raw.unit.length > 0 ? raw.unit : undefined;
      let kind: DeconReportKind | undefined;
      if (kindRaw !== null) {
        const parsed = deconReportKindSchema.safeParse(kindRaw);
        if (!parsed.success) {
          return {
            fresh: true,
            error: 'invalid-input',
            message: `decon:reports kind 串坏（${kindRaw}）——须为 ${DECON_REPORT_KINDS.join('|')} 之一`,
            list: [],
            report: null,
          };
        }
        kind = parsed.data;
      }
      if (jobId === null) return { fresh: true, list: [], report: null };
      const activeEvent = event ?? deps.event;
      const ctx = resolveDeconAuthoritativeContext(activeEvent, rawInput);
      if (!ctx.ok) return { fresh: true, list: [], report: null };
      const isShowcaseReadonly = isShowcaseReadonlyDeconContext(activeEvent, ctx, rawInput);
      const job = getDeconJob(jobId);
      if (job === null || !authorizeDeconJobForContext(job, ctx).ok)
        return { fresh: true, list: [], report: null };
      const freshness = checkDeconJobFreshness(
        job,
        isShowcaseReadonly ? { ...jobDeps, readonly: true } : jobDeps,
      );
      if (!freshness.fresh)
        return { fresh: false, freshReason: freshness.reason, list: [], report: null };
      if (kind !== undefined && unit !== undefined)
        return { fresh: true, list: [], report: getDeconReport(jobId, kind, unit) };
      return { fresh: true, list: listDeconReportMetas(jobId, kind), report: null };
    },

    /** `decon:export-style`——风格维导出，叠加跨项目归属拦截与源材料 adult_only vs 目标项目双轨拦截。 */
    async exportStyleDecon(
      rawInput: unknown,
      event?: IpcMainInvokeEvent,
    ): Promise<DeconExportStyleResult> {
      const raw =
        rawInput !== null && typeof rawInput === 'object'
          ? (rawInput as Record<string, unknown>)
          : null;
      const jobId =
        raw !== null && typeof raw.jobId === 'string' && raw.jobId.length > 0 ? raw.jobId : null;
      const projectId =
        raw !== null && typeof raw.projectId === 'string' && raw.projectId.length > 0
          ? raw.projectId
          : null;
      if (jobId === null || projectId === null) {
        return {
          ok: false,
          error: 'invalid-input',
          message: 'decon:export-style 需要 {jobId, projectId}',
        };
      }
      const activeEvent = event ?? deps.event;
      const record = getProjectById(projectId);
      const projectPath =
        record && !record.deletedAt && typeof record.path === 'string' && record.path.length > 0
          ? record.path
          : null;
      assertNotShowcaseSandboxWrite({
        projectId,
        projectPath: projectPath ?? undefined,
        event: activeEvent,
      });
      if (activeEvent !== undefined) {
        const watchedDir = resolveSenderWatchedProjectDirSafe(activeEvent);
        if (!watchedDir) {
          return {
            ok: false,
            error: 'operation-failed',
            message: '当前窗口未绑定活动项目，禁止导出风格',
          };
        }
        try {
          assertSenderBoundToProject(activeEvent, {
            projectId,
            ...(projectPath ? { projectDir: projectPath } : {}),
            channel: 'decon:export-style',
          });
        } catch {
          return {
            ok: false,
            error: 'operation-failed',
            message: '目标项目与当前打开项目不一致，禁止跨项目导出风格',
          };
        }
      }
      if (projectPath === null) {
        return {
          ok: false,
          error: 'project-not-found',
          message: `项目 ${projectId} 不存在（或无路径）——目标绑定取操作时项目上下文`,
        };
      }
      const job = getDeconJob(jobId);
      if (job === null)
        return { ok: false, error: 'not-found', message: `拆解会话 ${jobId} 不存在` };
      const parsedRef = parseDeconMaterialRef(job.materialRef);
      if (parsedRef === null)
        return {
          ok: false,
          error: 'operation-failed',
          message: `拆解会话 ${jobId} 的材料引用格式无效`,
        };
      if (parsedRef.scope === 'project') {
        const ownerProject = parsedRef.projectId ? getProjectById(parsedRef.projectId) : undefined;
        if (parsedRef.projectId !== projectId || ownerProject?.deletedAt) {
          return {
            ok: false,
            error: 'operation-failed',
            message: '该拆书任务属于其他私有项目或已停用，禁止跨项目导出风格',
          };
        }
      }
      const targetAllowAdult = canManageAuthorDualTrackProject(
        projectPath,
        resolveProjectEffectiveRatingTrack(projectPath).allowAdult,
      );
      const sourceMat = getMaterialRow(parsedRef.materialId);
      if (!targetAllowAdult && isDeconMaterialAdultRestricted(sourceMat)) {
        return {
          ok: false,
          error: 'operation-failed',
          message: '当前目标项目为全龄/受限轨道，禁止将成人轨（adult_only）拆书风格落盘',
        };
      }
      const freshness = checkDeconJobFreshness(job, jobDeps);
      if (!freshness.fresh) {
        return {
          ok: false,
          error: 'operation-failed',
          message: `材料双指纹失配（${freshness.reason}）——风格产物基面已漂移，导出被拒（确认重跑后再导出）`,
        };
      }
      const product = getDeconProduct(jobId, 'p4:style', 'all');
      const payloadParsed =
        product === null ? null : deconStylePayloadSchema.safeParse(product.payload);
      if (payloadParsed === null || !payloadParsed.success) {
        return {
          ok: false,
          error: 'style-payload-missing',
          message: '风格维产物缺失（或形状坏）——先跑完 p4:style（档位维度含 style）再导出',
        };
      }
      const payload = payloadParsed.data;
      const target = path.join(path.resolve(projectPath), 'settings', 'style.md');
      try {
        assertWritableSafePath(target);
        const merged = await withProjectLock(projectPath, () => {
          let existingBody: string | null = null;
          try {
            existingBody = normalizeSettingMdContent(readFileSync(target, 'utf-8')) ?? null;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          }
          const result = mergeDeconStyleCard(
            existingBody,
            payload,
            payload.bookTitle ?? '未命名材料',
          );
          mkdirSync(path.dirname(target), { recursive: true });
          registerSelfWrite(target);
          atomicWriteFileSync(target, result.content, 'utf-8');
          return result;
        });
        try {
          notifyUI({ type: 'file:changed', projectPath, path: '/settings/style.md' });
        } catch {
          // Best-effort UI notification; headless unit tests may omit BrowserWindow mock.
        }
        try {
          const { publishDerivedSourceFileBestEffort } = await import('./projectFileIpc');
          await publishDerivedSourceFileBestEffort(projectPath, target, merged.content);
        } catch {
          // Best-effort derived index sync; never fail style export after disk write.
        }
        return { ok: true, writtenSections: merged.writtenSections };
      } catch (err) {
        if (isShowcaseSandboxReadonlyError(err)) throw err;
        getLogger().warn({ err: errMsg(err), jobId, projectId }, 'decon:export-style write failed');
        return { ok: false, error: 'operation-failed', message: errMsg(err) };
      }
    },

    /** `decon:list-plot-ruler-sources`——可导入拆书标尺源清单（项目隔离 + 全局/项目 adult_only 双轨拦截）。 */
    async listPlotRulerSourcesDecon(
      rawInput: unknown,
      event?: IpcMainInvokeEvent,
    ): Promise<DeconListPlotRulerSourcesResult> {
      const parsedInput = deconListPlotRulerSourcesInputSchema.safeParse(rawInput ?? {});
      if (!parsedInput.success) {
        return {
          ok: false,
          error: 'invalid-input',
          message:
            'decon:list-plot-ruler-sources 入参形态无效（支持可选 { projectPath?, projectId?, readyOnly? }）',
          sources: [],
        };
      }
      const mergedInput =
        rawInput !== null && typeof rawInput === 'object'
          ? { ...(rawInput as Record<string, unknown>), ...parsedInput.data }
          : parsedInput.data;
      const activeEvent = event ?? deps.event;
      const ctx = resolveDeconAuthoritativeContext(activeEvent, mergedInput);
      if (!ctx.ok) {
        return {
          ok: false,
          error: ctx.error === 'project-mismatch' ? 'invalid-input' : ctx.error,
          message: ctx.message,
          sources: [],
        };
      }
      const isShowcaseReadonly = isShowcaseReadonlyDeconContext(activeEvent, ctx, mergedInput);
      try {
        const sources: DeconPlotRulerSourceItem[] = [];
        for (const job of listDeconJobs()) {
          const auth = authorizeDeconJobForContext(job, ctx);
          if (!auth.ok) continue;
          const { parsedRef, material } = auth;
          const freshness = checkDeconJobFreshness(
            job,
            isShowcaseReadonly ? { ...jobDeps, readonly: true } : jobDeps,
          );
          const statsProduct = getDeconProduct(job.jobId, 'p3b', 'stats');
          const statsParsed =
            statsProduct === null ? null : deconStatsPayloadSchema.safeParse(statsProduct.payload);
          const hasP3Metrics = statsParsed !== null && statsParsed.success;
          if (parsedInput.data.readyOnly === true && (!freshness.fresh || !hasP3Metrics)) continue;
          sources.push({
            jobId: job.jobId,
            materialId: parsedRef.materialId,
            materialRef: job.materialRef,
            scope: parsedRef.scope,
            projectId: parsedRef.projectId,
            title: material?.name?.trim() || job.jobId,
            tier: job.tier,
            status: job.status,
            fresh: freshness.fresh,
            ...(freshness.fresh ? {} : { freshReason: freshness.reason }),
            hasP3Metrics,
            chapterCount: hasP3Metrics
              ? statsParsed.data.book.chapterCount
              : (material?.chapters.length ?? 0),
            charCount: hasP3Metrics
              ? statsParsed.data.book.charCount
              : (material?.quality.charCount ?? 0),
            highlightCount: hasP3Metrics ? statsParsed.data.book.highlightCount : 0,
            arcCount: hasP3Metrics ? statsParsed.data.arcs.length : 0,
            updatedAt: job.updatedAt,
          });
        }
        sources.sort(
          (a, b) =>
            (b.fresh && b.hasP3Metrics ? 1 : 0) - (a.fresh && a.hasP3Metrics ? 1 : 0) ||
            b.updatedAt.localeCompare(a.updatedAt) ||
            a.jobId.localeCompare(b.jobId),
        );
        return { ok: true, sources };
      } catch (err) {
        getLogger().warn({ err: errMsg(err) }, 'decon:list-plot-ruler-sources query failed');
        return {
          ok: false,
          error: 'operation-failed',
          message: `读取拆书标尺源列表失败：${errMsg(err)}`,
          sources: [],
        };
      }
    },

    /** `decon:export-plot-ruler`——拆书 P3 计量 → 节奏标尺桥接（项目隔离 + 全局/项目 adult_only 双轨拦截）。 */
    async exportPlotRulerDecon(
      rawInput: unknown,
      event?: IpcMainInvokeEvent,
    ): Promise<DeconExportPlotRulerResult> {
      const parsedInput = deconExportPlotRulerInputSchema.safeParse(rawInput);
      if (!parsedInput.success) {
        return {
          ok: false,
          error: 'invalid-input',
          message:
            'decon:export-plot-ruler 需要有效的 { jobId, projectPath?, projectId?, genreHint? }',
        };
      }
      const { jobId, projectPath, projectId, genreHint } = parsedInput.data;
      const mergedInput =
        rawInput !== null && typeof rawInput === 'object'
          ? { ...(rawInput as Record<string, unknown>), projectPath, projectId }
          : { projectPath, projectId };
      const ctx = resolveDeconAuthoritativeContext(event ?? deps.event, mergedInput);
      if (!ctx.ok) {
        return {
          ok: false,
          error: ctx.error === 'project-not-found' ? 'project-mismatch' : ctx.error,
          message: ctx.message,
        };
      }
      const fallbackPreset =
        genreHint !== undefined ? recommendGenrePlotRulerPreset(null, genreHint) : undefined;
      try {
        const job = getDeconJob(jobId);
        if (job === null)
          return {
            ok: false,
            error: 'not-found',
            message: `拆解会话 ${jobId} 不存在`,
            ...(fallbackPreset ? { recommendedPreset: fallbackPreset } : {}),
          };
        const auth = authorizeDeconJobForContext(job, ctx);
        if (!auth.ok) {
          if (auth.reason === 'project-mismatch') {
            return {
              ok: false,
              error: 'project-mismatch',
              message: '该拆书任务属于其他私有项目或已停用，禁止跨项目导出节奏标尺',
            };
          }
          if (auth.reason === 'adult-restricted') {
            return {
              ok: false,
              error: 'operation-failed',
              message: '当前目标项目/轨道未授权成人内容，禁止导出成人轨（adult_only）拆书节奏标尺',
              ...(fallbackPreset ? { recommendedPreset: fallbackPreset } : {}),
            };
          }
          return {
            ok: false,
            error: 'operation-failed',
            message: `拆解会话 ${jobId} 的材料引用格式无效`,
            ...(fallbackPreset ? { recommendedPreset: fallbackPreset } : {}),
          };
        }
        const freshness = checkDeconJobFreshness(job, jobDeps);
        if (!freshness.fresh) {
          return {
            ok: false,
            error: 'stale-or-cancelled',
            message:
              freshness.reason === 'cancelled'
                ? '该拆书任务已取消，无法导出节奏标尺；请选择其他有效拆书源'
                : '该拆书任务源材料已变更（双指纹失配），请确认重跑 P3 计量后再导出',
            ...(fallbackPreset ? { recommendedPreset: fallbackPreset } : {}),
          };
        }
        const statsProduct = getDeconProduct(jobId, 'p3b', 'stats');
        const statsParsed =
          statsProduct === null ? null : deconStatsPayloadSchema.safeParse(statsProduct.payload);
        if (statsParsed === null || !statsParsed.success) {
          return {
            ok: false,
            error: 'p3-metrics-missing',
            message:
              '该拆书任务尚未产出 P3b 节奏计量统计（或数据不完整），请先完成 P3 阶段或暂用推荐流派预设',
            recommendedPreset: recommendGenrePlotRulerPreset(null, genreHint),
          };
        }
        const labelsByChapter = new Map<number, DeconChapterLabels>();
        for (const row of listDeconProducts(jobId, 'p3a')) {
          const parsedLabel = deconChapterLabelsSchema.safeParse(row.payload);
          const chapterIdx = Number(row.unit);
          if (parsedLabel.success && Number.isInteger(chapterIdx) && chapterIdx >= 0)
            labelsByChapter.set(chapterIdx, parsedLabel.data);
        }
        const sourceDeconTitle = auth.material?.name?.trim() || jobId;
        const profile = derivePlotRulerFromDeconMetrics({
          stats: statsParsed.data,
          sourceDeconTitle,
          jobId,
          labelsByChapter: labelsByChapter.size > 0 ? labelsByChapter : undefined,
          generatedAt: now().toISOString(),
        });
        return {
          ok: true,
          jobId,
          sourceDeconTitle,
          profile,
          metricsSummary: summarizeDeconStatsForPlotRuler(
            statsParsed.data,
            labelsByChapter.size > 0,
          ),
          recommendedPreset: recommendGenrePlotRulerPreset(profile, genreHint),
        };
      } catch (err) {
        getLogger().warn({ err: errMsg(err), jobId }, 'decon:export-plot-ruler failed');
        return {
          ok: false,
          error: 'operation-failed',
          message: `导出拆书节奏标尺失败：${errMsg(err)}`,
          ...(fallbackPreset ? { recommendedPreset: fallbackPreset } : {}),
        };
      }
    },
  };
}

let registeredDeconHandlers: DeconIpcHandlers | null = null;

function normalizeDeconProjectPathForCompare(rawPath: string): string {
  const folded = foldPathForDenyOrKey(path.resolve(rawPath.trim()));
  return /^[a-z]:/i.test(folded) ? folded.toLowerCase() : folded;
}

function resolveDeconProjectForPath(
  projectPath: string | undefined,
): { projectId: string; path: string } | null {
  if (!projectPath || !projectPath.trim()) return null;
  const trimmed = projectPath.trim();
  const resolved = path.resolve(trimmed);
  const directCandidate = [getProject(trimmed), getProject(resolved)].find(
    (p) => p && !p.deletedAt,
  );
  if (directCandidate) {
    return { projectId: directCandidate.projectId, path: directCandidate.path ?? resolved };
  }
  const targetKey = normalizeDeconProjectPathForCompare(resolved);
  const matched = listProjects().find(
    (p) => !p.deletedAt && p.path && normalizeDeconProjectPathForCompare(p.path) === targetKey,
  );
  return matched ? { projectId: matched.projectId, path: matched.path ?? resolved } : null;
}

/**
 * 校验拆书标尺只读 IPC 的项目上下文隔离：
 * - 未传 projectPath/projectId：只允许访问全局车道（`allowedProjectId = null`）；
 * - 传 projectPath：先走 `assertSafePath` + `assertWithinProject` 防逃逸，再映射到注册项目；
 * - 并传 projectPath 与 projectId：强制核对指向同一项目目录。
 */
function resolveValidatedDeconProjectScope(input: { projectPath?: string; projectId?: string }):
  | { ok: true; allowedProjectId: string | null }
  | {
      ok: false;
      error: 'invalid-input' | 'project-not-found' | 'project-mismatch';
      message: string;
    } {
  const hasPath = typeof input.projectPath === 'string' && input.projectPath.trim().length > 0;
  const hasId = typeof input.projectId === 'string' && input.projectId.trim().length > 0;
  if (!hasPath && !hasId) {
    return { ok: true, allowedProjectId: null };
  }

  let resolvedPath: string | null = null;
  let projByPath: { projectId: string; path: string } | null = null;
  if (hasPath) {
    resolvedPath = path.resolve(input.projectPath!.trim());
    try {
      assertSafePath(resolvedPath);
      assertWithinProject(resolvedPath, resolvedPath);
    } catch (err) {
      return {
        ok: false,
        error: 'invalid-input',
        message: `项目路径未通过安全边界校验：${errMsg(err)}`,
      };
    }
    projByPath = resolveDeconProjectForPath(resolvedPath);
  }

  if (hasId) {
    const targetId = input.projectId!.trim();
    const projById = getProjectById(targetId);
    if (projById === undefined || projById.deletedAt) {
      return { ok: false, error: 'project-not-found', message: `项目 ${targetId} 不存在` };
    }
    if (resolvedPath !== null) {
      if (projByPath !== null && projByPath.projectId !== targetId) {
        return {
          ok: false,
          error: 'project-mismatch',
          message: '传入的 projectPath 与 projectId 指向不同项目',
        };
      }
      if (typeof projById.path === 'string' && projById.path.trim().length > 0) {
        try {
          assertWithinProject(projById.path, resolvedPath);
        } catch {
          return {
            ok: false,
            error: 'project-mismatch',
            message: '传入的 projectPath 不在指定项目目录内',
          };
        }
      }
    }
    return { ok: true, allowedProjectId: projById.projectId };
  }

  return { ok: true, allowedProjectId: projByPath?.projectId ?? null };
}

function readGlobalDeconAllowAdult(): boolean {
  try {
    return getScopePrefs().includeLocalAdultRail === true;
  } catch {
    return false;
  }
}

function isDeconMaterialAdultRestricted(material: Material | null): boolean {
  if (material === null) return false;
  return (
    detectConservativeRatingScope({
      explicitScope: material.ratingScope,
      name: material.name,
      filePath: material.provenance.sourcePath,
      title: material.provenance.description ?? undefined,
    }) === 'adult_only'
  );
}

function isShowcaseReadonlyDeconContext(
  event: IpcMainInvokeEvent | undefined,
  ctx: { allowedProjectId: string | null; activeProjectDir: string | null },
  rawInput?: unknown,
): boolean {
  const rec =
    rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : undefined;
  return (
    resolveExecutionPolicy({
      event,
      projectId: ctx.allowedProjectId ?? rec?.projectId,
      projectDir: ctx.activeProjectDir ?? rec?.projectDir,
      projectPath: rec?.projectPath,
    }).mode === 'showcase-readonly'
  );
}

function resolveDeconAuthoritativeContext(
  event: IpcMainInvokeEvent | undefined,
  rawInput: unknown,
):
  | {
      ok: true;
      allowedProjectId: string | null;
      activeProjectDir: string | null;
      allowAdult: boolean;
    }
  | {
      ok: false;
      error: 'invalid-input' | 'project-not-found' | 'project-mismatch';
      message: string;
    } {
  const rec =
    rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
  const explicitProjectId =
    typeof rec.projectId === 'string' && rec.projectId.trim() ? rec.projectId.trim() : undefined;
  const explicitProjectDir =
    typeof rec.projectPath === 'string' && rec.projectPath.trim()
      ? rec.projectPath.trim()
      : typeof rec.projectDir === 'string' && rec.projectDir.trim()
        ? rec.projectDir.trim()
        : undefined;
  const watchedDir = resolveSenderWatchedProjectDirSafe(event);
  if (watchedDir) {
    const activeDir = path.resolve(watchedDir);
    const watchedProj = resolveDeconProjectForPath(activeDir);
    const isShowcase =
      resolveExecutionPolicy({ event, projectDir: activeDir }).mode === 'showcase-readonly';
    const watchedProjectId = watchedProj?.projectId ?? (isShowcase ? '00000' : null);
    if (explicitProjectDir) {
      try {
        assertSafePath(path.resolve(explicitProjectDir));
      } catch (err) {
        return {
          ok: false,
          error: 'invalid-input',
          message: `项目路径未通过安全边界校验：${errMsg(err)}`,
        };
      }
    }
    if (explicitProjectId || explicitProjectDir) {
      try {
        assertSenderBoundToProject(event, {
          ...(explicitProjectId ? { projectId: explicitProjectId } : {}),
          ...(explicitProjectDir ? { projectDir: explicitProjectDir } : {}),
          channel: 'decon',
        });
      } catch {
        return { ok: false, error: 'project-mismatch', message: '请求的项目与当前打开项目不一致' };
      }
    }
    const allowAdult = isShowcase
      ? false
      : canManageAuthorDualTrackProject(
          activeDir,
          resolveProjectEffectiveRatingTrack(activeDir).allowAdult,
        );
    return {
      ok: true,
      allowedProjectId: watchedProjectId,
      activeProjectDir: activeDir,
      allowAdult,
    };
  }
  if (explicitProjectDir || explicitProjectId) {
    if (event !== undefined) {
      return {
        ok: false,
        error: 'project-mismatch',
        message: '当前窗口未绑定活动项目，禁止跨项目访问拆书数据',
      };
    }
    const scopeCheck = resolveValidatedDeconProjectScope({
      projectPath: explicitProjectDir,
      projectId: explicitProjectId,
    });
    if (!scopeCheck.ok) return scopeCheck;
    const ownerPath = scopeCheck.allowedProjectId
      ? getProjectById(scopeCheck.allowedProjectId)?.path
      : undefined;
    const activeDir = ownerPath
      ? path.resolve(ownerPath)
      : explicitProjectDir
        ? path.resolve(explicitProjectDir)
        : null;
    if (!activeDir)
      return { ok: true, allowedProjectId: null, activeProjectDir: null, allowAdult: false };
    const isShowcase =
      resolveExecutionPolicy({
        event,
        projectId: scopeCheck.allowedProjectId ?? undefined,
        projectDir: activeDir,
      }).mode === 'showcase-readonly';
    const allowAdult = isShowcase
      ? false
      : canManageAuthorDualTrackProject(
          activeDir,
          resolveProjectEffectiveRatingTrack(activeDir).allowAdult,
        );
    return {
      ok: true,
      allowedProjectId: scopeCheck.allowedProjectId,
      activeProjectDir: activeDir,
      allowAdult,
    };
  }
  const decision = resolveProjectEffectiveRatingTrack(undefined, {
    globalExplicitAllowAdult: readGlobalDeconAllowAdult(),
  });
  return {
    ok: true,
    allowedProjectId: null,
    activeProjectDir: null,
    allowAdult: decision.allowAdult && (rec.allowAdult === undefined || rec.allowAdult === true),
  };
}

function authorizeDeconMaterialForContext(
  material: Material,
  ctx: { allowedProjectId: string | null; allowAdult: boolean },
): { ok: true } | { ok: false; reason: 'project-mismatch' | 'adult-restricted'; message: string } {
  if (material.scope === 'project') {
    if (ctx.allowedProjectId === null || material.projectId !== ctx.allowedProjectId) {
      return {
        ok: false,
        reason: 'project-mismatch',
        message: '该材料属于其他私有项目或当前未绑定对应项目，禁止跨项目拆书',
      };
    }
    const ownerProject = material.projectId ? getProjectById(material.projectId) : undefined;
    if (ownerProject?.deletedAt) {
      return {
        ok: false,
        reason: 'project-mismatch',
        message: '该材料所属项目已停用，禁止跨项目拆书',
      };
    }
  }
  if (!ctx.allowAdult && isDeconMaterialAdultRestricted(material)) {
    return {
      ok: false,
      reason: 'adult-restricted',
      message: '当前项目或轨道未授权成人内容，禁止对成人轨（adult_only）材料创建拆书任务',
    };
  }
  return { ok: true };
}

function authorizeDeconJobForContext(
  job: DeconJob,
  ctx: { allowedProjectId: string | null; allowAdult: boolean },
):
  | {
      ok: true;
      parsedRef: NonNullable<ReturnType<typeof parseDeconMaterialRef>>;
      material: Material | null;
    }
  | { ok: false; reason: 'invalid-ref' | 'project-mismatch' | 'adult-restricted' } {
  const parsedRef = parseDeconMaterialRef(job.materialRef);
  if (parsedRef === null) return { ok: false, reason: 'invalid-ref' };
  if (parsedRef.scope === 'project') {
    if (ctx.allowedProjectId === null || parsedRef.projectId !== ctx.allowedProjectId)
      return { ok: false, reason: 'project-mismatch' };
    const ownerProject = parsedRef.projectId ? getProjectById(parsedRef.projectId) : undefined;
    if (ownerProject?.deletedAt) return { ok: false, reason: 'project-mismatch' };
  }
  const material = getMaterialRow(parsedRef.materialId);
  if (!ctx.allowAdult && isDeconMaterialAdultRestricted(material))
    return { ok: false, reason: 'adult-restricted' };
  return { ok: true, parsedRef, material };
}

function resolveAuthorizedDeconMutationJob(
  jobId: string,
  event: IpcMainInvokeEvent | undefined,
  rawInput: unknown,
):
  | { ok: true; job: DeconJob }
  | { ok: false; reason: 'invalid-input' | 'not-found' | 'forbidden'; message: string } {
  const ctx = resolveDeconAuthoritativeContext(event, rawInput);
  if (!ctx.ok) {
    return {
      ok: false,
      reason: ctx.error === 'invalid-input' ? 'invalid-input' : 'forbidden',
      message: ctx.message,
    };
  }
  const job = getDeconJob(jobId);
  if (job === null) return { ok: false, reason: 'not-found', message: `拆解会话 ${jobId} 不存在` };
  const auth = authorizeDeconJobForContext(job, ctx);
  if (!auth.ok) {
    const message =
      auth.reason === 'project-mismatch'
        ? '该拆书任务属于其他私有项目或已停用，禁止跨项目操作'
        : auth.reason === 'adult-restricted'
          ? '当前项目或轨道未授权成人内容，禁止操作成人轨（adult_only）拆书任务'
          : `拆解会话 ${jobId} 的材料引用格式无效`;
    return { ok: false, reason: 'forbidden', message };
  }
  return { ok: true, job };
}

/** 启动期对账：将无内存活跃管线的 running 拆书任务对账为可恢复 paused。 */
export function reconcileOrphanDeconJobs(): number {
  return reconcileOrphanRunningDeconJobs(isDeconPipelineInflight);
}

/** 探测异常中断未完结的拆书任务（自动将无内存活跃管线的 running 任务对账为可恢复 paused）。 */
export function listInterruptedDeconJobs(
  projectPath?: string,
  opts?: { includeAdultRestricted?: boolean },
): InterruptedWorkItem[] {
  const isShowcaseReadonly =
    projectPath !== undefined &&
    resolveExecutionPolicy({ projectPath }).mode === 'showcase-readonly';
  if (!isShowcaseReadonly) {
    reconcileOrphanRunningDeconJobs(isDeconPipelineInflight);
  }
  const proj = resolveDeconProjectForPath(projectPath);
  const jobs = listDeconJobs();
  const items: InterruptedWorkItem[] = [];
  for (const job of jobs) {
    if (job.status !== 'paused' || job.error !== DECON_INTERRUPTED_NOTE) continue;
    if (isDeconPipelineInflight(job.jobId)) continue;
    const parsedRef = parseDeconMaterialRef(job.materialRef);
    const material = parsedRef ? getMaterialRow(parsedRef.materialId) : null;
    if (projectPath !== undefined) {
      if (!proj || material?.scope !== 'project' || material.projectId !== proj.projectId) {
        continue;
      }
    }
    const ownerProject =
      material?.scope === 'project' && material.projectId !== null
        ? getProjectById(material.projectId)
        : undefined;
    if (ownerProject?.deletedAt) continue;
    const itemProjectPath =
      material?.scope === 'project' && material.projectId !== null
        ? (ownerProject?.path ?? (proj?.projectId === material.projectId ? proj.path : undefined))
        : undefined;
    if (!opts?.includeAdultRestricted && isDeconMaterialAdultRestricted(material)) {
      const allowAdult =
        !isShowcaseSandboxTarget({
          projectId: material?.projectId ?? undefined,
          projectPath: itemProjectPath,
        }) &&
        canManageAuthorDualTrackProject(
          itemProjectPath,
          resolveProjectEffectiveRatingTrack(itemProjectPath).allowAdult,
        );
      if (!allowAdult) continue;
    }
    const passStates = listDeconPassStates(job.jobId);
    const donePasses = passStates.filter((p) => p.status === 'done').length;
    const parsedTime = Date.parse(job.updatedAt);
    items.push({
      kind: 'decon',
      id: job.jobId,
      ...(itemProjectPath ? { projectPath: itemProjectPath } : {}),
      title: `拆书任务 · ${material?.name ?? job.jobId}`,
      detail: job.error ?? undefined,
      status: 'interrupted',
      updatedAt: Number.isFinite(parsedTime) ? parsedTime : Date.now(),
      completedNodeCount: donePasses,
      ...(passStates.length > 0 ? { totalNodeCount: passStates.length } : {}),
      resumable: true,
    });
  }
  return items;
}

/** 一键恢复或忽略异常中断的拆书任务。 */
export async function recoverInterruptedDeconJobs(
  input: {
    projectPath?: string;
    itemIds?: readonly string[];
    action: 'resume' | 'dismiss';
  },
  customHandlers?: DeconIpcHandlers,
): Promise<{
  resumedIds: string[];
  dismissedIds: string[];
  failed: RecoverInterruptedWorkFailure[];
}> {
  const candidates = listInterruptedDeconJobs(input.projectPath, {
    includeAdultRestricted: input.action === 'dismiss',
  });
  const filterSet = input.itemIds ? new Set(input.itemIds) : null;
  const targets = filterSet ? candidates.filter((c) => filterSet.has(c.id)) : candidates;
  const resumedIds: string[] = [];
  const dismissedIds: string[] = [];
  const failed: RecoverInterruptedWorkFailure[] = [];
  if (targets.length === 0) return { resumedIds, dismissedIds, failed };

  if (input.action === 'dismiss') {
    for (const item of targets) {
      if (dismissInterruptedDeconJob(item.id)) {
        dismissedIds.push(item.id);
      } else {
        failed.push({ id: item.id, kind: 'decon', error: '拆解记录已不存在或状态已变更' });
      }
    }
    return { resumedIds, dismissedIds, failed };
  }

  const handlers = customHandlers ?? registeredDeconHandlers ?? createDeconIpcHandlers();
  for (const item of targets) {
    const targetProjectPath = item.projectPath ?? input.projectPath;
    const res = await handlers.startDecon({
      jobId: item.id,
      ...(targetProjectPath ? { projectPath: targetProjectPath } : {}),
    });
    if (res.ok) {
      resumedIds.push(item.id);
    } else {
      failed.push({ id: item.id, kind: 'decon', error: res.message });
    }
  }
  return { resumedIds, dismissedIds, failed };
}

/**
 * 注册拆解管线通道（registerAllIpc 恰调一次；同 channel 二次 ipcMain.handle 会抛错——
 * spec/shell/ipc-handlers.md 注册纪律）。E10.3b W3b：+ decon:approve-review（闸门确认）；
 * W5：+ decon:products / decon:reports（读面）/ decon:export-style（风格导出）；W7 小补③：
 * + decon:confirm-rerun（stale 确认重跑）。
 */
function extractDeconShowcaseTarget(event: IpcMainInvokeEvent | undefined, input: unknown) {
  const rec = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const materialRef = typeof rec.materialRef === 'string' ? rec.materialRef.trim() : '';
  let resolvedProjectId: unknown =
    rec.projectId ?? (materialRef.startsWith('project:00000:') ? '00000' : undefined);
  let resolvedProjectPath: unknown = rec.projectPath ?? rec.targetProjectPath;

  if (!resolvedProjectId && typeof rec.materialId === 'string' && rec.materialId.trim()) {
    try {
      const mat = getMaterialRow(rec.materialId.trim());
      if (mat?.scope === 'project' && mat.projectId) {
        resolvedProjectId = mat.projectId;
      }
    } catch {
      // DB unavailable in isolated unit tests — fall through to explicit/sender checks.
    }
  }
  if (!resolvedProjectId && typeof rec.jobId === 'string' && rec.jobId.trim()) {
    try {
      const job = getDeconJob(rec.jobId.trim());
      const ref = typeof job?.materialRef === 'string' ? job.materialRef.trim() : '';
      if (ref) {
        const prefixMatch = ref.match(/^project:([^:]+):/);
        if (prefixMatch?.[1]) {
          resolvedProjectId = prefixMatch[1];
        } else {
          const mat = getMaterialRow(ref);
          if (mat?.scope === 'project' && mat.projectId) {
            resolvedProjectId = mat.projectId;
          }
        }
      }
    } catch {
      // DB unavailable in isolated unit tests — fall through to explicit/sender checks.
    }
  }
  if (!resolvedProjectPath && typeof resolvedProjectId === 'string' && resolvedProjectId.trim()) {
    try {
      const proj = getProjectById(resolvedProjectId.trim());
      if (proj?.path) resolvedProjectPath = proj.path;
    } catch {
      // Ignore registry lookup errors in partial mocks.
    }
  }

  return {
    ...(event ? { event } : {}),
    projectId: resolvedProjectId,
    projectPath: resolvedProjectPath,
    projectDir: rec.projectDir,
  };
}

export function registerDeconIpc(): void {
  const handlers = createDeconIpcHandlers();
  registeredDeconHandlers = handlers;
  const extractTarget = (input: unknown) => extractDeconShowcaseTarget(undefined, input);

  registerGuardedIpc('decon:create', {
    frame: 'main',
    sandboxPolicy: 'deny-showcase-billing',
    extractSandboxTarget: extractTarget,
    handler: (e, input: unknown) => {
      assertNotShowcaseSandboxBilling(extractDeconShowcaseTarget(e, input));
      return handlers.createDecon(input, e);
    },
  });
  registerGuardedIpc('decon:start', {
    frame: 'main',
    extractSandboxTarget: extractTarget,
    handler: (e, input: unknown) => {
      assertNotShowcaseSandboxBilling(extractDeconShowcaseTarget(e, input));
      return handlers.startDecon(input, e);
    },
  });
  registerGuardedIpc('decon:pause', {
    frame: 'main',
    extractSandboxTarget: extractTarget,
    handler: (e, input: unknown) => {
      assertNotShowcaseSandboxWrite(extractDeconShowcaseTarget(e, input));
      return handlers.pauseDecon(input, e);
    },
  });
  registerGuardedIpc('decon:cancel', {
    frame: 'main',
    extractSandboxTarget: extractTarget,
    handler: (e, input: unknown) => {
      assertNotShowcaseSandboxWrite(extractDeconShowcaseTarget(e, input));
      return handlers.cancelDecon(input, e);
    },
  });
  registerGuardedIpc('decon:delete', {
    frame: 'main',
    extractSandboxTarget: extractTarget,
    handler: (e, input: unknown) => {
      assertNotShowcaseSandboxWrite(extractDeconShowcaseTarget(e, input));
      return handlers.deleteDecon(input, e);
    },
  });
  registerGuardedIpc('decon:get', {
    frame: 'main',
    handler: (e, input: unknown) => handlers.getDecon(input, e),
  });
  registerGuardedIpc('decon:list', {
    frame: 'main',
    handler: (e, input: unknown) => handlers.listDecon(input, e),
  });
  registerGuardedIpc('decon:approve-review', {
    frame: 'main',
    sandboxPolicy: 'deny-showcase-billing',
    extractSandboxTarget: extractTarget,
    handler: (e, input: unknown) => {
      assertNotShowcaseSandboxBilling(extractDeconShowcaseTarget(e, input));
      return handlers.approveDeconReview(input, e);
    },
  });
  registerGuardedIpc('decon:confirm-rerun', {
    frame: 'main',
    extractSandboxTarget: extractTarget,
    handler: (e, input: unknown) => {
      assertNotShowcaseSandboxBilling(extractDeconShowcaseTarget(e, input));
      return handlers.confirmRerunDecon(input, e);
    },
  });
  registerGuardedIpc('decon:products', {
    frame: 'main',
    handler: (e, input: unknown) => handlers.productsDecon(input, e),
  });
  registerGuardedIpc('decon:reports', {
    frame: 'main',
    handler: (e, input: unknown) => handlers.reportsDecon(input, e),
  });
  registerGuardedIpc('decon:export-style', {
    frame: 'main',
    extractSandboxTarget: extractTarget,
    handler: (e, input: unknown) => {
      assertNotShowcaseSandboxWrite(extractDeconShowcaseTarget(e, input));
      return handlers.exportStyleDecon(input, e);
    },
  });
  registerGuardedIpc('decon:list-plot-ruler-sources', {
    frame: 'main',
    handler: (e, input: unknown) => handlers.listPlotRulerSourcesDecon(input, e),
  });
  registerGuardedIpc('decon:export-plot-ruler', {
    frame: 'main',
    extractSandboxTarget: extractTarget,
    handler: (e, input: unknown) => {
      assertNotShowcaseSandboxWrite(extractDeconShowcaseTarget(e, input));
      return handlers.exportPlotRulerDecon(input, e);
    },
  });
}
