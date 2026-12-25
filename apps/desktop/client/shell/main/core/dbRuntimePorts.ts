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
