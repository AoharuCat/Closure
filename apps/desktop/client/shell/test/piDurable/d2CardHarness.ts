// Shared fixture harness for consolidated d2CardAndChildLanes.test.ts (D2 card runs, task binding, child lanes).
import { mkdtempSync, rmSync } from 'node:fs';
import '../../main/ipc/modelGatewayIpc';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  GenerationMessage,
  GenerateTextPayload,
  PiNativeCardRunRecord,
  PiNativeCardRunResult,
  PiNativeToolExecute,
  PiNativeTurnEvent,
} from '@closure/shared-contracts';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchFn,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { finiteHttpModelResolver } from './finiteModelResolver';

export interface DeferredVoid {
  readonly promise: Promise<void>;
  readonly resolve: (value: void) => void;
}

export function deferredVoid(): DeferredVoid {
  let resolve!: (value: void) => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function rmBestEffort(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows EPERM: best-effort cleanup.
  }
}

export function makeTempDirFactory(dirs: string[]) {
  return (prefix: string): string => {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
}

export function raceAbort(
  pending: Promise<void>,
  signal: AbortSignal | undefined,
  label: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(new Error(`${label}: dispatch aborted by runtime signal`));
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };
    if (signal?.aborted === true) {
      reject(new Error(`${label}: dispatch aborted by runtime signal`));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    pending.then(
      () => {
        cleanup();
        resolve();
      },
      (error: unknown) => {
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export function lastUserText(messages: readonly GenerationMessage[]): string {
  let last = '';
  for (const message of messages) {
    if (message.role === 'user' && typeof message.content === 'string') last = message.content;
  }
  return last;
}

export function transcriptText(messages: readonly GenerationMessage[]): string {
  return messages
    .map((message) =>
      typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
    )
    .join('\n');
}

export function markerOf(text: string): string | undefined {
  return /\[(cmd-[a-z0-9-]+)\]/.exec(text)?.[1];
}

export const answerFor = (marker: string): string => `model-answer:${marker}`;

export interface SlowGate {
  readonly entered: Promise<void>;
  release(): void;
}

export interface CardDispatchObservation {
  readonly payload: GenerateTextPayload;
  readonly lastUser: string;
  readonly transcript: string;
}

export interface CardScript {
  readonly dispatch: GatewayDispatchFn;
  readonly calls: CardDispatchObservation[];
  gateFor(marker: string): SlowGate;
}

export function makeCardScript(
  label: string,
  stubUsage?: { promptTokens: number; completionTokens: number; totalTokens: number },
): CardScript {
  const calls: CardDispatchObservation[] = [];
  const gates = new Map<string, { entered: DeferredVoid; done: DeferredVoid }>();
  const dispatch: GatewayDispatchFn = async (call) => {
    await delay(25);
    const messages = call.payload.request.messages;
    const lastUser = lastUserText(messages);
    calls.push({ payload: call.payload, lastUser, transcript: transcriptText(messages) });
    const marker = markerOf(lastUser);
    const gate = marker !== undefined ? gates.get(marker) : undefined;
    if (gate !== undefined) {
      gate.entered.resolve();
      await raceAbort(gate.done.promise, call.signal, label);
    }
    return {
      model: call.payload.request.model,
      text: marker === undefined ? 'model-answer:unmarked' : answerFor(marker),
      finishReason: 'stop' as const,
      ...(stubUsage ? { usage: { ...stubUsage } } : {}),
    };
  };
  return {
    dispatch,
    calls,
    gateFor: (marker) => {
      const gate = { entered: deferredVoid(), done: deferredVoid() };
      gates.set(marker, gate);
      return { entered: gate.entered.promise, release: () => gate.done.resolve() };
    },
  };
}

export interface RunCardInput {
  readonly commandId: string;
  readonly content: string;
  readonly inputRevision: number;
  readonly cardId?: string;
  readonly budgetLineage?: string;
  readonly onEvent?: (event: PiNativeTurnEvent) => void;
}

export interface CardEnv {
  readonly host: ClosureDialogueHost;
  readonly projectPath: string;
  readonly script: CardScript;
  runCard(input: RunCardInput): Promise<PiNativeCardRunResult>;
}

export async function withCardHost(
  options: {
    prefix: string;
    modelRef: { keyId: string; modelId: string };
    defaultCardId: string;
    defaultBudgetLineage: string;
    label: string;
    cleanupDirs: string[];
    unusedExecute: PiNativeToolExecute;
    stubUsage?: { promptTokens: number; completionTokens: number; totalTokens: number };
  },
  fn: (env: CardEnv) => Promise<void>,
): Promise<void> {
  const projectPath = mkdtempSync(path.join(tmpdir(), options.prefix));
  options.cleanupDirs.push(projectPath);
  const script = makeCardScript(options.label, options.stubUsage);
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([options.modelRef]),
    projectPath,
    gateway: createGatewayModels({ gatewayDispatch: script.dispatch }),
  });
  try {
    await fn({
      host,
      projectPath,
      script,
      runCard: (input) =>
        host.ports.runNativeCard(
          {
            cardId: input.cardId ?? options.defaultCardId,
            projectPath,
            commandId: input.commandId,
            content: input.content,
            inputRevision: input.inputRevision,
            tools: [],
            modelRef: options.modelRef,
            permissionMode: 'write',
            budgetLineage: input.budgetLineage ?? options.defaultBudgetLineage,
            abort: new AbortController().signal,
            ...(input.onEvent !== undefined ? { onEvent: input.onEvent } : {}),
          },
          options.unusedExecute,
        ),
    });
  } finally {
    await host.close();
  }
}

export function requireCompletedCard(result: PiNativeCardRunResult): {
  run: PiNativeCardRunRecord;
  content: string;
} {
  if (result.status !== 'completed') {
    throw new Error(`expected completed card run, got: ${JSON.stringify(result)}`);
  }
  return result;
}

export function requireAbortedCard(result: PiNativeCardRunResult): { run: PiNativeCardRunRecord } {
  if (result.status !== 'aborted') {
    throw new Error(`expected aborted card run, got: ${JSON.stringify(result)}`);
  }
  return result;
}

export function requireErrorCard(result: PiNativeCardRunResult): {
  run: PiNativeCardRunRecord;
  error: string;
} {
  if (result.status !== 'error') {
    throw new Error(`expected error card run, got: ${JSON.stringify(result)}`);
  }
  return result;
}
