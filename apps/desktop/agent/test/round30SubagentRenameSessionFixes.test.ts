import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import {
  addMessage,
  createSession,
  deleteSession,
  evictSession,
  getSession,
  loadSession,
  updateStatus,
} from '../src/agent/session';
import {
  closeAllDbs,
  deletePersistedSession,
  loadContinuations,
  loadSessionMeta,
  persistContinuation,
} from '../src/agent/persistence';
import {
  ATOMIC_RENAME_RETRY_DELAYS_MS,
  atomicWriteTextFile,
  type AtomicWriteTextFileHandle,
} from '../src/runtime/entityRenameHelpers';
import { createPermissionService } from '../src/runtime/permission';
import { RunStateStore } from '../src/runtime/runState';
import {
  SYNC_RECEIPT_MAX_ENTRIES,
  SYNC_RECEIPT_RETENTION_TTL_MS,
  buildSyncReceiptRetryKey,
  clearRetainedSyncReceiptsForSession,
  createSubagentRuntime,
} from '../src/runtime/subagent';
import { registerBuiltinTools } from '../src/tool/builtin';
import { toolInputJsonSchema } from '../src/tool/jsonSchema';
import { registry } from '../src/tool/registry';
import type { SessionState } from '../src/types';
import { createWorkflowRuntime } from './nativeWorkflowFixture';
import { rmBestEffort } from './rmBestEffort';

function recordToolProgress(session: SessionState, toolName: string, output: string): void {
  session.messages.push({
    id: `tool-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'tool',
    content: '',
    createdAt: Date.now(),
    toolResults: [{ toolCallId: 'tc-1', toolName, output }],
  });
}

describe('Round 30 · Micro P1-3, P1-4, P2-3, P2-4 agent runtime & session fixes', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-r30-agent-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    closeAllDbs();
    rmBestEffort(projectPath);
  });

  describe('[Micro P1-3] retainedSyncReceipts task-scoped key, one-shot consumption, TTL, cap & session cleanup', () => {
    function setupSubagents() {
      const runtime = createWorkflowRuntime({
        permission: createPermissionService({
          rules: [{ action: 'allow', class: 'read', pattern: /.*/ }],
        }),
      });
      const subagents = createSubagentRuntime({
        runtime,
        narrowPermission: () =>
          createPermissionService({ rules: [{ action: 'allow', class: 'read', pattern: /.*/ }] }),
      });
      return { runtime, subagents };
    }

    it('isolates task A receipts from unrelated task B and consumes same-task receipts strictly once', async () => {
      const { runtime, subagents } = setupSubagents();
      const parent = runtime.createSession({ agentName: 'leader', projectPath });

      // Task A fails after producing a tool receipt.
      await expect(
        subagents.dispatch({
          parentSessionId: parent.id,
          role: 'researcher',
          prompt: '  Analyze faction A motivations\r\n',
          complete: async ({ session }) => {
            recordToolProgress(session, 'recall_story', 'FACT_A_SECRET_EVIDENCE');
            throw new Error('upstream timeout');
          },
        }),
      ).rejects.toThrow('upstream timeout');

      // Unrelated Task B with the SAME parentSessionId & role MUST NOT receive Task A's receipt.
      let seenByTaskB = '';
      await subagents.dispatch({
        parentSessionId: parent.id,
        role: 'researcher',
        prompt: 'Analyze faction B geography',
        complete: async ({ prompt }) => {
          seenByTaskB = prompt;
          return { content: 'Task B ok' };
        },
      });
      expect(seenByTaskB).toBe('Analyze faction B geography');
      expect(seenByTaskB).not.toContain('FACT_A_SECRET_EVIDENCE');

      // Concurrent retry of Task A (normalized whitespace/CRLF) consumes the receipt ONCE.
      // A second concurrent dispatch of the same Task A MUST NOT also receive the consumed receipt.
      let releaseFirstRetry!: () => void;
      const firstRetryEntered = new Promise<void>((resolve) => {
        releaseFirstRetry = resolve;
      });
      let finishFirstRetry!: () => void;
      const firstRetryGate = new Promise<void>((resolve) => {
        finishFirstRetry = resolve;
      });

      const seenByRetry: string[] = [];
      const retry1 = subagents.dispatch({
        parentSessionId: parent.id,
        role: 'researcher',
        prompt: 'Analyze faction A motivations',
        complete: async ({ prompt }) => {
          seenByRetry.push(prompt);
          releaseFirstRetry();
          await firstRetryGate;
          return { content: 'Retry 1 ok' };
        },
      });

      await firstRetryEntered;

      const retry2 = subagents.dispatch({
        parentSessionId: parent.id,
        role: 'researcher',
        prompt: 'Analyze faction A motivations',
        complete: async ({ prompt }) => {
          seenByRetry.push(prompt);
          return { content: 'Retry 2 ok' };
        },
      });

      finishFirstRetry();
      await Promise.all([retry1, retry2]);

      expect(seenByRetry).toHaveLength(2);
      expect(seenByRetry[0]).toContain('<recovered_prior_tool_receipts');
      expect(seenByRetry[0]).toContain('FACT_A_SECRET_EVIDENCE');
      expect(seenByRetry[1]).toBe('Analyze faction A motivations');
      expect(seenByRetry[1]).not.toContain('FACT_A_SECRET_EVIDENCE');
    });

    it('expires retained receipts after 30-minute TTL and enforces capacity cap', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-27T00:00:00.000Z'));

      const { runtime, subagents } = setupSubagents();
      const parent = runtime.createSession({ agentName: 'leader', projectPath });

      // 1. TTL expiry test
      await expect(
        subagents.dispatch({
          parentSessionId: parent.id,
          role: 'researcher',
          prompt: 'ttl-task',
          complete: async ({ session }) => {
            recordToolProgress(session, 'recall_story', 'STALE_TTL_EVIDENCE');
            throw new Error('network drop');
          },
        }),
      ).rejects.toThrow('network drop');

      vi.advanceTimersByTime(SYNC_RECEIPT_RETENTION_TTL_MS + 1000);

      let promptAfterTtl = '';
      await subagents.dispatch({
        parentSessionId: parent.id,
        role: 'researcher',
        prompt: 'ttl-task',
        complete: async ({ prompt }) => {
          promptAfterTtl = prompt;
          return { content: 'fresh' };
        },
      });
      expect(promptAfterTtl).toBe('ttl-task');
      expect(promptAfterTtl).not.toContain('STALE_TTL_EVIDENCE');

      // 2. Capacity cap eviction test: oldest entry evicted once cap is exceeded
      for (let i = 0; i < SYNC_RECEIPT_MAX_ENTRIES + 3; i += 1) {
        await expect(
          subagents.dispatch({
            parentSessionId: parent.id,
            role: 'researcher',
            prompt: `cap-task-${i}`,
            complete: async ({ session }) => {
              recordToolProgress(session, 'recall_story', `EVIDENCE_${i}`);
              throw new Error('transient');
            },
          }),
        ).rejects.toThrow('transient');
      }

      // Oldest task (0) should have been evicted
      let oldestPrompt = '';
      await subagents.dispatch({
        parentSessionId: parent.id,
        role: 'researcher',
        prompt: 'cap-task-0',
        complete: async ({ prompt }) => {
          oldestPrompt = prompt;
          return { content: 'ok' };
        },
      });
      expect(oldestPrompt).toBe('cap-task-0');

      // Newest task should still be retained
      const newestIdx = SYNC_RECEIPT_MAX_ENTRIES + 2;
      let newestPrompt = '';
      await subagents.dispatch({
        parentSessionId: parent.id,
        role: 'researcher',
        prompt: `cap-task-${newestIdx}`,
        complete: async ({ prompt }) => {
          newestPrompt = prompt;
          return { content: 'ok' };
        },
      });
      expect(newestPrompt).toContain(`EVIDENCE_${newestIdx}`);

      expect(clearRetainedSyncReceiptsForSession(parent.id)).toBe(SYNC_RECEIPT_MAX_ENTRIES - 1);
    });

    it('clears retained receipts via clearRetainedSyncReceiptsForSession and automatically on deleteSession', async () => {
      const { runtime, subagents } = setupSubagents();
      const parentA = runtime.createSession({ agentName: 'leader', projectPath });
      const parentB = runtime.createSession({ agentName: 'leader', projectPath });

      for (const parent of [parentA, parentB]) {
        await expect(
          subagents.dispatch({
            parentSessionId: parent.id,
            role: 'researcher',
            prompt: 'shared-task-prompt',
            complete: async ({ session }) => {
              recordToolProgress(session, 'recall_story', `RECEIPT_FOR_${parent.id}`);
              throw new Error('boom');
            },
          }),
        ).rejects.toThrow('boom');
      }

      // Deleting parentA must clear parentA's receipts via deleteSession hook without touching parentB.
      expect(deleteSession(parentA.id)).toBe(true);
      expect(clearRetainedSyncReceiptsForSession(parentA.id)).toBe(0);

      // parentB still retains its receipt until cleared
      let seenByB = '';
      await subagents.dispatch({
        parentSessionId: parentB.id,
        role: 'researcher',
        prompt: 'shared-task-prompt',
        complete: async ({ prompt }) => {
          seenByB = prompt;
          return { content: 'ok' };
        },
      });
      expect(seenByB).toContain(`RECEIPT_FOR_${parentB.id}`);

      // Sanity check retry key determinism and normalization
      expect(buildSyncReceiptRetryKey('s1', 'r1', '  hello\r\nworld ')).toBe(
        buildSyncReceiptRetryKey('s1', 'r1', 'hello\nworld'),
      );
      expect(buildSyncReceiptRetryKey('s1', 'r1', 'task A')).not.toBe(
        buildSyncReceiptRetryKey('s1', 'r1', 'task B'),
      );
    });
  });

  describe('[Micro P1-4] atomicWriteTextFile fsync + Windows EPERM/EBUSY/EACCES retry + cleanup safety', () => {
    it('writes full buffer, calls fsync before close, and retries rename across 4 backoff stages on EPERM/EBUSY/EACCES', async () => {
      const target = path.join(projectPath, 'chapters', 'ch-0001.md');
      const ops: string[] = [];
      const delays: number[] = [];
      const chunks: Buffer[] = [];
      let renameAttempt = 0;

      const fakeHandle: AtomicWriteTextFileHandle = {
        async write(buf, offset = 0, length = buf.byteLength - offset) {
          ops.push('write');
          const sliceLen = Math.min(length, 4);
          chunks.push(Buffer.from(buf.subarray(offset, offset + sliceLen)));
          return { bytesWritten: sliceLen };
        },
        async sync() {
          ops.push('sync');
        },
        async close() {
          ops.push('close');
        },
      };

      const transientCodes = ['EPERM', 'EBUSY', 'EACCES', 'EPERM'] as const;
      await atomicWriteTextFile(target, '林渊推开木门', {
        open: async () => {
          ops.push('open');
          return fakeHandle;
        },
        rename: async () => {
          ops.push(`rename#${renameAttempt}`);
          if (renameAttempt < transientCodes.length) {
            const code = transientCodes[renameAttempt]!;
            renameAttempt += 1;
            throw Object.assign(new Error(`transient ${code}`), { code });
          }
          renameAttempt += 1;
        },
        unlink: async () => {
          ops.push('unlink');
        },
        sleep: async (ms) => {
          delays.push(ms);
        },
      });

      expect(Buffer.concat(chunks).toString('utf8')).toBe('林渊推开木门');
      expect(ops[0]).toBe('open');
      expect(ops.indexOf('sync')).toBeGreaterThan(ops.lastIndexOf('write'));
      expect(ops.indexOf('close')).toBeGreaterThan(ops.indexOf('sync'));
      expect(ops.indexOf('rename#0')).toBeGreaterThan(ops.indexOf('close'));
      expect(ops).not.toContain('unlink');
      expect(delays).toEqual([...ATOMIC_RENAME_RETRY_DELAYS_MS]);
      expect(renameAttempt).toBe(5);
    });

    it('fails immediately on non-transient errors and never masks original error when unlink fails', async () => {
      const target = path.join(projectPath, 'chapters', 'ch-0002.md');
      const renameErr = Object.assign(new Error('rename ENOENT'), { code: 'ENOENT' });
      const sleepSpy = vi.fn(async () => {});
      const unlinkSpy = vi.fn(async () => {
        throw new Error('unlink EPERM');
      });

      const fakeHandle: AtomicWriteTextFileHandle = {
        async write(buf, offset = 0, length = buf.byteLength - offset) {
          return { bytesWritten: length };
        },
        async sync() {},
        async close() {},
      };

      await expect(
        atomicWriteTextFile(target, 'content', {
          open: async () => fakeHandle,
          rename: async () => {
            throw renameErr;
          },
          unlink: unlinkSpy,
          sleep: sleepSpy,
        }),
      ).rejects.toBe(renameErr);

      expect(sleepSpy).not.toHaveBeenCalled();
      expect(unlinkSpy).toHaveBeenCalledTimes(1);
    });

    it('performs real atomic write on disk and leaves zero .tmp residue', async () => {
      const target = path.join(projectPath, 'real-chapter.md');
      await atomicWriteTextFile(target, '真实落盘校验：第一版');
      await atomicWriteTextFile(target, '真实落盘校验：第二版覆盖');

      expect(readFileSync(target, 'utf8')).toBe('真实落盘校验：第二版覆盖');
      const leftTmp = readdirSync(projectPath).filter((name) => name.endsWith('.tmp'));
      expect(leftTmp).toEqual([]);
    });
  });

  describe('[Micro P2-3 + P2-4] session.error reset, continuations cleanup & RunStateStore abort listener cleanup', () => {
    it('clears stale session.error when transitioning to running, idle, or completed (in memory and persisted meta)', () => {
      const session = createSession('writer', projectPath);
      addMessage(session.id, {
        id: 'm1',
        role: 'user',
        content: 'test',
        createdAt: Date.now(),
      });

      for (const nextStatus of ['running', 'idle', 'completed'] as const) {
        updateStatus(session.id, 'error', `boom-${nextStatus}`);
        expect(getSession(session.id)?.error).toBe(`boom-${nextStatus}`);
        expect(loadSessionMeta(projectPath, session.id)?.error).toBe(`boom-${nextStatus}`);

        updateStatus(session.id, nextStatus);
        expect(getSession(session.id)?.status).toBe(nextStatus);
        expect(getSession(session.id)?.error).toBeUndefined();
        expect(loadSessionMeta(projectPath, session.id)?.error).toBeUndefined();

        // Reload from disk to verify persisted meta also dropped stale error
        evictSession(session.id);
        const reloaded = loadSession(session.id, projectPath);
        expect(reloaded?.status).toBe(nextStatus);
        expect(reloaded?.error).toBeUndefined();
      }
    });

    it('deletes ${sessionId}.continuations.json alongside meta and transcript in deletePersistedSession', () => {
      const session = createSession('writer', projectPath);
      persistContinuation(projectPath, {
        continuationId: 'cont-1',
        sessionId: session.id,
        createdAt: Date.now(),
        snapshot: {
          version: 1,
          createdAt: Date.now(),
          sessionId: session.id,
          projectPath,
          summary: 'saved continuation',
          activeGoal: 'goal',
          decisions: [],
          openQuestions: [],
          recentFiles: [],
        } as unknown as Parameters<typeof persistContinuation>[1]['snapshot'],
      });

      const sessionsDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'sessions');
      const continuationsFile = path.join(sessionsDir, `${session.id}.continuations.json`);
      const metaFile = path.join(sessionsDir, `${session.id}.meta.json`);
      expect(existsSync(continuationsFile)).toBe(true);
      expect(loadContinuations(projectPath, session.id)).toHaveLength(1);

      deletePersistedSession(projectPath, session.id);

      expect(existsSync(continuationsFile)).toBe(false);
      expect(existsSync(metaFile)).toBe(false);
      expect(loadContinuations(projectPath, session.id)).toEqual([]);
    });

    it('removes externalAbort listener on completeRun, failRun, markAborted, and abortRun (zero listener leak)', () => {
      const store = new RunStateStore();

      const cases: Array<{ name: string; finish: (sessionId: string) => void }> = [
        { name: 'completeRun', finish: (sid) => store.completeRun(sid) },
        { name: 'failRun', finish: (sid) => store.failRun(sid, 'failed') },
        { name: 'markAborted', finish: (sid) => store.markAborted(sid) },
        {
          name: 'abortRun',
          finish: (sid) => {
            expect(store.abortRun(sid)).toBe(true);
            store.markAborted(sid);
          },
        },
      ];

      for (const tc of cases) {
        const external = new AbortController();
        const added: EventListenerOrEventListenerObject[] = [];
        const removed: EventListenerOrEventListenerObject[] = [];
        const addSpy = vi
          .spyOn(external.signal, 'addEventListener')
          .mockImplementation((type, listener, opts) => {
            if (type === 'abort' && listener) added.push(listener);
            return AbortSignal.prototype.addEventListener.call(
              external.signal,
              type,
              listener,
              opts,
            );
          });
        const removeSpy = vi
          .spyOn(external.signal, 'removeEventListener')
          .mockImplementation((type, listener, opts) => {
            if (type === 'abort' && listener) removed.push(listener);
            return AbortSignal.prototype.removeEventListener.call(
              external.signal,
              type,
              listener,
              opts,
            );
          });

        const sid = `sess-${tc.name}`;
        const runSignal = store.beginRun(sid, external.signal);
        expect(added).toHaveLength(1);

        tc.finish(sid);

        expect(removed).toHaveLength(1);
        expect(removed[0]).toBe(added[0]);

        // Aborting external controller AFTER run ended should not affect completed/failed runSignal
        if (tc.name === 'completeRun' || tc.name === 'failRun') {
          external.abort(new Error('late external abort'));
          expect(runSignal.aborted).toBe(false);
        }

        addSpy.mockRestore();
        removeSpy.mockRestore();
      }
    });
  });

  describe('[P1-1 Agent] builtin.ts propose_visual_generation schema alignment with Shell imageHandlers', () => {
    it('exposes prompt, compiledPrompt, negativePrompt, itemPrompts, steps, cfgScale, sampler, seed and retains promptSummaryZh', () => {
      try {
        registerBuiltinTools();
        const tool = registry.get('propose_visual_generation');
        expect(tool).toBeDefined();

        const jsonSchema = toolInputJsonSchema(tool!.parameters) as {
          properties?: Record<string, unknown>;
          required?: string[];
        };
        const props = jsonSchema.properties ?? {};
        for (const field of [
          'prompt',
          'compiledPrompt',
          'negativePrompt',
          'itemPrompts',
          'steps',
          'cfgScale',
          'sampler',
          'seed',
          'promptSummaryZh',
        ]) {
          expect(props).toHaveProperty(field);
        }

        // Verify full payload parses cleanly and preserves every new prompt/sampling field
        const parsed = tool!.parameters.parse({
          title: '主角立绘提案',
          rationaleZh: '为第一章出场准备半身立绘',
          targetSubjectKind: 'character',
          targetSubjectId: 'char-linyuan',
          targetSlot: 'portrait',
          promptSummaryZh: '玄衣青年立于雨夜廊下',
          prompt: '1boy, dark hanfu, rain night courtyard',
          compiledPrompt: 'masterpiece, best quality, 1boy, dark hanfu, rain night courtyard',
          negativePrompt: 'lowres, bad anatomy',
          itemPrompts: [
            {
              subjectId: 'char-linyuan',
              subjectLabel: '林渊',
              compiledPrompt: '1boy, close-up portrait, rain',
              negativePrompt: 'blurry',
              width: 832,
              height: 1216,
              steps: 28,
            },
          ],
          steps: 28,
          cfgScale: 6.5,
          sampler: 'k_euler_ancestral',
          seed: 42,
        }) as Record<string, unknown>;

        expect(parsed.prompt).toBe('1boy, dark hanfu, rain night courtyard');
        expect(parsed.compiledPrompt).toBe(
          'masterpiece, best quality, 1boy, dark hanfu, rain night courtyard',
        );
        expect(parsed.negativePrompt).toBe('lowres, bad anatomy');
        expect(parsed.promptSummaryZh).toBe('玄衣青年立于雨夜廊下');
        expect(parsed.steps).toBe(28);
        expect(parsed.cfgScale).toBe(6.5);
        expect(parsed.sampler).toBe('k_euler_ancestral');
        expect(parsed.seed).toBe(42);
        expect(Array.isArray(parsed.itemPrompts)).toBe(true);
        expect((parsed.itemPrompts as Array<Record<string, unknown>>)[0]).toMatchObject({
          subjectId: 'char-linyuan',
          subjectLabel: '林渊',
          compiledPrompt: '1boy, close-up portrait, rain',
          negativePrompt: 'blurry',
          width: 832,
          height: 1216,
          steps: 28,
        });
      } finally {
        registry.__clearForTest();
      }
    });
  });
});
