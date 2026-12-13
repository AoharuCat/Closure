import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  PiNativeChapterSourceReceipt,
  PiNativeChapterSourceMutationReceipt,
} from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(() => {
  const fixtureFs = process.getBuiltinModule('node:fs');
  const fixturePath = process.getBuiltinModule('node:path');
  const temp = process.env.TEMP ?? process.env.TMP;
  if (!temp || !fixturePath.isAbsolute(temp))
    throw new Error('private temp fixture parent unavailable');
  const root =
    process.env.CLOSURE_CHAPTER_SOURCE_FIXTURE_ROOT ??
    fixtureFs.mkdtempSync(fixturePath.join(temp, 'chapter-source-'));
  if (!root || !/^(?:[A-Za-z]:[\\/]|\/)/.test(root))
    throw new Error('private chapter source fixture root must be declared');
  return root;
});
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const redirected = { ...actual, homedir: () => TEST_HOME };
  return { ...redirected, default: redirected };
});
vi.mock('electron', () => ({ app: { getPath: () => TEST_HOME, isPackaged: false } }));

import {
  acceptChapterCandidate,
  createEmptyProjectDocument,
  loadProject,
  loadChapterMarkdown,
  saveProject,
} from '../../main/sync';
import { closeDb } from '../../main/db/index';
import { isProjectLockHeld, withProjectLock } from '../../main/fs/projectWriteLock';
import {
  assertNativeChapterSourceReceiptsCurrent,
  createNativeChapterSourceValidator,
  nativeChapterCandidateMutation,
  nativeChapterCreativeMutation,
  observeNativeChapterCreativeSource,
  readNativeChapterProjectDocument,
  type NativeChapterSourceBasis,
  type NativeChapterSourceMutation,
} from '../../main/runtime/nativeChapterSourceReceipt';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
beforeAll(() => mkdirSync(TEST_HOME, { recursive: true }));
afterAll(closeDb);
function prepare(premise = 'original') {
  const projectPath = mkdtempSync(path.join(TEST_HOME, 'validator-'));
  const project = {
    meta: { version: 1, theme: 'theme' },
    world_setting: { premise },
    field_metadata: { world_setting: { version: 1, locked: false } },
  };
  writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(project));
  const basis: NativeChapterSourceBasis = {
    version: 1,
    project,
    style: { state: 'absent' },
    world: { state: 'absent' },
    priorChapters: [],
  };
  const operation = { projectPath, sessionId: 'exact-local', originalRequestId: 'exact-local#1' };
  const receipts: PiNativeChapterSourceReceipt[] = [];
  const readReceipts = vi.fn(
    async (input: { expectedSourceRevisions: Readonly<Record<string, string>> }) => {
      expect(input.expectedSourceRevisions.native_chapter_source_basis).toBeDefined();
      expect(input.expectedSourceRevisions.native_chapter_source_basis_sha256).toHaveLength(64);
      return receipts;
    },
  );
  const receipt = (
    mutation: NativeChapterSourceMutation,
    key: string,
  ): PiNativeChapterSourceMutationReceipt => ({
    kind: 'native-chapter-source-mutation',
    version: 1,
    operation,
    occurrenceKey: key,
    toolId: 'story_sync_apply',
    paramsHash: 'a'.repeat(64),
    manifestRevision: 'frozen',
    mutation,
  });
  return { projectPath, project, basis, operation, receipts, readReceipts, receipt };
}

describe('main original chapter source validator', () => {
  it('permits unconsumed meta bumps and cold reconstructs out-of-order confirmed own transitions from the original basis', async () => {
    const fixture = prepare();
    const first = await createNativeChapterSourceValidator({
      projectPath: fixture.projectPath,
      basis: fixture.basis,
      readReceipts: fixture.readReceipts,
    });
    await first.validateSource();
    const before = observeNativeChapterCreativeSource(fixture.project, 'world_setting');
    const middle = structuredClone(fixture.project);
    middle.world_setting.premise = 'own-middle';
    middle.field_metadata.world_setting.version++;
    const one = {
      version: 1 as const,
      targets: [nativeChapterCreativeMutation('world_setting', before, middle)],
    };
    const after = structuredClone(middle);
    after.world_setting.premise = 'own-post';
    after.field_metadata.world_setting.version++;
    const two = {
      version: 1 as const,
      targets: [
        nativeChapterCreativeMutation(
          'world_setting',
          observeNativeChapterCreativeSource(middle, 'world_setting'),
          after,
        ),
      ],
    };
    after.meta.version = 99;
    writeFileSync(path.join(fixture.projectPath, 'project.yaml'), JSON.stringify(after));
    fixture.receipts.push(fixture.receipt(two, 'second'), fixture.receipt(one, 'first'));
    const cold = await createNativeChapterSourceValidator({
      projectPath: fixture.projectPath,
      basis: fixture.basis,
      readReceipts: fixture.readReceipts,
    });
    expect(cold.sourceRevisions).toEqual(first.sourceRevisions);
    cold.bindOperation(fixture.operation);
    await cold.validateSource();
    expect(fixture.readReceipts).toHaveBeenCalledOnce();
  });

  it('refuses external changes, ambiguous before/post branches, and native original-basis mismatch before successor I/O', async () => {
    const fixture = prepare();
    const guard = await createNativeChapterSourceValidator({
      projectPath: fixture.projectPath,
      basis: fixture.basis,
      readReceipts: fixture.readReceipts,
    });
    guard.bindOperation(fixture.operation);
    const before = observeNativeChapterCreativeSource(fixture.project, 'world_setting');
    const afterA = structuredClone(fixture.project);
    afterA.world_setting.premise = 'own-a';
    afterA.field_metadata.world_setting.version++;
    const afterB = structuredClone(afterA);
    afterB.world_setting.premise = 'own-b';
    fixture.receipts.push(
      fixture.receipt(
        { version: 1, targets: [nativeChapterCreativeMutation('world_setting', before, afterA)] },
        'a',
      ),
      fixture.receipt(
        { version: 1, targets: [nativeChapterCreativeMutation('world_setting', before, afterB)] },
        'b',
      ),
    );
    let successorCalls = 0;
    const successor = async () => {
      await guard.validateSource();
      successorCalls++;
    };
    await expect(successor()).rejects.toThrow('native-chapter-source-transition-ambiguous');
    expect(successorCalls).toBe(0);
    fixture.receipts.splice(0);
    writeFileSync(path.join(fixture.projectPath, 'project.yaml'), JSON.stringify(afterA));
    await expect(successor()).rejects.toThrow('native-chapter-source-project-drift');
    fixture.readReceipts.mockRejectedValueOnce(new Error('native-original-source-basis-mismatch'));
    await expect(successor()).rejects.toThrow('native-original-source-basis-mismatch');
    expect(successorCalls).toBe(0);
  });

  it('guards style presence and actual consumed chapter bytes without recapturing either', async () => {
    const fixture = prepare();
    mkdirSync(path.join(fixture.projectPath, 'chapters'));
    const body = Buffer.from('original chapter');
    writeFileSync(path.join(fixture.projectPath, 'chapters/prior.md'), body);
    const basis = {
      ...fixture.basis,
      priorChapters: [
        { chapterId: 'prior', relativePath: 'chapters/prior.md', sha256: hash(body) },
      ],
    };
    const guard = await createNativeChapterSourceValidator({
      projectPath: fixture.projectPath,
      basis,
      readReceipts: fixture.readReceipts,
    });
    await guard.validateSource();
    writeFileSync(path.join(fixture.projectPath, 'chapters/prior.md'), 'external change');
    await expect(guard.validateSource()).rejects.toThrow(
      'native-chapter-source-prior-chapter-drift',
    );
    writeFileSync(path.join(fixture.projectPath, 'chapters/prior.md'), body);
    mkdirSync(path.join(fixture.projectPath, 'settings'));
    writeFileSync(path.join(fixture.projectPath, 'settings/style.md'), 'new external style');
    await expect(guard.validateSource()).rejects.toThrow('native-chapter-source-style-drift');
  });

  it('rejects invalid UTF-8 even when replacement decoding would reproduce the original valid YAML value', async () => {
    const fixture = prepare('\uFFFD');
    const guard = await createNativeChapterSourceValidator({
      projectPath: fixture.projectPath,
      basis: fixture.basis,
      readReceipts: fixture.readReceipts,
    });
    await guard.validateSource();
    const bytes = readFileSync(path.join(fixture.projectPath, 'project.yaml'));
    const index = bytes.indexOf(Buffer.from('\uFFFD'));
    expect(index).toBeGreaterThan(0);
    writeFileSync(
      path.join(fixture.projectPath, 'project.yaml'),
      Buffer.concat([bytes.subarray(0, index), Buffer.from([0xff]), bytes.subarray(index + 3)]),
    );
    let successorCalls = 0;
    await expect(
      (async () => {
        await guard.validateSource();
        successorCalls++;
      })(),
    ).rejects.toThrow('native-chapter-source-project-unreadable');
    expect(successorCalls).toBe(0);
  });

  it('captures the real accepted body/novel metadata write inside the existing lock and lawfully advances only its exact receipt', async () => {
    const fixture = prepare();
    const empty = createEmptyProjectDocument('Native candidate');
    saveProject(fixture.projectPath, {
      ...empty,
      novel: {
        chapters: [
          {
            id: 'chapter-one',
            title: 'Old',
            sort_order: 0,
            sections: [
              { id: 'section-one', sort_order: 0, content_file: 'chapters/chapter-one.md' },
            ],
            status: 'generating',
          },
        ],
      },
    });
    const basis = {
      ...fixture.basis,
      project: readNativeChapterProjectDocument(fixture.projectPath),
    };
    const guard = await createNativeChapterSourceValidator({
      projectPath: fixture.projectPath,
      basis,
      readReceipts: fixture.readReceipts,
    });
    await guard.validateSource();
    guard.bindOperation(fixture.operation);
    const transition = await withProjectLock(fixture.projectPath, () =>
      acceptChapterCandidate(
        fixture.projectPath,
        'chapter-one',
        'run-one',
        { content: 'New accepted body.', title: 'Accepted' },
        undefined,
        true,
      ),
    );
    expect(transition).toBeDefined();
    expect(transition!.before.fileBytes).toBeNull();
    const mutation = nativeChapterCandidateMutation(transition!);
    fixture.receipts.push({
      ...fixture.receipt(mutation, 'accept'),
      toolId: 'accept_chapter_candidate',
    });
    await guard.validateSource();
    const body = readFileSync(path.join(fixture.projectPath, 'chapters/chapter-one.md'));
    expect(body.toString('utf8')).toBe('New accepted body.');
    writeFileSync(path.join(fixture.projectPath, 'chapters/chapter-one.md'), 'external late edit');
    await expect(guard.validateSource()).rejects.toThrow(
      'native-chapter-source-prior-chapter-drift',
    );
  });

  it('rechecks source after waiting for the actual writer lock and does not recursively acquire an already-held lock', async () => {
    const fixture = prepare();
    const guard = await createNativeChapterSourceValidator({
      projectPath: fixture.projectPath,
      basis: fixture.basis,
      readReceipts: fixture.readReceipts,
    });
    await withProjectLock(fixture.projectPath, async () => {
      expect(isProjectLockHeld(fixture.projectPath)).toBe(true);
      await guard.validateSource();
    });
    let release: () => void = () => {};
    let entered: () => void = () => {};
    const holding = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocker = withProjectLock(fixture.projectPath, async () => {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await holding;
    let writes = 0;
    const writer = withProjectLock(fixture.projectPath, async () => {
      await guard.validateSource();
      writes++;
    });
    const changed = structuredClone(fixture.project);
    changed.world_setting.premise = 'external during wait';
    writeFileSync(path.join(fixture.projectPath, 'project.yaml'), JSON.stringify(changed));
    release();
    await blocker;
    await expect(writer).rejects.toThrow('native-chapter-source-project-drift');
    expect(writes).toBe(0);
    expect(isProjectLockHeld(fixture.projectPath)).toBe(false);
  });

  it('expires inherited ownership after the awaited lock operation settles', async () => {
    const fixture = prepare();
    let release: () => void = () => {};
    let detached: Promise<boolean> = Promise.resolve(true);
    await withProjectLock(fixture.projectPath, () => {
      expect(isProjectLockHeld(fixture.projectPath)).toBe(true);
      detached = (async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return isProjectLockHeld(fixture.projectPath);
      })();
    });
    release();
    expect(await detached).toBe(false);
  });

  it('freezes only a qualified actual dynamic read and refuses changed bytes or unbridged repeated reads', async () => {
    const fixture = prepare();
    mkdirSync(path.join(fixture.projectPath, 'chapters'));
    const bytes = Buffer.from('delivered chapter');
    writeFileSync(path.join(fixture.projectPath, 'chapters/dynamic.md'), bytes);
    const output = 'delivered chapter';
    const observed: PiNativeChapterSourceReceipt = {
      kind: 'native-chapter-source-read',
      version: 1,
      operation: fixture.operation,
      occurrenceKey: 'read',
      toolId: 'chapter_read',
      paramsHash: 'a'.repeat(64),
      manifestRevision: 'frozen',
      read: {
        version: 1,
        chapterId: 'dynamic',
        relativePath: 'chapters/dynamic.md',
        sha256: hash(bytes),
      },
      delivered: { sha256: hash(Buffer.from(output)), bytes: Buffer.byteLength(output) },
    };
    fixture.receipts.push(observed);
    const guard = await createNativeChapterSourceValidator({
      projectPath: fixture.projectPath,
      basis: fixture.basis,
      readReceipts: fixture.readReceipts,
    });
    guard.bindOperation(fixture.operation);
    await guard.validateSource();
    writeFileSync(path.join(fixture.projectPath, 'chapters/dynamic.md'), 'external later');
    await expect(guard.validateSource()).rejects.toThrow(
      'native-chapter-source-prior-chapter-drift',
    );
    fixture.receipts.push({
      ...observed,
      occurrenceKey: 'read-two',
      read: { ...observed.read, sha256: hash(Buffer.from('external later')) },
    });
    await expect(guard.validateSource()).rejects.toThrow(
      'native-chapter-source-read-baseline-ambiguous',
    );
  });

  it('observes the actual raw loader document before normalization and propagates observer failure', () => {
    const fixture = prepare();
    const empty = createEmptyProjectDocument('raw read');
    saveProject(fixture.projectPath, empty);
    const raw = JSON.parse(JSON.stringify(readNativeChapterProjectDocument(fixture.projectPath)));
    const observed = vi.fn();
    expect(loadProject(fixture.projectPath, observed)).not.toBeNull();
    expect(observed).toHaveBeenCalledOnce();
    expect(observed.mock.calls[0][0]).toEqual(raw);
    expect(() =>
      loadProject(fixture.projectPath, () => {
        throw new Error('observer-refused');
      }),
    ).toThrow('observer-refused');
    const absent = vi.fn();
    expect(loadProject(path.join(fixture.projectPath, 'absent'), absent)).toBeNull();
    expect(absent).not.toHaveBeenCalled();
    mkdirSync(path.join(fixture.projectPath, 'chapters'));
    const bytes = Buffer.from('\uFEFFchapter\r\ntext');
    writeFileSync(path.join(fixture.projectPath, 'chapters/read.md'), bytes);
    const body = vi.fn();
    expect(loadChapterMarkdown(fixture.projectPath, 'chapters/read.md', body)).toBe(
      'chapter\ntext',
    );
    expect(body.mock.calls[0][0].bytes).toEqual(bytes);
  });

  it('awaits body progress before metadata I/O and preserves body-only facts on progress failure', async () => {
    const fixture = prepare();
    const empty = createEmptyProjectDocument('hooked candidate');
    saveProject(fixture.projectPath, {
      ...empty,
      novel: {
        chapters: [
          {
            id: 'hooked',
            title: 'Old title',
            sort_order: 0,
            sections: [{ id: 'one', sort_order: 0, content_file: 'chapters/hooked.md' }],
            status: 'generating',
          },
        ],
      },
    });
    const before = readFileSync(path.join(fixture.projectPath, 'project.yaml'));
    let starts = 0;
    const progress: unknown[] = [];
    await expect(
      withProjectLock(fixture.projectPath, () =>
        acceptChapterCandidate(
          fixture.projectPath,
          'hooked',
          'run',
          { content: 'body committed', title: 'New title' },
          undefined,
          true,
          {
            beforeWrite: async () => {
              starts++;
            },
            afterWrite: async (transition) => {
              progress.push(nativeChapterCandidateMutation(transition));
              throw new Error('progress-save-unknown');
            },
          },
        ),
      ),
    ).rejects.toThrow('progress-save-unknown');
    expect(starts).toBe(1);
    expect(progress).toHaveLength(1);
    expect(readFileSync(path.join(fixture.projectPath, 'chapters/hooked.md'), 'utf8')).toBe(
      'body committed',
    );
    expect(readFileSync(path.join(fixture.projectPath, 'project.yaml'))).toEqual(before);
  });

  it('restores original expectations before a chain checkpoint solely from the qualified native projection and refuses source drift', async () => {
    const fixture = prepare();
    const first = await createNativeChapterSourceValidator({
      projectPath: fixture.projectPath,
      basis: fixture.basis,
      readReceipts: fixture.readReceipts,
    });
    const originalRevisions = first.sourceRevisions;
    const after = structuredClone(fixture.project);
    after.world_setting.premise = 'Director own result';
    after.field_metadata.world_setting.version++;
    const mutation = {
      version: 1 as const,
      targets: [
        nativeChapterCreativeMutation(
          'world_setting',
          observeNativeChapterCreativeSource(fixture.project, 'world_setting'),
          after,
        ),
      ],
    };
    fixture.receipts.push(fixture.receipt(mutation, 'Director-write'));
    writeFileSync(path.join(fixture.projectPath, 'project.yaml'), JSON.stringify(after));
    const reader = vi.fn(async () => originalRevisions);
    const cold = await createNativeChapterSourceValidator({
      projectPath: fixture.projectPath,
      operation: fixture.operation,
      readOriginalSourceRevisions: reader,
      readReceipts: fixture.readReceipts,
    });
    expect(cold.sourceRevisions).toEqual(originalRevisions);
    await cold.validateSource();
    expect(reader).toHaveBeenCalledOnce();
    after.world_setting.premise = 'external after cold open';
    writeFileSync(path.join(fixture.projectPath, 'project.yaml'), JSON.stringify(after));
    let successorCalls = 0;
    await expect(
      (async () => {
        await cold.validateSource();
        successorCalls++;
      })(),
    ).rejects.toThrow('native-chapter-source-project-drift');
    expect(successorCalls).toBe(0);
    await expect(
      createNativeChapterSourceValidator({
        projectPath: fixture.projectPath,
        operation: fixture.operation,
        readOriginalSourceRevisions: async () => ({
          ...originalRevisions,
          native_chapter_source_basis: '{}',
        }),
        readReceipts: fixture.readReceipts,
      }),
    ).rejects.toThrow('native-chapter-source-original-map-damaged');
  });
});

it('CR152 final synchronous source replay detects physical drift after ordinary asynchronous qualification', async () => {
  const f = prepare();
  const validator = await createNativeChapterSourceValidator({
    projectPath: f.projectPath,
    basis: f.basis,
    readReceipts: f.readReceipts,
  });
  await validator.validateSource();
  expect(() =>
    assertNativeChapterSourceReceiptsCurrent(f.projectPath, validator.sourceRevisions, []),
  ).not.toThrow();
  const changed = structuredClone(f.project);
  changed.world_setting.premise = 'external replacement';
  writeFileSync(path.join(f.projectPath, 'project.yaml'), JSON.stringify(changed));
  expect(() =>
    assertNativeChapterSourceReceiptsCurrent(f.projectPath, validator.sourceRevisions, []),
  ).toThrow('native-chapter-source-project-drift');
});
