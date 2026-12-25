import type { IpcMainInvokeEvent } from 'electron';
import {
  workbenchRecallBasisSchema,
  workbenchRecallReadResultSchema,
  workbenchRecallQueryInputSchema,
  workbenchRecallQueryResultSchema,
  workbenchRecallCancelInputSchema,
  workbenchRecallCancelResultSchema,
  workbenchRecallEvidenceInputSchema,
  workbenchRecallEvidenceResultSchema,
} from '@closure/shared-contracts';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { captureAuthorizedNativeProject } from '../core/nativeProjectAuthority';
import { readWorkbenchRecallSnapshot } from '../runtime/piDurable/workbenchRecallRead';
import { workbenchRecallService } from './workbenchRecallService';

/** Ephemeral cancellation ownership only. Results and authority are never cached here. */
export function registerWorkbenchRecallIpc(): void {
  const domain = defineGuardedIpcDomain({ domain: 'workbench', idempotent: false });
  const pending = new Map<
    string,
    {
      controller: AbortController;
      sender: IpcMainInvokeEvent['sender'];
      frame: IpcMainInvokeEvent['senderFrame'];
    }
  >();
  const key = (
    event: IpcMainInvokeEvent,
    basis: { projectPath: string; sessionId: string; entryId: string },
    requestId: string,
  ) =>
    JSON.stringify([event.sender.id, basis.projectPath, basis.sessionId, basis.entryId, requestId]);
  domain.handle('agent:read-workbench-recall', async (event, raw: unknown) => {
    const input = workbenchRecallBasisSchema.parse(raw);
    const captured = captureAuthorizedNativeProject(event, input.projectPath);
    captured.assertCurrent();
    const result = readWorkbenchRecallSnapshot(input);
    captured.assertCurrent();
    return workbenchRecallReadResultSchema.parse(result);
  });
  domain.handle('agent:query-workbench-recall', async (event, raw: unknown) => {
    const input = workbenchRecallQueryInputSchema.parse(raw);
    const captured = captureAuthorizedNativeProject(event, input.basis.projectPath);
    captured.assertCurrent();
    const id = key(event, input.basis, input.requestId);
    if (pending.has(id)) throw new Error('recall-query-request-active');
    // One actual query per renderer/session, including a different historical basis.
    const prefix =
      JSON.stringify([event.sender.id, input.basis.projectPath, input.basis.sessionId]).slice(
        0,
        -1,
      ) + ',';
    if ([...pending.keys()].some((value) => value.startsWith(prefix)))
      throw new Error('recall-query-session-active');
    const controller = new AbortController();
    pending.set(id, { controller, sender: event.sender, frame: event.senderFrame });
    const destroyed = () => controller.abort();
    event.sender.once('destroyed', destroyed);
    try {
      const result = await workbenchRecallService.query(input, controller.signal, () =>
        captured.assertCurrent(),
      );
      captured.assertCurrent();
      return workbenchRecallQueryResultSchema.parse(result);
    } finally {
      event.sender.removeListener('destroyed', destroyed);
      if (pending.get(id)?.controller === controller) pending.delete(id);
    }
  });
  domain.handle<[unknown]>('agent:cancel-workbench-recall', {
    assertSender: (event) => {
      if (
        !event?.sender ||
        event.sender.isDestroyed?.() ||
        !event.senderFrame ||
        event.senderFrame !== event.sender.mainFrame
      )
        throw new Error('recall-cancel-untrusted-frame');
    },
    handler: async (event, raw: unknown) => {
      const input = workbenchRecallCancelInputSchema.parse(raw);
      const owned = pending.get(key(event, input.basis, input.requestId));
      if (owned && (owned.sender !== event.sender || owned.frame !== event.senderFrame))
        throw new Error('recall-cancel-foreign-owner');
      // Release the original request even after a project switch; this grants no read or new work.
      const cancelled = owned !== undefined && !owned.controller.signal.aborted;
      owned?.controller.abort();
      return workbenchRecallCancelResultSchema.parse({ cancelled });
    },
  });
  domain.handle('agent:read-workbench-recall-evidence', async (event, raw: unknown) => {
    const input = workbenchRecallEvidenceInputSchema.parse(raw);
    const captured = captureAuthorizedNativeProject(event, input.basis.projectPath);
    captured.assertCurrent();
    const controller = new AbortController();
    const destroyed = () => controller.abort();
    event.sender.once('destroyed', destroyed);
    try {
      const result = await workbenchRecallService.evidence(input, controller.signal, () =>
        captured.assertCurrent(),
      );
      captured.assertCurrent();
      return workbenchRecallEvidenceResultSchema.parse(result);
    } finally {
      event.sender.removeListener('destroyed', destroyed);
    }
  });
}
