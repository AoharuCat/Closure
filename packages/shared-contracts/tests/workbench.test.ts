import { describe, expect, it } from 'vitest';
import {
  migrateWorkbenchState,
  qualifyWorkbenchEffect,
  workbenchRequestSchemas,
  workbenchScopeSchema,
  type WorkbenchAuthority,
} from '../src/contracts/workbench';
const scope = {
  taskId: 'task',
  goal: '修改第三章结尾',
  targets: [{ domain: 'chapter' as const, id: 'chapter3' }],
  toolIds: ['chapter_write'],
  termination: { kind: 'task' as const, taskId: 'task' },
};
const granted: WorkbenchAuthority = {
  version: 1,
  revision: 2,
  workId: 'A',
  sessionId: 's',
  state: 'execution',
  grant: {
    questionId: 'q',
    questionEntryId: '1',
    answerEntryId: '2',
    answerText: '只改第三章结尾',
    scope,
    grantedAtMs: 1,
  },
};
describe('workbench authority boundary', () => {
  it.each(['readonly', 'suggest', 'auto', 'execution', null])(
    'legacy %s cannot recover a grant',
    (value) => expect(migrateWorkbenchState(value)).toBe('discussion'),
  );
  it('requires an explicit termination rather than supplying a duration', () => {
    const { termination: _termination, ...partial } = scope;
    expect(workbenchScopeSchema.safeParse(partial).success).toBe(false);
  });
  it('accepts a bounded actual scope and refuses task, tool and target widening', () => {
    expect(
      qualifyWorkbenchEffect(granted, {
        taskId: 'task',
        toolId: 'chapter_write',
        targets: scope.targets,
      }).ok,
    ).toBe(true);
    for (const effect of [
      { taskId: 'other', toolId: 'chapter_write', targets: scope.targets },
      { taskId: 'task', toolId: 'write_file', targets: scope.targets },
      {
        taskId: 'task',
        toolId: 'chapter_write',
        targets: [{ domain: 'chapter' as const, id: 'chapter4' }],
      },
    ])
      expect(qualifyWorkbenchEffect(granted, effect).ok).toBe(false);
  });
  it('state labels, a draft or a revoked grant cannot authorize a write', () => {
    const effect = { taskId: 'task', toolId: 'chapter_write', targets: scope.targets };
    expect(qualifyWorkbenchEffect({ ...granted, grant: undefined }, effect).ok).toBe(false);
    expect(
      qualifyWorkbenchEffect({ ...granted, grant: { ...granted.grant!, revokedAtMs: 2 } }, effect)
        .ok,
    ).toBe(false);
    expect(qualifyWorkbenchEffect({ ...granted, state: 'discussion' }, effect).ok).toBe(false);
  });
  it('public answer intake requires explicit scope and rejects model-origin extra fields', () => {
    const answer = {
      projectPath: 'project',
      sessionId: 's',
      id: 'a',
      questionId: 'q',
      text: '可以',
      allow: true,
      expectedRevision: 1,
    };
    expect(workbenchRequestSchemas.answerExecution.safeParse(answer).success).toBe(false);
    expect(workbenchRequestSchemas.answerExecution.safeParse({ ...answer, scope }).success).toBe(
      true,
    );
    expect(
      workbenchRequestSchemas.answerExecution.safeParse({ ...answer, scope, source: 'user' })
        .success,
    ).toBe(false);
  });
  it('targeted input requires exact task, attempt and revision', () => {
    const target = {
      operation: { projectPath: 'p', sessionId: 'childA', originalRequestId: 'turn' },
      parentSessionId: 'parent',
      conversationId: '2',
      taskId: '3',
      attemptId: 'attempt',
      inputRevision: 2,
    };
    expect(
      workbenchRequestSchemas.message.safeParse({ id: 'message', target, text: '补充' }).success,
    ).toBe(true);
    expect(
      workbenchRequestSchemas.message.safeParse({
        id: 'message',
        target: { ...target, taskId: undefined, role: 'writer' },
        text: '补充',
      }).success,
    ).toBe(false);
  });
});

// This is the exact helper used by native host reads when the authority extension is absent.
it('accepts the genuine initial host representation and refuses revision-zero execution', async () => {
  const { initialWorkbenchAuthority, workbenchAuthoritySchema } = await import(
    '../src/contracts/workbench'
  );
  expect(
    workbenchAuthoritySchema.parse(initialWorkbenchAuthority('work', 'session')),
  ).toMatchObject({ revision: 0, state: 'discussion' });
  expect(() =>
    workbenchAuthoritySchema.parse({
      ...initialWorkbenchAuthority('work', 'session'),
      state: 'execution',
    }),
  ).toThrow();
});

it('separates model draft status from the genuine author confirmation capability', async () => {
  const { workbenchModelDraftWriteSchema } = await import('../src/contracts/workbench');
  const input = {
    projectPath: 'p',
    sessionId: 's',
    expectedVersion: 0,
    draft: {
      id: 'd',
      title: 'Candidate',
      body: 'Text',
      status: 'confirmed',
      discussionRefs: [],
      excluded: false,
      deleted: false,
    },
  };
  expect(workbenchRequestSchemas.writeDraft.safeParse(input).success).toBe(true);
  expect(workbenchModelDraftWriteSchema.safeParse(input).success).toBe(false);
  for (const status of ['candidate', 'unverified', 'abandoned']) {
    expect(
      workbenchModelDraftWriteSchema.safeParse({ ...input, draft: { ...input.draft, status } })
        .success,
    ).toBe(true);
  }
});
