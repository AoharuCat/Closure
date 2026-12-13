import { describe, it, expect, vi } from 'vitest';
import { prepareContext, createDefaultContextState } from '../src/context/contextManager';
import { CONTEXT_WINDOW, COMPACTION_TRIGGER_RATIO } from '../src/context/tokenEstimator';
import type { SessionMessage } from '../src/types';

function makeMessages(count: number, charsPer = 200): SessionMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `msg-${i}`,
    role: (i % 2 === 0 ? 'user' : 'assistant') as SessionMessage['role'],
    content: 'x'.repeat(charsPer),
    createdAt: Date.now() + i,
  }));
}

describe('contextManager', () => {
  it('does not compact when under threshold', async () => {
    const messages = makeMessages(10);
    const mockGenerate = vi.fn();

    const result = await prepareContext({
      systemPrompt: 'You are an assistant.',
      messages,
      contextState: createDefaultContextState(),
      generate: mockGenerate,
      abort: new AbortController().signal,
    });

    expect(result.compactionOccurred).toBe(false);
    expect(result.messages).toBe(messages);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it('triggers compaction when over threshold', async () => {
    // Each message ~750 chars ≈ 215 tokens. To hit 750K tokens threshold,
    // we need messages totaling ~2.625M chars. Let's fake by using calibration.
    const messages = makeMessages(20, 1000);
    const contextState = {
      ...createDefaultContextState(),
      // Force high calibration to simulate being over threshold.
      // S4a（task 08-25）：缺省红线 0.75 → 95%（950K）——20×1000 字符 ≈ 5.8K tokens，
      // 150 倍校准 ≈ 870K 已不够触发，抬高到 200 倍（≈1.16M > 950K）。
      tokenCalibrationRatio: 200.0,
    };

    const mockGenerate = vi.fn().mockResolvedValue({
      content: '## Summary\n- Compacted',
    });

    const result = await prepareContext({
      systemPrompt: 'System prompt',
      messages,
      contextState,
      generate: mockGenerate,
      abort: new AbortController().signal,
    });

    expect(result.compactionOccurred).toBe(true);
    expect(result.contextState.compactionCount).toBe(1);
    expect(result.contextState.compactedSummary).toContain('Summary');
    expect(result.compactedCount).toBeGreaterThan(0);
    expect(mockGenerate).toHaveBeenCalled();
  });

  it('provides cache config with pinned content', async () => {
    const messages = makeMessages(5);
    const pinnedContext = [
      {
        id: 'p1',
        type: 'character' as const,
        label: 'Hero',
        content: 'A brave knight',
        priority: 80,
        createdAt: 1,
      },
    ];

    const result = await prepareContext({
      systemPrompt: 'System',
      messages,
      contextState: createDefaultContextState(),
      pinnedContext,
      generate: vi.fn(),
      abort: new AbortController().signal,
    });

    expect(result.cacheConfig.pinnedContent).toContain('Hero');
    expect(result.cacheConfig.pinnedContent).toContain('brave knight');
  });

  it('includes existing summary in cacheConfig', async () => {
    const messages = makeMessages(5);
    const contextState = {
      ...createDefaultContextState(),
      compactedSummary: '## Previous conversation about writing chapter 1',
    };

    const result = await prepareContext({
      systemPrompt: 'System',
      messages,
      contextState,
      generate: vi.fn(),
      abort: new AbortController().signal,
    });

    expect(result.cacheConfig.compactedSummary).toContain('chapter 1');
  });

  describe('Round 22 Micro P1-3: 80% compaction rethrows all abort & fatal control failures', () => {
    const makeOverflowInput = (
      generate: ReturnType<typeof vi.fn>,
      abort = new AbortController().signal,
    ) => ({
      systemPrompt: 'System prompt',
      messages: makeMessages(20, 1000),
      contextState: {
        ...createDefaultContextState(),
        tokenCalibrationRatio: 200.0,
      },
      generate,
      abort,
    });

    it('rethrows plain Error(name="AbortError") such as createCliAbortError and CodexCancellationError, as well as DOMException AbortError and custom abort reason', async () => {
      // 1. Plain Error with name === 'AbortError' (mirrors createCliAbortError)
      const cliAbort = new Error('CLI invocation aborted');
      cliAbort.name = 'AbortError';
      await expect(
        prepareContext(makeOverflowInput(vi.fn().mockRejectedValue(cliAbort))),
      ).rejects.toBe(cliAbort);

      // 2. Error subclass with readonly name = 'AbortError' (mirrors CodexCancellationError)
      class FakeCodexCancellationError extends Error {
        override readonly name = 'AbortError';
      }
      const codexCancel = new FakeCodexCancellationError('Codex invocation aborted');
      await expect(
        prepareContext(makeOverflowInput(vi.fn().mockRejectedValue(codexCancel))),
      ).rejects.toBe(codexCancel);

      // 3. DOMException AbortError
      const domAbort = new DOMException('Operation aborted', 'AbortError');
      await expect(
        prepareContext(makeOverflowInput(vi.fn().mockRejectedValue(domAbort))),
      ).rejects.toBe(domAbort);

      // 4. Live AbortController cancellation with non-DOMException custom reason
      const ac = new AbortController();
      const customReason = new Error('author stopped compaction');
      const liveCancelGenerate = vi.fn(async () => {
        ac.abort(customReason);
        return { content: 'must not be accepted' };
      });
      await expect(prepareContext(makeOverflowInput(liveCancelGenerate, ac.signal))).rejects.toBe(
        customReason,
      );
    });

    it.each([
      {
        label: 'ModelResolutionError',
        makeErr: () =>
          Object.assign(new Error('model slot unbound'), { name: 'ModelResolutionError' }),
      },
      {
        label: 'SecretDecryptionError',
        makeErr: () =>
          Object.assign(new Error('vault decrypt failed'), { name: 'SecretDecryptionError' }),
      },
      {
        label: 'native-*',
        makeErr: () => new Error('pi operation: native-operation-source-stale'),
      },
      { label: 'run-budget-*', makeErr: () => new Error('run-budget-exceeded') },
      { label: 'authority-*', makeErr: () => new Error('authority-lost') },
      {
        label: 'turn-parent-*',
        makeErr: () => new Error('pi one-shot: turn-parent-conversation-cancelled'),
      },
      {
        label: 'cli-native-*',
        makeErr: () => new Error('pi one-shot: cli-native-temperature-unsupported'),
      },
    ])(
      'rethrows fatal control failure ($label) instead of silently proceeding with uncompacted overflowing context',
      async ({ makeErr }) => {
        const fatalErr = makeErr();
        const generate = vi.fn().mockRejectedValue(fatalErr);
        await expect(prepareContext(makeOverflowInput(generate))).rejects.toBe(fatalErr);
        expect(generate).toHaveBeenCalledTimes(1);
      },
    );

    it('still falls back gracefully via summarizer segmented/hard-truncation for ordinary transient LLM errors', async () => {
      const generate = vi.fn().mockRejectedValue(new Error('transient upstream 503'));
      const result = await prepareContext(makeOverflowInput(generate));
      expect(result.compactionOccurred).toBe(true);
      expect(result.compactedCount).toBeGreaterThan(0);
    });
  });
});
