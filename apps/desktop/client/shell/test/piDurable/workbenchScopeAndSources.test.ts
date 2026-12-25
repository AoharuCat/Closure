// Consolidated M1a (workbenchExternalScope, workbenchInheritance, workbenchLeafScope,
// workbenchSources, workbenchInputLine): zero mocks; native SQLite :memory: only where used.
import { z } from 'zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  Json,
  ToolManifest,
  WorkbenchAuthority,
  WorkbenchScope,
  WorkbenchTarget,
} from '@closure/shared-contracts';
import type {
  SourceLifecycleReadPort,
  SourceRef,
} from '../../../../../../packages/shared-contracts/src/contracts/source-lifecycle';
import { workbenchDraftContentSchema, workbenchDraftSchema } from '@closure/shared-contracts';
import { deriveCheckpointPolicy } from '@closure/desktop-agent';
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
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import {
  assertWorkbenchInheritedEffect,
  readWorkbenchInheritedState,
} from '../../main/runtime/piDurable/workbenchInheritance';
import { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import {
  recordWorkbenchAnswer,
  recordWorkbenchQuestion,
  WORKBENCH_ANSWER_KIND,
  WORKBENCH_QUESTION_KIND,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchAuthority';
import { createWorkbenchSourceProjection } from '@closure/pi-runtime-host/runtime/piDurable/workbenchSources';
import { WorkbenchInputLine } from '@closure/pi-runtime-host/runtime/piDurable/workbenchInputLine';

describe('workbenchExternalScope', () => {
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
        f.authority.updateWorkbenchInTx(tx, '1', 1, {
          ...f.state,
          revision: 2,
          state: 'discussion',
        }),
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
});

describe('workbenchInheritance', () => {
  const opened: BetterSqliteAdapter[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((db) => db.close()));
  });
  function fixture(continuing = false) {
    const db = BetterSqliteAdapter.open(':memory:');
    opened.push(db);
    db.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
    const authority = new ClosurePiAuthority(db, {
      defaultActor: 'author',
      defaultProjectPath: 'project',
    });
    for (const [id, session, parent, origin] of [
      ['1', 'parent', null, 'task'],
      ['2', 'child', 'parent', 'child-task'],
    ] as const) {
      db.transactionSync((tx) =>
        tx.runSync(
          'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms,parent_business_id) VALUES(?,?,?,?,?,?)',
          'project',
          parent ? 'child' : 'session',
          session,
          id,
          0,
          parent,
        ),
      );
      authority.setAuthority({
        scope: 'conversation',
        scopeId: id,
        actor: 'author',
        projectPath: 'project',
        revisions: { 'closure.turn-controls': JSON.stringify({ originRequestId: origin }) },
      });
    }
    const state: WorkbenchAuthority = {
      version: 1,
      revision: 1,
      workId: 'A',
      sessionId: 'parent',
      state: 'execution',
      grant: {
        questionId: 'q',
        questionEntryId: '1',
        answerEntryId: '2',
        answerText: '只改第三章',
        grantedAtMs: 1,
        scope: {
          taskId: 'task',
          goal: '改第三章',
          targets: [{ domain: 'chapter', id: '3' }],
          toolIds: ['chapter_write'],
          termination: continuing
            ? { kind: 'continuing', condition: '作者说完成时停止' }
            : { kind: 'task', taskId: 'task' },
        },
      },
    };
    db.transactionSync((tx) => authority.updateWorkbenchInTx(tx, '1', 0, state));
    const input = {
      actor: 'author',
      projectPath: 'project',
      sessionId: 'child',
      conversationId: '2',
      workId: 'A',
      originalRequestId: 'child-task',
      effect: {
        taskId: 'child-task',
        toolId: 'chapter_write',
        targets: [{ domain: 'chapter' as const, id: '3' }],
      },
    };
    return {
      db,
      authority,
      state,
      input,
      assert: () =>
        db.transactionSync((tx) => assertWorkbenchInheritedEffect(tx, authority, input)),
    };
  }
  it('inherits a precise native parent scope and sees parent revocation at the next effect', () => {
    const f = fixture();
    expect(f.assert).not.toThrow();
    f.db.transactionSync((tx) =>
      f.authority.updateWorkbenchInTx(tx, '1', 1, { ...f.state, revision: 2, state: 'discussion' }),
    );
    expect(f.assert).toThrow('workbench-discussion');
  });
  it('refuses cross-target writes, stale child operation and a private child discussion cap', () => {
    const f = fixture();
    f.input.effect.targets[0].id = '4';
    expect(f.assert).toThrow('scope-exceeded');
    f.input.effect.targets[0].id = '3';
    f.input.originalRequestId = 'older';
    expect(f.assert).toThrow('stale-operation');
    f.input.originalRequestId = 'child-task';
    f.db.transactionSync((tx) =>
      f.authority.updateWorkbenchInTx(tx, '2', 0, {
        version: 1,
        revision: 1,
        workId: 'A',
        sessionId: 'child',
        state: 'discussion',
      }),
    );
    expect(f.assert).toThrow('workbench-discussion');
  });
  it('continuing scope survives successor operations without expanding targets; task scope does not', () => {
    const a = fixture(true);
    a.authority.setAuthority({
      scope: 'conversation',
      scopeId: '1',
      actor: 'author',
      projectPath: 'project',
      revisions: { 'closure.turn-controls': JSON.stringify({ originRequestId: 'next' }) },
    });
    expect(a.assert).not.toThrow();
    const b = fixture();
    b.authority.setAuthority({
      scope: 'conversation',
      scopeId: '1',
      actor: 'author',
      projectPath: 'project',
      revisions: { 'closure.turn-controls': JSON.stringify({ originRequestId: 'next' }) },
    });
    expect(b.assert).toThrow('task-completed');
  });
  it('derives the child tool face from actual native ancestry, preserving private caps and parent revocation', () => {
    const f = fixture();
    const read = () =>
      f.db.transactionSync((tx) =>
        readWorkbenchInheritedState(tx, f.authority, {
          projectPath: 'project',
          sessionId: 'child',
          workId: 'A',
          actor: 'author',
        }),
      );
    expect(read()).toBe('execution');
    f.db.transactionSync((tx) =>
      f.authority.updateWorkbenchInTx(tx, '2', 0, {
        version: 1,
        revision: 1,
        workId: 'A',
        sessionId: 'child',
        state: 'discussion',
      }),
    );
    expect(read()).toBe('discussion');
    const g = fixture();
    g.db.transactionSync((tx) =>
      g.authority.updateWorkbenchInTx(tx, '1', 1, { ...g.state, revision: 2, state: 'discussion' }),
    );
    expect(
      g.db.transactionSync((tx) =>
        readWorkbenchInheritedState(tx, g.authority, {
          projectPath: 'project',
          sessionId: 'child',
          workId: 'A',
          actor: 'author',
        }),
      ),
    ).toBe('discussion');
  });
});

describe('workbenchLeafScope', () => {
  const opened: BetterSqliteAdapter[] = [];
  afterEach(async () => {
    for (const db of opened.splice(0)) await db.close();
  });
  const toolId = 'codemode.local.write',
    target: WorkbenchTarget = { domain: 'chapter', id: 'A' };
  function fixture(targets: WorkbenchTarget[] = [target]) {
    const db = BetterSqliteAdapter.open(':memory:');
    opened.push(db);
    db.transactionSync((tx) => {
      applyClosurePiHostSchema(tx, 0);
      tx.execSync(
        'CREATE TABLE entries(id INTEGER PRIMARY KEY,conversation_id INTEGER,record TEXT)',
      );
      tx.runSync(
        "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES('project','session','author-session','1',0)",
      );
    });
    let guardCalls = 0;
    const authority = new ClosurePiAuthority(db, {
      defaultActor: 'author',
      defaultProjectPath: 'project',
    });
    const services = new PiGatewayServices(db, {
      authority,
      actor: 'author',
      projectPath: 'project',
      workbenchLeafGuard: (tx, input, actualTargets) => {
        guardCalls++;
        assertWorkbenchInheritedEffect(tx, services.authority, {
          projectPath: 'project',
          workId: 'work',
          sessionId: 'author-session',
          conversationId: input.sessionId,
          actor: 'author',
          originalRequestId: 'task',
          effect: { taskId: 'task', toolId: input.toolId, targets: actualTargets },
        });
      },
    });
    for (const scope of ['session', 'conversation'] as const)
      services.authority.setAuthority({
        scope,
        scopeId: '1',
        actor: 'author',
        projectPath: 'project',
        permissions: [`tool:${toolId}`],
        revisions: { 'closure.turn-controls': JSON.stringify({ originRequestId: 'task' }) },
      });
    services.authority.registerToolManifest({
      toolId,
      revision: 'v1',
      requiresConfirmation: false,
    });
    const owner = { conversationId: '1', sessionId: 'author-session', workId: 'work' };
    const scope: WorkbenchScope = {
      taskId: 'task',
      goal: 'Only the exact chapter target.',
      targets,
      toolIds: [toolId],
      termination: { kind: 'task', taskId: 'task' },
    };
    db.transactionSync((tx) => {
      const add = (id: number, kind: string, data: object) =>
        tx.runSync(
          'INSERT INTO entries VALUES(?,?,?)',
          id,
          1,
          JSON.stringify({ id, conversationId: 1, kind, data: { ...owner, ...data } }),
        );
      add(1, WORKBENCH_QUESTION_KIND, { requestId: 'q', text: 'May I write?', scope });
      recordWorkbenchQuestion(tx, services.authority, owner, {
        id: 'q',
        text: 'May I write?',
        scope,
        entryId: '1',
        expectedRevision: 0,
      });
      add(2, WORKBENCH_ANSWER_KIND, {
        requestId: 'a',
        questionId: 'q',
        text: 'Only this chapter.',
        allow: true,
        scope,
      });
      recordWorkbenchAnswer(
        tx,
        services.authority,
        owner,
        {
          id: 'a',
          questionId: 'q',
          text: 'Only this chapter.',
          allow: true,
          scope,
          entryId: '2',
          expectedRevision: 1,
        },
        1,
      );
    });
    const input = {
      occurrenceKey: 'exact-leaf',
      toolId,
      origin: 'shell.codemode',
      sessionId: '1',
      params: { chapter: 'A' } as Json,
      manifestRevision: 'v1',
    };
    return { db, services, input, owner, guardCalls: () => guardCalls };
  }
  it('checks the trusted exact mapper before native intent and again before dispatch', () => {
    const f = fixture();
    f.services.registerWorkbenchLeaf({ toolId, revision: 'v1', targets: () => [target] });
    expect(f.services.beginLeafOccurrence(f.input)).toEqual({ status: 'started' });
    f.services.markLeafDispatching(f.input);
    expect(f.guardCalls()).toBe(2);
    expect(
      f.db.transactionSync((tx) => tx.getSync('SELECT status FROM closure_pi_occurrences')),
    ).toEqual({ status: 'dispatching' });
  });
  it('refuses an out-of-scope mapped target with no native intent and a durable boundary hold', () => {
    const f = fixture();
    f.services.registerWorkbenchLeaf({
      toolId,
      revision: 'v1',
      targets: () => [{ domain: 'chapter', id: 'B' }],
    });
    expect(() => f.services.beginLeafOccurrence(f.input)).toThrow('scope-exceeded');
    expect(
      f.db.transactionSync((tx) => tx.getSync('SELECT * FROM closure_pi_occurrences')),
    ).toBeUndefined();
    expect(
      f.db.transactionSync((tx) => tx.getSync('SELECT action FROM closure_pi_boundary')),
    ).toEqual({ action: 'hold' });
  });
  it('fails a declared writer closed when its trusted mapper is absent', () => {
    const f = fixture();
    f.services.registerWorkbenchLeaf({ toolId, revision: 'v1' });
    expect(() => f.services.beginLeafOccurrence(f.input)).toThrow('local-writer-unqualified');
    expect(f.guardCalls()).toBe(0);
  });
  it('rechecks revocation between intent and dispatch', () => {
    const f = fixture();
    f.services.registerWorkbenchLeaf({ toolId, revision: 'v1', targets: () => [target] });
    f.services.beginLeafOccurrence(f.input);
    f.db.transactionSync((tx) => {
      const old = f.services.authority.readWorkbenchInTx(tx, '1')!;
      f.services.authority.updateWorkbenchInTx(tx, '1', old.revision, {
        ...old,
        revision: old.revision + 1,
        state: 'discussion',
        grant: { ...old.grant!, revokedAtMs: 2 },
      });
    });
    expect(() => f.services.markLeafDispatching(f.input)).toThrow('discussion');
    expect(
      f.db.transactionSync((tx) => tx.getSync('SELECT status FROM closure_pi_occurrences')),
    ).toEqual({ status: 'prepared' });
  });
  it('rejects mapper drift even when both targets belong to the author scope', () => {
    const f = fixture([target, { domain: 'chapter', id: 'B' }]);
    let chosen = 'A';
    f.services.registerWorkbenchLeaf({
      toolId,
      revision: 'v1',
      targets: () => [{ domain: 'chapter', id: chosen }],
    });
    f.services.beginLeafOccurrence(f.input);
    chosen = 'B';
    expect(() => f.services.markLeafDispatching(f.input)).toThrow('mapping-changed');
    expect(() => f.services.beginLeafOccurrence(f.input)).toThrow('mapping-changed');
  });
  it('does not promote unclassified remote reads into local writer permission', () => {
    const f = fixture();
    expect(f.services.beginLeafOccurrence(f.input)).toEqual({ status: 'started' });
    f.services.markLeafDispatching(f.input);
    expect(f.guardCalls()).toBe(0);
  });
  it('genuine execution uses the existing continuous chapter route; historical labels never recover auto trust', () => {
    expect(deriveCheckpointPolicy('execution')).toEqual({
      pauseStages: [],
      escalateMode: 'ask',
      continueLocalRevisions: true,
    });
    for (const mode of ['discussion', 'auto', 'suggest', 'readonly'] as const)
      expect(deriveCheckpointPolicy(mode)).toEqual({ pauseStages: [], escalateMode: 'ask' });
  });
  it('does not let a declared writer borrow a grant for another tool', () => {
    const f = fixture();
    const other = 'codemode.local.other';
    f.services.authority.setAuthority({
      scope: 'session',
      scopeId: '1',
      actor: 'author',
      projectPath: 'project',
      permissions: [`tool:${other}`],
    });
    f.services.authority.registerToolManifest({
      toolId: other,
      revision: 'v1',
      requiresConfirmation: false,
    });
    f.services.registerWorkbenchLeaf({ toolId: other, revision: 'v1', targets: () => [target] });
    expect(() => f.services.beginLeafOccurrence({ ...f.input, toolId: other })).toThrow(
      'scope-exceeded',
    );
    expect(
      f.db.transactionSync((tx) => tx.getSync('SELECT * FROM closure_pi_occurrences')),
    ).toBeUndefined();
  });
});

describe('workbenchSources', () => {
  const ref: SourceRef = {
    work: { namespace: 'project', workId: 'work', registryId: '10000' },
    domain: 'chapter-file',
    sourceId: 'chapter',
    clock: 'chapter-file-sha',
    revision: 'exact-revision',
  };
  const draft = {
    id: 'draft',
    title: 'Owned candidate',
    body: 'Exact text',
    status: 'confirmed' as const,
    discussionRefs: [],
    sourceRefs: [ref],
    excluded: false,
    deleted: false,
  };
  function service(overrides: Partial<SourceLifecycleReadPort> = {}): SourceLifecycleReadPort {
    return {
      observeSource: async () => {
        throw new Error('not used');
      },
      validateExpectedSources: async () => {
        throw new Error('not used');
      },
      qualifySource: async ({ ref }) => ({
        status: 'current',
        expected: ref,
        observed: ref,
        checkedAtMs: 1,
      }),
      qualifyDerived: async () => {
        throw new Error('not used');
      },
      ...overrides,
    };
  }
  it('adds fresh output qualifications while preserving exact author status/content/refs, rejects them as write input', async () => {
    const project = createWorkbenchSourceProjection('owned', service(), () => 1);
    const output = await project(draft);
    expect(output).toMatchObject({
      status: 'confirmed',
      sourceRefs: [ref],
      sourceQualifications: [{ status: 'current', expected: ref }],
    });
    expect(output.body).toBe(draft.body);
    expect(draft).not.toHaveProperty('sourceQualifications');
    expect(
      workbenchDraftSchema.safeParse({
        ...output,
        workId: 'work',
        sessionId: 's',
        version: 1,
        updatedAtMs: 1,
      }).success,
    ).toBe(true);
    expect(workbenchDraftContentSchema.safeParse(output).success).toBe(false);
    expect(workbenchDraftContentSchema.safeParse(draft).success).toBe(true);
  });
  it('keeps unavailable qualification explicit and never manufactures current from a missing service or failed read', async () => {
    expect(
      (await createWorkbenchSourceProjection('p', undefined, () => 1)(draft))
        .sourceQualifications[0],
    ).toMatchObject({ status: 'unverified', reason: 'no-qualified-observation' });
    expect(
      (
        await createWorkbenchSourceProjection(
          'p',
          service({
            qualifySource: async () => {
              throw new Error('actual read failed');
            },
          }),
          () => 2,
        )(draft)
      ).sourceQualifications[0],
    ).toMatchObject({
      status: 'unavailable',
      reason: 'observation-failed',
      expected: ref,
      detail: 'actual read failed',
    });
  });
  it('refuses a foreign current receipt instead of promoting a same-hash source', async () => {
    const projected = await createWorkbenchSourceProjection(
      'p',
      service({
        qualifySource: async () => ({
          status: 'current',
          expected: { ...ref, sourceId: 'foreign' },
          observed: { ...ref, sourceId: 'foreign' },
          checkedAtMs: 1,
        }),
      }),
      () => 2,
    )(draft);
    expect(projected.sourceQualifications[0]).toMatchObject({
      status: 'unavailable',
      reason: 'observation-failed',
      expected: ref,
    });
  });
  it('preserves same-byte stale derived dependency qualification separately from author confirmation', async () => {
    const product: SourceRef = {
      work: ref.work,
      domain: 'world-generation',
      sourceId: 'episode',
      clock: 'source-generation',
      revision: '1',
    };
    const projected = await createWorkbenchSourceProjection(
      'p',
      service({
        qualifyDerived: async ({ product }) => ({
          product,
          status: 'stale',
          reason: 'dependency-not-current',
          expected: { ...product, clock: 'source-generation', revision: '1' },
          observed: { ...product, clock: 'source-generation', revision: '1' },
          checkedAtMs: 1,
          dependencies: [],
        }),
      }),
      () => 2,
    )({ ...draft, sourceRefs: [product] });
    expect(projected.status).toBe('confirmed');
    expect(projected.sourceQualifications[0]).toMatchObject({
      status: 'stale',
      reason: 'dependency-not-current',
      expected: product,
      observed: product,
    });
  });
  it('reuses each exact source once in one bounded page but freshly qualifies the next read', async () => {
    const read = vi.fn(service().qualifySource);
    const port = service({ qualifySource: read });
    const project = createWorkbenchSourceProjection('p', port, () => 1);
    await Promise.all([project(draft), project(draft)]);
    expect(read).toHaveBeenCalledTimes(1);
    await createWorkbenchSourceProjection('p', port, () => 2)(draft);
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('marks over-budget page sources unverified rather than presenting unchecked current', async () => {
    const read = vi.fn(service().qualifySource);
    const project = createWorkbenchSourceProjection('p', service({ qualifySource: read }), () => 1);
    const values = await Promise.all(
      Array.from({ length: 201 }, (_, index) =>
        project({ ...draft, sourceRefs: [{ ...ref, sourceId: String(index) }] }),
      ),
    );
    expect(read).toHaveBeenCalledTimes(200);
    expect(values[200].sourceQualifications[0]).toMatchObject({
      status: 'unverified',
      reason: 'no-qualified-observation',
    });
  });
});

describe('workbenchInputLine', () => {
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  describe('native intake versus owner retirement', () => {
    it('keeps accepted inputs FIFO without aborting the current action and waits for their native settlement', async () => {
      const line = new WorkbenchInputLine();
      line.begin('A');
      const first = deferred();
      const second = deferred();
      const order: number[] = [];
      const a = line.intake('A', async () => {
        order.push(1);
        return { result: 1, settled: first.promise };
      });
      const b = line.intake('A', async () => {
        order.push(2);
        return { result: 2, settled: second.promise };
      });
      expect(await Promise.all([a, b])).toEqual([1, 2]);
      expect(order).toEqual([1, 2]);
      let retired = false;
      const ending = line.retire('A').then(() => {
        retired = true;
      });
      first.resolve();
      await Promise.resolve();
      expect(retired).toBe(false);
      second.resolve();
      await ending;
      expect(retired).toBe(true);
      await expect(
        line.intake('A', async () => ({ result: 3, settled: Promise.resolve() })),
      ).rejects.toThrow('explicit-continuation');
    });
    it('does not let one child intake or cancellation wait occupy a sibling line', async () => {
      const line = new WorkbenchInputLine();
      line.begin('A');
      line.begin('B');
      const current = deferred();
      await line.intake('A', async () => ({ result: 'A', settled: current.promise }));
      const ending = line.retire('A');
      expect(
        await line.intake('B', async () => ({ result: 'B', settled: Promise.resolve() })),
      ).toBe('B');
      current.resolve();
      await ending;
    });
  });
  it('accepts a consecutive input while an earlier accepted successor is running after the original natural final', async () => {
    const line = new WorkbenchInputLine();
    line.begin('A');
    const first = deferred(),
      second = deferred();
    await line.intake('A', async () => ({ result: 1, settled: first.promise }));
    let retired = false;
    const retirement = line.retire('A').then(() => {
      retired = true;
    });
    expect(await line.intake('A', async () => ({ result: 2, settled: second.promise }))).toBe(2);
    first.resolve();
    await Promise.resolve();
    expect(retired).toBe(false);
    second.resolve();
    await retirement;
    await expect(
      line.intake('A', async () => ({ result: 3, settled: Promise.resolve() })),
    ).rejects.toThrow('explicit-continuation');
  });
});
