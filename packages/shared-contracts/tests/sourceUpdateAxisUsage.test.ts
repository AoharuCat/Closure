import { expect, it } from 'vitest';
import {
  parseSourceUpdateView,
  sourceUpdateReadInputSchema,
  workbenchSourceUpdateReadInputSchema,
  worldPatchAxisSchema,
  type SourceUpdateReadView,
} from '../src';

const hash = 'a'.repeat(64);
const work = { namespace: 'project' as const, registryId: '00001', workId: 'work-one' };
const operation = {
  projectPath: '/contract-only-no-io',
  sessionId: 'source-update',
  originalRequestId: 'original',
};
function value(): SourceUpdateReadView {
  return {
    operation,
    conversationId: '1',
    submissionId: '1',
    inputEntryId: '1',
    packetHash: hash,
    state: 'prepared',
    facts: [],
    packet: {
      version: 1,
      purpose: 'source-update',
      projectPath: operation.projectPath,
      actionId: 'action',
      work,
      selections: [
        {
          chapterId: 'chapter',
          episodeId: 'episode',
          episodeIndex: 0,
          rawChapterSha256: hash,
          draftSha256: hash,
          sourceRefs: [
            {
              work,
              domain: 'chapter-file',
              sourceId: 'chapter',
              clock: 'chapter-file-sha',
              revision: hash,
            },
          ],
        },
      ],
      stages: ['summary'],
      steps: [],
      models: [],
      budget: null,
      recipe: { id: 'world-extractor-v1', parser: 'axis-extraction-v1', sha256: hash },
      sourceBasisSha256: hash,
      capturedAtMs: 1,
      unavailableStages: [],
    },
    axisUsage: {
      projection: 'native-axis-usage',
      operation,
      chapterId: 'chapter',
      packetHash: hash,
      coverage: 'incomplete',
      rows: [],
      sourceQualifications: [],
      unattributedCallKeys: [],
      gaps: ['axis-usage-unsettled'],
      nativeUsage: {
        operations: [operation],
        complete: true,
        totalTokens: 0,
        calls: 1,
        estimated: false,
        heldTokens: 22,
        hasUnknown: true,
        hasViolation: false,
        byCallKey: [
          {
            callKey: 'axis-attempt',
            totalTokens: 0,
            calls: 1,
            heldTokens: 22,
            hasUnknown: true,
            hasViolation: false,
            attempts: [
              {
                attemptId: 'attempt',
                conversationId: '2',
                taskId: 'task',
                phase: 'generation',
                modelRef: { keyId: 'key', modelId: 'model' },
                providerId: 'provider',
                status: 'unknown',
                reservedTokens: 22,
                heldTokens: 22,
              },
            ],
          },
        ],
      },
    },
  };
}

// Codec fixture only; no native completion or currentness claim.
function worldValue(): SourceUpdateReadView {
  const result = value();
  result.packet.stages = ['world'];
  result.packet.budget = { planId: 'codec-plan', ceilingTokens: 100 };
  result.packet.models = [
    {
      role: 'extractor',
      modelRef: { keyId: 'key', modelId: 'model' },
      fallbacks: [],
      selectionSha256: hash,
    },
  ];
  result.packet.steps = worldPatchAxisSchema.options.map((axis) => ({
    id: `step-${axis}`,
    chapterId: 'chapter',
    episodeId: 'episode',
    stage: 'world',
    axis,
    role: 'extractor',
    invocationKey: `call-${axis}`,
    attempt: 1,
    inputSha256: hash,
    systemSha256: hash,
  }));
  const step = result.packet.steps[0];
  result.axisUsage!.nativeUsage = {
    ...result.axisUsage!.nativeUsage!,
    byCallKey: [{ ...result.axisUsage!.nativeUsage!.byCallKey[0], callKey: step.invocationKey }],
  };
  result.axisUsage!.rows = [
    {
      stepId: step.id,
      chapterId: step.chapterId,
      episodeId: step.episodeId,
      axis: step.axis,
      invocationKey: step.invocationKey,
      qualification: 'unverified',
      accounting: 'unknown',
      nativeCalls: [structuredClone(result.axisUsage!.nativeUsage!.byCallKey[0])],
      gaps: ['axis-usage-unsettled'],
      completedAnswer: {
        stepId: step.id,
        invocationKey: step.invocationKey,
        inputSha256: hash,
        systemSha256: hash,
        conversationId: '2',
        nativeEntryId: '3',
        outputSha256: hash,
      },
    },
  ];
  return result;
}

// Structural positive codec control, never native-original evidence.
function qualifiedValue(): SourceUpdateReadView {
  const result = worldValue(),
    unknown = result.axisUsage!.nativeUsage!;
  const calls = result.packet.steps.map((step, index) => ({
    ...unknown.byCallKey[0],
    callKey: step.invocationKey,
    totalTokens: 3,
    heldTokens: 0,
    hasUnknown: false,
    hasViolation: false,
    attempts: [
      {
        ...unknown.byCallKey[0].attempts[0],
        attemptId: `attempt-${index}`,
        conversationId: String(index + 2),
        taskId: `task-${index}`,
        status: 'settled',
        tokens: 3,
        heldTokens: 0,
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
      },
    ],
  }));
  result.state = 'completed';
  result.axisUsage = {
    ...result.axisUsage!,
    coverage: 'qualified',
    gaps: [],
    nativeUsage: {
      ...unknown,
      totalTokens: 15,
      calls: 5,
      heldTokens: 0,
      hasUnknown: false,
      estimated: false,
      byCallKey: calls,
    },
    rows: result.packet.steps.map((step, index) => ({
      stepId: step.id,
      chapterId: step.chapterId,
      episodeId: step.episodeId,
      axis: step.axis,
      invocationKey: step.invocationKey,
      qualification: 'current',
      accounting: 'settled',
      gaps: [],
      nativeCalls: [calls[index]],
      completedAnswer: {
        stepId: step.id,
        invocationKey: step.invocationKey,
        inputSha256: step.inputSha256,
        systemSha256: step.systemSha256,
        outputSha256: hash,
        conversationId: calls[index].attempts[0].conversationId,
        nativeEntryId: String(index + 20),
      },
    })),
  };
  return result;
}

it('axis diagnostic transport retains original unknown accounting without manufacturing attempt token counters', () => {
  const original = value(),
    parsed = parseSourceUpdateView({ operation }, original);
  expect(parsed).toEqual(original);
  expect(parsed.axisUsage?.nativeUsage?.byCallKey[0].attempts[0]).not.toHaveProperty('tokens');
  expect(parsed.axisUsage?.nativeUsage?.heldTokens).toBe(22);
  expect(parsed.axisUsage?.coverage).toBe('incomplete');
});
it('desktop chapter selection is additive while the original native read input remains strict', () => {
  expect(sourceUpdateReadInputSchema.parse({ operation, axisChapterId: 'chapter' })).toEqual({
    operation,
    axisChapterId: 'chapter',
  });
  expect(() =>
    workbenchSourceUpdateReadInputSchema.parse({ operation, axisChapterId: 'chapter' }),
  ).toThrow();
});
it('an input cannot inject completion permission or accounting through the existing diagnostic read', () => {
  expect(() =>
    sourceUpdateReadInputSchema.parse({ operation, axisUsage: value().axisUsage }),
  ).toThrow();
  expect(() => sourceUpdateReadInputSchema.parse({ operation, permission: true })).toThrow();
});
it('transport refuses a diagnostic belonging to another native operation', () => {
  const original = value();
  original.axisUsage!.operation = { ...operation, originalRequestId: 'foreign' };
  expect(() => parseSourceUpdateView({ operation }, original)).toThrow('response-axis-mismatch');
});
it('transport refuses a diagnostic for a different selected chapter without changing native facts', () => {
  const original = value();
  expect(() => parseSourceUpdateView({ operation, axisChapterId: 'foreign' }, original)).toThrow(
    'response-axis-mismatch',
  );
  expect(original.axisUsage!.chapterId).toBe('chapter');
});
it('the existing complete response byte cap includes axis accounting metadata', () => {
  const original = value(),
    usage = original.axisUsage!.nativeUsage!;
  original.axisUsage!.nativeUsage = {
    ...usage,
    byCallKey: usage.byCallKey.map((group) => ({
      ...group,
      attempts: group.attempts.map((attempt) => ({
        ...attempt,
        violation: { detail: 'x'.repeat(4 * 1024 * 1024) },
      })),
    })),
  };
  expect(() => parseSourceUpdateView({ operation }, original)).toThrow('response-too-large');
});
it('transport refuses another operation inside native accounting even when the diagnostic owner matches', () => {
  const original = value();
  original.axisUsage!.nativeUsage = {
    ...original.axisUsage!.nativeUsage!,
    operations: [{ ...operation, sessionId: 'foreign' }],
  };
  expect(() => parseSourceUpdateView({ operation }, original)).toThrow(
    'response-axis-usage-owner-mismatch',
  );
});
it('transport binds every row chapter episode axis and invocation to its original selected step', () => {
  expect(parseSourceUpdateView({ operation }, worldValue()).axisUsage!.rows).toHaveLength(1);
  for (const edit of [
    (v: SourceUpdateReadView) => {
      v.axisUsage!.rows[0].chapterId = 'foreign';
    },
    (v: SourceUpdateReadView) => {
      v.axisUsage!.rows[0].episodeId = 'foreign';
    },
    (v: SourceUpdateReadView) => {
      v.axisUsage!.rows[0].axis = v.packet.steps[1].axis;
    },
    (v: SourceUpdateReadView) => {
      v.axisUsage!.rows[0].invocationKey = 'foreign';
    },
  ]) {
    const original = worldValue();
    edit(original);
    expect(() => parseSourceUpdateView({ operation }, original)).toThrow(
      'response-axis-row-mismatch',
    );
  }
});
it('transport refuses duplicate or foreign original axis steps', () => {
  const duplicate = worldValue();
  duplicate.axisUsage!.rows.push(structuredClone(duplicate.axisUsage!.rows[0]));
  expect(() => parseSourceUpdateView({ operation }, duplicate)).toThrow(
    'response-axis-row-mismatch',
  );
  const foreign = worldValue();
  foreign.axisUsage!.rows[0].stepId = 'foreign';
  expect(() => parseSourceUpdateView({ operation }, foreign)).toThrow('response-axis-row-mismatch');
});
it('transport binds completed answer locators and input hashes to the same original packet step', () => {
  for (const key of [
    'stepId',
    'invocationKey',
    'conversationId',
    'inputSha256',
    'systemSha256',
  ] as const) {
    const original = worldValue();
    original.axisUsage!.rows[0].completedAnswer![key] = key.endsWith('Sha256')
      ? 'b'.repeat(64)
      : 'foreign';
    expect(() => parseSourceUpdateView({ operation }, original)).toThrow(
      'response-axis-row-mismatch',
    );
  }
});
it('transport refuses row charges copied from another call or altered from original native usage', () => {
  const foreign = worldValue();
  foreign.axisUsage!.rows[0].nativeCalls[0] = {
    ...foreign.axisUsage!.rows[0].nativeCalls[0],
    callKey: 'foreign',
  };
  expect(() => parseSourceUpdateView({ operation }, foreign)).toThrow('response-axis-row-mismatch');
  const altered = worldValue();
  altered.axisUsage!.rows[0].nativeCalls[0] = {
    ...altered.axisUsage!.rows[0].nativeCalls[0],
    totalTokens: 100,
  };
  expect(() => parseSourceUpdateView({ operation }, altered)).toThrow('response-axis-row-mismatch');
});
it('transport refuses qualified coverage without all original current rows and a completed operation', () => {
  const empty = value();
  empty.axisUsage!.coverage = 'qualified';
  expect(() => parseSourceUpdateView({ operation }, empty)).toThrow(
    'response-axis-coverage-mismatch',
  );
  const incomplete = worldValue();
  incomplete.axisUsage!.coverage = 'qualified';
  expect(() => parseSourceUpdateView({ operation }, incomplete)).toThrow(
    'response-axis-coverage-mismatch',
  );
});
it('positive codec control preserves every original group without changing observed counters', () => {
  const original = qualifiedValue();
  expect(parseSourceUpdateView({ operation }, original)).toEqual(original);
});
it('qualified transport and each current row require the exact original packet hash', () => {
  const qualified = qualifiedValue();
  delete qualified.axisUsage!.packetHash;
  expect(() => parseSourceUpdateView({ operation }, qualified)).toThrow();
  const incomplete = qualifiedValue();
  incomplete.axisUsage!.coverage = 'incomplete';
  delete incomplete.axisUsage!.packetHash;
  expect(() => parseSourceUpdateView({ operation }, incomplete)).toThrow();
});
it('a claimed settled current row cannot conceal unknown held or missing native attempt tokens', () => {
  for (const kind of ['unknown', 'held', 'missing'] as const) {
    const original = qualifiedValue(),
      diagnostic = original.axisUsage!,
      usage = diagnostic.nativeUsage!;
    diagnostic.coverage = 'incomplete';
    const first = usage.byCallKey[0],
      changed = {
        ...first,
        hasUnknown: kind === 'unknown',
        heldTokens: kind === 'held' ? 22 : 0,
        attempts: first.attempts.map((attempt) => ({
          ...attempt,
          status: kind === 'unknown' ? 'unknown' : 'settled',
          heldTokens: kind === 'held' ? 22 : 0,
          ...(kind === 'missing' ? { tokens: undefined } : {}),
        })),
      };
    diagnostic.nativeUsage = { ...usage, byCallKey: [changed, ...usage.byCallKey.slice(1)] };
    diagnostic.rows[0].nativeCalls = [structuredClone(changed)];
    expect(() => parseSourceUpdateView({ operation }, original)).toThrow(
      'response-axis-row-mismatch',
    );
  }
});
it('current transport rows inherit operation diagnostic and global accounting disqualifiers', () => {
  for (const edit of [
    (v: SourceUpdateReadView) => {
      v.axisUsage!.gaps.push('native-facts-changed');
    },
    (v: SourceUpdateReadView) => {
      v.axisUsage!.unattributedCallKeys.push('foreign');
    },
    (v: SourceUpdateReadView) => {
      v.axisUsage!.nativeUsage = { ...v.axisUsage!.nativeUsage!, hasUnknown: true };
    },
    (v: SourceUpdateReadView) => {
      v.state = 'prepared';
    },
  ]) {
    const original = qualifiedValue();
    original.axisUsage!.coverage = 'incomplete';
    edit(original);
    expect(() => parseSourceUpdateView({ operation }, original)).toThrow(
      'response-axis-row-mismatch',
    );
  }
});
it('row transport cannot omit a settled predecessor when showing its later successful retry', () => {
  const original = qualifiedValue(),
    diagnostic = original.axisUsage!,
    usage = diagnostic.nativeUsage!,
    base = usage.byCallKey[0];
  const retry = {
    ...base,
    callKey: `${base.callKey}:author-attempt:2`,
    attempts: base.attempts.map((attempt) => ({
      ...attempt,
      attemptId: 'retry',
      conversationId: '99',
      taskId: 'retry-task',
    })),
  };
  diagnostic.nativeUsage = {
    ...usage,
    calls: 6,
    totalTokens: 18,
    byCallKey: [...usage.byCallKey, retry],
  };
  diagnostic.rows[0].nativeCalls = [retry];
  diagnostic.rows[0].completedAnswer!.conversationId = '99';
  expect(() => parseSourceUpdateView({ operation }, original)).toThrow(
    'response-axis-row-mismatch',
  );
  diagnostic.rows[0].nativeCalls = [base, retry];
  expect(parseSourceUpdateView({ operation }, original).axisUsage!.nativeUsage!.totalTokens).toBe(
    18,
  );
});

function retiredCliQualifiedValue(): SourceUpdateReadView {
  const result = qualifiedValue();
  const usage = result.axisUsage!.nativeUsage!;
  const cliCalls = usage.byCallKey.map((group) => ({
    ...group,
    totalTokens: 0,
    heldTokens: 0,
    hasUnknown: true,
    hasViolation: false,
    attempts: group.attempts.map(({ tokens: _t, usage: _u, ...attempt }) => ({
      ...attempt,
      status: 'unknown',
      budgetMode: 'cli-observed' as const,
      cliObservedRetired: true as const,
      observedTokens: 120,
      heldTokens: 0,
    })),
  }));
  result.axisUsage = {
    ...result.axisUsage!,
    coverage: 'qualified',
    gaps: [],
    nativeUsage: {
      ...usage,
      totalTokens: 0,
      heldTokens: 0,
      hasUnknown: true,
      byCallKey: cliCalls,
    },
    rows: result.axisUsage!.rows.map((row, index) => ({
      ...row,
      accounting: 'settled',
      qualification: 'current',
      gaps: [],
      nativeCalls: [cliCalls[index]],
    })),
  };
  return result;
}

it('accepts retired cli-observed attempts as settled and qualified while preserving unknown counters', () => {
  const original = retiredCliQualifiedValue();
  expect(parseSourceUpdateView({ operation }, original)).toEqual(original);
  // Mixed HTTP settled + retired CLI-observed attempts in the same operation also pass.
  const mixed = qualifiedValue();
  const cliGroup = retiredCliQualifiedValue().axisUsage!.nativeUsage!.byCallKey[0];
  mixed.axisUsage!.nativeUsage = {
    ...mixed.axisUsage!.nativeUsage!,
    hasUnknown: true,
    byCallKey: [cliGroup, ...mixed.axisUsage!.nativeUsage!.byCallKey.slice(1)],
  };
  mixed.axisUsage!.rows[0].nativeCalls = [cliGroup];
  expect(parseSourceUpdateView({ operation }, mixed)).toEqual(mixed);
});

it('fails closed on unretired, missing-observed, held, violated, or HTTP unknown attempts claiming settled', () => {
  type Group = NonNullable<
    NonNullable<SourceUpdateReadView['axisUsage']>['nativeUsage']
  >['byCallKey'][number];
  const mutators: Array<(group: Group) => Group> = [
    (group) => ({
      ...group,
      attempts: group.attempts.map(({ cliObservedRetired: _r, ...a }) => a),
    }),
    (group) => ({
      ...group,
      attempts: group.attempts.map(({ observedTokens: _o, ...a }) => a),
    }),
    (group) => ({
      ...group,
      heldTokens: 10,
      attempts: group.attempts.map((a) => ({ ...a, heldTokens: 10 })),
    }),
    (group) => ({
      ...group,
      hasViolation: true,
      attempts: group.attempts.map((a) => ({ ...a, violation: { code: 'limit' } })),
    }),
    (group) => ({
      ...group,
      attempts: group.attempts.map(({ budgetMode: _b, ...a }) => a),
    }),
  ];
  for (const mutate of mutators) {
    const candidate = retiredCliQualifiedValue();
    const diag = candidate.axisUsage!;
    const usage = diag.nativeUsage!;
    diag.coverage = 'incomplete';
    const changed = mutate(usage.byCallKey[0]);
    diag.nativeUsage = { ...usage, byCallKey: [changed, ...usage.byCallKey.slice(1)] };
    diag.rows[0].nativeCalls = [structuredClone(changed)];
    expect(() => parseSourceUpdateView({ operation }, candidate)).toThrow(
      'response-axis-row-mismatch',
    );
  }
});
