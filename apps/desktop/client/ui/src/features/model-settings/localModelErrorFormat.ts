export type LocalModelTranslate = (key: string, vars?: Record<string, string | number>) => string;

export function formatEmbeddingErrorCode(
  t: LocalModelTranslate,
  code: string | null | undefined,
): string {
  if (!code) return t('embeddingSettings.unknown');
  const key = `embeddingSettings.errorCodes.${code}`;
  const translated = t(key);
  return translated === key ? code : translated;
}

export function formatRerankerErrorCode(
  t: LocalModelTranslate,
  code: string | null | undefined,
): string {
  if (!code) return t('rerankerResource.errorUnknown');
  const key = `rerankerResource.errorCodes.${code}`;
  const translated = t(key);
  return translated === key ? code : translated;
}

export function formatLocalDecisionError(
  t: LocalModelTranslate,
  rawError: string | null | undefined,
): string {
  if (!rawError) return t('localDecision.errors.operationFailed');
  const normalized = rawError.startsWith('local-llama:')
    ? rawError.slice('local-llama:'.length)
    : rawError;
  if (normalized === 'integration-unavailable') return t('localDecision.errors.unavailable');
  if (normalized === 'invalid-response') return t('localDecision.errors.invalidResponse');
  if (normalized === 'invalid-gguf-magic' || rawError.endsWith('invalid-gguf-magic')) {
    return t('localDecision.errors.invalidGgufMagic');
  }
  if (
    normalized === 'invalid-gguf-file' ||
    normalized === 'invalid-gguf-extension' ||
    rawError.endsWith('invalid-gguf-file') ||
    rawError.endsWith('invalid-gguf-extension')
  ) {
    return t('localDecision.errors.invalidGgufFile');
  }
  if (normalized.includes('unsupported-target')) {
    return t('localDecision.errors.unsupportedTarget');
  }
  if (normalized.includes('sha256-mismatch')) {
    return t('localDecision.errors.integrityMismatch');
  }
  if (normalized.includes('runtime-executable-missing')) {
    return t('localDecision.errors.runtimeInvalid');
  }
  if (
    normalized === 'invalid-download-url' ||
    normalized === 'download-url-ssrf-blocked' ||
    normalized === 'download-url-https-required' ||
    normalized === 'download-url-untrusted-domain' ||
    normalized === 'download-redirect-opaque' ||
    normalized === 'download-too-many-redirects' ||
    normalized === 'download-redirect-missing-location'
  ) {
    return t('localDecision.errors.downloadSourceInvalid');
  }
  if (normalized === 'download-range-corrupt') {
    return t('localDecision.errors.downloadRangeCorrupt');
  }
  if (normalized.startsWith('download-http-')) {
    return t('localDecision.errors.downloadHttpFailed');
  }
  if (
    normalized.startsWith('download-size-mismatch') ||
    normalized === 'download-size-exceeded' ||
    normalized === 'download-empty-payload' ||
    normalized === 'download-empty-body' ||
    normalized === 'import-size-mismatch'
  ) {
    return t('localDecision.errors.downloadSizeMismatch');
  }
  if (
    normalized === 'download-cancelled' ||
    normalized === 'loading-cancelled' ||
    normalized === 'unloaded-during-load'
  ) {
    return t('localDecision.errors.downloadCancelled');
  }
  if (normalized === 'download-write-stalled') {
    return t('localDecision.errors.downloadWriteStalled');
  }
  if (
    normalized === 'local-llama-busy' ||
    normalized === 'download-already-in-progress' ||
    normalized === 'cannot-download-while-loaded'
  ) {
    return t('localDecision.errors.busy');
  }
  if (normalized === 'local-llama-service-closed' || normalized === 'service-closed') {
    return t('localDecision.errors.serviceClosed');
  }
  if (normalized.startsWith('weights-missing')) {
    return t('localDecision.errors.weightsMissing');
  }
  if (normalized === 'runtime-unavailable' || normalized === 'llama-runtime-not-bundled') {
    return t('localDecision.errors.runtimeUnavailable');
  }
  if (normalized !== 'operation-failed' && normalized !== 'local-llama-operation-failed') {
    return t('localDecision.errorWithDetail', { detail: rawError });
  }
  return t('localDecision.errors.operationFailed');
}
