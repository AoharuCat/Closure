import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  isGoogleProtocol,
  type GenerationMessage,
  type ModelProtocol,
  type ResolvedModel,
  type TavernDiagnosticEntry,
  type TavernPresetAsset,
  type TavernProjectBinding,
  type TavernRegexScript,
  type TavernRoleArchetype,
  type TavernSceneKey,
  type TextGenerationRequest,
} from '@closure/shared-contracts';
import { assertNoSecretLeakInDto } from '@closure/shell-core/security/strictSecretVault';
import { resolveRoleArchetype } from '../compiler';
import { computeSha256Hex, type AdaptedModelParams, type CompiledPromptMessage } from '../l1';
import type {
  TavernBridgeLaneAdapter,
  TavernBridgeProtocol,
  TavernSandboxScriptSpec,
} from '../sandbox';
import type { TavernAssetStore, TavernDiagnosticRingBuffer } from '../store';
import type { TavernCarrierRuntimeDeps } from './carrierTypes';

export * from './carrierTypes';

export function applyTavernPayloadOverlay(
  body: Record<string, unknown>,
  request: TextGenerationRequest,
  tavernParams: AdaptedModelParams | undefined,
  isGoogle: boolean,
): void {
  const reqRf = (request as Record<string, unknown>).response_format;
  if (!isGoogle && reqRf !== undefined && body.response_format === undefined)
    body.response_format = reqRf;
  if (!tavernParams) return;
  if (isGoogle) {
    const cfg =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : undefined;
    if (!cfg) return;
    for (const delKey of tavernParams.deleteBodyKeys ?? []) delete cfg[delKey];
    for (const [k, v] of Object.entries(tavernParams.params))
      if (k !== 'maxOutputTokens') cfg[k] = v;
    const presetThinking = tavernParams.thinkingParams.thinkingConfig;
    if (presetThinking && typeof presetThinking === 'object' && !Array.isArray(presetThinking)) {
      const existing =
        cfg.thinkingConfig &&
        typeof cfg.thinkingConfig === 'object' &&
        !Array.isArray(cfg.thinkingConfig)
          ? ({ ...(cfg.thinkingConfig as Record<string, unknown>) } as Record<string, unknown>)
          : {};
      const next = presetThinking as Record<string, unknown>;
      // Clear mutually exclusive Google thinking mode field if preset switches between level/budget.
      if ('thinkingLevel' in next) delete existing.thinkingBudget;
      if ('thinkingBudget' in next) delete existing.thinkingLevel;
      cfg.thinkingConfig = { ...existing, ...next };
    }
    return;
  }
  for (const delKey of tavernParams.deleteBodyKeys ?? []) delete body[delKey];
  for (const [k, v] of Object.entries(tavernParams.params)) if (k !== 'max_tokens') body[k] = v;
  for (const [k, v] of Object.entries(tavernParams.thinkingParams)) body[k] = v;
  if (tavernParams.assistantPrefill && Array.isArray(body.messages)) {
    const last = body.messages.at(-1) as { role?: string } | undefined;
    if (last?.role !== 'assistant')
      body.messages.push({ role: 'assistant', content: tavernParams.assistantPrefill });
  }
}

export function toTavernBridgeProtocol(protocol: ModelProtocol): TavernBridgeProtocol | null {
  if (protocol === 'openai-compatible') return 'openai';
  if (protocol === 'anthropic-compatible') return 'anthropic';
  return isGoogleProtocol(protocol) ? 'google' : null;
}

export function inferTavernSceneAndRole(
  request: Pick<TextGenerationRequest, 'taskType' | 'lane'>,
  options?: { scene?: TavernSceneKey; roleId?: string; taskType?: string; lane?: string },
): { readonly scene: TavernSceneKey; readonly role: TavernRoleArchetype } {
  const hint = (options?.roleId ?? request.taskType ?? options?.taskType ?? '').trim();
  const lower = hint.toLowerCase();
  let scene: TavernSceneKey = options?.scene ?? 'leader_chat';
  if (!options?.scene) {
    if (lower.includes('inline')) scene = 'inline_ai_edit';
    else if (lower.includes('draw') || lower.includes('variant')) scene = 'draw_variants';
    else if (lower.includes('batch')) scene = 'batch_write';
    else if (lower.includes('revis')) scene = 'chapter_revision';
    else if (lower.includes('draft') || lower.includes('writer')) scene = 'chapter_draft';
    else if (lower.includes('inquiry') || lower.includes('research') || lower.includes('search'))
      scene = 'deep_inquiry';
    else if ((request.lane ?? options?.lane) === 'background' && lower) scene = 'chapter_draft';
  }
  return {
    scene,
    role:
      (hint ? resolveRoleArchetype(hint) : undefined) ?? resolveRoleArchetype(scene) ?? 'leader',
  };
}

export const msgText = (content: GenerationMessage['content']): string =>
  typeof content === 'string'
    ? content
    : content
        .map((p) => (p.type === 'text' ? p.text : ''))
        .filter(Boolean)
        .join('\n');

export const safeTry = <T>(fn: () => T): T | null => {
  try {
    return fn();
  } catch {
    return null;
  }
};

export const collectSecrets = (resolved: ResolvedModel): string[] => [
  ...(resolved.apiKey.trim().length >= 4 ? [resolved.apiKey.trim()] : []),
  ...Object.values(resolved.customHeaders ?? {})
    .filter((v): v is string => typeof v === 'string' && v.trim().length >= 4)
    .map((v) => v.trim()),
];

export function pushSafeDiagnostic(
  ring: TavernDiagnosticRingBuffer,
  knownSecrets: readonly string[],
  entry: Omit<TavernDiagnosticEntry, 'id' | 'timestamp'>,
): void {
  const payload: TavernDiagnosticEntry = {
    ...entry,
    id: `diag_${randomUUID()}`,
    timestamp: new Date().toISOString(),
  };
  try {
    assertNoSecretLeakInDto(payload, { knownSecrets });
    ring.push(payload);
  } catch {
    ring.push({
      id: payload.id,
      timestamp: payload.timestamp,
      ...(payload.projectId ? { projectId: payload.projectId } : {}),
      level: 'warn',
      stage: payload.stage,
      message: '[redacted-diagnostic]',
    });
  }
}

export function readWritingRulesDigest(projectPath?: string): { sha256: string; summary: string } {
  if (typeof projectPath === 'string' && projectPath.trim().length > 0) {
    const p = path.join(path.resolve(projectPath), 'settings', 'writing-rules.json');
    const raw = existsSync(p) ? safeTry(() => readFileSync(p, 'utf-8')) : null;
    if (raw !== null) return { sha256: computeSha256Hex(raw), summary: raw.slice(0, 1200) };
  }
  return { sha256: computeSha256Hex('default-writing-rules-v1'), summary: '' };
}

export function compiledToGenerationMessages(
  compiled: readonly CompiledPromptMessage[],
  original: readonly GenerationMessage[],
): GenerationMessage[] {
  const origImages = original.filter(
    (m): m is Extract<GenerationMessage, { role: 'user' }> =>
      m.role === 'user' && Array.isArray(m.content),
  );
  let imgIdx = 0;
  const out: GenerationMessage[] = [];
  for (const msg of compiled) {
    if (msg.role === 'system') out.push({ role: 'system', content: msg.content });
    else if (msg.role === 'tool')
      out.push({ role: 'tool', toolCallId: msg.tool_call_id ?? '', content: msg.content });
    else if (msg.role === 'assistant') {
      const calls = Array.isArray(msg.tool_calls)
        ? (msg.tool_calls as Array<{ id?: string; name?: string; arguments?: string }>).map(
            (c) => ({
              id: String(c.id ?? ''),
              name: String(c.name ?? ''),
              arguments: String(c.arguments ?? '{}'),
            }),
          )
        : undefined;
      out.push({
        role: 'assistant',
        content: msg.content,
        ...(calls?.length ? { toolCalls: calls } : {}),
      });
    } else {
      const media = origImages[imgIdx];
      if (
        media &&
        Array.isArray(media.content) &&
        media.content.some((p) => p.type === 'image') &&
        msg.sourceIds.some((id) => id.startsWith('chatHistory:'))
      ) {
        imgIdx += 1;
        out.push({
          role: 'user',
          content: [
            { type: 'text', text: msg.content },
            ...media.content.filter((p) => p.type === 'image'),
          ],
        });
      } else out.push({ role: 'user', content: msg.content });
    }
  }
  return out.length > 0 ? out : [...original];
}

export function collectRegexScripts(
  store: TavernAssetStore,
  binding: TavernProjectBinding,
  preset: TavernPresetAsset | null,
): TavernRegexScript[] {
  const presetRegexSetId = preset ? `regex-${preset.id}` : null;
  const embeddedSet = presetRegexSetId ? safeTry(() => store.getRegexSet(presetRegexSetId)) : null;
  const rawList: TavernRegexScript[] = [
    ...(embeddedSet?.scripts ?? preset?.embeddedRegexScripts ?? []),
  ];
  const seen = new Set(rawList.map((r) => r.id));
  for (const setId of binding.enabledRegexIds) {
    if (setId === presetRegexSetId) continue;
    for (const s of safeTry(() => store.getRegexSet(setId))?.scripts ?? [])
      if (!seen.has(s.id)) {
        seen.add(s.id);
        rawList.push(s);
      }
  }
  const overrides = binding.regexDisabledOverrides;
  if (!overrides || Object.keys(overrides).length === 0) return rawList;
  return rawList.map((script) =>
    Object.prototype.hasOwnProperty.call(overrides, script.id)
      ? { ...script, disabled: Boolean(overrides[script.id]) }
      : script,
  );
}

function buildLiveOaiSettingsSnapshot(
  preset: TavernPresetAsset | null,
  binding: TavernProjectBinding,
): Record<string, unknown> {
  if (!preset) return {};
  const promptOverrides = binding.promptEnabledOverrides ?? {};
  const prompts = preset.prompts.map((p) =>
    Object.prototype.hasOwnProperty.call(promptOverrides, p.identifier)
      ? { ...p, enabled: Boolean(promptOverrides[p.identifier]) }
      : { ...p },
  );
  const promptOrder = preset.prompt_order.map((g) => ({
    ...g,
    order: g.order.map((item) =>
      Object.prototype.hasOwnProperty.call(promptOverrides, item.identifier)
        ? { ...item, enabled: Boolean(promptOverrides[item.identifier]) }
        : { ...item },
    ),
  }));
  return {
    ...preset.sampling,
    name: preset.name,
    prompts,
    prompt_order: promptOrder,
  };
}

export async function resolveActiveLanes(
  projectId: string,
  projectPath: string,
  binding: TavernProjectBinding,
  store: TavernAssetStore,
  deps: TavernCarrierRuntimeDeps,
  contextSnapshot?: {
    preset?: TavernPresetAsset | null;
    requestMessages?: readonly GenerationMessage[];
  },
): Promise<readonly TavernBridgeLaneAdapter[]> {
  if (deps.bridgeLanes) return deps.bridgeLanes;
  if (binding.enabledScriptIds.length === 0) return [];
  const manager =
    deps.sandboxManager !== undefined
      ? deps.sandboxManager
      : await import('../../../ipc/tavernCompatIpc')
          .then((m) => m.getActiveTavernCompatRuntime()?.sandboxManager ?? null)
          .catch(() => null);
  if (!manager) return [];
  const specs: TavernSandboxScriptSpec[] = [];
  const initialStorage: Record<string, Record<string, string>> = {};
  for (const scriptId of binding.enabledScriptIds) {
    const asset = safeTry(() => store.getScript(scriptId));
    if (!asset || !store.hasScriptDisclaimer({ scriptId: asset.id, sha256: asset.sha256 }))
      continue;
    specs.push({
      scriptId: asset.id,
      name: asset.name,
      code: asset.content,
      enabled: true,
      ...(asset.button?.enabled ? { buttons: asset.button.buttons } : {}),
    });
    initialStorage[asset.id] =
      safeTry(() => store.readProjectScriptStorage(projectId, asset.id)) ?? {};
  }
  if (specs.length === 0) return [];
  const activePreset =
    contextSnapshot?.preset !== undefined
      ? contextSnapshot.preset
      : binding.activePresetId
        ? safeTry(() => store.getPreset(binding.activePresetId!))
        : null;
  const sanitizedChat = (contextSnapshot?.requestMessages ?? [])
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => ({
      is_user: m.role === 'user',
      role: m.role,
      mes: msgText(m.content),
    }));
  await manager.syncProjectScripts({
    projectId,
    projectDir: projectPath,
    scripts: specs,
    isolatedScriptIds: binding.isolatedScriptIds,
    initialStorage,
    initialContext: {
      chat: sanitizedChat,
      chatMetadata: binding.macroVarOverrides
        ? { variables: { ...binding.macroVarOverrides } }
        : {},
      chatCompletionSettings: buildLiveOaiSettingsSnapshot(activePreset, binding),
      isGenerating: true,
    },
  });
  return manager.getOrderedBridgeLanes(projectId);
}

/** Extract L2 chat array safely from OpenAI/Anthropic/Google wire body without flattening tool/media/signature blocks. */
export function extractL2ChatMessagesFromWireBody(
  protocol: TavernBridgeProtocol,
  endpointVariant: 'chat_completions' | 'responses',
  rawBody: Record<string, unknown>,
): Array<Record<string, unknown>> | undefined {
  if (protocol === 'openai') {
    const arr =
      endpointVariant === 'responses' && Array.isArray(rawBody.input)
        ? rawBody.input
        : rawBody.messages;
    return Array.isArray(arr) &&
      arr.every((m) => m !== null && typeof m === 'object' && !Array.isArray(m))
      ? (arr as Array<Record<string, unknown>>)
      : undefined;
  }
  const out: Array<Record<string, unknown>> = [];
  if (protocol === 'anthropic') {
    if (!Array.isArray(rawBody.messages)) return undefined;
    if (typeof rawBody.system === 'string' && rawBody.system.trim())
      out.push({ role: 'system', content: rawBody.system });
    else if (Array.isArray(rawBody.system)) {
      const parts: string[] = [];
      for (const b of rawBody.system) {
        if (!b || typeof b !== 'object' || (b as { type?: unknown }).type !== 'text')
          return undefined;
        parts.push(String((b as { text?: unknown }).text ?? ''));
      }
      if (parts.join('\n\n').trim()) out.push({ role: 'system', content: parts.join('\n\n') });
    }
    for (const m of rawBody.messages) {
      if (!m || typeof m !== 'object' || Array.isArray(m)) return undefined;
      const rec = m as Record<string, unknown>;
      const role = rec.role === 'assistant' ? 'assistant' : 'user';
      if (typeof rec.content === 'string') out.push({ role, content: rec.content });
      else if (Array.isArray(rec.content)) {
        const parts: string[] = [];
        for (const b of rec.content) {
          if (!b || typeof b !== 'object' || (b as { type?: unknown }).type !== 'text')
            return undefined;
          parts.push(String((b as { text?: unknown }).text ?? ''));
        }
        out.push({ role, content: parts.join('') });
      } else return undefined;
    }
    return out;
  }
  if (!Array.isArray(rawBody.contents)) return undefined;
  const extractTextParts = (parts: unknown): string | null => {
    if (!Array.isArray(parts)) return null;
    const texts: string[] = [];
    for (const p of parts) {
      if (!p || typeof p !== 'object') return null;
      if (typeof (p as { text?: unknown }).text === 'string') {
        texts.push((p as { text: string }).text);
      }
    }
    return texts.join('');
  };
  const sysInstr = rawBody.systemInstruction as { parts?: unknown } | undefined;
  if (sysInstr && typeof sysInstr === 'object' && sysInstr.parts !== undefined) {
    const sysText = extractTextParts(sysInstr.parts);
    if (sysText === null) return undefined;
    if (sysText.trim()) out.push({ role: 'system', content: sysText });
  }
  for (const item of rawBody.contents) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
    const rec = item as { role?: unknown; parts?: unknown };
    const text = extractTextParts(rec.parts);
    if (text === null) return undefined;
    out.push({ role: rec.role === 'model' ? 'assistant' : 'user', content: text });
  }
  return out;
}

const AGY_REFUSAL_TRIGGER_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: '[Reset Role]', re: /\[\s*reset\s+role\s*\]/gi },
  {
    label: 'Two models take turns to respond.',
    re: /two\s+models\s+take\s+turns\s+to\s+respond\.?/gi,
  },
];

/**
 * Soft-sanitizes known AGY `Model unavailable` trigger markers on the compiled copy ONLY
 * (never mutating the stored preset original) and extracts static system persona overlay.
 */
export function sanitizeCompiledMessagesForAgy(
  messages: readonly CompiledPromptMessage[],
  sanitizeEnabled: boolean,
): {
  messages: CompiledPromptMessage[];
  sanitizedMarkers: string[];
  staticPersonaOverlay?: string;
} {
  const sanitizedMarkers = new Set<string>();
  const nextMessages: CompiledPromptMessage[] = [];
  const staticSysParts: string[] = [];

  for (const msg of messages) {
    let content = msg.content;
    if (sanitizeEnabled && content) {
      for (const { label, re } of AGY_REFUSAL_TRIGGER_PATTERNS) {
        re.lastIndex = 0;
        if (re.test(content)) {
          sanitizedMarkers.add(label);
          re.lastIndex = 0;
          content = content
            .replace(re, '')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        }
      }
    }
    if (!content && msg.role === 'system') continue;
    nextMessages.push(content === msg.content ? msg : { ...msg, content });
    if (msg.role === 'system' && msg.cacheZone === 'static_prefix' && content) {
      staticSysParts.push(content);
    }
  }

  const staticPersonaOverlay = staticSysParts.length > 0 ? staticSysParts.join('\n\n') : undefined;
  return {
    messages: nextMessages,
    sanitizedMarkers: [...sanitizedMarkers],
    ...(staticPersonaOverlay ? { staticPersonaOverlay } : {}),
  };
}

/** Return a shallow-cloned AssistantMessage whose text block reflects post-processed AI_OUTPUT text. */
export function cloneAssistantMessageWithUpdatedText(
  msg: AssistantMessage,
  nextText: string,
): AssistantMessage {
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  const nextContent: AssistantMessage['content'] = [];
  let replaced = false;
  for (const block of blocks) {
    if (block.type === 'text') {
      if (!replaced) {
        nextContent.push({ type: 'text', text: nextText });
        replaced = true;
      }
    } else {
      nextContent.push(block);
    }
  }
  if (!replaced) nextContent.push({ type: 'text', text: nextText });
  return { ...msg, content: nextContent };
}
