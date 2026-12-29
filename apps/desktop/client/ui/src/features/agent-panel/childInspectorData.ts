import type {
  ChainModelFallback,
  ChainModelHistory,
  PiNativeSessionHistoryEntry,
} from '@closure/shared-contracts';
import type { AgentMessage, AgentSessionMeta } from '../../shared/api/agent';
import type { AgentBgTaskView } from '../../shared/store/agentEvents';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { parseChildTag, toolLabel } from './toolMeta';

/**
 * Fallback records shown for one child. The child's own history is authoritative. Parent (leader)
 * histories are shared by every child, so only records whose role/node equal the child role are
 * kept, and only from one run: the single matching run, or the run nearest the child's last
 * activity. Ambiguous runs yield no records instead of crossing tasks; undefined = nothing readable.
 */
export function childScopedModelFallbacks(
  child: { role?: string; updatedAt?: number },
  own: readonly ChainModelHistory[] | undefined,
  parent: readonly ChainModelHistory[] | undefined,
): ChainModelFallback[] | undefined {
  if (own && own.length > 0) return own.flatMap((history) => history.modelFallbacks);
  if (!parent) return own ? [] : undefined;
  const role = child.role;
  if (!role) return [];
  const owned = (record: { role: string; nodeId: string }) =>
    record.role === role || record.nodeId === role;
  const runs = parent.filter(
    (history) => history.modelFallbacks.some(owned) || history.modelSelections.some(owned),
  );
  let run = runs.length === 1 ? runs[0] : undefined;
  if (runs.length > 1 && child.updatedAt !== undefined) {
    const at = child.updatedAt;
    const timed = runs
      .filter((history) => history.updatedAt !== undefined)
      .map((history) => ({ history, distance: Math.abs(history.updatedAt! - at) }))
      .sort((a, b) => a.distance - b.distance);
    if (timed.length > 0 && timed[0]!.distance !== timed[1]?.distance) run = timed[0]!.history;
  }
  return run ? run.modelFallbacks.filter(owned) : [];
}

export type ReadonlyChildEntry = {
  id: string;
  role: string;
  text: string;
  reasoning?: string;
  tools?: string[];
  nativeEntryId?: string;
  streaming?: boolean;
  generatedBy?: AgentMessage['generatedBy'];
  nativeModel?: { provider?: string; model: string };
};

export type FormattedChildToolEntry = {
  header: string;
  body: string;
  fullBody?: string;
  isJson: boolean;
  truncated: boolean;
};

const CHILD_TOOL_BODY_MAX_CHARS = 1200;

/** Extracts and localizes only the tool entry header without parsing the payload. */
export function formatChildToolHeader(rawTool: string, t: (key: string) => string): string {
  const nl = rawTool.indexOf('\n');
  const rawName = (nl >= 0 ? rawTool.slice(0, nl) : rawTool).trim();
  return rawName ? toolLabel(rawName, t) : t('agent.childRecordTool');
}

/** Localizes a child tool record header via `toolLabel` and folds large/JSON payloads cleanly. */
export function formatChildToolEntry(
  rawTool: string,
  t: (key: string) => string,
): FormattedChildToolEntry {
  const nl = rawTool.indexOf('\n');
  const rawBody = nl >= 0 ? rawTool.slice(nl + 1).trim() : '';
  const header = formatChildToolHeader(rawTool, t);
  if (!rawBody) return { header, body: '', isJson: false, truncated: false };
  let formatted = rawBody;
  let isJson = false;
  if (
    (rawBody.startsWith('{') && rawBody.endsWith('}')) ||
    (rawBody.startsWith('[') && rawBody.endsWith(']'))
  ) {
    try {
      formatted = JSON.stringify(JSON.parse(rawBody), null, 2);
      isJson = true;
    } catch {
      /* keep raw text when payload is partial/non-JSON */
    }
  }
  const truncated = formatted.length > CHILD_TOOL_BODY_MAX_CHARS;
  return {
    header,
    body: truncated ? `${formatted.slice(0, CHILD_TOOL_BODY_MAX_CHARS)}\n…` : formatted,
    ...(truncated ? { fullBody: formatted } : {}),
    isJson,
    truncated,
  };
}

export function childMessageEntries(messages: readonly AgentMessage[]): ReadonlyChildEntry[] {
  return messages.map((message) => ({
    id: message.id,
    role: message.role,
    nativeEntryId: message.nativeEntryId,
    streaming: message.streaming,
    generatedBy: message.generatedBy,
    text: message.childSource
      ? (parseChildTag(message.content)?.rest ?? message.content)
      : message.content,
    reasoning: message.reasoning,
    tools: [
      ...(message.toolCalls ?? []).map((call) => call.name),
      ...(message.toolResults ?? []).map((result) =>
        `${result.toolName ?? result.toolId ?? ''}\n${result.output}`.trim(),
      ),
    ],
  }));
}

/** Read original native model messages without invoking any tool/result UI actions. */
export function nativeChildEntries(
  entries: readonly PiNativeSessionHistoryEntry[],
): ReadonlyChildEntry[] {
  return entries.flatMap((entry) => {
    const models = Array.isArray(entry.raw.model) ? entry.raw.model : [];
    return models.flatMap((model: unknown, index: number) => {
      if (!model || typeof model !== 'object') return [];
      const message = model as Record<string, unknown>;
      if (typeof message.role !== 'string') return [];
      const content = Array.isArray(message.content) ? message.content : [];
      const blocks = content.filter(
        (part): part is Record<string, unknown> => typeof part === 'object' && part !== null,
      );
      const text =
        typeof message.content === 'string'
          ? message.content
          : blocks
              .filter((part) => part.type === 'text' && typeof part.text === 'string')
              .map((part) => part.text)
              .join('\n');
      const reasoning = blocks
        .filter((part) => part.type === 'thinking' && typeof part.thinking === 'string')
        .map((part) => part.thinking)
        .join('\n');
      const tools = blocks
        .filter((part) => part.type === 'toolCall' && typeof part.name === 'string')
        .map((part) => String(part.name));
      if (!text && !reasoning && tools.length === 0) return [];
      return [
        {
          id: `${entry.entryId}:${index}`,
          nativeEntryId: entry.entryId,
          role: message.role,
          text,
          reasoning,
          tools,
          ...(typeof message.model === 'string'
            ? {
                nativeModel: {
                  model: message.model,
                  ...(typeof message.provider === 'string' ? { provider: message.provider } : {}),
                },
              }
            : {}),
        },
      ];
    });
  });
}

/** Exact native anchors supersede their completed presentation copies, not other text. */
export function mergeChildEntries(
  native: readonly ReadonlyChildEntry[],
  saved: readonly ReadonlyChildEntry[],
  live: readonly ReadonlyChildEntry[],
): ReadonlyChildEntry[] {
  const anchors = new Set(
    native.flatMap((entry) => (entry.nativeEntryId ? [entry.nativeEntryId] : [])),
  );
  const presentation = new Map<string, ReadonlyChildEntry>();
  for (const entry of [...saved, ...live]) {
    if (entry.nativeEntryId && anchors.has(entry.nativeEntryId) && !entry.streaming) continue;
    presentation.set(entry.id, entry);
  }
  return [...native, ...presentation.values()];
}

export type ChildInspectorNode = {
  id: string;
  parentId: string;
  role: string;
  title: string;
  status?: string;
  updatedAt: number;
  children: ChildInspectorNode[];
};

/** Read-only projection of actual parent/children edges; never traverse user forks. */
export function childInspectorTree(
  projectPath: string,
  rootId: string,
  sessions: readonly AgentSessionMeta[],
  tasks: readonly AgentBgTaskView[],
  messages: readonly AgentMessage[],
): ChildInspectorNode[] {
  const scoped = sessions.filter((session) => sameProjectPath(session.projectPath, projectPath));
  const metas = new Map(scoped.map((session) => [session.id, session]));
  const records = new Map<string, Omit<ChildInspectorNode, 'children'>>();
  const claimedParents = new Map<string, Set<string>>();
  const add = (record: Omit<ChildInspectorNode, 'children'>) => {
    if (record.id === rootId || !record.parentId) return;
    const meta = metas.get(record.id);
    if (
      meta &&
      (meta.sessionRole !== 'child' || (meta.parentId && meta.parentId !== record.parentId))
    )
      return;
    const parents = claimedParents.get(record.id) ?? new Set<string>();
    parents.add(record.parentId);
    claimedParents.set(record.id, parents);
    const old = records.get(record.id);
    records.set(record.id, {
      ...old,
      ...record,
      title: old?.title || record.title,
      updatedAt: Math.max(old?.updatedAt ?? 0, record.updatedAt),
    });
  };
  for (const session of scoped) {
    if (session.sessionRole !== 'child' || !session.parentId) continue;
    add({
      id: session.id,
      parentId: session.parentId,
      role: session.agentName ?? '',
      title: session.title,
      updatedAt: session.updatedAt,
    });
  }
  // A recorded edge is useful when an older child has no parentId; a contradictory
  // populated parentId is never replaced by this secondary source.
  for (const parent of scoped) {
    if (parent.id !== rootId && parent.sessionRole !== 'child') continue;
    for (const id of parent.children ?? []) {
      const child = metas.get(id);
      if (child?.sessionRole === 'child')
        add({
          id,
          parentId: parent.id,
          role: child.agentName ?? '',
          title: child.title,
          updatedAt: child.updatedAt,
        });
    }
  }
  for (const message of messages) {
    const source = message.childSource;
    if (source)
      add({
        id: source.childSessionId,
        parentId: source.parentSessionId,
        role: source.role,
        title: '',
        updatedAt: message.createdAt,
      });
  }
  for (const task of tasks) {
    if (
      !task.projectPath ||
      !sameProjectPath(task.projectPath, projectPath) ||
      !task.parentSessionId
    )
      continue;
    add({
      id: task.childSessionId,
      parentId: task.parentSessionId,
      role: task.role,
      title: task.digest ?? '',
      status: task.status,
      updatedAt: task.updatedAt,
    });
  }
  const childrenByParent = new Map<string, Array<Omit<ChildInspectorNode, 'children'>>>();
  for (const record of records.values()) {
    if (claimedParents.get(record.id)?.size !== 1) continue;
    const siblings = childrenByParent.get(record.parentId) ?? [];
    siblings.push(record);
    childrenByParent.set(record.parentId, siblings);
  }
  const visited = new Set([rootId]);
  const visit = (parent: string): ChildInspectorNode[] =>
    (childrenByParent.get(parent) ?? [])
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .flatMap((record) => {
        if (visited.has(record.id)) return [];
        visited.add(record.id);
        return [{ ...record, children: visit(record.id) }];
      });
  return visit(rootId);
}
