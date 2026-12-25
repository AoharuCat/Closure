import type { ProjectHostState } from '../types/internalHostState';
import { getAgentSession, resolveActiveSkillLayers } from '@closure/desktop-agent';
import { join } from 'node:path';

export const NATIVE_METHODOLOGY_KEEPALIVE_HEADER = '[Active Methodology Keep-Alive]';
const NATIVE_METHODOLOGY_KEEPALIVE_MARKER = '[active-methodology-keepalive]';
const NATIVE_METHODOLOGY_KEEPALIVE_RE =
  /\[active-methodology-keepalive\](\{[^\n]*\})\[\/active-methodology-keepalive\]/;
const NATIVE_METHODOLOGY_FIRST_QUESTION_MARKER = '【装载后第一步】本方法论已进入提问程序';
const NATIVE_METHODOLOGY_PAYLOAD_EXCERPT_CHARS = 3200;
export interface NativeActiveMethodologySnapshot {
  readonly name: string;
  readonly produces?: string;
  readonly allowedTools?: readonly string[];
  readonly payloadText?: string;
  readonly entryId?: number;
  readonly compactedAfterLoad: boolean;
}
export function extractNativeModelMessageText(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text') {
      const text = (part as { text?: unknown }).text;
      if (typeof text === 'string' && text.length > 0) parts.push(text);
    }
  }
  return parts.join('\n');
}
export function parseKeepAliveMarkerFromText(
  text: string,
): { name: string; produces?: string; allowedTools?: string[] } | undefined {
  if (!text.includes(NATIVE_METHODOLOGY_KEEPALIVE_MARKER)) return undefined;
  const match = NATIVE_METHODOLOGY_KEEPALIVE_RE.exec(text);
  if (!match?.[1]) return undefined;
  try {
    const parsed = JSON.parse(match[1]) as {
      skill?: { name?: unknown; kind?: unknown; produces?: unknown; allowedTools?: unknown };
    };
    const skill = parsed?.skill;
    if (
      !skill ||
      skill.kind !== 'methodology' ||
      typeof skill.name !== 'string' ||
      !skill.name.trim()
    )
      return undefined;
    return {
      name: skill.name.trim(),
      produces:
        typeof skill.produces === 'string' && skill.produces.trim()
          ? skill.produces.trim()
          : undefined,
      allowedTools: Array.isArray(skill.allowedTools)
        ? skill.allowedTools.filter((item): item is string => typeof item === 'string')
        : undefined,
    };
  } catch {
    return undefined;
  }
}
export function readBusinessSessionActiveMethodology(businessSessionId: string): {
  readonly hasMessages: boolean;
  readonly methodology?: {
    name: string;
    produces?: string;
    allowedTools?: readonly string[];
    payloadText?: string;
  };
} {
  let session: ReturnType<typeof getAgentSession>;
  try {
    session = getAgentSession(businessSessionId);
  } catch {
    return { hasMessages: false };
  }
  if (!session?.messages?.length) return { hasMessages: false };
  const layer = resolveActiveSkillLayers(session.messages).methodology;
  if (!layer || typeof layer.skill.name !== 'string' || !layer.skill.name.trim()) {
    return { hasMessages: true, methodology: undefined };
  }
  const sourceMsg = session.messages[layer.messageIndex];
  const sourceOutput =
    sourceMsg?.role === 'tool' ? sourceMsg.toolResults?.[layer.resultIndex]?.output : undefined;
  return {
    hasMessages: true,
    methodology: {
      name: layer.skill.name.trim(),
      produces: layer.skill.produces,
      allowedTools: layer.skill.allowedTools,
      payloadText: typeof sourceOutput === 'string' ? sourceOutput : undefined,
    },
  };
}
/** Resolves active underlying methodology across session transcript and PiDurable entries. */
export async function resolveNativeActiveMethodologyKeepAlive(
  host: ProjectHostState,
  conversationId: string,
  businessSessionId: string,
): Promise<NativeActiveMethodologySnapshot | undefined> {
  const fromSession = readBusinessSessionActiveMethodology(businessSessionId);
  let rows: Array<{ id: number; record: string }> = [];
  try {
    rows = await host.runtime.adapter.all<{ id: number; record: string }>(
      'SELECT id, record FROM entries WHERE conversation_id=? ORDER BY id ASC',
      Number(conversationId),
    );
  } catch {
    rows = [];
  }
  let entryMethodology:
    | {
        entryId: number;
        name: string;
        produces?: string;
        allowedTools?: readonly string[];
        payloadText?: string;
      }
    | undefined;
  let hasEntryOverlay = false;
  let latestCompactionEntryId = -1;
  for (const row of rows) {
    let parsed: { kind?: unknown; model?: unknown } | undefined;
    try {
      parsed = JSON.parse(row.record) as { kind?: unknown; model?: unknown };
    } catch {
      continue;
    }
    const entryId = Number(row.id);
    if (parsed?.kind === 'pi.compaction') {
      latestCompactionEntryId = entryId;
      continue;
    }
    const modelMsgs = Array.isArray(parsed?.model) ? parsed.model : [];
    for (const msg of modelMsgs) {
      if (!msg || typeof msg !== 'object') continue;
      const role = (msg as { role?: unknown }).role;
      const toolName = (msg as { toolName?: unknown }).toolName;
      const text = extractNativeModelMessageText(msg);
      if (!text) continue;
      if (role === 'toolResult' && toolName === 'skill') {
        const nameMatch = /^#\s+Skill:\s*([^\r\n]+)/m.exec(text);
        const parsedName = nameMatch?.[1]?.trim();
        if (!parsedName) continue;
        const looksMethodology =
          text.includes(NATIVE_METHODOLOGY_FIRST_QUESTION_MARKER) ||
          /\bkind:\s*methodology\b/i.test(text) ||
          (fromSession.methodology !== undefined && fromSession.methodology.name === parsedName);
        if (looksMethodology) {
          entryMethodology = { entryId, name: parsedName, payloadText: text };
          hasEntryOverlay = false;
        } else {
          hasEntryOverlay = true;
        }
      } else if (role === 'toolResult' && toolName === 'end_methodology') {
        const isOverlayPop =
          (text.includes('已退出临时叠加层技能') && text.includes('恢复底层方法论')) ||
          (hasEntryOverlay && !text.includes('本会话回到普通对话模式'));
        if (isOverlayPop) {
          hasEntryOverlay = false;
        } else {
          entryMethodology = undefined;
          hasEntryOverlay = false;
        }
      } else if (role === 'user') {
        const keepAlive = parseKeepAliveMarkerFromText(text);
        if (keepAlive) {
          entryMethodology = { entryId, ...keepAlive };
          hasEntryOverlay = false;
        } else if (text.includes(NATIVE_METHODOLOGY_FIRST_QUESTION_MARKER)) {
          const nameMatch = /^#\s+Skill:\s*([^\r\n]+)/m.exec(text);
          const parsedName = nameMatch?.[1]?.trim();
          if (parsedName) {
            entryMethodology = { entryId, name: parsedName, payloadText: text };
            hasEntryOverlay = false;
          }
        } else if (!text.trimStart().startsWith('[session state note')) {
          // #691 Blocker-2: An ordinary real user turn (or methodology nudge) expires any prior
          // single-turn overlay so a legacy `end_methodology` in a later turn exits the methodology.
          hasEntryOverlay = false;
        }
      }
    }
  }
  // If the in-memory business session is loaded and explicitly shows no active methodology,
  // respect its authoritative state unless the durable entries themselves hold a newer load.
  const chosen = fromSession.hasMessages
    ? fromSession.methodology
      ? {
          name: fromSession.methodology.name,
          produces: fromSession.methodology.produces,
          allowedTools: fromSession.methodology.allowedTools,
          payloadText: fromSession.methodology.payloadText ?? entryMethodology?.payloadText,
          entryId:
            entryMethodology?.name === fromSession.methodology.name
              ? entryMethodology.entryId
              : undefined,
        }
      : undefined
    : entryMethodology;
  if (!chosen) return undefined;
  const compactedAfterLoad =
    latestCompactionEntryId >= 0 &&
    (chosen.entryId === undefined || latestCompactionEntryId > chosen.entryId);
  return {
    ...chosen,
    compactedAfterLoad,
  };
}

export function buildNativeCompactionMethodologyInstructions(
  rawInstructions: string | undefined,
  active: NativeActiveMethodologySnapshot,
): string {
  const keepDirective = `【必须保留活跃方法论状态】当前会话正处于方法论「${active.name}」的活跃提问与产出回路中${active.produces ? `（produces: ${active.produces}）` : ''}。压缩摘要必须明确保留：1）活跃方法论名称「${active.name}」及其核心提问/落盘规则；2）已完成与待完成的作者问答（ask_author）结论；3）作者尚未调用 end_methodology 退出该方法论。严禁复活已结束或已清理的临时单轮叠加层技能。`;
  return rawInstructions?.trim() ? `${rawInstructions.trim()}\n\n${keepDirective}` : keepDirective;
}

export function formatNativeMethodologyKeepAliveSystemBlock(
  active: NativeActiveMethodologySnapshot,
): string {
  const lines: string[] = [
    NATIVE_METHODOLOGY_KEEPALIVE_HEADER,
    `当前活跃方法论：「${active.name}」${active.produces ? `（produces: ${active.produces}）` : ''}`,
    ...(active.allowedTools?.length ? [`允许工具白名单：${active.allowedTools.join(', ')}`] : []),
    '本会话的活跃方法论因上下文压缩或历史工具输出折叠已从近期对话窗口移出，特此在系统指令层保活：',
    '- 在作者明确结束或调用 `end_methodology` 退出前，继续遵守本方法论的提问引导（先 `ask_author` 后落盘）与目标边界。',
    '- 严禁借上下文压缩跳过问答流程或遗忘本方法论规则。',
  ];
  const rawPayload = active.payloadText?.trim();
  if (rawPayload) {
    const excerpt =
      rawPayload.length > NATIVE_METHODOLOGY_PAYLOAD_EXCERPT_CHARS
        ? `${rawPayload.slice(0, NATIVE_METHODOLOGY_PAYLOAD_EXCERPT_CHARS)}\n…（方法论原文已按预算截断；如需全文可查阅对应技能资源）`
        : rawPayload;
    lines.push('', '### 活跃方法论规则摘要', excerpt);
  }
  return lines.join('\n');
}
