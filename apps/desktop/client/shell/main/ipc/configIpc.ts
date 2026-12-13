import {
  onboardingProgressSchema,
  apiKeyEntrySchema,
  enhancedGenerationConfigSchema,
  enhancedGenerationConfigIssues,
  decisionRoutingConfigSchema,
  decisionRoutingConfigIssues,
  decisionConnectionSchema,
  providerTagSchema,
  pricingSchema,
  isCliProtocol,
  isGoogleProtocol,
  googleConnectionSchema,
  googleCredentialSelectionSchema,
} from '@closure/shared-contracts';
import { app, type IpcMainInvokeEvent } from 'electron';
import { showOpenDialogForEvent } from '../platform/macosDialog';
import {
  IMPORTABLE_FONT_EXTENSIONS,
  importFontFilesToDir,
  listImportedFontsFromDir,
  listSystemFonts,
  normalizeWallpaperFileName,
} from '../platform/systemFonts';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { resolveClosureConfigDir } from '../bootstrap/closureUserDirs';
import type {
  ApiKeyEntry,
  ImportedFont,
  ModelCapability,
  ModelConfig,
  ModelProtocol,
  ModelRef,
  ResearchNetConfig,
  ResearchNetConfigView,
  SlotAssignment,
  SlotFallbackEntry,
  TaskModelSlot,
  TaskPresetMutationResult,
  TaskPresetSummary,
  UserPreferencesConfig,
} from '@closure/shared-contracts';
import {
  parseFlatYaml,
  stringifyFlatYaml,
  embeddingBackendSchema,
  modelConfigSaveSchema,
  taskModelSlotSchema,
  taskModelRecordSchema,
  slotAssignmentSchema,
  taskModelPoolNameSchema,
  taskPresetNameSchema,
  DEFAULT_USER_PREFERENCES,
  DEFAULT_RESEARCH_NET_CONFIG,
  researchNetConfigSchema,
  resolveModelInfo,
  THINKING_PROFILES,
  clampInterfaceScale,
  clampUsageRetentionDays,
  BLOCKED_CUSTOM_HEADER_NAMES,
  MODEL_DEFAULT_RANGES,
  MODEL_PRICING_RANGE,
  KEY_TIMEOUT_SECONDS_RANGE,
  customHeaderNameSchema,
  customHeaderValueSchema,
  flatQuoted,
  ANIMATION_EFFECTS_DEFAULT,
  SHOW_PORTRAITS_DEFAULT,
  SHOW_TRAY_ICON_DEFAULT,
  TRANSPARENCY_EFFECTS_DEFAULT,
  AGY_ACP_QUOTA_SAVER_DEFAULT,
  AGY_ACP_CONSERVATIVE_CONCURRENCY_DEFAULT,
  isValidCloseBehavior,
  normalizeBooleanPreference,
  normalizeCloseBehavior,
  normalizeStreamTextEffect,
  normalizeThemePalette,
  normalizeWindowMaterialPreference,
  type FlatConfigValue,
} from '@closure/shared-contracts';
import { notifyAgyAcpQuotaPolicyChanged } from '../runtime/cliBridge/antigravityAcpQuotaPolicy';
import {
  readCustomThemeFromFlatYaml,
  shouldDropRetainedCustomThemeKey,
  writeCustomThemeToFlatYaml,
} from './configCustomThemeHelper';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { getLogger } from '../logger';
import {
  StrictSecretVaultError,
  decryptSecret,
  encryptSecret,
  getOsEncryptionDiagnostics,
  isLegacyElectronSafeStorageBase64,
  isStrongOsEncryptionAvailable,
  isVersionedVaultCiphertext,
  readVaultFileSync,
  sessionEphemeralSecrets,
  writeVaultFileSync,
} from '../security/strictSecretVault';
import { registerGuardedIpc } from '../security/guardedIpc';
import { applyApplicationMenu } from '../appMenu';
import {
  applyNativeThemeSource,
  applyWindowMaterialFromPrefs,
  resolveNativeThemeSource,
  resolveOpaqueBackgroundForPrefs,
  resolveWindowFromSender,
} from '../windowMaterialRuntime';
import {
  MAX_WALLPAPER_FILE_BYTES,
  WALLPAPER_EXTENSIONS,
  decodeWallpaperClosureFileUrl,
  encodeWallpaperClosureFileUrl,
  sanitizeWallpaperUrl,
} from '../wallpaperUrl';
import { DEFAULT_LOOPBACK_PROXY_BYPASS, buildChromiumProxyBypassRules } from '../net/proxyRules';
import {
  applyResearchProxyAt,
  readResearchNetConfigAt,
  readResearchNetConfigForViewAt,
  readStoredProxyPasswordAt,
  writeResearchNetConfigAt,
} from '../net/researchNetStore';
import { isEmbeddingSweepInflight, runWithEmbeddingSweepGate } from '../db/embeddingSweepGate';
import { allowReadableStaticRoot } from './pathGuard';
import {
  expandLinuxCaseInsensitiveFilters,
  resolveLinuxGcloudDefaultPath,
} from './linuxDialogFilters';
import type { SavedCodexConnection } from '../runtime/cliBridge/codex/dedicatedLogin';
import type {
  CodexConfigPublication,
  CodexConfigPublisher,
  CodexPublicationSelection,
  CodexPublicationState,
} from '../runtime/cliBridge/codex/dedicatedPublication';
import { CodexConfigNotPublishedError } from '../runtime/cliBridge/codex/dedicatedPublication';

const DEFAULT_MODEL_CONFIG: ModelConfig = { keys: [] };

let modelDirOverride: string | null = null;

export function _setModelConfigDirForTest(dir: string | null) {
  modelDirOverride = dir;
  taskModelsCache = undefined;
  invalidateModelConfigCache();
}

/**
 * Model-config dir (default `~/.orison/model`). Exported for sibling sidecar
 * modules (research/searchConfig.ts `search-config.yaml`) so ALL sidecars share
 * one dir resolution — no second copy of the path to drift.
 */
export function getModelDir(): string {
  return modelDirOverride ?? path.join(resolveClosureConfigDir(), 'model');
}

function getKeysDir(): string {
  return path.join(getModelDir(), 'keys');
}

function getUserPreferencesPath(): string {
  return path.join(resolveClosureConfigDir(), 'user', 'preferences.yaml');
}

const MODEL_KEY_EPHEMERAL_NAMESPACE = 'model-key';

/**
 * Strict Fail-Closed secret encryption via unified StrictSecretVault.
 * Never degrades to plaintext on disk when OS keyring encryption is unavailable
 * or when Linux falls back to weak `basic_text` / `unknown` backends.
 */
export function encrypt(value: string): string {
  if (!value) return '';
  return encryptSecret(value);
}

/** Whether strong OS-level secret encryption is available (rejects Linux basic_text/unknown). */
export function isApiKeyEncryptionAvailable(): boolean {
  return isStrongOsEncryptionAvailable();
}

/** Diagnostic details for OS keyring availability (for explicit session-only UI prompts). */
export function getApiKeyEncryptionDiagnostics() {
  return getOsEncryptionDiagnostics();
}

/** Explicit session-only RAM secret storage when OS keyring is unavailable (never written to disk). */
export function setEphemeralModelApiKey(keyId: string, apiKey: string): void {
  sessionEphemeralSecrets.set(MODEL_KEY_EPHEMERAL_NAMESPACE, keyId, apiKey);
  invalidateModelConfigCache();
}

export function getEphemeralModelApiKey(keyId: string): string | undefined {
  return sessionEphemeralSecrets.get(MODEL_KEY_EPHEMERAL_NAMESPACE, keyId);
}

export function clearEphemeralModelApiKey(keyId: string): void {
  sessionEphemeralSecrets.delete(MODEL_KEY_EPHEMERAL_NAMESPACE, keyId);
  invalidateModelConfigCache();
}

export { StrictSecretVaultError };

import { getCachedModelConfig, invalidateModelConfigCache } from './modelConfigCache';
import { invalidateCliDiscoveryCache } from '../runtime/cliBridge/providerRegistry';
export { invalidateModelConfigCache };

export class SecretDecryptionError extends Error {
  readonly code = 'secret-decryption-failed';

  constructor() {
    super('Stored secret cannot be decrypted by this application profile.');
    this.name = 'SecretDecryptionError';
  }
}

/**
 * Decrypt a StrictSecretVault (`csv1:`) or legacy Electron safeStorage (`v10`/`v11`)
 * secret; legacy hand-edited plaintext YAML values remain readable on read-only paths.
 * Exported for sibling sidecars.
 */
export function decrypt(value: string): string {
  if (!value) return '';
  try {
    return decryptSecret(value, { allowLegacyPlaintextRead: true });
  } catch (err) {
    // Preserve Fail-Closed OS keyring availability / weak-Linux-backend errors
    // (`VAULT_WEAK_OS_BACKEND` / `VAULT_ENCRYPTION_UNAVAILABLE`) with their
    // machine-readable prefix and remediation guidance instead of collapsing
    // them into a generic SecretDecryptionError.
    if (
      err instanceof StrictSecretVaultError &&
      (err.code === 'VAULT_WEAK_OS_BACKEND' || err.code === 'VAULT_ENCRYPTION_UNAVAILABLE')
    ) {
      throw err;
    }
    // Native/vault errors may contain credential material; expose only the typed,
    // static refusal, with no ciphertext or native error attached.
    throw new SecretDecryptionError();
  }
}

/* ── Read path ── */

/**
 * dogfood 2026-08-21（#41 追修）：读取时重算每个模型的派生字段（alias/capability）。
 * 二者都是 model-registry 的确定性输出且 UI 不可编辑——registry 修 bug 后（截断 alias
 * 「Embedding Qwen/Qwen3-Embedd」、误标 text 的 Qwen3-Reranker-8B），存量配置靠用户
 * 手动「获取模型列表」才能自愈，实际没人会做；加载即重算，全量配置零操作收敛。
 * enabled 是用户 authored 状态，原样保留。
 */
function healDerivedModelFields(keys: ApiKeyEntry[]): ApiKeyEntry[] {
  return keys.map((key) => ({
    ...key,
    models: key.models.map((m) => {
      // These image routes are explicitly configured, not inferred from a text-model name.
      if (
        key.decision ||
        m.imageApi === 'novelai' ||
        (isCliProtocol(key.protocol) && m.capability === 'image')
      )
        return m;
      const info = resolveModelInfo(m.id);
      // 09-12 agy provider：CLI 键的 alias 是 `agy models` TSV 的官方显示名（比 registry
      // 族名兜底更权威——gemini-* 全落「Gemini」×N 不可分辨），heal 只重算 capability，
      // 非空 alias 原样保留；capability 仍以 registry 为准（两形态同一推断源）。
      if (isCliProtocol(key.protocol) && m.alias.trim()) {
        return { ...m, alias: m.alias, capability: info.capability };
      }
      return { ...m, alias: info.alias, capability: info.capability };
    }),
  }));
}

function readModelConfigUncached(redactSecrets: boolean): ModelConfig {
  const enhancedGeneration = readEnhancedGeneration();
  const decisionRouting = readDecisionRouting();
  const embeddingBackend = readEmbeddingBackend();
  const embeddingModel = readEmbeddingModel();
  const { rerankModel, rerankBackend } = readRerankAssignment();
  const visionModel = readVisionModel();
  const taskModels = readTaskModelSlots();
  const pools = readTaskModelPools();
  const activePreset = readActiveTaskPreset();
  const keysDir = getKeysDir();
  if (!existsSync(keysDir)) {
    const migrated = migrateFromProfiles();
    if (migrated) {
      const healed = {
        ...migrated,
        keys: healDerivedModelFields(migrated.keys),
        embeddingBackend,
        embeddingModel,
        rerankModel,
        rerankBackend,
        visionModel,
        taskModels,
        pools,
        activePreset,
        enhancedGeneration,
        decisionRouting,
      };
      return redactSecrets ? redactModelConfig(healed) : healed;
    }
    return {
      ...DEFAULT_MODEL_CONFIG,
      embeddingBackend,
      embeddingModel,
      rerankModel,
      rerankBackend,
      visionModel,
      taskModels,
      pools,
      activePreset,
      enhancedGeneration,
      decisionRouting,
    };
  }
  const files = readdirSync(keysDir).filter((f) => f.endsWith('.yaml'));
  const keys: ApiKeyEntry[] = [];
  for (const file of files) {
    const entry = readKeyFile(path.join(keysDir, file), redactSecrets);
    if (entry) keys.push(entry);
  }
  return {
    keys: healDerivedModelFields(keys),
    embeddingBackend,
    embeddingModel,
    rerankModel,
    rerankBackend,
    visionModel,
    taskModels,
    pools,
    activePreset,
    enhancedGeneration,
    decisionRouting,
  };
}

function readModelConfig(options?: { readonly redactSecrets?: boolean }): ModelConfig {
  const redactSecrets = options?.redactSecrets === true;
  return getCachedModelConfig(redactSecrets ? 'redacted' : 'full', getModelDir(), () =>
    readModelConfigUncached(redactSecrets),
  );
}

const SENSITIVE_CUSTOM_HEADER_NAME_RE =
  /(?:^|[-_])(auth|authorization|api[-_]?key|apikey|token|secret|password|passwd|credential|cookie|private[-_]?key|access[-_]?key|client[-_]?secret)(?:$|[-_])/i;
const SENSITIVE_CUSTOM_HEADER_VALUE_RE =
  /^(?:Bearer|Basic|Token)\s+\S+|\b(?:sk-(?:proj-|ant-|or-)?[A-Za-z0-9._-]{8,}|AIza[A-Za-z0-9._-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|pst-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16}|csv1:[A-Za-z0-9+/=]{16,})/i;
export function isSensitiveCustomHeader(name: string, value = ''): boolean {
  return SENSITIVE_CUSTOM_HEADER_NAME_RE.test(name) || SENSITIVE_CUSTOM_HEADER_VALUE_RE.test(value);
}

function redactModelConfig(config: ModelConfig): ModelConfig {
  return {
    keys: config.keys.map((key) => ({
      ...key,
      apiKey: '',
      ...(key.customHeaders
        ? {
            customHeaders: Object.fromEntries(
              Object.entries(key.customHeaders).map(([n, v]) => [
                n,
                isSensitiveCustomHeader(n, v) ? '' : v,
              ]),
            ),
          }
        : {}),
    })),
    embeddingBackend: config.embeddingBackend,
    embeddingModel: config.embeddingModel,
    rerankModel: config.rerankModel,
    rerankBackend: config.rerankBackend,
    visionModel: config.visionModel,
    taskModels: config.taskModels,
    pools: config.pools,
    activePreset: config.activePreset,
    enhancedGeneration: config.enhancedGeneration,
    decisionRouting: config.decisionRouting,
  };
}

class ModelConfigContractError extends Error {}

/** A present invalid routing/decision contract must not silently turn the feature off or change transport. */
function readContractJson<T>(
  value: unknown,
  schema: { parse(value: unknown): T },
  field: string,
): T | undefined {
  if (value === undefined) return undefined;
  try {
    if (typeof value !== 'string') throw new Error('not-json');
    return schema.parse(JSON.parse(value));
  } catch {
    throw new ModelConfigContractError(`model-config-invalid:${field}`);
  }
}

function readEnhancedGeneration(): ModelConfig['enhancedGeneration'] {
  const file = path.join(getModelDir(), 'enhanced-generation.yaml');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const value = readContractJson(
    parseFlatYaml(text).enhancedGeneration,
    enhancedGenerationConfigSchema,
    'enhancedGeneration',
  );
  if (!value) throw new ModelConfigContractError('model-config-invalid:enhancedGeneration');
  return value;
}

function writeEnhancedGeneration(config: ModelConfig['enhancedGeneration']): void {
  const file = path.join(getModelDir(), 'enhanced-generation.yaml');
  if (config === undefined) {
    if (existsSync(file)) rmSync(file);
    return;
  }
  if (!existsSync(getModelDir())) mkdirSync(getModelDir(), { recursive: true });
  atomicWriteFileSync(
    file,
    stringifyFlatYaml({ enhancedGeneration: flatQuoted(JSON.stringify(config)) }),
    'utf8',
  );
}

function readDecisionRouting(): ModelConfig['decisionRouting'] {
  const file = path.join(getModelDir(), 'decision-routing.yaml');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const value = readContractJson(
    parseFlatYaml(text).decisionRouting,
    decisionRoutingConfigSchema,
    'decisionRouting',
  );
  if (!value) throw new ModelConfigContractError('model-config-invalid:decisionRouting');
  return value;
}

function writeDecisionRouting(config: ModelConfig['decisionRouting']): void {
  const file = path.join(getModelDir(), 'decision-routing.yaml');
  if (config === undefined) {
    if (existsSync(file)) rmSync(file);
    return;
  }
  if (!existsSync(getModelDir())) mkdirSync(getModelDir(), { recursive: true });
  atomicWriteFileSync(
    file,
    stringifyFlatYaml({ decisionRouting: flatQuoted(JSON.stringify(config)) }),
    'utf8',
  );
}

/* Explicit backend choice is separate from the existing remote model ref. */
function readEmbeddingBackend(): ModelConfig['embeddingBackend'] {
  let text: string;
  try {
    text = readFileSync(path.join(getModelDir(), 'embedding-backend.yaml'), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  // Existing but malformed selection is an error, never an implicit cloud switch.
  return embeddingBackendSchema.parse(parseFlatYaml(text).embeddingBackend);
}

function writeEmbeddingBackend(backend: ModelConfig['embeddingBackend']): void {
  const file = path.join(getModelDir(), 'embedding-backend.yaml');
  if (backend === undefined) {
    if (existsSync(file)) rmSync(file);
    invalidateModelConfigCache();
    return;
  }
  if (!existsSync(getModelDir())) mkdirSync(getModelDir(), { recursive: true });
  atomicWriteFileSync(file, stringifyFlatYaml({ embeddingBackend: backend }), 'utf-8');
  invalidateModelConfigCache();
}

/* ── Single-slot ModelRef YAML sidecars (embedding-model.yaml / vision-model.yaml) ── */

const EMBEDDING_MODEL_SIDECAR = 'embedding-model.yaml';
const VISION_MODEL_SIDECAR = 'vision-model.yaml';

function readSingleSlotModelRefSidecar(fileName: string): ModelRef | undefined {
  try {
    const p = path.join(getModelDir(), fileName);
    if (!existsSync(p)) return undefined;
    const raw = parseFlatYaml(readFileSync(p, 'utf-8'));
    const keyId = typeof raw.keyId === 'string' ? raw.keyId.trim() : '';
    const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
    if (!keyId || !modelId) return undefined;
    return { keyId, modelId };
  } catch {
    return undefined;
  }
}

function writeSingleSlotModelRefSidecar(fileName: string, ref: ModelRef | undefined): void {
  const p = path.join(getModelDir(), fileName);
  if (!ref) {
    if (existsSync(p)) rmSync(p, { force: true });
    return;
  }
  const dir = path.dirname(p);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const flat: Record<string, string | number | boolean | null> = {
    keyId: ref.keyId,
    modelId: ref.modelId,
  };
  atomicWriteFileSync(p, stringifyFlatYaml(flat), 'utf-8');
  invalidateModelConfigCache();
}

const readEmbeddingModel = (): ModelRef | undefined =>
  readSingleSlotModelRefSidecar(EMBEDDING_MODEL_SIDECAR);
const writeEmbeddingModel = (ref: ModelRef | undefined): void =>
  writeSingleSlotModelRefSidecar(EMBEDDING_MODEL_SIDECAR, ref);
const readVisionModel = (): ModelRef | undefined =>
  readSingleSlotModelRefSidecar(VISION_MODEL_SIDECAR);
const writeVisionModel = (ref: ModelRef | undefined): void =>
  writeSingleSlotModelRefSidecar(VISION_MODEL_SIDECAR, ref);

/* ── Rerank-model sidecar ── */

function getRerankModelPath(): string {
  return path.join(getModelDir(), 'rerank-model.yaml');
}

function readRerankAssignment(): Pick<ModelConfig, 'rerankBackend' | 'rerankModel'> {
  let text: string;
  try {
    text = readFileSync(getRerankModelPath(), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('rerank-assignment-unreadable', { cause: error });
  }
  const raw = parseFlatYaml(text);
  const backend = raw.backend;
  const hasRef = raw.keyId !== undefined || raw.modelId !== undefined;
  if (
    (backend !== undefined && backend !== 'remote' && backend !== 'local') ||
    (backend === undefined && !hasRef) ||
    (hasRef &&
      (typeof raw.keyId !== 'string' ||
        !raw.keyId.trim() ||
        typeof raw.modelId !== 'string' ||
        !raw.modelId.trim()))
  ) {
    throw new Error('rerank-assignment-invalid');
  }
  return {
    ...(backend === undefined ? {} : { rerankBackend: backend }),
    ...(hasRef
      ? {
          rerankModel: {
            keyId: (raw.keyId as string).trim(),
            modelId: (raw.modelId as string).trim(),
          },
        }
      : {}),
  };
}

export interface RerankAssignmentSnapshot {
  readonly backend: 'remote' | 'local';
  readonly modelRef?: Readonly<ModelRef>;
}

/** Synchronous, role-only capture. Main supplies the selected provider's actual revision later. */
export function captureRerankAssignmentFromDisk(): RerankAssignmentSnapshot {
  const assignment = readRerankAssignment();
  return Object.freeze({
    backend: assignment.rerankBackend ?? 'remote',
    ...(assignment.rerankModel === undefined
      ? {}
      : { modelRef: Object.freeze({ ...assignment.rerankModel }) }),
  });
}

function writeRerankModel(ref: ModelRef | undefined, backend: ModelConfig['rerankBackend']): void {
  const p = getRerankModelPath();
  if (!ref && backend !== 'local') {
    if (existsSync(p)) rmSync(p, { force: true });
    return;
  }
  const dir = path.dirname(p);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const flat: Record<string, string | number | boolean | null> = {
    ...(backend === undefined ? {} : { backend }),
    ...(ref === undefined ? {} : { keyId: ref.keyId, modelId: ref.modelId }),
  };
  atomicWriteFileSync(p, stringifyFlatYaml(flat), 'utf-8');
  invalidateModelConfigCache();
}

/* ── Task-model sidecar (C3.2 task-oriented routing slots) ── */
//
// Mirror of the embedding/rerank/vision-model sidecars: `taskModels` is a
// top-level ModelConfig record (slot → `{keyId, modelId}`), but keys are
// stored one-YAML-per-key under `keys/`. Persist the whole record in a sidecar
// `task-models.yaml` (flat dotted keys — same encoding as `models.N.id` in the
// key files) so it round-trips across save/load. Absent file → undefined —
// every slot falls back to the provider default sentinel (auto-pick).

function getTaskModelsPath(): string {
  return path.join(getModelDir(), 'task-models.yaml');
}

/**
 * Task-model preset dir (C3.2 W2 多套预设): one preset per file
 * (`<name>.yaml`), mirroring the keys/ one-key-per-file convention. Preset
 * files are machine-level sidecars — same trust domain as task-models.yaml
 * itself, no pathGuard surface (mirror the usage channels).
 */
function getTaskModelPresetsDir(): string {
  return path.join(getModelDir(), 'task-model-presets');
}

/**
 * Legal `slot.thinking` values, derived from the contract single source
 * (`slotAssignmentSchema`'s enum — note it deliberately has no `custom` member:
 * a non-empty `slot.thinkingCustom` string means level=custom). Read-side
 * hand-edit tolerance checks against this set; the zod save path enforces the
 * same enum loudly for renderer payloads.
 */
const SLOT_THINKING_LEVELS: ReadonlySet<string> = new Set(
  slotAssignmentSchema.shape.thinking.unwrap().options,
);

/**
 * Thinking-policy flat-key reader (09-12 子2 fallback chains, design §2): ONE
 * two-layer legality judgement (shape enum → per-model registry kind →
 * THINKING_PROFILES) shared by the main slot assignment AND the fallback-chain
 * entries — each entry's policy must be judged against ITS OWN model (kinds
 * differ across the chain), so the main assignment's profile can never be
 * reused. Returns only the legal fields; illegal hand-edited values drop just
 * that policy field with a warn (CR-008/CR-016 semantics unchanged for the
 * main assignment — warn context/message bytes are identical there).
 * `label` names the field in the warn text: 'slot.thinking' for the main
 * assignment, `slot.fallbacks.N.thinking` for a chain entry.
 */
function readSlotPolicyFields(
  raw: ReturnType<typeof parseFlatYaml>,
  prefix: string,
  modelId: string,
  warnCtx: Record<string, unknown>,
  label: string,
): Pick<SlotAssignment, 'thinking' | 'thinkingCustom'> {
  const fields: Pick<SlotAssignment, 'thinking' | 'thinkingCustom'> = {};
  // CR-016: per-model legality (registry kind → THINKING_PROFILES). Kindless
  // models (qwen etc.) are NOT judged — registry silence is not a legality
  // verdict, and their policy fields ride along untouched.
  const policyProfile = (() => {
    const kind = resolveModelInfo(modelId).thinking;
    return kind ? THINKING_PROFILES[kind] : undefined;
  })();
  const thinking = raw[`${prefix}.thinking`];
  if (thinking !== undefined) {
    const trimmed = typeof thinking === 'string' ? thinking.trim() : '';
    const level = trimmed as NonNullable<SlotAssignment['thinking']>;
    const shapeIllegal = !SLOT_THINKING_LEVELS.has(trimmed);
    const modelIllegal =
      !shapeIllegal &&
      policyProfile !== undefined &&
      level !== 'auto' &&
      !(policyProfile.levels.includes(level) && (level !== 'off' || policyProfile.offLegal));
    if (shapeIllegal) {
      getLogger().warn(
        { ...warnCtx, value: String(thinking) },
        `task-models sidecar: illegal ${label} value — thinking policy ignored for this slot`,
      );
    } else if (modelIllegal) {
      getLogger().warn(
        { ...warnCtx, modelId, value: trimmed },
        `task-models sidecar: ${label} value not legal for this model — thinking policy ignored for this slot`,
      );
    } else {
      fields.thinking = level;
    }
  }
  const thinkingCustom = raw[`${prefix}.thinkingCustom`];
  if (thinkingCustom !== undefined) {
    // Number coercion: parseFlatYaml parses unquoted numerics as numbers, and
    // a numeric BUDGET is a legitimate custom value ("8192" written by the
    // save path round-trips unquoted and comes back as number 8192).
    // Canonicalize to the schema's string form; booleans/null/comment garbage
    // stay illegal.
    const asString =
      typeof thinkingCustom === 'number' && Number.isFinite(thinkingCustom)
        ? String(thinkingCustom)
        : typeof thinkingCustom === 'string'
          ? thinkingCustom.trim()
          : '';
    // Comment-tolerance mirrors CR-008: both inline tails (`v # note`) and
    // comment-only values (`key: # note`) are rejected here.
    if (!asString || asString.includes(' #') || asString.startsWith('#')) {
      getLogger().warn(
        warnCtx,
        `task-models sidecar: illegal ${label}Custom value — custom policy ignored for this slot`,
      );
    } else if (policyProfile !== undefined && policyProfile.customHint === 'none') {
      // CR-016: the model is not customizable — a stored custom value can
      // never be sent; drop it here so the resolver and the UI never see a
      // dead policy.
      getLogger().warn(
        { ...warnCtx, modelId },
        `task-models sidecar: ${label}Custom not supported by this model — custom policy ignored for this slot`,
      );
    } else {
      fields.thinkingCustom = asString;
    }
  }
  return fields;
}

/**
 * Read the task-routing slot designations (C3.2 + 08-25 thinking policy).
 * Hand-edit tolerant — the disk file is the ONE lenient face of the slot
 * contract: an entry under an unknown slot key is never read (only the six
 * enum members are looked up), and an entry with a non-string, blank-after-trim,
 * or comment-contaminated ref field is skipped without failing the whole read.
 * The thinking policy keys (`slot.thinking` / `slot.thinkingCustom`) follow the
 * same per-key leniency: an illegal value drops just that policy field (warn),
 * never the slot's ref — at TWO layers (CR-016): shape (enum member / string
 * form) and per-model legality (registry kind → THINKING_PROFILES: off on a
 * forced kind, tiers the profile lacks, custom on a non-customizable kind). The zod save path is the loud-reject counterpart
 * (unknown record keys fail `modelConfigSaveSchema.parse` — see
 * contracts.test.ts). Returns undefined when nothing valid is on disk (all
 * slots auto-pick). Exported for the agentIpc slot-resolver injection.
 *
 * CR-004 mtime+size-gated cache: the resolver sits on a hot path (one chain
 * assembly resolves 12+ slots, a dialogue turn up to ~50 steps), so each read
 * stat()s the sidecar and only re-reads+parses when the stat changed — same
 * "fresh query" semantics (a settings change rewrites the file and takes effect
 * immediately; nothing is cached across a dir switch or a save). Warns fire
 * only on an actual re-read, never per cached call (CR-005).
 */
let taskModelsCache:
  | { mtimeMs: number; size: number; slots: ModelConfig['taskModels'] }
  | undefined;

export function readTaskModelSlots(
  filePath: string = getTaskModelsPath(),
): ModelConfig['taskModels'] {
  // C3.2 W2: the path parameter lets the preset readers reuse this same lenient
  // reader for preset files. The mtime+size cache serves the PRIMARY sidecar
  // only — a preset file freshly saved from the current slots can share the
  // main file's mtime+size, so a single shared cache would serve one file's
  // contents for the other (串档). Preset reads are rare (settings page) — they
  // go straight to disk, cache untouched.
  const cacheable = filePath === getTaskModelsPath();
  // stat captured outside the inner try so the failure path can cache the miss
  // keyed by the same stat (a persistently unreadable file warns once per file
  // change, not per resolve call).
  let stat: Stats | undefined;
  try {
    const p = filePath;
    try {
      stat = statSync(p);
    } catch {
      // Missing file (never configured / cleared back to Auto) — also drops any
      // cache entry from when the file existed.
      if (cacheable) taskModelsCache = undefined;
      return undefined;
    }
    if (
      cacheable &&
      taskModelsCache &&
      taskModelsCache.mtimeMs === stat.mtimeMs &&
      taskModelsCache.size === stat.size
    ) {
      return taskModelsCache.slots;
    }
    const raw = parseFlatYaml(readFileSync(p, 'utf-8'));
    const slots: Partial<Record<TaskModelSlot, SlotAssignment>> = {};
    for (const slot of taskModelSlotSchema.options) {
      const keyId = raw[`${slot}.keyId`];
      const modelId = raw[`${slot}.modelId`];
      if (typeof keyId !== 'string' || !keyId.trim()) continue;
      if (typeof modelId !== 'string' || !modelId.trim()) continue;
      // CR-008 hand-edit tolerance: a trailing shell comment (`keyId: v1 # note`)
      // rides into the parsed value as `v1 # note`. Never ingest comment text as
      // a ref component — skip the slot and warn (bounded by re-read frequency).
      if (keyId.includes(' #') || modelId.includes(' #')) {
        getLogger().warn(
          { slot },
          'task-models sidecar: entry value contains a trailing comment (" #") — slot skipped; write "key: value" lines without trailing comments',
        );
        continue;
      }
      const assignment: SlotAssignment = { keyId: keyId.trim(), modelId: modelId.trim() };
      // Thinking policy keys (08-25): per-key leniency — an illegal hand-edited
      // value drops just the policy field (warn), never the slot itself. An
      // absent key leaves the field off the assignment entirely (auto). The
      // two-layer legality now lives in readSlotPolicyFields (shared with the
      // fallback entries below — per-model, so each target model is judged
      // against its own registry kind).
      const policy = readSlotPolicyFields(raw, slot, assignment.modelId, { slot }, 'slot.thinking');
      if (policy.thinking !== undefined) assignment.thinking = policy.thinking;
      if (policy.thinkingCustom !== undefined) assignment.thinkingCustom = policy.thinkingCustom;
      // ── 09-12 子2 fallback chain：`${slot}.fallbacks.N.*` flat 键连续扫描 ──
      // 索引 0..N 顺序读，keyId/modelId 缺失（含注释尾污染）即链止；条目与主指派或
      // 前序条目重复 → warn + drop（读侧容忍——去重不入 schema，UI 侧已选禁用是第一道）；
      // 条目 thinking 合法性逐条判定（同 helper、各自模型）。链挂 assignment 上 ⇒ 本循环
      // 只有主指派有效才进来（缺 keyId/modelId 的 slot 早 continue），auto-pick 档无链。
      // 零有效条目 → fallbacks 字段不出现（二态契约——写侧同款）。
      // CR-18（09-12 子2 CR 批）：本 flat 读路径对空数组形态**天然免疫**（手编 yaml 写
      // `slot.fallbacks: []` 解析为标量键、链扫描按 `fallbacks.N.*` 子键进行，空数组根本
      // 进不了 assignment）——空数组的 lenient 归一单点在 save 面
      // normalizeTaskModelsForParse（parse 前 `[]` → 缺席），读侧无需第二处。
      const chain: NonNullable<SlotAssignment['fallbacks']> = [];
      const seenRefs = new Set([JSON.stringify([assignment.keyId, assignment.modelId])]);
      for (let i = 0; ; i++) {
        const entryPrefix = `${slot}.fallbacks.${i}`;
        const fbKeyId = raw[`${entryPrefix}.keyId`];
        const fbModelId = raw[`${entryPrefix}.modelId`];
        if (typeof fbKeyId !== 'string' || !fbKeyId.trim()) break;
        if (typeof fbModelId !== 'string' || !fbModelId.trim()) break;
        if (fbKeyId.includes(' #') || fbModelId.includes(' #')) {
          // CR-008 family: never ingest comment text as a ref component — the
          // chain stops at this entry (a mid-chain gap), the slot and earlier
          // entries survive.
          getLogger().warn(
            { slot, entry: i },
            'task-models sidecar: fallback entry value contains a trailing comment (" #") — chain stops at this entry',
          );
          break;
        }
        const entryKey = fbKeyId.trim();
        const entryModel = fbModelId.trim();
        const refKey = JSON.stringify([entryKey, entryModel]);
        if (seenRefs.has(refKey)) {
          getLogger().warn(
            { slot, entry: i, keyId: entryKey, modelId: entryModel },
            'task-models sidecar: duplicate fallback entry (matches the main assignment or an earlier entry) — entry dropped',
          );
          continue;
        }
        seenRefs.add(refKey);
        const entry: SlotFallbackEntry = { keyId: entryKey, modelId: entryModel };
        const entryPolicy = readSlotPolicyFields(
          raw,
          entryPrefix,
          entryModel,
          { slot, entry: i },
          `slot.fallbacks.${i}.thinking`,
        );
        if (entryPolicy.thinking !== undefined) entry.thinking = entryPolicy.thinking;
        if (entryPolicy.thinkingCustom !== undefined)
          entry.thinkingCustom = entryPolicy.thinkingCustom;
        chain.push(entry);
      }
      if (chain.length > 0) assignment.fallbacks = chain;
      slots[slot] = assignment;
    }
    const result = Object.keys(slots).length > 0 ? slots : undefined;
    if (cacheable) taskModelsCache = { mtimeMs: stat.mtimeMs, size: stat.size, slots: result };
    return result;
  } catch (err) {
    // CR-005: never silent — an unreadable sidecar silently re-points every
    // slot to auto-pick, which is indistinguishable from "not configured"
    // unless the failure is logged. Cache the miss so the warn is per file
    // change, not per call.
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'task-models sidecar read failed — every slot falls back to auto-pick',
    );
    if (!cacheable) return undefined;
    if (stat) taskModelsCache = { mtimeMs: stat.mtimeMs, size: stat.size, slots: undefined };
    else taskModelsCache = undefined;
    return undefined;
  }
}

/**
 * 9.8 创作模式 W1（design §1.2）：task-models sidecar 的**模型池**读取器——
 * `pools.<名>.N.keyId` / `pools.<名>.N.modelId` flat 键（writeTaskModels 同一投影器
 * 的读侧对应）。Lenient mirror readTaskModelSlots：
 * - 注释尾污染（` # `）条目即链止（warn，CR-008 family）；
 * - exact 重复条目（同 keyId+modelId——中转复售双 key 形态）warn + drop（读侧容忍，
 *   mirror fallback 链同款）；
 * - 零有效成员的池整池丢弃（空池 ≡ 无池——taskModelPoolSchema `.min(1)` 二态契约）；
 * - 池名过 taskModelPoolNameSchema（手编坏名 warn + 丢，mirror preset CR-3 姿态——
 *   点号名经段提取根本进不了发现集，此闸兜其余非法形态）。
 * 无 mtime 缓存：池解析按议会派发频次触发（远低于 slot 的每链 12+ 次热路径），直读
 * 盘即可（mirror readActiveTaskPreset 的 no-cache 姿态）。导出供 agentIpc 池注入闭包。
 */
export function readTaskModelPools(filePath: string = getTaskModelsPath()): ModelConfig['pools'] {
  try {
    if (!existsSync(filePath)) return undefined;
    const raw = parseFlatYaml(readFileSync(filePath, 'utf-8'));
    // 池名发现：`pools.<name>.` 前缀的首段提取（点号名截到首段——手编 `pools.a.b.0.*`
    // 发现为 'a'，成员键 `pools.a.N.*` 读不中 → 空池丢弃，天然免疫）。
    const poolNames = new Set<string>();
    for (const key of Object.keys(raw)) {
      if (!key.startsWith('pools.')) continue;
      const rest = key.slice('pools.'.length);
      const nextDot = rest.indexOf('.');
      if (nextDot > 0) poolNames.add(rest.slice(0, nextDot));
    }
    const pools: NonNullable<ModelConfig['pools']> = {};
    for (const name of poolNames) {
      if (!taskModelPoolNameSchema.safeParse(name).success) {
        getLogger().warn(
          { pool: name },
          'task-models sidecar: pool name is not schema-legal — pool dropped',
        );
        continue;
      }
      const seen = new Set<string>();
      const members: ModelRef[] = [];
      // CR-09-23-e9-8-17: the chain scan is stop-at-first-gap by design; the stop
      // index is recorded so a hand-deleted middle row (entries exist AFTER the
      // gap) can be distinguished from a plain end-of-chain and warned about.
      let stoppedAt = -1;
      for (let i = 0; ; i++) {
        const prefix = `pools.${name}.${i}`;
        const keyId = raw[`${prefix}.keyId`];
        const modelId = raw[`${prefix}.modelId`];
        if (typeof keyId !== 'string' || !keyId.trim()) {
          stoppedAt = i;
          break;
        }
        if (typeof modelId !== 'string' || !modelId.trim()) {
          stoppedAt = i;
          break;
        }
        if (keyId.includes(' #') || modelId.includes(' #')) {
          getLogger().warn(
            { pool: name, entry: i },
            'task-models sidecar: pool entry value contains a trailing comment (" #") — member chain stops at this entry',
          );
          stoppedAt = i;
          break;
        }
        const entryKeyId = keyId.trim();
        const entryModelId = modelId.trim();
        const refKey = `${entryKeyId}::${entryModelId}`;
        if (seen.has(refKey)) {
          getLogger().warn(
            { pool: name, keyId: entryKeyId, modelId: entryModelId },
            'task-models sidecar: duplicate pool entry — entry dropped',
          );
          continue;
        }
        seen.add(refKey);
        members.push({ keyId: entryKeyId, modelId: entryModelId });
      }
      // CR-09-23-e9-8-17: a silent gap would silently truncate the pool — entries
      // after the stop index exist on disk but never join the pick. If any
      // later-index member key is still present, the chain ended early: warn with
      // the stop point (likely a hand edit removed middle rows). Bounded by read
      // frequency (this reader has no cache; pool reads ride low-frequency
      // council dispatch).
      if (stoppedAt >= 0) {
        const memberKeyRoot = `pools.${name}.`;
        const hasLaterEntries = Object.keys(raw).some((key) => {
          if (!key.startsWith(memberKeyRoot)) return false;
          const rest = key.slice(memberKeyRoot.length);
          const dot = rest.indexOf('.');
          if (dot <= 0) return false;
          const idx = Number(rest.slice(0, dot));
          return Number.isInteger(idx) && idx > stoppedAt;
        });
        if (hasLaterEntries) {
          getLogger().warn(
            { pool: name, stoppedAtEntry: stoppedAt },
            `task-models sidecar: pool "${name}" member chain stopped early at index ${stoppedAt} — later member keys exist but were skipped (a hand edit may have deleted middle rows)`,
          );
        }
      }
      if (members.length > 0) pools[name] = members;
    }
    return Object.keys(pools).length > 0 ? pools : undefined;
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'task-models sidecar pool read failed — pools degrade to undefined (slot routing unaffected)',
    );
    return undefined;
  }
}

/** Task-models sidecar writer (slots + pools + optional activePreset marker). */
function writeTaskModels(
  slots: ModelConfig['taskModels'],
  opts?: { filePath?: string; activePreset?: string; pools?: ModelConfig['pools'] },
): void {
  const p = opts?.filePath ?? getTaskModelsPath();
  const pools = opts?.pools;
  const hasSlots = !!slots && Object.keys(slots).length > 0;
  const hasPools = !!pools && Object.keys(pools).length > 0;
  if (!hasSlots && !hasPools) {
    if (existsSync(p)) {
      try {
        rmSync(p, { force: true, recursive: true });
      } catch (err) {
        getLogger().warn(
          { err: err instanceof Error ? err.message : String(err) },
          'task-models sidecar removal failed — stale slot designations may survive this save',
        );
      }
    }
    if (!opts?.filePath) invalidateModelConfigCache();
    return;
  }
  const dir = path.dirname(p);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const flat: Record<string, string | number | boolean | null> = {};
  if (opts?.activePreset) flat.activePreset = opts.activePreset;
  for (const [slot, assignment] of Object.entries(slots ?? {}) as Array<
    [TaskModelSlot, SlotAssignment | undefined]
  >) {
    if (!assignment) continue;
    flat[`${slot}.keyId`] = assignment.keyId;
    flat[`${slot}.modelId`] = assignment.modelId;
    // Thinking policy (08-25): written only when set, so an existing sidecar
    // without the keys round-trips unchanged (zero migration). Values arrive
    // schema-validated here — writeTaskModels only runs after
    // modelConfigSaveSchema.parse on the save path.
    if (assignment.thinking) flat[`${slot}.thinking`] = assignment.thinking;
    if (assignment.thinkingCustom) flat[`${slot}.thinkingCustom`] = assignment.thinkingCustom;
    // 09-12 子2 fallback chain (design §2): flat keys `${slot}.fallbacks.N.*`,
    // written only when the assignment carries a chain — an existing sidecar
    // without the keys round-trips unchanged (zero migration, the two-state
    // write-side discipline: zero entries = keys stay absent). Entries arrive
    // schema-validated here — writeTaskModels only runs after
    // modelConfigSaveSchema.parse on the save path.
    if (assignment.fallbacks?.length) {
      assignment.fallbacks.forEach((entry, i) => {
        flat[`${slot}.fallbacks.${i}.keyId`] = entry.keyId;
        flat[`${slot}.fallbacks.${i}.modelId`] = entry.modelId;
        if (entry.thinking) flat[`${slot}.fallbacks.${i}.thinking`] = entry.thinking;
        if (entry.thinkingCustom)
          flat[`${slot}.fallbacks.${i}.thinkingCustom`] = entry.thinkingCustom;
      });
    }
  }
  // 9.8 W1（design §1.2）：模型池投影——flat 键 `pools.<名>.N.*`，schema 校验过的
  // 名/成员才进（save 面 taskModelPoolRecordSchema.parse；预设文件的 preserve 路径
  // 值源自本 reader 的合法输出）。空池不落键（二态写侧纪律）。
  for (const [name, members] of Object.entries(pools ?? {})) {
    if (!members?.length) continue;
    members.forEach((member, i) => {
      flat[`pools.${name}.${i}.keyId`] = member.keyId;
      flat[`pools.${name}.${i}.modelId`] = member.modelId;
    });
  }
  atomicWriteFileSync(p, stringifyFlatYaml(flat), 'utf-8');
  if (!opts?.filePath) invalidateModelConfigCache();
}

/**
 * Independent `activePreset` marker reader (C3.2 W2). The slot reader above
 * deliberately ignores every key outside the slot enum — that stays (the marker
 * is invisible to the pre-existing reader = rollback-safe) — so the marker gets
 * its own explicit reader. Lenient like every sidecar read: absent file /
 * missing key / malformed value → undefined, never a throw. No cache: marker
 * reads ride the config-load path (rare), and a fresh read can't serve a stale
 * marker after apply/delete.
 *
 * CR-12: dangling-marker reconcile — a marker naming a preset file that no
 * longer exists (hand-deleted / rolled back out-of-band) reads as UNSET + warn,
 * not as a chip pointing at nothing.
 */
export function readActiveTaskPreset(): string | undefined {
  try {
    const p = getTaskModelsPath();
    if (!existsSync(p)) return undefined;
    const raw = parseFlatYaml(readFileSync(p, 'utf-8'));
    const value = raw.activePreset;
    if (typeof value !== 'string' || !value.trim()) return undefined;
    const marker = value.trim();
    if (!existsSync(taskPresetPath(marker))) {
      getLogger().warn(
        { marker },
        'activePreset marker points at a missing preset file — reporting unset (dangling marker)',
      );
      return undefined;
    }
    return marker;
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'task-models sidecar read failed — activePreset marker unreadable',
    );
    return undefined;
  }
}

/**
 * CR-18（09-12 子2 CR 批）：taskModels lenient 归一——slot 的 `fallbacks` 为**空数组**时
 * 剥键（空链 ≡ 无链，slotAssignmentSchema `.min(1)` 二态契约的空侧），归一后再过
 * modelConfigSaveSchema.parse。语义等价归一而非校验放宽：非空链照常严格 parse
 *（`.min(1)` 对「链上条目」的约束原样保留），只是空数组不再砖死整次 parse（此前一个
 * slot 携 `fallbacks: []` 的载荷 = 用户连无关设置都存不了）。
 *
 * 归一**单点**在本 helper：侧车 flat 读路径天然免疫（readTaskModelSlots 按
 * `slot.fallbacks.N.*` 键连续扫描，手编 yaml 写 `fallbacks: []` 根本进不了 assignment
 * ——空数组形态只可能经 save 载荷回流）；agent 投递侧 assignmentFallbackChain 的
 * `?.length` 门保留为第二道（单处防御）。
 */
function normalizeTaskModelsForParse(config: ModelConfig): ModelConfig {
  const taskModels = config?.taskModels;
  if (!taskModels) return config;
  let changed = false;
  const normalized: NonNullable<ModelConfig['taskModels']> = {};
  for (const [slot, assignment] of Object.entries(taskModels) as Array<
    [TaskModelSlot, SlotAssignment | undefined]
  >) {
    if (assignment && Array.isArray(assignment.fallbacks) && assignment.fallbacks.length === 0) {
      const { fallbacks: _empty, ...rest } = assignment;
      normalized[slot] = rest;
      changed = true;
    } else {
      normalized[slot] = assignment;
    }
  }
  return changed ? { ...config, taskModels: normalized } : config;
}

/* ── Research net proxy sidecar (Story 3.6 WP2, R13 / design D6) ── */
//
// Mirror of the embedding/rerank/vision-model sidecars: the research network
// proxy tier persists in `research-net.yaml` next to `keys/` and round-trips
// across save/load. Applied at startup (main/index.ts) + re-applied on every
// write so a settings change takes effect without a restart.
//
// Three tiers (Cherry Studio product mirror) map onto the RESEARCH partition
// session's `setProxy` (researchSession.ts, P2 CR 2026-08-15 — edge#112):
// the tier steers ONLY the research session (netFetch + the render_page
// sandbox window ride it), NEVER `session.defaultSession` — a research proxy
// setting (especially `off`) must not change proxying for the app's UI,
// model gateway, or updater traffic.
//
// Known limitation: session-level proxy AUTHENTICATION is not supported
// (Electron #21269). Workaround = a local auth-free proxy at the system level;
// the settings page must surface this (WP10).

/** Default custom-tier bypass list (localhost always bypasses the proxy). */
export const DEFAULT_PROXY_BYPASS = DEFAULT_LOOPBACK_PROXY_BYPASS;
export function resolveProxyBypassList(custom?: string): string {
  return buildChromiumProxyBypassRules(custom);
}
export function readResearchNetConfig(): ResearchNetConfig {
  return readResearchNetConfigAt(getModelDir());
}
export function readResearchNetConfigForView(): ResearchNetConfigView {
  return readResearchNetConfigForViewAt(getModelDir());
}
export function readStoredProxyPasswordInternal(): string | undefined {
  return readStoredProxyPasswordAt(getModelDir());
}
export function applyResearchProxy(config: ResearchNetConfig, password?: string): void {
  applyResearchProxyAt(getModelDir(), config, password);
}
export function applyResearchProxyFromDisk(): void {
  applyResearchProxyAt(getModelDir(), readResearchNetConfigAt(getModelDir()));
}
export function writeResearchNetConfig(config: ResearchNetConfig): void {
  writeResearchNetConfigAt(getModelDir(), config);
}

function readKeyFile(filePath: string, redactSecrets = false): ApiKeyEntry | null {
  try {
    const fileText = readVaultFileSync(filePath);
    if (fileText === null) return null;
    const raw = parseFlatYaml(fileText);
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id) return null;

    const name = typeof raw.name === 'string' ? raw.name : id;
    const protocol = readProtocol(raw.protocol);
    const decision = readContractJson(raw.decision, decisionConnectionSchema, 'decision');
    const tag = providerTagSchema.optional().safeParse(raw.providerTag);
    if (!tag.success) throw new ModelConfigContractError('model-config-invalid:providerTag');
    const providerTag = tag.data;
    const plan = protocol === 'openai-chatgpt';
    // 09-12 agy provider：CLI 键的 baseUrl/apiKey 不落盘（写侧分支），缺席读回
    // undefined；HTTP 键两行恒在场（旧文件逐字节不变）。cliExecutable 仅 CLI 键携带。
    const cliExecutable =
      typeof raw.cliExecutable === 'string' && raw.cliExecutable.trim()
        ? raw.cliExecutable.trim()
        : undefined;
    const baseUrl = !plan && typeof raw.baseUrl === 'string' ? raw.baseUrl : undefined;
    const diskApiKey =
      !plan && typeof raw.apiKey === 'string'
        ? redactSecrets
          ? ''
          : decrypt(raw.apiKey)
        : undefined;
    const apiKey = !plan
      ? redactSecrets
        ? ''
        : diskApiKey || getEphemeralModelApiKey(id) || diskApiKey
      : undefined;
    let google: import('@closure/shared-contracts').GoogleConnection | undefined;
    if (isGoogleProtocol(protocol)) {
      try {
        google = googleConnectionSchema.parse(JSON.parse(String(raw.google ?? 'null')));
      } catch {
        // Keep this entry editable/removable in Settings. Main generation's
        // exported read below refuses this absent selection before resolution.
        getLogger().warn(
          { keyId: id, file: path.basename(filePath) },
          'google-config-invalid: fix the selected Google connection',
        );
      }
    }

    const warnCtx = { keyId: id, file: path.basename(filePath) };
    const customHeaders = plan ? {} : readCustomHeaders(raw, warnCtx, redactSecrets);
    const timeoutSeconds = plan ? undefined : readTimeoutSeconds(raw.timeoutSeconds, warnCtx);
    const clientIdentity = plan ? undefined : readClientIdentity(raw.clientIdentity, warnCtx);
    const streamingDisabled =
      !plan && (raw.streamingDisabled === true || raw.streamingDisabled === 'true');
    const verifySsl = !plan && (raw.verifySsl === true || raw.verifySsl === 'true');

    const models: ApiKeyEntry['models'] = [];
    for (let i = 0; ; i++) {
      const modelId = raw[`models.${i}.id`];
      if (typeof modelId !== 'string' || !modelId) break;
      const imageApi = raw[`models.${i}.imageApi`];
      if (
        imageApi !== undefined &&
        (imageApi !== 'novelai' ||
          protocol !== 'openai-compatible' ||
          readCapability(raw[`models.${i}.capability`]) !== 'image')
      )
        throw new ModelConfigContractError('invalid explicit image API format');
      const defaults = readModelDefaults(raw, i, { ...warnCtx, modelIndex: i });
      const extraBody = readModelExtraBody(raw[`models.${i}.extraBody`], {
        ...warnCtx,
        modelIndex: i,
      });
      const pricing = readModelPricing(raw, i, { ...warnCtx, modelIndex: i });
      models.push({
        id: modelId,
        capability: readCapability(raw[`models.${i}.capability`]),
        alias:
          typeof raw[`models.${i}.alias`] === 'string'
            ? (raw[`models.${i}.alias`] as string)
            : modelId,
        enabled: raw[`models.${i}.enabled`] === true || raw[`models.${i}.enabled`] === 'true',
        ...(defaults ? { defaults } : {}),
        ...(imageApi === 'novelai' ? { imageApi } : {}),
        ...(extraBody ? { extraBody } : {}),
        ...(pricing ? { pricing } : {}),
      });
    }

    const entry: ApiKeyEntry = {
      id,
      name,
      protocol,
      baseUrl,
      apiKey,
      ...(google ? { google } : {}),
      ...(decision ? { decision } : {}),
      ...(providerTag ? { providerTag } : {}),
      models,
      ...(!plan && cliExecutable ? { cliExecutable } : {}),
      ...(!plan && typeof raw.cliConfigRef === 'string' && raw.cliConfigRef.trim()
        ? { cliConfigRef: raw.cliConfigRef.trim() }
        : {}),
      ...(Object.keys(customHeaders).length > 0 ? { customHeaders } : {}),
      ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      ...(clientIdentity !== undefined ? { clientIdentity } : {}),
      ...(streamingDisabled ? { streamingDisabled } : {}),
      ...(verifySsl ? { verifySsl } : {}),
    };
    const hasRawApiKey =
      (!plan && typeof raw.apiKey === 'string' && raw.apiKey.trim().length > 0) ||
      (!plan && Boolean(getEphemeralModelApiKey(id)));
    const entryForDecisionValidation =
      redactSecrets && hasRawApiKey ? { ...entry, apiKey: '__redacted__' } : entry;
    if (
      (decision || models.some((model) => model.capability === 'decision')) &&
      !apiKeyEntrySchema.safeParse(entryForDecisionValidation).success
    ) {
      throw new ModelConfigContractError('model-config-invalid:decision');
    }
    return entry;
  } catch (error) {
    if (
      error instanceof SecretDecryptionError ||
      error instanceof ModelConfigContractError ||
      error instanceof StrictSecretVaultError
    )
      throw error;
    return null;
  }
}

/** Read `headers.<Name>` with single-source name/blocklist/value guards. */
function readCustomHeaders(
  raw: ReturnType<typeof parseFlatYaml>,
  warnCtx: Record<string, unknown>,
  redactSecrets = false,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!key.startsWith('headers.')) continue;
    const name = key.slice('headers.'.length);
    if (!customHeaderNameSchema.safeParse(name).success) {
      getLogger().warn(
        { ...warnCtx, name },
        'key file: illegal custom header name — header dropped (save face rejects it loudly; fix the file)',
      );
      continue;
    }
    if (BLOCKED_CUSTOM_HEADER_NAMES.has(name.toLowerCase())) {
      getLogger().warn(
        { ...warnCtx, name },
        'key file: custom header name is a wire-serialization header (blocked) — header dropped',
      );
      continue;
    }
    const asString =
      typeof value === 'string'
        ? value
        : typeof value === 'number' || typeof value === 'boolean'
          ? String(value)
          : null;
    if (asString === null) {
      getLogger().warn(
        { ...warnCtx, name },
        'key file: custom header value is not a usable scalar — header dropped',
      );
      continue;
    }
    const isEncrypted =
      isVersionedVaultCiphertext(asString) || isLegacyElectronSafeStorageBase64(asString);
    if (redactSecrets && (isEncrypted || isSensitiveCustomHeader(name, asString))) {
      headers[name] = '';
      continue;
    }
    const decoded = isEncrypted ? decrypt(asString) : asString;
    if (!customHeaderValueSchema.safeParse(decoded).success) {
      getLogger().warn(
        { ...warnCtx, name },
        'key file: illegal custom header value (control characters / over 8192 chars) — header dropped',
      );
      continue;
    }
    headers[name] = decoded;
  }
  return headers;
}

/**
 * 子3 per-key 超时读（CR-4/CR-7 09-12 子3 CR 批）：正整数 + 域上界（KEY_TIMEOUT_SECONDS
 * 单源——9999999 这种数日级 abort 窗按缺席处理）。在场但非法 → warn（CR-5）。
 */
function readTimeoutSeconds(value: unknown, warnCtx: Record<string, unknown>): number | undefined {
  if (value === undefined) return undefined;
  const usable =
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= KEY_TIMEOUT_SECONDS_RANGE.min &&
    value <= KEY_TIMEOUT_SECONDS_RANGE.max;
  if (!usable) {
    getLogger().warn(
      { ...warnCtx, value: String(value), max: KEY_TIMEOUT_SECONDS_RANGE.max },
      'key file: illegal timeoutSeconds — treated as absent (must be an integer within the allowed range)',
    );
    return undefined;
  }
  return value;
}

/**
 * D3 客户端标识读：只认 'pi-default' | 'closure'（与 CLIENT_IDENTITY_VALUES 单源）。
 * 在场但非法 → warn + 按缺席（CR-5 同款：手改盘文件坏值不炸加载，save 面 refine 才是
 * 强闸）；CLI 键读侧容错不炸（消费点 resolveModel 形态门不注入）。
 */
function readClientIdentity(
  value: unknown,
  warnCtx: Record<string, unknown>,
): 'pi-default' | 'closure' | undefined {
  if (value === undefined) return undefined;
  if (value === 'pi-default' || value === 'closure') return value;
  getLogger().warn(
    { ...warnCtx, value: String(value) },
    "key file: illegal clientIdentity — treated as absent (must be 'pi-default' or 'closure')",
  );
  return undefined;
}

/** 子3 模型默认参数六字段（与 modelDefaultsSchema 字段名同源；数值域 = MODEL_DEFAULT_RANGES 单源，CR-7）。 */
const MODEL_DEFAULT_FIELDS = [
  'temperature',
  'topP',
  'frequencyPenalty',
  'presencePenalty',
  'contextWindow',
  'maxOutputTokens',
] as const;

function readModelDefaults(
  raw: ReturnType<typeof parseFlatYaml>,
  index: number,
  warnCtx: Record<string, unknown>,
): ApiKeyEntry['models'][number]['defaults'] {
  const collected: NonNullable<ApiKeyEntry['models'][number]['defaults']> = {};
  for (const field of MODEL_DEFAULT_FIELDS) {
    const value = raw[`models.${index}.defaults.${field}`];
    if (value === undefined) continue;
    const range = MODEL_DEFAULT_RANGES[field];
    // CR-4：contextWindow/maxOutputTokens 是 int 字段——0/负/小数进链路会把预算/压缩
    // 红线数学毒化到 0（读侧 finite-only 放行是三处链路的源头洞）。CR-7：范围外
    // （temperature 99 → 每请求 400）同样按缺席 + warn。
    const usable =
      typeof value === 'number' &&
      Number.isFinite(value) &&
      (!range.integer || Number.isInteger(value)) &&
      value >= range.min &&
      value <= range.max;
    if (!usable) {
      getLogger().warn(
        { ...warnCtx, field, value: String(value) },
        'key file: illegal model default value — field dropped (out of the schema domain)',
      );
      continue;
    }
    collected[field] = value;
  }
  const vision = raw[`models.${index}.defaults.vision`];
  if (typeof vision === 'boolean') collected.vision = vision;
  else if (vision !== undefined)
    getLogger().warn(
      { ...warnCtx, field: 'vision' },
      'key file: illegal model vision declaration — treated as absent',
    );
  return Object.keys(collected).length > 0 ? collected : undefined;
}

/** 子3：extraBody 单键 JSON-string（flat YAML dotted-key 无法忠实承载嵌套 JSON——design §4.3）。非对象产物按缺席。 */
function readModelExtraBody(
  value: unknown,
  warnCtx: Record<string, unknown>,
): ApiKeyEntry['models'][number]['extraBody'] {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    getLogger().warn(warnCtx, 'key file: illegal extraBody form — treated as absent');
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      getLogger().warn(warnCtx, 'key file: extraBody is not a JSON object — treated as absent');
      return undefined;
    }
    return parsed as Record<string, unknown>;
  } catch {
    // 坏 JSON 按缺席（warn 留痕，CR-5——静默丢弃让盘上配置神秘消失无迹可查）。
    getLogger().warn(warnCtx, 'key file: extraBody is broken JSON — treated as absent');
    return undefined;
  }
}

/** 子3 模型单价三字段（per 1M tokens，纯数字；域 = MODEL_PRICING_RANGE 单源，CR-7）。 */
const MODEL_PRICING_FIELDS = [
  'inputPerMillion',
  'outputPerMillion',
  'cachedInputPerMillion',
] as const;

function readModelPricing(
  raw: ReturnType<typeof parseFlatYaml>,
  index: number,
  warnCtx: Record<string, unknown>,
): ApiKeyEntry['models'][number]['pricing'] {
  const collected: Record<string, number> = {};
  for (const field of MODEL_PRICING_FIELDS) {
    const value = raw[`models.${index}.pricing.${field}`];
    if (value === undefined) continue;
    const usable =
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= MODEL_PRICING_RANGE.min &&
      value <= MODEL_PRICING_RANGE.max;
    if (!usable) {
      getLogger().warn(
        { ...warnCtx, field, value: String(value) },
        'key file: illegal model pricing value — field dropped (must be a non-negative finite number)',
      );
      continue;
    }
    collected[field] = value;
  }
  if (
    raw[`models.${index}.pricing.currency`] !== undefined ||
    raw[`models.${index}.pricing.components`] !== undefined
  ) {
    try {
      return pricingSchema.parse({
        ...collected,
        currency: raw[`models.${index}.pricing.currency`],
        components:
          raw[`models.${index}.pricing.components`] === undefined
            ? undefined
            : JSON.parse(String(raw[`models.${index}.pricing.components`])),
      });
    } catch {
      throw new ModelConfigContractError('model-config-invalid:pricing');
    }
  }
  return Object.keys(collected).length > 0 ? collected : undefined;
}

function readProtocol(value: unknown): ModelProtocol {
  // 09-12 agy provider：第三枚举成员原样透传——读侧吞掉会把 CLI 键静默降级成
  // 空 baseUrl 的 openai-compatible（生成必炸且难溯源）。
  if (
    value === 'anthropic-compatible' ||
    value === 'openai-chatgpt' ||
    (typeof value === 'string' && (isCliProtocol(value) || isGoogleProtocol(value)))
  )
    return value;
  return 'openai-compatible';
}

function readCapability(value: unknown): ModelCapability {
  // CR-craft-kb-001: 'rerank' MUST be in the allowlist, else a config reload
  // silently downgrades an auto-detected rerank model's capability to 'text'
  // (the catch-all return) -> resolveRerankModel never auto-detects it again
  // after the first restart. Mirror of the 'embedding' allowlist entry.
  if (
    value === 'image' ||
    value === 'video' ||
    value === 'embedding' ||
    value === 'rerank' ||
    value === 'decision'
  )
    return value;
  return 'text';
}

/* ── Write path ── */

function writeModelConfig(
  config: ModelConfig,
  publications: readonly CodexConfigPublication[] = [],
  opts?: { activePreset?: string },
): void {
  const keysDir = getKeysDir();
  if (!existsSync(keysDir)) mkdirSync(keysDir, { recursive: true });
  const existing = readModelConfig();
  const existingById = new Map(existing.keys.map((key) => [key.id, key]));

  const validIds = new Set(config.keys.map((k) => k.id));
  const publicationById = new Map(publications.map((proof) => [proof.providerId, proof]));

  // Remove deleted keys
  for (const file of readdirSync(keysDir).filter((f) => f.endsWith('.yaml'))) {
    const id = file.replace(/\.yaml$/, '');
    if (!validIds.has(id)) {
      const proof = publicationById.get(id);
      if (proof) {
        if (proof.after !== null || !sameCodexFile(codexPublicationFile(id), proof.originalFile))
          throw new Error('codex-login-stale-selection');
        const witness = codexDeletionWitness(proof);
        if (existsSync(witness)) throw new Error('codex-login-publication-uncertain');
        renameSync(codexPublicationFile(id), witness);
      } else if (existingById.has(id)) {
        rmSync(path.join(keysDir, file), { force: true });
      } else {
        getLogger().warn({ file }, 'configIpc: preserving unloaded key file instead of deleting');
      }
    }
  }

  // Write each key
  for (const key of config.keys) {
    const flat: Record<string, FlatConfigValue> = {
      id: key.id,
      name: key.name,
      protocol: key.protocol,
    };
    if (key.protocol === 'openai-chatgpt') {
      // Config names the selected model; only Main's native registration owns
      // plan connection/authentication. Never persist inherited HTTP secrets.
    } else if (isCliProtocol(key.protocol)) {
      // 09-12 agy provider：CLI 键不落 HTTP 凭据（schema 形态互斥的盘面镜像），
      // cliExecutable 是该形态的判别载荷。模型列表与 HTTP 键同形。
      if (key.cliExecutable) flat.cliExecutable = key.cliExecutable;
      if (key.cliConfigRef) flat.cliConfigRef = key.cliConfigRef;
    } else {
      // HTTP 键写入序（id/name/protocol/baseUrl/apiKey）与旧实现逐键一致——旧文件字节不变。
      const previous = existingById.get(key.id);
      const sameDecision = JSON.stringify(previous?.decision) === JSON.stringify(key.decision);
      const apiKey = key.apiKey || (sameDecision ? previous?.apiKey : undefined) || '';
      if (!isGoogleProtocol(key.protocol) || key.baseUrl) flat.baseUrl = key.baseUrl ?? '';
      if (key.protocol !== 'google-vertex') flat.apiKey = encrypt(apiKey);
      if (key.google) flat.google = flatQuoted(JSON.stringify(key.google));
      // Sensitive custom headers encrypt via StrictSecretVault; empty sentinel preserves stored secret.
      if (key.customHeaders && Object.keys(key.customHeaders).length > 0) {
        const prevHeaders = new Map(
          Object.entries(previous?.customHeaders ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
        );
        for (const [headerName, headerValue] of Object.entries(key.customHeaders)) {
          const prevVal = prevHeaders.get(headerName.toLowerCase());
          const effective =
            headerValue === '' &&
            prevVal !== undefined &&
            isSensitiveCustomHeader(headerName, prevVal)
              ? prevVal
              : headerValue;
          flat[`headers.${headerName}`] = flatQuoted(
            effective && isSensitiveCustomHeader(headerName, effective)
              ? encrypt(effective)
              : effective,
          );
        }
      }
      if (typeof key.timeoutSeconds === 'number') flat.timeoutSeconds = key.timeoutSeconds;
      if (key.streamingDisabled === true) flat.streamingDisabled = true;
      // D3 客户端标识：条件展开（缺席不落键，旧文件字节不变）；CLI 键 refine 已拒该
      // 字段，只可能出现在 HTTP 分支。
      if (key.clientIdentity === 'pi-default' || key.clientIdentity === 'closure') {
        flat.clientIdentity = key.clientIdentity;
      }
    }
    if (key.verifySsl === true) flat.verifySsl = true;
    if (key.decision) {
      // The dedicated connection owns its endpoint; no chat baseUrl is materialized.
      delete flat.baseUrl;
      flat.decision = flatQuoted(JSON.stringify(key.decision));
      if (key.decision.backend === 'semif') delete flat.apiKey;
    }
    if (key.providerTag) flat.providerTag = key.providerTag;
    key.models.forEach((model, i) => {
      flat[`models.${i}.id`] = model.id;
      flat[`models.${i}.capability`] = model.capability;
      flat[`models.${i}.alias`] = model.alias;
      flat[`models.${i}.enabled`] = model.enabled;
      if (model.imageApi !== undefined) flat[`models.${i}.imageApi`] = model.imageApi;
      // 09-12 子3：模型默认参数 / extraBody（单键 JSON-string——flat dotted-key 无法
      // 忠实承载嵌套 JSON）/ 单价——全部条件展开（缺席字段不落键，旧文件字节不变）。
      if (model.defaults) {
        for (const field of MODEL_DEFAULT_FIELDS) {
          const value = model.defaults[field];
          if (typeof value === 'number') flat[`models.${i}.defaults.${field}`] = value;
        }
        if (typeof model.defaults.vision === 'boolean')
          flat[`models.${i}.defaults.vision`] = model.defaults.vision;
      }
      if (model.extraBody && Object.keys(model.extraBody).length > 0) {
        flat[`models.${i}.extraBody`] = JSON.stringify(model.extraBody);
      }
      if (model.pricing) {
        for (const field of MODEL_PRICING_FIELDS) {
          const value = model.pricing[field];
          if (typeof value === 'number') flat[`models.${i}.pricing.${field}`] = value;
        }
        if (model.pricing.currency) flat[`models.${i}.pricing.currency`] = model.pricing.currency;
        if (model.pricing.components)
          flat[`models.${i}.pricing.components`] = flatQuoted(
            JSON.stringify(model.pricing.components),
          );
      }
    });
    const proof = publicationById.get(key.id);
    const file = path.join(keysDir, `${key.id}.yaml`);
    if (proof) {
      if (
        JSON.stringify(codexPublicationSelection(key)) !== JSON.stringify(proof.after) ||
        !sameCodexFile(codexPublicationFile(key.id), proof.originalFile)
      )
        throw new Error('codex-login-stale-selection');
      flat.closureCodexPublication = proof.nonce;
    } else if (existsSync(file)) {
      const previousNonce = parseFlatYaml(readFileSync(file, 'utf8')).closureCodexPublication;
      if (typeof previousNonce === 'string' && /^[0-9a-f-]{36}$/.test(previousNonce))
        flat.closureCodexPublication = previousNonce;
    }
    writeVaultFileSync(file, stringifyFlatYaml(flat));
  }

  writeEmbeddingModel(config.embeddingModel);
  writeRerankModel(config.rerankModel, config.rerankBackend);
  writeVisionModel(config.visionModel);
  writeTaskModels(config.taskModels, { pools: config.pools, activePreset: opts?.activePreset });
  writeEnhancedGeneration(config.enhancedGeneration);
  writeDecisionRouting(config.decisionRouting);
  invalidateModelConfigCache();
  invalidateCliDiscoveryCache();
}

/* ── Migration from old profile-based config ── */

function migrateFromProfiles(): ModelConfig | null {
  const profilesDir = path.join(getModelDir(), 'profiles');
  if (!existsSync(profilesDir)) return null;

  const files = readdirSync(profilesDir).filter((f) => f.endsWith('.yaml'));
  if (files.length === 0) return null;

  const keys: ApiKeyEntry[] = [];
  for (const file of files) {
    try {
      const raw = parseFlatYaml(readFileSync(path.join(profilesDir, file), 'utf-8'));
      const id = typeof raw.id === 'string' ? raw.id.trim() : '';
      if (!id) continue;

      const name = typeof raw.name === 'string' ? raw.name : id;
      const protocol = readProtocol(raw.protocol);
      const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl : '';
      const apiKey = typeof raw.apiKey === 'string' ? decrypt(raw.apiKey) : '';

      const models: ApiKeyEntry['models'] = [];
      for (let i = 0; ; i++) {
        const modelId = raw[`models.${i}.id`];
        if (typeof modelId !== 'string' || !modelId) break;
        const cap = raw[`models.${i}.capabilities`];
        const capability =
          typeof cap === 'string' && cap.includes('image')
            ? ('image' as const)
            : typeof cap === 'string' && cap.includes('video')
              ? ('video' as const)
              : ('text' as const);
        const alias =
          typeof raw[`models.${i}.alias`] === 'string'
            ? (raw[`models.${i}.alias`] as string)
            : modelId;
        models.push({ id: modelId, capability, alias, enabled: true });
      }

      if (models.length > 0) keys.push({ id, name, protocol, baseUrl, apiKey, models });
    } catch (error) {
      if (error instanceof SecretDecryptionError || error instanceof StrictSecretVaultError)
        throw error;
      // Skip malformed nonsecret files.
    }
  }

  if (keys.length === 0) return null;

  const config: ModelConfig = { keys };
  writeModelConfig(config);
  return config;
}

/* ── User preferences ── */

function readOnboardingProgress(raw: unknown): UserPreferencesConfig['onboarding'] {
  if (raw === undefined) return undefined;
  try {
    return onboardingProgressSchema.parse(typeof raw === 'string' ? JSON.parse(raw) : raw);
  } catch {
    getLogger().warn('preferences: invalid onboarding progress; existing preferences retained');
    return undefined;
  }
}

function readUserPreferences(): UserPreferencesConfig {
  try {
    const p = getUserPreferencesPath();
    if (!existsSync(p)) return { ...DEFAULT_USER_PREFERENCES, preferencesPresence: 'absent' };
    const raw = parseFlatYaml(readFileSync(p, 'utf-8')) as Record<string, unknown>;
    return {
      preferencesPresence: 'present',
      onboarding: readOnboardingProgress(raw?.onboarding),
      theme: typeof raw?.theme === 'string' ? raw.theme : DEFAULT_USER_PREFERENCES.theme,
      locale: typeof raw?.locale === 'string' ? raw.locale : DEFAULT_USER_PREFERENCES.locale,
      autoCheckUpdates:
        typeof raw?.autoCheckUpdates === 'boolean'
          ? raw.autoCheckUpdates
          : DEFAULT_USER_PREFERENCES.autoCheckUpdates,
      updateManifestUrl:
        typeof raw?.updateManifestUrl === 'string' && raw.updateManifestUrl.length > 0
          ? raw.updateManifestUrl
          : undefined,
      readingFontFamily:
        typeof raw?.readingFontFamily === 'string' && raw.readingFontFamily.length > 0
          ? raw.readingFontFamily
          : undefined,
      readingFontWeight:
        typeof raw?.readingFontWeight === 'number'
          ? raw.readingFontWeight
          : DEFAULT_USER_PREFERENCES.readingFontWeight,
      readingFontScale:
        typeof raw?.readingFontScale === 'number'
          ? raw.readingFontScale
          : DEFAULT_USER_PREFERENCES.readingFontScale,
      paragraphIndent:
        typeof raw?.paragraphIndent === 'boolean'
          ? raw.paragraphIndent
          : DEFAULT_USER_PREFERENCES.paragraphIndent,
      showWordCount:
        typeof raw?.showWordCount === 'boolean'
          ? raw.showWordCount
          : DEFAULT_USER_PREFERENCES.showWordCount,
      autoSaveEnabled:
        typeof raw?.autoSaveEnabled === 'boolean'
          ? raw.autoSaveEnabled
          : DEFAULT_USER_PREFERENCES.autoSaveEnabled,
      autoSaveInterval:
        typeof raw?.autoSaveInterval === 'number'
          ? raw.autoSaveInterval
          : DEFAULT_USER_PREFERENCES.autoSaveInterval,
      spellCheck:
        typeof raw?.spellCheck === 'boolean' ? raw.spellCheck : DEFAULT_USER_PREFERENCES.spellCheck,
      wordCountGoal:
        typeof raw?.wordCountGoal === 'number'
          ? raw.wordCountGoal
          : DEFAULT_USER_PREFERENCES.wordCountGoal,
      editorLineHeight:
        typeof raw?.editorLineHeight === 'number'
          ? raw.editorLineHeight
          : DEFAULT_USER_PREFERENCES.editorLineHeight,
      contextCompaction: {
        // Clamp to the legal 50–100 range on read (the UI slider constrains,
        // but the flat YAML is hand-editable); illegal/missing falls back to the
        // default (95) — zero migration for preferences.yaml files written
        // before this key existed.
        redlinePercent:
          typeof raw?.['contextCompaction.redlinePercent'] === 'number' &&
          Number.isFinite(raw['contextCompaction.redlinePercent'])
            ? Math.min(100, Math.max(50, raw['contextCompaction.redlinePercent']))
            : DEFAULT_USER_PREFERENCES.contextCompaction!.redlinePercent,
      },
      wallpaperUrl: rebindWallpaperUrlIfMoved(sanitizeWallpaperUrl(raw?.wallpaperUrl)),
      wallpaperOpacity:
        // Clamp to the legal 0.1–1 range on read (the UI slider constrains, but
        // the flat YAML is hand-editable); illegal/missing falls back to the
        // default (1) — same zero-migration story as contextCompaction above.
        typeof raw?.wallpaperOpacity === 'number' && Number.isFinite(raw.wallpaperOpacity)
          ? Math.min(1, Math.max(0.1, raw.wallpaperOpacity))
          : DEFAULT_USER_PREFERENCES.wallpaperOpacity,
      // 磨砂强度（08-29 开关→滑杆）：读路径归一零迁移——新键 number 钳 0–50 整数；
      // 旧布尔键 wallpaperFrost（固定 20px 开关）仅在新键缺席/非法时折算：
      // true → 20、false/缺省 → 0。读写两侧同守一道钳（wallpaperOpacity 同款）。
      wallpaperFrostBlur:
        typeof raw?.wallpaperFrostBlur === 'number' && Number.isFinite(raw.wallpaperFrostBlur)
          ? Math.min(50, Math.max(0, Math.round(raw.wallpaperFrostBlur)))
          : raw?.wallpaperFrost === true
            ? 20
            : DEFAULT_USER_PREFERENCES.wallpaperFrostBlur,
      // R8 全局界面缩放：读路径钳回合法带（0.85–1.3）；非法/缺键回默认 1（存量文件零迁移）。
      interfaceScale: clampInterfaceScale(raw?.interfaceScale),
      // 09-12 usage-panel R5 用量保留窗：读路径钳回合法带 [7,730]（UI 输入框约束，但
      // flat YAML 可手改）；非法/缺键回默认 90（存量文件零迁移，interfaceScale 同款）。
      usageRetentionDays: clampUsageRetentionDays(raw?.usageRetentionDays),
      // 09-29 UI 美化（design §2.1）：外观五键读时宽松——非法值/缺键回默认（存量文件
      // 零迁移，interfaceScale 同款 lenient-read）。当前平台不支持的材质值原样保留，
      // 由 windowMaterial 解析函数降级为 auto 的结果（跨平台同步的配置不报错）。
      windowMaterial: normalizeWindowMaterialPreference(raw?.windowMaterial),
      themePalette: normalizeThemePalette(raw?.themePalette),
      transparencyEffects: normalizeBooleanPreference(
        raw?.transparencyEffects,
        TRANSPARENCY_EFFECTS_DEFAULT,
      ),
      animationEffects: normalizeBooleanPreference(
        raw?.animationEffects,
        ANIMATION_EFFECTS_DEFAULT,
      ),
      streamTextEffect: normalizeStreamTextEffect(raw?.streamTextEffect),
      // R12 立绘开关：读时宽松（非布尔/缺键回默认 true）；12A 自定义三色主题同走宽松归一读。
      showPortraits: normalizeBooleanPreference(raw?.showPortraits, SHOW_PORTRAITS_DEFAULT),
      customTheme: readCustomThemeFromFlatYaml(raw),
      closeBehavior: normalizeCloseBehavior(raw?.closeBehavior),
      showTrayIcon: normalizeBooleanPreference(raw?.showTrayIcon, SHOW_TRAY_ICON_DEFAULT),
      agyAcpQuotaSaver: normalizeBooleanPreference(
        raw?.agyAcpQuotaSaver,
        AGY_ACP_QUOTA_SAVER_DEFAULT,
      ),
      agyAcpConservativeConcurrency: normalizeBooleanPreference(
        raw?.agyAcpConservativeConcurrency,
        AGY_ACP_CONSERVATIVE_CONCURRENCY_DEFAULT,
      ),
    };
  } catch {
    return { ...DEFAULT_USER_PREFERENCES, preferencesPresence: 'unavailable' };
  }
}

function writeUserPreferences(config: UserPreferencesConfig): void {
  const onboarding =
    config.onboarding === undefined ? undefined : onboardingProgressSchema.parse(config.onboarding);
  const p = getUserPreferencesPath();
  const dir = path.dirname(p);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const flat: Record<string, FlatConfigValue> = {
    theme: config.theme,
    locale: config.locale,
    autoCheckUpdates: config.autoCheckUpdates ?? true,
  };
  if (config.updateManifestUrl) flat.updateManifestUrl = config.updateManifestUrl;
  if (config.readingFontFamily) flat.readingFontFamily = config.readingFontFamily;
  if (typeof config.readingFontWeight === 'number')
    flat.readingFontWeight = config.readingFontWeight;
  if (typeof config.readingFontScale === 'number') flat.readingFontScale = config.readingFontScale;
  if (typeof config.paragraphIndent === 'boolean') flat.paragraphIndent = config.paragraphIndent;
  if (typeof config.showWordCount === 'boolean') flat.showWordCount = config.showWordCount;
  if (typeof config.autoSaveEnabled === 'boolean') flat.autoSaveEnabled = config.autoSaveEnabled;
  if (typeof config.autoSaveInterval === 'number') flat.autoSaveInterval = config.autoSaveInterval;
  if (typeof config.spellCheck === 'boolean') flat.spellCheck = config.spellCheck;
  if (typeof config.wordCountGoal === 'number') flat.wordCountGoal = config.wordCountGoal;
  if (typeof config.editorLineHeight === 'number') flat.editorLineHeight = config.editorLineHeight;
  if (config.contextCompaction && typeof config.contextCompaction.redlinePercent === 'number') {
    flat['contextCompaction.redlinePercent'] = config.contextCompaction.redlinePercent;
  }
  const safeWallpaperUrl = sanitizeWallpaperUrl(config.wallpaperUrl);
  if (safeWallpaperUrl) flat.wallpaperUrl = safeWallpaperUrl;
  if (typeof config.wallpaperOpacity === 'number' && Number.isFinite(config.wallpaperOpacity)) {
    flat.wallpaperOpacity = Math.min(1, Math.max(0.1, config.wallpaperOpacity));
  }
  // 磨砂强度：**写时钳制** 0–50 整数（照 interfaceScale 写时钳制先例——越界值不先
  // 落盘）；NaN/Infinity 不写键（盘面保持干净可手改）。只写新键 wallpaperFrostBlur，
  // 旧布尔键不再写（读路径折算兜底存量，升级后首次保存自然收敛到新键）。
  if (typeof config.wallpaperFrostBlur === 'number' && Number.isFinite(config.wallpaperFrostBlur)) {
    flat.wallpaperFrostBlur = Math.min(50, Math.max(0, Math.round(config.wallpaperFrostBlur)));
  }
  // R8：界面缩放**写时钳制**（BMad CR 组4：读写两侧同守一道钳——此前只有读路径
  // clampInterfaceScale 自愈，越界值会先落盘，盘面短暂携带非法值）。有限数值落盘前
  // 钳回合法带；NaN/Infinity 仍不写键（盘面保持干净可手改）。
  if (typeof config.interfaceScale === 'number' && Number.isFinite(config.interfaceScale)) {
    flat.interfaceScale = clampInterfaceScale(config.interfaceScale);
  }
  // 09-12 usage-panel R5：用量保留窗**写时钳制** [7,730]（clamp-before-persist 保磁盘
  // 恒合法——越界值不先落盘，mirror interfaceScale 先例）；NaN/Infinity 不写键（盘面
  // 保持干净可手改）。
  if (typeof config.usageRetentionDays === 'number' && Number.isFinite(config.usageRetentionDays)) {
    flat.usageRetentionDays = clampUsageRetentionDays(config.usageRetentionDays);
  }
  // 09-29 UI 美化：外观五键**写时钳制**（mirror interfaceScale / wallpaperFrostBlur）——
  // 在场的枚举值落盘前归一（非法串 → 默认），布尔键仅真布尔落盘；缺席不写键（盘面保持
  // 干净可手改，读侧回默认）。
  if (config.windowMaterial !== undefined) {
    flat.windowMaterial = normalizeWindowMaterialPreference(config.windowMaterial);
  }
  if (config.themePalette !== undefined)
    flat.themePalette = normalizeThemePalette(config.themePalette);
  if (typeof config.transparencyEffects === 'boolean')
    flat.transparencyEffects = config.transparencyEffects;
  if (typeof config.animationEffects === 'boolean') flat.animationEffects = config.animationEffects;
  if (config.streamTextEffect !== undefined) {
    flat.streamTextEffect = normalizeStreamTextEffect(config.streamTextEffect);
  }
  if (typeof config.showPortraits === 'boolean') flat.showPortraits = config.showPortraits;
  if (config.closeBehavior !== undefined) {
    if (!isValidCloseBehavior(config.closeBehavior))
      throw new Error('preferences-invalid:closeBehavior');
    flat.closeBehavior = config.closeBehavior;
  }
  if (config.showTrayIcon !== undefined) {
    if (typeof config.showTrayIcon !== 'boolean')
      throw new Error('preferences-invalid:showTrayIcon');
    flat.showTrayIcon = config.showTrayIcon;
  }
  if (config.agyAcpQuotaSaver !== undefined) {
    if (typeof config.agyAcpQuotaSaver !== 'boolean')
      throw new Error('preferences-invalid:agyAcpQuotaSaver');
    flat.agyAcpQuotaSaver = config.agyAcpQuotaSaver;
  }
  if (config.agyAcpConservativeConcurrency !== undefined) {
    if (typeof config.agyAcpConservativeConcurrency !== 'boolean')
      throw new Error('preferences-invalid:agyAcpConservativeConcurrency');
    flat.agyAcpConservativeConcurrency = config.agyAcpConservativeConcurrency;
  }
  writeCustomThemeToFlatYaml(flat, config.customTheme);
  if (onboarding) flat.onboarding = JSON.stringify(onboarding);
  // Preserve usageRetentionDays, onboarding (when undefined), customTheme, tray prefs, and unrelated scalars on disk.
  if (existsSync(p)) {
    const previous = parseFlatYaml(readFileSync(p, 'utf-8'));
    if (
      config.usageRetentionDays === undefined &&
      typeof previous.usageRetentionDays === 'number' &&
      Number.isFinite(previous.usageRetentionDays)
    )
      flat.usageRetentionDays = clampUsageRetentionDays(previous.usageRetentionDays);
    if (config.closeBehavior === undefined && isValidCloseBehavior(previous.closeBehavior))
      flat.closeBehavior = previous.closeBehavior;
    if (config.showTrayIcon === undefined && typeof previous.showTrayIcon === 'boolean')
      flat.showTrayIcon = previous.showTrayIcon;
    if (config.agyAcpQuotaSaver === undefined && typeof previous.agyAcpQuotaSaver === 'boolean')
      flat.agyAcpQuotaSaver = previous.agyAcpQuotaSaver;
    if (
      config.agyAcpConservativeConcurrency === undefined &&
      typeof previous.agyAcpConservativeConcurrency === 'boolean'
    )
      flat.agyAcpConservativeConcurrency = previous.agyAcpConservativeConcurrency;
    if (config.onboarding === undefined && previous.onboarding !== undefined)
      flat.onboarding =
        typeof previous.onboarding === 'string'
          ? flatQuoted(previous.onboarding)
          : previous.onboarding;
    for (const [key, value] of Object.entries(previous)) {
      if (
        !(key in flat) &&
        !Object.hasOwn(config, key) &&
        !shouldDropRetainedCustomThemeKey(key, config) &&
        !Object.hasOwn(DEFAULT_USER_PREFERENCES, key) &&
        ![
          'updateManifestUrl',
          'readingFontFamily',
          'wallpaperUrl',
          'wallpaperFrost',
          'contextCompaction.redlinePercent',
          'preferencesPresence',
          'budgetSoftCny',
          'budgetHardCny',
        ].includes(key)
      ) {
        flat[key] = typeof value === 'string' ? flatQuoted(value) : value;
      }
    }
  }
  atomicWriteFileSync(p, stringifyFlatYaml(flat), 'utf-8');
}

let userPreferencesChangedListener:
  | ((next: UserPreferencesConfig, prev: UserPreferencesConfig) => void)
  | undefined;
export function setUserPreferencesChangedListener(
  listener: ((next: UserPreferencesConfig, prev: UserPreferencesConfig) => void) | undefined,
): void {
  userPreferencesChangedListener = listener;
}
function notifyUserPreferencesChanged(
  next: UserPreferencesConfig,
  prev: UserPreferencesConfig,
): void {
  if (!userPreferencesChangedListener) return;
  try {
    userPreferencesChangedListener(next, prev);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'user preferences observer failed (non-fatal)',
    );
  }
}
export function updateUserPreferencesFromMain(
  patch: Partial<UserPreferencesConfig>,
): UserPreferencesConfig {
  const prev = readUserPreferences();
  writeUserPreferences({ ...prev, ...patch });
  const next = readUserPreferences();
  if (
    next.agyAcpQuotaSaver !== prev.agyAcpQuotaSaver ||
    next.agyAcpConservativeConcurrency !== prev.agyAcpConservativeConcurrency
  ) {
    notifyAgyAcpQuotaPolicyChanged();
  }
  notifyUserPreferencesChanged(next, prev);
  return next;
}
export function readUserPreferencesFromDisk(): UserPreferencesConfig {
  return readUserPreferences();
}

/* ── Imported fonts ── */

function getFontsDir(): string {
  return path.join(app.getPath('userData'), 'fonts');
}

/** Enumerate fonts the user has imported into userData/fonts (filters macOS `._*` junk & oversized/.ttc files). */
function listImportedFonts(): ImportedFont[] {
  return listImportedFontsFromDir(getFontsDir());
}

/** Open a sheet-attached file picker, validate/copy chosen font files into userData/fonts, return the full list. */
async function importFonts(event?: IpcMainInvokeEvent): Promise<ImportedFont[]> {
  const result = await showOpenDialogForEvent(event, {
    properties: ['openFile', 'multiSelections'],
    filters: expandLinuxCaseInsensitiveFilters([
      { name: 'Fonts', extensions: IMPORTABLE_FONT_EXTENSIONS.map((e) => e.slice(1)) },
    ]),
  });
  if (result.canceled) return listImportedFonts();
  return importFontFilesToDir(result.filePaths, getFontsDir());
}

/* ── App wallpaper（08-25 全窗口背景；镜像 importFonts 范式）── */

let lastWallpaperVersion = 0;

function nextWallpaperVersion(): number {
  const now = Date.now();
  const next = now > lastWallpaperVersion ? now : lastWallpaperVersion + 1;
  lastWallpaperVersion = next;
  return next;
}

function getWallpaperDir(): string {
  return path.join(app.getPath('userData'), 'wallpaper');
}

function isRegularNonSymlinkFile(targetPath: string): boolean {
  try {
    const st = lstatSync(targetPath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function isStrictlyInsideDir(baseDir: string, candidatePath: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(candidatePath));
  return Boolean(
    rel && rel !== '.' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel),
  );
}

function isSameFilePath(a: string, b: string): boolean {
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  if (
    process.platform === 'win32' ? normA.toLowerCase() === normB.toLowerCase() : normA === normB
  ) {
    return true;
  }
  try {
    const realA = realpathSync.native(normA);
    const realB = realpathSync.native(normB);
    return process.platform === 'win32'
      ? realA.toLowerCase() === realB.toLowerCase()
      : realA === realB;
  } catch {
    return false;
  }
}

/**
 * Portable / drive-letter / private-profile move self-healing:
 * When a persisted `wallpaperUrl` points outside the current `getWallpaperDir()`
 * (or the old location no longer exists) while a regular non-symlink copy with the
 * same safe basename exists under the current `getWallpaperDir()`, rebind the URL
 * to the current wallpaper directory (preserving `?v=<digits>` if present).
 *
 * When no disk copy exists (e.g. external deletion or virtual URLs in unit tests),
 * returns `sanitizedUrl` untouched so the renderer can detect missing media and
 * existing preferences round-trip tests stay 100% compatible.
 */
function rebindWallpaperUrlIfMoved(sanitizedUrl: string | undefined): string | undefined {
  if (!sanitizedUrl) return undefined;
  const decoded = decodeWallpaperClosureFileUrl(sanitizedUrl);
  if (!decoded) return sanitizedUrl;
  let wallpaperDir: string;
  try {
    wallpaperDir = path.resolve(getWallpaperDir());
  } catch {
    return sanitizedUrl;
  }
  const decodedAbs = path.resolve(decoded.filePath);
  if (isStrictlyInsideDir(wallpaperDir, decodedAbs) && isRegularNonSymlinkFile(decodedAbs)) {
    return sanitizedUrl;
  }
  const segments = decoded.filePath.replace(/\\/g, '/').split('/').filter(Boolean);
  const basename = segments[segments.length - 1] ?? '';
  if (
    !basename ||
    basename === '.' ||
    basename === '..' ||
    basename.includes('/') ||
    basename.includes('\\') ||
    basename.includes('\0') ||
    path.basename(basename) !== basename ||
    !WALLPAPER_EXTENSIONS.includes(
      path.extname(basename).toLowerCase() as (typeof WALLPAPER_EXTENSIONS)[number],
    )
  ) {
    return sanitizedUrl;
  }
  const reboundPath = path.join(wallpaperDir, basename);
  if (!isStrictlyInsideDir(wallpaperDir, reboundPath) || !isRegularNonSymlinkFile(reboundPath)) {
    return sanitizedUrl;
  }
  try {
    const realDir = realpathSync.native(wallpaperDir);
    const realFile = realpathSync.native(reboundPath);
    if (!isStrictlyInsideDir(realDir, realFile)) {
      return sanitizedUrl;
    }
  } catch {
    return sanitizedUrl;
  }
  return `${encodeWallpaperClosureFileUrl(reboundPath)}${decoded.querySuffix}`;
}

/**
 * Open a file picker (single image), validate & copy the chosen file into
 * `userData/wallpaper/<basename>` (same-name re-import overwrites, stale files
 * removed after write), and return a cache-busted `closure-file:///` URL (`?v=<ts>`).
 * Returns null only when the dialog is canceled.
 * Throws stable error-code-prefixed Errors (`WALLPAPER_INVALID_FILE`,
 * `WALLPAPER_FILE_TOO_LARGE`, `WALLPAPER_IMPORT_FAILED`) on validation/IO failure.
 */
async function importWallpaper(event?: IpcMainInvokeEvent): Promise<{ url: string } | null> {
  const result = await showOpenDialogForEvent(event, {
    properties: ['openFile'],
    filters: expandLinuxCaseInsensitiveFilters([
      { name: 'Images', extensions: WALLPAPER_EXTENSIONS.map((e) => e.slice(1)) },
    ]),
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const src = result.filePaths[0];
  const ext = path.extname(src).toLowerCase();
  if (!WALLPAPER_EXTENSIONS.includes(ext as (typeof WALLPAPER_EXTENSIONS)[number])) {
    throw new Error('WALLPAPER_INVALID_FILE: unsupported wallpaper image extension');
  }
  const baseName = path.basename(src);
  if (!baseName || baseName === '.' || baseName === '..' || baseName.includes('\0')) {
    throw new Error('WALLPAPER_INVALID_FILE: invalid wallpaper filename');
  }
  let srcStat: Stats;
  try {
    srcStat = lstatSync(src);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), code },
      'wallpaper import: failed to inspect source file',
    );
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new Error('WALLPAPER_INVALID_FILE: wallpaper source file does not exist');
    }
    throw new Error('WALLPAPER_IMPORT_FAILED: unable to inspect wallpaper source file');
  }
  if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
    throw new Error('WALLPAPER_INVALID_FILE: wallpaper source must be a regular file');
  }
  if (srcStat.size > MAX_WALLPAPER_FILE_BYTES) {
    throw new Error('WALLPAPER_FILE_TOO_LARGE: wallpaper file exceeds 30 MiB limit');
  }

  const dir = getWallpaperDir();
  const normalizedName = normalizeWallpaperFileName(src);
  const dest = path.join(dir, normalizedName);
  const sameFile = isSameFilePath(src, dest);
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    if (!sameFile) {
      try {
        if (lstatSync(dest).isSymbolicLink()) {
          rmSync(dest, { force: true });
        }
      } catch {
        // dest does not exist yet
      }
      copyFileSync(src, dest);
    }
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'wallpaper import: failed to copy wallpaper file',
    );
    throw new Error('WALLPAPER_IMPORT_FAILED: failed to copy wallpaper file');
  }

  // Clean up any stale wallpaper files after the new copy is safely in place.
  const foldWallpaperKey = (name: string) =>
    process.platform === 'win32' || process.platform === 'darwin'
      ? name.normalize('NFC').toLowerCase()
      : name;
  const keepKey = foldWallpaperKey(normalizedName);
  try {
    for (const name of readdirSync(dir)) {
      const entryKey = foldWallpaperKey(name);
      if (entryKey === keepKey) continue;
      try {
        rmSync(path.join(dir, name), { recursive: true, force: true });
      } catch (cleanupErr) {
        getLogger().warn(
          {
            err: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
            file: name,
          },
          'wallpaper import: failed to remove stale wallpaper entry (non-fatal)',
        );
      }
    }
  } catch (listErr) {
    getLogger().warn(
      { err: listErr instanceof Error ? listErr.message : String(listErr) },
      'wallpaper import: failed to list wallpaper directory during cleanup (non-fatal)',
    );
  }

  // Per-segment RFC3986 + CSS-safe encoding (preserves Windows drive / UNC) + monotonic cache-buster.
  return { url: `${encodeWallpaperClosureFileUrl(dest)}?v=${nextWallpaperVersion()}` };
}

/** Delete every file inside `userData/wallpaper` (the directory itself is kept). */
function clearWallpaper(): void {
  const dir = getWallpaperDir();
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    try {
      rmSync(path.join(dir, name), { recursive: true, force: true });
    } catch {
      // Skip entries that can't be removed; the rest still clear.
    }
  }
}

/* ── Resolver helpers reused by gateway / story-sync IPC ── */

export function readRedactedModelConfigFromDisk(): ModelConfig {
  return readModelConfig({ redactSecrets: true });
}

export function readModelConfigFromDisk(): ModelConfig {
  const config = readModelConfig();
  if (config.keys.some((key) => isGoogleProtocol(key.protocol) && !key.google)) {
    throw new Error('google-config-invalid: fix the selected Google connection');
  }
  return config;
}

/**
 * Parse a save-side `ModelConfig` while deferring `enhancedGeneration` cross-field
 * validation to the caller's `enhancedGenerationConfigIssues(..., { allowRuntimeDeterministicFallback: true })`
 * check so both `config:save-model` and `updateModelConfigFromMain` stay aligned with
 * runtime capture when directModel/taggedRetry/tvdModel is armed without an evaluator.
 */
function parseModelConfigForSave(raw: ModelConfig) {
  const normalized = normalizeTaskModelsForParse(raw);
  const rawEnhanced = Object.hasOwn(raw, 'enhancedGeneration') ? raw.enhancedGeneration : undefined;
  const parsedEnhanced =
    rawEnhanced === undefined ? undefined : enhancedGenerationConfigSchema.parse(rawEnhanced);
  const { enhancedGeneration: _omitEnhanced, ...withoutEnhanced } = normalized;
  const parsed = modelConfigSaveSchema.parse(withoutEnhanced);
  if (parsedEnhanced !== undefined) {
    parsed.enhancedGeneration = parsedEnhanced;
  }
  return parsed;
}

/**
 * Main-process atomic read-mutate-persist helper for internal services
 * (e.g. OpenRouter PKCE sync/signOut and local H2O-Lightning-4B bindDefault).
 * Reuses `readModelConfig()` + `modelConfigSaveSchema` + sidecar preservation
 * and returns the freshly persisted `ModelConfig`.
 */
export function updateModelConfigFromMain(
  mutator: (current: ModelConfig) => ModelConfig,
): ModelConfig {
  const before = readModelConfig();
  const candidate = mutator(structuredClone(before));
  const parsed = parseModelConfigForSave(candidate);
  if (!Object.hasOwn(candidate, 'enhancedGeneration')) {
    parsed.enhancedGeneration = before.enhancedGeneration;
  }
  if (parsed.enhancedGeneration) {
    // Align internal main-process saves (e.g. OpenRouter sync / H2O bindDefault) with config:save-model & runtime capture.
    const issues = enhancedGenerationConfigIssues(parsed.enhancedGeneration, parsed.keys, {
      allowRuntimeDeterministicFallback: true,
    });
    if (issues.length) throw new Error(`enhanced-generation-config-invalid:${issues.join('; ')}`);
  }
  if (!Object.hasOwn(candidate, 'decisionRouting')) {
    parsed.decisionRouting = before.decisionRouting;
  }
  if (parsed.decisionRouting) {
    const issues = decisionRoutingConfigIssues(parsed.decisionRouting, parsed.keys);
    if (issues.length) throw new Error(`decision-routing-config-invalid:${issues.join('; ')}`);
  }
  for (const key of parsed.keys) {
    if (
      !key.decision ||
      key.apiKey ||
      key.decision.backend === 'semif' ||
      key.decision.backend === 'llama-systemone'
    )
      continue;
    const previous = before.keys.find((old) => old.id === key.id);
    if (!previous?.apiKey || JSON.stringify(previous.decision) !== JSON.stringify(key.decision)) {
      throw new Error('decision-key-required-for-selected-connection');
    }
  }
  for (const key of parsed.keys) {
    if (isGoogleProtocol(key.protocol) && /^Bearer\s/i.test(key.apiKey ?? '')) {
      throw new Error('google-oauth-token-is-not-an-api-key');
    }
    if (!isGoogleProtocol(key.protocol) || key.protocol === 'google-vertex' || key.apiKey) continue;
    const previous = before.keys.find((old) => old.id === key.id);
    if (
      !previous?.apiKey ||
      previous.protocol !== key.protocol ||
      previous.baseUrl !== key.baseUrl ||
      previous.google?.identity !== key.google?.identity
    ) {
      throw new Error('google-endpoint-key-required-for-selected-identity');
    }
  }
  const effectivePools = Object.hasOwn(candidate, 'pools') ? parsed.pools : readTaskModelPools();
  const effectiveEmbeddingBackend = Object.hasOwn(candidate, 'embeddingBackend')
    ? parsed.embeddingBackend
    : before.embeddingBackend;
  const preserveActivePreset = preservedActivePreset(before, parsed.taskModels);
  writeModelConfig({ ...parsed, pools: effectivePools }, [], {
    activePreset: preserveActivePreset,
  });
  writeEmbeddingBackend(effectiveEmbeddingBackend);
  return readModelConfig();
}

function preservedActivePreset(
  before: ModelConfig,
  nextTaskModels: ModelConfig['taskModels'],
): string | undefined {
  return before.activePreset && JSON.stringify(nextTaskModels) === JSON.stringify(before.taskModels)
    ? before.activePreset
    : undefined;
}

type CodexConnectionChange = (
  publications: readonly CodexConfigPublication[],
  publish: CodexConfigPublisher,
) => Promise<void>;
let codexConnectionChange: CodexConnectionChange | undefined;

export function setCodexLoginConnectionChangeHandler(handler: CodexConnectionChange): void {
  codexConnectionChange = handler;
}

function codexPublicationSelection(key: ApiKeyEntry): CodexPublicationSelection {
  return {
    protocol: key.protocol,
    ...(key.cliExecutable ? { executable: key.cliExecutable } : {}),
    ...(key.cliConfigRef ? { configRef: key.cliConfigRef } : {}),
  };
}
function codexPublicationFile(providerId: string): string {
  const directory = path.resolve(getKeysDir());
  const resolved = realpathSync(directory);
  if (
    (process.platform === 'win32'
      ? resolved.toLowerCase() !== directory.toLowerCase()
      : resolved !== directory) ||
    lstatSync(directory).isSymbolicLink()
  )
    throw new Error('codex-login-publication-uncertain');
  const file = path.resolve(directory, `${providerId}.yaml`);
  if (path.dirname(file) !== directory) throw new Error('codex-login-invalid-operation');
  return file;
}
function codexFileIdentity(file: string): CodexConfigPublication['originalFile'] {
  const value = lstatSync(file, { bigint: true });
  if (!value.isFile() || value.isSymbolicLink() || value.nlink !== 1n)
    throw new Error('codex-login-publication-uncertain');
  return {
    dev: String(value.dev),
    ino: String(value.ino),
    size: String(value.size),
    mtimeNs: String(value.mtimeNs),
  };
}
function sameCodexFile(file: string, expected: CodexConfigPublication['originalFile']): boolean {
  return JSON.stringify(codexFileIdentity(file)) === JSON.stringify(expected);
}
function codexDeletionWitness(proof: CodexConfigPublication): string {
  if (!/^[0-9a-f-]{36}$/.test(proof.nonce)) throw new Error('codex-login-invalid-operation');
  return path.join(
    path.dirname(codexPublicationFile(proof.providerId)),
    `.codex-retired-${proof.providerId}-${proof.nonce}`,
  );
}
export function inspectCodexConfigPublication(
  proof: CodexConfigPublication,
  signal?: AbortSignal,
): CodexPublicationState {
  signal?.throwIfAborted();
  try {
    const file = codexPublicationFile(proof.providerId);
    const key = readModelConfig().keys.find((entry) => entry.id === proof.providerId);
    if (key && proof.after !== null) {
      codexFileIdentity(file);
      const raw = parseFlatYaml(readFileSync(file, 'utf8'));
      if (
        raw.closureCodexPublication === proof.nonce &&
        JSON.stringify(codexPublicationSelection(key)) === JSON.stringify(proof.after)
      )
        return 'published';
    }
    if (!key && proof.after === null) {
      const witness = codexDeletionWitness(proof);
      if (existsSync(witness) && sameCodexFile(witness, proof.originalFile)) return 'published';
    }
    if (
      key &&
      JSON.stringify(codexPublicationSelection(key)) === JSON.stringify(proof.before) &&
      sameCodexFile(file, proof.originalFile)
    )
      return 'unpublished';
  } catch {
    /* No same-text or missing-row inference can stand in for a commit witness. */
  }
  return 'uncertain';
}

export function readSavedCodexLoginConnection(
  providerId: string,
  signal: AbortSignal,
): SavedCodexConnection {
  signal.throwIfAborted();
  const key = readModelConfig().keys.find((entry) => entry.id === providerId);
  if (!key) throw new Error('codex-login-provider-deleted');
  if (key.protocol !== 'codex-cli') throw new Error('codex-login-stale-selection');
  // Empty, explicitly authored image connections may sign in before catalog discovery.
  // Existing text-only records remain retired; do not relabel their models.
  if (key.models.length > 0 && !key.models.some((model) => model.capability === 'image')) {
    throw new Error('codex-cli-retired-manual-reselect');
  }
  return {
    providerId,
    selectionRevision: JSON.stringify(key),
    ...(key.cliExecutable ? { executable: key.cliExecutable } : {}),
    ...(key.cliConfigRef ? { configRef: key.cliConfigRef } : {}),
  };
}

export function assertSavedCodexLoginConnection(
  snapshot: SavedCodexConnection,
  signal: AbortSignal,
): void {
  if (
    readSavedCodexLoginConnection(snapshot.providerId, signal).selectionRevision !==
    snapshot.selectionRevision
  ) {
    throw new Error('codex-login-stale-selection');
  }
}

export function attachCodexLoginConfigRef(
  snapshot: SavedCodexConnection,
  configRef: string,
  signal: AbortSignal,
): void {
  assertSavedCodexLoginConnection(snapshot, signal);
  if (!/^codex-dedicated:v1:[A-Za-z0-9_-]{16,128}$/.test(configRef))
    throw new Error('codex-login-invalid-operation');
  const config = readModelConfig();
  writeModelConfig(
    {
      ...config,
      keys: config.keys.map((key) =>
        key.id === snapshot.providerId ? { ...key, cliConfigRef: configRef } : key,
      ),
    },
    [],
    { activePreset: config.activePreset },
  );
  if (
    readModelConfig().keys.find((key) => key.id === snapshot.providerId)?.cliConfigRef !== configRef
  ) {
    throw new Error('codex-login-write-unconfirmed');
  }
}

function _getModelDirForTest(): string {
  return getModelDir();
}

/* ── VS1 KB: embedding-model swap → reindex (CR-01 / AC7) ── */
//
// `config:save-model` has no projectId context (settings are global). When the
// embedding-model designation changes, the derived vector index of EVERY project
// must be rebuilt: vectors are not comparable across models (research
// `embedding-model-swap-compatibility-2026-07-23.md` §2.4 — different models live
// in different geometric spaces even at the same dim), so the old vectors are
// meaningless under the new model. VS1 is single-project; multi-project = full
// sweep, which is the correct global behavior on a model swap (the vec0 table is
// shared across projects, and every project's vectors must re-embed).

/**
 * Pure predicate (CR-01): did the embedding-model designation change between two
 * configs? Deep-equal on `{keyId, modelId}`. Both-absent → false (no change);
 * exactly one absent → true (designation added or removed); both present but
 * differing in keyId or modelId → true. Treats `null` and `undefined` alike
 * (absent). Exported for unit testing.
 */
export function embeddingModelChanged(
  before: ModelRef | undefined | null,
  after: ModelRef | undefined | null,
): boolean {
  const a = before ?? undefined;
  const b = after ?? undefined;
  if (a === undefined && b === undefined) return false;
  if (a === undefined || b === undefined) return true;
  return a.keyId !== b.keyId || a.modelId !== b.modelId;
}

/**
 * Reindex every project that has `closure_entry` rows under the newly-saved
 * embedding model (CR-01/AC7). Reads `SELECT DISTINCT project_id FROM
 * closure_entry` and calls `reindexAll(projectId)` for each. Best-effort: a
 * per-project failure is logged and the loop continues (one bad project must not
 * abort the others); the whole sweep is wrapped so a config save NEVER fails due
 * to a reindex error. Exported for unit testing (with a mocked getDb/reindexAll).
 *
 * dogfood #39（T2 Batch C1，2026-08-25）两处扩展：
 * - **恢复面补章源**：`entry_vec` 的 dim 重建是全库事件（DROP 时 E1 迁移清
 *   `content_hash` → 章源行 pending），而 `reindexAll` 只重嵌 project_assets——不补
 *   章源则扫后索引永远 stale（启动 reconcile 的 stale 判定会每次启动重扫、永不收敛）。
 *   mirror 手动重建（`closureIndexIpc`）的五源恢复面。
 * - **`opts.force`**：缺省 `true`（save-model 触发 = 授权的模型迁移，全量重嵌）。
 *   启动 reconcile 的「仅 pending 积压、模型一致」形态传 `false`——健康行 hash-skip
 *   零成本，只重试待补行（向量空间未变，重嵌健康行是纯浪费）。章摘要 skip 谓词含存量
 *   模型比对（CR-T2-001：同维换模型 hash 不清时仍重嵌到新模型，非只靠 force）。craft 表
 *   （closure_craft_vec）是独立 vec0 表 + 独立 dim 处理，`reindexAllCraft` 恒 force
 *   （craft 库小，全量成本有界）。
 *
 * CR-T2-003/013（dogfood T2 patch 批，2026-08-25）三处修补：
 * - **幽灵项目行清理**：`closure_entry.project_id` 查不到注册库 path（项目已注销/注册表
 *   被清）的行是派生垃圾——其 pending 计入全局 degraded 判定，令 reconcile 每次启动
 *   空转重扫永不收敛。扫中逐 project 清除（closure_entry 触发器同步 FTS；entry_vec 按
 *   project_id 删，gated vec 扩展），warn 留痕。防御性：软归档（deleted_at）项目仍可从
 *   回收站恢复，getProjectById 不滤 deleted_at → 不会被清。
 * - **craft 侧同谓词分档**：`opts.configuredModelId` 提供时按 `isVectorArmDegraded` 判
 *   craft 库真降级才跑 `reindexAllCraft`（其内部恒 force 整库重嵌）——否则启动 reconcile
 *   的仅积压形态会每次启动全量重嵌 craft（ADR-12 投入纪律）。undefined（无法判定，旧
 *   调用方/测试直调）→ 保守跑（mirror 旧行为）；null（未配置模型）→ 不跑（predicate
 *   语义：未配置 ≠ 降级）。调用方：启动 reconcile 传已解析的 modelId；save-model 传
 *   `parsed.embeddingModel?.modelId ?? null`。
 * - **`listChapterSummaries` try 包裹**：db 关闭/表缺失时枚举抛错不得逃出循环（否则剩余
 *   项目与 craft 重嵌全部被跳过，违背单项目失败不中止）——warn 后 continue 该项目摘要面。
 */
export async function reindexAllForChangedModel(
  opts: { force?: boolean; configuredModelId?: string | null } = {},
): Promise<void> {
  const { rebuildRegisteredVectorSources } = await import('../db/vectorRebuild');
  const report = await rebuildRegisteredVectorSources({ force: opts.force });
  getLogger().info(
    {
      registeredWorks: report.registeredWorks,
      originalUnits: report.originalUnits,
      gaps: report.gaps,
      payloads: report.payloads,
    },
    'embedding sweep observed original writers; pending and unknown remain explicit',
  );
}
/* ── C3.2 W2 多套预设：taskPresets:* 四通道（list / save / apply / delete）──
 *
 * 存储：`~/.orison/model/task-model-presets/<name>.yaml`，一预设一档，档内形状与
 * task-models.yaml 同构（flat `slot.*` 键——writeTaskModels 同一投影器，零第二
 * 口径）。读侧复用 readTaskModelSlots 的容错 reader（旁路 mtime 缓存）；save =
 * 当前指派全量快照；apply = 预设整组写回主 sidecar + 落 activePreset；delete =
 * 删档，删到活动档时清标记（当前指派不动）。全部模式 A 类型化结果——预期内用户
 * 失败（名字非法/档不存在/无指派可存）不 throw（spec shell/ipc-handlers 契约）。
 */

function taskPresetPath(name: string): string {
  return path.join(getTaskModelPresetsDir(), `${name}.yaml`);
}

/** Parse + validate the preset name (zod 响亮拒绝 → 模式 A code). */
function parsePresetName(name: unknown): string | null {
  const parsed = taskPresetNameSchema.safeParse(name);
  return parsed.success ? parsed.data : null;
}

function listTaskPresets(): TaskPresetSummary[] {
  const dir = getTaskModelPresetsDir();
  if (!existsSync(dir)) return [];
  const presets: TaskPresetSummary[] = [];
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.yaml'))
    .sort()) {
    // CR-3: the stem must itself be a legal preset name — a hand-dropped file
    // like `my.preset.yaml` can never be applied/deleted by name (zod rejects
    // the dot), so listing it would create a dead-end UI entry. Skip + warn.
    const stem = file.replace(/\.yaml$/, '');
    if (!taskPresetNameSchema.safeParse(stem).success) {
      getLogger().warn(
        { file },
        'task preset file name is not a legal preset name — skipped in list',
      );
      continue;
    }
    try {
      // Same lenient reader as the primary sidecar (path param, cache bypassed).
      // A preset whose every entry is bad normalizes to undefined → not listed
      // (warn already logged by the reader — hand-edit friendliness, CR-005).
      const slots = readTaskModelSlots(path.join(dir, file));
      if (!slots) continue;
      const assignments = Object.values(slots);
      presets.push({
        name: stem,
        slotCount: assignments.length,
        hasFallbacks: assignments.some((a) => (a?.fallbacks?.length ?? 0) > 0),
      });
    } catch (err) {
      // readTaskModelSlots never throws by design — this belt keeps a future
      // regression from turning one bad preset into a dead settings page.
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), file },
        'task preset read failed — skipped in list',
      );
    }
  }
  return presets;
}

function saveTaskPreset(input: { name: string }): TaskPresetMutationResult {
  const name = parsePresetName(input?.name);
  if (!name) return { ok: false, error: 'invalid-name' };
  // Snapshot the CURRENT assignments (full fidelity: refs + thinking policy +
  // fallback chains — writeTaskModels is the single projection, so whatever the
  // sidecar round-trips, the preset round-trips).
  const slots = readTaskModelSlots();
  if (!slots || Object.keys(slots).length === 0) return { ok: false, error: 'no-slots' };
  try {
    writeTaskModels(slots, { filePath: taskPresetPath(name) });
    return { ok: true };
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), name },
      'task preset save failed',
    );
    return { ok: false, error: 'operation-failed' };
  }
}

function applyTaskPreset(input: { name: string }): TaskPresetMutationResult {
  const name = parsePresetName(input?.name);
  if (!name) return { ok: false, error: 'invalid-name' };
  const presetPath = taskPresetPath(name);
  if (!existsSync(presetPath)) return { ok: false, error: 'not-found' };
  const slots = readTaskModelSlots(presetPath);
  if (!slots || Object.keys(slots).length === 0) return { ok: false, error: 'not-found' };
  try {
    // 既有保存语义：the lenient reader only emits schema-legal shapes; the zod
    // parse here is the loud gate (design §5 — 非法指派响亮拒绝不半套写入). A
    // violation throws → typed operation-failed, disk untouched.
    const validated = taskModelRecordSchema.parse(slots);
    // Same writer as the manual save path, plus the ONLY extra key: the
    // activePreset marker. Renderer store refreshes via config:load-model.
    // 9.8 W1: presets are SLOT snapshots only — pass the current on-disk pools
    // through so applying a preset doesn't silently delete them (apply writes
    // the whole file).
    writeTaskModels(validated, { activePreset: name, pools: readTaskModelPools() });
    invalidateModelConfigCache();
    return { ok: true };
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), name },
      'task preset apply failed — task-models sidecar left untouched',
    );
    return { ok: false, error: 'operation-failed' };
  }
}

function deleteTaskPreset(input: { name: string }): TaskPresetMutationResult {
  const name = parsePresetName(input?.name);
  if (!name) return { ok: false, error: 'invalid-name' };
  const presetPath = taskPresetPath(name);
  if (!existsSync(presetPath)) return { ok: false, error: 'not-found' };
  // Capture BEFORE the rm: CR-12's dangling-marker reconcile makes a post-rm
  // readActiveTaskPreset() report unset (the preset file is gone), which would
  // silently skip the marker-clearing rewrite below.
  const wasActive = readActiveTaskPreset() === name;
  try {
    rmSync(presetPath, { force: true });
    invalidateModelConfigCache();
    // Marker linkage: deleting the ACTIVE preset clears the marker while the
    // current assignments stay untouched — rewrite the primary sidecar from its
    // own slots (writeTaskModels projects slots only, so the key drops; an
    // all-auto sidecar normalizes to file removal, which also clears it).
    // 9.8 W1: pools preserved through the rewrite (same file, mirror apply path).
    if (wasActive) {
      const slots = readTaskModelSlots();
      const pools = readTaskModelPools();
      if (slots) {
        writeTaskModels(slots, { pools });
      } else if (pools) {
        // Slots empty but pools remain — the file must survive (9.8 W1 file
        // retention rule); rewrite slots-free with pools so the marker drops.
        writeTaskModels(undefined, { pools });
      } else if (existsSync(getTaskModelsPath())) {
        // CR-1: lenient-read failure — writeTaskModels(undefined) means "clear"
        // and would DELETE the assignments file. Skip the rewrite and keep the
        // partial success (the preset file IS gone); the marker stays as a
        // dangling key the reader now tolerates (CR-12 reconcile).
        getLogger().warn(
          { name },
          'task preset delete: sidecar read failed — activePreset marker left in place, assignments untouched',
        );
      }
    }
    return { ok: true };
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), name },
      'task preset delete failed',
    );
    return { ok: false, error: 'operation-failed' };
  }
}

let embeddingConfigurationChanged: (() => void) | undefined;
/** Main owns selection synchronization and the subsequent target-generation rebuild. */
export function setEmbeddingConfigurationChanged(listener: (() => void) | undefined): void {
  embeddingConfigurationChanged = listener;
}

let craftKbLocaleReindexOverride: (() => Promise<void>) | null = null;
let craftKbLocaleReindexTimer: ReturnType<typeof setTimeout> | null = null;
let craftKbLocaleReindexAbort: AbortController | null = null;
let craftKbLocaleReindexGeneration = 0;

/** Debounce rapid language browsing (e.g. zh-CN -> ja-JP -> en-US -> zh-CN) before reindexing. */
const CRAFT_KB_LOCALE_REINDEX_DEBOUNCE_MS = 1_500;

/** Test seam for observing or stubbing craft-kb locale hot-reindex without opening SQLite. */
export function _setCraftKbLocaleReindexForTest(fn: (() => Promise<void>) | null): void {
  craftKbLocaleReindexOverride = fn;
  if (craftKbLocaleReindexTimer !== null) {
    clearTimeout(craftKbLocaleReindexTimer);
    craftKbLocaleReindexTimer = null;
  }
  craftKbLocaleReindexAbort?.abort(new Error('craft-kb-locale-reindex-reset'));
  craftKbLocaleReindexAbort = null;
  craftKbLocaleReindexGeneration += 1;
}

async function triggerCraftKbLocaleReindex(nextLocale: string): Promise<void> {
  if (craftKbLocaleReindexOverride) {
    try {
      await craftKbLocaleReindexOverride();
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), nextLocale },
        'craft KB hot-reindex skipped after locale change (non-fatal)',
      );
    }
    return;
  }

  // Supersede any pending or in-flight locale reindex immediately so stale locale
  // passes stop cleanly instead of racing concurrently and spamming source-changed errors.
  if (craftKbLocaleReindexTimer !== null) {
    clearTimeout(craftKbLocaleReindexTimer);
    craftKbLocaleReindexTimer = null;
  }
  craftKbLocaleReindexAbort?.abort(new Error('craft-kb-locale-superseded'));
  craftKbLocaleReindexAbort = null;
  const generation = ++craftKbLocaleReindexGeneration;

  const timer = setTimeout(() => {
    craftKbLocaleReindexTimer = null;
    if (generation !== craftKbLocaleReindexGeneration) return;
    const controller = new AbortController();
    craftKbLocaleReindexAbort = controller;
    void (async () => {
      try {
        const { isDbOpen } = await import('../db/index');
        if (
          !isDbOpen() ||
          controller.signal.aborted ||
          generation !== craftKbLocaleReindexGeneration
        )
          return;
        const { isEmbeddingSweepInflight, runWithEmbeddingSweepGate, waitForEmbeddingSweepIdle } =
          await import('../db/embeddingSweepGate');
        const { scanAndReindexCraftKb } = await import('../db/closureCraftIndexer');
        while (isEmbeddingSweepInflight()) {
          await waitForEmbeddingSweepIdle();
          if (
            controller.signal.aborted ||
            generation !== craftKbLocaleReindexGeneration ||
            !isDbOpen()
          )
            return;
        }
        await runWithEmbeddingSweepGate(async () => {
          if (
            controller.signal.aborted ||
            generation !== craftKbLocaleReindexGeneration ||
            !isDbOpen()
          )
            return;
          await scanAndReindexCraftKb({ signal: controller.signal });
        });
      } catch (err) {
        if (controller.signal.aborted || generation !== craftKbLocaleReindexGeneration) return;
        getLogger().warn(
          { err: err instanceof Error ? err.message : String(err), nextLocale },
          'craft KB hot-reindex skipped after locale change (non-fatal)',
        );
      } finally {
        if (craftKbLocaleReindexAbort === controller) {
          craftKbLocaleReindexAbort = null;
        }
      }
    })();
  }, CRAFT_KB_LOCALE_REINDEX_DEBOUNCE_MS);
  (timer as { unref?: () => void }).unref?.();
  craftKbLocaleReindexTimer = timer;
}

export function registerConfigIpc() {
  // Authorize userData/wallpaper as readable-only static root (importWallpaper/clearWallpaper own writes).
  allowReadableStaticRoot(getWallpaperDir());
  registerGuardedIpc('config:select-google-credential', {
    frame: 'main',
    handler: async (event, input: unknown) => {
      const selection = googleCredentialSelectionSchema.parse(input);
      const defaultPath = resolveLinuxGcloudDefaultPath();
      const picked = await showOpenDialogForEvent(event, {
        ...(defaultPath ? { defaultPath } : {}),
        properties: ['openFile'],
        filters: expandLinuxCaseInsensitiveFilters([
          { name: 'Official authorized_user ADC JSON', extensions: ['json'] },
        ]),
      });
      if (picked.canceled || !picked.filePaths[0]) return null;
      const { importSelectedGoogleCredential } = await import(
        '../runtime/piDurable/googleCredentials'
      );
      return importSelectedGoogleCredential(picked.filePaths[0], selection);
    },
  });
  registerGuardedIpc('config:load-model', {
    frame: 'main',
    syncPrecheck: true,
    handler: () => readModelConfig({ redactSecrets: true }),
  });
  registerGuardedIpc('config:save-model', {
    frame: 'main',
    handler: async (_event, config: ModelConfig) => {
      const selectionObserver = embeddingConfigurationChanged;
      // Resolve before persistence; no asynchronous import gap after committing selection.
      const resolveEmbedding = selectionObserver
        ? (await import('./modelGatewayIpc')).resolveEmbeddingModel
        : undefined;
      // Capture the PRE-save embedding-model designation, then persist. The parse
      // validates the renderer payload (and is the source of `after`).
      // CR-18（09-12 子2 CR 批）：parse 前过 taskModels lenient 归一——slot 的空
      // `fallbacks: []` 归一为缺席（空链 ≡ 无链），不砖死整次 parse；非空链严格面不变。
      const before = readModelConfig();
      const parsed = parseModelConfigForSave(config);
      // Saves from a client that does not manage enhancement or decision-routing settings preserve them.
      parsed.enhancedGeneration ??= before.enhancedGeneration;
      if (parsed.enhancedGeneration) {
        // P0 B-06: Align save-time validation with runtime capture (allowRuntimeDeterministicFallback: true).
        const issues = enhancedGenerationConfigIssues(parsed.enhancedGeneration, parsed.keys, {
          allowRuntimeDeterministicFallback: true,
        });
        if (issues.length)
          throw new Error(`enhanced-generation-config-invalid:${issues.join('; ')}`);
      }
      parsed.decisionRouting ??= before.decisionRouting;
      if (parsed.decisionRouting) {
        const issues = decisionRoutingConfigIssues(parsed.decisionRouting, parsed.keys);
        if (issues.length) throw new Error(`decision-routing-config-invalid:${issues.join('; ')}`);
      }
      for (const key of parsed.keys) {
        if (
          !key.decision ||
          key.apiKey ||
          key.decision.backend === 'semif' ||
          key.decision.backend === 'llama-systemone'
        )
          continue;
        const previous = before.keys.find((old) => old.id === key.id);
        if (!previous?.apiKey || JSON.stringify(previous.decision) !== JSON.stringify(key.decision))
          throw new Error('decision-key-required-for-selected-connection');
      }
      // A redaction sentinel can keep only the same selected Google endpoint identity.
      // Refuse before publication/deletion; never carry another channel's stored credential into Google.
      for (const key of parsed.keys) {
        if (isGoogleProtocol(key.protocol) && /^Bearer\s/i.test(key.apiKey ?? ''))
          throw new Error('google-oauth-token-is-not-an-api-key');
        if (!isGoogleProtocol(key.protocol) || key.protocol === 'google-vertex' || key.apiKey)
          continue;
        const previous = before.keys.find((old) => old.id === key.id);
        if (
          !previous?.apiKey ||
          previous.protocol !== key.protocol ||
          previous.baseUrl !== key.baseUrl ||
          previous.google?.identity !== key.google?.identity
        )
          throw new Error('google-endpoint-key-required-for-selected-identity');
      }
      // Absent `pools` preserves on-disk pools; explicit `{}` intentionally clears them.
      const effectivePools = parsed.pools !== undefined ? parsed.pools : readTaskModelPools();
      const effectiveEmbeddingBackend = Object.hasOwn(config, 'embeddingBackend')
        ? parsed.embeddingBackend
        : before.embeddingBackend;
      const preserveActivePreset = preservedActivePreset(before, parsed.taskModels);
      const publications: CodexConfigPublication[] = [];
      for (const old of before.keys) {
        if (old.protocol !== 'codex-cli' || !old.cliConfigRef?.startsWith('codex-dedicated:v1:'))
          continue;
        const next = parsed.keys.find((key) => key.id === old.id);
        if (
          !next ||
          JSON.stringify(codexPublicationSelection(next)) !==
            JSON.stringify(codexPublicationSelection(old))
        ) {
          publications.push({
            providerId: old.id,
            nonce: randomUUID(),
            before: codexPublicationSelection(old),
            after: next ? codexPublicationSelection(next) : null,
            originalFile: codexFileIdentity(codexPublicationFile(old.id)),
          });
        }
      }
      let consumed = false;
      const publish = () => {
        if (consumed) throw new Error('codex-login-invalid-operation');
        consumed = true;
        try {
          if (
            JSON.stringify(readModelConfig()) !== JSON.stringify(before) ||
            publications.some(
              (proof) => !sameCodexFile(codexPublicationFile(proof.providerId), proof.originalFile),
            )
          ) {
            throw new CodexConfigNotPublishedError();
          }
        } catch {
          throw new CodexConfigNotPublishedError();
        }
        writeModelConfig({ ...parsed, pools: effectivePools }, publications, {
          activePreset: preserveActivePreset,
        });
        if (publications.some((proof) => inspectCodexConfigPublication(proof) !== 'published'))
          throw new Error('codex-login-publication-uncertain');
      };
      try {
        if (codexConnectionChange) await codexConnectionChange(publications, publish);
        else if (publications.length) throw new Error('codex-login-publication-unavailable');
        else publish();
      } catch (error) {
        if (
          consumed &&
          !(error instanceof CodexConfigNotPublishedError) &&
          publications.some((proof) => inspectCodexConfigPublication(proof) !== 'unpublished')
        ) {
          throw new Error('codex-login-publication-uncertain', { cause: error });
        }
        throw error;
      }
      if (!consumed) throw new Error('codex-login-write-unconfirmed');
      if (selectionObserver && resolveEmbedding) {
        writeEmbeddingBackend(effectiveEmbeddingBackend);
        try {
          const fingerprint = (value: ModelConfig) =>
            JSON.stringify([value.embeddingBackend ?? 'remote', resolveEmbedding(value)]);
          if (fingerprint(before) !== fingerprint(readModelConfig())) {
            // Invoke synchronously: Main stops stale admission before scheduling sync.
            void Promise.resolve(selectionObserver()).catch((error) => {
              getLogger().warn({ err: error }, 'embedding configuration observer failed');
            });
          }
        } catch (error) {
          getLogger().warn({ err: error }, 'embedding configuration observer failed');
        }
        return; // The installed Main owner replaces the inherited background sweep.
      }

      // CR-01/AC7: if the embedding-model designation changed, reindex every
      // project's derived vector index under the new model. FIRE-AND-FORGET:
      // reindexAll is async + does network embeds (slow — potentially minutes on a
      // large library), so the IPC returns immediately after the config is
      // persisted and the reindex runs in the background (logger records
      // start/done per project). Awaiting would hang the settings UI. The config
      // save itself NEVER fails due to a reindex error — reindexAllForChangedModel
      // wraps every step in try/catch, and the trailing .catch is belt-and-
      // suspenders against an unexpected throw so no unhandled rejection escapes.
      if (embeddingModelChanged(before.embeddingModel, parsed.embeddingModel)) {
        // CR-T2-005：与在途扫互斥（启动 reconcile / 前一次迁移扫可能还在跑）——并发重嵌竞争
        // entry_vec 的 DROP/重建。选「跳过 + 下次启动 reconcile 兜底」而非排队：reconcile 以
        // designation 比对确定性自愈，无需内存队列。扫自身经 runWithEmbeddingSweepGate 置闸，
        // 任意来源的在途扫（含本路径自己触发的）都拦得到。
        if (isEmbeddingSweepInflight()) {
          getLogger().warn(
            'closure reindexAll: sweep already in flight - deferring model-swap rebuild to next launch reconcile',
          );
        } else {
          // CR-T2-003①：configuredModelId 传新 designation（无则 null = predicate 判不降级、
          // craft 侧跳过——未配置模型下重嵌只会全员失败，无意义）。
          const configuredModelId = parsed.embeddingModel?.modelId ?? null;
          void runWithEmbeddingSweepGate(() =>
            reindexAllForChangedModel({ configuredModelId }),
          ).catch((err) => {
            getLogger().warn(
              { err: err instanceof Error ? err.message : String(err) },
              'closure reindexAll: unexpected failure after embedding-model change',
            );
          });
        }
      }
      // Commit the new choice only after the existing save/publication path succeeds.
      writeEmbeddingBackend(effectiveEmbeddingBackend);
    },
  });
  registerGuardedIpc('config:is-key-encryption-available', {
    frame: 'main',
    syncPrecheck: true,
    handler: () => isApiKeyEncryptionAvailable(),
  });
  registerGuardedIpc('config:get-key-encryption-diagnostics', {
    frame: 'main',
    syncPrecheck: true,
    handler: () => getApiKeyEncryptionDiagnostics(),
  });
  // ── C3.2 W2 多套预设四通道（machine 级 sidecar 读写，无 pathGuard 面——
  // mirror usage 通道先例；载荷契约单源 shared-contracts taskPreset* 段）。──
  registerGuardedIpc('taskPresets:list', {
    frame: 'main',
    syncPrecheck: true,
    handler: () => listTaskPresets(),
  });
  registerGuardedIpc('taskPresets:save', {
    frame: 'main',
    syncPrecheck: true,
    handler: (_event, input: { name: string }) => saveTaskPreset(input),
  });
  registerGuardedIpc('taskPresets:apply', {
    frame: 'main',
    syncPrecheck: true,
    handler: (_event, input: { name: string }) => applyTaskPreset(input),
  });
  registerGuardedIpc('taskPresets:delete', {
    frame: 'main',
    syncPrecheck: true,
    handler: (_event, input: { name: string }) => deleteTaskPreset(input),
  });
  registerGuardedIpc('config:load-user-preferences', {
    frame: 'main',
    syncPrecheck: true,
    handler: () => readUserPreferences(),
  });
  registerGuardedIpc('config:save-user-preferences', {
    frame: 'main',
    syncPrecheck: true,
    handler: (event, config: UserPreferencesConfig) => {
      const previousPrefs = readUserPreferences();
      const previousLocale = previousPrefs.locale;
      writeUserPreferences(config);
      // R8：界面缩放改动即时生效——落盘后对本窗口 webContents 施加 Chromium 页面级
      // 缩放（机制选型见 shared-contracts clampInterfaceScale 处注释），无需重启。
      if (Number.isFinite(config.interfaceScale)) {
        const sender = event.sender as unknown as
          | { setZoomFactor?: (factor: number) => void }
          | undefined;
        // 生产路径恒有 sender.setZoomFactor；可选链是 shell 单测最小 mainFrame 事件对象的注入缝。
        sender?.setZoomFactor?.(clampInterfaceScale(config.interfaceScale));
      }
      // 09-29 UI 美化（design §2.2）：材质相关键在场、壁纸状态变化或主题极性翻转 →
      // 按落盘后的归一偏好重新解析，即时施加到发起方窗口并广播 window:material-changed
      // （解析与底色均不变则零调用，保存无关偏好不闪烁）。
      // 主题偏好 & 12A 自定义三色主题 → nativeTheme.themeSource（applyNativeThemeSource 注）。
      const savedPrefs = readUserPreferences();
      if (config.theme !== undefined || Object.hasOwn(config, 'customTheme')) {
        applyNativeThemeSource(savedPrefs.theme, savedPrefs.customTheme);
      }
      const themeSourceChanged =
        resolveNativeThemeSource(previousPrefs.theme, previousPrefs.customTheme) !==
        resolveNativeThemeSource(savedPrefs.theme, savedPrefs.customTheme);
      const opaqueBackgroundChanged =
        resolveOpaqueBackgroundForPrefs(previousPrefs) !==
        resolveOpaqueBackgroundForPrefs(savedPrefs);
      const wallpaperChanged =
        Object.hasOwn(config, 'wallpaperUrl') ||
        Boolean(previousPrefs.wallpaperUrl) !== Boolean(savedPrefs.wallpaperUrl);
      if (
        config.windowMaterial !== undefined ||
        config.transparencyEffects !== undefined ||
        wallpaperChanged ||
        themeSourceChanged ||
        opaqueBackgroundChanged
      ) {
        const win = resolveWindowFromSender((event as { sender?: unknown } | undefined)?.sender);
        if (win) applyWindowMaterialFromPrefs(win, savedPrefs);
      }
      // Wave E：语言偏好切换即时热刷新主进程 10 语原生菜单与 craft-kb 默认语种 + SQLite 索引（CR-waves-acd-13）。
      // 测试环境下 Electron app / Menu 可能缺席，统一 try/catch 优雅跳过，不阻断偏好保存。
      const nextLocale = savedPrefs.locale;
      if (nextLocale !== previousLocale) {
        try {
          if (app) {
            applyApplicationMenu({ locale: nextLocale, isDev: !app.isPackaged });
          }
        } catch (err) {
          getLogger().warn(
            { err: err instanceof Error ? err.message : String(err), nextLocale },
            'application menu hot-refresh skipped after locale change (non-fatal)',
          );
        }
        void triggerCraftKbLocaleReindex(nextLocale);
      }
      const agyQuotaPolicyChanged =
        savedPrefs.agyAcpQuotaSaver !== previousPrefs.agyAcpQuotaSaver ||
        savedPrefs.agyAcpConservativeConcurrency !== previousPrefs.agyAcpConservativeConcurrency;
      if (agyQuotaPolicyChanged) {
        notifyAgyAcpQuotaPolicyChanged();
      }
      if (
        nextLocale !== previousLocale ||
        savedPrefs.showTrayIcon !== previousPrefs.showTrayIcon ||
        savedPrefs.closeBehavior !== previousPrefs.closeBehavior ||
        agyQuotaPolicyChanged
      ) {
        notifyUserPreferencesChanged(savedPrefs, previousPrefs);
      }
    },
  });
  registerGuardedIpc('config:list-imported-fonts', {
    frame: 'main',
    syncPrecheck: true,
    handler: () => listImportedFonts(),
  });
  registerGuardedIpc('config:list-system-fonts', {
    frame: 'main',
    syncPrecheck: true,
    handler: () => listSystemFonts(),
  });
  registerGuardedIpc('config:import-fonts', {
    frame: 'main',
    handler: (event) => importFonts(event),
  });
  registerGuardedIpc('config:import-wallpaper', {
    frame: 'main',
    handler: async (event) => {
      const imported = await importWallpaper(event);
      if (imported) {
        const win = resolveWindowFromSender((event as { sender?: unknown } | undefined)?.sender);
        if (win) {
          applyWindowMaterialFromPrefs(win, {
            ...readUserPreferences(),
            wallpaperUrl: imported.url,
          });
        }
      }
      return imported;
    },
  });
  registerGuardedIpc('config:clear-wallpaper', {
    frame: 'main',
    handler: (event) => {
      clearWallpaper();
      const win = resolveWindowFromSender((event as { sender?: unknown } | undefined)?.sender);
      if (win) {
        applyWindowMaterialFromPrefs(win, { ...readUserPreferences(), wallpaperUrl: undefined });
      }
    },
  });
}
