import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildNativeReadContext,
  episodeOutlinesSchema,
  planAutoCreateChapter,
  type PiNativeOperationRef,
  type ReadContextChoice,
  type WorkbenchAuthority,
} from '@closure/shared-contracts';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { ReadContextProjectFacts } from '@closure/storage-engine/fs/readContextProjectFacts';
import {
  createReadContextQuestions,
  READ_ANSWER_KIND,
  READ_QUESTION_KIND,
} from '../src/runtime/piDurable/readContextQuestions';
import type { BetterSqliteTransactionContext } from '../src/runtime/piDurable/sqliteAdapter';

const PROJECT = '/test/chain-narrowing';
const WORK_ID = 'work-chain';
const AUTHOR_TARGET = { version: 1, hBoundary: 'target-chapter', pov: 'author' } as const;
const TITLES = ['序幕', '起风', '入夜', '暗涌', '破局', '终章'] as const;
const makeOp = (sessionId: string, originalRequestId: string): PiNativeOperationRef => ({
  projectPath: PROJECT,
  sessionId,
  originalRequestId,
});
const makeFacts = (cardIds = ['hero-1']): ReadContextProjectFacts => ({
  episodeOutlines: episodeOutlinesSchema.parse(
    TITLES.map((title, index) => ({
      id: `ep-${index + 1}`,
      index,
      title,
      ...(index < 4 ? { chapterId: `ch-${index + 1}` } : {}),
    })),
  ),
  novelChapters: [0, 1, 2, 3].map((sort_order) => ({ id: `ch-${sort_order + 1}`, sort_order })),
  characterCardIds: cardIds,
  characterSubjects: [{ cardId: 'hero-1', subjectId: 'subj-hero-1' }],
});

function createHarness() {
  const db = new Database(':memory:');
  db.exec(
    'CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER NOT NULL, record TEXT NOT NULL);' +
      'CREATE TABLE submissions (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER NOT NULL, request_id TEXT NOT NULL, record TEXT NOT NULL);' +
      'CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, record TEXT NOT NULL);',
  );
  const tx = {
    getSync: <T>(sql: string, ...p: unknown[]) => db.prepare(sql).get(...p) as T | undefined,
    allSync: <T>(sql: string, ...p: unknown[]) => db.prepare(sql).all(...p) as T[],
  } as unknown as BetterSqliteTransactionContext;
  const rootOp = makeOp('sess-root', 'req-root-1');
  const childOp = makeOp('sess-child', 'child:sess-child');
  const grandchildOp = makeOp('sess-grandchild', 'child:sess-grandchild');
  const convMap: Record<string, string> = {
    'sess-root': '101',
    'sess-child': '102',
    'sess-grandchild': '103',
  };
  let facts = makeFacts();
  const inputEntryByOp = new Map<string, number>();

  const runSql = (table: string, cols: string, vals: unknown[], rec: Record<string, unknown>) => {
    const id = Number(
      db
        .prepare(`INSERT INTO ${table} (${cols}) VALUES (${vals.map(() => '?').join(',')})`)
        .run(...vals).lastInsertRowid,
    );
    db.prepare(`UPDATE ${table} SET record = ? WHERE id = ?`).run(
      JSON.stringify({ ...rec, id }),
      id,
    );
    return id;
  };
  const putEntry = (convId: number, rec: Record<string, unknown>) =>
    runSql('entries', 'conversation_id, record', [convId, '{}'], {
      ...rec,
      conversationId: convId,
    });
  const putTask = (id: number, rec: Record<string, unknown>) =>
    db
      .prepare('INSERT INTO tasks (id, record) VALUES (?, ?)')
      .run(id, JSON.stringify({ ...rec, id }));
  const putSub = (convId: number, requestId: string, rec: Record<string, unknown>) =>
    runSql('submissions', 'conversation_id, request_id, record', [convId, requestId, '{}'], {
      ...rec,
      conversationId: convId,
      requestId,
    });
  let nextId = 200;

  const workbench = JSON.parse(
    `{"state":"execution","revision":1,"sessionId":"sess-root","workId":"${WORK_ID}","grant":{"questionEntryId":"1","answerEntryId":"2","grantedAtMs":1700000000000,"scope":{"taskId":"req-root-1","goal":"Write","targets":[{"domain":"chapter","id":"ch-4"}],"toolIds":["write_chapter"],"termination":{"kind":"session"}}}}`,
  ) as WorkbenchAuthority;

  const questions = createReadContextQuestions({
    projectPath: PROJECT,
    facts: () => facts,
    transaction: async (fn) => fn(tx),
    write: async (sid, _reqId, entry) =>
      String(putEntry(Number(convMap[sid] ?? '101'), entry as unknown as Record<string, unknown>)),
    capture: (_tx, { operation, params }) => ({
      conversationId: convMap[operation.sessionId] ?? '101',
      workId: WORK_ID,
      bindingHash: `binding:${operation.originalRequestId}`,
      input: { entryId: '10', sha256: `input:${operation.originalRequestId}` },
      originalInputEntryId: 10,
      producer: {
        taskId: 1,
        toolTaskId: 2,
        submissionId: 1,
        callCount: 1,
        paramsHash: nativeSourceHash(params),
        callArgumentsHash: nativeSourceHash(params),
      },
    }),
    manual: () => {
      throw new Error('unexpected manual');
    },
    current: (_tx, target) => ({
      conversationId: convMap[target.sessionId] ?? '101',
      workId: WORK_ID,
      bindingHash: `binding:${target.originalRequestId}`,
      input: {
        entryId: String(inputEntryByOp.get(target.originalRequestId) ?? 10),
        sha256: `input:${target.originalRequestId}`,
      },
      ancestors:
        target.sessionId === 'sess-grandchild'
          ? [grandchildOp, childOp, rootOp]
          : target.sessionId === 'sess-child'
            ? [childOp, rootOp]
            : [rootOp],
    }),
    validateSource: async () => undefined,
    readWorkbenchInTx: (_tx, convId) => (convId === '101' ? workbench : undefined),
  });

  const seedAnswered = (
    target: PiNativeOperationRef,
    convId: string,
    choice: ReadContextChoice,
  ) => {
    const convNum = Number(convId);
    const inputId = putEntry(convNum, { kind: 'pi.user', model: [] });
    inputEntryByOp.set(target.originalRequestId, inputId);
    const subId = putSub(convNum, target.originalRequestId, {
      type: 'input',
      status: 'placed',
      entry: inputId,
    });
    const callId = `call-${target.originalRequestId}`;
    const callArgs = { readContextChoices: [choice] };
    const argsHash = nativeSourceHash(callArgs);
    const headline = '1. Selected scope';
    const ans = { kind: 'candidate' as const, index: 0, text: headline };
    const genId = nextId++;
    const toolId = nextId++;
    const done = (entryId: number) => ({
      status: 'terminal',
      outcome: { status: 'completed', result: { entryId } },
    });
    const asstModel = JSON.parse(
      `[{"role":"assistant","content":[{"type":"toolCall","id":${JSON.stringify(callId)},"name":"ask_author","arguments":${JSON.stringify(callArgs)}}]}]`,
    );
    const asstId = putEntry(convNum, { kind: 'pi.assistant', byTaskId: genId, model: asstModel });
    const resModel = JSON.parse(
      `[{"role":"toolResult","toolCallId":${JSON.stringify(callId)},"toolName":"ask_author","isError":false,"details":{"authorAnswer":${JSON.stringify(ans)}}}]`,
    );
    const resId = putEntry(convNum, { kind: 'pi.tool-result', byTaskId: toolId, model: resModel });
    putTask(genId, {
      kind: 'pi.generation',
      conversationId: convNum,
      abortRequested: false,
      state: done(asstId),
    });
    putTask(toolId, {
      kind: 'pi.tool',
      owner: genId,
      conversationId: convNum,
      abortRequested: false,
      input: { assistant: asstId, callId },
      state: done(resId),
    });
    const autoPlan = planAutoCreateChapter({ ...facts, episodeId: choice.episodeId });
    const built = buildNativeReadContext({
      selection: choice.selection,
      ...target,
      workId: WORK_ID,
      targetEpisodeId: choice.episodeId,
      ...(autoPlan ? { directChapterId: autoPlan.stem } : {}),
      ...facts,
      storyTimeEndByEpisode: [],
      provenance: { source: 'native-question', questionEntryId: '0', answerEntryId: '0' },
      hash: nativeSourceHash,
    });
    if (!built.ok) throw new Error(built.reason);
    const stored = {
      version: 1 as const,
      operation: target,
      occurrence: {
        kind: 'live-tool' as const,
        sourceMessageId: `id:${asstId}`,
        callId,
        callIndex: 0,
        toolName: 'ask_author',
      },
      params: callArgs,
      questionId: `q-${target.originalRequestId}`,
      root: {
        conversationId: convId,
        workId: WORK_ID,
        bindingHash: `binding:${target.originalRequestId}`,
        input: { entryId: String(inputId), sha256: `input:${target.originalRequestId}` },
        originalInputEntryId: inputId,
        producer: {
          taskId: genId,
          toolTaskId: toolId,
          submissionId: subId,
          callCount: 1,
          paramsHash: argsHash,
          callArgumentsHash: argsHash,
        },
        preparedOrigin: {
          version: 1,
          conversationId: convNum,
          submissionId: subId,
          requestId: target.originalRequestId,
          inputEntryId: inputId,
          taskId: genId,
        },
      },
      factsHash: nativeSourceHash(facts),
      contexts: [built.context],
      choices: [choice],
      candidates: [{ headline, detail: 'Detail' }],
    };
    const qId = putEntry(convNum, { kind: READ_QUESTION_KIND, data: stored });
    const ref = {
      projectPath: PROJECT,
      sessionId: target.sessionId,
      conversationId: convId,
      entryId: String(qId),
      questionId: stored.questionId,
      sha256: nativeSourceHash(stored),
    };
    const aId = putEntry(convNum, { kind: READ_ANSWER_KIND, data: { question: ref, answer: ans } });
    putSub(convNum, `read-context-answer:${qId}`, { entry: aId });
  };
  return {
    db,
    tx,
    rootOp,
    childOp,
    grandchildOp,
    setFacts: (n: ReadContextProjectFacts) => {
      facts = n;
    },
    questions,
    seedAnswered,
  };
}

describe('readContextQuestions descendant chain narrowing & fail-closed guards', () => {
  const dbs: Database.Database[] = [];
  afterEach(() => {
    while (dbs.length) dbs.pop()!.close();
  });
  const setup = () => {
    const h = createHarness();
    dbs.push(h.db);
    return h;
  };
  const resolve = (
    h: ReturnType<typeof createHarness>,
    operation: PiNativeOperationRef,
    episodeId: string,
    expectedContextSha256?: string,
  ) => h.questions.resolveInTx(h.tx, { operation, episodeId, expectedContextSha256 });
  it('allows child (chain.length=2) and grandchild (chain.length=3) reads narrowed from ep-5 to ep-4', () => {
    const h = setup();
    h.seedAnswered(h.rootOp, '101', { episodeId: 'ep-5', selection: AUTHOR_TARGET });
    const root = resolve(h, h.rootOp, 'ep-4');
    expect(root.status).toBe('qualified');
    if (root.status !== 'qualified') return;
    for (const op of [h.childOp, h.grandchildOp]) {
      expect(resolve(h, op, 'ep-4', root.context.contextSha256)).toMatchObject({
        status: 'qualified',
        context: { target: { episodeId: 'ep-4' }, contextSha256: root.context.contextSha256 },
      });
    }
  });

  it('allows pre-chain fact update yet fails closed with source-changed on post-chain tampering', () => {
    const h = setup();
    h.seedAnswered(h.rootOp, '101', { episodeId: 'ep-5', selection: AUTHOR_TARGET });
    h.setFacts(makeFacts(['hero-1', 'ally-2']));
    const root = resolve(h, h.rootOp, 'ep-4');
    expect(root.status).toBe('qualified');
    if (root.status !== 'qualified') return;
    const sha = root.context.contextSha256;
    expect(resolve(h, h.childOp, 'ep-4', sha).status).toBe('qualified');
    h.setFacts(makeFacts(['hero-1', 'ally-2', 'injected-spoiler']));
    expect(resolve(h, h.childOp, 'ep-4', sha)).toMatchObject({
      status: 'unavailable',
      reason: 'source-changed',
    });
  });

  it('rejects descendant scope widening past root target or past a narrower child bound', () => {
    const h = setup();
    h.seedAnswered(h.rootOp, '101', { episodeId: 'ep-5', selection: AUTHOR_TARGET });
    expect(resolve(h, h.childOp, 'ep-6')).toMatchObject({
      status: 'unavailable',
      reason: 'scope-widened',
    });
    h.seedAnswered(h.childOp, '102', { episodeId: 'ep-3', selection: AUTHOR_TARGET });
    expect(resolve(h, h.grandchildOp, 'ep-4')).toMatchObject({
      status: 'unavailable',
      reason: 'scope-widened',
    });
  });

  it('disambiguates multi-episode readContextChoices headlines with episode labels', async () => {
    const h = setup();
    const choices: ReadContextChoice[] = [
      { episodeId: 'ep-5', selection: AUTHOR_TARGET },
      { episodeId: 'ep-4', selection: AUTHOR_TARGET },
    ];
    const published = await h.questions.publish({
      operation: h.rootOp,
      toolOccurrence: {
        kind: 'live-tool',
        sourceMessageId: 'msg-1',
        callId: 'call-1',
        callIndex: 0,
        toolName: 'ask_author',
      },
      questionId: 'q-multi-episode',
      choices,
      params: { readContextChoices: choices },
    });
    expect(published.candidates).toHaveLength(2);
    expect(published.candidates[0]!.headline).not.toBe(published.candidates[1]!.headline);
    expect(published.candidates[0]!.headline).toContain('破局');
    expect(published.candidates[1]!.headline).toContain('暗涌');
  });
});
