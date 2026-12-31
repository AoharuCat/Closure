/**
 * Tier-0 DI port registry inverting `db/`, `narrativeTime/`, `research/`, and
 * `runtime/piDurable/nativeEnhancedChapter.ts` → `runtime/piDurable/dialogueHost*`.
 */
export const DEFAULT_NATIVE_DIALOGUE_ACTOR = 'desktop-main';

export interface NativeOriginalRequestBookendPortInput {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly originalRequestId: string;
  readonly actor?: string;
  readonly toolOccurrence?: unknown;
}

export interface NativeDialogueCorePorts {
  readNativeDialoguePorts?: (projectPath: string) => unknown;
  captureNativeOriginalRequestBookendForProject?: (
    input: NativeOriginalRequestBookendPortInput,
  ) => Promise<unknown>;
  captureResearchToolParentForProject?: (...args: unknown[]) => Promise<unknown>;
  readNativeToolImageDeliveryForProject?: (...args: unknown[]) => Promise<unknown>;
  projectNativeManualChapterInTx?: (tx: unknown, ...args: unknown[]) => unknown;
  readNativeManualChapterLandingInTx?: (tx: unknown, ...args: unknown[]) => unknown;
  sourceUpdateOperation?: (...args: unknown[]) => unknown;
  readNativeSourceUpdateOperationUsageDetached?: (...args: unknown[]) => unknown;
  readNativeSourceUpdateAxisCompletionsDetached?: (...args: unknown[]) => unknown;
  readNativeMentionByteAssemblyDetached?: (...args: unknown[]) => unknown;
  readNativeChapterAcceptedInputDetached?: (...args: unknown[]) => unknown;
  readNativeOperationSourceRevisions?: (input: unknown) => Promise<Record<string, string>>;
  readNativeChapterCheckpoint?: (input: unknown) => Promise<
    | {
        operation?: unknown;
        snapshot?: unknown;
      }
    | undefined
  >;
}

const SYM = Symbol.for('closure.nativeDialoguePorts');

function getStore(): NativeDialogueCorePorts {
  const g = globalThis as Record<symbol, unknown>;
  let store = g[SYM] as NativeDialogueCorePorts | undefined;
  if (!store) {
    store = {};
    g[SYM] = store;
  }
  return store;
}

export function registerNativeDialoguePorts(partial: Partial<NativeDialogueCorePorts>): void {
  const store = getStore();
  Object.assign(store, partial);
}

export function getNativeDialoguePorts(): Readonly<NativeDialogueCorePorts> {
  return getStore();
}

export function requireNativeDialoguePort<K extends keyof NativeDialogueCorePorts>(
  name: K,
): NonNullable<NativeDialogueCorePorts[K]> {
  const fn = getStore()[name];
  if (typeof fn !== 'function') {
    throw new Error(`core-port-unregistered:nativeDialoguePorts.${String(name)}`);
  }
  return fn as NonNullable<NativeDialogueCorePorts[K]>;
}

export function captureNativeOriginalRequestBookendForProject(
  input: NativeOriginalRequestBookendPortInput,
): Promise<unknown> {
  return requireNativeDialoguePort('captureNativeOriginalRequestBookendForProject')(input);
}

export function captureResearchToolParentForProject(...args: unknown[]): Promise<unknown> {
  return requireNativeDialoguePort('captureResearchToolParentForProject')(...args);
}

export function readNativeToolImageDeliveryForProject(...args: unknown[]): Promise<unknown> {
  return requireNativeDialoguePort('readNativeToolImageDeliveryForProject')(...args);
}

export function projectNativeManualChapterInTx(tx: unknown, ...args: unknown[]): unknown {
  return requireNativeDialoguePort('projectNativeManualChapterInTx')(tx, ...args);
}

export function readNativeManualChapterLandingInTx(tx: unknown, ...args: unknown[]): unknown {
  return requireNativeDialoguePort('readNativeManualChapterLandingInTx')(tx, ...args);
}

export function sourceUpdateOperation(...args: unknown[]): unknown {
  return requireNativeDialoguePort('sourceUpdateOperation')(...args);
}

export function resetNativeDialoguePortsForTest(): void {
  delete (globalThis as Record<symbol, unknown>)[SYM];
}
