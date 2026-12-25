import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type {
  PiNativeAuthorProfileAutoOperand,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import { nativeAuthorProfileSourceMutation } from '../../main/runtime/nativeChapterSourceReceipt';
import {
  nativeSourceHash,
  nativeSourceJson,
  type NativeToolProducer,
} from '../../main/runtime/piDurable/nativeOperationTool';
import {
  qualifyNativeProfileAppendSource,
  readNativeProfileSourceReceiptInTx,
} from '../../main/runtime/piDurable/nativeProfileSourceReceipt';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: () => {
      throw new Error('profile-only intake must not resolve an unrelated model');
    },
  })),
);
import {
  captureNativeAuthorOperation,
  readNativeOperationCapture,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { NATIVE_CHAPTER_SOURCE_TOOL_IDS } from '../../main/runtime/nativeChapterSourceReceipt';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

it('profile-only author intake freezes its genuine plan without a generic profile writer or model role', () => {
  const capture = captureNativeAuthorOperation(
    {
      projectPath: '/work',
      permissionMode: 'discussion',
      tools: [
        {
          id: 'author_profile_update',
          description: 'Append one qualified profile note',
          parametersJson: { type: 'object' },
        },
      ],
      roleToolCandidates: {},
    },
    { planId: 'real-plan' },
    () => ({ ceilingTokens: 1000 }),
  );
  expect(capture).toBeDefined();
  expect(readNativeOperationCapture(capture!, '/work')).toMatchObject({
    planId: 'real-plan',
    ceilingTokens: 1000,
    roles: {},
    authorPermissionMode: 'discussion',
  });
  expect(NATIVE_CHAPTER_SOURCE_TOOL_IDS).not.toContain('author_profile_update');
});

function fixture() {
  const db = new Database(':memory:');
  db.exec(
    'CREATE TABLE submissions(id INTEGER PRIMARY KEY,record TEXT);CREATE TABLE entries(id INTEGER PRIMARY KEY,record TEXT);CREATE TABLE tasks(id INTEGER PRIMARY KEY,record TEXT);CREATE TABLE closure_pi_attempts(attempt_id TEXT PRIMARY KEY,conversation_id TEXT,task_id TEXT,phase TEXT,status TEXT,actor TEXT,model_provider TEXT,model_id TEXT,outcome_json TEXT)',
  );
  const tx = {
    getSync: (sql: string, ...args: unknown[]) => db.prepare(sql).get(...args),
    allSync: (sql: string, ...args: unknown[]) => db.prepare(sql).all(...args),
  } as BetterSqliteTransactionContext;
  const put = <T extends { id: number }>(table: 'submissions' | 'entries' | 'tasks', value: T) =>
    db
      .prepare(`INSERT OR REPLACE INTO ${table}(id,record) VALUES(?,?)`)
      .run(value.id, JSON.stringify(value));
  const operand: PiNativeAuthorProfileAutoOperand = {
    version: 1,
    note: 'Prefer concrete examples.',
    atMs: 1800000000000,
    target: {
      homePath: '/owned',
      profilePath: '/owned/.orison/author_profile.md',
      registryPath: '/owned/.orison/data/projects.db',
      realHomePath: '/owned',
      realOrisonPath: '/owned/.orison',
      realRegistryPath: '/owned/.orison/data/projects.db',
    },
  };
  const block: PiRunBudgetBindingBlock = {
    version: 1,
    unit: 'total-tokens',
    budgetRef: 'original-budget',
    ceilingTokens: 10000,
    source: 'ordinary-run-plan',
    sourceRef: 'author-plan',
    boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
  };
  const binding = {
    conversationId: '3',
    requestId: 'original',
    authority: {
      actor: 'desktop-main',
      projectPath: '/work',
      inputRevision: 1,
      cancelGeneration: 0,
      permissions: ['discussion'],
      model: { provider: 'owned', modelId: 'bounded' },
      revisions: {},
    },
    runBudget: block,
  };
  const args = { note: operand.note };
  const live = {
    taskId: 5,
    toolTaskId: 6,
    submissionId: 1,
    callCount: 1,
    paramsHash: nativeSourceHash(args),
    callArgumentsHash: nativeSourceHash(args),
  };
  const producer: NativeToolProducer = {
    version: 1,
    operation: { projectPath: '/work', sessionId: 'leader', originalRequestId: 'original' },
    role: 'author-profile-auto',
    conversationId: '3',
    requestId: 'original',
    invocationKey: 'pi.tool:6',
    toolId: 'author_profile_update',
    paramsHash: nativeSourceHash(operand),
    params: operand as never,
    manifestRevision: 'actual-manifest',
    lineage: [{ projectPath: '/work', sessionId: 'leader', originalRequestId: 'original' }],
    toolOccurrence: {
      kind: 'live-tool',
      sourceMessageId: 'pi@4',
      callIndex: 0,
      callId: 'profile-call',
      toolName: 'author_profile_update',
    },
    profileAutoSource: nativeSourceJson({
      bindingHash: nativeSourceHash(binding),
      witness: { block, authority: binding.authority, liveProducer: live },
    }),
  };
  const before = { sha256: null, fingerprint: null },
    after = {
      sha256: sha('actual post bytes'),
      fingerprint: { dev: '1', ino: '2', size: '17', mtimeNs: '3', ctimeNs: '4' },
    };
  const append = {
    writer: 'appendAuthorProfileNote',
    filePath: operand.target.profilePath,
    target: operand.target,
    acceptedAtMs: operand.atMs,
    noteHash: sha(operand.note),
    beforeFileHash: null,
    postFileHash: after.sha256,
    sourceMutation: nativeAuthorProfileSourceMutation(operand.target, before, after),
  };
  const evidence = {
    kind: 'native-author-profile-append',
    version: 1,
    operation: producer.operation,
    occurrenceKey: 'actual-leaf',
    toolId: producer.toolId,
    paramsHash: producer.paramsHash,
    manifestRevision: producer.manifestRevision,
    append,
  };
  const result = { metadata: { ok: true, applied: true, profileReceipt: append } };
  const occurrence = {
    occurrence_key: 'actual-leaf',
    status: 'confirmed',
    evidence_json: JSON.stringify(evidence),
    result_json: JSON.stringify(result),
  };
  put('submissions', {
    id: 1,
    type: 'input',
    conversationId: 3,
    requestId: 'original',
    status: 'done',
    entry: 2,
  });
  const user = {
    id: 2,
    kind: 'pi.user',
    conversationId: 3,
    model: [{ role: 'user', content: 'Genuine current author input.' }],
  };
  put('entries', user);
  put('entries', {
    id: 4,
    kind: 'pi.assistant',
    conversationId: 3,
    byTaskId: 5,
    model: [
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'profile-call', name: 'author_profile_update', arguments: args },
        ],
      },
    ],
  });
  const generation = {
    id: 5,
    kind: 'pi.generation',
    conversationId: 3,
    abortRequested: false,
    state: { status: 'terminal', outcome: { status: 'completed', result: { entryId: 4 } } },
  };
  const tool = {
    id: 6,
    kind: 'pi.tool',
    conversationId: 3,
    owner: 5,
    input: { assistant: 4, callId: 'profile-call' },
  };
  put('tasks', generation);
  put('tasks', tool);
  const physical = {
    runBudget: {
      version: 1,
      unit: 'total-tokens',
      budgetRef: block.budgetRef,
      ceilingTokens: block.ceilingTokens,
      reservedTokens: 100,
      bound: {
        source: 'validated-hard-model-limits',
        provenance: 'owned',
        contextWindow: 80,
        maxOutputTokens: 20,
        requestAmount: 100,
      },
      settledTokens: 3,
    },
    nativeInputOrigin: {
      version: 1,
      conversationId: '3',
      taskId: '5',
      requestId: 'original',
      submissionId: 1,
      inputEntryId: 2,
      bindingHash: nativeSourceHash(binding),
      inputEntryHash: nativeSourceHash(user),
    },
  };
  const saveAttempt = () =>
    db
      .prepare('INSERT OR REPLACE INTO closure_pi_attempts VALUES(?,?,?,?,?,?,?,?,?)')
      .run(
        'physical',
        '3',
        '5',
        'generation',
        'settled',
        'desktop-main',
        'owned',
        'bounded',
        JSON.stringify(physical),
      );
  saveAttempt();
  return {
    db,
    tx,
    put,
    operand,
    binding,
    producer,
    append,
    evidence,
    result,
    occurrence,
    generation,
    tool,
    physical,
    saveAttempt,
  };
}

it.each([
  'confirmed',
  'later-unanswered',
  'foreign-binding',
  'changed-budget',
  'wrong-owner',
  'wrong-input',
  'wrong-input-hash',
  'missing-physical-origin',
  'foreign-attempt-model',
  'foreign-attempt-budget',
  'wrong-original-note',
  'foreign-target',
  'post-hash',
  'unknown',
  'generic-receipt',
  'changed-result',
] as const)('dedicated profile source projection: %s', (scenario) => {
  const f = fixture();
  try {
    if (scenario === 'foreign-binding') f.binding.requestId = 'foreign';
    if (scenario === 'changed-budget')
      f.binding.runBudget = {
        ...f.binding.runBudget,
        ceilingTokens: f.binding.runBudget.ceilingTokens + 1,
      };
    if (scenario === 'wrong-owner') f.put('tasks', { ...f.tool, owner: 99 });
    if (scenario === 'later-unanswered')
      f.put('submissions', {
        id: 1,
        type: 'input',
        conversationId: 3,
        requestId: 'original',
        status: 'unanswered',
        reason: 'faulted',
        entry: 2,
      });
    if (scenario === 'wrong-input') {
      f.physical.nativeInputOrigin.requestId = 'other';
      f.saveAttempt();
    }
    if (scenario === 'wrong-input-hash') {
      f.physical.nativeInputOrigin.inputEntryHash = sha('different input');
      f.saveAttempt();
    }
    if (scenario === 'missing-physical-origin')
      f.db.prepare('DELETE FROM closure_pi_attempts').run();
    if (scenario === 'foreign-attempt-model')
      f.db.prepare("UPDATE closure_pi_attempts SET model_id='other'").run();
    if (scenario === 'foreign-attempt-budget') {
      f.physical.runBudget.ceilingTokens++;
      f.saveAttempt();
    }
    if (scenario === 'wrong-original-note')
      f.producer = { ...f.producer, params: { ...f.operand, note: 'A different note' } as never };
    if (scenario === 'foreign-target')
      f.append.sourceMutation.targets[0] = {
        ...f.append.sourceMutation.targets[0],
        targetSha256: sha('foreign'),
      } as never;
    if (scenario === 'post-hash') f.append.postFileHash = sha('unrelated after');
    if (scenario === 'unknown') f.occurrence.status = 'unknown';
    if (scenario === 'generic-receipt') f.evidence.kind = 'native-chapter-source-mutation';
    if (scenario === 'changed-result')
      f.result.metadata.profileReceipt = { ...f.append, noteHash: sha('forged') };
    f.occurrence.evidence_json = JSON.stringify(f.evidence);
    f.occurrence.result_json = JSON.stringify(f.result);
    const read = () =>
      readNativeProfileSourceReceiptInTx(f.tx, {
        producer: f.producer,
        operand:
          scenario === 'wrong-original-note'
            ? { ...f.operand, note: 'A different note' }
            : f.operand,
        binding: f.binding,
        occurrence: f.occurrence,
      });
    if (scenario === 'confirmed' || scenario === 'later-unanswered') {
      expect(read()).toMatchObject({
        kind: 'native-chapter-source-mutation',
        operation: f.producer.operation,
        mutation: f.append.sourceMutation,
      });
      expect(f.evidence.kind).toBe('native-author-profile-append');
      expect(qualifyNativeProfileAppendSource(f.operand, f.append)).toEqual(
        f.append.sourceMutation,
      );
    } else expect(read).toThrow();
  } finally {
    f.db.close();
  }
});
