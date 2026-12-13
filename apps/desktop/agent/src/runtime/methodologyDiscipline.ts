import type { SessionMessage } from '../types';
import { logger } from '../logger';
import {
  isActiveSkillEndMetadata,
  isClearedActiveSkillResult,
  isRealUserTurnBoundary,
  parseActiveMethodologyKeepAliveNote,
  readActiveSkillMetadata,
  resolveActiveSkillLayers,
} from './activeSkillState';

export { isActiveSkillEndMetadata };

interface ActiveRoundTrackingBucket {
  askedCallIds: Set<string>;
  answeredCallIds: Set<string>;
  abortedCallIds: Set<string>;
  answeredCountCallIds: Set<string>;
  hasNudge: boolean;
}

function createTrackingBucket(): ActiveRoundTrackingBucket {
  return {
    askedCallIds: new Set<string>(),
    answeredCallIds: new Set<string>(),
    abortedCallIds: new Set<string>(),
    answeredCountCallIds: new Set<string>(),
    hasNudge: false,
  };
}

function resetTrackingBucket(bucket: ActiveRoundTrackingBucket): void {
  bucket.askedCallIds.clear();
  bucket.answeredCallIds.clear();
  bucket.abortedCallIds.clear();
  bucket.answeredCountCallIds.clear();
  bucket.hasNudge = false;
}

interface DualLayerRoundTracking {
  readonly base: ActiveRoundTrackingBucket;
  readonly overlay: ActiveRoundTrackingBucket;
  readonly hasOverlay: boolean;
  readonly inClearedOverlay: boolean;
}

/**
 * Dual-layer round tracker aligned with `resolveActiveSkillLayers`:
 * - Tracks `ask_author` / nudge state separately for the persistent methodology layer (`base`)
 *   and any temporary single-turn non-methodology overlay (`overlay`).
 * - When a temporary overlay exits (via `end_methodology`, `clearActiveSkill`, a real user
 *   turn boundary, or a `methodology_nudge`), the underlying methodology's Q&A counts and
 *   unanswered gaps are preserved intact without contamination from the overlay.
 * - `methodology_nudge` explicitly targets the underlying methodology (`base` bucket), clearing
 *   `inClearedOverlay` / `hasOverlay` so nudged `ask_author` answers are never swallowed into a
 *   discarded overlay bucket (P0-3).
 * - Direct switch to a new methodology resets `base` so the old methodology's Q&A counts never
 *   leak into the new methodology.
 */
function collectDualLayerRoundTracking(
  messages: readonly SessionMessage[],
): DualLayerRoundTracking {
  const base = createTrackingBucket();
  const overlay = createTrackingBucket();
  let hasOverlay = false;
  let inClearedOverlay = false;

  const currentTarget = (): ActiveRoundTrackingBucket =>
    hasOverlay || inClearedOverlay ? overlay : base;

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (isRealUserTurnBoundary(message)) {
      hasOverlay = false;
      inClearedOverlay = false;
      resetTrackingBucket(overlay);
      continue;
    }
    if (message.role === 'user') {
      const keepAlive = parseActiveMethodologyKeepAliveNote(message);
      if (keepAlive) {
        hasOverlay = false;
        inClearedOverlay = false;
        resetTrackingBucket(overlay);
        resetTrackingBucket(base);
        if (!isClearedActiveSkillResult(message, 0)) {
          for (let k = 0; k < keepAlive.answeredAskAuthorCount; k += 1) {
            const syntheticId = `__keepalive_answered_${index}_${k}`;
            base.askedCallIds.add(syntheticId);
            base.answeredCallIds.add(syntheticId);
            base.answeredCountCallIds.add(syntheticId);
          }
          if (keepAlive.historyHasUnansweredAskAuthor) {
            base.askedCallIds.add(`__keepalive_unanswered_${index}`);
          }
          if (keepAlive.hasNudge) {
            base.hasNudge = true;
          }
        }
        continue;
      }
      if (message.kind === 'methodology_nudge') {
        hasOverlay = false;
        inClearedOverlay = false;
        resetTrackingBucket(overlay);
        if (message.content.startsWith(METHODOLOGY_QUESTION_NUDGE_MARKER)) {
          base.hasNudge = true;
        }
      }
      continue;
    }
    if (message.role === 'assistant') {
      const target = currentTarget();
      for (const call of message.toolCalls ?? []) {
        if (call.name === 'ask_author' && call.id) target.askedCallIds.add(call.id);
      }
      continue;
    }
    if (message.role !== 'tool') continue;
    const results = message.toolResults ?? [];
    for (let resultIndex = 0; resultIndex < results.length; resultIndex += 1) {
      const result = results[resultIndex]!;
      const metadata = result.metadata;
      if (isActiveSkillEndMetadata(metadata)) {
        const exitedKind = (metadata as { exitedKind?: unknown } | undefined)?.exitedKind;
        if (exitedKind === 'methodology') {
          hasOverlay = false;
          inClearedOverlay = false;
          resetTrackingBucket(overlay);
          resetTrackingBucket(base);
        } else if (exitedKind === 'overlay' || hasOverlay) {
          hasOverlay = false;
          inClearedOverlay = false;
          resetTrackingBucket(overlay);
        } else {
          inClearedOverlay = false;
          resetTrackingBucket(overlay);
          resetTrackingBucket(base);
        }
        continue;
      }

      const activeSkill = readActiveSkillMetadata(metadata);
      if (activeSkill) {
        if (isClearedActiveSkillResult(message, resultIndex)) {
          if (activeSkill.kind === 'methodology') {
            hasOverlay = false;
            inClearedOverlay = false;
            resetTrackingBucket(overlay);
            resetTrackingBucket(base);
          } else {
            // Messages following this cleared overlay within the same turn still belonged to the
            // overlay and must not contaminate the underlying methodology's base stats.
            hasOverlay = false;
            inClearedOverlay = true;
            resetTrackingBucket(overlay);
          }
        } else if (activeSkill.kind === 'methodology') {
          hasOverlay = false;
          inClearedOverlay = false;
          resetTrackingBucket(overlay);
          resetTrackingBucket(base);
        } else {
          hasOverlay = true;
          inClearedOverlay = false;
          resetTrackingBucket(overlay);
        }
        continue;
      }

      if (result.toolName !== 'ask_author' || !result.toolCallId) continue;
      const target = currentTarget();
      const answerKind = (metadata as { authorAnswer?: { kind?: unknown } } | undefined)
        ?.authorAnswer?.kind;
      if (answerKind === 'aborted') {
        target.askedCallIds.add(result.toolCallId);
        target.abortedCallIds.add(result.toolCallId);
      } else {
        target.answeredCallIds.add(result.toolCallId);
        if (answerKind === 'candidate' || answerKind === 'write') {
          target.answeredCountCallIds.add(result.toolCallId);
        }
      }
    }
  }

  return { base, overlay, hasOverlay, inClearedOverlay };
}

function collectCurrentRoundTracking(
  messages: readonly SessionMessage[],
): ActiveRoundTrackingBucket {
  const tracked = collectDualLayerRoundTracking(messages);
  return tracked.hasOverlay ? tracked.overlay : tracked.base;
}

function bucketHasUnansweredAskAuthor(bucket: ActiveRoundTrackingBucket): boolean {
  for (const callId of bucket.askedCallIds) {
    if (bucket.abortedCallIds.has(callId) || !bucket.answeredCallIds.has(callId)) return true;
  }
  return false;
}

/**
 * CR-2（2026-09-23 CR 批 A，答案完整性对拍）：会话历史存在**未答** ask_author → true。
 *
 * 未答判定（对拍口径与 prd CR-2 一致）：
 * - ask_author 的 tool result `metadata.authorAnswer.kind === 'aborted'`——中止是「放弃」不是
 *   「跳过」，答案缺口仍在（工具输出文案同语义）；
 * - ask_author 的 tool_use 无对应 tool result——重启悬挂（组货层 stub 不带 authorAnswer，
 *   配对不上即缺口）。
 *
 * 扫描域 = **当前生效 skill 轮**（双层语义：临时非方法论叠加层退出/跨轮后自动恢复底层方法论统计，
 * 直接切换新方法论或显式 end 重置）。
 */
export function hasUnansweredAskAuthor(messages: readonly SessionMessage[]): boolean {
  return bucketHasUnansweredAskAuthor(collectCurrentRoundTracking(messages));
}

/**
 * P0-2: Always inspects the persistent underlying methodology layer (`base` bucket),
 * even while a temporary single-turn non-methodology overlay is active on top of it,
 * so overlays can never mask an unanswered question on the underlying methodology.
 */
export function hasMethodologyUnansweredAskAuthor(messages: readonly SessionMessage[]): boolean {
  return bucketHasUnansweredAskAuthor(collectDualLayerRoundTracking(messages).base);
}

/**
 * R8 时序闸（task 09-25-bridge-methodology-loop-parity R8/AC9，2026-09-25 用户拍板「明显
 * 违反流程直接拦」）：当前 skill 轮内已被作者作答的 ask_author 计数——「先问后写」时序闸的
 * 开闸谓词（已答 ≥1 → 落盘写工具放行；深度归提问纪律段，本函数只管时序计数）。
 *
 * 扫描域与 hasUnansweredAskAuthor 同源（双层语义：临时非方法论叠加层结束后恢复底层方法论已答计数，
 * 切换新方法论或显式 end 归零）。
 */
export function countAnsweredAskAuthors(messages: readonly SessionMessage[]): number {
  return collectCurrentRoundTracking(messages).answeredCountCallIds.size;
}

/**
 * P0-2: Always inspects the persistent underlying methodology layer's answered Q&A count
 * (`base` bucket), even while a single-turn non-methodology overlay is active on top of it,
 * so R8 accurately freezes writes when the underlying methodology has 0 answers AND allows
 * legitimate overlay writes once the underlying methodology has >= 1 answer.
 */
export function countMethodologyAnsweredAskAuthors(messages: readonly SessionMessage[]): number {
  return collectDualLayerRoundTracking(messages).base.answeredCountCallIds.size;
}

// ── R5-B R2（task 09-27-r5-b-methodology-ask-author / F-506·F-502 回归，2026-09-27）：零提问机械轻推 ──
//
// 证据（两会话全量回放）：skill 铁律与纪律段（含 2026-09-25 W3 首问时点指令）在场的情况下，
// 方法库入口与自然语言入口的模型仍零 ask_author、纯文本提问收场——prompt-only 已被证伪。
// 本轻推 = turn 收尾纯机械判据（工具计数 + 标记扫描，零文本语义检测——9.3 红线）命中时由
// workflow.ts 对话 seam（桥/HTTP 两车道汇合点）注入一次合成 user 消息并再跑一轮。判据全部
// 单源化在本文件（供单测直接钉），注入与轮次守卫在 workflow 装配点。

/** 轻推合成消息标记前缀——轮内去重反扫判据 + 日志/数据自解释（mirror「[session state note — system-injected status, not user input]」先例）。 */
export const METHODOLOGY_QUESTION_NUDGE_MARKER =
  '[methodology nudge — system-injected, not user input]';

/**
 * R5-B R3 落点二：skill 装载结果尾部即时指令（tool/skill.ts 消费）。纪律段（system 注入）
 * 已含同义首问时点指令（2026-09-25 W3/F-502）；本条是**结果文本近因**补强——自然语言中途
 * 激活的上下文稀释场景（F-502）下，装载结果比 system 段更近因。语义与纪律段对齐（先问
 * 再做其他），禁措辞漂移出矛盾指令。
 */
export const METHODOLOGY_FIRST_QUESTION_DIRECTIVE =
  '【装载后第一步】本方法论已进入提问程序：回路尚未发出首个提问时，先经 ask_author 工具发出首个提问，再做其他动作——不要用普通文字向作者提问；若作者要求退出，调用 end_methodology。';

/** 轻推消息全文（车道中立——workflow 对话 seam 注入；不以「桥」字样绑死单一车道）。 */
export const METHODOLOGY_QUESTION_NUDGE_MESSAGE =
  METHODOLOGY_QUESTION_NUDGE_MARKER +
  '\n方法论 skill 已装载，但本回合没有调用 ask_author 就结束了。' +
  '若你正在执行提问程序：立即用 ask_author 工具提出当前步骤的问题' +
  '（方向选择问带 2-5 个互不相同的候选；开放澄清问省略 candidates），不要用普通文字向作者提问。' +
  '若作者刚要求退出方法论，调用 end_methodology 结束提问回路。';

/**
 * 当前 skill 轮内是否已注入过轻推（每轮至多一次的去重判据）。轮边界语义与
 * hasUnansweredAskAuthor / countAnsweredAskAuthors 同源（倒序遇 end 标记或 skill 装载
 * 信号即停——禁另抄边界）；判据 = user 消息 **kind 精确匹配 + content 前缀**双条件
 *（CR-…-4：纯前缀可被用户逐字输入伪造抑制轻推；kind 只由 workflow 装配点盖章，
 * 用户消息不带 kind——伪造面关闭）。
 */
export function hasMethodologyNudgeInCurrentRound(messages: readonly SessionMessage[]): boolean {
  return collectCurrentRoundTracking(messages).hasNudge;
}

/**
 * 零提问轻推总判据（workflow 对话 seam 收尾调用；messageKind 系统轮排除留在装配点——
 * 该判据来自 streamMessage 输入参数而非会话历史，不属本函数域）。
 *
 * 五条件全机械：① 无挂起待答提问（有 pending 说明提问回路正卡在等作者——非跳步形态）；
 * ② 最新 skill 信号 = methodology 活跃；③ 当前 skill 轮已答 ask_author 计数为 0（R8 同源
 * 谓词——已答即首问已发，无跳步）；④ 本 turn 切片（turnStartIndex 起）零「带 authorAnswer
 * 的 ask_author 工具结果」——CR-1 拍板 B（2026-09-27）：R1 校验拒绝的畸形结果无
 * authorAnswer metadata，**不算触达**（畸形-only 回合仍获轻推第二轮，堵 F-506 逃逸口）；
 * aborted 带 metadata 算触达（放弃是已发生的选择，不重复轻推）；⑤ 当前轮内未注入过轻推
 * （每轮恰一次）。任一不满足即不推。
 */
export function shouldNudgeMethodologyFirstQuestion(input: {
  messages: readonly SessionMessage[];
  /** 本 turn 起始消息下标（turn 前会话长度——切片判据的左界）。 */
  turnStartIndex: number;
  hasPendingQuestions: boolean;
}): boolean {
  if (input.hasPendingQuestions) return false;
  if (readLatestMethodologyActivation(input.messages).status !== 'active-methodology') return false;
  if (countAnsweredAskAuthors(input.messages) > 0) return false;
  const turnSlice = input.messages.slice(Math.max(0, input.turnStartIndex));
  const touchedAskAuthor = turnSlice.some(
    (message) =>
      message.role === 'tool' &&
      (message.toolResults ?? []).some(
        (result) =>
          result.toolName === 'ask_author' &&
          (result.metadata as { authorAnswer?: unknown } | undefined)?.authorAnswer !== undefined,
      ),
  );
  if (touchedAskAuthor) return false;
  return !hasMethodologyNudgeInCurrentRound(input.messages);
}

export type MethodologyActivation =
  | { status: 'active-methodology'; skillName?: string }
  | { status: 'other-skill' }
  | { status: 'ended' }
  | { status: 'none' };

/**
 * CR-7（9.1 CR 批）：单条 tool result 的 activeSkill 元数据结构化读取**单源**——下方两处历史
 * 反扫（readLatestMethodologyActivation / hasMethodologyActivationTrace）共享同一形态守卫，
 * 防双实现漂移（`metadata.activeSkill` 非对象 → undefined = 非 skill 信号；name/kind 非字符串
 * 字段丢弃）。粒度刻意收在 tool result 级而非 message 级：两函数的扫描语义不同（最新信号 vs
 * 历史存在态），消息内多结果（如并发 loadSkill + end_methodology）时「取最新」会吞掉存在态
 * 命中——迭代方向与 end 先判的分工语义留在两函数各自保留（docstring 分工注记不动）。
 */
function readActiveSkillRecordFromMetadata(
  metadata: Record<string, unknown> | undefined,
): { name?: string; kind?: string } | undefined {
  const activeSkill = metadata?.activeSkill;
  if (!activeSkill || typeof activeSkill !== 'object') return undefined;
  const record = activeSkill as { name?: unknown; kind?: unknown };
  return {
    ...(typeof record.name === 'string' ? { name: record.name } : {}),
    ...(typeof record.kind === 'string' ? { kind: record.kind } : {}),
  };
}

/**
 * 会话历史双层解析：与 `resolveActiveSkillLayers` 单源对齐——
 * - 当前处于单轮非方法论叠加层 → `{ status: 'other-skill' }`；
 * - 无活跃叠加层且存在未结束方法论（含叠加层退出/跨轮自动恢复）→ `{ status: 'active-methodology' }`；
 * - 显式 end 终局 → `{ status: 'ended' }`；其余 → `{ status: 'none' }`。
 */
export function readLatestMethodologyActivation(
  messages: readonly SessionMessage[],
): MethodologyActivation {
  const layers = resolveActiveSkillLayers(messages);
  if (layers.overlay) return { status: 'other-skill' };
  if (layers.methodology) {
    return { status: 'active-methodology', skillName: layers.methodology.skill.name };
  }
  if (layers.ended) return { status: 'ended' };
  return { status: 'none' };
}

/**
 * 9.1 W2（提议时机站）：会话历史**曾经**装载过方法论 skill → true。
 *
 * 与 readLatestMethodologyActivation 的判据差异：那边只看「最新一个信号」（当前生效态——
 * end 标记先命中即终局）；本函数回答「这场对话跑没跑过方法论」（历史存在态）——end 之后
 * 痕迹仍在，提议站用它判「已跑过不重提」。扫描域 = 全历史 tool 消息的 activeSkill 元数据
 * （@skill 预载与 skill 工具两条车道同构写入，形态守卫单源 readActiveSkillRecordFromMetadata；
 * 逆序早退，首个命中即真）。压缩吃掉历史段后痕迹可能消失 → 提议站可能重燃——已知语义
 * （历史型信号同款），非缺陷。
 */
export function hasMethodologyActivationTrace(messages: readonly SessionMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (parseActiveMethodologyKeepAliveNote(message)) return true;
    if (message.role !== 'tool') continue;
    for (const result of message.toolResults ?? []) {
      if (readActiveSkillRecordFromMetadata(result.metadata)?.kind === 'methodology') return true;
    }
  }
  return false;
}

/** 方法论提问纪律段（D13——leader 专属注入；生效条件 = 反扫命中 active-methodology）。 */
export function buildMethodologyQuestioningSegment(
  messages: readonly SessionMessage[],
): string | undefined {
  try {
    const activation = readLatestMethodologyActivation(messages);
    if (activation.status !== 'active-methodology') return undefined;
    const header = activation.skillName
      ? `## 方法论提问纪律（生效中：${activation.skillName}）`
      : '## 方法论提问纪律（生效中）';
    const lines: string[] = [
      header,
      '',
      '你正在按一个方法论 skill 的提问程序带作者逐项做创作决策。激活期间（直到你调用 end_methodology 结束）本段纪律生效。',
      '回路尚未发出首个提问时，先经 ask_author 发出首个提问，再做其他动作：',
      '1. 每一个问题都必须通过 ask_author 工具发出，并等作者提交答案——禁止用纯文本提问后自己作答、替作者挑选答案，或不提问直接推进。作者没有提交答案，本回合不能往下走。',
      '2. 方向选择类问题（答案空间是几个不同走向）必须带 2-5 个候选；开放澄清类问题（追问细节、拒套话）不带候选。宁缺毋滥——凑数的候选只会变成同一个想法的换皮假选项。',
      '3. 候选必须真不同：不同创作方向，不是同一方向的措辞变体。沿当前提问步骤的类型轴取不同分叉点（比如设计困境一步，「人为谋略阻碍 / 前提不足阻碍 / 内心自身阻碍」就是三个轴点）；黄金形态是两难——两个方向都成立、价值取向相反、各自导向不同剧情。每个候选写一句方向句（分叉一眼可辨），可选带 1-2 句后果或走向说明（问题本身足够明白时可省）和轴标签。候选不做完整设计——把细设计预支进选项，等于替作者把路走完。',
      '4. 后一问的候选在作者已确认的答案之上生成：与已答设定强贴合，并在其上分叉出新方向（累积连贯——作者每选一次，故事空间收窄一次，后续候选要在收窄后的空间里继续分叉）。',
      '5. 同一个问题的追问不超过 2 轮。',
      '6. 全部问题走完、终章汇编（把各问答案整理成结构化草案）完成后，调用 end_methodology 工具结束提问回路——之后回到普通对话模式，提问义务解除。',
    ];
    return lines.join('\n');
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'methodology questioning discipline segment build failed → segment omitted',
    );
    return undefined;
  }
}
