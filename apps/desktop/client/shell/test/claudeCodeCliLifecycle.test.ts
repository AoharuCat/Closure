import { describe, expect, it } from 'vitest';
import { writeFile } from 'node:fs/promises';
import type { PiNativeToolSpec } from '@closure/shared-contracts';
import {
  ClaudeToolReplies,
  createClaudeTurn,
} from '../main/runtime/cliBridge/claudeCode/sdkSession';
import { bounded } from '../main/runtime/cliBridge/claudeCode/process';
import { setup } from './claudeCodeCliQualificationFixture';

const suite = process.env.CLOSURE_CLAUDE_LOOPBACK_TEST === '1' ? describe : describe.skip;
const tool: PiNativeToolSpec = {
  id: 'read_fixture',
  description: 'Owned long native wait',
  parametersJson: {
    type: 'object',
    properties: { value: { type: 'string' } },
    required: ['value'],
    additionalProperties: false,
  },
};
it('does not release an already-resolved host reply when native cancellation wins before the await continuation', async () => {
  const controller = new AbortController();
  const replies = new ClaudeToolReplies(controller.signal, [tool]);
  replies.bind(
    {
      id: 'batch',
      text: '',
      boundary: 'assistant-round',
      toolCalls: [{ id: 'call', name: tool.id, arguments: { value: 'same' } }],
    },
    Promise.resolve([{ id: 'call', output: 'native committed reply', isError: false }]),
  );
  const hooked = await replies.preToolUse(
    {
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__closure__read_fixture',
      tool_use_id: 'call',
      tool_input: { value: 'same' },
      session_id: 'owned',
      transcript_path: 'owned',
      cwd: 'owned',
    },
    'call',
    { signal: new AbortController().signal },
  );
  const allowed = ('hookSpecificOutput' in hooked ? hooked.hookSpecificOutput : undefined) as {
    updatedInput: Record<string, unknown>;
  };
  const result = replies.result(tool.id, allowed.updatedInput);
  // Promise resolution first queues the result's await continuation; this
  // cancellation runs before that continuation can publish the MCP response.
  queueMicrotask(() => controller.abort(new Error('native-policy-revoked')));
  await expect(result).rejects.toThrow('native-policy-revoked');
});
suite('installed Claude held MCP lifecycle', () => {
  it('captures real long-wait SDK correlation without releasing a native reply', async () => {
    const f = await setup('tools');
    const frames: object[] = [];
    let progressed!: () => void;
    const progress = new Promise<void>((resolve) => {
      progressed = resolve;
    });
    const sdk = {
      ...f.sdk,
      query: (args: Parameters<typeof f.sdk.query>[0]) => {
        const query = f.sdk.query(args);
        return new Proxy(query, {
          get(target, property) {
            if (property === Symbol.asyncIterator)
              return async function* () {
                for await (const event of target) {
                  if (
                    event.type === 'tool_progress' ||
                    (event.type === 'system' && event.subtype.startsWith('task_')) ||
                    ('parent_tool_use_id' in event && event.parent_tool_use_id)
                  ) {
                    const frame = event as unknown as Record<string, unknown>;
                    frames.push(
                      Object.fromEntries(
                        [
                          'type',
                          'subtype',
                          'uuid',
                          'session_id',
                          'parent_tool_use_id',
                          'tool_use_id',
                          'tool_name',
                          'elapsed_time_seconds',
                          'task_id',
                          'task_type',
                          'subagent_type',
                          'heartbeat',
                        ]
                          .filter((key) => key in frame)
                          .map((key) => [key, frame[key]]),
                      ),
                    );
                  }
                  yield event;
                  // Notify only after the production parser has consumed this frame,
                  // so test release cannot race ahead of a protocol rejection.
                  if (event.type === 'tool_progress') progressed();
                }
              };
            const value = Reflect.get(target, property);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    };
    let entered!: () => void;
    const hostEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rounds: string[] = [];
    const turn = createClaudeTurn(
      sdk,
      { ...f.input, tools: [tool], budget: { ...f.input.budget, deadlineMs: Date.now() + 60_000 } },
      {
        onDelta: () => undefined,
        onUsage: () => undefined,
        onVisibleRound: (id) => {
          rounds.push(id);
        },
        onAssistant: async (batch) => {
          entered();
          await held;
          return batch.toolCalls.map((call) => ({
            id: call.id,
            output: 'owned host reply released',
            isError: false,
          }));
        },
      },
      f.profile,
      f.owned,
    );
    const running = turn.run();
    const outcome = running.then(
      (result) => ({ result }),
      (error) => ({ error: error.message, usage: error.usage, checkpoint: error.sdkCheckpoint }),
    );
    let observationError: string | undefined;
    try {
      await bounded(hostEntered, 25_000, 'owned-held-tool-not-entered');
      // The pinned CLI's heartbeat interval is30s, starting after dispatch. A
      // 30s host window ends before that causal event; await its actual frame.
      await bounded(Promise.race([progress, outcome]), 40_000, 'owned-progress-not-observed');
      expect(f.fixture.requests).toHaveLength(1);
    } catch (error) {
      observationError = error instanceof Error ? error.message : 'owned-observation-failed';
    } finally {
      release();
    }
    const result = await outcome;
    await writeFile(
      'C:/workspace/closure/.trellis/tasks/10-11-cli-bridge-claude/research/held-tool-sdk-20261014.json',
      JSON.stringify(
        { frames, rounds, requests: f.fixture.requests.length, outcome: result, observationError },
        null,
        2,
      ),
    );
    expect(observationError).toBeUndefined();
    expect(frames.length).toBeGreaterThan(0);
    expect(result).toMatchObject({ result: { text: 'local fixture complete' } });
  }, 70_000);
});
