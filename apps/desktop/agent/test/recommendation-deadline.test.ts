import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  generateJudgedRecommendation,
  __clearMethodologyRecommendationCachesForTest,
  lookupJudgedRecommendation,
  getLatestMethodologyRecommendation,
} from '../src/runtime/methodologyRecommendation';
import {
  generateResearchRecommendation,
  __clearResearchRecommendationCachesForTest,
  lookupResearchRecommendation,
} from '../src/runtime/researchRecommendation';
import {
  CLI_RECOMMENDATION_TIMEOUT_MS,
  type RecommendationDeadlineCall,
} from '../src/runtime/recommendationDeadline';
import type { generate as Generate } from '../src/provider/ipc-provider';
import { rmBestEffort } from './rmBestEffort';

type GenerateResult = Awaited<ReturnType<typeof Generate>>;

const projectPath = mkdtempSync(join(tmpdir(), 'recommendation-deadline-'));
beforeEach(() => {
  vi.useFakeTimers();
  __clearMethodologyRecommendationCachesForTest();
  __clearResearchRecommendationCachesForTest();
});
afterEach(() => vi.useRealTimers());
afterAll(() => rmBestEffort(projectPath));
const payload = (kind: string) =>
  JSON.stringify(
    kind === 'methodology'
      ? { items: [{ name: 'four-causes-method', reason: 'Owned source is ready.' }] }
      : {
          suggestions: [
            {
              domain: 'history',
              point: 'Clock records',
              covered: false,
              reason: 'Check the source.',
            },
          ],
        },
  );
function invoke(
  kind: string,
  generate: typeof Generate,
  controls: Partial<RecommendationDeadlineCall> = {},
  callerProject = projectPath,
) {
  const input = { userPrompt: 'Owned source', fingerprint: `${kind}-owned` };
  const call = {
    generate,
    projectPath: callerProject,
    modelRef: { keyId: 'owned-key', modelId: 'name-does-not-prove-cli' },
    ...controls,
  };
  return kind === 'methodology'
    ? generateJudgedRecommendation(input, ['four-causes-method'], call)
    : generateResearchRecommendation(input, call);
}

it.each(['methodology', 'research'])(
  '%s permits slow trusted CLI output after the old8s window',
  async (kind) => {
    const generate = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 9000));
      return { content: payload(kind), finishReason: 'stop' };
    });
    const pending = invoke(kind, generate, { resolveExternalTurnMode: async () => 'text-only' });
    await vi.advanceTimersByTimeAsync(9001);
    expect(await pending).toHaveLength(1);
    expect(generate).toHaveBeenCalledTimes(1);
  },
);

it.each(['methodology', 'research'])(
  '%s keeps HTTP8s and never guesses from a model label',
  async (kind) => {
    const generate = vi.fn<typeof Generate>(async (_messages, _system, _tools, signal) => {
      await new Promise((resolve) => setTimeout(resolve, 9000));
      signal?.throwIfAborted();
      return { content: payload(kind), finishReason: 'stop' };
    });
    const pending = invoke(kind, generate, { resolveExternalTurnMode: async () => undefined });
    await vi.advanceTimersByTimeAsync(8000);
    expect(await pending).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1001);
    expect(generate).toHaveBeenCalledTimes(1);
  },
);

it.each(['methodology', 'research'])(
  '%s aborts at an explicit short bound and cannot retry/cache late output',
  async (kind) => {
    const generate = vi.fn<typeof Generate>(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { content: payload(kind), finishReason: 'stop' };
    });
    const pending = invoke(kind, generate, {
      timeoutMs: 50,
      resolveExternalTurnMode: async () => 'text-only',
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(await pending).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(
      (kind === 'methodology' ? lookupJudgedRecommendation : lookupResearchRecommendation)(
        `${kind}-owned`,
      ),
    ).toBeUndefined();
  },
);

it.each(['methodology', 'research'])(
  '%s honors author cancellation without waiting for its generation to cooperate',
  async (kind) => {
    const controller = new AbortController();
    const generate = vi.fn<typeof Generate>(async () => {
      await new Promise((resolve) => setTimeout(resolve, 9000));
      return { content: payload(kind), finishReason: 'stop' };
    });
    const pending = invoke(kind, generate, {
      signal: controller.signal,
      resolveExternalTurnMode: async () => 'text-only',
    });
    await vi.advanceTimersByTimeAsync(1);
    controller.abort();
    expect(await pending).toBeUndefined();
    await vi.advanceTimersByTimeAsync(9000);
    expect(generate).toHaveBeenCalledTimes(1);
  },
);

it.each(['methodology', 'research'])(
  '%s preserves one producer while an inflight subscriber has a shorter bound',
  async (kind) => {
    const generate = vi.fn<typeof Generate>(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { content: payload(kind), finishReason: 'stop' };
    });
    const first = invoke(kind, generate, { resolveExternalTurnMode: async () => 'text-only' });
    const second = invoke(kind, generate, {
      timeoutMs: 50,
      resolveExternalTurnMode: async () => 'text-only',
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(await second).toBeUndefined();
    await vi.advanceTimersByTimeAsync(151);
    expect(await first).toHaveLength(1);
    expect(generate).toHaveBeenCalledTimes(1);
  },
);

it.each(['methodology', 'research'])(
  '%s never shares an active producer across distinct original owners',
  async (kind) => {
    const finishes: Array<(value: GenerateResult) => void> = [],
      signals: AbortSignal[] = [];
    const generate = vi.fn<typeof Generate>((_messages, _system, _tools, signal) => {
      signals.push(signal);
      return new Promise((resolve) => {
        finishes.push(resolve);
      });
    });
    const controller = new AbortController();
    const firstProject = join(projectPath, `${kind}-cancelled-first`),
      secondProject = join(projectPath, `${kind}-live-second`);
    const first = invoke(kind, generate, { signal: controller.signal }, firstProject);
    const second = invoke(kind, generate, {}, secondProject);
    controller.abort(new DOMException('First subscriber Stop', 'AbortError'));
    expect(await first).toBeUndefined();
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
    expect(
      (kind === 'methodology' ? lookupJudgedRecommendation : lookupResearchRecommendation)(
        `${kind}-owned`,
      ),
    ).toBeUndefined();
    finishes[0]({ content: payload(kind), finishReason: 'stop' });
    finishes[1]({ content: payload(kind), finishReason: 'stop' });
    expect(await second).toHaveLength(1);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(
      (kind === 'methodology' ? lookupJudgedRecommendation : lookupResearchRecommendation)(
        `${kind}-owned`,
      )?.kind,
    ).toBe('ok');
    if (kind === 'methodology') {
      expect(getLatestMethodologyRecommendation(firstProject)).toBeUndefined();
      expect(getLatestMethodologyRecommendation(secondProject)?.items).toHaveLength(1);
    }
  },
);

it.each(['methodology', 'research'])(
  '%s retains the original owner Stop for every same-owner subscriber',
  async (kind) => {
    let finish!: (value: GenerateResult) => void, signal!: AbortSignal;
    const generate = vi.fn<typeof Generate>((_messages, _system, _tools, current) => {
      signal = current;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const controller = new AbortController();
    const first = invoke(kind, generate, { signal: controller.signal });
    const second = invoke(kind, generate, { signal: controller.signal });
    expect(generate).toHaveBeenCalledOnce();
    controller.abort();
    expect(await first).toBeUndefined();
    expect(await second).toBeUndefined();
    expect(signal.aborted).toBe(true);
    finish({ content: payload(kind), finishReason: 'stop' });
    await vi.advanceTimersByTimeAsync(0);
    expect(
      (kind === 'methodology' ? lookupJudgedRecommendation : lookupResearchRecommendation)(
        `${kind}-owned`,
      ),
    ).toBeUndefined();
  },
);

it.each(['methodology', 'research'])(
  '%s keeps a longer subscriber alive after the first subscriber deadline',
  async (kind) => {
    let producerSignal: AbortSignal | undefined;
    const generate = vi.fn<typeof Generate>(async (_messages, _system, _tools, signal) => {
      producerSignal = signal;
      await new Promise((resolve) => setTimeout(resolve, 200));
      signal?.throwIfAborted();
      return { content: payload(kind), finishReason: 'stop' };
    });
    const owner = new AbortController();
    const first = invoke(kind, generate, { signal: owner.signal, timeoutMs: 50 });
    const second = invoke(kind, generate, { signal: owner.signal });
    await vi.advanceTimersByTimeAsync(50);
    expect(await first).toBeUndefined();
    expect(producerSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(150);
    expect(await second).toHaveLength(1);
    expect(generate).toHaveBeenCalledOnce();
  },
);

it.each(['methodology', 'research'])(
  '%s aborts an abandoned producer and its late finally cannot remove its replacement',
  async (kind) => {
    const signals: AbortSignal[] = [],
      finishes: Array<(value: GenerateResult) => void> = [];
    const generate = vi.fn<typeof Generate>((_messages, _system, _tools, signal) => {
      signals.push(signal!);
      return new Promise((resolve) => {
        finishes.push(resolve);
      });
    });
    const controller = new AbortController();
    const first = invoke(kind, generate, { signal: controller.signal });
    controller.abort();
    expect(await first).toBeUndefined();
    expect(signals[0].aborted).toBe(true);
    const replacement = invoke(kind, generate);
    finishes[0]({ content: payload(kind), finishReason: 'stop' });
    await vi.advanceTimersByTimeAsync(0);
    const subscriber = invoke(kind, generate);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(signals[1].aborted).toBe(false);
    finishes[1]({ content: payload(kind), finishReason: 'stop' });
    expect(await replacement).toHaveLength(1);
    expect(await subscriber).toHaveLength(1);
  },
);

it.each(['methodology', 'research'])(
  '%s includes a hanging route resolver in the unqualified8s bound',
  async (kind) => {
    let resolveRoute!: (mode: 'text-only') => void;
    const route = new Promise<'text-only'>((resolve) => {
      resolveRoute = resolve;
    });
    const generate = vi.fn<typeof Generate>();
    const pending = invoke(kind, generate, { resolveExternalTurnMode: () => route });
    await vi.advanceTimersByTimeAsync(8000);
    expect(await pending).toBeUndefined();
    resolveRoute('text-only');
    await vi.advanceTimersByTimeAsync(0);
    expect(generate).not.toHaveBeenCalled();
  },
);

it.each(['methodology', 'research'])(
  '%s spends HTTP route-resolution time inside its original8s bound',
  async (kind) => {
    const generate = vi.fn<typeof Generate>(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return { content: payload(kind), finishReason: 'stop' };
    });
    const pending = invoke(kind, generate, {
      resolveExternalTurnMode: async () => {
        await new Promise((resolve) => setTimeout(resolve, 7000));
        return undefined;
      },
    });
    await vi.advanceTimersByTimeAsync(7000);
    expect(generate).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(generate).toHaveBeenCalledOnce();
  },
);

it.each(['methodology', 'research'])(
  '%s refuses zero/invalid caller bounds without starting a producer',
  async (kind) => {
    const generate = vi.fn<typeof Generate>();
    for (const timeoutMs of [0, -1, Number.NaN, Infinity])
      expect(await invoke(kind, generate, { timeoutMs })).toBeUndefined();
    expect(generate).not.toHaveBeenCalled();
    expect(
      (kind === 'methodology' ? lookupJudgedRecommendation : lookupResearchRecommendation)(
        `${kind}-owned`,
      ),
    ).toBeUndefined();
  },
);

it.each(['methodology', 'research'])(
  '%s cannot share an active attempt across selected model references',
  async (kind) => {
    const finishes: Array<(value: GenerateResult) => void> = [];
    const generate = vi.fn<typeof Generate>(
      () =>
        new Promise((resolve) => {
          finishes.push(resolve);
        }),
    );
    const owner = new AbortController();
    const first = invoke(kind, generate, { signal: owner.signal });
    const second = invoke(kind, generate, {
      signal: owner.signal,
      modelRef: { keyId: 'other-key', modelId: 'other-model' },
    });
    expect(generate).toHaveBeenCalledTimes(2);
    for (const finish of finishes) finish({ content: payload(kind), finishReason: 'stop' });
    expect(await first).toHaveLength(1);
    expect(await second).toHaveLength(1);
  },
);

it.each(['methodology', 'research'])(
  '%s handles Stop while route resolution is still pending',
  async (kind) => {
    let resolveRoute!: (mode: 'text-only') => void;
    const route = new Promise<'text-only'>((resolve) => {
      resolveRoute = resolve;
    });
    const controller = new AbortController(),
      generate = vi.fn<typeof Generate>();
    const pending = invoke(kind, generate, {
      signal: controller.signal,
      resolveExternalTurnMode: () => route,
    });
    controller.abort();
    expect(await pending).toBeUndefined();
    resolveRoute('text-only');
    await vi.advanceTimersByTimeAsync(0);
    expect(generate).not.toHaveBeenCalled();
  },
);

it.each(['methodology', 'research'])(
  '%s counts successful route resolution against the original CLI deadline',
  async (kind) => {
    const routeMs = 7000;
    const remainingMs = CLI_RECOMMENDATION_TIMEOUT_MS - routeMs;
    const generate = vi.fn<typeof Generate>(async () => {
      await new Promise((resolve) => setTimeout(resolve, remainingMs + 1000));
      return { content: payload(kind), finishReason: 'stop' };
    });
    const pending = invoke(kind, generate, {
      resolveExternalTurnMode: async () => {
        await new Promise((resolve) => setTimeout(resolve, routeMs));
        return 'text-only';
      },
    });
    await vi.advanceTimersByTimeAsync(routeMs);
    expect(generate).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(remainingMs);
    expect(await pending).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(generate).toHaveBeenCalledOnce();
    expect(
      (kind === 'methodology' ? lookupJudgedRecommendation : lookupResearchRecommendation)(
        `${kind}-owned`,
      )?.kind,
    ).toBe('failed');
  },
);

it.each(['methodology', 'research'])(
  '%s shares one CLI deadline across schema retry',
  async (kind) => {
    const firstAttemptMs = CLI_RECOMMENDATION_TIMEOUT_MS - 10_000;
    const generate = vi.fn(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, generate.mock.calls.length === 1 ? firstAttemptMs : 20_000),
      );
      return {
        content: generate.mock.calls.length === 1 ? 'malformed JSON' : payload(kind),
        finishReason: 'stop',
      };
    });
    const pending = invoke(kind, generate, { resolveExternalTurnMode: async () => 'text-only' });
    await vi.advanceTimersByTimeAsync(firstAttemptMs);
    expect(generate).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(
      (kind === 'methodology' ? lookupJudgedRecommendation : lookupResearchRecommendation)(
        `${kind}-owned`,
      )?.kind,
    ).toBe('failed');
  },
);

it.each(['methodology', 'research'])(
  '%s degrades an already-cancelled subscriber without disrupting its shared producer',
  async (kind) => {
    const generate = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { content: payload(kind), finishReason: 'stop' };
    });
    const first = invoke(kind, generate, { resolveExternalTurnMode: async () => 'text-only' });
    const controller = new AbortController();
    controller.abort();
    expect(
      await invoke(kind, generate, {
        signal: controller.signal,
        resolveExternalTurnMode: async () => 'text-only',
      }),
    ).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(await first).toHaveLength(1);
    expect(generate).toHaveBeenCalledTimes(1);
  },
);

it.each(['methodology', 'research'])(
  '%s does not retry a native budget refusal wrapped by the HTTP one-shot carrier',
  async (kind) => {
    const generate = vi.fn(async () => {
      throw new Error(
        'pi one-shot: unanswered: faulted: model request admission denied: run-budget-exceeded: owned finite ceiling',
      );
    });
    expect(await invoke(kind, generate)).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(
      (kind === 'methodology' ? lookupJudgedRecommendation : lookupResearchRecommendation)(
        `${kind}-owned`,
      )?.kind,
    ).toBe('failed');
  },
);

it.each(['methodology', 'research'])(
  '%s retains one useful retry for an ordinary wrapped provider fault',
  async (kind) => {
    const generate = vi.fn(async () => {
      if (generate.mock.calls.length === 1)
        throw new Error('pi one-shot: unanswered: faulted: provider temporarily unavailable');
      return { content: payload(kind), finishReason: 'stop' };
    });
    expect(await invoke(kind, generate)).toHaveLength(1);
    expect(generate).toHaveBeenCalledTimes(2);
  },
);
