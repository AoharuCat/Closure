import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type { SessionMessage, SessionState } from '../src/types';
import {
  appendMessageToFile,
  closeDb,
  listSessions,
  loadMessagesFromFile,
  loadSessionMeta,
  persistContinuation,
  persistSession,
  deletePersistedSession,
  sealProjectPersistence,
  withProjectPersistenceAdmission,
} from '../src/agent/persistence';
import {
  getSessionTranscriptSink,
  resetTranscriptSink,
  setTranscriptOutboxSource,
} from '../src/agent/sessionTranscriptSink';
import { rmBestEffort } from './rmBestEffort';
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
const retained: string[] = [];
function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persistence-'));
  retained.push(dir);
  return dir;
}
function message(id: string, tool = false): SessionMessage {
  return {
    id,
    role: tool ? 'tool' : 'assistant',
    content: id,
    createdAt: 1,
    ...(tool
      ? { toolResults: [{ toolCallId: 'call-1', toolName: 'read', output: 'done' }] }
      : { toolCalls: [{ id: 'call-1', name: 'read', arguments: '{}' }] }),
  };
}
function session(dir: string): SessionState {
  return {
    id: 'same-session',
    projectPath: dir,
    agentName: 'writer',
    status: 'idle',
    children: [],
    messages: [],
    createdAt: 1,
    updatedAt: 1,
  };
}
afterEach(() => {
  setTranscriptOutboxSource(null);
  for (const dir of retained.splice(0)) {
    closeDb(dir);
    rmBestEffort(dir);
    rmBestEffort(`${dir}-alias`);
  }
});
describe('real project persistence restore resource boundary', () => {
  it('retains genuine accepted run final result/meta/fsync, rejects new writes across physical aliases, leaves other projects available', async () => {
    const a = project(),
      b = project(),
      pause = deferred(),
      started = deferred();
    const accepted = withProjectPersistenceAdmission(a, async () => {
      appendMessageToFile(a, 'same-session', message('assistant'));
      persistSession(session(a));
      started.release();
      await pause.promise;
      appendMessageToFile(a, 'same-session', message('tool', true));
      persistSession({ ...session(a), status: 'idle', updatedAt: 2 });
    });
    await started.promise;
    const hold = sealProjectPersistence(a);
    let drained = false;
    const drain = hold.drain().then(() => {
      drained = true;
    });
    const alias = `${a}-alias`;
    fs.symlinkSync(a, alias, 'junction');
    expect(() => appendMessageToFile(alias, 'same-session', message('late'))).toThrow(
      'project-restore-in-progress',
    );
    expect(() => persistSession(session(a))).toThrow('project-restore-in-progress');
    expect(() => resetTranscriptSink(a, 'new')).toThrow('project-restore-in-progress');
    expect(() => deletePersistedSession(a, 'same-session')).toThrow('project-restore-in-progress');
    expect(() =>
      persistContinuation(a, {
        continuationId: 'new',
        sessionId: 'same-session',
        createdAt: 1,
        snapshot: {
          sessionId: 'same-session',
          compacted: { sessionId: 'same-session', summary: '', tail: [] },
          workflowState: { checkpoints: [] },
        },
      }),
    ).toThrow('project-restore-in-progress');
    appendMessageToFile(b, 'same-session', {
      id: 'other',
      role: 'user',
      content: 'other',
      createdAt: 1,
    });
    persistSession(session(b));
    expect(listSessions(a)).toHaveLength(1);
    expect(loadSessionMeta(a, 'same-session')?.updatedAt).toBe(1);
    expect(drained).toBe(false);
    pause.release();
    await accepted;
    await drain;
    hold.assertSealed();
    expect(loadMessagesFromFile(a, 'same-session').map((row) => row.id)).toEqual([
      'assistant',
      'tool',
    ]);
    expect(loadSessionMeta(a, 'same-session')?.updatedAt).toBe(2);
    expect(loadMessagesFromFile(b, 'same-session')).toHaveLength(1);
    await hold.release();
    persistSession(session(a));
    closeDb(a);
    closeDb(b);
  });
  it('waits actual outbox list/append/fsync/ack completion accepted before seal without reissuing a drain', async () => {
    const a = project(),
      listed = deferred(),
      listPause = deferred(),
      acked = deferred(),
      ackPause = deferred();
    let lists = 0,
      acks = 0;
    setTranscriptOutboxSource({
      async listPending(scope) {
        lists++;
        listed.release();
        await listPause.promise;
        return [message('assistant'), message('tool', true)].map((m, sequence) => ({
          ...scope,
          outboxId: String(sequence),
          messageId: m.id,
          sequence,
          message: m,
        }));
      },
      async acknowledge() {
        acks++;
        if (acks === 1) {
          acked.release();
          await ackPause.promise;
        }
      },
    });
    const sink = getSessionTranscriptSink(a, 'same-session'),
      outbox = sink.drainPendingOutbox();
    await listed.promise;
    const hold = sealProjectPersistence(a);
    let done = false;
    const drain = hold.drain().then(() => {
      done = true;
    });
    listPause.release();
    await acked.promise;
    expect(loadMessagesFromFile(a, 'same-session')).toHaveLength(1);
    expect(done).toBe(false);
    ackPause.release();
    expect((await outbox).acknowledged).toBe(2);
    await drain;
    expect(lists).toBe(1);
    expect(acks).toBe(2);
    expect(sink.hasPendingProtocolResults()).toBe(false);
    hold.release();
  });
  it('fails unresolved ack delivery and retains the actual persisted bytes without automatically retrying', async () => {
    const a = project();
    let lists = 0;
    setTranscriptOutboxSource({
      async listPending(scope) {
        lists++;
        return [
          {
            ...scope,
            outboxId: '1',
            messageId: 'user',
            sequence: 1,
            message: { id: 'user', role: 'user', content: 'saved', createdAt: 1 },
          },
        ];
      },
      async acknowledge() {
        throw new Error('actual-ack-failure');
      },
    });
    const report = await getSessionTranscriptSink(a, 'same-session').drainPendingOutbox();
    expect(report.ackFailures).toBe(1);
    const bytes = fs.readFileSync(
      path.join(a, WORKSPACE_DIRECTORY_NAME, 'sessions', 'same-session.jsonl'),
    );
    const hold = sealProjectPersistence(a);
    await expect(hold.drain()).rejects.toThrow('restore-transcript-drain-failed');
    hold.assertSealed();
    expect(
      fs.readFileSync(path.join(a, WORKSPACE_DIRECTORY_NAME, 'sessions', 'same-session.jsonl')),
    ).toEqual(bytes);
    expect(lists).toBe(1);
  });
  it('does not treat protocol timeout false as settlement', async () => {
    const a = project();
    appendMessageToFile(a, 'pending', message('assistant'));
    const hold = sealProjectPersistence(a);
    await expect(hold.drain()).rejects.toThrow('restore-transcript-drain-failed');
    hold.assertSealed();
    expect(loadMessagesFromFile(a, 'pending')).toHaveLength(1);
  });
  it('readonly protocol/history reads never repair a corrupt tail or create a missing session directory', async () => {
    const a = project(),
      dir = path.join(a, WORKSPACE_DIRECTORY_NAME, 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'corrupt.jsonl');
    fs.writeFileSync(file, '{"id":"u","role":"user","content":"ok"}\n{"broken"');
    const bytes = fs.readFileSync(file);
    getSessionTranscriptSink(a, 'corrupt').pendingProtocolResults();
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(fs.readdirSync(dir)).toEqual(['corrupt.jsonl']);
    const hold = sealProjectPersistence(a);
    expect(loadMessagesFromFile(a, 'missing')).toEqual([]);
    await expect(hold.drain()).rejects.toThrow('restore-transcript-drain-failed');
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(fs.readdirSync(dir)).toEqual(['corrupt.jsonl']);
    const empty = project();
    expect(loadMessagesFromFile(empty, 'none')).toEqual([]);
    expect(loadSessionMeta(empty, 'none')).toBeUndefined();
    expect(listSessions(empty)).toEqual([]);
    expect(fs.existsSync(path.join(empty, WORKSPACE_DIRECTORY_NAME))).toBe(false);
    // Also verify when .orison/sessions/ exists without index.db, listSessions stays strictly read-only (no index.db/WAL created)
    const dirOnly = project(),
      sessionsPath = path.join(dirOnly, WORKSPACE_DIRECTORY_NAME, 'sessions');
    fs.mkdirSync(sessionsPath, { recursive: true });
    expect(listSessions(dirOnly)).toEqual([]);
    expect(fs.existsSync(path.join(sessionsPath, 'index.db'))).toBe(false);
    expect(fs.readdirSync(sessionsPath)).toEqual([]);
  });
  it('records actual accepted-run failure and prevents detached context from outliving its finally', async () => {
    const a = project(),
      pause = deferred(),
      started = deferred();
    const bad = withProjectPersistenceAdmission(a, async () => {
      appendMessageToFile(a, 'partial', {
        id: 'partial',
        role: 'user',
        content: 'partial',
        createdAt: 1,
      });
      started.release();
      await pause.promise;
      throw new Error('actual-finalization-failure');
    });
    void bad.catch(() => undefined);
    await started.promise;
    const hold = sealProjectPersistence(a),
      drain = hold.drain();
    pause.release();
    await expect(drain).rejects.toThrow('restore-persistence-drain-failed');
    await expect(bad).rejects.toThrow('actual-finalization-failure');
    expect(loadMessagesFromFile(a, 'partial')).toHaveLength(1);
    const b = project(),
      late = deferred();
    let detached!: Promise<void>;
    await withProjectPersistenceAdmission(b, async () => {
      detached = late.promise.then(() => {
        appendMessageToFile(b, 'late', { id: 'late', role: 'user', content: 'late', createdAt: 1 });
      });
    });
    const sealed = sealProjectPersistence(b);
    late.release();
    await expect(detached).rejects.toThrow('project-restore-in-progress');
    await sealed.drain();
    expect(fs.existsSync(path.join(b, WORKSPACE_DIRECTORY_NAME))).toBe(false);
    sealed.release();
  });
  it('preserves ordinary mutation-time tail repair after a readonly protocol inspection', () => {
    const a = project(),
      dir = path.join(a, WORKSPACE_DIRECTORY_NAME, 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'tail.jsonl');
    fs.writeFileSync(file, '{"id":"u","role":"user","content":"kept"}\n{"broken"');
    const sink = getSessionTranscriptSink(a, 'tail');
    expect(sink.pendingProtocolResults()).toEqual([]);
    expect(fs.existsSync(`${file}.corrupt`)).toBe(false);
    appendMessageToFile(a, 'tail', { id: 'next', role: 'user', content: 'next', createdAt: 1 });
    expect(fs.readFileSync(`${file}.corrupt`, 'utf8')).toBe('{"broken"');
    expect(loadMessagesFromFile(a, 'tail').map((row) => row.id)).toEqual(['u', 'next']);
  });
});
