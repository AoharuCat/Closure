import { LLAMA_DECISION_SOURCE_REVISION } from '@closure/model-protocols';
import {
  MANAGED_LOCAL_DECISION_KEY_ID,
  RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
  RECOMMENDED_LOCAL_DECISION_MODEL_ID,
  RECOMMENDED_LOCAL_DECISION_QUANT,
} from '@closure/shared-contracts';
import { LocalLlamaError } from './catalog';

export const H2O_GGUF_FILENAME = 'h2o-lightning-4b-q4_k_m.gguf' as const;
/** Case-sensitive filename published in `h2oai/h2o-lightning-4b-gguf` on Hugging Face. */
export const H2O_REMOTE_GGUF_FILENAME = 'h2o-lightning-4b-Q4_K_M.gguf' as const;
/** Official Hugging Face LFS exact size and SHA-256 for `h2o-lightning-4b-Q4_K_M.gguf`. */
export const H2O_GGUF_EXPECTED_BYTES = 2_708_808_736 as const;
export const H2O_GGUF_EXPECTED_SHA256 =
  '5ec969c6edbad5f1750141742f635cc7f01576bf9432151f730f0a6c30042768' as const;
export const H2O_LICENSE_FILENAME = 'LICENSE' as const;
export const H2O_HF_REPO_ID = 'h2oai/h2o-lightning-4b-gguf' as const;
export const H2O_DEFAULT_MODEL_REVISION = 'main' as const;
export const HF_MIRROR_H2O_GGUF_URL =
  `https://hf-mirror.com/${H2O_HF_REPO_ID}/resolve/${H2O_DEFAULT_MODEL_REVISION}/${H2O_REMOTE_GGUF_FILENAME}` as const;
export const DEFAULT_H2O_GGUF_URL =
  `https://huggingface.co/${H2O_HF_REPO_ID}/resolve/${H2O_DEFAULT_MODEL_REVISION}/${H2O_REMOTE_GGUF_FILENAME}` as const;

export const CLOSURE_H2O_GGUF_URL_ENV = 'CLOSURE_H2O_GGUF_URL' as const;
export const CLOSURE_H2O_GGUF_SHA256_ENV = 'CLOSURE_H2O_GGUF_SHA256' as const;

export const DEFAULT_H2O_LLAMA_PORT = 38451 as const;
export const DEFAULT_H2O_LLAMA_ENDPOINT =
  `http://127.0.0.1:${DEFAULT_H2O_LLAMA_PORT}/v1/systemone` as const;
export const MANAGED_H2O_KEY_NAME = '本地决策引擎 · H2O-Lightning-4B (Q4_K_M)' as const;

export interface H2oLlamaCompatibility {
  readonly serverRevision: typeof LLAMA_DECISION_SOURCE_REVISION;
  readonly questionTypes: readonly ('noul' | 'choice' | 'score')[];
  readonly maxChoices: number;
  readonly noBatching: true;
  readonly contextSize: number;
}

export interface H2oCatalogPreset {
  readonly modelId: typeof RECOMMENDED_LOCAL_DECISION_MODEL_ID;
  readonly displayName: typeof RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME;
  readonly quantization: typeof RECOMMENDED_LOCAL_DECISION_QUANT;
  readonly keyId: typeof MANAGED_LOCAL_DECISION_KEY_ID;
  readonly ggufFilename: typeof H2O_GGUF_FILENAME;
  readonly licenseFilename: typeof H2O_LICENSE_FILENAME;
  readonly hfRepoId: typeof H2O_HF_REPO_ID;
  readonly modelRevision: string;
  readonly defaultDownloadUrl: string;
  readonly expectedSha256?: string;
  readonly expectedBytes?: number;
  readonly defaultPort: number;
  readonly defaultEndpoint: string;
  readonly managedKeyName: string;
  readonly llamaCompatibility: H2oLlamaCompatibility;
}

export const H2O_LLAMA_COMPATIBILITY: H2oLlamaCompatibility = Object.freeze({
  serverRevision: LLAMA_DECISION_SOURCE_REVISION,
  questionTypes: Object.freeze(['noul', 'choice', 'score'] as const),
  maxChoices: 255,
  noBatching: true as const,
  contextSize: 4096,
});

/**
 * Pure static preset metadata for the recommended local uncensored decision engine
 * `H2O-Lightning-4B (Q4_K_M)`. Performs ZERO network calls, downloads, or process spawns.
 */
export const H2O_CATALOG_PRESET: H2oCatalogPreset = Object.freeze({
  modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
  displayName: RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
  quantization: RECOMMENDED_LOCAL_DECISION_QUANT,
  keyId: MANAGED_LOCAL_DECISION_KEY_ID,
  ggufFilename: H2O_GGUF_FILENAME,
  licenseFilename: H2O_LICENSE_FILENAME,
  hfRepoId: H2O_HF_REPO_ID,
  modelRevision: H2O_DEFAULT_MODEL_REVISION,
  defaultDownloadUrl: DEFAULT_H2O_GGUF_URL,
  expectedSha256: H2O_GGUF_EXPECTED_SHA256,
  expectedBytes: H2O_GGUF_EXPECTED_BYTES,
  defaultPort: DEFAULT_H2O_LLAMA_PORT,
  defaultEndpoint: DEFAULT_H2O_LLAMA_ENDPOINT,
  managedKeyName: MANAGED_H2O_KEY_NAME,
  llamaCompatibility: H2O_LLAMA_COMPATIBILITY,
});

export function validateH2oDownloadUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || !URL.canParse(trimmed)) {
    throw new LocalLlamaError('invalid-download-url');
  }
  const parsed = new URL(trimmed);
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    Boolean(parsed.username) ||
    Boolean(parsed.password) ||
    Boolean(parsed.hash)
  ) {
    throw new LocalLlamaError('invalid-download-url');
  }
  return parsed.href;
}

/**
 * Resolve the GGUF download URL, honoring `CLOSURE_H2O_GGUF_URL` mirror override
 * when present. Pure synchronous helper (zero network side effects).
 */
export function resolveH2oDownloadUrl(
  explicitUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = explicitUrl?.trim() || env[CLOSURE_H2O_GGUF_URL_ENV]?.trim();
  if (!override) {
    return DEFAULT_H2O_GGUF_URL;
  }
  return validateH2oDownloadUrl(override);
}

/**
 * Resolve ordered GGUF download candidate URLs:
 * - When explicit URL or `CLOSURE_H2O_GGUF_URL` is provided, returns that single validated URL.
 * - Otherwise prioritizes domestic high-speed mirror (`hf-mirror.com`) with automatic fallback to `huggingface.co`.
 */
export function resolveH2oDownloadUrls(
  explicitUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const override = explicitUrl?.trim() || env[CLOSURE_H2O_GGUF_URL_ENV]?.trim();
  if (override) {
    return [validateH2oDownloadUrl(override)];
  }
  return [HF_MIRROR_H2O_GGUF_URL, DEFAULT_H2O_GGUF_URL];
}

export function normalizeExpectedSha256(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (!/^[a-f0-9]{64}$/.test(trimmed)) {
    throw new LocalLlamaError('invalid-expected-sha256');
  }
  return trimmed;
}

export function isOfficialH2oGgufUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || !URL.canParse(trimmed)) return false;
  if (trimmed === DEFAULT_H2O_GGUF_URL || trimmed === HF_MIRROR_H2O_GGUF_URL) return true;
  const pathname = new URL(trimmed).pathname.toLowerCase();
  return (
    pathname.endsWith(`/${H2O_GGUF_FILENAME}`) ||
    pathname.endsWith(`/${H2O_REMOTE_GGUF_FILENAME.toLowerCase()}`)
  );
}

export function resolveH2oExpectedSha256(
  explicitSha256?: string,
  env: NodeJS.ProcessEnv = process.env,
  explicitDownloadUrl?: string,
): string | undefined {
  const provided = normalizeExpectedSha256(explicitSha256 ?? env[CLOSURE_H2O_GGUF_SHA256_ENV]);
  if (provided) return provided;
  const urlOverride = explicitDownloadUrl?.trim() || env[CLOSURE_H2O_GGUF_URL_ENV]?.trim();
  if (urlOverride && !isOfficialH2oGgufUrl(urlOverride)) {
    return undefined;
  }
  return H2O_CATALOG_PRESET.expectedSha256;
}

export interface ResolveH2oCatalogPresetOptions {
  readonly downloadUrl?: string;
  readonly expectedSha256?: string;
  readonly expectedBytes?: number;
  readonly defaultPort?: number;
  readonly modelRevision?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export function resolveH2oCatalogPreset(
  options: ResolveH2oCatalogPresetOptions = {},
): H2oCatalogPreset {
  const env = options.env ?? process.env;
  const port = options.defaultPort ?? DEFAULT_H2O_LLAMA_PORT;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new LocalLlamaError('invalid-port');
  }
  const downloadUrl = resolveH2oDownloadUrl(options.downloadUrl, env);
  const expectedSha256 = resolveH2oExpectedSha256(options.expectedSha256, env, options.downloadUrl);
  if (
    options.expectedBytes !== undefined &&
    (!Number.isSafeInteger(options.expectedBytes) || options.expectedBytes <= 0)
  ) {
    throw new LocalLlamaError('invalid-expected-bytes');
  }
  const urlOverride = options.downloadUrl?.trim() || env[CLOSURE_H2O_GGUF_URL_ENV]?.trim();
  const matchesOfficialPreset =
    (!urlOverride || isOfficialH2oGgufUrl(urlOverride)) &&
    expectedSha256 === H2O_CATALOG_PRESET.expectedSha256;
  const expectedBytes =
    options.expectedBytes !== undefined
      ? options.expectedBytes
      : matchesOfficialPreset
        ? H2O_CATALOG_PRESET.expectedBytes
        : undefined;
  return Object.freeze({
    ...H2O_CATALOG_PRESET,
    modelRevision: options.modelRevision?.trim() || H2O_DEFAULT_MODEL_REVISION,
    defaultDownloadUrl: downloadUrl,
    ...(expectedSha256 ? { expectedSha256 } : { expectedSha256: undefined }),
    ...(expectedBytes !== undefined ? { expectedBytes } : { expectedBytes: undefined }),
    defaultPort: port,
    defaultEndpoint: `http://127.0.0.1:${port}/v1/systemone`,
  });
}
