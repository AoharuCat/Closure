/**
 * Lossless Anthropic `/v1/messages` <-> SillyTavern `/api/backends/chat-completions/generate`
 * (`chat_completion_source: 'claude'`) envelope bridge.
 *
 * Allows standard ST transport plugins (which match `CHAT_ENDPOINT` on
 * `/api/backends/chat-completions/generate`) to intercept, sanitize, and augment
 * Anthropic requests without losing Anthropic `system` `cache_control` breakpoints
 * or non-text content blocks.
 */

const ST_ENVELOPE_ONLY_KEYS = new Set([
  'chat_completion_source',
  'custom_api_format',
  'reverse_proxy',
  'proxy_password',
  'custom_url',
  'claude_use_sysprompt',
  'use_makersuite_sysprompt',
]);

function extractAnthropicTextBlocks(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw)) return '';
  return raw
    .map((b) =>
      b && typeof b === 'object' && (b as { type?: unknown }).type === 'text'
        ? String((b as { text?: unknown }).text ?? '')
        : '',
    )
    .filter(Boolean)
    .join('\n\n');
}

function convertAnthropicContentToSt(content: unknown): unknown {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const allPlainText = content.every(
    (b) =>
      b &&
      typeof b === 'object' &&
      (b as { type?: unknown }).type === 'text' &&
      !('cache_control' in (b as Record<string, unknown>)),
  );
  if (allPlainText) {
    return content.map((b) => String((b as { text?: unknown }).text ?? '')).join('');
  }
  return content;
}

function convertStContentToAnthropic(content: unknown): unknown {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');
  const out: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const rec = part as Record<string, unknown>;
    const cacheOpt = rec.cache_control !== undefined ? { cache_control: rec.cache_control } : {};
    if (rec.type === 'text') {
      out.push({ type: 'text', text: String(rec.text ?? ''), ...cacheOpt });
    } else if (rec.type === 'image_url') {
      const urlObj = rec.image_url as { url?: unknown } | string | undefined;
      const urlStr = typeof urlObj === 'string' ? urlObj : String(urlObj?.url ?? '');
      const dataMatch = /^data:([^;]+);base64,(.+)$/i.exec(urlStr);
      if (dataMatch && dataMatch[1] && dataMatch[2]) {
        out.push({
          type: 'image',
          source: { type: 'base64', media_type: dataMatch[1], data: dataMatch[2] },
          ...cacheOpt,
        });
      }
    } else {
      out.push(rec);
    }
  }
  return out.length > 0 ? out : '';
}

function convertStToolsToAnthropic(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools;
  return tools.map((tool) => {
    if (!tool || typeof tool !== 'object') return tool;
    const rec = tool as Record<string, unknown>;
    if (rec.type === 'function' && rec.function && typeof rec.function === 'object') {
      const fn = rec.function as Record<string, unknown>;
      return {
        name: String(fn.name ?? ''),
        ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
        input_schema:
          fn.parameters && typeof fn.parameters === 'object'
            ? fn.parameters
            : { type: 'object', properties: {} },
      };
    }
    return rec;
  });
}

function convertStToolChoiceToAnthropic(toolChoice: unknown): unknown {
  if (!toolChoice || typeof toolChoice !== 'object') {
    if (toolChoice === 'auto') return { type: 'auto' };
    if (toolChoice === 'required') return { type: 'any' };
    if (toolChoice === 'none') return { type: 'none' };
    return toolChoice;
  }
  const rec = toolChoice as Record<string, unknown>;
  if (rec.type === 'function' && rec.function && typeof rec.function === 'object') {
    const fn = rec.function as Record<string, unknown>;
    if (typeof fn.name === 'string' && fn.name) {
      return { type: 'tool', name: fn.name };
    }
  }
  return toolChoice;
}

/**
 * Updates Anthropic `system` field while preserving original `system[]` block structure
 * and `cache_control` breakpoints whenever the original body used cached system blocks.
 */
export function mergeAnthropicSystemWithCachePreserved(
  originalSystem: unknown,
  nextSystemTexts: readonly string[],
): unknown {
  const nonEmpty = nextSystemTexts.filter((s) => s.trim().length > 0);
  if (nonEmpty.length === 0) return undefined;

  if (Array.isArray(originalSystem) && originalSystem.length > 0) {
    const textBlockIndices: number[] = [];
    const cloned = originalSystem.map((blk, idx) => {
      if (blk && typeof blk === 'object' && (blk as { type?: unknown }).type === 'text') {
        textBlockIndices.push(idx);
        return { ...(blk as Record<string, unknown>) };
      }
      return blk;
    });

    if (textBlockIndices.length === nonEmpty.length) {
      for (let i = 0; i < nonEmpty.length; i += 1) {
        (cloned[textBlockIndices[i]!] as Record<string, unknown>).text = nonEmpty[i]!;
      }
      return cloned;
    }

    if (textBlockIndices.length > 0) {
      // Preserve cache_control on original block slots: map leading system chunks into existing
      // slots and append any extra plugin-added system chunks as trailing text blocks.
      const out: unknown[] = [];
      if (nonEmpty.length < textBlockIndices.length) {
        // Consolidated into fewer text chunks: preserve all non-text blocks in place and keep last cached block's cache_control.
        const lastCached = [...cloned]
          .reverse()
          .find(
            (b) => b && typeof b === 'object' && 'cache_control' in (b as Record<string, unknown>),
          ) as Record<string, unknown> | undefined;
        let textCursor = 0;
        for (let i = 0; i < cloned.length; i += 1) {
          const slotPos = textBlockIndices.indexOf(i);
          if (slotPos === -1) {
            out.push(cloned[i]);
            continue;
          }
          if (textCursor < nonEmpty.length) {
            const isLastText = textCursor === nonEmpty.length - 1;
            const origRec = cloned[i] as Record<string, unknown>;
            const nextBlock: Record<string, unknown> = {
              ...origRec,
              type: 'text',
              text: nonEmpty[textCursor]!,
            };
            if (isLastText && !nextBlock.cache_control && lastCached?.cache_control) {
              nextBlock.cache_control = lastCached.cache_control;
            }
            out.push(nextBlock);
            textCursor += 1;
          }
        }
        return out;
      }

      for (let i = 0; i < cloned.length; i += 1) {
        const slotPos = textBlockIndices.indexOf(i);
        if (slotPos >= 0) {
          (cloned[i] as Record<string, unknown>).text = nonEmpty[slotPos]!;
        }
        out.push(cloned[i]);
      }
      for (let i = textBlockIndices.length; i < nonEmpty.length; i += 1) {
        out.push({ type: 'text', text: nonEmpty[i]! });
      }
      return out;
    }
  }

  return nonEmpty.join('\n\n');
}

/**
 * Converts an Anthropic `/v1/messages` request body into a standard SillyTavern
 * `/api/backends/chat-completions/generate` envelope (`chat_completion_source: 'claude'`).
 */
export function toAnthropicStEnvelopeBody(
  anthropicBody: Record<string, unknown>,
): Record<string, unknown> {
  const stMessages: Array<Record<string, unknown>> = [];

  if (typeof anthropicBody.system === 'string' && anthropicBody.system.trim()) {
    stMessages.push({ role: 'system', content: anthropicBody.system });
  } else if (Array.isArray(anthropicBody.system)) {
    for (const blk of anthropicBody.system) {
      if (blk && typeof blk === 'object' && (blk as { type?: unknown }).type === 'text') {
        const txt = String((blk as { text?: unknown }).text ?? '');
        if (txt.trim()) stMessages.push({ role: 'system', content: txt });
      }
    }
  }

  const rawMessages = Array.isArray(anthropicBody.messages) ? anthropicBody.messages : [];
  for (const m of rawMessages) {
    if (!m || typeof m !== 'object') continue;
    const rec = m as Record<string, unknown>;
    stMessages.push({
      ...rec,
      role: rec.role === 'assistant' ? 'assistant' : 'user',
      content: convertAnthropicContentToSt(rec.content),
    });
  }

  const envelope: Record<string, unknown> = {
    ...anthropicBody,
    chat_completion_source: 'claude',
    messages: stMessages,
  };
  delete envelope.system;
  return envelope;
}

/**
 * Losslessly restores an Anthropic `/v1/messages` Wire Body from a sandbox-transformed
 * ST envelope body, preserving original `system` `cache_control` breakpoints and
 * mapping any plugin-injected tools/images/messages cleanly to Anthropic native schema.
 */
export function restoreAnthropicWireBodyFromStEnvelope(
  sandboxEnvelope: Record<string, unknown>,
  originalAnthropicBody: Record<string, unknown>,
): Record<string, unknown> {
  const restored: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(sandboxEnvelope)) {
    if (ST_ENVELOPE_ONLY_KEYS.has(k)) continue;
    restored[k] = v;
  }

  const rawMessages = Array.isArray(sandboxEnvelope.messages) ? sandboxEnvelope.messages : [];
  const systemTexts: string[] = [];
  const anthropicMessages: Array<Record<string, unknown>> = [];

  if (sandboxEnvelope.system !== undefined) {
    const extraSys = extractAnthropicTextBlocks(sandboxEnvelope.system);
    if (extraSys.trim()) systemTexts.push(extraSys);
  }

  for (const m of rawMessages) {
    if (!m || typeof m !== 'object') continue;
    const rec = m as Record<string, unknown>;
    const role = typeof rec.role === 'string' ? rec.role : 'user';
    if (role === 'system') {
      const txt = extractAnthropicTextBlocks(rec.content);
      if (txt.trim()) systemTexts.push(txt);
    } else {
      anthropicMessages.push({
        role: role === 'assistant' ? 'assistant' : 'user',
        content: convertStContentToAnthropic(rec.content),
      });
    }
  }

  const mergedSystem = mergeAnthropicSystemWithCachePreserved(
    originalAnthropicBody.system,
    systemTexts,
  );
  if (mergedSystem !== undefined) {
    restored.system = mergedSystem;
  } else {
    delete restored.system;
  }

  restored.messages = anthropicMessages;

  if (restored.tools !== undefined) {
    restored.tools = convertStToolsToAnthropic(restored.tools);
  }
  if (restored.tool_choice !== undefined) {
    restored.tool_choice = convertStToolChoiceToAnthropic(restored.tool_choice);
  }

  return restored;
}
