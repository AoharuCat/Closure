// Audited gateway-only tests: native authority in SQLite memory; no external tool/process/provider executes.
import { z } from 'zod';
import { afterEach, expect, it, vi } from 'vitest';
import type { ToolManifest, WorkbenchAuthority, WorkbenchTarget } from '@closure/shared-contracts';
import {
  executeGrantedTool,
  runExternalConfirmationGate,
} from '../../../../agent/src/gateway/dispatch';
import {
  registerExternalToolManifest,
  __clearExternalManifestsForTest,
} from '../../../../agent/src/gateway/manifests';
import {
  installGatewayServices,
  __clearGatewayServicesForTest,
} from '../../../../agent/src/gateway/seam';
import type { ToolContext } from '../../../../agent/src/types';
import { BetterSqliteAdapter } from '../../main/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '../../main/runtime/piDurable/hostSchema';
import { ClosurePiAuthority } from '../../main/runtime/piDurable/authority';
import { assertWorkbenchInheritedEffect } from '../../main/runtime/piDurable/workbenchInheritance';
const databases: BetterSqliteAdapter[] = [];
afterEach(async () => {
  __clearExternalManifestsForTest();
  __clearGatewayServicesForTest();
  for (const db of databases.splice(0)) await db.close();
});
const toolId = 'mcp:fixture:update';
const manifest: ToolManifest = {
  id: toolId,
  revision: 'one',
  effects: ['write'],
  allowedScope: 'project',
  inputSchema: { type: 'object' },
  replay: 'never',
  concurrency: 'resource-serialized',
  confirmation: 'legacy-contextual',
  trustedPolicyMetadata: false,
};
function fixture() {
  const db = BetterSqliteAdapter.open(':memory:');
  databases.push(db);
  db.transactionSync((tx) => {
    applyClosurePiHostSchema(tx, 0);
    tx.runSync(
      'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,?,?,?,?)',
      'project',
      'session',
      's',
      '1',
      0,
    );
  });
  const authority = new ClosurePiAuthority(db, {
    defaultActor: 'author',
    defaultProjectPath: 'project',
  });
  authority.setAuthority({
    scope: 'conversation',
    scopeId: '1',
    actor: 'author',
    projectPath: 'project',
    revisions: { 'closure.turn-controls': JSON.stringify({ originRequestId: 'root' }) },
  });
  const state: WorkbenchAuthority = {
    version: 1,
    revision: 1,
    workId: 'A',
    sessionId: 's',
    state: 'execution',
    grant: {
      questionId: 'q',
      questionEntryId: '1',
      answerEntryId: '2',
      answerText: 'Only chapter three.',
      grantedAtMs: 1,
      scope: {
        taskId: 'root',
        goal: 'Update chapter three',
        targets: [{ domain: 'chapter', id: '3' }],
        toolIds: [toolId],
        termination: { kind: 'task', taskId: 'root' },
      },
    },
  };
  db.transactionSync((tx) => authority.updateWorkbenchInTx(tx, '1', 0, state));
  const events: string[] = [];
  const begin = vi.fn(async () => {
    events.push('begin');
    return { status: 'started' as const, invocationId: 'invocation' };
  });
  const intent = vi.fn(async () => {
    events.push('intent');
  });
  const settle = vi.fn(async () => undefined);
  installGatewayServices({
    gatewayMode: 'compat',
    durableMode: 'record',
    beginInvocation: begin,
    recordEffectIntent: intent,
    settleEffect: settle,
    resolveExternalConfirmation: () => ({ status: 'denied', reason: 'explicit deny' }),
  });
  const qualify = vi.fn(
    async ({ toolId, targets }: { toolId: string; targets: readonly WorkbenchTarget[] }) => {
      events.push('qualify');
      db.transactionSync((tx) =>
        assertWorkbenchInheritedEffect(tx, authority, {
          projectPath: 'project',
          sessionId: 's',
          conversationId: '1',
          workId: 'A',
          actor: 'author',
          originalRequestId: 'root',
          effect: { taskId: 'root', toolId, targets },
        }),
      );
    },
  );
  const ctx: ToolContext = {
    sessionId: 's',
    projectPath: 'project',
    abort: new AbortController().signal,
    nativeTurnReference: {
      originalRequestId: 'root',
      toolOccurrence: {
        kind: 'live-tool',
        sourceMessageId: 'assistant',
        callId: 'c',
        callIndex: 0,
        toolName: toolId,
      },
    },
    qualifyWorkbenchEffect: qualify,
  };
  const execute = vi.fn(async () => {
    events.push('execute');
    return {
      title: 'synthetic mutation',
      output: 'Returned without trusted application evidence.',
    };
  });
  const call = () =>
    executeGrantedTool({
      tool: { id: toolId, description: 'fixture', parameters: z.object({}), execute },
      toolId,
      params: { chapter: '3' },
      ctx,
      origin: 'model',
      occurrenceKey: 'exact-call',
    });
  return { db, authority, state, events, begin, intent, settle, qualify, ctx, execute, call };
}
it('requires a trusted exact mapper even if model parameters or server manifest claim targets', async () => {
  const f = fixture();
  registerExternalToolManifest(
    { ...manifest, workbenchTargets: [{ domain: 'chapter', id: '3' }] },
    { projectPath: 'project' },
  );
  await expect(f.call()).rejects.toThrow('target-mapper-required');
  expect(f.begin).not.toHaveBeenCalled();
  expect(f.intent).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
});
it('checks native exact scope before intent and again before execution without treating completion as proof of application', async () => {
  const f = fixture();
  registerExternalToolManifest(manifest, {
    projectPath: 'project',
    workbenchTargets: () => [{ domain: 'chapter', id: '3' }],
  });
  await f.call();
  expect(f.events).toEqual(['qualify', 'begin', 'intent', 'qualify', 'execute']);
  expect(f.settle).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
});
it('rejects a different actual target despite a general execution label or approval', async () => {
  const f = fixture();
  registerExternalToolManifest(manifest, {
    projectPath: 'project',
    workbenchTargets: () => [{ domain: 'chapter', id: '4' }],
  });
  await expect(f.call()).rejects.toThrow('scope-exceeded');
  expect(f.intent).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
});
it('sees revocation after intent before dispatch and retains conservative settlement', async () => {
  const f = fixture();
  registerExternalToolManifest(manifest, {
    projectPath: 'project',
    workbenchTargets: () => [{ domain: 'chapter', id: '3' }],
  });
  f.intent.mockImplementation(async () => {
    f.db.transactionSync((tx) =>
      f.authority.updateWorkbenchInTx(tx, '1', 1, { ...f.state, revision: 2, state: 'discussion' }),
    );
  });
  await expect(f.call()).rejects.toThrow('workbench-discussion');
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.settle).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
});
it('refuses mapper drift and missing native operation rather than inferring resources', async () => {
  const f = fixture();
  let id = '3';
  registerExternalToolManifest(manifest, {
    projectPath: 'project',
    workbenchTargets: () => [{ domain: 'chapter', id }],
  });
  f.intent.mockImplementation(async () => {
    id = '4';
  });
  await expect(f.call()).rejects.toThrow('target-drift');
  expect(f.execute).not.toHaveBeenCalled();
  id = '3';
  f.ctx.nativeTurnReference = undefined;
  await expect(f.call()).rejects.toThrow('native-scope-required');
});
it('preserves independent external confirmation denial with zero effect intent or workbench execution', async () => {
  const f = fixture();
  registerExternalToolManifest(
    { ...manifest, confirmation: 'always' },
    { projectPath: 'project', workbenchTargets: () => [{ domain: 'chapter', id: '3' }] },
  );
  const gate = await runExternalConfirmationGate({
    toolId,
    params: { chapter: '3' },
    ctx: f.ctx,
    origin: 'model',
    occurrenceKey: 'exact-call',
  });
  expect(gate.denied).toContain('explicit deny');
  expect(f.intent).not.toHaveBeenCalled();
  expect(f.qualify).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
});
it('does not add a formal-write grant to registered read-only external tools', async () => {
  const f = fixture();
  registerExternalToolManifest(
    { ...manifest, effects: ['read', 'network-read'] },
    { projectPath: 'project' },
  );
  f.ctx.qualifyWorkbenchEffect = undefined;
  await f.call();
  expect(f.execute).toHaveBeenCalledOnce();
  expect(f.qualify).not.toHaveBeenCalled();
  expect(f.intent).not.toHaveBeenCalled();
});
