import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb } from '../src/agent/persistence';
import { buildSkillCatalog, setBundledSkillsRoots } from '../src/skill/catalog';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import {
  buildProgressiveMcpToolSurface,
  getToolDisclosureThreshold,
  inferAutoExpandedDisclosureTools,
  RESIDENT_LEVEL1_TOOL_IDS,
  RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
} from '../src/tool/progressiveDisclosure';
import {
  buildMainRunConfig,
  UNIFIED_METHODOLOGY_RADAR_SEGMENT,
} from '../src/runtime/workflow/systemPrompt';
import { buildLeaderHighFrequencyToolMap } from '../src/runtime/workflow/leaderToolMapData';
import { appendSessionStateNote } from '../src/runtime/workflow/sessionStateNote';
import {
  collectColdStartMethodologyCandidates,
  computeCurrentMethodologyJudgeInput,
} from '../src/runtime/workflow/sessionStateSettingPrefixAndJudges';
import { __clearMethodologyRecommendationCachesForTest } from '../src/runtime/methodologyRecommendation';
import { __clearResearchRecommendationCachesForTest } from '../src/runtime/researchRecommendation';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import type { SessionState } from '../src/types';
import { BUNDLED_SKILLS_ROOT } from './methodology-seed-test-utils';
import { rmBestEffort } from './rmBestEffort';

function makeSession(projectPath: string, overrides?: Partial<SessionState>): SessionState {
  return {
    id: 'wave-b-prompt-slim-test',
    projectPath,
    status: 'idle',
    permissionMode: 'discussion',
    behaviorMode: 'normal',
    creationMode: false,
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe('Wave B: pi.system slimming, false cold-start unlock, 0-LLM philosophy hint, research cooldown & blueprint disclosure', () => {
  let projectPath = '';

  beforeEach(() => {
    if (!existsSync(BUNDLED_SKILLS_ROOT)) {
      throw new Error(`bundled skills root not found at "${BUNDLED_SKILLS_ROOT}"`);
    }
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-wave-b-slim-'));
    setBundledSkillsRoots([BUNDLED_SKILLS_ROOT]);
    registry.__clearForTest();
    registerBuiltinTools();
    __clearMethodologyRecommendationCachesForTest();
    __clearResearchRecommendationCachesForTest();
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({
        meta: { name: '转生成为猫娘，但是烈焰升腾' },
        creative_brief: { rawRequirement: '转生成为猫娘，但是烈焰升腾' },
        creative_preferences: {
          outline_depth: 'chapter',
          arc_timing: 'upfront',
          world_depth: 'upfront',
          character_depth: 'full',
        },
      }),
      'utf-8',
    );
  });

  afterEach(() => {
    setBundledSkillsRoots([]);
    __clearMethodologyRecommendationCachesForTest();
    __clearResearchRecommendationCachesForTest();
    closeDb(projectPath);
    rmBestEffort(projectPath);
    vi.restoreAllMocks();
  });

  it('1. pi.system drops well below 50 KB (net >= 30 KB off ~85 KB baseline) and remains 100% byte-identical across turns', async () => {
    const catalog = await buildSkillCatalog(projectPath);
    const sessionA = makeSession(projectPath, {
      messages: [{ id: 'u1', role: 'user', content: '第一轮消息', createdAt: 1 }],
    });
    const sessionB = makeSession(projectPath, {
      messages: [
        { id: 'u1', role: 'user', content: '第一轮消息', createdAt: 1 },
        { id: 'a1', role: 'assistant', content: '第一轮回复', createdAt: 2 },
        { id: 'u2', role: 'user', content: '第二轮讨论六姐妹班底与反派动机', createdAt: 3 },
      ],
    });

    const cfgA = await buildMainRunConfig(sessionA, [], catalog);
    const cfgB = await buildMainRunConfig(sessionB, [], catalog);

    expect(cfgA.systemPrompt).toBe(cfgB.systemPrompt);

    const totalBytes = Buffer.byteLength(cfgA.systemPrompt, 'utf8');
    const toolMapBytes = Buffer.byteLength(buildLeaderHighFrequencyToolMap(), 'utf8');
    expect(totalBytes).toBeLessThanOrEqual(50_000);
    expect(toolMapBytes).toBeLessThanOrEqual(6_000);

    // Leader persona & silent drama activation intact
    expect(cfgA.systemPrompt).toContain('## 主 Agent 对话人设与共创立场');
    expect(UNIFIED_METHODOLOGY_RADAR_SEGMENT).toContain('静默调用');
    expect(UNIFIED_METHODOLOGY_RADAR_SEGMENT).not.toContain('仅在作者同意或明确需要时');
  });

  it('2. unlocks false cold-start deadlock via workbench_write_draft OR >=2 substantive user messages, includes screenwriting-craft, and injects <=120-char 0-LLM philosophy hint', async () => {
    const catalog = await buildSkillCatalog(projectPath);
    const runtime = createWorkflowRuntime({});

    // Case A: rawRequirement === meta.name, unlocked by valid workbench_write_draft
    const sessionDraft = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'discussion',
    });
    sessionDraft.messages.push(
      {
        id: 'u-1',
        role: 'user',
        content: '我想先梳理主角与反派势力的生死博弈，顺便埋一层反转伏笔与悬疑线索。',
        createdAt: 1,
      },
      {
        id: 'a-1',
        role: 'assistant',
        content: '已写入草稿。',
        toolCalls: [
          {
            id: 'tc-draft-1',
            name: 'workbench_write_draft',
            arguments: JSON.stringify({
              title: '六姐妹逃亡与地缘危机设定草案',
              summary: '围绕主角猫娘在崩塌秩序中的生存博弈、密谋调查、反派救世立场与层层反转。',
            }),
          },
        ],
        createdAt: 2,
      },
      {
        id: 't-1',
        role: 'tool',
        content: 'ok',
        toolResults: [
          {
            toolCallId: 'tc-draft-1',
            toolName: 'workbench_write_draft',
            output: 'saved draft-1',
            metadata: { ok: true },
          },
        ],
        createdAt: 3,
      },
    );

    const judgeCalls: string[] = [];
    const mockGenerate = vi.fn(
      async (
        messages: Array<{ content: string }>,
        _system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: { taskType?: string },
      ) => {
        if (opts?.taskType === 'methodology-judge') {
          judgeCalls.push(String(messages[0]?.content ?? ''));
          return {
            content: JSON.stringify({
              items: [
                {
                  name: 'screenwriting-craft',
                  reason: '当前正在搭建核心冲突与六姐妹戏剧张力，适合先参考编剧思维与人物骨相。',
                },
              ],
            }),
            finishReason: 'stop' as const,
          };
        }
        return { content: 'not-json', finishReason: 'stop' as const };
      },
    ) as unknown as Parameters<typeof appendSessionStateNote>[2];

    await appendSessionStateNote(sessionDraft, catalog, mockGenerate, undefined, true, {
      signal: new AbortController().signal,
    });

    const draftNote =
      sessionDraft.messages.filter((m) => m.kind === 'session_state_note').at(-1)?.content ?? '';
    expect(judgeCalls).toHaveLength(1);
    expect(judgeCalls[0]).toContain('screenwriting-craft');
    expect(judgeCalls[0]).toContain('character-craft-architect');
    expect(judgeCalls[0]).toContain('六姐妹逃亡与地缘危机设定草案');
    expect(draftNote).toContain('方法论推荐（判定）');
    expect(draftNote).toContain('『screenwriting-craft』');
    expect(draftNote).toContain('题材提议信号');
    expect(draftNote).not.toContain('待作者明确确认大方向收束后再引入方法论');

    // 0-LLM creative philosophy hint is injected as 1 line <= 120 chars
    const philLine = draftNote.split('\n').find((l) => l.startsWith('创作观候选(0-LLM)：'));
    expect(philLine).toBeDefined();
    expect(philLine!.length).toBeLessThanOrEqual(120);
    expect(philLine).toContain('EP11');

    // Case B: unlocked by >=2 substantive user messages even with 0 drafts
    const sessionTwoTurns = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'discussion',
    });
    sessionTwoTurns.messages.push(
      {
        id: 'u-a',
        role: 'user',
        content: '我想写主角在极端环境求生时和姐妹利用信息差与博弈突出重围。',
        createdAt: 10,
      },
      { id: 'a-a', role: 'assistant', content: '好，我们继续细化冲突。', createdAt: 11 },
      {
        id: 'u-b',
        role: 'user',
        content: '反派其实不是单纯恶人，他用道德困境逼迫主角做出抉择，形成人性挣扎。',
        createdAt: 12,
      },
    );
    await appendSessionStateNote(sessionTwoTurns, catalog, mockGenerate, undefined, false, {
      signal: new AbortController().signal,
    });
    const twoTurnsNote =
      sessionTwoTurns.messages.filter((m) => m.kind === 'session_state_note').at(-1)?.content ?? '';
    expect(twoTurnsNote).toContain('方法论提议信号');
    expect(twoTurnsNote).toContain('「screenwriting-craft」');
    expect(twoTurnsNote).toContain('题材提议信号');
    expect(twoTurnsNote).toContain('创作观候选(0-LLM)：');

    // Case C: when authorConfirmed === true, 0-LLM philosophy hint is suppressed
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({
        meta: { name: '转生成为猫娘，但是烈焰升腾' },
        creative_brief: {
          rawRequirement: '转生成为猫娘，但是烈焰升腾',
          creative_philosophy: { archetypes: ['plot_drive'], authorConfirmed: true },
        },
      }),
      'utf-8',
    );
    const sessionConfirmed = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'discussion',
    });
    sessionConfirmed.messages.push(
      { id: 'u-c1', role: 'user', content: '继续推演反派伏笔与悬疑反转线索。', createdAt: 20 },
      { id: 'u-c2', role: 'user', content: '补一下第二幕阵营冲突升级节点。', createdAt: 21 },
    );
    await appendSessionStateNote(sessionConfirmed, catalog, mockGenerate, undefined, false, {
      signal: new AbortController().signal,
    });
    const confirmedNote =
      sessionConfirmed.messages.filter((m) => m.kind === 'session_state_note').at(-1)?.content ??
      '';
    expect(confirmedNote).not.toContain('创作观候选(0-LLM)：');
  });

  it('3. cools down 查证建议 to a compact 1-line summary (keeping all <=3 points) only on real research/succeeded DeepInquiry, ignoring failed deep_inquiry_* calls', async () => {
    const catalog = await buildSkillCatalog(projectPath);
    const runtime = createWorkflowRuntime({});

    const researchJson = JSON.stringify({
      suggestions: [
        {
          domain: '原作设定',
          point: '烈焰升腾世界线欧洲各派系核心机制与开局事件链',
          covered: false,
          reason: '需要摸清原典各派系边界，避免基础地理和势力设定与原作发生明显冲突',
        },
        {
          domain: '军事历史',
          point: '现代城市应急避险与补给线运转细节',
          covered: false,
          reason: '逃亡段落涉及真实基础设施与物资分配逻辑，补查可显著提升代入感',
        },
        {
          domain: '社会经济',
          point: '战时配给票证与黑市流通规则',
          covered: true,
          reason: '补充平民视角下的资源稀缺压迫感',
        },
      ],
    });
    const mockGenerate = vi.fn(
      async (
        _messages: unknown,
        _system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: { taskType?: string },
      ) => {
        if (opts?.taskType === 'research-precheck') {
          return { content: researchJson, finishReason: 'stop' as const };
        }
        return { content: 'not-json', finishReason: 'stop' as const };
      },
    ) as unknown as Parameters<typeof appendSessionStateNote>[2];

    // Before research/ exists, even with a failed deep_inquiry_start -> still full 查证建议
    const sessionFresh = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'discussion',
    });
    sessionFresh.messages.push(
      {
        id: 'u-r1',
        role: 'user',
        content: '我想写转生成猫娘卷入烈焰升腾世界线的逃亡故事。',
        createdAt: 1,
      },
      {
        id: 'a-r1',
        role: 'assistant',
        content: '尝试启动深度调研。',
        toolCalls: [{ id: 'tc-di-fail', name: 'deep_inquiry_start', arguments: '{}' }],
        createdAt: 2,
      },
      {
        id: 't-r1',
        role: 'tool',
        content: 'blocked',
        toolResults: [
          {
            toolCallId: 'tc-di-fail',
            toolName: 'deep_inquiry_start',
            output: 'failed',
            metadata: { ok: false, error: 'permission_denied' },
          },
        ],
        createdAt: 3,
      },
    );
    await appendSessionStateNote(sessionFresh, catalog, mockGenerate, undefined, true, {
      signal: new AbortController().signal,
    });
    const freshNote =
      sessionFresh.messages.filter((m) => m.kind === 'session_state_note').at(-1)?.content ?? '';
    const freshResearchLine = freshNote.split('\n').find((l) => l.startsWith('查证建议（')) ?? '';
    expect(freshResearchLine).toContain('查证建议（真实性预检判定）');

    // After research/ has a file -> cooled-down compact 1-line summary preserving all 3 suggestions
    mkdirSync(path.join(projectPath, 'research'), { recursive: true });
    writeFileSync(path.join(projectPath, 'research', 'lore-recon.md'), '# 原典摸排', 'utf-8');
    const sessionCooled = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'discussion',
    });
    sessionCooled.messages.push({
      id: 'u-r2',
      role: 'user',
      content: '我想写转生成猫娘卷入烈焰升腾世界线的逃亡故事。',
      createdAt: 4,
    });
    await appendSessionStateNote(sessionCooled, catalog, mockGenerate, undefined, true, {
      signal: new AbortController().signal,
    });
    const cooledNote =
      sessionCooled.messages.filter((m) => m.kind === 'session_state_note').at(-1)?.content ?? '';
    const cooledResearchLine = cooledNote.split('\n').find((l) => l.startsWith('查证建议（')) ?? '';
    expect(cooledResearchLine).toContain('查证建议（摘要 · 项目已有考据/推演记录）');
    expect(cooledResearchLine).toContain('『原作设定』');
    expect(cooledResearchLine).toContain('『军事历史』');
    expect(cooledResearchLine).toContain('『社会经济』战时配给票证与黑市流通规则(已覆盖)');
    expect(Buffer.byteLength(cooledResearchLine, 'utf8')).toBeLessThan(
      Buffer.byteLength(freshResearchLine, 'utf8'),
    );
  });

  it('3b. keeps computeCurrentMethodologyJudgeInput fingerprint identical to appendSessionStateNote with BUNDLED_SKILLS_ROOT and ignores failed creative_brief_update confirmations', async () => {
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({
        meta: { name: '烈焰猫娘' },
        creative_brief: {
          rawRequirement:
            '猫娘六姐妹在崩塌世界线中利用信息差博弈求生并揭开反派救世阴谋的长篇故事。',
        },
      }),
      'utf-8',
    );
    const catalog = await buildSkillCatalog(projectPath);
    const runtime = createWorkflowRuntime({});
    const session = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'discussion',
    });
    session.messages.push(
      {
        id: 'u-f1',
        role: 'user',
        content: '我想先立住六姐妹的性格反差与反派的道德困境。',
        createdAt: 1,
      },
      {
        id: 'a-f1',
        role: 'assistant',
        content: '尝试更新创作简报。',
        toolCalls: [
          {
            id: 'tc-brief-fail',
            name: 'creative_brief_update',
            arguments: JSON.stringify({
              creative_philosophy: { archetypes: ['plot_drive'], authorConfirmed: true },
            }),
          },
          {
            id: 'tc-bp-fail',
            name: 'screenwriting_blueprint_commit',
            arguments: JSON.stringify({
              creative_philosophy: { archetypes: ['plot_drive'], authorConfirmed: true },
            }),
          },
        ],
        createdAt: 2,
      },
      {
        id: 't-f1',
        role: 'tool',
        content: 'failed',
        toolResults: [
          {
            toolCallId: 'tc-brief-fail',
            toolName: 'creative_brief_update',
            output: 'blocked',
            metadata: { ok: false, error: 'discussion_mode_blocked' },
          },
          {
            toolCallId: 'tc-bp-fail',
            toolName: 'screenwriting_blueprint_commit',
            output: 'failed',
            metadata: { error: 'schema_error' },
          },
        ],
        createdAt: 3,
      },
    );

    const mockGenerate = vi.fn(
      async (
        _messages: unknown,
        _system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: { taskType?: string },
      ) => {
        if (opts?.taskType === 'methodology-judge') {
          return {
            content: JSON.stringify({
              items: [{ name: 'screenwriting-craft', reason: '需要编剧骨架与人物冲突锚点。' }],
            }),
            finishReason: 'stop' as const,
          };
        }
        return { content: 'not-json', finishReason: 'stop' as const };
      },
    ) as unknown as Parameters<typeof appendSessionStateNote>[2];

    await appendSessionStateNote(session, catalog, mockGenerate, undefined, true, {
      signal: new AbortController().signal,
    });

    const current = await computeCurrentMethodologyJudgeInput(projectPath, []);
    expect(current).toBeDefined();
    expect(current!.candidateNames).toEqual(
      collectColdStartMethodologyCandidates(catalog).map((c) => c.name),
    );
    expect(current!.candidateNames).toContain('screenwriting-craft');
    expect(current!.candidateNames).toContain('character-craft-architect');
    expect(session.methodologyRecFingerprint).toBe(current!.input.fingerprint);

    const note =
      session.messages.filter((m) => m.kind === 'session_state_note').at(-1)?.content ?? '';
    expect(note).toContain('创作观候选(0-LLM)：');
  });

  it('4. enriches search_craft description & auto-expands screenwriting_blueprint_commit on drama/cast/outline/scene intent while preserving L1 30-tool <64 KiB budget', () => {
    expect(RESIDENT_LEVEL1_TOOL_IDS).toHaveLength(30);
    const surface = buildProgressiveMcpToolSurface(registry.all());
    expect(surface.residentCount).toBe(30);
    expect(surface.withinBudget).toBe(true);
    expect(surface.residentBytes).toBeLessThan(RESIDENT_MCP_SCHEMA_BUDGET_BYTES);

    const searchCraftEntry = surface.entries.find((e) => e.name === 'search_craft');
    expect(searchCraftEntry?.description).toContain('39');
    expect(searchCraftEntry?.description).toContain('polarity');
    expect(searchCraftEntry?.description).toContain('01..06');

    const fullSearchCraft = registry.getPublic('search_craft');
    expect(fullSearchCraft?.description).toContain('dramatic conflict');
    expect(fullSearchCraft?.description).toContain('scenario pivots');
    expect(fullSearchCraft?.description).toContain('skillref:*');

    // screenwriting_blueprint_commit remains strictly L2 (threshold === 1)
    expect(getToolDisclosureThreshold('screenwriting_blueprint_commit')).toBe(1);

    for (const prompt of [
      '我们来聊一下主角和六姐妹的角色班底与戏剧冲突',
      '帮我排一下第一卷大纲和关键分场结构',
      '这场戏用单场极性和同题三景打磨下编剧蓝图',
    ]) {
      expect(inferAutoExpandedDisclosureTools({ userText: prompt })).toContain(
        'screenwriting_blueprint_commit',
      );
    }
    expect(inferAutoExpandedDisclosureTools({ userText: '早上好，随便聊聊' })).not.toContain(
      'screenwriting_blueprint_commit',
    );
  });
});
