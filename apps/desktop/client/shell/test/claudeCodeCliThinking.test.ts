import { describe, expect, it } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ThinkingControl } from '@closure/shared-contracts';
import { createClaudeCodeCliAdapter } from '../main/runtime/cliBridge/claudeCode/adapter';
import { createClaudeProfile } from '../main/runtime/cliBridge/claudeCode/environment';
import { createClaudeTurn } from '../main/runtime/cliBridge/claudeCode/sdkSession';
import { setup } from './claudeCodeCliQualificationFixture';

const suite = process.env.CLOSURE_CLAUDE_LOOPBACK_TEST === '1' ? describe : describe.skip;
suite('installed Claude thinking wire', () => {
  it.each([
    { name: 'unsupplied', thinking: undefined, modelId: 'haiku' },
    { name: 'ordinary-auto', thinking: { level: 'auto' }, modelId: 'haiku' },
    { name: 'off', thinking: { level: 'off' }, modelId: 'haiku' },
    { name: 'custom', thinking: { level: 'custom', custom: '1024' }, modelId: 'haiku' },
    { name: 'low', thinking: { level: 'low' }, modelId: 'sonnet' },
  ] satisfies { name: string; thinking: ThinkingControl | undefined; modelId: string }[])(
    'records $name control through the real SDK/CLI',
    async ({ name, thinking, modelId }) => {
      const f = await setup('text');
      const completion = await createClaudeTurn(
        f.sdk,
        { ...f.input, thinking, modelId, maxOutputTokens: 8192 },
        {
          onDelta: () => undefined,
          onUsage: () => undefined,
          onVisibleRound: () => undefined,
          onAssistant: async () => [],
        },
        f.profile,
        f.owned,
      ).run();
      const wire = f.fixture.requests.map((request) => ({
        model: request.model,
        max_tokens: request.max_tokens,
        thinking: request.thinking,
        output_config: request.output_config,
      }));
      await writeFile(
        `C:/workspace/closure/.trellis/tasks/10-11-cli-bridge-claude/research/thinking-wire-${name}-20261014.json`,
        JSON.stringify({ supplied: thinking ?? null, wire }, null, 2),
      );
      expect(completion.text).toBe('local fixture complete');
      expect(wire).toHaveLength(1);
      if (name === 'unsupplied' || name === 'ordinary-auto')
        expect(wire[0].thinking).toEqual({ type: 'enabled', budget_tokens: 8191 });
      if (name === 'off') expect(wire[0].thinking).toEqual({ type: 'disabled' });
      if (name === 'custom')
        expect(wire[0].thinking).toMatchObject({ type: 'enabled', budget_tokens: 1024 });
    },
    45_000,
  );
  it('retains explicit off on both actual capped requests', async () => {
    const f = await setup('capped-facts');
    const completion = await createClaudeTurn(
      f.sdk,
      {
        ...f.input,
        maxOutputTokens: 8192,
        maxRounds: 2,
        budget: { ...f.input.budget, maxVisibleRounds: 2 },
      },
      {
        onDelta: () => undefined,
        onUsage: () => undefined,
        onVisibleRound: () => undefined,
        onAssistant: async () => [],
      },
      f.profile,
      f.owned,
    ).run();
    expect(JSON.parse(completion.text).synopsis).toContain('brass key');
    expect(f.fixture.requests).toHaveLength(2);
    expect(f.fixture.requests.map((request) => request.thinking)).toEqual([
      { type: 'disabled' },
      { type: 'disabled' },
    ]);
    await writeFile(
      'C:/workspace/closure/.trellis/tasks/10-11-cli-bridge-claude/research/thinking-wire-off-continuation-20261014.json',
      JSON.stringify(
        {
          wire: f.fixture.requests.map((request) => ({
            model: request.model,
            max_tokens: request.max_tokens,
            thinking: request.thinking,
          })),
        },
        null,
        2,
      ),
    );
  }, 45_000);
  it('selected third-party settings cannot replace the native off control with private thinking/effort defaults', async () => {
    const f = await setup('capped-facts', 'fixture-gateway-flash');
    const directory = path.join(f.profile.cwd, '.claude');
    await mkdir(directory);
    const settings = path.join(directory, 'settings.json');
    await writeFile(
      settings,
      JSON.stringify({
        alwaysThinkingEnabled: true,
        effortLevel: 'max',
        modelSettings: { haiku: { effortLevel: 'high' } },
        env: {
          ANTHROPIC_BASE_URL: f.fixture.url,
          ANTHROPIC_AUTH_TOKEN: 'owned-fixture-only',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4-5',
          ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: 'Gateway flash',
          MAX_THINKING_TOKENS: '99999',
          CLAUDE_CODE_EFFORT_LEVEL: 'max',
        },
      }),
    );
    const adapter = createClaudeCodeCliAdapter({
      createProfile: async (ref) => {
        const profile = await createClaudeProfile(ref, { home: f.profile.cwd, env: {} });
        expect(profile.env.MAX_THINKING_TOKENS).toBeUndefined();
        expect(profile.env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
        return profile;
      },
    });
    const result = await adapter.runTurn(
      {
        ...f.input,
        configRef: settings,
        maxOutputTokens: 8192,
        maxRounds: 2,
        budget: { ...f.input.budget, maxVisibleRounds: 2 },
      },
      {
        onDelta: () => undefined,
        onUsage: () => undefined,
        onVisibleRound: () => undefined,
        onAssistant: async () => [],
      },
    );
    expect(JSON.parse(result.text).synopsis).toContain('brass key');
    expect(result.reportedModelIds).toEqual(['fixture-gateway-flash']);
    expect(f.fixture.requests).toHaveLength(2);
    for (const request of f.fixture.requests) {
      expect(request.model).toBe('claude-haiku-4-5');
      expect(request.thinking).toEqual({ type: 'disabled' });
      expect(request.output_config?.effort).toBeUndefined();
    }
    await writeFile(
      'C:/workspace/closure/.trellis/tasks/10-11-cli-bridge-claude/research/thinking-selected-settings-off-20261014.json',
      JSON.stringify(
        {
          evidenceKind: 'synthetic selected settings + actual installed production adapter',
          sourceThinkingKeysIgnored: [
            'alwaysThinkingEnabled',
            'effortLevel',
            'modelSettings',
            'MAX_THINKING_TOKENS',
            'CLAUDE_CODE_EFFORT_LEVEL',
          ],
          supplied: { level: 'off' },
          reportedModelIds: result.reportedModelIds,
          wire: f.fixture.requests.map((request) => ({
            model: request.model,
            max_tokens: request.max_tokens,
            thinking: request.thinking,
            output_config: request.output_config,
          })),
        },
        null,
        2,
      ),
    );
  }, 45_000);
  it('does not invent a thinking allocation when a structured caller has no finite output cap', async () => {
    const f = await setup('structured');
    await createClaudeTurn(
      f.sdk,
      { ...f.input, thinking: undefined, generation: { outputSchema: { type: 'object' } } },
      {
        onDelta: () => undefined,
        onUsage: () => undefined,
        onVisibleRound: () => undefined,
        onAssistant: async () => [],
      },
      f.profile,
      f.owned,
    ).run();
    expect(f.fixture.requests).toHaveLength(1);
    expect(f.fixture.requests[0].thinking?.type).toBe('enabled');
    expect(f.fixture.requests[0].thinking?.budget_tokens).toBeGreaterThan(2048);
  }, 45_000);
  it.each(['decon-p1b-facts', 'reader-audit-json-repair'] as const)(
    'allocates automatic thinking for the host-qualified %s JSON purpose without requiring outputSchema',
    async (source) => {
      const f = await setup('thinking-budget-facts');
      const rounds: string[] = [];
      const completion = await createClaudeTurn(
        f.sdk,
        {
          ...f.input,
          thinking: { level: 'auto' },
          maxOutputTokens: 8192,
          maxRounds: 2,
          jsonCompletionAllowance: { version: 1, source },
          budget: { ...f.input.budget, maxVisibleRounds: 2 },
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
      expect(JSON.parse(completion.text).synopsis).toContain('brass key');
      expect(completion.usageComplete).toBe(true);
      expect(completion.usage).toMatchObject({
        promptTokens: 20,
        completionTokens: 12,
        totalTokens: 32,
      });
      expect(rounds).toEqual(['fixture-response-1', 'fixture-response-2']);
      expect(f.fixture.requests).toHaveLength(2);
      for (const request of f.fixture.requests) {
        expect(request.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });
        expect(request.max_tokens).toBe(8192);
      }
    },
    45_000,
  );
  it.each([
    {
      name: 'bounded-haiku',
      modelId: 'haiku',
      cap: 8192,
      thinking: undefined,
      expected: { type: 'enabled', budget_tokens: 2048 },
    },
    {
      name: 'bounded-sonnet',
      modelId: 'sonnet',
      cap: 8192,
      thinking: undefined,
      expected: { type: 'disabled' },
    },
    {
      name: 'minimum-budget',
      modelId: 'haiku',
      cap: 4096,
      thinking: undefined,
      expected: { type: 'enabled', budget_tokens: 1024 },
    },
    {
      name: 'below-minimum',
      modelId: 'haiku',
      cap: 4095,
      thinking: undefined,
      expected: { type: 'disabled' },
    },
    {
      name: 'low-output-cap',
      modelId: 'haiku',
      cap: 512,
      thinking: undefined,
      expected: { type: 'disabled' },
    },
    {
      name: 'explicit-off',
      modelId: 'haiku',
      cap: 8192,
      thinking: { level: 'off' },
      expected: { type: 'disabled' },
    },
    {
      name: 'structured-auto',
      modelId: 'haiku',
      cap: 8192,
      thinking: { level: 'auto' },
      expected: { type: 'enabled', budget_tokens: 2048 },
    },
    {
      name: 'explicit-custom',
      modelId: 'haiku',
      cap: 8192,
      thinking: { level: 'custom', custom: '1024' },
      expected: { type: 'enabled', budget_tokens: 1024 },
    },
    ...(['low', 'medium', 'high', 'max'] as const).map((level) => ({
      name: `explicit-${level}`,
      modelId: 'sonnet',
      cap: 8192,
      thinking: { level },
      expected: { type: 'adaptive' },
    })),
  ] satisfies {
    name: string;
    modelId: string;
    cap: number;
    thinking: ThinkingControl | undefined;
    expected: object;
  }[])(
    'preserves structured $name control in actual wire',
    async ({ name, modelId, cap, thinking, expected }) => {
      const f = await setup('structured');
      const completion = await createClaudeTurn(
        f.sdk,
        {
          ...f.input,
          modelId,
          thinking,
          maxOutputTokens: cap,
          generation: {
            outputSchema: {
              type: 'object',
              properties: { 正文: { type: 'string' }, decision: { const: 'accepted' } },
              required: ['正文', 'decision'],
              additionalProperties: false,
            },
          },
        },
        {
          onDelta: () => undefined,
          onUsage: () => undefined,
          onVisibleRound: () => undefined,
          onAssistant: async () => [],
        },
        f.profile,
        f.owned,
      ).run();
      expect(JSON.parse(completion.text).decision).toBe('accepted');
      expect(f.fixture.requests).toHaveLength(1);
      expect(f.fixture.requests[0].max_tokens).toBe(cap);
      expect(f.fixture.requests[0].thinking).toEqual(expected);
      if (thinking && ['low', 'medium', 'high', 'max'].includes(thinking.level))
        expect(f.fixture.requests[0].output_config?.effort).toBe(thinking.level);
      await writeFile(
        `C:/workspace/closure/.trellis/tasks/10-11-cli-bridge-claude/research/thinking-wire-${name}-20261014.json`,
        JSON.stringify(
          {
            supplied: thinking ?? null,
            wire: f.fixture.requests.map((request) => ({
              model: request.model,
              max_tokens: request.max_tokens,
              thinking: request.thinking,
              output_config: request.output_config,
            })),
          },
          null,
          2,
        ),
      );
    },
    45_000,
  );
});
