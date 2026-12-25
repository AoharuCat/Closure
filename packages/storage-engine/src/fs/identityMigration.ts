import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { atomicWriteFileAsync, renameWithRetry } from './asyncAtomicFs';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
  type WorkspaceDomain,
} from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';

const JOURNAL_NAME = '.closure-identity-migration.json';
const entrySchema = z.strictObject({
  relative: z.string(),
  kind: z.enum(['directory', 'file']),
  bytes: z.number().int().nonnegative(),
  sha256: z.string(),
});
const journalSchema = z.strictObject({
  version: z.literal(1),
  operationId: z.uuid(),
  domain: z.enum(['project', 'user']),
  identity: z.string().min(1),
  parent: z.string(),
  createdAt: z.iso.datetime(),
  phase: z.enum(['backed-up', 'staged', 'published', 'complete']),
  entries: z.array(entrySchema),
});
type Journal = z.infer<typeof journalSchema>;
type Entry = z.infer<typeof entrySchema>;

export type IdentityMigrationRefusalCode =
  | 'unsafe-path'
  | 'conflict'
  | 'foreign-identity'
  | 'unsupported-format'
  | 'busy'
  | 'missing'
  | 'incomplete'
  | 'content-changed';

export class IdentityMigrationRefusal extends Error {
  constructor(
    readonly code: IdentityMigrationRefusalCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'IdentityMigrationRefusal';
  }
}

export interface IdentityMigrationOptions {
  /** Existing, caller-owned project directory or private user home. No OS home lookup. */
  parent: string;
  domain: WorkspaceDomain;
  /** Existing work/registry identity, supplied by its original owner. */
  identity: string;
  createIfMissing?: boolean;
  /**
   * Hold the existing domain exclusion for the entire callback. Stop admissions,
   * drain writers and close ALL SQLite/native handles before invoking it.
   * Project callers compose their existing project lock; user callers retain
   * the existing single-instance/lifecycle exclusion. Refuse unknown ownership.
   * This port is not itself a cross-process lock or a close implementation.
   */
  withQuiescedWriters<T>(operation: () => Promise<T>): Promise<T>;
  /** Read-only existing-format/identity/DB integrity check; close its own handles. */
  inspectRoot(
    root: string,
  ): Promise<{ supported: true; identity: string } | { supported: false; reason: string }>;
}

export interface IdentityMigrationResult {
  availability: 'ready';
  kind: 'created' | 'existing' | 'migrated';
  domain: WorkspaceDomain;
  root: string;
  backup?: string;
  journal?: string;
}

function refuse(code: IdentityMigrationRefusalCode, message: string): never {
  throw new IdentityMigrationRefusal(code, message);
}

function statIfPresent(file: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function guarded(parent: string, file: string): void {
  try {
    assertWithinProject(parent, file);
  } catch (error) {
    throw new IdentityMigrationRefusal(
      'unsafe-path',
      `Migration path escapes its domain: ${file}`,
      { cause: error },
    );
  }
  const stat = statIfPresent(file);
  if (stat?.isSymbolicLink()) refuse('unsafe-path', `Migration refuses links: ${file}`);
}

function directory(parent: string, file: string): boolean {
  guarded(parent, file);
  const stat = statIfPresent(file);
  if (stat && !stat.isDirectory()) refuse('unsafe-path', `Expected directory: ${file}`);
  return stat !== undefined;
}

async function snapshot(root: string): Promise<Entry[]> {
  const entries: Entry[] = [];
  async function visit(dir: string): Promise<void> {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      guarded(root, file);
      const stat = fs.lstatSync(file);
      const relative = path.relative(root, file);
      if (stat.isDirectory()) {
        entries.push({ relative, kind: 'directory', bytes: 0, sha256: '' });
        await visit(file);
      } else if (stat.isFile()) {
        const hash = createHash('sha256');
        for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
        entries.push({ relative, kind: 'file', bytes: stat.size, sha256: hash.digest('hex') });
      } else refuse('unsafe-path', `Unsupported migration entry: ${file}`);
    }
  }
  await visit(root);
  return entries;
}

async function unchanged(root: string, entries: Entry[]): Promise<void> {
  if (JSON.stringify(await snapshot(root)) !== JSON.stringify(entries)) {
    refuse('content-changed', `Migration content changed: ${root}`);
  }
}

async function inspect(options: IdentityMigrationOptions, root: string): Promise<void> {
  const found = await options.inspectRoot(root);
  if (!found.supported) refuse('unsupported-format', found.reason);
  if (found.identity !== options.identity)
    refuse('foreign-identity', `Foreign identity at ${root}`);
}

/**
 * Closed-store path migration only. No schema import, authority issuance,
 * payload rewriting, logger, DB singleton, home creation or automatic deletion.
 * The durable record describes migration effects, not business facts.
 */
export async function migrateWorkspaceIdentity(
  options: IdentityMigrationOptions,
): Promise<IdentityMigrationResult> {
  const inputParent = path.resolve(options.parent);
  // Resolve the supplied existing parent once; all derived paths stay inside it.
  const parent = fs.realpathSync.native(inputParent);
  if (!fs.lstatSync(inputParent).isDirectory() || fs.lstatSync(inputParent).isSymbolicLink()) {
    refuse('unsafe-path', `Migration parent is not an ordinary directory: ${inputParent}`);
  }
  if (!options.identity) refuse('foreign-identity', 'An existing identity is required');
  const source = path.join(parent, LEGACY_WORKSPACE_DIRECTORY_NAME);
  const target = path.join(parent, WORKSPACE_DIRECTORY_NAME);
  const journalPath = path.join(parent, JOURNAL_NAME);
  const ready = (
    kind: IdentityMigrationResult['kind'],
    backup?: string,
  ): IdentityMigrationResult => ({
    availability: 'ready',
    kind,
    domain: options.domain,
    root: target,
    ...(backup ? { backup, journal: journalPath } : {}),
  });

  return options.withQuiescedWriters(async () => {
    let sourceExists = directory(parent, source);
    const targetExists = directory(parent, target);
    guarded(parent, journalPath);
    if (sourceExists && targetExists)
      refuse('conflict', 'Both workspace roots exist; preserve both for resolution');

    let journal: Journal | undefined;
    if (statIfPresent(journalPath)) {
      const parsed = journalSchema.safeParse(JSON.parse(fs.readFileSync(journalPath, 'utf8')));
      if (!parsed.success) refuse('incomplete', `Invalid migration record: ${journalPath}`);
      journal = parsed.data;
      if (
        journal.parent !== parent ||
        journal.domain !== options.domain ||
        journal.identity !== options.identity
      ) {
        refuse('foreign-identity', 'Migration record belongs to another domain or identity');
      }
    }

    if (!journal) {
      if (targetExists) {
        await snapshot(target);
        await inspect(options, target);
        return ready('existing');
      }
      if (!sourceExists) {
        if (!options.createIfMissing) refuse('missing', `Workspace data is missing: ${target}`);
        fs.mkdirSync(target);
        return ready('created'); // Original owner initializes new data after admission.
      }
      const entries = await snapshot(source);
      await inspect(options, source);
      journal = {
        version: 1,
        operationId: randomUUID(),
        domain: options.domain,
        identity: options.identity,
        parent,
        createdAt: new Date().toISOString(),
        phase: 'backed-up',
        entries,
      };
      const container = path.join(
        parent,
        `.closure-migration-${journal.createdAt.replaceAll(':', '-')}-${journal.operationId}`,
      );
      guarded(parent, container);
      fs.mkdirSync(container);
      const backup = path.join(container, 'backup');
      fs.mkdirSync(backup);
      // All writers/handles are already closed by the lifecycle owner. Keep every
      // file, including SQLite sidecars and opaque encrypted/native/source bytes.
      for (const entry of entries) {
        const from = path.join(source, entry.relative),
          to = path.join(backup, entry.relative);
        guarded(source, from);
        guarded(backup, to);
        if (entry.kind === 'directory') fs.mkdirSync(to);
        else {
          fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
          const fd = fs.openSync(to, 'r+');
          try {
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
        }
      }
      await unchanged(source, entries);
      await unchanged(backup, entries);
      await inspect(options, backup);
      await atomicWriteFileAsync(journalPath, JSON.stringify(journal, null, 2) + '\n');
    }

    const state = journal;
    const container = path.join(
      parent,
      `.closure-migration-${state.createdAt.replaceAll(':', '-')}-${state.operationId}`,
    );
    const backup = path.join(container, 'backup'),
      stage = path.join(container, 'stage');
    if (!directory(parent, container) || !directory(parent, backup))
      refuse('incomplete', 'Migration backup is missing');
    const stageExists = directory(parent, stage);
    const record = async (phase: Journal['phase']) => {
      state.phase = phase;
      await atomicWriteFileAsync(journalPath, JSON.stringify(state, null, 2) + '\n');
    };

    if (state.phase === 'complete') {
      if (sourceExists || !targetExists || stageExists)
        refuse('conflict', 'Completed migration has divergent roots');
      await snapshot(target);
      await inspect(options, target);
      return ready('existing', backup); // Later author writes must never be replaced by the backup.
    }
    await unchanged(backup, state.entries);
    await inspect(options, backup);

    const renameNonBlocking = (from: string, to: string) =>
      renameWithRetry(from, to, {
        renameFn: async (src, dst) => {
          fs.renameSync(src, dst);
        },
      });

    // Reconcile a crash between a rename and its journal update by actual bytes.
    if (targetExists) {
      if (sourceExists || stageExists)
        refuse('conflict', 'Published migration has divergent roots');
      await unchanged(target, state.entries);
    } else {
      if (stageExists) {
        if (sourceExists) refuse('conflict', 'Both source and migration stage exist');
        await unchanged(stage, state.entries);
        await inspect(options, stage);
        await renameNonBlocking(stage, source); // Restore the original name before retrying the cutover.
        sourceExists = true;
      }
      if (!sourceExists)
        refuse(
          'incomplete',
          'Source and target are missing; retained backup requires explicit recovery',
        );
      await unchanged(source, state.entries);
      await inspect(options, source);
      await record('backed-up');
      await renameNonBlocking(source, stage);
      await record('staged');
      if (statIfPresent(target)) refuse('conflict', 'Target appeared during migration');
      await renameNonBlocking(stage, target);
    }
    await record('published');
    await inspect(options, target);
    await unchanged(target, state.entries);
    await record('complete');
    return ready('migrated', backup);
  });
}
