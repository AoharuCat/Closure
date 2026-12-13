import { z } from 'zod';
import { getSession } from '../agent/session';
import { defineTool } from './define';
import { renderSkillPayload } from '../skill/payload';
import { METHODOLOGY_FIRST_QUESTION_DIRECTIVE } from '../runtime/methodologyDiscipline';

export const skillTool = defineTool({
  id: 'skill',
  description:
    'Load a skill by exact name. Returns the full SKILL.md instructions and resource list into the conversation; continue the task using those instructions and explicit tools.',
  parameters: z.object({
    name: z
      .string()
      .describe('Exact name of the skill to load (must match an entry in Available Skills)'),
    input: z.string().optional().describe('Optional note about why this skill is being loaded'),
  }),
  async execute(params, ctx) {
    if (!ctx.skillExecutor) {
      return {
        title: `skill: ${params.name ?? '(unknown)'}`,
        output: 'Skill loading is unavailable in this context (no runtime bound).',
      };
    }

    // 渐次披露：name 缺失时，列出可用 skill 概要让模型自行选择
    if (!params.name) {
      const available = await ctx.skillExecutor.listSkillNames?.(ctx.sessionId);
      if (available && available.length > 0) {
        return {
          title: 'skill: discover',
          output: [
            'No skill name was provided. Here are the available skills:',
            '',
            ...available.map((n) => `- ${n}`),
            '',
            'To invoke a skill, call this tool again with the `name` parameter set to one of the above identifiers.',
          ].join('\n'),
        };
      }
      return {
        title: 'skill: discover',
        output: 'No skill name was provided and no skills are currently loaded for this session.',
      };
    }

    try {
      const skill = await ctx.skillExecutor.loadSkill?.(ctx.sessionId, params.name);
      if (!skill) {
        throw new Error(`skill "${params.name}" not found`);
      }
      // P0-4: Hard guardrail — non-interactive subagents (no questionChannel / child session /
      // nested spawnDepth) MUST NOT load interactive methodology or cold-start-* skills, which
      // would trigger an unrecoverable ask_author + R8 write deadlock.
      const session = getSession(ctx.sessionId);
      const isNonInteractiveOrChild =
        !ctx.questionChannel ||
        session?.sessionRole === 'child' ||
        (typeof ctx.spawnDepth === 'number' && ctx.spawnDepth > 0);
      const isInteractiveOnlySkill =
        skill.kind === 'methodology' || skill.name.startsWith('cold-start-');
      if (isNonInteractiveOrChild && isInteractiveOnlySkill) {
        const kindLabel =
          skill.kind === 'methodology'
            ? '多轮问答方法论（kind: methodology）'
            : '冷启动引导（cold-start-*）';
        return {
          title: `skill: ${skill.name} (refused)`,
          output:
            `Error: 当前处于无交互提问通道的子代理/后台运行环境，禁止加载${kindLabel}技能「${skill.name}」（否则会触发 ask_author 与 R8 先问后写死锁）。` +
            '请改用非方法论的只读创作智库叠加技能（如 `character-naming` / `narrative-depth-architect` / `scene-storycraft-director` / `character-craft-architect`），并按需通过 `skill_resource_read` 查阅其参考表。',
          metadata: {
            ok: false,
            reason: 'subagent-interactive-skill-forbidden',
            skillName: skill.name,
            ...(skill.kind ? { skillKind: skill.kind } : {}),
          },
        };
      }
      return {
        title: `skill: ${params.name}`,
        // R5-B R3 落点二（F-502 上下文稀释）：methodology 装载结果尾部追发首问即时指令
        //（结果文本近因补强——语义与纪律段单源对齐，见 methodologyDiscipline 常量注）。
        output:
          skill.kind === 'methodology'
            ? `${renderSkillPayload(skill)}\n\n${METHODOLOGY_FIRST_QUESTION_DIRECTIVE}`
            : renderSkillPayload(skill),
        metadata: {
          activeSkill: {
            name: skill.name,
            allowedTools: skill.allowedTools,
            permission: skill.permission,
            // 9.3 D13：kind 透传（methodology 触发纪律段 + 白名单豁免判据；additive）。
            kind: skill.kind,
            produces: skill.produces,
          },
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // skill 找不到时，渐次披露可用列表引导模型重试
      if (message.includes('not found')) {
        const available = await ctx.skillExecutor.listSkillNames?.(ctx.sessionId);
        if (available && available.length > 0) {
          return {
            title: `skill: ${params.name}`,
            output: [
              `Skill "${params.name}" was not found.`,
              '',
              'Available skills:',
              ...available.map((n) => `- ${n}`),
              '',
              'Please call this tool again with `name` set to one of the above.',
            ].join('\n'),
          };
        }
      }
      return {
        title: `skill: ${params.name}`,
        output: `Skill "${params.name}" failed to load: ${message}`,
      };
    }
  },
});
