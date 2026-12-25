import type Database from 'better-sqlite3';
import path from 'node:path';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import type { RelationDerivationQualification } from './relationIndexQualification';
import {
  assertSettingLinkSourceCurrent,
  settingLinkBasisSchema,
  settingLinkPayload,
  readSettingLinkRows,
  readSettingLinkProject,
  readSettingLinkSource,
  MAX_SETTING_LINK_PROOF_BYTES,
  type SettingLinkBasis,
  type SettingLinkRow,
} from '@closure/storage-engine/db/settingLinkSource';
import {
  readSettingLinkDocuments,
  settingLinkCompletionIssue,
} from '@closure/storage-engine/db/settingLinkCompletion';
import {
  scanSettingMdInventory,
  type SettingMdInventory,
} from '@closure/storage-engine/db/settingMdPaths';

const make = (
  status: RelationDerivationQualification['status'],
  reason: string,
): RelationDerivationQualification => ({
  status,
  reason,
  domain: 'author-plan-reference',
  historicalQualification: 'unverified',
});

/** Mechanical author-reference qualification only; it supplies no tool/read permission. */
export function qualifySettingLinkIndex(
  db: Database.Database,
  projectDir: string,
  projectId: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const readRows = () =>
    db
      .transaction(() => ({
        relations: readSettingLinkRows(db, projectId),
        documents: readSettingLinkDocuments(db, projectId),
      }))
      .deferred();
  const snapshot = readRows(),
    rows = snapshot.relations.rows;
  const groups = new Map<string, SettingLinkRow[]>();
  for (const row of rows) {
    const group = groups.get(row.src_entry_id) ?? [];
    group.push(row);
    groups.set(row.src_entry_id, group);
  }
  let project: ReturnType<typeof readSettingLinkProject> | undefined;
  let projectError: unknown;
  try {
    project = readSettingLinkProject(db, projectDir, projectId);
  } catch (error) {
    signal?.throwIfAborted();
    projectError = error;
  }
  const inventoryRoot = project?.physicalProjectPath;
  const inventory: SettingMdInventory = inventoryRoot
    ? scanSettingMdInventory(inventoryRoot, signal)
    : {
        complete: false,
        documents: [],
        issues: [
          {
            relativePath: 'settings',
            reason:
              projectError instanceof Error
                ? projectError.message
                : 'setting-link-work-unavailable',
          },
        ],
      };
  const inventoryBaseline = JSON.stringify(inventory);
  const documents = new Map(snapshot.documents.rows.map((row) => [row.entry_id, row]));
  const ids = new Set([
    ...groups.keys(),
    ...documents.keys(),
    ...inventory.documents
      .filter((document) => document.settingId)
      .map((document) => `${projectId}:${document.settingId}`),
  ]);
  const qualifications = new Map<string, RelationDerivationQualification>();
  const documentQualifications = new Map<string, RelationDerivationQualification>();
  const sources: SettingLinkBasis[] = [];
  const projections = new Map<string, string>();
  const readProjection = (entryId: string) =>
    db
      .prepare('SELECT project_id,source_kind,body_text FROM closure_entry WHERE entry_id=?')
      .get(entryId) as { project_id: string; source_kind: string; body_text: string } | undefined;
  for (const entryId of ids) {
    signal?.throwIfAborted();
    const group = groups.get(entryId) ?? [],
      witness = documents.get(entryId);
    let document = inventory.documents.find((item) => `${projectId}:${item.settingId}` === entryId);
    let qualification: RelationDerivationQualification;
    let basis: SettingLinkBasis | undefined;
    try {
      if (rows.length > 4096 || snapshot.documents.rows.length > 4096)
        throw new Error('setting-link-work-limit');
      if (
        snapshot.relations.proofBytes + snapshot.documents.proofBytes >
        MAX_SETTING_LINK_PROOF_BYTES
      )
        throw new Error('setting-link-basis-limit');
      if (projectError) throw projectError;
      if (group.some((row) => !row.basis_json))
        throw new Error('setting-link-producer-basis-missing');
      if (witness?.basis_json) {
        const previous = settingLinkBasisSchema.parse(JSON.parse(witness.basis_json));
        const { input, projectRef } = previous;
        const matchingDocument = inventory.documents.find(
          (item) =>
            `${projectId}:${item.settingId}` === entryId &&
            item.relativePath === input.relativePath,
        );
        if (
          !project ||
          input.projectId !== projectId ||
          input.entryId !== entryId ||
          !input.settingId.trim() ||
          input.entryId !== `${projectId}:${input.settingId}` ||
          input.workId !== project.workId ||
          projectRef.work.namespace !== 'project' ||
          projectRef.work.registryId !== projectId ||
          projectRef.work.workId !== project.workId ||
          projectRef.domain !== 'project-document' ||
          projectRef.sourceId !== 'project.yaml' ||
          projectRef.clock !== 'project-document-version' ||
          projectRef.locator?.kind !== 'project-document' ||
          projectRef.locator.key !== 'project.yaml' ||
          projectRef.revision !== String(input.projectVersion) ||
          projectRef.contentHash !== input.projectFile.sha256 ||
          (document && !matchingDocument)
        )
          throw new Error('setting-link-identity-mismatch');
        basis = previous;
        document = matchingDocument ?? document;
      }
      if (!document) throw new Error('setting-link-document-not-in-inventory');
      if (!inventory.complete || document.issue)
        throw new Error(
          document.issue ?? inventory.issues[0]?.reason ?? 'setting-link-inventory-incomplete',
        );
      const source = readSettingLinkSource(
        db,
        projectDir,
        path.join(projectDir, document.relativePath),
        projectId,
        project,
      );
      const issue = settingLinkCompletionIssue(source);
      if (issue) throw new Error(issue);
      if (!basis) throw new Error('setting-link-document-product-witness-missing');
      assertSettingLinkSourceCurrent(db, projectDir, basis, project);
      const expected = new Map(basis.edges.map((edge) => [edge.relation_id, edge]));
      if (
        group.length !== expected.size ||
        group.some(
          (row) =>
            row.basis_json !== witness?.basis_json ||
            JSON.stringify(settingLinkPayload(row)) !==
              JSON.stringify(expected.get(row.relation_id)),
        )
      )
        throw new Error('setting-link-membership-or-payload-changed');
      const projection = readProjection(entryId);
      if (
        !projection ||
        projection.project_id !== projectId ||
        projection.source_kind !== 'setting_md' ||
        projection.body_text !== source.parsed.body
      )
        throw new Error('setting-link-source-or-body-anchor-mismatch');
      projections.set(entryId, JSON.stringify(projection));
      qualification = make('current', 'deterministic-setting-link-document-current');
      sources.push(basis);
    } catch (error) {
      signal?.throwIfAborted();
      qualification = make(
        basis ? 'stale' : 'unverified',
        error instanceof Error ? error.message : 'setting-link-basis-invalid',
      );
    }
    documentQualifications.set(entryId, qualification);
    for (const row of group) qualifications.set(row.relation_id, qualification);
  }
  const empty = make('unverified', 'setting-link-empty-document-product-witness-missing');
  const failed = [...documentQualifications.values()].find((item) => item.status !== 'current');
  const coverage = projectError
    ? make(
        'unverified',
        projectError instanceof Error ? projectError.message : 'setting-link-work-unavailable',
      )
    : !inventory.complete
      ? make('unverified', inventory.issues[0]?.reason ?? 'setting-link-inventory-incomplete')
      : (failed ??
        (inventory.documents.length
          ? make('current', 'deterministic-setting-link-inventory-current')
          : empty));
  const assertCurrent = () => {
    signal?.throwIfAborted();
    if (sources.length) {
      const currentProject = readSettingLinkProject(db, projectDir, projectId);
      for (const basis of sources) {
        signal?.throwIfAborted();
        assertSettingLinkSourceCurrent(db, projectDir, basis, currentProject);
        if (
          JSON.stringify(readProjection(basis.input.entryId)) !==
          projections.get(basis.input.entryId)
        )
          throw new Error('setting-link-projection-changed-during-read');
      }
    }
    if (
      inventoryRoot &&
      JSON.stringify(scanSettingMdInventory(inventoryRoot, signal)) !== inventoryBaseline
    )
      throw new Error('setting-link-inventory-changed-during-read');
    if (JSON.stringify(readRows()) !== JSON.stringify(snapshot))
      throw new Error('setting-link-rows-changed-during-read');
    signal?.throwIfAborted();
  };
  assertCurrent();
  return {
    qualifications,
    documentQualifications,
    bases: sources,
    empty,
    inventory,
    coverage,
    assertCurrent,
  };
}

/** Closed-process consumer of actual SQL/files. It never initializes hot storage or a native Host. */
export function openSettingLinkQualificationReadonly(databasePath: string): {
  qualify: (
    projectDir: string,
    projectId: string,
    signal?: AbortSignal,
  ) => ReturnType<typeof qualifySettingLinkIndex>;
  close: () => void;
  readonly closed: boolean;
} {
  const db = openManagedSqliteDatabase(databasePath, { readonly: true, fileMustExist: true });
  return {
    qualify: (projectDir: string, projectId: string, signal?: AbortSignal) =>
      qualifySettingLinkIndex(db, projectDir, projectId, signal),
    close: () => db.close(),
    get closed() {
      return !db.open;
    },
  };
}
