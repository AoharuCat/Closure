import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  episodeOutlinesSchema,
  type NativeReadContextQuestion,
  type PiNativeOperationRef,
  type ReadContextChoice,
  type WorkbenchAuthority,
} from '@closure/shared-contracts';
import {
  createReadContextQuestions,
  READ_ANSWER_KIND,
  READ_QUESTION_KIND,
} from '@closure/pi-runtime-host/runtime/piDurable/readContextQuestions';
import { nativeSourceHash } from '../../main/runtime/piDurable/nativeOperationTool';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { ReadContextProjectFacts } from '@closure/storage-engine/fs/readContextProjectFacts';

interface Harness {
  db: Database.Database;
  tx: BetterSqliteTransactionContext;
  projectPath: string;
  sessionId: string;
  conversationId: string;
  workId: string;
  facts: ReadContextProjectFacts;
  questions: ReturnType<typeof createReadContextQuestions>;
  insertAnsweredQuestion: (input: {
    originalRequestId: string;
    choice: ReadContextChoice;
    headline?: string;
    manual?: boolean;
  }) => void;
  resolveTurn2: (
    episodeId?: string,
  ) => ReturnType<ReturnType<typeof createReadContextQuestions>['resolveInTx']>;
}

function createHarness(): Harness {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER NOT NULL, record TEXT NOT NULL);
    CREATE TABLE submissions (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER NOT NULL, request_id TEXT NOT NULL, record TEXT NOT NULL);
    CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, record TEXT NOT NULL);
  `);

  const tx = {
    getSync: <T>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    allSync: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as T[],
  } as unknown as BetterSqliteTransactionContext;

  const projectPath = '/test/project';
  const sessionId = 'sess-1';
  const conversationId = '101';
  const workId = 'work-1';

  const facts: ReadContextProjectFacts = {
    episodeOutlines: episodeOutlinesSchema.parse([
      { id: 'ep-1', index: 0, title: 'Chapter 1', chapterId: 'ch-1' },
      { id: 'ep-2', index: 1, title: 'Chapter 2', chapterId: 'ch-2' },
      { id: 'ep-3', index: 2, title: 'Chapter 3', chapterId: 'ch-3' },
    ]),
    novelChapters: [
      { id: 'ch-1', sort_order: 0 },
      { id: 'ch-2', sort_order: 1 },
    ],
    characterCardIds: ['hero-1'],
    characterSubjects: [{ cardId: 'hero-1', subjectId: 'subj-hero-1' }],
  };

  const activeWorkbench: WorkbenchAuthority = {
    state: 'execution',
    revision: 1,
    sessionId,
    workId,
    grant: {
      questionEntryId: '1',
      answerEntryId: '2',
      grantedAtMs: 1_700_000_000_000,
      scope: {
        taskId: 'req-turn-1',
        goal: 'Write chapters sequentially',
        targets: [{ domain: 'chapter', id: 'ch-1' }],
        toolIds: ['write_chapter', 'chapter_write'],
        termination: { kind: 'session' },
      },
    },
  } as unknown as WorkbenchAuthority;

  const questions = createReadContextQuestions({
    projectPath,
    facts: () => facts,
    transaction: async (fn) => fn(tx),
    write: async () => '999',
    capture: () => {
      throw new Error('unexpected capture');
    },
    manual: () => {
      throw new Error('unexpected manual');
    },
    current: (_tx, operation) => ({
      conversationId,
      workId,
      bindingHash: `binding:${operation.originalRequestId}`,
      input: { entryId: '10', sha256: `input:${operation.originalRequestId}` },
      ancestors: [operation],
    }),
    validateSource: async () => undefined,
    readWorkbenchInTx: () => activeWorkbench,
  });

  const insertAnsweredQuestion: Harness['insertAnsweredQuestion'] = ({
    originalRequestId,
    choice,
    headline = '1. Selected scope',
    manual = false,
  }) => {
    const operation: PiNativeOperationRef = { projectPath, sessionId, originalRequestId };
    const stored = {
      version: 1 as const,
      operation,
      ...(manual ? { manual: { operation, actionId: 'manual-1' } } : {}),
      params: {},
      questionId: `q-${originalRequestId}`,
      root: {
        conversationId,
        workId,
        bindingHash: `binding:${originalRequestId}`,
        input: { entryId: '10', sha256: `input:${originalRequestId}` },
        originalInputEntryId: 10,
      },
      factsHash: nativeSourceHash(facts),
      contexts: [],
      choices: [choice],
      candidates: [
        { headline, detail: 'Detail' } satisfies NativeReadContextQuestion['candidates'][number],
      ],
    };

    const insertEntry = db.prepare('INSERT INTO entries (conversation_id, record) VALUES (?, ?)');
    const qInfo = insertEntry.run(Number(conversationId), '{}');
    const qId = Number(qInfo.lastInsertRowid);
    db.prepare('UPDATE entries SET record = ? WHERE id = ?').run(
      JSON.stringify({
        id: qId,
        conversationId: Number(conversationId),
        kind: READ_QUESTION_KIND,
        data: stored,
      }),
      qId,
    );

    const ref = {
      projectPath,
      sessionId,
      conversationId,
      entryId: String(qId),
      questionId: stored.questionId,
      sha256: nativeSourceHash(stored),
    };
    const answerData = {
      question: ref,
      answer: { kind: 'candidate', index: 0, text: headline },
    };
    const aInfo = insertEntry.run(Number(conversationId), '{}');
    const aId = Number(aInfo.lastInsertRowid);
    db.prepare('UPDATE entries SET record = ? WHERE id = ?').run(
      JSON.stringify({
        id: aId,
        conversationId: Number(conversationId),
        kind: READ_ANSWER_KIND,
        data: answerData,
      }),
      aId,
    );

    db.prepare(
      'INSERT INTO submissions (conversation_id, request_id, record) VALUES (?, ?, ?)',
    ).run(Number(conversationId), `read-context-answer:${qId}`, JSON.stringify({ entry: aId }));
  };

  const resolveTurn2: Harness['resolveTurn2'] = (episodeId = 'ep-2') =>
    questions.resolveInTx(tx, {
      operation: { projectPath, sessionId, originalRequestId: 'req-turn-2' },
      episodeId,
    });

  return {
    db,
    tx,
    projectPath,
    sessionId,
    conversationId,
    workId,
    facts,
    questions,
    insertAnsweredQuestion,
    resolveTurn2,
  };
}

describe('readContextQuestions BLOCKER-1 fail-closed continuation & fallback guard', () => {
  const openDbs: Database.Database[] = [];
  afterEach(() => {
    while (openDbs.length) openDbs.pop()!.close();
  });

  function setup(): Harness {
    const h = createHarness();
    openDbs.push(h.db);
    return h;
  }

  it('allows firstChapterExecutionFallback only when zero read-context questions were answered', () => {
    const h = setup();
    const res = h.resolveTurn2('ep-2');
    expect(res.status).toBe('qualified');
    if (res.status === 'qualified') {
      expect(res.context.pov).toEqual({ kind: 'author' });
      expect(res.context.target.episodeId).toBe('ep-2');
      expect(res.context.provenance.source).toBe('workbench-answer');
    }
  });

  it('blocks Turn 2 instead of falling back to author when Turn 1 answered reader POV', () => {
    const h = setup();
    h.insertAnsweredQuestion({
      originalRequestId: 'req-turn-1',
      choice: {
        episodeId: 'ep-2',
        selection: { version: 1, hBoundary: 'target-chapter', pov: 'reader' },
      },
    });
    const res = h.resolveTurn2('ep-2');
    expect(res.status).toBe('unavailable');
  });

  it('blocks Turn 2 instead of falling back to author when Turn 1 answered character POV', () => {
    const h = setup();
    h.insertAnsweredQuestion({
      originalRequestId: 'req-turn-1',
      choice: {
        episodeId: 'ep-2',
        selection: {
          version: 1,
          hBoundary: 'target-chapter',
          pov: 'character',
          characterSubjectId: 'subj-hero-1',
        },
      },
    });
    const res = h.resolveTurn2('ep-2');
    expect(res.status).toBe('unavailable');
  });

  it('blocks Turn 2 instead of falling back to author when Turn 1 answered ordinalDomainRef', () => {
    const h = setup();
    h.insertAnsweredQuestion({
      originalRequestId: 'req-turn-1',
      choice: {
        episodeId: 'ep-2',
        selection: {
          version: 1,
          hBoundary: 'target-chapter',
          pov: 'author',
          ordinalDomainRef: { domainId: 'story-days', revision: 1 } as never,
          storyTime: 5,
        },
      },
    });
    const res = h.resolveTurn2('ep-2');
    expect(res.status).toBe('unavailable');
  });

  it('does NOT skip stored.manual answer to inherit an earlier author answer or fallback', () => {
    const h = setup();
    // Earlier Turn 0 answered author POV
    h.insertAnsweredQuestion({
      originalRequestId: 'req-turn-0',
      choice: {
        episodeId: 'ep-1',
        selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
      },
    });
    // Later Turn 1 answered a manual non-author question
    h.insertAnsweredQuestion({
      originalRequestId: 'req-turn-1',
      manual: true,
      choice: {
        episodeId: 'ep-2',
        selection: { version: 1, hBoundary: 'target-chapter', pov: 'reader' },
      },
    });
    const res = h.resolveTurn2('ep-2');
    expect(res.status).toBe('unavailable');
  });

  it('blocks Turn 2 instead of falling back when target exceeds priorIdx + 1 even if prior chapters exist', () => {
    const h = setup();
    // Turn 1 answered author POV on ep-1; ch-1 & ch-2 exist so fallback would have passed for ep-3!
    h.insertAnsweredQuestion({
      originalRequestId: 'req-turn-1',
      choice: {
        episodeId: 'ep-1',
        selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
      },
    });
    const res = h.resolveTurn2('ep-3');
    expect(res.status).toBe('unavailable');
  });

  it('continues Turn 2 cleanly when Turn 1 answered author POV on ep-1 and Turn 2 advances sequentially to ep-2', () => {
    const h = setup();
    h.insertAnsweredQuestion({
      originalRequestId: 'req-turn-1',
      choice: {
        episodeId: 'ep-1',
        selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
      },
    });
    const res = h.resolveTurn2('ep-2');
    expect(res.status).toBe('qualified');
    if (res.status === 'qualified') {
      expect(res.context.pov).toEqual({ kind: 'author' });
      expect(res.context.target.episodeId).toBe('ep-2');
      expect(res.context.provenance.source).toBe('native-question');
    }
  });
});

describe('P0-1A mid-run workbench supplement original-input-changed continuation (fail-closed)', () => {
  const openDbs: Database.Database[] = [];
  afterEach(() => {
    while (openDbs.length) openDbs.pop()!.close();
  });

  function createMidRunHarness(opts?: {
    workbenchSupplementRootEntryId?: string;
    currentInputEntryId?: string;
    mutateFactsAfterAnswer?: boolean;
  }) {
    const base = createHarness();
    openDbs.push(base.db);
    let currentFacts = base.facts;
    const questions = createReadContextQuestions({
      projectPath: base.projectPath,
      facts: () => currentFacts,
      transaction: async (fn) => fn(base.tx),
      write: async () => '999',
      capture: () => {
        throw new Error('unexpected capture');
      },
      manual: () => {
        throw new Error('unexpected manual');
      },
      current: (_tx, operation) => ({
        conversationId: base.conversationId,
        workId: base.workId,
        bindingHash: `binding:${operation.originalRequestId}`,
        input: {
          entryId: opts?.currentInputEntryId ?? '20',
          sha256: `input:supplement:${operation.originalRequestId}`,
        },
        ...(opts?.workbenchSupplementRootEntryId !== undefined
          ? { workbenchSupplementRootEntryId: opts.workbenchSupplementRootEntryId }
          : {}),
        ancestors: [operation],
      }),
      validateSource: async () => undefined,
      // Discussion mode: no execution grant.
      readWorkbenchInTx: () => undefined,
    });
    const resolveSameTurn = (episodeId = 'ep-1') => {
      if (opts?.mutateFactsAfterAnswer) {
        currentFacts = { ...base.facts, characterCardIds: ['hero-1', 'hero-2'] };
      }
      return questions.resolveInTx(base.tx, {
        operation: {
          projectPath: base.projectPath,
          sessionId: base.sessionId,
          originalRequestId: 'req-turn-1',
        },
        episodeId,
      });
    };
    return { ...base, resolveSameTurn };
  }

  it('retains confirmed author scope across verified mid-run supplement in discussion mode', () => {
    const h = createMidRunHarness({
      workbenchSupplementRootEntryId: '10',
      currentInputEntryId: '20',
    });
    h.insertAnsweredQuestion({
      originalRequestId: 'req-turn-1',
      choice: {
        episodeId: 'ep-1',
        selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
      },
    });
    const res = h.resolveSameTurn('ep-1');
    expect(res.status).toBe('qualified');
    if (res.status === 'qualified') {
      expect(res.context.pov).toEqual({ kind: 'author' });
      expect(res.context.target.episodeId).toBe('ep-1');
      expect(res.context.binding?.inputEntryId).toBe('20');
    }
  });

  it('fails closed when workbenchSupplementRootEntryId is absent (replaced/forged pi.user)', () => {
    const h = createMidRunHarness({ currentInputEntryId: '20' });
    h.insertAnsweredQuestion({
      originalRequestId: 'req-turn-1',
      choice: {
        episodeId: 'ep-1',
        selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
      },
    });
    const res = h.resolveSameTurn('ep-1');
    expect(res.status).toBe('unavailable');
    if (res.status === 'unavailable') {
      expect(res.reason).toBe('original-input-changed');
    }
  });

  it('fails closed when workbenchSupplementRootEntryId mismatches stored originalInputEntryId', () => {
    const h = createMidRunHarness({
      workbenchSupplementRootEntryId: '999',
      currentInputEntryId: '20',
    });
    h.insertAnsweredQuestion({
      originalRequestId: 'req-turn-1',
      choice: {
        episodeId: 'ep-1',
        selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
      },
    });
    const res = h.resolveSameTurn('ep-1');
    expect(res.status).toBe('unavailable');
    if (res.status === 'unavailable') {
      expect(res.reason).toBe('original-input-changed');
    }
  });

  it('fails closed on non-author POV even with verified mid-run supplement', () => {
    const h = createMidRunHarness({
      workbenchSupplementRootEntryId: '10',
      currentInputEntryId: '20',
    });
    h.insertAnsweredQuestion({
      originalRequestId: 'req-turn-1',
      choice: {
        episodeId: 'ep-1',
        selection: { version: 1, hBoundary: 'target-chapter', pov: 'reader' },
      },
    });
    const res = h.resolveSameTurn('ep-1');
    expect(res.status).toBe('unavailable');
    if (res.status === 'unavailable') {
      expect(res.reason).toBe('original-input-changed');
    }
  });

  it('fails closed on discussion-mode factsHash drift even with verified mid-run supplement', () => {
    const h = createMidRunHarness({
      workbenchSupplementRootEntryId: '10',
      currentInputEntryId: '20',
      mutateFactsAfterAnswer: true,
    });
    h.insertAnsweredQuestion({
      originalRequestId: 'req-turn-1',
      choice: {
        episodeId: 'ep-1',
        selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
      },
    });
    const res = h.resolveSameTurn('ep-1');
    expect(res.status).toBe('unavailable');
    if (res.status === 'unavailable') {
      expect(res.reason).toBe('source-changed');
    }
  });
});
