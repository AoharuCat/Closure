import { expect, it, vi } from 'vitest';
// This pure capture test opens no DB; avoid the shared teardown importing the
// entire native graph merely to close a handle that was never created.
vi.mock('@closure/storage-engine/db', () => ({ closeDb: () => undefined }));
import {
  captureNativeModelRetry,
  captureNativeSourceUpdateModelRetry,
  readNativeModelRetryCapture,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeModelRetry';

it('source-update retry capture is exact-purpose, logical-step and stable-author-action bound', () => {
  const input = {
    projectPath: 'C:/work',
    rootInvocationKey: 'source-update:actual-root',
    resumeActionId: 'author-resume-1',
    stepKeys: ['actual-step'],
  };
  const token = captureNativeSourceUpdateModelRetry(input);
  input.stepKeys[0] = 'mutated';
  const target = {
    projectPath: input.projectPath,
    source: 'source-update',
    rootInvocationKey: input.rootInvocationKey,
    role: 'source-update-world',
    callKey: 'actual-step',
  };
  expect(readNativeModelRetryCapture(token, target)?.actionId).toBe('author-resume-1');
  expect(
    readNativeModelRetryCapture(token, { ...target, callKey: 'another-step' }),
  ).toBeUndefined();
  expect(readNativeModelRetryCapture(token, { ...target, role: 'writer-draft' })).toBeUndefined();
  for (const foreign of [
    { ...target, source: 'decon' },
    { ...target, projectPath: 'C:/foreign' },
    { ...target, rootInvocationKey: 'another-root' },
  ])
    expect(() => readNativeModelRetryCapture(token, foreign)).toThrow(
      'native-model-retry-intent-unqualified',
    );
  expect(() => readNativeModelRetryCapture({ kind: 'native-model-retry-capture' }, target)).toThrow(
    'native-model-retry-intent-unqualified',
  );
});
it('existing decon retry namespace remains closed and unchanged', () => {
  const token = captureNativeModelRetry({
    projectPath: 'C:/work',
    source: 'decon',
    rootInvocationKey: 'decon:root',
    units: [{ pass: 'p', unit: 'u' }],
  });
  expect(
    readNativeModelRetryCapture(token, {
      projectPath: 'C:/work',
      source: 'decon',
      rootInvocationKey: 'decon:root',
      role: 'analysis',
      callKey: 'decon:root:analysis:p:u:step',
    })?.actionId,
  ).toBeTruthy();
  expect(() =>
    readNativeModelRetryCapture(token, {
      projectPath: 'C:/work',
      source: 'source-update',
      rootInvocationKey: 'decon:root',
      role: 'source-update-world',
      callKey: 'decon:root:analysis:p:u:step',
    }),
  ).toThrow('native-model-retry-intent-unqualified');
});

import {
  workbenchSourceUpdateStartInputSchema,
  workbenchSourceUpdateActionInputSchema,
} from '../../../../../../packages/shared-contracts/src/contracts/workbench-source-update';
it('only the strict start contract accepts an explicit stable resume identity', () => {
  const action = {
    operation: {
      projectPath: 'C:/work',
      sessionId: 'source-update:root',
      originalRequestId: 'source-update:root:original',
    },
    expectedPacketHash: 'a'.repeat(64),
  };
  expect(
    workbenchSourceUpdateStartInputSchema.parse({
      ...action,
      resumeActionId: 'genuine-author-action',
    }).resumeActionId,
  ).toBe('genuine-author-action');
  expect(workbenchSourceUpdateStartInputSchema.parse(action)).toEqual(action);
  expect(() =>
    workbenchSourceUpdateActionInputSchema.parse({
      ...action,
      resumeActionId: 'genuine-author-action',
    }),
  ).toThrow();
  for (const resumeActionId of ['', 'x'.repeat(257), null, 1])
    expect(() =>
      workbenchSourceUpdateStartInputSchema.parse({ ...action, resumeActionId }),
    ).toThrow();
  expect(() =>
    workbenchSourceUpdateStartInputSchema.parse({
      ...action,
      resumeActionId: 'stable',
      approved: true,
    }),
  ).toThrow();
});
