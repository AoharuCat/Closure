import {
  workbenchMessageInputSchema,
  type WorkbenchMessageInput,
  type WorkbenchMessagePage,
  type WorkbenchMessageReceipt,
  type WorkbenchMessageTarget,
} from '@closure/shared-contracts';
import { storage } from '../../shared/store/storage';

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
