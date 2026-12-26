import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { LiveState } from '@earendil-works/pi-durable';
import type { PiNativeTurnEvent } from '@closure/shared-contracts';
import { describe, expect, it } from 'vitest';
import { createTurnProjection } from '../../main/runtime/piDurable/dialogueHost/tools/turnProjection';

describe('turnProjection ACP same-attempt draft retry streaming', () => {
  function setupProjectionHarness() {
    let watchCb: ((call: unknown) => Promise<void> | void) | undefined;
    const logs: string[] = [];
    const host = {
      context: {},
      occurrenceByCall: new Map(),
      runtime: {
        adapter: {
          get: async () => undefined,
        },
        harness: {
          conversation: async () => ({
            watch: async () => ({
              value: { entries: [], before: 0, docs: {} },
              start: (cb: (call: unknown) => Promise<void> | void) => {
                watchCb = cb;
              },
              stop: async () => {},
            }),
          }),
        },
      },
    };
    const projectionApi = createTurnProjection(
      {
        actor: 'test',
        externalTurns: new Map(),
        log: (msg: string) => logs.push(msg),
        now: () => 1_000_000,
        projectPath: 'C:/synthetic',
        toolOriginalRequests: new Map(),
      } as never,
      {
        enhancedConversationIntakes: new Map(),
        enhancedConversationService: async () => ({
          readConversationVisibility: async () => ({ privateEntries: [] }),
        }),
        isNativeSafetyRefusalAssistantMessage: () => false,
        safetyRefusalFallbackConversations: new Set(),
      } as never,
      { stepRequestStartMs: new Map() },
    );

    const events: PiNativeTurnEvent[] = [];
    const pushWatch = async (payload: { entries: unknown[]; docs: Record<string, unknown> }) => {
      await watchCb?.({ kind: 'value', value: payload });
    };
    return { host, projectionApi, events, logs, pushWatch };
  }

  it('resets stream and emits live attempt-2 deltas when same-attempt ACP post-text retry replaces block 0', async () => {
    const { host, projectionApi, events, pushWatch } = setupProjectionHarness();
    const handle = projectionApi.startProjection(host as never, '1', (ev) => events.push(ev));
    await handle.ready;

    const makePartial = (text: string): AssistantMessage =>
      ({
        role: 'assistant',
        content: [{ type: 'text', text }],
        provider: 'antigravity-cli',
        model: 'gemini-4-neon-high',
        stopReason: 'stop',
      }) as unknown as AssistantMessage;

    // Attempt 1 streams partial draft under taskId=42, attempt=1
    await pushWatch({
      entries: [],
      docs: {
        'pi.live': {
          run: { taskId: 42 as never },
          generation: { attempt: 1, message: makePartial('旧草稿第一句') },
        } as unknown as LiveState,
      },
    });
    await pushWatch({
      entries: [],
      docs: {
        'pi.live': {
          run: { taskId: 42 as never },
          generation: { attempt: 1, message: makePartial('旧草稿第一句，接着写') },
        } as unknown as LiveState,
      },
    });

    // ACP post-text draft retry resets block 0 within the SAME genKey (taskId=42, attempt=1)
    await pushWatch({
      entries: [],
      docs: {
        'pi.live': {
          run: { taskId: 42 as never },
          generation: { attempt: 1, message: makePartial('新草稿开头') },
        } as unknown as LiveState,
      },
    });
    await pushWatch({
      entries: [],
      docs: {
        'pi.live': {
          run: { taskId: 42 as never },
          generation: { attempt: 1, message: makePartial('新草稿开头，最终定稿。') },
        } as unknown as LiveState,
      },
    });

    // Committed assistant entry settles cleanly with attempt-2 prose
    const finalMsg = makePartial('新草稿开头，最终定稿。');
    await pushWatch({
      entries: [{ id: 101, kind: 'pi.assistant', model: [finalMsg] }],
      docs: { 'pi.live': {} },
    });

    await handle.stop();

    const starts = events.filter(
      (e): e is Extract<PiNativeTurnEvent, { kind: 'assistant_start' }> =>
        e.kind === 'assistant_start',
    );
    expect(starts).toHaveLength(2);
    expect(starts[0]!.messageId).not.toBe(starts[1]!.messageId);

    const attempt1Deltas = events
      .filter(
        (e): e is Extract<PiNativeTurnEvent, { kind: 'delta' }> =>
          e.kind === 'delta' && e.messageId === starts[0]!.messageId,
      )
      .map((e) => e.text);
    const attempt2Deltas = events
      .filter(
        (e): e is Extract<PiNativeTurnEvent, { kind: 'delta' }> =>
          e.kind === 'delta' && e.messageId === starts[1]!.messageId,
      )
      .map((e) => e.text);

    expect(attempt1Deltas).toEqual(['旧草稿第一句', '，接着写']);
    expect(attempt2Deltas).toEqual(['新草稿开头', '，最终定稿。']);

    const committed = events.find(
      (e): e is Extract<PiNativeTurnEvent, { kind: 'assistant' }> => e.kind === 'assistant',
    );
    expect(committed?.text).toBe('新草稿开头，最终定稿。');
  });

  it('keeps normal single-attempt append streaming on one streamMessageId', async () => {
    const { host, projectionApi, events, pushWatch } = setupProjectionHarness();
    const handle = projectionApi.startProjection(host as never, '2', (ev) => events.push(ev));
    await handle.ready;

    const makePartial = (thinking: string, text: string): AssistantMessage =>
      ({
        role: 'assistant',
        content: [
          { type: 'thinking', thinking },
          { type: 'text', text },
        ],
        provider: 'antigravity-cli',
        model: 'gemini-4-neon-high',
        stopReason: 'stop',
      }) as unknown as AssistantMessage;

    await pushWatch({
      entries: [],
      docs: {
        'pi.live': {
          run: { taskId: 99 as never },
          generation: { attempt: 1, message: makePartial('思考1', '正文A') },
        } as unknown as LiveState,
      },
    });
    await pushWatch({
      entries: [],
      docs: {
        'pi.live': {
          run: { taskId: 99 as never },
          generation: { attempt: 1, message: makePartial('思考1+2', '正文A+B') },
        } as unknown as LiveState,
      },
    });

    await handle.stop();

    const starts = events.filter((e) => e.kind === 'assistant_start');
    expect(starts).toHaveLength(1);
    const deltas = events
      .filter((e): e is Extract<PiNativeTurnEvent, { kind: 'delta' }> => e.kind === 'delta')
      .map((e) => ({ field: e.field, text: e.text }));
    expect(deltas).toEqual([
      { field: 'reasoning', text: '思考1' },
      { field: 'text', text: '正文A' },
      { field: 'reasoning', text: '+2' },
      { field: 'text', text: '+B' },
    ]);
  });
});
