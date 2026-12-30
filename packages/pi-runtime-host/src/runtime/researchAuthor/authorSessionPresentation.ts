import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type Database from 'better-sqlite3';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { readProjectDocumentSnapshotSync } from '@closure/storage-engine/sync/projectShardedReader';
import type { SqliteValue } from '@earendil-works/pi-durable/storage/sqlite';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type {
  AuthorApplyTarget,
  AuthorDetailResult,
  AuthorProposalPayload,
  AuthorProposalVersion,
  AuthorSessionCandidate,
  AuthorSessionPendingResult,
  Json,
  NativeAuthorToolSourceRef,
} from '@closure/shared-contracts';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { CLOSURE_PI_HOST_SCHEMA_VERSION } from '../piDurable/nativeProducerConstants';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/shell-core/core/nativeDialoguePorts';
import { readNativeSessionPresentationWitness } from '../piDurable/nativeSessionPresentationWitness';
import { isPlainObject } from '@closure/shell-core/core/piDurableLeafErrors';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  AUTHOR_APPLY_ORIGIN,
  manifestHashOf,
  occurrenceKeyInProject,
  observeCreativeFieldBaseline,
  sha256Hex,
  targetIdOfOccurrenceKey,
  validateProposalPayload,
} from './authorApplicationState';
import { NATIVE_AUTHOR_PROPOSAL_KIND, NATIVE_AUTHOR_SCAN_LIMIT } from './nativeToolProposal';
import { projectNativeAuthorCandidate } from './nativeProposalProjection';
import { qualifyAuthorProfileTarget } from './authorProfileScope';
import { isSafeSettingSlug } from '@closure/shell-core/core/settingSlug';
import {
  parsePresentationJson,
  readAuthorPresentationSource,
  type AuthorPresentationReader,
} from './authorPresentationSource';

type Detail = Extract<AuthorDetailResult, { status: 'accepted' }>['view'];
interface ProposalRow {
  proposal_id: string;
  version: number;
  activity_id: string | null;
  proposal_kind: string;
  source_refs_json: string;
  targets_json: string;
  manifest_hash: string;
  payload_json: string;
  created_at_ms: number;
}
const fail = (reason: string): never => {
  throw new Error(reason);
};
function versionOf(row: ProposalRow): AuthorProposalVersion {
  const payload = parsePresentationJson<AuthorProposalPayload>(row.payload_json);
  const sourceRefs = parsePresentationJson<AuthorProposalPayload['sourceRefs']>(
    row.source_refs_json,
  );
  const targets = parsePresentationJson<AuthorApplyTarget[]>(row.targets_json);
  const combined = {
    ...payload,
    proposalId: row.proposal_id,
    sourceRefs,
    targets,
    proposalKind: row.proposal_kind,
  };
  if (
    !Number.isSafeInteger(row.version) ||
    row.version < 1 ||
    !Number.isSafeInteger(row.created_at_ms) ||
    !validateProposalPayload(combined).ok ||
    manifestHashOf({ ...combined, version: row.version }) !== row.manifest_hash ||
    sourceRefs.length > 128
  )
    return fail('native-author-manifest-corrupt');
  return {
    proposalId: row.proposal_id,
    version: row.version,
    ...(row.activity_id === null ? {} : { activityId: row.activity_id }),
    proposalKind: row.proposal_kind,
    sourceRefs,
    targets,
    summaryText: payload.summaryText,
    generatedBy: payload.generatedBy,
    manifestHash: row.manifest_hash,
    createdAtMs: row.created_at_ms,
    ...(payload.draftChoices === undefined ? {} : { draftChoices: payload.draftChoices }),
    ...(payload.parent === undefined ? {} : { parent: payload.parent }),
  };
}
function decisionsOf(
  tx: AuthorPresentationReader,
  projectPath: string,
  proposalId: string,
): Detail['decisions'] {
  const rows = tx.allSync<{
    action_key: string;
    proposal_version: number;
    manifest_hash: string;
    payload_hash: string;
    decision_id: string;
    session_id: string;
    actor: string;
    decision: 'approved' | 'rejected';
    selected_target_ids_json: string;
    granted_at_ms: number;
    expires_at_ms: number | null;
  }>(
    `SELECT * FROM closure_research_author_decisions WHERE project_path=? AND proposal_id=? ORDER BY granted_at_ms DESC LIMIT ${NATIVE_AUTHOR_SCAN_LIMIT + 1}`,
    projectPath,
    proposalId,
  );
  if (rows.length > NATIVE_AUTHOR_SCAN_LIMIT) return fail('native-author-detail-window-exhausted');
  return rows.map((row) => {
    const selectedTargetIds = parsePresentationJson<unknown>(row.selected_target_ids_json);
    if (
      !Array.isArray(selectedTargetIds) ||
      !selectedTargetIds.every((id) => typeof id === 'string') ||
      !['approved', 'rejected'].includes(row.decision)
    )
      return fail('native-author-decision-corrupt');
    return {
      actionKey: row.action_key,
      proposalId,
      proposalVersion: row.proposal_version,
      manifestHash: row.manifest_hash,
      payloadHash: row.payload_hash,
      decisionId: row.decision_id,
      sessionId: row.session_id,
      actor: row.actor,
      decision: row.decision,
      selectedTargetIds,
      grantedAtMs: row.granted_at_ms,
      ...(row.expires_at_ms === null ? {} : { expiresAtMs: row.expires_at_ms }),
    };
  });
}
function receiptsOf(
  tx: AuthorPresentationReader,
  projectPath: string,
  proposalId: string,
): Detail['receipts'] {
  const prefix = `author-apply:${sha256Hex(projectPath).slice(0, 8)}:${proposalId}:`;
  const rows = tx.allSync<{ occurrence_key: string; status: string; result_json: string | null }>(
    `SELECT occurrence_key,status,result_json FROM closure_pi_occurrences WHERE origin=? AND occurrence_key LIKE ? LIMIT ${NATIVE_AUTHOR_SCAN_LIMIT + 1}`,
    AUTHOR_APPLY_ORIGIN,
    `${prefix}%`,
  );
  if (rows.length > NATIVE_AUTHOR_SCAN_LIMIT) return fail('native-author-detail-window-exhausted');
  return rows.map((row) => {
    const parts = row.occurrence_key.split(':');
    const version = /^v([1-9][0-9]*)$/.exec(parts[3] ?? '');
    const targetId = targetIdOfOccurrenceKey(row.occurrence_key);
    if (
      !occurrenceKeyInProject(row.occurrence_key, projectPath) ||
      !version ||
      !targetId ||
      !['prepared', 'dispatching', 'unknown', 'confirmed', 'failed-no-effect'].includes(row.status)
    )
      return fail('native-author-receipt-corrupt');
    const outcome =
      row.result_json === null ? undefined : parsePresentationJson<unknown>(row.result_json);
    if (outcome !== undefined && (!isPlainObject(outcome) || typeof outcome.status !== 'string'))
      return fail('native-author-receipt-corrupt');
    const status =
      row.status === 'confirmed'
        ? ('applied' as const)
        : row.status === 'failed-no-effect'
          ? ('rejected-conflict' as const)
          : ('reconciliation-waiting' as const);
    return {
      occurrenceKey: row.occurrence_key,
      targetId,
      proposalId,
      proposalVersion: Number(version[1]),
      actionKeyHash: parts[4],
      status,
      occurrenceStatus: row.status,
      ...(isPlainObject(outcome) && outcome.status === status
        ? { outcome: outcome as unknown as Detail['receipts'][number]['outcome'] }
        : {}),
    };
  });
}
function targetConflict(
  target: AuthorApplyTarget,
  projectPath: string,
  doc: Record<string, unknown>,
): string | undefined {
  if (target.targetKind === 'author-profile-note') {
    try {
      qualifyAuthorProfileTarget(target.baseline);
      return;
    } catch (error) {
      return error instanceof Error ? error.message : 'author-profile-unavailable';
    }
  }
  if (target.targetKind === 'creative-field' || target.targetKind === 'asset-cards') {
    const observed = observeCreativeFieldBaseline(doc, target.targetId);
    if (!observed) return 'field-unmapped';
    if (
      observed.fieldVersion !== target.baseline.fieldVersion ||
      observed.valueSha256 !== target.baseline.valueSha256 ||
      observed.locked !== target.baseline.locked ||
      target.baseline.locked
    )
      return 'baseline-conflict: field value/version/lock changed';
  }
  if (target.targetKind === 'setting-md') {
    if (!isSafeSettingSlug(target.targetId)) return 'path-unsafe';
    const file = path.join(projectPath, 'settings', `${target.targetId}.md`);
    assertWithinProject(projectPath, file);
    if (target.baseline.absent !== !existsSync(file))
      return 'baseline-conflict: md existence changed';
    if (!target.baseline.absent) {
      const bytes = readFileSync(file);
      if (
        sha256Hex(decodeFileToUtf8(bytes)) !== target.baseline.fileSha256 ||
        (target.baseline.byteSha256 !== undefined &&
          createHash('sha256').update(bytes).digest('hex') !== target.baseline.byteSha256)
      )
        return 'baseline-conflict: md bytes changed';
    }
  }
  return undefined;
}
function freshPresentationDoc(projectPath: string): Record<string, unknown> {
  const file = path.join(projectPath, 'project.yaml');
  assertWithinProject(projectPath, file);
  // Pure read-only sharded loader: display must never invoke loadProject repair/migration.
  let snapshot: ReturnType<typeof readProjectDocumentSnapshotSync>;
  try {
    snapshot = readProjectDocumentSnapshotSync(projectPath, {
      assertPath: (p) => assertWithinProject(projectPath, p),
      decodeNonUtf8: true,
      throwOnError: true,
    });
  } catch {
    return fail('native-author-presentation-project-document-invalid');
  }
  if (!snapshot || !isPlainObject(snapshot.doc))
    return fail('native-author-presentation-project-document-invalid');
  return snapshot.doc;
}

/** One snapshot contains witness, original/publication, versions, decisions and effect receipts. */
export function projectAuthorSessionPending(
  tx: AuthorPresentationReader,
  input: { projectPath: string; sessionId: string; actor: string },
): AuthorSessionPendingResult {
  try {
    const witness = readNativeSessionPresentationWitness(tx, input);
    if (witness.status === 'empty-before-admission') {
      return {
        status: 'accepted',
        candidates: [],
        historicalQualification: 'pre-adapter-outcomes-unrecorded',
      };
    }
    if (witness.status !== 'accepted') return witness;
    const rows = tx.allSync<ProposalRow>(
      `SELECT * FROM closure_research_author_proposals WHERE project_path=? AND proposal_kind=? ORDER BY proposal_id,version DESC LIMIT ${NATIVE_AUTHOR_SCAN_LIMIT + 1}`,
      input.projectPath,
      NATIVE_AUTHOR_PROPOSAL_KIND,
    );
    if (rows.length > NATIVE_AUTHOR_SCAN_LIMIT)
      return { status: 'rejected', reason: 'native-author-proposal-window-exhausted' };
    const versions = rows.map(versionOf);
    const candidates: AuthorSessionCandidate[] = [];
    const ancestryOwners = new Set(
      witness.ancestry.flatMap((node) =>
        tx
          .allSync<{ business_id: string }>(
            "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('session','child')",
            input.projectPath,
            node.conversationId,
          )
          .map((row) => row.business_id),
      ),
    );
    let doc: Record<string, unknown> | undefined;
    for (const proposalId of new Set(versions.map((version) => version.proposalId))) {
      const family = versions.filter((version) => version.proposalId === proposalId);
      const visible: AuthorProposalVersion[] = [];
      const issues = new Map<number, string[]>();
      for (const version of family) {
        const refs = version.sourceRefs.filter(
          (ref): ref is NativeAuthorToolSourceRef => ref.kind === 'native-tool',
        );
        if (!refs.length) return fail('native-author-presentation-source-unavailable');
        if (
          !refs.some(
            (ref) =>
              ancestryOwners.has(ref.ownerSessionId) ||
              ref.producerSessionId === input.sessionId ||
              witness.ancestry.some((node) => node.conversationId === ref.conversationId),
          )
        )
          continue;
        let eligible = true;
        const findings: string[] = [];
        for (const source of refs) {
          const published = family.find((entry) => entry.version === source.publicationVersion);
          if (
            !published ||
            !published.sourceRefs.some(
              (ref) =>
                canonicalJsonHash(ref as Json) === canonicalJsonHash(source as unknown as Json),
            )
          )
            return fail('native-author-publication-version-unavailable');
          const proof = readAuthorPresentationSource(tx, input, witness, source, {
            proposalId,
            version: published.version,
            manifestHash: published.manifestHash,
          });
          eligible &&= proof.visible;
          findings.push(...proof.findings);
        }
        // A later choice-only revision has no native entry anchor; a bounded historical view uses its proven publication version.
        if (
          witness.ancestry.some((node) => node.cutoffEntryId !== undefined) &&
          version.parent?.reason === 'draft-choices'
        )
          eligible = false;
        if (eligible) {
          visible.push(version);
          issues.set(version.version, findings);
        }
      }
      if (!visible.length) continue;
      for (const version of family) {
        if (version.version <= 1) continue;
        const parent = family.find((entry) => entry.version === version.parent?.version);
        if (
          !parent ||
          parent.version !== version.version - 1 ||
          parent.manifestHash !== version.parent?.manifestHash
        )
          return fail('native-author-parent-unavailable');
        if (
          version.parent?.reason === 'draft-choices' &&
          (canonicalJsonHash(parent.targets as unknown as Json) !==
            canonicalJsonHash(version.targets as unknown as Json) ||
            canonicalJsonHash(parent.sourceRefs as unknown as Json) !==
              canonicalJsonHash(version.sourceRefs as unknown as Json))
        )
          return fail('native-author-draft-binding-corrupt');
      }
      const decisions = decisionsOf(tx, input.projectPath, proposalId).filter((decision) =>
        visible.some(
          (version) =>
            version.version === decision.proposalVersion &&
            version.manifestHash === decision.manifestHash,
        ),
      );
      const allReceipts = receiptsOf(tx, input.projectPath, proposalId);
      const receipts = allReceipts.filter(
        (receipt) =>
          visible.some((version) => version.version === receipt.proposalVersion) ||
          receipt.status === 'reconciliation-waiting',
      );
      const detail: Detail = {
        proposalId,
        versions: visible,
        decisions,
        receipts,
        staleDisclosure: [...new Set(issues.get(visible[0].version) ?? [])].map((reason) => ({
          ref: proposalId,
          reason,
        })),
      };
      const candidate = projectNativeAuthorCandidate(detail);
      const targets = candidate.targets.map((target) => {
        if (target.state !== 'pending' && target.state !== 'approved') return target;
        const declared = candidate.proposal.targets.find(
          (entry) => entry.targetId === target.targetId,
        )!;
        doc ??= freshPresentationDoc(input.projectPath);
        const conflict = targetConflict(declared, input.projectPath, doc);
        return conflict ? { ...target, state: 'blocked' as const, reason: conflict } : target;
      });
      if (targets.some((target) => target.state !== 'applied' && target.state !== 'rejected'))
        candidates.push({ ...candidate, targets });
    }
    return {
      status: 'accepted',
      candidates,
      historicalQualification: 'pre-adapter-outcomes-unrecorded',
    };
  } catch (error) {
    return {
      status: 'rejected',
      reason: error instanceof Error ? error.message : 'native-author-presentation-invalid',
    };
  }
}

/** Cold IPC read opens existing storage only: no host/harness startup, migrations or recovery. */
export async function readAuthorSessionPresentation(
  projectPath: string,
  sessionId: string,
  actor = DEFAULT_NATIVE_DIALOGUE_ACTOR,
): Promise<AuthorSessionPendingResult> {
  let db: Database.Database | undefined;
  try {
    assertSafePath(projectPath);
    const file = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
    assertWithinProject(projectPath, file);
    if (!existsSync(file))
      return { status: 'rejected', reason: 'native-author-presentation-database-unavailable' };
    db = openManagedSqliteDatabase(file, { readonly: true, fileMustExist: true, queryOnly: true });
    db.exec('BEGIN');
    const connection = db;
    const reader: AuthorPresentationReader = {
      getSync<T extends object>(sql: string, ...params: SqliteValue[]): T | undefined {
        return connection.prepare(sql).get(...params.map((value) => value ?? null)) as
          | T
          | undefined;
      },
      allSync<T extends object>(sql: string, ...params: SqliteValue[]): T[] {
        return connection.prepare(sql).all(...params.map((value) => value ?? null)) as T[];
      },
    };
    const schema = reader.getSync<{ version: number }>(
      'SELECT version FROM closure_pi_host_schema WHERE singleton=1',
    );
    if (schema?.version !== CLOSURE_PI_HOST_SCHEMA_VERSION)
      return { status: 'rejected', reason: 'native-author-presentation-schema-unavailable' };
    const result = projectAuthorSessionPending(reader, { projectPath, sessionId, actor });
    db.exec('COMMIT');
    return result;
  } catch (error) {
    return {
      status: 'rejected',
      reason:
        error instanceof Error && error.message.startsWith('native-author-')
          ? error.message
          : 'native-author-presentation-storage-unavailable',
    };
  } finally {
    db?.close();
  }
}
