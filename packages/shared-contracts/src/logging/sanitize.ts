/** Local logging only. Remote diagnostics must use their separate allowlist projection. */
export interface LogSanitizerOptions {
  /** Exact application-owned event messages; free-form messages are omitted. */
  eventNames?: readonly string[];
  /** Runtime credentials, including secrets without a recognizable vendor prefix. */
  knownSecrets?: readonly string[];
  /** Trusted installation/source roots used to retain relative application stack frames. */
  appRoots?: readonly string[];
  maxDepth?: number;
  maxNodes?: number;
  maxBytes?: number;
  maxStringBytes?: number;
}

const REDACTED = '[redacted]';
const OMITTED = '[content omitted]';
const LIMIT = '[size limit]';
const encoder = new TextEncoder();
const nativeStackGetter = Object.getOwnPropertyDescriptor(new Error(), 'stack')?.get;
const DEFAULT_EVENTS = ['uncaughtException', 'unhandledRejection'];
const SQLITE_ERROR_RE =
  /^(SQLITE_[A-Z0-9_]{1,48})(?::\s*(no such column|no such table|database is locked|disk I\/O error|constraint failed|unique constraint failed|foreign key constraint failed|not null constraint failed|check constraint failed|database disk image is malformed|file is not a database|readonly database|syntax error|malformed|corrupt))?(?:\b|$)/i;
const SAFE_SYSTEM_ERROR_CODE_RE =
  /^(?:E(?:ACCES|ADDRINUSE|ADDRNOTAVAIL|AGAIN|BADF|BUSY|CANCELED|CHILD|CONNABORTED|CONNREFUSED|CONNRESET|EXIST|FAULT|HOSTUNREACH|INVAL|IO|ISDIR|LOOP|MFILE|NAMETOOLONG|NETDOWN|NETUNREACH|NFILE|NOENT|NOMEM|NOSPC|NOTDIR|NOTEMPTY|NOTFOUND|PERM|PIPE|ROFS|TIMEDOUT)|ERR_[A-Z0-9_]{1,48}|CUSTOM_DETAILS_SCHEMA_INVALID|ABORT_ERR|TIMEOUT|NETWORK_ERROR)$/;
const SAFE_STRUCTURED_ERROR_PREFIX_RE =
  /^(?:core-port-unregistered|native-chapter-source|native-source|native-decision|native-model-budget|native-http-fallback|native-enhanced-decision|native-preparation|cli-acp|cli-native|cli-observed|closure-private-profile|zod-invalid|schema-invalid|embedding-provider|vector-store|asset-cards|setting-md|research-precheck|methodology-judge|ipc-denied|frame-guard|path-guard|vault-|sqlite-|db-)[A-Za-z0-9_.:-]{0,104}$/;
const SAFE_EXACT_ERROR_PHRASES = new Set(['fetch failed', 'terminated', 'Request aborted']);
const sensitiveKey =
  /(?:api.?key|access.?key|secret|token$|password|passwd|authorization|credential|cookie|private.?key)/i;
const contentKey =
  /(?:prompt|message|body|content|reply|response|completion|attachment|payload)|^(?:raw.*|text|input|output|args|arguments|request|data|document|draft|chapter|html|markdown|query|description|reason|instructions?|base64|bytes|buffer|imageData)$/i;
const pathKey = /(?:path|dir|directory|filename|location|cwd)$/i;

function integerOption(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const result = value ?? fallback;
  if (!Number.isInteger(result) || result < min || result > max)
    throw new RangeError('Invalid log sanitizer limit');
  return result;
}

function truncateUtf8(value: string, bytes: number): string {
  if (encoder.encode(value).length <= bytes) return value;
  let result = '';
  let used = 0;
  for (const character of value) {
    const length = encoder.encode(character).length;
    if (used + length > bytes - 3) break;
    result += character;
    used += length;
  }
  return result + '…';
}

/** Best effort recognition complements field/content omission and caller-supplied secrets. */
function cleanString(value: string, options: LogSanitizerOptions, maxBytes: number): string {
  if (value.length > 65_536) return OMITTED;
  // Clean before truncating: cutting a credential first could leave an identifiable prefix.
  for (const secret of options.knownSecrets ?? []) {
    if (secret) {
      value = value.split(secret).join(REDACTED);
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) value = value.split(encoded).join(REDACTED);
    }
  }
  value = value
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      REDACTED,
    )
    .replace(
      /\b(?:sk-[\w-]{12,}|AIza[\w-]{20,}|gsk_[\w-]{16,}|gh[pousr]_[\w]{16,}|github_pat_[\w]{16,}|xox[baprs]-[\w-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/g,
      REDACTED,
    )
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, REDACTED)
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+/gi, REDACTED)
    .replace(
      /\b(?:api[_-]?key|secret|token|password|authorization|credential|cookie)\s*[=:]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
      REDACTED,
    )
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/gi, '[url]')
    // Unquoted paths can contain spaces. Omit through the next quote/newline rather
    // than guessing a filename boundary and leaving a username or novel title behind.
    .replace(/(?:[a-z]:[\\/]|\\\\)[^\r\n<>"']*/gi, '[path]')
    .replace(/(^|[\s"'=(])\/[^\s<>"'][^\r\n<>"']*/g, '$1[path]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ');
  return truncateUtf8(value, maxBytes);
}

export function sanitizeLogMessage(message: unknown, options: LogSanitizerOptions = {}): string {
  if (typeof message !== 'string') return OMITTED;
  const allowed = DEFAULT_EVENTS.includes(message) || options.eventNames?.includes(message);
  if (!allowed) return OMITTED;
  return cleanString(message, options, 256);
}

function sanitizeStructuredErrorMessage(message: unknown, options: LogSanitizerOptions): string {
  if (typeof message !== 'string') return OMITTED;
  const trimmed = message.trim();
  if (!trimmed || trimmed.length > 160) return OMITTED;
  for (const secret of options.knownSecrets ?? []) {
    if (secret && (trimmed.includes(secret) || trimmed.includes(encodeURIComponent(secret)))) {
      return OMITTED;
    }
  }
  const sqliteMatch = trimmed.match(SQLITE_ERROR_RE);
  if (sqliteMatch) {
    const code = sqliteMatch[1]!.toUpperCase();
    const detail = sqliteMatch[2]?.toLowerCase();
    const candidate = detail ? `${code}: ${detail}` : code;
    return cleanString(candidate, options, 160) === candidate ? candidate : OMITTED;
  }
  if (
    SAFE_EXACT_ERROR_PHRASES.has(trimmed) ||
    SAFE_SYSTEM_ERROR_CODE_RE.test(trimmed) ||
    SAFE_STRUCTURED_ERROR_PREFIX_RE.test(trimmed)
  ) {
    return cleanString(trimmed, options, 160) === trimmed ? trimmed : OMITTED;
  }
  return OMITTED;
}

function asciiLower(input: string): string {
  return input.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function stackFrames(value: unknown, options: LogSanitizerOptions): string[] {
  // Keep our own projection stable across Pino's err serializer and final streamWrite pass.
  if (Array.isArray(value)) {
    return value
      .slice(0, 24)
      .filter(
        (frame): frame is string =>
          typeof frame === 'string' &&
          /^at (?:<app>\/[a-zA-Z0-9_./@-]+|node:[a-zA-Z0-9_./-]+):\d+:\d+$/.test(frame) &&
          !frame.split('/').includes('..'),
      )
      .map((frame) => cleanString(frame, options, 384));
  }
  if (typeof value !== 'string' || value.length > 65_536) return [];
  const roots = (options.appRoots ?? [])
    .map((root) => root.replace(/\\/g, '/').replace(/\/+$/, ''))
    .filter(
      (root) =>
        root !== '' &&
        !/^[a-z]:$/i.test(root) &&
        (/^\//.test(root) || /^[a-z]:\//i.test(root)) &&
        !root.split('/').some((part) => part === '.' || part === '..') &&
        !(root.startsWith('//') && root.split('/').filter(Boolean).length <= 2),
    )
    .map((root) => {
      const windows = /^[a-z]:\//i.test(root);
      return { root, windows, needle: windows ? `${asciiLower(root)}/` : `${root}/` };
    });
  const frames: string[] = [];
  // Never retain the first line (which contains the original error message).
  for (const line of value.split('\n').slice(1, 25)) {
    const normalized = line.replace(/\\/g, '/');
    const node = normalized.match(/\b(node:[a-zA-Z0-9_./-]+:\d+:\d+)\)?$/);
    if (node) {
      frames.push(`at ${node[1]}`);
      continue;
    }
    let lowered: string | undefined;
    for (const entry of roots) {
      const haystack = entry.windows ? (lowered ??= asciiLower(normalized)) : normalized;
      const start = haystack.indexOf(entry.needle);
      if (start < 0) continue;
      const relative = normalized.slice(start + entry.root.length + 1).replace(/\)$/, '');
      if (!/^[a-zA-Z0-9_./@-]+:\d+:\d+$/.test(relative) || relative.split('/').includes('..'))
        continue;
      frames.push(`at <app>/${cleanString(relative, options, 384)}`);
      break;
    }
  }
  return frames;
}

/** Returns JSON-safe, bounded data without invoking getters or user-provided toJSON. */
export function sanitizeLogValue(value: unknown, options: LogSanitizerOptions = {}): unknown {
  const maxDepth = integerOption(options.maxDepth, 5, 1, 10);
  const maxNodes = integerOption(options.maxNodes, 128, 1, 1024);
  const maxBytes = integerOption(options.maxBytes, 16_384, 256, 65_536);
  const maxString = integerOption(options.maxStringBytes, 512, 32, 4096);
  const ancestors = new Set<object>();
  let nodes = 0;
  function visit(input: unknown, depth: number, key = ''): unknown {
    if (++nodes > maxNodes || depth > maxDepth) return LIMIT;
    if (sensitiveKey.test(key)) return REDACTED;
    if (typeof input === 'string' && (key === 'err' || key === 'error'))
      return sanitizeStructuredErrorMessage(input, options);
    if (typeof input === 'string' && key === 'line') return OMITTED;
    if (typeof input === 'string' && pathKey.test(key)) return '[path]';
    if (
      contentKey.test(key) &&
      !(input instanceof Error) &&
      !(key === 'message' && typeof input === 'string')
    )
      return OMITTED;
    if (input === null || typeof input === 'boolean') return input;
    if (typeof input === 'number') return Number.isFinite(input) ? input : null;
    if (typeof input === 'string')
      return key === 'msg' || key === 'message' || key === 'event'
        ? sanitizeLogMessage(input, options)
        : cleanString(input, options, maxString);
    if (typeof input !== 'object') return '[unsupported]';
    if (ancestors.has(input)) return '[circular]';
    ancestors.add(input);
    let result: unknown;
    if (input instanceof Error || key === 'err' || key === 'error') {
      const fields = Object.getOwnPropertyDescriptors(input);
      const prototype = Object.getPrototypeOf(input) as object | null;
      const prototypeName = prototype
        ? Object.getOwnPropertyDescriptor(prototype, 'name')
        : undefined;
      const name =
        fields.name?.value ?? (input instanceof Error ? prototypeName?.value : fields.type?.value);
      const code = fields.code?.value;
      // Node 24's built-in Error.stack is a lazy native accessor, even after assignment.
      // Invoke only that accessor, never a caller-supplied stack/name/message getter.
      const stack =
        fields.stack && 'value' in fields.stack
          ? fields.stack.value
          : input instanceof Error &&
              nativeStackGetter &&
              fields.stack?.get === nativeStackGetter &&
              (!fields.name || 'value' in fields.name) &&
              (!prototypeName || 'value' in prototypeName) &&
              (!fields.message || 'value' in fields.message)
            ? nativeStackGetter.call(input)
            : undefined;
      result = {
        type:
          typeof name === 'string' &&
          /^(?:[A-Za-z][A-Za-z0-9]{0,48})?(?:Error|Exception)$/.test(name)
            ? cleanString(name, options, 64)
            : 'Error',
        ...(typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)
          ? { code: cleanString(code, options, 64) }
          : {}),
        message: sanitizeStructuredErrorMessage(
          fields.message && 'value' in fields.message ? fields.message.value : undefined,
          options,
        ),
        stack: stackFrames(stack, options),
        ...(fields.cause && 'value' in fields.cause
          ? { cause: visit(fields.cause.value, depth + 1, 'err') }
          : {}),
      };
    } else if (Array.isArray(input)) {
      const items: unknown[] = [];
      for (let index = 0; index < Math.min(input.length, maxNodes); index++) {
        if (nodes >= maxNodes) {
          items.push(LIMIT);
          break;
        }
        const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
        items.push(
          descriptor && 'value' in descriptor
            ? visit(descriptor.value, depth + 1)
            : '[accessor omitted]',
        );
      }
      result = items;
    } else if (
      Object.getPrototypeOf(input) === Object.prototype ||
      Object.getPrototypeOf(input) === null
    ) {
      const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const ownKey of Object.keys(input)) {
        if (nodes >= maxNodes) {
          record.truncated = true;
          break;
        }
        const descriptor = Object.getOwnPropertyDescriptor(input, ownKey);
        const safeKey = cleanString(ownKey, options, 96);
        if (safeKey === '__proto__' || safeKey === 'constructor' || safeKey === 'toJSON') continue;
        record[safeKey] =
          descriptor && 'value' in descriptor
            ? visit(descriptor.value, depth + 1, ownKey)
            : '[accessor omitted]';
      }
      result = record;
    } else {
      result = '[object omitted]';
    }
    ancestors.delete(input);
    return result;
  }
  const result = visit(value, 0);
  return encoder.encode(JSON.stringify(result)).length <= maxBytes ? result : LIMIT;
}

/** Structural Pino hook types keep this shared module independent of Pino and Node. */
export function createPinoLogSanitizer(options: LogSanitizerOptions = {}) {
  return {
    hooks: {
      // Pino child bindings bypass logMethod and reset the bindings formatter. The serialized
      // destination boundary also covers those fields, setBindings and caller-provided base data.
      streamWrite(line: string): string {
        const safe = sanitizeLogValue(JSON.parse(line) as unknown, options);
        return (
          JSON.stringify(
            safe && typeof safe === 'object' && !Array.isArray(safe)
              ? safe
              : { level: 40, msg: 'logging:record-omitted' },
          ) + '\n'
        );
      },
      logMethod(
        this: unknown,
        args: unknown[],
        method: (this: unknown, ...args: unknown[]) => void,
      ): void {
        const first = args[0];
        if (first !== null && typeof first === 'object') {
          const fields =
            first instanceof Error
              ? { err: sanitizeLogValue(first, options) }
              : sanitizeLogValue(first, options);
          method.call(this, fields, sanitizeLogMessage(args[1], options));
        } else {
          // Format arguments can contain prompts/credentials. Do not interpolate or forward them.
          method.call(this, sanitizeLogMessage(first, options));
        }
      },
    },
    serializers: {
      err: (error: unknown) => {
        const projected = sanitizeLogValue({ err: error }, options);
        return projected && typeof projected === 'object'
          ? (projected as Record<string, unknown>).err
          : LIMIT;
      },
    },
  };
}
