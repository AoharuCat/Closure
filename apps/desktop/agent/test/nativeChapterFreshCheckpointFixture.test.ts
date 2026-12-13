import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NativeDialoguePorts } from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import { RunStateStore } from '../src/runtime/runState';
import { createFiniteChapterWorkflowFixture } from './finiteChapterWorkflowFixture';
import { currentScriptedNativeOriginal, scriptedNativePorts } from './scriptedNativeFixtures';
import { rmBestEffort } from './rmBestEffort';

type ReadInput = Parameters<NonNullable<NativeDialoguePorts['readNativeChapterCheckpoint']>>[0];
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function open() {
  const projectPath = mkdtempSync(join(tmpdir(), 'finite-fresh-checkpoint-'));
  writeFileSync(join(projectPath, 'project.yaml'), '{}');
  const runState = new RunStateStore();
  const chapterGenerate = vi.fn(async () => {
    throw new Error('checkpoint read cannot generate');
  });
  const fixture = createFiniteChapterWorkflowFixture({
    projectPath,
    generate: chapterGenerate,
    runState,
    currentAuthorOriginal: currentScriptedNativeOriginal,
  });
  cleanups.push(() => {
    fixture.dispose();
    rmBestEffort(projectPath);
  });
  const owner = fixture.runtime.createSession({ projectPath, agentName: 'writer' });
  const params = { episodeId: 'ep1' };
  const native = scriptedNativePorts(
    vi.fn(async () => ({
      content: '',
      finishReason: 'tool_use' as const,
      toolCalls: [{ id: 'live-write', name: 'write_chapter', arguments: JSON.stringify(params) }],
    })),
  );
  const live = (use: (input: ReadInput) => Promise<void>) =>
    native.runNativeTurn(
      {
        projectPath,
        sessionId: owner.id,
        requestId: 'fresh-author',
        modelRef: { keyId: 'owned', modelId: 'finite' },
        userContent: 'write the next chapter',
        tools: [
          {
            id: 'write_chapter',
            description: 'bounded fixture',
            parametersJson: { type: 'object' },
          },
        ],
        permissionMode: 'suggest',
        maxRounds: 1,
        abort: new AbortController().signal,
        onEvent: (event) => {
          if (event.kind === 'assistant')
            owner.messages.push({
              id: event.messageId,
              role: 'assistant',
              content: event.text,
              toolCalls: event.toolCalls ? [...event.toolCalls] : undefined,
              createdAt: 1,
            });
        },
      },
      async () => {
        const original = currentScriptedNativeOriginal()!;
        await use({
          projectPath,
          parentSessionId: owner.id,
          author: {
            originalRequestId: original.originalRequestId,
            toolOccurrence: original.toolOccurrence!,
            params,
          },
        });
        return { output: 'fresh absence inspected', terminal: true };
      },
    );
  return { fixture, owner, runState, projectPath, live, chapterGenerate };
}

describe('finite chapter checkpoint producer boundaries', () => {
  it('reads only the real live fresh original as absent and cannot mint a consume claim', async () => {
    const f = open();
    expect(
      (
        await f.live(async (input) => {
          expect(await f.fixture.ports.readNativeChapterCheckpoint!(input)).toBeUndefined();
          expect(
            await f.fixture.ports.readNativeChapterCheckpoint!({ ...input, author: undefined }),
          ).toBeUndefined();
          await expect(
            f.fixture.ports.readNativeChapterCheckpoint!({
              ...input,
              expectedRunId: 'not-observed',
            }),
          ).rejects.toThrow('checkpoint-run-not-offered');
          await expect(
            f.fixture.ports.consumeNativeChapterCheckpoint!({
              checkpoint: {
                projectPath: f.projectPath,
                parentSessionId: f.owner.id,
                runId: 'fabricated',
                revision: 1,
                snapshotHash: '0'.repeat(64),
              },
            }),
          ).rejects.toThrow('checkpoint-claim-not-offered');
        })
      ).status,
    ).toBe('completed');
    expect(f.chapterGenerate).not.toHaveBeenCalled();
  });

  it('absence consumes no author authority; foreign locator and changed author arguments refuse', async () => {
    const f = open();
    expect(
      await f.fixture.ports.readNativeChapterCheckpoint!({
        projectPath: f.projectPath,
        parentSessionId: f.owner.id,
      }),
    ).toBeUndefined();
    expect(
      await f.fixture.ports.readNativeChapterCheckpoint!({
        projectPath: f.projectPath,
        parentSessionId: f.owner.id,
        forCancellation: true,
      }),
    ).toBeUndefined();
    await f.live(async (input) => {
      await expect(
        f.fixture.ports.readNativeChapterCheckpoint!({
          ...input,
          projectPath: `${f.projectPath}-foreign`,
        }),
      ).rejects.toThrow('checkpoint-owner-invalid');
      await expect(
        f.fixture.ports.readNativeChapterCheckpoint!({
          ...input,
          author: { ...input.author!, originalRequestId: 'foreign' },
        }),
      ).rejects.toThrow('live-original-required');
      await expect(
        f.fixture.ports.readNativeChapterCheckpoint!({
          ...input,
          author: { ...input.author!, params: { episodeId: 'other' } },
        }),
      ).rejects.toThrow('live-arguments-mismatch');
    });
    expect(f.chapterGenerate).not.toHaveBeenCalled();
  });

  it.each(['paused', 'running'] as const)(
    'never turns a %s pointer into a fresh operation',
    async (status) => {
      const f = open();
      f.runState.setChainSnapshot(f.owner.id, {
        runId: 'already-current',
        projectPath: f.projectPath,
        status,
        currentNodeId: 'writer',
        completedNodes: [],
        pendingNodes: ['writer'],
        artifacts: {},
        review: null,
        archive: null,
        delivery: null,
        feedback: null,
      } satisfies RunSnapshot);
      await f.live(async (input) => {
        await expect(f.fixture.ports.readNativeChapterCheckpoint!(input)).rejects.toThrow(
          'checkpoint-resume-not-offered',
        );
      });
      expect(f.chapterGenerate).not.toHaveBeenCalled();
      expect(f.runState.getChainSnapshot(f.owner.id)?.runId).toBe('already-current');
    },
  );
});
