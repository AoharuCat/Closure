import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  DeconBudget,
  DeconCost,
  DeconJob,
  DeconProgressEvent,
  DeconUnitErrorKind,
  GenerationFinishReason,
  Material,
} from '@closure/shared-contracts';
import { piNativeMarkdownOutputAllocationSchema } from '@closure/shared-contracts';
import {
  getDeconJob,
  updateDeconJobStatus,
  upsertDeconJob,
  upsertDeconPassState,
} from '../db/closure-decon';
import {
  DECON_CHARS_PER_TOKEN,
  accumulateDeconCost,
  applyDeconCostUpdate,
  wouldExceedDeconBudget,
  type DeconCallCostDelta,
  type DeconCostUpdatePayload,
} from './deconBudget';
export { applyDeconCostUpdate, type DeconCallCostDelta, type DeconCostUpdatePayload };
import { transitionDeconJob, extractMaterialId } from './deconJob';
import {
  derivedRelPathForMaterial,
  getGlobalMaterialsRoot,
  getMaterialRow,
} from '../db/materialIndexer';
import { getProjectById } from '../db/projectRepository';
import type { DeconGenerateSlot, DeconGenerateText } from './deconLlmCore';

export {
  cancelInflightDeconPipeline,
  isDeconPipelineInflight,
  registerInflightDeconPipeline,
  type DeconPipelineHandle,
} from './deconInflight';

export function deconErrMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isDeconLengthExhaustedError(err: unknown): boolean {
  const msg = deconErrMsg(err);
  return /cut at its length|whole output spent on reasoning|finish[_ ]?reason\s*[=:]\s*['"]?length\b/i.test(
    msg,
  );
}

export function isDeconOutputCapExceededError(err: unknown): boolean {
  return /native-operation-output-cap-exceeded/i.test(deconErrMsg(err));
}

export function sha256DeconContent(content: string): string {
  return `sha256:${createHash('sha256').update(content, 'utf-8').digest('hex')}`;
}

export const DECON_STALE_NOTE = '材料双指纹失配（原件或派生 .md 已变更）——锚点整体漂移，须确认重跑';

function projectMaterialsRootDir(projectId: string): string | null {
  const record = getProjectById(projectId);
  const projectPath = record?.path;
  if (typeof projectPath !== 'string' || projectPath.length === 0) return null;
  return path.join(path.resolve(projectPath), 'materials');
}

export function readDeconDerivedTextFor(material: Material): string | null {
  const derivedRel = derivedRelPathForMaterial(material);
  if (derivedRel === null) return null;
  const root =
    material.scope === 'global'
      ? getGlobalMaterialsRoot()
      : material.projectId !== null
        ? projectMaterialsRootDir(material.projectId)
        : null;
  if (root === null) return null;
  try {
    const raw = readFileSync(path.join(root, derivedRel), 'utf-8');
    const stripped = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return stripped.replace(/\r\n?/g, '\n');
  } catch {
    return null;
  }
}

export function estimateDeconCallTokens(
  system: string | undefined,
  user: string,
  maxTokens: number,
): number {
  return Math.ceil(((system ?? '').length + user.length) / DECON_CHARS_PER_TOKEN) + maxTokens;
}

export function actualDeconCallTokens(
  system: string | undefined,
  user: string,
  outText: string,
): number {
  return Math.ceil(((system ?? '').length + user.length + outText.length) / DECON_CHARS_PER_TOKEN);
}

export interface DeconUsageLike {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export function resolveDeconActualTokens(
  system: string | undefined,
  user: string,
  outText: string,
  usage?: DeconUsageLike,
): { tokens: number; estimated: boolean } {
  const total =
    usage?.totalTokens ??
    (typeof usage?.promptTokens === 'number' && typeof usage?.completionTokens === 'number'
      ? usage.promptTokens + usage.completionTokens
      : undefined);
  if (typeof total === 'number' && total > 0)
    return { tokens: Math.round(total), estimated: false };
  return { tokens: actualDeconCallTokens(system, user, outText), estimated: true };
}

export class DeconJobGoneError extends Error {
  constructor(jobId: string) {
    super(`拆解会话 ${jobId} 已删除——cost 回写中止（不复活行）`);
    this.name = 'DeconJobGoneError';
  }
}

export function writeDeconCost(
  jobId: string,
  _fallbackJob: DeconJob,
  cost: DeconCost,
  updatedAt: string,
): void {
  const current = getDeconJob(jobId);
  if (current === null) throw new DeconJobGoneError(jobId);
  upsertDeconJob({ ...current, cost, updatedAt });
}

// ── job 运行门 + 边界判别（CR-7：paused/cancelled 显式三态）+ pass 落库小助手 ──

/** 运行门/边界停走判别（显式停因——runner 映射各自结果态，progress 事件如实报）。 */
export type DeconRunGateStop = 'paused' | 'cancelled' | 'stale' | 'not-found' | 'invalid-status';

export type DeconRunGate =
  | { ok: true; job: DeconJob }
  | { ok: false; stop: DeconRunGateStop; message: string };

/** pass 执行面 job 门：存在 + running（否则返回显式停因）。 */
export function loadRunningDeconJob(jobId: string): DeconRunGate {
  const job = getDeconJob(jobId);
  if (job === null)
    return { ok: false, stop: 'not-found', message: `拆解会话 ${jobId} 不存在（或已删除）` };
  if (job.status === 'running') return { ok: true, job };
  if (job.status === 'paused') {
    return { ok: false, stop: 'paused', message: '会话已暂停——须先 start/resume 再执行 pass' };
  }
  if (job.status === 'cancelled') {
    return { ok: false, stop: 'cancelled', message: '会话已取消（终态）——重拆走新 job' };
  }
  if (job.status === 'stale') {
    return { ok: false, stop: 'stale', message: DECON_STALE_NOTE };
  }
  return {
    ok: false,
    stop: 'invalid-status',
    message: `会话状态 ${job.status} 非 running——pass 执行面须先 start/resume（capped 先调预算）`,
  };
}

/** 章域边界停走判别结果（各 runner 的中断韧性面——CR-7 如实映射）。 */
export type DeconBoundaryStop =
  | { status: 'paused' }
  | { status: 'cancelled' }
  | { status: 'stale'; message: string }
  | { status: 'failed'; message: string };

/** 边界停走判别（章/域边界调用——job 状态被外部翻态或删除即停）。 */
export function checkDeconRunBoundary(jobId: string): DeconBoundaryStop | null {
  const live = getDeconJob(jobId);
  if (live === null) return { status: 'cancelled' };
  if (live.status === 'running') return null;
  if (live.status === 'paused') return { status: 'paused' };
  if (live.status === 'cancelled') return { status: 'cancelled' };
  if (live.status === 'stale') return { status: 'stale', message: DECON_STALE_NOTE };
  return { status: 'failed', message: `会话状态被外部翻为 ${live.status}——pass 序列停止` };
}

/** pass 状态行写入（含 skipped_error 与可选 errorKind/errorNote）。 */
export function writeDeconPassState(
  jobId: string,
  pass: string,
  unit: string,
  status: 'running' | 'done' | 'failed' | 'capped' | 'skipped_error',
  output: { outputRef: string; outputHash: string } | null,
  updatedAt: string,
  errorInfo?: { errorKind?: DeconUnitErrorKind | null; errorNote?: string | null },
): void {
  upsertDeconPassState({
    jobId,
    pass,
    unit,
    status,
    outputRef: output === null ? null : output.outputRef,
    outputHash: output === null ? null : output.outputHash,
    ...(errorInfo?.errorKind !== undefined ? { errorKind: errorInfo.errorKind } : {}),
    ...(errorInfo?.errorNote !== undefined ? { errorNote: errorInfo.errorNote } : {}),
    updatedAt,
  });
}

/** 单章异常隔离落库：仅标记该 unit 为 skipped_error，不中止整任务。 */
export function skipDeconUnitWithError(
  jobId: string,
  pass: string,
  unit: string,
  errorKind: DeconUnitErrorKind,
  errorNote: string,
  updatedAt: string,
): void {
  if (getDeconJob(jobId) === null) return;
  writeDeconPassState(jobId, pass, unit, 'skipped_error', null, updatedAt, {
    errorKind,
    errorNote,
  });
}

/** 防雪崩连跳熔断：将运行中任务挂起为 paused 并记录诊断提示，不丢失已完成断点。 */
export function pauseDeconJobOnAvalanche(
  jobId: string,
  reason: string,
  updatedAt: string,
): boolean {
  const live = getDeconJob(jobId);
  if (live === null || live.status !== 'running') return false;
  updateDeconJobStatus(jobId, 'paused', reason, updatedAt);
  return true;
}

/**
 * unit 失败落库（pass_state failed + job fail 转移——两写同面，W6/编排重入按 failed unit 重做）。
 * belt（CR-1）：job 行已删（在途 delete 竞态）→ 双写均跳过（不复活行/不留孤儿 pass_state）。
 */
export function failDeconUnit(
  jobId: string,
  pass: string,
  unit: string,
  message: string,
  updatedAt: string,
): void {
  if (getDeconJob(jobId) === null) return;
  writeDeconPassState(jobId, pass, unit, 'failed', null, updatedAt);
  transitionDeconJob(jobId, 'fail', message);
}

/** unit 预算挂起落库（pass_state capped + job cap 转移——诚实挂起家族纪律，不烧 token）。同上 belt。 */
export function capDeconUnit(
  jobId: string,
  pass: string,
  unit: string,
  note: string,
  updatedAt: string,
): void {
  if (getDeconJob(jobId) === null) return;
  writeDeconPassState(jobId, pass, unit, 'capped', null, updatedAt);
  transitionDeconJob(jobId, 'cap', note);
}

// ── C3（dogfood R3 修复批）：截断自动重试升帽的 per-pass LLM 调用脚手架 ──
//
// 缝位裁决：不放 deconLlmCore 统一缝（会绕 wouldExceedDeconBudget 预算门且少记 actual——
// CR-13 记账纪律）；per-pass 调用脚手架收口「预算门 → 调用 → 记账 → length 判定 → 升帽重试
// 一次 → 仍截断交调用方按本 pass 语义挂起」。thinking 配置零改动（用户主权，task-models.yaml）。

/** 升帽倍率（截断重试 attempt 的 maxTokens = 首发帽 × 此值；推测值起步，dogfood 标定）。 */
export const DECON_LLM_RETRY_ESCALATE = 2;

export interface RunDeconLlmCallInput {
  jsonCompletionAllowance?: import('@closure/shared-contracts').PiNativeJsonCompletionAllowance;
  markdownOutputAllocation?: import('@closure/shared-contracts').PiNativeMarkdownOutputAllocation;
  jobId: string;
  pass: string;
  unit: string;
  slot: DeconGenerateSlot;
  system?: string;
  user: string;
  maxTokens: number;
  budget: DeconBudget;
  cost: DeconCost;
  /** writeDeconCost 的 fallback job（重读现值行单源——行已删抛 DeconJobGoneError 沿调用链上抛）。 */
  job: DeconJob;
  generate: DeconGenerateText;
  /** 重试相位 UI 可见（F13——走既有 note 软提示面；缺省不发）。 */
  notify?: (event: DeconProgressEvent) => void;
  nowIso: () => string;
  label: string;
  /** Skip SQLite `cost_json` write inside `runDeconLlmCall` when caller commits cost sequentially. */
  deferCostWrite?: boolean;
}

/** 消费面身份解析（project/global 车道单源映射）。 */
export function deconGenerateSubjectFromMaterial(
  material: Pick<Material, 'materialId' | 'scope' | 'projectId'>,
): { projectPath: string; subjectKey: string } | undefined {
  if (material.scope === 'global')
    return { projectPath: getGlobalMaterialsRoot(), subjectKey: material.materialId };
  if (material.scope !== 'project' || material.projectId === null) return undefined;
  const root = projectMaterialsRootDir(material.projectId);
  if (root === null) return undefined;
  return { projectPath: path.dirname(root), subjectKey: material.materialId };
}

/** job.materialRef → 登记行 → 消费面身份（缺行/坏 ref → undefined，不签发运行资格）。 */
function deconGenerateSubjectForJob(
  job: Pick<DeconJob, 'materialRef'>,
): { projectPath: string; subjectKey: string } | undefined {
  try {
    const material = getMaterialRow(extractMaterialId(job.materialRef));
    return material === null ? undefined : deconGenerateSubjectFromMaterial(material);
  } catch {
    return undefined;
  }
}

export type DeconLlmCallResult =
  | {
      ok: true;
      text: string;
      cost: DeconCost;
      finishReason?: GenerationFinishReason;
      nativeCost?: DeconCost;
      callCostDelta?: DeconCallCostDelta;
    }
  | {
      ok: false;
      kind: 'budget-capped' | 'length' | 'content-filter' | 'error' | 'empty';
      note: string;
      cost: DeconCost;
      finishReason?: GenerationFinishReason;
      cause?: unknown;
      nativeCost?: DeconCost;
      callCostDelta?: DeconCallCostDelta;
    };

export async function runDeconLlmCall(input: RunDeconLlmCallInput): Promise<DeconLlmCallResult> {
  if (
    input.jsonCompletionAllowance !== undefined &&
    (input.jsonCompletionAllowance.version !== 1 ||
      input.jsonCompletionAllowance.source !== 'decon-p1b-facts' ||
      input.pass !== 'p1b' ||
      input.slot !== 'extraction')
  )
    throw new Error('decon-json-completion-caller-unqualified');
  if (
    input.markdownOutputAllocation !== undefined &&
    (!piNativeMarkdownOutputAllocationSchema.safeParse(input.markdownOutputAllocation).success ||
      input.pass !== 'p5:book_reading' ||
      input.unit !== 'all' ||
      input.slot !== 'writer-draft' ||
      input.jsonCompletionAllowance !== undefined)
  )
    throw new Error('decon-markdown-output-caller-unqualified');
  let cost = input.cost;
  let cap = input.maxTokens;
  let latestNativeCost: DeconCost | undefined;
  const accumulatedDelta: DeconCallCostDelta = { tokens: 0, calls: 0, estimated: false };
  const costPayload = (): DeconCostUpdatePayload =>
    latestNativeCost !== undefined
      ? { nativeCost: latestNativeCost }
      : accumulatedDelta.calls > 0 || accumulatedDelta.tokens > 0
        ? { callCostDelta: { ...accumulatedDelta } }
        : {};
  for (let attempt = 0; ; attempt++) {
    const est = estimateDeconCallTokens(input.system, input.user, cap);
    if (wouldExceedDeconBudget(input.budget, cost, input.pass, est)) {
      return {
        ok: false,
        kind: 'budget-capped',
        note:
          attempt === 0
            ? `${input.label}预算超限（本次预估 ${est} tokens，已累计 ${cost.totalTokens}）——已诚实挂起（不烧 token），调整预算后续跑`
            : `${input.label}输出截断后升帽重试预算超限（重试预估 ${est} tokens，已累计 ${cost.totalTokens}）——已诚实挂起（不烧 token），调整预算后续跑`,
        cost,
        ...costPayload(),
      };
    }
    let text = '';
    let finishReason: GenerationFinishReason | undefined;
    let usage:
      | { promptTokens?: number; completionTokens?: number; totalTokens?: number }
      | undefined;
    let nativeCost: DeconCost | undefined;
    let reasoningLengthExhausted = false;
    try {
      const response = await input.generate({
        slot: input.slot,
        ...(input.jsonCompletionAllowance === undefined
          ? {}
          : { jsonCompletionAllowance: structuredClone(input.jsonCompletionAllowance) }),
        ...(input.markdownOutputAllocation === undefined
          ? {}
          : { markdownOutputAllocation: structuredClone(input.markdownOutputAllocation) }),
        system: input.system,
        user: input.user,
        maxTokens: cap,
        requestKey: `${input.pass}:${input.unit}:call-${sha256DeconContent(JSON.stringify([input.system ?? '', input.user]))}`,
        attempt: attempt + 1,
        ...deconGenerateSubjectForJob(input.job),
      });
      text = (response?.text ?? '').trim();
      finishReason = response?.finishReason;
      usage = response?.usage;
      nativeCost = response?.nativeCost;
    } catch (err) {
      if (isDeconLengthExhaustedError(err)) {
        finishReason = 'length';
        reasoningLengthExhausted = true;
      } else if (attempt > 0 && isDeconOutputCapExceededError(err)) {
        return {
          ok: false,
          kind: 'length',
          note: `${input.label}输出因 token 上限截断（升帽超模型目录硬上限）`,
          cost,
          finishReason: 'length',
          cause: err,
          ...costPayload(),
        };
      } else {
        return {
          ok: false,
          kind: 'error',
          note: `${input.label}调用失败：${deconErrMsg(err)}`,
          cost,
          cause: err,
          ...costPayload(),
        };
      }
    }
    if (nativeCost !== undefined) {
      latestNativeCost = nativeCost;
      cost = nativeCost;
    } else if (reasoningLengthExhausted && usage === undefined) {
      const estTokens = estimateDeconCallTokens(input.system, input.user, cap);
      accumulatedDelta.tokens += estTokens;
      accumulatedDelta.calls += 1;
      accumulatedDelta.estimated = true;
      cost = accumulateDeconCost(cost, input.pass, estTokens, 1, true);
    } else {
      const actual = resolveDeconActualTokens(input.system, input.user, text, usage);
      accumulatedDelta.tokens += actual.tokens;
      accumulatedDelta.calls += 1;
      accumulatedDelta.estimated = accumulatedDelta.estimated || actual.estimated;
      cost = accumulateDeconCost(cost, input.pass, actual.tokens, 1, actual.estimated);
    }
    if (input.deferCostWrite !== true) {
      writeDeconCost(input.jobId, input.job, cost, input.nowIso());
    }
    if (finishReason === 'length') {
      if (attempt === 0) {
        const escalated = input.maxTokens * DECON_LLM_RETRY_ESCALATE;
        input.notify?.({
          jobId: input.jobId,
          status: 'running',
          pass: input.pass,
          unit: input.unit,
          note: `${input.label}输出因 token 上限截断，升帽重试 1/1（输出上限 ${cap} → ${escalated}）`,
        });
        cap = escalated;
        continue;
      }
      return {
        ok: false,
        kind: 'length',
        note: `${input.label}输出因 token 上限截断（finishReason=length，已升帽重试一次仍截断）`,
        cost,
        finishReason: 'length',
        ...costPayload(),
      };
    }
    if (finishReason === 'content_filter') {
      return {
        ok: false,
        kind: 'content-filter',
        note: `${input.label}触发内容安全拦截`,
        cost,
        finishReason: 'content_filter',
        ...costPayload(),
      };
    }
    if (!text) {
      return {
        ok: false,
        kind: 'empty',
        note: `${input.label}返回空回复——已挂起`,
        cost,
        ...(finishReason !== undefined ? { finishReason } : {}),
        ...costPayload(),
      };
    }
    return {
      ok: true,
      text,
      cost,
      ...(finishReason !== undefined ? { finishReason } : {}),
      ...costPayload(),
    };
  }
}

export const DECON_MATERIAL_LOAD_RETRY_INTERVAL_MS = 1_000;
export const DECON_MATERIAL_LOAD_RETRY_ATTEMPTS = 10;
export const DECON_MATERIAL_FAILED_STREAK = 3;
const DECON_MATERIAL_TRANSIENT_STATUSES: ReadonlySet<string> = new Set(['pending', 'failed']);

export interface DeconMaterialLoadDeps {
  getMaterialRow?: (materialId: string) => Material | null;
  waitMs?: (ms: number) => Promise<void>;
  intervalMs?: number;
  attempts?: number;
}

/** 可提取材料读取：行在且 ≥1 章即 ok；中间态有限重试，终局零章或删行诚实失败。 */
export async function loadExtractableMaterial(
  materialId: string,
  deps: DeconMaterialLoadDeps = {},
): Promise<{ ok: true; material: Material } | { ok: false; message: string }> {
  const readRow = deps.getMaterialRow ?? getMaterialRow;
  const wait =
    deps.waitMs ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const interval = deps.intervalMs ?? DECON_MATERIAL_LOAD_RETRY_INTERVAL_MS;
  const attempts = deps.attempts ?? DECON_MATERIAL_LOAD_RETRY_ATTEMPTS;
  let failedStreakSig: string | null = null;
  let failedStreak = 0;
  for (let i = 0; i < attempts; i++) {
    const material = readRow(materialId);
    if (material !== null && material.chapters.length > 0) return { ok: true, material };
    if (material !== null && !DECON_MATERIAL_TRANSIENT_STATUSES.has(material.status)) {
      return {
        ok: false,
        message: `材料 ${material.name}（${materialId}）状态 ${material.status} 且零章——无可提取章，请先重摄取或人工校对章界`,
      };
    }
    if (material !== null && material.status === 'failed') {
      const sig = `${material.contentHash}|${material.chapters.length}|${material.status}`;
      if (sig === failedStreakSig) {
        failedStreak += 1;
        if (failedStreak >= DECON_MATERIAL_FAILED_STREAK) {
          return {
            ok: false,
            message: `材料 ${material.name}（${materialId}）摄取已失败且无变化（连续 ${failedStreak} 次探针快照一致）——请先重摄取或人工校对章界后再拆解`,
          };
        }
      } else {
        failedStreakSig = sig;
        failedStreak = 1;
      }
    }
    // 行缺（在途重登记窗口）或中间态零章——轮询等待收敛（末次不再等）。
    if (i < attempts - 1) await wait(interval);
  }
  // 终读复查（CR-3）：收敛恰落在末次探针与终读之间时按新行态如实返回，不假报「仍为空」。
  const final = readRow(materialId);
  if (final !== null && final.chapters.length > 0) return { ok: true, material: final };
  if (final === null)
    return { ok: false, message: `材料 ${materialId} 不存在（或已删除）——无可提取基面` };
  return {
    ok: false,
    message: `材料 ${final.name}（${materialId}）重试 ${attempts} 次后章列表仍为空（摄取/重索引未收敛）——请稍后重试或人工校对章界`,
  };
}
