import { describe, expect, it, vi } from 'vitest';
import type { PiNativeAuthorOperationInput } from '@closure/shared-contracts';
import type { RunBudgetPlan } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';

// This boundary fixture has no accounts, model execution, source reads or DB.
vi.mock('@closure/desktop-agent', () => ({
  assignmentFallbackChain: () => undefined,
  assignmentThinkingControl: () => undefined,
  resolveTaskModel: () => ({ keyId: 'fixture', modelId: 'writer' }),
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: { keyId: string; modelId: string }) => ({
      ...ref,
      protocol: 'openai-compatible',
      capability: 'text',
    }),
  })),
);
vi.mock('../../main/runtime/nativeChapterSourceReceipt', () => ({
  NATIVE_CHAPTER_SOURCE_TOOL_IDS: [],
  NATIVE_CHAPTER_SOURCE_READ_TOOL_IDS: [],
}));

import {
  captureNativeAuthorOperation,
  captureNativeOperation,
  parseNativeOperationSnapshot,
  readNativeOperationCapture,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';

const projectPath = 'C:/synthetic-explicit-budget';
const author: PiNativeAuthorOperationInput = {
  projectPath,
  permissionMode: 'discussion',
  tools: [
    { id: 'ask_author', description: 'Fixture author input', parametersJson: { type: 'object' } },
  ],
  roleToolCandidates: {},
};
const capture = (plan: RunBudgetPlan) =>
  captureNativeOperation(
    {
      projectPath,
      roles: { writer: { slot: 'configured-default' } },
      runPlan: { planId: 'selected' },
    },
    () => plan,
  );
const snapshot = (plan: RunBudgetPlan) => ({
  version: 1,
  projectPath,
  planId: 'selected',
  ...plan,
  roles: {},
  sessionId: 'session',
  originalRequestId: 'request',
  rootRole: 'dialogue-root',
  rootCallKey: 'root-call',
  rootSource: 'dialogue',
  rootInvocationKey: 'session',
  rootAttempt: 1,
  rootKind: 'session',
});

describe('native operation explicit budget intake and recovery', () => {
  it.each(['configured-role', 'empty-author-roles'])(
    'freezes explicit caps independently of later plan or read-result mutation: %s',
    (path) => {
      const plan = {
        ceilingTokens: 99,
        multiUnitLimits: { decisions: 7, moneyMicros: { USD: 123, EUR: 456 } },
      };
      const token =
        path === 'configured-role'
          ? capture(plan)
          : captureNativeAuthorOperation(author, { planId: 'selected' }, () => plan)!;
      plan.multiUnitLimits.decisions = 999;
      plan.multiUnitLimits.moneyMicros.USD = 999;
      const original = readNativeOperationCapture(token, projectPath);
      expect(original.multiUnitLimits).toEqual({
        decisions: 7,
        moneyMicros: { USD: 123, EUR: 456 },
      });
      expect(original.multiUnitLimits?.tokens).toBeUndefined();
      (original.multiUnitLimits!.moneyMicros as Record<string, number>).EUR = 999;
      expect(readNativeOperationCapture(token, projectPath).multiUnitLimits!.moneyMicros!.EUR).toBe(
        456,
      );
      const stored = snapshot(readNativeOperationCapture(token, projectPath));
      expect(parseNativeOperationSnapshot(JSON.stringify(stored)).multiUnitLimits).toEqual(
        stored.multiUnitLimits,
      );
    },
  );

  it('leaves both intake paths and historical persisted operations observational when limits are absent', () => {
    const plan = { ceilingTokens: 99 };
    const tokens = [
      capture(plan),
      captureNativeAuthorOperation(author, { planId: 'selected' }, () => plan)!,
    ];
    for (const token of tokens)
      expect(readNativeOperationCapture(token, projectPath)).not.toHaveProperty('multiUnitLimits');
    expect(parseNativeOperationSnapshot(JSON.stringify(snapshot(plan)))).not.toHaveProperty(
      'multiUnitLimits',
    );
  });

  it.each([
    {},
    { decisions: -1 },
    { billableRequests: 0.5 },
    { moneyMicros: { USD: '5' } },
    { tokens: 3, operationId: 'forged' },
  ])('rejects malformed explicit caps at intake and persisted recovery: %j', (limits) => {
    const invalid = { ceilingTokens: 99, multiUnitLimits: limits } as unknown as RunBudgetPlan;
    expect(() => capture(invalid)).toThrow('native-operation-plan-unresolvable');
    expect(() =>
      captureNativeAuthorOperation(author, { planId: 'selected' }, () => invalid),
    ).toThrow('native-operation-plan-unresolvable');
    expect(() => parseNativeOperationSnapshot(JSON.stringify(snapshot(invalid)))).toThrow(
      'native-operation-snapshot-corrupt',
    );
  });
});
