import { createHash } from 'node:crypto';
import {
  cliObservedBudgetSchema,
  type CliObservedBudget,
  type GenerationUsage,
} from '@closure/shared-contracts';
import {
  CodexCliError,
  CodexInvocationUsage,
  record,
  string,
  type CodexRpcConnection,
  type RpcMessage,
} from './protocol';

/** Attribution to an already admitted image task; these strings grant no authority. */
export interface NativeCliImageIdentity {
  readonly operationId: string;
  readonly actionId: string;
  readonly actionHash: string;
  readonly conversationId: string;
  readonly taskId: string;
  readonly attemptId: string;
}
export interface CodexImageLocator {
  readonly protocol: 'codex-cli';
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly savedPath: string;
}
export interface CliImageBytes {
  readonly bytes: Uint8Array;
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  readonly width: number;
  readonly height: number;
}
export interface CliImageReceipt extends CliImageBytes {
  readonly sha256: string;
  readonly native: NativeCliImageIdentity;
  readonly provider: CodexImageLocator;
  readonly revisedPrompt?: string;
  readonly transparentBackground?: boolean;
}
export interface CliImageOperationResult {
  readonly state: 'completed' | 'unknown';
  readonly images: readonly CliImageReceipt[];
  readonly usage?: GenerationUsage;
  readonly usageComplete: boolean;
  readonly error?: string;
}
export interface CodexImageOperationRequest {
  readonly identity: NativeCliImageIdentity;
  readonly prompt: string;
  /** One requested image, not proof of one hidden physical model request. */
  readonly requestedCount: 1;
  readonly model: { readonly id: string; readonly model: string };
  readonly modelProvider: string;
  readonly cwd: string;
  readonly budget: CliObservedBudget;
  readonly signal: AbortSignal;
}
export interface CodexImageOperationPorts {
  /** Main rechecks the original action, source, selected target and held owner. */
  assertCurrent(): Promise<void>;
  /** Rechecks the actual thread's image-only feature face before any prompt. */
  qualifyThread(threadId: string): Promise<void>;
  /** Main's existing owned close barrier drains final observations before disposal. */
  closeTransport?(): Promise<void>;
  samePath(left: string, right: string): boolean;
  /** Reads only a regular, contained file from this invocation's owned profile. */
  readArtifact(savedPath: string, locator: CodexImageLocator): Promise<CliImageBytes>;
  onUsage?(usage: GenerationUsage, eventId: string): void;
  onVisibleRound?(eventId: string): void;
}

export const CODEX_IMAGE_OPERATION_LIMITS = Object.freeze({
  maxSamples: 1,
  referenceEdit: false,
  mask: false,
  transparent: false,
  multiReference: false,
});
export const AGY_IMAGE_UNSUPPORTED = 'antigravity-image-artifact-and-bounded-execution-unqualified';

/** Check the consumed image event fields against the actual public schema export. */
export function qualifyCodexImageProtocol(value: unknown): void {
  const root = record(value),
    definitions = record(root.definitions),
    threadItem = record(definitions.ThreadItem);
  if (!Array.isArray(threadItem.oneOf)) throw new CodexCliError('codex-image-schema-unsupported');
  const matches = threadItem.oneOf.filter((raw) => {
    const node = record(raw),
      properties = record(node.properties),
      type = record(properties.type);
    return Array.isArray(type.enum) && type.enum.includes('imageGeneration');
  });
  if (matches.length !== 1) throw new CodexCliError('codex-image-schema-unsupported');
  const item = record(matches[0]),
    properties = record(item.properties);
  for (const key of ['id', 'status', 'result'])
    if (
      record(properties[key]).type !== 'string' ||
      !Array.isArray(item.required) ||
      !item.required.includes(key)
    )
      throw new CodexCliError('codex-image-schema-unsupported');
  const path = record(properties.savedPath);
  if (
    !Array.isArray(path.anyOf) ||
    !path.anyOf.some((raw) => {
      const branch = record(raw);
      return (
        branch.type === 'string' ||
        (branch.$ref === '#/definitions/AbsolutePathBuf' &&
          record(definitions.AbsolutePathBuf).type === 'string')
      );
    })
  )
    throw new CodexCliError('codex-image-schema-unsupported');
}

/** A separate native image action, never a text turn or a Closure writing-tool grant.
 * The supplied RPC is the existing owned/profile-qualified app-server connection.
 * No retries, history reconstruction, inline-result guess or URL fallback. */
export async function runCodexImageOperation(
  rpc: CodexRpcConnection,
  input: CodexImageOperationRequest,
  ports: CodexImageOperationPorts,
): Promise<CliImageOperationResult> {
  const identity = Object.freeze({ ...input.identity });
  if (
    Object.values(identity).some((value) => typeof value !== 'string' || !value.length) ||
    !/^[0-9a-f]{64}$/.test(identity.actionHash)
  )
    throw new CodexCliError('codex-image-native-identity-invalid');
  if (input.requestedCount !== 1 || typeof input.prompt !== 'string' || !input.prompt.trim())
    throw new CodexCliError('codex-image-request-unsupported');
  cliObservedBudgetSchema.parse(input.budget);
  const prompt = input.prompt,
    cwd = input.cwd,
    model = { ...input.model },
    modelProvider = input.modelProvider;
  const checkTime = () => {
    input.signal.throwIfAborted();
  };
  checkTime();
  const controller = new AbortController();
  const signal = AbortSignal.any([input.signal, controller.signal]);
  const usage = new CodexInvocationUsage();
  const images: CliImageReceipt[] = [];
  const completedItems = new Map<string, string>();
  const rounds = new Set<string>();
  let threadId: string | undefined, turnId: string | undefined;
  let dispatched = false,
    terminal = false,
    terminalStatus: string | undefined;
  let failure: unknown, receiptFailure: unknown;
  let receipts = Promise.resolve();
  let resolveTerminal!: () => void;
  let rejectTerminal!: (error: unknown) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveTerminal = resolve;
    rejectTerminal = reject;
  });
  void done.catch(() => undefined);
  const stop = (error: unknown) => {
    failure ??= error;
    if (!controller.signal.aborted) controller.abort(error);
    rejectTerminal(error);
  };
  const bindTurn = (id: unknown) => {
    const next = string(id);
    if (turnId !== undefined && turnId !== next)
      throw new CodexCliError('codex-image-turn-mismatch');
    turnId = next;
  };
  const qualify = (params: Record<string, unknown>, id: unknown = params.turnId) => {
    if (!threadId || !turnId || params.threadId !== threadId || id !== turnId)
      throw new CodexCliError('codex-image-event-identity-mismatch');
  };
  const observeRound = (id: string) => {
    if (rounds.has(id)) return;
    rounds.add(id);
    ports.onVisibleRound?.(id);
  };
  const receiveImage = (value: unknown) => {
    const item = record(value);
    const id = string(item.id),
      fingerprint = JSON.stringify([
        item.type,
        item.id,
        item.result,
        item.savedPath ?? null,
        item.failure ?? null,
        item.revisedPrompt ?? null,
        item.transparentBackground ?? null,
      ]);
    if (completedItems.has(id)) {
      if (completedItems.get(id) !== fingerprint)
        throw new CodexCliError('codex-image-item-conflict');
      return;
    }
    completedItems.set(id, fingerprint);
    // Drain every already-delivered final item even if a sibling receipt fails.
    // The first receipt failure still makes the invocation unknown below.
    receipts = receipts
      .then(async () => {
        if (
          item.type !== 'imageGeneration' ||
          typeof item.status !== 'string' ||
          typeof item.result !== 'string'
        )
          throw new CodexCliError('codex-image-item-invalid');
        if (item.failure != null) throw new CodexCliError('codex-image-provider-failure');
        if (typeof item.savedPath !== 'string' || !item.savedPath.length)
          throw new CodexCliError('codex-image-artifact-unavailable');
        const locator: CodexImageLocator = {
          protocol: 'codex-cli',
          threadId: threadId!,
          turnId: turnId!,
          itemId: id,
          savedPath: item.savedPath,
        };
        const image = await ports.readArtifact(item.savedPath, locator);
        images.push({
          ...image,
          bytes: Uint8Array.from(image.bytes),
          sha256: createHash('sha256').update(image.bytes).digest('hex'),
          native: identity,
          provider: locator,
          ...(typeof item.revisedPrompt === 'string' ? { revisedPrompt: item.revisedPrompt } : {}),
          ...(typeof item.transparentBackground === 'boolean'
            ? { transparentBackground: item.transparentBackground }
            : {}),
        });
      })
      .catch((error) => {
        receiptFailure ??= error;
      });
  };
  const allowedItems = new Set([
    'userMessage',
    'agentMessage',
    'reasoning',
    'imageGeneration',
    'contextCompaction',
    'plan',
  ]);
  const receive = (frame: RpcMessage) => {
    if (!('method' in frame)) return;
    if ('id' in frame) {
      void rpc
        .reply(frame.id, {
          error: { code: -32601, message: 'Image-only operation denies provider tool requests' },
        })
        .catch((error) => stop(error));
      throw new CodexCliError('codex-image-native-request-denied');
    }
    if (frame.method === 'turn/started') {
      const params = record(frame.params);
      if (params.threadId !== threadId || terminal)
        throw new CodexCliError('codex-image-event-identity-mismatch');
      bindTurn(record(params.turn).id);
      return;
    }
    if (frame.method === 'thread/tokenUsage/updated') {
      const params = record(frame.params);
      qualify(params);
      const observed = usage.observe(threadId!, params.tokenUsage);
      if (observed) {
        ports.onUsage?.(observed.usage, observed.eventId);
        if (!terminal) observeRound(observed.eventId);
      }
      return;
    }
    if (frame.method === 'item/started' || frame.method === 'item/completed') {
      const params = record(frame.params);
      qualify(params);
      const item = record(params.item);
      if (!allowedItems.has(String(item.type)))
        throw new CodexCliError('codex-image-effect-outside-face');
      if (frame.method === 'item/completed' && item.type === 'imageGeneration') receiveImage(item);
      if (terminal) throw new CodexCliError('codex-image-item-after-terminal');
      return;
    }
    if (frame.method === 'error') {
      const params = record(frame.params);
      qualify(params);
      throw new CodexCliError('codex-image-provider-error');
    }
    if (frame.method === 'turn/completed') {
      const params = record(frame.params),
        turn = record(params.turn);
      qualify(params, turn.id);
      if (terminal) throw new CodexCliError('codex-image-terminal-conflict');
      if (Array.isArray(turn.items))
        for (const item of turn.items) {
          const row = record(item);
          if (!allowedItems.has(String(row.type)))
            throw new CodexCliError('codex-image-effect-outside-face');
          if (row.type === 'imageGeneration') receiveImage(row);
        }
      terminal = true;
      terminalStatus = string(turn.status);
      if (terminalStatus !== 'completed' || turn.error != null)
        throw new CodexCliError('codex-image-turn-failed');
      resolveTerminal();
    }
  };
  const unsubscribe = rpc.subscribe((frame) => {
    try {
      receive(frame);
    } catch (error) {
      stop(error);
    }
  });
  const unclose = rpc.onClose((error) => {
    if (!terminal) stop(error);
  });
  const onAbort = () => stop(input.signal.reason);
  input.signal.addEventListener('abort', onAbort, { once: true });
  try {
    await ports.assertCurrent();
    checkTime();
    const started = record(
      await rpc.request(
        'thread/start',
        {
          model: model.model,
          modelProvider,
          cwd,
          baseInstructions:
            'This is an image-only operation. Generate exactly one image for the current prompt. Do not use other tools.',
          developerInstructions:
            'Use only the native image generation tool. Do not run commands, edit files, browse, delegate, or call MCP tools.',
          approvalPolicy: 'never',
          approvalsReviewer: 'user',
          sandbox: 'read-only',
          ephemeral: true,
          allowProviderModelFallback: false,
          dynamicTools: [],
          config: { 'features.image_generation': true },
        },
        signal,
      ),
    );
    threadId = string(record(started.thread).id);
    if (
      started.model !== model.model ||
      started.modelProvider !== modelProvider ||
      record(started.thread).ephemeral !== true ||
      started.approvalPolicy !== 'never' ||
      record(started.sandbox).type !== 'readOnly' ||
      record(started.sandbox).networkAccess !== false ||
      !ports.samePath(string(started.cwd), cwd)
    )
      throw new CodexCliError('codex-image-thread-policy-mismatch');
    await ports.qualifyThread(threadId);
    // This is the final awaited native-source check before the actual model I/O.
    await ports.assertCurrent();
    checkTime();
    if (failure !== undefined) throw failure;
    dispatched = true;
    const ack = record(
      await rpc.request(
        'turn/start',
        { threadId, input: [{ type: 'text', text: prompt }] },
        signal,
      ),
    );
    bindTurn(record(ack.turn).id);
    await done;
    await receipts;
    try {
      await ports.closeTransport?.();
    } catch {
      throw new CodexCliError('codex-image-owned-close-failed');
    }
    await receipts;
    if (failure !== undefined) throw failure;
    if (receiptFailure !== undefined) throw receiptFailure;
    await ports.assertCurrent();
    checkTime();
    if (!images.length) throw new CodexCliError('codex-image-no-artifact');
    if (!rounds.size) observeRound(`${threadId}:${turnId}:completed`);
    return {
      state: 'completed',
      images,
      ...(usage.snapshot() ? { usage: usage.snapshot() } : {}),
      usageComplete: terminalStatus === 'completed' && usage.snapshot()?.totalTokens !== undefined,
    };
  } catch (error) {
    if (!dispatched) throw error;
    if (threadId && turnId && !terminal) {
      try {
        await rpc.request('turn/interrupt', { threadId, turnId });
      } catch {
        /* Failed interrupt does not prove remote cancellation; outcome stays unknown. */
      }
    }
    await receipts;
    try {
      await ports.closeTransport?.();
    } catch {
      /* Preserve the first failure and its unknown outcome through owned close. */
    }
    await receipts;
    return {
      state: 'unknown',
      images,
      ...(usage.snapshot() ? { usage: usage.snapshot() } : {}),
      usageComplete: false,
      error:
        error instanceof CodexCliError
          ? error.code
          : input.signal.aborted
            ? 'codex-image-cancelled'
            : 'codex-image-transport-failed',
    };
  } finally {
    input.signal.removeEventListener('abort', onAbort);
    unsubscribe();
    unclose();
  }
}
