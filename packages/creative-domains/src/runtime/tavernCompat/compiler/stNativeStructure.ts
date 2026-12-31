import type {
  TavernPresetAsset,
  TavernPresetPromptEntry,
  TavernPromptSmartAnnotation,
} from '@closure/shared-contracts';
import {
  BROKEN_EXTENSION_RE,
  BUILTIN_ST_MARKERS,
  COMMENT_ONLY_MACRO_RE,
  PURE_SEPARATOR_RE,
  hasExplicitFrontendCodeWidget,
  isPureEmptyXmlShellContent,
} from './heuristicPatterns';

/** Canonical SillyTavern built-in `system_prompt: true` base slots (non-marker). */
export const ST_NATIVE_SYSTEM_SLOT_IDS: ReadonlySet<string> = new Set([
  'main',
  'nsfw',
  'enhanceDefinitions',
  'jailbreak',
]);

/** Exact canonical ST base-slot alias names (case-insensitive trimmed match) for short framing headers. */
export const ST_NATIVE_SYSTEM_SLOT_ALIAS_NAMES: ReadonlySet<string> = new Set([
  'main prompt',
  'nsfw prompt',
  'enhance definitions',
  'auxiliary prompt',
  'post-history instructions',
]);

const MAX_PAIRED_XML_BOUNDARY_CHARS = 240;
const MAX_CHAT_HISTORY_ANCHOR_CHARS = 160;
const MAX_UNPAIRED_XML_SHELL_RESIDUAL_CHARS = 40;
const MAX_CUSTOM_ST_SLOT_HEADER_CHARS = 120;

const STRIP_MACRO_COMMENT_RE = /\{\{\/\/(?:(?!\}\})[\s\S])*?\}\}/g;
const STRIP_HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const PURE_SYMBOL_NAME_RE = /^[^\p{L}\p{N}]+$/u;
const XML_TAG_TITLE_RE = /^\s*(?:<\/?[A-Za-z][A-Za-z0-9_.:-]*(?:\s+[^<>]*)?\/?>\s*)+$/;
const XML_TAG_TOKEN_RE = /<\/?[A-Za-z][A-Za-z0-9_.:-]*(?:\s+[^<>]*)?\/?>/g;
const OPEN_TAG_ATTR_PATTERN = '(?:\\s+(?:[^<>]*[^/<>\\s])?\\s*)?';
const LEADING_OPEN_TAG_RE = new RegExp(`^<([A-Za-z][A-Za-z0-9_.:-]*)${OPEN_TAG_ATTR_PATTERN}>`);
const TRAILING_OPEN_TAG_RE = new RegExp(`<([A-Za-z][A-Za-z0-9_.:-]*)${OPEN_TAG_ATTR_PATTERN}>$`);
const LEADING_CLOSE_TAG_RE = /^<\/([A-Za-z][A-Za-z0-9_.:-]*)\s*>/;
const TRAILING_CLOSE_TAG_RE = /<\/([A-Za-z][A-Za-z0-9_.:-]*)\s*>$/;

const HTML_WIDGET_OR_VOID_TAGS: ReadonlySet<string> = new Set([
  'a',
  'area',
  'base',
  'body',
  'br',
  'canvas',
  'col',
  'div',
  'embed',
  'head',
  'hr',
  'html',
  'iframe',
  'img',
  'input',
  'li',
  'link',
  'meta',
  'p',
  'script',
  'source',
  'span',
  'style',
  'table',
  'td',
  'tr',
  'track',
  'ul',
  'wbr',
]);

const DISABLED_DOC_TITLE_RE =
  /(?:使用介绍|使用说明|预设说明|预设介绍|作者说明|作者声明|作者信息|作者的话|注意事项|免责|版权|更新日志|\btips\b|\breadme\b|\bchangelog\b|以下开关|二选一|分割线|分隔线|目录|占位符|版本说明|配置说明|教程|placeholder|divider|separator)/i;

const DISABLED_DOC_BODY_RE =
  /(?:作者[:：]|严禁用于商业|禁止未经作者允许|免费分享|\bdiscord\b|\brentry\b|本预设由|仅供说明|不会发送给模型|请勿开启|更新日志|版本号[:：])/i;

export interface StOrderedEntryContext {
  readonly entry: TavernPresetPromptEntry;
  readonly orderIndex: number;
  readonly inPromptOrder: boolean;
  readonly orderEnabled: boolean;
}

export interface StNativeStructureAnalysis {
  readonly orderedEntries: readonly StOrderedEntryContext[];
  readonly detachedEntries: readonly StOrderedEntryContext[];
  readonly annotations: ReadonlyMap<string, TavernPromptSmartAnnotation>;
  readonly pairedXmlIds: ReadonlySet<string>;
  readonly chatHistoryAnchorIds: ReadonlySet<string>;
}

/** Resolves active ST `prompt_order` (`100001 -> 100000 -> first non-empty`), preserving sequence order. */
export function resolveOrderedPromptEntries(
  preset: Pick<TavernPresetAsset, 'prompts' | 'prompt_order'>,
): { readonly ordered: StOrderedEntryContext[]; readonly detached: StOrderedEntryContext[] } {
  const groups = preset.prompt_order ?? [];
  const chosen =
    groups.find((g) => g.character_id === 100001 && g.order.length > 0) ??
    groups.find((g) => g.character_id === 100000 && g.order.length > 0) ??
    groups.find((g) => g.order.length > 0);
  if (!chosen) {
    return {
      ordered: preset.prompts.map((entry, idx) => ({
        entry,
        orderIndex: idx,
        inPromptOrder: true,
        orderEnabled: entry.enabled !== false,
      })),
      detached: [],
    };
  }
  const promptById = new Map(preset.prompts.map((p) => [p.identifier, p]));
  const seen = new Set<string>();
  const ordered: StOrderedEntryContext[] = [];
  for (const item of chosen.order) {
    if (seen.has(item.identifier)) continue;
    const entry = promptById.get(item.identifier);
    if (!entry) continue;
    seen.add(item.identifier);
    ordered.push({
      entry,
      orderIndex: ordered.length,
      inPromptOrder: true,
      orderEnabled: item.enabled,
    });
  }
  const detached: StOrderedEntryContext[] = [];
  for (const entry of preset.prompts) {
    if (!seen.has(entry.identifier)) {
      detached.push({
        entry,
        orderIndex: -1,
        inPromptOrder: false,
        orderEnabled: entry.enabled !== false,
      });
    }
  }
  return { ordered, detached };
}

export function isStMarkerEntry(
  entry: Pick<TavernPresetPromptEntry, 'identifier' | 'marker'>,
): boolean {
  return entry.marker === true || BUILTIN_ST_MARKERS.has(entry.identifier);
}

/** True for ST native base slots (`system_prompt: true`, built-in IDs, or short canonical alias headers). */
export function isStNativeSystemSlot(
  entry: Pick<TavernPresetPromptEntry, 'identifier' | 'marker' | 'system_prompt'> &
    Partial<Pick<TavernPresetPromptEntry, 'name' | 'content'>>,
): boolean {
  if (isStMarkerEntry(entry)) return false;
  if (entry.system_prompt === true) return true;
  if (ST_NATIVE_SYSTEM_SLOT_IDS.has(entry.identifier)) {
    return entry.system_prompt !== false;
  }
  const normalizedName = (entry.name ?? '').trim().toLowerCase();
  if (!ST_NATIVE_SYSTEM_SLOT_ALIAS_NAMES.has(normalizedName)) return false;
  if (typeof entry.content !== 'string') return false;
  if (stripCommentsAndTrim(entry.content).length > MAX_CUSTOM_ST_SLOT_HEADER_CHARS) return false;
  if (hasExtensionDependencySignal(entry)) return false;
  return !hasExplicitFrontendCodeWidget(entry.content);
}

const stripCommentsAndTrim = (raw: string | undefined): string =>
  raw ? raw.replace(STRIP_MACRO_COMMENT_RE, '').replace(STRIP_HTML_COMMENT_RE, '').trim() : '';

const escapeRegExp = (raw: string): string => raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function countTagNetBalance(cleaned: string, tagName: string): number {
  const esc = escapeRegExp(tagName);
  const openCount =
    cleaned.match(new RegExp(`<${esc}${OPEN_TAG_ATTR_PATTERN}>`, 'gi'))?.length ?? 0;
  const closeCount = cleaned.match(new RegExp(`</${esc}\\s*>`, 'gi'))?.length ?? 0;
  return openCount - closeCount;
}

function extractXmlBoundaryCandidate(
  entry: Pick<TavernPresetPromptEntry, 'content'>,
): { readonly openTags: string[]; readonly closeTags: string[] } | null {
  const cleaned = stripCommentsAndTrim(entry.content);
  if (!cleaned || cleaned.length > MAX_PAIRED_XML_BOUNDARY_CHARS) return null;
  if (hasExplicitFrontendCodeWidget(cleaned)) return null;

  const openTags: string[] = [];
  const closeTags: string[] = [];
  const addIfUnbalanced = (
    tag: string | undefined,
    target: string[],
    direction: 'open' | 'close',
  ): void => {
    if (!tag) return;
    const lower = tag.toLowerCase();
    if (HTML_WIDGET_OR_VOID_TAGS.has(lower)) return;
    const balance = countTagNetBalance(cleaned, tag);
    if (direction === 'open' ? balance <= 0 : balance >= 0) return;
    if (!target.includes(lower)) target.push(lower);
  };
  addIfUnbalanced(LEADING_CLOSE_TAG_RE.exec(cleaned)?.[1], closeTags, 'close');
  addIfUnbalanced(TRAILING_CLOSE_TAG_RE.exec(cleaned)?.[1], closeTags, 'close');
  addIfUnbalanced(LEADING_OPEN_TAG_RE.exec(cleaned)?.[1], openTags, 'open');
  addIfUnbalanced(TRAILING_OPEN_TAG_RE.exec(cleaned)?.[1], openTags, 'open');
  return openTags.length === 0 && closeTags.length === 0 ? null : { openTags, closeTags };
}

function isUnpairedXmlWrapperShell(
  entry: Pick<TavernPresetPromptEntry, 'name' | 'content'>,
): boolean {
  const raw = (entry.content ?? '').trim();
  if (!raw || hasExplicitFrontendCodeWidget(raw)) return false;
  if (isPureEmptyXmlShellContent(raw)) {
    const firstTag = /<\/?([A-Za-z][A-Za-z0-9_.:-]*)/.exec(raw)?.[1]?.toLowerCase();
    return !firstTag || !HTML_WIDGET_OR_VOID_TAGS.has(firstTag);
  }
  const cleaned = stripCommentsAndTrim(raw);
  if (!cleaned || cleaned.length > MAX_PAIRED_XML_BOUNDARY_CHARS) return false;
  if (!XML_TAG_TITLE_RE.test((entry.name ?? '').trim())) return false;
  const openMatch = LEADING_OPEN_TAG_RE.exec(cleaned);
  if (!openMatch) return false;
  const tagName = openMatch[1]!;
  if (
    HTML_WIDGET_OR_VOID_TAGS.has(tagName.toLowerCase()) ||
    countTagNetBalance(cleaned, tagName) <= 0
  ) {
    return false;
  }
  XML_TAG_TOKEN_RE.lastIndex = 0;
  const residual = cleaned.replace(XML_TAG_TOKEN_RE, '').trim();
  return residual.length <= MAX_UNPAIRED_XML_SHELL_RESIDUAL_CHARS && !residual.includes('{{');
}

function hasExtensionDependencySignal(
  entry: Pick<TavernPresetPromptEntry, 'identifier'> &
    Partial<Pick<TavernPresetPromptEntry, 'name' | 'content'>>,
): boolean {
  if (entry.identifier.startsWith('lwb_')) return true;
  if ((entry as Record<string, unknown>).extension === true) return true;
  return BROKEN_EXTENSION_RE.test(`${entry.name ?? ''}\n${entry.content ?? ''}`);
}

export function isDisabledDocOrSectionHeader(
  entry: Pick<TavernPresetPromptEntry, 'name' | 'content'>,
  orderEnabled: boolean,
): boolean {
  if (orderEnabled) return false;
  const name = (entry.name ?? '').trim();
  if (name && (DISABLED_DOC_TITLE_RE.test(name) || PURE_SYMBOL_NAME_RE.test(name))) return true;
  const content = (entry.content ?? '').trim();
  return Boolean(content && DISABLED_DOC_BODY_RE.test(content));
}

const makeStNative = (
  identifier: string,
  functionalCategory: TavernPromptSmartAnnotation['functionalCategory'],
  effectiveness: TavernPromptSmartAnnotation['effectiveness'],
  reason: string,
): TavernPromptSmartAnnotation => ({
  identifier,
  functionalCategory,
  effectiveness,
  reason,
  source: 'st_native',
});

function classifyMarkerOrSystemSlot(
  entry: TavernPresetPromptEntry,
  inPromptOrder: boolean,
  orderEnabled: boolean,
): TavernPromptSmartAnnotation | null {
  if (isStMarkerEntry(entry)) {
    return makeStNative(
      entry.identifier,
      'st_marker',
      inPromptOrder ? 'inert_marker' : 'detached',
      inPromptOrder
        ? 'SillyTavern 内置上下文锚点，运行时自动映射到 Closure 真实项目数据。'
        : '未挂载至当前 prompt_order 的内置锚点，不参与编译。',
    );
  }
  if (isStNativeSystemSlot(entry)) {
    const slotReason = !inPromptOrder
      ? '未挂载至当前 prompt_order 的 SillyTavern 原生系统槽位，不参与编译。'
      : entry.forbid_overrides
        ? 'SillyTavern 原生系统基础槽位（作者已锁定禁止覆盖），按原预设设定保持原状。'
        : orderEnabled
          ? 'SillyTavern 原生系统基础槽位（当前启用），按预设作者设定直接生效。'
          : 'SillyTavern 原生系统基础槽位（作者默认关闭），按预设作者设定保持原状。';
    return makeStNative(
      entry.identifier,
      'st_system_slot',
      inPromptOrder ? 'st_native_slot' : 'detached',
      slotReason,
    );
  }
  return null;
}

function classifyEmptyOrDocNote(
  entry: TavernPresetPromptEntry,
  orderEnabled: boolean,
): TavernPromptSmartAnnotation | null {
  if (isDisabledDocOrSectionHeader(entry, orderEnabled)) {
    return makeStNative(
      entry.identifier,
      'note_comment',
      'inert_shell',
      '作者默认关闭的使用说明/版权备注或分段标题卡片，不参与模型编译。',
    );
  }
  const trimmed = (entry.content ?? '').trim();
  if (
    !hasExtensionDependencySignal(entry) &&
    (!trimmed || PURE_SEPARATOR_RE.test(trimmed) || COMMENT_ONLY_MACRO_RE.test(trimmed))
  ) {
    return makeStNative(
      entry.identifier,
      'note_comment',
      'inert_shell',
      !trimmed ? '空内容占位项，不向模型发送有效指令。' : '纯分隔符或注释条目，仅作排版用途。',
    );
  }
  return null;
}

/** Layer 1 single-entry ST-native classification (when no preset sequence context is supplied). */
export function classifySingleEntryStNative(
  entry: TavernPresetPromptEntry,
  ctx: { readonly inPromptOrder: boolean; readonly effectiveEnabled: boolean },
): TavernPromptSmartAnnotation | null {
  const base = classifyMarkerOrSystemSlot(entry, ctx.inPromptOrder, ctx.effectiveEnabled);
  if (base || !ctx.inPromptOrder) return base;
  if (isUnpairedXmlWrapperShell(entry)) {
    return makeStNative(
      entry.identifier,
      'xml_shell',
      'inert_shell',
      'XML 分段包裹标签壳；纯空标签对在内部锚点为空时编译期会自动折叠剪除。',
    );
  }
  return classifyEmptyOrDocNote(entry, ctx.effectiveEnabled);
}

/**
 * Layer 1 (highest priority) · ST-Native Structure & Sequence Context analyzer.
 * Scans the ordered `prompt_order` sequence for markers, ST system slots, paired XML framework
 * boundaries (`<Tag>`/`</Tag>` never split), `chatHistory` ±1 symbol anchors, and disabled README/notes.
 */
export function analyzePresetStNativeStructure(
  preset: Pick<TavernPresetAsset, 'prompts' | 'prompt_order'>,
): StNativeStructureAnalysis {
  const { ordered, detached } = resolveOrderedPromptEntries(preset);
  const annotations = new Map<string, TavernPromptSmartAnnotation>();
  const pairedXmlIds = new Set<string>();
  const chatHistoryAnchorIds = new Set<string>();
  const chatHistoryIndices: number[] = [];

  for (const item of [...ordered, ...detached]) {
    if (item.inPromptOrder && item.entry.identifier === 'chatHistory') {
      chatHistoryIndices.push(item.orderIndex);
    }
    const base = classifyMarkerOrSystemSlot(item.entry, item.inPromptOrder, item.orderEnabled);
    if (base) annotations.set(item.entry.identifier, base);
  }

  // Sequence-level paired XML framework boundaries (case-insensitive, prefer same orderEnabled state).
  const openStack: Array<{
    readonly identifier: string;
    readonly tagLower: string;
    readonly orderEnabled: boolean;
  }> = [];
  for (const item of ordered) {
    if (annotations.has(item.entry.identifier)) continue;
    const candidate = extractXmlBoundaryCandidate(item.entry);
    if (!candidate) continue;
    for (const closeTag of candidate.closeTags) {
      let matchIdx = -1;
      for (let s = openStack.length - 1; s >= 0; s -= 1) {
        if (
          openStack[s]!.tagLower === closeTag &&
          openStack[s]!.orderEnabled === item.orderEnabled
        ) {
          matchIdx = s;
          break;
        }
      }
      if (matchIdx === -1) {
        for (let s = openStack.length - 1; s >= 0; s -= 1) {
          if (openStack[s]!.tagLower === closeTag) {
            matchIdx = s;
            break;
          }
        }
      }
      if (matchIdx !== -1) {
        const matched = openStack.splice(matchIdx, 1)[0]!;
        pairedXmlIds.add(matched.identifier);
        pairedXmlIds.add(item.entry.identifier);
      }
    }
    for (const openTag of candidate.openTags) {
      openStack.push({
        identifier: item.entry.identifier,
        tagLower: openTag,
        orderEnabled: item.orderEnabled,
      });
    }
  }
  for (const id of pairedXmlIds) {
    if (!annotations.has(id)) {
      annotations.set(
        id,
        makeStNative(
          id,
          'xml_shell',
          'inert_shell',
          '成对 XML 结构框架标签边界，同显同隐以包裹上下文区块。',
        ),
      );
    }
  }

  for (const item of ordered) {
    const { entry, orderIndex, orderEnabled } = item;
    if (annotations.has(entry.identifier)) continue;
    const trimmedName = (entry.name ?? '').trim();
    const trimmedContent = (entry.content ?? '').trim();
    if (
      chatHistoryIndices.some((idx) => Math.abs(orderIndex - idx) <= 1) &&
      trimmedName.length > 0 &&
      PURE_SYMBOL_NAME_RE.test(trimmedName) &&
      trimmedContent.length <= MAX_CHAT_HISTORY_ANCHOR_CHARS
    ) {
      chatHistoryAnchorIds.add(entry.identifier);
      annotations.set(
        entry.identifier,
        makeStNative(
          entry.identifier,
          'xml_shell',
          'inert_shell',
          '紧邻对话历史锚点的单符号结构边界，用于分隔上下文区块。',
        ),
      );
      continue;
    }
    if (isUnpairedXmlWrapperShell(entry)) {
      annotations.set(
        entry.identifier,
        makeStNative(
          entry.identifier,
          'xml_shell',
          'inert_shell',
          'XML 分段包裹标签壳；纯空标签对在内部锚点为空时编译期会自动折叠剪除。',
        ),
      );
      continue;
    }
    const note = classifyEmptyOrDocNote(entry, orderEnabled);
    if (note) annotations.set(entry.identifier, note);
  }

  return {
    orderedEntries: ordered,
    detachedEntries: detached,
    annotations,
    pairedXmlIds,
    chatHistoryAnchorIds,
  };
}
