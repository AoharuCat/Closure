import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
vi.mock('electron', () => ({
  app: { getPath: () => process.env.USERPROFILE, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { latestSourceObservation, reconcileProjectSources } from '../main/fs/sourceObserver';
import { sourceObservationSchema, SOURCE_OBSERVATION_CHANNELS } from '@closure/shared-contracts';

function fixture() {
  const temp = path.resolve(process.env.TEMP!);
  const root = fs.mkdtempSync(path.join(temp, 'observer-'));
  const relative = path.relative(temp, fs.realpathSync(root));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
    throw new Error('Fixture outside profile');
  allowPath(root);
  const doc = createEmptyProjectDocument('Restore absence', 'novel');
  saveProject(root, doc);
  const record = ensureProject({
    name: 'Restore absence',
    type: 'novel',
    localFingerprint: root,
    path: root,
  });
  fs.mkdirSync(path.join(root, 'chapters'));
  fs.writeFileSync(path.join(root, 'chapters/001.md'), 'actual saved chapter');
  const work = { namespace: 'project' as const, workId: doc.meta.id, registryId: record.projectId };
  const identity = { work, domain: 'chapter-file' as const, sourceId: '001' };
  const observed = reconcileProjectSources(root);
  if ('error' in observed || observed.failures.length)
    throw new Error('Fixture source observation failed');
  return { root, doc, identity };
}
afterAll(closeDb);

describe('restore-only anchored missing chapters', () => {
  it('records real absence only for the same work and registry; keeps other work and original revision', () => {
    const a = fixture(),
      b = fixture();
    const beforeA = latestSourceObservation(a.identity)!;
    const beforeB = latestSourceObservation(b.identity)!;
    fs.unlinkSync(path.join(a.root, 'chapters/001.md'));
    const result = reconcileProjectSources(a.root, { channel: 'git-restore' });
    expect(result).not.toHaveProperty('error');
    expect(result).toMatchObject({ failures: [] });
    expect(latestSourceObservation(a.identity)).toMatchObject({
      ref: beforeA.ref,
      channel: 'git-restore',
      present: false,
    });
    expect(latestSourceObservation(b.identity)).toEqual(beforeB);
    expect(fs.readFileSync(path.join(b.root, 'chapters/001.md'), 'utf8')).toBe(
      'actual saved chapter',
    );
  });
  it('preserves reopen behavior, and a replacement work never inherits an earlier work tombstone', () => {
    const a = fixture(),
      before = latestSourceObservation(a.identity)!;
    fs.unlinkSync(path.join(a.root, 'chapters/001.md'));
    // task2（2026-10-22 channel fix，auditor4）：普通重开对账也如实记录**锚定**缺席（离线删除
    // 在 watcher 观察面外，重开是合同承诺的兜底对账面）——锚定既有 ref（work/registry 不变）。
    reconcileProjectSources(a.root);
    expect(latestSourceObservation(a.identity)).toMatchObject({
      ref: before.ref,
      channel: 'reopen-reconcile',
      present: false,
    });
    const replacement = createEmptyProjectDocument('Replacement', 'novel');
    saveProject(a.root, replacement);
    expect(reconcileProjectSources(a.root, { channel: 'git-restore' })).toMatchObject({
      failures: [],
    });
    expect(
      latestSourceObservation({
        ...a.identity,
        work: { ...a.identity.work, workId: replacement.meta.id },
      }),
    ).toBeUndefined();
    // 替换 work 不继承旧 work 的 tombstone：替换后旧身份不可解析，不再为旧 identity 落新行
    //（最新观察仍停在那条 reopen-reconcile 锚定缺席上）。
    expect(latestSourceObservation(a.identity)).toMatchObject({
      ref: before.ref,
      channel: 'reopen-reconcile',
      present: false,
    });
  });
  it('an actual non-directory ancestor is a read failure, never a synthetic missing chapter fact', () => {
    const a = fixture(),
      before = latestSourceObservation(a.identity)!;
    const chapters = path.join(a.root, 'chapters'),
      moved = path.join(a.root, 'retained-chapters');
    for (const target of [chapters, moved]) {
      const relative = path.relative(a.root, path.resolve(target));
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
        throw new Error('Unsafe fixture move');
    }
    fs.renameSync(chapters, moved); // Retained within the verified owned fixture; no recursive deletion.
    fs.writeFileSync(chapters, 'ancestor is a file');
    const result = reconcileProjectSources(a.root, { channel: 'git-restore' });
    expect(result).not.toHaveProperty('error');
    if ('error' in result) throw new Error(result.error);
    expect(result.failures).toContain('chapter:001: read-failed');
    expect(latestSourceObservation(a.identity)).toEqual(before);
  });
  it('keeps the existing source clock and limits absent observations to delete, restore, and reopen-reconcile channels', () => {
    const a = fixture(),
      ref = latestSourceObservation(a.identity)!.ref;
    for (const channel of SOURCE_OBSERVATION_CHANNELS) {
      const actual = sourceObservationSchema.safeParse({
        ref,
        channel,
        present: false,
        observedAtMs: 1,
      });
      // task2（2026-10-22 channel fix，auditor4）：reopen-reconcile 加入锚定缺席渠道集。
      expect(actual.success, channel).toBe(
        channel === 'delete' || channel === 'git-restore' || channel === 'reopen-reconcile',
      );
    }
    expect(
      sourceObservationSchema.safeParse({
        ref: { ...ref, revision: undefined, clock: undefined },
        channel: 'git-restore',
        present: false,
        observedAtMs: 1,
      }).success,
    ).toBe(false);
  });
});
