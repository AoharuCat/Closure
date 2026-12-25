import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, unlinkSync, renameSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import type {
  EmbeddingInput,
  EmbeddingRequestContext,
  EmbeddingResult,
} from '@closure/pi-runtime-host/model/localEmbedding/types';
import { openSettingLinkQualificationReadonly } from '../main/db/settingLinkQualification';

const root = path.resolve(process.argv[2]!),
  phase = process.argv[3];
assert(phase === 'write' || phase === 'reopen');
assert.equal(path.resolve(homedir()), path.join(root, 'home'));
const reports: Array<{ name: string; passed: true }> = [];
const run = async (name: string, action: () => void | Promise<void>) => {
  await action();
  reports.push({ name, passed: true });
  console.log(JSON.stringify({ name, passed: true }));
};
const a = path.join(root, 'work-a'),
  b = path.join(root, 'work-b');
const file = path.join(a, 'settings/lore.md'),
  otherFile = path.join(b, 'settings/lore.md');
const legacyFile = path.join(a, 'settings/legacy.md'),
  zeroFile = path.join(a, 'settings/zero.md');
const prose = (linked = '[hero, Alias, hero]', title = 'Lore') =>
  `---\nid: lore\ntype: setting\nsummary: Curated source\nlinked_entities: ${linked}\n---\n# ${title}\nOriginal authored setting prose.\n`;
const noRemote = {
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('implicit model forbidden');
  },
};

async function main() {
  if (phase === 'reopen') {
    // This branch has no import of the hot original writer, singleton DB, Host or vector owner.
    const state = JSON.parse(readFileSync(path.join(root, 'expected-sg.json'), 'utf8')) as {
      database: string;
      projectId: string;
      otherProjectId: string;
      entryId: string;
      legacyEntryId: string;
      zeroEntryId: string;
      expectedRows: unknown;
      originalProject: string;
    };
    const reader = openSettingLinkQualificationReadonly(state.database);
    const qualify = () => reader.qualify(a, state.projectId);
    await run('cold-positive-full-membership', () => {
      const result = qualify();
      assert.equal(result.documentQualifications.get(state.entryId)?.status, 'current');
      assert.equal(result.qualifications.size, 3);
      result.assertCurrent();
    });
    await run('cold-legacy-null-and-zero-completion', async () => {
      const result = qualify();
      assert.equal(result.documentQualifications.get(state.legacyEntryId)?.status, 'unverified');
      assert.equal(result.empty.status, 'unverified');
      assert.match(result.empty.reason, /witness-missing/);
      const Database = (await import('better-sqlite3')).default;
      const { readSettingLinkSource } = await import(
        '@closure/storage-engine/db/settingLinkSource'
      );
      const sql = new Database(state.database, { readonly: true, fileMustExist: true });
      try {
        const zero = readSettingLinkSource(sql, a, zeroFile, state.projectId);
        assert.equal(zero.input.entryId, state.zeroEntryId);
        assert.equal(zero.input.relativePath, 'settings/zero.md');
        assert.equal(zero.parsed.frontmatter.linked_entities, undefined);
        assert.equal(
          (
            sql
              .prepare(
                'SELECT COUNT(*) n FROM closure_relation WHERE project_id=? AND src_entry_id=?',
              )
              .get(state.projectId, state.zeroEntryId) as { n: number }
          ).n,
          0,
        );
        assert.equal(
          (
            sql
              .prepare('SELECT source_kind FROM closure_entry WHERE entry_id=?')
              .get(state.zeroEntryId) as { source_kind: string }
          ).source_kind,
          'setting_md',
        );
        assert.equal(result.documentQualifications.get(state.zeroEntryId)?.status, 'current');
        assert.deepEqual(
          result.bases.find((basis) => basis.input.entryId === state.zeroEntryId)?.edges,
          [],
        );
      } finally {
        sql.close();
      }
    });
    await run('cold-cross-work-identity-refusal', () => {
      const result = reader.qualify(b, state.projectId);
      assert.notEqual(result.documentQualifications.get(state.entryId)?.status, 'current');
      const own = reader.qualify(b, state.otherProjectId);
      assert([...own.qualifications.values()].every((x) => x.status === 'current'));
    });
    await run('cold-same-version-bytes-and-aba', () => {
      const original = readFileSync(path.join(a, 'project.yaml'));
      writeFileSync(
        path.join(a, 'project.yaml'),
        Buffer.concat([original, Buffer.from('\n# same-version edit\n')]),
      );
      assert.equal(qualify().documentQualifications.get(state.entryId)?.status, 'stale');
      writeFileSync(path.join(a, 'project.yaml'), original);
      assert.equal(
        qualify().documentQualifications.get(state.entryId)?.status,
        'stale',
        'same bytes do not recover the original descriptor fingerprint',
      );
    });
    await run('cold-final-file-window-and-readonly', async () => {
      const own = reader.qualify(b, state.otherProjectId);
      const original = readFileSync(otherFile);
      writeFileSync(otherFile, Buffer.concat([original, Buffer.from('\nChanged after read\n')]));
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.throws(() => own.assertCurrent(), /source-changed/);
      writeFileSync(otherFile, original);
    });
    await run('cold-positive-close-no-hot-initialization', () => {
      reader.close();
      assert(reader.closed);
    });
  } else {
    const { createRecipe, describeEmbeddingRecipe } = await import(
      '@closure/pi-runtime-host/model/localEmbedding/recipe'
    );
    const { createLocalResources } = await import('@closure/shell-core/core/localResources');
    const { vectorDigest } = await import('@closure/storage-engine/db/vectorStore');
    const recipe = createRecipe({
      mode: 'local',
      selectionRevision: 'sg-numeric',
      dimension: 128,
      build: {
        transformers: '4.3.2',
        ort: '1.31.1',
        platform: 'win32',
        arch: 'x64',
        provider: 'cpu',
        nativePayloadSha256: vectorDigest({ numericComponent: 'SG', realModel: false }),
      },
    });
    let documentHook: (() => void | Promise<void>) | undefined;
    let documents = 0;
    const provider = {
      descriptor: describeEmbeddingRecipe(recipe),
      async embed(
        context: EmbeddingRequestContext,
        inputs: readonly EmbeddingInput[],
      ): Promise<EmbeddingResult> {
        assert(inputs.length <= 8 && inputs.every((x) => x.kind === 'document'));
        documents += inputs.length;
        await documentHook?.();
        return {
          projectId: context.projectId,
          requestId: context.requestId,
          indexGeneration: context.indexGeneration,
          selectionRevision: context.selectionRevision,
          epoch: 1,
          recipe,
          inputs: inputs.map((input) => ({ kind: input.kind })),
          usage: { kind: 'local', providerTokens: 'unknown' },
          vectors: inputs.map(() => [1, ...new Array<number>(127).fill(0)]),
        };
      },
    };
    const dbModule = await import('@closure/storage-engine/db');
    const registry = await import('@closure/storage-engine/db/projectRepository');
    const local = await import('../main/sync');
    const contracts = await import('@closure/shared-contracts');
    const settings = await import('../main/db/settingMdIndexer');
    const cards = await import('../main/db/assetCardsIndexer');
    const vectors = await import('../main/db/vectorIntegration');
    const qualification = await import('../main/db/settingLinkQualification');
    const pure = await import('@closure/storage-engine/db/settingLinks');
    const relations = await import('../main/db/relationIndexer');
    const linkSource = await import('@closure/storage-engine/db/settingLinkSource');
    const { SqliteVecVectorStore } = await import(
      '@closure/storage-engine/db/sqliteVecVectorStore'
    );
    const { vectorPayloadKey } = await import('@closure/storage-engine/db/vectorStore');
    const { queryRelationsHandler } = await import('../main/ipc/toolHandlers/closureHandlers');
    const { allowPath } = await import('@closure/shell-core/core/pathGuard');
    const { settingLinkNativeScope } = await import('./settingLinkNativeScope');
    const db = dbModule.getDb();
    for (const directory of [a, b]) {
      mkdirSync(path.join(directory, 'settings'), { recursive: true });
      allowPath(directory);
      const doc = local.createEmptyProjectDocument(path.basename(directory));
      doc.episode_outlines = contracts.episodeOutlinesSchema.parse([
        { id: 'ep', index: 0, title: 'Reference' },
      ]);
      doc.novel = {
        chapters: [{ id: 'chapter', title: 'Reference', sort_order: 0, sections: [] }],
      };
      doc.asset_cards = contracts.assetCardsSchema.parse([
        { id: 'hero', type: 'character', name: 'Hero', basics: { aliases: [' Alias ', 'shared'] } },
        { id: 'other', type: 'character', name: 'Other', basics: { aliases: ['shared'] } },
      ]);
      local.saveProject(directory, doc);
      registry.ensureProject({
        name: path.basename(directory),
        type: 'novel',
        localFingerprint: path.resolve(directory),
        path: path.resolve(directory),
      });
    }
    const projectId = registry.getProject(a)!.projectId,
      otherProjectId = registry.getProject(b)!.projectId;
    const entryId = settings.settingEntryId(projectId, 'lore'),
      legacyEntryId = settings.settingEntryId(projectId, 'legacy');
    const zeroEntryId = settings.settingEntryId(projectId, 'zero');
    let genuineCrossWorkDenied = false,
      genuineZeroRead = false;
    let providerAlive = false;
    const install = () => {
      providerAlive = true;
      vectors.installVectorIntegration({
        directory: path.join(root, 'lance'),
        provider,
        selectionRevision: 'sg-numeric',
        assertCurrent: () => {
          assert(providerAlive);
        },
        unload: async () => {
          providerAlive = false;
        },
        resources: createLocalResources(),
      });
    };
    install();
    const readRows = () =>
      db
        .prepare(
          "SELECT * FROM closure_relation WHERE project_id=? AND source='setting_link' ORDER BY relation_id",
        )
        .all(projectId);
    const current = () =>
      qualification.qualifySettingLinkIndex(db, a, projectId).documentQualifications.get(entryId);
    const repair = async () => {
      documentHook = undefined;
      await settings.reindexSettingMd(a, file, noRemote);
      assert.equal(current()?.status, 'current');
    };
    const projectBytes = () => readFileSync(path.join(a, 'project.yaml'));
    await run('schema-and-original-producer-transaction', async () => {
      assert(
        (db.pragma('table_info(closure_relation)') as Array<{ name: string }>).some(
          (x) => x.name === 'basis_json',
        ),
      );
      writeFileSync(file, prose());
      writeFileSync(otherFile, prose('[other]'));
      await cards.reindexAssetCards(a, noRemote);
      await cards.reindexAssetCards(b, noRemote);
      assert(await settings.reindexSettingMd(a, file, noRemote));
      await settings.reindexSettingMd(b, otherFile, noRemote);
      const rows = readRows() as Array<{ basis_json: string }>;
      assert.equal(rows.length, 1);
      const basis = JSON.parse(rows[0].basis_json);
      assert.equal(basis.input.relativePath, 'settings/lore.md');
      assert.equal(basis.edges.length, 1);
      assert.equal(current()?.status, 'current');
      assert(documents > 0);
    });
    await run('lookup-original-last-win-raw-and-first-target', async () => {
      const lookup = pure.buildSettingCardLookup([
        { id: 'a', name: ' N ', basics: { aliases: [' same '] } },
        { id: 'b', name: 'B', basics: { aliases: ['same'] } },
      ]);
      const unknown: string[] = [];
      assert.deepEqual(
        pure.resolveSettingLinkTargets(['N', 'a', ' same ', 'same', 'b'], lookup, (raw) =>
          unknown.push(raw),
        ),
        ['a', 'b'],
      );
      assert.deepEqual(unknown, [' same ']);
      assert.deepEqual(
        settings.resolveSettingLinks(['N', 'a', 'same', 'b'], lookup, { projectId, entryId }),
        ['a', 'b'],
      );
      const emptyFile = path.join(a, 'settings/.md');
      writeFileSync(emptyFile, '# No stable ID\n');
      const before = JSON.stringify(readRows()),
        beforeDocuments = documents;
      try {
        assert.equal(await settings.reindexSettingMd(a, emptyFile, noRemote), false);
        assert.equal(JSON.stringify(readRows()), before);
        assert.equal(documents, beforeDocuments);
        assert.equal(
          db.prepare('SELECT entry_id FROM closure_entry WHERE entry_id=?').get(`${projectId}:`),
          undefined,
        );
      } finally {
        unlinkSync(emptyFile);
      }
    });
    await run('actual-graph-wrapper-real-native-author-scope', async () => {
      const originalProject = local.loadProject(a)!;
      const mixedProject = local.loadProject(a)!;
      const mixedFile = path.join(a, 'settings/mixed.md'),
        mixedEntryId = settings.settingEntryId(projectId, 'mixed');
      mixedProject.asset_cards = contracts.assetCardsSchema.parse([
        ...mixedProject.asset_cards!.map((card) =>
          card.id === 'other' ? { ...card, summary: 'O'.repeat(9000) } : card,
        ),
        { id: 'sg-start', type: 'character', name: 'Start' },
        { id: 'sg-target', type: 'character', name: 'Target' },
      ]);
      mixedProject.relationship_graph = contracts.relationshipGraphSchema.parse({
        nodes: [
          { id: 'middle', assetCardId: 'other', label: 'Other', type: 'character' },
          { id: 'last', assetCardId: 'sg-target', label: 'Target', type: 'character' },
        ],
        edges: [{ id: 'sg-mixed', from: 'middle', to: 'last', relationType: 'alliance' }],
      });
      local.saveProject(a, mixedProject);
      await cards.reindexAssetCards(a, noRemote);
      await repair();
      writeFileSync(
        mixedFile,
        prose('[sg-start,other]').replace('id: lore', 'id: mixed') + 'M'.repeat(9000),
      );
      assert(await settings.reindexSettingMd(a, mixedFile, noRemote));
      assert.equal(relations.reindexRelationGraph(mixedProject.relationship_graph, projectId), 1);
      const scope = await settingLinkNativeScope(a, 'positive');
      try {
        const result = await queryRelationsHandler(
          scope.context({ seed_entry_id: entryId, depth: 1, budget: 10 }),
        );
        assert.equal(result.metadata?.ok, true, JSON.stringify(result));
        const hits = result.metadata?.hits as Array<{
          derivation: { status: string; domain: string; historicalQualification: string };
        }>;
        assert.equal(hits.length, 1);
        assert.equal(hits[0].derivation.status, 'current', JSON.stringify(result));
        assert.equal(hits[0].derivation.domain, 'author-plan-reference');
        assert.equal(hits[0].derivation.historicalQualification, 'unverified');
        assert.match(result.output, /当前作者参考关系的派生记录/);
        const reverse = await queryRelationsHandler(
          scope.context({ seed_entry_id: 'hero', depth: 1, budget: 10 }),
        );
        assert.equal(reverse.metadata?.ok, true, JSON.stringify(reverse));
        assert(
          (reverse.metadata?.hits as Array<{ entryId: string }>).some(
            (hit) => hit.entryId === entryId,
          ),
        );
        assert.equal(
          (reverse.metadata?.settingLinkMaterialization as { status: string }).status,
          'current',
        );
        const mixed = await queryRelationsHandler(
          scope.context({
            seed_entry_id: 'sg-start',
            depth: 3,
            budget: 10,
            total_tokens: 1536,
            output_reserve: 0,
          }),
        );
        assert.equal(mixed.metadata?.ok, true, JSON.stringify(mixed));
        const mixedHits = mixed.metadata?.hits as Array<{
          entryId: string;
          relationType: string;
          viaPath: string[];
          settingLinkDerivation: { status: string };
        }>;
        assert.deepEqual(
          mixedHits.map((hit) => hit.entryId),
          ['sg-target'],
          'only the short final graph hit fits; intermediate setting/card hits are omitted',
        );
        assert.equal(mixedHits[0].relationType, 'alliance');
        assert.deepEqual(mixedHits[0].viaPath, ['sg-start', mixedEntryId, 'other', 'sg-target']);
        assert.equal(mixedHits[0].settingLinkDerivation.status, 'current');
        assert.equal(
          (mixed.metadata?.settingLinkMaterialization as { status: string }).status,
          'current',
        );
        assert((mixed.metadata?.budget as { omitted: number }).omitted >= 2);
        const dependencyFile = path.join(a, 'settings/path-dependency.md');
        const dependencyId = settings.settingEntryId(projectId, 'path-dependency');
        writeFileSync(
          dependencyFile,
          prose('[sg-start]').replace('id: lore', 'id: path-dependency'),
        );
        try {
          assert(await settings.reindexSettingMd(a, dependencyFile, noRemote));
          assert.equal(
            qualification
              .qualifySettingLinkIndex(db, a, projectId)
              .documentQualifications.get(dependencyId)?.status,
            'current',
          );
          for (const status of ['stale', 'unverified']) {
            db.prepare(
              `UPDATE closure_relation SET basis_json=${
                status === 'stale'
                  ? "json_set(basis_json,'$.recipe','obsolete-path-recipe')"
                  : 'NULL'
              } WHERE project_id=? AND src_entry_id=?`,
            ).run(projectId, dependencyId);
            assert.equal(
              qualification
                .qualifySettingLinkIndex(db, a, projectId)
                .documentQualifications.get(mixedEntryId)?.status,
              'current',
            );
            const seeded = await queryRelationsHandler(
              scope.context({
                seed_entry_id: mixedEntryId,
                depth: 2,
                budget: 10,
                total_tokens: 2048,
                output_reserve: 0,
              }),
            );
            assert.equal(seeded.metadata?.ok, true, JSON.stringify(seeded));
            const dependencyHit = (
              seeded.metadata?.hits as Array<{
                entryId: string;
                settingLinkDerivation: { status: string };
              }>
            ).find((hit) => hit.entryId === dependencyId);
            assert(
              dependencyHit,
              'a real delivered path must include the damaged setting dependency',
            );
            assert.equal(dependencyHit.settingLinkDerivation.status, status);
            assert.equal(
              (seeded.metadata?.settingLinkMaterialization as { status: string }).status,
              status,
              'the current seed cannot override its delivered setting dependencies',
            );
            await settings.reindexSettingMd(a, dependencyFile, noRemote);
          }
        } finally {
          settings.reindexSettingMdDelete(projectId, 'path-dependency');
          unlinkSync(dependencyFile);
        }
        writeFileSync(zeroFile, prose('[]').replace('id: lore', 'id: zero'));
        assert(await settings.reindexSettingMd(a, zeroFile, noRemote));
        const zero = await queryRelationsHandler(
          scope.context({ seed_entry_id: zeroEntryId, depth: 1, budget: 10 }),
        );
        assert.equal(zero.metadata?.ok, true, JSON.stringify(zero));
        assert.deepEqual(zero.metadata?.hits, []);
        assert.equal(
          (zero.metadata?.settingLinkMaterialization as { status: string }).status,
          'current',
        );
        assert.equal(
          qualification
            .qualifySettingLinkIndex(db, a, projectId)
            .documentQualifications.get(zeroEntryId)?.status,
          'current',
        );
        genuineZeroRead = true;
        const foreign = scope.context({
          seed_entry_id: settings.settingEntryId(otherProjectId, 'lore'),
          depth: 1,
          budget: 10,
        });
        foreign.projectDir = b;
        const denied = await queryRelationsHandler(foreign);
        assert.equal(denied.metadata?.ok, false, JSON.stringify(denied));
        assert.deepEqual(denied.metadata?.hits, []);
        assert.match(String(denied.metadata?.error), /read-context-work-mismatch/);
        genuineCrossWorkDenied = true;
        db.prepare(
          "UPDATE closure_relation SET basis_json=printf('%.*c',?,'x') WHERE project_id=? AND src_entry_id=?",
        ).run(linkSource.MAX_SETTING_LINK_PROOF_BYTES + 1, projectId, entryId);
        const bounded = qualification.qualifySettingLinkIndex(db, a, projectId);
        assert.equal(
          bounded.documentQualifications.get(entryId)?.reason,
          'setting-link-basis-limit',
        );
        const oversized = await queryRelationsHandler(
          scope.context({ seed_entry_id: entryId, depth: 1, budget: 10 }),
        );
        assert.equal(oversized.metadata?.ok, true, JSON.stringify(oversized));
        const oversizedHits = oversized.metadata?.hits as Array<{
          entryId: string;
          derivation: { status: string };
        }>;
        assert.equal(oversized.metadata?.count, 1);
        assert.deepEqual(
          oversizedHits.map((hit) => hit.entryId),
          ['hero'],
        );
        assert(oversizedHits.every((hit) => hit.derivation.status !== 'current'));
        await assert.rejects(
          settings.reindexSettingMd(a, file, noRemote),
          /setting-link-basis-limit/,
        );
        settings.reindexSettingMdDelete(projectId, 'lore');
        await repair();
        assert(scope.validations > 1);
      } finally {
        await scope.host.close();
        settings.reindexSettingMdDelete(projectId, 'mixed');
        unlinkSync(mixedFile);
        local.saveProject(a, originalProject);
        relations.reindexRelationGraph(originalProject.relationship_graph, projectId);
        await cards.reindexAssetCards(a, noRemote);
        await repair();
      }
    });
    await run('graph-scope-denial-cross-work-same-ids', async () => {
      const denied = await queryRelationsHandler({
        params: { seed_entry_id: entryId },
        projectDir: a,
        sessionId: '',
        abort: new AbortController().signal,
      });
      assert.equal(denied.metadata?.ok, false);
      assert(
        genuineCrossWorkDenied,
        'the real qualified work-A context must be refused by the work-B wrapper',
      );
      const other = qualification.qualifySettingLinkIndex(db, b, otherProjectId);
      assert([...other.qualifications.values()].every((x) => x.status === 'current'));
      assert.notEqual(
        qualification.qualifySettingLinkIndex(db, b, projectId).documentQualifications.get(entryId)
          ?.status,
        'current',
      );
    });
    await run('same-body-cardmap-refresh-before-hash-skip', async () => {
      writeFileSync(file, prose('[shared]'));
      await repair();
      const doc = local.loadProject(a)!;
      const [hero, other] = doc.asset_cards!;
      assert(hero.type === 'character' && other.type === 'character');
      hero.basics!.aliases = ['shared'];
      other.basics!.aliases = [];
      local.saveProject(a, doc);
      assert.equal(current()?.status, 'stale');
      await repair();
      assert.equal((readRows()[0] as { tgt_entry_id: string }).tgt_entry_id, 'hero');
      if (process.platform === 'win32') {
        const variant = a.toUpperCase();
        assert.notEqual(variant, a);
        assert.equal(
          qualification
            .qualifySettingLinkIndex(db, variant, projectId)
            .documentQualifications.get(entryId)?.status,
          'current',
        );
        await settings.reindexSettingMd(variant, path.join(variant, 'settings/lore.md'), noRemote);
        assert.equal(current()?.status, 'current');
      }
      const original = local.loadProject(a)!;
      const tooMany = local.loadProject(a)!;
      const targets = Array.from({ length: 256 }, (_, i) => `proof-target-${i}`);
      tooMany.asset_cards = contracts.assetCardsSchema.parse(
        targets.map((id) => ({ id, type: 'character', name: id })),
      );
      const boundedFile = path.join(a, 'settings/bounded.md');
      local.saveProject(a, tooMany);
      writeFileSync(boundedFile, prose(JSON.stringify(targets)).replace('id: lore', 'id: bounded'));
      const before = JSON.stringify(readRows()),
        beforeDocuments = documents;
      try {
        await assert.rejects(
          settings.reindexSettingMd(a, boundedFile, noRemote),
          /setting-link-basis-limit/,
        );
        assert.equal(JSON.stringify(readRows()), before);
        assert.equal(
          documents,
          beforeDocuments,
          'reject the repeated total proof before embedding/Lance effects',
        );
        assert.equal(
          db
            .prepare('SELECT entry_id FROM closure_entry WHERE entry_id=?')
            .get(settings.settingEntryId(projectId, 'bounded')),
          undefined,
        );
      } finally {
        unlinkSync(boundedFile);
        local.saveProject(a, original);
      }
      await repair();
    });
    await run('same-version-different-project-bytes', async () => {
      const raw = projectBytes();
      writeFileSync(
        path.join(a, 'project.yaml'),
        Buffer.concat([raw, Buffer.from('\n# different bytes, same version\n')]),
      );
      assert.equal(current()?.status, 'stale');
      await repair();
    });
    await run('setting-and-project-descriptor-aba', async () => {
      const raw = readFileSync(file);
      writeFileSync(file, raw.toString() + '\nTransient\n');
      writeFileSync(file, raw);
      assert.equal(current()?.status, 'stale');
      await repair();
      const original = projectBytes();
      const replacement = path.join(a, 'replacement.yaml');
      writeFileSync(replacement, original);
      renameSync(replacement, path.join(a, 'project.yaml'));
      assert.equal(current()?.status, 'stale');
      await repair();
    });
    await run('setting-delete-and-original-delete', async () => {
      unlinkSync(file);
      assert.equal(current()?.status, 'stale');
      settings.reindexSettingMdDelete(projectId, 'lore');
      assert.equal(readRows().length, 0);
      writeFileSync(file, prose('[hero,other]'));
      await repair();
    });
    await run('project-delete-and-original-repair', async () => {
      const raw = projectBytes();
      unlinkSync(path.join(a, 'project.yaml'));
      assert.equal(current()?.status, 'stale');
      writeFileSync(path.join(a, 'project.yaml'), raw);
      await repair();
    });
    await run('recipe-change-and-original-repair', async () => {
      db.prepare(
        "UPDATE closure_relation SET basis_json=json_set(basis_json,'$.recipe','older-resolver') WHERE project_id=? AND source='setting_link'",
      ).run(projectId);
      assert.equal(current()?.status, 'stale');
      await repair();
    });
    await run('full-payload-tamper', async () => {
      for (const assignment of [
        "relation_type='wrong'",
        "polarity='positive'",
        "visibility='known'",
        'strength=0.5',
        "source_refs='[]'",
      ]) {
        db.prepare(
          `UPDATE closure_relation SET ${assignment} WHERE project_id=? AND source='setting_link'`,
        ).run(projectId);
        assert.equal(current()?.status, 'stale');
        await repair();
      }
    });
    await run('complete-membership-missing-added-and-mixed', async () => {
      const row = readRows()[0] as { relation_id: string; basis_json: string };
      db.prepare('DELETE FROM closure_relation WHERE relation_id=?').run(row.relation_id);
      assert.equal(current()?.status, 'stale');
      await repair();
      db.prepare(
        "INSERT INTO closure_relation(relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,source,basis_json) VALUES(?,?,?,?,?,'setting_link',?)",
      ).run('sg-extra', projectId, entryId, 'unknown', 'setting_link', row.basis_json);
      assert.equal(current()?.status, 'stale');
      await repair();
      db.prepare(
        "UPDATE closure_relation SET basis_json=NULL WHERE relation_id=(SELECT MIN(relation_id) FROM closure_relation WHERE project_id=? AND source='setting_link')",
      ).run(projectId);
      assert.notEqual(current()?.status, 'current');
      await repair();
      const overflow = () =>
        db
          .prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<4097)
        INSERT INTO closure_relation(relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,source,basis_json)
        SELECT 'sg-bound-'||n,?,?, 'unknown-'||n,'setting_link','setting_link',NULL FROM seq`)
          .run(projectId, entryId);
      const rowCount = () =>
        (
          db
            .prepare(
              "SELECT COUNT(*) n FROM closure_relation WHERE project_id=? AND src_entry_id=? AND source='setting_link'",
            )
            .get(projectId, entryId) as { n: number }
        ).n;
      const originalRows = rowCount();
      overflow();
      const beforeDocuments = documents;
      await assert.rejects(settings.reindexSettingMd(a, file, noRemote), /setting-link-work-limit/);
      assert.equal(documents, beforeDocuments);
      assert.equal(rowCount(), originalRows + 4097);
      settings.reindexSettingMdDelete(projectId, 'lore');
      await repair();
      const projection = () =>
        db
          .prepare('SELECT body_text,content_hash,model,dim FROM closure_entry WHERE entry_id=?')
          .get(entryId);
      const beforeProjection = JSON.stringify(projection());
      writeFileSync(file, prose('[hero,other]', 'Row overflow after initial source capture'));
      documentHook = () => {
        documentHook = undefined;
        overflow();
      };
      await assert.rejects(settings.reindexSettingMd(a, file, noRemote), /setting-link-work-limit/);
      assert.equal(
        JSON.stringify(projection()),
        beforeProjection,
        'publication must refuse a newly incomplete relation snapshot',
      );
      assert.equal(rowCount(), originalRows + 4097);
      settings.reindexSettingMdDelete(projectId, 'lore');
      await repair();
    });
    await run('final-read-await-file-and-row-fence', async () => {
      const before = qualification.qualifySettingLinkIndex(db, a, projectId);
      await new Promise<void>((resolve) => setImmediate(resolve));
      db.prepare(
        "UPDATE closure_relation SET updated_at='changed-window' WHERE project_id=? AND source='setting_link'",
      ).run(projectId);
      assert.throws(() => before.assertCurrent(), /rows-changed/);
      await repair();
      const source = qualification.qualifySettingLinkIndex(db, a, projectId);
      await new Promise<void>((resolve) => setImmediate(resolve));
      writeFileSync(file, prose('[hero,other]', 'Edited in final window'));
      assert.throws(() => source.assertCurrent(), /source-changed/);
      await repair();
      for (const kind of ['row', 'file']) {
        const scope = await settingLinkNativeScope(a, `final-${kind}`);
        try {
          const ctx = scope.context({ seed_entry_id: entryId, depth: 1, budget: 10 });
          const validate = ctx.validateReadContext!;
          let validations = 0,
            changed = false;
          ctx.validateReadContext = async () => {
            await validate();
            if (++validations === 7) {
              changed = true;
              if (kind === 'row')
                db.prepare(
                  "UPDATE closure_relation SET updated_at='last-scope-await' WHERE project_id=? AND source='setting_link'",
                ).run(projectId);
              else
                writeFileSync(
                  file,
                  prose('[hero,other]', 'Changed after actual native validation'),
                );
            }
          };
          const result = await queryRelationsHandler(ctx);
          assert(changed, 'mutation must occur at the final real scope await');
          assert.equal(result.metadata?.ok, false, JSON.stringify(result));
          assert.match(String(result.metadata?.error), /setting-link-.*changed/);
        } finally {
          await scope.host.close();
        }
        await repair();
      }
    });
    await run('embedding-await-setting-source-drift', async () => {
      writeFileSync(file, prose('[hero,other]', 'Embedding before drift'));
      const before = JSON.stringify(readRows());
      documentHook = () => {
        documentHook = undefined;
        writeFileSync(file, prose('[hero]', 'Later source'));
      };
      await assert.rejects(
        settings.reindexSettingMd(a, file, noRemote),
        /source-changed|source-original/,
      );
      assert.equal(JSON.stringify(readRows()), before);
      await repair();
    });
    await run('embedding-await-cardmap-work-drift', async () => {
      writeFileSync(file, prose('[shared]', 'Cardmap drift trigger'));
      const before = JSON.stringify(readRows());
      documentHook = () => {
        documentHook = undefined;
        const doc = local.loadProject(a)!;
        const other = doc.asset_cards![1];
        assert(other.type === 'character');
        other.basics!.aliases = ['shared'];
        local.saveProject(a, doc);
      };
      await assert.rejects(settings.reindexSettingMd(a, file, noRemote), /source-changed/);
      assert.equal(JSON.stringify(readRows()), before);
      await repair();
    });
    await run('actual-lance-await-source-drift', async () => {
      writeFileSync(file, prose('[hero,other]', 'New full pair before actual Lance await'));
      const before = JSON.stringify(readRows());
      const keys = new Set(
        (
          db
            .prepare('SELECT payload_key FROM closure_vector_payload WHERE entry_id=?')
            .all(entryId) as Array<{ payload_key: string }>
        ).map((x) => x.payload_key),
      );
      const originalPut = SqliteVecVectorStore.prototype.put;
      let release!: () => void, reached!: () => void;
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      const stored = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let intercepted = false;
      const storedRecords: Array<Parameters<typeof originalPut>[0][number]> = [];
      SqliteVecVectorStore.prototype.put = async function (records) {
        const result = await originalPut.call(this, records);
        storedRecords.push(...records.filter((record) => record.payload.entryId === entryId));
        if (!intercepted && storedRecords.length === 2) {
          intercepted = true;
          const payloadKeys = storedRecords.map((record) =>
            vectorPayloadKey(this.binding, record.payload),
          );
          const physical = await this.get(payloadKeys);
          assert.equal(
            physical.size,
            2,
            'both payloads must actually exist in Lance at the synchronization point',
          );
          for (const record of storedRecords)
            assert.deepEqual(physical.get(vectorPayloadKey(this.binding, record.payload)), record);
          reached();
          await resume;
        }
        return result;
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('actual Lance synchronization deadline')),
          30_000,
        );
      });
      const outcome = settings.reindexSettingMd(a, file, noRemote).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      try {
        await Promise.race([
          stored,
          deadline,
          outcome.then(() => {
            throw new Error('writer settled before the actual Lance synchronization');
          }),
        ]);
        const staged = (
          db
            .prepare(
              'SELECT payload_key FROM closure_vector_payload WHERE entry_id=? AND owner_hash IS NULL AND retired=0',
            )
            .all(entryId) as Array<{ payload_key: string }>
        ).filter((x) => !keys.has(x.payload_key));
        assert.equal(
          staged.length,
          2,
          'observe the real full pair staged after embedding and before original publication',
        );
        writeFileSync(file, prose('[hero]', 'Changed during actual Lance work'));
      } finally {
        release();
        if (timer) clearTimeout(timer);
        SqliteVecVectorStore.prototype.put = originalPut;
        await outcome;
      }
      const result = await outcome;
      assert(
        'error' in result,
        'the original writer must refuse publication after the storage await',
      );
      assert.equal(JSON.stringify(readRows()), before);
      await repair();
    });
    await run('native-cancel-at-vector-await', async () => {
      const alreadyCancelled = new AbortController();
      alreadyCancelled.abort(new Error('already-cancelled-before-qualification-io'));
      assert.throws(
        () =>
          qualification.qualifySettingLinkIndex(
            db,
            path.join(root, 'missing-project'),
            projectId,
            alreadyCancelled.signal,
          ),
        /already-cancelled-before-qualification-io/,
      );
      const scope = await settingLinkNativeScope(a, 'cancel');
      try {
        writeFileSync(file, prose('[hero,other]', 'Cancel original callback'));
        const before = JSON.stringify(readRows());
        documentHook = () => {
          documentHook = undefined;
          scope.abort.abort();
        };
        const deps = {
          ...noRemote,
          nativeSummaryContext: {
            projectPath: a,
            originalRequestId: scope.operation.originalRequestId,
            origin: {
              lane: 'background' as const,
              sessionId: scope.operation.sessionId,
              requireNativeParent: true as const,
            },
            runPlan: { planId: 'sg-read' },
            abortSignal: scope.abort.signal,
          },
        };
        await assert.rejects(settings.reindexSettingMd(a, file, deps));
        assert.equal(JSON.stringify(readRows()), before);
      } finally {
        await scope.host.close();
      }
      await repair();
    });
    await run('no-provider-links-pending-and-vector-recovery', async () => {
      await vectors.closeVectorIntegration();
      writeFileSync(file, prose('[hero,other]', 'No provider source'));
      await settings.reindexSettingMd(a, file, noRemote);
      assert.equal(current()?.status, 'current');
      assert.equal(
        (
          db.prepare('SELECT content_hash FROM closure_entry WHERE entry_id=?').get(entryId) as {
            content_hash: string | null;
          }
        ).content_hash,
        null,
      );
      install();
      await repair();
      assert(
        await vectors.hasCurrentVectorProjection(
          'entry',
          entryId,
          vectors.VECTOR_POLICIES.settings,
        ),
      );
    });
    await run('legacy-null-never-back-signed-by-reader', async () => {
      writeFileSync(legacyFile, prose('[hero]').replace('id: lore', 'id: legacy'));
      await settings.reindexSettingMd(a, legacyFile, noRemote);
      db.prepare(
        'UPDATE closure_relation SET basis_json=NULL WHERE project_id=? AND src_entry_id=?',
      ).run(projectId, legacyEntryId);
      const before = JSON.stringify(readRows());
      assert.equal(
        qualification
          .qualifySettingLinkIndex(db, a, projectId)
          .documentQualifications.get(legacyEntryId)?.status,
        'unverified',
      );
      assert.equal(JSON.stringify(readRows()), before);
    });
    await run('zero-original-producer-exact-completion', async () => {
      writeFileSync(zeroFile, prose('[]').replace('id: lore', 'id: zero'));
      await settings.reindexSettingMd(a, zeroFile, noRemote);
      assert.equal(
        (
          db
            .prepare(
              'SELECT COUNT(*) n FROM closure_relation WHERE project_id=? AND src_entry_id=?',
            )
            .get(projectId, settings.settingEntryId(projectId, 'zero')) as { n: number }
        ).n,
        0,
      );
      assert.equal(
        qualification.qualifySettingLinkIndex(db, a, projectId).empty.status,
        'unverified',
      );
      assert.equal(
        qualification
          .qualifySettingLinkIndex(db, a, projectId)
          .documentQualifications.get(zeroEntryId)?.status,
        'current',
      );
      assert(
        genuineZeroRead,
        'the actual zero-edge document must also pass through the real warm wrapper',
      );
    });
    await run('final-original-recovery-snapshot-and-hot-close', async () => {
      await repair();
      await settings.reindexSettingMd(b, otherFile, noRemote);
      assert.equal(current()?.status, 'current');
      const database = String(
        (db.pragma('database_list') as Array<{ name: string; file: string }>).find(
          (x) => x.name === 'main',
        )!.file,
      );
      writeFileSync(
        path.join(root, 'expected-sg.json'),
        JSON.stringify({
          database,
          projectId,
          otherProjectId,
          entryId,
          legacyEntryId,
          zeroEntryId,
          expectedRows: readRows(),
          originalProject: projectBytes().toString('utf8'),
        }),
      );
      await vectors.closeVectorIntegration();
      dbModule.closeDb();
    });
  }
  writeFileSync(
    path.join(root, `report-${phase}.json`),
    JSON.stringify({
      passed: true,
      closed: true,
      total: reports.length,
      cases: reports,
      nativeAcceptance: false,
      runtimeClosureAvailable: false,
    }),
  );
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
