/**
 * Tier-0 DI port registry inverting all non-leaf `db/**` → `{runtime, ipc, research, narrativeTime}`
 * calls (blueprint §1.4 & §2.2 G1).
 *
 * Security/authority-critical ports (`assertNativeChapterSourceCurrent`,
 * `assertCraftMediaEvidenceCurrent`, `qualifyNativeArcEnvelope`) are strictly
 * Fail-Closed: invoking them without a registered provider throws
 * `Error('core-port-unregistered:<name>')`.
 */
export interface GlobalMaterialPublicationPort {
  readGlobalMaterialPublication?: (...args: unknown[]) => unknown;
  publishGlobalMaterial?: (...args: unknown[]) => unknown;
  publicationRowIsAfter?: (original: unknown, json: string | null) => boolean;
  materialMaintenanceKey?: (material: unknown) => string;
  materialMaintenanceRowKey?: (json: string | null) => string | undefined;
  materialMaintenanceMatches?: (material: unknown, json: string | null) => boolean;
  materialProjectionMatches?: (material: unknown, json: string | null) => boolean;
  [key: string]: unknown;
}

export interface GlobalMaterialLocalOutcomePort {
  assertLocalFailureSource?: (...args: unknown[]) => unknown;
  isKnownLocalFailureReason?: (reason: unknown) => boolean;
  localFailureProjection?: (...args: unknown[]) => unknown;
  observeLocalMaterialSource?: (...args: unknown[]) => unknown;
}

export interface MaterialIngestPort {
  ingestMaterial?: (...args: unknown[]) => Promise<unknown>;
  createMaterialNativeOperation?: (...args: unknown[]) => unknown;
}

export interface LocalMaterialParserPort {
  parseLocalMaterialToMarkdown?: (...args: unknown[]) => Promise<unknown>;
}

export interface CraftMediaEvidencePort {
  assertCraftMediaEvidenceCurrent?: (...args: unknown[]) => Promise<unknown> | unknown;
  captureCraftMediaSourceGuard?: (...args: unknown[]) => unknown;
}

export interface MentionQualificationNativePort {
  readNativeMentionByteAssemblyDetached?: (...args: unknown[]) => unknown;
  readNativeChapterAcceptedInputDetached?: (...args: unknown[]) => unknown;
}

export interface LocalMediaRuntimePort {
  createLocalMediaRuntime?: (...args: unknown[]) => unknown;
  LocalMediaRuntimeCtor?: new (...args: never[]) => unknown;
}

export interface PackageBOrdinalDomainsPort {
  readPackageBOrdinalDomainRegistrations?: (...args: unknown[]) => unknown;
}

export interface DbRuntimePorts {
  assertNativeChapterSourceCurrent?: (projectPath: string) => Promise<unknown>;
  qualifyNativeArcEnvelope?: (...args: unknown[]) => unknown;
  globalMaterialPublication?: GlobalMaterialPublicationPort;
  globalMaterialLocalOutcome?: GlobalMaterialLocalOutcomePort;
  materialIngest?: MaterialIngestPort;
  localMaterialParser?: LocalMaterialParserPort;
  craftMediaEvidence?: CraftMediaEvidencePort;
  mentionQualificationNative?: MentionQualificationNativePort;
  localMediaRuntime?: LocalMediaRuntimePort;
  packageBOrdinalDomains?: PackageBOrdinalDomainsPort;
}

const SYM = Symbol.for('closure.dbRuntimePorts');

function getStore(): DbRuntimePorts {
  const g = globalThis as Record<symbol, unknown>;
  let store = g[SYM] as DbRuntimePorts | undefined;
  if (!store) {
    store = {};
    g[SYM] = store;
  }
  return store;
}

export function registerDbRuntimePorts(partial: Partial<DbRuntimePorts>): void {
  const store = getStore();
  if (partial.assertNativeChapterSourceCurrent !== undefined)
    store.assertNativeChapterSourceCurrent = partial.assertNativeChapterSourceCurrent;
  if (partial.qualifyNativeArcEnvelope !== undefined)
    store.qualifyNativeArcEnvelope = partial.qualifyNativeArcEnvelope;
  if (partial.globalMaterialPublication !== undefined)
    store.globalMaterialPublication = {
      ...store.globalMaterialPublication,
      ...partial.globalMaterialPublication,
    };
  if (partial.globalMaterialLocalOutcome !== undefined)
    store.globalMaterialLocalOutcome = {
      ...store.globalMaterialLocalOutcome,
      ...partial.globalMaterialLocalOutcome,
    };
  if (partial.materialIngest !== undefined)
    store.materialIngest = { ...store.materialIngest, ...partial.materialIngest };
  if (partial.localMaterialParser !== undefined)
    store.localMaterialParser = { ...store.localMaterialParser, ...partial.localMaterialParser };
  if (partial.craftMediaEvidence !== undefined)
    store.craftMediaEvidence = { ...store.craftMediaEvidence, ...partial.craftMediaEvidence };
  if (partial.mentionQualificationNative !== undefined)
    store.mentionQualificationNative = {
      ...store.mentionQualificationNative,
      ...partial.mentionQualificationNative,
    };
  if (partial.localMediaRuntime !== undefined)
    store.localMediaRuntime = { ...store.localMediaRuntime, ...partial.localMediaRuntime };
  if (partial.packageBOrdinalDomains !== undefined)
    store.packageBOrdinalDomains = {
      ...store.packageBOrdinalDomains,
      ...partial.packageBOrdinalDomains,
    };
}

export function getDbRuntimePorts(): Readonly<DbRuntimePorts> {
  return getStore();
}

/** Fail-Closed authority check for `assertNativeChapterSourceCurrent`. */
export async function assertNativeChapterSourceCurrentViaPort(
  projectPath: string,
): Promise<unknown> {
  const fn = getStore().assertNativeChapterSourceCurrent;
  if (typeof fn !== 'function') {
    throw new Error('core-port-unregistered:dbRuntimePorts.assertNativeChapterSourceCurrent');
  }
  return fn(projectPath);
}

/** Fail-Closed envelope qualification for `qualifyNativeArcEnvelope`. */
export function qualifyNativeArcEnvelopeViaPort(...args: unknown[]): unknown {
  const fn = getStore().qualifyNativeArcEnvelope;
  if (typeof fn !== 'function') {
    throw new Error('core-port-unregistered:dbRuntimePorts.qualifyNativeArcEnvelope');
  }
  return fn(...args);
}

/** Fail-Closed craft media evidence guard. */
export async function assertCraftMediaEvidenceCurrentViaPort(...args: unknown[]): Promise<unknown> {
  const fn = getStore().craftMediaEvidence?.assertCraftMediaEvidenceCurrent;
  if (typeof fn !== 'function') {
    throw new Error(
      'core-port-unregistered:dbRuntimePorts.craftMediaEvidence.assertCraftMediaEvidenceCurrent',
    );
  }
  return fn(...args);
}

export function resetDbRuntimePortsForTest(): void {
  delete (globalThis as Record<symbol, unknown>)[SYM];
}

function requireDbPortFn<T extends (...args: never[]) => unknown>(fn: unknown, name: string): T {
  if (typeof fn !== 'function') {
    throw new Error(`core-port-unregistered:dbRuntimePorts.${name}`);
  }
  return fn as T;
}

export function assertLocalFailureSourceViaPort(root: string, outcome: unknown): void {
  requireDbPortFn<(root: string, outcome: unknown) => void>(
    getStore().globalMaterialLocalOutcome?.assertLocalFailureSource,
    'globalMaterialLocalOutcome.assertLocalFailureSource',
  )(root, outcome);
}

export function isKnownLocalFailureReasonViaPort(reason: unknown): boolean {
  return requireDbPortFn<(reason: unknown) => boolean>(
    getStore().globalMaterialLocalOutcome?.isKnownLocalFailureReason,
    'globalMaterialLocalOutcome.isKnownLocalFailureReason',
  )(reason);
}

export function localFailureProjectionViaPort<T = unknown>(root: string, outcome: unknown): T {
  return requireDbPortFn<(root: string, outcome: unknown) => T>(
    getStore().globalMaterialLocalOutcome?.localFailureProjection,
    'globalMaterialLocalOutcome.localFailureProjection',
  )(root, outcome);
}

export function observeLocalMaterialSourceViaPort<T = unknown>(root: string, rel: string): T {
  return requireDbPortFn<(root: string, rel: string) => T>(
    getStore().globalMaterialLocalOutcome?.observeLocalMaterialSource,
    'globalMaterialLocalOutcome.observeLocalMaterialSource',
  )(root, rel);
}

export function materialMaintenanceKeyViaPort(material: unknown): string {
  return requireDbPortFn<(material: unknown) => string>(
    getStore().globalMaterialPublication?.materialMaintenanceKey,
    'globalMaterialPublication.materialMaintenanceKey',
  )(material);
}

export function materialMaintenanceRowKeyViaPort(json: string | null): string | undefined {
  return requireDbPortFn<(json: string | null) => string | undefined>(
    getStore().globalMaterialPublication?.materialMaintenanceRowKey,
    'globalMaterialPublication.materialMaintenanceRowKey',
  )(json);
}

export function materialMaintenanceMatchesViaPort(material: unknown, json: string | null): boolean {
  return requireDbPortFn<(material: unknown, json: string | null) => boolean>(
    getStore().globalMaterialPublication?.materialMaintenanceMatches,
    'globalMaterialPublication.materialMaintenanceMatches',
  )(material, json);
}

export function materialProjectionMatchesViaPort(material: unknown, json: string | null): boolean {
  return requireDbPortFn<(material: unknown, json: string | null) => boolean>(
    getStore().globalMaterialPublication?.materialProjectionMatches,
    'globalMaterialPublication.materialProjectionMatches',
  )(material, json);
}

export function publicationRowIsAfterViaPort(original: unknown, json: string | null): boolean {
  return requireDbPortFn<(original: unknown, json: string | null) => boolean>(
    getStore().globalMaterialPublication?.publicationRowIsAfter,
    'globalMaterialPublication.publicationRowIsAfter',
  )(original, json);
}

export function readGlobalMaterialPublicationViaPort<T = unknown>(
  materialId: string,
  derivedFile: string,
  materialsRoot: string,
): T {
  return requireDbPortFn<(a: string, b: string, c: string) => T>(
    getStore().globalMaterialPublication?.readGlobalMaterialPublication,
    'globalMaterialPublication.readGlobalMaterialPublication',
  )(materialId, derivedFile, materialsRoot);
}

export function parseLocalMaterialToMarkdownViaPort<T = unknown>(...args: unknown[]): Promise<T> {
  return requireDbPortFn<(...a: unknown[]) => Promise<T>>(
    getStore().localMaterialParser?.parseLocalMaterialToMarkdown,
    'localMaterialParser.parseLocalMaterialToMarkdown',
  )(...args);
}

export function ingestMaterialViaPort<T = unknown>(...args: unknown[]): Promise<T> {
  return requireDbPortFn<(...a: unknown[]) => Promise<T>>(
    getStore().materialIngest?.ingestMaterial,
    'materialIngest.ingestMaterial',
  )(...args);
}

export function createMaterialNativeOperationViaPort<T = unknown>(input: unknown): T {
  return requireDbPortFn<(input: unknown) => T>(
    getStore().materialIngest?.createMaterialNativeOperation,
    'materialIngest.createMaterialNativeOperation',
  )(input);
}

export function createLocalMediaRuntimeViaPort<T = unknown>(options: unknown): T {
  const port = getStore().localMediaRuntime;
  if (typeof port?.createLocalMediaRuntime === 'function') {
    return port.createLocalMediaRuntime(options) as T;
  }
  if (typeof port?.LocalMediaRuntimeCtor === 'function') {
    return new (port.LocalMediaRuntimeCtor as new (opts: unknown) => T)(options);
  }
  throw new Error('core-port-unregistered:dbRuntimePorts.localMediaRuntime');
}

export function assertCraftMediaEvidenceCurrentSyncViaPort(...args: unknown[]): void {
  requireDbPortFn<(...a: unknown[]) => unknown>(
    getStore().craftMediaEvidence?.assertCraftMediaEvidenceCurrent,
    'craftMediaEvidence.assertCraftMediaEvidenceCurrent',
  )(...args);
}

export async function captureCraftMediaSourceGuardViaPort<T = unknown>(
  ...args: unknown[]
): Promise<T> {
  return (await requireDbPortFn<(...a: unknown[]) => Promise<T> | T>(
    getStore().craftMediaEvidence?.captureCraftMediaSourceGuard,
    'craftMediaEvidence.captureCraftMediaSourceGuard',
  )(...args)) as T;
}

export function readNativeChapterAcceptedInputDetachedViaPort<T = unknown>(operation: unknown): T {
  return requireDbPortFn<(operation: unknown) => T>(
    getStore().mentionQualificationNative?.readNativeChapterAcceptedInputDetached,
    'mentionQualificationNative.readNativeChapterAcceptedInputDetached',
  )(operation);
}

export function readNativeMentionByteAssemblyDetachedViaPort<T = unknown>(...args: unknown[]): T {
  return requireDbPortFn<(...a: unknown[]) => T>(
    getStore().mentionQualificationNative?.readNativeMentionByteAssemblyDetached,
    'mentionQualificationNative.readNativeMentionByteAssemblyDetached',
  )(...args);
}

export function readPackageBOrdinalDomainRegistrationsViaPort<T = unknown>(
  projectDir: string,
  signal: AbortSignal,
): T {
  return requireDbPortFn<(projectDir: string, signal: AbortSignal) => T>(
    getStore().packageBOrdinalDomains?.readPackageBOrdinalDomainRegistrations,
    'packageBOrdinalDomains.readPackageBOrdinalDomainRegistrations',
  )(projectDir, signal);
}
