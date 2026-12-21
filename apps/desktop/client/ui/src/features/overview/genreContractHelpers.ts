export interface ParsedWorldRule {
  title?: string;
  body: string;
}

export interface CommitmentTypePreset {
  id: 'pacing' | 'tone' | 'emotion' | 'ending' | 'structure' | 'canon';
  labelKey: string;
}

export const COMMITMENT_TYPE_PRESETS: readonly CommitmentTypePreset[] = [
  { id: 'pacing', labelKey: 'overview.contractType_pacing' },
  { id: 'tone', labelKey: 'overview.contractType_tone' },
  { id: 'emotion', labelKey: 'overview.contractType_emotion' },
  { id: 'ending', labelKey: 'overview.contractType_ending' },
  { id: 'structure', labelKey: 'overview.contractType_structure' },
  { id: 'canon', labelKey: 'overview.contractType_canon' },
];

export const COMMITMENT_TYPE_LABEL_KEYS: Record<string, string> = {
  tone_pacing_contract: 'overview.contractType_tone_pacing',
  canon_timeline_contract: 'overview.contractType_canon_timeline',
  ending_constitution_contract: 'overview.contractType_ending_constitution',
  structure_fairness_contract: 'overview.contractType_structure_fairness',
  ending: 'overview.contractType_ending',
  romance: 'overview.contractType_romance',
  emotion: 'overview.contractType_emotion',
  pacing: 'overview.contractType_pacing',
  tone: 'overview.contractType_tone',
  payoff: 'overview.contractType_payoff',
  payoff_floor: 'overview.contractType_payoff_floor',
  genre_promise: 'overview.contractType_genre_promise',
  structure: 'overview.contractType_structure',
  timeline: 'overview.contractType_timeline',
  canon: 'overview.contractType_canon',
  world: 'overview.contractType_world',
  cp: 'overview.contractType_cp',
};

const FULLWIDTH_PREFIX_RE = /^【([^】]+)】\s*([\s\S]*)$/;
const ASCII_PREFIX_RE = /^\[([^\]]+)\]\s*([\s\S]*)$/;
const SNAKE_CASE_KEY_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/i;

/**
 * Splits a leading `【标题】正文` or `[标题] 正文` world-rule marker into a
 * structured title + body pair. Returns a single body paragraph when either
 * part is missing or empty so UI never shows an empty title or hollow body.
 */
export function parseWorldRuleText(raw: string): ParsedWorldRule {
  const trimmed = raw.trim();
  const match = FULLWIDTH_PREFIX_RE.exec(trimmed) ?? ASCII_PREFIX_RE.exec(trimmed);
  if (!match) return { body: raw };
  const title = match[1]?.trim() ?? '';
  const body = match[2]?.trim() ?? '';
  if (!title || !body) return { body: raw };
  return { title, body };
}

/** Formats a zero-based rule index as a two-digit tabular sequence label (`01`). */
export function formatRuleIndex(index: number): string {
  return String(index + 1).padStart(2, '0');
}

/**
 * Maps known English contract keys (e.g. `tone_pacing_contract`) to localized
 * author-friendly labels without mutating stored `project.yaml` values.
 * Unknown ASCII `snake_case` keys have trailing `_contract`/`_rule` stripped
 * and convert to natural spaced phrases; Chinese and custom labels pass through.
 */
export function humanizeCommitmentType(rawType: string, t: (key: string) => string): string {
  const trimmed = rawType.trim();
  if (!trimmed) return '';

  const normalized = trimmed.toLowerCase().replace(/[\s-]+/g, '_');
  if (Object.prototype.hasOwnProperty.call(COMMITMENT_TYPE_LABEL_KEYS, normalized)) {
    return t(COMMITMENT_TYPE_LABEL_KEYS[normalized]);
  }

  if (SNAKE_CASE_KEY_RE.test(trimmed)) {
    const stripped = normalized.replace(/_(contract|rule)$/, '');
    if (stripped && Object.prototype.hasOwnProperty.call(COMMITMENT_TYPE_LABEL_KEYS, stripped)) {
      return t(COMMITMENT_TYPE_LABEL_KEYS[stripped]);
    }
    const phrase = (stripped || normalized).replace(/_/g, ' ').trim();
    return phrase ? `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)}` : trimmed;
  }

  return trimmed;
}

export type ContractKind = 'rule' | 'commitment';

export interface ContractEditorIds {
  submitId: string;
  cancelId: string;
  textId: string;
  typeId: string;
}

/** Resolves stable DOM test IDs for add/edit contract forms. */
export function getContractEditorIds(
  kind: ContractKind,
  mode: 'add' | 'edit',
  index?: number,
): ContractEditorIds {
  const isAdd = mode === 'add';
  if (kind === 'rule') {
    return {
      submitId: isAdd ? 'overview-rule-add-submit-btn' : `overview-rule-save-${index}`,
      cancelId: isAdd ? 'overview-rule-add-cancel-btn' : `overview-rule-cancel-${index}`,
      textId: isAdd ? 'overview-rule-new-input' : `overview-rule-editor-${index}`,
      typeId: '',
    };
  }
  return {
    submitId: isAdd ? 'overview-commitment-add-btn' : `overview-commitment-save-${index}`,
    cancelId: isAdd ? 'overview-commitment-add-cancel-btn' : `overview-commitment-cancel-${index}`,
    textId: isAdd ? 'overview-commitment-content-input' : `overview-commitment-content-${index}`,
    typeId: isAdd ? 'overview-commitment-type-input' : `overview-commitment-type-${index}`,
  };
}
