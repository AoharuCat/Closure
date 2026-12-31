import {
  PROJECT_EDIT_LOCK_ERROR_CODES,
  type ProjectEditLockErrorCode,
} from '@closure/shared-contracts';

export { PROJECT_EDIT_LOCK_ERROR_CODES, type ProjectEditLockErrorCode };

export type ProjectEditTranslator = (key: string, vars?: Record<string, string | number>) => string;

const LOCK_CODE_SET: ReadonlySet<string> = new Set(PROJECT_EDIT_LOCK_ERROR_CODES);

const ELECTRON_IPC_PREFIX_RE =
  /^\s*Error invoking remote method ['"][^'"]+['"]:\s*(?:[A-Za-z0-9_]*Error:\s*)*/i;

const PROJECT_EDIT_CODE_RE = /(project-edit\/[a-z][a-z0-9-]*)(?::\s*([a-z0-9_.-]+))?/i;
const LEGACY_FIELD_LOCKED_RE = /\bField\s+([a-z0-9_.-]+)\s+is\s+locked\b/i;

const LOCK_ERROR_KEY_MAP: Readonly<Record<ProjectEditLockErrorCode, string>> = {
  'project-edit/card-locked': 'settingPage.lockError.cardLocked',
  'project-edit/field-locked': 'settingPage.lockError.fieldLocked',
  'project-edit/asset-cards-field-locked': 'settingPage.lockError.assetCardsFieldLocked',
  'project-edit/relation-endpoint-locked': 'settingPage.lockError.relationEndpointLocked',
  'project-edit/relation-edge-locked': 'settingPage.lockError.relationEdgeLocked',
  'project-edit/relation-perspective-locked': 'settingPage.lockError.relationPerspectiveLocked',
  'project-edit/perspective-card-locked': 'settingPage.lockError.perspectiveCardLocked',
  'project-edit/endpoint-card-locked': 'settingPage.lockError.endpointCardLocked',
  'project-edit/episode-locked': 'settingPage.lockError.episodeLocked',
};

function extractErrorMessage(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === 'string') return msg;
  }
  return err == null ? '' : String(err);
}

/**
 * Strip leading Electron IPC invoke wrappers (`Error invoking remote method '...': Error: ...`).
 */
export function stripElectronIpcInvokePrefix(raw: string): string {
  let out = raw;
  for (let i = 0; i < 3; i += 1) {
    const next = out.replace(ELECTRON_IPC_PREFIX_RE, '');
    if (next === out) break;
    out = next;
  }
  return out.trim();
}

export interface ParsedProjectEditLockError {
  code: ProjectEditLockErrorCode;
  field?: string;
}

/**
 * Parse a canonical `project-edit/*` lock error code (or legacy `Field <field> is locked`)
 * after stripping Electron IPC wrappers.
 */
export function parseProjectEditLockError(raw: string): ParsedProjectEditLockError | null {
  const stripped = stripElectronIpcInvokePrefix(raw);
  if (!stripped) return null;

  const namespaced = PROJECT_EDIT_CODE_RE.exec(stripped);
  if (namespaced) {
    const code = (namespaced[1] ?? '').toLowerCase();
    const detail = (namespaced[2] ?? '').trim();
    if (LOCK_CODE_SET.has(code)) {
      const typed = code as ProjectEditLockErrorCode;
      if (typed === 'project-edit/field-locked' && detail) {
        return { code: typed, field: detail };
      }
      return { code: typed };
    }
  }

  const legacyField = LEGACY_FIELD_LOCKED_RE.exec(stripped);
  if (legacyField?.[1]) {
    return { code: 'project-edit/field-locked', field: legacyField[1].trim() };
  }

  const firstLine = (stripped.split(/\r?\n/, 1)[0] ?? '').trim();
  const normalizedToken = firstLine.toLowerCase();
  const candidate = normalizedToken.startsWith('project-edit/')
    ? normalizedToken
    : `project-edit/${normalizedToken}`;
  if (LOCK_CODE_SET.has(candidate)) {
    return { code: candidate as ProjectEditLockErrorCode };
  }
  if (candidate.startsWith('project-edit/field-locked:')) {
    const fieldMatch = /^\s*([a-z0-9_.-]+)/i.exec(firstLine.slice(firstLine.indexOf(':') + 1));
    const field = fieldMatch?.[1] ?? '';
    return field
      ? { code: 'project-edit/field-locked', field }
      : { code: 'project-edit/field-locked' };
  }
  return null;
}

/**
 * Return localized plain-language copy when `err` matches a known project-edit lock code;
 * otherwise `null` so callers can layer domain-specific error handling.
 */
export function tryFormatProjectEditError(err: unknown, t: ProjectEditTranslator): string | null {
  const parsed = parseProjectEditLockError(extractErrorMessage(err));
  if (!parsed) return null;
  if (parsed.code === 'project-edit/field-locked') {
    return parsed.field
      ? t('settingPage.lockError.fieldLocked', { field: parsed.field })
      : t('settingPage.lockError.fieldLockedGeneric');
  }
  return t(LOCK_ERROR_KEY_MAP[parsed.code]);
}

/**
 * Format a `project-edit/*` lock error into author-friendly copy; for unrecognized errors,
 * always strip the Electron IPC remote-method wrapper prefix before returning.
 */
export function formatProjectEditError(err: unknown, t: ProjectEditTranslator): string {
  const localized = tryFormatProjectEditError(err, t);
  if (localized !== null) return localized;
  const stripped = stripElectronIpcInvokePrefix(extractErrorMessage(err));
  const firstLine = (stripped.split(/\r?\n/, 1)[0] ?? '').trim();
  return firstLine || stripped;
}
