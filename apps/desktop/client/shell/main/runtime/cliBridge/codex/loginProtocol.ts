import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { CodexCliError, record } from '@closure/model-protocols/codex-cli';

const incompatible = (): never => {
  throw new CodexCliError('codex-login-incompatible-protocol');
};
/** Fixed upstream constants only; raw OAuth service errors never escape. */
export function codexLoginRejection(
  method: string,
  code: number,
  message: string,
): CodexCliError | undefined {
  if (method !== 'account/login/start') return undefined;
  if (code === -32601) return new CodexCliError('codex-login-device-authorization-unavailable');
  if (code === -32600 && message === 'ChatGPT login is disabled. Use API key login instead.')
    return new CodexCliError('codex-login-policy-disabled');
  if (
    code === -32600 &&
    message ===
      'device code login is not enabled for this Codex server. Use the browser login or verify the server URL.'
  )
    return new CodexCliError('codex-login-device-authorization-unavailable');
  return undefined;
}
const files = [
  'ClientRequest.json',
  'ServerNotification.json',
  'v2/LoginAccountParams.json',
  'v2/LoginAccountResponse.json',
  'v2/AccountLoginCompletedNotification.json',
  'v2/CancelLoginAccountParams.json',
  'v2/CancelLoginAccountResponse.json',
] as const;
const annotations = new Set([
  '$schema',
  '$id',
  '$ref',
  '$defs',
  'definitions',
  'title',
  'description',
  'default',
  'examples',
  'deprecated',
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'oneOf',
  'anyOf',
  'allOf',
  'enum',
  'const',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
]);
function resolve(raw: unknown, root: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (depth > 32) return incompatible();
  const node = record(raw);
  if (node.$ref === undefined) return node;
  if (typeof node.$ref !== 'string' || !/^#\/(definitions|\$defs)\/[^/]+$/.test(node.$ref))
    return incompatible();
  const [, collection, name] = node.$ref.split('/');
  return resolve(
    record(root[collection])[name.replaceAll('~1', '/').replaceAll('~0', '~')],
    root,
    depth + 1,
  );
}
function matches(value: unknown, raw: unknown, root: Record<string, unknown>, depth = 0): boolean {
  if (depth > 48) return false;
  if (typeof raw === 'boolean') return raw;
  const node = resolve(raw, root);
  if (Object.keys(node).some((key) => !annotations.has(key))) return false;
  if (
    Array.isArray(node.oneOf) &&
    node.oneOf.filter((item) => matches(value, item, root, depth + 1)).length !== 1
  )
    return false;
  if (
    Array.isArray(node.anyOf) &&
    !node.anyOf.some((item) => matches(value, item, root, depth + 1))
  )
    return false;
  if (
    Array.isArray(node.allOf) &&
    !node.allOf.every((item) => matches(value, item, root, depth + 1))
  )
    return false;
  if (
    (Array.isArray(node.enum) && !node.enum.includes(value)) ||
    ('const' in node && node.const !== value)
  )
    return false;
  const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (
    node.type !== undefined &&
    !(Array.isArray(node.type) ? node.type : [node.type]).includes(kind)
  )
    return false;
  if (
    typeof value === 'string' &&
    ((typeof node.minLength === 'number' && value.length < node.minLength) ||
      (typeof node.maxLength === 'number' && value.length > node.maxLength))
  )
    return false;
  if (
    typeof value === 'number' &&
    ((typeof node.minimum === 'number' && value < node.minimum) ||
      (typeof node.maximum === 'number' && value > node.maximum))
  )
    return false;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>,
      props = record(node.properties ?? {});
    if (
      Array.isArray(node.required) &&
      node.required.some((key) => typeof key !== 'string' || !(key in obj))
    )
      return false;
    for (const [key, item] of Object.entries(obj)) {
      if (key in props) {
        if (!matches(item, props[key], root, depth + 1)) return false;
      } else if (node.additionalProperties === false) return false;
    }
  }
  return true;
}
function witness(
  root: Record<string, unknown>,
  value: Record<string, unknown>,
  fields: readonly string[],
): void {
  const variants = Array.isArray(root.oneOf) ? root.oneOf : [root];
  const selected = variants.find((item) => matches(value, item, root));
  if (!selected) return incompatible();
  const props = record(resolve(selected, root).properties ?? {});
  if (fields.some((field) => !(field in props))) incompatible();
}
/** Additive public schemas qualify without a version allowlist; required changes refuse. */
export function qualifyCodexLoginSchemas(schemas: Readonly<Record<string, unknown>>): void {
  const root = (name: string) => record(schemas[name]);
  witness(root(files[2]), { type: 'chatgptDeviceCode' }, ['type']);
  witness(
    root(files[3]),
    {
      type: 'chatgptDeviceCode',
      loginId: 'closure-login',
      verificationUrl: 'https://auth.openai.com/codex/device',
      userCode: 'CODE',
    },
    ['type', 'loginId', 'verificationUrl', 'userCode'],
  );
  witness(root(files[4]), { loginId: 'closure-login', success: true }, ['loginId', 'success']);
  witness(root(files[5]), { loginId: 'closure-login' }, ['loginId']);
  witness(root(files[6]), { status: 'canceled' }, ['status']);
  witness(root(files[6]), { status: 'notFound' }, ['status']);
  witness(
    root(files[0]),
    { id: 'closure-login', method: 'account/login/start', params: { type: 'chatgptDeviceCode' } },
    ['method', 'params'],
  );
  witness(
    root(files[0]),
    { id: 'closure-login', method: 'account/login/cancel', params: { loginId: 'closure-login' } },
    ['method', 'params'],
  );
  witness(
    root(files[1]),
    { method: 'account/login/completed', params: { loginId: 'closure-login', success: true } },
    ['method', 'params'],
  );
}
export async function qualifyCodexLoginProtocol(root: string, signal?: AbortSignal): Promise<void> {
  const schemas: Record<string, unknown> = {};
  let total = 0;
  try {
    for (const name of files) {
      if (signal?.aborted) throw signal.reason;
      const file = path.join(root, 'protocol-schema', name),
        stat = await lstat(file);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size > 8 * 1024 * 1024 ||
        (total += stat.size) > 24 * 1024 * 1024
      )
        return incompatible();
      schemas[name] = JSON.parse(await readFile(file, 'utf8'));
    }
    qualifyCodexLoginSchemas(schemas);
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw error instanceof CodexCliError
      ? error
      : new CodexCliError('codex-login-incompatible-protocol');
  }
}
export function codexDeviceLoginResponse(raw: unknown): {
  loginId: string;
  verificationUrl: string;
  userCode: string;
} {
  const result = record(raw);
  const { loginId, verificationUrl, userCode } = result;
  if (
    result.type !== 'chatgptDeviceCode' ||
    typeof loginId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(loginId) ||
    typeof verificationUrl !== 'string' ||
    verificationUrl.length > 256 ||
    typeof userCode !== 'string' ||
    !/^[\x21-\x7e](?:[\x20-\x7e]{0,62}[\x21-\x7e])?$/.test(userCode)
  )
    return incompatible();
  let url: URL;
  try {
    url = new URL(verificationUrl);
  } catch {
    return incompatible();
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'auth.openai.com' ||
    url.port ||
    url.pathname !== '/codex/device' ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    return incompatible();
  return { loginId, verificationUrl, userCode };
}
