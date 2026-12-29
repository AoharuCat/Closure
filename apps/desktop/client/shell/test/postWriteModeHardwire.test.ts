import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  setDefaultChapterChainPostWriteMode,
  type ChapterChainPostWriteMode,
  type CheckpointPolicy,
  type WorkflowRuntime,
} from '@closure/desktop-agent';
import {
  allowWritableProjectRoot,
  revokeWritableProjectRoot,
} from '@closure/shell-core/core/pathGuard';
import { resolveChapterChainPostWriteMode } from '../../../agent/src/nodes/chapter-chain';
import { buildNativeLiveToolContext } from '../../../agent/src/runtime/workflow/nativeToolContextBuilder';
import { executeChapterWorkflow } from '../../../agent/src/tool/write-chapter';
import type { ChapterCheckpointProfile, PostWriteModePreference } from '@closure/shared-contracts';
import { createStreamMessageHandler } from '../main/ipc/agentIpc/streamMessageIpc';

const tempDirs: string[] = [];

function makeTempProject(postWriteDepth: 'full' | 'adaptive'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-postwrite-hardwire-'));
  tempDirs.push(dir);
  allowWritableProjectRoot(dir);
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  writeFileSync(
    path.join(dir, 'project.yaml'),
    [
      'meta:',
      '  id: "proj-postwrite-hardwire"',
      '  name: "硬透传回归测试书"',
      '  type: "novel"',
      '  version: 1',
      '  created_at: "2026-12-26T00:00:00Z"',
      '  updated_at: "2026-12-26T00:00:00Z"',
      'storyboard:',
      '  scenes: []',
      'creative_brief:',
      '  rawRequirement: "长安夜雨密案"',
      'creative_preferences:',
      `  post_write_depth: "${postWriteDepth}"`,
      'novel:',
      '  chapters: []',
      'asset_cards:',
      '  - id: "char-protag"',
      '    type: "character"',
      '    name: "沈砚"',
      '    role: "protagonist"',
      '    summary: "冷静推理的刑部录事"',
      'episode_outlines:',
      '  - id: "ep-1"',
      '    index: 0',
      '    title: "第一集 雨夜开局"',
      '    core_event: "沈砚在茶肆撞见密信交接并追查失踪线人"',
      'scene_graph:',
      '  nodes:',
      '    - id: "sc-1"',
      '      episodeId: "ep-1"',
      '      title: "茶肆撞见密信"',
      '      summary: "沈砚察觉暗号并截留残页"',
      '      storyTime: 10',
      '      presentationOrder:',
      '        chapter: 1',
      '        pos: 0',
      '      assetRefs:',
      '        - "char-protag"',
      '  edges: []',
      '  lines: []',
    ].join('\n'),
    'utf8',
  );
  return dir;
}

function makeWorkflowTestEnv(
  projectPath: string,
  turnPostWriteMode: PostWriteModePreference | undefined,
  turnCheckpointProfileOverride?: ChapterCheckpointProfile,
) {
  const captured: Array<{
    initialArtifacts: Record<string, unknown>;
    options: {
      postWriteMode?: ChapterChainPostWriteMode;
      projectPostWriteDepth?: 'full' | 'adaptive';
      mode?: CheckpointPolicy;
    };
  }> = [];

  const skillExecutor = {
    resolveNativeReadContext: vi.fn(async () => ({
      status: 'qualified' as const,
      context: {
        version: 1 as const,
        h: { kind: 'whole-book-author-plan' as const },
        pov: { kind: 'author' as const },
        t: { kind: 'unknown' as const },
        presentationOrder: { orderedEpisodeIds: ['ep-1'] },
      },
    })),
    observeNativeChapterWorldSource: vi.fn(async () => ({ status: 'absent' as const })),
    prepareChapterOperation: vi.fn(async () => undefined),
    runChapterChain: vi.fn(
      async (
        _sessionId: string,
        initialArtifacts: Record<string, unknown>,
        options?: {
          postWriteMode?: ChapterChainPostWriteMode;
          projectPostWriteDepth?: 'full' | 'adaptive';
          mode?: CheckpointPolicy;
        },
      ) => {
        captured.push({
          initialArtifacts: { ...initialArtifacts },
          options: { ...(options ?? {}) },
        });
        return {
          status: 'completed' as const,
          runId: 'run-hardwire-1',
          completedNodes: [],
          errors: [],
        };
      },
    ),
  };

  const ctx = buildNativeLiveToolContext({
    args: {
      sessionId: 'sess-hardwire',
      session: {
        id: 'sess-hardwire',
        agentName: 'writer',
        projectPath,
        permissionMode: 'execution',
        messages: [],
        children: [],
        status: 'running',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      requestId: 'turn:sess-hardwire:1',
      tools: [],
      modelRef: undefined,
      abort: new AbortController().signal,
      postWriteMode: turnPostWriteMode,
      ...(turnCheckpointProfileOverride !== undefined
        ? { checkpointProfileOverride: turnCheckpointProfileOverride }
        : {}),
    },
    call: {
      callId: 'call-write-1',
      callIndex: 0,
      sourceMessageId: 'msg-1',
      toolName: 'write_chapter',
      args: {},
    },
    ports: {} as never,
    nativeTurnReference: {
      sessionId: 'sess-hardwire',
      originalRequestId: 'turn:sess-hardwire:1',
    },
    ephemeralCarrier: false,
    solverScopeFor: () => undefined,
    skillExecutor: skillExecutor as never,
    questionChannel: {} as never,
  });

  return { ctx, captured };
}

afterEach(() => {
  setDefaultChapterChainPostWriteMode(null);
  delete process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      revokeWritableProjectRoot(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('postWriteMode runtime hard-wiring', () => {
  it('forwards agent:stream-message postWriteMode into write_chapter context with priority: tool arg > turn override > global default > full_5axis', async () => {
    const projectPath = makeTempProject('adaptive');
    const streamCalls: Array<{ sessionId: string; postWriteMode?: PostWriteModePreference }> = [];
    const fakeRuntime = {
      getSession: (id: string) => ({
        id,
        projectPath,
        permissionMode: 'execution',
        messages: [],
      }),
      streamMessage: vi.fn(
        async (input: { sessionId: string; postWriteMode?: PostWriteModePreference }) => {
          streamCalls.push({ sessionId: input.sessionId, postWriteMode: input.postWriteMode });
        },
      ),
    } as unknown as WorkflowRuntime;

    const handler = createStreamMessageHandler(fakeRuntime, () => null);
    const resCompact = await handler(undefined, {
      sessionId: 'sess-1',
      content: '开写第一章',
      postWriteMode: 'compact_budgeted',
    });
    expect(resCompact).toEqual({ status: 'completed' });
    expect(streamCalls[0]).toEqual({ sessionId: 'sess-1', postWriteMode: 'compact_budgeted' });

    const resInherited = await handler(undefined, { sessionId: 'sess-1', content: '继续' });
    expect(resInherited).toEqual({ status: 'completed' });
    expect(streamCalls[1]).toEqual({ sessionId: 'sess-1', postWriteMode: undefined });

    await expect(
      handler(undefined, {
        sessionId: 'sess-1',
        content: '非法档位',
        postWriteMode: 'invalid_mode' as PostWriteModePreference,
      }),
    ).rejects.toThrow('stream-message-invalid:postWriteMode');

    // Priority 1 vs 2 vs 3: explicit tool arg > turn override > global default > full_5axis
    setDefaultChapterChainPostWriteMode('full_5axis');
    const turnCompactEnv = makeWorkflowTestEnv(projectPath, 'compact_budgeted');
    expect(turnCompactEnv.ctx.postWriteModeOverride).toBe('compact_budgeted');

    const firstRes = await executeChapterWorkflow(
      {
        episodeId: 'ep-1',
        chapterBrief: { goal: '沈砚截留密信' },
        enforceReadinessValve: false,
      },
      turnCompactEnv.ctx,
    );
    expect(firstRes.metadata?.type).not.toBe('prewrite-readiness-blocked');
    expect(turnCompactEnv.captured[0]?.initialArtifacts['post_write_mode']).toBe(
      'compact_budgeted',
    );
    expect(turnCompactEnv.captured[0]?.options.postWriteMode).toBe('compact_budgeted');
    expect(resolveChapterChainPostWriteMode(turnCompactEnv.captured[0]?.options)).toBe(
      'compact_budgeted',
    );

    // Explicit tool arg overrides turn override
    await executeChapterWorkflow(
      {
        episodeId: 'ep-1',
        chapterBrief: { goal: '沈砚截留密信' },
        enforceReadinessValve: false,
        postWriteMode: 'full_5axis',
      },
      turnCompactEnv.ctx,
    );
    expect(turnCompactEnv.captured[1]?.initialArtifacts['post_write_mode']).toBe('full_5axis');
    expect(turnCompactEnv.captured[1]?.options.postWriteMode).toBe('full_5axis');
    expect(resolveChapterChainPostWriteMode(turnCompactEnv.captured[1]?.options)).toBe(
      'full_5axis',
    );

    // No tool arg & no turn override -> inherits global defaultPostWriteMode
    setDefaultChapterChainPostWriteMode('compact_budgeted');
    const inheritGlobalEnv = makeWorkflowTestEnv(projectPath, undefined);
    await executeChapterWorkflow(
      {
        episodeId: 'ep-1',
        chapterBrief: { goal: '沈砚截留密信' },
        enforceReadinessValve: false,
      },
      inheritGlobalEnv.ctx,
    );
    expect(inheritGlobalEnv.captured[0]?.options.postWriteMode).toBeUndefined();
    expect(resolveChapterChainPostWriteMode(inheritGlobalEnv.captured[0]?.options)).toBe(
      'compact_budgeted',
    );
  });

  it('hard-locks full_5axis when project post_write_depth is full even under turn and global compact_budgeted overrides', async () => {
    const fullProjectPath = makeTempProject('full');
    setDefaultChapterChainPostWriteMode('compact_budgeted');

    const env = makeWorkflowTestEnv(fullProjectPath, 'compact_budgeted');
    const lockedRes = await executeChapterWorkflow(
      {
        episodeId: 'ep-1',
        chapterBrief: { goal: '沈砚截留密信' },
        enforceReadinessValve: false,
      },
      env.ctx,
    );
    expect(lockedRes.metadata?.type).not.toBe('prewrite-readiness-blocked');
    expect(env.captured[0]?.initialArtifacts['post_write_mode']).toBe('full_5axis');
    expect(env.captured[0]?.options.projectPostWriteDepth).toBe('full');
    expect(resolveChapterChainPostWriteMode(env.captured[0]?.options)).toBe('full_5axis');

    // Even explicit tool arg compact_budgeted cannot weaken a full-locked project
    await executeChapterWorkflow(
      {
        episodeId: 'ep-1',
        chapterBrief: { goal: '沈砚截留密信' },
        enforceReadinessValve: false,
        postWriteMode: 'compact_budgeted',
      },
      env.ctx,
    );
    expect(env.captured[1]?.initialArtifacts['post_write_mode']).toBe('full_5axis');
    expect(resolveChapterChainPostWriteMode(env.captured[1]?.options)).toBe('full_5axis');
  });
});

describe('checkpointProfileOverride runtime hard-wiring', () => {
  it('validates & forwards checkpointProfileOverride via streamMessageIpc -> nativeToolContextBuilder -> workflowChainExecution (Fail-Closed + escalateMode=ask)', async () => {
    const projectPath = makeTempProject('adaptive');
    const streamCalls: Array<{
      sessionId: string;
      checkpointProfileOverride?: ChapterCheckpointProfile;
    }> = [];
    const fakeRuntime = {
      getSession: (id: string) => ({
        id,
        projectPath,
        permissionMode: 'execution',
        messages: [],
      }),
      streamMessage: vi.fn(
        async (input: {
          sessionId: string;
          checkpointProfileOverride?: ChapterCheckpointProfile;
        }) => {
          streamCalls.push({
            sessionId: input.sessionId,
            checkpointProfileOverride: input.checkpointProfileOverride,
          });
        },
      ),
    } as unknown as WorkflowRuntime;

    const handler = createStreamMessageHandler(fakeRuntime, () => null);
    await expect(
      handler(undefined, {
        sessionId: 'sess-cp-1',
        content: '写第一章',
        checkpointProfileOverride: 'final_review',
      }),
    ).resolves.toEqual({ status: 'completed' });
    expect(streamCalls[0]).toEqual({
      sessionId: 'sess-cp-1',
      checkpointProfileOverride: 'final_review',
    });

    await expect(
      handler(undefined, {
        sessionId: 'sess-cp-1',
        content: '写第二章',
        checkpointProfileOverride: 'brief_and_final',
      }),
    ).resolves.toEqual({ status: 'completed' });
    expect(streamCalls[1]).toEqual({
      sessionId: 'sess-cp-1',
      checkpointProfileOverride: 'brief_and_final',
    });

    await expect(
      handler(undefined, {
        sessionId: 'sess-cp-1',
        content: '默认不传',
      }),
    ).resolves.toEqual({ status: 'completed' });
    expect(streamCalls[2]).toEqual({
      sessionId: 'sess-cp-1',
      checkpointProfileOverride: undefined,
    });

    await expect(
      handler(undefined, {
        sessionId: 'sess-cp-1',
        content: '非法档位',
        checkpointProfileOverride: 'invalid_profile' as ChapterCheckpointProfile,
      }),
    ).rejects.toThrow('stream-message-invalid:checkpointProfileOverride');

    // 1. nativeToolContextBuilder threads checkpointProfileOverride -> workflowChainExecution uses it when params omits checkpointProfile
    const finalReviewEnv = makeWorkflowTestEnv(projectPath, undefined, 'final_review');
    expect(finalReviewEnv.ctx.checkpointProfileOverride).toBe('final_review');
    await executeChapterWorkflow(
      {
        episodeId: 'ep-1',
        chapterBrief: { goal: '沈砚截留密信' },
        enforceReadinessValve: false,
      },
      finalReviewEnv.ctx,
    );
    expect(finalReviewEnv.captured[0]?.initialArtifacts['checkpoint_profile']).toBe('final_review');
    expect(finalReviewEnv.captured[0]?.options.mode).toEqual({
      pauseStages: ['final'],
      escalateMode: 'ask',
    });

    // 2. brief_and_final pause stages + escalateMode='ask'
    const briefAndFinalEnv = makeWorkflowTestEnv(projectPath, undefined, 'brief_and_final');
    expect(briefAndFinalEnv.ctx.checkpointProfileOverride).toBe('brief_and_final');
    await executeChapterWorkflow(
      {
        episodeId: 'ep-1',
        chapterBrief: { goal: '沈砚截留密信' },
        enforceReadinessValve: false,
      },
      briefAndFinalEnv.ctx,
    );
    expect(briefAndFinalEnv.captured[0]?.initialArtifacts['checkpoint_profile']).toBe(
      'brief_and_final',
    );
    expect(briefAndFinalEnv.captured[0]?.options.mode).toEqual({
      pauseStages: ['brief', 'final'],
      escalateMode: 'ask',
    });

    // 3. Explicit tool arg params.checkpointProfile takes precedence over ctx.checkpointProfileOverride (mirrors postWriteModeOverride)
    await executeChapterWorkflow(
      {
        episodeId: 'ep-1',
        chapterBrief: { goal: '沈砚截留密信' },
        enforceReadinessValve: false,
        checkpointProfile: 'autonomous',
      },
      finalReviewEnv.ctx,
    );
    expect(finalReviewEnv.captured[1]?.initialArtifacts['checkpoint_profile']).toBe('autonomous');
    expect(finalReviewEnv.captured[1]?.options.mode).toEqual({
      pauseStages: [],
      escalateMode: 'ask',
    });

    // 4. Fail-Closed if corrupted checkpointProfileOverride bypasses IPC directly on ToolContext
    const invalidCtxEnv = makeWorkflowTestEnv(
      projectPath,
      undefined,
      'corrupted_profile' as ChapterCheckpointProfile,
    );
    await executeChapterWorkflow(
      {
        episodeId: 'ep-1',
        chapterBrief: { goal: '沈砚截留密信' },
        enforceReadinessValve: false,
      },
      invalidCtxEnv.ctx,
    );
    expect(invalidCtxEnv.captured[0]?.initialArtifacts['checkpoint_profile']).toBeUndefined();
    expect(invalidCtxEnv.captured[0]?.options.mode).toEqual({
      pauseStages: [],
      escalateMode: 'ask',
    });
  });
});
