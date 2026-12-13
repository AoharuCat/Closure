import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ModelProtocol,
  ModelRef,
  NativeDialoguePorts,
  SlotAssignment,
  TaskModelSlot,
} from '@closure/shared-contracts';
import {
  generateAiSessionTitle,
  isEligibleForAutoTitle,
  isRealUserMessage,
  normalizeGeneratedSessionTitle,
  sanitizeFallbackSessionTitle,
  selectSessionTitleModel,
  SESSION_TITLE_AI_MAX_TOKENS,
  SESSION_TITLE_SLOT_ORDER,
  setSessionTitleModelResolver,
  type SessionTitleModelMeta,
} from '../src/agent/sessionAutoTitle';
import {
  addMessage,
  createSession,
  deleteSession,
  evictSession,
  getSession,
  loadSession,
  updateSessionTitle,
} from '../src/agent/session';
import { closeDb, listSessions, persistSession } from '../src/agent/persistence';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import type { GenerateOptions, GenerateResult } from '../src/provider/ipc-provider';
import type { RuntimeStreamEvent } from '../src/types';

const tempDirs: string[] = [];

function makeTempProjectDir(prefix = 'closure-auto-title-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockNativeDialoguePorts(): NativeDialoguePorts {
  return {
    isProjectNativeActive: async () => true,
    supportsNativeModel: async () => true,
    runNativeTurn: async () => ({
      status: 'completed',
      content: '好的，我们开始梳理。',
      committedRounds: 1,
    }),
    runNativeChild: async () => ({ status: 'completed', content: '' }),
    runNativeOneShot: async () => ({ status: 'completed', content: '' }),
    cancelNativeRun: async () => {},
  };
}

afterEach(() => {
  setSessionTitleModelResolver(undefined);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      closeDb(dir);
    } catch {
      /* ignore */
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('sessionAutoTitle — pure helpers', () => {
  it('filters out system-injected user messages such as session_state_note', () => {
    expect(isRealUserMessage({ role: 'user' })).toBe(true);
    expect(isRealUserMessage({ role: 'user', kind: undefined })).toBe(true);
    expect(isRealUserMessage({ role: 'user', kind: 'session_state_note' })).toBe(false);
    expect(isRealUserMessage({ role: 'user', kind: 'methodology_nudge' })).toBe(false);
    expect(isRealUserMessage({ role: 'user', kind: 'chain_completed_event' })).toBe(false);
    expect(isRealUserMessage({ role: 'user', kind: 'bg_completed_event' })).toBe(false);
    expect(isRealUserMessage({ role: 'assistant' })).toBe(false);
    expect(isRealUserMessage(undefined)).toBe(false);
  });

  it('sanitizes Stage 1 fallback title by stripping @file, attachment tags, markdown, and smart-truncating', () => {
    const raw = [
      '<attachment type="file">ignored raw payload</attachment>',
      '[附件: world.md]',
      '## 请帮我重构 @chapters/ch01.md 里的 **主角雨夜登场** [参考链接](https://example.com) 并梳理后面的节奏冲突与伏笔安排',
      '```ts\nconst x = 1;\n```',
    ].join('\n');
    const title = sanitizeFallbackSessionTitle(raw);
    expect(title).not.toContain('@chapters');
    expect(title).not.toContain('attachment');
    expect(title).not.toContain('https://example.com');
    expect(title).not.toContain('**');
    expect(title).not.toContain('##');
    expect(title).not.toContain('```');
    expect(title).not.toContain('\n');
    expect(title).toContain('请帮我重构');
    expect(Array.from(title).length).toBeLessThanOrEqual(25);
    expect(title.endsWith('…')).toBe(true);
  });

  it('smart-truncates English text cleanly without splitting words unnecessarily', () => {
    const title = sanitizeFallbackSessionTitle(
      'Help me outline the third act climax confrontation in the fortress',
      24,
    );
    expect(title.length).toBeLessThanOrEqual(25);
    expect(title.endsWith('…')).toBe(true);
    expect(title.startsWith('Help me outline the')).toBe(true);
  });

  it('normalizes Stage 2 LLM output: strips think tags, prefixes, quotes, brackets, and newlines', () => {
    expect(
      normalizeGeneratedSessionTitle(
        '<think>先思考一下</think>\n会话标题：《雨夜重逢冲突重构》。\n补充说明',
      ),
    ).toBe('雨夜重逢冲突重构');
    expect(normalizeGeneratedSessionTitle('Title: "Act Three Heist Pacing"\nExtra notes')).toBe(
      'Act Three Heist Pacing',
    );
    expect(normalizeGeneratedSessionTitle('【主角黑化伏笔梳理】！')).toBe('主角黑化伏笔梳理');
    expect(normalizeGeneratedSessionTitle('New conversation')).toBeNull();
    expect(normalizeGeneratedSessionTitle('   \n  ')).toBeNull();
  });

  it('selects models in extraction -> dispatch -> dialogue order and strictly skips CLI protocols via isCliProtocol', () => {
    expect(SESSION_TITLE_SLOT_ORDER).toEqual(['extraction', 'dispatch', 'dialogue']);

    const registry: Record<string, SessionTitleModelMeta> = {
      'k-cli-agy::gpt-4o-mini': {
        keyId: 'k-cli-agy',
        modelId: 'gpt-4o-mini',
        protocol: 'antigravity-cli',
        capability: 'text',
        enabled: true,
      },
      'k-cli-claude::claude-haiku': {
        keyId: 'k-cli-claude',
        modelId: 'claude-haiku',
        protocol: 'claude-code-cli',
        capability: 'text',
        enabled: true,
      },
      'k-cli-codex::o4-mini': {
        keyId: 'k-cli-codex',
        modelId: 'o4-mini',
        protocol: 'codex-cli',
        capability: 'text',
        enabled: true,
      },
      'k-http-ext::deepseek-chat': {
        keyId: 'k-http-ext',
        modelId: 'deepseek-chat',
        protocol: 'openai-compatible',
        capability: 'text',
        enabled: true,
      },
      'k-http-disp::claude-3-5-haiku': {
        keyId: 'k-http-disp',
        modelId: 'claude-3-5-haiku',
        protocol: 'anthropic-compatible',
        capability: 'text',
        enabled: true,
      },
      'k-http-dlg::gemini-2.5-flash': {
        keyId: 'k-http-dlg',
        modelId: 'gemini-2.5-flash',
        protocol: 'google-studio',
        capability: 'text',
        enabled: true,
      },
    };
    const resolveModelMeta = (ref: ModelRef) => registry[`${ref.keyId}::${ref.modelId}`];

    // 1. extraction preferred over dispatch & dialogue
    const pick1 = selectSessionTitleModel({
      resolveSlot: (slot: TaskModelSlot): SlotAssignment | undefined =>
        ({
          extraction: { keyId: 'k-http-ext', modelId: 'deepseek-chat' },
          dispatch: { keyId: 'k-http-disp', modelId: 'claude-3-5-haiku' },
          dialogue: { keyId: 'k-http-dlg', modelId: 'gemini-2.5-flash' },
        })[slot],
      resolveModelMeta,
    });
    expect(pick1).toEqual({
      slot: 'extraction',
      ref: { keyId: 'k-http-ext', modelId: 'deepseek-chat' },
    });

    // 2. extraction is CLI (even though modelId looks like gpt-4o-mini!), dispatch is HTTP -> picks dispatch
    const pick2 = selectSessionTitleModel({
      resolveSlot: (slot: TaskModelSlot): SlotAssignment | undefined =>
        ({
          extraction: { keyId: 'k-cli-agy', modelId: 'gpt-4o-mini' },
          dispatch: { keyId: 'k-http-disp', modelId: 'claude-3-5-haiku' },
          dialogue: { keyId: 'k-http-dlg', modelId: 'gemini-2.5-flash' },
        })[slot],
      resolveModelMeta,
    });
    expect(pick2).toEqual({
      slot: 'dispatch',
      ref: { keyId: 'k-http-disp', modelId: 'claude-3-5-haiku' },
    });

    // 3. extraction + dispatch both CLI -> picks dialogue HTTP
    const pick3 = selectSessionTitleModel({
      resolveSlot: (slot: TaskModelSlot): SlotAssignment | undefined =>
        ({
          extraction: { keyId: 'k-cli-agy', modelId: 'gpt-4o-mini' },
          dispatch: { keyId: 'k-cli-claude', modelId: 'claude-haiku' },
          dialogue: { keyId: 'k-http-dlg', modelId: 'gemini-2.5-flash' },
        })[slot],
      resolveModelMeta,
    });
    expect(pick3).toEqual({
      slot: 'dialogue',
      ref: { keyId: 'k-http-dlg', modelId: 'gemini-2.5-flash' },
    });

    // 4. All 3 slots are CLI and no non-CLI fallback -> returns undefined (silent skip)
    const pick4 = selectSessionTitleModel({
      resolveSlot: (slot: TaskModelSlot): SlotAssignment | undefined =>
        ({
          extraction: { keyId: 'k-cli-agy', modelId: 'gpt-4o-mini' },
          dispatch: { keyId: 'k-cli-claude', modelId: 'claude-haiku' },
          dialogue: { keyId: 'k-cli-codex', modelId: 'o4-mini' },
        })[slot],
      resolveModelMeta,
      fallbackRefs: [{ keyId: 'k-cli-agy', modelId: 'gpt-4o-mini' }],
    });
    expect(pick4).toBeUndefined();

    // 5. All 3 slots unset, non-CLI fallback HTTP exists -> picks default-http
    const pick5 = selectSessionTitleModel({
      resolveSlot: () => undefined,
      resolveModelMeta,
      fallbackRefs: [
        { keyId: 'k-cli-agy', modelId: 'gpt-4o-mini' },
        { keyId: 'k-http-dlg', modelId: 'gemini-2.5-flash' },
      ],
    });
    expect(pick5).toEqual({
      slot: 'default-http',
      ref: { keyId: 'k-http-dlg', modelId: 'gemini-2.5-flash' },
    });
  });

  it('passes thinking:{level:"off"}, maxTokens:64, and aborts cleanly on timeout', async () => {
    let capturedOpts: GenerateOptions | undefined;
    const okTitle = await generateAiSessionTitle({
      sessionId: 'sess-opts',
      rawUserContent: '帮我重新设计第三章结尾的悬念反转',
      modelRef: { keyId: 'k1', modelId: 'm1' },
      generateImpl: async (_msgs, _sys, _tools, _abort, opts): Promise<GenerateResult> => {
        capturedOpts = opts;
        return { content: '第三章悬念反转重构', finishReason: 'stop' };
      },
    });
    expect(okTitle).toBe('第三章悬念反转重构');
    expect(capturedOpts?.thinking).toEqual({ level: 'off' });
    expect(capturedOpts?.maxTokens).toBe(SESSION_TITLE_AI_MAX_TOKENS);
    expect(capturedOpts?.modelRef).toEqual({ keyId: 'k1', modelId: 'm1' });

    // Timeout aborts cleanly and returns null without throwing
    let sawAbort = false;
    const timedOut = await generateAiSessionTitle({
      sessionId: 'sess-timeout',
      rawUserContent: '测试超时',
      modelRef: { keyId: 'k1', modelId: 'm1' },
      timeoutMs: 25,
      generateImpl: async (_msgs, _sys, _tools, abort): Promise<GenerateResult> => {
        return new Promise((_resolve, reject) => {
          abort.addEventListener('abort', () => {
            sawAbort = true;
            reject(new DOMException('aborted', 'AbortError'));
          });
        });
      },
    });
    expect(timedOut).toBeNull();
    expect(sawAbort).toBe(true);
  });

  it('excludes child sessions and chain stubs from auto-title eligibility, while allowing fresh forks', () => {
    expect(
      isEligibleForAutoTitle({ sessionRole: 'child', agentName: 'writer', messages: [] }),
    ).toBe(false);
    expect(
      isEligibleForAutoTitle({
        sessionRole: 'primary',
        agentName: 'chapter-chain-dogfood',
        messages: [],
      }),
    ).toBe(false);
    expect(
      isEligibleForAutoTitle({
        sessionRole: 'primary',
        agentName: 'chapter-reextract',
        messages: [],
      }),
    ).toBe(false);
    expect(
      isEligibleForAutoTitle({
        sessionRole: 'primary',
        agentName: 'writer',
        titleSource: 'manual',
        messages: [],
      }),
    ).toBe(false);
    expect(
      isEligibleForAutoTitle({
        sessionRole: 'primary',
        agentName: 'writer',
        titleSource: 'auto',
        messages: [],
      }),
    ).toBe(false);

    // Primary with only session_state_note is still eligible
    expect(
      isEligibleForAutoTitle({
        sessionRole: 'primary',
        agentName: 'writer',
        messages: [
          { id: 'n1', role: 'user', kind: 'session_state_note', content: '[state]', createdAt: 1 },
        ],
      }),
    ).toBe(true);

    // Fork with parent history up to branchFromMessageId is eligible for its first new message
    expect(
      isEligibleForAutoTitle({
        sessionRole: 'fork',
        agentName: 'writer',
        branchFromMessageId: 'a1',
        messages: [
          { id: 'u1', role: 'user', content: 'old parent question', createdAt: 1 },
          { id: 'a1', role: 'assistant', content: 'old parent reply', createdAt: 2 },
        ],
      }),
    ).toBe(true);

    // Fork that already has a new user message after branchFromMessageId is no longer eligible
    expect(
      isEligibleForAutoTitle({
        sessionRole: 'fork',
        agentName: 'writer',
        branchFromMessageId: 'a1',
        messages: [
          { id: 'u1', role: 'user', content: 'old parent question', createdAt: 1 },
          { id: 'a1', role: 'assistant', content: 'old parent reply', createdAt: 2 },
          { id: 'u2', role: 'user', content: 'first fork question', createdAt: 3 },
        ],
      }),
    ).toBe(false);
  });
});

describe('sessionAutoTitle — persistence, runtime lifecycle & race guards', () => {
  it('never derives title from session_state_note and round-trips title + titleSource via SQLite and meta.json', () => {
    const projectPath = makeTempProjectDir();
    const sess = createSession({ agentName: 'writer', projectPath });
    addMessage(sess.id, {
      id: 'note-1',
      role: 'user',
      kind: 'session_state_note',
      content: '[SESSION STATE NOTE] internal radar snapshot',
      createdAt: 1,
    });
    persistSession(sess);

    const listedBefore = listSessions(projectPath);
    expect(listedBefore[0]?.title).toBe('New conversation');

    const res = updateSessionTitle(sess.id, '林霜剑宗退婚线', 'manual');
    expect(res.updated).toBe(true);

    // Evict from LRU and reload from disk
    evictSession(sess.id);
    const reloaded = loadSession(sess.id, projectPath);
    expect(reloaded?.title).toBe('林霜剑宗退婚线');
    expect(reloaded?.titleSource).toBe('manual');

    const listedAfter = listSessions(projectPath);
    expect(listedAfter[0]?.title).toBe('林霜剑宗退婚线');
    expect(listedAfter[0]?.titleSource).toBe('manual');

    // Manual lock refuses subsequent fallback or auto updates
    expect(updateSessionTitle(sess.id, '被覆盖标题', 'auto')).toEqual({
      updated: false,
      reason: 'locked-manual',
    });
    expect(updateSessionTitle(sess.id, '占位标题', 'fallback')).toEqual({
      updated: false,
      reason: 'locked-manual',
    });
    deleteSession(sess.id);
  });

  it('runs Stage 1 sync fallback + Stage 2 async AI title, skips Turn 2, and respects manual rename race lock', async () => {
    const projectPath = makeTempProjectDir();
    const events: Array<{ sessionId: string; event: RuntimeStreamEvent }> = [];
    let titleCallCount = 0;
    let resolveDeferredTitle: ((r: GenerateResult) => void) | undefined;

    const generateImpl = vi.fn(
      async (
        _sys: string,
        _msgs: unknown[],
        _tools: unknown[],
        _abort: AbortSignal,
        opts?: GenerateOptions,
      ): Promise<GenerateResult> => {
        if (opts?.taskType === 'session-title') {
          titleCallCount += 1;
          if (titleCallCount === 1) {
            return { content: '「古镇密室悬案大纲」', finishReason: 'stop' };
          }
          return new Promise<GenerateResult>((resolve) => {
            resolveDeferredTitle = resolve;
          });
        }
        return { content: '好的，我们开始梳理。', finishReason: 'stop' };
      },
    );

    const runtime = createWorkflowRuntime({
      nativeDialogue: makeMockNativeDialoguePorts(),
      generate: generateImpl as never,
      resolveSessionTitleModel: () => ({
        slot: 'extraction',
        ref: { keyId: 'k-http', modelId: 'm-fast' },
      }),
      onRuntimeEvent: (sessionId, event) => {
        events.push({ sessionId, event });
      },
    });

    // 1. Primary session: Stage 1 immediate fallback -> Stage 2 async AI title -> Turn 2 does NOT re-trigger
    const s1 = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.streamMessage({
      sessionId: s1.id,
      content: '## 请帮我规划 @outline.md 里的古镇密室悬案第一卷主线结构',
      abortSignal: new AbortController().signal,
      sendEvent: () => undefined,
    });
    // Flush async microtasks for Stage 2
    await new Promise((r) => setTimeout(r, 20));

    const titleEventsS1 = events.filter(
      (e) => e.sessionId === s1.id && e.event.type === 'session-title-updated',
    );
    expect(titleEventsS1.length).toBe(2);
    expect(
      (titleEventsS1[0]!.event as Extract<RuntimeStreamEvent, { type: 'session-title-updated' }>)
        .data.titleSource,
    ).toBe('fallback');
    expect(
      (titleEventsS1[1]!.event as Extract<RuntimeStreamEvent, { type: 'session-title-updated' }>)
        .data,
    ).toMatchObject({
      title: '古镇密室悬案大纲',
      titleSource: 'auto',
    });
    expect(getSession(s1.id)?.title).toBe('古镇密室悬案大纲');
    expect(getSession(s1.id)?.titleSource).toBe('auto');

    // Turn 2 MUST NOT trigger title generation again
    await runtime.streamMessage({
      sessionId: s1.id,
      content: '顺便把反派动机也细化一下',
      abortSignal: new AbortController().signal,
      sendEvent: () => undefined,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(titleCallCount).toBe(1);
    expect(getSession(s1.id)?.title).toBe('古镇密室悬案大纲');

    // 2. Race guard: user manually renames BEFORE Stage 2 resolves -> manual lock MUST win
    const s2 = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.streamMessage({
      sessionId: s2.id,
      content: '请帮我设计一个赛博朋克义体医生的开篇冲突',
      abortSignal: new AbortController().signal,
      sendEvent: () => undefined,
    });
    const manualRes = runtime.renameSession(s2.id, '我的手动定制标题', projectPath);
    expect(manualRes).toEqual({
      ok: true,
      sessionId: s2.id,
      title: '我的手动定制标题',
      titleSource: 'manual',
    });

    // Now resolve the delayed Stage 2 LLM response
    resolveDeferredTitle?.({ content: '赛博义体医生开篇', finishReason: 'stop' });
    await new Promise((r) => setTimeout(r, 20));

    expect(getSession(s2.id)?.title).toBe('我的手动定制标题');
    expect(getSession(s2.id)?.titleSource).toBe('manual');
    const listed = listSessions(projectPath);
    expect(listed.find((item) => item.id === s2.id)?.title).toBe('我的手动定制标题');
    expect(listed.find((item) => item.id === s2.id)?.titleSource).toBe('manual');

    runtime.deleteSession(s1.id, projectPath);
    runtime.deleteSession(s2.id, projectPath);
  });

  it('does not write back or resurrect a deleted session when Stage 2 resolves after deletion', async () => {
    const projectPath = makeTempProjectDir();
    let resolveDelayed: ((r: GenerateResult) => void) | undefined;
    let sawAbort = false;

    const generateImpl = vi.fn(
      async (
        _sys: string,
        _msgs: unknown[],
        _tools: unknown[],
        abort: AbortSignal,
        opts?: GenerateOptions,
      ): Promise<GenerateResult> => {
        if (opts?.taskType === 'session-title') {
          abort.addEventListener('abort', () => {
            sawAbort = true;
          });
          return new Promise<GenerateResult>((resolve) => {
            resolveDelayed = resolve;
          });
        }
        return { content: '收到。', finishReason: 'stop' };
      },
    );

    const runtime = createWorkflowRuntime({
      nativeDialogue: makeMockNativeDialoguePorts(),
      generate: generateImpl as never,
      resolveSessionTitleModel: () => ({
        slot: 'extraction',
        ref: { keyId: 'k-http', modelId: 'm-fast' },
      }),
    });

    const s = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.streamMessage({
      sessionId: s.id,
      content: '准备删除的会话测试内容',
      abortSignal: new AbortController().signal,
      sendEvent: () => undefined,
    });

    // Delete session while Stage 2 is in flight
    runtime.deleteSession(s.id, projectPath);
    expect(sawAbort).toBe(true);

    // Even if provider resolves late, deleted session MUST NOT be resurrected
    resolveDelayed?.({ content: '僵尸复活标题', finishReason: 'stop' });
    await new Promise((r) => setTimeout(r, 20));

    expect(getSession(s.id)).toBeUndefined();
    expect(listSessions(projectPath).find((item) => item.id === s.id)).toBeUndefined();
    const metaFile = path.join(projectPath, '.orison', 'sessions', `${s.id}.meta.json`);
    expect(existsSync(metaFile)).toBe(false);
  });

  it('does not trigger auto-title for child sessions or when only CLI models exist', async () => {
    const projectPath = makeTempProjectDir();
    const titleCalls: string[] = [];

    const generateImpl = vi.fn(
      async (
        _sys: string,
        _msgs: unknown[],
        _tools: unknown[],
        _abort: AbortSignal,
        opts?: GenerateOptions,
      ): Promise<GenerateResult> => {
        if (opts?.taskType === 'session-title') {
          titleCalls.push(opts.sessionId ?? '');
          return { content: '不应生成', finishReason: 'stop' };
        }
        return { content: 'ok', finishReason: 'stop' };
      },
    );

    const runtime = createWorkflowRuntime({
      nativeDialogue: makeMockNativeDialoguePorts(),
      generate: generateImpl as never,
      // Simulate all slots pointing to CLI protocols -> resolver returns undefined
      resolveSessionTitleModel: () =>
        selectSessionTitleModel({
          resolveSlot: () => ({ keyId: 'cli-key', modelId: 'claude-sonnet' }),
          resolveModelMeta: () => ({
            keyId: 'cli-key',
            modelId: 'claude-sonnet',
            protocol: 'claude-code-cli' as ModelProtocol,
            capability: 'text',
            enabled: true,
          }),
        }),
    });

    // 1. Primary session with CLI-only config keeps Stage 1 fallback and makes zero AI title calls
    const primary = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.streamMessage({
      sessionId: primary.id,
      content: '帮我检查第一章的时间线漏洞',
      abortSignal: new AbortController().signal,
      sendEvent: () => undefined,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(titleCalls).toEqual([]);
    expect(getSession(primary.id)?.title).toBe('帮我检查第一章的时间线漏洞');
    expect(getSession(primary.id)?.titleSource).toBe('fallback');

    // 2. Child session never triggers even Stage 1 or Stage 2
    const child = createSession({
      agentName: 'researcher',
      projectPath,
      parentId: primary.id,
      sessionRole: 'child',
    });
    await runtime.streamMessage({
      sessionId: child.id,
      content: '子代理调查任务内容',
      abortSignal: new AbortController().signal,
      sendEvent: () => undefined,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(titleCalls).toEqual([]);
    expect(getSession(child.id)?.title).toBeUndefined();
    expect(getSession(child.id)?.titleSource).toBeUndefined();

    runtime.deleteSession(child.id, projectPath);
    runtime.deleteSession(primary.id, projectPath);
  });
});
