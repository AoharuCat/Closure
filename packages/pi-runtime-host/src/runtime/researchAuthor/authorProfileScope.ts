import type Database from 'better-sqlite3';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  WORKSPACE_DIRECTORY_NAME,
  foldPathForDenyOrKey,
  type AuthorProfileTargetWitness,
} from '@closure/shared-contracts';
import {
  resolveClosureUserDirs,
  resolveDefaultHomedir,
} from '@closure/shell-core/bootstrap/closureUserDirs';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { getAuthorProfilePath } from '@closure/shell-core/core/authorProfilePure';
import { registerPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
import { AUTHOR_APPLY_ORIGIN, targetIdOfOccurrenceKey } from './authorApplicationState';
import {
  NATIVE_PROFILE_AUTO_ORIGIN,
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeProfileAutoOperand,
  nativeToolSessionId,
  parseNativeToolProducer,
} from '../piDurable/nativeProducerConstants';

const LIMIT = 512;
const QUALIFICATION_MS = 5000;
const identityPath = (value: string) => foldPathForDenyOrKey(path.resolve(value));

/** This is an effect locator returned by current native qualification, not caller authority. */
export interface ProfileEffectIdentity {
  readonly projectPath: string;
  readonly occurrenceKey?: string;
  readonly conversationId?: string;
  readonly toolTaskId?: number;
}

export class AuthorProfileScopeRefusal extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'AuthorProfileScopeRefusal';
  }
}
const refuse = (code: string): never => {
  throw new AuthorProfileScopeRefusal(`author-profile-${code}`);
};
const plainFile = (file: string): void => {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
    refuse('target-file-kind-unsupported');
};

export function captureAuthorProfileTarget(): AuthorProfileTargetWitness {
  const homePath = path.resolve(resolveDefaultHomedir());
  const userDirs = resolveClosureUserDirs({ homedir: homePath });
  const configDir = path.resolve(userDirs.configDir);
  const dataDir = path.resolve(userDirs.dataDir);
  const profilePath = path.resolve(getAuthorProfilePath());
  if (identityPath(profilePath) !== identityPath(path.join(configDir, 'author_profile.md')))
    refuse('home-target-mismatch');
  const registryPath = path.join(dataDir, 'data', 'projects.db');
  if (!existsSync(registryPath)) refuse('registry-missing');
  plainFile(registryPath);
  const realDataDir = realpathSync(dataDir);
  const realRegistryPath = realpathSync(registryPath);
  if (
    identityPath(realRegistryPath) !== identityPath(path.join(realDataDir, 'data', 'projects.db'))
  )
    refuse('registry-root-unsupported');
  let profileExists = false;
  try {
    plainFile(profilePath);
    profileExists = true;
  } catch (err) {
    if (err instanceof AuthorProfileScopeRefusal) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') refuse('target-file-kind-unsupported');
  }
  if (profileExists) {
    const realConfigDir = realpathSync(configDir);
    if (
      identityPath(realpathSync(profilePath)) !==
      identityPath(path.join(realConfigDir, 'author_profile.md'))
    )
      refuse('profile-root-unsupported');
  }
  return {
    homePath,
    profilePath,
    registryPath,
    realHomePath: realpathSync(homePath),
    realOrisonPath: realDataDir,
    realRegistryPath,
  };
}

export function qualifyAuthorProfileTarget(expected: AuthorProfileTargetWitness): void {
  const current = captureAuthorProfileTarget();
  if (
    Object.keys(current).some(
      (key) =>
        identityPath(current[key as keyof AuthorProfileTargetWitness]) !==
        identityPath(expected[key as keyof AuthorProfileTargetWitness]),
    )
  )
    refuse('target-root-changed');
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) refuse('native-record-corrupt');
  return value as Record<string, unknown>;
}
function record(raw: string): Record<string, unknown> {
  if (raw.length > 131072) refuse('native-record-window-exhausted');
  const parsed: unknown = JSON.parse(raw);
  return object(parsed);
}

/** The census includes closed and archived native members. Missing history is never zero history. */
function inspectMembers(
  registry: Database.Database,
  current: ProfileEffectIdentity,
  target: AuthorProfileTargetWitness,
): void {
  const rows = registry.prepare('SELECT project_path FROM projects LIMIT ?').all(LIMIT + 1) as {
    project_path: unknown;
  }[];
  if (!rows.length || rows.length > LIMIT) refuse('registry-census-window-unsupported');
  const projects = new Set<string>();
  let own = false;
  for (const row of rows) {
    const registeredPath = row.project_path;
    if (typeof registeredPath !== 'string' || !path.isAbsolute(registeredPath))
      return refuse('registry-member-invalid');
    const project = realpathSync(registeredPath);
    const key = identityPath(project);
    if (projects.has(key)) refuse('registry-member-ambiguous');
    projects.add(key);
    if (key === identityPath(realpathSync(current.projectPath))) own = true;
    const file = path.join(
      registeredPath,
      WORKSPACE_DIRECTORY_NAME,
      'runtime',
      'pi-durable.sqlite',
    );
    if (!existsSync(file)) refuse('native-member-history-missing');
    plainFile(file);
    if (
      identityPath(realpathSync(file)) !==
      identityPath(path.join(project, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'))
    )
      refuse('native-member-history-foreign');
    const native = openManagedSqliteDatabase(file, {
      readonly: true,
      fileMustExist: true,
      timeout: 0,
      busyTimeoutMs: 0,
    });
    try {
      const latch = native
        .prepare('SELECT latched FROM closure_pi_admission_latch WHERE singleton=1')
        .get() as { latched: number } | undefined;
      if (!latch || latch.latched !== 0) refuse('native-member-history-uncertain');
      const mappings = native
        .prepare('SELECT DISTINCT project_path FROM closure_pi_session_map LIMIT 2')
        .all() as { project_path: string }[];
      if (
        mappings.some(
          (mapping) =>
            identityPath(mapping.project_path) !== identityPath(row.project_path as string),
        )
      )
        refuse('native-member-project-mismatch');
      const waiting = native
        .prepare(
          `SELECT occurrence_key FROM closure_pi_occurrences WHERE origin = ? AND status IN ('prepared','dispatching','unknown') LIMIT ?`,
        )
        .all(AUTHOR_APPLY_ORIGIN, LIMIT + 1) as { occurrence_key: string }[];
      if (waiting.length > LIMIT) refuse('native-effect-window-exhausted');
      for (const leaf of waiting) {
        const id = targetIdOfOccurrenceKey(leaf.occurrence_key);
        if (!id) refuse('native-effect-identity-corrupt');
        if (
          id === 'author_profile' &&
          !(
            key === identityPath(realpathSync(current.projectPath)) &&
            leaf.occurrence_key === current.occurrenceKey
          )
        )
          refuse('shared-effect-unresolved');
      }
      const autoLeaves = native
        .prepare(`SELECT occurrence_key, session_id, tool_id, params_hash, manifest_revision, authority_json
        FROM closure_pi_occurrences WHERE origin=? AND status IN ('prepared','dispatching','unknown') LIMIT ?`)
        .all(NATIVE_PROFILE_AUTO_ORIGIN, LIMIT + 1) as {
        occurrence_key: string;
        session_id: string;
        tool_id: string;
        params_hash: string;
        manifest_revision: string;
        authority_json: string;
      }[];
      if (autoLeaves.length > LIMIT) refuse('native-auto-leaf-window-exhausted');
      for (const leaf of autoLeaves) {
        const authority = record(leaf.authority_json);
        const producer = parseNativeToolProducer(
          object(authority.revisions)[NATIVE_TOOL_PRODUCER_REVISION],
        );
        const operand = nativeProfileAutoOperand(producer);
        if (
          identityPath(producer.operation.projectPath) !==
            identityPath(row.project_path as string) ||
          leaf.session_id !== nativeToolSessionId(producer) ||
          leaf.occurrence_key !== `${leaf.session_id}:leaf` ||
          leaf.tool_id !== producer.toolId ||
          leaf.params_hash !== producer.paramsHash ||
          leaf.manifest_revision !== producer.manifestRevision ||
          JSON.stringify(operand.target) !== JSON.stringify(target)
        )
          refuse('native-auto-leaf-identity-corrupt');
        // Even the current unsafe task cannot re-drive its own unresolved append leaf.
        refuse('shared-auto-leaf-unresolved');
      }
      // Native unsafe tool tasks also retain autoApply effects across process death.
      const tools = native
        .prepare(`SELECT t.record AS tool, e.record AS assistant FROM tasks t JOIN entries e ON e.id=json_extract(t.record,'$.input.assistant'),
        json_each(e.record,'$.model[0].content') c WHERE json_extract(t.record,'$.kind')='pi.tool'
        AND json_extract(c.value,'$.type')='toolCall' AND json_extract(c.value,'$.name')='author_profile_update'
        AND json_extract(c.value,'$.id')=json_extract(t.record,'$.input.callId') AND json_extract(c.value,'$.arguments.autoApply')=1 LIMIT ?`)
        .all(LIMIT + 1) as { tool: string; assistant: string }[];
      if (tools.length > LIMIT) refuse('native-auto-effect-window-exhausted');
      for (const row of tools) {
        const tool = record(row.tool);
        if (
          key === identityPath(realpathSync(current.projectPath)) &&
          tool.id === current.toolTaskId &&
          String(tool.conversationId) === current.conversationId
        )
          continue;
        const state = object(tool.state);
        const outcome = state.outcome === undefined ? undefined : object(state.outcome);
        const resultRef = outcome?.result === undefined ? undefined : object(outcome.result);
        const resultId = resultRef?.entryId;
        const result =
          typeof resultId === 'number' && Number.isSafeInteger(resultId)
            ? (native.prepare('SELECT record FROM entries WHERE id=?').get(resultId) as
                | { record: string }
                | undefined)
            : undefined;
        const models = result ? record(result.record).model : undefined;
        const details =
          Array.isArray(models) && models.length === 1
            ? object(object(models[0]).details)
            : undefined;
        const receipt =
          details?.profileReceipt === undefined ? undefined : object(details.profileReceipt);
        if (
          state.status !== 'terminal' ||
          outcome?.status !== 'completed' ||
          !(
            details?.profileEffect === 'not-started' ||
            (receipt?.target && JSON.stringify(receipt.target) === JSON.stringify(target))
          )
        )
          refuse('shared-auto-effect-unresolved');
      }
    } finally {
      native.close();
    }
  }
  if (!own) refuse('producer-project-unregistered');
}

async function bounded<T>(qualify: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      qualify(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new AuthorProfileScopeRefusal('author-profile-qualification-timeout')),
          QUALIFICATION_MS,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A separate connection avoids enclosing unrelated synchronous registry writes in an async transaction. */
export async function withAuthorProfileScope<T>(
  target: AuthorProfileTargetWitness,
  qualify: () => Promise<ProfileEffectIdentity>,
  effect: () => T | Promise<T>,
): Promise<T> {
  return withProjectLock(identityPath(target.profilePath), async () => {
    let registry: Database.Database | undefined;
    let locked = false;
    let effectStarted = false;
    let value: T | undefined;
    let failure: unknown;
    let failed = false;
    try {
      qualifyAuthorProfileTarget(target);
      registry = openManagedSqliteDatabase(target.registryPath, {
        fileMustExist: true,
        timeout: 0,
        busyTimeoutMs: 0,
        journalMode: 'KEEP',
        enforceForeignKeys: false,
      });
      try {
        registry.exec('BEGIN IMMEDIATE');
        locked = true;
      } catch {
        return refuse('registry-exclusion-unavailable');
      }
      const current = await bounded(qualify);
      try {
        inspectMembers(registry, current, target);
      } catch (error) {
        if (error instanceof AuthorProfileScopeRefusal) throw error;
        return refuse('native-member-history-unreadable');
      }
      const fresh = await bounded(qualify);
      if (JSON.stringify(fresh) !== JSON.stringify(current)) refuse('current-leaf-changed');
      qualifyAuthorProfileTarget(target);
      effectStarted = true;
      value = await effect();
    } catch (error) {
      failed = true;
      failure =
        error instanceof AuthorProfileScopeRefusal || effectStarted
          ? error
          : new AuthorProfileScopeRefusal('author-profile-scope-unavailable');
    } finally {
      try {
        if (locked) registry!.exec('ROLLBACK');
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = effectStarted
            ? error
            : new AuthorProfileScopeRefusal('author-profile-registry-release-failed');
        }
      }
      try {
        registry?.close();
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = effectStarted
            ? error
            : new AuthorProfileScopeRefusal('author-profile-registry-close-failed');
        }
      }
    }
    if (failed) throw failure;
    return value as T;
  });
}

registerPiDurableHostPorts({
  authorProfileScope: {
    qualifyAuthorProfileTarget: qualifyAuthorProfileTarget as never,
    captureAuthorProfileTarget: captureAuthorProfileTarget as never,
  },
});
