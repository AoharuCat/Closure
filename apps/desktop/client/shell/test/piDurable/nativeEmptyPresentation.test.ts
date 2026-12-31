import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { SqliteValue } from '@earendil-works/pi-durable/storage/sqlite';
import { openClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { readNativeSessionPresentationWitness } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import {
  projectAuthorSessionPending,
  readAuthorSessionPresentation,
} from '@closure/pi-runtime-host/runtime/researchAuthor/authorSessionPresentation';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { makeFauxModels, rmBestEffort } from './piDurableFixture';

const root = mkdtempSync(join(tmpdir(), 'native-empty-presentation-'));
allowPath(root);
afterAll(() => {
  revokePath(root);
  rmBestEffort(root);
});

async function emptyRoot(name: string) {
  const project = join(root, name);
  const directory = join(project, '.closure', 'runtime');
  mkdirSync(directory, { recursive: true });
  const file = join(directory, 'pi-durable.sqlite');
  const runtime = await openClosurePiDurableRuntime({
    dbPath: file,
    projectPath: project,
    openMode: 'create',
    ownerId: `empty-fixture:${name}`,
    actor: 'desktop-main',
    models: makeFauxModels().models,
  });
  try {
    const conversation = await runtime.harness.createConversation(
      { ownership: { kind: 'ownerless' } },
      BACKGROUND_CONTEXT,
    );
    runtime.adapter.transactionSync((tx) =>
      tx.runSync(
        "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES (?,'session','empty',?,1)",
        project,
        String(conversation.id),
      ),
    );
    return { project, file, conversationId: String(conversation.id) };
  } finally {
    await runtime.close();
  }
}

function reader(
  db: Database.Database,
): Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'> {
  return {
    getSync: <T>(sql: string, ...params: readonly unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    allSync: <T>(sql: string, ...params: readonly unknown[]) =>
      db.prepare(sql).all(...params) as T[],
  };
}

describe('positive empty root presentation before admission', () => {
  it('returns no proposals from a cold unchanged native seed, without reading other project proposals or changing authority', async () => {
    const f = await emptyRoot('cold');
    const db = new Database(f.file, { readonly: true });
    try {
      const before = db.prepare('SELECT * FROM closure_pi_authority').all();
      const queries: string[] = [];
      const source = reader(db);
      const guarded = {
        ...source,
        allSync: <T extends object>(sql: string, ...params: SqliteValue[]) => {
          queries.push(sql);
          if (sql.includes('closure_research_author_proposals'))
            throw new Error('empty root must not scan proposals');
          return source.allSync<T>(sql, ...params);
        },
      };
      expect(
        readNativeSessionPresentationWitness(source, {
          projectPath: f.project,
          sessionId: 'empty',
          actor: 'desktop-main',
        }),
      ).toEqual({ status: 'empty-before-admission', conversationId: f.conversationId });
      expect(
        projectAuthorSessionPending(guarded, {
          projectPath: f.project,
          sessionId: 'empty',
          actor: 'desktop-main',
        }),
      ).toEqual({
        status: 'accepted',
        candidates: [],
        historicalQualification: 'pre-adapter-outcomes-unrecorded',
      });
      expect(queries.some((sql) => sql.includes('closure_research_author_proposals'))).toBe(false);
      expect(await readAuthorSessionPresentation(f.project, 'empty')).toMatchObject({
        status: 'accepted',
        candidates: [],
      });
      expect(db.prepare('SELECT * FROM closure_pi_authority').all()).toEqual(before);
      expect(db.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it.each([
    ['revoked-seed', 'basis_epoch=2'],
    ['cancelled-seed', 'cancel_generation=1,cancelled=1'],
    ['changed-input', 'input_revision=2'],
    ['selected-role', "role='writer'"],
  ])('refuses %s even when no transcript exists', async (name, update) => {
    const f = await emptyRoot(name);
    const db = new Database(f.file);
    try {
      db.prepare(
        `UPDATE closure_pi_authority SET ${update} WHERE scope='conversation' AND scope_id=?`,
      ).run(f.conversationId);
    } finally {
      db.close();
    }
    expect(await readAuthorSessionPresentation(f.project, 'empty')).toEqual({
      status: 'rejected',
      reason: 'native-author-presentation-read-denied',
    });
  });

  it('refuses a foreign actor and a missing authority rather than treating either as empty', async () => {
    const f = await emptyRoot('identity');
    expect(await readAuthorSessionPresentation(f.project, 'empty', 'foreign')).toMatchObject({
      status: 'rejected',
    });
    expect(await readAuthorSessionPresentation(f.project, 'missing')).toMatchObject({
      status: 'rejected',
    });
    const db = new Database(f.file);
    try {
      db.prepare("DELETE FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?").run(
        f.conversationId,
      );
    } finally {
      db.close();
    }
    expect(await readAuthorSessionPresentation(f.project, 'empty')).toMatchObject({
      status: 'rejected',
    });
  });

  it('does not apply the root exception to an empty child mapping', async () => {
    const f = await emptyRoot('child');
    const db = new Database(f.file);
    try {
      db.prepare(
        "UPDATE closure_pi_session_map SET map_kind='child',parent_business_id='parent' WHERE business_id='empty'",
      ).run();
    } finally {
      db.close();
    }
    expect(await readAuthorSessionPresentation(f.project, 'empty')).toEqual({
      status: 'rejected',
      reason: 'native-author-presentation-read-denied',
    });
  });

  it('refuses a root with a local native publication even if its authority still looks like a seed', async () => {
    const f = await emptyRoot('publication');
    const db = new Database(f.file);
    try {
      const id = Number(f.conversationId) + 1;
      db.prepare('INSERT INTO entries(id,conversation_id,record,commit_seq) VALUES (?,?,?,1)').run(
        id,
        Number(f.conversationId),
        JSON.stringify({
          id,
          conversationId: Number(f.conversationId),
          kind: 'fixture.publication',
          data: {},
        }),
      );
    } finally {
      db.close();
    }
    expect(await readAuthorSessionPresentation(f.project, 'empty')).toEqual({
      status: 'rejected',
      reason: 'native-author-presentation-read-denied',
    });
  });
});
