import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { DECON_P1B_SEGMENT_WIRE_JSON_SCHEMA } from '@closure/shared-contracts';
import {
  ACP_MCP_SCHEMA_CACHE_MAX_ENTRIES,
  clearAcpMcpSchemaCacheForTest,
  createAntigravityAcpMcpHttp,
  getAcpMcpSchemaCacheStats,
  normalizeAcpMcpInputSchema,
  prepareAcpMcpWireTools,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpMcpHttp';
import { createAcpEpochMcpGuard } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpAdapterHelpers';
import { createAntigravityAcpTurn } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurn';
import type { NativeReleasePhase } from '@closure/pi-runtime-host/runtime/cliBridge/nativeReleaseGuard';
import { ModelAdmissionDeniedError } from '../main/runtime/piDurable';
import { acpAgent, acpInput, acpMemoryWire, deferred } from './antigravityAcpFixture';

const endpoints: Awaited<ReturnType<typeof createAntigravityAcpMcpHttp>>[] = [];
afterEach(async () => {
  while (endpoints.length) await endpoints.pop()!.close();
});
const face = [
  {
    name: 'append',
    description: 'Owned synthetic append',
    inputSchema: {
      type: 'object',
      properties: { marker: { type: 'string' } },
      required: ['marker'],
      additionalProperties: false,
    },
  },
];
async function fixture(overrides: Partial<Parameters<typeof createAntigravityAcpMcpHttp>[0]> = {}) {
  const dispatch = vi.fn(async () => ({ ok: true as const, output: 'ACTUAL_COMMITTED_RECEIPT' }));
  const onError = vi.fn();
  const current = vi.fn(async () => {});
  const endpoint = await createAntigravityAcpMcpHttp({
    tools: face,
    token: randomUUID(),
    dispatch,
    onError,
    assertCurrent: current,
    ...overrides,
  });
  endpoints.push(endpoint);
  let sequence = 0;
  const post = (method: string, params: unknown = {}, headers: Record<string, string> = {}) =>
    fetch(endpoint.serverUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-11-25',
        ...endpoint.headers,
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }),
    });
  const rpc = async (method: string, params: unknown = {}) => {
    const response = await post(method, params);
    expect(response.status).toBe(200);
    const body = await response.text();
    return JSON.parse(
      body.startsWith('{')
        ? body
        : body
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .at(-1)!
            .slice(5),
    );
  };
  return { endpoint, dispatch, current, onError, post, rpc };
}

it('serves legacy MCP discovery and the exact Native receipt through the official HTTP SDK', async () => {
  const fx = await fixture();
  const initialized = await fx.rpc('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'Closure synthetic ACP MCP client', version: '0.5.0' },
  });
  expect(initialized.result.protocolVersion).toBe('2025-11-25');
  expect(initialized.result.capabilities).not.toHaveProperty('resources');
  expect((await fx.rpc('tools/list')).result.tools).toEqual(
    face.map((t) => ({ ...t, _meta: { 'antigravity/alwaysLoad': true } })),
  );
  expect(
    (await fx.rpc('tools/call', { name: 'append', arguments: { marker: '中文' } })).result,
  ).toEqual({ content: [{ type: 'text', text: 'ACTUAL_COMMITTED_RECEIPT' }] });
  expect(fx.dispatch).toHaveBeenCalledWith('1', 'append', { marker: '中文' });
  expect(fx.onError).not.toHaveBeenCalled();
});

it('rejects unauthorized requests, browser origins, other hosts and undeclared tools without dispatch', async () => {
  const fx = await fixture();
  expect((await fx.post('tools/list', {}, { Authorization: 'Bearer WRONG' })).status).toBe(401);
  expect((await fx.post('tools/list', {}, { Origin: 'https://example.com' })).status).toBe(403);
  // Fetch controls Host itself; use the real Node request boundary here.
  const hostStatus = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      fx.endpoint.serverUrl,
      { method: 'POST', headers: { ...fx.endpoint.headers, Host: 'example.com' } },
      (res) => {
        res.resume();
        res.once('end', () => resolve(res.statusCode));
      },
    );
    req.once('error', reject);
    req.end();
  });
  expect(hostStatus).toBe(403);
  expect((await fx.rpc('tools/call', { name: 'present_result', arguments: {} })).error.code).toBe(
    -32602,
  );
  expect(
    (await fx.rpc('tools/call', { name: 'append', arguments: { extra: true } })).result.isError,
  ).toBe(true);
  expect((await fx.rpc('resources/list')).error.code).toBe(-32601);
  expect(fx.dispatch).not.toHaveBeenCalled();
});

it('withholds HTTP tool output until Native commit and successor admission finish', async () => {
  const entered = deferred<void>(),
    committed = deferred<void>();
  const fx = await fixture({
    dispatch: async () => {
      entered.resolve();
      await committed.promise;
      return { ok: true, output: 'AFTER_NATIVE_COMMIT' };
    },
  });
  let released = false;
  const response = fx
    .rpc('tools/call', { name: 'append', arguments: { marker: 'exact' } })
    .then((value) => {
      released = true;
      return value;
    });
  await entered.promise;
  expect(released).toBe(false);
  committed.resolve();
  expect((await response).result.content).toEqual([{ type: 'text', text: 'AFTER_NATIVE_COMMIT' }]);
});

it('closes the response before a stale Native result can become a provider continuation', async () => {
  const entered = deferred<void>(),
    committed = deferred<void>();
  let stale = false;
  const fx = await fixture({
    assertCurrent: async () => {
      if (stale) throw new Error('SOURCE_CHANGED');
    },
    dispatch: async () => {
      entered.resolve();
      await committed.promise;
      return { ok: true, output: 'MUST_NOT_RELEASE' };
    },
  });
  const response = fx.rpc('tools/call', { name: 'append', arguments: { marker: 'exact' } });
  const rejected = expect(response).rejects.toThrow();
  await entered.promise;
  stale = true;
  committed.resolve();
  await rejected;
  expect(fx.onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'SOURCE_CHANGED' }));
});

it('normalizes Draft-07 oneOf, const, nullable anyOf, exclusiveMinimum, and record schemas on tools/list while keeping original Draft-07 validation on tools/call', async () => {
  const complexTool = {
    name: 'workbench_request_execution_like',
    description: 'Discriminated union + const + nullable + exclusiveMinimum + record schema',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      oneOf: [
        {
          type: 'object',
          properties: {
            kind: { type: 'string', const: 'task' },
            version: { type: 'integer', const: 1 },
            includePublished: { type: 'boolean', const: true },
            limit: { type: 'integer', exclusiveMinimum: 0 },
            taskId: { type: 'string' },
            vad: {
              description: 'Optional nullable VAD vector',
              anyOf: [
                {
                  type: 'object',
                  properties: { v: { type: 'number' } },
                  required: ['v'],
                  additionalProperties: false,
                },
                { type: 'null' },
              ],
            },
            field: {
              anyOf: [
                { type: 'string', enum: ['outline', 'scene_graph'] },
                { type: 'string', const: 'overview' },
              ],
            },
            details: {
              type: 'object',
              propertyNames: { type: 'string' },
              additionalProperties: { type: 'string' },
            },
          },
          required: ['kind', 'version', 'taskId'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: {
            kind: { type: 'string', const: 'continuing' },
            version: { type: 'integer', const: 1 },
            condition: { type: 'string' },
          },
          required: ['kind', 'version', 'condition'],
          additionalProperties: false,
        },
      ],
    },
  };

  const wire = normalizeAcpMcpInputSchema(complexTool.inputSchema);
  expect(wire.type).toBe('object');
  expect(wire).not.toHaveProperty('oneOf');
  expect(wire).not.toHaveProperty('$schema');
  expect(wire.required).toEqual(['kind', 'version']);
  expect(wire.additionalProperties).toBe(false);

  const props = wire.properties as Record<string, Record<string, unknown>>;
  expect(props.kind).toEqual({ type: 'string', enum: ['task', 'continuing'] });
  expect(props.version).toEqual({ type: 'integer', minimum: 1, maximum: 1 });
  expect(props.includePublished).toEqual({ type: 'boolean' });
  expect(props.limit).toEqual({ type: 'integer', minimum: 1 });
  expect(props.vad).toEqual({
    description: 'Optional nullable VAD vector',
    type: 'object',
    properties: { v: { type: 'number' } },
    required: ['v'],
    additionalProperties: false,
    nullable: true,
  });
  expect(props.field).toEqual({
    type: 'string',
    enum: ['outline', 'scene_graph', 'overview'],
  });
  expect(props.details).toEqual({ type: 'object' });

  const fx = await fixture({ tools: [complexTool] });
  const listed = (await fx.rpc('tools/list')).result.tools;
  expect(listed).toEqual([
    {
      name: complexTool.name,
      description: complexTool.description,
      inputSchema: wire,
      _meta: { 'antigravity/alwaysLoad': true },
    },
  ]);

  // Invalid discriminated branch (kind="task" missing required taskId) must still fail Draft-07 validation before dispatch
  const badBranch = await fx.rpc('tools/call', {
    name: complexTool.name,
    arguments: { kind: 'task', version: 1, condition: 'wrong-branch' },
  });
  expect(badBranch.result.isError).toBe(true);
  expect(fx.dispatch).not.toHaveBeenCalled();

  // Valid branch with nullable vad=null and record details must pass validation and reach Native dispatch
  const goodCall = await fx.rpc('tools/call', {
    name: complexTool.name,
    arguments: {
      kind: 'task',
      version: 1,
      includePublished: true,
      limit: 2,
      taskId: 't-1',
      vad: null,
      field: 'overview',
      details: { k: 'v' },
    },
  });
  expect(goodCall.result).toEqual({
    content: [{ type: 'text', text: 'ACTUAL_COMMITTED_RECEIPT' }],
  });
  expect(fx.dispatch).toHaveBeenCalledTimes(1);
});

it('compacts oversized wire toolsets under Antigravity eager budget while keeping full Draft-07 validation on tools/call', async () => {
  const witnessSchema = {
    type: 'object',
    properties: {
      inode: {
        type: 'string',
        minLength: 1,
        maxLength: 128,
        description: 'Internal inode witness',
      },
      birthtimeNs: {
        type: 'string',
        pattern: '^[0-9]+$',
        description: 'Internal timestamp witness',
      },
    },
    required: ['inode', 'birthtimeNs'],
    additionalProperties: false,
  };
  const largeTools = Array.from({ length: 24 }, (_, idx) => ({
    name: `heavy_tool_${idx}`,
    description: `${'这是用于测试大型工具集线面预算压缩与延迟加载防护的详细工具说明文本。'.repeat(6)}末尾补充说明`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 3, maxLength: 64, description: 'Target identifier' },
        domain: {
          type: 'string',
          enum: ['chapter', 'field', 'setting'],
          description: 'Target domain',
        },
        rootWitness: witnessSchema,
        registryRootWitness: witnessSchema,
        journalWitness: witnessSchema,
      },
      required: ['id', 'domain'],
      additionalProperties: false,
    },
  }));

  const fx = await fixture({ tools: largeTools });
  const listed = (await fx.rpc('tools/list')).result.tools as Array<Record<string, unknown>>;
  expect(listed).toHaveLength(24);
  const wireBytes = Buffer.byteLength(JSON.stringify(listed), 'utf8');
  expect(wireBytes).toBeLessThan(40_000);

  const first = listed[0]!;
  expect(first._meta).toEqual({ 'antigravity/alwaysLoad': true });
  expect((first.description as string).length).toBeLessThanOrEqual(80);
  const firstProps = (first.inputSchema as { properties: Record<string, unknown> }).properties;
  expect(firstProps.domain).toEqual({ type: 'string', enum: ['chapter', 'field', 'setting'] });
  expect(firstProps.rootWitness).toEqual({ type: 'object' });

  // Original minLength: 3 and additionalProperties: false must still be enforced on tools/call!
  const tooShort = await fx.rpc('tools/call', {
    name: 'heavy_tool_0',
    arguments: { id: 'ab', domain: 'chapter' },
  });
  expect(tooShort.result.isError).toBe(true);
  expect(fx.dispatch).not.toHaveBeenCalled();

  const valid = await fx.rpc('tools/call', {
    name: 'heavy_tool_0',
    arguments: { id: 'ch-01', domain: 'chapter', rootWitness: { inode: '1', birthtimeNs: '2' } },
  });
  expect(valid.result).toEqual({ content: [{ type: 'text', text: 'ACTUAL_COMMITTED_RECEIPT' }] });
  expect(fx.dispatch).toHaveBeenCalledTimes(1);
});

it('coerces omitted or null arguments to {} for zero-argument tools while still rejecting missing required fields', async () => {
  const zeroArgTool = {
    name: 'project_meta',
    description: 'Read project metadata',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  };
  const fx = await fixture({ tools: [zeroArgTool, ...face] });

  // Go MCP client omits `arguments` (`json:"arguments,omitempty"`) when calling zero-arg tools
  const omittedArgs = await fx.rpc('tools/call', {
    name: 'project_meta',
    _meta: { 'antigravity.google/root_conversation_id': 'conv-1' },
  });
  expect(omittedArgs.result).toEqual({
    content: [{ type: 'text', text: 'ACTUAL_COMMITTED_RECEIPT' }],
  });
  expect(fx.dispatch).toHaveBeenCalledWith('1', 'project_meta', {});

  // JSON-RPC CallToolRequestSchema requires `arguments` to be an object when present (rejects null at RPC boundary)
  const nullArgs = await fx.rpc('tools/call', {
    name: 'project_meta',
    arguments: null,
  });
  expect(nullArgs.error.code).toBe(-32602);
  expect(fx.dispatch).toHaveBeenCalledTimes(1);

  // Required-argument tool must still fail validation without dispatch when arguments are omitted
  const missingReq = await fx.rpc('tools/call', { name: 'append' });
  expect(missingReq.result.isError).toBe(true);
  expect(fx.dispatch).toHaveBeenCalledTimes(1);
});

it('keeps full 116-tool builtin catalog under Antigravity eager ceiling and preserves asset_cards_update discriminators and Draft-07 validation', async () => {
  const { registerBuiltinTools } = await import('../../../agent/src/tool/builtin');
  const { registry } = await import('../../../agent/src/tool/registry');
  const { toolInputJsonSchema } = await import('../../../agent/src/tool/jsonSchema');
  registry.__clearForTest();
  registerBuiltinTools();
  const builtinFace = registry.all().map((t) => ({
    name: t.id,
    description: t.description,
    inputSchema: toolInputJsonSchema(t.parameters) as Record<string, unknown>,
  }));
  expect(builtinFace.length).toBeGreaterThanOrEqual(110);

  const fx = await fixture({ tools: builtinFace });
  const listed = (await fx.rpc('tools/list')).result.tools as Array<Record<string, unknown>>;
  expect(listed).toHaveLength(builtinFace.length);
  expect(
    listed.every((t) => (t._meta as Record<string, unknown>)?.['antigravity/alwaysLoad'] === true),
  ).toBe(true);

  const declarationBytesWithoutMeta = Buffer.byteLength(
    JSON.stringify(listed.map(({ _meta, ...decl }) => decl)),
    'utf8',
  );
  expect(declarationBytesWithoutMeta).toBeLessThan(54_000);

  const assetCardsTool = listed.find((t) => t.name === 'asset_cards_update')!;
  expect(assetCardsTool).toBeDefined();
  const actionsItems = (
    assetCardsTool.inputSchema as { properties: Record<string, { items: Record<string, unknown> }> }
  ).properties.actions!.items as {
    properties: Record<string, Record<string, unknown>>;
    required: string[];
  };
  expect(actionsItems.required).toEqual(['op']);
  expect(actionsItems.properties.op).toEqual({
    type: 'string',
    enum: expect.arrayContaining(['add_card', 'update_card', 'remove_card']),
  });
  const cardSchema = actionsItems.properties.card as {
    type: string;
    required: string[];
    properties: Record<string, unknown>;
  };
  expect(cardSchema.type).toBe('object');
  expect(cardSchema.required).toEqual(['id', 'name', 'type']);
  expect(cardSchema.properties.tier).toEqual({ type: 'string', enum: ['core', 'micro'] });

  // Verify branch-specific fields on discriminated array items and open value slots are NOT stripped
  const promiseTool = listed.find((t) => t.name === 'promise_ledger_update')!;
  const promiseItemsProps = (
    promiseTool.inputSchema as {
      properties: Record<string, { items: { properties: Record<string, unknown> } }>;
    }
  ).properties.actions!.items.properties;
  expect(promiseItemsProps).toHaveProperty('patch');
  expect(promiseItemsProps).toHaveProperty('expected');

  const worldEventsTool = listed.find((t) => t.name === 'write_world_events')!;
  const patchItemsProps = (
    worldEventsTool.inputSchema as {
      properties: Record<string, { items: { properties: Record<string, unknown> } }>;
    }
  ).properties.patches!.items.properties;
  expect(patchItemsProps).toHaveProperty('value');

  // Verify compact top-level objects (<= 450B after stripping descriptions/bounds) retain their properties
  const mentionsTool = listed.find((t) => t.name === 'record_episode_mentions')!;
  const declarationSchema = (
    mentionsTool.inputSchema as { properties: Record<string, Record<string, unknown>> }
  ).properties.declaration!;
  expect(declarationSchema).toHaveProperty('properties');

  // Invalid tier enum ("supporting") must still be rejected by original Draft-07 validation on tools/call
  const badTier = await fx.rpc('tools/call', {
    name: 'asset_cards_update',
    arguments: {
      actions: [
        {
          op: 'add_card',
          card: { id: 'char_nice_nature', name: '优秀素质', type: 'character', tier: 'supporting' },
        },
      ],
    },
  });
  expect(badTier.result.isError).toBe(true);
  expect(fx.dispatch).not.toHaveBeenCalled();

  // Valid add_card ("core" tier + location without tier) must pass validation and reach Native dispatch
  const goodCards = await fx.rpc('tools/call', {
    name: 'asset_cards_update',
    arguments: {
      actions: [
        {
          op: 'add_card',
          card: {
            id: 'char_nice_nature',
            name: '优秀素质',
            type: 'character',
            tier: 'core',
            summary: '复健日常的守望挚友',
          },
        },
        {
          op: 'add_card',
          card: {
            id: 'loc_nakayama_winter_turf',
            name: '冬日中山终幕草坪',
            type: 'location',
            summary: '有马终幕决战舞台',
          },
        },
      ],
    },
  });
  expect(goodCards.result).toEqual({
    content: [{ type: 'text', text: 'ACTUAL_COMMITTED_RECEIPT' }],
  });
  expect(fx.dispatch).toHaveBeenCalledTimes(1);
});

it('exports ACP McpServerHttp descriptor with array headers and suppresses spurious onError on abortPending', async () => {
  const entered = deferred<void>();
  const customName = 'novel_writing_deadbeef';
  const fx = await fixture({
    serverName: customName,
    dispatch: async () => {
      entered.resolve();
      return await new Promise<never>(() => {});
    },
  });
  const acpDescriptor = fx.endpoint.toAcpMcpServerHttp(customName);
  expect(acpDescriptor).toEqual({
    type: 'http',
    name: customName,
    url: fx.endpoint.serverUrl,
    headers: [{ name: 'Authorization', value: fx.endpoint.headers.Authorization }],
  });
  const initialized = await fx.rpc('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'Closure synthetic ACP MCP client', version: '0.5.0' },
  });
  expect(initialized.result.serverInfo.name).toBe(customName);

  const pendingCall = fx.rpc('tools/call', {
    name: 'append',
    arguments: { marker: 'hanging-finish' },
  });
  const settled = expect(pendingCall).rejects.toThrow();
  await entered.promise;
  fx.endpoint.abortPending();
  await settled;
  expect(fx.onError).not.toHaveBeenCalled();
});

const FORBIDDEN_WIRE_SCHEMA_KEYS = new Set([
  '$ref',
  'definitions',
  '$defs',
  'allOf',
  'oneOf',
  'prefixItems',
  'patternProperties',
  'not',
  'if',
  'then',
  'else',
  'dependentSchemas',
  'dependencies',
  '$schema',
  '$id',
  'propertyNames',
]);

function findForbiddenSchemaArtifacts(node: unknown, path = '$'): string[] {
  const hits: string[] = [];
  if (typeof node === 'string') {
    if (node.includes('#/definitions/') || node.includes('#/$defs/')) {
      hits.push(`${path}=${node}`);
    }
    return hits;
  }
  if (Array.isArray(node)) {
    node.forEach((item, idx) =>
      hits.push(...findForbiddenSchemaArtifacts(item, `${path}[${idx}]`)),
    );
    return hits;
  }
  if (node && typeof node === 'object') {
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      const childPath = `${path}.${key}`;
      if (FORBIDDEN_WIRE_SCHEMA_KEYS.has(key)) {
        hits.push(childPath);
      }
      if (key === 'additionalProperties' && typeof val !== 'boolean') {
        hits.push(`${childPath}(non-boolean)`);
      }
      if (key === 'properties' && val && typeof val === 'object' && !Array.isArray(val)) {
        for (const [propKey, propVal] of Object.entries(val as Record<string, unknown>)) {
          hits.push(...findForbiddenSchemaArtifacts(propVal, `${childPath}.${propKey}`));
        }
        continue;
      }
      if (key === 'default' || key === 'example') {
        continue;
      }
      hits.push(...findForbiddenSchemaArtifacts(val, childPath));
    }
  }
  return hits;
}

it('resolves and flattens allOf, cyclic z.json() $ref, prefixItems, and unsupported keywords with zero residual $ref', () => {
  const raw = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    definitions: {
      __schema3: {
        anyOf: [
          { type: 'string' },
          { type: 'number' },
          { type: 'boolean' },
          { type: 'null' },
          { type: 'array', items: { $ref: '#/definitions/__schema3' } },
          {
            type: 'object',
            propertyNames: { type: 'string' },
            additionalProperties: { $ref: '#/definitions/__schema3' },
          },
        ],
      },
      CycleA: {
        type: 'object',
        properties: { b: { $ref: '#/definitions/CycleB' } },
      },
      CycleB: {
        type: 'object',
        properties: { a: { $ref: '#/definitions/CycleA' } },
      },
      BaseMeta: {
        type: 'object',
        properties: { id: { type: 'string', minLength: 1 } },
        required: ['id'],
        additionalProperties: false,
      },
      ExtraMeta: {
        type: 'object',
        properties: { tag: { type: 'string', enum: ['a', 'b'] } },
        required: ['tag'],
        additionalProperties: false,
      },
    },
    properties: {
      afterCondition: {
        description: 'Optional recursive JSON condition',
        allOf: [{ $ref: '#/definitions/__schema3' }],
      },
      combined: {
        allOf: [{ $ref: '#/definitions/BaseMeta' }, { $ref: '#/definitions/ExtraMeta' }],
      },
      narrowString: {
        allOf: [
          { type: 'string', enum: ['x', 'y', 'z'], minLength: 1 },
          { type: 'string', enum: ['y', 'z'], maxLength: 8 },
        ],
      },
      cyclic: { $ref: '#/definitions/CycleA' },
      tuple: {
        type: 'array',
        prefixItems: [{ type: 'string' }, { $ref: '#/definitions/__schema3' }],
      },
      patterned: {
        type: 'object',
        patternProperties: { '^[a-z]+$': { $ref: '#/definitions/__schema3' } },
        dependentSchemas: { a: { $ref: '#/definitions/BaseMeta' } },
        not: { $ref: '#/definitions/ExtraMeta' },
        if: { $ref: '#/definitions/BaseMeta' },
        then: { $ref: '#/definitions/ExtraMeta' },
        else: { $ref: '#/definitions/CycleA' },
      },
    },
    required: ['combined'],
  };

  const normalized = normalizeAcpMcpInputSchema(raw);
  expect(findForbiddenSchemaArtifacts(normalized)).toEqual([]);

  const props = normalized.properties as Record<string, Record<string, unknown>>;
  expect(props.afterCondition).toMatchObject({
    description: 'Optional recursive JSON condition',
    nullable: true,
    anyOf: expect.arrayContaining([
      { type: 'string' },
      { type: 'number' },
      { type: 'boolean' },
      { type: 'object' },
    ]),
  });
  expect(props.combined).toEqual({
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1 },
      tag: { type: 'string', enum: ['a', 'b'] },
    },
    required: ['id', 'tag'],
    additionalProperties: false,
  });
  expect(props.narrowString).toEqual({
    type: 'string',
    enum: ['y', 'z'],
    minLength: 1,
    maxLength: 8,
  });
  expect(props.tuple.type).toBe('array');
  expect(props.tuple.items).toBeDefined();
  expect(props.patterned).toEqual({ type: 'object' });
});

it('guarantees zero $ref, definitions, $defs, or allOf across EVERY registered Closure builtin MCP tool (including atlas_sync_propose)', async () => {
  const { registerBuiltinTools } = await import('../../../agent/src/tool/builtin');
  const { registry } = await import('../../../agent/src/tool/registry');
  const { toolInputJsonSchema } = await import('../../../agent/src/tool/jsonSchema');
  registry.__clearForTest();
  registerBuiltinTools();

  const builtinFace = registry.all().map((t) => ({
    name: t.id,
    description: t.description,
    inputSchema: toolInputJsonSchema(t.parameters) as Record<string, unknown>,
  }));
  expect(builtinFace.some((t) => t.name === 'atlas_sync_propose')).toBe(true);

  // 1. Direct normalizeAcpMcpInputSchema check across every single tool
  for (const tool of builtinFace) {
    const normalized = normalizeAcpMcpInputSchema(tool.inputSchema);
    expect(
      findForbiddenSchemaArtifacts(normalized),
      `Tool ${tool.name} leaked forbidden JSON Schema artifacts after normalizeAcpMcpInputSchema`,
    ).toEqual([]);
  }

  // 2. Full MCP HTTP tools/list wire payload check across the complete toolset
  const fx = await fixture({ tools: builtinFace });
  const listed = (await fx.rpc('tools/list')).result.tools as Array<{
    name: string;
    inputSchema: Record<string, unknown>;
  }>;
  expect(listed).toHaveLength(builtinFace.length);
  for (const tool of listed) {
    expect(
      findForbiddenSchemaArtifacts(tool.inputSchema),
      `Tool ${tool.name} leaked forbidden JSON Schema artifacts on MCP HTTP tools/list wire`,
    ).toEqual([]);
  }
});

it('preserves properties named after schema keywords (contains/dependencies/definitions/not), default/example payloads, $ref+nullable, and nested definitions/outputSchema', () => {
  const raw = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    definitions: {
      MyStr: { type: 'string', maxLength: 64 },
      MyInt: { type: 'integer', maximum: 100 },
    },
    properties: {
      contains: { type: 'string', description: 'Substring filter parameter' },
      dependencies: { type: 'array', items: { type: 'string' } },
      definitions: { type: 'object', properties: { not: { type: 'boolean' } }, required: ['not'] },
      normal: {
        type: 'object',
        default: { contains: 'abc', dependencies: ['x'], not: false },
        example: { definitions: { k: 1 } },
      },
      nullableRef: {
        $ref: '#/definitions/MyStr',
        nullable: true,
        description: 'Nullable string ref',
      },
      nullableConstrainedRef: { $ref: '#/definitions/MyStr', nullable: true, minLength: 3 },
      constrainedIntRef: { $ref: '#/definitions/MyInt', minimum: 1 },
      protoRef: { $ref: '#/definitions/__proto__' },
      constructorRef: { $ref: '#/definitions/constructor' },
      toStringRef: { $ref: '#/definitions/toString' },
      closureResult: DECON_P1B_SEGMENT_WIRE_JSON_SCHEMA as unknown as Record<string, unknown>,
      nestedDefsContainer: {
        type: 'object',
        $defs: {
          Tag: { type: 'string', enum: ['alpha', 'beta'] },
        },
        properties: {
          tag: { $ref: '#/$defs/Tag', nullable: true },
        },
        required: ['tag'],
      },
    },
    required: ['contains', 'dependencies', 'definitions', 'normal', 'closureResult'],
  };

  const normalized = normalizeAcpMcpInputSchema(raw);
  expect(findForbiddenSchemaArtifacts(normalized)).toEqual([]);

  const props = normalized.properties as Record<string, Record<string, unknown>>;
  // 1. Parameter names colliding with forbidden JSON Schema keywords must NOT be stripped
  expect(props.contains).toEqual({ type: 'string', description: 'Substring filter parameter' });
  expect(props.dependencies).toEqual({ type: 'array', items: { type: 'string' } });
  expect(props.definitions).toEqual({
    type: 'object',
    properties: { not: { type: 'boolean' } },
    required: ['not'],
  });
  expect(props.normal).toEqual({
    type: 'object',
    default: { contains: 'abc', dependencies: ['x'], not: false },
    example: { definitions: { k: 1 } },
  });
  // Ensure every required key exists in properties (no dangling required)
  for (const reqKey of normalized.required as string[]) {
    expect(props).toHaveProperty(reqKey);
  }

  // 2. $ref sibling nullable: true and constraint siblings must be preserved without collapsing to anyOf
  expect(props.nullableRef).toEqual({
    type: 'string',
    maxLength: 64,
    nullable: true,
    description: 'Nullable string ref',
  });
  expect(props.nullableConstrainedRef).toEqual({
    type: 'string',
    minLength: 3,
    maxLength: 64,
    nullable: true,
  });
  expect(props.constrainedIntRef).toEqual({
    type: 'integer',
    minimum: 1,
    maximum: 100,
  });

  // 3. Prototype-key $ref guards must not resolve Object.prototype members
  expect(props.protoRef).toEqual({ type: 'object' });
  expect(props.constructorRef).toEqual({ type: 'object' });
  expect(props.toStringRef).toEqual({ type: 'object' });

  // 4. Nested definitions inside finish.properties.closureResult (DECON_P1B_SEGMENT_WIRE_JSON_SCHEMA) must resolve cleanly
  const closureProps = props.closureResult.properties as Record<string, Record<string, unknown>>;
  expect(closureProps.synopsis).toEqual({ type: 'string', minLength: 1, pattern: '\\S' });
  const entityItemProps = (closureProps.entities.items as Record<string, unknown>)
    .properties as Record<string, Record<string, unknown>>;
  expect(entityItemProps.name).toEqual({ type: 'string', minLength: 1, pattern: '\\S' });
  expect(entityItemProps.paraRange).toEqual({
    type: 'object',
    properties: {
      start: { type: 'integer', minimum: 0 },
      end: { type: 'integer', minimum: 0 },
    },
    required: ['start', 'end'],
    additionalProperties: false,
  });

  // 5. Nested $defs + sibling nullable also resolves cleanly
  const nestedDefsProps = props.nestedDefsContainer.properties as Record<
    string,
    Record<string, unknown>
  >;
  expect(nestedDefsProps.tag).toEqual({ type: 'string', enum: ['alpha', 'beta'], nullable: true });
});

it('caches normalized and compacted MCP schemas in a bounded 32-entry LRU with frozen snapshots', () => {
  clearAcpMcpSchemaCacheForTest();
  const makeCatalog = (id: number) => [
    {
      name: `tool_${id}`,
      description: `Description for tool ${id}`,
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['a', 'b'] },
          nested: { type: 'object', properties: { tag: { type: 'string' } } },
        },
        required: ['mode'],
        additionalProperties: false,
      },
    },
  ];

  const first = prepareAcpMcpWireTools(makeCatalog(0));
  expect(getAcpMcpSchemaCacheStats()).toEqual({
    size: 1,
    maxEntries: ACP_MCP_SCHEMA_CACHE_MAX_ENTRIES,
    hits: 0,
    misses: 1,
    computations: 1,
  });

  // Identical payload hits cache without recomputing and returns deeply frozen snapshot
  const second = prepareAcpMcpWireTools(makeCatalog(0));
  expect(second).toBe(first);
  expect(Object.isFrozen(first)).toBe(true);
  expect(Object.isFrozen(first[0])).toBe(true);
  expect(Object.isFrozen(first[0]!.wireSchema)).toBe(true);
  expect(
    Object.isFrozen((first[0]!.wireSchema as { properties: Record<string, unknown> }).properties),
  ).toBe(true);
  expect(getAcpMcpSchemaCacheStats()).toMatchObject({
    size: 1,
    hits: 1,
    misses: 1,
    computations: 1,
  });

  // Different maxBytes produces a distinct cache key
  const altBudget = prepareAcpMcpWireTools(makeCatalog(0), 20_000);
  expect(altBudget).not.toBe(first);
  expect(getAcpMcpSchemaCacheStats()).toMatchObject({
    size: 2,
    hits: 1,
    misses: 2,
    computations: 2,
  });

  // Fill up to 32 entries and touch catalog 0 so it becomes MRU while altBudget becomes LRU
  for (let i = 1; i <= ACP_MCP_SCHEMA_CACHE_MAX_ENTRIES - 2; i++) {
    prepareAcpMcpWireTools(makeCatalog(i));
  }
  expect(getAcpMcpSchemaCacheStats().size).toBe(ACP_MCP_SCHEMA_CACHE_MAX_ENTRIES);
  expect(prepareAcpMcpWireTools(makeCatalog(0))).toBe(first);

  // Inserting one more evicts the least-recently-used entry (altBudget), keeping catalog 0 cached
  prepareAcpMcpWireTools(makeCatalog(999));
  expect(getAcpMcpSchemaCacheStats().size).toBe(ACP_MCP_SCHEMA_CACHE_MAX_ENTRIES);
  const beforeHitCheck = getAcpMcpSchemaCacheStats().computations;
  expect(prepareAcpMcpWireTools(makeCatalog(0))).toBe(first);
  expect(getAcpMcpSchemaCacheStats().computations).toBe(beforeHitCheck);

  // Evicted altBudget must recompute
  prepareAcpMcpWireTools(makeCatalog(0), 20_000);
  expect(getAcpMcpSchemaCacheStats().computations).toBe(beforeHitCheck + 1);
});

it('fails closed on idle tools/call after rebindTurn(null) and switches cleanly to a new turn on rebindTurn(next)', async () => {
  const turn1Dispatch = vi.fn(async () => ({ ok: true as const, output: 'TURN_1_OUTPUT' }));
  const turn1Current = vi.fn(async () => {});
  const fx = await fixture({ dispatch: turn1Dispatch, assertCurrent: turn1Current });

  // Turn 1 active
  const r1 = await fx.rpc('tools/call', { name: 'append', arguments: { marker: 't1' } });
  expect(r1.result).toEqual({ content: [{ type: 'text', text: 'TURN_1_OUTPUT' }] });
  expect(turn1Dispatch).toHaveBeenCalledTimes(1);

  // Park server in idle state: late tools/call fails closed without touching turn 1 dispatch/assertCurrent
  fx.endpoint.rebindTurn(null);
  const idleCall = await fx.rpc('tools/call', {
    name: 'append',
    arguments: { marker: 'late-while-idle' },
  });
  expect(idleCall.result.isError).toBe(true);
  expect(idleCall.result.content[0].text).toContain('cli-acp-session-idle-no-active-turn');
  expect(turn1Dispatch).toHaveBeenCalledTimes(1);
  expect(turn1Current).toHaveBeenCalledTimes(3); // 1 HTTP + 2 tool-handler checks from turn 1 only
  expect(fx.onError).not.toHaveBeenCalled();

  // Rebind to Turn 2: subsequent tools/call routes exclusively to Turn 2
  const turn2Dispatch = vi.fn(async () => ({ ok: true as const, output: 'TURN_2_OUTPUT' }));
  const turn2Current = vi.fn(async () => {});
  fx.endpoint.rebindTurn({ dispatch: turn2Dispatch, assertCurrent: turn2Current });
  const r2 = await fx.rpc('tools/call', { name: 'append', arguments: { marker: 't2' } });
  expect(r2.result).toEqual({ content: [{ type: 'text', text: 'TURN_2_OUTPUT' }] });
  expect(turn1Dispatch).toHaveBeenCalledTimes(1);
  expect(turn2Dispatch).toHaveBeenCalledTimes(1);
  expect(turn2Current).toHaveBeenCalled();
  expect(fx.onError).not.toHaveBeenCalled();

  // Rebinding to null mid-flight rejects the in-flight call and never releases stale reply
  const entered = deferred<void>();
  const finishMidFlight = deferred<void>();
  fx.endpoint.rebindTurn({
    dispatch: async () => {
      entered.resolve();
      await finishMidFlight.promise;
      return { ok: true as const, output: 'MUST_NOT_RELEASE_AFTER_UNBIND' };
    },
    assertCurrent: async () => {},
  });
  const inFlight = fx.rpc('tools/call', { name: 'append', arguments: { marker: 'mid' } });
  const inFlightRejected = expect(inFlight).rejects.toThrow();
  await entered.promise;
  fx.endpoint.rebindTurn(null);
  finishMidFlight.resolve();
  await inFlightRejected;
  // Stale rejection from the unbound binding must NOT invoke onError on the server
  expect(fx.onError).not.toHaveBeenCalled();

  // Rebinding to Turn 3 while an earlier Turn 2 call rejects must NOT kill Turn 3 via onError
  const t2Entered = deferred<void>();
  const t2Fail = deferred<void>();
  fx.endpoint.rebindTurn({
    dispatch: async () => {
      t2Entered.resolve();
      await t2Fail.promise;
      throw new Error('stale-turn-2-failure');
    },
    assertCurrent: async () => {},
  });
  const t2Call = fx.rpc('tools/call', { name: 'append', arguments: { marker: 't2-stale' } });
  const t2Rejected = expect(t2Call).rejects.toThrow();
  await t2Entered.promise;
  fx.endpoint.rebindTurn({
    dispatch: async () => ({ ok: true as const, output: 'TURN_3_ALIVE' }),
    assertCurrent: async () => {},
  });
  t2Fail.resolve();
  await t2Rejected;
  expect(fx.onError).not.toHaveBeenCalled();
  const t3Res = await fx.rpc('tools/call', { name: 'append', arguments: { marker: 't3' } });
  expect(t3Res.result).toEqual({ content: [{ type: 'text', text: 'TURN_3_ALIVE' }] });

  // cli-acp-after-finish closes the wire without firing onError against the accepted finish turn
  fx.endpoint.rebindTurn({
    dispatch: async () => {
      throw new Error('cli-acp-after-finish');
    },
    assertCurrent: async () => {},
  });
  await expect(
    fx.rpc('tools/call', { name: 'append', arguments: { marker: 'after-finish' } }),
  ).rejects.toThrow();
  expect(fx.onError).not.toHaveBeenCalled();
});

it('Wave 8B P2-4: preserves skill and path routing keys on skill_resource_list / skill_resource_read under extreme wire budget trimming', async () => {
  const paddedNoise = Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [
      `optionalNoise${i}`,
      { type: 'string', description: 'z'.repeat(400) },
    ]),
  );
  const rawTools = [
    {
      name: 'skill_resource_list',
      description: 'List skill reference files under references/ or scripts/.',
      inputSchema: {
        type: 'object',
        properties: {
          skill: { type: 'string', description: 'Exact skill name' },
          ...paddedNoise,
        },
      },
    },
    {
      name: 'skill_resource_read',
      description: 'Read a reference file from a loaded skill.',
      inputSchema: {
        type: 'object',
        properties: {
          skill: { type: 'string', description: 'Exact skill name' },
          path: { type: 'string', description: 'Relative path under references/' },
          ...paddedNoise,
        },
      },
    },
  ];
  // Force Stage 3 wire-budget trimming with a tight byte ceiling
  const trimmed = prepareAcpMcpWireTools(rawTools, 4_000);
  const listTrimmed = trimmed.find((t) => t.name === 'skill_resource_list');
  const readTrimmed = trimmed.find((t) => t.name === 'skill_resource_read');
  expect(
    (listTrimmed?.wireSchema as { properties?: Record<string, unknown> } | undefined)?.properties,
  ).toHaveProperty('skill');
  expect(
    (readTrimmed?.wireSchema as { properties?: Record<string, unknown> } | undefined)?.properties,
  ).toHaveProperty('skill');
  expect(
    (readTrimmed?.wireSchema as { properties?: Record<string, unknown> } | undefined)?.properties,
  ).toHaveProperty('path');

  const fx = await fixture({ tools: rawTools });
  const listed = await fx.rpc('tools/list', {});
  const tools = listed.result.tools as Array<{
    name: string;
    inputSchema?: { properties?: Record<string, unknown> };
  }>;
  const listTool = tools.find((t) => t.name === 'skill_resource_list');
  const readTool = tools.find((t) => t.name === 'skill_resource_read');
  expect(listTool?.inputSchema?.properties).toHaveProperty('skill');
  expect(readTool?.inputSchema?.properties).toHaveProperty('skill');
  expect(readTool?.inputSchema?.properties).toHaveProperty('path');
});

it('Wave 10 S3-P1-5: Stage 3 compaction preserves mode enums & key optional params on all 6 unified retrieval facades and core write tools', async () => {
  const { registerBuiltinTools } = await import('../../../agent/src/tool/builtin');
  const { registry } = await import('../../../agent/src/tool/registry');
  const { toolInputJsonSchema } = await import('../../../agent/src/tool/jsonSchema');
  const {
    INSPECT_ATLAS_MODES,
    INSPECT_PLOT_MODES,
    INSPECT_WORLD_MODES,
    READ_CHAPTERS_MODES,
    RECALL_STORY_MODES,
    SEARCH_CRAFT_MODES,
  } = await import('@closure/shared-contracts');

  registry.__clearForTest();
  registerBuiltinTools();
  const builtinFace = registry.all().map((t) => ({
    name: t.id,
    description: t.description,
    inputSchema: toolInputJsonSchema(t.parameters) as Record<string, unknown>,
  }));

  // Force aggressive Stage 3 trimming on the full catalog
  const trimmed = prepareAcpMcpWireTools(builtinFace, 24_000);
  const byName = new Map(
    trimmed.map((t) => [
      t.name,
      t.wireSchema as { properties?: Record<string, Record<string, unknown>> },
    ]),
  );

  const expectedModes: Record<string, readonly string[]> = {
    recall_story: RECALL_STORY_MODES,
    read_chapters: READ_CHAPTERS_MODES,
    inspect_world: INSPECT_WORLD_MODES,
    inspect_plot: INSPECT_PLOT_MODES,
    inspect_atlas: INSPECT_ATLAS_MODES,
    search_craft: SEARCH_CRAFT_MODES,
  };
  for (const [toolId, modes] of Object.entries(expectedModes)) {
    const props = byName.get(toolId)?.properties;
    expect(props, `${toolId} must retain properties under Stage 3`).toBeDefined();
    expect(props?.mode?.enum, `${toolId}.mode must preserve full enum under Stage 3`).toEqual([
      ...modes,
    ]);
  }

  expect(byName.get('recall_story')?.properties).toEqual(
    expect.objectContaining({
      mode: expect.any(Object),
      entryId: expect.any(Object),
      entryIds: expect.any(Object),
      materialPath: expect.any(Object),
      evidenceHandle: expect.any(Object),
      entryType: expect.any(Object),
      focus: expect.any(Object),
    }),
  );
  expect(byName.get('read_chapters')?.properties).toEqual(
    expect.objectContaining({
      chapterIds: expect.any(Object),
      episodeIds: expect.any(Object),
      offsetChar: expect.any(Object),
      limitChar: expect.any(Object),
    }),
  );
  expect(byName.get('inspect_world')?.properties).toEqual(
    expect.objectContaining({
      characterIds: expect.any(Object),
      subjectIds: expect.any(Object),
      sceneId: expect.any(Object),
    }),
  );
  expect(byName.get('inspect_plot')?.properties).toEqual(
    expect.objectContaining({
      sceneId: expect.any(Object),
      arcRef: expect.any(Object),
      characterId: expect.any(Object),
      refId: expect.any(Object),
      chapterTimeHorizon: expect.any(Object),
      authorPlans: expect.any(Object),
      timeQuery: expect.any(Object),
    }),
  );
  expect(byName.get('inspect_atlas')?.properties).toEqual(
    expect.objectContaining({
      fromObjectId: expect.any(Object),
      toObjectId: expect.any(Object),
      routeInput: expect.any(Object),
      view: expect.any(Object),
      checkInputJson: expect.any(Object),
    }),
  );
  expect(byName.get('search_craft')?.properties).toEqual(
    expect.objectContaining({
      docId: expect.any(Object),
      slug: expect.any(Object),
      craftType: expect.any(Object),
      tags: expect.any(Object),
    }),
  );
  expect(byName.get('genre_contract_update')?.properties).toEqual(
    expect.objectContaining({
      genre_tags: expect.any(Object),
      commitments: expect.any(Object),
      world_constitution: expect.any(Object),
      world_guardrails: expect.any(Object),
    }),
  );
  expect(byName.get('outline_update')?.properties).toEqual(
    expect.objectContaining({
      outline: expect.any(Object),
      actions: expect.any(Object),
    }),
  );
});

it('Wave 10 S3-P1-7: forwards model-facing reply.metadata aligned with Claude CLI while stripping oversized host-only patch blobs', async () => {
  // 1. Compact structured metadata (qualityGateIssues / pagination) is preserved
  const fx1 = await fixture({
    dispatch: async () => ({
      ok: true as const,
      output: 'OK_WITH_META',
      metadata: {
        qualityGateIssues: [{ code: 'W01', message: 'pacing warning' }],
        hasMore: true,
        nextOffsetChar: 64000,
      },
    }),
  });
  const res1 = await fx1.rpc('tools/call', { name: 'append', arguments: { marker: 'meta-1' } });
  expect(res1.result.content).toEqual([
    { type: 'text', text: 'OK_WITH_META' },
    {
      type: 'text',
      text: JSON.stringify({
        metadata: {
          qualityGateIssues: [{ code: 'W01', message: 'pacing warning' }],
          hasMore: true,
          nextOffsetChar: 64000,
        },
      }),
    },
  ]);

  // 2. Host-only patch envelopes strip raw `data`/`before`/`after` while keeping model-facing signals
  const fx2 = await fixture({
    dispatch: async () => ({
      ok: true as const,
      output: 'PATCH_APPLIED',
      metadata: {
        type: 'field_patch',
        field: 'outline',
        data: { hugePayload: 'x'.repeat(20_000) },
        actionRequired: 'review-gates',
      },
    }),
  });
  const res2 = await fx2.rpc('tools/call', { name: 'append', arguments: { marker: 'meta-2' } });
  expect(res2.result.content).toHaveLength(2);
  const parsedMeta = JSON.parse(res2.result.content[1].text) as {
    metadata: Record<string, unknown>;
  };
  expect(parsedMeta.metadata).toEqual({
    type: 'field_patch',
    field: 'outline',
    actionRequired: 'review-gates',
    _hostPayloadOmitted: true,
  });
});

it('serializes concurrent tools/call and tools/list over HTTP MCP while a native-operation-tool is dispatching without killing the turn', async () => {
  const tool1Started = deferred<void>();
  const releaseTool1 = deferred<void>();
  const tool2Started = deferred<void>();
  const releaseTool2 = deferred<void>();
  let dispatching = false;
  let inFlight = 0;
  const order: string[] = [];

  const controller = new AbortController();
  const observedPhases: Array<NativeReleasePhase | undefined> = [];
  const assertRelease = vi.fn(async (phase?: NativeReleasePhase) => {
    observedPhases.push(phase);
    controller.signal.throwIfAborted();
    if (dispatching && phase !== 'ingress-in-flight') {
      throw new ModelAdmissionDeniedError('run-budget-native-operation-tool-effect-unknown');
    }
  });
  const mcpGuard = createAcpEpochMcpGuard({
    signal: controller.signal,
    isInFlight: () => inFlight > 0,
    isTerminalParked: () => false,
    assertLeaseAlive: async () => controller.signal.throwIfAborted(),
    assertRelease,
  });

  const twoTools = [
    {
      name: 'setting_md_update',
      description: 'Slow native write tool',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' } },
        required: ['slug'],
        additionalProperties: false,
      },
    },
    {
      name: 'asset_cards_update',
      description: 'Follow-up native write tool',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
    },
  ];

  const turnRef: { current?: ReturnType<typeof createAntigravityAcpTurn> } = {};
  const fx = await fixture({
    tools: twoTools,
    assertIngress: mcpGuard.assertIngress,
    assertCurrent: assertRelease,
    assertPostDispatch: mcpGuard.assertPostDispatch,
    dispatch: mcpGuard.wrapDispatch((...args) => turnRef.current!.nativeDispatch(...args)),
    onError: (err) => turnRef.current!.close(err),
  });

  const wire = acpMemoryWire(
    acpAgent(async () => {
      const req1 = fx.rpc('tools/call', {
        name: 'setting_md_update',
        arguments: { slug: 'world-island' },
      });
      await tool1Started.promise;
      // Fire concurrent second tool call + tools/list while tool 1 is dispatching
      const req2 = fx.rpc('tools/call', {
        name: 'asset_cards_update',
        arguments: { id: 'card-1' },
      });
      const listRes = await fx.rpc('tools/list');
      expect(listRes.result.tools).toHaveLength(2);
      // Let tool 1 finish and settle; tool 2 must wait until tool 1's post-dispatch finishes
      releaseTool1.resolve();
      const res1 = await req1;
      expect(res1.result.content[0].text).toBe('SETTING_SAVED');
      await tool2Started.promise;
      releaseTool2.resolve();
      const res2 = await req2;
      expect(res2.result.content[0].text).toBe('CARDS_SAVED');
      return { stopReason: 'end_turn' as const };
    }),
  );

  const turn = createAntigravityAcpTurn({
    streams: wire.streams,
    profileMcp: true,
    input: acpInput({
      mode: 'closure-tools',
      signal: controller.signal,
      tools: twoTools.map((t) => ({
        id: t.name,
        description: t.description,
        parametersJson: t.inputSchema,
      })),
    }),
    callbacks: {
      onDelta: () => {},
      onUsage: () => {},
      onVisibleRound: () => {},
      onInputMediaAccess: async () => {},
      async onAssistant(batch) {
        inFlight++;
        try {
          await mcpGuard.waitIngressBeforeTool();
          const call = batch.toolCalls[0]!;
          order.push(`start:${call.name}`);
          dispatching = true;
          if (call.name === 'setting_md_update') {
            tool1Started.resolve();
            await releaseTool1.promise;
            dispatching = false;
            order.push('settled:setting_md_update');
            return [{ id: call.id, output: 'SETTING_SAVED', isError: false }];
          }
          tool2Started.resolve();
          await releaseTool2.promise;
          dispatching = false;
          order.push('settled:asset_cards_update');
          return [{ id: call.id, output: 'CARDS_SAVED', isError: false }];
        } finally {
          inFlight--;
        }
      },
    },
    assertCurrent: assertRelease,
    afterDispatchResolved: mcpGuard.waitPostDispatch,
  });

  turnRef.current = turn;
  try {
    await turn.run();
    expect(order).toEqual([
      'start:setting_md_update',
      'settled:setting_md_update',
      'start:asset_cards_update',
      'settled:asset_cards_update',
    ]);
    expect(observedPhases).toContain('ingress-in-flight');
    expect(fx.onError).not.toHaveBeenCalled();
  } finally {
    mcpGuard.flushPost();
    turn.close();
    wire.connection.close();
  }
});

it('fails closed when a dispatching tool settles as unknown, when lease/cancel trips in-flight, or when idle authority is revoked', async () => {
  // 1. Idle authority revocation blocks initialize, tools/list, and tools/call immediately
  const idleController = new AbortController();
  let idleRevoked = true;
  const idleGuard = createAcpEpochMcpGuard({
    signal: idleController.signal,
    isInFlight: () => false,
    isTerminalParked: () => false,
    assertLeaseAlive: async () => idleController.signal.throwIfAborted(),
    assertRelease: async () => {
      if (idleRevoked)
        throw new ModelAdmissionDeniedError('external-continuation-conversation-cancelled');
    },
  });
  const idleFx = await fixture({
    assertIngress: idleGuard.assertIngress,
    assertCurrent: async () => {
      if (idleRevoked)
        throw new ModelAdmissionDeniedError('external-continuation-conversation-cancelled');
    },
  });
  await expect(
    idleFx.rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 't', version: '1' },
    }),
  ).rejects.toThrow();
  await expect(idleFx.rpc('tools/list')).rejects.toThrow();
  await expect(
    idleFx.rpc('tools/call', { name: 'append', arguments: { marker: 'x' } }),
  ).rejects.toThrow();
  expect(idleFx.dispatch).not.toHaveBeenCalled();
  idleRevoked = false;

  // 2. Tool 1 settles with status='unknown' -> queued Tool 2 never runs and Tool 1 reply is withheld
  const unknownController = new AbortController();
  let inFlight = 0;
  let effectUnknown = false;
  const tool1Started = deferred<void>();
  const finishTool1 = deferred<void>();
  const executedTools: string[] = [];

  const assertRelease = async (phase?: NativeReleasePhase) => {
    unknownController.signal.throwIfAborted();
    if (effectUnknown && !(inFlight > 0 && phase === 'ingress-in-flight')) {
      throw new ModelAdmissionDeniedError('run-budget-native-operation-tool-effect-unknown');
    }
  };
  const unknownGuard = createAcpEpochMcpGuard({
    signal: unknownController.signal,
    isInFlight: () => inFlight > 0,
    isTerminalParked: () => false,
    assertLeaseAlive: async () => unknownController.signal.throwIfAborted(),
    assertRelease,
  });

  const unknownTurnRef: { current?: ReturnType<typeof createAntigravityAcpTurn> } = {};
  const fx = await fixture({
    assertIngress: unknownGuard.assertIngress,
    assertCurrent: assertRelease,
    assertPostDispatch: unknownGuard.assertPostDispatch,
    dispatch: unknownGuard.wrapDispatch((...args) =>
      unknownTurnRef.current!.nativeDispatch(...args),
    ),
    onError: (err) => unknownTurnRef.current!.close(err),
  });

  const wire = acpMemoryWire(
    acpAgent(async () => {
      const p1 = fx.rpc('tools/call', { name: 'append', arguments: { marker: 'first' } });
      void p1.catch(() => {});
      await tool1Started.promise;
      const p2 = fx.rpc('tools/call', { name: 'append', arguments: { marker: 'second' } });
      void p2.catch(() => {});
      finishTool1.resolve();
      await Promise.allSettled([p1, p2]);
      return { stopReason: 'end_turn' as const };
    }),
  );

  const turn = createAntigravityAcpTurn({
    streams: wire.streams,
    profileMcp: true,
    input: acpInput({
      mode: 'closure-tools',
      signal: unknownController.signal,
      tools: face.map((t) => ({
        id: t.name,
        description: t.description,
        parametersJson: t.inputSchema,
      })),
    }),
    callbacks: {
      onDelta: () => {},
      onUsage: () => {},
      onVisibleRound: () => {},
      onInputMediaAccess: async () => {},
      async onAssistant(batch) {
        inFlight++;
        try {
          await unknownGuard.waitIngressBeforeTool();
          const call = batch.toolCalls[0]!;
          executedTools.push(String(call.arguments.marker));
          effectUnknown = true;
          tool1Started.resolve();
          await finishTool1.promise;
          // Intentionally leave effectUnknown = true to simulate status='unknown' after tool 1 finishes
          return [{ id: call.id, output: 'MUST_NOT_RELEASE', isError: false }];
        } finally {
          inFlight--;
        }
      },
    },
    assertCurrent: assertRelease,
    afterDispatchResolved: unknownGuard.waitPostDispatch,
  });

  unknownTurnRef.current = turn;
  try {
    await expect(turn.run()).rejects.toThrow('run-budget-native-operation-tool-effect-unknown');
    expect(executedTools).toEqual(['first']);
  } finally {
    unknownGuard.flushPost();
    turn.close();
    wire.connection.close();
  }

  // 3. While Tool 1 is in-flight, authority/consent/lease revocation immediately rejects tools/list & tools/call
  let revokedInFlight = false;
  const leaseController = new AbortController();
  const leaseGuard = createAcpEpochMcpGuard({
    signal: leaseController.signal,
    isInFlight: () => true,
    isTerminalParked: () => false,
    assertLeaseAlive: async () => {},
    assertRelease: async (phase) => {
      expect(phase).toBe('ingress-in-flight');
      if (revokedInFlight)
        throw new ModelAdmissionDeniedError('turn-original-cancel-generation-mismatch');
    },
  });
  const leaseFx = await fixture({
    assertIngress: leaseGuard.assertIngress,
    assertCurrent: async () => {},
  });
  revokedInFlight = true;
  await expect(leaseFx.rpc('tools/list')).rejects.toThrow();
  await expect(
    leaseFx.rpc('tools/call', { name: 'append', arguments: { marker: 'stale-lease' } }),
  ).rejects.toThrow();
  expect(leaseFx.dispatch).not.toHaveBeenCalled();
  expect(leaseFx.onError).toHaveBeenCalledWith(
    expect.objectContaining({
      code: 'model-admission-denied:turn-original-cancel-generation-mismatch',
    }),
  );

  // 4. Synchronous throw from wrapped dispatch cleans up postDispatch immediately (no hung waiter)
  const syncThrowGuard = createAcpEpochMcpGuard({
    signal: new AbortController().signal,
    isInFlight: () => false,
    isTerminalParked: () => false,
    assertLeaseAlive: async () => {},
    assertRelease: async () => {},
  });
  const wrappedSyncThrow = syncThrowGuard.wrapDispatch(() => {
    throw new Error('sync-dispatch-boom');
  });
  expect(() => wrappedSyncThrow('sync-1', 'append', {})).toThrow('sync-dispatch-boom');
  await expect(syncThrowGuard.waitPostDispatch('sync-1')).resolves.toBeUndefined();
});
