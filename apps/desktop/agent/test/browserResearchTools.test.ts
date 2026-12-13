import { afterEach, describe, expect, it } from 'vitest';
import { RESEARCH_TOOL_POLICY } from '@closure/shared-contracts/server';
import { BROWSER_TOOL_IDS } from '@closure/shared-contracts/contracts/browser-research';
import { registerBuiltinTools } from '../src/tool/builtin';
import { browserResearchTools, mediaResearchTools } from '../src/tool/browser-research';
import { RESEARCHER_ALLOWED_TOOLS } from '../src/tool/dispatch-researcher';
import { registry } from '../src/tool/registry';
import { isRemoteProxyTool, setExecuteToolFn } from '../src/tool/remote';
import { classifyTool, filterToolsForPolicy } from '../src/runtime/toolPolicy';
import { builtinToolDescriptor, resolvePersistingEffects } from '../src/gateway/dispatch';

const ALL_RESEARCH_MEDIA_TOOL_IDS = [
  ...BROWSER_TOOL_IDS,
  'media_observe',
  'media_subtitles',
  'research_media_candidate',
] as const;

const VALID_OBSERVATION_TOKEN = 'a'.repeat(64);
const VALID_SESSION_UUID = '11111111-2222-4333-8444-555555555555';

afterEach(() => {
  setExecuteToolFn(undefined);
  registry.__clearForTest();
});

describe('browser & media research tools — 注册、代理转发与白名单边界', () => {
  it('注册全部 8 个浏览器/媒体研究代理工具，纳入 researcher 白名单，并禁止 takeover/resume/save_craft_doc', async () => {
    registerBuiltinTools();

    expect(browserResearchTools.map((t) => t.id)).toEqual([...BROWSER_TOOL_IDS]);
    expect(mediaResearchTools.map((t) => t.id).sort()).toEqual([
      'media_observe',
      'media_subtitles',
      'research_media_candidate',
    ]);

    const calls: Array<{ toolId: string; params: unknown; projectDir: string; sessionId: string }> =
      [];
    setExecuteToolFn(async (toolId, params, ctx) => {
      calls.push({ toolId, params, projectDir: ctx.projectDir, sessionId: ctx.sessionId });
      return { title: toolId, output: JSON.stringify({ ok: true, toolId }) };
    });

    const controller = new AbortController();
    const ctx = {
      projectPath: '/tmp/synthetic-project',
      sessionId: 'sess-research-1',
      abort: controller.signal,
    };

    for (const id of ALL_RESEARCH_MEDIA_TOOL_IDS) {
      const tool = registry.get(id);
      expect(tool, `${id} must be registered`).toBeDefined();
      expect(isRemoteProxyTool(tool!), `${id} must be a remote proxy`).toBe(true);
      expect(RESEARCHER_ALLOWED_TOOLS, `${id} must be in RESEARCHER_ALLOWED_TOOLS`).toContain(id);
    }

    // No model takeover/resume tools and no formal write/curation tools in researcher whitelist.
    expect(registry.get('browser_takeover')).toBeUndefined();
    expect(registry.get('browser_resume')).toBeUndefined();
    expect(RESEARCHER_ALLOWED_TOOLS).not.toContain('browser_takeover');
    expect(RESEARCHER_ALLOWED_TOOLS).not.toContain('browser_resume');
    expect(RESEARCHER_ALLOWED_TOOLS).not.toContain('save_craft_doc');
    expect(RESEARCHER_ALLOWED_TOOLS).not.toContain('write_file');
    expect(RESEARCHER_ALLOWED_TOOLS).not.toContain('chapter_write');

    // Verify actual proxy forwarding for browser_start & research_media_candidate.
    const startTool = registry.get('browser_start')!;
    const startRes = await startTool.execute({ url: 'https://public.example/' }, ctx);
    expect(JSON.parse(startRes.output)).toEqual({ ok: true, toolId: 'browser_start' });

    const candidateTool = registry.get('research_media_candidate')!;
    const candRes = await candidateTool.execute({ observationToken: VALID_OBSERVATION_TOKEN }, ctx);
    expect(JSON.parse(candRes.output)).toEqual({ ok: true, toolId: 'research_media_candidate' });

    expect(calls).toEqual([
      {
        toolId: 'browser_start',
        params: { url: 'https://public.example/' },
        projectDir: '/tmp/synthetic-project',
        sessionId: 'sess-research-1',
      },
      {
        toolId: 'research_media_candidate',
        params: { observationToken: VALID_OBSERVATION_TOKEN },
        projectDir: '/tmp/synthetic-project',
        sessionId: 'sess-research-1',
      },
    ]);
  });

  it('静态权限/持久化效果映射精确一致，readonly 可取证且不获 save_craft_doc，并拒绝模型自报 consumed/owner 字段', () => {
    registerBuiltinTools();

    // Readonly policy keeps all 8 research tools but blocks save_craft_doc.
    const readonlyTools = filterToolsForPolicy({
      tools: registry.all(),
      sessionMode: 'readonly',
    });
    const readonlyIds = new Set(readonlyTools.map((t) => t.id));
    for (const id of ALL_RESEARCH_MEDIA_TOOL_IDS) {
      expect(classifyTool(id), `${id} capability`).toBe('read');
      expect(readonlyIds.has(id), `${id} should be visible in readonly`).toBe(true);
    }
    expect(classifyTool('save_craft_doc')).toBe('write');
    expect(readonlyIds.has('save_craft_doc')).toBe(false);

    // Static persisting effects & builtin revision descriptor match RESEARCH_TOOL_POLICY.
    expect(resolvePersistingEffects('browser_start', { url: 'https://public.example/' })).toEqual([
      'write',
    ]);
    expect(resolvePersistingEffects('browser_action', { sessionId: VALID_SESSION_UUID })).toEqual([
      'write',
    ]);
    expect(resolvePersistingEffects('browser_observe', { sessionId: VALID_SESSION_UUID })).toEqual([
      'write',
    ]);
    expect(resolvePersistingEffects('browser_list', {})).toEqual([]);
    expect(resolvePersistingEffects('browser_close', { sessionId: VALID_SESSION_UUID })).toEqual(
      [],
    );
    expect(resolvePersistingEffects('media_observe', { materialId: 'mat-0123456789ab' })).toEqual([
      'write',
    ]);
    expect(resolvePersistingEffects('media_subtitles', { materialId: 'mat-0123456789ab' })).toEqual(
      [],
    );
    // research_media_candidate without candidates is a pure taxonomy read (no persisting effect).
    expect(
      resolvePersistingEffects('research_media_candidate', {
        observationToken: VALID_OBSERVATION_TOKEN,
      }),
    ).toEqual([]);
    expect(
      resolvePersistingEffects('research_media_candidate', {
        observationToken: VALID_OBSERVATION_TOKEN,
        candidates: [{}],
      }),
    ).toEqual(['write']);

    for (const id of ALL_RESEARCH_MEDIA_TOOL_IDS) {
      const tool = registry.get(id)!;
      const desc = builtinToolDescriptor(tool);
      expect(desc).toContain(`|managed-evidence:${String(RESEARCH_TOOL_POLICY[id].persists)}`);
    }

    // Strict input schemas reject model self-reported consumed / modalities / owner / path fields.
    const candidateSchema = registry.get('research_media_candidate')!.parameters;
    expect(candidateSchema.safeParse({ observationToken: VALID_OBSERVATION_TOKEN }).success).toBe(
      true,
    );
    const validCandidate = {
      claim: {
        condensed: '有界首屏构图强化开场张力。',
        points: ['聚焦单一视觉焦点'],
        scenarios: ['开场定调'],
        counterexamples: [],
      },
      category: 'qingxu',
      termId: 'term-01234567',
      confidence: 0.7,
      tags: ['构图'],
      observation: '观察到首屏留白与前景高对比。',
      limitations: ['仅观察单帧视口。'],
    };
    expect(
      candidateSchema.safeParse({
        observationToken: VALID_OBSERVATION_TOKEN,
        candidates: [validCandidate],
      }).success,
    ).toBe(true);

    for (const forged of [
      { observationToken: VALID_OBSERVATION_TOKEN, consumed: true },
      { observationToken: VALID_OBSERVATION_TOKEN, actualModalities: ['screenshots'] },
      { observationToken: VALID_OBSERVATION_TOKEN, owner: { projectId: 'p1' } },
      { observationToken: VALID_OBSERVATION_TOKEN, projectPath: '/etc' },
      {
        observationToken: VALID_OBSERVATION_TOKEN,
        candidates: [{ ...validCandidate, consumed: true }],
      },
      {
        observationToken: VALID_OBSERVATION_TOKEN,
        candidates: [{ ...validCandidate, mediaEvidence: {} }],
      },
    ]) {
      expect(candidateSchema.safeParse(forged).success, JSON.stringify(forged)).toBe(false);
    }

    // Browser and media schemas also reject forged host-authority fields.
    expect(
      registry.get('browser_start')!.parameters.safeParse({
        url: 'https://public.example/',
        owner: 'forged',
      }).success,
    ).toBe(false);
    expect(
      registry.get('browser_list')!.parameters.safeParse({
        parentId: 'forged',
      }).success,
    ).toBe(false);
    expect(
      registry.get('media_observe')!.parameters.safeParse({
        materialId: 'mat-0123456789ab',
        range: { startMs: 0, endMs: 1000 },
        mode: 'frames',
        projectPath: '/forged',
      }).success,
    ).toBe(false);
    expect(
      registry.get('media_subtitles')!.parameters.safeParse({
        materialId: 'mat-0123456789ab',
        range: { startMs: 0, endMs: 1000 },
        maxCues: 10,
        maxBytes: 1024,
        consumed: true,
      }).success,
    ).toBe(false);
  });
});
