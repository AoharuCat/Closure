import { expect, it } from 'vitest';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
it('F-B real registered Promise manifest admits explicit author lifecycle CAS', () => {
  registerBuiltinTools();
  const tool = registry.get('promise_ledger_update');
  expect(tool).toBeDefined();
  expect(
    tool!.parameters.safeParse({
      actions: [
        {
          type: 'set_arrangement',
          arrangementId: 'plant-key',
          expected: null,
          next: {
            id: 'plant-key',
            promiseId: 'promise-key',
            episodeId: 'episode-1',
            sceneRef: 'scene-key',
            kind: 'plant',
          },
        },
        {
          type: 'author_control',
          promiseId: 'promise-key',
          expected: { status: 'open', statusOrigin: 'initial', paused: false },
          operation: 'pause',
        },
      ],
    }).success,
  ).toBe(true);
});
