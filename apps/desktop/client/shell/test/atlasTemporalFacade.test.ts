import { expect, it } from 'vitest';
const fixture = { failure: undefined as unknown };
import { AcceptedPatchTimeUnavailable } from '../main/narrativeTime/acceptedPatchTimes';
import { readGraphActualPatchTimes } from '../main/characterGraph/actualTime';
import { CharacterGraphUnavailable } from '../main/characterGraph/context';

it('atlas extraction preserves the exact Graph typed boundary errors and unrelated exception identity', async () => {
  // Throw at the proof's input boundary, through the actual common reader and
  // facade catch. This avoids mocking a module involved in native import cycles.
  const invoke = () =>
    readGraphActualPatchTimes({
      get scope(): never {
        throw fixture.failure;
      },
      get work(): never {
        throw fixture.failure;
      },
      readAcceptedPublication: async () => {
        throw new Error('unreachable-proof-reader');
      },
      async assertOriginal() {
        throw new Error('unreachable-original');
      },
    });
  for (const reason of [
    'actual-time-publication-receipt-unavailable',
    'actual-time-original-patch-binding-changed',
    'actual-time-published-patch-membership-changed',
    'actual-time-published-patch-changed',
  ]) {
    fixture.failure = new AcceptedPatchTimeUnavailable(reason);
    const failure = await invoke().catch((error) => error);
    expect(failure).toBeInstanceOf(CharacterGraphUnavailable);
    expect(failure.message).toBe('character-graph-unavailable:' + reason);
  }
  fixture.failure = new AcceptedPatchTimeUnavailable('native-final-guard-missing');
  const missing = await invoke().catch((error) => error);
  expect(missing.constructor).toBe(Error);
  expect(missing.message).toBe('character-graph:actual-time-native-final-guard-missing');
  fixture.failure = new Error('actual unrelated source error');
  await expect(invoke()).rejects.toBe(fixture.failure);
});
