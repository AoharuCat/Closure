import '../fixtures/packageBCaptureReadFixture';
import { createPackageBAutomaticFixture } from '../fixtures/packageBAutomaticFixture';
import {
  disposeNativeAxisCompletionFixtures,
  nativeAxisFixtureState,
} from '../fixtures/nativeAxisCompletionFixture';
import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import * as hostRegistry from '../../main/runtime/piDurable/dialogueHostRegistry';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import {
  readPromiseWorkspace,
  openPromiseOccurrenceSource,
} from '../../main/foreshadow/promiseWorkspaceService';
import { registerPromiseWorkspaceIpc } from '../../main/ipc/promiseWorkspaceIpc';

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeNativeAxisCompletionFixtures();
});

it('locates the genuine accepted chapter span and refuses stale, foreign, withdrawn or untrusted original-source requests', async () => {
  const f = await createPackageBAutomaticFixture(true, (fixture) => {
    const file = path.join(fixture.root, 'chapters', `${fixture.chapterId}.md`);
    const prose = readFileSync(file, 'utf-8');
    writeFileSync(
      file,
      '\uFEFF' + ('---\ntitle: Original source\n---\n' + prose).replace(/\n/g, '\r\n'),
    );
  });
  expect(f.completed.state).toBe('completed');
  const work = resolveProjectWorkIdentity(f.root);
  if (!work.ok) throw new Error('fixture work');
  const dispatch = vi.fn(async (): Promise<never> => {
    throw new Error('Source navigation must not call a model');
  });
  const host = await openClosureDialogueHost({
    projectPath: f.root,
    gateway: createGatewayModels({ gatewayDispatch: dispatch }),
    research: true,
    authorApplication: true,
    resolveWorkIdentity: () => work.identity,
  });
  vi.spyOn(hostRegistry, 'ensureDialogueHost').mockResolvedValue(host);
  const context = { source: 'user' as const, assertCurrent: async () => {} };
  const file = path.join(f.root, 'chapters', `${f.chapterId}.md`);
  const original = readFileSync(file),
    project = readFileSync(path.join(f.root, 'project.yaml'));
  try {
    const originals = withNativeReadonlySnapshot(f.root, (tx) =>
      tx.allSync<{ id: number; record: string }>('SELECT id,record FROM entries ORDER BY id'),
    );
    const snapshot = await readPromiseWorkspace({ projectDir: f.root }, context);
    if (!snapshot.ok) throw new Error(JSON.stringify(snapshot));
    const occurrence = snapshot.progress.entries[0].occurrences[0];
    const request = {
      projectDir: f.root,
      expectedSource: snapshot.source,
      promiseId: occurrence.promiseId,
      occurrenceId: occurrence.id,
    };
    const opened = await openPromiseOccurrenceSource(request, context);
    expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true });
    if (!opened.ok) throw new Error(JSON.stringify(opened));
    expect(opened.target.path).toBe(realpathSync(file));
    expect(opened.target.source).toEqual(occurrence.groundingRef.sourceRef);
    expect(opened.target.span).toEqual(occurrence.groundingRef.span);
    expect(opened.target.content).toBe(original.toString('utf-8'));
    expect(opened.target.reveal.text).toBe(f.eventQuote);
    const range = opened.target.reveal.sourceRange;
    expect(range.start).toBe(occurrence.groundingRef.span.fullStart + 1);
    expect(opened.target.content.replace(/\r\n/g, '\n').slice(range.start, range.end)).toBe(
      f.eventQuote,
    );
    expect(
      await openPromiseOccurrenceSource(
        { ...request, occurrenceId: 'unaccepted-occurrence' },
        context,
      ),
    ).toMatchObject({ ok: false, effect: 'none' });
    expect(
      await openPromiseOccurrenceSource(
        {
          ...request,
          expectedSource: {
            ...snapshot.source,
            work: { ...snapshot.source.work, registryId: '99999' },
          },
        },
        context,
      ),
    ).toMatchObject({ ok: false, effect: 'none' });
    expect(
      await openPromiseOccurrenceSource({ ...request, path: '/renderer-forged.md' }, context),
    ).toMatchObject({ ok: false, code: 'invalid-input', effect: 'none' });
    expect(
      await openPromiseOccurrenceSource(request, {
        source: 'user',
        assertCurrent: async () => {
          throw new Error('author scope revoked');
        },
      }),
    ).toMatchObject({ ok: false, effect: 'none' });
    registerPromiseWorkspaceIpc(() => null, 'file:///fixture-renderer/index.html');
    const handler = nativeAxisFixtureState.ipcHandlers.get('promise-workspace:open-source');
    if (!handler) throw new Error('Actual source navigation IPC registration missing');
    await expect(handler({ sender: {} }, request)).rejects.toThrow('native IPC: untrusted-frame');
    expect(readFileSync(file)).toEqual(original);
    expect(readFileSync(path.join(f.root, 'project.yaml'))).toEqual(project);
    withNativeReadonlySnapshot(f.root, (tx) => {
      for (const row of originals)
        expect(tx.getSync('SELECT record FROM entries WHERE id=?', row.id)).toEqual({
          record: row.record,
        });
    });
    // A real external source edit withdraws accepted evidence; the old action may not open a new revision.
    writeFileSync(
      file,
      original.toString('utf-8').replace(f.eventQuote, 'The original passage was removed.'),
    );
    expect(await openPromiseOccurrenceSource(request, context)).toMatchObject({
      ok: false,
      effect: 'none',
    });
    const withdrawn = await readPromiseWorkspace({ projectDir: f.root }, context);
    expect(withdrawn).toMatchObject({
      ok: true,
      progress: { status: 'unknown', entries: [{ occurrences: [] }] },
    });
    expect(readFileSync(path.join(f.root, 'project.yaml'))).toEqual(project);
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    await host.close();
  }
});
