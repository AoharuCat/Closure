/**
 * Portable outbound tool schema sanitizer for weak GBNF / grammar-constrained engines
 * (Ollama, llama.cpp, LM Studio, local OpenAI-compatible relays).
 *
 * CRITICAL INVARIANT:
 * - Always operates on a deep-cloned OUTBOUND copy; NEVER mutates the caller's original
 *   local strong validation schema.
 * - Strips GBNF-exploding constraint keywords (`maxLength`, `maxItems`, `pattern`,
 *   `uniqueItems`) recursively across nested properties/items/combinators/$defs so weak
 *   grammar engines do not OOM or reject tool definitions, while Closure's local Zod/JSON
 *   Schema validator retains full strict validation on inbound tool calls.
 */

export const WEAK_ENGINE_STRIPPED_SCHEMA_KEYWORDS: readonly string[] = Object.freeze([
  'maxLength',
  'maxItems',
  'pattern',
  'uniqueItems',
]);

const DEFAULT_STRIPPED_SET: ReadonlySet<string> = new Set(WEAK_ENGINE_STRIPPED_SCHEMA_KEYWORDS);

export interface SanitizePortableToolSchemaOptions {
  /** Additional schema keywords to strip beyond the default 4 GBNF-exploding keywords. */
  readonly extraKeywordsToStrip?: readonly string[];
}

export interface WeakSchemaEngineTarget {
  readonly baseUrl?: string;
  readonly provider?: string;
  readonly modelId?: string;
  readonly engineKind?: string;
  readonly weakSchemaEngine?: boolean;
}

const WEAK_ENGINE_HINT_RE =
  /\b(ollama|llama\.?cpp|llamacpp|lmstudio|lm-studio|koboldcpp|vllm|tabbyapi|text-generation-webui)\b/i;

/**
 * Heuristic + explicit flag check for whether an outbound model target uses a weak
 * grammar/GBNF tool-schema compiler (Ollama, llama.cpp, localhost compatible servers, etc.).
 */
export function isWeakSchemaEngine(target: WeakSchemaEngineTarget | undefined): boolean {
  if (!target) return false;
  if (target.weakSchemaEngine === true) return true;
  if (target.weakSchemaEngine === false) return false;

  const hints = [target.engineKind, target.provider, target.modelId].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
  if (hints.some((h) => WEAK_ENGINE_HINT_RE.test(h))) {
    return true;
  }

  if (typeof target.baseUrl === 'string' && target.baseUrl.trim().length > 0) {
    try {
      const parsed = new URL(target.baseUrl);
      const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      const port = parsed.port;
      // Ollama default 11434, llama.cpp default 8080/8081, LM Studio default 1234
      if (
        (host === 'localhost' || host === '127.0.0.1' || host === '::1') &&
        (port === '11434' || port === '1234' || port === '8080' || port === '8081')
      ) {
        return true;
      }
      if (WEAK_ENGINE_HINT_RE.test(parsed.href)) {
        return true;
      }
    } catch {
      // Ignore invalid URL strings; caller handles URL validation elsewhere.
    }
  }

  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneAndSanitizeSchemaNode(
  node: unknown,
  strippedKeywords: ReadonlySet<string>,
  seen: WeakMap<object, unknown>,
): unknown {
  if (node === null || typeof node !== 'object') {
    return node;
  }
  if (seen.has(node)) {
    return seen.get(node);
  }
  if (Array.isArray(node)) {
    const outArr: unknown[] = [];
    seen.set(node, outArr);
    for (const item of node) {
      outArr.push(cloneAndSanitizeSchemaNode(item, strippedKeywords, seen));
    }
    return outArr;
  }
  if (!isPlainObject(node)) {
    return node;
  }

  const out: Record<string, unknown> = {};
  seen.set(node, out);

  for (const [key, value] of Object.entries(node)) {
    if (strippedKeywords.has(key)) {
      continue;
    }
    if (
      key === 'properties' ||
      key === 'patternProperties' ||
      key === '$defs' ||
      key === 'definitions'
    ) {
      if (isPlainObject(value)) {
        const nestedMap: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(value)) {
          nestedMap[propName] = cloneAndSanitizeSchemaNode(propSchema, strippedKeywords, seen);
        }
        out[key] = nestedMap;
        continue;
      }
    }
    out[key] = cloneAndSanitizeSchemaNode(value, strippedKeywords, seen);
  }

  return out;
}

/**
 * Returns a freshly cloned copy of `schema` with GBNF-exploding constraint keywords
 * (`maxLength`, `maxItems`, `pattern`, `uniqueItems`) recursively stripped.
 * The original `schema` object is NEVER mutated.
 */
export function sanitizePortableToolSchema<T>(
  schema: T,
  options?: SanitizePortableToolSchemaOptions,
): T {
  const keywords =
    options?.extraKeywordsToStrip && options.extraKeywordsToStrip.length > 0
      ? new Set<string>([...DEFAULT_STRIPPED_SET, ...options.extraKeywordsToStrip])
      : DEFAULT_STRIPPED_SET;

  return cloneAndSanitizeSchemaNode(schema, keywords, new WeakMap()) as T;
}

export interface PortableToolShape {
  readonly name?: string;
  readonly description?: string;
  readonly parameters?: unknown;
  readonly function?: {
    readonly name: string;
    readonly description?: string;
    readonly parameters?: unknown;
  };
}

/**
 * Produces an outbound copy of tool definitions sanitized for weak GBNF engines.
 * When `target` is NOT a weak schema engine, returns a shallow reference untouched.
 * When `target` IS a weak schema engine, returns brand-new tool objects with cloned
 * sanitized parameter schemas (leaving the caller's original local tool schemas immutable).
 */
export function sanitizePortableToolsForEngine<T extends PortableToolShape>(
  tools: readonly T[],
  target: WeakSchemaEngineTarget | undefined,
  options?: SanitizePortableToolSchemaOptions,
): T[] {
  if (!isWeakSchemaEngine(target)) {
    return [...tools];
  }
  return tools.map((tool) => {
    const copy: Record<string, unknown> = { ...(tool as unknown as Record<string, unknown>) };
    if (tool.parameters !== undefined) {
      copy.parameters = sanitizePortableToolSchema(tool.parameters, options);
    }
    if (tool.function && typeof tool.function === 'object') {
      copy.function = {
        ...tool.function,
        ...(tool.function.parameters !== undefined
          ? { parameters: sanitizePortableToolSchema(tool.function.parameters, options) }
          : {}),
      };
    }
    return copy as T;
  });
}
