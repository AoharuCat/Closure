import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliGenerationMessage, PiNativeToolSpec } from '@closure/shared-contracts';
import type { Message } from '@earendil-works/pi-ai';
import type { AcpMultiplexSessionHandle } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpClient';
import { mapTranscriptToWire } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  areAcpToolFacesEqual,
  buildAcpSessionAffinityKey,
  computeAcpSessionBaseConfigSignature,
  computeAcpSessionConfigSignature,
  createAntigravityAcpSessionPool,
  DEFAULT_ACP_SESSION_POOL_IDLE_TTL_MS,
  DEFAULT_ACP_SESSION_POOL_MAX_ENTRIES,
  hashCliGenerationMessage,
  isSafeNonSecurityToolShrink,
  type PoolableAcpMcpHttp,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpSessionPool';

interface FakeSessionBundle {
  readonly handle: AcpMultiplexSessionHandle;
  readonly mcpHttp: PoolableAcpMcpHttp;
  readonly bridgeId: string;
  readonly revokeBridgeSession: ReturnType<typeof vi.fn<() => void>>;
  readonly rebindCallbacks: ReturnType<typeof vi.fn>;
  readonly retire: ReturnType<typeof vi.fn>;
  readonly rebindTurn: ReturnType<typeof vi.fn>;
  readonly closeMcp: ReturnType<typeof vi.fn>;
  readonly abortHandle: (reason?: unknown) => void;
}

function makeFakeBundle(id: string): FakeSessionBundle {
  const controller = new AbortController();
  const rebindCallbacks = vi.fn();
  const retire = vi.fn(async (reason?: unknown) => {
    if (!controller.signal.aborted) {
      controller.abort(reason ?? new DOMException('retired', 'AbortError'));
    }
  });
  const rebindTurn = vi.fn();
  const abortPending = vi.fn();
  const closeMcp = vi.fn(async () => {});
  const revokeBridgeSession = vi.fn<() => void>();

  const handle: AcpMultiplexSessionHandle = {
    sessionId: `sid-${id}`,
    response: { sessionId: `sid-${id}` },
    signal: controller.signal,
    closed: Promise.resolve(),
    slashCommands: new Set(['plan']),
    rebindCallbacks,
    selectModel: vi.fn(),
    prompt: vi.fn(),
    cancel: vi.fn(async () => {}),
    retire,
  };

  const mcpHttp: PoolableAcpMcpHttp = {
    serverUrl: `http://127.0.0.1:41000/mcp`,
    rebindTurn,
    abortPending,
    close: closeMcp,
  };

  return {
    handle,
    mcpHttp,
    bridgeId: `bridge-${id}`,
    revokeBridgeSession,
    rebindCallbacks,
    retire,
    rebindTurn,
    closeMcp,
    abortHandle: (reason?: unknown) => controller.abort(reason ?? new Error('aborted')),
  };
}

const sampleTool: PiNativeToolSpec = {
  id: 'inspect_world',
  description: 'Inspect world',
  parametersJson: {
    type: 'object',
    properties: { mode: { type: 'string' }, id: { type: 'string' } },
  },
};

const baseConfigInput = {
  modelId: 'gemini-4-neon-high',
  thinking: { level: 'auto' as const },
  system: 'System prompt.',
  tools: [sampleTool],
  mode: 'closure-tools' as const,
  cwd: 'C:/Workspace/Demo/warm-home',
};

const baseRef = {
  conversationId: 'conv-stable-1',
  originalRequestId: 'req-1',
  taskId: 'task-1',
  attemptId: 'attempt-1',
};

afterEach(() => {
  vi.useRealTimers();
});

describe('AntigravityAcpSessionPool', () => {
  it('hits warm session reuse on exact committed prefix, slices suffixMessages, and ignores non-prompt Pi metadata', async () => {
    const pool = createAntigravityAcpSessionPool();
    const sig = computeAcpSessionConfigSignature(baseConfigInput);
    const bundle = makeFakeBundle('1');

    const turn1Committed: CliGenerationMessage[] = [
      { role: 'user', content: '第一章开篇怎么写？' },
      {
        role: 'assistant',
        content: '我先查一下世界观。',
        toolCalls: [{ id: 'tc-1', name: 'inspect_world', arguments: '{"b":2,"a":1}' }],
        stopReason: 'tool_use',
        metadata: { entryId: 'entry-1', timestamp: 1000 },
      },
      {
        role: 'tool',
        toolCallId: 'tc-1',
        content: '{"world":"star"}',
        isError: false,
        metadata: { authorDecision: 'accepted', internalTrace: 'trace-a' },
      },
      {
        role: 'assistant',
        content: '建议从雨夜出发。',
        stopReason: 'stop',
        metadata: { internalSeq: 4 },
      },
    ];

    const parked = await pool.park({
      projectPath: 'C:/Projects/BookA',
      nativeReference: baseRef,
      configSignature: sig,
      handle: bundle.handle,
      mcpHttp: bundle.mcpHttp,
      expectedMcpServerName: 'novel_writing_11111111',
      bridgeId: bundle.bridgeId,
      revokeBridgeSession: bundle.revokeBridgeSession,
      committedMessages: turn1Committed,
    });
    expect(parked).toBe(true);
    expect(pool.size).toBe(1);
    expect(bundle.rebindTurn).toHaveBeenCalledWith(null);
    expect(bundle.rebindCallbacks).toHaveBeenCalledWith(null);

    // Turn 2 sends same prefix with different Pi metadata and reordered JSON keys in toolCalls.arguments,
    // plus a new user message.
    const turn2Messages: CliGenerationMessage[] = [
      { role: 'user', content: '第一章开篇怎么写？', metadata: { hydrated: true } },
      {
        role: 'assistant',
        content: '我先查一下世界观。',
        toolCalls: [{ id: 'tc-1', name: 'inspect_world', arguments: '{ "a": 1, "b": 2 }' }],
        metadata: { entryId: 'entry-different-meta' },
      },
      {
        role: 'tool',
        toolCallId: 'tc-1',
        content: '{"world":"star"}',
        // Omitted isError must match explicit isError: false
        metadata: { reloadedAt: 9999 },
      },
      { role: 'assistant', content: '建议从雨夜出发。' },
      { role: 'user', content: '好的，请展开写 500 字。' },
    ];

    const hit = await pool.checkout({
      projectPath: 'C:/Projects/BookA',
      nativeReference: { ...baseRef, attemptId: 'attempt-2', originalRequestId: 'req-2' },
      configSignature: sig,
      messages: turn2Messages,
    });

    expect(hit).not.toBeNull();
    expect(hit!.handle).toBe(bundle.handle);
    expect(hit!.prefixLength).toBe(4);
    expect(hit!.suffixMessages).toEqual([{ role: 'user', content: '好的，请展开写 500 字。' }]);
    expect(pool.size).toBe(0);
    expect(bundle.retire).not.toHaveBeenCalled();

    // Concurrent second checkout for the same conversation must miss (no double-use).
    const concurrentMiss = await pool.checkout({
      projectPath: 'C:/Projects/BookA',
      nativeReference: { ...baseRef, attemptId: 'attempt-3' },
      configSignature: sig,
      messages: turn2Messages,
    });
    expect(concurrentMiss).toBeNull();

    await hit!.cleanup();
    expect(bundle.retire).toHaveBeenCalledTimes(1);
    expect(bundle.closeMcp).toHaveBeenCalledTimes(1);
    expect(bundle.revokeBridgeSession).toHaveBeenCalledTimes(1);
  });

  it('evicts and cleans up parked session fail-closed when any configSignature field changes', async () => {
    const pool = createAntigravityAcpSessionPool();
    const sig1 = computeAcpSessionConfigSignature(baseConfigInput);
    const variations = [
      computeAcpSessionConfigSignature({ ...baseConfigInput, modelId: 'gemini-4-neon-xhigh' }),
      computeAcpSessionConfigSignature({ ...baseConfigInput, system: 'Updated system prompt.' }),
      computeAcpSessionConfigSignature({ ...baseConfigInput, mode: 'text-only', tools: [] }),
      computeAcpSessionConfigSignature({ ...baseConfigInput, outputSchema: { type: 'object' } }),
      computeAcpSessionConfigSignature({
        ...baseConfigInput,
        tools: [{ ...sampleTool, id: 'inspect_plot' }],
      }),
      computeAcpSessionConfigSignature({
        ...baseConfigInput,
        cwd: 'C:/Workspace/Demo/other-warm-home',
      }),
      computeAcpSessionConfigSignature({
        ...baseConfigInput,
        jsonCompletionAllowance: { version: 1, source: 'decon-p1b-facts' },
      }),
      computeAcpSessionConfigSignature({
        ...baseConfigInput,
        markdownOutputAllocation: { version: 1, source: 'decon-p5-book-reading' },
      }),
    ];

    for (const [idx, changedSig] of variations.entries()) {
      expect(changedSig).not.toBe(sig1);
      const bundle = makeFakeBundle(`cfg-${idx}`);
      await pool.park({
        projectPath: 'C:/Projects/BookA',
        nativeReference: baseRef,
        configSignature: sig1,
        handle: bundle.handle,
        mcpHttp: bundle.mcpHttp,
        expectedMcpServerName: 'novel_writing_22222222',
        bridgeId: bundle.bridgeId,
        revokeBridgeSession: bundle.revokeBridgeSession,
        committedMessages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'hello' },
        ],
      });

      const miss = await pool.checkout({
        projectPath: 'C:/Projects/BookA',
        nativeReference: baseRef,
        configSignature: changedSig,
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'hello' },
          { role: 'user', content: 'next' },
        ],
      });
      expect(miss).toBeNull();
      expect(pool.size).toBe(0);
      expect(bundle.retire).toHaveBeenCalledTimes(1);
      expect(bundle.closeMcp).toHaveBeenCalledTimes(1);
      expect(bundle.revokeBridgeSession).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    {
      name: 'edited historical user message',
      nextMessages: [
        { role: 'user' as const, content: 'EDITED prompt' },
        { role: 'assistant' as const, content: 'A1' },
        { role: 'user' as const, content: 'U2' },
      ],
    },
    {
      name: 'forked/changed historical assistant response',
      nextMessages: [
        { role: 'user' as const, content: 'U1' },
        { role: 'assistant' as const, content: 'ALTERNATE_BRANCH' },
        { role: 'user' as const, content: 'U2' },
      ],
    },
    {
      name: 'shortened / rolled-back history (same length as committed prefix)',
      nextMessages: [
        { role: 'user' as const, content: 'U1' },
        { role: 'assistant' as const, content: 'A1' },
      ],
    },
    {
      name: 'shortened history (shorter than committed prefix)',
      nextMessages: [{ role: 'user' as const, content: 'U1' }],
    },
    {
      name: 'compacted history replacing prefix',
      nextMessages: [
        { role: 'user' as const, content: '<summary>Compacted</summary>' },
        { role: 'assistant' as const, content: 'Understood' },
        { role: 'user' as const, content: 'Continue' },
      ],
    },
  ])('evicts and cleans up on prefix mismatch: $name', async ({ nextMessages }) => {
    const pool = createAntigravityAcpSessionPool();
    const sig = computeAcpSessionConfigSignature(baseConfigInput);
    const bundle = makeFakeBundle('mismatch');

    await pool.park({
      projectPath: 'C:/Projects/BookA',
      nativeReference: baseRef,
      configSignature: sig,
      handle: bundle.handle,
      mcpHttp: bundle.mcpHttp,
      expectedMcpServerName: 'novel_writing_33333333',
      bridgeId: bundle.bridgeId,
      revokeBridgeSession: bundle.revokeBridgeSession,
      committedMessages: [
        { role: 'user', content: 'U1' },
        { role: 'assistant', content: 'A1' },
      ],
    });

    const miss = await pool.checkout({
      projectPath: 'C:/Projects/BookA',
      nativeReference: baseRef,
      configSignature: sig,
      messages: nextMessages,
    });
    expect(miss).toBeNull();
    expect(pool.size).toBe(0);
    expect(bundle.retire).toHaveBeenCalledTimes(1);
    expect(bundle.closeMcp).toHaveBeenCalledTimes(1);
    expect(bundle.revokeBridgeSession).toHaveBeenCalledTimes(1);
  });

  it('preserves stable affinity across increasing nativeReference.entryId cutoffs and skips missing conversationId', async () => {
    expect(
      buildAcpSessionAffinityKey({
        projectPath: 'C:/Projects/BookA',
        nativeReference: { ...baseRef, conversationId: '' },
      }),
    ).toBeNull();

    const keyTurn1 = buildAcpSessionAffinityKey({
      projectPath: 'C:/Projects/BookA',
      nativeReference: { ...baseRef, entryId: '2' },
    });
    const keyTurn2 = buildAcpSessionAffinityKey({
      projectPath: 'C:/Projects/BookA',
      nativeReference: { ...baseRef, entryId: '5' },
    });
    const keyTurn3 = buildAcpSessionAffinityKey({
      projectPath: 'C:/Projects/BookA',
      nativeReference: { ...baseRef, entryId: '9' },
    });
    expect(keyTurn1).not.toBeNull();
    expect(keyTurn2).toBe(keyTurn1);
    expect(keyTurn3).toBe(keyTurn1);

    const pool = createAntigravityAcpSessionPool();
    const sig = computeAcpSessionConfigSignature(baseConfigInput);
    const bundle = makeFakeBundle('entry-id-hit');
    const parked = await pool.park({
      projectPath: 'C:/Projects/BookA',
      nativeReference: { ...baseRef, entryId: '2' },
      configSignature: sig,
      handle: bundle.handle,
      mcpHttp: bundle.mcpHttp,
      expectedMcpServerName: null,
      bridgeId: bundle.bridgeId,
      revokeBridgeSession: bundle.revokeBridgeSession,
      committedMessages: [
        { role: 'user', content: 'Turn 1' },
        { role: 'assistant', content: 'Reply 1' },
      ],
      lastOccupancy: 12_345,
    });
    expect(parked).toBe(true);

    const hit = await pool.checkout({
      projectPath: 'C:/Projects/BookA',
      nativeReference: { ...baseRef, entryId: '5' },
      configSignature: sig,
      messages: [
        { role: 'user', content: 'Turn 1' },
        { role: 'assistant', content: 'Reply 1' },
        { role: 'user', content: 'Turn 2' },
      ],
    });
    expect(hit).not.toBeNull();
    expect(hit!.handle).toBe(bundle.handle);
    expect(hit!.lastOccupancy).toBe(12_345);
    expect(hit!.suffixMessages).toEqual([{ role: 'user', content: 'Turn 2' }]);
    await hit!.cleanup();
  });

  it('matches real mapTranscriptToWire(preserveToolFacts: true) tool-result parts against turnCommittedMessages without parts', async () => {
    const pool = createAntigravityAcpSessionPool();
    const sig = computeAcpSessionConfigSignature(baseConfigInput);
    const bundle = makeFakeBundle('real-wire-tool');

    // Turn 1 parked committed messages: text tool reply has `parts: undefined` (antigravityAcpTurn shape)
    const turn1Committed: CliGenerationMessage[] = [
      { role: 'user', content: '查一下设定' },
      {
        role: 'assistant',
        content: '正在查询',
        toolCalls: [
          {
            id: 'tc-real-1',
            name: 'inspect_world',
            arguments: '{"mode":"summary","ids":["a","b"]}',
          },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'tc-real-1',
        content: '{"world":"星海"}',
        isError: false,
      },
      { role: 'assistant', content: '查到了，是星海设定。' },
    ];

    expect(
      await pool.park({
        projectPath: 'C:/Projects/BookA',
        nativeReference: { ...baseRef, entryId: '2' },
        configSignature: sig,
        handle: bundle.handle,
        mcpHttp: bundle.mcpHttp,
        expectedMcpServerName: 'novel_writing_44444444',
        bridgeId: bundle.bridgeId,
        revokeBridgeSession: bundle.revokeBridgeSession,
        committedMessages: turn1Committed,
      }),
    ).toBe(true);

    // Turn 2 transcript projected through the real `mapTranscriptToWire(..., { preserveToolFacts: true })`:
    // Notice `toolResult` unconditionally gets `parts: [{ type: 'text', text: '{"world":"星海"}' }]`
    // and `assistant` gets `stopReason`/`isError: false`!
    const piTranscript: Message[] = [
      { role: 'user', content: '查一下设定', timestamp: 1 },
      {
        role: 'assistant',
        api: 'openai-completions',
        provider: 'antigravity-cli',
        model: 'gemini-4-neon-high',
        stopReason: 'toolUse',
        timestamp: 2,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        content: [
          { type: 'text', text: '正在查询' },
          {
            type: 'toolCall',
            id: 'tc-real-1',
            name: 'inspect_world',
            arguments: { ids: ['a', 'b'], mode: 'summary' },
          },
        ],
      },
      {
        role: 'toolResult',
        toolCallId: 'tc-real-1',
        toolName: 'inspect_world',
        isError: false,
        timestamp: 3,
        content: [{ type: 'text', text: '{"world":"星海"}' }],
      },
      {
        role: 'assistant',
        api: 'openai-completions',
        provider: 'antigravity-cli',
        model: 'gemini-4-neon-high',
        stopReason: 'stop',
        timestamp: 4,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        content: [{ type: 'text', text: '查到了，是星海设定。' }],
      },
      { role: 'user', content: '继续写下一段', timestamp: 5 },
    ];

    const { wireMessages } = mapTranscriptToWire(piTranscript, { preserveToolFacts: true });
    // Wave 13: pure-text toolResult omits redundant text-mirror parts (zero 2x bloat)
    expect(wireMessages[2]!.parts).toBeUndefined();

    const hit = await pool.checkout({
      projectPath: 'C:/Projects/BookA',
      nativeReference: { ...baseRef, entryId: '5' },
      configSignature: sig,
      messages: wireMessages,
    });
    expect(hit).not.toBeNull();
    expect(hit!.handle).toBe(bundle.handle);
    expect(hit!.prefixLength).toBe(4);
    expect(hit!.suffixMessages).toEqual([{ role: 'user', content: '继续写下一段' }]);
    await hit!.cleanup();

    // Legacy text-mirror parts still hash identically to plain text tool messages,
    // while non-mirror text parts or image parts MUST still produce distinct hashes.
    const toolPlain: CliGenerationMessage = {
      role: 'tool',
      toolCallId: 'tc-1',
      content: 'abc',
      isError: false,
    };
    const toolLegacyTextMirrorParts: CliGenerationMessage = {
      role: 'tool',
      toolCallId: 'tc-1',
      content: 'abc',
      isError: false,
      parts: [{ type: 'text', text: 'abc' }],
    };
    expect(hashCliGenerationMessage(toolPlain)).toBe(
      hashCliGenerationMessage(toolLegacyTextMirrorParts),
    );
    const toolDivergentParts: CliGenerationMessage = {
      role: 'tool',
      toolCallId: 'tc-1',
      content: 'abc',
      isError: false,
      parts: [{ type: 'text', text: 'DIFFERENT' }],
    };
    const toolImageParts: CliGenerationMessage = {
      role: 'tool',
      toolCallId: 'tc-1',
      content: '',
      isError: false,
      parts: [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }],
    };
    expect(hashCliGenerationMessage(toolPlain)).not.toBe(
      hashCliGenerationMessage(toolDivergentParts),
    );
    expect(hashCliGenerationMessage(toolPlain)).not.toBe(hashCliGenerationMessage(toolImageParts));
  });

  it('drains concurrent same-key park() calls in a loop without leaking overwritten entries', async () => {
    const pool = createAntigravityAcpSessionPool();
    const sig = computeAcpSessionConfigSignature(baseConfigInput);

    const b1 = makeFakeBundle('conc-1');
    const b2 = makeFakeBundle('conc-2');
    const b3 = makeFakeBundle('conc-3');

    // Hold b1.retire() open so b3 inserts into the map while b2 is awaiting b1's eviction!
    let resolveB1Retire!: () => void;
    const b1RetireGate = new Promise<void>((resolve) => {
      resolveB1Retire = resolve;
    });
    b1.retire.mockImplementationOnce(async () => {
      await b1RetireGate;
    });

    await pool.park({
      projectPath: 'C:/Projects/BookA',
      nativeReference: { ...baseRef, entryId: '1' },
      configSignature: sig,
      handle: b1.handle,
      mcpHttp: b1.mcpHttp,
      expectedMcpServerName: null,
      bridgeId: b1.bridgeId,
      revokeBridgeSession: b1.revokeBridgeSession,
      committedMessages: [{ role: 'user', content: 'u1' }],
    });

    // Start b2 park (deletes b1 from map, suspends awaiting b1.retire)
    const p2 = pool.park({
      projectPath: 'C:/Projects/BookA',
      nativeReference: { ...baseRef, entryId: '2' },
      configSignature: sig,
      handle: b2.handle,
      mcpHttp: b2.mcpHttp,
      expectedMcpServerName: null,
      bridgeId: b2.bridgeId,
      revokeBridgeSession: b2.revokeBridgeSession,
      committedMessages: [{ role: 'user', content: 'u2' }],
    });
    // Concurrently park b3 while b2 is awaiting -> b3 enters map immediately
    const p3 = pool.park({
      projectPath: 'C:/Projects/BookA',
      nativeReference: { ...baseRef, entryId: '3' },
      configSignature: sig,
      handle: b3.handle,
      mcpHttp: b3.mcpHttp,
      expectedMcpServerName: null,
      bridgeId: b3.bridgeId,
      revokeBridgeSession: b3.revokeBridgeSession,
      committedMessages: [{ role: 'user', content: 'u3' }],
    });
    expect(await p3).toBe(true);
    expect(pool.size).toBe(1);

    // Unblock b1 retire -> b2 wakes up, MUST detect b3 in map and clean up b3 before inserting b2!
    resolveB1Retire();
    expect(await p2).toBe(true);
    expect(pool.size).toBe(1);
    expect(b1.closeMcp).toHaveBeenCalledTimes(1);
    expect(b1.revokeBridgeSession).toHaveBeenCalledTimes(1);
    expect(b3.retire).toHaveBeenCalledTimes(1);
    expect(b3.closeMcp).toHaveBeenCalledTimes(1);
    expect(b3.revokeBridgeSession).toHaveBeenCalledTimes(1);
    expect(b2.retire).not.toHaveBeenCalled();

    await pool.disposeAll();
    expect(b2.retire).toHaveBeenCalledTimes(1);
    expect(b2.closeMcp).toHaveBeenCalledTimes(1);
    expect(b2.revokeBridgeSession).toHaveBeenCalledTimes(1);
  });

  it('hashes image parts by mimeType + sha256 so image mutations invalidate prefix match', () => {
    const msgA: CliGenerationMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'Look at this' },
        { type: 'image', image: { mimeType: 'image/png', b64Json: 'AAAA' } },
      ],
    };
    const msgB: CliGenerationMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'Look at this' },
        { type: 'image', image: { mimeType: 'image/png', b64Json: 'AAAB' } },
      ],
    };
    const msgC: CliGenerationMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'Look at this' },
        { type: 'image', image: { mimeType: 'image/jpeg', b64Json: 'AAAA' } },
      ],
    };
    expect(hashCliGenerationMessage(msgA)).not.toBe(hashCliGenerationMessage(msgB));
    expect(hashCliGenerationMessage(msgA)).not.toBe(hashCliGenerationMessage(msgC));
  });

  it('enforces idle TTL (10m default), LRU cap (8 default), abort auto-eviction, and disposeAll resource cleanup', async () => {
    vi.useFakeTimers();
    const pool = createAntigravityAcpSessionPool({
      idleTtlMs: DEFAULT_ACP_SESSION_POOL_IDLE_TTL_MS,
      maxEntries: DEFAULT_ACP_SESSION_POOL_MAX_ENTRIES,
    });
    const sig = computeAcpSessionConfigSignature(baseConfigInput);

    // Park 9 conversations -> oldest (#0) is LRU evicted and cleaned up immediately!
    const bundles: FakeSessionBundle[] = [];
    for (let i = 0; i < DEFAULT_ACP_SESSION_POOL_MAX_ENTRIES + 1; i++) {
      const b = makeFakeBundle(`lru-${i}`);
      bundles.push(b);
      await pool.park({
        projectPath: 'C:/Projects/BookA',
        nativeReference: { ...baseRef, conversationId: `conv-${i}` },
        configSignature: sig,
        handle: b.handle,
        mcpHttp: b.mcpHttp,
        expectedMcpServerName: null,
        bridgeId: b.bridgeId,
        revokeBridgeSession: b.revokeBridgeSession,
        committedMessages: [{ role: 'user', content: `u-${i}` }],
      });
    }
    expect(pool.size).toBe(DEFAULT_ACP_SESSION_POOL_MAX_ENTRIES);
    expect(bundles[0]!.retire).toHaveBeenCalledTimes(1);
    expect(bundles[0]!.closeMcp).toHaveBeenCalledTimes(1);
    expect(bundles[0]!.revokeBridgeSession).toHaveBeenCalledTimes(1);

    // Handle abort while parked (#1) immediately evicts and cleans up.
    bundles[1]!.abortHandle(new Error('cli-acp-selected-model-changed'));
    await vi.advanceTimersByTimeAsync(0);
    expect(pool.size).toBe(DEFAULT_ACP_SESSION_POOL_MAX_ENTRIES - 1);
    expect(bundles[1]!.closeMcp).toHaveBeenCalledTimes(1);
    expect(bundles[1]!.revokeBridgeSession).toHaveBeenCalledTimes(1);

    // Advance idle TTL -> remaining parked sessions expire and clean up.
    await vi.advanceTimersByTimeAsync(DEFAULT_ACP_SESSION_POOL_IDLE_TTL_MS - 1_000);
    expect(pool.size).toBe(DEFAULT_ACP_SESSION_POOL_MAX_ENTRIES - 1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pool.size).toBe(0);
    for (let i = 2; i < bundles.length; i++) {
      expect(bundles[i]!.retire).toHaveBeenCalledTimes(1);
      expect(bundles[i]!.closeMcp).toHaveBeenCalledTimes(1);
      expect(bundles[i]!.revokeBridgeSession).toHaveBeenCalledTimes(1);
    }

    // Park two more and verify disposeAll cleans them up and rejects subsequent parks.
    const d1 = makeFakeBundle('dispose-1');
    const d2 = makeFakeBundle('dispose-2');
    await pool.park({
      projectPath: 'C:/Projects/BookA',
      nativeReference: { ...baseRef, conversationId: 'conv-d1' },
      configSignature: sig,
      handle: d1.handle,
      mcpHttp: d1.mcpHttp,
      expectedMcpServerName: null,
      bridgeId: d1.bridgeId,
      revokeBridgeSession: d1.revokeBridgeSession,
      committedMessages: [{ role: 'user', content: 'd1' }],
    });
    await pool.park({
      projectPath: 'C:/Projects/BookA',
      nativeReference: { ...baseRef, conversationId: 'conv-d2' },
      configSignature: sig,
      handle: d2.handle,
      mcpHttp: d2.mcpHttp,
      expectedMcpServerName: null,
      bridgeId: d2.bridgeId,
      revokeBridgeSession: d2.revokeBridgeSession,
      committedMessages: [{ role: 'user', content: 'd2' }],
    });
    expect(pool.size).toBe(2);

    await pool.disposeAll();
    expect(pool.size).toBe(0);
    expect(d1.retire).toHaveBeenCalledTimes(1);
    expect(d1.closeMcp).toHaveBeenCalledTimes(1);
    expect(d1.revokeBridgeSession).toHaveBeenCalledTimes(1);
    expect(d2.retire).toHaveBeenCalledTimes(1);
    expect(d2.closeMcp).toHaveBeenCalledTimes(1);
    expect(d2.revokeBridgeSession).toHaveBeenCalledTimes(1);

    const afterDispose = makeFakeBundle('after-dispose');
    const parkedAfter = await pool.park({
      projectPath: 'C:/Projects/BookA',
      nativeReference: { ...baseRef, conversationId: 'conv-after' },
      configSignature: sig,
      handle: afterDispose.handle,
      mcpHttp: afterDispose.mcpHttp,
      expectedMcpServerName: null,
      bridgeId: afterDispose.bridgeId,
      revokeBridgeSession: afterDispose.revokeBridgeSession,
      committedMessages: [{ role: 'user', content: 'after' }],
    });
    expect(parkedAfter).toBe(false);
    expect(afterDispose.retire).toHaveBeenCalledTimes(1);
  });

  it('reuses warm sessions across safe non-security skill() tool shrinks while failing closed on readonly downgrades, write-tool removal, added tools, or schema mutations', async () => {
    const mkTool = (id: string, prop = 'q'): PiNativeToolSpec => ({
      id,
      description: `Tool ${id}`,
      parametersJson: { type: 'object', properties: { [prop]: { type: 'string' } } },
    });
    const executionTools = [
      mkTool('recall_story'),
      mkTool('workbench_write_draft'),
      mkTool('set_participation_gear'),
      mkTool('assess_visual_opportunities'),
      mkTool('propose_visual_generation'),
      mkTool('delete_impact_preview'),
    ];
    // Simulates skill("character-naming") hiding 3 safe non-core tools in same execution/discussion mode
    const afterSkillShrink = [
      mkTool('recall_story'),
      mkTool('workbench_write_draft'),
      mkTool('set_participation_gear'),
    ];
    // Security downgrade to readonly: removes write + readonly-forbidden tools, leaving only read tools
    const downgradedReadonly = [mkTool('recall_story')];
    // Removing a privileged write tool (`workbench_write_draft`) is NEVER a safe shrink
    const removedWriteTool = [
      mkTool('recall_story'),
      mkTool('set_participation_gear'),
      mkTool('assess_visual_opportunities'),
    ];
    // Adding a new tool or changing a schema MUST rebuild
    const addedTool = [...afterSkillShrink, mkTool('inspect_plot')];
    const mutatedSchema = [
      mkTool('recall_story', 'changed_prop'),
      mkTool('workbench_write_draft'),
      mkTool('set_participation_gear'),
    ];

    expect(isSafeNonSecurityToolShrink(executionTools, afterSkillShrink)).toBe(true);
    expect(isSafeNonSecurityToolShrink(executionTools, downgradedReadonly)).toBe(false);
    expect(isSafeNonSecurityToolShrink(executionTools, removedWriteTool)).toBe(false);
    expect(isSafeNonSecurityToolShrink(executionTools, addedTool)).toBe(false);
    expect(isSafeNonSecurityToolShrink(executionTools, mutatedSchema)).toBe(false);
    expect(isSafeNonSecurityToolShrink(executionTools, [])).toBe(false);

    const pool = createAntigravityAcpSessionPool();
    const { tools: _omittedBaseTools, ...baseWithoutTools } = baseConfigInput;
    const baseSig = computeAcpSessionBaseConfigSignature(baseWithoutTools);
    const fullSig = computeAcpSessionConfigSignature({
      ...baseConfigInput,
      tools: executionTools,
    });
    const shrinkSig = computeAcpSessionConfigSignature({
      ...baseConfigInput,
      tools: afterSkillShrink,
    });
    expect(shrinkSig).not.toBe(fullSig);

    // 1. Safe non-security shrink -> warm session HIT!
    const b1 = makeFakeBundle('safe-shrink');
    await pool.park({
      projectPath: 'C:/Projects/BookA',
      nativeReference: baseRef,
      configSignature: fullSig,
      baseConfigSignature: baseSig,
      exposedTools: executionTools,
      handle: b1.handle,
      mcpHttp: b1.mcpHttp,
      expectedMcpServerName: 'novel_writing_safe',
      bridgeId: b1.bridgeId,
      revokeBridgeSession: b1.revokeBridgeSession,
      committedMessages: [
        { role: 'user', content: 'Turn 1' },
        { role: 'assistant', content: 'Reply 1' },
      ],
    });
    const hit = await pool.checkout({
      projectPath: 'C:/Projects/BookA',
      nativeReference: baseRef,
      configSignature: shrinkSig,
      baseConfigSignature: baseSig,
      tools: afterSkillShrink,
      messages: [
        { role: 'user', content: 'Turn 1' },
        { role: 'assistant', content: 'Reply 1' },
        { role: 'user', content: 'Turn 2 after skill()' },
      ],
    });
    expect(hit).not.toBeNull();
    expect(hit!.handle).toBe(b1.handle);
    expect(hit!.exposedTools).toEqual(executionTools);
    await hit!.cleanup();

    // 2. Security downgrade (to readonly) -> fail-closed EVICT & MISS!
    const b2 = makeFakeBundle('downgrade-evict');
    await pool.park({
      projectPath: 'C:/Projects/BookA',
      nativeReference: baseRef,
      configSignature: fullSig,
      baseConfigSignature: baseSig,
      exposedTools: executionTools,
      handle: b2.handle,
      mcpHttp: b2.mcpHttp,
      expectedMcpServerName: 'novel_writing_ro',
      bridgeId: b2.bridgeId,
      revokeBridgeSession: b2.revokeBridgeSession,
      committedMessages: [{ role: 'user', content: 'Turn 1' }],
    });
    const miss = await pool.checkout({
      projectPath: 'C:/Projects/BookA',
      nativeReference: baseRef,
      configSignature: computeAcpSessionConfigSignature({
        ...baseConfigInput,
        tools: downgradedReadonly,
      }),
      baseConfigSignature: baseSig,
      tools: downgradedReadonly,
      messages: [
        { role: 'user', content: 'Turn 1' },
        { role: 'user', content: 'Turn 2 readonly' },
      ],
    });
    expect(miss).toBeNull();
    expect(b2.retire).toHaveBeenCalledTimes(1);

    // 3. Blocker #2: discussion -> readonly downgrade that retains `workbench_write_draft` and
    // `workbench_request_execution` (both classified as `read` in toolPolicy and retained in readonly)
    // while removing `propose_visual_generation` / `set_participation_gear` MUST force rebuild!
    const restrictedDiscussionTools = [
      mkTool('recall_story'),
      mkTool('workbench_write_draft'),
      mkTool('workbench_request_execution'),
      mkTool('propose_visual_generation'),
      mkTool('set_participation_gear'),
    ];
    const downgradedReadonlyWithWorkbench = [
      mkTool('recall_story'),
      mkTool('workbench_write_draft'),
      mkTool('workbench_request_execution'),
    ];
    expect(
      isSafeNonSecurityToolShrink(restrictedDiscussionTools, downgradedReadonlyWithWorkbench),
    ).toBe(false);

    // Retaining a genuine READONLY_FORBIDDEN tool (`deep_inquiry_steer`) or real write tool (`write_chapter`)
    // proves non-readonly mode when hiding `propose_visual_generation`.
    const withRealDeepInquiryCommand = [
      mkTool('recall_story'),
      mkTool('deep_inquiry_steer'),
      mkTool('propose_visual_generation'),
    ];
    expect(
      isSafeNonSecurityToolShrink(withRealDeepInquiryCommand, [
        mkTool('recall_story'),
        mkTool('deep_inquiry_steer'),
      ]),
    ).toBe(true);
    // Removing `deep_inquiry_steer` itself is NOT in the safe shrink allowlist -> must rebuild!
    expect(
      isSafeNonSecurityToolShrink(withRealDeepInquiryCommand, [
        mkTool('recall_story'),
        mkTool('propose_visual_generation'),
      ]),
    ).toBe(false);

    // 4. Minor #6: duplicate tool IDs must be rejected by both `areAcpToolFacesEqual` and `isSafeNonSecurityToolShrink`
    expect(
      areAcpToolFacesEqual(
        [mkTool('recall_story'), mkTool('inspect_plot')],
        [mkTool('recall_story'), mkTool('recall_story')],
      ),
    ).toBe(false);
    expect(
      isSafeNonSecurityToolShrink(
        [mkTool('recall_story'), mkTool('recall_story'), mkTool('assess_visual_opportunities')],
        [mkTool('recall_story')],
      ),
    ).toBe(false);
    expect(
      isSafeNonSecurityToolShrink(
        [
          mkTool('recall_story'),
          mkTool('assess_visual_opportunities'),
          mkTool('delete_impact_preview'),
        ],
        [mkTool('recall_story'), mkTool('recall_story')],
      ),
    ).toBe(false);
  });
});
