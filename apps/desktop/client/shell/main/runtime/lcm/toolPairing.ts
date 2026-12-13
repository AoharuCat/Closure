import type { Message } from '@earendil-works/pi-ai';

// ── MR-4 LCM：tool 配对闭包（采纳自 lossless-claw src/tool-pairing.ts @ ed5b088）──
//
// 本地适配：上游 AgentMessage（OpenClaw 形态，多 provider 字段名兜底）→ pi-ai
// Message（AssistantMessage.content[].type==='toolCall' 的 `id`；ToolResultMessage.
// toolCallId）。算法体（索引映射 + while-changed 传递闭包）逐语义保留；歧义同
// id 的 call 被删除（buildToolCallInputMap 上游语义）——不猜测配对。
//
// 用途：assemble 的保尾配对不变式（保尾段孤儿 tool 前收 / dangling
// assistant(toolCalls) 不入压缩侧）与 expand 的配对闭包展开。native entries 不可
// 变，配对永远可从 committed 记录重算。

/** assistant 消息里的 tool call id 列表（pi-ai ToolCall.type==='toolCall'）。 */
export function assistantToolCallIds(message: Message | undefined): string[] {
  if (message === undefined || message.role !== 'assistant') return [];
  return message.content
    .filter((part): part is Extract<typeof part, { type: 'toolCall' }> => part.type === 'toolCall')
    .map((part) => part.id);
}

/** toolResult 消息的配对 id（pi-ai 单值 toolCallId；非 toolResult → undefined）。 */
export function toolResultPairingId(message: Message | undefined): string | undefined {
  if (message === undefined || message.role !== 'toolResult') return undefined;
  return message.toolCallId;
}

/**
 * tool call id → {name, arguments}。同 id 出现多次（歧义）→ 从 map 删除
 * （上游 buildToolCallInputMap 语义：歧义 id 不猜测）。适配：input 即 pi-ai
 * `arguments`。
 */
export function buildToolCallInputMap(
  messages: readonly Message[],
): ReadonlyMap<string, { name?: string; input?: Record<string, unknown> }> {
  const map = new Map<string, { name?: string; input?: Record<string, unknown> }>();
  const seenIds = new Set<string>();
  const ambiguousIds = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const part of message.content) {
      if (part.type !== 'toolCall') continue;
      const id = part.id;
      if (seenIds.has(id)) {
        map.delete(id);
        ambiguousIds.add(id);
        continue;
      }
      seenIds.add(id);
      if (!ambiguousIds.has(id)) {
        map.set(id, { name: part.name, input: part.arguments });
      }
    }
  }
  return map;
}

/**
 * 受保护消息索引的 tool 配对传递闭包（上游 expandProtectedToolPairIndexes 语义：
 * while-changed 迭代至不动点——assistant(toolCalls) ↔ 其 toolResult 相互拉入）。
 */
export function expandProtectedToolPairIndexes(params: {
  readonly messages: readonly Message[];
  readonly protectedIndexes: ReadonlySet<number>;
}): Set<number> {
  const protectedIndexes = new Set(params.protectedIndexes);
  const assistantIndexesByToolCallId = new Map<string, number[]>();
  const toolResultIndexesByToolCallId = new Map<string, number[]>();

  for (let index = 0; index < params.messages.length; index += 1) {
    const message = params.messages[index];
    for (const toolCallId of assistantToolCallIds(message)) {
      const indexes = assistantIndexesByToolCallId.get(toolCallId);
      if (indexes) indexes.push(index);
      else assistantIndexesByToolCallId.set(toolCallId, [index]);
    }
    const toolResultId = toolResultPairingId(message);
    if (toolResultId !== undefined) {
      const indexes = toolResultIndexesByToolCallId.get(toolResultId);
      if (indexes) indexes.push(index);
      else toolResultIndexesByToolCallId.set(toolResultId, [index]);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (let index = 0; index < params.messages.length; index += 1) {
      if (!protectedIndexes.has(index)) continue;
      const message = params.messages[index];
      const relatedIndexes: number[] = [];
      for (const toolCallId of assistantToolCallIds(message)) {
        relatedIndexes.push(...(toolResultIndexesByToolCallId.get(toolCallId) ?? []));
      }
      const toolResultId = toolResultPairingId(message);
      if (toolResultId !== undefined) {
        relatedIndexes.push(...(assistantIndexesByToolCallId.get(toolResultId) ?? []));
      }
      for (const relatedIndex of relatedIndexes) {
        if (!protectedIndexes.has(relatedIndex)) {
          protectedIndexes.add(relatedIndex);
          changed = true;
        }
      }
    }
  }

  return protectedIndexes;
}
