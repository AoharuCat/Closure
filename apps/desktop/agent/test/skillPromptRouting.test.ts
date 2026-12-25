import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computePipelineStage } from '@closure/shared-contracts/agent-tools';
import { closeDb } from '../src/agent/persistence';
import { buildSkillCatalog, setBundledSkillsRoots } from '../src/skill/catalog';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { buildMainRunConfig, buildRuntimeSystemPrompt } from '../src/runtime/workflow/systemPrompt';
import {
  buildSpecialistRoleToolGuide,
  isZeroToolGuideRole,
} from '../src/runtime/workflow/roleToolGuides';
import { buildLeaderHighFrequencyToolMap } from '../src/runtime/workflow/leaderToolMapData';
import { buildSessionStateSnapshot } from '../src/runtime/workflow/sessionStateNote';
import { shouldIncludeSkillsForChild } from '../src/runtime/workflow/childReadonlyGuards';
import { COLD_START_SKILL_NAMES } from '../src/runtime/workflow/coldStartRouting';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { SessionMessage, SessionState } from '../src/types';
import { BUNDLED_SKILLS_ROOT } from './methodology-seed-test-utils';
import { scriptedNativePorts } from './scriptedNativeFixtures';
import { rmBestEffort } from './rmBestEffort';

function makeSession(projectPath: string, overrides?: Partial<SessionState>): SessionState {
  return {
    id: 'skill-routing-test-session',
    projectPath,
    status: 'idle',
    permissionMode: 'execution',
    behaviorMode: 'normal',
    creationMode: false,
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function writeSkill(
  skillDir: string,
  frontmatter: Record<string, string>,
  body = 'Skill instructions.',
): void {
  mkdirSync(skillDir, { recursive: true });
  const lines = ['---', `name: ${path.basename(skillDir)}`];
  for (const [k, v] of Object.entries(frontmatter)) {
    if (k !== 'name') lines.push(`${k}: ${v}`);
  }
  lines.push('---', '', body);
  writeFileSync(path.join(skillDir, 'SKILL.md'), lines.join('\n'), 'utf-8');
}

describe('Option A — Full-Lifecycle Skill Prompt Exposure, Routing & Subagent Isolation', () => {
  const tempDirs: string[] = [];
  let projectPath = '';
  let homePath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-skill-routing-proj-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'closure-skill-routing-home-'));
    tempDirs.push(projectPath, homePath);
    setBundledSkillsRoots([BUNDLED_SKILLS_ROOT]);
    registry.__clearForTest();
    registerBuiltinTools();
  });

  afterEach(() => {
    setBundledSkillsRoots([]);
    for (const dir of tempDirs.splice(0)) {
      closeDb(dir);
      rmBestEffort(dir);
    }
    vi.restoreAllMocks();
  });

  it('1. Available Skills exposes kind, custom source tag, truncated description & appliesTo, and cleans retired read_file/query_story projectMeta', async () => {
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({ name: 'TestBook' }),
      'utf-8',
    );
    writeSkill(path.join(projectPath, '.closure', 'skills', 'my-custom-dialogue-polish'), {
      description: '专精古风台词润色' + '长'.repeat(240),
      appliesTo: '古风对话重写/潜台词打磨' + '境'.repeat(240),
    });

    const catalog = await buildSkillCatalog(projectPath);
    const session = makeSession(projectPath);
    const prompt = await buildRuntimeSystemPrompt(session, [], catalog);

    expect(prompt).toContain('## Available Skills');
    // Built-in methodology exposes kind: methodology + appliesTo
    expect(prompt).toContain('`six-step-method` (kind: methodology)');
    expect(prompt).toContain('Applies to / 适用语境:');
    expect(prompt).toContain('场景设计');
    // Built-in research skill exposes kind: general + appliesTo
    expect(prompt).toContain('`search-boost-fast` (kind: general)');
    // Project custom skill exposes custom: project + compact 1-line trigger truncated to <= 120 chars + ellipsis
    expect(prompt).toContain('`my-custom-dialogue-polish` (kind: general | custom: project)');
    expect(prompt).toContain('古风对话重写/潜台词打磨');
    expect(prompt).toContain('境'.repeat(100));
    expect(prompt).not.toContain('境'.repeat(121));
    // Project meta points to 6 unified readonly retrieval facades (zero retired legacy read tools)
    expect(prompt).toContain('6 unified readonly retrieval facades');
    expect(prompt).toContain('recall_story');
    expect(prompt).not.toContain('readable with the read_file tool');
    expect(prompt).not.toContain('retrievable with query_story');
  });

  it('2. buildRuntimeSystemPrompt honors includeSkills: false and excludeColdStartSkills: true', async () => {
    const catalog = await buildSkillCatalog(projectPath);
    const session = makeSession(projectPath);

    const noSkillsPrompt = await buildRuntimeSystemPrompt(session, [], catalog, {
      includeSkills: false,
    });
    expect(noSkillsPrompt).not.toContain('## Available Skills');
    expect(noSkillsPrompt).not.toContain('six-step-method');

    const noColdStartPrompt = await buildRuntimeSystemPrompt(session, [], catalog, {
      includeSkills: true,
      excludeColdStartSkills: true,
    });
    expect(noColdStartPrompt).toContain('## Available Skills');
    const availableSkillsSection = noColdStartPrompt.slice(
      noColdStartPrompt.indexOf('## Available Skills'),
    );
    for (const coldName of COLD_START_SKILL_NAMES) {
      expect(availableSkillsSection).not.toContain(`\`${coldName}\``);
    }
    expect(availableSkillsSection).toContain('`six-step-method`');
    expect(availableSkillsSection).toContain('`search-boost-fast`');
  });

  it('3. buildMainRunConfig keeps cold-start-* in cold-start projects, hides them in mature/writing projects, and keeps explicit loadSkill usable', async () => {
    writeSkill(path.join(projectPath, '.closure', 'skills', 'custom-style-check'), {
      description: '项目自定义风格核查',
      appliesTo: '正文风格一致性复检',
    });
    const session = makeSession(projectPath);

    // 3a. Cold-start project (0 chapters, 0 outline) -> cold-start-* remain visible
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({ name: 'FreshBook', creative_brief: { rawRequirement: '仙侠新书' } }),
      'utf-8',
    );
    const coldConfig = await buildMainRunConfig(session);
    for (const coldName of COLD_START_SKILL_NAMES) {
      expect(coldConfig.systemPrompt).toContain(`\`${coldName}\``);
    }

    // 3b. Mature project (written chapter exists) -> hides cold-start-* from Available Skills, retains methodology + research + custom
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({
        name: 'WritingBook',
        creative_brief: { rawRequirement: '仙侠新书' },
        novel: { chapters: [{ id: 'ch-0001', title: '第一章', sort_order: 1 }] },
      }),
      'utf-8',
    );
    const matureConfig = await buildMainRunConfig(session);
    const availableSkillsSection = matureConfig.systemPrompt.slice(
      matureConfig.systemPrompt.indexOf('## Available Skills'),
      matureConfig.systemPrompt.indexOf('## 高频工具分工地图'),
    );
    for (const coldName of COLD_START_SKILL_NAMES) {
      expect(availableSkillsSection).not.toContain(`\`${coldName}\``);
    }
    expect(availableSkillsSection).toContain('`six-step-method`');
    expect(availableSkillsSection).toContain('`character-architect`');
    expect(availableSkillsSection).toContain('`world-system-architect`');
    expect(availableSkillsSection).toContain('`search-boost-fast`');
    expect(availableSkillsSection).toContain('`custom-style-check`');

    // Explicit @skill cold-start-* still resolves cleanly through catalog/runtime.loadSkill
    const { createWorkflowRuntime } = await import('../src/runtime/workflow');
    const runtime = createWorkflowRuntime();
    const s = runtime.createSession({ agentName: 'writer', projectPath });
    const loadedColdStart = await runtime.loadSkill(s.id, 'cold-start-thorough');
    expect(loadedColdStart?.name).toBe('cold-start-thorough');
  });

  it('4. Leader prompt & roleToolGuides enforce full-lifecycle direct skill invocation while guarding zero-tool roles', async () => {
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({ name: 'TestBook' }),
      'utf-8',
    );
    const session = makeSession(projectPath);
    const mainConfig = await buildMainRunConfig(session);

    // Full-lifecycle routing guidance & seamless multi-skill switching in system prompt
    expect(mainConfig.systemPrompt).toContain('全生命周期 Skill 主动路由');
    expect(mainConfig.systemPrompt).toContain('无需先空停一轮');
    expect(mainConfig.systemPrompt).toContain(
      '无需先调 `end_methodology` 即可随时直接 `skill({ name })` 切换到新 skill',
    );
    expect(mainConfig.systemPrompt).toContain(
      'switch directly to another skill via `skill({ name })` at any time without calling `end_methodology` first',
    );
    expect(mainConfig.systemPrompt).toContain('`character-architect`');
    expect(mainConfig.systemPrompt).toContain('`world-system-architect`');
    expect(mainConfig.systemPrompt).toContain('`desire-emotion-method`');
    expect(mainConfig.systemPrompt).toContain('`anti-collapse-guardrails-method`');

    // Leader role tool guide covers all skills + auto-pinned resource/exit tools + seamless switching
    const toolMap = buildLeaderHighFrequencyToolMap();
    expect(toolMap).toContain('覆盖全部内置方法论、调研增强、开书档位及项目/用户自定义 skill');
    expect(toolMap).toContain(
      '无需先 `end_methodology` 即可随时直接 `skill({ name })` 切换到新 skill',
    );
    expect(toolMap).toContain('`skill_resource_read`');
    expect(toolMap).toContain('`end_methodology`');
    expect(toolMap).toContain('非方法论单轮 skill 也会在回合末自动归位');

    // Zero-tool / strict oneshot roles still receive empty tool guide
    expect(isZeroToolGuideRole('adjudicator-agent')).toBe(true);
    expect(isZeroToolGuideRole('reader-audit')).toBe(true);
    expect(
      buildSpecialistRoleToolGuide({ role: 'adjudicator-agent', availableToolIds: ['skill'] }),
    ).toBe('');
  });

  it('5. Mature/writing projects skip review-judge methodology LLM calls (zero extra quota) and omit stale methodology signals', async () => {
    // Project with written chapter + outline (non-cold-start)
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({
        name: 'MatureBook',
        creative_brief: { rawRequirement: '复仇少女夺回家产' },
        outline_v2: { phases: [{ id: 'vol-1', title: '第一卷' }] },
        novel: { chapters: [{ id: 'ch-0001', title: '第一章', sort_order: 1 }] },
      }),
      'utf-8',
    );
    writeSkill(path.join(projectPath, '.closure', 'skills', 'six-step-method'), {
      kind: 'methodology',
      description: '六步法场景设计',
      appliesTo: '场景设计/场景空转诊断',
      produces: 'scene-design',
      'allowed-tools': '[scene_graph_update, creative_brief_update]',
    });

    let methodologyJudgeCalls = 0;
    let capturedNote = '';
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const generate = vi.fn(
      async (
        messages: SessionMessage[],
        _system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: { taskType?: string },
      ) => {
        if (opts?.taskType === 'methodology-judge') {
          methodologyJudgeCalls += 1;
          return {
            content: JSON.stringify({
              items: [{ name: 'six-step-method', reason: 'should not be called' }],
            }),
            finishReason: 'stop' as const,
          };
        }
        if (opts?.taskType === 'research-precheck') {
          return { content: 'not-json', finishReason: 'stop' as const };
        }
        capturedNote =
          messages.find((m) => m.content.includes('<session_state readonly="true">'))?.content ??
          '';
        return { content: '收到', finishReason: 'stop' as const };
      },
    );

    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({ sessionId: session.id, content: '帮我诊断第 1 章场景空转的问题' });

    expect(methodologyJudgeCalls).toBe(0);
    expect(capturedNote).not.toContain('方法论推荐（判定）');
    expect(capturedNote).not.toContain('方法论提议信号');

    // Direct buildSessionStateSnapshot call on mature project also suppresses stale methodology signals
    const matureFacts = computePipelineStage({
      metaName: 'MatureBook',
      rawRequirement: '复仇少女夺回家产',
      outlinePhases: [{ id: 'vol-1' }],
    });
    const directSnapshot = buildSessionStateSnapshot({
      session,
      pipelineStage: {
        facts: matureFacts,
        preferences: undefined,
        preferencesParseFailed: false,
        genreTags: [],
        commitments: [],
        briefParseFailed: false,
        rawRequirement: '复仇少女夺回家产',
      },
      chapterCount: 3,
      methodologyProposals: [{ name: 'six-step-method', appliesTo: '场景设计' }],
      methodologyRecommendation: {
        kind: 'judged',
        items: [{ name: 'six-step-method', reason: 'stale' }],
      },
    });
    expect(directSnapshot).not.toContain('方法论推荐（判定）');
    expect(directSnapshot).not.toContain('方法论提议信号');
  });

  it('6. childAndBgRuntime omits Available Skills for specialist subagents without skill tool and includes it when skill is granted', async () => {
    // Pure helper matrix
    expect(
      shouldIncludeSkillsForChild({
        isZeroOrOneshot: true,
        effectiveAllowedToolIds: ['skill'],
        policyVisibleToolIds: ['skill'],
        hasRegisteredCandidates: true,
      }),
    ).toBe(false);
    expect(
      shouldIncludeSkillsForChild({
        isZeroOrOneshot: false,
        effectiveAllowedToolIds: ['web_search', 'recall_story'],
        policyVisibleToolIds: ['web_search', 'recall_story'],
        hasRegisteredCandidates: true,
      }),
    ).toBe(false);
    expect(
      shouldIncludeSkillsForChild({
        isZeroOrOneshot: false,
        effectiveAllowedToolIds: ['skill', 'recall_story'],
        policyVisibleToolIds: ['skill', 'recall_story'],
        hasRegisteredCandidates: true,
      }),
    ).toBe(true);

    // End-to-end runAgentWithExplicitSystem verification
    const capturedSystems = new Map<string, string>();
    const generate = vi.fn<GenerateFn>(async () => ({ content: '{}', finishReason: 'stop' }));
    const ports = scriptedNativePorts(generate);
    const origRunChild = ports.runNativeChild;
    ports.runNativeChild = vi.fn(async (input) => {
      capturedSystems.set(input.role, input.systemPrompt);
      return origRunChild(input);
    });
    ports.runNativeOneShot = vi.fn(async (input) => {
      capturedSystems.set(input.source, input.systemPrompt);
      return { content: '{}', nativeEntryId: 'oneshot-skill-check' };
    });

    const { createWorkflowRuntime } = await import('../src/runtime/workflow');
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const parent = runtime.createSession({ agentName: 'leader', projectPath, mode: 'discussion' });

    // Specialist YAML child WITHOUT `skill` in allowedTools -> ZERO `## Available Skills`
    await runtime.runAgentWithExplicitSystem(
      parent.id,
      'researcher-agent',
      { brief: '查证中世纪城堡结构' },
      { allowedTools: ['web_search', 'web_fetch', 'recall_story'] },
    );
    expect(capturedSystems.get('researcher-agent') ?? '').not.toContain('## Available Skills');

    // Zero-tool strict oneshot child -> ZERO `## Available Skills`
    await runtime.runAgentWithExplicitSystem(
      parent.id,
      'adjudicator-agent',
      { brief: '裁决冲突' },
      { allowedTools: [] },
    );
    expect(capturedSystems.get('adjudicator-agent') ?? '').not.toContain('## Available Skills');

    // YAML child explicitly granted `skill` -> DOES receive `## Available Skills`
    await runtime.runAgentWithExplicitSystem(
      parent.id,
      'custom-helper-agent',
      { brief: '使用技能分析' },
      { allowedTools: ['skill', 'recall_story'] },
    );
    expect(capturedSystems.get('custom-helper-agent') ?? '').toContain('## Available Skills');
  });
});
