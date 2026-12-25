import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  writeFileSync,
  unlinkSync,
  renameSync,
  linkSync,
  symlinkSync,
} from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { assetCardsSchema } from '@closure/shared-contracts';
import { getDb, closeDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import {
  reindexSettingMd,
  reindexSettingMdDelete,
  reindexAllSettingMd,
} from '../main/db/settingMdIndexer';
import {
  qualifySettingLinkIndex,
  openSettingLinkQualificationReadonly,
} from '../main/db/settingLinkQualification';
import { scanSettingMdInventory } from '@closure/storage-engine/db/settingMdPaths';
import { parseSettingMd } from '@closure/storage-engine/db/settingMd';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import * as vectors from '../main/db/vectorIntegration';
import { createRecipe, describeEmbeddingRecipe } from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { rmBestEffort } from './rmBestEffort';
import * as nativeFiles from '@closure/storage-engine/fs/nativeConsumedFiles';
import * as pathGuard from '@closure/shell-core/core/pathGuard';
import { getLogger } from '@closure/shell-core/logger';
import * as yaml from 'yaml';

const fixture = await vi.hoisted(async () => {
  const os = await vi.importActual<typeof import('node:os')>('node:os');
  return {
    home: process.env.F6_EVIDENCE
      ? process.env.F6_EVIDENCE + '/home'
      : `${os.tmpdir()}/f6-home-${process.pid}-${Date.now()}`,
    denied: '',
    listOverflow: '',
    afterRead: undefined as undefined | (() => void),
    afterStat: undefined as undefined | ((filePath: string) => void),
    descriptors: new Set<number>(),
    openFiles: new Map<number, string>(),
    openedTargets: [] as string[],
    readBytes: 0,
    onDirectoryRead: undefined as undefined | ((directory: string) => void),
    virtualNames: undefined as
      | undefined
      | { directory: string; representative: string; names: string[] },
    yamlValue: undefined as undefined | { value: unknown },
  };
});
vi.mock('yaml', async (original) => {
  const actual = await original<typeof import('yaml')>();
  return {
    ...actual,
    parse: (...args: Parameters<typeof actual.parse>) =>
      fixture.yamlValue ? fixture.yamlValue.value : actual.parse(...args),
  };
});
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => fixture.home,
    default: { ...actual, homedir: () => fixture.home },
  };
});
vi.mock('electron', () => import('./vectorIntegration.electron'));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      if (fixture.virtualNames && path.dirname(String(args[0])) === fixture.virtualNames.directory)
        args[0] = fixture.virtualNames.representative;
      const stat = actual.lstatSync(...args);
      fixture.afterStat?.(String(args[0]));
      return stat;
    },
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      fixture.onDirectoryRead?.(String(args[0]));
      if (fixture.virtualNames && String(args[0]) === fixture.virtualNames.directory)
        return fixture.virtualNames.names;
      if (String(args[0]) === fixture.denied)
        throw Object.assign(new Error('f6-controlled-EACCES'), { code: 'EACCES' });
      if (String(args[0]) === fixture.listOverflow)
        return Array.from({ length: 8193 }, () => 'ordinary.txt');
      return actual.readdirSync(...args);
    },
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args);
      fixture.descriptors.add(fd);
      fixture.openFiles.set(fd, String(args[0]));
      fixture.openedTargets.push(String(args[0]));
      return fd;
    },
    closeSync: (fd: number) => {
      fixture.descriptors.delete(fd);
      fixture.openFiles.delete(fd);
      return actual.closeSync(fd);
    },
    readSync: (...args: Parameters<typeof actual.readSync>) => {
      const read = actual.readSync(...args);
      fixture.readBytes += read;
      fixture.afterRead?.();
      return read;
    },
  };
});

let root: string,
  project: string,
  projectId: string,
  file: string,
  keep = false;
let hook: undefined | (() => void | Promise<void>),
  documentCalls = 0;
const deps = { resolveSummaryModel: () => null };
const prose = (metadata = 'linked_entities: []', body = '# Lore\r\n作者😀正文\r\n尾行') =>
  `---\r\nid: lore\r\nsummary: Curated\r\n${metadata}\r\n---\r\n${body}`;
const entry = () => `${projectId}:lore`;
const qualify = () => qualifySettingLinkIndex(getDb(), project, projectId);
const current = () => qualify().documentQualifications.get(entry());
const witness = () =>
  getDb()
    .prepare('SELECT * FROM closure_setting_link_document WHERE project_id=? AND entry_id=?')
    .get(projectId, entry());
const sqlSnapshot = () =>
  JSON.stringify({
    entry: getDb().prepare('SELECT * FROM closure_entry WHERE entry_id=?').get(entry()),
    relations: getDb()
      .prepare('SELECT * FROM closure_relation WHERE project_id=? ORDER BY relation_id')
      .all(projectId),
    witness: witness(),
    projections: getDb()
      .prepare(
        'SELECT * FROM closure_vector_payload WHERE entry_id=? AND owner_hash IS NOT NULL AND retired=0 ORDER BY vector_id',
      )
      .all(entry()),
  });
async function write(metadata = 'linked_entities: []', body?: string) {
  writeFileSync(file, prose(metadata, body));
  return reindexSettingMd(project, file, deps);
}
function install() {
  const recipe = createRecipe({
    mode: 'local',
    selectionRevision: 'f6-numeric',
    dimension: 128,
    build: {
      transformers: '4.3.2',
      ort: '1.31.1',
      platform: 'win32',
      arch: 'x64',
      provider: 'cpu',
      nativePayloadSha256: 'a'.repeat(64),
    },
  });
  vectors.installVectorIntegration({
    directory: path.join(root, 'lance'),
    selectionRevision: 'f6-numeric',
    resources: createLocalResources(),
    assertCurrent() {},
    async unload() {},
    provider: {
      descriptor: describeEmbeddingRecipe(recipe),
      async embed(context, inputs) {
        documentCalls += inputs.length;
        await hook?.();
        return {
          projectId: context.projectId,
          requestId: context.requestId,
          indexGeneration: context.indexGeneration,
          selectionRevision: context.selectionRevision,
          recipe,
          vectors: inputs.map(() => [1, ...new Array<number>(127).fill(0)]),
        };
      },
    },
  });
}
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'f6-')));
  project = path.join(root, 'work');
  mkdirSync(path.join(project, 'settings'), { recursive: true });
  allowPath(project);
  const doc = createEmptyProjectDocument('F6 controlled work');
  doc.asset_cards = assetCardsSchema.parse([
    { id: 'hero', type: 'character', name: 'Hero', basics: { aliases: ['Alias'] } },
  ]);
  saveProject(project, doc);
  ensureProject({ name: 'F6', type: 'novel', path: project, localFingerprint: project });
  projectId = getProject(project)!.projectId;
  file = path.join(project, 'settings/lore.md');
  keep = false;
  hook = undefined;
  documentCalls = 0;
});
afterEach(async () => {
  fixture.virtualNames = undefined;
  fixture.onDirectoryRead = undefined;
  fixture.yamlValue = undefined;
  fixture.denied = '';
  fixture.listOverflow = '';
  fixture.afterRead = undefined;
  fixture.afterStat = undefined;
  await vectors.closeVectorIntegration();
  closeDb();
  expect(fixture.descriptors.size).toBe(0);
  if (!keep) rmBestEffort(root);
});
afterAll(() => {
  closeDb();
  if (!process.env.F6_EVIDENCE) rmBestEffort(fixture.home);
});

it('actual zero output has an exact transactional witness and original UTF16 body', async () => {
  expect(await write()).toBe(true);
  const result = qualify();
  expect(result.inventory.complete).toBe(true);
  expect(result.coverage.status).toBe('current');
  expect(result.documentQualifications.get(entry())?.status).toBe('current');
  expect(result.qualifications.size).toBe(0);
  expect(result.bases[0].edges).toEqual([]);
  expect(JSON.parse((witness() as { basis_json: string }).basis_json)).toEqual(result.bases[0]);
  expect(
    getDb().prepare('SELECT body_text FROM closure_entry WHERE entry_id=?').get(entry()),
  ).toEqual({ body_text: parseSettingMd(prose()).body });
  expect(parseSettingMd(prose()).body.length).toBe(18);
  result.assertCurrent();
});

it('query inventory observes unprocessed documents without writing completion', async () => {
  writeFileSync(file, prose());
  const changes = () => getDb().prepare('SELECT total_changes() n').get();
  const before = changes();
  const result = qualify();
  expect(result.inventory.documents).toHaveLength(1);
  expect(current()?.status).toBe('unverified');
  expect(current()?.reason).toMatch(/witness-missing/);
  expect(result.bases).toEqual([]);
  expect(witness()).toBeUndefined();
  expect(changes()).toEqual(before);
});

it('nonzero original lookup and exact relation membership require the document witness', async () => {
  await write('linked_entities: [hero, Alias, Hero]');
  expect(current()?.status).toBe('current');
  expect(qualify().bases[0].edges.map((edge) => edge.tgt_entry_id)).toEqual(['hero']);
  getDb().prepare('DELETE FROM closure_setting_link_document WHERE entry_id=?').run(entry());
  expect(current()?.status).toBe('unverified');
  expect(current()?.reason).toMatch(/witness-missing/);
  expect(await reindexSettingMd(project, file, deps)).toBe(true);
  expect(current()?.status).toBe('current');
});

it('hash skip requires exact zero witness and original vector qualification', async () => {
  install();
  expect(await write()).toBe(true);
  const count = documentCalls;
  expect(await reindexSettingMd(project, file, deps)).toBe(false);
  expect(documentCalls).toBe(count);
  getDb().prepare('DELETE FROM closure_setting_link_document WHERE entry_id=?').run(entry());
  expect(await reindexSettingMd(project, file, deps)).toBe(true);
  expect(witness()).toBeDefined();
  expect(current()?.status).toBe('current');
});

it('valid absent explicit empty and comma metadata complete without fabricated references', async () => {
  for (const metadata of ['', 'linked_entities: []', 'linked_entities: hero, Alias']) {
    await write(metadata);
    expect(current()?.status).toBe('current');
    expect(witness()).toBeDefined();
  }
});

it('malformed unsupported and partially discarded metadata keep body indexing without completion', async () => {
  const cases = [
    'linked_entities: null',
    'linked_entities: 23',
    'linked_entities: {ref: hero}',
    'linked_entities: [hero, 7]',
    'linked_entities: [hero, " "]',
    'linked_entities: ""',
    'linked_entities: "hero,,Alias"',
    'linked_entities: [unclosed',
  ];
  for (const metadata of cases) {
    await write(metadata);
    expect(current()?.status, metadata).toBe('unverified');
    expect(current()?.reason).toMatch(/metadata-unsupported|frontmatter-invalid/);
    expect(witness()).toBeUndefined();
    expect(
      getDb().prepare('SELECT body_text FROM closure_entry WHERE entry_id=?').get(entry()),
    ).toEqual({ body_text: parseSettingMd(prose(metadata)).body });
  }
  for (const raw of [
    '---\n- hero\n---\n# Body',
    '---\nnull\n---\n# Body',
    '---\nlinked_entities: [hero]\n# Missing closing fence',
  ]) {
    writeFileSync(file, raw);
    await reindexSettingMd(project, file, deps);
    expect(current()?.status).toBe('unverified');
    expect(witness()).toBeUndefined();
  }
});

it('unresolved and partial targets never certify zero or complete references and repair uses actual lookup', async () => {
  await write('linked_entities: [hero, missing]');
  expect(current()?.reason).toBe('setting-link-target-unresolved');
  expect(witness()).toBeUndefined();
  expect(qualify().qualifications.size).toBe(1);
  await write('linked_entities: [missing]');
  expect(current()?.status).toBe('unverified');
  expect(qualify().qualifications.size).toBe(0);
  const raw = readFileSync(path.join(project, 'project.yaml'), 'utf8').replace(
    'name: Hero',
    'name: missing',
  );
  writeFileSync(path.join(project, 'project.yaml'), raw);
  await reindexSettingMd(project, file, deps);
  expect(current()?.status).toBe('current');
  expect(qualify().qualifications.size).toBe(1);
});

it('all documents including newly unprocessed zero inputs participate in coverage', async () => {
  await write();
  writeFileSync(path.join(project, 'settings/second.md'), '# Second');
  const result = qualify();
  expect(result.inventory.documents).toHaveLength(2);
  expect(result.documentQualifications.size).toBe(2);
  expect(result.coverage.status).toBe('unverified');
  expect(result.documentQualifications.get(`${projectId}:second`)?.reason).toMatch(
    /witness-missing/,
  );
  await reindexAllSettingMd(project, deps);
  expect(qualify().coverage.status).toBe('current');
});

it('missing and unreadable settings directories retain old products and honest inventory errors', async () => {
  await write();
  renameSync(path.join(project, 'settings'), path.join(project, 'saved-settings'));
  expect(qualify().inventory.complete).toBe(false);
  expect(qualify().coverage.reason).toMatch(/directory-missing/);
  expect(await reindexAllSettingMd(project, deps)).toEqual({ reindexed: 0, orphaned: 0 });
  expect(witness()).toBeDefined();
  renameSync(path.join(project, 'saved-settings'), path.join(project, 'settings'));
  fixture.denied = path.join(project, 'settings');
  expect(qualify().inventory.complete).toBe(false);
  expect(qualify().coverage.reason).toBe('f6-controlled-EACCES');
  expect(await reindexAllSettingMd(project, deps)).toEqual({ reindexed: 0, orphaned: 0 });
  expect(witness()).toBeDefined();
});

it('duplicate empty identities and nonordinary files cannot certify an empty inventory', async () => {
  await write();
  writeFileSync(path.join(project, 'settings/duplicate.md'), prose());
  let result = qualify();
  expect(result.inventory.documents).toHaveLength(2);
  expect(result.inventory.complete).toBe(false);
  expect(current()?.reason).toBe('setting-link-inventory-identity-ambiguous');
  await reindexSettingMd(project, file, deps);
  expect(witness()).toBeUndefined();
  unlinkSync(path.join(project, 'settings/duplicate.md'));
  writeFileSync(path.join(project, 'settings/.md'), '# Empty identity');
  result = qualify();
  expect(result.inventory.documents).toHaveLength(2);
  expect(result.inventory.complete).toBe(false);
  unlinkSync(path.join(project, 'settings/.md'));
  linkSync(file, path.join(root, 'hardlink.md'));
  expect(qualify().inventory.complete).toBe(false);
  expect(qualify().coverage.status).toBe('unverified');
  unlinkSync(path.join(root, 'hardlink.md'));
});

it('linked foreign directories and source paths are refused without crossing the project fence', async () => {
  const foreign = path.join(root, 'foreign');
  mkdirSync(foreign);
  writeFileSync(path.join(foreign, 'foreign.md'), '# Foreign');
  const junction = path.join(project, 'settings/linked');
  symlinkSync(foreign, junction, 'junction');
  try {
    expect(scanSettingMdInventory(project).complete).toBe(false);
    await expect(
      reindexSettingMd(project, path.join(junction, 'foreign.md'), deps),
    ).rejects.toThrow();
    await expect(reindexSettingMd(project, path.join(foreign, 'foreign.md'), deps)).rejects.toThrow(
      /path-invalid/,
    );
  } finally {
    if (process.platform === 'win32') rmdirSync(junction);
    else unlinkSync(junction);
  }
  expect(
    getDb()
      .prepare('SELECT COUNT(*) n FROM closure_setting_link_document WHERE project_id=?')
      .get(projectId),
  ).toEqual({ n: 0 });
});

it('depth and enumeration limits report incomplete work rather than a successful prefix', () => {
  let directory = path.join(project, 'settings');
  for (let i = 0; i < 17; i++) {
    directory = path.join(directory, 'd');
    mkdirSync(directory);
  }
  expect(
    scanSettingMdInventory(project).issues.some((issue) => /depth-limit/.test(issue.reason)),
  ).toBe(true);
  fixture.listOverflow = path.join(project, 'settings');
  writeFileSync(path.join(fixture.listOverflow, 'ordinary.txt'), 'ordinary');
  const result = scanSettingMdInventory(project);
  expect(result.complete).toBe(false);
  expect(result.issues.some((issue) => /work-limit/.test(issue.reason))).toBe(true);
});

it('native read races are reported and every opened descriptor closes', () => {
  writeFileSync(file, prose());
  let mutated = false;
  fixture.afterRead = () => {
    if (!mutated) {
      mutated = true;
      writeFileSync(file, prose('', '# Different source size'));
    }
  };
  const result = scanSettingMdInventory(project);
  fixture.afterRead = undefined;
  expect(mutated).toBe(true);
  expect(result.complete).toBe(false);
  expect(result.issues.some((issue) => /read-race/.test(issue.reason))).toBe(true);
  expect(fixture.descriptors.size).toBe(0);
});

it('same-version source bytes descriptor ABA and work changes invalidate completed zero documents', async () => {
  await write();
  const original = readFileSync(file);
  writeFileSync(file, prose('', '# Transient'));
  writeFileSync(file, original);
  expect(current()?.status).toBe('stale');
  await reindexSettingMd(project, file, deps);
  expect(current()?.status).toBe('current');
  const projectFile = path.join(project, 'project.yaml'),
    raw = readFileSync(projectFile);
  writeFileSync(projectFile, Buffer.concat([raw, Buffer.from('\n# Same version changed bytes\n')]));
  expect(current()?.status).toBe('stale');
  await reindexSettingMd(project, file, deps);
  writeFileSync(projectFile, raw.toString('utf8').replace(/(id: )[^\r\n]+/, '$1foreign-work'));
  expect(current()?.status).toBe('unverified'); // The current registered work is a different identity.
});

it('registration path fingerprint archive and pending changes never qualify the original witness', async () => {
  await write();
  const db = getDb();
  for (const [column, value] of [
    ['local_fingerprint', 'changed-fingerprint'],
    ['project_path', path.join(root, 'foreign')],
    ['deleted_at', '2026-11-01'],
    ['identity_backfill_pending', 1],
  ] as const) {
    const row = db
      .prepare(`SELECT ${column} value FROM projects WHERE project_id=?`)
      .get(projectId) as { value: unknown };
    db.prepare(`UPDATE projects SET ${column}=? WHERE project_id=?`).run(value, projectId);
    expect(current()?.status, column).not.toBe('current');
    db.prepare(`UPDATE projects SET ${column}=? WHERE project_id=?`).run(row.value, projectId);
  }
  expect(current()?.status).toBe('current');
});

it('lookup changes and obsolete recipes require actual producer repair', async () => {
  await write('linked_entities: [Alias]');
  const projectFile = path.join(project, 'project.yaml');
  writeFileSync(
    projectFile,
    readFileSync(projectFile, 'utf8').replace('name: Hero', 'name: Changed'),
  );
  expect(current()?.status).toBe('stale');
  await reindexSettingMd(project, file, deps);
  expect(current()?.status).toBe('current');
  getDb()
    .prepare(
      "UPDATE closure_setting_link_document SET basis_json=json_set(basis_json,'$.recipe','obsolete') WHERE entry_id=?",
    )
    .run(entry());
  expect(current()?.status).toBe('stale');
  expect(current()?.reason).toBe('setting-link-recipe-changed');
  await reindexSettingMd(project, file, deps);
  expect(current()?.status).toBe('current');
});

it('missing extra changed and legacy relation rows cannot match completed membership', async () => {
  await write('linked_entities: [hero]');
  getDb()
    .prepare("DELETE FROM closure_relation WHERE project_id=? AND source='setting_link'")
    .run(projectId);
  expect(current()?.status).toBe('stale');
  await reindexSettingMd(project, file, deps);
  getDb()
    .prepare(
      "UPDATE closure_relation SET basis_json=NULL WHERE project_id=? AND source='setting_link'",
    )
    .run(projectId);
  expect(current()?.status).toBe('unverified');
  await reindexSettingMd(project, file, deps);
  getDb()
    .prepare(
      "UPDATE closure_relation SET tgt_entry_id='forged' WHERE project_id=? AND source='setting_link'",
    )
    .run(projectId);
  expect(current()?.status).toBe('stale');
  await reindexSettingMd(project, file, deps);
  getDb()
    .prepare(
      "INSERT INTO closure_relation(relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,source) VALUES('extra',?,?,?,'setting_link','setting_link')",
    )
    .run(projectId, entry(), 'extra');
  expect(current()?.status).toBe('unverified');
});

it('document and relation proof budgets fail closed before large proof deserialization', async () => {
  await write();
  getDb()
    .prepare(
      "UPDATE closure_setting_link_document SET basis_json=printf('%.*c',4194305,'x') WHERE entry_id=?",
    )
    .run(entry());
  expect(current()?.reason).toBe('setting-link-basis-limit');
  expect(qualify().bases).toEqual([]);
});

it('rollback keeps entry vectors relations and document witness in the same WAL publication', async () => {
  install();
  await write('linked_entities: [hero]');
  const before = sqlSnapshot();
  getDb().exec(
    "CREATE TRIGGER f6_reject_witness BEFORE INSERT ON closure_setting_link_document BEGIN SELECT RAISE(ABORT,'f6-forced-rollback'); END",
  );
  await expect(write('linked_entities: []', '# Edited across the transaction')).rejects.toThrow(
    'f6-forced-rollback',
  );
  expect(sqlSnapshot()).toBe(before);
  getDb().exec('DROP TRIGGER f6_reject_witness');
  await reindexSettingMd(project, file, deps);
  expect(current()?.status).toBe('current');
});

it('deletion and complete orphan cleanup remove witnesses while preserving graph and foreign writers', async () => {
  await write('linked_entities: [hero]');
  getDb()
    .prepare(
      "INSERT INTO closure_relation(relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,source) VALUES('graph',?,?,?,'alliance','graph')",
    )
    .run(projectId, entry(), 'hero');
  reindexSettingMdDelete(projectId, 'lore');
  expect(witness()).toBeUndefined();
  expect(
    getDb().prepare("SELECT source FROM closure_relation WHERE relation_id='graph'").get(),
  ).toEqual({ source: 'graph' });
  await write();
  unlinkSync(file);
  expect((await reindexAllSettingMd(project, deps)).orphaned).toBe(1);
  expect(witness()).toBeUndefined();
  getDb()
    .prepare(
      "INSERT INTO closure_entry(entry_id,project_id,entry_type,source_kind,name,body_text) VALUES(?,?,'character','setting_card','Foreign','Foreign')",
    )
    .run(entry(), projectId);
  reindexSettingMdDelete(projectId, 'lore');
  expect(
    getDb().prepare('SELECT source_kind FROM closure_entry WHERE entry_id=?').get(entry()),
  ).toEqual({ source_kind: 'setting_card' });
  expect(await write()).toBe(false);
  expect(witness()).toBeUndefined();
});

it('orphan relation-only products are cleaned only under their own exact namespace', async () => {
  getDb()
    .prepare(
      "INSERT INTO closure_relation(relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,source) VALUES('orphan',?,?,?,'setting_link','setting_link')",
    )
    .run(projectId, entry(), 'hero');
  expect((await reindexAllSettingMd(project, deps)).orphaned).toBe(1);
  expect(
    getDb().prepare("SELECT 1 FROM closure_relation WHERE relation_id='orphan'").get(),
  ).toBeUndefined();
});

it('orphan cleanup refuses archived pending and foreign registration without deleting products', async () => {
  await write();
  unlinkSync(file);
  const before = sqlSnapshot();
  for (const [column, value] of [
    ['deleted_at', '2026-11-01'],
    ['identity_backfill_pending', 1],
    ['project_path', path.join(root, 'foreign')],
  ] as const) {
    const row = getDb()
      .prepare(`SELECT ${column} value FROM projects WHERE project_id=?`)
      .get(projectId) as { value: unknown };
    getDb().prepare(`UPDATE projects SET ${column}=? WHERE project_id=?`).run(value, projectId);
    await expect(reindexAllSettingMd(project, deps)).rejects.toThrow(
      'setting-link-work-unavailable',
    );
    expect(sqlSnapshot()).toBe(before);
    getDb().prepare(`UPDATE projects SET ${column}=? WHERE project_id=?`).run(row.value, projectId);
  }
});

it('orphan cleanup rejects a document appearing after the inventory final stat without deleting products', async () => {
  await write();
  const before = sqlSnapshot();
  for (const threshold of [2, 4]) {
    unlinkSync(file);
    let stats = 0;
    fixture.afterStat = (filePath) => {
      if (filePath === path.join(project, 'settings') && ++stats === threshold) {
        fixture.afterStat = undefined;
        writeFileSync(file, prose());
      }
    };
    await expect(reindexAllSettingMd(project, deps)).rejects.toThrow(
      'setting-link-inventory-changed-during-cleanup',
    );
    expect(stats).toBe(threshold);
    expect(sqlSnapshot()).toBe(before);
  }
});

it('registered project directory aliases retain current zero witnesses in qualification and backfill', async () => {
  const alias = path.join(root, 'project-alias');
  symlinkSync(project, alias, 'junction');
  allowPath(alias);
  try {
    getDb()
      .prepare('UPDATE projects SET project_path=?,local_fingerprint=? WHERE project_id=?')
      .run(alias, alias, projectId);
    writeFileSync(file, prose());
    expect(await reindexSettingMd(alias, path.join(alias, 'settings/lore.md'), deps)).toBe(true);
    const result = qualifySettingLinkIndex(getDb(), alias, projectId);
    expect(result.documentQualifications.get(entry())?.status).toBe('current');
    result.assertCurrent();
    writeFileSync(path.join(project, 'settings/second.md'), '# Second');
    expect((await reindexAllSettingMd(alias, deps)).reindexed).toBe(2);
    expect(qualifySettingLinkIndex(getDb(), alias, projectId).coverage.status).toBe('current');
  } finally {
    if (process.platform === 'win32') rmdirSync(alias);
    else unlinkSync(alias);
  }
});

it('publication rechecks a foreign owner installed before baseline capture inside the WAL transaction', async () => {
  await write();
  writeFileSync(file, prose('', '# Updated author source'));
  const originalWitness = witness();
  let reads = 0,
    replaced = false;
  fixture.afterRead = () => {
    // Project + setting descriptor reads consume four readSync calls. The next
    // actual inventory/source read is after the initial SQL ownership check.
    if (++reads === 5) {
      fixture.afterRead = undefined;
      replaced = true;
      getDb()
        .prepare(
          "UPDATE closure_entry SET source_kind='setting_card',body_text='Foreign owned body' WHERE entry_id=?",
        )
        .run(entry());
    }
  };
  expect(await reindexSettingMd(project, file, deps)).toBe(false);
  expect(replaced).toBe(true);
  expect(
    getDb()
      .prepare('SELECT source_kind,body_text FROM closure_entry WHERE entry_id=?')
      .get(entry()),
  ).toEqual({ source_kind: 'setting_card', body_text: 'Foreign owned body' });
  expect(witness()).toEqual(originalWitness);
  expect(current()?.status).not.toBe('current');
});

it('final synchronous assertions fence source inventory projection witness and rows across awaits', async () => {
  await write();
  for (const change of [
    () => writeFileSync(file, prose('', '# Final file drift')),
    () => writeFileSync(path.join(project, 'settings/new.md'), '# New unprocessed'),
    () =>
      getDb().prepare("UPDATE closure_entry SET body_text='changed' WHERE entry_id=?").run(entry()),
    () =>
      getDb()
        .prepare("UPDATE closure_setting_link_document SET updated_at='changed' WHERE entry_id=?")
        .run(entry()),
    () =>
      getDb()
        .prepare("UPDATE projects SET local_fingerprint='changed' WHERE project_id=?")
        .run(projectId),
  ]) {
    await reindexSettingMd(project, file, deps);
    const result = qualify();
    await Promise.resolve();
    change();
    expect(() => result.assertCurrent()).toThrow(/setting-link-.*changed|work-unavailable/);
    getDb()
      .prepare('UPDATE projects SET local_fingerprint=? WHERE project_id=?')
      .run(project, projectId);
    const added = path.join(project, 'settings/new.md');
    try {
      unlinkSync(added);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
});

it('producer rejects source lookup inventory and registration drift during real numeric embedding', async () => {
  install();
  await write();
  for (const mutate of [
    () => writeFileSync(file, prose('', '# Source drift after embedding')),
    () =>
      writeFileSync(
        path.join(project, 'project.yaml'),
        readFileSync(path.join(project, 'project.yaml'), 'utf8') + '\n# Lookup input drift\n',
      ),
    () => writeFileSync(path.join(project, 'settings/new.md'), '# New inventory'),
    () =>
      getDb()
        .prepare("UPDATE projects SET local_fingerprint='changed' WHERE project_id=?")
        .run(projectId),
  ]) {
    hook = undefined;
    await reindexSettingMd(project, file, deps);
    const before = sqlSnapshot();
    hook = () => {
      hook = undefined;
      mutate();
    };
    await expect(
      write('linked_entities: []', `# New numeric input ${documentCalls}`),
    ).rejects.toThrow(/setting-link-.*changed|work-unavailable/);
    expect(sqlSnapshot()).toBe(before);
    getDb()
      .prepare('UPDATE projects SET local_fingerprint=? WHERE project_id=?')
      .run(project, projectId);
    try {
      unlinkSync(path.join(project, 'settings/new.md'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
});

it('pre-abort and final abort preserve the exact caller reason without publication', async () => {
  const abort = new AbortController(),
    reason = new Error('f6-exact-caller-abort');
  abort.abort(reason);
  expect(() =>
    qualifySettingLinkIndex(getDb(), 'missing-project', projectId, abort.signal),
  ).toThrow(reason);
  await write();
  const resultAbort = new AbortController();
  const result = qualifySettingLinkIndex(getDb(), project, projectId, resultAbort.signal);
  resultAbort.abort(reason);
  expect(() => result.assertCurrent()).toThrow(reason);
  install();
  const during = new AbortController();
  const before = sqlSnapshot();
  hook = () => {
    hook = undefined;
    during.abort(reason);
  };
  const nativeSummaryContext = {
    projectPath: project,
    originalRequestId: 'controlled-f6',
    origin: { lane: 'background' as const, sessionId: 'f6', requireNativeParent: true as const },
    runPlan: { planId: 'f6' },
    abortSignal: during.signal,
  };
  writeFileSync(file, prose('', '# Abort before publication'));
  await expect(reindexSettingMd(project, file, { ...deps, nativeSummaryContext })).rejects.toBe(
    reason,
  );
  expect(sqlSnapshot()).toBe(before);
});

it('readonly old-schema reads never initialize missing completion storage', async () => {
  await write();
  getDb().exec('DROP TABLE closure_setting_link_document');
  const database = getDb().name;
  closeDb();
  const reader = openSettingLinkQualificationReadonly(database);
  try {
    const result = reader.qualify(project, projectId);
    expect(result.documentQualifications.get(entry())?.status).toBe('unverified');
    expect(result.documentQualifications.get(entry())?.reason).toMatch(/witness-missing/);
    result.assertCurrent();
  } finally {
    reader.close();
  }
  expect(reader.closed).toBe(true);
});

it('closed producer preserves zero nonzero and unprocessed documents with optional cold-process export', async () => {
  await write();
  const other = path.join(project, 'settings/nonzero.md');
  writeFileSync(other, prose('linked_entities: [hero]').replace('id: lore', 'id: nonzero'));
  await reindexSettingMd(project, other, deps);
  expect(qualify().coverage.status).toBe('current');
  writeFileSync(path.join(project, 'settings/unprocessed.md'), '# Unprocessed');
  const state = { project, projectId, database: getDb().name };
  closeDb();
  const reader = openSettingLinkQualificationReadonly(state.database);
  try {
    const result = reader.qualify(project, projectId);
    expect(result.documentQualifications.get(entry())?.status).toBe('current');
    expect(result.documentQualifications.get(`${projectId}:nonzero`)?.status).toBe('current');
    expect(result.documentQualifications.get(`${projectId}:unprocessed`)?.status).toBe(
      'unverified',
    );
    result.assertCurrent();
  } finally {
    reader.close();
  }
  if (process.env.F6_EVIDENCE) {
    writeFileSync(path.join(process.env.F6_EVIDENCE, 'cold.json'), JSON.stringify(state));
    keep = true;
  }
});

it('rejected registration or project parsing never enumerates or reads settings even in the final guard', async () => {
  await write();
  const db = getDb();
  let enumerations = 0;
  fixture.onDirectoryRead = (directory) => {
    if (directory.startsWith(path.join(project, 'settings'))) enumerations++;
  };
  const exercise = () => {
    const before = fixture.openedTargets.length;
    const result = qualify();
    result.assertCurrent();
    expect(result.inventory.complete).toBe(false);
    expect(result.inventory.documents).toEqual([]);
    expect(result.bases).toEqual([]);
    expect(result.coverage.status).toBe('unverified');
    expect(
      fixture.openedTargets
        .slice(before)
        .filter((target) => target.startsWith(path.join(project, 'settings'))),
    ).toEqual([]);
    expect(enumerations).toBe(0);
  };
  for (const [column, value] of [
    ['deleted_at', '2026-11-01'],
    ['identity_backfill_pending', 1],
    ['project_path', root],
  ] as const) {
    const old = db
      .prepare(`SELECT ${column} value FROM projects WHERE project_id=?`)
      .get(projectId) as { value: unknown };
    db.prepare(`UPDATE projects SET ${column}=? WHERE project_id=?`).run(value, projectId);
    exercise();
    db.prepare(`UPDATE projects SET ${column}=? WHERE project_id=?`).run(old.value, projectId);
  }
  const projectFile = path.join(project, 'project.yaml'),
    raw = readFileSync(projectFile);
  writeFileSync(projectFile, 'meta: [malformed');
  exercise();
  writeFileSync(projectFile, raw);
});

it('bulk rebuild performs bounded whole-inventory reads outside per-document publication transactions', async () => {
  const count = 6,
    settings = path.join(project, 'settings');
  for (let i = 0; i < count; i++)
    writeFileSync(path.join(settings, `d${i}.md`), `# Document ${i}\nbody`);
  let enumerations = 0,
    transactionEnumerations = 0;
  fixture.onDirectoryRead = (directory) => {
    if (directory === settings) {
      enumerations++;
      if (getDb().inTransaction) transactionEnumerations++;
    }
  };
  const before = fixture.openedTargets.length;
  expect(await reindexAllSettingMd(project, deps)).toEqual({ reindexed: count, orphaned: 0 });
  const documentReads = fixture.openedTargets
    .slice(before)
    .filter((target) => target.startsWith(settings)).length;
  expect(enumerations).toBe(2);
  expect(transactionEnumerations).toBe(0);
  expect(documentReads).toBeLessThanOrEqual(16 * count);
  fixture.onDirectoryRead = undefined;
  expect(qualify().coverage.status).toBe('current');
});

it('a changed bulk sweep preserves valid incremental document commits but refuses collection completion', async () => {
  install();
  writeFileSync(file, prose());
  const later = path.join(project, 'settings/z-later.md');
  writeFileSync(later, '# Later original');
  hook = () => {
    hook = undefined;
    writeFileSync(later, '# Later changed during first document');
  };
  await expect(reindexAllSettingMd(project, deps)).rejects.toThrow(
    'setting-link-inventory-changed-during-sweep',
  );
  expect(witness()).toBeDefined(); // The unchanged first document was actually published.
  expect(current()?.status).toBe('current');
  expect(qualify().coverage.status).toBe('unverified');
  expect(qualify().documentQualifications.get(`${projectId}:z-later`)?.status).toBe('unverified');
  expect(await reindexAllSettingMd(project, deps)).toEqual({ reindexed: 1, orphaned: 0 });
  expect(qualify().coverage.status).toBe('current');
});

it('exact4096 documents admit ignored ordinary files in either sort position and reject an actual4097th document', () => {
  writeFileSync(file, '# Representative native source');
  const captured = nativeFiles.readNativeConsumedFile(file, project);
  const names = Array.from({ length: 4096 }, (_, i) => `d${String(i).padStart(4, '0')}.md`);
  fixture.virtualNames = {
    directory: path.join(project, 'settings'),
    representative: file,
    names: ['_first.txt', ...names, 'zz-last.txt'],
  };
  const reader = vi.spyOn(nativeFiles, 'readNativeConsumedFile').mockImplementation(() => captured);
  const guard = vi.spyOn(pathGuard, 'assertWithinProject').mockImplementation(() => {});
  try {
    const result = scanSettingMdInventory(project);
    expect(result.complete).toBe(true);
    expect(result.documents).toHaveLength(4096);
    expect(reader).toHaveBeenCalledTimes(4096);
    fixture.virtualNames.names.push('zz-extra.md');
    reader.mockClear();
    const overflow = scanSettingMdInventory(project);
    expect(overflow.complete).toBe(false);
    expect(overflow.documents).toHaveLength(4096);
    expect(
      overflow.issues.some((issue) => issue.reason === 'setting-link-inventory-work-limit'),
    ).toBe(true);
    expect(reader).toHaveBeenCalledTimes(4096);
  } finally {
    reader.mockRestore();
    guard.mockRestore();
    fixture.virtualNames = undefined;
  }
});

it('native invalidUTF8 consumes admitted byte work and a file exceeding the remaining allowance is never opened', () => {
  const sizes = [16, 16, 16, 15, 2];
  for (const [i, size] of sizes.entries())
    writeFileSync(path.join(project, `settings/b${i}.md`), Buffer.alloc(size * 1024 * 1024, 0xff));
  const before = fixture.openedTargets.length;
  fixture.readBytes = 0;
  const result = scanSettingMdInventory(project);
  expect(result.complete).toBe(false);
  expect(
    result.issues.filter((issue) => issue.reason === 'native-consumed-file-not-utf8'),
  ).toHaveLength(4);
  expect(result.issues.some((issue) => issue.reason === 'setting-link-inventory-work-limit')).toBe(
    true,
  );
  expect(fixture.readBytes).toBe(63 * 1024 * 1024);
  expect(fixture.openedTargets.slice(before)).toHaveLength(4);
  expect(fixture.openedTargets.slice(before)).not.toContain(path.join(project, 'settings/b4.md'));
  expect(fixture.descriptors.size).toBe(0);
});

it('incomplete bulk inventories emit bounded truthful reasons through the existing logger', async () => {
  const logger = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
  try {
    fixture.denied = path.join(project, 'settings');
    expect(await reindexAllSettingMd(project, deps)).toEqual({ reindexed: 0, orphaned: 0 });
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId,
        issueCount: 1,
        issues: [expect.objectContaining({ reason: 'f6-controlled-EACCES' })],
      }),
      'setting_md reindex: incomplete settings inventory',
    );
    fixture.denied = '';
    logger.mockClear();
    const original = path.join(root, 'hardlink-source');
    writeFileSync(original, '# Not ordinary settings');
    for (let i = 0; i < 20; i++) linkSync(original, path.join(project, `settings/bad${i}.md`));
    expect(await reindexAllSettingMd(project, deps)).toEqual({ reindexed: 0, orphaned: 0 });
    const details = logger.mock.calls[0][0] as { issueCount: number; issues: unknown[] };
    expect(details.issueCount).toBe(20);
    expect(details.issues).toHaveLength(8);
  } finally {
    logger.mockRestore();
  }
});

it('the witness child address is indexed and native foreign-key deletion cascades only the actual parent', async () => {
  await write();
  expect(getDb().pragma('index_info(idx_setting_link_document_entry)')).toEqual([
    expect.objectContaining({ name: 'entry_id' }),
  ]);
  const plan = getDb()
    .prepare(
      'EXPLAIN QUERY PLAN SELECT project_id FROM closure_setting_link_document WHERE entry_id=?',
    )
    .all(entry()) as Array<{ detail: string }>;
  expect(plan.some((row) => row.detail.includes('idx_setting_link_document_entry'))).toBe(true);
  getDb()
    .prepare('DELETE FROM closure_entry WHERE project_id=? AND entry_id=?')
    .run(projectId, entry());
  expect(witness()).toBeUndefined();
});

it('supported empty whitespace and comment-only headers produce exact zero witnesses with unchanged UTF16 bodies', async () => {
  const body = '# Lore\r\n作者😀正文\r\n尾行';
  for (const header of ['', ' \t\r\n', '# Comment\r\n', ' \t# Comment\r\n\r\n', '{}\r\n']) {
    const raw = `---\r\n${header}---\r\n${body}`;
    expect(parseSettingMd(raw)).toEqual({ frontmatter: {}, body });
    writeFileSync(file, raw);
    await reindexSettingMd(project, file, deps);
    expect(current()?.status).toBe('current');
    expect(qualify().bases[0].edges).toEqual([]);
    expect(
      getDb().prepare('SELECT body_text FROM closure_entry WHERE entry_id=?').get(entry()),
    ).toEqual({ body_text: body });
  }
  expect(parseSettingMd('---\n---')).toEqual({ frontmatter: {}, body: '' });
  writeFileSync(file, '---\n---');
  await reindexSettingMd(project, file, deps);
  expect(current()?.status).toBe('current');
  expect(qualify().bases[0].edges).toEqual([]);
  expect(
    getDb().prepare('SELECT body_text FROM closure_entry WHERE entry_id=?').get(entry()),
  ).toEqual({ body_text: '' });
});

it('standalone fences and record-only metadata refuse malformed timestamp binary and later author link lines', async () => {
  const unclosed = '---\n# Header\n---not-a-fence\nlinked_entities: [hero]\n# Authored😀';
  expect(parseSettingMd(unclosed)).toEqual({
    frontmatter: {},
    body: unclosed,
    linkMetadataIssue: 'setting-link-frontmatter-invalid',
  });
  for (const raw of [
    unclosed,
    '---\n2026-11-01\n---\n# Kept😀',
    '---\n!!binary SGVsbG8=\n---\n# Kept😀',
    '---\nnull\n---\n# Kept😀',
    '---\n[]\n---\n# Kept😀',
  ]) {
    const parsed = parseSettingMd(raw);
    expect(parsed.linkMetadataIssue).toBeDefined();
    writeFileSync(file, raw);
    await reindexSettingMd(project, file, deps);
    expect(witness()).toBeUndefined();
    expect(current()?.status).toBe('unverified');
    expect(
      getDb().prepare('SELECT body_text FROM closure_entry WHERE entry_id=?').get(entry()),
    ).toEqual({ body_text: parsed.body });
  }
  for (const tagged of ['!!timestamp 2026-11-01', '!!binary SGVsbG8=']) {
    const value = yaml.parse(tagged, { customTags: ['timestamp', 'binary'] });
    expect(['[object Date]', '[object Uint8Array]']).toContain(
      Object.prototype.toString.call(value),
    );
    fixture.yamlValue = { value };
    try {
      expect(parseSettingMd(`---\n${tagged}\n---\n# Exact😀`)).toEqual({
        frontmatter: {},
        body: '# Exact😀',
        linkMetadataIssue: 'setting-link-frontmatter-unsupported',
      });
    } finally {
      fixture.yamlValue = undefined;
    }
  }
});

it('valid matching previous witnesses become stale while absent corrupt foreign and relation-only inputs stay unverified', async () => {
  for (const metadata of [
    'linked_entities: [missing]',
    'linked_entities: [hero, 7]',
    'linked_entities: [unclosed',
  ]) {
    await write();
    const before = witness();
    writeFileSync(file, prose(metadata));
    const result = qualify();
    expect(result.documentQualifications.get(entry())?.status).toBe('stale');
    expect(result.documentQualifications.get(entry())?.reason).toMatch(
      /unresolved|unsupported|invalid/,
    );
    expect(result.bases).toEqual([]);
    expect(witness()).toEqual(before);
    await reindexSettingMd(project, file, deps);
    expect(current()?.status).toBe('unverified');
    expect(witness()).toBeUndefined();
  }
  for (const mutation of [
    "'{'",
    "json_set(basis_json,'$.input.workId','foreign')",
    "json_set(basis_json,'$.input.entryId','foreign')",
    "json_set(basis_json,'$.projectRef.work.registryId','foreign')",
    "json_set(basis_json,'$.input.relativePath','settings/foreign.md')",
  ]) {
    await write();
    getDb()
      .prepare(`UPDATE closure_setting_link_document SET basis_json=${mutation} WHERE entry_id=?`)
      .run(entry());
    expect(current()?.status).toBe('unverified');
    expect(qualify().bases).toEqual([]);
  }
  await write('linked_entities: [hero]');
  getDb().prepare('DELETE FROM closure_setting_link_document WHERE entry_id=?').run(entry());
  const result = qualify();
  expect(result.documentQualifications.get(entry())?.status).toBe('unverified');
  expect(result.bases).toEqual([]);
  expect(witness()).toBeUndefined();
});
