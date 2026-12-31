// Mid-run workbench supplement qualification across chapter witnesses, cancellation, and usage/read ports.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  Json,
  PiNativeLiveToolOccurrence,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import {
  captureChapterPreparedOrigin,
  isValidChapterPreparedOrigin,
  qualifyNativeChapterToolProducer,
  resolveGenericWorkbenchTaskRequestId,
  sqliteDbAsReadTx,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterPreparedOrigin';
import {
  OPERATION_CALL_KEY_REVISION,
  OPERATION_ORIGIN_REVISION,
  type NativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  qualifyNativeAcceptedToolProducer,
  qualifyNativeUncancelledChapterToolProducer,
  readNativeCancelledChapterOwner,
  readNativeWorkbenchToolInputOrigin,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { PREPARATION_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import {
  BetterSqliteAdapter,
  type BetterSqliteTransactionContext as Tx,
} from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  captureWorkbenchInputOrigin,
  readWorkbenchInputOrigin,
  type WorkbenchInputOrigin,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchInputOrigin';
import { createChapterWitnessAndCapture } from '../../main/runtime/piDurable/dialogueHost/support/chapterWitnessAndCapture';
import { createChapterExecutionQualify } from '../../main/runtime/piDurable/dialogueHost/support/chapterExecutionQualify';
import { createOperationAssistantAndReceiptReadPorts } from '../../main/runtime/piDurable/dialogueHost/ports/operationAssistantAndReceiptReadPorts';
import { createOperationUsageOriginHelpers } from '../../main/runtime/piDurable/dialogueHost/readSelectors/operationUsageOriginHelpers';
import { readAtlasSyncToolResultInTx } from '../../main/runtime/piDurable/nativeAtlasSyncReview';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const PROJECT = '/virtual/run24-project';
const PARENT = 'parent-session';
const CHILD = 'child-director';
const ROOT_REQ = 'root-req';
const CHILD_REQ = 'child-req';
const PARAMS_HASH = canonicalJsonHash({ episodeId: 'ep-1' } as unknown as Json);
const j = (s: string) => JSON.parse(s);
type Occ<T extends string> = PiNativeLiveToolOccurrence & { toolName: T };
const OCC = j(
  '{"kind":"live-tool","sourceMessageId":"pi@4","callId":"wc-call-1","callIndex":0,"toolName":"write_chapter"}',
) as Occ<'write_chapter'>;
const ATLAS_OCC = j(
  '{"kind":"live-tool","sourceMessageId":"pi@4","callId":"atlas-call-2","callIndex":1,"toolName":"atlas_sync_review"}',
) as Occ<'atlas_sync_review'>;
const EXEC_KEY = `chapter:${PARENT}:leaf:${OCC.sourceMessageId}:${OCC.callIndex}:${OCC.callId}`;
const EXPECTED_ORIGIN = j(
  `{"conversationId":1,"submissionId":1,"requestId":"${ROOT_REQ}","inputEntryId":1,"taskId":11}`,
);

type TxRead = Pick<Tx, 'getSync'>;
const readRec = (tx: TxRead, table: string, id: number) =>
  JSON.parse(
    tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id)?.record ?? 'null',
  );
const hashOf = (v: unknown) => canonicalJsonHash(v as Json);
const run = (tx: Tx, sql: string, args: unknown[]) => tx.runSync(sql, ...(args as never[]));
const addAttempt = (tx: Tx, id: string, status: string, outcome: unknown) =>
  run(
    tx,
    'INSERT INTO closure_pi_attempts(attempt_id,conversation_id,task_id,phase,actor,model_provider,model_id,status,admitted_at_ms,outcome_json) VALUES(?,?,?,?,?,?,?,?,?,?)',
    [id, '1', '11', 'generation', 'host', 'p', 'm', status, 1, JSON.stringify(outcome)],
  );
const setSub = (tx: Tx, id: number, req: string, status: string, entry: number) => {
  const r = JSON.stringify({ id, conversationId: 1, type: 'input', status, requestId: req, entry });
  run(tx, 'INSERT OR REPLACE INTO submissions VALUES(?,?,?,?,?)', [id, 1, req, status, r]);
};
const setTask = (tx: Tx, id: number, record: unknown) =>
  run(tx, 'INSERT OR REPLACE INTO tasks VALUES(?,?,?)', [id, 1, JSON.stringify(record)]);
const mkResult = (id: number, byTaskId: number, occ: PiNativeLiveToolOccurrence) =>
  j(
    `{"id":${id},"conversationId":1,"kind":"pi.tool-result","byTaskId":${byTaskId},"model":[{"role":"toolResult","toolCallId":"${occ.callId}","toolName":"${occ.toolName}","isError":false,"content":[{"type":"text","text":"{\\"ok\\":true}"}]}]}`,
  );
const termGen = (abortRequested: boolean, outcome: Record<string, unknown>) => ({
  ...j('{"id":11,"conversationId":1,"kind":"pi.generation"}'),
  abortRequested,
  state: { status: 'terminal', outcome },
});
const termTool = (
  base: Record<string, unknown>,
  abortRequested: boolean,
  outcome: Record<string, unknown>,
) => ({ ...base, abortRequested, state: { status: 'terminal', outcome } });
const unused = () => {
  throw new Error('unused');
};

function createMidRunFixture(onDisk = false) {
  let dbPath = ':memory:';
  if (onDisk) {
    const dir = mkdtempSync(join(tmpdir(), 'closure-midrun-supp-'));
    dbPath = join(dir, 'pi-durable.sqlite');
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  }
  const db = BetterSqliteAdapter.open(dbPath);
  cleanup.push(() => db.close());

  const parentOp: PiNativeOperationRef = j(
    `{"projectPath":"${PROJECT}","sessionId":"${PARENT}","originalRequestId":"${ROOT_REQ}"}`,
  );
  const authority = j(
    `{"actor":"host","projectPath":"${PROJECT}","inputRevision":1,"cancelGeneration":0,"permissions":["readonly","execution"],"model":{"provider":"p","modelId":"m"},"revisions":{}}`,
  );
  const runBudget = j(
    '{"version":1,"budgetRef":"budget-1","unit":"total-tokens","ceilingTokens":100000,"source":"ordinary-run-plan","sourceRef":"plan-1","boundPolicy":{"source":"model-maxima"}}',
  );
  const binding = { conversationId: '1', requestId: ROOT_REQ, authority, runBudget };
  const bindingHash = hashOf(binding);
  const rootEntry = j(
    '{"id":1,"conversationId":1,"kind":"pi.user","model":[{"role":"user","content":"Write ch 1"}]}',
  );
  const suppPayload = {
    id: 'supp-1',
    text: 'Shift the tone darker mid-run.',
    target: {
      operation: parentOp,
      ...j('{"conversationId":"1","taskId":"11","attemptId":"round-1","inputRevision":1}'),
    },
  };
  const acceptEntry = {
    ...j('{"id":2,"conversationId":1,"kind":"closure.workbench-input-accepted"}'),
    data: { id: 'supp-1', inputHash: hashOf(suppPayload), input: suppPayload },
  };
  const suppEntry = {
    ...j('{"id":3,"conversationId":1,"kind":"closure.workbench-input"}'),
    data: suppPayload,
    model: [{ role: 'user', content: suppPayload.text }],
  };
  const memo = {
    ...j('{"version":1,"kind":"generic","conversationId":1,"taskId":11,"inputs":[1,2]}'),
    authority,
  };
  const assistant = j(
    `{"id":4,"conversationId":1,"kind":"pi.assistant","byTaskId":11,"model":[{"role":"assistant","content":[{"type":"text","text":"Starting chapter draft."},{"type":"toolCall","id":"${OCC.callId}","name":"${OCC.toolName}","arguments":{"episodeId":"ep-1"}},{"type":"toolCall","id":"${ATLAS_OCC.callId}","name":"${ATLAS_OCC.toolName}","arguments":{"episodeId":"ep-1"}}]}]}`,
  );
  const generation = {
    ...j('{"id":11,"conversationId":1,"kind":"pi.generation","abortRequested":false}'),
    memos: { [PREPARATION_ORIGIN_MEMO]: memo },
    state: j(
      '{"status":"waiting","policy":"allSettled","on":[12,13],"checkpoint":{"phase":"tools","assistant":4,"tools":[12,13],"pending":[]}}',
    ),
  };
  const tool = j(
    `{"id":12,"conversationId":1,"kind":"pi.tool","owner":11,"abortRequested":false,"input":{"assistant":4,"callId":"${OCC.callId}"},"state":{"status":"running","checkpoint":{"phase":"execute","replay":"unsafe","arguments":{"episodeId":"ep-1"}}}}`,
  );
  const atlasTool = j(
    `{"id":13,"conversationId":1,"kind":"pi.tool","owner":11,"abortRequested":false,"input":{"assistant":4,"callId":"${ATLAS_OCC.callId}"},"state":{"status":"terminal","outcome":{"status":"completed","result":{"entryId":6}}}}`,
  );
  const result = mkResult(5, 12, OCC);
  const atlasResult = mkResult(6, 13, ATLAS_OCC);

  let origin!: WorkbenchInputOrigin;
  let capturedJson!: string;
  db.transactionSync((tx) => {
    applyClosurePiHostSchema(tx, 0);
    tx.execSync(
      'CREATE TABLE entries(id INTEGER PRIMARY KEY,conversation_id INTEGER,record TEXT);CREATE TABLE submissions(id INTEGER PRIMARY KEY,conversation_id INTEGER,request_id TEXT,status TEXT,record TEXT);CREATE TABLE tasks(id INTEGER PRIMARY KEY,conversation_id INTEGER,record TEXT)',
    );
    const ins = (sql: string, args: unknown[]) => run(tx, sql, args);
    ins(
      'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
      ['1', ROOT_REQ, 'h', JSON.stringify(binding), 0],
    );
    ins(
      'INSERT INTO closure_pi_authority(scope,scope_id,actor,project_path,input_revision,cancel_generation,cancelled,permissions_json,revisions_json,updated_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?)',
      ['conversation', '1', 'host', PROJECT, 1, 0, 0, '["readonly","execution"]', '{}', 0],
    );
    ins(
      'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,?,?,?,?)',
      [PROJECT, 'session', PARENT, '1', 0],
    );
    ins(
      'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,parent_business_id,created_at_ms) VALUES(?,?,?,?,?,?)',
      [PROJECT, 'child', CHILD, '2', PARENT, 0],
    );
    for (const e of [rootEntry, acceptEntry, suppEntry, assistant, atlasResult])
      ins('INSERT INTO entries VALUES(?,?,?)', [e.id, 1, JSON.stringify(e)]);
    setSub(tx, 1, ROOT_REQ, 'placed', 1);
    setSub(tx, 2, 'workbench-input:supp-1', 'placed', 3);
    setTask(tx, 11, {
      ...generation,
      state: j('{"status":"running","checkpoint":{"phase":"request","attempt":2,"cutoff":3}}'),
    });
    const nativeInputOrigin = {
      ...EXPECTED_ORIGIN,
      ...j('{"version":1,"conversationId":"1","taskId":"11"}'),
      bindingHash,
      inputEntryHash: hashOf(rootEntry),
    };
    addAttempt(tx, 'round-1', 'settled', { nativeInputOrigin });
    origin = captureWorkbenchInputOrigin(tx, {
      ...j(
        `{"conversationId":"1","taskId":"11","originalRequestId":"${ROOT_REQ}","cutoff":3,"projectPath":"${PROJECT}"}`,
      ),
      memo,
    })!;
    expect(origin).toBeDefined();
    addAttempt(tx, 'round-2', 'settled', { workbenchInputOrigin: origin });
    setTask(tx, 11, generation);
    setTask(tx, 12, tool);
    setTask(tx, 13, atlasTool);
    const witness = createChapterWitnessAndCapture(
      { actor: 'host', projectPath: PROJECT } as never,
      { chapterAuthorScopes: [], chapterRecord: readRec } as never,
    );
    capturedJson = witness.captureChapterExecution(
      tx,
      parentOp,
      OCC,
      '1',
      j(
        `{"sessionId":"${CHILD}","requestId":"${CHILD_REQ}","invocationKey":"${EXEC_KEY}","role":"director","attempt":1}`,
      ),
    );
  });
  return {
    db,
    dbPath,
    parentOp,
    bindingHash,
    memo,
    origin,
    assistant,
    generation,
    tool,
    atlasTool,
    result,
    capturedJson,
  };
}

type Fixture = ReturnType<typeof createMidRunFixture>;
const mkCaptured = (f: Fixture, tx: TxRead, over: Record<string, unknown> = {}) => ({
  ...JSON.parse(f.capturedJson),
  originalRequestId: ROOT_REQ,
  occurrence: OCC,
  submission: readRec(tx, 'submissions', 1),
  inputEntry: readRec(tx, 'entries', 1),
  assistant: f.assistant,
  generation: readRec(tx, 'tasks', 11),
  tool: readRec(tx, 'tasks', 12),
  result: f.result,
  ...over,
});

function makeQualifyHarness(f: Fixture, cancelWrites = new Map<string, string>()) {
  const qualify = createChapterExecutionQualify(
    { projectPath: PROJECT, mutable: { state: undefined } } as never,
    {
      chapterCancellationWrites: cancelWrites,
      chapterOperationKey: (op: PiNativeOperationRef) => `${op.sessionId}\0${op.originalRequestId}`,
      chapterExecutionRevision: 'closure.chapter-execution',
      chapterRecord: readRec,
    } as never,
    () => unused as never,
  );
  const parentMeta = { operation: f.parentOp, role: 'director', toolOccurrence: OCC };
  const snapshot = {
    ...JSON.parse(
      `{"projectPath":"${PROJECT}","sessionId":"${CHILD}","originalRequestId":"${CHILD_REQ}","rootKind":"child","rootSource":"chapter-chain","rootInvocationKey":"${EXEC_KEY}","rootRole":"director","rootAttempt":1,"rootCallKey":"${EXEC_KEY}#1"}`,
    ),
    parentOperation: parentMeta,
  } as unknown as NativeOperationSnapshot;
  const revisions = {
    'closure.chapter-execution': f.capturedJson,
    [OPERATION_CALL_KEY_REVISION]: EXEC_KEY,
    [OPERATION_ORIGIN_REVISION]: JSON.stringify({ kind: 'operation', ...parentMeta }),
  };
  return { qualify, original: { conversationId: '2', snapshot, revisions } as never };
}

const inTx = <T>(f: Fixture, fn: (tx: Tx) => T) => f.db.transactionSync(fn);
const setGenInputs = (tx: Tx, f: Fixture, inputs: number[]) =>
  setTask(tx, 11, { ...f.generation, memos: { [PREPARATION_ORIGIN_MEMO]: { ...f.memo, inputs } } });
const mkUsage = (tx: Tx) =>
  createOperationUsageOriginHelpers({
    projectPath: PROJECT,
    actor: 'host',
    host: {} as never,
    tx,
    roots: [],
    exactOperationBindingInTx: unused,
  });

describe('mid-run workbench supplement chapter qualification', () => {
  it('qualifies live, multi-round terminal accepted, detached sqliteDbAsReadTx, and atlas-sync reads', () => {
    const f = createMidRunFixture(true);
    const parsed = JSON.parse(f.capturedJson);
    expect(parsed.preparedOrigin).toEqual(f.memo);
    expect(isValidChapterPreparedOrigin(parsed.preparedOrigin, EXPECTED_ORIGIN)).toBe(true);

    const { qualify, original } = makeQualifyHarness(f);
    expect(inTx(f, (tx) => qualify(tx, original, PARENT))).toEqual({ invocationKey: EXEC_KEY });

    inTx(f, (tx) => {
      run(tx, 'INSERT INTO entries VALUES(?,?,?)', [5, 1, JSON.stringify(f.result)]);
      setTask(tx, 12, termTool(f.tool, false, { status: 'completed', result: { entryId: 5 } }));
      addAttempt(tx, 'round-3', 'settled', { workbenchInputOrigin: f.origin });
      setTask(tx, 11, termGen(false, { status: 'completed', result: { entryId: 4 } }));
    });
    expect(inTx(f, (tx) => qualify(tx, original, PARENT))).toEqual({
      invocationKey: EXEC_KEY,
      acceptedOwner: true,
    });

    const rawDb = new Database(f.dbPath, { readonly: true });
    cleanup.push(() => void rawDb.close());
    const rawTx = sqliteDbAsReadTx(rawDb);
    const detached = qualifyNativeAcceptedToolProducer(mkCaptured(f, rawTx), {
      tx: rawTx,
      projectPath: PROJECT,
    });
    expect(detached.workbenchInputs?.map((i) => i.submissionId)).toEqual([1, 2]);

    const work = { read: <T>(fn: () => T) => fn(), charge: () => undefined } as never;
    const atlasCapture = {
      ...j(
        `{"conversationId":"1","submissionId":1,"inputEntryId":1,"taskId":11,"toolTaskId":13,"paramsSha256":"${PARAMS_HASH}"}`,
      ),
      operation: f.parentOp,
      occurrence: ATLAS_OCC,
      bindingSha256: f.bindingHash,
      preparedOrigin: parsed.preparedOrigin,
    };
    expect(inTx(f, (tx) => readAtlasSyncToolResultInTx(tx, atlasCapture, work)).value).toEqual({
      ok: true,
    });
  });

  it('qualifies cancelled and uncancelled chapter owners while keeping live allowCancelled fail-closed', () => {
    const f = createMidRunFixture();
    const { qualify, original } = makeQualifyHarness(f, new Map([[`${CHILD}\0${CHILD_REQ}`, 'c']]));
    const parsed = JSON.parse(f.capturedJson);
    const abortGen = { ...f.generation, abortRequested: true };
    const abortTool = { ...f.tool, abortRequested: true };

    inTx(f, (tx) => {
      tx.runSync("UPDATE closure_pi_attempts SET status='aborted' WHERE attempt_id='round-2'");
      setSub(tx, 1, ROOT_REQ, 'unanswered', 1);
      setSub(tx, 2, 'workbench-input:supp-1', 'unanswered', 3);
      setTask(tx, 11, abortGen);
      setTask(tx, 12, abortTool);
    });
    expect(() => inTx(f, (tx) => qualify(tx, original, PARENT, true))).not.toThrow();

    inTx(f, (tx) => {
      const base = { conversationId: '1', originalRequestId: ROOT_REQ, projectPath: PROJECT };
      expect(
        readWorkbenchInputOrigin(tx, { ...base, taskId: '11', candidate: f.origin }),
      ).toBeUndefined();
      expect(() =>
        readNativeWorkbenchToolInputOrigin(
          tx,
          { ...base, generation: abortGen, assistant: f.assistant },
          PROJECT,
        ),
      ).toThrow(/workbench-current-input-unqualified/);
      expect(() =>
        qualifyNativeChapterToolProducer(
          tx,
          { ...mkCaptured(f, tx), tools: [abortTool, f.atlasTool] },
          PROJECT,
        ),
      ).toThrow();
      setTask(tx, 11, termGen(true, { status: 'aborted' }));
      setTask(tx, 12, termTool(f.tool, true, { status: 'aborted' }));
    });
    expect(inTx(f, (tx) => qualify(tx, original, PARENT, true))).toEqual({
      invocationKey: EXEC_KEY,
      cancelledOwner: true,
    });

    const f2 = createMidRunFixture();
    const h2 = makeQualifyHarness(f2);
    inTx(f2, (tx) => {
      setSub(tx, 1, ROOT_REQ, 'unanswered', 1);
      setSub(tx, 2, 'workbench-input:supp-1', 'unanswered', 3);
      setTask(tx, 11, termGen(false, { status: 'error', message: 'boom' }));
      setTask(tx, 12, termTool(f2.tool, false, { status: 'error', message: 'boom' }));
    });
    expect(inTx(f2, (tx) => h2.qualify(tx, h2.original, PARENT))).toEqual({
      invocationKey: EXEC_KEY,
    });
    inTx(f2, (tx) => {
      const ctx = { tx, projectPath: PROJECT };
      setTask(tx, 11, termGen(true, { status: 'error', message: 'boom' }));
      expect(() => qualifyNativeUncancelledChapterToolProducer(mkCaptured(f2, tx), ctx)).toThrow(
        /workbench-current-input-unqualified/,
      );
      setTask(tx, 11, termGen(false, { status: 'error', message: 'boom' }));
      tx.runSync("UPDATE closure_pi_attempts SET status='aborted' WHERE attempt_id='round-2'");
      expect(() => qualifyNativeUncancelledChapterToolProducer(mkCaptured(f2, tx), ctx)).toThrow(
        /workbench-current-input-unqualified/,
      );
    });
    expect(
      captureChapterPreparedOrigin(
        { memos: { [PREPARATION_ORIGIN_MEMO]: parsed.preparedOrigin } },
        { version: 1, ...EXPECTED_ORIGIN },
      ),
    ).toEqual(parsed.preparedOrigin);
  });

  it('supports assistant read port and usage origin helpers on generic workbench memos and refuses forged frames', async () => {
    const f = createMidRunFixture();
    const adapter = { transactionSyncQueued: <T>(fn: (tx: never) => T) => inTx(f, fn as never) };
    const ports = createOperationAssistantAndReceiptReadPorts({
      kernel: {
        assertProject: () => undefined,
        ensureHost: async () => ({ runtime: { adapter } }),
        exactOperationBindingInTx: () => ({ conversationId: '1' }),
        projectPath: PROJECT,
        readOperationSourceReceiptsInTx: () => [],
      },
      enhanced: {
        enhancedConversationService: async () => ({
          readConversationVisibility: async () => ({ scopes: [] }),
        }),
      },
    } as never);
    const readAssistant = ports.readNativeOperationAssistantText!;
    expect(await readAssistant({ operation: f.parentOp, sourceMessageId: 'pi@4' })).toBe(
      'Starting chapter draft.',
    );

    const resolved = inTx(f, (tx) => ({
      reqId: resolveGenericWorkbenchTaskRequestId(tx, {
        conversationId: '1',
        taskId: '11',
        memo: f.memo,
        projectPath: PROJECT,
      }),
      taskOrigin: mkUsage(tx).taskOrigin('1', '11'),
    }));
    expect(resolved.reqId).toBe(ROOT_REQ);
    expect(resolved.taskOrigin.requestId).toBe(ROOT_REQ);

    inTx(f, (tx) => setGenInputs(tx, f, [1, 999]));
    await expect(readAssistant({ operation: f.parentOp, sourceMessageId: 'pi@4' })).rejects.toThrow(
      'native-operation-assistant-origin-mismatch',
    );
    expect(() => inTx(f, (tx) => mkUsage(tx).taskOrigin('1', '11'))).toThrow(
      'native-operation-usage-memo-corrupt',
    );
    inTx(f, (tx) =>
      setTask(tx, 11, termGen(false, { status: 'completed', result: { entryId: 4 } })),
    );
    expect(await readAssistant({ operation: f.parentOp, sourceMessageId: 'pi@4' })).toBe(
      'Starting chapter draft.',
    );
    inTx(f, (tx) =>
      setTask(tx, 11, {
        ...termGen(false, { status: 'completed', result: { entryId: 4 } }),
        memos: { [PREPARATION_ORIGIN_MEMO]: { kind: 'forged', version: 1 } },
      }),
    );
    await expect(readAssistant({ operation: f.parentOp, sourceMessageId: 'pi@4' })).rejects.toThrow(
      'native-operation-assistant-origin-mismatch',
    );
  });

  it.each(['deleted-acceptance', 'tampered-binding-hash'] as const)(
    'chapterAuthorWitnessInTx fails closed on terminal workbench tamper: %s',
    (mode) => {
      const f = createMidRunFixture();
      const oldBinding = {
        conversationId: '1',
        requestId: 'old-req',
        authority: f.memo.authority,
      };
      inTx(f, (tx) => {
        run(
          tx,
          'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
          ['1', 'old-req', 'h0', JSON.stringify(oldBinding), 0],
        );
        run(tx, 'INSERT INTO entries VALUES(?,?,?)', [5, 1, JSON.stringify(f.result)]);
        setTask(tx, 12, termTool(f.tool, false, { status: 'completed', result: { entryId: 5 } }));
        setTask(tx, 11, termGen(false, { status: 'completed', result: { entryId: 4 } }));
      });
      const witness = createChapterWitnessAndCapture(
        {
          actor: 'host',
          projectPath: PROJECT,
          exactOperationBindingInTx: () => {
            throw new Error('post-producer-reached');
          },
        } as never,
        {
          chapterAuthorScopes: [
            {
              parent: { ...f.parentOp, originalRequestId: 'old-req' },
              author: {
                originalRequestId: ROOT_REQ,
                toolOccurrence: OCC,
                params: { episodeId: 'ep-1' },
              },
              conversationId: '1',
              episodeId: 'ep-1',
              originalBindingHash: hashOf(oldBinding),
              authorBindingHash: f.bindingHash,
              paramsHash: PARAMS_HASH,
              submissionId: 1,
              inputEntryId: 1,
              taskId: 11,
              toolTaskId: 12,
            },
          ],
          chapterRecord: readRec,
        } as never,
      );
      expect(() =>
        inTx(f, (tx) => witness.chapterAuthorWitnessInTx({} as never, tx, PARENT, 'old-req')),
      ).toThrow('post-producer-reached');
      inTx(f, (tx) => {
        if (mode === 'deleted-acceptance') tx.runSync('DELETE FROM entries WHERE id=2');
        else
          tx.runSync(
            "UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id='round-2'",
            JSON.stringify({ workbenchInputOrigin: { ...f.origin, bindingHash: 'a'.repeat(64) } }),
          );
      });
      expect(() =>
        inTx(f, (tx) => witness.chapterAuthorWitnessInTx({} as never, tx, PARENT, 'old-req')),
      ).toThrow(/workbench-current-input-unqualified/);
    },
  );

  it.each([
    'forged-inputs',
    'missing-acceptance',
    'mismatched-binding-hash',
    'missing-authority',
  ] as const)('fail-closed rejects tampered mid-run supplement: %s', (tamper) => {
    const f = createMidRunFixture();
    const { qualify, original } = makeQualifyHarness(f);
    if (tamper === 'missing-authority') {
      const base = { version: 1, kind: 'generic', conversationId: 1, taskId: 11, inputs: [1, 2] };
      expect(isValidChapterPreparedOrigin(base, EXPECTED_ORIGIN)).toBe(false);
      expect(
        isValidChapterPreparedOrigin({ ...base, authority: 'raw-string' }, EXPECTED_ORIGIN),
      ).toBe(false);
      expect(isValidChapterPreparedOrigin({ ...base, authority: {} }, EXPECTED_ORIGIN)).toBe(false);
      return;
    }
    inTx(f, (tx) => {
      if (tamper === 'forged-inputs') setGenInputs(tx, f, [1, 999]);
      else if (tamper === 'missing-acceptance') tx.runSync('DELETE FROM entries WHERE id=2');
      else
        tx.runSync(
          "UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id='round-2'",
          JSON.stringify({ workbenchInputOrigin: { ...f.origin, bindingHash: 'a'.repeat(64) } }),
        );
    });
    expect(() => inTx(f, (tx) => qualify(tx, original, PARENT))).toThrow();
    const cancelledOverrides = {
      generation: { ...f.generation, abortRequested: true },
      tool: { ...f.tool, abortRequested: true },
      result: undefined,
    };
    expect(() =>
      inTx(f, (tx) =>
        readNativeCancelledChapterOwner(mkCaptured(f, tx, cancelledOverrides), true, {
          tx,
          projectPath: PROJECT,
          allowCancelled: true,
        }),
      ),
    ).toThrow();
  });
});
