import type {
  ContradictionCategory,
  ResearchBrief,
  VerificationVerdict,
} from '@closure/shared-contracts';

export function isNonBlockingContradictionCategory(
  category: ContradictionCategory | undefined,
): category is Exclude<ContradictionCategory, 'fact_error'> {
  return (
    category === 'dramatic_tension' ||
    category === 'subjective_cognition' ||
    category === 'poetic_ambiguity'
  );
}

export function isBlockingContradictionIssue(issue: ResearchBrief['issues'][number]): boolean {
  if (issue.severity !== 'contradiction') return false;
  return issue.contradictionCategory === undefined || issue.contradictionCategory === 'fact_error';
}

/** Format non-blocking contradiction guardrails injected into writer prompts (empty string when none). */
export function formatContradictionGuardrails(
  brief: ResearchBrief,
  verdict?: VerificationVerdict,
): string {
  const byCategory: Record<Exclude<ContradictionCategory, 'fact_error'>, string[]> = {
    dramatic_tension: [],
    subjective_cognition: [],
    poetic_ambiguity: [],
  };
  for (const issue of brief.issues) {
    if (isNonBlockingContradictionCategory(issue.contradictionCategory)) {
      byCategory[issue.contradictionCategory].push(issue.desc);
    }
  }
  const activeCategories = new Set<Exclude<ContradictionCategory, 'fact_error'>>();
  for (const key of ['dramatic_tension', 'subjective_cognition', 'poetic_ambiguity'] as const) {
    if (byCategory[key].length > 0) activeCategories.add(key);
  }
  if (verdict && isNonBlockingContradictionCategory(verdict.contradictionCategory)) {
    activeCategories.add(verdict.contradictionCategory);
  }
  if (activeCategories.size === 0) return '';

  const lines: string[] = [
    '【矛盾四分法·创作护栏指令】以下冲突经核实并非事实吃书，写作时必须严格执行对应护栏：',
  ];
  if (activeCategories.has('dramatic_tension')) {
    const detail =
      byCategory.dramatic_tension.length > 0
        ? `（涉及：${byCategory.dramatic_tension.join('；')}）`
        : '';
    lines.push(
      `- [🔥戏剧张力源·保护并放大]${detail}：此冲突是本章结构性戏剧张力源，严禁抹平冲突或强行打圆场，必须在人物行动、交锋与抉择中保护并放大这一张力！`,
    );
  }
  if (activeCategories.has('subjective_cognition')) {
    const detail =
      byCategory.subjective_cognition.length > 0
        ? `（涉及：${byCategory.subjective_cognition.join('；')}）`
        : '';
    lines.push(
      `- [🎭主观认知差·保持视点隔离]${detail}：此差异源于角色主观认知受限、偏见或言不由衷，严格保持当前视点人物的信息隔离，严禁全知串戏或当作吃书修平。`,
    );
  }
  if (activeCategories.has('poetic_ambiguity')) {
    const detail =
      byCategory.poetic_ambiguity.length > 0
        ? `（涉及：${byCategory.poetic_ambiguity.join('；')}）`
        : '';
    lines.push(
      `- [🌙诗意留白·勿强行填死]${detail}：此处属于刻意保留的叙事悬念与诗意留白，保持多义与克制，勿强行编造设定填死留白。`,
    );
  }
  return lines.join('\n');
}
