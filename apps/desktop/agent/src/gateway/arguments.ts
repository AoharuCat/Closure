/**
 * 工具 arguments 容错解析（#32B 起为 kind 盖章点与工具执行路径共用实现；MR-1 起
 * 随派发段收拢进 gateway——单源不二次实现）：直接 JSON.parse 失败 → 感知双引号字符串与
 * 反斜杠转义的顶层 `{ ... }` 括号配对扫描，从末尾起提取最后一个完整合法的顶层 JSON 对象
 * （如 DashScope/Qwen 畸形拼接 `{}{"mode":"search","params":{"k":5}}` 完整保留外层而不截断
 * 为内层 `{"k":5}`）→ 参数被嵌套成 JSON 字符串时解包。彻底失败回 {}。
 * 返回值可能非对象（原始字符串/数字等）——消费方按属性访问自然得 undefined。
 */
function extractLastValidTopLevelJsonObject(raw: string): Record<string, unknown> | undefined {
  const spans: Array<{ start: number; end: number }> = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (depth === 0) {
      if (ch === '{') {
        depth = 1;
        start = i;
        inString = false;
        escaped = false;
      }
      continue;
    }

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      escaped = false;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        spans.push({ start, end: i + 1 });
        start = -1;
      }
    }
  }

  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const span = spans[i]!;
    try {
      const candidate: unknown = JSON.parse(raw.slice(span.start, span.end));
      if (candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)) {
        return candidate as Record<string, unknown>;
      }
    } catch {
      // Try earlier top-level balanced candidate
    }
  }
  return undefined;
}

export function parseToolCallArguments(raw: string): Record<string, unknown> {
  if (typeof raw !== 'string') return {};
  let params: unknown;
  try {
    params = JSON.parse(raw);
  } catch {
    params = extractLastValidTopLevelJsonObject(raw) ?? {};
  }
  if (typeof params === 'string') {
    try {
      params = JSON.parse(params);
    } catch {
      /* 保持原样 */
    }
  }
  return (params ?? {}) as Record<string, unknown>;
}
