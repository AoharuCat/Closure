import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  NativeDialoguePorts,
  PiNativeTurnEvent,
  NativeReadContext,
} from '@closure/shared-contracts';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import {
  assembleNativeUserContent,
  extractLeadingSteeringPrefix,
  resolveTurnStartIndex,
} from '../src/runtime/workflow/eventsAndGuards';
import { prepareSessionContextWithCompaction } from '../src/runtime/workflow/skillAndCompactionRuntime';
import {
  AUTHORITATIVE_ALLOW_ADULT_SYMBOL,
  readAuthoritativeAllowAdult,
  sanitizeOutputForNativeReadContext,
} from '../src/tool/unified-retrieval';
import { addMessage, getSession, deleteSession } from '../src/agent/session';
import { closeDb } from '../src/agent/persistence';
import type { RuntimeStreamEvent, SessionMessage } from '../src/types';

const tempDirs: string[] = [];

function createTempProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'p1m1-agent-rt-'));
  mkdirSync(path.join(dir, '.closure'), { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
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

describe('P1M1 Agent Runtime Fixes (Items 1, 4B, 5, 6, 8)', () => {
  it('Item 1: prepareSessionContextWithCompaction is a strict no-op when nativeDurableActive=true and assembleNativeUserContent anchors by userMsg.id', async () => {
    const projectPath = createTempProject();
    const runtime = createWorkflowRuntime();
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    try {
      for (let i = 0; i < 8; i++) {
        addMessage(session.id, {
          id: `msg-${i}`,
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `Historical message ${i} ` + 'x'.repeat(300),
          createdAt: i + 1,
        });
      }
      const generate = vi.fn(async () => ({ content: 'should not be called' }));
      const prepared = await prepareSessionContextWithCompaction({
        sessionId: session.id,
        systemPrompt: 'sys',
        generate,
        abort: new AbortController().signal,
        contextWindowTokens: 500,
        nativeDurableActive: true,
      });
      expect(generate).not.toHaveBeenCalled();
      expect(prepared.compactionOccurred).toBe(false);
      expect(prepared.pruningOccurred).toBe(false);
      expect(session.messages).toHaveLength(8);

      // Anchor by userMsg.id survives earlier array shift and preserves skill preload + session_state_note
      const userAnchor: SessionMessage = {
        id: 'turn-user-anchor',
        role: 'user',
        content: 'Write chapter 1',
        createdAt: 100,
      };
      const skillPreload: SessionMessage = {
        id: 'skill-preload-1',
        role: 'tool',
        content: '[preloaded-skill-body]',
        createdAt: 101,
      };
      const stateNote: SessionMessage = {
        id: 'state-note-1',
        role: 'user',
        kind: 'session_state_note',
        content: '[session-state-note]',
        createdAt: 102,
      };
      addMessage(session.id, userAnchor);
      addMessage(session.id, skillPreload);
      addMessage(session.id, stateNote);
      // Simulate earlier history truncation shifting indices
      session.messages.splice(0, 5);
      expect(resolveTurnStartIndex(session.messages, 'turn-user-anchor')).toBe(3);
      const assembled = assembleNativeUserContent('Write chapter 1', session, 'turn-user-anchor');
      expect(assembled).toContain('[preloaded-skill-body]');
      expect(assembled).toContain('[session-state-note]');
    } finally {
      deleteSession(session.id);
    }
  });

  it('Item 1 + 4B + 5: native lane skips legacy compaction/summary injection, preserves steering across continue & reuseAuthorMessage, and stamps turnRequestId', async () => {
    const projectPath = createTempProject();
    const capturedTurns: Array<{ requestId: string; userContent: unknown; systemPrompt?: string }> =
      [];
    const generateSpy = vi.fn(async () => ({ content: 'legacy summary should never run' }));
    const mockNativePorts: NativeDialoguePorts = {
      isProjectNativeActive: async () => true,
      supportsNativeModel: async () => true,
      readNativeWorkbench: async ({ sessionId }) => ({
        version: 1,
        revision: 1,
        workId: 'w-1',
        sessionId,
        state: 'execution',
      }),
      runNativeTurn: async (turnInput) => {
        capturedTurns.push({
          requestId: turnInput.requestId,
          userContent: turnInput.userContent,
          systemPrompt: turnInput.systemPrompt,
        });
        const ev: PiNativeTurnEvent = {
          kind: 'assistant',
          messageId: 'pi@101',
          nativeEntryId: '101',
          text: 'Draft reply',
          toolCalls: [],
        };
        turnInput.onEvent(ev);
        return { status: 'completed', answerEntryId: '101' };
      },
      runNativeChild: async () => ({ status: 'completed', messages: [] }),
      runNativeOneShot: async () => ({ status: 'completed', content: '', nativeEntryId: '1' }),
      runNativeCard: async () => ({
        status: 'error',
        run: {
          runId: 'r',
          cardId: 'c',
          commandId: 'cmd',
          conversationId: '1',
          status: 'failed',
          ownerEpoch: 1,
          createdAtMs: 0,
          updatedAtMs: 0,
        },
        error: 'unused',
      }),
      sealCardRun: async () => false,
      cancelCardRuns: async () => ({ status: 'cancelled', cancelledConversations: [] }),
      cancelNativeRun: async () => ({ cancelledConversations: [] }),
      recordExternalTurn: async () => ({ nativeEntryId: '1' }),
    };

    const runtime = createWorkflowRuntime({
      nativeDialogue: mockNativePorts,
      generateImpl: generateSpy as never,
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    try {
      // Seed > 6 messages plus a legacy compactedSummary — native lane must NOT invoke legacy compaction or inject legacy summary
      for (let i = 0; i < 8; i++) {
        addMessage(session.id, {
          id: `seed-${i}`,
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `Seed ${i}`,
          createdAt: i + 1,
        });
      }
      session.contextState = {
        compactedSummary: 'LEGACY_STALE_SUMMARY_DO_NOT_INJECT',
        compactionCount: 1,
        totalCompactedMessages: 2,
        tokenCalibrationRatio: 1,
      };

      const events: RuntimeStreamEvent[] = [];
      await runtime.streamMessage({
        sessionId: session.id,
        content: 'Continue writing chapter 2',
        sendEvent: (e) => events.push(e),
      });

      expect(generateSpy).not.toHaveBeenCalled();
      expect(capturedTurns).toHaveLength(1);
      expect(capturedTurns[0]!.systemPrompt).not.toContain('LEGACY_STALE_SUMMARY_DO_NOT_INJECT');

      // Item 5: turnRequestId stamped on both live assistant stream event and persisted SessionMessage
      const assistantEvent = events.find((e) => e.type === 'assistant');
      expect(assistantEvent).toBeDefined();
      const eventData = (assistantEvent as { data?: { turnRequestId?: string } }).data;
      expect(eventData?.turnRequestId).toBe(capturedTurns[0]!.requestId);
      const lastAssistantMsg = [...session.messages]
        .reverse()
        .find((m) => m.role === 'assistant') as
        | (SessionMessage & { turnRequestId?: string })
        | undefined;
      expect(lastAssistantMsg?.turnRequestId).toBe(capturedTurns[0]!.requestId);

      // Item 4B: resumeTurn: 'continue' with prepended steering directive MUST NOT drop steering
      session.status = 'interrupted';
      const steeringHeader =
        '## [Author Mid-Run Steering Directives — Prioritize Immediately]\n- (#1) 切到冷峻第一人称';
      expect(extractLeadingSteeringPrefix(`${steeringHeader}\n\n原始正文`)).toEqual({
        steeringPrefix: steeringHeader,
        remainder: '原始正文',
      });
      await runtime.streamMessage({
        sessionId: session.id,
        content: `${steeringHeader}\n\n`,
        resumeTurn: { mode: 'continue' },
        sendEvent: () => undefined,
      });
      expect(capturedTurns).toHaveLength(2);
      expect(String(capturedTurns[1]!.userContent)).toContain('切到冷峻第一人称');

      // Item 4B: reuseAuthorMessage deduplicates when steering prefix is prepended, AND keeps steering in userContent
      const recoveryRef = {
        sourceAssistantEntryId: '50',
        toolCallId: 'call-ask-1',
        originalToolTaskId: '12',
        resultEntryId: '51',
      };
      addMessage(session.id, {
        id: 'recovered-u1',
        role: 'user',
        content: '选择方案A',
        nativeRecovery: { kind: 'interrupted-native-question', reference: recoveryRef },
        createdAt: Date.now(),
      });
      const countBeforeReuse = session.messages.length;
      await runtime.streamMessage({
        sessionId: session.id,
        content: `${steeringHeader}\n\n选择方案A`,
        recoveredAuthorQuestion: recoveryRef,
        sendEvent: () => undefined,
      });
      // User message was reused (no duplicate user bubble added)
      const userMatches = session.messages
        .slice(countBeforeReuse - 1)
        .filter((m) => m.role === 'user' && m.content.includes('选择方案A'));
      expect(userMatches).toHaveLength(1);
      expect(String(capturedTurns[2]!.userContent)).toContain('切到冷峻第一人称');
      expect(String(capturedTurns[2]!.userContent)).toContain('选择方案A');
      // Item 4B + P2 #4: leading steering prefix does not break /research slash intent detection
      await runtime.streamMessage({
        sessionId: session.id,
        content: `${steeringHeader}\n\n/research 分析主角动机`,
        sendEvent: () => undefined,
      });
      expect(String(capturedTurns[3]!.userContent)).toContain('切到冷峻第一人称');
      expect(String(capturedTurns[3]!.userContent)).toContain('[系统斜杠意图辅助 · /research]');
    } finally {
      deleteSession(session.id);
    }
  });

  it('Item 6: sanitizeOutputForNativeReadContext honors out-of-band allowAdult without altering strict NativeReadContext', () => {
    const sample = '公开段落\n[ADULT_ONLY]\nR18专属段落\n[/ADULT_ONLY]\n尾段';
    const strictRc = {
      version: 1,
      pov: { kind: 'author' },
      h: { kind: 'whole-book-author-plan' },
      t: { kind: 'unbounded' },
      presentationOrder: { orderedEpisodeIds: [], orderedChapterIds: [] },
      contextSha256: 'a'.repeat(64),
    } as unknown as NativeReadContext;

    // Default fail-closed strips ADULT_ONLY
    expect(sanitizeOutputForNativeReadContext(sample, strictRc)).not.toContain('R18专属段落');
    // Out-of-band authoritative allowAdult=true preserves ADULT_ONLY
    expect(sanitizeOutputForNativeReadContext(sample, strictRc, { allowAdult: true })).toContain(
      'R18专属段落',
    );
    // Out-of-band allowAdult=false strips ADULT_ONLY even if legacy field attempted true
    expect(
      sanitizeOutputForNativeReadContext(
        sample,
        { ...strictRc, allowAdult: true } as unknown as NativeReadContext,
        { allowAdult: false },
      ),
    ).not.toContain('R18专属段落');

    // Non-enumerable symbol reader round-trip
    const toolRes = { title: 't', output: sample };
    Object.defineProperty(toolRes, AUTHORITATIVE_ALLOW_ADULT_SYMBOL, {
      value: true,
      enumerable: false,
      configurable: true,
    });
    expect(readAuthoritativeAllowAdult(toolRes)).toBe(true);
    expect(Object.keys(toolRes)).toEqual(['title', 'output']);
    expect(JSON.stringify(toolRes)).not.toContain('authoritativeAllowAdult');
  });

  it('Item 8: manualCompactSession persists synced contextState and emits exact native usedTokens/windowTokens without ratio distortion', async () => {
    const projectPath = createTempProject();
    const runtimeEvents: Array<{ sessionId: string; event: RuntimeStreamEvent }> = [];
    const runtime = createWorkflowRuntime({
      onRuntimeEvent: (sessionId, event) => runtimeEvents.push({ sessionId, event }),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    try {
      addMessage(session.id, {
        id: 'u1',
        role: 'user',
        content: 'Hello '.repeat(200),
        createdAt: 1,
      });
      addMessage(session.id, {
        id: 'a1',
        role: 'assistant',
        content: 'World '.repeat(200),
        createdAt: 2,
      });
      session.contextState = {
        compactionCount: 0,
        totalCompactedMessages: 0,
        tokenCalibrationRatio: 3.5, // stale ratio must NOT distort authoritative native usedTokens
      };

      const ok = await runtime.manualCompactSession(session.id, {
        nativeCompact: async () =>
          ({
            changed: true,
            compactedCount: 4,
            usedTokens: 1_234,
            windowTokens: 200_000,
          }) as { changed: boolean; compactedCount: number },
      });
      expect(ok).toBe(true);
      expect(getSession(session.id)?.contextState?.compactionCount).toBe(1);
      expect(getSession(session.id)?.contextState?.totalCompactedMessages).toBe(4);

      const usageEvt = runtimeEvents.find((e) => e.event.type === 'context-usage');
      expect(usageEvt).toBeDefined();
      const usageData = (
        usageEvt!.event as { data: { usedTokens: number; windowTokens: number | null } }
      ).data;
      expect(usageData.usedTokens).toBe(1_234);
      expect(usageData.windowTokens).toBe(200_000);

      // Verify contextState was persisted to session metadata on disk
      const metaPath = path.join(projectPath, '.closure', 'sessions', `${session.id}.meta.json`);
      const persistedMeta = JSON.parse(readFileSync(metaPath, 'utf-8')) as {
        contextState?: { compactionCount?: number; totalCompactedMessages?: number };
      };
      expect(persistedMeta.contextState?.compactionCount).toBe(1);
      expect(persistedMeta.contextState?.totalCompactedMessages).toBe(4);
    } finally {
      deleteSession(session.id);
    }
  });
});
