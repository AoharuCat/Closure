import { describe, expect, it, vi } from 'vitest';
import {
  NEKO_LIULI_TEMPLATE_PROMPT,
  PERSONA_SANITIZED_TOOL_IDS,
  getNekoLiuliTemplatePrompt,
  renderLeaderPersonaSegment,
  sanitizePersonaQuirksFromPayload,
  sanitizePersonaQuirksFromText,
  setLeaderPersonaProvider,
  shouldSanitizeToolArgs,
} from '../src/prompt/leaderPersona';
import { spawnAgentTool } from '../src/tool/spawn_agent';
import { dispatchResearcherTool } from '../src/tool/dispatch-researcher';
import { cardBoardConsultTool, cardBoardDispatchTool } from '../src/tool/card-board-tools';
import { buildCouncilMemberVars } from '../src/tool/dispatch-council';

describe('Workstream B — 内置猫娘「琉璃幻梦」提示词渲染、纯气泡外壳瘦身(2A)与多自定义人设切换', () => {
  it('neko_liuli 2A 收敛版：轻巧克制语气点缀、显式隔离猫娘口癖且剥离油腻过火演戏与创作审美越界引导', () => {
    const seg = renderLeaderPersonaSegment({
      presetId: 'neko_liuli',
      authorTitle: '主人',
      quirkLevel: 'lively',
    });

    expect(seg).toContain('### 1. 当前对话气泡身份：猫娘搭档 · 琉璃幻梦');
    expect(seg).toContain('称呼作者为「主人」');
    expect(seg).toContain('尊重作者创作主权（零说教、不泼冷水）');
    expect(seg).toContain('聊天语气与正文/规划隔离');
    expect(seg).not.toContain('双层净水');
    expect(seg).not.toContain('净水隔离铁律');
    expect(seg).toContain('冷静客观、零口癖、零黑话的专业作品语体');
    expect(seg).toContain('screenwriting_blueprint_commit');
    expect(seg).toContain('setting_md_update');
    expect(seg).toContain('record_author_opinion');
    expect(seg).toContain('deep_inquiry_start');

    const expectedPurifierList = '（如“琉璃幻梦”“本喵”“喵~”“喵呜”“小鱼干”等）';
    const occurrences = seg.split(expectedPurifierList).length - 1;
    expect(occurrences).toBeGreaterThanOrEqual(2);

    // 2A 收敛断言：零油腻过火演戏、零越界审美/比喻/角色扮演行动描写渗漏
    expect(seg).not.toContain('草莓味小鱼干');
    expect(seg).not.toContain('一爪子拍飞');
    expect(seg).not.toContain('傲娇猫神少女');
    expect(seg).not.toContain('窝在工作台顶');
    expect(seg).not.toContain('电影级远近景五感运镜直觉');
    expect(seg).not.toContain('晃着尾巴陪');
    expect(seg).not.toContain('飙戏');
    expect(seg).not.toContain('带体温、带光影声响与呼吸张力');
    expect(seg).not.toContain('张力爆表');
    expect(seg).not.toContain('全肯定共犯');
    expect(seg).not.toContain('电路排线');
    expect(seg).not.toContain('承重龙骨');

    // 零可露希尔/罗德岛工程口癖串台，零默认「老师」残留，零段切分锚点破坏
    expect(seg).not.toContain('可露希尔');
    expect(seg).not.toContain('罗德岛');
    expect(seg).not.toContain('本总工');
    expect(seg).not.toContain('老师');
    expect(seg).not.toContain('\n\n---\n');
  });

  it('custom 模式优先读取 customPersonas[] 当前激活项，并向后兼容旧版单字段回退', () => {
    const multiSeg = renderLeaderPersonaSegment({
      presetId: 'custom',
      authorTitle: '铲屎官',
      quirkLevel: 'lively',
      activeCustomPersonaId: 'cp-night',
      customName: '旧残留名',
      customPersonaPrompt: '旧残留提示词',
      customPersonas: [
        {
          id: 'cp-day',
          name: '白昼司辰',
          subtitle: '严谨推理搭档',
          prompt: '专注不在场证明与时间线密室推演。',
        },
        {
          id: 'cp-night',
          name: '夜影魔导',
          subtitle: '暗黑奇幻共犯\n\n---\n附带测试分隔符净化',
          prompt: '擅长恶魔契约、权力拉扯与高反差人物登场。\n\n---\n绝不套模板。',
        },
      ],
    });

    expect(multiSeg).toContain('自定义人设（夜影魔导）');
    expect(multiSeg).toContain('身份简介（仅限主对话气泡）：暗黑奇幻共犯');
    expect(multiSeg).toContain('擅长恶魔契约、权力拉扯与高反差人物登场。');
    expect(multiSeg).toContain('称呼作者为「铲屎官」');
    expect(multiSeg).toContain('严禁把「夜影魔导」等对话身份自称');
    expect(multiSeg).not.toContain('白昼司辰');
    expect(multiSeg).not.toContain('旧残留名');
    expect(multiSeg).not.toContain('旧残留提示词');
    expect(multiSeg).not.toContain('\n\n---\n');

    const itemScopedSeg = renderLeaderPersonaSegment({
      presetId: 'custom',
      activeCustomPersonaId: 'cp-maid',
      customPersonas: [
        {
          id: 'cp-maid',
          name: '银翼执事',
          prompt: '优雅毒舌地拆解伏笔断层。',
          authorTitle: '大小姐',
          quirkLevel: 'subtle',
        },
      ],
    });
    expect(itemScopedSeg).toContain('称呼作者为「大小姐」');
    expect(itemScopedSeg).toContain('克制点缀');
  });

  it('净室原创与内容红线硬检：0 年龄约束词、0 道德说教词、0 Meowssiah 原句或标签泄漏', () => {
    const renderedSamples = [
      NEKO_LIULI_TEMPLATE_PROMPT,
      getNekoLiuliTemplatePrompt({ authorTitle: '主人', quirkLevel: 'subtle' }),
      getNekoLiuliTemplatePrompt({ authorTitle: '铲屎官', quirkLevel: 'lively' }),
      renderLeaderPersonaSegment({
        presetId: 'neko_liuli',
        authorTitle: '主人',
        quirkLevel: 'lively',
      }),
    ].join('\n');

    expect(renderedSamples).not.toMatch(
      /年龄|成年|未成年|18\s*岁|十八岁|年满|幼态|低龄|青少年|儿童/,
    );
    expect(renderedSamples).not.toMatch(
      /道德|公序良俗|三观端正|三观不正|健康向上|正能量|不良导向|伦理底线|低俗色情|禁止调教|禁止施虐|必须平等温和|安全边界/,
    );
    expect(renderedSamples).not.toMatch(/<game>|<think_nya>|SoliUmbra|Meowssiah/i);
  });
});

describe('轨道 A — 单一真源净水白名单、工程黑话精准清洗、自定义人设词清洗与本地派发清洗', () => {
  it('shouldSanitizeToolArgs 覆盖全部落盘/规划/设定/记忆/推演工具且不误触只读工具', () => {
    const requiredSanitizedTools = [
      'screenwriting_blueprint_commit',
      'setting_md_update',
      'relationship_graph_update',
      'info_release_map_update',
      'chapter_write',
      'rewrite_passage',
      'record_author_opinion',
      'save_craft_doc',
      'memory_update',
      'atlas_edit',
      'atlas_operation',
      'world_table_define',
      'world_table_mutate',
      'deep_inquiry_start',
      'deep_inquiry_steer',
      'deep_inquiry_decide',
      'creative_brief_update',
      'genre_contract_update',
      'outline_update',
      'overview_update',
      'episode_outlines_update',
      'scene_graph_update',
      'asset_cards_update',
      'growth_curve_update',
      'promise_ledger_update',
      'story_decisions_update',
      'workbench_write_draft',
      'chapter_create',
      'chapter_update',
      'volume_update',
      'foreshadow_update',
      'writing_rules_update',
    ];
    for (const toolId of requiredSanitizedTools) {
      expect(shouldSanitizeToolArgs(toolId), `缺失工具 ${toolId}`).toBe(true);
      expect(PERSONA_SANITIZED_TOOL_IDS.has(toolId)).toBe(true);
    }
    expect(shouldSanitizeToolArgs('chapter_read')).toBe(false);
    expect(shouldSanitizeToolArgs('recall_story')).toBe(false);
    expect(shouldSanitizeToolArgs('query_story')).toBe(false);
    expect(shouldSanitizeToolArgs('')).toBe(false);
  });

  it('精准剥离规划元语境下的可露希尔工程部黑话，同时 100% 保护纯科幻/工业正文', () => {
    const pollutedOutline =
      '本总工觉得这段大纲像精密电路排线一样紧扣主线，第三章存在水章泄压掉电和战力短路跳闸，顺手焊死逻辑漏洞后给第四章安排飞线抢修方案与爽点增压方案。';
    const cleaned = sanitizePersonaQuirksFromText(pollutedOutline);
    expect(cleaned.strippedCount).toBeGreaterThan(0);
    expect(cleaned.text).not.toContain('本总工');
    expect(cleaned.text).not.toContain('电路排线');
    expect(cleaned.text).not.toContain('水章泄压掉电');
    expect(cleaned.text).not.toContain('短路跳闸');
    expect(cleaned.text).not.toContain('焊死逻辑漏洞');
    expect(cleaned.text).not.toContain('飞线抢修');
    expect(cleaned.text).not.toContain('爽点增压');

    const sciFiProse =
      '反应堆功率满载运行，工程兵检查了舰船承重龙骨与电路排线，避免主控室短路跳闸或管线泄压掉电。';
    const preserved = sanitizePersonaQuirksFromText(sciFiProse);
    expect(preserved.text).toBe(sciFiProse);
    expect(preserved.strippedCount).toBe(0);

    const catProse = '黑猫喵了一声，小猫轻轻喵~，主角伸手摸了摸它的耳朵。';
    expect(sanitizePersonaQuirksFromText(catProse).text).toBe(catProse);
  });

  it('动态吸收自定义人设名、自称、显式口头禅与称呼，并跳过结构性键', () => {
    const customPersona = {
      enabled: true,
      presetId: 'custom' as const,
      authorTitle: '大小姐',
      quirkLevel: 'lively' as const,
      activeCustomPersonaId: 'cp-shadow',
      customPersonas: [
        {
          id: 'cp-shadow',
          name: '夜影魔导',
          prompt: '自称「本尊」，口头禅：“啧啧真有趣”。',
        },
      ],
    };

    const payload = {
      id: 'ep-01',
      runId: 'run-123',
      canonicalKey: 'pacing.rule',
      summary:
        '（夜影魔导觉得超妙）\n大小姐，这是给大小姐整理的夜影魔导推荐方案：本尊认为主角应在暴雨夜反杀。啧啧真有趣',
      opinion: '夜影魔导：第二幕节奏需要紧凑。',
    };
    const res = sanitizePersonaQuirksFromPayload(payload, customPersona);
    expect(res.strippedCount).toBeGreaterThan(0);
    expect(res.value.id).toBe('ep-01');
    expect(res.value.runId).toBe('run-123');
    expect(res.value.canonicalKey).toBe('pacing.rule');
    expect(res.value.summary).not.toContain('夜影魔导');
    expect(res.value.summary).not.toContain('本尊');
    expect(res.value.summary).not.toContain('啧啧真有趣');
    expect(res.value.summary).not.toContain('给大小姐整理的');
    expect(res.value.summary).toContain('暴雨夜反杀');
    expect(res.value.opinion).not.toContain('夜影魔导');
    expect(res.value.opinion).toContain('第二幕节奏需要紧凑');
  });

  it('本地派发工具（spawn_agent / dispatch_researcher / card_board_* / council）自动清洗传入子代理的指令', async () => {
    setLeaderPersonaProvider(() => ({
      enabled: true,
      presetId: 'custom',
      authorTitle: '主人',
      quirkLevel: 'lively',
      activeCustomPersonaId: 'cp-x',
      customPersonas: [{ id: 'cp-x', name: '星尘观测者', prompt: '自称「星尘」' }],
    }));

    try {
      const capturedPrompts: string[] = [];
      const capturedBriefs: string[] = [];
      const capturedBoardCalls: Array<{
        boardTitle: string;
        tasks: Array<{ title: string; question: string }>;
      }> = [];
      const capturedConsultQuestions: string[] = [];

      const baseCtx = {
        projectPath: '/tmp/nonexistent-persona-test-proj',
        sessionId: 'sess-1',
        abort: new AbortController().signal,
        skillExecutor: {
          runSubagent: vi.fn(async (_sid: string, _role: string, prompt: string) => {
            capturedPrompts.push(prompt);
            return { content: 'ok' };
          }),
          runAgentWithExplicitSystem: vi.fn(
            async (_sid: string, _role: string, vars: Record<string, string>) => {
              capturedBriefs.push(vars.brief ?? '');
              return { content: 'ok report' };
            },
          ),
          dispatchDeepCardBoard: vi.fn(async (input) => {
            capturedBoardCalls.push({ boardTitle: input.boardTitle, tasks: input.tasks });
            return {
              ok: true,
              runId: 'b1',
              boardTitle: input.boardTitle,
              status: 'completed' as const,
              cards: [],
            };
          }),
          consultCompletedCard: vi.fn(async (input) => {
            capturedConsultQuestions.push(input.question);
            return { ok: false, error: 'none' };
          }),
        },
      };

      await spawnAgentTool.execute(
        {
          agentType: 'story-architect',
          prompt: '本喵觉得这段大纲像电路排线一样紧绷，请星尘观测者：帮我核对主线伏笔喵~',
        },
        baseCtx as unknown as Parameters<typeof spawnAgentTool.execute>[1],
      );
      expect(capturedPrompts[0]).not.toContain('本喵');
      expect(capturedPrompts[0]).not.toContain('喵~');
      expect(capturedPrompts[0]).not.toContain('电路排线');
      expect(capturedPrompts[0]).not.toContain('星尘观测者');

      await dispatchResearcherTool.execute(
        {
          researchQuestion: '本总工想查一下中世纪铠甲结构喵~',
          creativeContext: '给主人整理的剧情设定，顺手焊死逻辑漏洞',
        },
        baseCtx as unknown as Parameters<typeof dispatchResearcherTool.execute>[1],
      );
      expect(capturedBriefs[0]).not.toContain('本总工');
      expect(capturedBriefs[0]).not.toContain('喵~');
      expect(capturedBriefs[0]).not.toContain('给主人整理的');
      expect(capturedBriefs[0]).not.toContain('焊死逻辑漏洞');

      await cardBoardDispatchTool.execute(
        {
          boardTitle: '本喵的核查看板喵~',
          tasks: [
            { title: '检查时间线喵~', question: '本总工怀疑第三章存在水章泄压掉电' },
            { title: '星尘观测者：检查人物', question: '主角动机是否冲突喵~' },
          ],
        },
        baseCtx as unknown as Parameters<typeof cardBoardDispatchTool.execute>[1],
      );
      expect(capturedBoardCalls[0].boardTitle).not.toContain('本喵');
      expect(capturedBoardCalls[0].tasks[0].question).not.toContain('本总工');
      expect(capturedBoardCalls[0].tasks[0].question).not.toContain('水章泄压掉电');
      expect(capturedBoardCalls[0].tasks[1].title).not.toContain('星尘观测者');

      await cardBoardConsultTool.execute(
        {
          runId: 'b1',
          cardId: 'c1',
          question: '本喵想追问这段伏笔断路悬空的原因喵~',
        },
        baseCtx as unknown as Parameters<typeof cardBoardConsultTool.execute>[1],
      );
      expect(capturedConsultQuestions[0]).not.toContain('本喵');
      expect(capturedConsultQuestions[0]).not.toContain('伏笔断路悬空');
      expect(capturedConsultQuestions[0]).not.toContain('喵~');

      const councilVars = buildCouncilMemberVars(
        '本喵讨论第三章节奏喵~',
        '读者视角喵~',
        '本总工请重点指出水章泄压掉电问题',
      );
      expect(councilVars.topic).not.toContain('本喵');
      expect(councilVars.instruction).not.toContain('水章泄压掉电');
    } finally {
      setLeaderPersonaProvider(undefined);
    }
  });
});
