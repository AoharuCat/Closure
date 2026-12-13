import { CodexCliError } from '@closure/model-protocols/codex-cli';

export interface ManagedAuthDocument {
  auth_mode?: 'chatgpt';
  OPENAI_API_KEY?: null;
  tokens: { id_token: string; access_token: string; refresh_token: string; account_id: string };
  last_refresh?: string;
}
export interface ManagedIdentity {
  user: string;
  account: string;
}
export interface ManagedRefreshResponse {
  id_token?: string;
  access_token?: string;
  refresh_token?: string;
}
const refuse = (): never => {
  throw new CodexCliError('codex-managed-auth-document-invalid');
};
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : refuse();
const text = (value: unknown): string =>
  typeof value === 'string' && value.length > 0 && value.length <= 64 * 1024 ? value : refuse();
export function managedIdentity(doc: ManagedAuthDocument): ManagedIdentity {
  try {
    const pieces = doc.tokens.id_token.split('.');
    if (pieces.length !== 3 || pieces.some((piece) => !piece) || pieces[1].length > 64 * 1024)
      return refuse();
    const claims = object(JSON.parse(Buffer.from(pieces[1], 'base64url').toString('utf8')));
    const auth = object(claims['https://api.openai.com/auth']);
    // Same tuple as the selected CLI's same_owner; claims are comparisons under
    // the trusted managed flow, not independently verified identity assertions.
    const user = text(auth.chatgpt_user_id ?? auth.user_id),
      account = text(doc.tokens.account_id);
    if (!user.trim() || !account.trim()) return refuse();
    return { user, account };
  } catch {
    return refuse();
  }
}
export const sameManagedIdentity = (a: ManagedAuthDocument, b: ManagedAuthDocument): boolean => {
  const before = managedIdentity(a),
    after = managedIdentity(b);
  return before.user === after.user && before.account === after.account;
};
export function readManagedDocument(bytes: Uint8Array): ManagedAuthDocument | undefined {
  if (bytes.byteLength > 256 * 1024) return refuse();
  let value: Record<string, unknown>;
  try {
    value = object(JSON.parse(Buffer.from(bytes).toString('utf8')));
  } catch {
    return refuse();
  }
  if (value.auth_mode !== 'chatgpt' && (value.auth_mode != null || value.tokens == null))
    return undefined;
  if (
    Object.keys(value).some(
      (key) => !['auth_mode', 'OPENAI_API_KEY', 'tokens', 'last_refresh'].includes(key),
    ) ||
    value.OPENAI_API_KEY != null ||
    (value.last_refresh != null &&
      (typeof value.last_refresh !== 'string' || !Number.isFinite(Date.parse(value.last_refresh))))
  )
    return refuse();
  const tokens = object(value.tokens);
  if (
    Object.keys(tokens).some(
      (key) => !['id_token', 'access_token', 'refresh_token', 'account_id'].includes(key),
    )
  )
    return refuse();
  for (const key of ['id_token', 'access_token', 'refresh_token', 'account_id']) text(tokens[key]);
  const doc = structuredClone(value) as unknown as ManagedAuthDocument;
  managedIdentity(doc);
  return doc;
}
export function readManagedRefresh(value: unknown): ManagedRefreshResponse {
  const obj = object(value);
  if (
    Object.keys(obj).some(
      (key) =>
        ![
          'id_token',
          'access_token',
          'refresh_token',
          'token_type',
          'expires_in',
          'scope',
        ].includes(key),
    )
  )
    return refuse();
  const response: ManagedRefreshResponse = {};
  for (const key of ['id_token', 'access_token', 'refresh_token'] as const)
    if (obj[key] != null) response[key] = text(obj[key]);
  if (
    Object.keys(response).length === 0 ||
    (obj.token_type != null && obj.token_type !== 'Bearer') ||
    (obj.expires_in != null &&
      (typeof obj.expires_in !== 'number' ||
        !Number.isFinite(obj.expires_in) ||
        obj.expires_in < 0))
  )
    return refuse();
  return response;
}
export function applyManagedRefresh(
  previous: ManagedAuthDocument,
  response: ManagedRefreshResponse,
  now: number,
): ManagedAuthDocument {
  const current = structuredClone(previous);
  Object.assign(current.tokens, response);
  current.last_refresh = new Date(now).toISOString();
  if (!sameManagedIdentity(previous, current))
    throw new CodexCliError('codex-managed-auth-account-changed');
  return current;
}
export function managedBundle(doc: ManagedAuthDocument): ManagedRefreshResponse {
  return {
    id_token: doc.tokens.id_token,
    access_token: doc.tokens.access_token,
    refresh_token: doc.tokens.refresh_token,
  };
}
export function exactManagedTransform(
  bytes: Uint8Array,
  expected: ManagedAuthDocument,
  earliest: number,
  latest: number,
): boolean {
  let actual: ManagedAuthDocument | undefined;
  try {
    actual = readManagedDocument(bytes);
  } catch {
    return false;
  }
  if (!actual || !actual.last_refresh) return false;
  const at = Date.parse(actual.last_refresh);
  if (at < earliest - 2000 || at > latest + 2000) return false;
  // FileAuthStorage emits OPENAI_API_KEY:null even when the imported seed omitted it.
  const normalize = (doc: ManagedAuthDocument) =>
    JSON.stringify({
      auth_mode: doc.auth_mode ?? null,
      OPENAI_API_KEY: doc.OPENAI_API_KEY ?? null,
      tokens: {
        id_token: doc.tokens.id_token,
        access_token: doc.tokens.access_token,
        refresh_token: doc.tokens.refresh_token,
        account_id: doc.tokens.account_id,
      },
    });
  return normalize(actual) === normalize(expected);
}
