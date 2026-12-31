import { describe, expect, it, vi } from 'vitest';
vi.mock('@closure/storage-engine/db', () => ({
  closeDb: () => undefined,
  isDbOpen: () => false,
  getDb: () => {
    throw new Error('pure projection must not open machine DB');
  },
}));
import { workbenchTaskViewFixture } from './fixtures/workbenchTaskViewFixture';
import {
  workbenchTaskViewInputSchema,
  workbenchTaskViewResultSchema,
} from '../../../../../../packages/shared-contracts/src/contracts/workbench-task-view';
import type { WorkbenchTaskView } from '../../../../../../packages/shared-contracts/src/contracts/workbench-task-view';

async function view(f: ReturnType<typeof workbenchTaskViewFixture>): Promise<WorkbenchTaskView> {
  const result = await f.read(f.input);
  expect(result.status).toBe('ok');
  if (result.status !== 'ok') throw new Error(JSON.stringify(result));
  return result.view;
}

describe('selected native task read projection', () => {
  it('retains full original input and every native authority restriction with provenance', async () => {
    const f = workbenchTaskViewFixture();
    const result = await view(f);
    expect(result.goal).toEqual({
      status: 'available',
      value: {
        conversationId: '2',
        entryId: '7',
        content: 'Full native delegated goal.\nRetain the second constraint.',
        text: 'Full native delegated goal.\nRetain the second constraint.',
      },
    });
    expect(result.boundary).toMatchObject({
      status: 'available',
      value: {
        authorities: [
          {
            sessionId: 'parent',
            conversationId: '1',
            inputRevision: 2,
            originRequestId: 'parent-request',
            authority: {
              grant: {
                scope: { targets: [{ domain: 'chapter', id: '3' }], toolIds: ['chapter_write'] },
              },
            },
          },
          { sessionId: 'child', conversationId: '2', inputRevision: 3, authority: null },
        ],
      },
    });
    expect(result.current).toMatchObject({
      status: 'available',
      value: {
        target: f.target(),
        task: { status: 'available', value: { nativeState: 'waiting', phase: 'tools' } },
        cancellation: 'not-requested',
      },
    });
    expect(result.tasks).toContainEqual({
      taskId: '21',
      conversationId: '2',
      kind: 'pi.tool',
      nativeState: 'running',
      abortRequested: false,
      ownerTaskId: '20',
      toolCall: { assistantEntryId: '8', callId: 'call-1' },
    });
    expect(result.consistency).toBe('sequential-reads');
    expect(result.observedAtMs).toBe(1234);
    expect(workbenchTaskViewResultSchema.parse({ status: 'ok', view: result }).status).toBe('ok');
  });

  it('reuses actual native accounting and selects distinct self attempts without parent/sibling/grandchild totals', async () => {
    const f = workbenchTaskViewFixture();
    const result = await view(f);
    expect(f.accounting()).toMatchObject({ calls: 5, totalTokens: 189, hasUnknown: true });
    expect(result.usage).toMatchObject({
      status: 'available',
      value: {
        scope: 'selected-conversation-tasks',
        knownTokens: 14,
        calls: 2,
        heldTokens: 0,
        hasUnknown: true,
        cost: { status: 'unavailable' },
      },
    });
    if (result.usage.status !== 'available') throw new Error('usage unavailable');
    expect(result.usage.value.attempts.map((attempt) => attempt.attemptId)).toEqual([
      'child-first',
      'child-second',
    ]);
    expect(result.usage.value.attempts[1]).toMatchObject({
      modelRef: { modelId: 'assigned' },
      physicalTarget: { modelRef: { modelId: 'actual-fallback' }, fallbackIndex: 1 },
      observedTokens: 3,
    });
    expect(result.usage.value.attempts[1].tokens).toBeUndefined();
  });

  it.each([
    'query-project',
    'selection-project',
    'foreign-parent',
    'non-child-edge',
    'foreign-authority',
    'cycle',
  ] as const)('refuses %s before target/accounting reads', async (kind) => {
    const f = workbenchTaskViewFixture();
    const selected = f.selection();
    if (kind === 'query-project') f.input.projectPath = 'other';
    if (kind === 'selection-project') f.replaceSelection({ ...selected, projectPath: 'other' });
    if (kind === 'foreign-parent')
      f.replaceSelection({
        ...selected,
        ancestry: [{ ...selected.ancestry[0], sessionId: 'foreign' }, selected.ancestry[1]],
      });
    if (kind === 'non-child-edge')
      f.replaceSelection({
        ...selected,
        ancestry: [selected.ancestry[0], { ...selected.ancestry[1], mapKind: 'session' }],
      });
    if (kind === 'foreign-authority')
      f.replaceSelection({
        ...selected,
        ancestry: [
          {
            ...selected.ancestry[0],
            authority: { ...selected.ancestry[0].authority!, workId: 'other' },
          },
          selected.ancestry[1],
        ],
      });
    if (kind === 'cycle')
      f.replaceSelection({
        ...selected,
        ancestry: [selected.ancestry[0], selected.ancestry[0], selected.ancestry[1]],
      });
    expect((await f.read(f.input)).status).toBe('refused');
    expect(f.ports.readTarget).not.toHaveBeenCalled();
    expect(f.ports.readOperationUsage).not.toHaveBeenCalled();
  });

  it('admits a real grandchild via native parent edges and scopes its usage to itself', async () => {
    const f = workbenchTaskViewFixture();
    const selected = f.selection();
    f.input.sessionId = 'grandchild';
    const operation = {
      ...f.operation,
      sessionId: 'grandchild',
      originalRequestId: 'grandchild-request',
    };
    f.replaceSelection({
      ...selected,
      operation,
      conversationId: '4',
      taskIds: ['40'],
      tasks: [],
      inputEntry: undefined,
      ancestry: [
        ...selected.ancestry,
        {
          ...selected.ancestry[1],
          sessionId: 'grandchild',
          conversationId: '4',
          parentSessionId: 'child',
          originRequestId: 'grandchild-request',
        },
      ],
    });
    f.replaceTarget({
      ...f.target()!,
      operation,
      conversationId: '4',
      taskId: '40',
      attemptId: 'grandchild-attempt',
      parentSessionId: 'child',
    });
    const result = await view(f);
    expect(result.ancestry.map((node) => node.sessionId)).toEqual([
      'parent',
      'child',
      'grandchild',
    ]);
    expect(result.usage).toMatchObject({
      status: 'available',
      value: { calls: 1, knownTokens: 5, hasUnknown: false },
    });
    expect(result.unavailableTaskIds).toEqual(['40']);
    f.input.parentSessionId = 'child';
    expect((await view(f)).boundary).toMatchObject({
      status: 'available',
      value: {
        authorities: [{ sessionId: 'parent' }, { sessionId: 'child' }, { sessionId: 'grandchild' }],
      },
    });
    f.replaceSelection({ ...f.selection(), ancestry: f.selection().ancestry.slice(1) });
    expect(await f.read(f.input)).toEqual({ status: 'refused', reason: 'foreign-child' });
  });

  it.each(['attemptId', 'taskId', 'inputRevision', 'operation'] as const)(
    'refuses stale expected %s before usage',
    async (field) => {
      const f = workbenchTaskViewFixture();
      const expected = { ...f.target()!, operation: { ...f.target()!.operation } };
      if (field === 'attemptId') expected.attemptId = 'old-attempt';
      if (field === 'taskId') expected.taskId = '19';
      if (field === 'inputRevision') expected.inputRevision--;
      if (field === 'operation')
        expected.operation = { ...expected.operation, originalRequestId: 'old-request' };
      expect(await f.read({ ...f.input, expectedTarget: expected })).toEqual({
        status: 'refused',
        reason: 'stale-target',
      });
      expect(f.ports.readOperationUsage).not.toHaveBeenCalled();
    },
  );

  it('returns unavailable when a live attempt changes across separate reads', async () => {
    const f = workbenchTaskViewFixture();
    vi.mocked(f.ports.readTarget)
      .mockResolvedValueOnce(f.target())
      .mockResolvedValueOnce({ ...f.target()!, attemptId: 'next-attempt' });
    expect(await f.read(f.input)).toEqual({
      status: 'unavailable',
      reason: 'target-changed-during-read',
    });
  });

  it('shows historical terminal facts without publishing a live control target or assuming recovery', async () => {
    const f = workbenchTaskViewFixture();
    f.replaceSelection({
      ...f.selection(),
      selection: 'history',
      tasks: [
        {
          taskId: '20',
          conversationId: '2',
          raw: {
            id: 20,
            conversationId: 2,
            kind: 'pi.generation',
            abortRequested: true,
            state: { status: 'terminal', outcome: { status: 'aborted', reason: 'author-stop' } },
          },
        },
      ],
    });
    f.replaceTarget(undefined);
    const result = await view(f);
    expect(result.current).toEqual({ status: 'unavailable', reason: 'historical-selection' });
    expect(result.tasks[0]).toMatchObject({
      nativeState: 'terminal',
      abortRequested: true,
      terminalOutcome: { status: 'aborted', reason: 'author-stop' },
    });
    expect(result.recovery.status).toBe('unavailable');
  });

  it('keeps cancellation requested separate from an aborted terminal outcome', async () => {
    const f = workbenchTaskViewFixture();
    f.nativeTask.abortRequested = true;
    expect((await view(f)).current).toMatchObject({
      status: 'available',
      value: { cancellation: 'requested', task: { value: { nativeState: 'waiting' } } },
    });
  });

  it('does not infer a goal from title/history, an unknown native task shape, or missing usage as zero', async () => {
    const f = workbenchTaskViewFixture();
    f.replaceSelection({
      ...f.selection(),
      inputEntry: undefined,
      tasks: [
        {
          taskId: '20',
          conversationId: '2',
          raw: {
            id: 20,
            conversationId: 2,
            kind: 'pi.generation',
            state: { changedNativeField: 'waiting' },
          },
        },
      ],
    });
    f.rows.splice(0, f.rows.length);
    const result = await view(f);
    expect(result.goal.status).toBe('unavailable');
    expect(result.tasks).toEqual([]);
    expect(result.unavailableTaskIds).toEqual(['20', '21']);
    expect(result.current).toMatchObject({
      status: 'available',
      value: { task: { status: 'unavailable' }, cancellation: 'unavailable' },
    });
    expect(result.usage).toEqual({
      status: 'unavailable',
      reason: 'selected-native-attempts-unavailable',
    });
  });

  it('rejects duplicated physical attempts rather than double-counting them', async () => {
    const f = workbenchTaskViewFixture();
    const usage = f.accounting();
    vi.mocked(f.ports.readOperationUsage).mockResolvedValue({
      ...usage,
      byCallKey: [
        ...usage.byCallKey,
        usage.byCallKey.find((group) =>
          group.attempts.some((attempt) => attempt.attemptId === 'child-first'),
        )!,
      ],
    });
    expect((await view(f)).usage).toEqual({
      status: 'unavailable',
      reason: 'duplicate-native-attempt',
    });
  });

  it('preserves an explicit accounting refusal and bounds original text/task scans', async () => {
    const f = workbenchTaskViewFixture();
    vi.mocked(f.ports.readOperationUsage).mockRejectedValue(
      new Error('native-operation-usage-scan-exhausted'),
    );
    f.replaceSelection({
      ...f.selection(),
      inputEntry: {
        entryId: '7',
        raw: {
          id: 7,
          conversationId: 2,
          kind: 'pi.user',
          model: [{ role: 'user', content: 'x'.repeat(256_001) }],
        },
      },
    });
    const result = await view(f);
    expect(result.goal).toEqual({ status: 'unavailable', reason: 'original-native-input-limit' });
    expect(result.usage).toEqual({
      status: 'unavailable',
      reason: 'native-operation-usage-scan-exhausted',
    });
    f.replaceSelection({
      ...f.selection(),
      taskIds: Array.from({ length: 129 }, (_, index) => String(index + 1)),
    });
    expect(await f.read(f.input)).toEqual({ status: 'refused', reason: 'task-limit' });
  });

  it('does not accept extra request authority or self-selection', async () => {
    const f = workbenchTaskViewFixture();
    expect(workbenchTaskViewInputSchema.safeParse({ ...f.input, approved: true }).success).toBe(
      false,
    );
    expect(await f.read({ ...f.input, sessionId: 'parent' })).toEqual({
      status: 'refused',
      reason: 'selected-session-is-not-child',
    });
  });

  it('bounds the complete wire projection without dropping an oversized ancestor restriction', async () => {
    const f = workbenchTaskViewFixture();
    const selected = f.selection();
    const root = selected.ancestry[0];
    f.replaceSelection({
      ...selected,
      ancestry: [
        {
          ...root,
          authority: {
            ...root.authority!,
            grant: { ...root.authority!.grant!, answerText: 'x'.repeat(2_000_001) },
          },
        },
        selected.ancestry[1],
      ],
    });
    expect(await f.read(f.input)).toEqual({
      status: 'unavailable',
      reason: 'native-projection-limit',
    });
  });
});

describe('independent historical source constraints', () => {
  const source = (f: ReturnType<typeof workbenchTaskViewFixture>) => ({
    kind: 'context-continuation' as const,
    target: {
      projectPath: f.projectPath,
      leaderSessionId: 'parent',
      sessionId: 'source',
      conversationId: '5',
      requestId: 'source-request',
      answerEntryId: '50',
      answerSha256: 'a'.repeat(64),
      bindingSha256: 'b'.repeat(64),
    },
    budgetOperation: f.rootOperation,
    ancestry: [
      f.selection().ancestry[0],
      {
        ...f.selection().ancestry[1],
        sessionId: 'source',
        conversationId: '5',
        nativePermissions: ['discussion'],
      },
    ],
  });
  it('keeps source restrictions separate from the current leader path and paid attempt projection', async () => {
    const f = workbenchTaskViewFixture();
    f.replaceSelection({ ...f.selection(), sourceConstraints: [source(f)] });
    const result = await view(f);
    expect(result.ancestry.at(-1)?.sessionId).toBe('child');
    expect(result.boundary).toMatchObject({
      status: 'available',
      value: {
        sourceConstraints: {
          status: 'available',
          value: [
            {
              target: { sessionId: 'source' },
              authorities: [
                { sessionId: 'parent' },
                { sessionId: 'source', authority: null, nativePermissions: ['discussion'] },
              ],
            },
          ],
        },
      },
    });
    expect(result.usage).toMatchObject({ status: 'available', value: { calls: 2 } });
  });
  it.each(['foreign-leader', 'foreign-budget', 'self-source'] as const)(
    'refuses %s instead of displaying invented source authority',
    async (variant) => {
      const f = workbenchTaskViewFixture();
      const fact = source(f);
      if (variant === 'foreign-leader') fact.target.leaderSessionId = 'foreign';
      if (variant === 'foreign-budget')
        fact.budgetOperation = { ...fact.budgetOperation, originalRequestId: 'foreign' };
      if (variant === 'self-source') {
        fact.target.sessionId = 'child';
        fact.target.conversationId = '2';
        fact.ancestry[1] = { ...fact.ancestry[1], sessionId: 'child', conversationId: '2' };
      }
      f.replaceSelection({ ...f.selection(), sourceConstraints: [fact] });
      expect(await f.read(f.input)).toMatchObject({
        status: 'refused',
        reason: 'invalid-source-constraint',
      });
    },
  );
});
