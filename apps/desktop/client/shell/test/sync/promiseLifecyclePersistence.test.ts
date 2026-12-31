import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {
  createEmptyProjectDocument,
  loadProject,
  loadProjectWithQuarantine,
  saveProject,
  prepareProjectSave,
} from '../../main/sync';
import { promiseRegistrySchema, changePromiseArrangement } from '@closure/shared-contracts';
import { PromiseMigrationError } from '@closure/shared-contracts/server';

// Real selected Task5 repository writer/loader and filesystem; no native acceptance/source-authority mock.
// All fixtures remain in the controlled attempt's private TEMP as evidence; no cleanup is performed.
function fixture(extra: Record<string, unknown>) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'promise-domain-persistence-'));
  const file = path.join(root, 'project.yaml');
  const document = createEmptyProjectDocument('旧作品保留', 'novel');
  document.meta.version = 17;
  const raw = { ...document, ...extra };
  writeFileSync(file, YAML.stringify(raw), 'utf8');
  return { root, file, raw, bytes: readFileSync(file) };
}
const legacyPromise = (id: string, status: 'open' | 'fulfilled' | 'abandoned' = 'open') => ({
  id,
  title: id,
  summary: 'Reader expectation',
  status,
  autoFulfill: true,
  notes: '手工原文',
  sourceRefs: ['source-reference'],
  tags: ['old'],
  source_type: 'manual',
});

describe('real old project Promise pre-parse and save round trips', () => {
  it('loads legacy Promise controls and duplicate-natural-key beats, then persists without version/status/plan invention', () => {
    const old = {
      promises: [
        legacyPromise('open'),
        legacyPromise('closed', 'fulfilled'),
        legacyPromise('gone', 'abandoned'),
      ],
      beats: [
        { id: 'first', promiseId: 'open', sceneRef: 'same', kind: 'plant', grounding: '原句' },
        { id: 'second', promiseId: 'open', sceneRef: 'same', kind: 'payoff', note: 'future' },
      ],
      version: 11,
      updatedBy: 'user',
    };
    const f = fixture({
      promise_registry: old,
      field_metadata: { promise_registry: { version: 13, source: 'user', locked: true } },
    });
    const result = loadProjectWithQuarantine(f.root);
    expect(result.quarantined).toBeNull();
    expect(result.document).not.toBeNull();
    const document = result.document!;
    expect(readFileSync(f.file)).toEqual(f.bytes);
    expect(document.promise_registry).toMatchObject({
      beats: old.beats,
      version: 11,
      updatedBy: 'user',
      arrangements: [],
      occurrences: [],
    });
    expect(
      document.promise_registry!.promises.map((row) => [
        row.id,
        row.status,
        row.statusOrigin,
        row.paused,
      ]),
    ).toEqual([
      ['open', 'open', 'legacy-unknown', false],
      ['closed', 'fulfilled', 'legacy-unknown', false],
      ['gone', 'abandoned', 'legacy-unknown', false],
    ]);
    const meta = structuredClone(document.meta);
    const field = structuredClone(document.field_metadata);
    saveProject(f.root, document);
    const reopened = loadProject(f.root)!;
    expect(reopened.promise_registry).toEqual(document.promise_registry);
    expect(reopened.meta).toEqual(meta);
    expect(reopened.field_metadata).toEqual(field);
    expect(readdirSync(f.root).sort()).toEqual(['canon', 'project.yaml']);
  });
  it('retains all retired raw data and invalid rows through actual load/save while preserving established mapping', () => {
    const raw = {
      version: 9,
      updatedBy: 'sync',
      items: [
        {
          id: 'p',
          title: '旧承诺',
          content: '读者期待',
          status: 'partially_resolved',
          plant_ref: 'same',
          target_resolve_ref: 'same',
          source_analysis_id: 'analysis',
          target_resolve_index: 120,
          strength: 9,
          notes: 'original\nnote',
        },
        { bad: true },
      ],
    };
    const f = fixture({ foreshadow_registry: raw });
    const loaded = loadProject(f.root)!;
    expect(loaded.promise_registry!.legacyForeshadowRegistry).toEqual(raw);
    expect(loaded.promise_registry!.promises[0]).toMatchObject({
      status: 'fulfilled',
      statusOrigin: 'legacy-unknown',
    });
    expect(loaded.promise_registry!.beats).toHaveLength(1);
    expect(loaded.promise_registry!.occurrences).toEqual([]);
    saveProject(f.root, loaded);
    const next = loadProject(f.root)!;
    expect(next).toEqual(loaded);
    expect(YAML.parse(readFileSync(f.file, 'utf8'))).not.toHaveProperty('foreshadow_registry');
    expect(next.promise_registry!.legacyForeshadowRegistry).toEqual(raw);
  });
  it.each([null, 23, 'malformed retired payload'])(
    'preserves retired %j through actual load/save',
    (raw) => {
      const f = fixture({ foreshadow_registry: raw });
      const loaded = loadProject(f.root)!;
      saveProject(f.root, loaded);
      expect(loadProject(f.root)!.promise_registry!.legacyForeshadowRegistry).toEqual(raw);
    },
  );
  it('preserves existing Promise precedence, two chapter-only arrangements, binding identity and unresolved targets', () => {
    const value = promiseRegistrySchema.parse({
      promises: [legacyPromise('p')],
      version: 8,
      updatedBy: 'user',
      arrangements: [
        { id: 'a', promiseId: 'p', episodeId: 'real-episode', kind: 'plant', note: 'A' },
        {
          id: 'b',
          promiseId: 'p',
          episodeId: 'deleted-episode',
          sceneRef: 'deleted-scene',
          kind: 'payoff',
          note: 'B',
        },
      ],
    });
    const f = fixture({
      promise_registry: value,
      foreshadow_registry: { items: [{ id: 'other', title: 'ignored', content: 'Old only' }] },
    });
    const loaded = loadProject(f.root)!;
    expect(loaded.promise_registry!.promises.map((row) => row.id)).toEqual(['p']);
    const a = loaded.promise_registry!.arrangements[0];
    loaded.promise_registry = promiseRegistrySchema.parse(
      changePromiseArrangement(loaded.promise_registry!, 'a', a, { ...a, sceneRef: 'real-scene' }),
    );
    saveProject(f.root, loaded);
    const bound = loadProject(f.root)!;
    expect(bound.promise_registry!.arrangements.map((row) => row.id)).toEqual(['a', 'b']);
    expect(bound.promise_registry!.arrangements[1]).toEqual(value.arrangements[1]);
    bound.promise_registry = promiseRegistrySchema.parse(
      changePromiseArrangement(
        bound.promise_registry!,
        'a',
        bound.promise_registry!.arrangements[0],
        a,
      ),
    );
    saveProject(f.root, bound);
    expect(loadProject(f.root)!.promise_registry!.arrangements[0]).toEqual(a);
  });
  it.each([
    { arrangements: null },
    { arrangements: [{ id: 'a', promiseId: 'missing', episodeId: 'e', kind: 'plant' }] },
    { promises: [{ ...legacyPromise('p', 'fulfilled'), statusOrigin: 'author', paused: true }] },
    { legacyForeshadowRegistry: { original: 1 } },
  ])(
    'refuses invalid supplied/colliding Promise data before quarantine without changing original bytes %j',
    (corrupt) => {
      const f = fixture({
        promise_registry: { promises: [legacyPromise('p')], ...corrupt },
        ...(Object.hasOwn(corrupt, 'legacyForeshadowRegistry')
          ? { foreshadow_registry: { original: 2 } }
          : {}),
      });
      expect(() => loadProjectWithQuarantine(f.root)).toThrow(PromiseMigrationError);
      try {
        loadProject(f.root);
      } catch (error) {
        expect((error as PromiseMigrationError).diagnostics.length).toBeGreaterThan(0);
        const raw = f.raw as Record<string, unknown>;
        expect((error as PromiseMigrationError).original).toMatchObject({
          meta: raw.meta,
          ...(Object.hasOwn(raw, 'foreshadow_registry')
            ? { foreshadow_registry: raw.foreshadow_registry }
            : {}),
        });
        expect((error as PromiseMigrationError).original).toMatchObject({
          promise_registry: {
            ...(raw.promise_registry as Record<string, unknown>),
            promises: (
              raw.promise_registry as { promises: Record<string, unknown>[] }
            ).promises.map((p) => ({ ...p, ratingScope: 'general' })),
          },
        });
      }
      expect(readFileSync(f.file)).toEqual(f.bytes);
      expect(readdirSync(f.root)).toEqual(['project.yaml']);
    },
  );
  it('keeps absent registry absent and preserves the selected one-shot prepared writer/byte accounting', () => {
    const f = fixture({});
    const loaded = loadProject(f.root)!;
    expect(loaded.promise_registry).toBeUndefined();
    const prepared = prepareProjectSave(f.root, loaded);
    // Sharded v2 save writes project.yaml plus canon/*.yaml shards, so byteLength exceeds monolithic YAML.
    expect(prepared.byteLength).toBeGreaterThanOrEqual(
      Buffer.byteLength(YAML.stringify(loaded), 'utf8'),
    );
    prepared.commit();
    expect(() => prepared.commit()).toThrow('expired');
    expect(loadProject(f.root)).toEqual(loaded);
  });
  it('round-trips multiple stable occurrence claims with separate domain, operation, set and locator identities', () => {
    const f = fixture({});
    const loaded = loadProject(f.root)!;
    const hash = 'b'.repeat(64);
    const occurrence = (id: string, offset: number, kind: 'plant' | 'payoff') => ({
      id,
      promiseId: 'p',
      episodeId: 'chapter',
      sceneRef: 'scene',
      kind,
      publicationSetId: 'successful-set',
      semanticClaim: { conclusion: 'undetermined', basisRefs: [] },
      groundingRef: {
        version: 1,
        sourceRef: {
          work: { namespace: 'project', workId: loaded.meta.id, registryId: '10000' },
          domain: 'chapter-file',
          sourceId: 'chapter',
          clock: 'chapter-file-sha',
          revision: hash,
        },
        episodeId: 'chapter',
        candidate: { runId: 'run', chapterId: 'chapter', candidateSha256: hash },
        author: {
          kind: 'manual-chapter',
          operation: {
            projectPath: f.root,
            sessionId: 'session',
            originalRequestId: 'native-operation',
          },
          inputEntryId: 'input',
          packetSha256: hash,
        },
        landing: { occurrenceKey: 'native-locator-key', paramsHash: hash },
        span: {
          coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
          bodyStart: offset,
          bodyEnd: offset + 2,
          fullStart: offset,
          fullEnd: offset + 2,
          spanSha256: hash,
        },
      },
    });
    const arrangement = {
      id: 'removed-arrangement',
      promiseId: 'p',
      episodeId: 'chapter',
      kind: 'plant' as const,
    };
    loaded.promise_registry = promiseRegistrySchema.parse({
      promises: [legacyPromise('p')],
      arrangements: [arrangement],
      occurrences: [
        { ...occurrence('domain-1', 1, 'plant'), arrangementId: arrangement.id },
        occurrence('domain-2', 10, 'payoff'),
      ],
    });
    loaded.promise_registry = promiseRegistrySchema.parse(
      changePromiseArrangement(loaded.promise_registry, arrangement.id, arrangement, undefined),
    );
    saveProject(f.root, loaded);
    const reopened = loadProject(f.root)!;
    const expectedRegistry = {
      ...loaded.promise_registry!,
      promises: loaded.promise_registry!.promises.map((p) => ({
        ...p,
        category: 'other',
        ratingScope: 'general',
        milestones: [
          {
            id: 'domain-1',
            beat: 'plant',
            episodeId: 'chapter',
            sceneId: 'scene',
            sourceRef: 'chapter',
            track: 'manuscript_claimed',
          },
          {
            id: 'domain-2',
            beat: 'payoff',
            episodeId: 'chapter',
            sceneId: 'scene',
            sourceRef: 'chapter',
            track: 'manuscript_claimed',
          },
        ],
      })),
    };
    expect(reopened.promise_registry).toEqual(expectedRegistry);
    expect(
      reopened.promise_registry!.occurrences.map((row) => [
        row.id,
        row.groundingRef.span.bodyStart,
      ]),
    ).toEqual([
      ['domain-1', 1],
      ['domain-2', 10],
    ]);
    expect(reopened.promise_registry!.promises[0].status).toBe('open');
    expect(reopened.promise_registry!.arrangements).toEqual([]);
    expect(reopened.promise_registry!.occurrences[0].arrangementId).toBe('removed-arrangement');
    expect(reopened.promise_registry!.occurrences[1]).not.toHaveProperty('arrangementId');
    saveProject(f.root, reopened);
    expect(loadProject(f.root)!.promise_registry!.occurrences).toEqual(
      reopened.promise_registry!.occurrences,
    );
  });
});
