export const PROTOCOL = 'closure-local-runtime/1';
export type Operation =
  | 'initialize'
  | 'load'
  | 'infer'
  | 'decode-image'
  | 'dispose'
  | 'component-infer'
  | 'shutdown'
  | 'rerank-load'
  | 'rerank-count'
  | 'rerank-score'
  | 'rerank-dispose';
export interface Route {
  protocol: typeof PROTOCOL;
  session: string;
  epoch: number;
  physical: number;
  operation: Operation;
}
export interface WorkMessage extends Route {
  kind: 'request';
  payload: unknown;
}
export interface CancelMessage extends Route {
  kind: 'cancel';
}
export interface ExitCommitMessage extends Route {
  kind: 'commit-exit';
}
export interface ReplyMessage extends Route {
  kind: 'settled';
  outcome: { ok: true; value: unknown } | { ok: false; code: string; message: string };
}
export type ObservationPayload =
  | { observation: 'rerank-score-dispatch' }
  | { observation: 'rerank-score-returned'; count: number };
export type ObservationMessage = Route & ObservationPayload & { kind: 'observation' };
export interface ExitEvidence {
  code: number | null;
  signal: string | null;
}
/** Exact handle closed after an OS spawn failure, without any successful spawn event. Not an exit. */
export interface NeverStartedEvidence {
  kind: 'never-started';
  handleClosed: true;
  spawnError: string;
}
export type OwnedTermination = Readonly<ExitEvidence> | Readonly<NeverStartedEvidence>;
export type TransportEvent =
  | { kind: 'message'; value: unknown }
  | { kind: 'error'; error: unknown }
  | { kind: 'exit'; evidence: ExitEvidence }
  | { kind: 'never-started'; evidence: NeverStartedEvidence }
  | { kind: 'disconnect' };
/** Created transports retain their exact handle. retire() is an action, never exit evidence. */
export interface OwnedTransport {
  send(message: WorkMessage | CancelMessage | ExitCommitMessage): void;
  listen(listener: (event: TransportEvent) => void): () => void;
  retire(): void;
}
const operations: readonly string[] = [
  'initialize',
  'load',
  'infer',
  'decode-image',
  'dispose',
  'component-infer',
  'shutdown',
  'rerank-load',
  'rerank-count',
  'rerank-score',
  'rerank-dispose',
];
export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}
export function route(value: unknown): value is Route & Record<string, unknown> {
  return (
    record(value) &&
    value.protocol === PROTOCOL &&
    typeof value.session === 'string' &&
    value.session.length <= 128 &&
    Number.isSafeInteger(value.epoch) &&
    (value.epoch as number) > 0 &&
    Number.isSafeInteger(value.physical) &&
    (value.physical as number) > 0 &&
    operations.includes(value.operation as string)
  );
}
export function sameRoute(left: Route, right: Route): boolean {
  return (
    left.session === right.session &&
    left.epoch === right.epoch &&
    left.physical === right.physical &&
    left.operation === right.operation
  );
}
export function observation(value: unknown): value is ObservationMessage {
  if (!route(value) || value.kind !== 'observation' || value.operation !== 'rerank-score')
    return false;
  if (value.observation === 'rerank-score-dispatch') return Object.keys(value).length === 7;
  return (
    value.observation === 'rerank-score-returned' &&
    Object.keys(value).length === 8 &&
    Number.isSafeInteger(value.count) &&
    (value.count as number) >= 0
  );
}
export function routeOf(value: Route): Route {
  return {
    protocol: PROTOCOL,
    session: value.session,
    epoch: value.epoch,
    physical: value.physical,
    operation: value.operation,
  };
}
