export const DISCOVER_TOOLS_RESPONSE_BUDGET_BYTES = 28_000;

export interface DiscoverToolRawEntry {
  readonly id: string;
  readonly domain: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface BudgetedLoadedToolsResult {
  readonly lines: string[];
  readonly expandedSchemas: Array<{
    id: string;
    domain: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>;
  readonly budgetTrimmed: boolean;
  readonly deferredSchemaToolIds: string[];
  readonly renderedBytes: number;
}

interface CompactSchemaOptions {
  readonly maxDepth: number;
  readonly maxDescChars: number;
  readonly maxUnionBranches: number;
  readonly maxEnumItems: number;
  readonly maxPropertyKeysSummary: number;
}

const COMPACT_LEVELS: readonly CompactSchemaOptions[] = [
  {
    maxDepth: 3,
    maxDescChars: 100,
    maxUnionBranches: 6,
    maxEnumItems: 20,
    maxPropertyKeysSummary: 12,
  },
  {
    maxDepth: 2,
    maxDescChars: 60,
    maxUnionBranches: 4,
    maxEnumItems: 14,
    maxPropertyKeysSummary: 10,
  },
  {
    maxDepth: 1,
    maxDescChars: 0,
    maxUnionBranches: 3,
    maxEnumItems: 10,
    maxPropertyKeysSummary: 8,
  },
];

function cleanShortEnglishText(raw: unknown, maxChars: number): string | undefined {
  if (maxChars <= 0 || typeof raw !== 'string') return undefined;
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean || /[\u4e00-\u9fff]/.test(clean)) return undefined;
  const first =
    clean
      .split(/(?:\.\s+|\n)/)[0]
      ?.replace(/\.$/, '')
      .trim() || clean;
  return first.length > maxChars ? `${first.slice(0, maxChars - 1)}…` : first;
}

function summarizeOneLineEnglish(text: string, maxChars = 110): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const first =
    clean
      .split(/(?:\.\s+|\n)/)[0]
      ?.replace(/\.$/, '')
      .trim() || clean;
  return first.length > maxChars ? `${first.slice(0, maxChars - 1)}…` : first;
}

function compactSchemaNode(
  rawNode: unknown,
  depth: number,
  opts: CompactSchemaOptions,
): Record<string, unknown> {
  if (!rawNode || typeof rawNode !== 'object' || Array.isArray(rawNode)) {
    return { type: 'object' };
  }
  const node = rawNode as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (typeof node.type === 'string' || Array.isArray(node.type)) {
    out.type = node.type;
  }
  if (node.const !== undefined) {
    out.const = node.const;
  }
  if (Array.isArray(node.enum)) {
    if (node.enum.length <= opts.maxEnumItems) {
      out.enum = node.enum;
    } else {
      out.enum = node.enum.slice(0, opts.maxEnumItems);
      out.enumTotal = node.enum.length;
    }
  }
  if (
    node.default !== undefined &&
    (typeof node.default === 'string' ||
      typeof node.default === 'number' ||
      typeof node.default === 'boolean')
  ) {
    out.default = node.default;
  }

  const desc = cleanShortEnglishText(
    node.description,
    depth <= 1 ? opts.maxDescChars : Math.floor(opts.maxDescChars * 0.6),
  );
  if (desc) out.description = desc;

  if (Array.isArray(node.required)) {
    const req = (node.required as unknown[]).filter((r): r is string => typeof r === 'string');
    if (req.length > 0) out.required = req;
  }

  const props = node.properties;
  if (props && typeof props === 'object' && !Array.isArray(props)) {
    const propEntries = Object.entries(props as Record<string, unknown>);
    if (depth < opts.maxDepth) {
      const compactProps: Record<string, unknown> = {};
      for (const [key, val] of propEntries) {
        compactProps[key] = compactSchemaNode(val, depth + 1, opts);
      }
      out.properties = compactProps;
    } else {
      out.type = out.type ?? 'object';
      const keys = propEntries.map(([k]) => k);
      if (keys.length > 0) {
        out.propertyKeys =
          keys.length <= opts.maxPropertyKeysSummary
            ? keys
            : [
                ...keys.slice(0, opts.maxPropertyKeysSummary),
                `+${keys.length - opts.maxPropertyKeysSummary} more`,
              ];
      }
      out.note = 'Nested fields omitted for budget';
    }
  }

  if (node.items && typeof node.items === 'object' && !Array.isArray(node.items)) {
    if (depth < opts.maxDepth) {
      out.items = compactSchemaNode(node.items, depth + 1, opts);
    } else {
      const itemType = (node.items as Record<string, unknown>).type;
      out.items = typeof itemType === 'string' ? { type: itemType } : { type: 'object' };
    }
  }

  for (const unionKey of ['anyOf', 'oneOf', 'allOf'] as const) {
    if (!Array.isArray(node[unionKey])) continue;
    const branches = node[unionKey] as unknown[];
    if (depth < opts.maxDepth) {
      out[unionKey] = branches
        .slice(0, opts.maxUnionBranches)
        .map((b) => compactSchemaNode(b, depth + 1, opts));
      if (branches.length > opts.maxUnionBranches) {
        out.note = `Showing ${opts.maxUnionBranches} of ${branches.length} variants`;
      }
    } else {
      out.type = out.type ?? 'object';
      out.note = `${branches.length} variant forms omitted for budget`;
    }
  }

  return Object.keys(out).length > 0 ? out : { type: 'object' };
}

/** Compacts a tool parameter definition object to bounded depth and concise English descriptions. */
export function compactDiscoverToolJsonSchema(
  rawSchema: Record<string, unknown>,
  options: Partial<CompactSchemaOptions> = {},
): Record<string, unknown> {
  const merged: CompactSchemaOptions = {
    ...COMPACT_LEVELS[0],
    ...options,
  };
  return compactSchemaNode(rawSchema, 0, merged);
}

function renderEntryLines(
  entry: { id: string; domain: string; description: string; inputSchema: Record<string, unknown> },
  includeSchema: boolean,
): string[] {
  return [
    '',
    `### ${entry.id} (${entry.domain})`,
    entry.description,
    ...(includeSchema ? ['```json', JSON.stringify(entry.inputSchema), '```'] : []),
  ];
}

function renderStubEntryLines(entry: DiscoverToolRawEntry): {
  lines: string[];
  stubSchema: Record<string, unknown>;
} {
  const req = Array.isArray(entry.inputSchema.required)
    ? (entry.inputSchema.required as unknown[]).filter((r): r is string => typeof r === 'string')
    : [];
  const propKeys =
    entry.inputSchema.properties &&
    typeof entry.inputSchema.properties === 'object' &&
    !Array.isArray(entry.inputSchema.properties)
      ? Object.keys(entry.inputSchema.properties as Record<string, unknown>)
      : [];
  const stubSchema: Record<string, unknown> = {
    type: 'object',
    ...(req.length > 0 ? { required: req } : {}),
    ...(propKeys.length > 0 ? { propertyKeys: propKeys.slice(0, 12) } : {}),
    note: `Call discover_tools(toolIds=["${entry.id}"]) for full parameter details`,
  };
  const reqText = req.length > 0 ? `Required: ${req.join(', ')}. ` : '';
  const keysText =
    propKeys.length > 0
      ? `Top-level fields: ${propKeys.slice(0, 10).join(', ')}${propKeys.length > 10 ? ', ...' : ''}.`
      : '';
  return {
    lines: [
      '',
      `### ${entry.id} (${entry.domain})`,
      summarizeOneLineEnglish(entry.description),
      `> Parameter details deferred for output budget. ${reqText}${keysText} Call \`discover_tools(toolIds=["${entry.id}"])\` individually for full parameter definitions.`,
    ],
    stubSchema,
  };
}

function utf8Bytes(lines: readonly string[]): number {
  return Buffer.byteLength(lines.join('\n'), 'utf8');
}

/**
 * Formats the Loaded Tools section for `discover_tools` while strictly honoring a soft UTF-8
 * response byte cap so downstream transport truncation never slices JSON parameter blocks in half.
 */
export function formatBudgetedLoadedToolsSection(args: {
  entries: readonly DiscoverToolRawEntry[];
  includeSchema: boolean;
  existingBytes: number;
  budgetBytes?: number;
}): BudgetedLoadedToolsResult {
  const { entries, includeSchema, existingBytes } = args;
  const totalBudget = args.budgetBytes ?? DISCOVER_TOOLS_RESPONSE_BUDGET_BYTES;
  const headerLines = ['', `## Loaded Tools (${entries.length})`];

  if (!includeSchema || entries.length === 0) {
    const lines = [...headerLines];
    const expandedSchemas = entries.map((e) => ({
      id: e.id,
      domain: e.domain,
      description: e.description,
      inputSchema: e.inputSchema,
    }));
    for (const e of expandedSchemas) {
      lines.push(...renderEntryLines(e, false));
    }
    return {
      lines,
      expandedSchemas,
      budgetTrimmed: false,
      deferredSchemaToolIds: [],
      renderedBytes: utf8Bytes(lines),
    };
  }

  const remainingBudget = Math.max(4_000, totalBudget - existingBytes - 600);

  // Fast path: raw schemas already fit comfortably within budget.
  const rawLines = [...headerLines];
  for (const e of entries) {
    rawLines.push(...renderEntryLines(e, true));
  }
  const rawBytes = utf8Bytes(rawLines);
  if (rawBytes <= remainingBudget) {
    return {
      lines: rawLines,
      expandedSchemas: entries.map((e) => ({
        id: e.id,
        domain: e.domain,
        description: e.description,
        inputSchema: e.inputSchema,
      })),
      budgetTrimmed: false,
      deferredSchemaToolIds: [],
      renderedBytes: rawBytes,
    };
  }

  // Progressive compaction passes across all requested tools.
  for (const level of COMPACT_LEVELS) {
    const candidateEntries = entries.map((e) => ({
      id: e.id,
      domain: e.domain,
      description: e.description,
      inputSchema: compactDiscoverToolJsonSchema(e.inputSchema, level),
    }));
    const candidateLines = [...headerLines];
    for (const e of candidateEntries) {
      candidateLines.push(...renderEntryLines(e, true));
    }
    const candidateBytes = utf8Bytes(candidateLines);
    if (candidateBytes <= remainingBudget) {
      candidateLines.push(
        '',
        '> Note: Nested parameter definitions were compacted to stay within the response budget. Call `discover_tools(toolIds=["<tool_id>"])` for a single tool if you need deeper nested details.',
      );
      return {
        lines: candidateLines,
        expandedSchemas: candidateEntries,
        budgetTrimmed: true,
        deferredSchemaToolIds: [],
        renderedBytes: utf8Bytes(candidateLines),
      };
    }
  }

  // Per-tool progressive packing when even tight compaction of all tools exceeds budget.
  const packedLines = [...headerLines];
  const packedEntries: Array<{
    id: string;
    domain: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }> = [];
  const deferredSchemaToolIds: string[] = [];
  let usedBytes = utf8Bytes(packedLines);

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const remainingToolsCount = entries.length - i - 1;
    const reserveForStubs = remainingToolsCount * 260;
    let fitted: { lines: string[]; schema: Record<string, unknown>; bytes: number } | null = null;

    for (const level of [COMPACT_LEVELS[1], COMPACT_LEVELS[2]]) {
      const schema = compactDiscoverToolJsonSchema(entry.inputSchema, level);
      const entryLines = renderEntryLines(
        {
          id: entry.id,
          domain: entry.domain,
          description: summarizeOneLineEnglish(entry.description, 160),
          inputSchema: schema,
        },
        true,
      );
      const entryBytes = utf8Bytes(entryLines);
      if (usedBytes + entryBytes + reserveForStubs <= remainingBudget) {
        fitted = { lines: entryLines, schema, bytes: entryBytes };
        break;
      }
    }

    if (fitted) {
      packedLines.push(...fitted.lines);
      packedEntries.push({
        id: entry.id,
        domain: entry.domain,
        description: entry.description,
        inputSchema: fitted.schema,
      });
      usedBytes += fitted.bytes;
    } else {
      const stub = renderStubEntryLines(entry);
      packedLines.push(...stub.lines);
      packedEntries.push({
        id: entry.id,
        domain: entry.domain,
        description: entry.description,
        inputSchema: stub.stubSchema,
      });
      deferredSchemaToolIds.push(entry.id);
      usedBytes += utf8Bytes(stub.lines);
    }
  }

  if (deferredSchemaToolIds.length > 0) {
    const listText = deferredSchemaToolIds.map((id) => `"${id}"`).join(', ');
    packedLines.push(
      '',
      `> Output budget cap reached. Deferred full parameter definitions for: ${deferredSchemaToolIds.join(', ')}. Call \`discover_tools(toolIds=[${listText}])\` with fewer tools at a time to inspect full fields.`,
    );
  } else {
    packedLines.push(
      '',
      '> Note: Parameter definitions were compacted to stay within the response budget. Call `discover_tools(toolIds=["<tool_id>"])` individually for full nested fields.',
    );
  }

  return {
    lines: packedLines,
    expandedSchemas: packedEntries,
    budgetTrimmed: true,
    deferredSchemaToolIds,
    renderedBytes: utf8Bytes(packedLines),
  };
}
