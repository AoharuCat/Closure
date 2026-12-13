import { toPlainRecord, type GenerationUsage } from '@closure/shared-contracts';

const fields = [
  'promptTokens',
  'completionTokens',
  'totalTokens',
  'thinkingTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
] as const;
export function record(value: unknown): Record<string, unknown> {
  return toPlainRecord(value);
}
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
export function normalizeClaudeUsage(
  value: unknown,
  provisional = false,
): GenerationUsage | undefined {
  const raw = record(value);
  const input = count(raw.input_tokens ?? raw.inputTokens);
  const read = count(raw.cache_read_input_tokens ?? raw.cacheReadInputTokens);
  const write = count(raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens);
  const output = provisional ? undefined : count(raw.output_tokens ?? raw.outputTokens);
  const thinking = provisional
    ? undefined
    : count(record(raw.output_tokens_details).thinking_tokens);
  const prompt = input === undefined ? undefined : input + (read ?? 0) + (write ?? 0);
  const usage: GenerationUsage = {
    ...(prompt === undefined ? {} : { promptTokens: prompt }),
    ...(output === undefined ? {} : { completionTokens: output }),
    ...(read === undefined ? {} : { cacheReadTokens: read }),
    ...(write === undefined ? {} : { cacheWriteTokens: write }),
    ...(thinking === undefined ? {} : { thinkingTokens: thinking }),
    ...(prompt === undefined || output === undefined ? {} : { totalTokens: prompt + output }),
  };
  return Object.keys(usage).length ? usage : undefined;
}
function maximum(a: GenerationUsage, b: GenerationUsage): GenerationUsage {
  const out: GenerationUsage = { ...a };
  for (const field of fields)
    if (b[field] !== undefined) out[field] = Math.max(a[field] ?? 0, b[field]!);
  if (out.promptTokens !== undefined && out.completionTokens !== undefined)
    out.totalTokens = out.promptTokens + out.completionTokens;
  return out;
}
function sum(values: readonly GenerationUsage[]): GenerationUsage {
  const out: GenerationUsage = {};
  for (const value of values)
    for (const field of fields)
      if (value[field] !== undefined) out[field] = (out[field] ?? 0) + value[field]!;
  if (out.promptTokens !== undefined && out.completionTokens !== undefined)
    out.totalTokens = out.promptTokens + out.completionTokens;
  return out;
}

/** New query, one input, no SDK resume: cumulative modelUsage has a known empty baseline. */
export class ClaudeInvocationUsage {
  private responses = new Map<string, GenerationUsage>();
  private terminal: GenerationUsage = {};
  private published: GenerationUsage = {};
  observeResponse(id: string, raw: unknown, provisional: boolean): GenerationUsage | undefined {
    const usage = normalizeClaudeUsage(raw, provisional);
    if (usage) this.responses.set(id, maximum(this.responses.get(id) ?? {}, usage));
    return this.snapshot();
  }
  observeResult(raw: unknown, modelUsage: unknown): GenerationUsage | undefined {
    const usage = normalizeClaudeUsage(raw);
    if (usage) this.terminal = maximum(this.terminal, usage);
    const models = Object.values(record(modelUsage))
      .map((item) => normalizeClaudeUsage(item))
      .filter((item): item is GenerationUsage => item !== undefined);
    if (models.length) this.terminal = maximum(this.terminal, sum(models));
    return this.snapshot();
  }
  resultIsComplete(raw: unknown, modelUsage: unknown): boolean {
    const rows = Object.values(record(modelUsage));
    const complete = (value: unknown) => {
      const row = record(value);
      return [
        row.input_tokens ?? row.inputTokens,
        row.output_tokens ?? row.outputTokens,
        row.cache_read_input_tokens ?? row.cacheReadInputTokens,
        row.cache_creation_input_tokens ?? row.cacheCreationInputTokens,
      ].every((value) => count(value) !== undefined);
    };
    if (!complete(raw) || !rows.length || !rows.every(complete)) return false;
    const aggregate = sum(rows.map((value) => normalizeClaudeUsage(value)!));
    return (
      aggregate.totalTokens !== undefined && aggregate.totalTokens === this.snapshot()?.totalTokens
    );
  }
  snapshot(): GenerationUsage | undefined {
    this.published = maximum(
      this.published,
      maximum(sum([...this.responses.values()]), this.terminal),
    );
    return Object.keys(this.published).length ? { ...this.published } : undefined;
  }
}
