import { randomUUID } from 'node:crypto';
import { ShowcaseSandboxReadonlyError } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { TavernAllowlistError, type TavernDomainAllowlistGuard } from './domainAllowlistGuard';
import { TAVERN_EVENTS, TAVERN_SANDBOX_PROTOCOL } from './tavernHelperShim';
import {
  TavernBridgeError,
  type TavernBridgeLaneAdapter,
  type TavernVirtualResponse,
} from './blindFetchBridge';
import {
  resolveAuthoritativeScriptId,
  type ActiveDispatchSlot,
  type ActiveLaneRecord,
} from './sandboxElectronFactory';

/**
 * Sandbox-to-Host stream bridge, allowlist proxy relay, single-use dispatch enforcement,
 * cascading stream cancellation, and lane teardown runtime helpers.
 */

function toSafeBridgeStreamErrorCode(err: unknown): string {
  if (err instanceof TavernBridgeError) return `bridge-error:${err.code}`;
  if (err instanceof ShowcaseSandboxReadonlyError) return 'bridge-error:showcase-blocked';
  return 'bridge-error:upstream-failed';
}

function toSafeAllowlistErrorCode(err: unknown): string {
  if (err instanceof TavernAllowlistError) return `allowlist-blocked:${err.code}`;
  if (err instanceof ShowcaseSandboxReadonlyError) return 'allowlist-blocked:showcase-blocked';
  return 'allowlist-blocked:network-error';
}

function abortDispatchAndNotifySandbox(lane: ActiveLaneRecord, slot: ActiveDispatchSlot): void {
  if (slot.upstreamCallId) {
    const ctrl = lane.activeUpstreamCancels.get(slot.upstreamCallId);
    if (ctrl) {
      lane.activeUpstreamCancels.delete(slot.upstreamCallId);
      ctrl.abort(new Error('bridge-stream-cancelled'));
    }
  }
  lane.view.webContents.sendMessageToSandbox?.({
    type: 'bridge:dispatchCancel',
    dispatchId: slot.dispatchId,
  });
}

/**
 * Handles incremental `bridge:laneResp*` messages arriving from a sandbox lane back to host.
 */
export function handleLaneDispatchResponseMsg(
  lane: ActiveLaneRecord,
  type: string,
  msg: Record<string, unknown>,
): void {
  const dispatchId = typeof msg.dispatchId === 'string' ? msg.dispatchId : '';
  const slot = dispatchId ? lane.activeDispatches.get(dispatchId) : undefined;
  if (!slot || slot.closed) return;
  if (type === 'bridge:laneRespHead') {
    slot.headResolved = true;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        slot.streamController = controller;
      },
      cancel() {
        slot.closed = true;
        slot.cleanupAbort?.();
        lane.activeDispatches.delete(dispatchId);
        abortDispatchAndNotifySandbox(lane, slot);
      },
    });
    slot.resolveHead({
      status: typeof msg.status === 'number' ? msg.status : 200,
      statusText: typeof msg.statusText === 'string' ? msg.statusText : 'OK',
      headers:
        typeof msg.headers === 'object' && msg.headers
          ? (msg.headers as Record<string, string>)
          : {},
      body,
    });
  } else if (type === 'bridge:laneRespChunk' && slot.streamController) {
    const chunk =
      typeof msg.chunkB64 === 'string'
        ? new Uint8Array(Buffer.from(msg.chunkB64, 'base64'))
        : msg.chunk instanceof Uint8Array
          ? msg.chunk
          : new Uint8Array(Array.isArray(msg.chunk) ? (msg.chunk as number[]) : []);
    try {
      slot.streamController.enqueue(chunk);
    } catch {
      slot.closed = true;
      slot.cleanupAbort?.();
      lane.activeDispatches.delete(dispatchId);
      abortDispatchAndNotifySandbox(lane, slot);
    }
  } else if (type === 'bridge:laneRespEnd') {
    slot.closed = true;
    slot.cleanupAbort?.();
    lane.activeDispatches.delete(dispatchId);
    try {
      slot.streamController?.close();
    } catch {
      /* ignore */
    }
  } else if (type === 'bridge:laneRespError') {
    slot.closed = true;
    slot.cleanupAbort?.();
    lane.activeDispatches.delete(dispatchId);
    const err = new Error(typeof msg.message === 'string' ? msg.message : 'Lane fetch error');
    if (!slot.headResolved) slot.rejectHead(err);
    else
      try {
        slot.streamController?.error(err);
      } catch {
        /* ignore */
      }
  }
}

/**
 * Streams an upstream hop response (`nextHop`) incrementally into a sandbox lane's virtual `Response.body`.
 * Enforces:
 * 1. Exact `dispatchId` slot routing (prevents concurrent request cross-routing).
 * 2. Single-use `upstreamConsumed` hard lock (prevents plugin billing amplification loops).
 * 3. Sanitized machine-code-only `bridge:streamError` (never leaks raw upstream Host/network message).
 * 4. Immediate `reader.cancel()` on abort.
 */
export async function streamBridgeUpstreamHopToLane(
  lane: ActiveLaneRecord,
  msg: Record<string, unknown>,
): Promise<void> {
  const callId = String(msg.callId ?? '');
  const dispatchId = typeof msg.dispatchId === 'string' ? msg.dispatchId : '';
  const activeDispatch = dispatchId ? lane.activeDispatches.get(dispatchId) : undefined;
  if (!activeDispatch || activeDispatch.closed) {
    lane.view.webContents.sendMessageToSandbox?.({
      type: 'bridge:streamError',
      callId,
      message: 'bridge-error:invalid-dispatch',
    });
    return;
  }
  if (activeDispatch.upstreamConsumed) {
    lane.view.webContents.sendMessageToSandbox?.({
      type: 'bridge:streamError',
      callId,
      message: 'bridge-error:upstream-already-consumed',
    });
    return;
  }
  activeDispatch.upstreamConsumed = true;
  activeDispatch.upstreamCallId = callId;

  const controller = new AbortController();
  lane.activeUpstreamCancels.set(callId, controller);
  const onParentAbort = (): void => controller.abort(activeDispatch.signal?.reason);
  activeDispatch.signal?.addEventListener('abort', onParentAbort, { once: true });
  try {
    const nextResp = await activeDispatch.nextHop(
      {
        url: String(msg.url ?? ''),
        method: typeof msg.method === 'string' ? msg.method : 'POST',
        headers:
          typeof msg.headers === 'object' && msg.headers
            ? (msg.headers as Record<string, string>)
            : {},
        body: typeof msg.body === 'string' ? msg.body : '',
      },
      controller.signal,
    );
    if (controller.signal.aborted) {
      await nextResp.body.cancel().catch(() => undefined);
      lane.view.webContents.sendMessageToSandbox?.({
        type: 'bridge:streamError',
        callId,
        message: 'bridge-error:aborted',
      });
      return;
    }
    lane.view.webContents.sendMessageToSandbox?.({
      type: 'bridge:streamHead',
      callId,
      status: nextResp.status,
      statusText: nextResp.statusText,
      headers: nextResp.headers,
    });
    const reader = nextResp.body.getReader();
    const onAbortReader = (): void => {
      void reader.cancel(controller.signal.reason).catch(() => undefined);
    };
    controller.signal.addEventListener('abort', onAbortReader, { once: true });
    try {
      for (;;) {
        if (controller.signal.aborted) break;
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          lane.view.webContents.sendMessageToSandbox?.({
            type: 'bridge:streamChunk',
            callId,
            chunkB64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString(
              'base64',
            ),
          });
        }
      }
    } finally {
      controller.signal.removeEventListener('abort', onAbortReader);
      reader.releaseLock();
    }
    if (controller.signal.aborted) {
      lane.view.webContents.sendMessageToSandbox?.({
        type: 'bridge:streamError',
        callId,
        message: 'bridge-error:aborted',
      });
    } else {
      lane.view.webContents.sendMessageToSandbox?.({ type: 'bridge:streamEnd', callId });
    }
  } catch (err) {
    // Sanitized error code ONLY — never forward raw upstream hostname/IP/network errors into sandbox.
    lane.view.webContents.sendMessageToSandbox?.({
      type: 'bridge:streamError',
      callId,
      message: toSafeBridgeStreamErrorCode(err),
    });
  } finally {
    activeDispatch.signal?.removeEventListener('abort', onParentAbort);
    lane.activeUpstreamCancels.delete(callId);
  }
}

export async function proxyAllowlistFetchForLane(
  lane: ActiveLaneRecord,
  projectDir: string | undefined,
  allowlistGuard: TavernDomainAllowlistGuard,
  msg: Record<string, unknown>,
): Promise<void> {
  const callId = String(msg.callId ?? '');
  const controller = new AbortController();
  lane.activeUpstreamCancels.set(callId, controller);
  try {
    // Host-authoritative scriptId attribution (never trust spoofed scriptId from sandbox).
    const sid = resolveAuthoritativeScriptId(lane, msg.scriptId);
    const resp = await allowlistGuard.executeCleanExternalFetch({
      projectId: lane.projectId,
      projectDir,
      scriptId: sid,
      scriptName: lane.scriptNames.get(sid) ?? sid,
      url: String(msg.url ?? ''),
      method: typeof msg.method === 'string' ? msg.method : 'GET',
      headers:
        typeof msg.headers === 'object' && msg.headers
          ? (msg.headers as Record<string, string>)
          : undefined,
      body: typeof msg.body === 'string' ? msg.body : undefined,
      signal: controller.signal,
    });
    lane.view.webContents.sendMessageToSandbox?.({
      type: 'bridge:streamHead',
      callId,
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    });
    if (resp.body.byteLength > 0) {
      lane.view.webContents.sendMessageToSandbox?.({
        type: 'bridge:streamChunk',
        callId,
        chunkB64: Buffer.from(
          resp.body.buffer,
          resp.body.byteOffset,
          resp.body.byteLength,
        ).toString('base64'),
      });
    }
    lane.view.webContents.sendMessageToSandbox?.({ type: 'bridge:streamEnd', callId });
  } catch (err) {
    lane.view.webContents.sendMessageToSandbox?.({
      type: 'bridge:streamError',
      callId,
      message: toSafeAllowlistErrorCode(err),
    });
  } finally {
    lane.activeUpstreamCancels.delete(callId);
  }
}

export function createBridgeAdapterForLane(
  lane: ActiveLaneRecord,
  sendRpc: (
    lane: ActiveLaneRecord,
    payload: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>,
): TavernBridgeLaneAdapter {
  return {
    laneId: lane.laneId,
    isIsolatedLane: lane.isIsolatedLane,
    scriptIds: [...lane.loadedScriptHashes.keys()],
    dispatchPromptReady: async (chat) => {
      const reply = await sendRpc(lane, {
        type: 'event:emit',
        eventName: TAVERN_EVENTS.CHAT_COMPLETION_PROMPT_READY,
        payload: { chat, dryRun: false },
      });
      const res = reply.result as { chat?: Array<Record<string, unknown>> } | undefined;
      return Array.isArray(res?.chat) ? res.chat : chat;
    },
    runFetchHop: (request, nextHop, signal) => {
      if (signal?.aborted) return Promise.reject(new Error('Lane fetch hop aborted'));
      const dispatchId = `disp_${randomUUID()}`;
      return new Promise<TavernVirtualResponse>((resolve, reject) => {
        const slot: ActiveDispatchSlot = {
          dispatchId,
          resolveHead: resolve,
          rejectHead: reject,
          streamController: null,
          headResolved: false,
          closed: false,
          upstreamConsumed: false,
          nextHop,
          signal,
        };
        lane.activeDispatches.set(dispatchId, slot);
        const onAbort = (): void => {
          if (slot.closed) return;
          slot.closed = true;
          slot.cleanupAbort?.();
          lane.activeDispatches.delete(dispatchId);
          abortDispatchAndNotifySandbox(lane, slot);
          const err = new Error('Lane fetch hop aborted');
          if (!slot.headResolved) slot.rejectHead(err);
          else
            try {
              slot.streamController?.error(err);
            } catch {
              /* ignore */
            }
        };
        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true });
          slot.cleanupAbort = () => {
            signal.removeEventListener('abort', onAbort);
          };
        }
        lane.view.webContents.sendMessageToSandbox?.({
          type: 'bridge:dispatchFetch',
          dispatchId,
          url: request.url,
          method: request.method,
          headers: request.headers,
          body: request.body,
        });
      });
    },
    formatMessage: async (text, stage, meta) => {
      const reply = await sendRpc(lane, { type: 'formatter:run', text, stage, meta: meta ?? {} });
      return typeof reply.result === 'string' ? reply.result : text;
    },
  };
}

export function failInFlightForLane(lane: ActiveLaneRecord, error: Error): void {
  for (const [id, pending] of lane.pendingRpcs.entries()) {
    clearTimeout(pending.timer);
    lane.pendingRpcs.delete(id);
    pending.reject(error);
  }
  for (const [id, ctrl] of lane.activeUpstreamCancels.entries()) {
    ctrl.abort(error);
    lane.activeUpstreamCancels.delete(id);
  }
  for (const [id, slot] of lane.activeDispatches.entries()) {
    if (!slot.closed) {
      slot.closed = true;
      slot.cleanupAbort?.();
      if (!slot.headResolved) slot.rejectHead(error);
      else
        try {
          slot.streamController?.error(error);
        } catch {
          /* ignore */
        }
    }
    lane.activeDispatches.delete(id);
  }
}

export function destroyLaneRuntime(lane: ActiveLaneRecord, reason: string): void {
  if (lane.health === 'destroyed') return;
  lane.health = 'destroyed';
  failInFlightForLane(lane, new Error(`sandbox-destroyed:${reason}`));
  lane.unsubscribeMessage?.();
  const sess = lane.view.webContents.session;
  try {
    sess.protocol?.unhandle?.(TAVERN_SANDBOX_PROTOCOL);
  } catch {
    /* ignore */
  }
  sess.webRequest?.onBeforeRequest(null);
  sess.webRequest?.onHeadersReceived(null);
  sess.setPermissionRequestHandler?.(null);
  sess.setPermissionCheckHandler?.(null);
  if (lane.willDownloadHandler) sess.removeListener?.('will-download', lane.willDownloadHandler);
  lane.view.destroy();
}
