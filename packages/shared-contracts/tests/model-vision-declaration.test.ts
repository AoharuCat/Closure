import { describe, expect, it } from 'vitest';
import { modelConfigSaveSchema, modelDefaultsSchema, resolveModelInfoWithDefaults } from '../src';

describe('common author-declared model image capability', () => {
  it.each(['openai-compatible', 'claude-code-cli'] as const)(
    '%s keeps automatic, positive and negative declarations distinct',
    (protocol) => {
      for (const vision of [true, false, undefined]) {
        const key = {
          id: 'owned',
          name: 'Owned',
          protocol,
          ...(protocol === 'openai-compatible'
            ? { baseUrl: 'http://127.0.0.1:1', apiKey: 'not-sent' }
            : { cliExecutable: 'owned-fixture', apiKey: '' }),
          models: [
            {
              id: 'unknown-owned-model',
              alias: 'Custom',
              capability: 'text',
              enabled: true,
              ...(vision === undefined ? {} : { defaults: { vision } }),
            },
          ],
        };
        const parsed = modelConfigSaveSchema.parse({ keys: [key] });
        expect(parsed.keys[0].models[0].defaults).toEqual(
          vision === undefined ? undefined : { vision },
        );
      }
    },
  );
  it('does not reinterpret strings, numbers, null or missing metadata as model evidence', () => {
    for (const vision of ['true', 'false', 0, 1, null])
      expect(modelDefaultsSchema.safeParse({ vision }).success).toBe(false);
    expect(modelDefaultsSchema.safeParse({}).success).toBe(false);
    expect(resolveModelInfoWithDefaults('unknown-owned-model')).not.toHaveProperty('vision');
    expect(resolveModelInfoWithDefaults('gpt-4o').vision).toBe(true);
    expect(resolveModelInfoWithDefaults('unknown-owned-model', { vision: true }).vision).toBe(true);
    expect(resolveModelInfoWithDefaults('gpt-4o', { vision: false }).vision).toBe(false);
    expect(resolveModelInfoWithDefaults('unknown-owned-model', { vision: false })).toMatchObject({
      vision: false,
    });
    expect(
      resolveModelInfoWithDefaults('unknown-owned-model', { vision: true }),
    ).not.toHaveProperty('limits');
    expect(
      resolveModelInfoWithDefaults('gpt-4o', { vision: false, contextWindow: 123 }).limits
        ?.contextWindow,
    ).toBe(123);
  });
});
