import path from 'node:path';
import {
  BLOCKED_CUSTOM_HEADER_NAMES,
  KEY_TIMEOUT_SECONDS_RANGE,
  MODEL_DEFAULT_RANGES,
  MODEL_PRICING_RANGE,
  apiKeyEntrySchema,
  customHeaderNameSchema,
  customHeaderValueSchema,
  decisionConnectionSchema,
  googleConnectionSchema,
  isCliProtocol,
  isGoogleProtocol,
  parseFlatYaml,
  pricingSchema,
  providerTagSchema,
  type ApiKeyEntry,
  type ModelCapability,
  type ModelProtocol,
} from '@closure/shared-contracts';
import { readStoredLocalService } from '../ipc/localServiceFlag';
import { getLogger } from '../logger';
import {
  StrictSecretVaultError,
  isLegacyElectronSafeStorageBase64,
  isVersionedVaultCiphertext,
  readVaultFileSync,
} from '../security/strictSecretVault';
import { SecretDecryptionError, decrypt, getEphemeralModelApiKey } from './configPathsAndSecrets';
import { ModelConfigContractError, readContractJson } from './modelSidecarConfigs';

const SENSITIVE_CUSTOM_HEADER_NAME_RE =
  /(?:^|[-_])(auth|authorization|api[-_]?key|apikey|token|secret|password|passwd|credential|cookie|private[-_]?key|access[-_]?key|client[-_]?secret)(?:$|[-_])/i;
const SENSITIVE_CUSTOM_HEADER_VALUE_RE =
  /^(?:Bearer|Basic|Token)\s+\S+|\b(?:sk-(?:proj-|ant-|or-)?[A-Za-z0-9._-]{8,}|AIza[A-Za-z0-9._-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|pst-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16}|csv1:[A-Za-z0-9+/=]{16,})/i;

export function isSensitiveCustomHeader(name: string, value = ''): boolean {
  return SENSITIVE_CUSTOM_HEADER_NAME_RE.test(name) || SENSITIVE_CUSTOM_HEADER_VALUE_RE.test(value);
}

/** Model default parameter fields (aligned with `MODEL_DEFAULT_RANGES`). */
export const MODEL_DEFAULT_FIELDS = [
  'temperature',
  'topP',
  'frequencyPenalty',
  'presencePenalty',
  'contextWindow',
  'maxOutputTokens',
] as const;

/** Model pricing fields per 1M tokens (aligned with `MODEL_PRICING_RANGE`). */
export const MODEL_PRICING_FIELDS = [
  'inputPerMillion',
  'outputPerMillion',
  'cachedInputPerMillion',
] as const;

export function readKeyFile(filePath: string, redactSecrets = false): ApiKeyEntry | null {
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
        getLogger().warn(
          { keyId: id, file: path.basename(filePath) },
          'google-config-invalid: fix the selected Google connection',
        );
      }
    }

    const warnCtx = { keyId: id, file: path.basename(filePath) };
    const customHeaders = plan ? {} : readCustomHeaders(raw, warnCtx, redactSecrets);
    const timeoutSeconds = readTimeoutSeconds(raw.timeoutSeconds, warnCtx);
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
      ...(readStoredLocalService(protocol, raw) ? { localService: true as const } : {}),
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
    getLogger().warn(warnCtx, 'key file: extraBody is broken JSON — treated as absent');
    return undefined;
  }
}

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

export function readProtocol(value: unknown): ModelProtocol {
  if (
    value === 'anthropic-compatible' ||
    value === 'openai-chatgpt' ||
    (typeof value === 'string' && (isCliProtocol(value) || isGoogleProtocol(value)))
  )
    return value;
  return 'openai-compatible';
}

export function readCapability(value: unknown): ModelCapability {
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
