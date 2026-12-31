import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// S1 复现/回归（task2 source lifecycle）：两注册作品（A/B）各自持有同名局部 episode id
// `ep-00001` 时，`closure_world_slice.id = ${episodeId}:${storyTime}` 是**项目内局部身份**——
// B 的同 id 写入不得覆盖/清空 A 的行与 patches（跨作品串写），A 亦不得读出 B 的数据。
// 复现依据：schema `closure_world_slice.id TEXT PRIMARY KEY` + insertWorldSlice
// `ON CONFLICT(id) DO UPDATE`（conflict 键不含 project_id）+ per-slice DELETE 仅按 slice_id。
// mirror worldStateRepository.test.ts harness（TEST_HOME + os.homedir 单源 mock + ABI gate）。

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-world-slice-iso',
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: {
    getPath: (_: string) => TEST_HOME,
    isPackaged: false,
  },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  insertWorldSlice,
  listWorldPatches,
  listWorldSlices,
  readWorldSourceProjection,
} from '../main/db/worldStateRepository';

// better-sqlite3 ABI gate（mirror worldStateRepository.test.ts）。
let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

function clean() {
  closeDb();
  rmBestEffort(TEST_HOME);
}

// 两个注册作品的机器库分区键（registry 5 位形态）；episode id 是作品内局部 id——
// 两作品同名 episode 是常态（每作品都从 ep-00001 起编），不是构造出来的病态输入。
const PID_A = '00001';
const PID_B = '00002';
// 两作品各自的自然稳定 slice id（同名 episode + 同 storyTime → 同 id 字符串）。
const SLICE_ID = 'ep-00001:100';

describe.skipIf(!sqliteUsable)('world slice project isolation (task2 S1/S2)', () => {
  beforeAll(() => {
    clean();
    mkdirSync(path.join(TEST_HOME, '.orison', 'data'), { recursive: true });
    getDb();
  });
  afterAll(clean);

  it('project B writing the same slice id must not clobber or read project A rows', () => {
    // A 先落 slice：erina hp=100。
    insertWorldSlice(
      PID_A,
      { id: SLICE_ID, storyTime: 100, kind: 'event', title: 'A-初遇', episodeId: 'ep-00001' },
      [{ subjectId: 'erina', path: '/hp', op: 'replace', value: 100, axis: 'physical' }],
      [{ id: 'erina', type: 'character', name: 'A-艾莉娜', firstSeenStoryTime: 100 }],
      'derived',
    );

    // B 后落同 id slice：kyle hp=50（不同 subject、不同 title）。
    insertWorldSlice(
      PID_B,
      { id: SLICE_ID, storyTime: 100, kind: 'event', title: 'B-初遇', episodeId: 'ep-00001' },
      [{ subjectId: 'kyle', path: '/hp', op: 'replace', value: 50, axis: 'physical' }],
      [{ id: 'kyle', type: 'character', name: 'B-凯尔', firstSeenStoryTime: 100 }],
      'derived',
    );

    const db = getDb();

    // 1. 复合身份：同 slice id 在两作品下各存一行（(project_id, id) 才是身份）。
    const rows = db
      .prepare('SELECT project_id, title FROM closure_world_slice WHERE id = ? ORDER BY project_id')
      .all(SLICE_ID) as Array<{ project_id: string; title: string | null }>;
    expect(rows).toEqual([
      { project_id: PID_A, title: 'A-初遇' },
      { project_id: PID_B, title: 'B-初遇' },
    ]);

    // 2. A 的行未被 B 覆盖：title/归属仍是 A 的写入。
    const slicesA = listWorldSlices(PID_A, { storyTime: 100, withPatches: true });
    expect(slicesA).toHaveLength(1);
    expect(slicesA[0].title).toBe('A-初遇');
    expect(slicesA[0].patches?.map((p) => p.subjectId)).toEqual(['erina']);

    // 3. B 只读出自己的行。
    const slicesB = listWorldSlices(PID_B, { storyTime: 100, withPatches: true });
    expect(slicesB).toHaveLength(1);
    expect(slicesB[0].title).toBe('B-初遇');
    expect(slicesB[0].patches?.map((p) => p.subjectId)).toEqual(['kyle']);

    // 4. patch 读面按作品隔离（listWorldPatches 主路径）。
    const patchesA = listWorldPatches(PID_A);
    expect(patchesA.map((p) => p.subjectId)).toEqual(['erina']);
    const patchesB = listWorldPatches(PID_B);
    expect(patchesB.map((p) => p.subjectId)).toEqual(['kyle']);

    // 5. B 的 derived 重提取（per-slice 全删重建）只清 B 自己的旧 patches——A 的 erina patch 不被跨作品删除。
    insertWorldSlice(
      PID_B,
      {
        id: SLICE_ID,
        storyTime: 100,
        kind: 'event',
        title: 'B-初遇-重提取',
        episodeId: 'ep-00001',
      },
      [{ subjectId: 'kyle', path: '/hp', op: 'replace', value: 55, axis: 'physical' }],
      [{ id: 'kyle', type: 'character', name: 'B-凯尔', firstSeenStoryTime: 100 }],
      'derived',
    );
    const patchesA2 = listWorldPatches(PID_A);
    expect(patchesA2.map((p) => p.subjectId)).toEqual(['erina']);
    const patchesB2 = listWorldPatches(PID_B);
    expect(patchesB2).toHaveLength(1);
    expect(patchesB2[0].subjectId).toBe('kyle');
    expect(patchesB2[0].value).toBe(55);
  });

  it('readWorldSourceProjection counts are per-project and never cross', () => {
    // projection 的行/字节守卫按 (project_id) 分区计数；串写会让 count 与 JOIN 行数失配抛
    // native-chapter-source-world-projection-damaged——修复后两作品各自投影独立完整。
    const projA = readWorldSourceProjection(PID_A);
    expect(projA.slices.map((s) => s.title)).toEqual(['A-初遇']);
    expect(projA.patches.map((p) => p.subjectId)).toEqual(['erina']);
    const projB = readWorldSourceProjection(PID_B);
    expect(projB.slices.map((s) => s.title)).toEqual(['B-初遇-重提取']);
    expect(projB.patches.map((p) => p.subjectId)).toEqual(['kyle']);
  });

  it('schema ground truth: slice PK is (project_id, id); patch FK is composite', () => {
    const db = getDb();
    const sliceInfo = db.prepare('PRAGMA table_info(closure_world_slice)').all() as Array<{
      name: string;
      pk: number;
    }>;
    const pkCols = sliceInfo
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);
    expect(pkCols).toEqual(['project_id', 'id']);
    const fkRows = db.prepare('PRAGMA foreign_key_list(closure_world_patch)').all() as Array<{
      table: string;
      from: string;
      to: string;
    }>;
    const sliceFk = fkRows.filter((f) => f.table === 'closure_world_slice');
    expect(sliceFk.map((f) => `${f.from}->${f.to}`).sort()).toEqual([
      'project_id->project_id',
      'slice_id->id',
    ]);
  });
});
