import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type { SourceRef } from '@closure/shared-contracts';
import type {
  NarrativeEntryProof,
  NarrativeReadScope,
} from '../main/db/narrativeReadQualification';
import { captureSdkNwmScopeView, sdkNwmGenerationPayload } from '../main/graphRag/scopeView';

const currentSource = vi.hoisted(() => ({ observe: vi.fn(), qualify: vi.fn(), assert: vi.fn() }));
vi.mock('../main/fs/sourceObserver', () => ({
  observeSourceLive: currentSource.observe,
  qualifySource: currentSource.qualify,
  assertQualifiedSourceReadsCurrent: currentSource.assert,
}));
const work = { namespace: 'project' as const, registryId: '00001', workId: 'synthetic-book' };
const chapter: SourceRef = {
  work,
  domain: 'chapter-file',
  sourceId: 'chapter',
  clock: 'chapter-file-sha',
  revision: 'a'.repeat(64),
};
const document: SourceRef = {
  work,
  domain: 'project-document',
  sourceId: 'project.yaml',
  clock: 'project-document-version',
  revision: '1',
  contentHash: 'b'.repeat(64),
};
const publication: SourceRef = {
  work,
  domain: 'world-generation',
  sourceId: 'episode',
  clock: 'source-generation',
  revision: '1:published',
};
const opened: Database.Database[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  vi.clearAllMocks();
});

function fixture(character = false) {
  const db = new Database(':memory:');
  opened.push(db);
  db.exec('CREATE TABLE closure_entry(project_id TEXT,entry_id TEXT,body_text TEXT)');
  db.prepare('INSERT INTO closure_entry VALUES(?,?,?)').run(
    '00001',
    'parent',
    'SECRET-Alpha-FUTURE',
  );
  const context = {
    projectPath: 'C:/synthetic-only',
    workId: work.workId,
    sessionId: 'request-one',
    contextSha256: 'request-one',
    target: { episodeId: 'target', chapterId: 'target' },
    h: { kind: 'chapter-bounded', targetOrdinal: 2, includeTargetPreEdit: false },
    t: { kind: 'unknown', reason: 'not-selected' },
    pov: character
      ? { kind: 'character', subjectId: 'person', cardId: 'card' }
      : { kind: 'reader' },
    presentationOrder: { orderedEpisodeIds: ['episode', 'target'] },
  } as NarrativeReadScope['context'];
  const id = character ? 'disclosure' : 'parent';
  const proof = {
    entryId: id,
    sourceRef: chapter,
    label: 'eligible' as const,
    byteStatus: 'verified-current' as const,
    indexHash: null,
    charStart: character ? 7 : 0,
    charEnd: character ? 12 : 19,
  };
  const proofs = new Map<string, NarrativeEntryProof>([[id, proof]]);
  const coveredEntries = new Map();
  if (character)
    coveredEntries.set(id, {
      hit: { bodyText: 'Alpha' },
      basis: {
        start: 7,
        end: 12,
        sourceRef: chapter,
        kind: 'accepted-character-disclosure',
        supportingFacts: [
          {
            factId: 'fact',
            claimId: 'claim',
            characterCardId: 'card',
            characterSubjectId: 'person',
            acquisitionTimeId: 'a',
            disclosureTimeId: 'd',
            publication,
          },
        ],
      },
      assertCurrent: vi.fn(),
    });
  const archive = () => ({
    context: {
      projectPath: context.projectPath,
      workId: context.workId,
      target: context.target,
      h: context.h,
      t: context.t,
      pov: context.pov,
      presentationOrder: context.presentationOrder,
      ratingTrack: 'all_ages' as const,
      allowAdult: false,
    },
    sources: [chapter],
    products: [],
    generations: [],
    summaries: [],
    entries: [{ id: 'parent', snapshot: 'exact retained row' }],
  });
  const scope = {
    projectId: '00001',
    context,
    proofs,
    coveredEntries,
    prepareEntries: vi.fn(async () => [id]),
    referenceBody: vi.fn(() => undefined),
    archiveReadBasis: archive,
    revalidate: vi.fn(async () => {}),
    assertSourcesCurrent: vi.fn(),
  };
  currentSource.observe.mockReturnValue({ ok: true, observation: { ref: document } });
  currentSource.qualify.mockResolvedValue({
    status: 'current',
    expected: document,
    observed: document,
  });
  return { db, scope };
}

it('constructs a character physical graph from only the actually covered excerpt', async () => {
  const f = fixture(true);
  const captured = await captureSdkNwmScopeView({ ...f, branchId: 'main' });
  expect(captured.chunks).toEqual([
    { id: 'disclosure', text: 'Alpha', source: chapter, span: { start: 7, end: 12 } },
  ]);
  expect(captured.sources).toContainEqual(publication);
  expect(captured.chunks[0]?.text).not.toContain('SECRET');
  expect(captured.chunks[0]?.text).not.toContain('FUTURE');
  expect(f.scope.revalidate).toHaveBeenCalled();
  captured.assertCurrent();
  currentSource.observe.mockReturnValue({
    ok: true,
    observation: { ref: { ...document, contentHash: 'f'.repeat(64) } },
  });
  expect(captured.assertCurrent).toThrow('context-source-changed');
});

it('reuses normalized scope/source keys across request IDs while isolating a different POV', async () => {
  const f = fixture();
  const one = await captureSdkNwmScopeView({ ...f, branchId: 'main' });
  f.scope.context.sessionId = 'request-two';
  f.scope.context.contextSha256 = 'request-two';
  const two = await captureSdkNwmScopeView({ ...f, branchId: 'main' });
  expect(two.scopeKey).toBe(one.scopeKey);
  expect(two.sourceSetSha256).toBe(one.sourceSetSha256);
  f.scope.context.pov = { kind: 'author' };
  const author = await captureSdkNwmScopeView({ ...f, branchId: 'main' });
  expect(author.scopeKey).not.toBe(one.scopeKey);
});

it('keeps the complete inventory and refuses a producer that drops qualified chunks', async () => {
  const f = fixture();
  const capture = await captureSdkNwmScopeView({ ...f, branchId: 'main' });
  expect(() =>
    sdkNwmGenerationPayload({
      capture,
      generationId: 'new',
      recipes: { extraction: 'e', embedding: 'v' },
      projection: { chunks: [], entities: [], relations: [] },
    }),
  ).toThrow('projection-chunk-inventory-mismatch');
});

it('reports a verified setting with no SourceRef as a gap without fabricating a project-document chunk', async () => {
  const f = fixture();
  f.scope.proofs.clear();
  f.scope.proofs.set('setting', {
    entryId: 'setting',
    label: 'eligible',
    byteStatus: 'verified-current',
    indexHash: null,
    charStart: 0,
    charEnd: 5,
  });
  const captured = await captureSdkNwmScopeView({ ...f, branchId: 'main' });
  expect(captured.chunks).toEqual([]);
  expect(captured.gaps).toEqual([{ entryId: 'setting', reason: 'source-reference-unavailable' }]);
});
