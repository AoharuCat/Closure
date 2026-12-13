import {
  collectAllStoryUnits,
  compressionReservoirSchema,
  createCompressionReservoir,
  episodeOutlinesSchema,
  HIGH_IMPORTANCE_PAYOFF_THRESHOLD,
  HIGH_PAYOFF_THRESHOLD,
  inferPlotLineFamily,
  RESERVOIR_DECAY_FACTOR,
  resolveEpisodeIdForChapter,
  resolveEpisodeUnitRef,
  resolvePromiseFulfillment,
  runEmotionVerify,
  verifyReaderTopology,
  type CharacterCardForEmotion,
  type CompressionReservoirCarryIn,
  type DesireRenewalContext,
  type EmotionCurve,
  type EmotionPlotRulerInput,
  type EmotionVerifyResult,
  type PayoffEvent,
  type PromiseBeat,
  type PromiseRegistry,
  type ResolvableChapter,
  type ResolvableEpisode,
  type ReusableAgentNodeContract,
  type RunEmotionVerifyOptions,
  type SceneGraph,
  type StructureStrictness,
  type WorldPatch,
} from '@closure/shared-contracts';
import type { z } from 'zod';
import type { AgentNode, NodeResult, NodeRunInput } from '../contracts/run';
import { isAbortError } from './llm-node';
import { fetchWorldPatchesViaTool } from './world-state-query';
import { resolveEpisodeId } from './nodeArtifactHelpers';
import { registry } from '../tool/registry';
import { executeChainToolCall } from '../gateway';
import { currentChainNodeScope } from '../runtime/chainNodeScope';
import { logger } from '../logger';

/** episode_outlines 条目（EpisodeOutline type 未显式导出，故本地 z.infer 推导，mirror brief-compiler-node）。 */
type EpisodeOutline = z.infer<typeof episodeOutlinesSchema>[number];

/** 节点产出 artifact key（链段，mirror route_decision 形态，非 creative field，不进 project.yaml）。 */
export const EMOTION_VERIFY_RESULT_KEY = 'emotion_verify_result';

/** Wave 8 P0-06：跨章蓄水池回溯滑窗上限（最多读前 4 章 feedback_ledger）。 */
export const RESERVOIR_LEDGER_WINDOW_CHAPTERS = 4;

/** 跨章蓄水池折叠输入（来自前序章 feedback_ledger 的 emotion_verify_result 记录）。 */
export interface PriorEmotionLedgerRecord {
  episodeId: string;
  episodeIndex: number;
  unitId?: string;
  payload: Record<string, unknown>;
}

/**
 * Wave 8 P0-06：从前序最多 4 章的 emotion_verify_result 记录折叠跨章蓄水池 carry-in 状态。
 *
 * 纯代码确定性数学（ADR-3）：
 * - 优先直读每章持久化的 `readerTopology.reservoirState`（Wave 8 新账本）；
 * - 兼容旧账本（无 `reservoirState` 时，从 `readerTopology.payoffValenceDomSeries` 按同一衰减系数重建蓄压/释放）；
 * - 若历史记录全部缺失或均无可用拓扑数据，返回 `undefined`（graceful 降级：首章/旧项目无误报）。
 */
export function buildReservoirCarryInFromPriorResults(
  priorRecords: readonly PriorEmotionLedgerRecord[],
  currentEpisodeIndex: number,
  decayFactor = RESERVOIR_DECAY_FACTOR,
): CompressionReservoirCarryIn | undefined {
  const ordered = [...priorRecords]
    .filter(
      (r) =>
        Number.isFinite(r.episodeIndex) &&
        r.episodeIndex < currentEpisodeIndex &&
        Boolean(r.payload) &&
        typeof r.payload === 'object',
    )
    .sort((a, b) => a.episodeIndex - b.episodeIndex)
    .slice(-RESERVOIR_LEDGER_WINDOW_CHAPTERS);

  if (ordered.length === 0) return undefined;

  const state = createCompressionReservoir();
  let hasValidRecord = false;
  let lastEpIndex: number | undefined;
  let consecutiveSuppressionChapters = 0;
  let consecutiveClimaxChapters = 0;
  let lastUnitId: string | undefined;

  for (const rec of ordered) {
    const rawTopo = rec.payload.readerTopology;
    if (!rawTopo || typeof rawTopo !== 'object' || Array.isArray(rawTopo)) continue;
    const topo = rawTopo as Record<string, unknown>;

    const parsedState = compressionReservoirSchema.safeParse(topo.reservoirState);
    const rawSeries = Array.isArray(topo.payoffValenceDomSeries) ? topo.payoffValenceDomSeries : [];
    const numericSeries = rawSeries.filter(
      (v): v is number => typeof v === 'number' && Number.isFinite(v),
    );

    if (!parsedState.success && numericSeries.length === 0) continue;

    if (hasValidRecord && lastEpIndex !== undefined) {
      const missingChapters = Math.max(0, rec.episodeIndex - lastEpIndex - 1);
      if (missingChapters > 0) {
        const decayed = state.reservoirDepth * Math.pow(decayFactor, missingChapters);
        state.reservoirDepth = decayed < 1e-6 ? 0 : decayed;
      }
    }

    const reboundEventsCount = Array.isArray(topo.reboundEvents) ? topo.reboundEvents.length : 0;
    const maxSup =
      typeof topo.maxConsecutiveSuppression === 'number' ? topo.maxConsecutiveSuppression : 0;
    const maxClimax =
      typeof topo.maxConsecutiveClimaxRise === 'number' ? topo.maxConsecutiveClimaxRise : 0;
    const hasHighPayoffInSeries = numericSeries.some((v) => v >= HIGH_PAYOFF_THRESHOLD);

    if (parsedState.success) {
      const next = parsedState.data;
      const didRelease =
        reboundEventsCount > 0 ||
        topo.compressionReboundDetected === true ||
        (hasHighPayoffInSeries && next.reservoirDepth === 0);

      if (didRelease) {
        state.setpoint = next.setpoint;
        state.reservoirDepth = next.reservoirDepth;
        state.compressionSpan = next.compressionSpan;
        state.hopeSparkPresent = next.hopeSparkPresent;
        consecutiveSuppressionChapters = next.consecutiveSuppressionChapters ?? 0;
        consecutiveClimaxChapters = next.consecutiveClimaxChapters ?? consecutiveClimaxChapters + 1;
      } else if (next.reservoirDepth > 0 || next.compressionSpan > 0) {
        state.setpoint = next.setpoint;
        state.reservoirDepth = next.reservoirDepth;
        state.compressionSpan = next.compressionSpan;
        state.hopeSparkPresent = next.hopeSparkPresent;
        consecutiveSuppressionChapters =
          next.consecutiveSuppressionChapters ?? consecutiveSuppressionChapters + 1;
        consecutiveClimaxChapters = next.consecutiveClimaxChapters ?? 0;
      } else {
        // 既无新压抑也无高潮释放的中性过渡章：按章内场数自然衰减已有蓄压（兼容未带 carry-in 的早期记录）。
        const stepCount = Math.max(1, rawSeries.length);
        const decayed = state.reservoirDepth * Math.pow(decayFactor, stepCount);
        state.setpoint = next.setpoint;
        state.reservoirDepth = decayed < 1e-6 ? 0 : decayed;
        if (state.reservoirDepth === 0) {
          state.compressionSpan = 0;
          state.hopeSparkPresent = false;
        }
        consecutiveSuppressionChapters =
          next.consecutiveSuppressionChapters ??
          (maxSup > 0 ? consecutiveSuppressionChapters + 1 : 0);
        consecutiveClimaxChapters =
          next.consecutiveClimaxChapters ?? (maxClimax > 0 ? consecutiveClimaxChapters + 1 : 0);
      }
      lastUnitId = next.lastUnitId ?? rec.unitId ?? lastUnitId;
    } else {
      // 兼容旧账本（无 reservoirState，仅有 payoffValenceDomSeries）：按同一分段蓄水池公式重建。
      let didRelease = reboundEventsCount > 0 || topo.compressionReboundDetected === true;
      let hadCompression = maxSup > 0;
      let prevPayoff: number | null = null;
      for (const curPayoff of numericSeries) {
        if (curPayoff >= HIGH_PAYOFF_THRESHOLD) {
          state.reservoirDepth = 0;
          state.compressionSpan = 0;
          state.hopeSparkPresent = false;
          didRelease = true;
          prevPayoff = curPayoff;
          continue;
        }
        const decayedDepth = state.reservoirDepth * decayFactor;
        const pointCompression = Math.max(0, state.setpoint - curPayoff);
        if (pointCompression > 0) {
          state.reservoirDepth = Math.max(decayedDepth, pointCompression);
          state.compressionSpan += 1;
          hadCompression = true;
          if (prevPayoff !== null && curPayoff - prevPayoff > 0.15) {
            state.hopeSparkPresent = true;
          }
        } else {
          state.reservoirDepth = decayedDepth < 1e-6 ? 0 : decayedDepth;
          if (state.reservoirDepth > 0 && prevPayoff !== null && curPayoff - prevPayoff > 0.15) {
            state.hopeSparkPresent = true;
          }
        }
        prevPayoff = curPayoff;
      }
      if (didRelease) {
        consecutiveSuppressionChapters = 0;
        consecutiveClimaxChapters += 1;
      } else if (hadCompression) {
        consecutiveSuppressionChapters += 1;
        consecutiveClimaxChapters = 0;
      } else {
        consecutiveSuppressionChapters = 0;
        consecutiveClimaxChapters = maxClimax > 0 ? consecutiveClimaxChapters + 1 : 0;
      }
      lastUnitId = rec.unitId ?? lastUnitId;
    }

    hasValidRecord = true;
    lastEpIndex = rec.episodeIndex;
  }

  if (!hasValidRecord || lastEpIndex === undefined) return undefined;

  const trailingMissingChapters = Math.max(0, currentEpisodeIndex - lastEpIndex - 1);
  if (trailingMissingChapters > 0) {
    const decayed = state.reservoirDepth * Math.pow(decayFactor, trailingMissingChapters);
    state.reservoirDepth = decayed < 1e-6 ? 0 : decayed;
    if (state.reservoirDepth === 0) {
      state.compressionSpan = 0;
      state.hopeSparkPresent = false;
    }
  }

  return {
    setpoint: state.setpoint,
    reservoirDepth: state.reservoirDepth,
    compressionSpan: state.compressionSpan,
    hopeSparkPresent: state.hopeSparkPresent,
    consecutiveSuppressionChapters,
    consecutiveClimaxChapters,
    ...(lastUnitId ? { lastUnitId } : {}),
  };
}

/**
 * 经 feedback_ledger_read builtin 串行读取前 4 章的 emotion_verify_result，组装跨章蓄水池 carry-in。
 * graceful：工具未注册 / 首章 / 无历史账本 / 坏记录 / IPC 失败 → 返回 undefined，不阻断链也不误报。
 */
async function fetchReservoirCarryInFromFeedbackLedger(
  projectPath: string,
  currentEpisodeId: string | undefined,
  episodeOutlines: readonly EpisodeOutline[],
  decayFactor?: number,
): Promise<CompressionReservoirCarryIn | undefined> {
  if (!currentEpisodeId || episodeOutlines.length === 0) return undefined;
  const tool = registry.get('feedback_ledger_read');
  if (!tool) return undefined;

  const currentOutline = episodeOutlines.find((ep) => ep?.id === currentEpisodeId);
  const currentIndex = currentOutline?.index;
  if (typeof currentIndex !== 'number' || !Number.isFinite(currentIndex) || currentIndex <= 0) {
    return undefined;
  }

  const priorEpisodes = episodeOutlines
    .filter(
      (ep) => typeof ep?.index === 'number' && Number.isFinite(ep.index) && ep.index < currentIndex,
    )
    .sort((a, b) => a.index - b.index)
    .slice(-RESERVOIR_LEDGER_WINDOW_CHAPTERS);

  if (priorEpisodes.length === 0) return undefined;

  const priorRecords: PriorEmotionLedgerRecord[] = [];
  const sessionId = currentChainNodeScope()?.parentSessionId ?? '';

  for (const ep of priorEpisodes) {
    try {
      const res = await executeChainToolCall({
        tool,
        toolId: 'feedback_ledger_read',
        params: { episodeId: ep.id },
        ctx: {
          projectPath,
          sessionId,
          abort: new AbortController().signal,
        },
      });
      const entries = (res.metadata as { entries?: unknown } | undefined)?.entries;
      if (!Array.isArray(entries)) continue;
      for (const rawEntry of entries) {
        if (!rawEntry || typeof rawEntry !== 'object') continue;
        const entry = rawEntry as {
          artifactKey?: unknown;
          payload?: unknown;
          corruptPayload?: unknown;
        };
        if (entry.artifactKey !== EMOTION_VERIFY_RESULT_KEY) continue;
        if (entry.corruptPayload === true) {
          logger.warn(
            { episodeId: ep.id },
            'emotion-verify-node: prior feedback_ledger emotion_verify_result corrupt → skip',
          );
          continue;
        }
        if (!entry.payload || typeof entry.payload !== 'object' || Array.isArray(entry.payload))
          continue;
        const unitId = resolveEpisodeUnitRef(ep as unknown as Record<string, unknown>);
        priorRecords.push({
          episodeId: ep.id,
          episodeIndex: ep.index,
          ...(unitId ? { unitId } : {}),
          payload: entry.payload as Record<string, unknown>,
        });
        break;
      }
    } catch (err) {
      if (isAbortError(err)) throw err;
      logger.warn(
        { projectPath, episodeId: ep.id, err: err instanceof Error ? err.message : String(err) },
        'emotion-verify-node: feedback_ledger_read failed for prior episode → graceful skip',
      );
    }
  }

  return buildReservoirCarryInFromPriorResults(priorRecords, currentIndex, decayFactor);
}

const EMOTION_VERIFY_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'emotion-verify-node',
  displayName: 'Emotion Verify Node',
  inputSchemaName: 'emotionVerifyInput',
  outputSchemaName: 'emotionVerifyResult',
  requiredArtifactKeys: [],
  producedArtifactKeys: [EMOTION_VERIFY_RESULT_KEY],
  sideEffects: [],
};

// artifact shape 守卫（mirror brief-compiler-node isValidPromiseRegistry / world-merge artifactAsRecord）

/** 轻量 promise_registry 形态守卫（mirror brief-compiler-node isValidPromiseRegistry）。 */
function isValidPromiseRegistry(v: unknown): v is PromiseRegistry {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as { promises?: unknown; beats?: unknown };
  return Array.isArray(r.promises) && Array.isArray(r.beats);
}

/**
 * 安全取 emotion_curve artifact（过滤非对象/数组，runEmotionVerify 内 safeParse 容错，此处只挡 gross misshape）。
 * assemble 总注入合法 EmotionCurve（safeParse 降级空 curve）；bypass 路径可能缺/坏 → undefined（runEmotionVerify 降级）。
 */
function readEmotionCurve(raw: unknown): EmotionCurve | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const c = raw as { points?: unknown };
  if (!Array.isArray(c.points)) return undefined;
  return raw as EmotionCurve;
}

/**
 * 判 promise.deadlineEpisodeId 是否已过（预期 payoff 未现 → 未兑现 setpoint 压低信号）。
 *
 * 纯代码机械比对（episode index 排序），非语义：
 * - deadlineEpisodeId 缺 → 无 deadline 概念 → false（不判未兑现）。
 * - deadlineEpisodeId === currentEpisodeId → deadline 是本章（本章尚在写，payoff 仍可能现）→ false（未过）。
 * - episodeOutlines 缺 → 无 index 排序无法判前后 → false（graceful，不造假「已过」）。
 * - deadlineIdx < currentIdx → deadline 在前章且仍 open → true（已过，未兑现）。
 * - deadlineIdx >= currentIdx → deadline 在后章 → false（未到）。
 *
 * @param deadlineEpisodeId  promise 逾期 episode id（NeuroBook deadlineChapterId 概念）。
 * @param currentEpisodeId   本章 episode id（resolveEpisodeId 从 chapter_brief_input 抽）。
 * @param episodeOutlines    episode 索引表（提供 index 排序；缺 → 无法判前后）。
 */
function isDeadlinePassed(
  deadlineEpisodeId: string | undefined,
  currentEpisodeId: string | undefined,
  episodeOutlines: readonly EpisodeOutline[],
): boolean {
  if (!deadlineEpisodeId || !currentEpisodeId) return false;
  if (deadlineEpisodeId === currentEpisodeId) return false; // 本章尚在写，payoff 仍可能现
  if (episodeOutlines.length === 0) return false; // 无 index 排序 → graceful 不判
  const idxById = new Map<string, number>();
  for (const ep of episodeOutlines) idxById.set(ep.id, ep.index);
  const deadlineIdx = idxById.get(deadlineEpisodeId);
  const currentIdx = idxById.get(currentEpisodeId);
  if (deadlineIdx === undefined || currentIdx === undefined) return false; // id 不在表内 → graceful
  return deadlineIdx < currentIdx;
}

/**
 * 从 promise_registry 派生 payoff 事件（caller 组装 runEmotionVerify 输入，design §2.1 / AGENT-005 2.4）。
 *
 * 纯代码（resolvePromiseFulfillment 派生 + index 比对，非语义）：
 * - fulfilled（resolvePromiseFulfillment 返 'fulfilled'，有有效 payoff beat）→ { fulfilled: true }（setpoint 上调信号）。
 * - open + deadlineEpisodeId 已过（isDeadlinePassed）→ { fulfilled: false }（setpoint 压低信号，创伤）。
 * - 其他（open + 未到 deadline / abandoned / 无 deadline）→ 不产事件（setpoint 不变）。
 *
 * abandoned 是作者意图终态（resolvePromiseFulfillment 返 'abandoned'）→ 不计 payoff（既非兑现也非未兑现创伤）。
 * autoFulfill=false 的 promise（resolvePromiseFulfillment 返原 status）→ 按 status 判（fulfilled/open 同上）。
 *
 * 🔑 **本章截止态**（design §3）：emotion-verify 在 promise-emergence 前，读的 promise_registry artifact 是
 * assemble 在 chain 启动前从 project.yaml 拍的快照（前章累积 beats），本章 emergence 登记的 payoff 同章不进
 * 此快照（避循环：本章 payoff 不反向抬 setpoint 影响本章 verify）。
 *
 * @param promiseRegistry   promise_registry artifact（assemble safeParse 注入，形状可信；bypass 路径防御）。
 * @param currentEpisodeId  本章 episode id（deadline 判定用）；undefined → 仅兑现判定，不判未兑现。
 * @param episodeOutlines   episode 索引表（deadline 前后判定用）；空 → 仅兑现判定。
 * @returns                 PayoffEvent[]（兑现 + 过期未兑现；空 = 无 payoff 信号，setpoint 不变）。
 */
export function derivePayoffEvents(
  promiseRegistry: PromiseRegistry | undefined,
  currentEpisodeId: string | undefined,
  episodeOutlines: readonly EpisodeOutline[],
): PayoffEvent[] {
  if (!promiseRegistry || promiseRegistry.promises.length === 0) return [];
  const events: PayoffEvent[] = [];
  const beats: readonly PromiseBeat[] = promiseRegistry.beats;
  for (const promise of promiseRegistry.promises) {
    const status = resolvePromiseFulfillment(promise, beats);
    const hasActivePayoffBeat =
      status === 'open' &&
      promise.autoFulfill !== false &&
      beats.some(
        (b) =>
          b.promiseId === promise.id &&
          b.kind === 'payoff' &&
          (b as { state?: string }).state !== 'archived',
      );
    const meta: Pick<PayoffEvent, 'importance' | 'promiseId'> = {
      ...(typeof promise.importance === 'number' && Number.isFinite(promise.importance)
        ? { importance: promise.importance }
        : {}),
      ...(typeof promise.id === 'string' && promise.id.trim().length > 0
        ? { promiseId: promise.id.trim() }
        : {}),
    };
    if (status === 'fulfilled' || hasActivePayoffBeat) {
      events.push({ fulfilled: true, ...meta });
    } else if (status === 'open') {
      // open + deadline 已过 → 预期 payoff 未现 → 未兑现（创伤信号）。
      if (isDeadlinePassed(promise.deadlineEpisodeId, currentEpisodeId, episodeOutlines)) {
        events.push({ fulfilled: false, ...meta });
      }
    }
    // abandoned / open-未到-deadline → 不产事件（setpoint 不变）。
  }
  return events;
}

/**
 * 从 asset_cards artifact 抽 character 卡子集（id + personality.emotionElasticity，computeSetpoint 消费）。
 *
 * asset_cards 由 write_chapter post-assemble 注入 initialArtifacts['asset_cards']（mirror world_state_snapshot
 * optional artifact 注入模式）。shell IPC 路径未注入 → undefined → runEmotionVerify 用默认 τ（graceful，
 * design §10）。只读 character 卡（type='character'），其余类型跳过（emotionElasticity 只挂角色卡 personality）。
 *
 * 结构上兼容 CharacterCardForEmotion（{id, personality?{emotionElasticity?}}）——完整角色卡是超集，直传即可。
 * 坏条目（非对象 / 缺 id / personality 非 object）跳过（不抛，mirror CR-4.1-07 坏条目单独丢哲学）。
 *
 * @param assetCardsRaw  asset_cards artifact（write_chapter 注入；undefined/非数组 → 空数组，runEmotionVerify 用默认 τ）。
 * @returns              CharacterCardForEmotion[]（character 卡子集；空 = 无角色卡，computeSetpoint 全用默认 τ）。
 */
export function extractCharacterCards(assetCardsRaw: unknown): CharacterCardForEmotion[] {
  if (!Array.isArray(assetCardsRaw)) return [];
  const cards: CharacterCardForEmotion[] = [];
  for (const card of assetCardsRaw) {
    if (!card || typeof card !== 'object') continue;
    const c = card as { type?: unknown; id?: unknown; personality?: unknown };
    if (c.type !== 'character') continue;
    if (typeof c.id !== 'string' || c.id.length === 0) continue;
    // personality 非对象（含 null/undefined）→ 不带 personality（computeSetpoint 视为 elasticity 缺失，用默认 τ）。
    if (c.personality && typeof c.personality === 'object' && !Array.isArray(c.personality)) {
      cards.push({
        id: c.id,
        personality: c.personality as CharacterCardForEmotion['personality'],
      });
    } else {
      cards.push({ id: c.id });
    }
  }
  return cards;
}

const HIGH_SUSPENSE_PROMISE_CATEGORIES = new Set([
  'countdown_crisis',
  'revenge_debt',
  'ranking_milestone',
  'setup_payoff',
  'prophecy',
]);

function asPlainRecord(raw: unknown): Record<string, unknown> | undefined {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
}

function trimNonEmptyText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNonNegativeInt(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : undefined;
}

function positiveChapterNumberToZeroIndex(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 1
    ? Math.floor(raw) - 1
    : undefined;
}

function resolveBasisProject(
  artifacts: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const basis = asPlainRecord(artifacts['native_chapter_source_basis']);
  return asPlainRecord(basis?.project);
}

function resolveEpisodeOutlinesSource(artifacts: Record<string, unknown>): EpisodeOutline[] {
  if (Array.isArray(artifacts['episode_outlines'])) {
    return artifacts['episode_outlines'] as EpisodeOutline[];
  }
  const basisProject = resolveBasisProject(artifacts);
  if (Array.isArray(basisProject?.episode_outlines)) {
    return basisProject.episode_outlines as EpisodeOutline[];
  }
  return [];
}

function extractPlotRulerInput(
  creativeBrief: Record<string, unknown> | undefined,
): EmotionPlotRulerInput | undefined {
  const raw = asPlainRecord(creativeBrief?.plot_ruler_profile);
  if (!raw) return undefined;

  const out: EmotionPlotRulerInput = {};
  const rawBand = asPlainRecord(raw.compressionToReboundRatioBand);
  if (
    rawBand &&
    typeof rawBand.min === 'number' &&
    Number.isFinite(rawBand.min) &&
    typeof rawBand.max === 'number' &&
    Number.isFinite(rawBand.max)
  ) {
    const varianceNote = trimNonEmptyText(rawBand.variance_note);
    out.compressionToReboundRatioBand = {
      min: rawBand.min,
      ...(typeof rawBand.p25 === 'number' && Number.isFinite(rawBand.p25)
        ? { p25: rawBand.p25 }
        : {}),
      ...(typeof rawBand.p75 === 'number' && Number.isFinite(rawBand.p75)
        ? { p75: rawBand.p75 }
        : {}),
      max: rawBand.max,
      ...(varianceNote ? { variance_note: varianceNote } : {}),
    };
  }
  if (typeof raw.minCompressionDip === 'number' && Number.isFinite(raw.minCompressionDip)) {
    out.minCompressionDip = raw.minCompressionDip;
  }
  if (typeof raw.minCompressionDepth === 'number' && Number.isFinite(raw.minCompressionDepth)) {
    out.minCompressionDepth = raw.minCompressionDepth;
  }
  if (
    typeof raw.maxConsecutiveSuppressionChapters === 'number' &&
    Number.isFinite(raw.maxConsecutiveSuppressionChapters)
  ) {
    out.maxConsecutiveSuppressionChapters = raw.maxConsecutiveSuppressionChapters;
  }
  if (
    typeof raw.maxConsecutiveClimaxChapters === 'number' &&
    Number.isFinite(raw.maxConsecutiveClimaxChapters)
  ) {
    out.maxConsecutiveClimaxChapters = raw.maxConsecutiveClimaxChapters;
  }

  const rawThresholds = asPlainRecord(raw.emotionThresholds);
  if (rawThresholds) {
    const thresholds: NonNullable<EmotionPlotRulerInput['emotionThresholds']> = {};
    if (
      typeof rawThresholds.minCompressionDip === 'number' &&
      Number.isFinite(rawThresholds.minCompressionDip)
    ) {
      thresholds.minCompressionDip = rawThresholds.minCompressionDip;
    }
    if (
      typeof rawThresholds.minCompressionToReboundRatio === 'number' &&
      Number.isFinite(rawThresholds.minCompressionToReboundRatio)
    ) {
      thresholds.minCompressionToReboundRatio = rawThresholds.minCompressionToReboundRatio;
    }
    if (
      typeof rawThresholds.maxCompressionToReboundRatio === 'number' &&
      Number.isFinite(rawThresholds.maxCompressionToReboundRatio)
    ) {
      thresholds.maxCompressionToReboundRatio = rawThresholds.maxCompressionToReboundRatio;
    }
    if (
      typeof rawThresholds.maxConsecutiveSuppressionChapters === 'number' &&
      Number.isFinite(rawThresholds.maxConsecutiveSuppressionChapters)
    ) {
      thresholds.maxConsecutiveSuppressionChapters =
        rawThresholds.maxConsecutiveSuppressionChapters;
    }
    if (
      typeof rawThresholds.maxConsecutiveClimaxChapters === 'number' &&
      Number.isFinite(rawThresholds.maxConsecutiveClimaxChapters)
    ) {
      thresholds.maxConsecutiveClimaxChapters = rawThresholds.maxConsecutiveClimaxChapters;
    }
    if (
      typeof rawThresholds.flatSpanThreshold === 'number' &&
      Number.isFinite(rawThresholds.flatSpanThreshold)
    ) {
      thresholds.flatSpanThreshold = rawThresholds.flatSpanThreshold;
    }
    if (Object.keys(thresholds).length > 0) {
      out.emotionThresholds = thresholds;
    }
  }

  const presetKey = trimNonEmptyText(raw.presetKey);
  if (presetKey) out.presetKey = presetKey;
  const sourceDeconTitle = trimNonEmptyText(raw.sourceDeconTitle);
  if (sourceDeconTitle) out.sourceDeconTitle = sourceDeconTitle;

  return Object.keys(out).length > 0 ? out : undefined;
}

interface EmotionVerifyV3Context {
  episodeId?: string;
  currentEpisode?: Record<string, unknown>;
  currentUnit?: Record<string, unknown>;
  currentUnitRef?: string;
  allUnits: Record<string, unknown>[];
  plotRuler?: EmotionPlotRulerInput;
  structureStrictness?: StructureStrictness;
  freeformOverride: boolean;
  intentionalVarianceReason?: string;
}

function resolveEmotionVerifyV3Context(
  artifacts: Record<string, unknown>,
  episodeOutlines: readonly EpisodeOutline[],
): EmotionVerifyV3Context {
  const basisProject = resolveBasisProject(artifacts);
  const basisNovel = asPlainRecord(basisProject?.novel);
  const creativeBrief =
    asPlainRecord(artifacts['creative_brief']) ?? asPlainRecord(basisProject?.creative_brief);

  const rawStrictness = creativeBrief?.structure_strictness;
  const structureStrictness: StructureStrictness | undefined =
    rawStrictness === 'commercial_tight' ||
    rawStrictness === 'balanced_organic' ||
    rawStrictness === 'literary_freeform'
      ? rawStrictness
      : undefined;
  const plotRuler = extractPlotRulerInput(creativeBrief);

  // ── 当前章与章节表多路径解析（episode_outlines / chapters / novel_chapters / native_chapter_source_basis）──
  const rawChapters = (
    Array.isArray(artifacts['chapters'])
      ? artifacts['chapters']
      : Array.isArray(artifacts['novel_chapters'])
        ? artifacts['novel_chapters']
        : Array.isArray(basisNovel?.chapters)
          ? basisNovel.chapters
          : []
  ).filter((ch): ch is Record<string, unknown> => Boolean(asPlainRecord(ch)));

  const briefInput = asPlainRecord(artifacts['chapter_brief_input']);
  const briefInputInner = asPlainRecord(briefInput?.brief);
  const chapterBrief = asPlainRecord(artifacts['chapter_brief']);
  const draftInitial = asPlainRecord(artifacts['draft.initial']);
  const chapterAccept = asPlainRecord(artifacts['chapter_accept']);
  const nativeTarget = asPlainRecord(artifacts['native_enhanced_chapter_target']);

  const chapterIdCandidate =
    trimNonEmptyText(chapterAccept?.chapterId) ??
    trimNonEmptyText(nativeTarget?.chapterId) ??
    trimNonEmptyText(draftInitial?.chapterId);

  let episodeId =
    resolveEpisodeId(artifacts['chapter_brief_input']) ??
    trimNonEmptyText(nativeTarget?.episodeId) ??
    trimNonEmptyText(chapterAccept?.episodeId);

  if (!episodeId && chapterIdCandidate && rawChapters.length > 0) {
    const directChapter = rawChapters.find((ch) => trimNonEmptyText(ch.id) === chapterIdCandidate);
    episodeId =
      trimNonEmptyText(directChapter?.episodeId) ??
      (episodeOutlines.length > 0
        ? resolveEpisodeIdForChapter(
            episodeOutlines as unknown as ResolvableEpisode[],
            rawChapters as unknown as ResolvableChapter[],
            chapterIdCandidate,
          )
        : undefined);
  }

  let currentEpisode: Record<string, unknown> | undefined;
  if (episodeId && episodeOutlines.length > 0) {
    currentEpisode = asPlainRecord(episodeOutlines.find((ep) => ep?.id === episodeId));
  }
  if (!currentEpisode && episodeId && rawChapters.length > 0 && episodeOutlines.length > 0) {
    const mappedEpId =
      trimNonEmptyText(
        rawChapters.find((ch) => trimNonEmptyText(ch.id) === episodeId)?.episodeId,
      ) ??
      resolveEpisodeIdForChapter(
        episodeOutlines as unknown as ResolvableEpisode[],
        rawChapters as unknown as ResolvableChapter[],
        episodeId,
      );
    if (mappedEpId) {
      currentEpisode = asPlainRecord(episodeOutlines.find((ep) => ep?.id === mappedEpId));
      if (currentEpisode) {
        episodeId = mappedEpId;
      }
    }
  }
  if (!currentEpisode && episodeOutlines.length > 0) {
    const zeroBasedIdx =
      finiteNonNegativeInt(briefInput?.episodeIndex) ??
      finiteNonNegativeInt(briefInput?.index) ??
      positiveChapterNumberToZeroIndex(briefInput?.chapterNumber) ??
      finiteNonNegativeInt(briefInputInner?.episodeIndex) ??
      finiteNonNegativeInt(briefInputInner?.index) ??
      positiveChapterNumberToZeroIndex(briefInputInner?.chapterNumber) ??
      finiteNonNegativeInt(chapterBrief?.episodeIndex) ??
      positiveChapterNumberToZeroIndex(chapterBrief?.chapterNumber);
    if (zeroBasedIdx !== undefined) {
      currentEpisode = asPlainRecord(episodeOutlines.find((ep) => ep?.index === zeroBasedIdx));
      if (currentEpisode && !episodeId) {
        episodeId = trimNonEmptyText(currentEpisode.id);
      }
    }
  }

  let currentChapter: Record<string, unknown> | undefined;
  if (rawChapters.length > 0) {
    if (chapterIdCandidate) {
      currentChapter = rawChapters.find((ch) => trimNonEmptyText(ch.id) === chapterIdCandidate);
    }
    if (!currentChapter && episodeId) {
      currentChapter = rawChapters.find(
        (ch) =>
          trimNonEmptyText(ch.episodeId) === episodeId || trimNonEmptyText(ch.id) === episodeId,
      );
    }
  }

  // ── 分卷 outline_phases 与小故事单元 StoryUnit 多路径单源收集（collectAllStoryUnits）──
  const outlineV2 = asPlainRecord(artifacts['outline_v2']);
  const outlineLegacy = asPlainRecord(artifacts['outline']);
  const basisOutlineV2 = asPlainRecord(basisProject?.outline_v2);

  const rawPhaseSources = [
    ...(Array.isArray(artifacts['outline_phases']) ? artifacts['outline_phases'] : []),
    ...(Array.isArray(outlineV2?.phases) ? outlineV2.phases : []),
    ...(Array.isArray(outlineLegacy?.phases) ? outlineLegacy.phases : []),
    ...(Array.isArray(basisProject?.outlinePhases) ? basisProject.outlinePhases : []),
    ...(Array.isArray(basisOutlineV2?.phases) ? basisOutlineV2.phases : []),
  ].filter((p): p is Record<string, unknown> => Boolean(asPlainRecord(p)));

  const phasesById = new Map<string, Record<string, unknown>>();
  const mergedPhases: Record<string, unknown>[] = [];
  for (const p of rawPhaseSources) {
    const pid = trimNonEmptyText(p.id);
    if (!pid) {
      mergedPhases.push(p);
      continue;
    }
    const existing = phasesById.get(pid);
    if (!existing) {
      const copy: Record<string, unknown> = { ...p };
      phasesById.set(pid, copy);
      mergedPhases.push(copy);
    } else {
      if (existing.freeform_override !== true && p.freeform_override === true) {
        existing.freeform_override = true;
      }
      if (
        !trimNonEmptyText(existing.intentional_variance_reason) &&
        trimNonEmptyText(p.intentional_variance_reason)
      ) {
        existing.intentional_variance_reason = p.intentional_variance_reason;
      }
      if (Array.isArray(p.story_units)) {
        existing.story_units = Array.isArray(existing.story_units)
          ? [...existing.story_units, ...p.story_units]
          : [...p.story_units];
      }
    }
  }

  const rawRootStoryUnits = [
    ...(Array.isArray(artifacts['story_units']) ? artifacts['story_units'] : []),
    ...(Array.isArray(outlineV2?.story_units) ? outlineV2.story_units : []),
    ...(Array.isArray(outlineLegacy?.story_units) ? outlineLegacy.story_units : []),
    ...(Array.isArray(basisOutlineV2?.story_units) ? basisOutlineV2.story_units : []),
  ].filter((u): u is Record<string, unknown> => Boolean(asPlainRecord(u)));

  const allUnits = collectAllStoryUnits({
    phases: mergedPhases as ReadonlyArray<{
      id?: string;
      story_units?: ReadonlyArray<Record<string, unknown>>;
    }>,
    story_units: rawRootStoryUnits,
  }) as unknown as Record<string, unknown>[];

  const currentUnitRef =
    (currentEpisode ? resolveEpisodeUnitRef(currentEpisode) : undefined) ??
    (currentChapter ? resolveEpisodeUnitRef(currentChapter) : undefined);
  const currentUnit = currentUnitRef
    ? allUnits.find((u) => trimNonEmptyText(u.id) === currentUnitRef)
    : undefined;
  const currentPhaseRef =
    trimNonEmptyText(currentEpisode?.phase_ref) ??
    trimNonEmptyText(currentChapter?.phase_ref) ??
    trimNonEmptyText(currentUnit?.phase_ref);
  const currentPhase = currentPhaseRef ? phasesById.get(currentPhaseRef) : undefined;
  const directorPlan = asPlainRecord(artifacts['director_climax_twist_plan']);

  const freeformOverride = Boolean(
    currentEpisode?.freeform_override === true ||
      currentUnit?.freeform_override === true ||
      currentPhase?.freeform_override === true ||
      currentChapter?.freeform_override === true ||
      directorPlan?.freeformOverride === true ||
      directorPlan?.freeform_override === true,
  );
  const intentionalVarianceReason =
    trimNonEmptyText(currentEpisode?.intentional_variance_reason) ??
    trimNonEmptyText(currentUnit?.intentional_variance_reason) ??
    trimNonEmptyText(currentPhase?.intentional_variance_reason) ??
    trimNonEmptyText(currentChapter?.intentional_variance_reason) ??
    trimNonEmptyText(directorPlan?.intentionalVarianceReason) ??
    trimNonEmptyText(directorPlan?.intentional_variance_reason);

  return {
    ...(episodeId ? { episodeId } : {}),
    ...(currentEpisode ? { currentEpisode } : {}),
    ...(currentUnit ? { currentUnit } : {}),
    ...(currentUnitRef ? { currentUnitRef } : {}),
    allUnits,
    ...(plotRuler ? { plotRuler } : {}),
    ...(structureStrictness ? { structureStrictness } : {}),
    freeformOverride,
    ...(intentionalVarianceReason ? { intentionalVarianceReason } : {}),
  };
}

function getSceneEpisodeIds(scene: unknown): string[] {
  const s = asPlainRecord(scene);
  if (!s) return [];
  const out = new Set<string>();
  const direct = trimNonEmptyText(s.episodeId);
  if (direct) out.add(direct);
  if (Array.isArray(s.presentationSpans)) {
    for (const span of s.presentationSpans) {
      const epId = trimNonEmptyText(asPlainRecord(span)?.episodeId);
      if (epId) out.add(epId);
    }
  }
  return Array.from(out);
}

function hasOpenCrossUnitContinuationLine(params: {
  sceneGraph: SceneGraph | undefined;
  episodeOutlines: readonly EpisodeOutline[];
  currentEpisode: Record<string, unknown> | undefined;
  currentUnit: Record<string, unknown> | undefined;
  currentUnitRef: string | undefined;
}): boolean {
  const { sceneGraph, episodeOutlines, currentEpisode, currentUnit, currentUnitRef } = params;
  if (!sceneGraph || !Array.isArray(sceneGraph.lines) || sceneGraph.lines.length === 0) {
    return false;
  }
  const nodes = Array.isArray(sceneGraph.nodes) ? sceneGraph.nodes : [];
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const episodeById = new Map<string, EpisodeOutline>();
  const indexByEpisodeId = new Map<string, number>();
  for (const ep of episodeOutlines) {
    if (!ep || typeof ep.id !== 'string') continue;
    episodeById.set(ep.id, ep);
    if (typeof ep.index === 'number' && Number.isFinite(ep.index)) {
      indexByEpisodeId.set(ep.id, ep.index);
    }
  }

  const targetEpIdx =
    typeof currentEpisode?.index === 'number' && Number.isFinite(currentEpisode.index)
      ? currentEpisode.index
      : undefined;
  const targetUnitId = trimNonEmptyText(currentUnit?.id) ?? currentUnitRef;
  const preferredLineRef = trimNonEmptyText(
    asPlainRecord(currentUnit?.anti_deflation_renewal)?.continuous_line_ref,
  );

  for (const line of sceneGraph.lines) {
    if (!line || typeof line !== 'object') continue;
    if (line.topology_role === 'offline' || line.topology_role === 'side') continue;
    const rawVis = asPlainRecord((line as { visibility?: unknown }).visibility);
    if (rawVis?.status === 'hidden-until') continue;

    const family = inferPlotLineFamily(line);
    const isContinuation =
      family === 'continuous' ||
      family === 'delayed' ||
      (preferredLineRef !== undefined && line.id === preferredLineRef);
    if (!isContinuation) continue;

    const lineNodes = nodes.filter(
      (n) => Array.isArray(n.lineTags) && n.lineTags.includes(line.id),
    );
    if (lineNodes.length === 0) return true;

    let hasNodeBeyondCurrent = false;
    for (const n of lineNodes) {
      for (const epId of getSceneEpisodeIds(n)) {
        const ep = episodeById.get(epId);
        const epIdx =
          indexByEpisodeId.get(epId) ?? (typeof ep?.index === 'number' ? ep.index : undefined);
        if (targetEpIdx !== undefined && epIdx !== undefined && epIdx > targetEpIdx) {
          hasNodeBeyondCurrent = true;
          break;
        }
        const epUnitRef = ep
          ? resolveEpisodeUnitRef(ep as unknown as Record<string, unknown>)
          : undefined;
        if (targetUnitId && epUnitRef && epUnitRef !== targetUnitId) {
          if (targetEpIdx === undefined || epIdx === undefined || epIdx >= targetEpIdx) {
            hasNodeBeyondCurrent = true;
            break;
          }
        }
      }
      if (hasNodeBeyondCurrent) break;
    }
    if (hasNodeBeyondCurrent) return true;

    if (!line.convergence_target) return true;
    const targetNode = nodeById.get(line.convergence_target);
    if (!targetNode) return true;
    const convEpIds = getSceneEpisodeIds(targetNode);
    if (convEpIds.length === 0 || targetEpIdx === undefined) return true;
    const closedAtOrBeforeTarget = convEpIds.every((epId) => {
      const idx = indexByEpisodeId.get(epId);
      return idx !== undefined && idx <= targetEpIdx;
    });
    if (!closedAtOrBeforeTarget) return true;
  }

  return false;
}

/**
 * 组装写后防贤者时间 / 提前泄气结构上下文（Wave 8 V3，纯代码 ADR-3）：
 * 仅当本章存在高权重期待（importance >= 0.75）兑现时返回上下文，避免历史早章已兑现期待跨章误报。
 */
function buildDesireRenewalContext(params: {
  promiseRegistry: PromiseRegistry | undefined;
  sceneGraph: SceneGraph | undefined;
  episodeOutlines: readonly EpisodeOutline[];
  currentEpisodeId: string | undefined;
  currentEpisode: Record<string, unknown> | undefined;
  currentUnit: Record<string, unknown> | undefined;
  currentUnitRef: string | undefined;
  allUnits: readonly Record<string, unknown>[];
}): DesireRenewalContext | undefined {
  const {
    promiseRegistry,
    sceneGraph,
    episodeOutlines,
    currentEpisodeId,
    currentEpisode,
    currentUnit,
    currentUnitRef,
    allUnits,
  } = params;
  if (!promiseRegistry || promiseRegistry.promises.length === 0) return undefined;

  const sceneToEpisodeIds = new Map<string, string[]>();
  if (sceneGraph && Array.isArray(sceneGraph.nodes)) {
    for (const node of sceneGraph.nodes) {
      if (node && typeof node.id === 'string') {
        sceneToEpisodeIds.set(node.id, getSceneEpisodeIds(node));
      }
    }
  }

  const beatsByPromise = new Map<string, PromiseBeat[]>();
  for (const beat of promiseRegistry.beats) {
    const list = beatsByPromise.get(beat.promiseId);
    if (list) list.push(beat);
    else beatsByPromise.set(beat.promiseId, [beat]);
  }

  const getBeatEpisodeIds = (beat: PromiseBeat): string[] => {
    const out = new Set<string>();
    const direct = trimNonEmptyText(beat.episodeId);
    if (direct) out.add(direct);
    if (typeof beat.sceneRef === 'string') {
      for (const epId of sceneToEpisodeIds.get(beat.sceneRef) ?? []) out.add(epId);
    }
    return Array.from(out);
  };

  const evaluatePromiseState = (p: PromiseRegistry['promises'][number]) => {
    const own = beatsByPromise.get(p.id) ?? [];
    const status = resolvePromiseFulfillment(p, own);
    const activePayoffBeats = own.filter(
      (b) => b.kind === 'payoff' && (b as { state?: string }).state !== 'archived',
    );
    const fulfilled =
      status === 'fulfilled' ||
      (status === 'open' && p.autoFulfill !== false && activePayoffBeats.length > 0);
    return { own, status, activePayoffBeats, fulfilled };
  };

  const fulfilledHighImportancePromiseIds: string[] = [];
  for (const p of promiseRegistry.promises) {
    const importance =
      typeof p.importance === 'number' && Number.isFinite(p.importance) ? p.importance : 0.5;
    if (importance < HIGH_IMPORTANCE_PAYOFF_THRESHOLD) continue;
    const { status, activePayoffBeats, fulfilled } = evaluatePromiseState(p);
    if (status === 'abandoned' || !fulfilled) continue;

    if (currentEpisodeId !== undefined) {
      const resolvedChapter = trimNonEmptyText(
        (p as { resolvedChapter?: unknown }).resolvedChapter,
      );
      const hasPayoffInCurrent = activePayoffBeats.some((b) =>
        getBeatEpisodeIds(b).includes(currentEpisodeId),
      );
      const resolvedInCurrent = resolvedChapter === currentEpisodeId;
      const isFulfilledWithoutEpisodeMetadata =
        resolvedChapter === undefined &&
        !activePayoffBeats.some((b) => getBeatEpisodeIds(b).length > 0);
      if (hasPayoffInCurrent || resolvedInCurrent || isFulfilledWithoutEpisodeMetadata) {
        fulfilledHighImportancePromiseIds.push(p.id);
      }
    } else {
      fulfilledHighImportancePromiseIds.push(p.id);
    }
  }

  if (fulfilledHighImportancePromiseIds.length === 0) return undefined;

  const fulfilledHighIdSet = new Set(fulfilledHighImportancePromiseIds);
  let remainingOpenHighImportanceCount = 0;
  let plantedHighSuspenseCount = 0;

  for (const p of promiseRegistry.promises) {
    if (fulfilledHighIdSet.has(p.id) || p.paused === true) continue;
    const { own, status, fulfilled } = evaluatePromiseState(p);
    if (fulfilled || status !== 'open') continue;

    const importance =
      typeof p.importance === 'number' && Number.isFinite(p.importance) ? p.importance : 0.5;
    if (importance >= HIGH_IMPORTANCE_PAYOFF_THRESHOLD) {
      remainingOpenHighImportanceCount += 1;
    }

    const isHighSuspense =
      importance >= 0.6 ||
      (typeof p.category === 'string' && HIGH_SUSPENSE_PROMISE_CATEGORIES.has(p.category));
    if (isHighSuspense) {
      const plantedInCurrent = own.some((b) => {
        if (b.kind !== 'plant') return false;
        if (currentEpisodeId === undefined) return true;
        return getBeatEpisodeIds(b).includes(currentEpisodeId);
      });
      if (plantedInCurrent) {
        plantedHighSuspenseCount += 1;
      }
    }
  }

  const unitRenewal = asPlainRecord(currentUnit?.anti_deflation_renewal);
  const epStakes = asPlainRecord(currentEpisode?.climax_stakes_card);
  const epSettlement = asPlainRecord(epStakes?.payoff_settlement);
  const hasNextDesireSeed = Boolean(
    trimNonEmptyText(unitRenewal?.next_desire_seed) ||
      trimNonEmptyText(epSettlement?.next_hook) ||
      (currentUnit === undefined &&
        currentEpisode === undefined &&
        allUnits.some((u) =>
          Boolean(trimNonEmptyText(asPlainRecord(u.anti_deflation_renewal)?.next_desire_seed)),
        )),
  );

  const hasOpenContinuationLine = hasOpenCrossUnitContinuationLine({
    sceneGraph,
    episodeOutlines,
    currentEpisode,
    currentUnit,
    currentUnitRef,
  });

  const epAnchorRefsCount = Array.isArray(currentEpisode?.expectation_anchor_refs)
    ? (currentEpisode.expectation_anchor_refs as unknown[]).filter((s) =>
        Boolean(trimNonEmptyText(s)),
      ).length
    : 0;
  const newHighSuspenseAnchorCount = epAnchorRefsCount + plantedHighSuspenseCount;

  return {
    fulfilledHighImportancePromiseIds,
    remainingOpenHighImportanceCount,
    hasNextDesireSeed,
    hasOpenContinuationLine,
    newHighSuspenseAnchorCount,
  };
}

// emotion-verify-node 节点（纯代码：取 4 源 + V3 标尺/自由破格/防贤者时间上下文 + 调 runEmotionVerify aggregator）

/**
 * 构造 emotion-verify 节点（纯代码，无 LLM generate，design §1-§3）。
 *
 * run 流程：
 *  1. 读 `emotion_curve` artifact（Director 产目标弧，assembleChapterChainArtifacts 注入）→ readEmotionCurve 守卫。
 *  2. 解析 `currentEpisodeId` 及 Wave 8 V3 上下文（`creative_brief.plot_ruler_profile` / `structure_strictness` /
 *     当前章+所属 StoryUnit+所属卷 `freeform_override` 与 `intentional_variance_reason`，多路径兼容运行态 artifacts）——
 *     提前到 fetch 前：fetch 取跨章全集后需按本章 sliceId prefix filter（step 3）。
 *  3. 读 emotional patches（6.6 写后抽取）via fetchWorldPatchesViaTool（query_world_slice builtin，mirror
 *     promise-emergence / brief-compiler stateAtT 取 patches）。工具未注册 / IPC 失败 / 无数据 → undefined
 *     （DTW 跳过，runEmotionVerify 降级，不崩）。**只读不写**——fetch 取**跨章**全集 patches（含 emotional 轴，
 *     fetchWorldPatchesViaTool 无过滤，promise-emergence / brief-compiler 也依赖全集，不改共用函数），本端 filter
 *     本章（sliceId prefix `${currentEpisodeId}:`，6.6 稳定 slice.id 约定 world-state-merge.ts:160）+ runEmotionVerify
 *     内部 filter axis='emotional'。🔑 **本章 filter 必要（design §2.1 章级偏离指纹）**：DTW 比对 本章
 *     emotion_curve（本章目标 per-scene）vs actual patches——actual 必须限本章，否则跨章 actual vs 本章 target =
 *     多章项目语义错位（DTW 距离无意义）。currentEpisodeId 缺 → 不 filter（graceful，全集 = 本章集，单章/首章/测试 OK）。
 *  4. 读 `promise_registry` artifact（assemble 注入）→ isValidPromiseRegistry 守卫 + derivePayoffEvents 派生
 *     payoff 事件（含 importance/promiseId）+ 组装写后防贤者时间 `desireRenewalContext`。
 *  5. 读 `asset_cards` artifact（write_chapter post-assemble 注入；IPC 路径可能缺）→ extractCharacterCards
 *     抽 character 卡 emotionElasticity。
 *  6. 调 runEmotionVerify（接通 plotRuler / structureStrictness / freeformOverride / intentionalVarianceReason /
 *     desireRenewalContext + reservoirCarryIn）→ EmotionVerifyResult。
 *  7. 产 `emotion_verify_result` artifact（链段，mirror route_decision 形态，不进 project.yaml）。
 *
 * graceful（design §10 / mirror promise-emergence-node CR-E3）：任一数据源缺/坏 → 降级（degraded result /
 * 跳过该源），**不抛、不阻断链**。emotion-verify 是增强非硬约束——失败只意味着本章无 verify 指纹，链段照跑
 * （draft / review / route 等硬约束节点不受影响）。runEmotionVerify 自身 graceful（emotion_curve 空 → degraded
 * result）；本节点 additional try/catch 兜底 fetch / derive 抛错（defensive，违注释承诺「不崩链」）。
 *
 * 范式判据：取源 + 调纯函数 aggregator = 纯代码机械（无 LLM/无 db 写/无副作用）。fetch = 副作用（IPC 读 db）
 * 但只读；setpoint/topology/DTW/payoff 数学全在 runEmotionVerify 纯函数（ADR-3 确定性计算归纯代码）。
 */
export function createEmotionVerifyNode(options?: RunEmotionVerifyOptions): AgentNode {
  return {
    contract: EMOTION_VERIFY_CONTRACT,
    async run(input: NodeRunInput): Promise<NodeResult> {
      const { run } = input;

      // ── 1. emotion_curve artifact（目标轨，Director 产）──
      const emotionCurve = readEmotionCurve(run.artifacts['emotion_curve']);

      const episodeOutlines = resolveEpisodeOutlinesSource(run.artifacts);
      let v3Context: EmotionVerifyV3Context = {
        episodeId: resolveEpisodeId(run.artifacts['chapter_brief_input']),
        allUnits: [],
        freeformOverride: false,
      };
      try {
        v3Context = resolveEmotionVerifyV3Context(run.artifacts, episodeOutlines);
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'emotion-verify-node: resolveEmotionVerifyV3Context threw → graceful defaults',
        );
      }
      const currentEpisodeId = v3Context.episodeId;

      // ── 3. emotional patches（实际轨，6.6 写后抽取，经 db builtin 读 + 本章 filter）──
      let emotionalPatches: readonly WorldPatch[] | undefined;
      try {
        const allPatches = await fetchWorldPatchesViaTool(run.projectPath);
        if (allPatches && currentEpisodeId) {
          const prefix = `${currentEpisodeId}:`;
          emotionalPatches = allPatches.filter((p) => p.sliceId.startsWith(prefix));
        } else {
          // currentEpisodeId 缺 → 不 filter（全集，单章/首章/测试 graceful）；allPatches undefined → 透传 undefined。
          emotionalPatches = allPatches;
        }
      } catch (err) {
        if (isAbortError(err)) throw err;
        logger.warn(
          { projectPath: run.projectPath, err: err instanceof Error ? err.message : String(err) },
          'emotion-verify-node: fetchWorldPatchesViaTool threw → graceful undefined (DTW skipped)',
        );
      }

      // ── 4. promise_registry artifact → payoff 事件 + 防贤者时间 desireRenewalContext ──
      const promiseRegistry = isValidPromiseRegistry(run.artifacts['promise_registry'])
        ? run.artifacts['promise_registry']
        : undefined;
      let payoffEvents: PayoffEvent[] = [];
      try {
        payoffEvents = derivePayoffEvents(promiseRegistry, currentEpisodeId, episodeOutlines);
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'emotion-verify-node: derivePayoffEvents threw → graceful empty payoff (setpoint 不变)',
        );
      }
      const rawSceneGraph = asPlainRecord(run.artifacts['scene_graph']);
      const sceneGraph =
        rawSceneGraph && Array.isArray(rawSceneGraph.nodes) && Array.isArray(rawSceneGraph.lines)
          ? (rawSceneGraph as unknown as SceneGraph)
          : undefined;
      let desireRenewalContext: DesireRenewalContext | undefined;
      try {
        desireRenewalContext = buildDesireRenewalContext({
          promiseRegistry,
          sceneGraph,
          episodeOutlines,
          currentEpisodeId,
          currentEpisode: v3Context.currentEpisode,
          currentUnit: v3Context.currentUnit,
          currentUnitRef: v3Context.currentUnitRef,
          allUnits: v3Context.allUnits,
        });
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'emotion-verify-node: buildDesireRenewalContext threw → graceful undefined',
        );
      }

      // ── 5. asset_cards artifact → character 卡 emotionElasticity ──
      const characterCards = extractCharacterCards(run.artifacts['asset_cards']);

      let reservoirCarryIn: CompressionReservoirCarryIn | null | undefined =
        options?.reservoirCarryIn;
      if (reservoirCarryIn === undefined) {
        try {
          reservoirCarryIn = await fetchReservoirCarryInFromFeedbackLedger(
            run.projectPath,
            currentEpisodeId,
            episodeOutlines,
            options?.reservoirDecayFactor,
          );
        } catch (err) {
          if (isAbortError(err)) throw err;
          logger.warn(
            { projectPath: run.projectPath, err: err instanceof Error ? err.message : String(err) },
            'emotion-verify-node: cross-chapter reservoir carry-in lookup failed → graceful undefined',
          );
        }
      }

      const effectivePlotRuler =
        options?.plotRuler !== undefined ? options.plotRuler : v3Context.plotRuler;
      const effectiveStructureStrictness =
        options?.structureStrictness !== undefined
          ? options.structureStrictness
          : v3Context.structureStrictness;
      const effectiveFreeformOverride =
        options?.freeformOverride !== undefined
          ? options.freeformOverride
          : v3Context.freeformOverride
            ? true
            : undefined;
      const effectiveIntentionalVarianceReason =
        options?.intentionalVarianceReason !== undefined
          ? options.intentionalVarianceReason
          : v3Context.intentionalVarianceReason;

      // ── 6. 调 runEmotionVerify 纯函数 aggregator（双轴 + 分段蓄水池 + V3 标尺/自由破格/防贤者时间）──
      let result: EmotionVerifyResult;
      try {
        result = runEmotionVerify(
          {
            emotionCurve,
            emotionalPatches,
            payoffEvents,
            characterCards,
            ...(reservoirCarryIn !== undefined ? { reservoirCarryIn } : {}),
            ...(effectivePlotRuler !== undefined ? { plotRuler: effectivePlotRuler } : {}),
            ...(effectiveStructureStrictness !== undefined
              ? { structureStrictness: effectiveStructureStrictness }
              : {}),
            ...(effectiveFreeformOverride !== undefined
              ? { freeformOverride: effectiveFreeformOverride }
              : {}),
            ...(effectiveIntentionalVarianceReason !== undefined
              ? { intentionalVarianceReason: effectiveIntentionalVarianceReason }
              : {}),
            ...(desireRenewalContext !== undefined ? { desireRenewalContext } : {}),
          },
          options,
        );
        if (result.readerTopology.reservoirState && currentEpisodeId) {
          const currentUnitId =
            v3Context.currentUnitRef ??
            (() => {
              const currentOutline = episodeOutlines.find((ep) => ep?.id === currentEpisodeId);
              return currentOutline
                ? resolveEpisodeUnitRef(currentOutline as unknown as Record<string, unknown>)
                : undefined;
            })();
          if (currentUnitId) {
            result.readerTopology.reservoirState.lastUnitId = currentUnitId;
          }
        }
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'emotion-verify-node: runEmotionVerify threw → graceful degraded result (chain continues)',
        );
        result = {
          flags: [],
          characterArcs: [],
          readerTopology: {
            directions: [],
            maxConsecutiveRise: 0,
            maxConsecutiveFlat: 0,
            degraded: true,
            payoffValenceDomSeries: [],
            maxConsecutiveClimaxRise: 0,
            maxConsecutiveDualFlat: 0,
            maxConsecutiveSuppression: 0,
            unearnedPayoffDetected: false,
            overSuppressionDetected: false,
            compressionReboundDetected: false,
          },
          adjustedSetpoints: [],
          degraded: true,
          degradationNote: `runEmotionVerify 内部异常：${err instanceof Error ? err.message : String(err)}`,
        };
      }

      // ── 7. 产 emotion_verify_result artifact（链段，非 creative field，不进 project.yaml）──
      return { stateKey: EMOTION_VERIFY_RESULT_KEY, artifact: result };
    },
  };
}

// 重新导出 runEmotionVerify + verifyReaderTopology + derivePayoffEvents 便利（测试 + 未来 ledger/dashboard 消费共用同形态单源）。
export { runEmotionVerify, verifyReaderTopology };
