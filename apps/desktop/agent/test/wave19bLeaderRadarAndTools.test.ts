import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import {
  buildProgressiveMcpToolSurface,
  classifyDisclosureDomain,
  getToolDisclosureThreshold,
  listDeferredDomainCatalog,
  RESIDENT_LEVEL1_TOOL_IDS,
  RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
} from '../src/tool/progressiveDisclosure';
import { toolInputJsonSchema } from '../src/tool/jsonSchema';
import {
  assertToolAllowed,
  classifyTool,
  READONLY_FORBIDDEN_TOOLS,
} from '../src/runtime/toolPolicy';
import {
  normalizeWorkbenchScopeForRequest,
  WRITE_CHAPTER_PREWRITE_REMEDIATION_TOOLS,
} from '../src/tool/workbench';
import {
  buildMainRunConfig,
  buildRuntimeSystemPrompt,
  UNIFIED_METHODOLOGY_RADAR_MARKER,
  UNIFIED_METHODOLOGY_RADAR_SEGMENT,
} from '../src/runtime/workflow/systemPrompt';
import {
  buildLeaderHighFrequencyToolMap,
  LEADER_RESIDENT_LEVEL1_TOOL_IDS,
} from '../src/runtime/workflow/roleToolGuides';
import { buildLearnCrystallizationPrompt } from '../src/skill/learnPrompt';
import { compileSharedStoryContext } from '../src/context/sharedStoryContext';
import {
  registerHindsightReadFacadeProvider,
  UNIFIED_RETRIEVAL_TOOL_IDS,
} from '../src/tool/unified-retrieval';
import {
  appendSessionStateNote,
  buildSessionStateSnapshot,
  formatPinnedCraftGuideReminder,
  registerHindsightOpinionsProvider,
} from '../src/runtime/workflow/sessionStateNote';
import { createDefaultContextState } from '../src/context/contextManager';
import { createSession, getSession } from '../src/agent/session';
import { buildSkillCatalog } from '../src/skill/catalog';
import {
  driftLedgerPath,
  readDriftLedgerSync,
  recordChapterDriftLedger,
  removeChapterFromDriftLedger,
} from '../src/lint/proseStyleDriftLedger';
import type { SessionState, ToolContext } from '../src/types';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeToolCtx(projectPath: string, overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    sessionId: 'sess-w19b',
    messageId: 'msg-w19b',
    projectPath,
    abort: new AbortController().signal,
    ...overrides,
  };
}

function makeSession(projectPath: string, overrides: Partial<SessionState> = {}): SessionState {
  const now = Date.now();
  return {
    id: 'sess-w19b-leader',
    projectPath,
    title: 'Wave 19B Test Session',
    agentName: 'closure',
    status: 'idle',
    permissionMode: 'execution',
    messages: [],
    createdAt: now,
    updatedAt: now,
    context: createDefaultContextState(),
    ...overrides,
  };
}

describe('Wave 19B-2 Lane 2: L0 Radar, L2 Atomic Tools, Path B/C Read Unification & Hazard #8', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
    registerHindsightReadFacadeProvider(null);
    registerHindsightOpinionsProvider(null);
    setExecuteToolFn(null);
  });

  afterEach(() => {
    registerHindsightReadFacadeProvider(null);
    registerHindsightOpinionsProvider(null);
    setExecuteToolFn(null);
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  });

  // ── Phase 1: Trunk ① Unification & Contradiction Cleanup ──

  it('Phase 1.1: six-step-method SKILL.md removes anti-dramaturgy rule and aligns under screenwriting-craft', () => {
    const skillPath = path.join(
      REPO_ROOT,
      'apps/desktop/client/shell/resources/skills/six-step-method/SKILL.md',
    );
    const text = readFileSync(skillPath, 'utf-8');
    expect(text).not.toContain('禁用任何古典名著或学院派术语');
    expect(text).toContain('screenwriting-craft');
  });

  it('Phase 1.2: L0 Unified Conversational Methodology Radar is Leader-only, 100% static (KV-cache safe), and covers all required protocols', async () => {
    const dir = makeTempDir('closure-w19b-radar-');
    tempDirs.push(dir);
    writeFileSync(path.join(dir, 'project.yaml'), 'meta:\n  title: 测试书\n', 'utf-8');

    const configA = await buildMainRunConfig(makeSession(dir, { permissionMode: 'discussion' }));
    const configB = await buildMainRunConfig(makeSession(dir, { permissionMode: 'execution' }));

    // Leader prompt contains the unified radar verbatim and identically across modes (100% static)
    expect(configA.systemPrompt).toContain(UNIFIED_METHODOLOGY_RADAR_MARKER);
    expect(configA.systemPrompt).toContain(UNIFIED_METHODOLOGY_RADAR_SEGMENT);
    expect(configB.systemPrompt).toContain(UNIFIED_METHODOLOGY_RADAR_SEGMENT);

    // Child/worker prompts do NOT receive Leader-only L0 conversational radar
    const childPrompt = await buildRuntimeSystemPrompt(
      makeSession(dir, { agentName: 'reviewer' }),
      [],
    );
    expect(childPrompt).not.toContain(UNIFIED_METHODOLOGY_RADAR_MARKER);

    // Core protocol invariants inside static radar
    expect(UNIFIED_METHODOLOGY_RADAR_SEGMENT).toContain('screenwriting-craft');
    expect(UNIFIED_METHODOLOGY_RADAR_SEGMENT).toContain('skill_resource_read');
    expect(UNIFIED_METHODOLOGY_RADAR_SEGMENT).toContain('Silent-Internalize');
    expect(UNIFIED_METHODOLOGY_RADAR_SEGMENT).toContain('静默调用');
    expect(UNIFIED_METHODOLOGY_RADAR_SEGMENT).not.toContain('仅在作者同意或明确需要时');
    expect(UNIFIED_METHODOLOGY_RADAR_SEGMENT).toContain('record_author_opinion');
    expect(UNIFIED_METHODOLOGY_RADAR_SEGMENT).toContain('/learn');
    expect(UNIFIED_METHODOLOGY_RADAR_SEGMENT).toContain('screenwriting_blueprint_commit');
    expect(UNIFIED_METHODOLOGY_RADAR_SEGMENT).toContain('write_chapter');

    // Keep L0 radar compact
    expect(UNIFIED_METHODOLOGY_RADAR_SEGMENT.length).toBeLessThan(1100);

    // Leader high-frequency tool map remains referentially stable & lists both new L2 tools
    const map1 = buildLeaderHighFrequencyToolMap();
    const map2 = buildLeaderHighFrequencyToolMap();
    expect(map1).toBe(map2);
    expect(map1).toContain('screenwriting_blueprint_commit');
    expect(map1).toContain('record_author_opinion');
  });

  it('Phase 1.3: learnPrompt.ts explicitly states /learn vs Hindsight (record_author_opinion) boundary', () => {
    const prompt = buildLearnCrystallizationPrompt({
      conversationExcerpt: '作者：以后不要用“嘴角微微上扬”。',
      existingProjectSkills: [],
      existingUserSkills: [],
    });
    expect(prompt).toContain('/learn');
    expect(prompt).toContain('.closure/skills/');
    expect(prompt).toContain('record_author_opinion');
    expect(prompt).toContain('Hindsight');
  });

  // ── Phase 2: L2 Deferred Tool Registration & MCP Budget Invariant ──

  it('Phase 2.1: screenwriting_blueprint_commit & record_author_opinion are L2 deferred, Draft-7 clean, and strictly forbidden in readonly/discussion/suggest', () => {
    const bpTool = registry.get('screenwriting_blueprint_commit');
    const opTool = registry.get('record_author_opinion');
    expect(bpTool).toBeDefined();
    expect(opTool).toBeDefined();

    // Pure Draft-7 top-level object JSON schema with zero allOf
    for (const def of [bpTool!, opTool!]) {
      const schema = toolInputJsonSchema(def.parameters);
      expect(schema.type).toBe('object');
      expect(JSON.stringify(schema)).not.toContain('"allOf"');
    }

    // Strictly Level-2 deferred (threshold === 1)
    expect(getToolDisclosureThreshold('screenwriting_blueprint_commit')).toBe(1);
    expect(getToolDisclosureThreshold('record_author_opinion')).toBe(1);
    expect(classifyDisclosureDomain('screenwriting_blueprint_commit')).toBe('plot_structure');
    expect(classifyDisclosureDomain('record_author_opinion')).toBe('writing');

    // Discoverable via deferred domain catalog
    const catalog = listDeferredDomainCatalog(registry.all());
    expect(
      catalog.some(
        (d) => d.domain === 'plot_structure' && d.id === 'screenwriting_blueprint_commit',
      ),
    ).toBe(true);
    expect(catalog.some((d) => d.domain === 'writing' && d.id === 'record_author_opinion')).toBe(
      true,
    );

    // Policy risk classification & READONLY_FORBIDDEN_TOOLS enforcement
    expect(classifyTool('screenwriting_blueprint_commit')).toBe('diff');
    expect(classifyTool('record_author_opinion')).toBe('write');
    expect(READONLY_FORBIDDEN_TOOLS.has('screenwriting_blueprint_commit')).toBe(true);
    expect(READONLY_FORBIDDEN_TOOLS.has('record_author_opinion')).toBe(true);

    for (const toolId of ['screenwriting_blueprint_commit', 'record_author_opinion']) {
      for (const blockedMode of ['readonly', 'discussion', 'suggest'] as const) {
        expect(() => assertToolAllowed({ toolName: toolId, sessionMode: blockedMode })).toThrow();
      }
      for (const allowedMode of ['execution', 'auto'] as const) {
        expect(() =>
          assertToolAllowed({ toolName: toolId, sessionMode: allowedMode }),
        ).not.toThrow();
      }
    }

    // Workbench pre-write remediation & scope normalization parity
    expect(WRITE_CHAPTER_PREWRITE_REMEDIATION_TOOLS).toContain('screenwriting_blueprint_commit');
    const bpScope = normalizeWorkbenchScopeForRequest({
      taskId: 'task-bp',
      goal: 'commit blueprint',
      targets: [],
      toolIds: ['screenwriting_blueprint_commit'],
      termination: { kind: 'task', taskId: 'task-bp' },
    });
    expect(bpScope.targets.some((t) => t.domain === 'field' && t.id === 'creative_brief')).toBe(
      true,
    );
    expect(
      bpScope.targets.some((t) => t.domain === 'file' && t.id === 'settings/writing-rules.json'),
    ).toBe(true);

    const opScope = normalizeWorkbenchScopeForRequest({
      taskId: 'task-op',
      goal: 'record opinion',
      targets: [],
      toolIds: ['record_author_opinion'],
      termination: { kind: 'task', taskId: 'task-op' },
    });
    expect(opScope.targets).toEqual([{ domain: 'derived', id: 'hindsight:author-opinions' }]);
  });

  it('Phase 2.2: Level-1 resident MCP surface stays strictly 30 tools < 64 KiB and Wave 6 six readonly facades stay intact', () => {
    expect(RESIDENT_LEVEL1_TOOL_IDS).toHaveLength(30);
    expect(LEADER_RESIDENT_LEVEL1_TOOL_IDS).toHaveLength(30);
    expect(UNIFIED_RETRIEVAL_TOOL_IDS).toHaveLength(6);

    const surface = buildProgressiveMcpToolSurface(registry.all());
    expect(surface.residentCount).toBe(30);
    expect(surface.residentBytes).toBeLessThan(RESIDENT_MCP_SCHEMA_BUDGET_BYTES);
    expect(surface.withinBudget).toBe(true);
    expect(surface.entries.map((t) => t.name)).not.toContain('screenwriting_blueprint_commit');
    expect(surface.entries.map((t) => t.name)).not.toContain('record_author_opinion');
  });

  it('Phase 2.3: screenwriting-craft SKILL.md frontmatter allowed-tools lists both public L2 tools', () => {
    const skillPath = path.join(
      REPO_ROOT,
      'apps/desktop/client/shell/resources/skills/screenwriting-craft/SKILL.md',
    );
    const text = readFileSync(skillPath, 'utf-8');
    const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    expect(fmMatch).not.toBeNull();
    expect(fmMatch![1]).toContain('screenwriting_blueprint_commit');
    expect(fmMatch![1]).toContain('record_author_opinion');
  });

  it('Phase 2.4 (Finding #6a): toolExecution.ts Fail-Closes missing/cross-project sessions to discussion and forwards readContext + clamped track', () => {
    const toolExecPath = path.join(
      REPO_ROOT,
      'apps/desktop/client/shell/main/ipc/toolExecution.ts',
    );
    const src = readFileSync(toolExecPath, 'utf-8');

    const fnStart = src.indexOf('export function resolveBoundSessionPermissionMode(');
    const recStart = src.indexOf("register('record_author_opinion'");
    const hsStart = src.indexOf('const hindsightReadSummaryHandler: ToolHandler');
    const hsEnd = src.indexOf('const WORKBENCH_DERIVED_WRITES');
    expect(fnStart).toBeGreaterThan(0);
    expect(recStart).toBeGreaterThan(fnStart);
    expect(hsStart).toBeGreaterThan(recStart);
    expect(hsEnd).toBeGreaterThan(hsStart);

    const resolveBlock = src.slice(fnStart, recStart);
    const recordBlock = src.slice(recStart, hsStart);
    const hindsightBlock = src.slice(hsStart, hsEnd);

    // Fail-Closed permission resolution: missing or cross-project session NEVER falls back to 'execution'
    expect(resolveBlock).toContain('normalizeProjectDirForSessionMatch(session.projectPath)');
    expect(resolveBlock).toContain('normalizeProjectDirForSessionMatch(projectDir)');
    expect(resolveBlock).toContain("return 'discussion';");
    expect(resolveBlock).toContain("return session.permissionMode ?? 'discussion';");
    expect(recordBlock).not.toContain("?? 'execution'");
    expect(recordBlock).toContain('resolveBoundSessionPermissionMode(ctx.projectDir, liveSession)');

    // Forward readContext to BOTH handleRecordAuthorOpinionTool and queryHindsightSummaryForReadFacade
    const recordCode = recordBlock.replace(/\/\/.*$/gm, '');
    expect(recordCode).toContain('readContext: ctx.readContext');
    // Finding R1 (#1265): NEVER copy untrusted ctx.params.chapterId into opinionCtx.chapterId
    expect(recordCode).not.toContain('chapterId');
    expect(hindsightBlock).toContain('readContext: ctx.readContext');
    // Strict sessionTrack && targetTrack dual-track clamp prevents caller chapterId self-escalation
    expect(hindsightBlock).toContain('allowFor() && (!chapterId || allowFor(chapterId))');
    expect(hindsightBlock).toContain(
      'doesEffectiveRatingTrackAllowAdult(shadowReg.effectiveRatingTrack)',
    );
  });

  // ── Phase 3: Bug F Fixes, Path B/C Read Unification, Session State & Hazard #8 ──

  it('Phase 3.1 (Bug F): sharedStoryContext reads real emotionPointSchema keys, preserves scene title+summary+craftBlueprint, and matches info_release_map by sceneRef', async () => {
    const dir = makeTempDir('closure-w19b-bugf-');
    tempDirs.push(dir);
    const projectYaml = [
      'meta:',
      '  title: 雾港回声',
      '  author: 测试作者',
      'novel:',
      '  chapters:',
      '    - id: ch-0001',
      '      title: 第一章 雨夜交接',
      '      status: draft',
      'episode_outlines:',
      '  - id: ep-01',
      '    index: 1',
      '    title: 第一幕 码头暗影',
      '    chapterId: ch-0001',
      '    summary: 沈墨夜访码头验货',
      'scene_graph:',
      '  nodes:',
      '    - id: sc-01',
      '      episodeId: ep-01',
      '      storyTime: 1',
      '      presentationOrder:',
      '        chapter: 1',
      '        pos: 0',
      '      role: normal',
      '      title: 码头验货',
      '      summary: 沈墨发现货箱夹层藏有旧徽章，装作无事套话',
      '      craftBlueprint:',
      '        weight: heavy_dramatize',
      '        goal: 沈墨想验出货箱真伪而不打草惊蛇',
      '        polarity:',
      '          entry: 试探信任',
      '          turnPoint: 摸出夹层旧警徽',
      '          exit: 暗生杀机',
      'emotion_curve:',
      '  points:',
      '    - id: emo-1',
      '      refType: scene',
      '      refId: sc-01',
      '      sceneMood: 压抑暗涌',
      '      characters:',
      '        - characterId: char-shen',
      '          emotion: 警惕',
      '          emotionEnd: 寒意骤生',
      'info_release_map:',
      '  entries:',
      '    - id: ir-1',
      '      sceneRef: sc-01',
      '      reveal: 货箱夹层有旧警徽',
      '      withhold: 真正买家的姓名',
      '      dramaticIrony: 读者知道码头监工已在暗处盯梢',
    ].join('\n');
    writeFileSync(path.join(dir, 'project.yaml'), projectYaml, 'utf-8');

    const compiled = await compileSharedStoryContext({
      projectPath: dir,
      targetChapterId: 'ch-0001',
      targetEpisodeId: 'ep-01',
      includeL2: true,
    });

    const l1 = compiled.formattedL1;
    const l2 = compiled.formattedL2;
    // Bug F.1: real emotionPointSchema keys in L1 arcsAndEmotionDriftSummary
    expect(l1).toContain('sc-01');
    expect(l1).toContain('压抑暗涌');
    expect(l1).toContain('char-shen:警惕→寒意骤生');
    // Bug F.2: preserves BOTH title AND summary + craftBlueprint highlights in L2
    expect(l2).toContain('码头验货');
    expect(l2).toContain('沈墨发现货箱夹层藏有旧徽章');
    expect(l2).toContain('heavy_dramatize');
    expect(l2).toContain('试探信任→暗生杀机');
    // Bug F.3: matches info_release_map.entries by sceneRef ∈ epSceneIds without episodeId
    expect(l2).toContain('货箱夹层有旧警徽');
    expect(l2).toContain('真正买家的姓名');
    expect(l2).toContain('码头监工已在暗处盯梢');
  });

  it('Phase 3.2: search_craft boosts creative_preferences.pinnedCraftGuideIds to top with [已钉选] tag', async () => {
    const dir = makeTempDir('closure-w19b-craft-');
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, 'project.yaml'),
      [
        'meta:',
        '  title: 钉选手艺测试',
        'creative_preferences:',
        '  pinnedCraftGuideIds:',
        '    - guide-subtext',
      ].join('\n'),
      'utf-8',
    );

    setExecuteToolFn(async (toolId) => {
      if (toolId === 'craft_catalog_read') {
        return {
          title: 'craft_catalog_read',
          output: [
            '- [guide-pacing] 节奏控制总览 — 商业爽点节拍',
            '- [guide-subtext] 潜台词对话法 — 人物言不由衷的张力',
            '- [guide-hook] 章末钩子设计 — 追更驱动',
          ].join('\n'),
          metadata: { ok: true },
        };
      }
      if (toolId === 'query_craft') {
        return {
          title: 'query_craft',
          output: [
            '1. [guide-hook] 章末悬念构造：拉满期待值',
            '2. [guide-subtext] 潜台词对话法：避免直白倾诉',
          ].join('\n'),
          metadata: { ok: true },
        };
      }
      throw new Error(`unexpected remote tool: ${toolId}`);
    });

    const tool = registry.get('search_craft')!;
    const catalogRes = await tool.execute({ mode: 'catalog' }, makeToolCtx(dir));
    const catalogLines = catalogRes.output.split('\n').filter((l) => l.trim().startsWith('- '));
    expect(catalogLines[0]).toContain('[已钉选]');
    expect(catalogLines[0]).toContain('guide-subtext');
    expect(catalogLines[1]).not.toContain('[已钉选]');

    const craftRes = await tool.execute({ mode: 'craft', query: '对话' }, makeToolCtx(dir));
    const craftLines = craftRes.output.split('\n').filter((l) => /^\d+\.\s+/.test(l.trim()));
    expect(craftLines[0]).toContain('[已钉选]');
    expect(craftLines[0]).toContain('guide-subtext');
    expect(craftLines[1]).not.toContain('[已钉选]');
  });

  it('Phase 3.3: inspect_world(writing_rules) and recall_story(memory) append pure-read Hindsight summary and never mask source-changed', async () => {
    const dir = makeTempDir('closure-w19b-hindsight-');
    tempDirs.push(dir);
    writeFileSync(path.join(dir, 'project.yaml'), 'meta:\n  title: Hindsight只读测试\n', 'utf-8');

    registerHindsightReadFacadeProvider(async ({ allowAdult }) => ({
      hasHindsightData: true,
      markdown: allowAdult
        ? '【作者偏好】允许深描亲密张力'
        : '【作者偏好】禁止使用“微微一笑”，改用具体肢体动作',
    }));

    setExecuteToolFn(async (toolId) => {
      if (toolId === 'memory_query') {
        return {
          title: 'memory_query',
          output: '【故事记忆】主线围绕旧港失踪案。',
          metadata: { ok: true },
        };
      }
      return { title: toolId, output: 'ok', metadata: { ok: true } };
    });

    const inspectWorld = registry.get('inspect_world')!;
    const wrRes = await inspectWorld.execute({ mode: 'writing_rules' }, makeToolCtx(dir));
    expect(wrRes.output).toContain('禁止使用“微微一笑”');

    const recallStory = registry.get('recall_story')!;
    const memRes = await recallStory.execute({ mode: 'memory', query: '旧港' }, makeToolCtx(dir));
    expect(memRes.output).toContain('主线围绕旧港失踪案');
    expect(memRes.output).toContain('禁止使用“微微一笑”');

    // Verify source-changed on primary memory_query is NEVER masked by Hindsight
    setExecuteToolFn(async () => ({
      title: 'memory_query',
      output: '阅读范围已变化',
      metadata: {
        ok: false,
        reason: 'read-context-unavailable:source-changed',
        readContextStatus: 'unavailable',
      },
    }));
    const driftRes = await recallStory.execute({ mode: 'memory', query: '旧港' }, makeToolCtx(dir));
    expect(driftRes.metadata?.reason).toContain('source-changed');
    expect(driftRes.output).not.toContain('禁止使用“微微一笑”');
  });

  it('Phase 3.4: sessionStateNote injects <=300-char pinnedCraftGuideIds reminder, Hindsight opinions block, and active-target L2 slice', async () => {
    const dir = makeTempDir('closure-w19b-sess-');
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, 'project.yaml'),
      [
        'meta:',
        '  title: 战术注入测试',
        'creative_preferences:',
        '  pinnedCraftGuideIds:',
        '    - guide-subtext',
        '    - guide-scene-turn',
        'novel:',
        '  chapters:',
        '    - id: ch-0001',
        '      title: 第一章 夜渡',
        '      status: draft',
        'episode_outlines:',
        '  - id: ep-01',
        '    index: 1',
        '    title: 第一集 夜渡寒江',
        '    chapterId: ch-0001',
        '    summary: 主角夜渡寒江避开搜查',
        'scene_graph:',
        '  nodes:',
        '    - id: sc-01',
        '      episodeId: ep-01',
        '      storyTime: 1',
        '      presentationOrder:',
        '        chapter: 1',
        '        pos: 0',
        '      role: normal',
        '      title: 渡口盘查',
        '      summary: 主角藏起密信与守军周旋',
        '      craftBlueprint:',
        '        weight: heavy_dramatize',
        '        goal: 瞒过搜查顺利登船',
        '        polarity:',
        '          entry: 镇定掩饰',
        '          turnPoint: 巡检兵扯开包裹角',
        '          exit: 身份暴露',
      ].join('\n'),
      'utf-8',
    );

    // Reminder budget test
    const longReminder = formatPinnedCraftGuideReminder(
      Array.from({ length: 25 }, (_, i) => `craft-guide-very-long-identifier-item-${i}`),
    );
    expect(longReminder.length).toBeLessThanOrEqual(300);

    registerHindsightOpinionsProvider(async () => '【有效作者偏好】对话多用潜台词，禁水字数。');

    const session = createSession({
      projectPath: dir,
      agentName: 'closure',
      permissionMode: 'execution',
    });
    const snapshotText = buildSessionStateSnapshot({
      session,
      pinnedCraftGuideIds: ['guide-subtext', 'guide-scene-turn'],
      hindsightOpinionsBlock: '【有效作者偏好】对话多用潜台词，禁水字数。',
      activeTargetTacticalSlice: '场景：渡口盘查（镇定掩饰→身份暴露）',
    });
    expect(snapshotText).toContain('guide-subtext');
    expect(snapshotText).toContain('对话多用潜台词');
    expect(snapshotText).toContain('渡口盘查');

    // End-to-end appendSessionStateNote auto-loads pinnedCraftGuideIds, Hindsight provider, and active-target L2 slice
    const catalog = await buildSkillCatalog(dir, []);
    await appendSessionStateNote(
      session,
      catalog,
      (async () => {
        throw new Error('unused generate');
      }) as never,
      undefined,
      false,
      {
        signal: new AbortController().signal,
        targetChapterId: 'ch-0001',
        targetEpisodeId: 'ep-01',
      },
    );
    const liveSession = getSession(session.id) ?? session;
    const noteMsg = liveSession.messages.find(
      (m) =>
        m.kind === 'session_state_note' ||
        (typeof m.content === 'string' && m.content.includes('<session_state')),
    );
    expect(noteMsg).toBeDefined();
    const noteContent = String(noteMsg!.content);
    expect(noteContent).toContain('guide-subtext');
    expect(noteContent).toContain('对话多用潜台词');
    expect(noteContent).toContain('渡口盘查');
    expect(noteContent).toContain('镇定掩饰→身份暴露');
  });

  it('Phase 3.5 (Hazard #8): removeChapterFromDriftLedger removes chapter atomically, skips missing file, and short-circuits 00000 sandbox', () => {
    const dir = makeTempDir('closure-w19b-drift-');
    tempDirs.push(dir);

    // 1. Missing file -> skips cleanly and NEVER lazily creates drift-ledger.json
    const missingRes = removeChapterFromDriftLedger(dir, 'ch-0001');
    expect(missingRes.removed).toBe(false);
    expect(missingRes.skippedReason).toBe('missing_ledger');
    expect(existsSync(driftLedgerPath(dir))).toBe(false);

    // 2. Populated ledger -> atomically removes target chapter (even with .md suffix) and keeps others
    recordChapterDriftLedger({
      projectPath: dir,
      chapterId: 'ch-0001',
      text: '雨点砸在铁皮檐上，沈墨把湿透的风衣扣紧，抬眼望向码头尽头摇晃的红灯笼。“货到了吗？”他问。',
      permissionMode: 'execution',
    });
    recordChapterDriftLedger({
      projectPath: dir,
      chapterId: 'ch-0002',
      text: '天亮前雾还没散，驳船靠岸发出低沉撞击声，搬运工推着木箱快步穿过栈桥。',
      permissionMode: 'execution',
    });
    expect(existsSync(driftLedgerPath(dir))).toBe(true);
    expect(readDriftLedgerSync(dir).entries.map((e) => e.chapterId)).toEqual([
      'ch-0001',
      'ch-0002',
    ]);

    const removedRes = removeChapterFromDriftLedger(dir, 'ch-0001.md');
    expect(removedRes.removed).toBe(true);
    expect(removedRes.removedCount).toBe(1);
    const after = readDriftLedgerSync(dir);
    expect(after.entries.map((e) => e.chapterId)).toEqual(['ch-0002']);

    // 3. Removing non-existent chapter -> chapter_not_present, preserves remaining entries
    const notFoundRes = removeChapterFromDriftLedger(dir, 'ch-9999');
    expect(notFoundRes.removed).toBe(false);
    expect(notFoundRes.skippedReason).toBe('chapter_not_present');
    expect(readDriftLedgerSync(dir).entries.map((e) => e.chapterId)).toEqual(['ch-0002']);

    // 4. 00000 Showcase Sandbox -> short-circuits with zero disk modification
    const sandboxDir = path.join(dir, '00000');
    mkdirSync(path.join(sandboxDir, '.closure', 'lint'), { recursive: true });
    writeFileSync(
      driftLedgerPath(sandboxDir),
      readFileSync(driftLedgerPath(dir), 'utf-8'),
      'utf-8',
    );
    const sandboxRes = removeChapterFromDriftLedger(sandboxDir, 'ch-0002');
    expect(sandboxRes.removed).toBe(false);
    expect(sandboxRes.skippedReason).toBe('showcase_sandbox');
    expect(readDriftLedgerSync(sandboxDir).entries.map((e) => e.chapterId)).toEqual(['ch-0002']);
  });
});
