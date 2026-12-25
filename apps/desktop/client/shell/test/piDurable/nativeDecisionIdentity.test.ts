import { describe, expect, it } from 'vitest';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { nativeDecisionIdentity } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionIdentity';

describe('native decision identity agrees with actual native admission canonical hash', () => {
  it.each([
    {
      modelRef: { keyId: 'judge', modelId: 'model' },
      connection: {
        endpoint: 'https://example.invalid/v1/systemone',
        backend: 'typesafe-systemone',
      },
    },
    {
      pricing: {
        components: [{ amount: 0.125, per: 1_000_000, unit: 'input-tokens' }],
        currency: 'USD',
      },
      connection: { backend: 'semif', executable: 'C:/fixture/executable' },
      modelRef: { modelId: 'model', keyId: 'judge' },
    },
    {
      requestId: '中文',
      optional: undefined,
      input: [{ type: 'text', text: '正文\nunchanged' }],
      questions: [
        { id: 'two', choices: ['B', 'A'] },
        { id: 'one', min: 0, max: 2 },
      ],
    },
  ])('matches the existing implementation after JSON normalization: %j', (value) => {
    expect(nativeDecisionIdentity(value)).toBe(
      canonicalJsonHash(JSON.parse(JSON.stringify(value))),
    );
  });
});
