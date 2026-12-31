// Pure capture/parser fixture: configured model reads are bounded mocks. No provider/App/filesystem execution.
import { expect, it, vi } from 'vitest';
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: () => ({
      keyId: 'owned',
      modelId: 'bounded',
      protocol: 'openai-compatible',
      baseUrl: 'http://owned.invalid',
      apiKey: 'offline',
      capability: 'text',
    }),
  })),
);
import {
  captureNativeAuthorOperation,
  parseNativeConfiguredRole,
  parseNativeOperationSnapshot,
  readNativeOperationCapture,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
it.each(['discussion', 'execution'] as const)(
  'captures and parses a real new %s author intake token without deriving a workbench grant',
  (mode) => {
    const token = captureNativeAuthorOperation(
      {
        projectPath: 'owned-project',
        permissionMode: mode,
        tools: [
          { id: 'write_chapter', description: 'Owned fixture', parametersJson: { type: 'object' } },
        ],
        roleToolCandidates: {},
      },
      { planId: 'owned-plan' },
      () => ({ ceilingTokens: 1000 }),
    );
    expect(token).toBeDefined();
    const captured = readNativeOperationCapture(token!, 'owned-project');
    expect(captured.authorPermissionMode).toBe(mode);
    const readonlyRoles = new Set([
      'chain-researcher',
      'chain-council-member',
      'adjudicator',
      'adjudicator-agent',
      'reader-audit',
      'reader-audit-agent',
    ]);
    for (const [roleName, role] of Object.entries(captured.roles))
      expect(parseNativeConfiguredRole(role).permissionMode).toBe(
        readonlyRoles.has(roleName) ? 'readonly' : mode,
      );
    expect(captured.roles['chain-researcher']?.maxRounds).toBe(60);
    expect(captured.roles['chain-council-member']?.maxRounds).toBe(60);
    expect(captured.roles['adjudicator']?.maxRounds).toBe(1);
    expect(captured.roles['adjudicator']?.toolCandidates).toEqual([]);
    expect(captured.roles['adjudicator-agent']?.maxRounds).toBe(1);
    expect(captured.roles['adjudicator-agent']?.toolCandidates).toEqual([]);
    const snapshot = {
      ...captured,
      version: 1,
      sessionId: 'owned-session',
      originalRequestId: 'owned-original',
      rootRole: 'writer-draft',
      rootCallKey: 'owned-call',
      rootSource: 'session',
      rootInvocationKey: 'owned-invocation',
      rootAttempt: 1,
    };
    expect(parseNativeOperationSnapshot(JSON.stringify(snapshot)).authorPermissionMode).toBe(mode);
    expect(snapshot).not.toHaveProperty('grant');
  },
);
it('retains historical labels as parse-only metadata and rejects unknown carrier modes', () => {
  const role = {
    modelRef: { keyId: 'owned', modelId: 'bounded' },
    thinkingLevel: 'off',
    fallbacks: [],
    generation: {},
  };
  for (const mode of ['readonly', 'suggest', 'auto'])
    expect(parseNativeConfiguredRole({ ...role, permissionMode: mode }).permissionMode).toBe(mode);
  expect(() => parseNativeConfiguredRole({ ...role, permissionMode: 'approved-by-model' })).toThrow(
    'role-corrupt',
  );
});
