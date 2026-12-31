import {
  withPackageBRegisteredPromiseRead,
  withPackageBCaptureRead,
  packageBReadFixture,
} from '../fixtures/packageBCaptureReadFixture';
import { disposeNativeAxisCompletionFixtures } from '../fixtures/nativeAxisCompletionFixture';
import { createPackageBAutomaticFixture } from '../fixtures/packageBAutomaticFixture';
import { afterEach, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadProject, saveProject } from '../../main/sync';
import {
  promiseOccurrenceSchema,
  promiseRegistrySchema,
  estimateTextTokens,
  narrativeReadUsageSchema,
  type NarrativeReadUsage,
} from '@closure/shared-contracts';
import { readSessionPresentationHistory } from '@closure/pi-runtime-host/runtime/piDurable/sessionPresentationHistory';
import { observeSourceLive, resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import {
  capturePackageBAcceptedFacts,
  packageBPublicationFactId,
} from '../../main/narrativeTime/packageBSourceCapture';
import { readPackageBOrdinalDomainRegistrations } from '../../main/narrativeTime/packageBOrdinalDomains';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import {
  chapterReviewContext,
  readChapterPromiseProgress,
} from '../../../../../../packages/shared-contracts/src/contracts/chapter-chain-artifacts';

const author = { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' } as const;
afterEach(async () => {
  await disposeNativeAxisCompletionFixtures();
});

function actualAuthor(
  f: Awaited<ReturnType<typeof createPackageBAutomaticFixture>>,
  point = '9007199254740993',
) {
  const registration = readPackageBOrdinalDomainRegistrations(f.root);
  const ordinalDomainRef = registration.registrations.find(
    (ref) => ref.domainId === f.ordinalDomain.domainId,
  )!;
  expect(ordinalDomainRef).toBeDefined();
  registration.assertSourcesCurrent();
  return { ...author, ordinalDomainRef, ordinalPoint: point };
}

it('reads accepted Promise progress at an exact actual ordinal bound without numeric rounding or textual fallback', async () => {
  const f = await createPackageBAutomaticFixture(true, undefined, { promiseOrdinalTime: true });
  expect(f.completed.state).toBe('completed');
  const before = readFileSync(path.join(f.root, 'project.yaml'));
  for (const point of ['9007199254740992', '9007199254740993', '9007199254740994']) {
    const selection = actualAuthor(f, point);
    const response = await withPackageBRegisteredPromiseRead(f.root, 'episode-1', selection);
    const result = JSON.parse(response.output);
    expect(result).toMatchObject({
      ok: true,
      temporalMode: 'as-of-t',
      actualTimeSelection: 'qualified',
      scope: {
        t: { kind: 'actual-ordinal-bound', ordinalDomainRef: selection.ordinalDomainRef, point },
      },
    });
    expect(result.gaps).not.toContain('actual-time-as-of-unverified');
    if (point === '9007199254740992') expect(result.entries).toEqual([]);
    else {
      expect(result.entries).toMatchObject([
        {
          subject: { id: 'promise-key' },
          disposition: 'active',
          occurrences: [{ id: expect.stringMatching(/^native:/) }],
          progress: {
            stage: 'planted',
            fulfillment: 'unknown',
            coverage: 'incomplete',
            extent: 'lower-bound',
          },
        },
      ]);
      expect(result.basisRefs).toContainEqual(selection.ordinalDomainRef.registrationSource);
    }
  }
  const textual = JSON.parse(
    (await withPackageBRegisteredPromiseRead(f.root, 'episode-1', author)).output,
  );
  expect(textual).toMatchObject({
    temporalMode: 'textual',
    actualTimeSelection: 'unverified',
    entries: [{ progress: { stage: 'planted' } }],
  });
  expect(textual.gaps).toContain('actual-time-as-of-unverified');
  expect(readFileSync(path.join(f.root, 'project.yaml'))).toEqual(before);
}, 60_000);

it.each([false, true])(
  'reads ordinary bounded-author Promise history into chapter artifacts (missing time: %s)',
  async (omitEventTime) => {
    const f = await createPackageBAutomaticFixture(true, undefined, {
      promiseOrdinalTime: true,
      addTargetChapter: true,
      omitEventTime,
    });
    expect(f.completed.state).toBe('completed');
    const selection = { ...actualAuthor(f), hBoundary: 'target-chapter' as const };
    const before = readFileSync(path.join(f.root, 'project.yaml'));
    let deliveredUsage: NarrativeReadUsage | undefined;
    let liveUsage: unknown;
    let readSessionId = '';
    packageBReadFixture.afterReadEvent = (event) => {
      if (event.kind === 'tool' && event.toolName === 'query_promise')
        liveUsage = event.metadata?.narrativeReadUsage;
    };
    await withPackageBCaptureRead(
      f.root,
      'episode-2',
      selection,
      async (capture, request) => {
        readSessionId = request.sessionId!;
        const selected = await capture(request);
        expect(selected.value.projectionSources).toBeUndefined();
        const response = await handleToolExecute({
          toolId: 'query_promise',
          params: { projection: 'actual-progress' },
          projectDir: f.root,
          sessionId: request.sessionId,
          abort: request.signal,
          nativeTurnReference: {
            sessionId: request.sessionId,
            originalRequestId: request.originalRequestId,
            toolOccurrence: request.toolOccurrence,
          },
        });
        expect(response.metadata?.ok).toBe(true);
        const raw = JSON.parse(response.output);
        deliveredUsage = narrativeReadUsageSchema.parse(response.metadata?.narrativeReadUsage);
        expect(deliveredUsage).toMatchObject({
          kind: 'promise',
          actualTime: omitEventTime ? 'partial' : 'qualified',
          scope: {
            workId: selected.value.context.workId,
            contextSha256: selected.value.contextSha256,
            h: selected.value.context.h,
            t: selected.value.context.t,
            pov: selected.value.context.pov,
          },
          assertionCount: omitEventTime ? 0 : 1,
          sourceCount: omitEventTime ? 0 : 1,
        });
        expect(deliveredUsage).not.toHaveProperty('sdk');
        const promise = readChapterPromiseProgress(raw, selected.value.context);
        const restored = chapterReviewContext({
          read_context: { context: selected.value.context },
          chapter_actual_inputs: {
            version: 1,
            contextSha256: selected.value.contextSha256,
            promise,
          },
        });
        expect(promise).toMatchObject({
          status: 'as-of-t',
          actualTimeSelection: omitEventTime ? 'partial' : 'qualified',
          projection: {
            scope: {
              h: { kind: 'chapter-bounded', targetOrdinal: 1, includeTargetPreEdit: true },
              t: {
                kind: 'actual-ordinal-bound',
                point: selection.ordinalPoint,
                ordinalDomainRef: selection.ordinalDomainRef,
              },
            },
          },
        });
        expect(restored.actualInputs.promise).toEqual(promise);
        expect(restored.gaps).toEqual(
          expect.arrayContaining([
            'promise-author-definitions-unavailable',
            'actual-coverage-incomplete',
            'semantic-unverified',
          ]),
        );
        if (omitEventTime) {
          expect(raw.entries).toEqual([]);
          expect(restored.gaps).toContain('actual-event-time-missing');
        } else {
          expect(raw.entries).toMatchObject([
            {
              subject: { id: 'promise-key' },
              occurrences: [{ episodeId: 'episode-1', kind: 'plant' }],
              progress: {
                stage: 'planted',
                fulfillment: 'unknown',
                coverage: 'unknown',
                extent: 'lower-bound',
              },
            },
          ]);
          expect(raw.entries[0].subject).toEqual({ id: 'promise-key' });
          expect(raw.entries[0]).not.toHaveProperty('disposition');
          expect(raw.entries[0]).not.toHaveProperty('arrangements');
        }
        expect(response.output).not.toContain('The hidden key');
        expect(response.output).not.toContain('The key will be recovered');
        expect(response.output).not.toContain('Target chapter must never leak');
        await selected.assertCurrent();
        return response;
      },
      { projection: 'actual-progress' },
    );
    expect(liveUsage).toEqual(deliveredUsage);
    // Cold display read uses genuine committed native tool results, not a copied
    // metadata marker. Both paths must retain the actual producer's outcome.
    const replay = await readSessionPresentationHistory({
      projectPath: f.root,
      sessionId: readSessionId,
      limit: 100,
    });
    expect(replay.status).toBe('ok');
    if (replay.status !== 'ok') throw new Error(JSON.stringify(replay));
    const tools = replay.entries.flatMap((entry) =>
      Array.isArray(entry.raw.model) ? entry.raw.model : [],
    );
    const result = tools.find(
      (row) => row.role === 'toolResult' && row.toolName === 'query_promise',
    );
    expect(result?.details?.narrativeReadUsage).toEqual(deliveredUsage);
    expect(readFileSync(path.join(f.root, 'project.yaml'))).toEqual(before);
  },
);

it('refuses prior-source drift at final delivery of ordinary bounded actual Promise history', async () => {
  const f = await createPackageBAutomaticFixture(true, undefined, {
    promiseOrdinalTime: true,
    addTargetChapter: true,
  });
  expect(f.completed.state).toBe('completed');
  packageBReadFixture.beforePromiseDelivery = () => {
    writeFileSync(
      path.join(f.root, 'chapters/chapter-1.md'),
      'Prior accepted source changed after capture.',
    );
  };
  const result = await withPackageBRegisteredPromiseRead(
    f.root,
    'episode-2',
    { ...actualAuthor(f), hBoundary: 'target-chapter' },
    { episodeId: undefined },
  );
  expect(result.metadata).toMatchObject({ ok: false, readContextStatus: 'unavailable' });
  expect(result.metadata?.narrativeReadUsage).toEqual({
    version: 1,
    kind: 'promise',
    status: 'unavailable',
    actualTime: 'unverified',
    gaps: ['read-context-source-changed'],
  });
  expect(result.output).not.toContain('native:');
});

it.each(['missing', 'incomparable'] as const)(
  'keeps %s accepted event time as a gap instead of falling back to textual/latest progress',
  async (missing) => {
    const f = await createPackageBAutomaticFixture(true, undefined, {
      cognitionOrdinalTimes: true,
      ...(missing === 'missing' ? { promiseOrdinalTime: true, omitEventTime: true } : {}),
    });
    expect(f.completed.state).toBe('completed');
    const result = JSON.parse(
      (await withPackageBRegisteredPromiseRead(f.root, 'episode-1', actualAuthor(f))).output,
    );
    expect(result).toMatchObject({
      ok: true,
      temporalMode: 'as-of-t',
      actualTimeSelection: 'partial',
      entries: [],
    });
    expect(result.gaps).toContain(`actual-event-time-${missing}`);
    expect(JSON.stringify(result)).not.toContain('"stage":"unplanted"');
  },
);

it('keeps the author registry outside reader/character actual-time queries and rechecks actual source delivery', async () => {
  const f = await createPackageBAutomaticFixture(true, undefined, {
    promiseOrdinalTime: true,
    addTargetChapter: true,
  });
  expect(f.completed.state).toBe('completed');
  const actual = actualAuthor(f);
  for (const pov of ['reader', 'character'] as const) {
    const selection = {
      ...actual,
      hBoundary: 'target-chapter' as const,
      pov,
      ...(pov === 'character' ? { characterSubjectId: 'card-mira' } : {}),
    };
    const result = await withPackageBRegisteredPromiseRead(f.root, 'episode-2', selection, {
      episodeId: 'episode-1',
    });
    expect(result.metadata?.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('The hidden key');
  }
  packageBReadFixture.beforePromiseDelivery = () => {
    writeFileSync(
      path.join(f.root, 'chapters/chapter-1.md'),
      'Actual event source changed before delivery.',
    );
  };
  const changed = await withPackageBRegisteredPromiseRead(f.root, 'episode-1', actual);
  expect(changed.metadata).toMatchObject({ ok: false, readContextStatus: 'unavailable' });
  expect(changed.output).not.toContain('native:');
}, 60_000);

it('publishes automatic annotations and discovers them in a distinct subsequent registered query operation', async () => {
  const f = await createPackageBAutomaticFixture();
  expect(f.completed.state).toBe('completed');
  expect(f.automaticCalls).toBe(5);
  const before = readFileSync(path.join(f.root, 'project.yaml'));
  const result = await withPackageBRegisteredPromiseRead(f.root, 'episode-1', author);
  expect(JSON.parse(result.output)).toMatchObject({
    ok: true,
    projection: 'actual-progress',
    availability: 'available',
    entries: [
      {
        subject: { id: 'promise-key' },
        progress: {
          stage: 'planted',
          fulfillment: 'unknown',
          coverage: 'incomplete',
          extent: 'lower-bound',
        },
        occurrences: [
          {
            id: expect.stringMatching(/^native:/),
            groundingRef: { kind: 'published-source-span' },
          },
        ],
      },
    ],
  });
  expect(readFileSync(path.join(f.root, 'project.yaml'))).toEqual(before);
  expect(loadProject(f.root)!.promise_registry!.occurrences).toEqual([]);
  const wire = JSON.stringify(result);
  for (const privateKey of [
    'originalAnswers',
    'acceptedPublication',
    'originalEntryId',
    'packetHash',
    'authority_json',
    'sessionId',
    'originalRequestId',
  ])
    expect(wire).not.toContain(privateKey);
  f.withNativeDb((db) => {
    const original = db
      .prepare('SELECT COUNT(DISTINCT request_id) AS n FROM closure_pi_bindings')
      .get() as { n: number };
    expect(original.n).toBeGreaterThan(2);
  });
});

it('captures exact card-to-world cognition and independently targeted actual time without borrowing event time', async () => {
  const f = await createPackageBAutomaticFixture();
  expect(f.completed.state).toBe('completed');
  await withPackageBCaptureRead(f.root, 'episode-1', author, async (_capture, request) => {
    expect(request.originalRequestId).not.toBe(f.action.operation.originalRequestId);
    const captured = await capturePackageBAcceptedFacts(request);
    expect(captured.value.cognition).toMatchObject([
      {
        characterCardId: 'card-mira',
        characterSubjectId: 'character:mira-world',
        claim: { subjectId: 'item:key-world', path: '/hidden', value: true },
        acquisition: { source: { span: { bodyStart: f.prose.indexOf('Mira') } } },
      },
    ]);
    expect(captured.value.actualTime).toHaveLength(1);
    expect(captured.value.actualTime[0]).toMatchObject({
      target: { kind: 'promise-occurrence', occurrenceId: captured.value.promises[0].occurrenceId },
      assertion: { value: { kind: 'exact', tick: '9007199254740993' } },
    });
    expect(
      captured.value.actualTime.some(
        (row) =>
          row.target.kind === 'cognition-acquisition' || row.target.kind === 'cognition-disclosure',
      ),
    ).toBe(false);
    await captured.assertCurrent();
    writeFileSync(path.join(f.root, 'chapters/chapter-1.md'), 'Changed at final source delivery.');
    expect(captured.assertFinalSourcesCurrent).toThrow();
  });
});

it('inspects accepted character annotations while keeping project-dependent aggregate world data undisclosed', async () => {
  const f = await createPackageBAutomaticFixture(true, undefined, {
    newClaimTarget: true,
    addTargetChapter: true,
  });
  expect(f.completed.state).toBe('completed');
  await withPackageBCaptureRead(
    f.root,
    'episode-2',
    { version: 1, hBoundary: 'target-chapter', pov: 'character', characterSubjectId: 'card-mira' },
    async (capture, request) => {
      const saved = await capture({ ...request, episodeId: 'episode-1' });
      expect(saved.value.worldSource).toBeUndefined();
      expect(saved.value.bodySource).toBeUndefined();
      expect(saved.value.gaps).toContain('aggregate-world-disclosure-unverified');
      expect(saved.value.context.t.kind).toBe('unknown');
      expect(saved.value.acceptedFacts.promises).toEqual([]);
      expect(saved.value.acceptedFacts.actualTime).toEqual([]);
      expect(saved.value.acceptedFacts.cognition).toMatchObject([
        {
          characterCardId: 'card-mira',
          characterSubjectId: 'character:mira-world',
          claim: { subjectId: 'item:new-key' },
          acquisition: { source: { episodeId: 'episode-1' } },
          disclosure: { source: { episodeId: 'episode-1' } },
        },
      ]);
      expect(JSON.stringify(saved.value.acceptedFacts)).not.toContain('At tick 9007199254740993');
      expect(JSON.stringify(saved.value.acceptedFacts)).not.toContain(
        'Target chapter must never leak',
      );
      expect(
        saved.value.acceptedFacts.cognition[0].publication.dependencies.some(
          (dependency) => dependency.ref.domain === 'project-document',
        ),
      ).toBe(true);
      await saved.assertCurrent();
      const file = path.join(f.root, 'project.yaml');
      writeFileSync(file, `${readFileSync(file, 'utf8')}\n# hidden dependency changed\n`);
      expect(saved.assertFinalSourcesCurrent).toThrow();
    },
    { projection: 'actual-progress', episodeId: 'episode-1' },
  );
});

it('binds independently accepted cognition ordinal times without treating a legacy read ceiling as their domain', async () => {
  const f = await createPackageBAutomaticFixture(true, undefined, {
    newClaimTarget: true,
    addTargetChapter: true,
    cognitionOrdinalTimes: true,
  });
  expect(f.completed.state).toBe('completed');
  await withPackageBCaptureRead(
    f.root,
    'episode-2',
    {
      version: 1,
      hBoundary: 'target-chapter',
      pov: 'character',
      characterSubjectId: 'card-mira',
      storyTime: 6,
    },
    async (capture, request) => {
      const saved = await capture({ ...request, episodeId: 'episode-1' });
      expect(saved.value.context.t).toEqual({ kind: 'ordinal-bound', ceiling: 6 });
      const cognition = saved.value.acceptedFacts.cognition[0];
      expect(cognition).toBeDefined();
      expect(saved.value.acceptedFacts.actualTime).toMatchObject([
        {
          target: {
            kind: 'cognition-acquisition',
            cognitionFactId: cognition.factId,
            characterSubjectId: cognition.characterSubjectId,
            claimId: cognition.claimId,
          },
          assertion: {
            domain: f.ordinalDomain,
            original: { precision: 'ordinal' },
            value: { kind: 'exact', tick: '5' },
          },
        },
        {
          target: {
            kind: 'cognition-disclosure',
            cognitionFactId: cognition.factId,
            characterSubjectId: cognition.characterSubjectId,
            claimId: cognition.claimId,
          },
          assertion: {
            domain: f.ordinalDomain,
            original: { precision: 'ordinal' },
            value: { kind: 'exact', tick: '6' },
          },
        },
      ]);
      await saved.assertCurrent();
    },
    { projection: 'actual-progress', episodeId: 'episode-1' },
  );
});

it('refuses a current schema-valid published-span lookalike without accepted annotation publication', async () => {
  const f = await createPackageBAutomaticFixture(false, (fixture) => {
    const identity = resolveProjectWorkIdentity(fixture.root);
    if (!identity.ok) throw new Error('TEST identity');
    const source = observeSourceLive(fixture.root, {
      work: identity.identity,
      domain: 'chapter-file',
      sourceId: fixture.chapterId,
    });
    if (!source.ok) throw new Error('TEST source');
    const quote = 'At tick 9007199254740993 the key was hidden.';
    const doc = loadProject(fixture.root)!;
    doc.promise_registry!.arrangements.push({
      id: 'authored-current-plan',
      promiseId: 'promise-key',
      episodeId: 'episode-1',
      kind: 'payoff',
    });
    doc.promise_registry!.occurrences.push(
      promiseOccurrenceSchema.parse({
        id: 'forged-native-row',
        promiseId: 'promise-key',
        episodeId: 'episode-1',
        publicationSetId: 'forged-native-set',
        kind: 'payoff',
        semanticClaim: { conclusion: 'fulfills', basisRefs: [source.observation.ref] },
        groundingRef: {
          kind: 'published-source-span',
          version: 1,
          sourceRef: source.observation.ref,
          episodeId: 'episode-1',
          span: {
            coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
            bodyStart: 0,
            bodyEnd: quote.length,
            fullStart: 0,
            fullEnd: quote.length,
            spanSha256: createHash('sha256').update(quote).digest('hex'),
          },
        },
      }),
    );
    saveProject(fixture.root, doc);
  });
  expect(f.completed.state).toBe('completed');
  const result = await withPackageBRegisteredPromiseRead(f.root, 'episode-1', author);
  expect(JSON.parse(result.output)).toMatchObject({
    entries: [
      {
        occurrences: [],
        disposition: 'active',
        progress: { stage: 'unknown', fulfillment: 'unknown' },
      },
    ],
  });
});

it('refuses an authored native-ID collision introduced after publication instead of overwriting the author registry', async () => {
  const f = await createPackageBAutomaticFixture();
  expect(f.completed.state).toBe('completed');
  const first = await withPackageBRegisteredPromiseRead(f.root, 'episode-1', author);
  const occurrenceId = JSON.parse(first.output).entries[0].occurrences[0].id;
  expect(occurrenceId).toMatch(/^native:/);
  const identity = resolveProjectWorkIdentity(f.root);
  if (!identity.ok) throw new Error('TEST identity');
  const source = observeSourceLive(f.root, {
    work: identity.identity,
    domain: 'chapter-file',
    sourceId: f.chapterId,
  });
  if (!source.ok) throw new Error('TEST current source missing');
  const doc = loadProject(f.root)!;
  doc.promise_registry!.occurrences.push(
    promiseOccurrenceSchema.parse({
      id: occurrenceId,
      promiseId: 'promise-key',
      episodeId: 'episode-1',
      publicationSetId: 'forged-native-collision',
      kind: 'payoff',
      semanticClaim: { conclusion: 'fulfills', basisRefs: [source.observation.ref] },
      groundingRef: {
        kind: 'published-source-span',
        version: 1,
        sourceRef: source.observation.ref,
        episodeId: 'episode-1',
        span: {
          coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
          bodyStart: 0,
          bodyEnd: f.eventQuote.length,
          fullStart: 0,
          fullEnd: f.eventQuote.length,
          spanSha256: createHash('sha256').update(f.eventQuote).digest('hex'),
        },
      },
    }),
  );
  saveProject(f.root, doc);
  const before = readFileSync(path.join(f.root, 'project.yaml'));
  const second = await withPackageBRegisteredPromiseRead(f.root, 'episode-1', author);
  // The edited definition source is no longer A's exact published basis. A's
  // genuine ID and current quote do not make this authored row native evidence.
  expect(second.metadata).toMatchObject({ ok: false, availability: 'unavailable' });
  expect(readFileSync(path.join(f.root, 'project.yaml'))).toEqual(before);
  expect(loadProject(f.root)!.promise_registry!.occurrences[0]).toMatchObject({
    id: occurrenceId,
    kind: 'payoff',
  });
});

it('keeps target-reader and character scopes from borrowing the author registry or automatic objective event time', async () => {
  const f = await createPackageBAutomaticFixture();
  expect(f.completed.state).toBe('completed');
  const reader = await withPackageBRegisteredPromiseRead(f.root, 'episode-1', {
    version: 1,
    hBoundary: 'target-chapter',
    pov: 'reader',
  });
  expect(reader.metadata).toMatchObject({ ok: false, availability: 'unavailable' });
  expect(JSON.stringify(reader)).not.toContain('The hidden key');
  const character = await withPackageBRegisteredPromiseRead(f.root, 'episode-1', {
    version: 1,
    hBoundary: 'target-chapter',
    pov: 'character',
    characterSubjectId: 'card-mira',
  });
  expect(character.metadata?.ok).toBe(false);
  expect(JSON.stringify(character)).not.toContain('The hidden key');
});

it('bounds the entire registered projection envelope and detects native cancellation during its currentness window', async () => {
  const f = await createPackageBAutomaticFixture();
  expect(f.completed.state).toBe('completed');
  const bounded = await withPackageBRegisteredPromiseRead(f.root, 'episode-1', author, {
    budget: { total_tokens: 600, output_reserve: 100 },
  });
  expect(estimateTextTokens(JSON.stringify(bounded))).toBeLessThanOrEqual(500);
  await withPackageBCaptureRead(f.root, 'episode-1', author, async (capture, request) => {
    const saved = await capture(request);
    packageBReadFixture.abortRead!();
    await expect(saved.assertCurrent()).rejects.toThrow();
    expect(saved.assertFinalSourcesCurrent).toThrow();
  });
});

it('joins independent cognition times to a genuine native ordinal author choice on a distinct real Story occurrence', async () => {
  const f = await createPackageBAutomaticFixture(true, undefined, {
    addTargetChapter: true,
    cognitionOrdinalTimes: true,
  });
  expect(f.completed.state).toBe('completed');
  const registered = readPackageBOrdinalDomainRegistrations(f.root);
  const ordinalDomainRef = registered.registrations.find(
    (ref) => ref.domainId === f.ordinalDomain.domainId,
  )!;
  expect(ordinalDomainRef).toBeDefined();
  registered.assertSourcesCurrent();
  const params = { episodeId: 'episode-1', query: 'key hidden', strategy: 'fts_only' };
  await withPackageBCaptureRead(
    f.root,
    'episode-2',
    {
      version: 1,
      hBoundary: 'target-chapter',
      pov: 'character',
      characterSubjectId: 'card-mira',
      ordinalDomainRef,
      ordinalPoint: '6',
    },
    async (capture, request) => {
      expect(request.toolOccurrence.toolName).toBe('query_story');
      const result = await handleToolExecute({
        toolId: 'query_story',
        params,
        projectDir: f.root,
        sessionId: request.sessionId,
        abort: request.signal,
        nativeTurnReference: {
          sessionId: request.sessionId,
          originalRequestId: request.originalRequestId,
          toolOccurrence: request.toolOccurrence,
        },
      });
      expect(result.metadata?.ok).toBe(true);
      expect(JSON.stringify(result)).not.toContain('Target chapter must never leak');
      const saved = await capture({ ...request, episodeId: 'episode-1' });
      expect(saved.value.context.t).toEqual({
        kind: 'actual-ordinal-bound',
        ordinalDomainRef,
        point: '6',
      });
      expect(saved.value.context.provenance.source).toBe('native-question');
      expect(saved.value.worldSource).toBeUndefined();
      expect(saved.value.bodySource).toBeUndefined();
      const cognition = saved.value.acceptedFacts.cognition[0];
      expect(cognition).toMatchObject({
        characterCardId: 'card-mira',
        characterSubjectId: 'character:mira-world',
        claim: { subjectId: 'item:key-world' },
      });
      expect(saved.value.acceptedFacts.actualTime).toMatchObject([
        {
          target: {
            kind: 'cognition-acquisition',
            cognitionFactId: cognition.factId,
            characterSubjectId: cognition.characterSubjectId,
            claimId: cognition.claimId,
          },
          assertion: { domain: f.ordinalDomain, value: { kind: 'exact', tick: '5' } },
        },
        {
          target: {
            kind: 'cognition-disclosure',
            cognitionFactId: cognition.factId,
            characterSubjectId: cognition.characterSubjectId,
            claimId: cognition.claimId,
          },
          assertion: { domain: f.ordinalDomain, value: { kind: 'exact', tick: '6' } },
        },
      ]);
      expect(
        saved.value.acceptedFacts.actualTime.some(
          (fact) => fact.target.kind === 'promise-occurrence',
        ),
      ).toBe(false);
      await saved.assertCurrent();
      writeFileSync(
        path.join(f.root, 'chapters/chapter-1.md'),
        'Actual source replaced after the native read.',
      );
      expect(saved.assertFinalSourcesCurrent).toThrow();
    },
    params,
    'query_story',
  );
});

it('rejects cancellation at the installed Promise source-occurrence delivery fence without returning or saving facts', async () => {
  const f = await createPackageBAutomaticFixture();
  expect(f.completed.state).toBe('completed');
  let handlerReturned = false,
    finalContextReads = 0,
    deliveries = 0;
  let staged: { captureId: string; occurrenceId: string } | undefined;
  const returned: unknown[] = [];
  packageBReadFixture.afterPromiseRead = (result) => {
    const projection = JSON.parse(result.output);
    expect(projection).toMatchObject({
      ok: true,
      availability: 'available',
      entries: [{ occurrences: [{ id: expect.stringMatching(/^native:/) }] }],
    });
    staged = {
      captureId: projection.captureId,
      occurrenceId: projection.entries[0].occurrences[0].id,
    };
    handlerReturned = true;
  };
  packageBReadFixture.afterRead = () => {
    if (handlerReturned) finalContextReads++;
  };
  packageBReadFixture.beforePromiseDelivery = () => {
    // This is invoked by handleToolExecute after its real final async native
    // context check, immediately before the installed handler's actual fence.
    expect(handlerReturned).toBe(true);
    expect(finalContextReads).toBeGreaterThan(0);
    deliveries++;
    packageBReadFixture.abortRead!();
  };
  await expect(
    withPackageBRegisteredPromiseRead(f.root, 'episode-1', author).then((result) => {
      returned.push(result);
      return result;
    }),
  ).rejects.toThrow('TEST native author read aborted');
  expect(deliveries).toBe(1);
  expect(returned).toEqual([]);
  expect(staged).toBeDefined();
  const entries = f.withNativeDb(
    (db) => db.prepare('SELECT record FROM entries').all() as { record: string }[],
  );
  const saved = entries.map((row) => row.record).join('\n');
  expect(saved).not.toContain(staged!.captureId);
  expect(saved).not.toContain(staged!.occurrenceId);
});

it('separates the actual colliding annotation time and occurrence identity strings and preserves cognition target joins', async () => {
  const f = await createPackageBAutomaticFixture(true, undefined, { cognitionOrdinalTimes: true });
  expect(f.completed.state).toBe('completed');
  await withPackageBCaptureRead(f.root, 'episode-1', author, async (_capture, request) => {
    const captured = await capturePackageBAcceptedFacts(request),
      facts = captured.value;
    const cognition = facts.cognition[0],
      binding = cognition.acceptance;
    const target = {
      kind: 'cognition-acquisition' as const,
      cognitionFactId: cognition.factId,
      characterSubjectId: cognition.characterSubjectId,
      claimId: cognition.claimId,
    };
    const collision = 'physical:claim:cognition-acquisition:time';
    expect(collision).toBe(`${'physical:claim'}:${target.kind}:time`);
    const ids = [
      packageBPublicationFactId(binding, { kind: 'annotation', id: collision }),
      packageBPublicationFactId(binding, {
        kind: 'actual-time',
        annotationId: 'physical:claim',
        target,
      }),
      packageBPublicationFactId(binding, { kind: 'occurrence', id: collision }),
    ];
    expect(new Set(ids).size).toBe(3);
    const actualIds = [...facts.cognition, ...facts.actualTime].map((row) => row.factId);
    expect(new Set(actualIds).size).toBe(actualIds.length);
    for (const row of facts.actualTime.filter((row) => row.target.kind !== 'promise-occurrence'))
      expect(row.target).toMatchObject({
        cognitionFactId: cognition.factId,
        characterSubjectId: cognition.characterSubjectId,
        claimId: cognition.claimId,
      });
    await captured.assertCurrent();
  });
});

it('returns an explicit actual-time gap for accepted events in an incomparable domain', async () => {
  const f = await createPackageBAutomaticFixture(true, undefined, { cognitionOrdinalTimes: true });
  expect(f.completed.state).toBe('completed');
  const registered = readPackageBOrdinalDomainRegistrations(f.root);
  const ordinalDomainRef = registered.registrations.find(
    (ref) => ref.domainId === f.ordinalDomain.domainId,
  )!;
  expect(ordinalDomainRef).toBeDefined();
  registered.assertSourcesCurrent();
  const result = await withPackageBRegisteredPromiseRead(f.root, 'episode-1', {
    ...author,
    ordinalDomainRef,
    ordinalPoint: '6',
  });
  expect(result.metadata).toMatchObject({ ok: true, availability: 'available' });
  expect(JSON.parse(result.output)).toMatchObject({
    temporalMode: 'as-of-t',
    actualTimeSelection: 'partial',
    entries: [],
    gaps: expect.arrayContaining(['actual-event-time-incomparable']),
  });
  expect(JSON.stringify(result)).not.toContain('The hidden key');
  expect(JSON.stringify(result)).not.toContain('native:');
});

it('keeps the maximal registry prefix within the complete wire budget with exact omitted counts', async () => {
  const f = await createPackageBAutomaticFixture(true, (fixture) => {
    const doc = loadProject(fixture.root)!;
    doc.promise_registry = promiseRegistrySchema.parse({
      ...doc.promise_registry,
      promises: [
        ...doc.promise_registry!.promises,
        ...Array.from({ length: 5 }, (_, index) => ({
          id: `extra-${index}`,
          title: `Promise ${index}`,
          summary: 'A separate registered promise.',
        })),
      ],
    });
    doc.promise_registry.arrangements = Array.from({ length: 5 }, (_, index) => ({
      id: `extra-plan-${index}`,
      promiseId: `extra-${index}`,
      episodeId: 'episode-1',
      kind: 'plant' as const,
    }));
    saveProject(fixture.root, doc);
  });
  expect(f.completed.state).toBe('completed');
  const full = await withPackageBRegisteredPromiseRead(f.root, 'episode-1', author),
    all = JSON.parse(full.output).entries;
  expect(all).toHaveLength(6);
  const available = Math.ceil(estimateTextTokens(JSON.stringify(full)) * 0.8);
  const budget = { total_tokens: available + 100, output_reserve: 100 };
  const bounded = await withPackageBRegisteredPromiseRead(f.root, 'episode-1', author, { budget });
  const projection = JSON.parse(bounded.output),
    retained = projection.entries.length;
  expect(bounded.metadata?.ok).toBe(true);
  expect(retained).toBeGreaterThan(0);
  expect(retained).toBeLessThan(all.length);
  expect(projection.entries).toEqual(all.slice(0, retained));
  expect(projection.omittedEligible).toBe(all.length - retained);
  expect(bounded.metadata?.omittedEligible).toBe(projection.omittedEligible);
  expect(estimateTextTokens(JSON.stringify(bounded))).toBeLessThanOrEqual(available);
  const next = {
    ...projection,
    entries: [...projection.entries, all[retained]],
    omittedEligible: projection.omittedEligible - 1,
  };
  if (!next.omittedEligible)
    next.gaps = next.gaps.filter((gap: string) => gap !== 'wire-budget-exhausted');
  const nextWire = {
    ...bounded,
    output: JSON.stringify(next),
    metadata: { ...bounded.metadata, omittedEligible: next.omittedEligible },
  };
  expect(estimateTextTokens(JSON.stringify(nextWire))).toBeGreaterThan(available);
});

it('F-A selects the requested chapter before budgeting and keeps future payoff arrangements separate from accepted prose', async () => {
  const f = await createPackageBAutomaticFixture(
    true,
    (fixture) => {
      const doc = loadProject(fixture.root)!;
      doc.promise_registry = promiseRegistrySchema.parse({
        ...doc.promise_registry,
        promises: [
          ...doc.promise_registry!.promises,
          {
            id: 'planned-only',
            title: 'Only an author plan',
            summary: 'Not present in the accepted prose.',
          },
          {
            id: 'later-only',
            title: 'A later promise',
            summary: 'Unrelated to the requested chapter.',
          },
        ],
        arrangements: [
          { id: 'key-later', promiseId: 'promise-key', episodeId: 'episode-2', kind: 'payoff' },
          { id: 'planned-now', promiseId: 'planned-only', episodeId: 'episode-1', kind: 'payoff' },
          { id: 'later-plan', promiseId: 'later-only', episodeId: 'episode-2', kind: 'plant' },
        ],
      });
      saveProject(fixture.root, doc);
    },
    { addTargetChapter: true },
  );
  expect(f.completed.state).toBe('completed');
  const before = readFileSync(path.join(f.root, 'project.yaml'));
  const result = await withPackageBRegisteredPromiseRead(f.root, 'episode-1', author);
  const projection = JSON.parse(result.output);
  expect(projection.entries.map((row: { subject: { id: string } }) => row.subject.id)).toEqual([
    'promise-key',
    'planned-only',
  ]);
  expect(projection).toMatchObject({
    omittedEligible: 0,
    latestAttempt: { status: 'partial' },
    entries: [
      {
        subject: { id: 'promise-key' },
        arrangements: [],
        progress: { stage: 'planted', fulfillment: 'unknown', extent: 'lower-bound' },
        occurrences: [
          {
            groundingRef: {
              sourceRef: { domain: 'chapter-file', sourceId: f.chapterId },
              episodeId: 'episode-1',
            },
          },
        ],
      },
      {
        subject: { id: 'planned-only' },
        arrangements: [{ arrangement: { id: 'planned-now', kind: 'payoff' } }],
        occurrences: [],
        disposition: 'active',
        progress: { stage: 'unknown', fulfillment: 'unknown', coverage: 'unknown' },
      },
    ],
  });
  expect(JSON.stringify(result)).not.toContain('later-only');
  expect(readFileSync(path.join(f.root, 'project.yaml'))).toEqual(before);
  expect(f.automaticCalls).toBe(5);
});

it('F-A does not infer an accepted scene association from an author arrangement or source co-occurrence', async () => {
  const f = await createPackageBAutomaticFixture(true, (fixture) => {
    const doc = loadProject(fixture.root)!;
    doc.promise_registry!.arrangements.push({
      id: 'unresolved-scene-plan',
      promiseId: 'promise-key',
      episodeId: 'episode-1',
      sceneRef: 'unbound-scene',
      kind: 'payoff',
    });
    saveProject(fixture.root, doc);
  });
  expect(f.completed.state).toBe('completed');
  const result = await withPackageBRegisteredPromiseRead(f.root, 'episode-1', author, {
    sceneId: 'unbound-scene',
  });
  expect(JSON.parse(result.output)).toMatchObject({
    ok: true,
    entries: [],
    omittedEligible: 0,
    latestAttempt: { status: 'partial' },
  });
  expect(JSON.stringify(result)).not.toContain('The hidden key');
});

it('F-A refuses a real source edit at final native delivery without saving the stale Promise projection', async () => {
  const f = await createPackageBAutomaticFixture();
  expect(f.completed.state).toBe('completed');
  let captureId: string | undefined;
  packageBReadFixture.afterPromiseRead = (result) => {
    const projection = JSON.parse(result.output);
    expect(projection.entries[0].occurrences).toHaveLength(1);
    captureId = projection.captureId;
  };
  packageBReadFixture.beforePromiseDelivery = () => {
    writeFileSync(
      path.join(f.root, 'chapters/chapter-1.md'),
      'Author changed the actual source before delivery.',
    );
  };
  const result = await withPackageBRegisteredPromiseRead(f.root, 'episode-1', author);
  expect(result.metadata).toMatchObject({ ok: false, readContextStatus: 'unavailable' });
  expect(captureId).toBeDefined();
  expect(JSON.stringify(result)).not.toContain(captureId!);
  const records = f.withNativeDb(
    (db) => db.prepare('SELECT record FROM entries').all() as { record: string }[],
  );
  expect(records.map((row) => row.record).join('\n')).not.toContain(captureId!);
});
