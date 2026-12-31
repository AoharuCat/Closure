import path from 'node:path';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  assetCardsSchema,
  assetCardTypeSchema,
  buildNativeReadContext,
  projectDocumentSchema,
  type EntryHit,
} from '@closure/shared-contracts';

// Existing trusted-host seam: actual project readers/observers and SQLite;
// no native grant is fabricated and no model or network resource is installed.
const fixture = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => fixture.home,
    default: { ...actual, homedir: () => fixture.home },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
}));

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { canonicalJsonHash, canonicalJsonString } from '@closure/shell-core/core/storeRuntimeCore';
import {
  materializeAssetCardSource,
  assetCardIndexMatches,
  readAssetCardSource,
  stripAssetCardSecretsFromJsonText,
  ASSET_CARD_COORDINATES,
  ASSET_CARD_TEXT_RECIPE,
} from '../main/db/assetCardSource';
import { reindexAssetCards } from '../main/db/assetCardsIndexer';
import { NarrativeReadScope } from '../main/db/narrativeReadQualification';
import { assembleEvidence } from '../main/db/retrievalEvidenceAssembly';
import { captureSdkNwmScopeView } from '../main/graphRag/scopeView';
import { VECTOR_POLICIES } from '../main/db/vectorIntegration';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import { rmBestEffort } from './rmBestEffort';

describe('canonical card source coordinates', () => {
  it('preserves all eight types and migrated/custom JSON in exact, disjoint UTF-16 array spans', () => {
    const cards = assetCardTypeSchema.options.map((type, i) => ({
      id: `card-${i}`,
      type,
      name: `Card ${i}🌏`,
      details: { migrated: ['line\n"quoted"', '', null, 7, true], custom: { nested: '完整' } },
    }));
    const source = materializeAssetCardSource(cards);
    expect(source.text).toBe(canonicalJsonString(cards));
    expect(VECTOR_POLICIES.cards).toBe(ASSET_CARD_TEXT_RECIPE);
    let previousEnd = 0;
    for (const [i, card] of source.cards.entries()) {
      expect(source.text.slice(card.start, card.end)).toBe(card.body);
      expect(JSON.parse(card.body)).toEqual(cards[i]);
      expect(card.start).toBe(previousEnd + 1);
      expect(card.end - card.start).toBe(card.body.length);
      expect(Buffer.byteLength(card.body)).toBeGreaterThan(card.body.length);
      previousEnd = card.end;
    }
    expect(source.cards.at(-1)!.end).toBe(source.text.length - 1);
    const reversed = materializeAssetCardSource([...cards].reverse());
    expect(reversed.cards.at(-1)!.hash).not.toBe(source.cards[0].hash);
    expect(() => materializeAssetCardSource([cards[0], cards[0]])).toThrow('duplicate-card-id');
  });

  it('requires rebuilding flattened bodies, missing coordinates and old recipe hashes', () => {
    const card = materializeAssetCardSource([{ id: 'one', type: 'rule', name: 'One' }]).cards[0];
    const row = {
      entry_id: card.id,
      entry_type: card.type,
      name: card.name,
      status: card.status,
      body_text: card.body,
      char_start: card.start,
      char_end: card.end,
      content_hash: card.hash,
    };
    expect(assetCardIndexMatches(row, card)).toBe(true);
    expect(assetCardIndexMatches({ ...row, content_hash: null }, card)).toBe(true); // truthful FTS-only
    expect(assetCardIndexMatches({ ...row, body_text: 'One' }, card)).toBe(false);
    expect(assetCardIndexMatches({ ...row, char_start: null, char_end: null }, card)).toBe(false);
    expect(
      assetCardIndexMatches({ ...row, content_hash: canonicalJsonHash({ body: card.body }) }, card),
    ).toBe(false);
  });
});

describe('official card producer to qualified hybrid/SDK source', () => {
  let projectDir: string, projectId: string;
  let doc: ReturnType<typeof projectDocumentSchema.parse>;
  const episodes = [{ id: 'ep', index: 1, title: 'Target' }];

  beforeEach(async () => {
    fixture.home = mkdtempSync(path.join(tmpdir(), 'canonical-card-source-'));
    projectDir = path.join(fixture.home, 'project');
    mkdirSync(projectDir, { recursive: true });
    doc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('Card fixture', 'novel'),
      episode_outlines: episodes,
      novel: { chapters: [{ id: 'ch', title: 'Target', sort_order: 0, sections: [] }] },
      asset_cards: assetCardsSchema.parse(
        assetCardTypeSchema.options.map((type) => ({
          id: `card-${type}`,
          type,
          name: type,
          details: { retained: `private-${type}-🌏` },
        })),
      ),
    });
    allowPath(projectDir);
    saveProject(projectDir, doc);
    ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(projectDir),
      path: path.resolve(projectDir),
    });
    projectId = getProject(path.resolve(projectDir))!.projectId;
    await reindexAssetCards(projectDir); // no provider owner: real FTS-only publication
  });
  afterEach(() => {
    closeDb();
    resetSqliteVecState();
    rmBestEffort(fixture.home);
  });

  function host(
    pov: 'author' | 'reader' | 'character' = 'author',
    planning = true,
  ): ToolHandlerContext {
    const built = buildNativeReadContext({
      selection: {
        version: 1,
        hBoundary: planning ? 'whole-book-author-plan' : 'target-chapter',
        pov,
        ...(pov === 'character' ? { characterSubjectId: 'card-character' } : {}),
      },
      projectPath: projectDir,
      workId: doc.meta.id,
      sessionId: 'card-seam',
      originalRequestId: 'original',
      targetEpisodeId: 'ep',
      episodeOutlines: episodes,
      novelChapters: doc.novel!.chapters,
      characterCardIds: ['card-character'],
      characterSubjects: [{ cardId: 'card-character', subjectId: 'subject-character' }],
      storyTimeEndByEpisode: [],
      provenance: { source: 'manual-chapter', manualActionId: 'fixture-host' },
      hash: (value) => canonicalJsonHash(value as never),
    });
    if (!built.ok) throw new Error(built.reason);
    return {
      projectDir,
      sessionId: 'card-seam',
      params: {},
      abort: new AbortController().signal,
      readContext: built.context,
      validateReadContext: async () => undefined,
    };
  }

  it('publishes one canonical representation and original creative-field proof for every card', async () => {
    const source = readAssetCardSource(projectDir, projectId);
    const scope = await NarrativeReadScope.open(projectId, host());
    const captured = await captureSdkNwmScopeView({ db: getDb(), scope, branchId: 'fixture' });
    expect(captured.chunks).toHaveLength(8);
    expect(captured.gaps).toEqual([]);
    expect(scope.archiveReadBasis().sources).toContainEqual(source.ref);
    for (const card of source.cards) {
      const row = getDb()
        .prepare('SELECT * FROM closure_entry WHERE entry_id=?')
        .get(card.id) as Parameters<typeof assetCardIndexMatches>[0] & {
        source_proof_json: string;
      };
      expect(assetCardIndexMatches(row, card)).toBe(true);
      expect(JSON.parse(row.source_proof_json).original.value).toBe(JSON.stringify(card.original));
      const proof = scope.proofs.get(card.id)!;
      expect(proof.sourceRef).toEqual(source.ref);
      expect(proof.sourceRepresentation).toEqual({
        kind: 'canonical-asset-card-json',
        recipe: ASSET_CARD_TEXT_RECIPE,
        coordinateSpace: ASSET_CARD_COORDINATES,
        cardId: card.id,
      });
      expect(scope.referenceBody(card.id)).toBe(source.text);
      expect(source.text.slice(proof.charStart, proof.charEnd)).toBe(row.body_text);
      expect(captured.chunks.find((chunk) => chunk.id === card.id)).toMatchObject({
        text: row.body_text,
        span: { start: card.start, end: card.end },
        source: source.ref,
      });
    }
  });

  it('does not expose author profiles to reader or character bounded reads', async () => {
    for (const pov of ['reader', 'character'] as const) {
      const scope = await NarrativeReadScope.open(projectId, host(pov, false));
      expect(await scope.prepareEntries()).toEqual([]);
      expect(scope.diagnostics.exclusions['aggregate-disclosure-unverified']).toBe(8);
      expect(scope.referenceBody('card-character')).toBeUndefined();
    }
  });

  it('allows bounded-author reads of non-future asset cards', async () => {
    const scope = await NarrativeReadScope.open(projectId, host('author', false));
    const prepared = await scope.prepareEntries();
    expect(prepared).toHaveLength(8);
    expect(scope.referenceBody('card-character')).toContain('private-character-🌏');
  });

  it('requires explicit producer rebuilding of old material and revalidates field hashes after qualification', async () => {
    getDb()
      .prepare(
        'UPDATE closure_entry SET body_text=?,char_start=NULL,char_end=NULL WHERE entry_id=?',
      )
      .run('flattened legacy', 'card-character');
    const old = await NarrativeReadScope.open(projectId, host());
    await old.prepareEntries();
    expect(old.proofs.has('card-character')).toBe(false);
    expect(old.diagnostics.exclusions['asset-card-index-rebuild-required']).toBe(1);
    await reindexAssetCards(projectDir);
    const scope = await NarrativeReadScope.open(projectId, host());
    await scope.prepareEntries();
    expect(scope.proofs.size).toBe(8);
    doc.asset_cards![0].name = 'Changed without incrementing the field version';
    saveProject(projectDir, doc);
    expect(() => scope.assertSourcesCurrent()).toThrow(/source-changed/);
    await expect(scope.revalidate()).rejects.toThrow(/source-changed/);
  });

  it('keeps semantic previews inside the card and uses get_entry rather than a chapter handle', async () => {
    const source = readAssetCardSource(projectDir, projectId),
      card = source.cards[0];
    const scope = await NarrativeReadScope.open(projectId, host());
    await scope.prepareEntries();
    const hit: EntryHit = {
      entryId: card.id,
      projectId,
      entryType: card.type,
      sourceKind: 'setting_card',
      name: card.name,
      bodyText: card.body,
      visibility: 'known',
      score: 1,
      charStart: card.start,
      charEnd: card.end,
    };
    const result = assembleEvidence(
      [hit],
      'unrelated semantic concept',
      scope,
      { total_tokens: 20000, output_reserve: 512 },
      'scope',
      source.text.length,
    );
    expect(result.hits[0].bodyText).toBe(card.body);
    expect(result.entries[0]).toMatchObject({
      parentContext: 'complete',
      sourceRepresentation: { recipe: ASSET_CARD_TEXT_RECIPE },
      window: { match: 'semantic-chunk' },
      fullEntry: { tool: 'get_entry', params: { entry_id: card.id } },
    });
    expect(result.entries[0].handle).toBeUndefined();
    expect(result.output).not.toContain('private-location');
    expect(result.output).toContain('非YAML偏移');
  });

  it('P1-6: 分离 secrets/innerTruth/hiddenFace 到 publicBody 并持久化非 known visibility，不把秘密向量化', async () => {
    const projectDir = mkdtempSync(path.join(fixture.home, 'proj-secrets-'));
    allowPath(projectDir);
    try {
      const projectId = ensureProject({
        name: 'SecretsProj',
        type: 'novel',
        localFingerprint: projectDir,
        path: projectDir,
      }).projectId;
      const doc = createEmptyProjectDocument('SecretsProj', 'novel');
      doc.asset_cards = [
        {
          id: 'card-known-secret',
          type: 'character',
          name: '林夜',
          status: 'draft',
          personality: { coreTraits: ['沉稳'], innerTruth: '隐秘皇族复仇者' },
          secrets: { surface: '孤儿学徒', truth: '真身为前朝皇子' },
          masqueradeIdentities: [
            { personaId: 'p-1', codename: '夜枭', layer: 'hidden_mastermind' },
          ],
        },
        {
          id: 'card-hidden-only',
          type: 'character',
          name: '幕后黑手',
          status: 'draft',
          visibility: 'hidden',
          summary: '最终反派信息',
        },
      ] as unknown as typeof doc.asset_cards;
      saveProject(projectDir, doc);

      const source = readAssetCardSource(projectDir, projectId);
      const knownCard = source.byId.get('card-known-secret')!;
      const hiddenCard = source.byId.get('card-hidden-only')!;

      expect(knownCard.visibility).toBe('known');
      expect(knownCard.secretFields).toEqual(
        expect.arrayContaining(['secrets', 'masqueradeIdentities', 'personality.innerTruth']),
      );
      expect(knownCard.publicBody).toContain('沉稳');
      expect(knownCard.publicBody).not.toContain('前朝皇子');
      expect(knownCard.publicBody).not.toContain('夜枭');
      expect(knownCard.publicBody).not.toContain('隐秘皇族复仇者');

      expect(hiddenCard.visibility).toBe('hidden');
      expect(hiddenCard.publicBody).toBe('');
      expect(stripAssetCardSecretsFromJsonText(hiddenCard.body, hiddenCard.visibility)).toBeNull();
      const strippedKnown = stripAssetCardSecretsFromJsonText(knownCard.body, knownCard.visibility);
      expect(strippedKnown).not.toBeNull();
      expect(strippedKnown!).not.toContain('前朝皇子');

      await reindexAssetCards(projectDir, { force: true });
      const rowKnown = getDb()
        .prepare('SELECT visibility, body_text FROM closure_entry WHERE entry_id=?')
        .get('card-known-secret') as { visibility: string; body_text: string };
      const rowHidden = getDb()
        .prepare('SELECT visibility, model FROM closure_entry WHERE entry_id=?')
        .get('card-hidden-only') as { visibility: string; model: string | null };
      expect(rowKnown.visibility).toBe('known');
      expect(rowHidden.visibility).toBe('hidden');
      expect(rowHidden.model).toBeNull();
    } finally {
      revokePath(projectDir);
    }
  });
});
