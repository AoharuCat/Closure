import { record } from './usage';

export class PlanProtocolError extends Error {
  readonly retryable = false;
  constructor(
    readonly code:
      | 'unsupported-payload'
      | 'foreign-history'
      | 'unsettled-history'
      | 'invalid-tool'
      | 'server-output-cap-unsupported'
      | 'structured-output-unsupported'
      | 'stale-lease'
      | 'invalid-terminal',
  ) {
    super(`ChatGPT plan: ${code}`);
    this.name = 'PlanProtocolError';
  }
}

function requireRecord(value: unknown): Record<string, unknown> {
  const row = record(value);
  if (!row) throw new PlanProtocolError('unsupported-payload');
  return row;
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new PlanProtocolError('unsupported-payload');
  return value;
}

function content(value: unknown, assistant = false): unknown {
  if (typeof value === 'string' && !assistant) return value;
  if (!Array.isArray(value)) throw new PlanProtocolError('unsupported-payload');
  return value.map((part) => {
    const row = requireRecord(part);
    if (row.type === (assistant ? 'output_text' : 'input_text'))
      return { type: row.type, text: text(row.text) };
    if (
      !assistant &&
      row.type === 'input_image' &&
      typeof row.image_url === 'string' &&
      /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(row.image_url)
    ) {
      return { type: 'input_image', image_url: row.image_url, detail: 'auto' };
    }
    throw new PlanProtocolError('unsupported-payload');
  });
}

function inputItem(value: unknown, namespace: string): Record<string, unknown> {
  const row = requireRecord(value);
  if (row.type === 'reasoning') {
    if (!Array.isArray(row.summary)) throw new PlanProtocolError('unsupported-payload');
    return {
      type: 'reasoning',
      id: text(row.id),
      summary: row.summary.map((part) => {
        const summary = requireRecord(part);
        if (summary.type !== 'summary_text') throw new PlanProtocolError('unsupported-payload');
        return { type: 'summary_text', text: text(summary.text) };
      }),
      ...(row.encrypted_content !== undefined
        ? { encrypted_content: text(row.encrypted_content) }
        : {}),
    };
  }
  if (row.type === 'function_call' || row.type === 'custom_tool_call') {
    if (row.namespace !== namespace) throw new PlanProtocolError('foreign-history');
    return {
      type: row.type,
      call_id: text(row.call_id),
      name: text(row.name),
      namespace,
      ...(row.id !== undefined ? { id: text(row.id) } : {}),
      ...(row.type === 'function_call'
        ? { arguments: text(row.arguments) }
        : { input: text(row.input) }),
    };
  }
  if (row.type === 'function_call_output' || row.type === 'custom_tool_call_output') {
    return { type: row.type, call_id: text(row.call_id), output: content(row.output) };
  }
  if (
    (row.type === undefined || row.type === 'message') &&
    ['user', 'developer', 'system', 'assistant'].includes(String(row.role))
  ) {
    const assistant = row.role === 'assistant';
    if (row.phase !== undefined && row.phase !== 'commentary' && row.phase !== 'final_answer') {
      throw new PlanProtocolError('unsupported-payload');
    }
    return {
      ...(assistant ? { type: 'message' } : {}),
      role: row.role === 'system' ? 'developer' : row.role,
      content: content(row.content, assistant),
      ...(assistant && row.id !== undefined ? { id: text(row.id) } : {}),
      ...(assistant && row.phase !== undefined ? { phase: row.phase } : {}),
    };
  }
  throw new PlanProtocolError('unsupported-payload');
}

/** New object, never a merge with arbitrary provider defaults/extraBody. Used after Pi buildParams. */
export function buildPlanPayload(
  value: unknown,
  modelId: string,
  namespace: string,
): Record<string, unknown> {
  const source = requireRecord(value);
  if (!Array.isArray(source.input)) throw new PlanProtocolError('unsupported-payload');
  const result: Record<string, unknown> = {
    model: modelId,
    input: source.input.map((item) => inputItem(item, namespace)),
    store: false,
    stream: true,
  };
  if (source.instructions !== undefined) result.instructions = text(source.instructions);
  if (source.tools !== undefined) {
    if (!Array.isArray(source.tools)) throw new PlanProtocolError('invalid-tool');
    const names = new Set<string>();
    const tools = source.tools.map((value) => {
      const tool = requireRecord(value);
      const name = text(tool.name);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || names.has(name))
        throw new PlanProtocolError('invalid-tool');
      names.add(name);
      const common = { type: tool.type, name, description: text(tool.description) };
      if (tool.type === 'function') {
        return {
          ...common,
          parameters: requireRecord(tool.parameters),
          ...(typeof tool.strict === 'boolean' ? { strict: tool.strict } : {}),
        };
      }
      if (tool.type === 'custom') {
        const format = requireRecord(tool.format);
        if (format.type !== 'grammar' || (format.syntax !== 'lark' && format.syntax !== 'regex'))
          throw new PlanProtocolError('invalid-tool');
        return {
          ...common,
          format: { type: 'grammar', syntax: format.syntax, definition: text(format.definition) },
        };
      }
      throw new PlanProtocolError('invalid-tool');
    });
    if (tools.length)
      result.tools = [
        { type: 'namespace', name: namespace, description: 'Host-authorized local tools', tools },
      ];
  }
  if (source.reasoning !== undefined) {
    const reasoning = requireRecord(source.reasoning);
    if (
      reasoning.effort !== undefined &&
      !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(
        String(reasoning.effort),
      )
    ) {
      throw new PlanProtocolError('unsupported-payload');
    }
    if (
      reasoning.summary !== undefined &&
      !['auto', 'concise', 'detailed'].includes(String(reasoning.summary))
    )
      throw new PlanProtocolError('unsupported-payload');
    result.reasoning = {
      ...(reasoning.effort !== undefined ? { effort: reasoning.effort } : {}),
      ...(reasoning.summary !== undefined ? { summary: reasoning.summary } : {}),
    };
  }
  if (Array.isArray(source.include) && source.include.includes('reasoning.encrypted_content'))
    result.include = ['reasoning.encrypted_content'];
  return result;
}
