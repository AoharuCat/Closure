import { describe, expect, it } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { createClaudeTurn } from '../main/runtime/cliBridge/claudeCode/sdkSession';
import { parseDeconFactsSegmentResponse } from '../main/decon/p1Extract';
import { setup, type FixtureResponse } from './claudeCodeCliQualificationFixture';

const suite = process.env.CLOSURE_CLAUDE_LOOPBACK_TEST === '1' ? describe : describe.skip;
const exactPath =
  'C:/workspace/closure/.trellis/tasks/10-11-cli-bridge-acceptance/evidence/claude-decon-json-allocation-text-20261014.json';
const valid = JSON.stringify({
  synopsis: 'Owned brass key: the witness said "continue". Unicode stays exact: 中文😀.',
  entities: [],
  events: [],
  relationshipEdges: [],
  foreshadowPlanted: [],
  infoGap: [],
});
suite('actual SDK JSON byte boundaries', () => {
  it.each(['escaped-quote', 'surrogate', 'nonempty-start', 'nonempty-successor'] as const)(
    'preserves exact valid %s bytes across two counted capped responses',
    async (boundary) => {
      const offset =
        boundary === 'escaped-quote'
          ? valid.indexOf('\\"') + 1
          : boundary === 'surrogate'
            ? valid.indexOf('😀') + 1
            : 17;
      const prefix = valid.slice(0, offset);
      const suffix = valid.slice(offset);
      const plan: FixtureResponse[] = [
        {
          text: prefix,
          stopReason: 'max_tokens',
          ...(boundary === 'nonempty-start'
            ? { initialText: prefix.slice(0, 5), text: prefix.slice(5) }
            : {}),
        },
        {
          text: suffix,
          stopReason: 'end_turn',
          ...(boundary === 'nonempty-successor'
            ? { initialText: suffix.slice(0, 5), text: suffix.slice(5) }
            : {}),
        },
      ];
      const f = await setup('text', undefined, plan);
      const rounds: string[] = [];
      const turn = createClaudeTurn(
        f.sdk,
        {
          ...f.input,
          maxRounds: 2,
          budget: { ...f.input.budget, maxVisibleRounds: 2 },
          maxOutputTokens: 8192,
        },
        {
          onDelta: () => undefined,
          onUsage: () => undefined,
          onVisibleRound: (id) => {
            rounds.push(id);
          },
          onAssistant: async () => [],
        },
        f.profile,
        f.owned,
      );
      if (boundary === 'nonempty-start' || boundary === 'surrogate') {
        await expect(turn.run()).rejects.toMatchObject({
          message: 'claude-cli-continuation-history-unqualified',
          usageComplete: false,
          usage: { promptTokens: 10, completionTokens: 6 },
        });
        expect(rounds).toEqual(['fixture-response-1']);
        expect(f.fixture.requests.length).toBeGreaterThanOrEqual(1);
        expect(f.fixture.requests.length).toBeLessThanOrEqual(2);
        await writeFile(
          `C:/workspace/closure/.trellis/tasks/10-11-cli-bridge-claude/research/json-boundary-${boundary}-refused-20261014.json`,
          JSON.stringify(
            {
              boundary,
              outcome: 'typed refusal before accepting a continuation',
              rounds,
              requestCount: f.fixture.requests.length,
              remoteAlreadyStartedSuccessorUnknown: true,
              observedUsage: { promptTokens: 10, completionTokens: 6 },
              usageComplete: false,
            },
            null,
            2,
          ),
        );
        return;
      }
      const result = await turn.run();
      expect(result.text).toBe(valid);
      expect(parseDeconFactsSegmentResponse(result.text)?.output.synopsis).toContain('中文😀');
      expect(f.fixture.requests).toHaveLength(2);
      expect(rounds).toEqual(['fixture-response-1', 'fixture-response-2']);
      const previous =
        f.fixture.requests[1].messages
          ?.filter((message) => message.role === 'assistant')
          .flatMap((message) => (Array.isArray(message.content) ? message.content : [])) ?? [];
      const sdkHistoryText = previous.find((part) => part.type === 'text')?.text;
      // Qualify the native returned bytes separately from the pinned CLI's
      // continuation input projection. Its isolated surrogate replacement and
      // omitted initial block text remain upstream limitations, not repaired facts.
      expect(sdkHistoryText).toBe(prefix);
      await writeFile(
        `C:/workspace/closure/.trellis/tasks/10-11-cli-bridge-claude/research/json-boundary-${boundary}-20261014.json`,
        JSON.stringify(
          {
            boundary,
            nativeTextExact: result.text === valid,
            factsAccepted: !!parseDeconFactsSegmentResponse(result.text),
            rounds,
            requestCount: f.fixture.requests.length,
            sdkContinuationHistoryExact: sdkHistoryText === prefix,
            sdkContinuationHistoryLength:
              typeof sdkHistoryText === 'string' ? sdkHistoryText.length : undefined,
            observedPrefixLength: prefix.length,
            usage: result.usage,
            usageComplete: result.usageComplete,
          },
          null,
          2,
        ),
      );
    },
    45_000,
  );
  it('retains single-response initial block text when the installed SDK terminal omits it', async () => {
    const f = await setup('text', undefined, [
      { initialText: valid.slice(0, 5), text: valid.slice(5), stopReason: 'end_turn' },
    ]);
    const deltas: string[] = [];
    const rounds: string[] = [];
    const result = await createClaudeTurn(
      f.sdk,
      f.input,
      {
        onDelta: (field, text) => {
          if (field === 'text') deltas.push(text);
        },
        onUsage: () => undefined,
        onVisibleRound: (id) => {
          rounds.push(id);
        },
        onAssistant: async () => [],
      },
      f.profile,
      f.owned,
    ).run();
    expect(result.text).toBe(valid);
    expect(deltas.join('')).toBe(valid);
    expect(parseDeconFactsSegmentResponse(result.text)).not.toBeNull();
    expect(f.fixture.requests).toHaveLength(1);
    expect(rounds).toEqual(['fixture-response-1']);
  }, 45_000);
  it.each([false, true])(
    'passes the exact owned malformed sample unchanged, split=%s, and the real consumer rejects it',
    async (split) => {
      const sample = JSON.parse(await readFile(exactPath, 'utf8')).entries[0].messages[0]
        .text as string;
      const plan: FixtureResponse[] = split
        ? [
            { text: sample.slice(0, 3419), stopReason: 'max_tokens' },
            { text: sample.slice(3419), stopReason: 'end_turn' },
          ]
        : [{ text: sample, stopReason: 'end_turn' }];
      const f = await setup('text', undefined, plan);
      const rounds: string[] = [];
      const result = await createClaudeTurn(
        f.sdk,
        {
          ...f.input,
          maxRounds: 2,
          budget: { ...f.input.budget, maxVisibleRounds: 2 },
          maxOutputTokens: 8192,
        },
        {
          onDelta: () => undefined,
          onUsage: () => undefined,
          onVisibleRound: (id) => {
            rounds.push(id);
          },
          onAssistant: async () => [],
        },
        f.profile,
        f.owned,
      ).run();
      expect(result.text).toBe(sample);
      expect(result.text).not.toContain('\uFFFD');
      expect(() => JSON.parse(result.text)).toThrow();
      expect(parseDeconFactsSegmentResponse(result.text)).toBeNull();
      expect(f.fixture.requests).toHaveLength(split ? 2 : 1);
      expect(rounds).toHaveLength(split ? 2 : 1);
      expect(result.usageComplete).toBe(true); // Complete reported generation, invalid business content.
      await writeFile(
        `C:/workspace/closure/.trellis/tasks/10-11-cli-bridge-claude/research/json-malformed-replay-${split}-20261014.json`,
        JSON.stringify(
          {
            scope: 'Owned response text only; no source prompt or thinking',
            split,
            exactTextPreserved: result.text === sample,
            length: result.text.length,
            syntaxValid: false,
            factsAccepted: false,
            rounds,
            usage: result.usage,
            usageComplete: result.usageComplete,
          },
          null,
          2,
        ),
      );
    },
    45_000,
  );
});
