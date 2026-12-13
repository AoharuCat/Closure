import type { StateCreator } from 'zustand';
import { listAgentSkills, type AgentSkillInfo } from '../api/agent';
import { sameProjectPath } from './projectRunBusy';
import { registerProjectReset } from './resetRegistry';

export type AgentSkillSlice = {
  agentSkills: AgentSkillInfo[];
  agentSkillError: string | null;
  agentSkillsLoading: boolean;
  loadAgentSkills: () => Promise<void>;
};

type Deps = AgentSkillSlice & {
  currentProject: { path?: string } | null;
};

export const createAgentSkillSlice: StateCreator<Deps, [], [], AgentSkillSlice> = (set, get) => {
  let reqSeq = 0;

  registerProjectReset(() => {
    reqSeq += 1;
    set({ agentSkills: [], agentSkillError: null, agentSkillsLoading: false });
  });

  return {
    agentSkills: [],
    agentSkillError: null,
    agentSkillsLoading: false,

    async loadAgentSkills() {
      const seq = ++reqSeq;
      const projectPath = get().currentProject?.path;
      const isLatest = () => seq === reqSeq;
      const isCurrent = () =>
        isLatest() && sameProjectPath(get().currentProject?.path, projectPath);
      if (!projectPath) {
        set({ agentSkills: [], agentSkillError: null, agentSkillsLoading: false });
        return;
      }
      set({ agentSkillsLoading: true });
      try {
        const skills = await listAgentSkills(projectPath);
        if (isCurrent()) set({ agentSkills: skills ?? [], agentSkillError: null });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isCurrent()) set({ agentSkillError: message, agentSkills: [] });
      } finally {
        if (isLatest()) set({ agentSkillsLoading: false });
      }
    },
  };
};

// ── E9.2 W4：方法论分组 + 来源徽章（slice 层纯函数）──
//
// `agentSkills` 载荷（listSkills）自 W2 起带 kind/appliesTo/produces/source，但当前**零组件
// 消费**（技能的用户可见面 = AgentSettings 的 skillPackageManager，走另一条 listSkillPackages
// 载荷，不带 kind/source——见 task W4 findings）。分组与徽章先落 slice 层纯函数 + i18n 键，
// 未来渲染面（skill 列表 methodology 置顶分组 + 来源 chip）直接消费，届时零逻辑迁移。

export type AgentSkillGroup = {
  /** kind='methodology' 的 skill（分组置顶——方法论是创作主推面）。 */
  methodologies: AgentSkillInfo[];
  /** 其余 skill。 */
  others: AgentSkillInfo[];
};

/**
 * 技能载荷分组（methodology 置顶 + 各组按名称序）——纯函数，不改 store 形状。
 */
export function groupAgentSkills(skills: readonly AgentSkillInfo[]): AgentSkillGroup {
  const sorted = [...skills].sort((a, b) => a.name.localeCompare(b.name));
  return {
    methodologies: sorted.filter((s) => s.kind === 'methodology'),
    others: sorted.filter((s) => s.kind !== 'methodology'),
  };
}

/**
 * 来源徽章 i18n key（agent.skillSource* 词族；未知/缺省来源 → null = 不渲染徽章）。
 */
export function agentSkillSourceBadgeKey(source: AgentSkillInfo['source']): string | null {
  switch (source) {
    case 'project':
      return 'agent.skillSourceProject';
    case 'bundled':
      return 'agent.skillSourceBundled';
    case 'external':
      return 'agent.skillSourceExternal';
    default:
      return null;
  }
}
