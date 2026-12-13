import type { SessionMessage } from '../types';

/**
 * W3（task 09-23-e9-followup 战线 A / D-A3+D-A4）+ W3A Phase 1 扩展：
 * retention 压缩豁免与思考签名块保护的共享纯函数——compactWithSummarization（80% 摘要路径）、
 * pruneContextDeterministically（50% 确定性剪枝路径）与 compactConversationHardCut（硬截断路径）
 * 三消费点共用。
 */
export interface ExemptSplit {
  /** 摘回保留的消息（critical tool + 配对 assistant 链），保持原相对时序。 */
  exempt: SessionMessage[];
  /** 实际进入压缩的消息，保持原相对时序。 */
  rest: SessionMessage[];
}

/**
 * Returns true if the message carries a cryptographic thinking/thought signature block
 * (`reasoningSignature` on Anthropic/extended thinking OR `thoughtSignature` on Gemini
 * function calls) that MUST NEVER be truncated or corrupted during pruning/compaction.
 */
export function hasProtectedThinkingSignature(msg: SessionMessage): boolean {
  if (typeof msg.reasoningSignature === 'string' && msg.reasoningSignature.length > 0) {
    return true;
  }
  if (Array.isArray(msg.toolCalls)) {
    for (const tc of msg.toolCalls) {
      const sig = (tc as { thoughtSignature?: unknown }).thoughtSignature;
      if (typeof sig === 'string' && sig.length > 0) {
        return true;
      }
    }
  }
  return false;
}

function isProtectedFromEviction(msg: SessionMessage): boolean {
  return msg.retention === 'critical' || hasProtectedThinkingSignature(msg);
}

function normalizeToolId(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

function getAssistantCallIdCounts(msg: SessionMessage): Map<string, number> | null {
  if (msg.role !== 'assistant' || !msg.toolCalls?.length) return null;
  const counts = new Map<string, number>();
  for (const tc of msg.toolCalls) {
    const id = normalizeToolId(tc.id);
    if (!id) return null;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

function collectNonEmptyAssistantCallIdCounts(msg: SessionMessage): Map<string, number> {
  const counts = new Map<string, number>();
  if (msg.role !== 'assistant' || !msg.toolCalls?.length) return counts;
  for (const tc of msg.toolCalls) {
    const id = normalizeToolId(tc.id);
    if (id) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return counts;
}

function tryConsumeToolMessageSlots(
  toolMsg: SessionMessage,
  remaining: Map<string, number>,
): boolean {
  if (!toolMsg.toolResults?.length) return false;
  const localCounts = new Map<string, number>();
  for (const tr of toolMsg.toolResults) {
    const id = normalizeToolId(tr.toolCallId);
    if (!id) return false;
    localCounts.set(id, (localCounts.get(id) ?? 0) + 1);
  }
  for (const [id, needed] of localCounts) {
    if ((remaining.get(id) ?? 0) < needed) {
      return false;
    }
  }
  for (const [id, needed] of localCounts) {
    remaining.set(id, (remaining.get(id) ?? 0) - needed);
  }
  return true;
}

/**
 * Verify and repair tool_use / tool_result pair completeness on a retained message slice
 * using strict adjacent turn-block matching (an `assistant` tool-call turn only pairs with
 * its immediately following contiguous `tool` run — never across unrelated turns with
 * colliding historical IDs such as legacy `google_call_0`).
 *
 * Guarantees:
 * 1. ZERO orphan `tool_result` (every tool result must belong to the immediately preceding
 *    `assistant` tool-call turn and consume an unsatisfied call slot with a non-empty id);
 * 2. ZERO orphan `tool_use` (every assistant `toolCall` must be satisfied within its
 *    immediately following contiguous `tool` run; incomplete unprotected turns are evicted
 *    atomically together with their unprotected tool results);
 * 3. NEVER evicts `retention === 'critical'` or `hasProtectedThinkingSignature(msg)` messages;
 * 4. Converges to fixed point within at most `messages.length` passes.
 */
export function enforceToolPairIntegrity(messages: SessionMessage[]): {
  retained: SessionMessage[];
  evicted: SessionMessage[];
} {
  if (messages.length === 0) return { retained: [], evicted: [] };

  let kept = messages.slice();
  const evictedSet = new Set<SessionMessage>();
  const maxPasses = Math.max(1, messages.length);

  for (let pass = 0; pass < maxPasses; pass += 1) {
    let changed = false;
    const nextKept: SessionMessage[] = [];
    let i = 0;

    while (i < kept.length) {
      const msg = kept[i]!;

      if (msg.role === 'assistant' && msg.toolCalls?.length) {
        let runEnd = i + 1;
        while (runEnd < kept.length && kept[runEnd]!.role === 'tool') {
          runEnd += 1;
        }

        const callCounts = getAssistantCallIdCounts(msg);
        if (!callCounts) {
          if (isProtectedFromEviction(msg)) {
            nextKept.push(msg);
          } else {
            evictedSet.add(msg);
            changed = true;
          }
          for (let k = i + 1; k < runEnd; k += 1) {
            const toolMsg = kept[k]!;
            if (!toolMsg.toolResults?.length || isProtectedFromEviction(toolMsg)) {
              nextKept.push(toolMsg);
            } else {
              evictedSet.add(toolMsg);
              changed = true;
            }
          }
          i = runEnd;
          continue;
        }

        const remaining = new Map(callCounts);
        const runLen = runEnd - (i + 1);
        const toolMatched = new Array<boolean>(runLen).fill(false);

        // Pass 1: Match protected tool messages (e.g. retention === 'critical') first so an earlier
        // duplicate unprotected tool message cannot steal a slot from a protected result.
        for (let offset = 0; offset < runLen; offset += 1) {
          const toolMsg = kept[i + 1 + offset]!;
          if (!toolMsg.toolResults?.length) {
            toolMatched[offset] = true;
            continue;
          }
          if (!isProtectedFromEviction(toolMsg)) continue;
          if (tryConsumeToolMessageSlots(toolMsg, remaining)) {
            toolMatched[offset] = true;
          }
        }

        // Pass 2: Match remaining unprotected sibling tool messages in order.
        for (let offset = 0; offset < runLen; offset += 1) {
          const toolMsg = kept[i + 1 + offset]!;
          if (!toolMsg.toolResults?.length || isProtectedFromEviction(toolMsg)) continue;
          if (tryConsumeToolMessageSlots(toolMsg, remaining)) {
            toolMatched[offset] = true;
          }
        }

        const allCallsSatisfied = Array.from(remaining.values()).every((count) => count === 0);
        const hasMatchedProtectedTool = toolMatched.some((matched, offset) => {
          if (!matched) return false;
          const toolMsg = kept[i + 1 + offset]!;
          return Boolean(toolMsg.toolResults?.length) && isProtectedFromEviction(toolMsg);
        });
        const keepAssistant =
          allCallsSatisfied || isProtectedFromEviction(msg) || hasMatchedProtectedTool;

        if (keepAssistant) {
          nextKept.push(msg);
        } else {
          evictedSet.add(msg);
          changed = true;
        }

        for (let k = i + 1; k < runEnd; k += 1) {
          const toolMsg = kept[k]!;
          const matchedInBlock = toolMatched[k - (i + 1)]!;
          const keepTool =
            !toolMsg.toolResults?.length ||
            isProtectedFromEviction(toolMsg) ||
            (keepAssistant && matchedInBlock);
          if (keepTool) {
            nextKept.push(toolMsg);
          } else {
            evictedSet.add(toolMsg);
            changed = true;
          }
        }

        i = runEnd;
        continue;
      }

      if (msg.role === 'tool' && msg.toolResults?.length) {
        if (isProtectedFromEviction(msg)) {
          nextKept.push(msg);
        } else {
          evictedSet.add(msg);
          changed = true;
        }
        i += 1;
        continue;
      }

      nextKept.push(msg);
      i += 1;
    }

    kept = nextKept;
    if (!changed) break;
  }

  if (evictedSet.size === 0) {
    return { retained: messages.slice(), evicted: [] };
  }
  const evicted = messages.filter((m) => evictedSet.has(m));
  return { retained: kept, evicted };
}

/**
 * 拆分按**对象引用**归属（消费点用引用集合从原数组重组 retained）——不依赖消息 id
 * 唯一性（测试 fixture 与防御形态下 id 可碰撞）；严格按紧邻工具轮块匹配归属 `assistant`，
 * 避免历史会话跨轮次碰撞 ID（如旧版 `google_call_0`）误豁免无关轮次的 `assistant`。
 */
export function extractExemptMessages(messages: SessionMessage[]): ExemptSplit {
  const exemptRefs = new Set<SessionMessage>();
  const processedOwners = new Set<number>();

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.role !== 'tool' || msg.retention !== 'critical') continue;
    exemptRefs.add(msg);

    const criticalCallIds = new Set<string>();
    for (const result of msg.toolResults ?? []) {
      const id = normalizeToolId(result.toolCallId);
      if (id) criticalCallIds.add(id);
    }
    if (criticalCallIds.size === 0) continue;

    // Walk back over sibling tool messages in the same contiguous tool-result run to find
    // the immediately preceding assistant tool-call turn that owns this critical result.
    let ownerIdx = i - 1;
    while (ownerIdx >= 0 && messages[ownerIdx]!.role === 'tool') {
      ownerIdx -= 1;
    }
    if (ownerIdx < 0 || processedOwners.has(ownerIdx)) continue;

    const owner = messages[ownerIdx]!;
    if (
      owner.role !== 'assistant' ||
      !(owner.toolCalls ?? []).some((call) => {
        const id = normalizeToolId(call.id);
        return id.length > 0 && criticalCallIds.has(id);
      })
    ) {
      continue;
    }

    processedOwners.add(ownerIdx);
    exemptRefs.add(owner);

    // Atomically exempt all sibling tool messages in the immediately following contiguous tool
    // run that satisfy `owner.toolCalls` so parallel tool-call turns (e.g. [A(c1,c2), T1(critical),
    // T2(normal)]) stay strictly paired and never leave orphan tool_use / tool_result pairs.
    let runEnd = ownerIdx + 1;
    while (runEnd < messages.length && messages[runEnd]!.role === 'tool') {
      runEnd += 1;
    }

    const remaining = collectNonEmptyAssistantCallIdCounts(owner);
    // Pass 1: Reserve slots for critical tool messages in this contiguous run first.
    for (let k = ownerIdx + 1; k < runEnd; k += 1) {
      const sibling = messages[k]!;
      if (sibling.retention !== 'critical' || !sibling.toolResults?.length) continue;
      if (tryConsumeToolMessageSlots(sibling, remaining)) {
        exemptRefs.add(sibling);
      } else {
        for (const tr of sibling.toolResults) {
          const id = normalizeToolId(tr.toolCallId);
          const avail = id ? (remaining.get(id) ?? 0) : 0;
          if (avail > 0) {
            remaining.set(id, avail - 1);
          }
        }
      }
    }
    // Pass 2: Exempt all remaining valid sibling tool messages belonging to `owner.toolCalls`.
    for (let k = ownerIdx + 1; k < runEnd; k += 1) {
      const sibling = messages[k]!;
      if (sibling.retention === 'critical' || !sibling.toolResults?.length) continue;
      if (tryConsumeToolMessageSlots(sibling, remaining)) {
        exemptRefs.add(sibling);
      }
    }
  }
  if (exemptRefs.size === 0) return { exempt: [], rest: messages };
  const exempt: SessionMessage[] = [];
  const rest: SessionMessage[] = [];
  for (const msg of messages) {
    (exemptRefs.has(msg) ? exempt : rest).push(msg);
  }
  return { exempt, rest };
}
