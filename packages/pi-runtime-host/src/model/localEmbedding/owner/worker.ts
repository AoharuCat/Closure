import { LOCAL_EXECUTE_PENDING_LIMIT } from '@closure/shell-core/core/localResources';
import { LocalEmbeddingError } from '../types';
import {
  route,
  routeOf,
  sameRoute,
  type ObservationMessage,
  type ObservationPayload,
  type Operation,
  type ReplyMessage,
  type WorkMessage,
} from './protocol';

export interface WorkerPort {
  reply(message: ReplyMessage): Promise<void>;
  observe(message: ObservationMessage): void;
  fault(error: unknown): void;
  close(): void;
}
export interface WorkerService {
  initialize(signal: AbortSignal): Promise<unknown>;
  perform(
    operation: Exclude<Operation, 'initialize' | 'shutdown'>,
    payload: unknown,
    request: WorkMessage,
    signal: AbortSignal,
    observe: (value: ObservationPayload) => void,
  ): Promise<unknown>;
  dispose(): Promise<void>;
}
/** Dispatches immediately; the parent runtime's existing LocalResources is the only scheduler. */
export function createWorkerEndpoint(
  port: WorkerPort,
  service: WorkerService,
): { receive(value: unknown): void } {
  let bound: { session: string; epoch: number } | undefined;
  let sequence = 0;
  let state: 'new' | 'initializing' | 'ready' | 'failed' | 'stopping' = 'new';
  const active = new Map<number, { request: WorkMessage; controller: AbortController }>();
  let exitCommit: WorkMessage | undefined;
  const fault = (error: unknown) => {
    state = 'failed';
    port.fault(error);
  };
  return {
    receive(value) {
      if (!route(value) || !['request', 'cancel', 'commit-exit'].includes(value.kind as string)) {
        fault(new Error('Malformed owner request'));
        return;
      }
      if (value.kind === 'commit-exit') {
        if (!exitCommit || state !== 'stopping' || !sameRoute(exitCommit, value)) {
          fault(new Error('Unknown or misrouted exit commit'));
          return;
        }
        exitCommit = undefined;
        port.close();
        return;
      }
      if (value.kind === 'cancel') {
        if (
          !bound ||
          value.session !== bound.session ||
          value.epoch !== bound.epoch ||
          value.physical > sequence
        ) {
          fault(new Error('Unknown or misrouted cancellation'));
          return;
        }
        const current = active.get(value.physical);
        // Requests form a contiguous issued prefix. A cancel can arrive after the
        // operation settled but before its acknowledgment reached the parent.
        // It has no remaining physical work to cancel and must not poison peers.
        if (!current) return;
        if (!sameRoute(current.request, value)) {
          fault(new Error('Unknown or misrouted cancellation'));
          return;
        }
        current.controller.abort(
          new LocalEmbeddingError(
            'selection-changed',
            'Physical operation has no remaining interest',
          ),
        );
        return;
      }
      if (
        !Object.hasOwn(value, 'payload') ||
        (bound && (value.session !== bound.session || value.epoch !== bound.epoch)) ||
        value.physical !== sequence + 1 ||
        active.size >= LOCAL_EXECUTE_PENDING_LIMIT ||
        state === 'failed' ||
        state === 'stopping' ||
        (state !== 'new' && value.operation === 'initialize') ||
        (state === 'new' && value.operation !== 'initialize') ||
        (state === 'initializing' && value.operation !== 'shutdown')
      ) {
        fault(new Error('Worker physical operation admission mismatch'));
        return;
      }
      if (value.operation === 'shutdown' && active.size !== 0) {
        fault(new Error('Shutdown precedes physical settlement'));
        return;
      }
      bound ??= { session: value.session, epoch: value.epoch };
      sequence = value.physical;
      const request = value as unknown as WorkMessage;
      const controller = new AbortController();
      active.set(request.physical, { request, controller });
      if (request.operation === 'initialize') state = 'initializing';
      if (request.operation === 'shutdown') state = 'stopping';
      void (async () => {
        let outcome: ReplyMessage['outcome'];
        try {
          let result: unknown;
          if (request.operation === 'initialize') {
            result = await service.initialize(controller.signal);
            if (state === 'initializing') state = 'ready';
          } else if (request.operation === 'shutdown') {
            await service.dispose();
            result = null;
          } else
            result = await service.perform(
              request.operation,
              request.payload,
              request,
              controller.signal,
              (payload) => {
                const value: ObservationMessage =
                  payload.observation === 'rerank-score-dispatch'
                    ? { ...routeOf(request), kind: 'observation', observation: payload.observation }
                    : {
                        ...routeOf(request),
                        kind: 'observation',
                        observation: payload.observation,
                        count: payload.count,
                      };
                try {
                  port.observe(value);
                } catch (error) {
                  fault(error);
                }
              },
            );
          outcome = { ok: true, value: result };
        } catch (error) {
          const typed =
            error instanceof LocalEmbeddingError
              ? error
              : new LocalEmbeddingError(
                  'runtime-failed',
                  error instanceof Error ? error.message : 'Worker operation failed',
                  { cause: error },
                );
          if (
            request.operation === 'initialize' ||
            request.operation === 'shutdown' ||
            typed.code === 'fresh-process-required' ||
            typed.code === 'disposal-failed'
          )
            state = 'failed';
          outcome = { ok: false, code: typed.code, message: typed.message };
        }
        active.delete(request.physical);
        if (request.operation === 'shutdown' && outcome.ok) exitCommit = request;
        try {
          await port.reply({ ...routeOf(request), kind: 'settled', outcome });
        } catch (error) {
          fault(error);
        }
      })();
    },
  };
}
