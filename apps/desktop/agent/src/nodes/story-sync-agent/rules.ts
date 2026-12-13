export interface StorySyncRuleInput {
  chapterId: string;
  content: string;
  chapterNumber: number;
}

export interface StorySyncRulePatch {
  field: string;
  action: string;
  data: unknown;
  fieldVersion: number;
  generatedBy: string;
}

/**
 * story-sync rules 路径（foreshadow 提取已移除，现返空 patches）。
 *
 * Story 6.5 后无 prose → creative-field 提取规则（promise_registry 走 promise-emergence-node 非此处；
 * foreshadow_registry 已废弃）。返空 patches = 本章无 story-sync 规则提取（story.sync artifact 仍产，
 * patches 为空）。未来若加非读者债规则（如 prose 派生数据），在此扩。
 */
export function deriveStorySyncByRules(_input: StorySyncRuleInput): {
  patches: StorySyncRulePatch[];
} {
  return { patches: [] };
}
