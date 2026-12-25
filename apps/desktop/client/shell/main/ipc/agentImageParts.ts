/**
 * Shell-owned image preparation for both text gateway paths.
 * Native input carries content locators; the admitted in-process preparation
 * context proves the original task and actual held host attempt. A nonvision
 * target relays through the host's frozen vision assignment in the same domain.
 * Native source/authority/cancellation failures propagate before physical I/O.
 * Unassociated images may degrade, but never dispatch a parentless paid relay.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type {
  ModelConfig,
  ModelRef,
  PiNativePreparationWitness,
  ResolvedModel,
  TextGenerationRequest,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { foldPathForDenyOrKey, isCliProtocol } from '@closure/shared-contracts';
import { ProtocolCapabilityError, ProtocolSchemaError } from '@closure/model-protocols';
import type { PiTextCarrierContext } from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';
import { buildProjectPath, mimeTypeFromExt } from '@closure/shell-core/ipc/projectIpcHelpers';
import { getLogger } from '@closure/shell-core/logger';
import { NATIVE_ORIGINAL_IMAGE_BYTES } from '@closure/shell-core/research/imagePayloadLimits';

/**
 * prepareVisionImage（visionAnalysis）返回形态的本地结构镜像——防环不 import 原模块；
 * 结构一致性由 visionAnalysis.test.ts 与本文件测试 + CR 复核钉住。
 */
export type PreparedImageInput =
  { ok: true; buffer: Buffer; mimeType: string; note?: string } | { ok: false; reason: string };

/** 转述 prompt（R2.4 固定文案：逐字转录 / 画面 / 构图风格，只依据所见不得编造）。 */
export const IMAGE_RELAY_PROMPT =
  '详细描述这张图片的全部信息：图中文字逐字转录、画面内容、构图与风格特征。只依据图中所见，不得编造。';

/** 转述文本 part 前缀（与 B2 指针块 `[图片引用 · name]` 对应的图义文本锚）。 */
const RELAY_TEXT_PREFIX = '[图片转述] ';

/**
 * CR-007：转述 generateText 调用的硬总时长上限（ms）——mirror modelGatewayIpc 的
 * BACKGROUND_NONSTREAM_CEILING_MS（CR-34，600s）。转述是独立的非流式 generateText 调用
 * （无 onDelta、协议层无时长界），挂死端点上会无限拖延整条 generate。两侧若动，同步。
 */
export const IMAGE_RELAY_CEILING_MS = 600_000;

/**
 * CR-003a 转述进度事件载荷（channel `image-relay-progress`，全窗广播——单窗口 app 无需
 * session 定向）。current = 正在转述的图在本载荷指针图串行处理序中的 1-based 位次；
 * total = 本载荷指针图总数。每图转述开始/完成各发一次（载荷相同，UI 取最新渲染
 * 「正在识图 i/N」即可）；直传路 / 缓存全命中不发。
 */
export interface ImageRelayProgress {
  current: number;
  total: number;
}

/** 降级占位 part：never-throws——任何单图失败都以非空文本替换，消息继续流。 */
function degradeTextPart(reason: string): { type: 'text'; text: string } {
  return { type: 'text', text: `[图片未识别：${reason}。请提示用户。]` };
}

function textRelayPart(description: string): { type: 'text'; text: string } {
  return { type: 'text', text: `${RELAY_TEXT_PREFIX}${description}` };
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── 线上形态 narrowing（本地类型，不跨端共享——B2/B3 边界拍板：两侧形态一致性由各自
//    测试逐字锁定 + CR 复核；buildImagesParts（agent ipc-provider）是另一半）。 ──

/**
 * 指针形态 part：type 'image' + image{path 项目相对, b64hash 落盘字节 sha256 指纹,
 * projectPath? 精确项目根（CR-001b 决议 b——agent 侧 additive，session.projectPath 现成）}。
 */
interface PointerImagePart {
  type: 'image';
  image: {
    path: string;
    b64hash: string;
    projectPath?: string;
    expectedBytes?: number;
    nativeParentBusinessId?: string;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function sameProjectPath(left: string, right: string): boolean {
  return foldPathForDenyOrKey(path.resolve(left)) === foldPathForDenyOrKey(path.resolve(right));
}

/**
 * 指针判定：type 'image'、无非空 b64Json（b64 内联形态非本模块管辖，原样过）、有非空
 * path。projectPath 仅精确根解析用——非 string 形态视为缺席（回落既有扫描路，语义不变）。
 */
function isPointerImagePart(part: unknown): part is PointerImagePart {
  if (!isRecord(part) || part.type !== 'image' || !isRecord(part.image)) return false;
  if (typeof part.image.b64Json === 'string' && part.image.b64Json.length > 0) return false;
  return typeof part.image.path === 'string' && part.image.path.length > 0;
}

/**
 * 畸形 image part：type 'image' 但既无非空 path 也无非空 b64Json——替换为降级文本，防
 * provider 400。CR-006：**长度判**（非 typeof-only）——`path: ''` / `b64Json: ''` 曾同时
 * 逃过指针判定（要求 length>0）与畸形判定（旧实现只查 typeof string），原样穿透协议层。
 */
function isMalformedImagePart(part: unknown): boolean {
  if (!isRecord(part) || part.type !== 'image') return false;
  if (!isRecord(part.image)) return true;
  const hasB64 = typeof part.image.b64Json === 'string' && part.image.b64Json.length > 0;
  const hasPath = typeof part.image.path === 'string' && part.image.path.length > 0;
  return !hasB64 && !hasPath;
}

// ── 归一/转述缓存（R2.5 / design D-E + CR-019 直传路归一缓存） ──

/** 归一产物缓存条目：直传路消费 b64/mimeType，转述路再回填 transcription（两路同条目）。 */
interface PreparedImageCacheEntry {
  b64: string;
  mimeType: string;
}

/**
 * key = sha256(**归一后**字节) hex。进程生命周期内存级——有界性：以会话累计图片数为上界
 * （每图一条、b64 ≤5MB 量级 + 数百字节转述文本），无淘汰策略；跨重启首轮每图重走全路径
 * （盘缓存涉淘汰，Deferred 不进本期）。
 */
const preparedImageCache = new Map<string, PreparedImageCacheEntry>();

/**
 * CR-019 零 IO 快路：指针身份（`${relPath}|${b64hash}`）→ 归一哈希。历史每轮重放先查
 * 这里，命中即免读盘/哈希/归一（直传/转述两路同享）。仅内容身份非空的指针进此表（空
 * b64hash 无从建身份，每轮走全路径——既有行为）。
 */
const pointerPreparedKey = new Map<string, string>();

// ── 防环注入内核 ──

/**
 * 生产实现全部位于依赖环上（visionAnalysis.prepareVisionImage /
 * modelGatewayIpc.resolveModel / configIpc.readModelConfigFromDisk——configIpc 经 db
 * indexers 回指 modelGatewayIpc），由 agentIpc 注册期装配。未装配时图片一律降级 +
 * error 日志（wiring 由 agentIpcStreamDispatch.test 钉死，不会静默）。
 */
export interface AgentImagePartsCore {
  /** The host derives the original request and frozen vision assignment from this admitted witness. */
  nativeRelay?: (input: {
    projectPath: string;
    witness: PiNativePreparationWitness;
    imageHash: string;
    targetRef: ModelRef;
    request: TextGenerationRequest;
    signal: AbortSignal;
  }) => Promise<TextGenerationResponse>;
  /** 字节归一（5MB/1568/magic-byte mime，never-throws）。生产 = visionAnalysis.prepareVisionImage。 */
  prepareImage(imageB64: string, declaredMimeType: string): PreparedImageInput;
  /** Validation-only preparation for an admitted native CLI vision target. */
  prepareOriginalImage?(imageB64: string, declaredMimeType: string): PreparedImageInput;
  /** ModelRef → ResolvedModel（visionModel 转述用）。生产 = modelGatewayIpc.resolveModel。 */
  resolveModelRef(ref: ModelRef, config: ModelConfig): ResolvedModel;
  /** 读模型配置（visionModel 判定）。生产 = configIpc.readModelConfigFromDisk。 */
  readModelConfig(): ModelConfig;
  /**
   * CR-003a 转述进度广播（可选——缺席 = 静默不中断生成）。生产 = agentIpc 全窗
   * webContents.send('image-relay-progress')（mirror notifyUI 广播形态）。
   */
  notifyRelayProgress?: (progress: ImageRelayProgress) => void;
}

let core: AgentImagePartsCore | null = null;

/** 生产装配点（agentIpc.registerAgentIpc 内调用，mirror setGenerateTextFn 注入形态）。 */
export function installAgentImagePartsCore(next: AgentImagePartsCore): void {
  core = next;
}

/** 测试缝：探针已装配内核（钉 agentIpc 的 install wiring）。 */
export function __getAgentImagePartsCoreForTest(): AgentImagePartsCore | null {
  return core;
}
export function __setAgentImagePartsCoreForTest(next: AgentImagePartsCore | null): void {
  core = next;
}

/** 测试缝：清归一/转述缓存（用例间独立断言缓存命中/未命中与调用计数）。 */
export function __clearImageRelayCacheForTest(): void {
  preparedImageCache.clear();
  pointerPreparedKey.clear();
}

/** A frozen role selection is local to its exact target, not global model metadata. */
export function assertImageTargetKnown(
  model: Pick<ResolvedModel, 'keyId' | 'modelId' | 'vision'>,
  directVisionModel?: ModelRef,
): void {
  const direct =
    directVisionModel !== undefined &&
    directVisionModel.keyId === model.keyId &&
    directVisionModel.modelId === model.modelId;
  if (direct && model.vision === false)
    throw new ProtocolCapabilityError('native image: declared-nonvision-target');
  if (model.vision === undefined && !direct) {
    throw new ProtocolCapabilityError(
      'native image: model-vision-unverified — declare image capability in Settings or select a known vision model',
    );
  }
}

// ── 字节解析（项目根定位 + 指纹校验） ──

type BytesResult = { ok: true; buffer: Buffer } | { ok: false; reason: string };

async function resolveImageBytes(
  relPath: string,
  b64hash: string,
  projectDirs: string[],
): Promise<BytesResult> {
  const wantHash = b64hash.trim().toLowerCase();
  // 只留首个存在匹配的字节（多候选不再逐个持有——同路径 10MB 图 × N 项目的病态面）。
  let fallback: Buffer | null = null;
  let fallbackCount = 0;
  for (const projectDir of projectDirs) {
    let absPath: string;
    try {
      // normalizeRelativePath（拒 '..'/空段）+ assertWithinProject（realpath 防符号链接逃逸）。
      absPath = buildProjectPath(projectDir, relPath);
    } catch {
      return { ok: false, reason: `图片路径不合法或越出项目（${relPath}）` };
    }
    if (!existsSync(absPath)) continue;
    let bytes: Buffer;
    try {
      bytes = readFileSync(absPath);
    } catch {
      continue; // 单候选不可读——继续扫其余项目根
    }
    if (wantHash) {
      const hash = createHash('sha256').update(bytes).digest('hex');
      if (hash === wantHash) {
        return { ok: true, buffer: bytes }; // 指纹命中即权威：跨项目同名消歧 + 防陈旧指针
      }
    }
    if (fallback === null) fallback = bytes;
    fallbackCount += 1;
  }
  if (fallback !== null) {
    // 指纹未命中（落盘后被外部改动 / 哈希编码形态漂移）→ 回退存在匹配；多候选取注册库
    // 顺序首个（最近打开优先，确定性）。warn 可查但不断流。
    if (fallbackCount > 1 || wantHash) {
      getLogger().warn(
        { relPath, candidates: fallbackCount },
        'agentImageParts: image pointer hash miss — falling back to existence match',
      );
    }
    return { ok: true, buffer: fallback };
  }
  return { ok: false, reason: `未找到图片文件（${relPath}）` };
}

/**
 * CR-001b（决议 b）：指针带 projectPath 时的**精确项目根**解析——不扫注册库（载荷自带
 * 项目身份后零候选歧义）；**精确指针失效即失效**（项目不存在/文件缺失/路径越界 → 降级
 * 文本，不回退扫描——回退会让指向已删项目的指针静默解析到注册库里同名误配）。指纹
 * miss（盘上字节被外部改动）mirror 扫描路存在匹配语义：warn + 用现存字节（精确根落点
 * 唯一，无跨项目消歧需求）。never-throws。
 */
function resolveImageBytesPrecise(
  projectPath: string,
  relPath: string,
  b64hash: string,
  maxBytes?: number,
): BytesResult {
  const wantHash = b64hash.trim().toLowerCase();
  if (!existsSync(projectPath)) {
    return { ok: false, reason: `项目目录不存在（${projectPath}）` };
  }
  let absPath: string;
  try {
    absPath = buildProjectPath(projectPath, relPath);
  } catch {
    return { ok: false, reason: `图片路径不合法或越出项目（${relPath}）` };
  }
  if (!existsSync(absPath)) {
    return { ok: false, reason: `未找到图片文件（${relPath}）` };
  }
  let bytes: Buffer;
  try {
    if (maxBytes !== undefined && statSync(absPath).size > maxBytes)
      return { ok: false, reason: 'original image byte limit exceeded' };
    bytes = readFileSync(absPath);
    if (maxBytes !== undefined && bytes.length > maxBytes)
      return { ok: false, reason: 'original image byte limit exceeded' };
  } catch (err) {
    return { ok: false, reason: `图片读取失败（${errMsg(err)}）` };
  }
  if (wantHash) {
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (hash !== wantHash) {
      getLogger().warn(
        { relPath, projectPath },
        'agentImageParts: precise-root image hash miss — using current bytes',
      );
    }
  }
  return { ok: true, buffer: bytes };
}

/** 生产项目根清单：机器注册库非删除项目（最近打开优先）。动态 import 防把 native db 拖进模块图。 */
async function defaultListProjectDirs(): Promise<string[]> {
  try {
    const { listProjects } = await import('@closure/storage-engine/db/projectRepository');
    return listProjects()
      .filter(
        (p): p is typeof p & { path: string } => typeof p.path === 'string' && p.path.length > 0,
      )
      .map((p) => p.path);
  } catch {
    return [];
  }
}

// ── visionModel 转述（mirror runVisionAnalysis 三层派发，降级文本替换 manual 导出） ──

type RelayOutcome =
  { ok: true; description: string } | { ok: false; kind: 'failed'; message: string };

/**
 * CR-34 工具（modelGatewayIpc.signalWithCeiling）的本地镜像——防环不 import（本模块被
 * modelGatewayIpc 静态引入，反向 import 成环）；结构一致性由本文件测试钉住：手工
 * controller + setTimeout（fake timers 可驱动上限）、timer unref 不挂事件循环、调用方
 * 取消原样穿透（adopt outer.reason）、上限到点以 TimeoutError DOMException 中止。
 */
function relaySignalWithCeiling(outer: AbortSignal | undefined, ms: number): AbortSignal {
  const controller = new AbortController();
  const fire = () => {
    controller.abort(
      new DOMException('image relay generation exceeded its total ceiling', 'TimeoutError'),
    );
  };
  const timer = setTimeout(fire, ms);
  (timer as { unref?: () => void }).unref?.();
  if (outer === undefined) return controller.signal;
  if (outer.aborted) {
    clearTimeout(timer);
    controller.abort(outer.reason);
    return controller.signal;
  }
  outer.addEventListener(
    'abort',
    () => {
      clearTimeout(timer);
      controller.abort(outer.reason);
    },
    { once: true },
  );
  return controller.signal;
}

async function relayImageDescription(
  b64Json: string,
  mimeType: string,
  coreFns: Pick<AgentImagePartsCore, 'nativeRelay'>,
  signal: AbortSignal | undefined,
  preparation: PiTextCarrierContext['preparation'],
  imageHash: string,
  targetRef: ModelRef,
): Promise<RelayOutcome> {
  if (preparation === undefined || preparation.kind === 'compaction-summary') {
    return { ok: false, kind: 'failed', message: '缺少已准入的原生图片准备上下文' };
  }
  if (signal?.aborted) throw new ProtocolSchemaError('native image relay: aborted');
  if (coreFns.nativeRelay === undefined)
    throw new ProtocolSchemaError('native image relay: attachment-unconfigured');
  await preparation.assertCurrent();
  const request: TextGenerationRequest = {
    model: targetRef.modelId,
    taskType: 'vision-relay',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: IMAGE_RELAY_PROMPT },
          { type: 'image', image: { b64Json, mimeType } },
        ],
      },
    ],
  };
  const response = await coreFns.nativeRelay({
    projectPath: preparation.projectPath,
    witness: preparation.witness,
    imageHash,
    targetRef,
    request,
    signal: relaySignalWithCeiling(signal, IMAGE_RELAY_CEILING_MS),
  });
  if (signal?.aborted) throw new ProtocolSchemaError('native image relay: aborted');
  await preparation.assertCurrent();
  if (response.finishReason === 'length')
    throw new ProtocolSchemaError('native image relay: response-truncated');
  const description = (response.text ?? '').trim();
  if (!description) throw new ProtocolSchemaError('native image relay: response-empty');
  return { ok: true, description };
}

// ── 主入口 ──

/**
 * 把 messages 里的指针 image part 解析为 b64 part（vision=true 直传）或转述文本 part
 * （否则）。无待处理 part 时**原引用返回**（调用方零重打包）。改写只浅拷贝受影响消息，
 * 其余消息对象与数组引用原样保留。
 *
 * deps：listProjectDirs（扫描路项目根清单，生产 = 机器注册库）/ signal（CR-007 取消
 * 贯穿，转述 generateText 内部再包 600s ceiling）/ onRelayProgress（CR-003a 进度发射，
 * 优先于 core.notifyRelayProgress——测试缝/逐调用覆写）。
 */
export async function resolveImageParts(
  messages: unknown[],
  resolvedModel: ResolvedModel,
  deps: {
    listProjectDirs?: () => Promise<string[]> | string[];
    signal?: AbortSignal;
    onRelayProgress?: (progress: ImageRelayProgress) => void;
    preparation?: PiTextCarrierContext['preparation'];
    onSourceCheck?: (check: () => void) => void;
  } = {},
): Promise<unknown[]> {
  const targets: Array<{ msgIndex: number; partIndices: number[] }> = [];
  for (let mi = 0; mi < messages.length; mi += 1) {
    const message = messages[mi];
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    const partIndices: number[] = [];
    for (let pi = 0; pi < message.content.length; pi += 1) {
      const part = message.content[pi];
      if (
        isPointerImagePart(part) ||
        isMalformedImagePart(part) ||
        (isRecord(part) &&
          part.type === 'image' &&
          (deps.preparation !== undefined || resolvedModel.vision !== true))
      )
        partIndices.push(pi);
    }
    if (partIndices.length > 0) targets.push({ msgIndex: mi, partIndices });
  }
  if (targets.length === 0) return messages;
  if (
    deps.preparation?.directVision &&
    (deps.preparation.directVisionModel?.keyId !== resolvedModel.keyId ||
      deps.preparation.directVisionModel?.modelId !== resolvedModel.modelId)
  )
    throw new ProtocolSchemaError('native image: vision-target-assignment-mismatch');
  assertImageTargetKnown(
    resolvedModel,
    deps.preparation?.directVision ? deps.preparation.directVisionModel : undefined,
  );
  if (deps.preparation?.supportsImagePreparation === false) {
    throw new ProtocolSchemaError('native image: exact-preparation-unsupported');
  }

  if (!core) {
    if (deps.preparation !== undefined)
      throw new ProtocolSchemaError('native image: attachment-unconfigured');
    getLogger().error('agentImageParts: core not installed — degrading image parts');
    return rewriteTargets(messages, targets, () => degradeTextPart('图片暂无法处理，请稍后重试'));
  }
  const installedCore = core;
  const preparation = deps.preparation;
  const directVision = preparation?.directVision === true;
  const originalVision =
    preparation !== undefined &&
    isCliProtocol(resolvedModel.protocol) &&
    (resolvedModel.vision === true || directVision);
  if (originalVision && installedCore.prepareOriginalImage === undefined) {
    throw new ProtocolSchemaError('native image: original-preparation-unconfigured');
  }
  if (
    directVision &&
    (preparation?.directVisionModel?.keyId !== resolvedModel.keyId ||
      preparation.directVisionModel?.modelId !== resolvedModel.modelId)
  ) {
    throw new ProtocolSchemaError('native image: vision-target-assignment-mismatch');
  }
  const sourceChecks: Array<() => void> = [];
  const assertCurrent = async (): Promise<void> => {
    if (preparation === undefined) return;
    if (deps.signal?.aborted) throw new ProtocolSchemaError('native image relay: aborted');
    await preparation.assertCurrent();
    for (const check of sourceChecks) check();
  };
  await assertCurrent();

  let projectDirs: string[] | undefined;
  const getProjectDirs = async (): Promise<string[]> => {
    projectDirs ??= (await (deps.listProjectDirs ?? defaultListProjectDirs)()).filter(
      (d) => typeof d === 'string' && d.length > 0,
    );
    return projectDirs;
  };
  const partMemo = new Map<string, unknown>();
  let originalBytes = 0;
  const countOriginal = (entry: PreparedImageCacheEntry): void => {
    if (!originalVision) return;
    originalBytes += Buffer.byteLength(entry.b64, 'base64');
    if (originalBytes > NATIVE_ORIGINAL_IMAGE_BYTES)
      throw new ProtocolSchemaError('native image: original-byte-limit-exceeded');
  };
  const total = targets.reduce((sum, item) => sum + item.partIndices.length, 0);
  let ordinal = 0;
  const emitRelayProgress = (progress: ImageRelayProgress): void => {
    try {
      (deps.onRelayProgress ?? installedCore.notifyRelayProgress)?.(progress);
    } catch {
      /* Visibility does not grant or prevent dispatch. */
    }
  };

  const treatPart = async (part: unknown): Promise<unknown> => {
    ordinal += 1;
    if (!isRecord(part) || !isRecord(part.image) || isMalformedImagePart(part)) {
      if (preparation !== undefined)
        throw new ProtocolSchemaError('native image: invalid-image-part');
      return degradeTextPart('图片消息格式异常');
    }
    const nativeReference = typeof part.image.nativeParentBusinessId === 'string';
    if (nativeReference && preparation === undefined)
      throw new ProtocolSchemaError('native image: preparation-context-missing');
    const native = preparation !== undefined;
    const pointer = isPointerImagePart(part);
    const preciseRoot =
      typeof part.image.projectPath === 'string' && part.image.projectPath.length > 0
        ? part.image.projectPath
        : undefined;
    if (
      native &&
      preciseRoot !== undefined &&
      !sameProjectPath(preciseRoot, preparation.projectPath)
    ) {
      throw new ProtocolSchemaError('native image: source-project-mismatch');
    }
    const relPath = pointer ? part.image.path : '';
    const expectedHash =
      pointer && typeof part.image.b64hash === 'string'
        ? part.image.b64hash.trim().toLowerCase()
        : '';
    const memoKey = pointer
      ? `${preciseRoot ?? preparation?.projectPath ?? ''}|${relPath}|${expectedHash}`
      : `${part.image.mimeType}|${part.image.b64Json}`;
    if (partMemo.has(memoKey)) {
      const cached = partMemo.get(memoKey);
      if (
        originalVision &&
        isRecord(cached) &&
        isRecord(cached.image) &&
        typeof cached.image.b64Json === 'string'
      ) {
        countOriginal({ b64: cached.image.b64Json, mimeType: String(cached.image.mimeType) });
      }
      await assertCurrent();
      return cached;
    }
    let entry: PreparedImageCacheEntry | undefined;
    let imageHash = '';
    if (!native && pointer && expectedHash) {
      const key = pointerPreparedKey.get(memoKey);
      if (key !== undefined) entry = preparedImageCache.get(key);
    }
    if (entry === undefined) {
      try {
        let bytes: Buffer;
        let declaredMime: string;
        let encoded: string;
        if (pointer) {
          const sourceRoot = preciseRoot ?? preparation?.projectPath;
          const result =
            sourceRoot !== undefined
              ? resolveImageBytesPrecise(
                  sourceRoot,
                  relPath,
                  expectedHash,
                  originalVision ? NATIVE_ORIGINAL_IMAGE_BYTES : undefined,
                )
              : await resolveImageBytes(relPath, expectedHash, await getProjectDirs());
          if (!result.ok) {
            if (native) throw new ProtocolSchemaError('native image: source-unavailable');
            return degradeTextPart(`图片读取失败，${result.reason}`);
          }
          bytes = result.buffer;
          if (native) {
            const expectedBytes = part.image.expectedBytes;
            const check = (): void => {
              const current = resolveImageBytesPrecise(
                preparation.projectPath,
                relPath,
                expectedHash,
                originalVision ? NATIVE_ORIGINAL_IMAGE_BYTES : undefined,
              );
              if (
                !current.ok ||
                !/^[0-9a-f]{64}$/.test(expectedHash) ||
                createHash('sha256').update(current.buffer).digest('hex') !== expectedHash ||
                (expectedBytes !== undefined && expectedBytes !== current.buffer.length)
              ) {
                throw new ProtocolSchemaError('native image: source-identity-mismatch');
              }
            };
            check();
            sourceChecks.push(check);
            deps.onSourceCheck?.(check);
          }
          declaredMime = mimeTypeFromExt(path.extname(relPath)) ?? '';
          encoded = bytes.toString('base64');
        } else {
          if (typeof part.image.b64Json !== 'string' || typeof part.image.mimeType !== 'string') {
            if (native) throw new ProtocolSchemaError('native image: invalid-image-part');
            return degradeTextPart('图片消息格式异常');
          }
          const b64 = part.image.b64Json.includes('base64,')
            ? part.image.b64Json.split('base64,')[1]
            : part.image.b64Json;
          bytes = Buffer.from(b64, 'base64');
          declaredMime = part.image.mimeType;
          encoded = part.image.b64Json;
        }
        imageHash = createHash('sha256').update(bytes).digest('hex');
        const prepared = originalVision
          ? installedCore.prepareOriginalImage!(encoded, declaredMime)
          : installedCore.prepareImage(bytes.toString('base64'), declaredMime);
        if (!prepared.ok) {
          if (native) throw new ProtocolSchemaError('native image: invalid-image-bytes');
          return degradeTextPart(`图片处理失败，${prepared.reason}`);
        }
        if (originalVision && !prepared.buffer.equals(bytes))
          throw new ProtocolSchemaError('native image: original-bytes-mutated');
        const preparedKey = createHash('sha256').update(prepared.buffer).digest('hex');
        entry = (!native ? preparedImageCache.get(preparedKey) : undefined) ?? {
          b64: prepared.buffer.toString('base64'),
          mimeType: prepared.mimeType,
        };
        if (!native) {
          preparedImageCache.set(preparedKey, entry);
          if (pointer && expectedHash) pointerPreparedKey.set(memoKey, preparedKey);
        }
      } catch (error) {
        if (native || nativeReference) throw error;
        return degradeTextPart(`图片处理失败，${errMsg(error)}`);
      }
    }

    countOriginal(entry);
    await assertCurrent();
    let result: unknown;
    if (resolvedModel.vision === true || directVision) {
      result = { type: 'image', image: { b64Json: entry.b64, mimeType: entry.mimeType } };
    } else {
      emitRelayProgress({ current: ordinal, total });
      const relay = await relayImageDescription(
        entry.b64,
        entry.mimeType,
        installedCore,
        deps.signal,
        preparation,
        imageHash,
        { keyId: resolvedModel.keyId, modelId: resolvedModel.modelId },
      );
      emitRelayProgress({ current: ordinal, total });
      result = relay.ok
        ? textRelayPart(relay.description)
        : degradeTextPart(`识图转述失败，${relay.message}`);
    }
    await assertCurrent();
    partMemo.set(memoKey, result);
    return result;
  };

  const prepared = await rewriteTargets(messages, targets, treatPart);
  await assertCurrent();
  return prepared;
}

/** Pass 2 — 只重建受影响消息（浅拷贝消息对象 + content 数组），逐 part **串行** await
 *  （转述是 LLM 调用——API 并发纪律，feedback-api-concurrency-no-parallel）。 */
async function rewriteTargets(
  messages: unknown[],
  targets: Array<{ msgIndex: number; partIndices: number[] }>,
  replacePart: (part: unknown) => unknown | Promise<unknown>,
): Promise<unknown[]> {
  const nextMessages = messages.slice();
  for (const { msgIndex, partIndices } of targets) {
    const original = messages[msgIndex] as unknown as { content: unknown[] };
    const nextContent = original.content.slice();
    for (const pi of partIndices) {
      nextContent[pi] = await replacePart(original.content[pi]);
    }
    nextMessages[msgIndex] = { ...original, content: nextContent };
  }
  return nextMessages;
}
