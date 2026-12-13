import { CodexCliError, record } from './protocol';

/** Public export names are protocol artifacts, not a release/hash allowlist. */
export const CODEX_REQUIRED_SCHEMAS = [
  'ClientRequest.json',
  'ServerRequest.json',
  'ServerNotification.json',
  'v1/InitializeResponse.json',
  'DynamicToolCallResponse.json',
  'v2/ThreadStartResponse.json',
  'v2/TurnStartResponse.json',
  'v2/ModelListResponse.json',
] as const;
export type CodexProtocolSchemas = Readonly<
  Record<(typeof CODEX_REQUIRED_SCHEMAS)[number], unknown>
>;
type Schema = boolean | Record<string, unknown>;
type Contract =
  | 'client-method'
  | 'tool-call'
  | 'tool-reply'
  | 'notification'
  | 'handshake'
  | 'thread-policy'
  | 'catalog'
  | 'schema';
export class CodexProtocolCompatibilityError extends CodexCliError {
  constructor(readonly diagnostic: { contract: Contract; field: string }) {
    super('codex-protocol-incompatible');
    this.message += `|contract=${diagnostic.contract}|field=${diagnostic.field}`;
  }
}
function deny(contract: Contract, field: string): never {
  throw new CodexProtocolCompatibilityError({ contract, field });
}
const schema = (value: unknown): Schema =>
  typeof value === 'boolean' ? value : record(value, 'codex-public-schema-invalid');
function resolved(value: unknown, root: Record<string, unknown>, depth = 0): Schema {
  if (depth > 64) deny('schema', 'reference-depth');
  const node = schema(value);
  if (typeof node === 'boolean' || node.$ref === undefined) return node;
  if (typeof node.$ref !== 'string' || !/^#\/(definitions|\$defs)\/[^/]+$/.test(node.$ref))
    deny('schema', 'local-reference');
  const [, collection, name] = node.$ref.split('/');
  const definitions = record(root[collection]),
    key = name.replaceAll('~1', '/').replaceAll('~0', '~');
  if (!Object.hasOwn(definitions, key)) deny('schema', 'missing-reference');
  const target = definitions[key];
  // Draft-07 ignores $ref siblings; newer dialects can change that contract.
  return resolved(target, root, depth + 1);
}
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
  'readOnly',
  'writeOnly',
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
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'uniqueItems',
  'format',
]);
/** Bounded witness check for the small JSON-schema vocabulary used by this wire
 * contract. It is deliberately not a general schema validator. A new assertion
 * on a consumed node must be understood, rather than silently ignored. */
function accepts(value: unknown, raw: unknown, root: Record<string, unknown>, depth = 0): boolean {
  if (depth > 64) return false;
  const node = resolved(raw, root);
  if (typeof node === 'boolean') return node;
  if (Object.keys(node).some((key) => !annotations.has(key))) return false;
  if (
    Array.isArray(node.allOf) &&
    !node.allOf.every((part) => accepts(value, part, root, depth + 1))
  )
    return false;
  if (
    Array.isArray(node.anyOf) &&
    !node.anyOf.some((part) => accepts(value, part, root, depth + 1))
  )
    return false;
  if (
    Array.isArray(node.oneOf) &&
    node.oneOf.filter((part) => accepts(value, part, root, depth + 1)).length !== 1
  )
    return false;
  if (
    Array.isArray(node.enum) &&
    !node.enum.some((entry) => JSON.stringify(entry) === JSON.stringify(value))
  )
    return false;
  if ('const' in node && JSON.stringify(node.const) !== JSON.stringify(value)) return false;
  const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (node.type !== undefined) {
    const types = Array.isArray(node.type) ? node.type : [node.type];
    if (
      !types.includes(kind) &&
      !(kind === 'number' && Number.isInteger(value) && types.includes('integer'))
    )
      return false;
  }
  if (
    typeof value === 'string' &&
    ((typeof node.minLength === 'number' && [...value].length < node.minLength) ||
      (typeof node.maxLength === 'number' && [...value].length > node.maxLength))
  )
    return false;
  if (
    typeof value === 'number' &&
    ((typeof node.minimum === 'number' && value < node.minimum) ||
      (typeof node.maximum === 'number' && value > node.maximum))
  )
    return false;
  if (node.format !== undefined) {
    if (!['uint32', 'uint64', 'int32', 'int64', 'double', 'float'].includes(String(node.format)))
      return false;
    if (
      typeof value === 'number' &&
      ((String(node.format).startsWith('uint') && value < 0) ||
        (node.format === 'uint32' && value > 4294967295) ||
        (node.format === 'int32' && (value < -2147483648 || value > 2147483647)))
    )
      return false;
  }
  if (Array.isArray(value)) {
    if (
      (typeof node.minItems === 'number' && value.length < node.minItems) ||
      (typeof node.maxItems === 'number' && value.length > node.maxItems)
    )
      return false;
    if (
      node.uniqueItems === true &&
      new Set(value.map((entry) => JSON.stringify(entry))).size !== value.length
    )
      return false;
    if (
      node.items !== undefined &&
      !value.every((entry) => accepts(entry, node.items, root, depth + 1))
    )
      return false;
  } else if (
    value !== null &&
    typeof value === 'object' &&
    (node.type === 'object' ||
      node.properties !== undefined ||
      node.required !== undefined ||
      node.additionalProperties !== undefined)
  ) {
    const object = value as Record<string, unknown>;
    if (
      Array.isArray(node.required) &&
      node.required.some((key) => typeof key !== 'string' || !Object.hasOwn(object, key))
    )
      return false;
    const properties = node.properties === undefined ? {} : record(node.properties);
    for (const [key, entry] of Object.entries(object)) {
      if (Object.hasOwn(properties, key)) {
        if (!accepts(entry, properties[key], root, depth + 1)) return false;
      } else if (
        node.additionalProperties !== undefined &&
        !accepts(entry, node.additionalProperties, root, depth + 1)
      )
        return false;
    }
  }
  return true;
}
/** In addition to acceptance, consumed fields must actually be declared. This
 * distinguishes a supported input from an ignored unknown field. Compose local
 * properties with the matching union branches (image URL is one such shape). */
function declares(value: unknown, raw: unknown, root: Record<string, unknown>, depth = 0): boolean {
  if (depth > 64) return false;
  const node = resolved(raw, root);
  if (typeof node === 'boolean') return node;
  if (
    [
      'type',
      'properties',
      'additionalProperties',
      'required',
      'items',
      'oneOf',
      'anyOf',
      'allOf',
      'enum',
      'const',
    ].every((key) => !(key in node))
  )
    return true;
  if (Array.isArray(value)) {
    if (node.items !== undefined)
      return value.every((entry) => declares(entry, node.items, root, depth + 1));
    return [node.oneOf, node.anyOf].some(
      (group) =>
        Array.isArray(group) &&
        group.some(
          (branch) => accepts(value, branch, root) && declares(value, branch, root, depth + 1),
        ),
    );
  }
  if (value === null || typeof value !== 'object') return true;
  const properties = declaredProperties(value, node, root, depth);
  for (const [key, entry] of Object.entries(value)) {
    if (Object.hasOwn(properties, key)) {
      if (!declares(entry, properties[key], root, depth + 1)) return false;
    } else if (
      node.additionalProperties === undefined ||
      !declares(entry, node.additionalProperties, root, depth + 1)
    )
      return false;
  }
  return true;
}
function declaredProperties(
  value: unknown,
  raw: unknown,
  root: Record<string, unknown>,
  depth: number,
): Record<string, unknown> {
  if (depth > 64) return {};
  const node = resolved(raw, root);
  if (typeof node === 'boolean') return {};
  const properties: Record<string, unknown> = Object.assign(
    Object.create(null),
    node.properties === undefined ? {} : record(node.properties),
  );
  for (const group of [node.oneOf, node.anyOf, node.allOf])
    if (Array.isArray(group)) {
      for (const branch of group)
        if (accepts(value, branch, root))
          Object.assign(properties, declaredProperties(value, branch, root, depth + 1));
    }
  return properties;
}
function alternatives(
  raw: unknown,
  root: Record<string, unknown>,
  depth = 0,
): Record<string, unknown>[] {
  if (depth > 64) deny('schema', 'reference-depth');
  const node = resolved(raw, root);
  if (typeof node === 'boolean') return [];
  if (Array.isArray(node.allOf) && node.allOf.length === 1 && node.properties === undefined)
    return alternatives(node.allOf[0], root, depth + 1);
  const branches = node.oneOf ?? node.anyOf;
  return Array.isArray(branches)
    ? branches.flatMap((branch) => alternatives(branch, root, depth + 1))
    : [node];
}
function method(
  root: Record<string, unknown>,
  name: string,
  contract: Contract,
): Record<string, unknown> {
  const matches = alternatives(root, root).filter((node) => {
    const property = record(node.properties).method;
    const discriminator = property === undefined ? undefined : resolved(property, root);
    return (
      discriminator &&
      typeof discriminator !== 'boolean' &&
      (discriminator.const === name ||
        (Array.isArray(discriminator.enum) && discriminator.enum.includes(name)))
    );
  });
  if (matches.length !== 1) deny(contract, name);
  return matches[0];
}
function field(root: Record<string, unknown>, raw: unknown, keys: readonly string[]): Schema[] {
  if (!keys.length) return [resolved(raw, root)];
  return alternatives(raw, root).flatMap((node) => {
    const properties = node.properties === undefined ? {} : record(node.properties);
    return Object.hasOwn(properties, keys[0])
      ? field(root, properties[keys[0]], keys.slice(1))
      : [];
  });
}
function requireField(
  root: Record<string, unknown>,
  raw: unknown,
  keys: readonly string[],
  value: unknown,
  contract: Contract,
  label = keys.join('.'),
) {
  if (!field(root, raw, keys).some((candidate) => accepts(value, candidate, root)))
    deny(contract, label);
}
const tool = {
  type: 'function',
  name: 'closure_batch',
  description: 'Closure finite tool batch.',
  inputSchema: {
    type: 'object',
    properties: { calls: { type: 'array' } },
    required: ['calls'],
    additionalProperties: false,
  },
};
/** Required inputs are witnesses, not prompts or executable tool grants. */
export function qualifyCodexProtocolSchemas(schemas: CodexProtocolSchemas): void {
  for (const name of CODEX_REQUIRED_SCHEMAS) {
    const root = record(schemas[name], 'codex-public-schema-invalid');
    if (root.$schema !== 'http://json-schema.org/draft-07/schema#') deny('schema', 'dialect');
  }
  const client = record(schemas['ClientRequest.json']);
  const witnesses: Record<string, Record<string, unknown>> = {
    initialize: {
      clientInfo: { name: 'closure_cli_bridge', version: '1' },
      capabilities: { experimentalApi: true },
    },
    'config/read': { includeLayers: true },
    'skills/list': {},
    'experimentalFeature/list': {},
    'account/read': { refreshToken: false },
    'model/list': { includeHidden: false, limit: 100, cursor: 'opaque' },
    'thread/start': {
      model: 'closure_model',
      modelProvider: 'openai',
      cwd: 'C:/closure-owned',
      baseInstructions: '',
      developerInstructions: '',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: 'read-only',
      ephemeral: true,
      allowProviderModelFallback: false,
      dynamicTools: [tool],
    },
    'thread/inject_items': {
      threadId: 'thread',
      items: [
        { type: 'function_call', call_id: 'native_pair', name: 'present_result', arguments: '{}' },
        { type: 'function_call_output', call_id: 'native_pair', output: 'Committed result.' },
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_image', image_url: 'data:image/png;base64,AA==', detail: 'original' },
          ],
        },
      ],
    },
    'turn/start': {
      threadId: 'thread',
      input: [
        { type: 'text', text: 'Owned.' },
        { type: 'image', url: 'data:image/png;base64,AA==', detail: 'original' },
      ],
      outputSchema: {
        type: 'object',
        properties: { valid: { type: 'boolean' } },
        required: ['valid'],
        additionalProperties: false,
      },
    },
    'turn/interrupt': { threadId: 'thread', turnId: 'turn' },
  };
  for (const [name, params] of Object.entries(witnesses)) {
    const definition = method(client, name, 'client-method');
    const value = { id: 'closure:1', method: name, params };
    if (!accepts(value, definition, client) || !declares(value, definition, client)) {
      for (const [key, entry] of Object.entries(params))
        if (
          !field(client, definition, ['params', key]).some(
            (candidate) => accepts(entry, candidate, client) && declares(entry, candidate, client),
          )
        )
          deny('client-method', name + '.' + key);
      deny('client-method', name);
    }
  }
  const server = record(schemas['ServerRequest.json']),
    call = method(server, 'item/tool/call', 'tool-call');
  for (const [key, value] of Object.entries({
    threadId: 'thread',
    turnId: 'turn',
    callId: 'call',
    tool: 'closure_batch',
    namespace: null,
    arguments: { calls: [] },
  })) {
    requireField(server, call, ['params', key], value, 'tool-call', key);
  }
  const reply = record(schemas['DynamicToolCallResponse.json']);
  if (
    !accepts(
      {
        success: true,
        contentItems: [
          { type: 'inputText', text: 'Closure result.' },
          { type: 'inputImage', imageUrl: 'data:image/png;base64,AA==' },
        ],
      },
      reply,
      reply,
    )
  )
    deny('tool-reply', 'contentItems');
  if (
    !accepts(
      { success: false, contentItems: [{ type: 'inputText', text: 'Closure denied.' }] },
      reply,
      reply,
    )
  )
    deny('tool-reply', 'denial');
  const handshake = record(schemas['v1/InitializeResponse.json']);
  requireField(handshake, handshake, ['userAgent'], 'codex/0.999.0', 'handshake');
  requireField(handshake, handshake, ['codexHome'], 'C:/closure-owned/profile', 'handshake');
  const thread = record(schemas['v2/ThreadStartResponse.json']);
  for (const [key, value] of Object.entries({
    'thread.id': 'thread',
    'thread.ephemeral': true,
    model: 'closure_model',
    modelProvider: 'openai',
    cwd: 'C:/closure-owned',
    approvalPolicy: 'never',
    'sandbox.type': 'readOnly',
    'sandbox.networkAccess': false,
  }))
    requireField(thread, thread, key.split('.'), value, 'thread-policy');
  const turn = record(schemas['v2/TurnStartResponse.json']);
  requireField(turn, turn, ['turn', 'id'], 'turn', 'notification');
  const catalog = record(schemas['v2/ModelListResponse.json']);
  const models = field(catalog, catalog, ['data']).flatMap((node) =>
    typeof node === 'boolean' || node.items === undefined ? [] : [node.items],
  );
  for (const [key, value] of Object.entries({
    id: 'closure_model',
    model: 'closure_model',
    displayName: 'Model',
    inputModalities: ['text', 'image'],
  })) {
    if (
      !models.some((item) =>
        field(catalog, item, [key]).some((candidate) => accepts(value, candidate, catalog)),
      )
    )
      deny('catalog', key);
  }
  const notifications = record(schemas['ServerNotification.json']);
  for (const name of [
    'turn/started',
    'turn/completed',
    'item/started',
    'item/completed',
    'item/agentMessage/delta',
    'item/reasoning/summaryTextDelta',
    'item/reasoning/textDelta',
    'thread/tokenUsage/updated',
    'error',
  ]) {
    const definition = method(notifications, name, 'notification');
    requireField(
      notifications,
      definition,
      ['params', 'threadId'],
      'thread',
      'notification',
      name + '.threadId',
    );
    const turnKey = name.startsWith('turn/') ? ['turn', 'id'] : ['turnId'];
    requireField(
      notifications,
      definition,
      ['params', ...turnKey],
      'turn',
      'notification',
      name + '.turnId',
    );
    if (name.endsWith('/delta'))
      requireField(
        notifications,
        definition,
        ['params', 'delta'],
        'text',
        'notification',
        name + '.delta',
      );
    if (name === 'thread/tokenUsage/updated')
      for (const key of ['inputTokens', 'outputTokens', 'totalTokens']) {
        requireField(
          notifications,
          definition,
          ['params', 'tokenUsage', 'total', key],
          1,
          'notification',
          'usage.' + key,
        );
      }
  }
}
