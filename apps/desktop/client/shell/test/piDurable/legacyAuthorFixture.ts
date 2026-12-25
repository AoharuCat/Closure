import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { materialSchema } from '@closure/shared-contracts';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { resolveRegistryStateRoot } from '@closure/storage-engine/db/registryStateRoot';
import { derivedRelPathFor, materialIdFor } from '../../main/ipc/toolHandlers/materialIngest';
import type { GlobalMaterialRoots } from '../../main/runtime/piDurable/globalMaterialOwner';

/** Same exclusively owned representative legacy setup used by backend acceptance.
 * The caller already redirects ordinary home to these roots. No native state is seeded. */
export function prepareLegacyAuthorFixture(roots: GlobalMaterialRoots, olderColumns = false) {
  if (path.resolve(resolveRegistryStateRoot()) !== path.resolve(roots.registryStateRoot))
    throw new Error('fixture requires caller-owned ordinary home');
  const registryFile = path.join(roots.registryStateRoot, 'projects.db');
  if (existsSync(registryFile) || existsSync(roots.materialsRoot))
    throw new Error('fixture roots must be new');
  mkdirSync(roots.materialsRoot, { recursive: true });
  const db = getDb(); // Genuine retained ordinary registry/schema initializer.
  const ids: Record<string, string> = {};
  for (const [sourcePath, status] of [
    ['retained.txt', 'ready'],
    ['missing.txt', 'failed'],
    ['pending.txt', 'delete-pending'],
  ] as const) {
    const material = materialSchema.parse({
      materialId: materialIdFor('global', sourcePath),
      scope: 'global',
      projectId: null,
      kind: 'prose',
      name: `作者策展 ${sourcePath}`,
      format: 'txt',
      provenance: {
        medium: 'book',
        tier: 'original',
        sourcePath,
        via: 'text-direct',
        extractor: 'legacy-local',
        ingestedAt: '2026-01-01',
        author: '保留作者',
        lang: 'zh-CN',
        originDate: '2001',
        description: '人工补充来源，保持原样',
      },
      quality: {
        ok: true,
        scanned: false,
        nonUtf8: false,
        parseNotes: [],
        charCount: 400,
        chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
      },
      chapters: [],
      chunkSpans: [],
      contentHash: `sha256:${'1'.repeat(64)}`,
      status,
    });
    ids[sourcePath] = material.materialId;
    db.prepare(`INSERT INTO closure_material(material_id,scope,project_id,kind,name,source_path,format,provenance_json,quality_json,chapters_json,chunk_spans_json,content_hash,char_count,status,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      material.materialId,
      'global',
      null,
      material.kind,
      material.name,
      sourcePath,
      'txt',
      JSON.stringify(material.provenance),
      JSON.stringify(material.quality),
      '[]',
      '[]',
      material.contentHash,
      400,
      status,
      '2026-01-01 00:00:00',
    );
    if (sourcePath === 'missing.txt') continue;
    writeFileSync(
      path.join(roots.materialsRoot, sourcePath),
      `旧作者原件 ${sourcePath}\n` + '原文保持。'.repeat(100),
    );
    const derived = path.join(roots.materialsRoot, derivedRelPathFor(sourcePath));
    mkdirSync(path.dirname(derived), { recursive: true });
    writeFileSync(derived, `# 人工校对 ${sourcePath}\n\n手工修正与注释，禁止初始化重新处理。\n`);
  }
  if (olderColumns)
    for (const column of ['source_byte_hash', 'delete_proof_json', 'native_publication_request_id'])
      db.exec(`ALTER TABLE closure_material DROP COLUMN ${column}`);
  closeDb();
  return { registryFile, ids, before: legacyAuthorPreimages(roots) };
}

/** Exact author bytes/raw rows, including missing/pending state. No tolerant projection. */
export function legacyAuthorPreimages(roots: GlobalMaterialRoots) {
  const registryFile = path.join(roots.registryStateRoot, 'projects.db');
  const db = new Database(registryFile, { readonly: true, fileMustExist: true });
  let rows: unknown[], columns: unknown[];
  try {
    rows = db.prepare('SELECT * FROM closure_material ORDER BY material_id').all();
    columns = db.pragma('table_info(closure_material)') as unknown[];
  } finally {
    db.close();
  }
  const files = [
    'retained.txt',
    'missing.txt',
    'pending.txt',
    derivedRelPathFor('retained.txt'),
    derivedRelPathFor('missing.txt'),
    derivedRelPathFor('pending.txt'),
  ].map((relative) => {
    const file = path.join(roots.materialsRoot, relative),
      present = existsSync(file);
    return {
      relative,
      present,
      bytes: present ? readFileSync(file).toString('base64') : null,
      sha256: present ? createHash('sha256').update(readFileSync(file)).digest('hex') : null,
    };
  });
  return {
    registrySha256: createHash('sha256').update(readFileSync(registryFile)).digest('hex'),
    rows,
    columns,
    files,
  };
}
