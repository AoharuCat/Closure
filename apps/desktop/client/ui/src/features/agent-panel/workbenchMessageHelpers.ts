import {
  workbenchMessageInputSchema,
  type WorkbenchMessageInput,
  type WorkbenchMessagePage,
  type WorkbenchMessageReceipt,
  type WorkbenchMessageTarget,
} from '@closure/shared-contracts';
import { storage } from '../../shared/store/storage';
import type { BridgeNotice } from '../../shared/store/agentEvents';
import type { AssistantTurnBlock } from './messageGrouping';

export interface WorkbenchOutgoingMessage {
  input: WorkbenchMessageInput;
  receipt?: WorkbenchMessageReceipt;
  intakeEntryId?: string;
  recoveryReason?: string;
  unconfirmed: boolean;
}

export function targetKey(target: WorkbenchMessageTarget): string {
  return JSON.stringify([
    target.operation.projectPath,
    target.operation.sessionId,
    target.operation.originalRequestId,
    target.parentSessionId,
    target.conversationId,
    target.taskId,
    target.attemptId,
    target.inputRevision,
  ]);
}

export function qualifyReceipt(
  input: WorkbenchMessageInput,
  receipt: WorkbenchMessageReceipt,
  previous?: WorkbenchMessageReceipt,
): WorkbenchMessageReceipt {
  if (
    receipt.id !== input.id ||
    targetKey(receipt.target) !== targetKey(input.target) ||
    (previous &&
      (receipt.submissionId !== previous.submissionId ||
        (previous.intakeEntryId &&
          receipt.intakeEntryId &&
          receipt.intakeEntryId !== previous.intakeEntryId)))
  ) {
    throw new Error('workbench message receipt owner mismatch');
  }
  return receipt;
}

export function retainedInputs(
  key: string,
  projectPath: string,
  sessionId: string,
  parentSessionId?: string,
): WorkbenchMessageInput[] | undefined {
  try {
    // The preference helper deliberately hides read errors. Recovery must distinguish
    // an absent key from unreadable data before allocating another submission id.
    const raw = storage.getRaw(key);
    const parsed = workbenchMessageInputSchema
      .array()
      .safeParse(raw === null ? [] : JSON.parse(raw));
    if (
      !parsed.success ||
      parsed.data.some(
        (input) =>
          input.target.operation.projectPath !== projectPath ||
          input.target.operation.sessionId !== sessionId ||
          (parentSessionId && input.target.parentSessionId !== parentSessionId),
      ) ||
      new Set(parsed.data.map((input) => input.id)).size !== parsed.data.length
    )
      return undefined;
    return parsed.data;
  } catch {
    return undefined;
  }
}

export function confirmed(receipt?: WorkbenchMessageReceipt): boolean {
  return !!receipt && receipt.state !== 'recovery' && receipt.parentNotification !== 'recovery';
}

export function isTerminalRecoveryItem(item: WorkbenchOutgoingMessage): boolean {
  return !item.unconfirmed && !item.recoveryReason && item.receipt?.state === 'recovery';
}

export function collectTerminalRecoveryIds(items: readonly WorkbenchOutgoingMessage[]): string[] {
  return items.filter(isTerminalRecoveryItem).map((item) => item.input.id);
}

export function needsReceiptRefresh(item: WorkbenchOutgoingMessage, autoRefresh: boolean): boolean {
  return Boolean(
    item.unconfirmed ||
      item.recoveryReason ||
      item.receipt?.state === 'queued' ||
      item.receipt?.state === 'admitted' ||
      (!autoRefresh && isTerminalRecoveryItem(item)) ||
      item.receipt?.parentNotification === 'recovery',
  );
}

export function hasPendingDuplicateSend(
  items: readonly WorkbenchOutgoingMessage[],
  trimmedText: string,
): boolean {
  return items.some(
    (item) =>
      item.input.text === trimmedText &&
      (item.unconfirmed ||
        item.recoveryReason ||
        item.receipt?.state === 'recovery' ||
        item.receipt?.parentNotification === 'recovery'),
  );
}

export function readDismissedIds(key: string): Set<string> {
  try {
    const raw = storage.get<unknown>(key, []);
    if (!Array.isArray(raw)) return new Set();
    return new Set(raw.filter((id): id is string => typeof id === 'string' && id.length > 0));
  } catch {
    return new Set();
  }
}

export function writeDismissedIds(key: string, ids: ReadonlySet<string>): void {
  try {
    const list = [...ids].slice(-100);
    if (list.length > 0) storage.set(key, list);
    else storage.remove(key);
  } catch {
    // Best-effort UI notice dismissal persistence; in-memory set remains active.
  }
}

export function releaseInput(key: string, input: WorkbenchMessageInput): void {
  const retained = retainedInputs(
    key,
    input.target.operation.projectPath,
    input.target.operation.sessionId,
    input.target.parentSessionId,
  );
  if (
    !retained?.some(
      (value) =>
        value.id === input.id &&
        value.text === input.text &&
        targetKey(value.target) === targetKey(input.target),
    )
  )
    return;
  const rest = retained.filter((value) => value.id !== input.id);
  if (rest.length) storage.set(key, rest);
  else storage.remove(key);
}

export function latestReceipt(
  input: WorkbenchMessageInput,
  receipt: WorkbenchMessageReceipt,
  existing?: WorkbenchMessageReceipt,
  preferExisting = false,
): WorkbenchMessageReceipt {
  qualifyReceipt(input, receipt, existing);
  if (existing && !confirmed(existing) && confirmed(receipt)) {
    return receipt;
  }
  const progress = { queued: 0, admitted: 1, responded: 2, recovery: 0 };
  if (
    existing &&
    existing.state !== 'recovery' &&
    receipt.state !== 'recovery' &&
    progress[existing.state] !== progress[receipt.state]
  ) {
    return progress[existing.state] > progress[receipt.state] ? existing : receipt;
  }
  return existing && preferExisting ? existing : receipt;
}

export function mergeHistory(
  current: WorkbenchOutgoingMessage[],
  page: WorkbenchMessagePage,
  captured: Map<string, WorkbenchOutgoingMessage>,
  projectPath: string,
  sessionId: string,
  before?: string,
  expectedParentSessionId?: string,
): WorkbenchOutgoingMessage[] {
  const merged = new Map(current.map((item) => [item.input.id, item]));
  let previousEntry = before;
  for (const row of page.messages) {
    if (
      row.input.target.operation.projectPath !== projectPath ||
      row.input.target.operation.sessionId !== sessionId ||
      (expectedParentSessionId && row.input.target.parentSessionId !== expectedParentSessionId) ||
      (previousEntry && BigInt(row.intakeEntryId) >= BigInt(previousEntry))
    )
      throw new Error('workbench history order or owner mismatch');
    previousEntry = row.intakeEntryId;
    const existing = merged.get(row.input.id);
    if (
      existing &&
      (existing.input.text !== row.input.text ||
        targetKey(existing.input.target) !== targetKey(row.input.target) ||
        (existing.intakeEntryId && existing.intakeEntryId !== row.intakeEntryId))
    )
      throw new Error('workbench history identity mismatch');
    if (row.receipt) {
      qualifyReceipt(row.input, row.receipt, existing?.receipt);
      if (row.receipt.intakeEntryId && row.receipt.intakeEntryId !== row.intakeEntryId)
        throw new Error('workbench intake mismatch');
    }
    // A send/read that settled after this history request remains authoritative.
    const changed = !!existing && existing !== captured.get(row.input.id);
    const receipt = row.receipt
      ? latestReceipt(row.input, row.receipt, existing?.receipt, changed)
      : changed
        ? existing.receipt
        : undefined;
    merged.set(row.input.id, {
      ...row,
      ...(receipt ? { receipt, recoveryReason: undefined } : {}),
      unconfirmed: false,
    });
  }
  if (
    page.nextBeforeEntryId &&
    (page.messages.length === 0 || page.nextBeforeEntryId !== previousEntry)
  ) {
    throw new Error('workbench history cursor mismatch');
  }
  return [...merged.values()].sort((a, b) => {
    if (!a.intakeEntryId) return b.intakeEntryId ? 1 : 0;
    if (!b.intakeEntryId) return -1;
    return BigInt(a.intakeEntryId) < BigInt(b.intakeEntryId) ? -1 : 1;
  });
}

export function outlineFieldsOf(fields: unknown): Record<string, unknown> | undefined {
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) return undefined;
  const outline = (fields as Record<string, unknown>).outline;
  return typeof outline === 'object' && outline !== null && !Array.isArray(outline)
    ? (outline as Record<string, unknown>)
    : undefined;
}

export function hasOutlineContent(outline: Record<string, unknown>): boolean {
  return Object.values(outline).some((value) => {
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'string') return value.trim().length > 0;
    if (typeof value === 'number') return Number.isFinite(value) && value !== 0;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'object' && value !== null) return Object.keys(value).length > 0;
    return false;
  });
}

export function isTurnSettledProseBlock(block: AssistantTurnBlock): boolean {
  return (
    block.prose.length > 0 &&
    !block.prose.some((m) => m.streaming === true) &&
    !block.steps.some(
      (step) =>
        step.type === 'tool-call' ||
        step.type === 'tool-calling' ||
        (step.type === 'reasoning' && step.message.streaming === true) ||
        (step.type === 'children' &&
          step.groups.some((g) => g.messages.some((m) => m.streaming === true))) ||
        (step.type === 'batch' && step.group.messages.some((m) => m.streaming === true)),
    )
  );
}

export type BridgeNoticePresentation = { icon: string; key: string; tone: 'neutral' | 'warn' };

const BRIDGE_NOTICE_PRESENTATION: Record<BridgeNotice['notice'], BridgeNoticePresentation> = {
  sendback: { icon: 'replay', key: 'agent.bridgeNoticeSendback', tone: 'neutral' },
  'sendback-missed': { icon: 'warning', key: 'agent.bridgeNoticeSendbackMissed', tone: 'warn' },
  'soft-denied': { icon: 'gpp_maybe', key: 'agent.bridgeNoticeSoftDenied', tone: 'warn' },
  'builtin-tool-started': {
    icon: 'open_in_new',
    key: 'agent.bridgeNoticeBuiltinTool',
    tone: 'warn',
  },
  'builtin-tool-denied': {
    icon: 'block',
    key: 'agent.bridgeNoticeBuiltinToolDenied',
    tone: 'warn',
  },
  'skill-narrow-denied': {
    icon: 'filter_alt',
    key: 'agent.bridgeNoticeSkillNarrowDenied',
    tone: 'warn',
  },
  'stall-nudged': { icon: 'fast_forward', key: 'agent.bridgeNoticeStallNudged', tone: 'neutral' },
};

/** 未知 wire kind 兜底：避免未登记字符串导致崩溃，仍以中性人话文案呈现。 */
const UNKNOWN_BRIDGE_NOTICE_PRESENTATION: BridgeNoticePresentation = {
  icon: 'info',
  key: 'agent.bridgeNoticeUnknown',
  tone: 'neutral',
};

/** kind → 呈现条目；未登记 kind 落兜底（`kind` 按 wire 字符串处理，非封闭枚举假设）。 */
export function bridgeNoticePresentationOf(kind: string): BridgeNoticePresentation {
  return (
    (BRIDGE_NOTICE_PRESENTATION as Record<string, BridgeNoticePresentation | undefined>)[kind] ??
    UNKNOWN_BRIDGE_NOTICE_PRESENTATION
  );
}
