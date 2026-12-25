import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { McpServer as AcpMcpServer } from '@agentclientprotocol/sdk/unstable';
import { createMcpHandler, fromJsonSchema, McpServer } from '@modelcontextprotocol/server';
import { hostHeaderValidation, originValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { coerceToolArgumentsByJsonSchema } from '@closure/shared-contracts/agent-tools';
import { getLogger } from '@closure/shell-core/logger';
import { isAcpHumanWaitYieldAbortError } from './antigravityAcpTurnHelpers';
import type { AntigravityAcpNativeDispatch } from './antigravityAcpTurn';
import {
  buildBoundedAcpMcpToolContent,
  formatAcpToolMetadataForModel,
} from './antigravityAcpMcpPayloadGuard';

export { formatAcpToolMetadataForModel };

export interface AcpMcpValidationFailureEvent {
  readonly toolName: string;
  readonly summary: string;
  readonly argKeys: readonly string[];
  readonly issueCount: number;
}

export interface AntigravityAcpMcpToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface AntigravityAcpMcpHttpOptions {
  readonly tools: readonly AntigravityAcpMcpToolSpec[];
  readonly token: string;
  readonly serverName?: string;
  readonly assertIngress?: () => Promise<void>;
  readonly assertCurrent: () => Promise<void>;
  readonly assertPostDispatch?: (
    reply: Awaited<ReturnType<AntigravityAcpNativeDispatch>>,
    callId?: string,
  ) => Promise<void>;
  readonly dispatch: AntigravityAcpNativeDispatch;
  readonly onError: (error: unknown) => void;
  readonly onValidationFailure?: (event: AcpMcpValidationFailureEvent) => void;
}

export interface AntigravityAcpMcpTurnBinding {
  readonly dispatch: AntigravityAcpMcpHttpOptions['dispatch'];
  readonly assertIngress?: AntigravityAcpMcpHttpOptions['assertIngress'];
  readonly assertCurrent?: AntigravityAcpMcpHttpOptions['assertCurrent'];
  readonly assertPostDispatch?: AntigravityAcpMcpHttpOptions['assertPostDispatch'];
  readonly onValidationFailure?: (event: AcpMcpValidationFailureEvent) => void;
}

export interface AntigravityAcpMcpHttpServer {
  readonly serverUrl: string;
  readonly headers: { readonly Authorization: string };
  toAcpMcpServerHttp(name?: string): AcpMcpServer;
  rebindTurn(next: AntigravityAcpMcpTurnBinding | null): void;
  abortPending(): void;
  close(): Promise<void>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const UNSUPPORTED_ACP_SCHEMA_KEYS = new Set([
  '$schema',
  '$defs',
  'definitions',
  '$id',
  '$anchor',
  '$dynamicAnchor',
  '$dynamicRef',
  '$recursiveAnchor',
  '$recursiveRef',
  '$vocabulary',
  '$comment',
  'propertyNames',
  'patternProperties',
  'not',
  'if',
  'then',
  'else',
  'dependentSchemas',
  'dependencies',
  'unevaluatedProperties',
  'unevaluatedItems',
  'contains',
]);

const SCHEMA_META_KEYS = ['description', 'title', 'default', 'example'] as const;

const FORBIDDEN_OUTPUT_SCHEMA_KEYS = new Set([
  '$ref',
  '$defs',
  'definitions',
  'allOf',
  'oneOf',
  'prefixItems',
  ...UNSUPPORTED_ACP_SCHEMA_KEYS,
]);

function extractSchemaMeta(node: Record<string, unknown>): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  for (const k of SCHEMA_META_KEYS) {
    if (k in node && node[k] !== undefined) meta[k] = structuredClone(node[k]);
  }
  return meta;
}

function unescapeJsonPointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function isBareObjectFallback(node: Record<string, unknown>): boolean {
  if (node.type !== 'object') return false;
  return Object.keys(node).every(
    (k) => k === 'type' || k === 'nullable' || (SCHEMA_META_KEYS as readonly string[]).includes(k),
  );
}

function coerceDirectNullSchema(schema: Record<string, unknown>): Record<string, unknown> {
  if (schema.type !== 'null') return schema;
  return { ...schema, type: 'string', nullable: true };
}

function mergePropertySchemas(schemas: Record<string, unknown>[]): Record<string, unknown> {
  if (schemas.length === 1) return coerceDirectNullSchema(schemas[0]!);
  const seen = new Set<string>();
  const uniq: Record<string, unknown>[] = [];
  for (const s of schemas) {
    const key = JSON.stringify(s);
    if (!seen.has(key)) {
      seen.add(key);
      uniq.push(s);
    }
  }
  if (uniq.length === 1) return coerceDirectNullSchema(uniq[0]!);

  const propNullable = uniq.some((s) => s.nullable === true || s.type === 'null');
  const stripped = uniq
    .filter((s) => s.type !== 'null')
    .map((s) => {
      if (s.nullable !== true) return s;
      const copy = { ...s };
      delete copy.nullable;
      return copy;
    });
  if (stripped.length === 0) return { type: 'string', nullable: true };
  if (stripped.length === 1) {
    return propNullable ? { ...stripped[0]!, nullable: true } : stripped[0]!;
  }

  const descSource = stripped.find((s) => typeof s.description === 'string');
  const firstDesc = descSource ? { description: descSource.description } : {};

  if (stripped.every((s) => s.type === 'string')) {
    if (
      stripped.every((s) => Array.isArray(s.enum) && s.enum.every((v) => typeof v === 'string'))
    ) {
      return {
        ...firstDesc,
        type: 'string',
        enum: [...new Set(stripped.flatMap((s) => s.enum as string[]))],
        ...(propNullable ? { nullable: true } : {}),
      };
    }
    return {
      ...firstDesc,
      type: 'string',
      ...(propNullable ? { nullable: true } : {}),
    };
  }

  if (stripped.every((s) => s.type === 'object')) {
    return {
      ...firstDesc,
      ...mergeObjectBranches(stripped),
      ...(propNullable ? { nullable: true } : {}),
    };
  }

  if (stripped.every((s) => s.type === 'array')) {
    const itemSchemas = stripped.map((s) =>
      isPlainObject(s.items) ? s.items : { type: 'object' },
    );
    return {
      ...firstDesc,
      type: 'array',
      items: mergePropertySchemas(itemSchemas),
      ...(propNullable ? { nullable: true } : {}),
    };
  }

  if (stripped.every((s) => s.type === 'integer' || s.type === 'number')) {
    return {
      ...firstDesc,
      type: stripped.every((s) => s.type === 'integer') ? 'integer' : 'number',
      ...(propNullable ? { nullable: true } : {}),
    };
  }

  if (stripped.every((s) => s.type === 'boolean')) {
    return {
      ...firstDesc,
      type: 'boolean',
      ...(propNullable ? { nullable: true } : {}),
    };
  }

  return {
    ...firstDesc,
    anyOf: stripped,
    ...(propNullable ? { nullable: true } : {}),
  };
}

function mergeObjectBranches(branches: Record<string, unknown>[]): Record<string, unknown> {
  const propBuckets = new Map<string, Record<string, unknown>[]>();
  for (const branch of branches) {
    if (!isPlainObject(branch.properties)) continue;
    for (const [key, propSchema] of Object.entries(branch.properties)) {
      if (!isPlainObject(propSchema)) continue;
      let bucket = propBuckets.get(key);
      if (!bucket) {
        bucket = [];
        propBuckets.set(key, bucket);
      }
      bucket.push(propSchema);
    }
  }

  const mergedProperties: Record<string, unknown> = {};
  for (const [key, bucket] of propBuckets.entries()) {
    mergedProperties[key] = mergePropertySchemas(bucket);
  }

  const branchRequiredLists = branches.map((b) =>
    Array.isArray(b.required) ? b.required.filter((k): k is string => typeof k === 'string') : [],
  );
  const commonRequired = (branchRequiredLists[0] ?? []).filter((key) =>
    branchRequiredLists.every((reqList) => reqList.includes(key)),
  );
  const allStrict = branches.every(
    (b) => b.additionalProperties === false && isPlainObject(b.properties),
  );

  return {
    type: 'object',
    properties: mergedProperties,
    ...(commonRequired.length > 0 ? { required: commonRequired } : {}),
    ...(allStrict ? { additionalProperties: false } : {}),
  };
}

function walkJsonPointer(
  root: unknown,
  segments: readonly string[],
): Record<string, unknown> | undefined {
  let cursor: unknown = root;
  for (const segment of segments) {
    if (segment === '__proto__' || segment === 'constructor' || segment === 'prototype')
      return undefined;
    if (Array.isArray(cursor)) {
      const idx = Number(segment);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cursor.length) return undefined;
      cursor = cursor[idx];
    } else if (isPlainObject(cursor) && Object.prototype.hasOwnProperty.call(cursor, segment)) {
      cursor = cursor[segment];
    } else {
      return undefined;
    }
  }
  return isPlainObject(cursor) ? cursor : undefined;
}

function resolveRefTarget(
  ref: string,
  defs: Record<string, unknown>,
  rootSchema?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!ref.startsWith('#')) return undefined;
  if (ref === '#') return rootSchema;
  for (const prefix of ['#/$defs/', '#/definitions/']) {
    if (ref.startsWith(prefix)) {
      const rest = ref.slice(prefix.length);
      const segments = rest.split('/').map(unescapeJsonPointerSegment);
      const [head, ...tail] = segments;
      if (
        head !== undefined &&
        head !== '__proto__' &&
        head !== 'constructor' &&
        head !== 'prototype' &&
        Object.prototype.hasOwnProperty.call(defs, head)
      ) {
        const direct = tail.length === 0 ? defs[head] : walkJsonPointer(defs[head], tail);
        if (isPlainObject(direct)) return direct;
      }
    }
  }
  if (!ref.startsWith('#/') || !rootSchema) return undefined;
  return walkJsonPointer(rootSchema, ref.slice(2).split('/').map(unescapeJsonPointerSegment));
}

function mergeAllOfBranches(branches: Record<string, unknown>[]): Record<string, unknown> {
  if (branches.length === 0) return { type: 'object' };
  if (branches.length === 1) return coerceDirectNullSchema(branches[0]!);

  const uniq: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const branch of branches) {
    const key = JSON.stringify(branch);
    if (!seen.has(key)) {
      seen.add(key);
      uniq.push(branch);
    }
  }
  if (uniq.length === 1) return coerceDirectNullSchema(uniq[0]!);

  const allNullable = uniq.every((b) => b.nullable === true || b.type === 'null');
  const descSource = uniq.find((b) => typeof b.description === 'string');
  const firstDesc = descSource ? { description: descSource.description } : {};

  // Drop bare `{ type: 'object' }` fallback placeholders (e.g. from cycle breaks) when concrete constraints exist.
  const concrete = uniq.filter((b) => !isBareObjectFallback(b));
  const effective = concrete.length > 0 ? concrete : uniq;
  if (effective.length === 1) {
    const single: Record<string, unknown> = { ...firstDesc, ...effective[0]! };
    if (allNullable) single.nullable = true;
    return coerceDirectNullSchema(single);
  }

  if (effective.every((b) => b.type === 'object' || isPlainObject(b.properties))) {
    const propBuckets = new Map<string, Record<string, unknown>[]>();
    const requiredSet = new Set<string>();
    for (const branch of effective) {
      if (isPlainObject(branch.properties)) {
        for (const [key, propSchema] of Object.entries(branch.properties)) {
          if (!isPlainObject(propSchema)) continue;
          let bucket = propBuckets.get(key);
          if (!bucket) {
            bucket = [];
            propBuckets.set(key, bucket);
          }
          bucket.push(propSchema);
        }
      }
      if (Array.isArray(branch.required)) {
        for (const reqKey of branch.required) {
          if (typeof reqKey === 'string') requiredSet.add(reqKey);
        }
      }
    }
    const mergedProperties: Record<string, unknown> = {};
    for (const [key, bucket] of propBuckets.entries()) {
      mergedProperties[key] = bucket.length === 1 ? bucket[0]! : mergeAllOfBranches(bucket);
    }
    const allStrict = effective.every(
      (b) => b.additionalProperties === false && isPlainObject(b.properties),
    );
    const hasProps = Object.keys(mergedProperties).length > 0;
    return {
      ...firstDesc,
      type: 'object',
      ...(hasProps ? { properties: mergedProperties } : {}),
      ...(requiredSet.size > 0 ? { required: [...requiredSet] } : {}),
      ...(allStrict ? { additionalProperties: false } : {}),
      ...(allNullable ? { nullable: true } : {}),
    };
  }

  if (effective.every((b) => b.type === 'string')) {
    const out: Record<string, unknown> = { ...firstDesc, type: 'string' };
    const enumLists = effective
      .map((b) =>
        Array.isArray(b.enum) && b.enum.every((v): v is string => typeof v === 'string')
          ? b.enum
          : undefined,
      )
      .filter((list): list is string[] => list !== undefined);
    if (enumLists.length > 0) {
      const intersected = enumLists.reduce((acc, list) => acc.filter((v) => list.includes(v)));
      if (intersected.length > 0) out.enum = [...new Set(intersected)];
    }
    for (const b of effective) {
      if (typeof b.minLength === 'number') {
        out.minLength =
          typeof out.minLength === 'number' ? Math.max(out.minLength, b.minLength) : b.minLength;
      }
      if (typeof b.maxLength === 'number') {
        out.maxLength =
          typeof out.maxLength === 'number' ? Math.min(out.maxLength, b.maxLength) : b.maxLength;
      }
      if (typeof b.pattern === 'string' && out.pattern === undefined) out.pattern = b.pattern;
      if (typeof b.format === 'string' && out.format === undefined) out.format = b.format;
    }
    if (allNullable) out.nullable = true;
    return out;
  }

  if (effective.every((b) => b.type === 'integer' || b.type === 'number')) {
    const out: Record<string, unknown> = {
      ...firstDesc,
      type: effective.some((b) => b.type === 'integer') ? 'integer' : 'number',
    };
    for (const b of effective) {
      if (typeof b.minimum === 'number') {
        out.minimum =
          typeof out.minimum === 'number' ? Math.max(out.minimum, b.minimum) : b.minimum;
      }
      if (typeof b.maximum === 'number') {
        out.maximum =
          typeof out.maximum === 'number' ? Math.min(out.maximum, b.maximum) : b.maximum;
      }
    }
    if (allNullable) out.nullable = true;
    return out;
  }

  if (effective.every((b) => b.type === 'boolean')) {
    return { ...firstDesc, type: 'boolean', ...(allNullable ? { nullable: true } : {}) };
  }

  if (effective.every((b) => b.type === 'array')) {
    const itemSchemas = effective
      .map((b) => (isPlainObject(b.items) ? b.items : undefined))
      .filter((s): s is Record<string, unknown> => s !== undefined);
    const out: Record<string, unknown> = {
      ...firstDesc,
      type: 'array',
      items: itemSchemas.length > 0 ? mergeAllOfBranches(itemSchemas) : { type: 'object' },
    };
    for (const b of effective) {
      if (typeof b.minItems === 'number') {
        out.minItems =
          typeof out.minItems === 'number' ? Math.max(out.minItems, b.minItems) : b.minItems;
      }
      if (typeof b.maxItems === 'number') {
        out.maxItems =
          typeof out.maxItems === 'number' ? Math.min(out.maxItems, b.maxItems) : b.maxItems;
      }
    }
    if (allNullable) out.nullable = true;
    return out;
  }

  return mergePropertySchemas(effective);
}

function normalizeSchemaNode(
  rawNode: Record<string, unknown>,
  defs: Record<string, unknown>,
  seenRefs: Set<string>,
  rootSchema?: Record<string, unknown>,
): Record<string, unknown> {
  const hasLocalDefs = isPlainObject(rawNode.definitions) || isPlainObject(rawNode.$defs);
  const scopedDefs: Record<string, unknown> = hasLocalDefs
    ? {
        ...defs,
        ...(isPlainObject(rawNode.definitions) ? rawNode.definitions : {}),
        ...(isPlainObject(rawNode.$defs) ? rawNode.$defs : {}),
      }
    : defs;

  if (typeof rawNode.$ref === 'string') {
    const ref = rawNode.$ref;
    const siblingMeta = extractSchemaMeta(rawNode);
    const siblingNullable = rawNode.nullable === true;
    const structuralSiblings: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(rawNode)) {
      if (
        key === '$ref' ||
        key === 'nullable' ||
        UNSUPPORTED_ACP_SCHEMA_KEYS.has(key) ||
        (SCHEMA_META_KEYS as readonly string[]).includes(key)
      ) {
        continue;
      }
      structuralSiblings[key] = val;
    }

    let resolvedNode: Record<string, unknown>;
    if (seenRefs.has(ref)) {
      resolvedNode = { type: 'object' };
    } else {
      const resolved = resolveRefTarget(ref, scopedDefs, rootSchema);
      if (!resolved) {
        resolvedNode = { type: 'object' };
      } else {
        const nextSeen = new Set(seenRefs);
        nextSeen.add(ref);
        resolvedNode = normalizeSchemaNode(resolved, scopedDefs, nextSeen, rootSchema);
      }
    }

    if (Object.keys(structuralSiblings).length > 0) {
      const normalizedSibling = normalizeSchemaNode(
        structuralSiblings,
        scopedDefs,
        seenRefs,
        rootSchema,
      );
      const merged: Record<string, unknown> = {
        ...mergeAllOfBranches([resolvedNode, normalizedSibling]),
        ...siblingMeta,
      };
      if (siblingNullable || merged.nullable === true) merged.nullable = true;
      return merged;
    }
    const merged: Record<string, unknown> = { ...resolvedNode, ...siblingMeta };
    if (siblingNullable || merged.nullable === true) merged.nullable = true;
    return merged;
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(rawNode)) {
    if (UNSUPPORTED_ACP_SCHEMA_KEYS.has(key)) continue;
    if (key === 'additionalProperties' && typeof val !== 'boolean') continue;
    out[key] = structuredClone(val);
  }

  if (Array.isArray(out.type)) {
    const types = out.type.filter((t): t is string => typeof t === 'string');
    const hadNull = types.includes('null');
    const nonNullTypes = types.filter((t) => t !== 'null');
    if (hadNull) out.nullable = true;
    if (nonNullTypes.length === 0) {
      out.type = 'null';
    } else if (nonNullTypes.length === 1) {
      out.type = nonNullTypes[0]!;
    } else {
      delete out.type;
      out.anyOf = nonNullTypes.map((t) => ({ type: t }));
    }
  }

  if ('const' in out) {
    const constVal = out.const;
    delete out.const;
    if (typeof constVal === 'string') {
      out.type = 'string';
      out.enum = [constVal];
    } else if (typeof constVal === 'number') {
      out.type = Number.isInteger(constVal)
        ? typeof out.type === 'string'
          ? out.type
          : 'integer'
        : 'number';
      out.minimum = constVal;
      out.maximum = constVal;
    } else if (typeof constVal === 'boolean') {
      out.type = 'boolean';
    } else if (constVal === null) {
      out.type = 'null';
    }
  }

  if (Array.isArray(out.enum)) {
    const hadNullEnum = out.enum.some((v) => v === null);
    const nonNullEnum = out.enum.filter((v) => v !== null);
    if (hadNullEnum) out.nullable = true;
    if (nonNullEnum.length > 0 && nonNullEnum.every((v): v is string => typeof v === 'string')) {
      out.enum = nonNullEnum;
    } else {
      delete out.enum;
    }
  }

  if (typeof out.exclusiveMinimum === 'number') {
    const bound =
      out.type === 'integer' ? Math.floor(out.exclusiveMinimum) + 1 : out.exclusiveMinimum;
    out.minimum = typeof out.minimum === 'number' ? Math.max(out.minimum, bound) : bound;
    delete out.exclusiveMinimum;
  }

  if (typeof out.exclusiveMaximum === 'number') {
    const bound =
      out.type === 'integer' ? Math.ceil(out.exclusiveMaximum) - 1 : out.exclusiveMaximum;
    out.maximum = typeof out.maximum === 'number' ? Math.min(out.maximum, bound) : bound;
    delete out.exclusiveMaximum;
  }

  if (isPlainObject(out.properties)) {
    const normalizedProps: Record<string, unknown> = {};
    for (const [propKey, propVal] of Object.entries(out.properties)) {
      if (!isPlainObject(propVal)) continue;
      normalizedProps[propKey] = coerceDirectNullSchema(
        normalizeSchemaNode(propVal, scopedDefs, seenRefs, rootSchema),
      );
    }
    out.properties = normalizedProps;
  }

  if (Array.isArray(out.prefixItems)) {
    const tupleSchemas = out.prefixItems
      .filter(isPlainObject)
      .map((item) =>
        coerceDirectNullSchema(normalizeSchemaNode(item, scopedDefs, seenRefs, rootSchema)),
      );
    delete out.prefixItems;
    if (isPlainObject(out.items)) {
      tupleSchemas.push(
        coerceDirectNullSchema(normalizeSchemaNode(out.items, scopedDefs, seenRefs, rootSchema)),
      );
    }
    out.items = tupleSchemas.length > 0 ? mergePropertySchemas(tupleSchemas) : { type: 'string' };
  } else if (isPlainObject(out.items)) {
    out.items = coerceDirectNullSchema(
      normalizeSchemaNode(out.items, scopedDefs, seenRefs, rootSchema),
    );
  } else if (Array.isArray(out.items)) {
    const itemSchemas = out.items
      .filter(isPlainObject)
      .map((item) =>
        coerceDirectNullSchema(normalizeSchemaNode(item, scopedDefs, seenRefs, rootSchema)),
      );
    out.items = itemSchemas.length > 0 ? mergePropertySchemas(itemSchemas) : { type: 'string' };
  } else if (typeof out.items === 'boolean') {
    delete out.items;
  }

  if (Array.isArray(out.allOf)) {
    const allOfList = out.allOf;
    delete out.allOf;
    const outerMeta = extractSchemaMeta(out);
    const outerNullable = out.nullable === true;
    const normalizedAllOf = allOfList
      .filter(isPlainObject)
      .map((branch) => normalizeSchemaNode(branch, scopedDefs, seenRefs, rootSchema));

    const remainingOuter: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(out)) {
      if (key === 'nullable' || (SCHEMA_META_KEYS as readonly string[]).includes(key)) continue;
      remainingOuter[key] = val;
    }
    if (Object.keys(remainingOuter).length > 0) {
      normalizedAllOf.push(normalizeSchemaNode(remainingOuter, scopedDefs, seenRefs, rootSchema));
    }

    if (normalizedAllOf.length === 0) {
      return { ...outerMeta, type: 'object', ...(outerNullable ? { nullable: true } : {}) };
    }
    const merged =
      normalizedAllOf.length === 1
        ? { ...normalizedAllOf[0]!, ...outerMeta }
        : { ...mergeAllOfBranches(normalizedAllOf), ...outerMeta };
    if (outerNullable || merged.nullable === true) merged.nullable = true;
    return merged;
  }
  delete out.allOf;

  const unionList = Array.isArray(out.oneOf)
    ? out.oneOf
    : Array.isArray(out.anyOf)
      ? out.anyOf
      : undefined;
  delete out.oneOf;
  delete out.anyOf;
  if (unionList) {
    const outerMeta = extractSchemaMeta(out);
    const outerNullable = out.nullable === true;
    const normalizedBranches = unionList
      .filter(isPlainObject)
      .map((branch) => normalizeSchemaNode(branch, scopedDefs, seenRefs, rootSchema));
    const nullCount = normalizedBranches.filter((b) => b.type === 'null').length;
    const nonNullBranches = normalizedBranches.filter((b) => b.type !== 'null');
    const isNullable = outerNullable || nullCount > 0;

    if (nonNullBranches.length === 0) {
      return { ...outerMeta, type: 'string', nullable: true };
    }
    const merged =
      nonNullBranches.length === 1
        ? { ...nonNullBranches[0]!, ...outerMeta }
        : { ...mergePropertySchemas(nonNullBranches), ...outerMeta };
    if (isNullable || merged.nullable === true) merged.nullable = true;
    return merged;
  }

  if (!out.type && !out.anyOf) {
    if (isPlainObject(out.properties)) out.type = 'object';
    else if (
      out.items !== undefined ||
      typeof out.minItems === 'number' ||
      typeof out.maxItems === 'number' ||
      typeof out.uniqueItems === 'boolean'
    ) {
      out.type = 'array';
    } else if (
      Array.isArray(out.enum) ||
      typeof out.minLength === 'number' ||
      typeof out.maxLength === 'number' ||
      typeof out.pattern === 'string' ||
      typeof out.format === 'string'
    ) {
      out.type = 'string';
    } else if (
      typeof out.minimum === 'number' ||
      typeof out.maximum === 'number' ||
      typeof out.multipleOf === 'number'
    ) {
      out.type = 'number';
    } else {
      out.type = 'object';
    }
  }

  return out;
}

function stripForbiddenKeysDeep(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripForbiddenKeysDeep);
  if (!isPlainObject(node)) return node;
  const cleaned: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(node)) {
    if (FORBIDDEN_OUTPUT_SCHEMA_KEYS.has(key)) continue;
    if (key === 'additionalProperties' && typeof val !== 'boolean') continue;
    if (key === 'properties' && isPlainObject(val)) {
      const cleanedProps: Record<string, unknown> = {};
      for (const [propKey, propVal] of Object.entries(val)) {
        cleanedProps[propKey] = stripForbiddenKeysDeep(propVal);
      }
      cleaned.properties = cleanedProps;
      continue;
    }
    if (key === 'default' || key === 'example') {
      cleaned[key] = structuredClone(val);
      continue;
    }
    cleaned[key] = stripForbiddenKeysDeep(val);
  }
  return cleaned;
}

/**
 * Normalizes Draft-07 JSON Schemas into the OpenAPI/Protobuf subset accepted by
 * Antigravity CLI's `google.gca.aicode.v1main.Schema` converter while remaining
 * valid Draft-07 for client-side `mcpcore` discovery checks.
 */
export function normalizeAcpMcpInputSchema(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const defs: Record<string, unknown> = {
    ...(isPlainObject(schema.definitions) ? schema.definitions : {}),
    ...(isPlainObject(schema.$defs) ? schema.$defs : {}),
  };
  const normalized = stripForbiddenKeysDeep(
    coerceDirectNullSchema(normalizeSchemaNode(schema, defs, new Set(), schema)),
  );
  if (!isPlainObject(normalized) || normalized.type !== 'object') {
    return { type: 'object', properties: {} };
  }
  return normalized;
}

// Antigravity CLI 1.5.x enforces an eager MCP tool token/byte ceiling (~55 KiB
// UTF-8 across the server's tool declarations). Under `tools: []` and
// `excludeDefaultComponents: true`, any tool evicted into lazy discovery
// (`call_mcp_tool`) becomes unreachable to the model. When a large toolset's
// normalized wire payload exceeds this safe threshold, compact wire-only bounds
// and verbose descriptions while preserving full structural types/enums/required
// and keeping original Draft-07 validation on `tools/call`.
const ACP_EAGER_WIRE_BUDGET_UTF8_BYTES = 32_000;
const ACP_ULTRA_WIRE_BUDGET_UTF8_BYTES = 42_000;
const ACP_EXTREME_WIRE_BUDGET_UTF8_BYTES = 51_500;
const ACP_SINGLE_TOOL_SCHEMA_BUDGET_UTF8_BYTES = 1_600;

const COMPACT_STRIP_SCHEMA_KEYS = new Set([
  'additionalProperties',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minimum',
  'maximum',
  'pattern',
  'format',
  'default',
  'title',
  'example',
]);

const OPAQUE_WITNESS_PROP_KEYS = new Set([
  'rootWitness',
  'registryRootWitness',
  'journalWitness',
  'ordinalDomainRef',
]);

/**
 * High-value structured option fields whose inner enums (e.g. `selection.hBoundary`
 * and `selection.pov`) must remain visible on the ACP wire even under extreme
 * byte-budget compaction, so the model never has to guess undocumented enum values.
 */
const PRESERVED_STRUCTURAL_PROP_KEYS = new Set(['readContextChoices', 'readContextChoice']);

/**
 * BLOCKER-1 (Wave 10 review): Core top-level routing/filter parameters (such as
 * `mode` on Wave 6 unified read facades whose Zod `.default(...)` makes them
 * optional in `io: 'input'` JSON Schema). Stage 3 wire-budget trimming MUST keep
 * these keys visible on the wire instead of degrading tools to `properties: {}`.
 */
const PRESERVED_TOP_LEVEL_ROUTING_KEYS = new Set([
  'mode',
  'query',
  'chapterId',
  'chapterIds',
  'episodeId',
  'episodeIds',
  'subjectId',
  'subjectIds',
  'characterId',
  'characterIds',
  'sceneId',
  'entryId',
  'entryIds',
  'entryType',
  'materialPath',
  'evidenceHandle',
  'focus',
  'offsetChar',
  'limitChar',
  'arcRef',
  'refId',
  'chapterTimeHorizon',
  'authorPlans',
  'timeQuery',
  'collection',
  'fromObjectId',
  'toObjectId',
  'routeInput',
  'view',
  'checkInputJson',
  'docId',
  'slug',
  'craftType',
  'tags',
  'applyBuiltInSuiteId',
  'instruction',
  'volumeTitleOverride',
  'genre_tags',
  'commitments',
  'world_constitution',
  'world_guardrails',
  'prompt',
  'compiledPrompt',
  'negativePrompt',
  'sampleCount',
  'itemPrompts',
  'outline',
  'actions',
  'action',
  'target',
  'op',
  'id',
  'name',
  'kind',
  'skill',
  'path',
]);

function isOpaqueWitnessProp(propKey: string): boolean {
  return OPAQUE_WITNESS_PROP_KEYS.has(propKey) || propKey.endsWith('Witness');
}

const CORE_CONTROL_FLOW_TOOL_NAMES = new Set(['present_result', 'ask_author']);

function truncateClause(text: string, maxChars: number): string {
  const chars = Array.from(text.trim());
  if (chars.length <= maxChars) return chars.join('');
  const prefix = chars.slice(0, maxChars).join('');
  const firstBreak = prefix.search(/[。\n；;]/);
  if (firstBreak >= 6) {
    return prefix.slice(0, firstBreak + 1);
  }
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

function preserveConciseSentence(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  const slice = clean.slice(0, maxChars);
  // Prefer the last complete sentence boundary within budget so control-flow tools never cut mid-clause.
  const boundaries = [
    slice.lastIndexOf('. '),
    slice.lastIndexOf('。'),
    slice.lastIndexOf('; '),
    slice.lastIndexOf('；'),
  ].filter((idx) => idx >= 20);
  if (boundaries.length > 0) {
    const cut = Math.max(...boundaries);
    return slice.slice(0, cut + 1).trim();
  }
  const firstSentenceMatch = /^(.+?[.。;；])(?:\s|$)/.exec(clean);
  if (firstSentenceMatch?.[1] && firstSentenceMatch[1].length <= maxChars + 32) {
    return firstSentenceMatch[1].trim();
  }
  const lastSpace = slice.lastIndexOf(' ');
  if (lastSpace >= Math.floor(maxChars * 0.6)) {
    return `${slice.slice(0, lastSpace).trimEnd()}…`;
  }
  return `${slice.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

type CompactWireTier = 'single' | 'aggressive' | 'ultra' | 'extreme';

function isCollapsedBareObject(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value.type !== 'object' || 'properties' in value) return false;
  return Object.keys(value).every((k) => k === 'type' || k === 'nullable');
}

function compactWireSchemaNode(
  node: unknown,
  depth = 0,
  tier: CompactWireTier = 'single',
  isRequiredInParent = true,
  arrayDepthOffset: 0 | 1 = 0,
  isArrayItemObject = false,
  isChildOfArrayItem = false,
  preserveStructure = false,
  preserveParamDescriptions = false,
): unknown {
  if (!isPlainObject(node)) {
    return Array.isArray(node)
      ? node.map((item) =>
          compactWireSchemaNode(
            item,
            depth,
            tier,
            isRequiredInParent,
            arrayDepthOffset,
            false,
            false,
            preserveStructure,
            preserveParamDescriptions,
          ),
        )
      : node;
  }
  const effectiveDepth = depth - arrayDepthOffset;
  const isHighCompact = tier === 'ultra' || tier === 'extreme';
  const noReqDepth = isHighCompact ? 2 : tier === 'aggressive' ? 3 : 5;
  const hardObjectCollapseDepth = isHighCompact ? 3 : tier === 'aggressive' ? 4 : 99;
  const reqKeys = Array.isArray(node.required)
    ? node.required.filter((k): k is string => typeof k === 'string')
    : [];
  if (node.type === 'object' && isPlainObject(node.properties)) {
    if (
      !preserveStructure &&
      tier !== 'single' &&
      effectiveDepth >= noReqDepth &&
      reqKeys.length === 0
    ) {
      return node.nullable === true ? { type: 'object', nullable: true } : { type: 'object' };
    }
    const effectiveHardDepth =
      isArrayItemObject || isChildOfArrayItem || preserveStructure
        ? hardObjectCollapseDepth + 1
        : hardObjectCollapseDepth;
    if (depth >= effectiveHardDepth) {
      return node.nullable === true ? { type: 'object', nullable: true } : { type: 'object' };
    }
  }
  const reqSet = new Set(reqKeys);
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(node)) {
    if (COMPACT_STRIP_SCHEMA_KEYS.has(key)) continue;
    if (key === 'description') {
      if (preserveParamDescriptions && depth >= 1 && typeof val === 'string') {
        const shortDesc = preserveConciseSentence(val, 120);
        if (shortDesc) out.description = shortDesc;
      }
      continue;
    }
    if (key === 'properties' && isPlainObject(val)) {
      const entries = Object.entries(val);
      const omitThreshold = tier === 'extreme' ? 4 : tier === 'ultra' ? 6 : 12;
      const compactProps: Record<string, unknown> = {};
      for (const [propKey, propVal] of entries) {
        if (isOpaqueWitnessProp(propKey) && isPlainObject(propVal)) {
          compactProps[propKey] =
            propVal.nullable === true ? { type: 'object', nullable: true } : { type: 'object' };
        } else {
          const hadObjectProperties = isPlainObject(propVal) && isPlainObject(propVal.properties);
          const childPreserve = preserveStructure || PRESERVED_STRUCTURAL_PROP_KEYS.has(propKey);
          const compacted = compactWireSchemaNode(
            propVal,
            depth + 1,
            tier,
            reqSet.has(propKey),
            arrayDepthOffset,
            false,
            isArrayItemObject,
            childPreserve,
            preserveParamDescriptions && depth === 0,
          );
          if (
            !childPreserve &&
            tier !== 'single' &&
            effectiveDepth >= 2 &&
            entries.length > omitThreshold &&
            !reqSet.has(propKey) &&
            hadObjectProperties &&
            isCollapsedBareObject(compacted)
          ) {
            continue;
          }
          compactProps[propKey] = compacted;
        }
      }
      if (depth >= 1 && entries.length > 0 && Object.keys(compactProps).length === 0) {
        return node.nullable === true ? { type: 'object', nullable: true } : { type: 'object' };
      }
      out.properties = compactProps;
      continue;
    }
    if (key === 'items') {
      out[key] = compactWireSchemaNode(
        val,
        depth + 1,
        tier,
        true,
        1,
        true,
        false,
        preserveStructure,
        false,
      );
      continue;
    }
    out[key] = compactWireSchemaNode(
      val,
      depth + 1,
      tier,
      isRequiredInParent,
      arrayDepthOffset,
      false,
      false,
      preserveStructure,
      false,
    );
  }
  if (
    !preserveStructure &&
    isHighCompact &&
    !isRequiredInParent &&
    !isChildOfArrayItem &&
    effectiveDepth >= 1 &&
    out.type === 'object' &&
    isPlainObject(out.properties) &&
    Buffer.byteLength(JSON.stringify(out), 'utf8') > 450
  ) {
    return node.nullable === true ? { type: 'object', nullable: true } : { type: 'object' };
  }
  return out;
}

function summarizeValidationIssues(
  issues: readonly {
    readonly message: string;
    readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>;
  }[],
): string {
  const parts = issues.slice(0, 5).map((issue) => {
    const pathStr =
      Array.isArray(issue.path) && issue.path.length > 0
        ? issue.path
            .map((seg) =>
              typeof seg === 'object' && seg !== null && 'key' in seg
                ? String(seg.key)
                : String(seg),
            )
            .join('.')
        : '';
    return pathStr ? `${pathStr}: ${issue.message}` : issue.message;
  });
  return parts.join('; ').slice(0, 300) || 'invalid tool input';
}

function createAcpMcpToolInputSchema(
  rawSchema: Readonly<Record<string, unknown>>,
  wireSchemaOverride?: Readonly<Record<string, unknown>>,
  validationHooks?: {
    readonly toolName: string;
    readonly onValidationFailure?: (event: AcpMcpValidationFailureEvent) => void;
  },
): ReturnType<typeof fromJsonSchema> {
  const mutableRaw = structuredClone(rawSchema) as Record<string, unknown>;
  const base = fromJsonSchema(mutableRaw);
  const wireSchema = wireSchemaOverride ?? normalizeAcpMcpInputSchema(mutableRaw);
  const standard = base['~standard'];
  return {
    ...base,
    '~standard': {
      ...standard,
      validate: (value: unknown) => {
        const baseValue =
          (value === undefined || value === null) && wireSchema.type === 'object' ? {} : value;
        const sanitized = isPlainObject(baseValue)
          ? coerceToolArgumentsByJsonSchema(baseValue, mutableRaw)
          : baseValue;
        const result = standard.validate(sanitized);
        const inspectResult = (res: Awaited<ReturnType<typeof standard.validate>>) => {
          if (res && 'issues' in res && Array.isArray(res.issues) && res.issues.length > 0) {
            const event: AcpMcpValidationFailureEvent = {
              toolName: validationHooks?.toolName ?? 'unknown',
              summary: summarizeValidationIssues(res.issues),
              argKeys: isPlainObject(sanitized) ? Object.keys(sanitized).slice(0, 32) : [],
              issueCount: res.issues.length,
            };
            try {
              getLogger().warn(
                {
                  toolName: event.toolName,
                  argKeys: event.argKeys,
                  issueCount: event.issueCount,
                  summary: event.summary,
                },
                'ACP MCP tool input validation failed',
              );
            } catch {
              // Logger may be uninitialized in isolated unit tests.
            }
            validationHooks?.onValidationFailure?.(event);
          }
          return res;
        };
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          return Promise.resolve(result).then(inspectResult);
        }
        return inspectResult(result as Awaited<ReturnType<typeof standard.validate>>);
      },
      jsonSchema: {
        ...standard.jsonSchema,
        input: () => structuredClone(wireSchema) as Record<string, unknown>,
      },
    },
  };
}

function bareSchemaForBudget(node: Record<string, unknown>): Record<string, unknown> {
  const nullable = node.nullable === true ? { nullable: true } : {};
  if (node.type === 'array') {
    const itemType =
      isPlainObject(node.items) && typeof node.items.type === 'string' ? node.items.type : 'object';
    return { type: 'array', items: { type: itemType }, ...nullable };
  }
  if (typeof node.type === 'string') return { type: node.type, ...nullable };
  return { type: 'object', ...nullable };
}

function stripLargeEnums(node: unknown, parentKey?: string): unknown {
  if (!isPlainObject(node))
    return Array.isArray(node) ? node.map((item) => stripLargeEnums(item, parentKey)) : node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === 'nullable') continue;
    if (
      k === 'enum' &&
      parentKey !== 'op' &&
      parentKey !== 'mode' &&
      Array.isArray(v) &&
      v.length > 8
    )
      continue;
    if (k === 'anyOf' && Array.isArray(v)) return { type: 'object' };
    out[k] = stripLargeEnums(v, k);
  }
  return out;
}

function stripSchemaMetaShallow(node: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (!(SCHEMA_META_KEYS as readonly string[]).includes(k)) out[k] = v;
  }
  return out;
}

function trimOversizedSchemaForBudget(
  schema: Record<string, unknown>,
  stage: 1 | 2 | 3,
): Record<string, unknown> {
  if (!isPlainObject(schema.properties)) return schema;
  const req = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((k): k is string => typeof k === 'string')
      : [],
  );
  const nextProps: Record<string, unknown> = {};
  const entries = Object.entries(schema.properties);
  const omitOptionalTopProps =
    stage === 3 && entries.length > 4 && Buffer.byteLength(JSON.stringify(schema), 'utf8') > 320;
  let omittedTopLevelProp = false;
  for (const [key, rawVal] of entries) {
    if (!isPlainObject(rawVal)) {
      nextProps[key] = rawVal;
      continue;
    }
    const isShortEnumProp =
      Array.isArray(rawVal.enum) && rawVal.enum.length > 0 && rawVal.enum.length <= 16;
    const keepTopLevel =
      req.has(key) ||
      PRESERVED_STRUCTURAL_PROP_KEYS.has(key) ||
      PRESERVED_TOP_LEVEL_ROUTING_KEYS.has(key) ||
      isShortEnumProp;
    if (omitOptionalTopProps && !keepTopLevel) {
      omittedTopLevelProp = true;
      continue;
    }
    const val = stage === 3 ? (stripLargeEnums(rawVal, key) as Record<string, unknown>) : rawVal;
    const bytes = Buffer.byteLength(JSON.stringify(val), 'utf8');
    const preserveStructure = PRESERVED_STRUCTURAL_PROP_KEYS.has(key);
    if (
      val.type === 'object' &&
      isPlainObject(val.properties) &&
      !req.has(key) &&
      !preserveStructure &&
      bytes > 450
    ) {
      nextProps[key] = bareSchemaForBudget(val);
      continue;
    }
    if (val.type === 'array' && isPlainObject(val.items) && isPlainObject(val.items.properties)) {
      const itemReq = new Set(
        Array.isArray(val.items.required)
          ? val.items.required.filter((k): k is string => typeof k === 'string')
          : [],
      );
      const itemEntries = Object.entries(val.items.properties);
      const isDiscriminated =
        itemReq.has('op') ||
        'op' in val.items.properties ||
        'patch' in val.items.properties ||
        'value' in val.items.properties;
      if (stage === 3 && !isDiscriminated && !preserveStructure && bytes > 220) {
        nextProps[key] = bareSchemaForBudget(val);
        continue;
      }
      const nextItemProps: Record<string, unknown> = {};
      for (const [itemKey, itemVal] of itemEntries) {
        if (!isPlainObject(itemVal)) {
          nextItemProps[itemKey] = itemVal;
          continue;
        }
        const itemBytes = Buffer.byteLength(JSON.stringify(itemVal), 'utf8');
        const hasItemRequired = Array.isArray(itemVal.required) && itemVal.required.length > 0;
        if (
          (itemVal.type === 'object' || itemVal.type === 'array') &&
          !itemReq.has(itemKey) &&
          !hasItemRequired &&
          itemBytes > (stage === 3 ? 60 : stage === 2 ? 120 : 240)
        ) {
          nextItemProps[itemKey] = bareSchemaForBudget(itemVal);
        } else if (
          itemVal.type === 'object' &&
          isPlainObject(itemVal.properties) &&
          itemBytes > 450
        ) {
          // BUG-BLOCKER-01: Keep required keys, short enums, and core structural fields
          // (`episodeId`, `title`, `summary`, `name`, `storyTime`, `assetRefs`, `lineId`, `lineTags`,
          // `patch`, etc.) compactly; and whenever ANY optional property is omitted for wire budget,
          // MUST drop `additionalProperties: false` so the wire schema never rejects valid fields!
          const childReq = new Set(
            Array.isArray(itemVal.required)
              ? itemVal.required.filter((k): k is string => typeof k === 'string')
              : [],
          );
          const coreStructuralNestedKeys = new Set([
            'id',
            'name',
            'title',
            'summary',
            'episodeId',
            'storyTime',
            'role',
            'assetRefs',
            'lineId',
            'lineTags',
            'from',
            'to',
            'type',
            'patch',
          ]);
          const trimmedChildProps: Record<string, unknown> = {};
          let droppedAnyChildProp = false;
          for (const [ck, cv] of Object.entries(itemVal.properties)) {
            if (!isPlainObject(cv)) {
              trimmedChildProps[ck] = cv;
              continue;
            }
            const stripped = stripSchemaMetaShallow(cv);
            if (childReq.has(ck) || (Array.isArray(stripped.enum) && stripped.enum.length <= 6)) {
              trimmedChildProps[ck] = stripped;
            } else if (coreStructuralNestedKeys.has(ck)) {
              trimmedChildProps[ck] =
                stripped.type === 'object' || stripped.type === 'array'
                  ? bareSchemaForBudget(stripped)
                  : stripped;
            } else if (stage === 1 && Buffer.byteLength(JSON.stringify(stripped), 'utf8') <= 60) {
              trimmedChildProps[ck] = stripped;
            } else {
              droppedAnyChildProp = true;
            }
          }
          if (Object.keys(trimmedChildProps).length > 0) {
            const baseObj = stripSchemaMetaShallow(itemVal);
            if (droppedAnyChildProp) {
              delete baseObj.additionalProperties;
            }
            nextItemProps[itemKey] = { ...baseObj, properties: trimmedChildProps };
          } else {
            nextItemProps[itemKey] = bareSchemaForBudget(itemVal);
          }
        } else {
          nextItemProps[itemKey] = itemVal;
        }
      }
      nextProps[key] = { ...val, items: { ...val.items, properties: nextItemProps } };
      continue;
    }
    if (stage >= 2 && val.type === 'array' && bytes > 450 && !req.has(key) && !preserveStructure) {
      nextProps[key] = bareSchemaForBudget(val);
      continue;
    }
    if (
      stage >= 2 &&
      val.type === 'object' &&
      isPlainObject(val.properties) &&
      !preserveStructure &&
      bytes > 450
    ) {
      nextProps[key] = bareSchemaForBudget(val);
      continue;
    }
    nextProps[key] = val;
  }
  // BLOCKER-1 hard invariant: NEVER degrade a tool schema that originally had properties
  // into an empty `properties: {}` object under Stage 3 wire-budget compaction.
  if (entries.length > 0 && Object.keys(nextProps).length === 0) {
    for (const [key, rawVal] of entries) {
      if (!isPlainObject(rawVal)) {
        nextProps[key] = rawVal;
        continue;
      }
      if (
        rawVal.type === 'string' ||
        rawVal.type === 'number' ||
        rawVal.type === 'integer' ||
        rawVal.type === 'boolean'
      ) {
        const bare = bareSchemaForBudget(rawVal);
        if (Array.isArray(rawVal.enum) && rawVal.enum.length > 0 && rawVal.enum.length <= 16) {
          bare.enum = rawVal.enum;
        }
        nextProps[key] = bare;
      }
    }
    if (Object.keys(nextProps).length === 0) {
      for (const [key, rawVal] of entries.slice(0, 3)) {
        nextProps[key] = isPlainObject(rawVal) ? bareSchemaForBudget(rawVal) : rawVal;
      }
    }
  }
  if (omittedTopLevelProp) {
    const { additionalProperties: _dropAp, ...rest } = schema;
    return { ...rest, properties: nextProps };
  }
  return { ...schema, properties: nextProps };
}

export interface PreparedAcpMcpWireTool {
  readonly name: string;
  readonly description: string;
  readonly rawSchema: Readonly<Record<string, unknown>>;
  readonly wireSchema: Readonly<Record<string, unknown>>;
}

export interface AcpMcpSchemaCacheStats {
  readonly size: number;
  readonly maxEntries: number;
  readonly hits: number;
  readonly misses: number;
  readonly computations: number;
}

export const ACP_MCP_SCHEMA_CACHE_MAX_ENTRIES = 32;

const schemaCache = new Map<string, readonly PreparedAcpMcpWireTool[]>();
let schemaCacheHits = 0;
let schemaCacheMisses = 0;
let schemaCacheComputations = 0;

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
  } else {
    for (const val of Object.values(value as Record<string, unknown>)) {
      deepFreeze(val);
    }
  }
  return value;
}

function measureWireBytes(
  list: readonly {
    name: string;
    description: string;
    wireSchema: Readonly<Record<string, unknown>>;
  }[],
): number {
  return Buffer.byteLength(
    JSON.stringify(
      list.map((t) => ({
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        inputSchema: t.wireSchema,
      })),
    ),
    'utf8',
  );
}

function computePreparedAcpMcpWireTools(
  rawTools: readonly AntigravityAcpMcpToolSpec[],
  maxBytes: number,
): readonly PreparedAcpMcpWireTool[] {
  const tools = structuredClone(rawTools);
  const normalizedWireTools = tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    rawSchema: tool.inputSchema,
    wireSchema: normalizeAcpMcpInputSchema(tool.inputSchema),
  }));
  const eagerBudget = Math.min(ACP_EAGER_WIRE_BUDGET_UTF8_BYTES, maxBytes);
  const ultraBudget = Math.min(ACP_ULTRA_WIRE_BUDGET_UTF8_BYTES, maxBytes);
  const extremeBudget = maxBytes;

  const rawWireBytes = measureWireBytes(normalizedWireTools);
  const overTotalBudget = rawWireBytes > eagerBudget;
  let preparedTools = normalizedWireTools.map((t) => {
    const schemaBytes = Buffer.byteLength(JSON.stringify(t.wireSchema), 'utf8');
    if (!overTotalBudget && schemaBytes <= ACP_SINGLE_TOOL_SCHEMA_BUDGET_UTF8_BYTES) {
      return t;
    }
    const tier: CompactWireTier = overTotalBudget ? 'aggressive' : 'single';
    const isCoreControlFlow = CORE_CONTROL_FLOW_TOOL_NAMES.has(t.name);
    return {
      ...t,
      description: overTotalBudget
        ? isCoreControlFlow
          ? preserveConciseSentence(t.description, 160)
          : truncateClause(t.description, 48)
        : t.description,
      wireSchema: compactWireSchemaNode(
        t.wireSchema,
        0,
        tier,
        true,
        0,
        false,
        false,
        false,
        isCoreControlFlow,
      ) as Record<string, unknown>,
    };
  });
  if (overTotalBudget && measureWireBytes(preparedTools) > ultraBudget) {
    preparedTools = normalizedWireTools.map((t) => {
      const isCoreControlFlow = CORE_CONTROL_FLOW_TOOL_NAMES.has(t.name);
      return {
        ...t,
        description: isCoreControlFlow
          ? preserveConciseSentence(t.description, 120)
          : truncateClause(t.description, 10),
        wireSchema: compactWireSchemaNode(
          t.wireSchema,
          0,
          'ultra',
          true,
          0,
          false,
          false,
          false,
          isCoreControlFlow,
        ) as Record<string, unknown>,
      };
    });
  }
  if (overTotalBudget && measureWireBytes(preparedTools) > extremeBudget) {
    preparedTools = normalizedWireTools.map((t) => ({
      ...t,
      description: '',
      wireSchema: compactWireSchemaNode(t.wireSchema, 0, 'extreme') as Record<string, unknown>,
    }));
    if (measureWireBytes(preparedTools) > extremeBudget) {
      for (const stage of [1, 2, 3] as const) {
        const rankedIndices = preparedTools
          .map((t, index) => ({
            index,
            bytes: Buffer.byteLength(JSON.stringify(t.wireSchema), 'utf8'),
          }))
          .sort((a, b) => b.bytes - a.bytes);
        for (const { index } of rankedIndices) {
          if (measureWireBytes(preparedTools) <= extremeBudget) break;
          const current = preparedTools[index]!;
          preparedTools[index] = {
            ...current,
            wireSchema: trimOversizedSchemaForBudget(current.wireSchema, stage),
          };
        }
        if (measureWireBytes(preparedTools) <= extremeBudget) break;
      }
    }
  }
  return deepFreeze(preparedTools);
}

/**
 * Normalizes and wire-budget-compacts a tool catalog with a bounded 32-entry
 * LRU cache keyed by `SHA-256(maxBytes + '\0' + JSON.stringify(tools))`.
 * Returns a deeply frozen snapshot to prevent cross-turn mutation.
 */
export function prepareAcpMcpWireTools(
  tools: readonly AntigravityAcpMcpToolSpec[],
  maxBytes: number = ACP_EXTREME_WIRE_BUDGET_UTF8_BYTES,
): readonly PreparedAcpMcpWireTool[] {
  const key = createHash('sha256')
    .update(`${maxBytes}\0${JSON.stringify(tools)}`, 'utf8')
    .digest('hex');
  const cached = schemaCache.get(key);
  if (cached !== undefined) {
    schemaCacheHits++;
    schemaCache.delete(key);
    schemaCache.set(key, cached);
    return cached;
  }
  schemaCacheMisses++;
  schemaCacheComputations++;
  const computed = computePreparedAcpMcpWireTools(tools, maxBytes);
  if (schemaCache.size >= ACP_MCP_SCHEMA_CACHE_MAX_ENTRIES) {
    const oldestKey = schemaCache.keys().next().value;
    if (oldestKey !== undefined) schemaCache.delete(oldestKey);
  }
  schemaCache.set(key, computed);
  return computed;
}

export function getAcpMcpSchemaCacheStats(): AcpMcpSchemaCacheStats {
  return {
    size: schemaCache.size,
    maxEntries: ACP_MCP_SCHEMA_CACHE_MAX_ENTRIES,
    hits: schemaCacheHits,
    misses: schemaCacheMisses,
    computations: schemaCacheComputations,
  };
}

export function clearAcpMcpSchemaCacheForTest(): void {
  schemaCache.clear();
  schemaCacheHits = 0;
  schemaCacheMisses = 0;
  schemaCacheComputations = 0;
}

/** The host serves MCP directly: a deny-only CLI cannot open the default
 * Windows pipes created by its stdio launcher. Tool authority remains Native. */
export async function createAntigravityAcpMcpHttp(
  input: AntigravityAcpMcpHttpOptions,
): Promise<AntigravityAcpMcpHttpServer> {
  const serverName = input.serverName ?? 'novel-writing';
  const preparedTools = prepareAcpMcpWireTools(input.tools);
  let closed = false,
    sequence = 0;
  let activeBinding: AntigravityAcpMcpTurnBinding | null = {
    dispatch: input.dispatch,
    assertIngress: input.assertIngress,
    assertCurrent: input.assertCurrent,
    assertPostDispatch: input.assertPostDispatch,
    onValidationFailure: input.onValidationFailure,
  };
  const handler = createMcpHandler(
    () => {
      const mcp = new McpServer({ name: serverName, version: '0.2.1' });
      for (const tool of preparedTools)
        mcp.registerTool(
          tool.name,
          {
            ...(tool.description ? { description: tool.description } : {}),
            inputSchema: createAcpMcpToolInputSchema(tool.rawSchema, tool.wireSchema, {
              toolName: tool.name,
              onValidationFailure: (event) => activeBinding?.onValidationFailure?.(event),
            }),
            _meta: { 'antigravity/alwaysLoad': true },
          },
          async (args) => {
            const binding = activeBinding;
            if (!binding) {
              return {
                content: [{ type: 'text', text: 'cli-acp-session-idle-no-active-turn' }],
                isError: true,
              };
            }
            try {
              await (binding.assertIngress ?? binding.assertCurrent)?.();
              if (closed) throw new Error('cli-acp-mcp-closed');
              if (activeBinding !== binding) throw new Error('cli-acp-session-idle-no-active-turn');
              const callId = String(++sequence);
              const reply = await binding.dispatch(callId, tool.name, args);
              if (binding.assertPostDispatch) await binding.assertPostDispatch(reply, callId);
              else if (binding.assertCurrent) await binding.assertCurrent();
              if (closed) throw new Error('cli-acp-mcp-closed');
              if (activeBinding !== binding) throw new Error('cli-acp-session-idle-no-active-turn');
              if (!reply.ok) {
                return {
                  content: [{ type: 'text', text: `工具执行失败：${reply.error}` }],
                  isError: true,
                };
              }
              const meta = formatAcpToolMetadataForModel(reply.metadata);
              return {
                content: buildBoundedAcpMcpToolContent(
                  tool.name,
                  reply.output,
                  meta,
                  reply.metadata,
                ),
              };
            } catch (error) {
              // Revoke the wire before the SDK could turn a stale Native rejection
              // into a tool-error result and release another model continuation.
              if (
                !closed &&
                activeBinding === binding &&
                !(error instanceof Error && error.message === 'cli-acp-after-finish') &&
                !isAcpHumanWaitYieldAbortError(error)
              ) {
                input.onError(error);
              }
              server.closeAllConnections();
              throw error;
            }
          },
        );
      return mcp;
    },
    { legacy: 'stateless' },
  );
  const handle = toNodeHandler(handler);
  const validateHost = hostHeaderValidation(['127.0.0.1']);
  const validateOrigin = originValidation([]);
  const expectedAuthorization = Buffer.from(`Bearer ${input.token}`, 'utf8');
  const server = createServer((request, response) => {
    if (!validateHost(request, response) || !validateOrigin(request, response)) return;
    if (request.url !== '/mcp') return void response.writeHead(404).end();
    const header =
      typeof request.headers.authorization === 'string'
        ? Buffer.from(request.headers.authorization, 'utf8')
        : undefined;
    if (
      !header ||
      header.length !== expectedAuthorization.length ||
      !timingSafeEqual(header, expectedAuthorization)
    )
      return void response.writeHead(401).end();
    if (closed) return void response.writeHead(503).end();
    const binding = activeBinding;
    void (async () => {
      await (binding?.assertIngress ?? binding?.assertCurrent)?.();
      await handle(request, response);
    })().catch((error) => {
      if (!closed && activeBinding === binding) input.onError(error);
      response.destroy();
    });
  });
  server.on('error', (error) => {
    if (!closed) input.onError(error);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('cli-acp-mcp-listener-invalid');
  const serverUrl = `http://127.0.0.1:${address.port}/mcp`;
  let closing: Promise<void> | undefined;
  return {
    serverUrl,
    headers: { Authorization: `Bearer ${input.token}` },
    toAcpMcpServerHttp(name = serverName): AcpMcpServer {
      return {
        type: 'http',
        name,
        url: serverUrl,
        headers: [{ name: 'Authorization', value: `Bearer ${input.token}` }],
      };
    },
    rebindTurn(next: AntigravityAcpMcpTurnBinding | null): void {
      activeBinding = next;
    },
    abortPending() {
      closed = true;
      server.closeAllConnections();
    },
    close() {
      if (closing) return closing;
      closed = true;
      activeBinding = null;
      closing = new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
