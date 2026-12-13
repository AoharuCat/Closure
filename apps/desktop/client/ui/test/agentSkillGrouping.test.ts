/**
 * E9.2 W4：AgentSkillSlice 方法论分组 + 来源徽章（slice 层纯函数 + i18n 键守卫）。
 *
 * 背景：`agentSkills` 载荷（listSkills，W2 起带 kind/appliesTo/produces/source）当前零组件
 * 消费（技能的用户可见面 = AgentSettings 包管理器，走另一条 listSkillPackages 载荷）——
 * 分组/徽章先落 slice 层纯函数 + i18n 键，未来渲染面直接消费（task W4 findings）。
 * i18n 键守卫走 `translate`（eager glob 解析的真 yaml；缺键回落键本身——非键即有 label，
 * mirror creativeTabsI18n.test.tsx 先例）。
 */
import { describe, expect, it } from 'vitest';
import { agentSkillSourceBadgeKey, groupAgentSkills } from '../src/shared/store/agentSkillSlice';
import { translate } from '../src/shared/i18n/useI18n';
import type { AgentSkillInfo } from '../src/shared/api/agent';

function skill(partial: Partial<AgentSkillInfo> & { name: string }): AgentSkillInfo {
  // 9.1 W1 CR-12：capabilities 收紧为必填（runtime 恒发 []）——fixture 补默认保持契约型合法。
  return { location: `I:/p/${partial.name}`, format: 'directory', capabilities: [], ...partial };
}

describe('groupAgentSkills（methodology 置顶 + 各组名称序）', () => {
  it('methodology 分组置顶，两组各自按名称序，不改动入参', () => {
    const input = [
      skill({ name: 'zeta-skill', description: '普通' }),
      skill({ name: 'six-step-method', kind: 'methodology', appliesTo: '场景设计' }),
      skill({ name: 'alpha-skill' }),
      skill({ name: 'arc-design-method', kind: 'methodology', appliesTo: '弧设计' }),
    ];
    const snapshot = [...input];

    const grouped = groupAgentSkills(input);

    expect(grouped.methodologies.map((s) => s.name)).toEqual([
      'arc-design-method',
      'six-step-method',
    ]);
    expect(grouped.others.map((s) => s.name)).toEqual(['alpha-skill', 'zeta-skill']);
    // 纯函数：入参不被原地排序。
    expect(input.map((s) => s.name)).toEqual(snapshot.map((s) => s.name));
  });

  it('空载荷 / 全 methodology / 全普通 → 两组形状完好', () => {
    expect(groupAgentSkills([])).toEqual({ methodologies: [], others: [] });

    const onlyMethods = groupAgentSkills([skill({ name: 'm1', kind: 'methodology' })]);
    expect(onlyMethods.methodologies).toHaveLength(1);
    expect(onlyMethods.others).toHaveLength(0);

    const onlyOthers = groupAgentSkills([skill({ name: 'o1' })]);
    expect(onlyOthers.methodologies).toHaveLength(0);
    expect(onlyOthers.others).toHaveLength(1);
  });
});

describe('agentSkillSourceBadgeKey（三态来源徽章）', () => {
  it('project/bundled/external → agent.skillSource* 键；缺省来源 → null 无徽章', () => {
    expect(agentSkillSourceBadgeKey('project')).toBe('agent.skillSourceProject');
    expect(agentSkillSourceBadgeKey('bundled')).toBe('agent.skillSourceBundled');
    expect(agentSkillSourceBadgeKey('external')).toBe('agent.skillSourceExternal');
    expect(agentSkillSourceBadgeKey(undefined)).toBeNull();
  });

  for (const locale of ['zh-CN', 'en-US']) {
    it(`${locale}：三态徽章键 + 方法论分组标题都有 label（非裸键名、非空）`, () => {
      for (const key of [
        'agent.skillSourceProject',
        'agent.skillSourceBundled',
        'agent.skillSourceExternal',
        'agent.skillGroupMethodology',
      ]) {
        const label = translate(locale, key);
        // 缺键回落裸键名（translate 的 fallback 契约）——等于键即漏登。
        expect(label, `${locale} 缺 ${key}`).not.toBe(key);
        expect(label.trim().length, `${locale} ${key} label 不得为空白`).toBeGreaterThan(0);
      }
    });
  }
});
