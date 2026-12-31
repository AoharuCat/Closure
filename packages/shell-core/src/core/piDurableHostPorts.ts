/**
 * Tier-0 plugin host port registry inverting `runtime/piDurable/**` →
 * `{atlas, characterGraph, imageStudio, graphRag, researchAuthor, ipc/toolHandlers}`
 * (blueprint §1.2 & §2.2 G4/G5).
 */
export const ATLAS_STEP_REVISION = 'closure.atlas-step';

export class AtlasSyncUnavailable extends Error {
  constructor(readonly reason: string) {
    super(`atlas-sync:${reason}`);
    this.name = 'AtlasSyncUnavailable';
  }
}

export interface AtlasHostPort {
  isAtlasNativeProducer?: (producer: unknown) => boolean;
  readAtlasOuterRow?: (tx: unknown, occurrenceKey: string) => unknown;
  readAtlasClaim?: (row: unknown) => Record<string, unknown>;
  readAtlasLink?: (evidence: unknown) => unknown;
  readAtlasInnerTerminalInTx?: (tx: unknown, producer: unknown, link: unknown) => unknown;
  readAtlasSealedRefusalInTx?: (tx: unknown, producer: unknown, row: unknown) => unknown;
  atlasExecutionResult?: (actualResult: unknown, ...args: unknown[]) => unknown;
  classifyAtlasOperationResultInTx?: (
    tx: unknown,
    producer: unknown,
    occurrenceKey: string,
    result: unknown,
  ) => unknown;
  qualifyAtlasOperationStoredState?: (...args: unknown[]) => unknown;
  qualifyAtlasStoredOccurrenceInTx?: (...args: unknown[]) => unknown;
  installAtlasNativeHost?: (...args: unknown[]) => unknown;
  createAtlasSyncReview?: (...args: unknown[]) => unknown;
  [key: string]: unknown;
}

export interface CharacterGraphHostPort {
  installCharacterGraphNativeHost?: (...args: unknown[]) => unknown;
}

export interface ImageOperationHostPort {
  installImageOperationProject?: (...args: unknown[]) => unknown;
}

export interface SdkNwmHostCallbacksPort {
  createSdkNwmHostCallbacks?: (...args: unknown[]) => unknown;
}

export interface MediaCraftAnalysisPort {
  stageMediaCraftCandidatesForReview?: (...args: unknown[]) => Promise<unknown> | unknown;
  captureCraftMediaSourceGuard?: (...args: unknown[]) => unknown;
  videoCraftEvidence?: (...args: unknown[]) => unknown;
  webCraftEvidence?: (...args: unknown[]) => unknown;
}

export interface WorldEventsWritePort {
  writeWorldEventsHandler?: (...args: unknown[]) => Promise<unknown> | unknown;
}

export interface SettingMdApplyPort {
  applyAndPersistSettingMd?: (...args: unknown[]) => Promise<unknown> | unknown;
}

export interface AuthorProfileScopePort {
  qualifyAuthorProfileTarget?: (...args: unknown[]) => unknown;
  captureAuthorProfileTarget?: () => unknown;
}

export interface PiDurableHostPorts {
  atlas?: AtlasHostPort;
  characterGraph?: CharacterGraphHostPort;
  imageOperation?: ImageOperationHostPort;
  sdkNwmHostCallbacks?: SdkNwmHostCallbacksPort;
  mediaCraftAnalysis?: MediaCraftAnalysisPort;
  worldEventsWrite?: WorldEventsWritePort;
  settingMdApply?: SettingMdApplyPort;
  authorProfileScope?: AuthorProfileScopePort;
  isReadonlyToolCall?: (toolId: string, params?: unknown) => boolean;
}

const SYM = Symbol.for('closure.piDurableHostPorts');

function getStore(): PiDurableHostPorts {
  const g = globalThis as Record<symbol, unknown>;
  let store = g[SYM] as PiDurableHostPorts | undefined;
  if (!store) {
    store = {};
    g[SYM] = store;
  }
  return store;
}

export function registerPiDurableHostPorts(partial: Partial<PiDurableHostPorts>): void {
  const store = getStore();
  if (partial.atlas !== undefined) store.atlas = { ...store.atlas, ...partial.atlas };
  if (partial.characterGraph !== undefined)
    store.characterGraph = { ...store.characterGraph, ...partial.characterGraph };
  if (partial.imageOperation !== undefined)
    store.imageOperation = { ...store.imageOperation, ...partial.imageOperation };
  if (partial.sdkNwmHostCallbacks !== undefined)
    store.sdkNwmHostCallbacks = { ...store.sdkNwmHostCallbacks, ...partial.sdkNwmHostCallbacks };
  if (partial.mediaCraftAnalysis !== undefined)
    store.mediaCraftAnalysis = { ...store.mediaCraftAnalysis, ...partial.mediaCraftAnalysis };
  if (partial.worldEventsWrite !== undefined)
    store.worldEventsWrite = { ...store.worldEventsWrite, ...partial.worldEventsWrite };
  if (partial.settingMdApply !== undefined)
    store.settingMdApply = { ...store.settingMdApply, ...partial.settingMdApply };
  if (partial.authorProfileScope !== undefined)
    store.authorProfileScope = { ...store.authorProfileScope, ...partial.authorProfileScope };
  if (partial.isReadonlyToolCall !== undefined)
    store.isReadonlyToolCall = partial.isReadonlyToolCall;
}

export function getPiDurableHostPorts(): Readonly<PiDurableHostPorts> {
  return getStore();
}

export function requireAtlasHostPort(): AtlasHostPort {
  const port = getStore().atlas;
  if (!port) throw new Error('core-port-unregistered:piDurableHostPorts.atlas');
  return port;
}

export function resetPiDurableHostPortsForTest(): void {
  delete (globalThis as Record<symbol, unknown>)[SYM];
}
