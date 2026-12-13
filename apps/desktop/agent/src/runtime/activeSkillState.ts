import type { SessionMessage, SessionState, SkillExecutorRef } from '../types';
import type { SessionPermissionMode } from './toolPolicy';

/** end_methodology 工具结果的结束标记判定（metadata.activeSkillEnd === true）。 */
export function isActiveSkillEndMetadata(metadata: Record<string, unknown> | undefined): boolean {
  return metadata?.activeSkillEnd === true;
}

export interface ActiveSkillMetadata {
  name?: string;
  allowedTools?: string[];
  permission?: SessionPermissionMode;
  /** 9.3 D13：kind 透传（methodology 触发纪律段 + 白名单豁免判据；additive，旧消息无字段缺省）。 */
  kind?: 'methodology';
  /** 9.3 W4 规则 B：produces 透传（写门路由消费判据；词表外自由值门内放行，旧消息缺省）。 */
  produces?: string;
}

export interface ActiveSkillLayerEntry {
  readonly skill: ActiveSkillMetadata;
  readonly messageIndex: number;
  readonly resultIndex: number;
}

export interface ResolvedActiveSkillLayers {
  /** Active single-turn non-methodology overlay, if any. */
  readonly overlay?: ActiveSkillLayerEntry;
  /** Active persistent methodology layer (either current or suspended beneath an overlay), if any. */
  readonly methodology?: ActiveSkillLayerEntry;
  /** Currently effective active skill (overlay takes precedence over methodology). */
  readonly active?: ActiveSkillLayerEntry;
  /** True when an explicit activeSkillEnd ended the last active skill and no skill remains active. */
  readonly ended: boolean;
}

/**
 * Tools automatically pinned into progressive disclosure whenever any non-methodology skill
 * is active (already Level-1 resident, so activating a single-turn overlay never mutates
 * the ACP tool manifest or triggers a session rebuild).
 */
export const ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS = [
  'skill_resource_list',
  'skill_resource_read',
] as const;

/**
 * Tools automatically pinned when a persistent `kind === 'methodology'` skill is active.
 * `end_methodology` is strictly scoped to methodology skills so single-turn overlays
 * (`cold-start-*`, craft overlays) never inject `end_methodology` and trigger an ACP rebuild.
 */
export const METHODOLOGY_AUTO_PINNED_TOOL_IDS = [
  'end_methodology',
  'skill_resource_list',
  'skill_resource_read',
] as const;

const clearedActiveSkillResults = new WeakMap<SessionMessage, Set<number>>();

/** Structured marker on `session_state_note` preserving active methodology across compaction. */
export const ACTIVE_METHODOLOGY_KEEPALIVE_MARKER = '[active-methodology-keepalive]';
const ACTIVE_METHODOLOGY_KEEPALIVE_RE =
  /\[active-methodology-keepalive\](\{[^\n]*\})\[\/active-methodology-keepalive\]/;

export interface ActiveMethodologyKeepAliveSnapshot {
  readonly skill: ActiveSkillMetadata;
  readonly answeredAskAuthorCount: number;
  readonly historyHasUnansweredAskAuthor: boolean;
  readonly hasNudge?: boolean;
}

export function formatActiveMethodologyKeepAliveNote(
  snapshot: ActiveMethodologyKeepAliveSnapshot,
  extraGuidance?: string,
): string {
  const payload = {
    skill: {
      ...(snapshot.skill.name !== undefined ? { name: snapshot.skill.name } : {}),
      ...(snapshot.skill.allowedTools !== undefined
        ? { allowedTools: snapshot.skill.allowedTools }
        : {}),
      ...(snapshot.skill.permission !== undefined ? { permission: snapshot.skill.permission } : {}),
      kind: 'methodology' as const,
      ...(snapshot.skill.produces !== undefined ? { produces: snapshot.skill.produces } : {}),
    },
    answeredAskAuthorCount: Math.max(0, Math.floor(snapshot.answeredAskAuthorCount)),
    historyHasUnansweredAskAuthor: snapshot.historyHasUnansweredAskAuthor === true,
    ...(snapshot.hasNudge === true ? { hasNudge: true } : {}),
  };
  const skillLabel = snapshot.skill.name ?? 'methodology';
  const producesLabel = snapshot.skill.produces ? `，produces: ${snapshot.skill.produces}` : '';
  const gapLabel = payload.historyHasUnansweredAskAuthor ? '，存在未答提问缺口' : '';
  const lines = [
    `${ACTIVE_METHODOLOGY_KEEPALIVE_MARKER}${JSON.stringify(payload)}[/active-methodology-keepalive]`,
    '[session state note — active methodology preserved across compaction, not user input]',
    `当前活跃底层方法论：${skillLabel}（kind: methodology${producesLabel}；本轮已答 ask_author：${payload.answeredAskAuthorCount} 问${gapLabel}）。请继续严格遵循本方法论提问纪律与落盘路由；完成终章落盘或作者要求退出时调用 end_methodology。`,
  ];
  if (extraGuidance && extraGuidance.trim().length > 0) {
    lines.push(extraGuidance.trim());
  }
  return lines.join('\n');
}

export function parseActiveMethodologyKeepAliveNote(
  message: SessionMessage,
): ActiveMethodologyKeepAliveSnapshot | undefined {
  if (message.role !== 'user' || message.kind !== 'session_state_note') return undefined;
  if (
    typeof message.content !== 'string' ||
    !message.content.includes(ACTIVE_METHODOLOGY_KEEPALIVE_MARKER)
  ) {
    return undefined;
  }
  const match = ACTIVE_METHODOLOGY_KEEPALIVE_RE.exec(message.content);
  if (!match?.[1]) return undefined;
  try {
    const parsed = JSON.parse(match[1]) as {
      skill?: unknown;
      answeredAskAuthorCount?: unknown;
      historyHasUnansweredAskAuthor?: unknown;
      hasNudge?: unknown;
    };
    const skill = readActiveSkillMetadata({ activeSkill: parsed.skill });
    if (!skill || skill.kind !== 'methodology') return undefined;
    const rawCount = parsed.answeredAskAuthorCount;
    const answeredAskAuthorCount =
      typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount > 0
        ? Math.floor(rawCount)
        : 0;
    return {
      skill,
      answeredAskAuthorCount,
      historyHasUnansweredAskAuthor: parsed.historyHasUnansweredAskAuthor === true,
      ...(parsed.hasNudge === true ? { hasNudge: true } : {}),
    };
  } catch {
    return undefined;
  }
}

export function isClearedActiveSkillResult(message: SessionMessage, resultIndex: number): boolean {
  const resultMeta = message.toolResults?.[resultIndex]?.metadata;
  if ((resultMeta as { activeSkillCleared?: unknown } | undefined)?.activeSkillCleared === true) {
    return true;
  }
  return clearedActiveSkillResults.get(message)?.has(resultIndex) === true;
}

/**
 * Non-author `SessionMessage['kind']` values injected by runtime/system flows
 * (never genuine author turns for `continue`/`rerun` or active-skill boundaries).
 */
export const NON_AUTHOR_USER_MESSAGE_KINDS: ReadonlySet<NonNullable<SessionMessage['kind']>> =
  new Set([
    'session_state_note',
    'methodology_nudge',
    'bg_completed_event',
    'chain_completed_event',
    'intent_restate',
    'aborted_partial',
  ]);

/**
 * Legacy or untagged synthetic `role: 'user'` prefixes injected by continuation,
 * nudging, or system wake flows without a dedicated `kind` stamp.
 */
export const SYNTHETIC_USER_MESSAGE_PREFIXES = [
  'Continue from where you left off.',
  '你停下来向用户呈现结果前，必须先调用 present_result 工具',
  '你在上一条消息中尚未完成本回合动作',
  '[系统通知：',
  '[链完成事件 · 系统回注]',
  '[后台任务完成事件 · 系统回注]',
] as const;

export function isRealUserTurnBoundary(message: SessionMessage): boolean {
  if (message.role !== 'user') return false;
  if (message.kind !== undefined && NON_AUTHOR_USER_MESSAGE_KINDS.has(message.kind)) {
    return false;
  }
  const normalizedContent = typeof message.content === 'string' ? message.content.trimStart() : '';
  return !SYNTHETIC_USER_MESSAGE_PREFIXES.some((prefix) => normalizedContent.startsWith(prefix));
}

export function hasActiveSkillState(metadata: ActiveSkillMetadata | undefined): boolean {
  return Boolean(
    metadata &&
      (Boolean(metadata.name) ||
        Boolean(metadata.kind) ||
        metadata.allowedTools !== undefined ||
        metadata.permission !== undefined),
  );
}

export function buildActiveSkillPinnedToolIds(
  metadata: ActiveSkillMetadata | undefined,
  options?: { readonly underlyingMethodologyKind?: string },
): string[] | undefined {
  const hasUnderlyingMethodology = options?.underlyingMethodologyKind === 'methodology';
  if (!hasActiveSkillState(metadata) && !hasUnderlyingMethodology) return undefined;
  const autoPinned =
    metadata?.kind === 'methodology' || hasUnderlyingMethodology
      ? METHODOLOGY_AUTO_PINNED_TOOL_IDS
      : ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS;
  return Array.from(new Set([...(metadata?.allowedTools ?? []), ...autoPinned]));
}

/**
 * Resolve dual-layer active skill state from session message history:
 * - Persistent layer (`methodology`): `kind === 'methodology'`, survives across turns and
 *   temporary non-methodology overlays; direct switch to another methodology replaces it.
 * - Single-turn overlay layer (`overlay`): non-methodology skills (`kind !== 'methodology'`),
 *   expire on real user turn boundaries, `clearActiveSkill(..., { onlyNonMethodology: true })`,
 *   or `end_methodology`, automatically restoring any underlying active methodology.
 */
export function resolveActiveSkillLayers(
  messages: readonly SessionMessage[],
): ResolvedActiveSkillLayers {
  let methodology: ActiveSkillLayerEntry | undefined;
  let overlay: ActiveSkillLayerEntry | undefined;
  let ended = false;

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex]!;
    if (isRealUserTurnBoundary(message)) {
      // Non-methodology skills are single-turn scoped and never survive across real user turns;
      // underlying methodology skills persist across turns.
      overlay = undefined;
      continue;
    }
    if (message.role === 'user') {
      const keepAlive = parseActiveMethodologyKeepAliveNote(message);
      if (keepAlive) {
        if (isClearedActiveSkillResult(message, 0)) {
          overlay = undefined;
          methodology = undefined;
          ended = false;
        } else {
          methodology = { skill: keepAlive.skill, messageIndex, resultIndex: 0 };
          overlay = undefined;
          ended = false;
        }
      }
      continue;
    }
    if (message.role !== 'tool') continue;
    const results = message.toolResults ?? [];
    for (let resultIndex = 0; resultIndex < results.length; resultIndex += 1) {
      const metadata = results[resultIndex]?.metadata;
      if (isActiveSkillEndMetadata(metadata)) {
        const exitedKind = (metadata as { exitedKind?: unknown } | undefined)?.exitedKind;
        if (exitedKind === 'methodology') {
          overlay = undefined;
          methodology = undefined;
          ended = true;
        } else if (exitedKind === 'overlay') {
          overlay = undefined;
          ended = methodology === undefined;
        } else if (overlay !== undefined) {
          // Exiting a temporary non-methodology overlay restores any underlying active methodology.
          overlay = undefined;
          ended = methodology === undefined;
        } else {
          // Exiting the methodology itself (or no active skill) leaves no active skill.
          methodology = undefined;
          ended = true;
        }
        continue;
      }

      const activeSkill = readActiveSkillMetadata(metadata);
      if (!activeSkill) continue;

      if (isClearedActiveSkillResult(message, resultIndex)) {
        if (activeSkill.kind === 'methodology') {
          // Explicit full clear of a methodology result clears both layers.
          overlay = undefined;
          methodology = undefined;
          ended = false;
        } else {
          // End-of-turn clear of a single-turn overlay restores any underlying active methodology.
          overlay = undefined;
        }
        continue;
      }

      const entry: ActiveSkillLayerEntry = { skill: activeSkill, messageIndex, resultIndex };
      if (activeSkill.kind === 'methodology') {
        // Direct switch to a methodology replaces any previous methodology and clears any overlay.
        methodology = entry;
        overlay = undefined;
        ended = false;
      } else {
        // Non-methodology skill temporarily overlays on top of any active methodology.
        overlay = entry;
        ended = false;
      }
    }
  }

  const active = overlay ?? methodology;
  return {
    ...(overlay ? { overlay } : {}),
    ...(methodology ? { methodology } : {}),
    ...(active ? { active } : {}),
    ended: active === undefined && ended,
  };
}

/**
 * P0-3a: Clear the latest active skill in a session/message history without injecting synthetic
 * provider-unsafe tool messages. When `onlyNonMethodology` is true, only an active non-methodology
 * overlay is cleared, automatically restoring any underlying active methodology skill.
 */
export function clearActiveSkill(
  target: SessionState | SessionMessage[],
  options?: { readonly onlyNonMethodology?: boolean },
): boolean {
  const messages = Array.isArray(target) ? target : target.messages;
  const layers = resolveActiveSkillLayers(messages);
  const entryToClear =
    layers.overlay ?? (options?.onlyNonMethodology === true ? undefined : layers.methodology);
  if (!entryToClear) return false;
  const message = messages[entryToClear.messageIndex];
  if (!message) return false;
  let clearedIndices = clearedActiveSkillResults.get(message);
  if (!clearedIndices) {
    clearedIndices = new Set<number>();
    clearedActiveSkillResults.set(message, clearedIndices);
  }
  clearedIndices.add(entryToClear.resultIndex);
  // P2-1: Persist `activeSkillCleared: true` onto the toolResult metadata so cold restarts
  // (when in-memory WeakMap is empty) never resurrect a cleared single-turn overlay.
  const targetResult = message.toolResults?.[entryToClear.resultIndex];
  if (targetResult) {
    try {
      targetResult.metadata = {
        ...(targetResult.metadata ?? {}),
        activeSkillCleared: true,
      };
    } catch {
      // Frozen fixture fallback: WeakMap marker above still applies in-process.
    }
  }
  return true;
}

export interface ActiveSkillResolveRef {
  sessionId: string;
  skillExecutor?: SkillExecutorRef;
}

export async function resolveLatestActiveSkillMetadata(
  ref: ActiveSkillResolveRef,
  metadata: ActiveSkillMetadata | undefined,
): Promise<ActiveSkillMetadata | undefined> {
  if (!metadata?.name || !ref.skillExecutor?.loadSkill) {
    return metadata;
  }
  const skill = await ref.skillExecutor.loadSkill(ref.sessionId, metadata.name);
  if (!skill) {
    // A missing source cannot revoke a persisted restriction. This retains only
    // policy metadata; it does not recover instructions or authorize execution.
    // The caller still intersects this with current session/ancestor authority.
    return metadata;
  }
  return {
    name: skill.name,
    allowedTools: skill.allowedTools,
    permission: skill.permission,
    kind: skill.kind,
    produces: skill.produces,
  };
}

export function readLatestActiveSkillMetadata(
  messages: readonly SessionMessage[],
): ActiveSkillMetadata | undefined {
  return resolveActiveSkillLayers(messages).active?.skill;
}

/**
 * activeSkill metadata 归一（native / CLI 共用消费单源）。F-501 批（CR-09-25-…-2）起包根
 * 导出：shell 桥写侧（agyBridge executeBridgeToolCall）消费同一函数——归一口径（kind 只认
 * 'methodology' / permission 枚举守卫 / allowedTools 非串过滤）与无条件整组赋值语义两车道
 * 一份，禁桥侧另抄平行归一。
 */
export function readActiveSkillMetadata(
  metadata: Record<string, unknown> | undefined,
): ActiveSkillMetadata | undefined {
  const activeSkill = metadata?.activeSkill;
  if (!activeSkill || typeof activeSkill !== 'object') return undefined;
  const name = (activeSkill as { name?: unknown }).name;
  const allowedTools = (activeSkill as { allowedTools?: unknown }).allowedTools;
  const permission = (activeSkill as { permission?: unknown }).permission;
  const kind = (activeSkill as { kind?: unknown }).kind;
  const produces = (activeSkill as { produces?: unknown }).produces;
  const normalizedPermission =
    permission === 'discussion' ||
    permission === 'execution' ||
    permission === 'readonly' ||
    permission === 'suggest' ||
    permission === 'auto'
      ? permission
      : undefined;
  return {
    allowedTools: Array.isArray(allowedTools)
      ? allowedTools.filter((tool): tool is string => typeof tool === 'string')
      : undefined,
    name: typeof name === 'string' ? name : undefined,
    permission: normalizedPermission,
    // 9.3 D13：kind 归一（非 methodology 值丢弃——mirror permission 归一口径）。
    kind: kind === 'methodology' ? 'methodology' : undefined,
    produces: typeof produces === 'string' && produces.trim() ? produces.trim() : undefined,
  };
}
