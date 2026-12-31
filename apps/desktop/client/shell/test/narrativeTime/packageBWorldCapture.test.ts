import {
  createNativeAxisCompletionFixture,
  disposeNativeAxisCompletionFixtures,
  nativeAxisFixtureState,
} from '../fixtures/nativeAxisCompletionFixture';
import {
  withPackageBCaptureRead,
  packageBReadFixture,
  preparePackageBWorldUpdate,
} from '../fixtures/packageBCaptureReadFixture';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadProject, saveProject } from '../../main/sync';
import { canonicalSourceRefJson } from '@closure/shared-contracts';
import { latestPublishedWorldGeneration } from '../../main/db/worldStateRepository';
import { capturePackageBSourceEvidence } from '../../main/narrativeTime/packageBSourceCapture';

afterEach(async () => {
  packageBReadFixture.afterRead = undefined;
  packageBReadFixture.afterSourceUpdateRead = undefined;
  packageBReadFixture.unavailable.clear();
  packageBReadFixture.ports = undefined;
  packageBReadFixture.host = undefined;
  vi.restoreAllMocks();
  await disposeNativeAxisCompletionFixtures();
});
const planning = { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' } as const;

function addSecondChapter(root: string) {
  const doc = loadProject(root)!;
  doc.novel!.chapters.push({
    id: 'chapter-2',
    title: 'Second',
    sort_order: 1,
    status: 'draft',
    sections: [{ id: 'section-2', sort_order: 0, content_file: 'chapters/chapter-2.md' }],
  });
  doc.episode_outlines!.push({
    ...doc.episode_outlines![0],
    id: 'episode-2',
    title: 'Second',
    index: 1,
  });
  writeFileSync(path.join(root, 'chapters/chapter-2.md'), 'Saved exact chapter prose.');
  saveProject(root, doc);
}

it('captures current prose and reopens all five original native answers without promoting their semantic claims', async () => {
  const f = await createNativeAxisCompletionFixture();
  expect((await f.start()).state).toBe('completed');
  const expected = await f.readCompletions();
  await f.host.close();
  const generation = latestPublishedWorldGeneration(f.projectId, 'episode-1');
  const sourceRows = f.withNativeDb((db) =>
    db.prepare('SELECT * FROM closure_pi_occurrences ORDER BY rowid').all(),
  );
  await withPackageBCaptureRead(f.root, 'episode-1', planning, async (capture, request) => {
    const result = await capture(request);
    expect(result.value.documentSource.ref.clock).toBe('project-document-version');
    expect(result.value.documentSource.ref.revision).toBe(
      String(loadProject(f.root)!.meta.version),
    );
    expect(result.value.documentSource.ref.contentHash).toHaveLength(64);
    expect(result.value.documentSource.ref.revision).not.toBe(
      result.value.documentSource.ref.contentHash,
    );
    expect(result.value.bodySource).toMatchObject({
      body: 'Saved exact chapter prose.',
      acceptance: 'source-presence-only',
      textualDisclosure: 'reference',
    });
    expect(result.value.worldSource?.originalAnswers).toEqual(expected);
    expect(result.value.worldSource?.originalPublicationReceipts).toHaveLength(1);
    expect(result.value.worldSource?.originalPublicationReceipts?.[0]).toMatchObject({
      kind: 'native-chapter-source-mutation',
      toolId: 'write_world_events',
    });
    expect(result.value.worldSource?.generation).toEqual(generation);
    expect(result.value.worldSource?.qualification.status).toBe('current');
    expect(result.value).toMatchObject({
      projectionStatus: 'sources-only',
      semanticVerification: 'unverified',
      disclosure: 'unknown',
      cognition: 'unknown',
      eventTime: 'unknown',
      groundings: [],
    });
    expect(result.value.gaps).toContain('promise-selection-publication-unavailable');
    expect(result.value.gaps).not.toContain('world-original-answers-unavailable');
    expect(result.value.gaps).toContain('world-publication-membership-unverified');
    await result.assertCurrent();
  });
  expect(
    f.withNativeDb((db) => db.prepare('SELECT * FROM closure_pi_occurrences ORDER BY rowid').all()),
  ).toEqual(sourceRows);
  expect(f.calls).toBe(5);
});

it('does not borrow target text, plan order or world ordinals as reader disclosure or actual time', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  await f.host.close();
  await withPackageBCaptureRead(
    f.root,
    'episode-1',
    { version: 1, hBoundary: 'target-chapter', pov: 'reader' },
    async (capture, request) => {
      const result = await capture(request);
      expect(result.value.context.t.kind).toBe('unknown');
      expect(result.value.bodySource).toBeUndefined();
      expect(result.value.worldSource).toBeUndefined();
      expect(result.value.projectionSources).toBeUndefined();
      expect(result.value.groundings).toEqual([]);
      expect(JSON.stringify(result.value)).not.toContain('Saved exact chapter prose.');
      expect(result.value.eventTime).toBe('unknown');
    },
  );
});

it('keeps an unfinished native original unavailable while preserving useful exact source presence', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.host.close();
  await withPackageBCaptureRead(f.root, 'episode-1', planning, async (capture, request) => {
    const result = await capture(request);
    expect(result.value.bodySource?.body).toBe('Saved exact chapter prose.');
    expect(result.value.worldSource).toBeUndefined();
    expect(result.value.gaps).toContain('world-generation-absent');
    expect(result.value.cognition).toBe('unknown');
    expect(result.value.eventTime).toBe('unknown');
  });
  expect(f.calls).toBe(0);
});

it('refuses a source replacement in an await window and does not reuse an old capture after change', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  await f.host.close();
  const file = path.join(f.root, 'chapters', `${f.chapterId}.md`),
    original = readFileSync(file);
  await withPackageBCaptureRead(f.root, 'episode-1', planning, async (capture, request) => {
    const result = await capture(request);
    writeFileSync(file, 'Changed after capture.');
    await expect(result.assertCurrent()).rejects.toThrow();
    writeFileSync(file, original);
    let reads = 0;
    packageBReadFixture.afterRead = () => {
      if (++reads === 2) writeFileSync(file, 'Changed in native final read window.');
    };
    await expect(capture(request)).rejects.toThrow();
    packageBReadFixture.afterRead = undefined;
  });
});

it('rejects foreign native locators and cancellation rather than accepting a supplied current context', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.host.close();
  await withPackageBCaptureRead(f.root, 'episode-1', planning, async (capture, request) => {
    await expect(
      capture({ ...request, originalRequestId: 'not-the-committed-original' }),
    ).rejects.toThrow();
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(capture({ ...request, signal: cancelled.signal })).rejects.toThrow();
    const foreign = await createNativeAxisCompletionFixture();
    await foreign.host.close();
    await expect(capture({ ...request, projectPath: foreign.root })).rejects.toThrow();
  });
  expect(f.calls).toBe(0);
});

it('retains the genuine final native witness and detects an original answer changed after capture', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  await f.host.close();
  await withPackageBCaptureRead(f.root, 'episode-1', planning, async (capture, request) => {
    const result = await capture(request);
    expect(result.value.worldSource?.originalAnswers?.steps).toHaveLength(5);
    const id = result.value.worldSource!.originalAnswers!.steps[0].nativeEntryId;
    f.withNativeDb((db) => {
      const row = db.prepare('SELECT record FROM entries WHERE id=?').get(Number(id)) as {
        record: string;
      };
      const answer = JSON.parse(row.record);
      answer.model[0].content.find((part: { type: string }) => part.type === 'text').text = '{}';
      db.prepare('UPDATE entries SET record=? WHERE id=?').run(JSON.stringify(answer), Number(id));
    });
    await expect(result.assertCurrent()).rejects.toThrow();
  });
  expect(nativeAxisFixtureState.home).not.toBe('');
});

it('has no caller-supplied context or proof-port authorization shortcut', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.host.close();
  packageBReadFixture.ports = f.ports;
  await expect(
    capturePackageBSourceEvidence({
      projectPath: f.root,
      sessionId: 'fabricated',
      originalRequestId: 'fabricated',
      toolOccurrence: {
        kind: 'live-tool',
        sourceMessageId: '1',
        callId: 'fabricated',
        callIndex: 0,
        toolName: 'query_promise',
      },
      episodeId: 'episode-1',
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow();
  expect(f.calls).toBe(0);
});

it('rejects the old native capture after cancellation even when the same project and visible live flag return', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.host.close();
  await withPackageBCaptureRead(f.root, 'episode-1', planning, async (capture, request) => {
    const result = await capture(request);
    const operation = {
      projectPath: request.projectPath,
      sessionId: request.sessionId,
      originalRequestId: request.originalRequestId,
    };
    // Replay the persisted cancellation clocks in the real private native DB.
    // Awaiting cancellation from the tool it must drain would self-deadlock.
    // Restoring the visible flag cannot restore the frozen original generation.
    f.withNativeDb((db) => {
      const { conversation_id: id } = db
        .prepare(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='session'",
        )
        .get(operation.projectPath, operation.sessionId) as { conversation_id: string };
      db.prepare(
        "UPDATE closure_pi_authority SET cancelled=1,cancel_generation=cancel_generation+1 WHERE scope='conversation' AND scope_id=?",
      ).run(id);
      const row = db
        .prepare(
          "SELECT cancel_generation FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        )
        .get(id) as { cancel_generation: number };
      expect(row.cancel_generation).toBeGreaterThan(0);
      db.prepare(
        "UPDATE closure_pi_authority SET cancelled=0 WHERE scope='conversation' AND scope_id=?",
      ).run(id);
    });
    await expect(result.assertCurrent()).rejects.toThrow();
  });
});

it('propagates original extraction recipe drift instead of returning an unavailable-answer gap', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  await f.host.close();
  nativeAxisFixtureState.recipeDrift = true;
  await withPackageBCaptureRead(f.root, 'episode-1', planning, async (capture, request) => {
    // The legacy answer replay requires its current recipe. The publication
    // selector instead proves A's saved original recipe and must not borrow a
    // newly installed prompt as that historical recipe.
    packageBReadFixture.unavailable.add('readNativeSourceUpdatePublication');
    await expect(capture(request)).rejects.toThrow();
  });
});

it('rejects a generation recipe that names different original native answer entries', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  await f.host.close();
  const { getDb } = await import('@closure/storage-engine/db');
  const row = getDb()
    .prepare(
      "SELECT recipe_json FROM closure_world_generation WHERE project_id=? AND episode_id='episode-1' AND status='published'",
    )
    .get(f.projectId) as { recipe_json: string };
  const recipe = JSON.parse(row.recipe_json);
  recipe.detail.answerEntries[0].entryId = '999999';
  getDb()
    .prepare(
      "UPDATE closure_world_generation SET recipe_json=? WHERE project_id=? AND episode_id='episode-1' AND status='published'",
    )
    .run(JSON.stringify(recipe), f.projectId);
  await withPackageBCaptureRead(f.root, 'episode-1', planning, async (capture, request) => {
    await expect(capture(request)).rejects.toThrow(
      'native-publication-read-generation-payload-mismatch',
    );
  });
});

it('keeps verified original answers independent when the publication-receipt port is absent', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const expected = await f.readCompletions();
  await f.host.close();
  await withPackageBCaptureRead(f.root, 'episode-1', planning, async (capture, request) => {
    // Negative capability control only; no result or authority is fabricated.
    packageBReadFixture.unavailable.add('readNativeSourceUpdatePublication');
    const result = await capture(request);
    expect(result.value.worldSource?.originalAnswers).toEqual(expected);
    expect(result.value.worldSource?.originalPublicationReceipts).toBeUndefined();
    expect(result.value.gaps).toContain('world-original-publication-receipt-unavailable');
    expect(result.value.gaps).not.toContain('world-original-answers-unavailable');
    await result.assertCurrent();
  });
});

it('propagates cancellation at the native provenance await rather than downgrading it to missing answers', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  await f.host.close();
  await withPackageBCaptureRead(f.root, 'episode-1', planning, async (capture, request) => {
    packageBReadFixture.afterSourceUpdateRead = () => {
      packageBReadFixture.afterSourceUpdateRead = undefined;
      packageBReadFixture.abortRead!();
    };
    await expect(capture(request)).rejects.toThrow();
  });
});

it('binds each chapter generation to its own actual invocation in a multi-chapter native publication', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.ports.cancelNativeSourceUpdate!(f.action);
  addSecondChapter(f.root);
  const action = await preparePackageBWorldUpdate(
    f.host,
    f.root,
    [f.chapterId, 'chapter-2'],
    'package-b-multi',
  );
  expect((await f.ports.startNativeSourceUpdate!(action)).state).toBe('completed');
  await f.host.close();
  const keys: string[] = [];
  for (const episodeId of ['episode-1', 'episode-2']) {
    await withPackageBCaptureRead(f.root, episodeId, planning, async (capture, request) => {
      const result = await capture(request);
      const receipts = result.value.worldSource?.originalPublicationReceipts;
      expect(receipts).toHaveLength(1);
      expect(result.value.worldSource?.generation.episodeId).toBe(episodeId);
      expect(result.value.worldSource?.originalAnswers?.chapterId).toBe(
        episodeId === 'episode-1' ? f.chapterId : 'chapter-2',
      );
      expect(result.value.gaps).not.toContain('world-original-publication-receipt-unavailable');
      keys.push(receipts![0].occurrenceKey);
      await result.assertCurrent();
    });
  }
  expect(new Set(keys).size).toBe(2);
  expect(f.calls).toBe(10);
}, 90_000);

it('rejects a genuine publication row whose returned generation no longer matches its current episode generation', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  await f.host.close();
  f.withNativeDb((db) => {
    const row = db
      .prepare(
        "SELECT occurrence_key,result_json FROM closure_pi_occurrences WHERE tool_id='write_world_events'",
      )
      .get() as { occurrence_key: string; result_json: string };
    const result = JSON.parse(row.result_json);
    result.metadata.generation++;
    db.prepare('UPDATE closure_pi_occurrences SET result_json=? WHERE occurrence_key=?').run(
      JSON.stringify(result),
      row.occurrence_key,
    );
  });
  await withPackageBCaptureRead(f.root, 'episode-1', planning, async (capture, request) => {
    await expect(capture(request)).rejects.toThrow(
      'native-publication-read-result-generation-mismatch',
    );
  });
});

it('discovers the exact earlier episode publication after a later unrelated chapter publication', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.ports.cancelNativeSourceUpdate!(f.action);
  addSecondChapter(f.root);
  const first = await preparePackageBWorldUpdate(
    f.host,
    f.root,
    [f.chapterId],
    'package-b-earlier',
  );
  expect((await f.ports.startNativeSourceUpdate!(first)).state).toBe('completed');
  const earlier = latestPublishedWorldGeneration(f.projectId, 'episode-1');
  const later = await preparePackageBWorldUpdate(f.host, f.root, ['chapter-2'], 'package-b-later');
  expect((await f.ports.startNativeSourceUpdate!(later)).state).toBe('completed');
  await f.host.close();
  expect(latestPublishedWorldGeneration(f.projectId, 'episode-1')).toEqual(earlier);
  await withPackageBCaptureRead(f.root, 'episode-1', planning, async (capture, request) => {
    const result = await capture(request);
    expect(result.value.worldSource?.generation).toEqual(earlier);
    expect(result.value.worldSource?.acceptedPublication?.operation).toEqual(first.operation);
    expect(result.value.worldSource?.originalAnswers?.chapterId).toBe(f.chapterId);
    expect(result.value.worldSource?.originalPublicationReceipts).toHaveLength(1);
    expect(result.value.worldSource?.acceptedPublication?.operation.originalRequestId).not.toBe(
      request.originalRequestId,
    );
    await result.assertCurrent();
  });
});

it('rejects a split parsed project snapshot and observed raw revision at the first boundary', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.host.close();
  await withPackageBCaptureRead(f.root, 'episode-1', planning, async (capture, request) => {
    const observer = await vi.importActual<typeof import('../../main/fs/sourceObserver')>(
      '../../main/fs/sourceObserver',
    );
    const observe = observer.observeSourceLive;
    const spy = vi.spyOn(observer, 'observeSourceLive').mockImplementation((...args) => {
      if (args[1].domain === 'project-document') {
        spy.mockRestore();
        const file = path.join(f.root, 'project.yaml');
        writeFileSync(file, `${readFileSync(file, 'utf8')}\n# TEST raw source replacement\n`);
      }
      return observe(...args);
    });
    await expect(capture(request)).rejects.toThrow('capture-project-document-changed');
  });
  expect(f.calls).toBe(0);
});

it('deduplicates exact qualified revisions while retaining the full current generation dependency set and final fences', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  await f.host.close();
  await withPackageBCaptureRead(f.root, 'episode-1', planning, async (capture, request) => {
    const result = await capture(request);
    const expected = new Set([
      canonicalSourceRefJson(result.value.documentSource.ref),
      canonicalSourceRefJson(result.value.bodySource!.ref),
      ...result.value
        .worldSource!.qualification.dependencies.filter(
          (row) => row.qualification.status === 'current',
        )
        .flatMap((row) =>
          row.qualification.expected ? [canonicalSourceRefJson(row.qualification.expected)] : [],
        ),
    ]);
    expect(result.sourceKeys).toHaveLength(expected.size);
    expect(new Set(result.sourceKeys)).toEqual(expected);
    const file = path.join(f.root, 'project.yaml');
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n# TEST final byte fence\n`);
    await expect(result.assertCurrent()).rejects.toThrow();
  });
});
