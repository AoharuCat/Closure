/**
 * 纯函数辅助：设定卡「自由补充」（`card.details`）存量键名白话映射、内部审计键隐藏、
 * 以及 JSON 串/数组/嵌套对象的作者可读化解析（零破坏、保存时原样保留隐藏键与原始类型）。
 */

import type { Translate } from './fieldSpec';

/** 系统内部审计键：仅不在作者可见「自由补充」区展示，保存时原样保留不删除。 */
const HIDDEN_INTERNAL_DETAIL_KEYS = new Set(['lastAuditOverride', 'runId', 'contradictionId']);

export function isHiddenInternalDetailKey(key: string): boolean {
  return HIDDEN_INTERNAL_DETAIL_KEYS.has(key) || key.startsWith('__internal');
}

/** 常见历史英文 camelCase 键 → i18n 键名（显式全路径，确保零死键检查精确命中）。 */
export const KNOWN_DETAIL_KEY_I18N: Readonly<Record<string, string>> = {
  aliases: 'settingPage.detailsLabels.aliases',
  deprecatedNames: 'settingPage.detailsLabels.deprecatedNames',
  callsign: 'settingPage.detailsLabels.callsign',
  cpPartner: 'settingPage.detailsLabels.cpPartner',
  identityTrack: 'settingPage.detailsLabels.identityTrack',
  namingProfile: 'settingPage.detailsLabels.namingProfile',
  species: 'settingPage.detailsLabels.species',
  threeAnchors: 'settingPage.detailsLabels.threeAnchors',
  threeStateMicroActions: 'settingPage.detailsLabels.threeStateMicroActions',
  coSignatureProp: 'settingPage.detailsLabels.coSignatureProp',
  engineeringRole: 'settingPage.detailsLabels.engineeringRole',
  subtextNotes: 'settingPage.detailsLabels.subtextNotes',
  authorNote: 'settingPage.detailsLabels.authorNote',
  addressMatrix: 'settingPage.detailsLabels.addressMatrix',
};

export function hasKnownDetailKeyLabel(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(KNOWN_DETAIL_KEY_I18N, key.trim());
}

export function formatDetailKeyLabel(key: string, t?: Translate): string {
  const trimmed = key.trim();
  const i18nKey = KNOWN_DETAIL_KEY_I18N[trimmed];
  if (!i18nKey || !t) return key;
  const translated = t(i18nKey);
  return translated && translated !== i18nKey ? translated : key;
}

export type ParsedDetailValue =
  | {
      kind: 'array';
      items: unknown[];
      fromJsonString: boolean;
      allStrings: boolean;
    }
  | {
      kind: 'object';
      record: Record<string, unknown>;
      fromJsonString: boolean;
    }
  | {
      kind: 'scalar';
      text: string;
    };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 识别原生数组/对象以及存量被 JSON.stringify 成字符串的数组/对象。 */
export function parseDetailStructuredValue(value: unknown): ParsedDetailValue {
  if (Array.isArray(value)) {
    return {
      kind: 'array',
      items: value,
      fromJsonString: false,
      allStrings: value.every((item) => typeof item === 'string'),
    };
  }
  if (isPlainRecord(value)) {
    return { kind: 'object', record: value, fromJsonString: false };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
      (trimmed.startsWith('{') && trimmed.endsWith('}'))
    ) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return {
            kind: 'array',
            items: parsed,
            fromJsonString: true,
            allStrings: parsed.every((item) => typeof item === 'string'),
          };
        }
        if (isPlainRecord(parsed)) {
          return { kind: 'object', record: parsed, fromJsonString: true };
        }
      } catch {
        // 非合法 JSON 串按普通文本展示
      }
    }
    return { kind: 'scalar', text: value };
  }
  if (value === undefined || value === null) {
    return { kind: 'scalar', text: '' };
  }
  return { kind: 'scalar', text: String(value) };
}

export function formatDetailItemText(item: unknown, t?: Translate, depth = 0): string {
  if (item === undefined || item === null) return '';
  if (typeof item === 'string') return item;
  if (typeof item === 'number' || typeof item === 'boolean') return String(item);
  if (depth >= 3) {
    try {
      return JSON.stringify(item);
    } catch {
      return String(item);
    }
  }
  if (Array.isArray(item)) {
    return item
      .map((el) => formatDetailItemText(el, t, depth + 1))
      .filter(Boolean)
      .join('、');
  }
  if (isPlainRecord(item)) {
    const parts = Object.entries(item)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${formatDetailKeyLabel(k, t)}: ${formatDetailItemText(v, t, depth + 1)}`);
    return parts.join('；');
  }
  return String(item);
}

export interface ReadableDetailEntry {
  key: string;
  label: string;
  valueText?: string;
  children?: ReadableDetailEntry[];
}

/** 将嵌套对象（如 namingProfile / addressMatrix）转换为可读的多层键值条目。 */
export function buildReadableDetailEntries(
  record: Record<string, unknown>,
  t?: Translate,
  depth = 0,
): ReadableDetailEntry[] {
  const out: ReadableDetailEntry[] = [];
  for (const [k, v] of Object.entries(record)) {
    if (v === undefined || v === null || v === '') continue;
    const label = formatDetailKeyLabel(k, t);
    const parsed = parseDetailStructuredValue(v);
    if (parsed.kind === 'object' && depth < 4) {
      const children = buildReadableDetailEntries(parsed.record, t, depth + 1);
      if (children.length > 0) {
        out.push({ key: k, label, children });
      }
      continue;
    }
    if (parsed.kind === 'array') {
      const text = parsed.items
        .map((el) => formatDetailItemText(el, t, depth + 1))
        .filter(Boolean)
        .join('、');
      if (text) out.push({ key: k, label, valueText: text });
      continue;
    }
    out.push({ key: k, label, valueText: formatDetailItemText(v, t, depth + 1) });
  }
  return out;
}

export function formatDetailObjectSummary(record: Record<string, unknown>, t?: Translate): string {
  const entries = buildReadableDetailEntries(record, t);
  if (entries.length === 0) {
    return t ? t('settingPage.detailsLabels.emptyObject') : '空记录';
  }
  if (t) {
    return t('settingPage.detailsLabels.objectSummaryCount', { count: entries.length });
  }
  return `${entries.length}`;
}

export function serializeStructuredEdit(
  nextValue: unknown,
  originalWasJsonString: boolean,
): unknown {
  if (!originalWasJsonString || typeof nextValue === 'string') return nextValue;
  try {
    return JSON.stringify(nextValue);
  } catch {
    return nextValue;
  }
}

export function formatPrettyJson(value: unknown): string {
  const parsed = parseDetailStructuredValue(value);
  const target =
    parsed.kind === 'object' ? parsed.record : parsed.kind === 'array' ? parsed.items : value;
  try {
    return JSON.stringify(target, null, 2);
  } catch {
    return String(value ?? '');
  }
}

export function formatPackFieldSummary(
  pack: { customFields: readonly { label: string; control: string }[] },
  t: Translate,
): string {
  return pack.customFields
    .map((f) => `${f.label} · ${t(`settingPage.schemaDrawer.fields.control.${f.control}`)}`)
    .join(' · ');
}
