import {
  stripElectronIpcInvokePrefix,
  tryFormatProjectEditError,
  type ProjectEditTranslator,
} from '../../shared/utils/projectEditErrorDisplay';
import type { GraphTranslator } from './uiTypes';

const ELECTRON_IPC_PREFIX_RE =
  /^\s*Error invoking remote method ['"][^'"]+['"]:\s*(?:[A-Za-z0-9_]*Error:\s*)*/i;
const STACK_FRAME_RE = /\n\s*at\s+/;
const RAW_TECHNICAL_ERROR_RE =
  /(?:\b(?:SQLITE_[A-Z_]+|ENOENT|EACCES|EPERM|EISDIR|EBUSY|TypeError|ReferenceError|SyntaxError|RangeError)\b|[A-Za-z]:\\|\/(?:Users|home|var|tmp|opt)\/)/i;
const KNOWN_REASON_TOKEN_RE = /^[a-z0-9][a-z0-9:_-]{1,120}$/i;

export const SHOWCASE_SANDBOX_READONLY_CODE = 'showcase-sandbox-readonly';
export const AUTHOR_PLAN_EPISODE_UNAVAILABLE_CODE = 'author-plan-episode-unavailable';

function extractErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === 'string') return msg;
  }
  return error == null ? '' : String(error);
}

/** True when authored graph bootstrap is blocked only by missing outline episodes. */
export function isAuthorPlanEpisodeUnavailableError(error: unknown): boolean {
  const raw = extractErrorMessage(error).trim();
  if (!raw) return false;
  const stripped = stripElectronIpcInvokePrefix(raw);
  const firstLine = (stripped.split(/\r?\n/, 1)[0] ?? '').trim();
  return firstLine === AUTHOR_PLAN_EPISODE_UNAVAILABLE_CODE;
}

/**
 * Strip Electron IPC remote-method prefixes and raw stack traces from Character Graph errors,
 * mapping lock errors, sandbox-readonly rejections, and unstructured failures to friendly copy.
 */
export function sanitizeCharacterGraphError(
  error: unknown,
  t: GraphTranslator,
  rootT?: ProjectEditTranslator,
): string {
  const raw = extractErrorMessage(error).trim();
  if (!raw) return t('errorFallback');

  const hadIpcPrefix = ELECTRON_IPC_PREFIX_RE.test(raw);
  const stripped = stripElectronIpcInvokePrefix(raw);
  const firstLine = (stripped.split(/\r?\n/, 1)[0] ?? '').trim();

  if (rootT) {
    const lockMsg = tryFormatProjectEditError(error, rootT);
    if (lockMsg !== null) return lockMsg;
  }
  if (stripped.toLowerCase().includes(SHOWCASE_SANDBOX_READONLY_CODE)) {
    return t('sandboxReadonlyReason');
  }
  if (firstLine === AUTHOR_PLAN_EPISODE_UNAVAILABLE_CODE) {
    return t('needOutlineEpisode');
  }
  if (firstLine === 'historical-native-owner-unavailable') {
    return t('historyUnavailable');
  }
  if (
    !firstLine ||
    hadIpcPrefix ||
    STACK_FRAME_RE.test(stripped) ||
    RAW_TECHNICAL_ERROR_RE.test(stripped) ||
    !KNOWN_REASON_TOKEN_RE.test(firstLine)
  ) {
    return t('errorFallback');
  }
  return t('nativeUnavailableReason', { reason: firstLine });
}
