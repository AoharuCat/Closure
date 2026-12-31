import type { Context } from '@earendil-works/chord/context';
import type { Conversation, SubmissionId } from '@earendil-works/pi-durable';
import type { Message, UserMessage } from '@earendil-works/pi-ai';
import { formatSteeringInjectionBlock, getDefaultRunSteeringManager } from '@closure/desktop-agent';
import { currentChatgptPlanTurn } from '@closure/pi-runtime-host/runtime/piDurable/chatgptPlanNative';
import { estimatePreparedContextUsage } from '@closure/pi-runtime-host/runtime/piDurable/preparedContextUsage';
import { workbenchLcmMessages } from '@closure/pi-runtime-host/runtime/piDurable/workbenchLcm';
import { resolveVerifiedContextWindowTokens } from '../../cocreationRuntimeHooks';
import type { ProjectHostState } from './types/internalHostState';

export const MID_RUN_STEERING_KIND = 'closure.mid-run-steering';

interface PendingSteeringWrite {
  readonly requestId: string;
  readonly submissionId: SubmissionId;
  readonly message: UserMessage;
}

const pendingSteeringWritesByHost = new WeakMap<
  ProjectHostState,
  Map<string, PendingSteeringWrite[]>
>();

export function buildVerifiedGatewayModelInput(
  host: ProjectHostState,
  provider: string | undefined,
  modelId: string | undefined,
) {
  if (!provider || !modelId) return undefined;
  const raw = host.gateway.models.getModel(provider, modelId) as
    | { verifiedContextWindow?: unknown; closureHardLimits?: { contextWindow?: unknown } }
    | undefined;
  if (!raw) return undefined;
  return {
    ...(raw.closureHardLimits !== undefined ? { closureHardLimits: raw.closureHardLimits } : {}),
    ...(raw.verifiedContextWindow !== undefined
      ? {
          verifiedContextWindow: raw.verifiedContextWindow,
          contextWindow: raw.verifiedContextWindow,
        }
      : {}),
  };
}

/**
 * Persists pending mid-run steering directives via `conversation.submit({ type: 'write', ... })`
 * BEFORE consuming them from `RunSteeringManager`, and returns all steering messages not yet
 * materialized at `id <= cutoff` (covering both queued passive writes and post-cutoff entries),
 * so steering survives across multi-tool steps and same-cutoff HTTP retries without duplication.
 */
export async function persistAndCollectMidRunSteering(input: {
  readonly host: ProjectHostState;
  readonly conversation: Conversation;
  readonly conversationId: string;
  readonly projectPath: string;
  readonly businessSessionId: string;
  readonly turnId: string;
  readonly cutoff: number;
  readonly context: Context;
  readonly now: () => number;
}): Promise<UserMessage[]> {
  const {
    host,
    conversation,
    conversationId,
    projectPath,
    businessSessionId,
    turnId,
    cutoff,
    context,
    now,
  } = input;
  let hostMap = pendingSteeringWritesByHost.get(host);
  if (hostMap === undefined) {
    hostMap = new Map();
    pendingSteeringWritesByHost.set(host, hostMap);
  }
  const tracked = hostMap.get(conversationId) ?? [];
  const steeringMgr = getDefaultRunSteeringManager();
  const persistBatch = async (entries: ReturnType<typeof steeringMgr.peekPending>) => {
    if (entries.length === 0) return;
    const prompt = formatSteeringInjectionBlock(entries);
    if (!prompt) return;
    const entryIds = entries.map((item) => item.id);
    const requestId = `mid-run-steering:${businessSessionId}:${entryIds.join(',')}`;
    const steeredMsg: UserMessage = { role: 'user', content: prompt, timestamp: now() };
    const submitted = await conversation.submit(
      {
        type: 'write',
        requestId,
        entry: {
          kind: MID_RUN_STEERING_KIND,
          data: {
            sessionId: businessSessionId,
            turnId,
            entryIds,
            seqs: entries.map((item) => item.seq),
          },
          model: [steeredMsg],
        },
      },
      context,
    );
    if (!tracked.some((item) => item.requestId === requestId)) {
      tracked.push({ requestId, submissionId: submitted.id, message: steeredMsg });
      hostMap!.set(conversationId, tracked);
    }
  };
  if (steeringMgr.isSafeBoundary(businessSessionId, projectPath)) {
    const pending = steeringMgr.peekPending(businessSessionId, projectPath);
    if (pending.length > 0) {
      await persistBatch(pending);
      const consumed = steeringMgr.consumeAtSafeBoundary(businessSessionId, turnId, projectPath);
      const committedIds = new Set(pending.map((item) => item.id));
      const extras = consumed.entries.filter((item) => !committedIds.has(item.id));
      if (extras.length > 0) await persistBatch(extras);
    }
  }
  const messages: UserMessage[] = [];
  const coveredEntryIds = new Set<number>();
  const stillPending: PendingSteeringWrite[] = [];
  for (const item of tracked) {
    const sub = await host.runtime.storage.submission(item.submissionId, context);
    if (sub?.type === 'write' && sub.status === 'done' && sub.entry !== undefined) {
      const entryNum = Number(sub.entry);
      if (entryNum <= cutoff) continue; // Already included in nativeView at <= cutoff.
      coveredEntryIds.add(entryNum);
      stillPending.push(item);
      messages.push(item.message);
    } else if (sub !== undefined && sub.status !== 'unanswered') {
      // Queued passive write not yet appended to entries; keep injecting until materialized <= cutoff.
      stillPending.push(item);
      messages.push(item.message);
    }
  }
  if (stillPending.length > 0) hostMap.set(conversationId, stillPending);
  else hostMap.delete(conversationId);

  const postCutoffRows = await host.runtime.adapter.all<{ id: number; record: string }>(
    "SELECT id, record FROM entries WHERE conversation_id=? AND id>? AND json_extract(record,'$.kind')=? ORDER BY id ASC",
    Number(conversationId),
    cutoff,
    MID_RUN_STEERING_KIND,
  );
  for (const row of postCutoffRows) {
    if (coveredEntryIds.has(Number(row.id))) continue;
    const parsed = JSON.parse(row.record) as { model?: UserMessage[] };
    if (parsed.model?.[0]) messages.push(parsed.model[0]);
  }
  return messages;
}

/**
 * Computes real post-compaction `usedTokens` and verified `windowTokens` from the active
 * PiDurable native context + LCM view after `runNativeSessionCompaction` commits.
 */
export async function computePostCompactionContextUsage(input: {
  readonly host: ProjectHostState;
  readonly conversation: Conversation;
  readonly conversationId: string;
  readonly fallbackModelId: string;
  readonly now: () => number;
}): Promise<{ usedTokens?: number; windowTokens?: number }> {
  const { host, conversation, conversationId, fallbackModelId, now } = input;
  try {
    const lastAssistant = await host.runtime.adapter.get<{
      provider: string | null;
      model: string | null;
    }>(
      "SELECT json_extract(record,'$.model[0].provider') AS provider, json_extract(record,'$.model[0].model') AS model FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.assistant' ORDER BY id DESC LIMIT 1",
      Number(conversationId),
    );
    const activeProvider = lastAssistant?.provider || undefined;
    const activeModelId = lastAssistant?.model || fallbackModelId;
    const verifiedWindowTokens = resolveVerifiedContextWindowTokens({
      gatewayModel: buildVerifiedGatewayModelInput(host, activeProvider, activeModelId),
      planHardLimitsContextWindow:
        currentChatgptPlanTurn(conversationId)?.registration.hardLimits?.contextWindow,
      modelId: activeModelId,
    });
    const nativeView = await conversation.context(host.context);
    const lcmView = await host.runtime.lcm?.assembleView(conversationId, {
      limits: { maxTokens: verifiedWindowTokens ?? 128_000 },
      overflowStrategy: 'trim-tool-results',
    });
    const activeMessages: readonly Message[] = workbenchLcmMessages(
      nativeView.messages,
      lcmView,
      now(),
    );
    const estimate = estimatePreparedContextUsage({
      messages: activeMessages,
      ...(verifiedWindowTokens !== undefined ? { verifiedWindowTokens } : {}),
    });
    return {
      usedTokens: estimate.usedTokens,
      ...(estimate.windowTokens !== null ? { windowTokens: estimate.windowTokens } : {}),
    };
  } catch {
    return {};
  }
}

export async function resolveLiveWorkbenchPermissionMode(
  host: ProjectHostState,
  conversationId: string,
  fallbackMode: string,
): Promise<string> {
  try {
    const wb = await host.runtime.adapter.transactionSyncQueued((tx) =>
      host.runtime.authority.readWorkbenchInTx(tx, conversationId),
    );
    if (wb?.state === 'execution' || wb?.state === 'discussion') return wb.state;
  } catch {
    // Fallback to initial turn permissionMode if authority read is unavailable.
  }
  return fallbackMode;
}
