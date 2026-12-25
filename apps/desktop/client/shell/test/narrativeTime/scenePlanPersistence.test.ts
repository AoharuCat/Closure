import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createEmptyProjectDocument,
  loadProject,
  saveProject,
  subscribeProjectSaved,
} from '../../main/sync';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  changeScenePlans,
  readScenePlans,
  syncLegacySceneGraph,
} from '../../main/narrativeTime/scenePlanService';
import {
  authorCarrier,
  authorGraph,
} from '../../../../../../packages/shared-contracts/tests/narrative-time/author-fixtures';
import { compileCalendar } from '../../../../../../packages/shared-contracts/src/contracts/narrative-time/calendar';
import { gregorianCalendar } from '../../../../../../packages/shared-contracts/src/contracts/narrative-time/calendar-definition';
import {
  fromEngineCalendar,
  toEngineCalendar,
} from '../../../../../../packages/shared-contracts/src/contracts/narrative-time/scene-plan';
import type {
  AuthorCalendarMigration,
  AuthorCalendarMigrationReceipt,
} from '../../../../../../packages/shared-contracts/src/contracts/narrative-time/scene-plan-operations';
import {
  sameSourceIdentity,
  sameSourceRevision,
  scenePlanChangeRequestSchema,
  type SourceRef,
} from '@closure/shared-contracts';

const controls = vi.hoisted(() => ({
  failRename: false,
  failReceipt: false,
  effectsStarted: 0,
  receipts: 0,
  mutations: [] as unknown[],
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.HOME, getVersion: () => '0.0.0', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: (
      from: Parameters<typeof actual.renameSync>[0],
      to: Parameters<typeof actual.renameSync>[1],
    ) => {
      if (controls.failRename && String(to).endsWith('project.yaml'))
        throw Object.assign(new Error('retained fixture rename busy'), { code: 'EBUSY' });
      return actual.renameSync(from, to);
    },
    // Keep the atomic writer's failed temporary image as evidence; no fixture cleanup.
    rmSync: () => {
      throw new Error('Fixture deletion is disabled');
    },
  };
});
vi.mock('../../main/runtime/nativeChapterSourceReceipt', { spy: true });
import {
  assertNativeChapterSourceCurrent,
  nativeChapterSourceMutationSchema,
} from '../../main/runtime/nativeChapterSourceReceipt';
vi.mocked(assertNativeChapterSourceCurrent).mockImplementation(
  async () =>
    ({
      markEffectStarted: () => {
        controls.effectsStarted++;
      },
      recordSourceMutation: async (mutation: unknown) => {
        controls.receipts++;
        controls.mutations.push(nativeChapterSourceMutationSchema.parse(mutation));
        if (controls.failReceipt) throw new Error('receipt unavailable');
      },
    }) as never,
);

const roots: string[] = [];
afterEach(() => {
  controls.failRename = false;
  controls.failReceipt = false;
});
afterAll(() => {
  closeDb();
  expect(roots.length).toBeGreaterThan(0);
});
const host = () => ({ source: 'user' as const, assertCurrent: async () => {} });
function fixture(withPlans = false) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'author-plan-'));
  roots.push(root);
  allowPath(root);
  const document = createEmptyProjectDocument('时间计划', 'novel');
  document.scene_graph = authorGraph(document.meta.id);
  if (!withPlans) {
    delete document.scene_graph.narrativeTime;
    for (const node of document.scene_graph.nodes) delete node.timePlanRef;
  }
  saveProject(root, document);
  ensureProject({ name: document.meta.name, type: 'novel', localFingerprint: root, path: root });
  return { root, file: path.join(root, 'project.yaml'), workId: document.meta.id };
}
async function basis(root: string): Promise<SourceRef> {
  const result = await readScenePlans(root);
  if (!result.ok) throw new Error(result.message);
  return result.source;
}
async function replacement(root: string, workId: string) {
  return {
    expectedSource: await basis(root),
    operation: {
      kind: 'replace' as const,
      next: authorCarrier(workId),
      bindings: [{ sceneId: 'scene', planId: 'point' }],
    },
  };
}
async function migration(root: string): Promise<{
  expectedSource: SourceRef;
  operation: { kind: 'migrate-calendar'; migration: AuthorCalendarMigration };
}> {
  const current = loadProject(root)!.scene_graph!.narrativeTime!;
  const target = structuredClone(current.calendars[0]);
  target.revision = '2';
  return {
    expectedSource: await basis(root),
    operation: {
      kind: 'migrate-calendar' as const,
      migration: {
        migrationId: 'calendar-edit',
        baseRevision: current.revision,
        nextRevision: 'plans-2',
        from: { calendarId: target.calendarId, revision: '1' },
        to: target,
        choices: current.anchors.map((anchor) => ({
          anchorId: anchor.anchorId,
          nextRevision: '2',
          mode: 'preserve-coordinate' as const,
        })),
      },
    },
  };
}
describe('source-backed scene author plan persistence', () => {
  it('refuses a different registered work identity even with identical expected revision and bytes', async () => {
    const a = fixture();
    const b = fixture();
    const request = await replacement(a.root, a.workId);
    const current = structuredClone(request.expectedSource);
    request.expectedSource.work = structuredClone((await basis(b.root)).work);
    expect(scenePlanChangeRequestSchema.safeParse(request).success).toBe(true);
    expect(sameSourceRevision(request.expectedSource, current)).toBe(true);
    expect(sameSourceIdentity(request.expectedSource, current)).toBe(false);
    const bytes = readFileSync(a.file);
    const document = loadProject(a.root);
    const beforeEffects = { started: controls.effectsStarted, receipts: controls.receipts };
    let saved = 0;
    const unsubscribe = subscribeProjectSaved((p) => {
      if (p === a.root) saved++;
    });
    try {
      for (const mode of ['preview', 'commit'] as const) {
        expect(await changeScenePlans(a.root, request, mode, host())).toMatchObject({
          ok: false,
          code: 'conflict',
          effect: 'none',
        });
        expect(readFileSync(a.file)).toEqual(bytes);
        expect(await basis(a.root)).toEqual(current);
        expect(loadProject(a.root)).toEqual(document);
        expect(saved).toBe(0);
        expect({ started: controls.effectsStarted, receipts: controls.receipts }).toEqual(
          beforeEffects,
        );
      }
      request.expectedSource = current;
      expect(await changeScenePlans(a.root, request, 'preview', host())).toMatchObject({
        ok: true,
        status: 'preview',
      });
      expect(await changeScenePlans(a.root, request, 'commit', host())).toMatchObject({
        ok: true,
        status: 'committed',
      });
      expect(saved).toBe(1);
    } finally {
      unsubscribe();
    }
  });

  it('leaves absent old fields and unknown legacy times unchanged on read and unrelated save', async () => {
    const { root, file } = fixture();
    const before = readFileSync(file);
    const result = await readScenePlans(root);
    expect(result).toMatchObject({
      ok: true,
      scenes: [
        { sceneId: 'fork', timeStatus: 'unknown' },
        { sceneId: 'scene', storyTime: 9, timeStatus: 'unknown' },
      ],
    });
    expect(readFileSync(file)).toEqual(before);
    const loaded = loadProject(root)!;
    loaded.meta.name = '仅改名字';
    saveProject(root, loaded);
    const reopened = loadProject(root)!;
    expect(reopened.scene_graph).not.toHaveProperty('narrativeTime');
    expect(reopened.scene_graph!.nodes[1]).not.toHaveProperty('timePlanRef');
    expect(reopened.scene_graph!.nodes[1]).toMatchObject({
      storyTime: 9,
      storyTimeLabel: '第三天夜晚',
      presentationOrder: { chapter: 5, pos: 2 },
    });
  });
  it('refuses a foreign portable work carrier during an ordinary project save before replacing bytes', () => {
    const { root, file } = fixture(true);
    const before = readFileSync(file);
    const document = loadProject(root)!;
    document.scene_graph = authorGraph('different-portable-work');
    expect(() => saveProject(root, document)).toThrow();
    expect(readFileSync(file)).toEqual(before);
  });
  it('previews without effects, then persists exact strings/raw/relative/uncertain/calendar rules through real YAML and a later metadata save', async () => {
    const { root, file, workId } = fixture();
    const request = await replacement(root, workId);
    request.operation.next.anchors[2].original.text = '未知日期，保留原话';
    request.operation.next.calendars.push(
      fromEngineCalendar(
        gregorianCalendar({ projectId: workId, domainId: 'earth', revision: '1' }),
      ),
    );
    // A large exact coordinate in an uncalendared domain stays a decimal string.
    request.operation.next.anchors.push({
      ...structuredClone(request.operation.next.anchors[0]),
      anchorId: 'large',
      calendar: undefined,
      value: { kind: 'exact', tick: '123456789012345678901234567890', quantum: '1' },
    });
    const before = readFileSync(file);
    const originalRequest = structuredClone(request);
    let saved = 0;
    const unsubscribe = subscribeProjectSaved((p) => {
      if (p === root) saved++;
    });
    try {
      expect(await changeScenePlans(root, request, 'preview', host())).toMatchObject({
        ok: true,
        status: 'preview',
      });
      expect(readFileSync(file)).toEqual(before);
      expect(saved).toBe(0);
      const result = await changeScenePlans(root, request, 'commit', host());
      expect(result).toMatchObject({ ok: true, status: 'committed' });
      expect(saved).toBe(1);
      expect(controls.mutations.at(-1)).toMatchObject({
        targets: expect.arrayContaining([
          {
            kind: 'project-document',
            before: expect.objectContaining({ sha256: request.expectedSource.contentHash }),
            after: expect.objectContaining({ sha256: (await basis(root)).contentHash }),
          },
          {
            kind: 'creative-field',
            field: 'scene_graph',
            before: expect.objectContaining({ fieldVersion: 0 }),
            after: expect.objectContaining({ fieldVersion: 1 }),
          },
        ]),
      });
      expect(request).toEqual(originalRequest);
      const reopened = loadProject(root)!;
      reopened.meta.name = '无关编辑';
      saveProject(root, reopened);
      const final = loadProject(root)!.scene_graph!;
      expect(final.narrativeTime).toEqual(request.operation.next);
      expect(final.narrativeTime!.calendars[0]).toMatchObject({
        week: { length: 5 },
        eras: expect.any(Array),
        units: expect.any(Array),
      });
      expect(final.narrativeTime!.anchors[4].value).toMatchObject({
        tick: '123456789012345678901234567890',
      });
      const compiled = compileCalendar(toEngineCalendar(final.narrativeTime!.calendars[0]));
      expect(compiled.ok).toBe(true);
      if (compiled.ok)
        expect(
          compiled.value.toTick({ year: '0', segmentId: 'turn', day: 1, subday: '321' }),
        ).toEqual({ ok: true, value: '7321' });
      const gregorian = compileCalendar(toEngineCalendar(final.narrativeTime!.calendars[1]));
      if (!gregorian.ok) throw new Error(gregorian.message);
      expect(
        gregorian.value.toTick({ year: '2000', segmentId: '2', day: 29, subday: '0' }).ok,
      ).toBe(true);
      expect(
        gregorian.value.toTick({ year: '1900', segmentId: '2', day: 29, subday: '0' }).ok,
      ).toBe(false);
    } finally {
      unsubscribe();
    }
  });
  it('does not write an equivalent operation or mutate its draft', async () => {
    const { root, file, workId } = fixture(true);
    const request = await replacement(root, workId);
    const before = readFileSync(file);
    const starts = controls.effectsStarted;
    expect(await changeScenePlans(root, request, 'commit', host())).toMatchObject({
      ok: true,
      status: 'unchanged',
    });
    expect(readFileSync(file)).toEqual(before);
    expect(controls.effectsStarted).toBe(starts);
  });
  it('rejects stale revisions and same-version different bytes under the real source observer', async () => {
    for (const bump of [false, true]) {
      const { root, file, workId } = fixture();
      const request = await replacement(root, workId);
      const document = loadProject(root)!;
      document.meta.name = '外改';
      if (bump) document.meta.version++;
      saveProject(root, document);
      const changed = readFileSync(file);
      expect(await changeScenePlans(root, request, 'commit', host())).toMatchObject({
        ok: false,
        code: 'conflict',
        effect: 'none',
      });
      expect(readFileSync(file)).toEqual(changed);
    }
  });
  it('rejects cross-work request, wrong portable owner, and unproved content hashes without effects', async () => {
    const a = fixture();
    const b = fixture();
    const request = await replacement(a.root, a.workId);
    const bytes = readFileSync(b.file);
    expect(await changeScenePlans(b.root, request, 'commit', host())).toMatchObject({
      ok: false,
      code: 'conflict',
    });
    request.expectedSource = await basis(b.root);
    expect(await changeScenePlans(b.root, request, 'commit', host())).toMatchObject({
      ok: false,
      code: 'wrong-work',
    });
    delete request.expectedSource.contentHash;
    expect(await changeScenePlans(b.root, request, 'commit', host())).toMatchObject({
      ok: false,
      code: 'invalid-input',
    });
    expect(readFileSync(b.file)).toEqual(bytes);
  });
  it('keeps bytes and input on locked, cancelled, late scope, and invalid binding rejection', async () => {
    const { root, file, workId } = fixture();
    const request = await replacement(root, workId);
    const before = readFileSync(file);
    const controller = new AbortController();
    controller.abort();
    expect(
      await changeScenePlans(root, request, 'commit', { ...host(), signal: controller.signal }),
    ).toMatchObject({ ok: false, code: 'cancelled' });
    let checks = 0;
    expect(
      await changeScenePlans(root, request, 'commit', {
        ...host(),
        assertCurrent: async () => {
          if (++checks === 2) throw new Error('scope changed');
        },
      }),
    ).toMatchObject({ ok: false, effect: 'none' });
    const invalid = structuredClone(request);
    invalid.operation.bindings[0].sceneId = 'missing';
    expect(await changeScenePlans(root, invalid, 'commit', host())).toMatchObject({
      ok: false,
      code: 'invalid-input',
    });
    expect(readFileSync(file)).toEqual(before);
    expect(request.operation.bindings[0].sceneId).toBe('scene');
    const locked = loadProject(root)!;
    locked.field_metadata = {
      scene_graph: { version: 1, source: 'user', locked: true, dependsOn: [], stale: false },
    };
    saveProject(root, locked);
    request.expectedSource = await basis(root);
    const lockedBytes = readFileSync(file);
    expect(await changeScenePlans(root, request, 'commit', host())).toMatchObject({
      ok: false,
      code: 'locked',
    });
    expect(readFileSync(file)).toEqual(lockedBytes);
  });
  it('serializes actual competing commits and reads the graph only after the queued writer', async () => {
    const { root, file, workId } = fixture();
    const request = await replacement(root, workId);
    const results = await Promise.all([
      changeScenePlans(root, request, 'commit', host()),
      changeScenePlans(root, request, 'commit', host()),
    ]);
    expect(results[0]).toMatchObject({ ok: true, status: 'committed' });
    expect(results[1]).toMatchObject({ ok: false, code: 'conflict' });
    const next = await migration(root);
    let release!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writer = withProjectLock(root, async () => {
      entered();
      await gate;
      const doc = loadProject(root)!;
      doc.meta.name = 'queued writer';
      saveProject(root, doc);
    });
    await enteredPromise;
    const pending = changeScenePlans(root, next, 'commit', host());
    release();
    await writer;
    const afterWriter = readFileSync(file);
    expect(await pending).toMatchObject({ ok: false, code: 'conflict' });
    expect(readFileSync(file)).toEqual(afterWriter);
  });
  it('observes cancellation after a queued admission resumes', async () => {
    const { root, file, workId } = fixture();
    const request = await replacement(root, workId);
    const before = readFileSync(file);
    const abort = new AbortController();
    let release!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writer = withProjectLock(root, async () => {
      entered();
      await gate;
    });
    await enteredPromise;
    const pending = changeScenePlans(root, request, 'commit', { ...host(), signal: abort.signal });
    abort.abort();
    release();
    await writer;
    expect(await pending).toMatchObject({ ok: false, code: 'cancelled' });
    expect(readFileSync(file)).toEqual(before);
  });
  it('preserves bytes and draft through real atomic rename failure and retries from the same source', async () => {
    const { root, file, workId } = fixture();
    const request = await replacement(root, workId);
    const before = readFileSync(file);
    const original = structuredClone(request);
    let saves = 0;
    const unsubscribe = subscribeProjectSaved((p) => {
      if (p === root) saves++;
    });
    try {
      controls.failRename = true;
      expect(await changeScenePlans(root, request, 'commit', host())).toMatchObject({
        ok: false,
        effect: 'none',
      });
      expect(readFileSync(file)).toEqual(before);
      expect(request).toEqual(original);
      expect(saves).toBe(0);
      controls.failRename = false;
      expect(await changeScenePlans(root, request, 'commit', host())).toMatchObject({
        ok: true,
        status: 'committed',
      });
      expect(saves).toBe(1);
    } finally {
      unsubscribe();
    }
  });
  it('retains old rules and rolls back a stored migration after reopen using the real matching carrier', async () => {
    const { root } = fixture(true);
    const before = loadProject(root)!.scene_graph!.narrativeTime!;
    const result = await changeScenePlans(root, await migration(root), 'commit', host());
    expect(result).toMatchObject({ ok: true, status: 'committed' });
    if (!result.ok || !('receipt' in result) || !result.receipt)
      throw new Error('Missing migration receipt');
    const retainedPath = path.join(root, 'retained-migration-receipt.json');
    writeFileSync(retainedPath, JSON.stringify(result.receipt), 'utf8');
    closeDb(); // Reopen the real registry and YAML; the receipt is a retained input, not another authority.
    const retained = JSON.parse(
      readFileSync(retainedPath, 'utf8'),
    ) as AuthorCalendarMigrationReceipt;
    expect(loadProject(root)!.scene_graph!.narrativeTime!.calendars).toHaveLength(2);
    const request = {
      expectedSource: await basis(root),
      operation: { kind: 'rollback-calendar', receipt: retained },
    };
    expect(await changeScenePlans(root, request, 'commit', host())).toMatchObject({
      ok: true,
      status: 'committed',
    });
    expect(loadProject(root)!.scene_graph!.narrativeTime).toEqual(before);
  });
  it('rejects ambiguous rule migration and mismatching rollback content without touching plans', async () => {
    const { root, file } = fixture(true);
    const request = await migration(root);
    request.operation.migration.to.segments.reverse();
    request.operation.migration.choices = request.operation.migration.choices.map((choice) => ({
      ...choice,
      mode: 'preserve-date',
    }));
    const before = readFileSync(file);
    expect(await changeScenePlans(root, request, 'commit', host())).toMatchObject({
      ok: false,
      code: 'ambiguous',
    });
    expect(readFileSync(file)).toEqual(before);
    const success = await changeScenePlans(root, await migration(root), 'commit', host());
    if (!success.ok || !('receipt' in success) || !success.receipt)
      throw new Error('Missing migration receipt');
    const doc = loadProject(root)!;
    doc.scene_graph!.narrativeTime!.plans[0].original.text = 'same revision, new text';
    saveProject(root, doc);
    const changed = readFileSync(file);
    expect(
      await changeScenePlans(
        root,
        {
          expectedSource: await basis(root),
          operation: { kind: 'rollback-calendar', receipt: success.receipt },
        },
        'commit',
        host(),
      ),
    ).toMatchObject({ ok: false, code: 'conflict' });
    expect(readFileSync(file)).toEqual(changed);
  });
  it('does not report a post-save native receipt failure as an unperformed write', async () => {
    const { root, file, workId } = fixture();
    const request = await replacement(root, workId);
    const before = readFileSync(file);
    controls.failReceipt = true;
    expect(await changeScenePlans(root, request, 'commit', host())).toMatchObject({
      ok: false,
      effect: 'unknown',
    });
    expect(readFileSync(file)).not.toEqual(before);
    expect(loadProject(root)!.scene_graph!.narrativeTime).toEqual(request.operation.next);
  });
  it('a landed legacy write is not retracted into a false failure by post-commit scope drift', async () => {
    const { root } = fixture();
    const incoming = loadProject(root)!.scene_graph!;
    incoming.nodes[0].title = '落地后范围漂移';
    let scopeValid = true;
    const drifting = {
      source: 'user' as const,
      assertCurrent: async () => {
        if (!scopeValid) throw new Error('scene-plan: project-identity-changed');
      },
    };
    // The durable write lands inside commit(); invalidate the scope exactly then — the
    // already-landed write must resolve as performed, not surface a save failure.
    const unsubscribe = subscribeProjectSaved(() => {
      scopeValid = false;
    });
    try {
      await expect(syncLegacySceneGraph(root, incoming, drifting)).resolves.toBeUndefined();
    } finally {
      unsubscribe();
    }
    expect(loadProject(root)!.scene_graph!.nodes[0].title).toBe('落地后范围漂移');
  });
  it('refuses corrupt project input without invoking quarantine or bootstrap writes', async () => {
    const { root, file, workId } = fixture();
    const request = await replacement(root, workId);
    writeFileSync(file, 'meta: [not a project', 'utf8');
    const corrupt = readFileSync(file);
    expect(await changeScenePlans(root, request, 'commit', host())).toMatchObject({
      ok: false,
      effect: 'none',
    });
    expect(readFileSync(file)).toEqual(corrupt);
  });
  it('refuses calendar migration when no author carrier exists', async () => {
    const { root, file } = fixture();
    const before = readFileSync(file);
    const calendar = fromEngineCalendar(
      gregorianCalendar({ projectId: 'novel-a', domainId: 'earth', revision: '1' }),
    );
    const result = await changeScenePlans(
      root,
      {
        expectedSource: await basis(root),
        operation: {
          kind: 'migrate-calendar',
          migration: {
            migrationId: 'm',
            baseRevision: '1',
            nextRevision: '2',
            from: { calendarId: calendar.calendarId, revision: '1' },
            to: calendar,
            choices: [],
          },
        },
      },
      'commit',
      host(),
    );
    expect(result).toMatchObject({ ok: false, code: 'absent', effect: 'none' });
    expect(readFileSync(file)).toEqual(before);
  });
  it('refuses a replacement that drops a plan a scene still references', async () => {
    const { root, file, workId } = fixture(true);
    const before = readFileSync(file);
    const request = await replacement(root, workId);
    request.operation.next.plans = request.operation.next.plans.filter(
      (plan) => plan.planId !== 'point',
    );
    request.operation.next.revision = 'plans-2';
    expect(await changeScenePlans(root, request, 'commit', host())).toMatchObject({
      ok: false,
      code: 'invalid-input',
    });
    expect(readFileSync(file)).toEqual(before);
  });
});
