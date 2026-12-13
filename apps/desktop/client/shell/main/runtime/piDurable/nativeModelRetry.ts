import { randomUUID } from 'node:crypto';
import type { PiNativeModelRetryCapture } from '@closure/shared-contracts';

export const MODEL_RETRY_REVISION = 'closure.explicit-model-retry';
type CapturedRetry = { projectPath: string; rootInvocationKey: string; actionId: string } & (
  | { source: 'decon'; units: readonly { pass: string; unit: string }[] }
  | { source: 'source-update'; role: 'source-update-world'; stepKeys: readonly string[] }
);
const captures = new WeakMap<PiNativeModelRetryCapture, CapturedRetry>();
/** Called by the successful main author-Start transition, never by a model or renderer DTO. */
export function captureNativeModelRetry(input: {
  projectPath: string;
  source: 'decon';
  rootInvocationKey: string;
  units: readonly { pass: string; unit: string }[];
}): PiNativeModelRetryCapture {
  if (
    input.source !== 'decon' ||
    !input.projectPath ||
    !input.rootInvocationKey ||
    input.units.length < 1 ||
    input.units.length > 4096 ||
    input.units.some(
      (unit) => !unit.pass || !unit.unit || unit.pass.length > 128 || unit.unit.length > 1024,
    )
  )
    throw new Error('native-model-retry-capture-invalid');
  const token = Object.freeze({ kind: 'native-model-retry-capture' as const });
  captures.set(token, { ...input, actionId: randomUUID(), units: structuredClone(input.units) });
  return token;
}
/** Main native source-update owner only, after the exact durable author resume
 * claim. The host additionally rechecks the native claim and known settlements;
 * this opaque capture alone never admits a request or changes the original plan. */
export function captureNativeSourceUpdateModelRetry(input: {
  projectPath: string;
  rootInvocationKey: string;
  resumeActionId: string;
  stepKeys: readonly string[];
}): PiNativeModelRetryCapture {
  if (
    !input.projectPath ||
    !input.rootInvocationKey ||
    !input.resumeActionId ||
    input.resumeActionId.length > 256 ||
    !input.stepKeys.length ||
    input.stepKeys.length > 640 ||
    new Set(input.stepKeys).size !== input.stepKeys.length ||
    input.stepKeys.some((key) => !key || key.length > 256)
  )
    throw new Error('native-source-update-retry-capture-invalid');
  const token = Object.freeze({ kind: 'native-model-retry-capture' as const });
  captures.set(token, {
    projectPath: input.projectPath,
    rootInvocationKey: input.rootInvocationKey,
    source: 'source-update',
    role: 'source-update-world',
    actionId: input.resumeActionId,
    stepKeys: [...input.stepKeys],
  });
  return token;
}
export function readNativeModelRetryCapture(
  token: PiNativeModelRetryCapture,
  input: {
    projectPath: string;
    source: string;
    rootInvocationKey: string;
    role: string;
    callKey: string;
  },
) {
  const capture = captures.get(token);
  if (
    !capture ||
    capture.projectPath !== input.projectPath ||
    capture.source !== input.source ||
    capture.rootInvocationKey !== input.rootInvocationKey
  )
    throw new Error('native-model-retry-intent-unqualified');
  if (capture.source === 'source-update')
    return input.role === capture.role && capture.stepKeys.includes(input.callKey)
      ? capture
      : undefined;
  return capture.units.some((unit) =>
    input.callKey.startsWith(
      `${capture.rootInvocationKey}:${input.role}:${unit.pass}:${unit.unit}:`,
    ),
  )
    ? capture
    : undefined;
}
