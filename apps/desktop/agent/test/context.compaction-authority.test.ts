import { describe, expect, it, vi } from 'vitest';
import { compactWithSummarization } from '../src/context/summarizer';
import type { SessionMessage } from '../src/types';

const messages = (): SessionMessage[] =>
  Array.from({ length: 20 }, (_, index) => ({
    id: `source-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    createdAt: index + 1,
    content:
      index === 0
        ? 'Author decision: retain the clockmaker and never change the ending.'
        : `Source ${index}: ${'bounded context '.repeat(20)}`,
  }));

describe('compaction control failures', () => {
  it.each([
    'pi one-shot: turn-parent-conversation-cancelled',
    'pi operation: native-operation-current-bound-unsupported',
    'native-operation-plan-unresolvable',
    'pi one-shot: cli-native-temperature-unsupported',
  ])('does not turn %s into successful truncation', async (reason) => {
    const failure = new Error(reason);
    const generate = vi.fn(async (): Promise<{ content: string }> => {
      throw failure;
    });
    await expect(
      compactWithSummarization(messages(), { generate, abort: new AbortController().signal }),
    ).rejects.toBe(failure);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('does not truncate after a segmented request loses authority', async () => {
    const failure = new Error('pi operation: native-operation-source-stale');
    const generate = vi
      .fn()
      .mockRejectedValueOnce(new Error('qualified summarizer unavailable'))
      .mockRejectedValueOnce(failure);
    await expect(
      compactWithSummarization(messages(), { generate, abort: new AbortController().signal }),
    ).rejects.toBe(failure);
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('does not publish a model result after a new live cancellation', async () => {
    const controller = new AbortController();
    const stopped = new Error('author stopped maintenance');
    const generate = vi.fn(async () => {
      controller.abort(stopped);
      return { content: 'must not publish' };
    });
    await expect(
      compactWithSummarization(messages(), { generate, abort: controller.signal }),
    ).rejects.toBe(stopped);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('retains useful segmented and deterministic fallback for ordinary summarizer failures', async () => {
    const input = messages();
    const generate = vi.fn(async (): Promise<{ content: string }> => {
      throw new Error('qualified summarizer unavailable');
    });
    const result = await compactWithSummarization(input, {
      generate,
      abort: new AbortController().signal,
    });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(result.summary).toContain(
      'Author decision: retain the clockmaker and never change the ending.',
    );
    expect(result.retainedMessages).toEqual(input.slice(-6));
    expect(result.compactedCount).toBe(14);
  });
});
