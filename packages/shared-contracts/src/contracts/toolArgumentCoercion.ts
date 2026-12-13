import { isPlainRecord } from '../utils/pureHelpers';

type JsonRecord = Record<string, unknown>;

function resolveLocalSchemaRef(node: unknown, root: JsonRecord, depth = 0): JsonRecord | undefined {
  if (depth > 16 || !isPlainRecord(node)) return undefined;
  const ref = node.$ref;
  if (typeof ref !== 'string') return node;
  const match = /^#\/(definitions|\$defs)\/([^/]+)$/.exec(ref);
  if (!match) return undefined;
  const defs = root[match[1]];
  if (!isPlainRecord(defs)) return undefined;
  const key = match[2]!.replaceAll('~1', '/').replaceAll('~0', '~');
  if (!Object.prototype.hasOwnProperty.call(defs, key)) return undefined;
  return resolveLocalSchemaRef(defs[key], root, depth + 1);
}

interface SchemaContainerFlags {
  array: boolean;
  object: boolean;
  string: boolean;
  boolean: boolean;
  nullable: boolean;
  arrayItemSchemas: JsonRecord[];
  objectBranches: JsonRecord[];
}

function inspectSchema(raw: unknown, root: JsonRecord, depth = 0): SchemaContainerFlags {
  const flags: SchemaContainerFlags = {
    array: false,
    object: false,
    string: false,
    boolean: false,
    nullable: false,
    arrayItemSchemas: [],
    objectBranches: [],
  };
  if (depth > 16) return flags;
  const node = resolveLocalSchemaRef(raw, root);
  if (!node) return flags;

  const types = Array.isArray(node.type)
    ? node.type
    : typeof node.type === 'string'
      ? [node.type]
      : [];
  if (types.includes('string')) flags.string = true;
  if (types.includes('boolean')) flags.boolean = true;
  if (types.includes('null') || node.nullable === true) flags.nullable = true;
  if (types.includes('array') || node.items !== undefined) {
    flags.array = true;
    if (isPlainRecord(node.items)) flags.arrayItemSchemas.push(node.items);
  }
  if (types.includes('object') || isPlainRecord(node.properties)) {
    flags.object = true;
    flags.objectBranches.push(node);
  }

  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = node[key];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      const sub = inspectSchema(branch, root, depth + 1);
      flags.array ||= sub.array;
      flags.object ||= sub.object;
      flags.string ||= sub.string;
      flags.boolean ||= sub.boolean;
      flags.nullable ||= sub.nullable;
      flags.arrayItemSchemas.push(...sub.arrayItemSchemas);
      flags.objectBranches.push(...sub.objectBranches);
    }
  }
  return flags;
}

function mergeBranchSchemas(branches: readonly JsonRecord[]): JsonRecord | undefined {
  if (branches.length === 0) return undefined;
  if (branches.length === 1) return branches[0];
  return { anyOf: [...branches] };
}

function propertySchemaFromBranches(
  branches: readonly JsonRecord[],
  propKey: string,
  root: JsonRecord,
): JsonRecord | undefined {
  const candidates: JsonRecord[] = [];
  for (const branch of branches) {
    const resolved = resolveLocalSchemaRef(branch, root);
    if (!resolved) continue;
    if (isPlainRecord(resolved.properties) && isPlainRecord(resolved.properties[propKey])) {
      candidates.push(resolved.properties[propKey] as JsonRecord);
    } else if (isPlainRecord(resolved.additionalProperties)) {
      candidates.push(resolved.additionalProperties);
    }
  }
  return mergeBranchSchemas(candidates);
}

function isPropertyRequiredInBranches(
  branches: readonly JsonRecord[],
  propKey: string,
  root: JsonRecord,
): boolean {
  for (const branch of branches) {
    const resolved = resolveLocalSchemaRef(branch, root);
    if (!resolved) continue;
    if (Array.isArray(resolved.required) && resolved.required.includes(propKey)) {
      return true;
    }
  }
  return false;
}

function coerceValueBySchema(
  value: unknown,
  rawSchema: unknown,
  root: JsonRecord,
  depth: number,
): unknown {
  if (depth > 12 || rawSchema === undefined) return value;
  const flags = inspectSchema(rawSchema, root);

  let current = value;
  if (typeof current === 'string' && !flags.string) {
    const trimmed = current.trim();
    if (flags.boolean) {
      const lowered = trimmed.toLowerCase();
      if (lowered === 'true') return true;
      if (lowered === 'false') return false;
    }
    if (flags.array || flags.object) {
      const looksArray = flags.array && trimmed.startsWith('[') && trimmed.endsWith(']');
      const looksObject = flags.object && trimmed.startsWith('{') && trimmed.endsWith('}');
      if (looksArray || looksObject) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if ((Array.isArray(parsed) && flags.array) || (isPlainRecord(parsed) && flags.object)) {
            current = parsed;
          }
        } catch {
          return value;
        }
      }
    }
  }

  if (Array.isArray(current)) {
    const itemSchema = mergeBranchSchemas(flags.arrayItemSchemas);
    if (!itemSchema) return current;
    let mutated = current !== value;
    const next = current.map((entry) => {
      const coerced = coerceValueBySchema(entry, itemSchema, root, depth + 1);
      if (coerced !== entry) mutated = true;
      return coerced;
    });
    return mutated ? next : value;
  }

  if (isPlainRecord(current) && flags.objectBranches.length > 0) {
    let mutated = current !== value;
    const next: JsonRecord = {};
    for (const [k, v] of Object.entries(current)) {
      const propSchema = propertySchemaFromBranches(flags.objectBranches, k, root);
      if (
        v === null &&
        propSchema !== undefined &&
        !isPropertyRequiredInBranches(flags.objectBranches, k, root)
      ) {
        const propFlags = inspectSchema(propSchema, root);
        if (!propFlags.nullable) {
          mutated = true;
          continue;
        }
      }
      const coerced = propSchema ? coerceValueBySchema(v, propSchema, root, depth + 1) : v;
      if (coerced !== v) mutated = true;
      next[k] = coerced;
    }
    return mutated ? next : value;
  }

  return current;
}

/**
 * Coerces LLM-stringified JSON arrays/objects and stringified booleans (`"true"`/`"false"`)
 * inside tool call arguments ONLY when the declared JSON Schema for that field expects those
 * types and does NOT accept `string`, and strips explicit `null` values on optional non-nullable
 * declared properties (never relaxing required fields or unknown-property validation).
 * Preserves true `string` fields (e.g., file contents, drafts, code) byte-for-byte.
 */
export function coerceToolArgumentsByJsonSchema<T extends Record<string, unknown>>(
  args: T,
  parametersJsonSchema: unknown,
): T {
  if (!isPlainRecord(args) || !isPlainRecord(parametersJsonSchema)) return args;
  return coerceValueBySchema(args, parametersJsonSchema, parametersJsonSchema, 0) as T;
}
