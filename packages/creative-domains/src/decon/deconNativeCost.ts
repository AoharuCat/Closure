import type { DeconCost } from '@closure/shared-contracts';

type OperationUsage = Awaited<
  ReturnType<
    typeof import('@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting').readRoutedNativeOperationFamilyUsage
  >
>;

/** Native attempts are the facts. The business cost row is only a replaceable display projection. */
export function deconCostFromNativeUsage(jobId: string, usage: OperationUsage): DeconCost {
  if (!/^decon-[0-9a-f]{12}$/.test(jobId) || usage.complete !== true)
    throw new Error('pi operation: decon-accounting-incomplete');
  const byPass: DeconCost['byPass'] = {};
  for (const call of usage.byCallKey) {
    const prefix = `decon:${jobId}:`;
    if (!call.callKey.startsWith(prefix))
      throw new Error('pi operation: decon-accounting-foreign-call');
    const pass = call.callKey
      .slice(prefix.length)
      .match(/:(p1a|p1b|p1c|p2|p3a|p3b|p6|p4:[a-z0-9_-]+|p5:[a-z0-9_-]+):/)?.[1];
    if (pass === undefined) throw new Error('pi operation: decon-accounting-pass-unsupported');
    const prior = byPass[pass] ?? { tokens: 0, calls: 0 };
    byPass[pass] = { tokens: prior.tokens + call.totalTokens, calls: prior.calls + call.calls };
  }
  const totalTokens = Object.values(byPass).reduce((sum, pass) => sum + pass.tokens, 0);
  const calls = Object.values(byPass).reduce((sum, pass) => sum + pass.calls, 0);
  if (totalTokens !== usage.totalTokens || calls !== usage.calls)
    throw new Error('pi operation: decon-accounting-incomplete');
  return {
    totalTokens,
    calls,
    byPass,
    estimated: usage.estimated || usage.hasUnknown || usage.hasViolation || usage.heldTokens > 0,
    nativeAccounting: {
      complete: true,
      knownSettledTokens: usage.totalTokens,
      heldTokens: usage.heldTokens,
      hasUnknown: usage.hasUnknown,
      hasViolation: usage.hasViolation,
      nativeOperations: usage.operations.map(({ sessionId, originalRequestId }) => ({
        sessionId,
        originalRequestId,
      })),
    },
  };
}
