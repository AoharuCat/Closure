import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAntigravityAcpMcpHttp } from '../src/runtime/cliBridge/antigravityAcpMcpHttp';
import {
  awaitAcpColdMcpToolsListReady,
  createAcpMcpToolsListTracker,
  DEFAULT_ACP_COLD_MCP_TOOLS_LIST_WAIT_MS,
  ensureAcpColdMcpToolsListForTurn,
  wrapAcpMcpHandlerForToolsListTracking,
} from '../src/runtime/cliBridge/antigravityAcpMcpReadiness';
import {
  AntigravityAcpSilentError,
  isRetryableAcpSilentError,
} from '../src/runtime/cliBridge/antigravityAcpSilentPatterns';
import { pickAcpTurnTimeouts } from '../src/runtime/cliBridge/antigravityAcpRetry';

const openedEndpoints: Awaited<ReturnType<typeof createAntigravityAcpMcpHttp>>[] = [];

afterEach(async () => {
  while (openedEndpoints.length) await openedEndpoints.pop()!.close();
});

describe('ACP cold-start MCP tools/list readiness tracker', () => {
  it('waits until delayed HTTP tools/list arrives, resolves in 0ms once served, and ignores non-list RPCs', async () => {
    const endpoint = await createAntigravityAcpMcpHttp({
      tools: [
        {
          name: 'read_chapters',
          description: 'Read chapter text',
          inputSchema: { type: 'object', properties: { chapterId: { type: 'string' } } },
        },
      ],
      token: randomUUID(),
      dispatch: async () => ({ ok: true as const, output: 'ok' }),
      assertCurrent: async () => {},
      onError: () => {},
    });
    openedEndpoints.push(endpoint);

    const postRpc = (method: string, params: Record<string, unknown> = {}) =>
      fetch(endpoint.serverUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2025-11-25',
          ...endpoint.headers,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });

    expect(endpoint.toolsListServedCount).toBe(0);

    // `initialize` does NOT satisfy tools/list readiness
    const initRes = await postRpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    expect(initRes.status).toBe(200);
    expect(endpoint.toolsListServedCount).toBe(0);

    // Delayed `tools/list` releases the waiter immediately upon completion
    const waitPromise = endpoint.waitForToolsList(5_000);
    let settled = false;
    void waitPromise.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    const listRes = await postRpc('tools/list');
    expect(listRes.status).toBe(200);
    await expect(waitPromise).resolves.toBe(true);
    expect(endpoint.toolsListServedCount).toBe(1);

    // Once already served, subsequent waits resolve immediately (0ms delay)
    const t0 = Date.now();
    await expect(endpoint.waitForToolsList(5_000)).resolves.toBe(true);
    expect(Date.now() - t0).toBeLessThan(50);
  });

  it('bounds cold-start wait on timeout, triggers optional probe once, and skips waiting for reused or non-MCP sessions', async () => {
    const tracker = createAcpMcpToolsListTracker();
    const probe = vi.fn(async () => {
      tracker.markToolsListServed();
    });

    const controller = new AbortController();
    const readyAfterProbe = await awaitAcpColdMcpToolsListReady({
      mcpReadiness: tracker,
      isReusedSession: false,
      hasAttachedMcpServers: true,
      timeoutMs: 25,
      signal: controller.signal,
      assertCurrent: async () => {},
      sessionId: 'sess-cold',
      modelId: 'gemini-test',
      expectedMcpServerName: 'novel-writing',
      onTimeoutProbe: probe,
    });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(readyAfterProbe).toBe(true);

    // Timeout with no tools/list ever arriving exits cleanly without hanging
    const silentTracker = createAcpMcpToolsListTracker();
    const t0 = Date.now();
    const readySilent = await awaitAcpColdMcpToolsListReady({
      mcpReadiness: silentTracker,
      isReusedSession: false,
      hasAttachedMcpServers: true,
      timeoutMs: 25,
      signal: controller.signal,
      assertCurrent: async () => {},
      sessionId: 'sess-silent',
      modelId: 'gemini-test',
    });
    expect(readySilent).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1_000);

    // Reused warm session never blocks even when tracker is at 0
    const warmStart = Date.now();
    const warmReady = await awaitAcpColdMcpToolsListReady({
      mcpReadiness: silentTracker,
      isReusedSession: true,
      hasAttachedMcpServers: true,
      timeoutMs: 5_000,
      signal: controller.signal,
      assertCurrent: async () => {},
      sessionId: 'sess-warm',
      modelId: 'gemini-test',
    });
    expect(warmReady).toBe(true);
    expect(Date.now() - warmStart).toBeLessThan(50);

    // Explicit 0ms timeout exits immediately without waiting or probing
    const zeroStart = Date.now();
    const zeroReady = await awaitAcpColdMcpToolsListReady({
      mcpReadiness: silentTracker,
      isReusedSession: false,
      hasAttachedMcpServers: true,
      timeoutMs: 0,
      signal: controller.signal,
      assertCurrent: async () => {},
      sessionId: 'sess-zero',
      modelId: 'gemini-test',
    });
    expect(zeroReady).toBe(false);
    expect(Date.now() - zeroStart).toBeLessThan(50);
    expect(
      pickAcpTurnTimeouts({ registry: () => undefined, coldMcpToolsListWaitMs: 0 }),
    ).toMatchObject({ coldMcpToolsListWaitMs: 0 });
  });

  it('bounds chunked request body reads to 4096 bytes and cancels cloned streams on non-2xx or thrown handler errors', async () => {
    const tracker = createAcpMcpToolsListTracker();

    // 1. Chunked >4096B tools/call body (no Content-Length): primary handler receives full payload, tracker skips without OOM
    const bigPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { text: 'x'.repeat(32_768) },
    });
    const encoded = new TextEncoder().encode(bigPayload);
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        for (let offset = 0; offset < encoded.byteLength; offset += 2_048) {
          ctrl.enqueue(encoded.subarray(offset, offset + 2_048));
        }
        ctrl.close();
      },
    });
    let primaryByteLength = 0;
    const wrappedChunked = wrapAcpMcpHandlerForToolsListTracking(
      {
        async fetch(req) {
          primaryByteLength = (await req.text()).length;
          return new Response('ok', { status: 200 });
        },
      },
      tracker,
    );
    const chunkedReq = new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      body: chunkedStream,
      duplex: 'half',
    } as RequestInit);
    const chunkedRes = await wrappedChunked.fetch(chunkedReq);
    expect(chunkedRes.status).toBe(200);
    expect(primaryByteLength).toBe(bigPayload.length);
    expect(tracker.toolsListServedCount).toBe(0);

    // 2. Non-2xx response on a never-closing stream immediately cancels cloned branch without hanging
    const stalledStreamFor401 = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","method":"tools/list"'));
      },
    });
    const wrapped401 = wrapAcpMcpHandlerForToolsListTracking(
      {
        async fetch() {
          return new Response('unauthorized', { status: 401 });
        },
      },
      tracker,
    );
    const t401 = Date.now();
    const res401 = await wrapped401.fetch(
      new Request('http://127.0.0.1/mcp', {
        method: 'POST',
        body: stalledStreamFor401,
        duplex: 'half',
      } as RequestInit),
    );
    expect(res401.status).toBe(401);
    expect(Date.now() - t401).toBeLessThan(500);
    expect(tracker.toolsListServedCount).toBe(0);

    // 3. Handler throw on a never-closing stream immediately cancels cloned branch and rethrows
    const stalledStreamForErr = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","method":"tools/list"'));
      },
    });
    const wrappedThrow = wrapAcpMcpHandlerForToolsListTracking(
      {
        async fetch() {
          throw new Error('upstream-handler-boom');
        },
      },
      tracker,
    );
    const tErr = Date.now();
    await expect(
      wrappedThrow.fetch(
        new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          body: stalledStreamForErr,
          duplex: 'half',
        } as RequestInit),
      ),
    ).rejects.toThrow('upstream-handler-boom');
    expect(Date.now() - tErr).toBeLessThan(500);
    expect(tracker.toolsListServedCount).toBe(0);
  });

  it('defaults cold MCP wait to 40s, recycles once on timeout, fails closed when persistent, and skips 0-tool turns', async () => {
    expect(DEFAULT_ACP_COLD_MCP_TOOLS_LIST_WAIT_MS).toBe(40_000);
    const controller = new AbortController();

    // 1. Timeout on attempt 1 recycles exactly once and succeeds when attempt 2 mounts tools.
    const retryTracker = createAcpMcpToolsListTracker();
    const recycleOk = vi.fn(async () => {
      retryTracker.markToolsListServed();
      return true;
    });
    await expect(
      ensureAcpColdMcpToolsListForTurn(
        { mcpReadiness: retryTracker, coldMcpToolsListWaitMs: 15 },
        { sessionId: 'sess-retry', modelId: 'gemini-test' },
        true,
        controller.signal,
        async () => {},
        recycleOk,
      ),
    ).resolves.toBeUndefined();
    expect(recycleOk).toHaveBeenCalledTimes(1);

    // 2. Persistent timeout after 1 recycle fails closed with a retryable ACP silent error.
    const deadTracker = createAcpMcpToolsListTracker();
    const recycleFail = vi.fn(async () => true);
    let caught: unknown;
    try {
      await ensureAcpColdMcpToolsListForTurn(
        { mcpReadiness: deadTracker, coldMcpToolsListWaitMs: 15 },
        { sessionId: 'sess-dead', modelId: 'gemini-test' },
        true,
        controller.signal,
        async () => {},
        recycleFail,
      );
    } catch (err) {
      caught = err;
    }
    expect(recycleFail).toHaveBeenCalledTimes(1);
    expect(caught).toBeInstanceOf(AntigravityAcpSilentError);
    expect((caught as AntigravityAcpSilentError).code).toBe('cli-acp-mcp-tools-list-timeout');
    expect((caught as AntigravityAcpSilentError).retryable).toBe(true);
    expect(isRetryableAcpSilentError(caught)).toBe(true);

    // 3. Explicit coldMcpToolsListWaitMs <= 0 opts out without waiting, recycling, or throwing.
    const optOutRecycle = vi.fn(async () => true);
    await expect(
      ensureAcpColdMcpToolsListForTurn(
        { mcpReadiness: deadTracker, coldMcpToolsListWaitMs: 0 },
        { sessionId: 'sess-opt-out', modelId: 'gemini-test' },
        true,
        controller.signal,
        async () => {},
        optOutRecycle,
      ),
    ).resolves.toBeUndefined();
    expect(optOutRecycle).not.toHaveBeenCalled();

    // 4. Intentional 0-tool turns never stall, recycle, or fail even when toolsListServedCount is 0.
    const noToolRecycle = vi.fn(async () => true);
    await expect(
      ensureAcpColdMcpToolsListForTurn(
        { mcpReadiness: deadTracker, coldMcpToolsListWaitMs: 15 },
        { sessionId: 'sess-no-tools', modelId: 'gemini-test' },
        false,
        controller.signal,
        async () => {},
        noToolRecycle,
      ),
    ).resolves.toBeUndefined();
    expect(noToolRecycle).not.toHaveBeenCalled();
  });
});
