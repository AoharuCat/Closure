import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import { sourceLifecycleRefSchema, type SourceRef } from '@closure/shared-contracts';
import { readNativeConsumedFile, nativeConsumedFileStateSchema } from '../fs/nativeConsumedFiles';
import { readNativeChapterProjectDocumentWithShaReadonly } from '../fs/nativeProjectDocument';
import { normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import { deriveSettingId, parseSettingMd } from './settingMd';
import {
  buildSettingCardLookup,
  resolveSettingLinkTargets,
  settingLinkRows,
  SETTING_LINK_RECIPE,
} from './settingLinks';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const projectInputsSchema = z.object({
  meta: z.object({ id: z.string().min(1), version: z.number().finite().nonnegative().optional() }),
  asset_cards: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().optional(),
        basics: z.object({ aliases: z.array(z.string()).optional() }).optional(),
      }),
    )
    .optional(),
});
const edgeSchema = z.strictObject({
  relation_id: z.string(),
  project_id: z.string(),
  src_entry_id: z.string(),
  tgt_entry_id: z.string(),
  relation_type: z.literal('setting_link'),
  polarity: z.null(),
  visibility: z.null(),
  strength: z.null(),
  source_refs: z.null(),
  source: z.literal('setting_link'),
});
const inputSchema = z.strictObject({
  projectId: z.string(),
  workId: z.string(),
  physicalProjectPath: z.string(),
  registeredPath: z.string(),
  registrationFingerprint: z.string(),
  projectFile: nativeConsumedFileStateSchema,
  projectVersion: z.number(),
  settingFile: nativeConsumedFileStateSchema,
  relativePath: z.string(),
  settingId: z.string(),
  entryId: z.string(),
  lookupHash: z.string(),
});
export const settingLinkBasisSchema = z.strictObject({
  version: z.literal(1),
  recipe: z.string(),
  input: inputSchema,
  projectRef: sourceLifecycleRefSchema,
  edges: z.array(edgeSchema).max(4096),
});
export type SettingLinkBasis = z.infer<typeof settingLinkBasisSchema>;
export const MAX_SETTING_LINK_PROOF_BYTES = 4 * 1024 * 1024;

interface CachedSettingLinkProjectInputs {
  readonly workId: string;
  readonly projectVersion: number;
  readonly lookupHash: string;
  readonly lookup: Map<string, string>;
}

const settingLinkInputsByDoc = new WeakMap<
  Record<string, unknown>,
  CachedSettingLinkProjectInputs
>();

function freezeLookupMap(map: Map<string, string>): Map<string, string> {
  const rejectMutation = (): never => {
    throw new TypeError('setting-link-lookup-readonly');
  };
  Object.defineProperties(map, {
    set: { value: rejectMutation },
    delete: { value: rejectMutation },
    clear: { value: rejectMutation },
  });
  return Object.freeze(map);
}

function resolveCachedSettingLinkProjectInputs(
  doc: Record<string, unknown>,
): CachedSettingLinkProjectInputs {
  const cached = settingLinkInputsByDoc.get(doc);
  if (cached) return cached;
  const project = projectInputsSchema.parse(doc);
  const cards = project.asset_cards ?? [];
  const parsed: CachedSettingLinkProjectInputs = Object.freeze({
    workId: project.meta.id,
    projectVersion: project.meta.version ?? 0,
    lookupHash: hash(
      cards.map((card) => ({
        id: card.id,
        name: card.name ?? null,
        aliases: card.basics?.aliases ?? [],
      })),
    ),
    lookup: freezeLookupMap(buildSettingCardLookup(cards)),
  });
  settingLinkInputsByDoc.set(doc, parsed);
  return parsed;
}

/** No singleton DB, source observer, Host, work restoration or model imports. */
export function readSettingLinkProject(
  db: Database.Database,
  projectDir: string,
  projectId: string,
) {
  const registered = db
    .prepare(`SELECT project_id,project_path,local_fingerprint,deleted_at,identity_backfill_pending
    FROM projects WHERE project_id=?`)
    .get(projectId) as
    | {
        project_id: string;
        project_path: string | null;
        local_fingerprint: string;
        deleted_at: string | null;
        identity_backfill_pending: number;
      }
    | undefined;
  const registeredPath = registered?.project_path ?? registered?.local_fingerprint;
  if (
    !registered ||
    !registeredPath ||
    registered.deleted_at ||
    registered.identity_backfill_pending ||
    normalizeProjectKey(registeredPath) !== normalizeProjectKey(projectDir)
  )
    throw new Error('setting-link-work-unavailable');
  const physicalProjectPath = realpathSync.native(path.resolve(projectDir));
  let projectRead: ReturnType<typeof readNativeChapterProjectDocumentWithShaReadonly>;
  try {
    projectRead = readNativeChapterProjectDocumentWithShaReadonly(physicalProjectPath);
  } catch {
    throw new Error('setting-link-source-missing');
  }
  const parsed = resolveCachedSettingLinkProjectInputs(projectRead.doc);
  return {
    projectId,
    workId: parsed.workId,
    physicalProjectPath,
    registeredPath: normalizeProjectKey(registeredPath),
    registrationFingerprint: registered.local_fingerprint,
    projectFile: projectRead.source,
    projectVersion: parsed.projectVersion,
    lookupHash: parsed.lookupHash,
    lookup: parsed.lookup,
  };
}

export function readSettingLinkSource(
  db: Database.Database,
  projectDir: string,
  filePath: string,
  projectId: string,
  project = readSettingLinkProject(db, projectDir, projectId),
) {
  const relativePath = path.relative(projectDir, filePath).replace(/\\/g, '/');
  if (
    !relativePath.startsWith('settings/') ||
    relativePath.split('/').some((part) => part === '..' || !part) ||
    !relativePath.toLowerCase().endsWith('.md')
  )
    throw new Error('setting-link-path-invalid');
  const settingRead = readNativeConsumedFile(
    path.join(project.physicalProjectPath, relativePath),
    project.physicalProjectPath,
  );
  if (!settingRead.bytes) throw new Error('setting-link-source-missing');
  const content = settingRead.bytes.toString('utf8');
  const parsed = parseSettingMd(content);
  const settingId = deriveSettingId(path.basename(filePath), parsed.frontmatter);
  const entryId = `${projectId}:${settingId}`;
  const { lookup, ...projectInput } = project;
  const input = inputSchema.parse({
    ...projectInput,
    settingFile: settingRead.source,
    relativePath,
    settingId,
    entryId,
  });
  return { input, content, parsed, lookup };
}
export type SettingLinkSource = ReturnType<typeof readSettingLinkSource>;

/** Assembly is replayable; only the original writer persists its captured output. */
export function assembleSettingLinkBasis(
  source: SettingLinkSource,
  projectRef: SourceRef,
): SettingLinkBasis {
  if (!source.input.settingId) throw new Error('setting-link-setting-identity-missing');
  const targets = resolveSettingLinkTargets(
    source.parsed.frontmatter.linked_entities,
    source.lookup,
  );
  return settingLinkBasisSchema.parse({
    version: 1,
    recipe: SETTING_LINK_RECIPE,
    input: source.input,
    projectRef,
    edges: settingLinkRows(source.input.projectId, source.input.entryId, targets),
  });
}

export function assertSettingLinkSourceCurrent(
  db: Database.Database,
  projectDir: string,
  basis: SettingLinkBasis,
  project = readSettingLinkProject(db, projectDir, basis.input.projectId),
): void {
  if (basis.recipe !== SETTING_LINK_RECIPE) throw new Error('setting-link-recipe-changed');
  const source = readSettingLinkSource(
    db,
    projectDir,
    path.join(projectDir, basis.input.relativePath),
    basis.input.projectId,
    project,
  );
  if (JSON.stringify(source.input) !== JSON.stringify(basis.input))
    throw new Error('setting-link-source-changed');
  const ref = basis.projectRef;
  if (
    ref.work.namespace !== 'project' ||
    ref.work.registryId !== source.input.projectId ||
    ref.work.workId !== source.input.workId ||
    ref.domain !== 'project-document' ||
    ref.sourceId !== 'project.yaml' ||
    ref.clock !== 'project-document-version' ||
    ref.revision !== String(source.input.projectVersion) ||
    ref.contentHash !== source.input.projectFile.sha256 ||
    ref.locator?.kind !== 'project-document' ||
    ref.locator.key !== 'project.yaml'
  )
    throw new Error('setting-link-source-ref-invalid');
  if (JSON.stringify(assembleSettingLinkBasis(source, ref)) !== JSON.stringify(basis))
    throw new Error('setting-link-materialization-input-changed');
}

export const SETTING_LINK_SELECT = `SELECT relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,polarity,
  visibility,strength,source_refs,source,basis_json,updated_at FROM closure_relation
  WHERE project_id=? AND source='setting_link' ORDER BY relation_id LIMIT 4097`;
export type SettingLinkRow = z.infer<typeof edgeSchema> & {
  basis_json: string | null;
  updated_at: string;
};

/** Repeated membership proofs have a total budget, not merely a per-row limit. */
export function serializeSettingLinkBasis(basis: SettingLinkBasis): string {
  const serialized = JSON.stringify(basis);
  if (Buffer.byteLength(serialized) * (1 + basis.edges.length) > MAX_SETTING_LINK_PROOF_BYTES)
    throw new Error('setting-link-basis-limit');
  return serialized;
}

/** SQLite measures persisted proof bytes before any large proof blob reaches JS. */
export function settingLinkProofBytes(
  db: Database.Database,
  projectId: string,
  entryId?: string,
): number {
  return (
    db
      .prepare(`SELECT COALESCE(SUM(proof_bytes),0) bytes FROM
    (SELECT octet_length(basis_json) AS proof_bytes FROM closure_relation WHERE project_id=? AND source='setting_link'
      ${entryId === undefined ? '' : ' AND src_entry_id=?'} ORDER BY relation_id LIMIT 4097)`)
      .get(...(entryId === undefined ? [projectId] : [projectId, entryId])) as { bytes: number }
  ).bytes;
}
export function readSettingLinkRows(db: Database.Database, projectId: string, entryId?: string) {
  return db
    .transaction(() => {
      const proofBytes = settingLinkProofBytes(db, projectId, entryId);
      let sql = SETTING_LINK_SELECT;
      if (proofBytes > MAX_SETTING_LINK_PROOF_BYTES)
        sql = sql.replace('source,basis_json,updated_at', 'source,NULL AS basis_json,updated_at');
      if (entryId !== undefined)
        sql = sql.replace(
          'ORDER BY relation_id LIMIT 4097',
          'AND src_entry_id=? ORDER BY relation_id LIMIT 4097',
        );
      const rows = db
        .prepare(sql)
        .all(...(entryId === undefined ? [projectId] : [projectId, entryId])) as SettingLinkRow[];
      return { rows, proofBytes };
    })
    .deferred();
}
export function settingLinkPayload(row: SettingLinkRow) {
  return {
    relation_id: row.relation_id,
    project_id: row.project_id,
    src_entry_id: row.src_entry_id,
    tgt_entry_id: row.tgt_entry_id,
    relation_type: row.relation_type,
    polarity: row.polarity,
    visibility: row.visibility,
    strength: row.strength,
    source_refs: row.source_refs,
    source: row.source,
  };
}
export function settingLinkRowsMatch(
  db: Database.Database,
  basis: SettingLinkBasis,
  serialized = serializeSettingLinkBasis(basis),
): boolean {
  const { rows, proofBytes } = readSettingLinkRows(db, basis.input.projectId, basis.input.entryId);
  const expected = new Map(basis.edges.map((edge) => [edge.relation_id, edge]));
  return (
    proofBytes <= MAX_SETTING_LINK_PROOF_BYTES &&
    rows.length === expected.size &&
    rows.every(
      (row) =>
        row.basis_json === serialized &&
        JSON.stringify(settingLinkPayload(row)) === JSON.stringify(expected.get(row.relation_id)),
    )
  );
}
