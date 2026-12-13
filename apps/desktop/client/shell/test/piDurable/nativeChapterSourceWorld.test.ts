import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WorldPatchInput } from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(() => {
  const fixtureFs = process.getBuiltinModule('node:fs');
  const fixturePath = process.getBuiltinModule('node:path');
  const temp = process.env.TEMP ?? process.env.TMP;
  if (!temp || !fixturePath.isAbsolute(temp))
    throw new Error('private temp fixture parent unavailable');
  const root =
    process.env.CLOSURE_CHAPTER_SOURCE_FIXTURE_ROOT ??
    fixtureFs.mkdtempSync(fixturePath.join(temp, 'chapter-source-'));
  if (!root || !pathIsAbsolute(root))
    throw new Error('private chapter source fixture root must be declared');
  return root;
  function pathIsAbsolute(value: string) {
    return /^(?:[A-Za-z]:[\\/]|\/)/.test(value);
  }
});
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const redirected = { ...actual, homedir: () => TEST_HOME };
  return { ...redirected, default: redirected };
});
vi.mock('electron', () => ({ app: { getPath: () => TEST_HOME, isPackaged: false } }));

import { closeDb, getDb } from '../../main/db/index';
import { ensureProject } from '../../main/db/projectRepository';
import {
  insertWorldSlice,
  readWorldSourceProjection,
  WORLD_SOURCE_BYTE_LIMIT,
} from '../../main/db/worldStateRepository';
import {
  nativeChapterWorldSource,
  readNativeChapterWorldSource,
} from '../../main/runtime/nativeChapterSourceReceipt';

const patch = (value: string): WorldPatchInput => ({
  subjectId: 'character:one',
  path: 'state.location',
  op: 'replace',
  value,
  axis: 'physical',
});
const slice = (id: string, storyTime = 1) => ({
  id,
  storyTime,
  title: id,
  episodeId: 'episode-one',
});
const subjects = [{ id: 'character:one', type: 'character', name: 'One', firstSeenStoryTime: 1 }];

describe('native world mutation projections under actual writer transaction', () => {
  beforeAll(() => {
    mkdirSync(TEST_HOME, { recursive: true });
    ensureProject({
      projectId: '00091',
      name: 'native-source-one',
      type: 'novel',
      localFingerprint: path.join(TEST_HOME, 'one'),
    });
    ensureProject({
      projectId: '00092',
      name: 'native-source-two',
      type: 'novel',
      localFingerprint: path.join(TEST_HOME, 'two'),
    });
  });
  afterAll(closeDb);

  it('captures exact canonical remapped subjects and allows own same-slice replacement including zero-patch deletion', () => {
    const baseline = readNativeChapterWorldSource('00091');
    const first = insertWorldSlice(
      '00091',
      slice('source-one:1'),
      [patch('before')],
      subjects,
      'derived',
      true,
    )!;
    expect(nativeChapterWorldSource(first.before)).toEqual(baseline);
    expect(nativeChapterWorldSource(first.after)).toEqual(readNativeChapterWorldSource('00091'));
    expect(first.after.subjects).toContainEqual(
      expect.objectContaining({ id: 'character:one', name: 'One' }),
    );
    const replacement = insertWorldSlice(
      '00091',
      slice('source-one:1'),
      [],
      [{ ...subjects[0], name: 'Renamed' }],
      'derived',
      true,
    )!;
    expect(nativeChapterWorldSource(replacement.before)).toEqual(
      nativeChapterWorldSource(first.after),
    );
    expect(replacement.after.patches).toHaveLength(0);
    expect(replacement.after.subjects[0].name).toBe('Renamed');
    expect(nativeChapterWorldSource(replacement.after)).not.toEqual(
      nativeChapterWorldSource(first.after),
    );
  });

  it('detects external deletion even when the surviving MAX(rowid) does not change', () => {
    insertWorldSlice(
      '00091',
      slice('source-one:2', 2),
      [patch('remove-me'), patch('remain')],
      [],
      'derived',
    );
    const db = getDb();
    const high = () =>
      (
        db
          .prepare('SELECT MAX(rowid) AS high FROM closure_world_patch WHERE project_id = ?')
          .get('00091') as { high: number }
      ).high;
    const oldHigh = high();
    const ownPost = readNativeChapterWorldSource('00091');
    db.prepare('DELETE FROM closure_world_patch WHERE project_id = ? AND rowid < ?').run(
      '00091',
      oldHigh,
    );
    expect(high()).toBe(oldHigh);
    expect(readNativeChapterWorldSource('00091')).not.toEqual(ownPost);
  });

  it('rolls back an oversized post projection instead of committing an effect without a source receipt', () => {
    const before = readNativeChapterWorldSource('00091');
    expect(() =>
      insertWorldSlice(
        '00091',
        slice('source-one:overflow'),
        [{ ...patch('too-large'), summary: 'x'.repeat(WORLD_SOURCE_BYTE_LIMIT + 1) }],
        [],
        'derived',
        true,
      ),
    ).toThrow('native-chapter-source-world-byte-window-exhausted');
    expect(readNativeChapterWorldSource('00091')).toEqual(before);
  });

  it('isolates cross-project slice ids under composite key and refuses unreadable orphan projections', () => {
    const projectOneBefore = readNativeChapterWorldSource('00091');
    expect(() =>
      insertWorldSlice('00092', slice('source-one:1'), [], [], 'derived', true),
    ).not.toThrow();
    expect(readNativeChapterWorldSource('00091')).toEqual(projectOneBefore);
    const db = getDb();
    insertWorldSlice('00092', slice('source-two:1'), [], subjects, 'derived');
    db.pragma('foreign_keys = OFF');
    try {
      db.prepare('UPDATE closure_world_patch SET project_id = ? WHERE project_id = ?').run(
        '00092',
        '00091',
      );
    } finally {
      db.pragma('foreign_keys = ON');
    }
    expect(() => readWorldSourceProjection('00092')).toThrow(
      'native-chapter-source-world-projection-damaged',
    );
  });
});
