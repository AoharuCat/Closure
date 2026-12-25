import { disposeNativeAxisCompletionFixtures } from './fixtures/nativeAxisCompletionFixture';
import {
  withPackageBCaptureRead,
  withPackageBRegisteredStoryRead,
} from './fixtures/packageBCaptureReadFixture';
import { createPackageBAutomaticFixture } from './fixtures/packageBAutomaticFixture';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadProject, saveProject } from '../main/sync';
import {
  assetCardSchema,
  canonicalSourceRefJson,
  sameSourceIdentity,
  sameSourceRevision,
  type ReadContextSelection,
  type SourceAnnotationCandidate,
  type ResolvedModel,
} from '@closure/shared-contracts';
import { readEvidenceHandleSchema } from '@closure/shared-contracts/agent-tools';
import { sourceAnnotationCandidateSchema } from '@closure/shared-contracts/server';
import { reindexChapter } from '../main/db/chapterChunkIndexer';
import { getDb } from '@closure/storage-engine/db';
import * as vectors from '../main/db/vectorIntegration';
import {
  cognitionTimeWithinReadBound,
  NarrativeReadScope,
} from '../main/db/narrativeReadQualification';
import { assembleEvidence, expandEvidence } from '../main/db/retrievalEvidenceAssembly';
import { ALLOWED_CHAPTER_IDS_MAX, searchClosure } from '../main/db/closureRetrieval';
import { resolveRetrievalNames } from '@closure/storage-engine/db/retrievalIdentity';
import * as modelsGateway from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { upsertWorldSubject } from '../main/db/worldStateRepository';
import { readPackageBOrdinalDomainRegistrations } from '../main/narrativeTime/packageBOrdinalDomains';
import type { PackageBSourceCaptureRequest } from '../main/narrativeTime/packageBSourceCapture';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';
import { queryStoryHandler } from '../main/ipc/toolHandlers/closureHandlers';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { NativeResearchManifestCapture } from '@closure/pi-runtime-host/runtime/piDurable/nativeResearchManifest';

// Keep the installed writer/read/manifest path; the existing route fixture
// accepts its draft without running unrelated review/extraction stages.
vi.mock('../../../agent/src/nodes/chapter-chain', async (original) => {
  const module = await original<typeof import('../../../agent/src/nodes/chapter-chain')>();
  const makeStubRoute = (): import('../../../agent/src/contracts/run').ChainNodeDef => ({
    id: 'route-agent',
    checkpointStage: 'final',
    node: {
      contract: null,
      run: async () => ({
        stateKey: 'route_decision',
        artifact: {
          decision: 'accept_as_truth',
          reason: 'Bounded configured writer fixture',
        },
      }),
    },
  });
  return {
    ...module,
    CHAPTER_CHAIN_LOOPS: [{ from: 'draft-writer-agent', through: 'route-agent', cap: 0 }],
    createChapterChainNodes: (
      ...args: Parameters<typeof module.createChapterChainNodes>
    ): import('../../../agent/src/contracts/run').ChainNodeDef[] => {
      const writer = module
        .createChapterChainNodes(...args)
        .find((node) => node.id === 'draft-writer-agent');
      if (!writer) throw new Error('TEST installed writer missing');
      return [
        { id: writer.id, node: writer.node, checkpointStage: writer.checkpointStage },
        makeStubRoute(),
      ];
    },
    createStandardChapterChainNodes: (
      ...args: Parameters<typeof module.createStandardChapterChainNodes>
    ): ReturnType<typeof module.createStandardChapterChainNodes> => {
      const standard = module.createStandardChapterChainNodes(...args);
      const writer = standard.chain.find((node) => node.id === 'draft-writer-agent');
      if (!writer) throw new Error('TEST installed writer missing');
      return {
        ...standard,
        loops: [{ from: 'draft-writer-agent', through: 'route-agent', cap: 0 }],
        chain: [
          { id: writer.id, node: writer.node, checkpointStage: writer.checkpointStage },
          makeStubRoute(),
        ],
      };
    },
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeNativeAxisCompletionFixtures();
});

const params = {
  query: 'disclosed',
  strategy: 'fts_only',
  total_tokens: 32768,
  output_reserve: 256,
};
const published = () =>
  createPackageBAutomaticFixture(true, undefined, {
    newClaimTarget: true,
    addTargetChapter: true,
    cognitionOrdinalTimes: true,
  });

/** Extend only the offline extractor response. These raw locators must still pass
 * the real native source binder, publisher, accepted question and read capture. */
async function publishedRepairEvidence() {
  const excerpts = [
    'Mira disclosed a red key with 龍骨 at ordinal 6.',
    'Mira disclosed a second red key with 龍骨 at ordinal 6.',
  ];
  const tail = ' Unqualified same-paragraph trailing secret.';
  const locators: SourceAnnotationCandidate['source'][] = [];
  const createGateway = modelsGateway.createGatewayModels;
  vi.spyOn(modelsGateway, 'createGatewayModels').mockImplementation((options = {}) => {
    const dispatch = options.gatewayDispatch;
    if (!dispatch) return createGateway(options);
    return createGateway({
      ...options,
      gatewayDispatch: async (call) => {
        const response = await dispatch(call);
        if (!response.text.startsWith('{')) return response;
        const payload = JSON.parse(response.text);
        const annotations = z
          .object({ sourceAnnotations: sourceAnnotationCandidateSchema.array() })
          .safeParse(payload);
        if (!annotations.success) return response;
        const cognitive = annotations.data.sourceAnnotations.find((value) => value.cognition);
        if (!cognitive?.cognition?.disclosure?.time) return response;
        const cognition = cognitive.cognition,
          disclosure = cognition.disclosure!;
        const candidates = [0, 0, 0, 1].map((index, duplicate) =>
          sourceAnnotationCandidateSchema.parse({
            ...cognitive,
            id: `repair-disclosure-${duplicate}`,
            cognition: {
              ...cognition,
              disclosure: {
                ...disclosure,
                source: locators[index],
                time: { ...disclosure.time, source: locators[index] },
              },
            },
          }),
        );
        return { ...response, text: JSON.stringify({ ...payload, sourceAnnotations: candidates }) };
      },
    });
  });
  const f = await createPackageBAutomaticFixture(
    true,
    (original) => {
      const file = path.join(original.root, 'chapters/chapter-1.md');
      let body = readFileSync(file, 'utf8');
      for (const quote of excerpts) {
        const bodyStart = body.length + 1;
        body += ` ${quote}`;
        locators.push({ quote, bodyStart, bodyEnd: body.length });
      }
      writeFileSync(file, body + tail);
    },
    { newClaimTarget: true, addTargetChapter: true, cognitionOrdinalTimes: true },
  );
  expect(f.completed.state, JSON.stringify(f.completed)).toBe('completed');
  expect(
    (await reindexChapter(f.projectId, f.root, 'chapter-1', { resolveModel: () => null })).outcome,
  ).toBe('written');
  return { ...f, excerpts, locators, tail };
}

function ordinalChoice(
  f: Awaited<ReturnType<typeof published>>,
  point = '6',
  cardId = 'card-mira',
): ReadContextSelection {
  const registration = readPackageBOrdinalDomainRegistrations(f.root);
  const ref = registration.registrations.find(
    (value) => value.domainId === f.ordinalDomain.domainId,
  );
  if (!ref) throw new Error('TEST actual ordinal registration missing');
  return {
    version: 1,
    hBoundary: 'target-chapter',
    pov: 'character',
    characterSubjectId: cardId,
    ordinalDomainRef: ref,
    ordinalPoint: point,
  };
}

it('normal configured character Story child inherits the selected owner and completes its writer with genuine publication sources', async () => {
  const f = await published();
  expect(f.completed.state, JSON.stringify(f.completed)).toBe('completed');
  expect(
    (await reindexChapter(f.projectId, f.root, 'chapter-1', { resolveModel: () => null })).outcome,
  ).toBe('written');
  let completedDelivery = false,
    retainedStory = false,
    captures = 0;
  const deliver = NativeResearchManifestCapture.prototype.delivery;
  vi.spyOn(NativeResearchManifestCapture.prototype, 'delivery').mockImplementation(function (
    this: NativeResearchManifestCapture,
    input,
    result,
  ) {
    completedDelivery =
      input.operation?.role === 'writer-selfcheck' && result.status === 'completed';
    try {
      return deliver.call(this, input, result);
    } finally {
      completedDelivery = false;
    }
  });
  const archive = NarrativeReadScope.prototype.assertArchiveSourcesCurrent;
  vi.spyOn(NarrativeReadScope.prototype, 'assertArchiveSourcesCurrent').mockImplementation(
    function (this: NarrativeReadScope) {
      archive.call(this);
      if (
        completedDelivery &&
        this.host.nativeTurnReference?.toolOccurrence?.toolName === 'recall_story'
      )
        retainedStory = true;
    },
  );
  const result = await withPackageBCaptureRead(
    f.root,
    'episode-2',
    ordinalChoice(f),
    async (captureSource, request) => {
      expect(request.toolOccurrence.toolName).toBe('recall_story');
      const context = await actualContext(request);
      expect(context.readContext!.sessionId).not.toBe(request.sessionId);
      const capture = await captureSource({ ...request, episodeId: 'episode-1' });
      captures++;
      expect(capture.value.context).toEqual(context.readContext);
      expect(capture.value.acceptedFacts.cognition).toHaveLength(1);
      expect(capture.value.acceptedFacts.cognition[0].acceptance.operation).toEqual(
        f.action.operation,
      );
      expect(capture.value.bodySource).toBeUndefined();
      await capture.assertCurrent();
      capture.assertFinalSourcesCurrent();
      const response = await handleToolExecute({ toolId: 'query_story', ...context });
      expect(response.metadata?.ok, JSON.stringify(response)).toBe(true);
      expect(response.metadata?.count).toBe(1);
      expect(JSON.stringify(response)).not.toContain(f.acquisitionQuote);
      return response;
    },
    params,
    'query_story',
    true,
  );
  expect(captures).toBe(1);
  expect(result.metadata?.researchArchiveRead).toBeDefined();
  expect(retainedStory).toBe(true);
}, 120000);

/** Reopen the real live Story context; no context/proof DTO is supplied by the test. */
async function actualContext(
  request: PackageBSourceCaptureRequest,
  signal = request.signal,
): Promise<ToolHandlerContext> {
  const read = {
    projectPath: request.projectPath,
    sessionId: request.sessionId,
    originalRequestId: request.originalRequestId,
    toolOccurrence: request.toolOccurrence,
    source: 'ordinary' as const,
  };
  const resolution = await nativeDialoguePorts.readNativeReadContext!(read);
  if (resolution.status !== 'qualified')
    throw new Error(`TEST actual native Story context refused:${resolution.reason}`);
  return {
    projectDir: request.projectPath,
    sessionId: request.sessionId,
    params,
    abort: signal,
    nativeTurnReference: {
      sessionId: request.sessionId,
      originalRequestId: request.originalRequestId,
      toolOccurrence: request.toolOccurrence,
    },
    readContext: resolution.context,
    validateReadContext: async () => {
      signal.throwIfAborted();
      const current = await nativeDialoguePorts.readNativeReadContext!({
        ...read,
        expectedContextSha256: resolution.context.contextSha256,
      });
      signal.throwIfAborted();
      if (
        current.status !== 'qualified' ||
        current.context.contextSha256 !== resolution.context.contextSha256
      )
        throw new Error('TEST actual native Story context changed');
    },
  };
}

it('captures genuine character cognition through the Story occurrence, retaining private dependencies and final source assertions', async () => {
  const f = await published();
  expect(f.completed.state, JSON.stringify(f.completed)).toBe('completed');
  const result = await withPackageBCaptureRead(
    f.root,
    'episode-2',
    {
      version: 1,
      hBoundary: 'target-chapter',
      pov: 'character',
      characterSubjectId: 'card-mira',
      storyTime: 6,
    },
    async (captureSource, request) => {
      expect(request.toolOccurrence.toolName).toBe('query_story');
      // episode-1 is a narrower source lookup under the genuine episode-2 H.
      const capture = await captureSource({ ...request, episodeId: 'episode-1' });
      expect(capture.value.worldSource).toBeUndefined();
      expect(capture.value.bodySource).toBeUndefined();
      expect(capture.value.acceptedFacts.promises).toEqual([]);
      expect(capture.value.acceptedFacts.cognition).toHaveLength(1);
      const fact = capture.value.acceptedFacts.cognition[0];
      expect(fact).toMatchObject({
        characterCardId: 'card-mira',
        characterSubjectId: 'character:mira-world',
        claim: { subjectId: 'item:new-key', path: '/hidden', value: true },
        publication: { status: 'current' },
      });
      expect(fact.acceptance.operation).toEqual(f.action.operation);
      expect(fact.acceptance.packetHash).toBe(f.action.expectedPacketHash);
      expect(fact.acceptance.operation).not.toEqual(f.operation);
      const times = capture.value.acceptedFacts.actualTime;
      expect(times).toHaveLength(2);
      for (const [kind, tick] of [
        ['cognition-acquisition', '5'],
        ['cognition-disclosure', '6'],
      ]) {
        const time = times.find((value) => value.target.kind === kind)!;
        expect(time).toMatchObject({
          captureId: fact.captureId,
          contextSha256: fact.contextSha256,
          target: {
            cognitionFactId: fact.factId,
            characterSubjectId: fact.characterSubjectId,
            claimId: fact.claimId,
          },
          assertion: { original: { precision: 'ordinal' }, value: { kind: 'exact', tick } },
        });
        // An actual accepted time still cannot reinterpret the legacy clock.
        expect(cognitionTimeWithinReadBound(capture.value.context.t, time.assertion)).toBe(false);
      }
      const document = capture.value.documentSource.ref;
      const dependency = fact.publication.dependencies.find((value) =>
        sameSourceIdentity(value.ref, document),
      );
      expect(document).toMatchObject({ domain: 'project-document', sourceId: 'project.yaml' });
      expect(dependency).toBeDefined();
      expect(sameSourceRevision(dependency!.ref, document)).toBe(true);
      expect(dependency!.qualification.status).toBe('current');
      expect(dependency!.qualification.expected).toBeDefined();
      expect(capture.sourceKeys).toContain(
        canonicalSourceRefJson(dependency!.qualification.expected!),
      );
      await capture.assertCurrent();
      capture.assertFinalSourcesCurrent();
      const file = path.join(f.root, 'chapters/chapter-1.md');
      writeFileSync(file, `${f.prose}\nChanged after the last await.`);
      try {
        expect(() => capture.assertFinalSourcesCurrent()).toThrow();
      } finally {
        writeFileSync(file, f.prose);
      }
      return { facts: capture.value.acceptedFacts.cognition.length };
    },
    params,
    'query_story',
  );
  expect(result.facts).toBe(1);
});

it('refuses to expose the indexed parent or borrow Promise time under a genuine legacy character Story context', async () => {
  const f = await published();
  expect(f.completed.state, JSON.stringify(f.completed)).toBe('completed');
  expect(
    (await reindexChapter(f.projectId, f.root, 'chapter-1', { resolveModel: () => null })).outcome,
  ).toBe('written');
  const result = await withPackageBRegisteredStoryRead(
    f.root,
    'episode-2',
    {
      version: 1,
      hBoundary: 'target-chapter',
      pov: 'character',
      characterSubjectId: 'card-mira',
      storyTime: 6,
    },
    params,
  );
  expect(result.metadata?.ok, JSON.stringify(result)).toBe(true);
  expect(result.metadata?.count).toBe(0);
  expect(JSON.stringify(result)).not.toContain(f.eventQuote);
  expect(JSON.stringify(result)).not.toContain(f.acquisitionQuote);
  expect(result.metadata?.readContext).toMatchObject({ t: { kind: 'ordinal-bound', ceiling: 6 } });
});

it('does not capture an otherwise accepted cognition annotation outside its published H', async () => {
  const f = await published();
  expect(f.completed.state, JSON.stringify(f.completed)).toBe('completed');
  await withPackageBCaptureRead(
    f.root,
    'episode-1',
    {
      version: 1,
      hBoundary: 'target-chapter',
      pov: 'character',
      characterSubjectId: 'card-mira',
      storyTime: 6,
    },
    async (captureSource, request) => {
      const capture = await captureSource(request);
      expect(capture.value.acceptedFacts.cognition).toEqual([]);
      expect(capture.value.acceptedFacts.actualTime).toEqual([]);
      expect(capture.value.bodySource).toBeUndefined();
      expect(capture.value.gaps).toContain('chapter-outside-scope-or-unavailable');
      await capture.assertCurrent();
      capture.assertFinalSourcesCurrent();
    },
    params,
    'query_story',
  );
});

it('does not infer cognition from saved names and prose without an accepted annotation', async () => {
  const f = await createPackageBAutomaticFixture(false, undefined, {
    newClaimTarget: true,
    addTargetChapter: true,
    cognitionOrdinalTimes: true,
  });
  expect(f.completed.state, JSON.stringify(f.completed)).toBe('completed');
  expect(f.prose).toContain('Mira learned');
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
    async (captureSource, request) => {
      const capture = await captureSource({ ...request, episodeId: 'episode-1' });
      expect(capture.value.acceptedFacts.cognition).toEqual([]);
      expect(capture.value.acceptedFacts.actualTime).toEqual([]);
      expect(capture.value.bodySource).toBeUndefined();
      expect(capture.value.worldSource).toBeUndefined();
      await capture.assertCurrent();
      capture.assertFinalSourcesCurrent();
    },
    params,
    'query_story',
  );
});

it('delivers only the covered disclosure through a genuinely accepted ordinal character Story context', async () => {
  const f = await published();
  expect(f.completed.state, JSON.stringify(f.completed)).toBe('completed');
  expect(
    (await reindexChapter(f.projectId, f.root, 'chapter-1', { resolveModel: () => null })).outcome,
  ).toBe('written');
  const registration = readPackageBOrdinalDomainRegistrations(f.root);
  const ref = registration.registrations.find(
    (value) => value.domainId === f.ordinalDomain.domainId,
  )!;
  expect(ref).toBeDefined();
  const sql = vi.spyOn(getDb(), 'prepare');
  const dense = vi.spyOn(vectors, 'searchWriterVectors');
  const writerEntries = vi.spyOn(vectors, 'qualifyWriterEntries');
  const result = await withPackageBRegisteredStoryRead(
    f.root,
    'episode-2',
    {
      version: 1,
      hBoundary: 'target-chapter',
      pov: 'character',
      characterSubjectId: 'card-mira',
      ordinalDomainRef: ref,
      ordinalPoint: '6',
    },
    params,
  );
  const disclosure = f.prose.slice(f.prose.indexOf('Mira disclosed'));
  expect(result.metadata?.ok, JSON.stringify(result)).toBe(true);
  expect(result.metadata?.count).toBe(1);
  expect(result.metadata?.hits).toEqual([
    expect.objectContaining({
      bodyText: disclosure,
      chapterId: 'chapter-1',
      charStart: f.prose.indexOf('Mira disclosed'),
      charEnd: f.prose.length,
    }),
  ]);
  expect(result.metadata?.readContext).toMatchObject({
    t: { kind: 'actual-ordinal-bound', ordinalDomainRef: ref, point: '6' },
    pov: { kind: 'character', cardId: 'card-mira', subjectId: 'character:mira-world' },
  });
  expect(JSON.stringify(result)).not.toContain(f.eventQuote);
  expect(JSON.stringify(result)).not.toContain(f.acquisitionQuote);
  expect(JSON.stringify(result)).not.toContain('Target chapter must never leak');
  expect(sql.mock.calls.some(([statement]) => /\bentry_fts\b/u.test(statement))).toBe(false);
  expect(dense).not.toHaveBeenCalled();
  expect(writerEntries).not.toHaveBeenCalled();
}, 90000);

it('refuses before disclosure T and ignores query text that exists only outside the accepted disclosure', async () => {
  const f = await published();
  expect(f.completed.state, JSON.stringify(f.completed)).toBe('completed');
  await reindexChapter(f.projectId, f.root, 'chapter-1', { resolveModel: () => null });
  for (const [point, query] of [
    ['5', 'disclosed'],
    ['6', 'hidden'],
  ]) {
    const result = await withPackageBRegisteredStoryRead(
      f.root,
      'episode-2',
      ordinalChoice(f, point),
      { ...params, query },
    );
    expect(result.metadata?.ok, JSON.stringify(result)).toBe(true);
    expect(result.metadata?.count).toBe(0);
    expect(result.metadata?.readContext).toMatchObject({
      t: { kind: 'actual-ordinal-bound', point },
    });
    expect(JSON.stringify(result)).not.toContain(f.acquisitionQuote);
    expect(JSON.stringify(result)).not.toContain(f.eventQuote);
  }
}, 90000);

it('does not lend the accepted cognition to a different genuinely selected character', async () => {
  const f = await createPackageBAutomaticFixture(
    true,
    (original) => {
      const doc = loadProject(original.root)!;
      doc.asset_cards!.push(
        assetCardSchema.parse({ id: 'card-other', type: 'character', name: 'Other' }),
      );
      saveProject(original.root, doc);
      upsertWorldSubject(original.projectId, {
        id: 'character:other-world',
        type: 'character',
        name: 'Other',
        sourceCardId: 'card-other',
        firstSeenStoryTime: 0,
      });
    },
    { newClaimTarget: true, addTargetChapter: true, cognitionOrdinalTimes: true },
  );
  expect(f.completed.state, JSON.stringify(f.completed)).toBe('completed');
  await reindexChapter(f.projectId, f.root, 'chapter-1', { resolveModel: () => null });
  const result = await withPackageBRegisteredStoryRead(
    f.root,
    'episode-2',
    ordinalChoice(f, '6', 'card-other'),
    params,
  );
  expect(result.metadata?.ok, JSON.stringify(result)).toBe(true);
  expect(result.metadata?.count).toBe(0);
  expect(result.metadata?.readContext).toMatchObject({
    pov: { cardId: 'card-other', subjectId: 'character:other-world' },
  });
  expect(JSON.stringify(result)).not.toContain(f.acquisitionQuote);
  expect(JSON.stringify(result)).not.toContain('Mira disclosed');
}, 90000);

it('keeps actual disclosure handles and expansion within accepted coverage and rejects a wider or stale handle', async () => {
  const f = await published();
  expect(f.completed.state, JSON.stringify(f.completed)).toBe('completed');
  await reindexChapter(f.projectId, f.root, 'chapter-1', { resolveModel: () => null });
  await withPackageBCaptureRead(
    f.root,
    'episode-2',
    ordinalChoice(f),
    async (_capture, request) => {
      const ctx = await actualContext(request);
      const response = await queryStoryHandler(ctx);
      expect(response.metadata?.ok, JSON.stringify(response)).toBe(true);
      expect(response.metadata?.count).toBe(1);
      const entries = z
        .array(z.object({ handle: readEvidenceHandleSchema }))
        .parse(response.metadata?.entries);
      const handle = entries[0].handle;
      const scope = await NarrativeReadScope.open(f.projectId, ctx);
      await scope.prepareEntries();
      const expansion = await expandEvidence(handle, scope, params);
      expect(expansion.expandedSpan).toEqual({
        start: f.prose.indexOf('Mira disclosed'),
        end: f.prose.length,
      });
      expect(expansion.output).toContain(f.prose.slice(f.prose.indexOf('Mira disclosed')));
      expect(expansion.output).not.toContain(f.acquisitionQuote);
      expect(expansion.output).not.toContain(f.eventQuote);
      await expect(
        expandEvidence({ ...handle, charStart: handle.charStart - 1 }, scope, params),
      ).rejects.toThrow('evidence-anchor-outside-entry');
      await expect(
        expandEvidence({ ...handle, sourceRevision: '0'.repeat(64) }, scope, params),
      ).rejects.toThrow('evidence-source-changed');
      scope.assertSourcesCurrent();
      ctx.assertSourceOccurrenceDelivery!();
    },
    params,
    'query_story',
  );
}, 90000);

it('retains sticky actual producer source refusal in the synchronous final delivery callback', async () => {
  const f = await published();
  expect(f.completed.state, JSON.stringify(f.completed)).toBe('completed');
  await reindexChapter(f.projectId, f.root, 'chapter-1', { resolveModel: () => null });
  await withPackageBCaptureRead(
    f.root,
    'episode-2',
    ordinalChoice(f),
    async (_capture, request) => {
      const ctx = await actualContext(request);
      const response = await queryStoryHandler(ctx);
      expect(response.metadata?.ok, JSON.stringify(response)).toBe(true);
      expect(response.metadata?.count).toBe(1);
      const final = ctx.assertSourceOccurrenceDelivery!;
      expect(final).toBeTypeOf('function');
      await Promise.resolve();
      final();
      const file = path.join(f.root, 'chapters/chapter-1.md');
      writeFileSync(file, `${f.prose}\nChanged after the handler returned.`);
      try {
        expect(final).toThrow();
      } finally {
        writeFileSync(file, f.prose);
      }
      // Restoring bytes is cleanup, never revival of this retained publication witness.
      expect(final).toThrow('native-publication-read-chapter-drift');
    },
    params,
    'query_story',
  );
}, 90000);

it('preserves the exact caller abort after the last await of an actual disclosure delivery', async () => {
  const f = await published();
  expect(f.completed.state, JSON.stringify(f.completed)).toBe('completed');
  await reindexChapter(f.projectId, f.root, 'chapter-1', { resolveModel: () => null });
  await withPackageBCaptureRead(
    f.root,
    'episode-2',
    ordinalChoice(f),
    async (_capture, request) => {
      const caller = new AbortController();
      const ctx = await actualContext(request, AbortSignal.any([request.signal, caller.signal]));
      const response = await queryStoryHandler(ctx);
      expect(response.metadata?.ok, JSON.stringify(response)).toBe(true);
      expect(response.metadata?.count).toBe(1);
      const final = ctx.assertSourceOccurrenceDelivery!;
      expect(final).toBeTypeOf('function');
      await Promise.resolve();
      final();
      const reason = new Error('TEST caller cancelled after the last await');
      caller.abort(reason);
      const cancelled = vi.fn(final);
      expect(cancelled).toThrow(reason);
      expect(cancelled.mock.results[0].value).toBe(reason);
    },
    params,
    'query_story',
  );
}, 90000);

it('repairs accepted excerpt dedup before limits, active rerank and same-paragraph expansion without losing final guards', async () => {
  const f = await publishedRepairEvidence();
  const queryParams = { ...params, query: '"red key"' };
  await withPackageBCaptureRead(
    f.root,
    'episode-2',
    ordinalChoice(f),
    async (captureSource, request) => {
      const ctx = await actualContext(request);
      ctx.params = queryParams;
      const scope = await NarrativeReadScope.open(f.projectId, ctx);
      const eligibleEntryIds = await scope.prepareEntries();
      const covered = [...scope.coveredEntries.values()];
      expect(covered).toHaveLength(2);
      expect(covered.map((entry) => entry.hit.bodyText).sort()).toEqual([...f.excerpts].sort());
      expect(covered.map((entry) => entry.basis.supportingFacts.length).sort()).toEqual([1, 3]);
      expect(
        new Set(covered.flatMap((entry) => entry.basis.supportingFacts.map((fact) => fact.factId)))
          .size,
      ).toBe(4);
      expect(covered[0].basis.sourceRef).toEqual(covered[1].basis.sourceRef);
      expect(new Set(covered.map((entry) => `${entry.basis.start}:${entry.basis.end}`)).size).toBe(
        2,
      );
      const options = {
        coveredEntries: scope.coveredEntries,
        eligibleEntryIds,
        signal: ctx.abort,
        k: 2,
        topN: 2,
        revalidate: () => scope.revalidate(),
      };
      const lexicalQueries = Array.from({ length: 7 }, (_, index) => `absent-variant-${index}`);
      // Original plus seven variants exhaust the established eight-query bound.
      expect(
        await searchClosure(f.projectId, 'absent-original', {
          ...options,
          lexicalQueries: [...lexicalQueries, '龍骨'],
        }),
      ).toEqual([]);
      expect(await searchClosure(f.projectId, '龍骨', { ...options, lexicalQueries })).toHaveLength(
        2,
      );
      await expect(
        searchClosure(f.projectId, queryParams.query, {
          ...options,
          allowedChapterIds: Array.from(
            { length: ALLOWED_CHAPTER_IDS_MAX + 1 },
            (_, index) => `chapter-${index}`,
          ),
        }),
      ).rejects.toThrow('closure-retrieval:allowed-chapter-ids-over-bound');
      const model: ResolvedModel = {
        keyId: 'owned',
        modelId: 'repair-rerank',
        protocol: 'openai-compatible',
        baseUrl: 'http://owned.invalid',
        apiKey: 'TEST',
        capability: 'rerank',
      };
      const rerank = vi.fn(
        async (
          _model: ResolvedModel,
          originalQuery: string,
          documents: string[],
          signal?: AbortSignal,
        ) => {
          expect(originalQuery).toBe(queryParams.query);
          expect(documents).toHaveLength(2);
          expect([...documents].sort()).toEqual([...f.excerpts].sort());
          expect(documents.join('')).not.toContain(f.tail);
          expect(documents.join('')).not.toContain(f.acquisitionQuote);
          signal!.throwIfAborted();
          return [0.25, 0.9];
        },
      );
      const selections: Array<{ basis: unknown; assertCurrent: () => void }> = [];
      const hits = await searchClosure(
        f.projectId,
        queryParams.query,
        {
          ...options,
          allowedChapterIds: ['chapter-1'],
          rerankIdentity: {
            projectId: f.projectId,
            requestId: request.originalRequestId,
            logicalQueryId: request.toolOccurrence.callId,
            priority: 'foreground',
            signal: ctx.abort,
          },
          onArchiveSelection: (basis, assertCurrent) => selections.push({ basis, assertCurrent }),
        },
        { resolveRerankModel: () => model, rerank },
      );
      expect(rerank).toHaveBeenCalledOnce();
      expect(hits).toHaveLength(2);
      expect(new Set(hits.map((hit) => hit.entryId)).size).toBe(2);
      expect(hits.map((hit) => hit.rerankScore)).toEqual([0.9, 0.25]);
      expect(selections).toHaveLength(1);
      expect(selections[0].basis).toEqual({
        kind: 'accepted-disclosure-excerpts',
        entries: covered
          .slice()
          .sort((a, b) => a.hit.entryId.localeCompare(b.hit.entryId))
          .map((entry) => entry.basis),
        rerank: expect.objectContaining({
          state: 'succeeded',
          model: model.modelId,
          target: expect.any(String),
        }),
      });
      const accepted = await captureSource({ ...request, episodeId: 'episode-1' });
      for (const entry of covered) {
        expect(entry.basis.kind).toBe('accepted-character-disclosure');
        for (const support of entry.basis.supportingFacts) {
          const fact = accepted.value.acceptedFacts.cognition.find(
            (value) => value.factId === support.factId,
          )!;
          expect(fact).toBeDefined();
          expect(support.publication).toEqual(fact.publication.product);
          expect(support.publication.domain).toBe('world-generation');
          expect(support.claimId).toBe(fact.claimId);
        }
        expect(
          f.locators.some(
            (locator) =>
              locator.bodyStart === entry.basis.start && locator.bodyEnd === entry.basis.end,
          ),
        ).toBe(true);
        entry.assertCurrent();
      }
      selections[0].assertCurrent();
      const assembled = assembleEvidence(hits, queryParams.query, scope, params, '');
      expect(assembled.hits).toHaveLength(2);
      expect(assembled.entries.every((entry) => entry.parentContext === 'truncated')).toBe(true);
      expect(assembled.output).not.toContain(f.tail);
      for (const entry of assembled.entries) {
        const original = hits.find((hit) => hit.entryId === entry.entryId)!;
        expect(entry.window.text).toBe(original.bodyText);
        expect(original.charStart! + entry.window.end).toBe(original.charEnd);
        expect(entry.handle!.charEnd).toBe(original.charEnd);
        const expanded = await expandEvidence(entry.handle!, scope, params);
        expect(expanded.expandedSpan).toEqual({ start: original.charStart, end: original.charEnd });
        expect(expanded.truncated).toBe(true);
        expect(expanded.output).toContain(original.bodyText);
        expect(expanded.output).not.toContain(f.tail);
        expect(expanded.output).not.toContain(f.acquisitionQuote);
      }
      const response = await queryStoryHandler(ctx);
      expect(response.metadata?.ok, JSON.stringify(response)).toBe(true);
      expect(response.metadata?.count).toBe(2);
      expect(JSON.stringify(response)).not.toContain(f.tail);
      const chapterFile = path.join(f.root, 'chapters/chapter-1.md');
      const chapter = readFileSync(chapterFile, 'utf8');
      ctx.assertSourceOccurrenceDelivery!();
      const doc = loadProject(f.root)!;
      const beforeRegistrationChange = structuredClone(doc);
      doc.scene_graph!.narrativeTime!.anchors.find(
        (anchor) => anchor.domain.domainId === f.ordinalDomain.domainId,
      )!.domain.revision = '2';
      saveProject(f.root, doc);
      try {
        await Promise.resolve();
        expect(readFileSync(chapterFile, 'utf8')).toBe(chapter);
        expect(selections[0].assertCurrent).toThrow();
        expect(() => scope.assertSourcesCurrent()).toThrow();
        expect(ctx.assertSourceOccurrenceDelivery!).toThrow();
      } finally {
        saveProject(f.root, beforeRegistrationChange);
      }
    },
    queryParams,
    'query_story',
  );
}, 90000);

it.each([
  ['龙骨', 2],
  ['"red key"', 2],
  ['"red lock"', 0],
] as const)(
  'repairs accepted excerpt traditional and exact phrase admission through the registered Story handler: %s',
  async (query, count) => {
    const f = await publishedRepairEvidence();
    const sql = vi.spyOn(getDb(), 'prepare');
    const dense = vi.spyOn(vectors, 'searchWriterVectors');
    const writerEntries = vi.spyOn(vectors, 'qualifyWriterEntries');
    const resolved = resolveRetrievalNames('龙骨', []);
    expect(resolved.originalQuery).toBe('龙骨');
    expect(resolved.variants).toContain('龍骨');
    const response = await withPackageBRegisteredStoryRead(f.root, 'episode-2', ordinalChoice(f), {
      ...params,
      query,
    });
    expect(response.metadata?.ok, JSON.stringify(response)).toBe(true);
    expect(response.metadata?.count, query).toBe(count);
    expect(JSON.stringify(response)).not.toContain(f.tail);
    expect(JSON.stringify(response)).not.toContain(f.acquisitionQuote);
    expect(sql.mock.calls.some(([statement]) => /\bentry_fts\b/u.test(statement))).toBe(false);
    expect(dense).not.toHaveBeenCalled();
    expect(writerEntries).not.toHaveBeenCalled();
  },
  60000,
);
