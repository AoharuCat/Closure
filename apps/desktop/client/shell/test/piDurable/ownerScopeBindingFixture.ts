import path from 'node:path';
import type { Server } from 'node:http';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';

export const refusalTables = [
  'closure_pi_session_map',
  'closure_pi_authority',
  'conversations',
  'closure_pi_bindings',
  'closure_pi_attempts',
  'submissions',
  'entries',
  'tasks',
] as const;
const text = z.string().min(1).max(4096);
const row = z
  .record(z.string().max(128), z.union([z.string().max(65536), z.number().finite(), z.null()]))
  .refine((value) => Object.keys(value).length > 0 && Object.keys(value).length <= 32);
const identity = z
  .object({ namespace: z.literal('project'), workId: text, registryId: text })
  .strict();
const owner = z
  .object({ kind: z.literal('project'), projectPath: text, workId: text, registryId: text })
  .strict();
const positive = z.number().int().positive().safe(),
  nonnegative = z.number().int().nonnegative().safe();
const mappingRow = z
  .object({
    project_path: text,
    map_kind: z.literal('session'),
    business_id: text,
    conversation_id: text,
    created_at_ms: nonnegative,
    parent_business_id: z.null(),
  })
  .strict();
const authorityRow = z
  .object({
    scope: z.literal('conversation'),
    scope_id: text,
    actor: z.literal('desktop-main'),
    project_path: text,
    input_revision: positive,
    cancel_generation: nonnegative,
    cancelled: z.literal(0),
    policy_ceiling: text.nullable(),
    permissions_json: text,
    role: text.nullable(),
    model_json: text.nullable(),
    media_json: text.nullable(),
    revisions_json: text,
    workbench_json: text.nullable(),
    basis_epoch: positive,
    owner_scope_json: text,
    track_scope: text.nullable().optional(),
    updated_at_ms: nonnegative,
  })
  .strict();
const conversationRow = z
  .object({ id: positive, owner_conversation_id: z.null(), owner_task_id: z.null(), record: text })
  .strict();
const schema = z
  .object({
    version: z.literal(1),
    kind: z.literal('controlled-historical-refusal'),
    projectPath: text.refine(path.isAbsolute),
    identity,
    conversationId: z.string().regex(/^[1-9]\d{0,14}$/),
    original: z.object({ sessionId: text, requestId: text, userContent: text }).strict(),
    rows: z
      .object({
        closure_pi_session_map: z.array(mappingRow).length(1),
        closure_pi_authority: z.array(authorityRow).length(1),
        conversations: z.array(conversationRow).length(1),
        closure_pi_bindings: z.array(row).length(0),
        closure_pi_attempts: z.array(row).length(0),
        submissions: z.array(row).length(0),
        entries: z.array(row).length(0),
        tasks: z.array(row).length(0),
      })
      .strict(),
  })
  .strict()
  .superRefine((seed, context) => {
    const fail = () =>
      context.addIssue({
        code: 'custom',
        message: 'Refusal seed identity or pre-native proof mismatch',
      });
    const map = seed.rows.closure_pi_session_map[0],
      authority = seed.rows.closure_pi_authority[0],
      conversation = seed.rows.conversations[0];
    try {
      if (
        map.project_path !== seed.projectPath ||
        map.map_kind !== 'session' ||
        map.business_id !== seed.original.sessionId ||
        map.conversation_id !== seed.conversationId ||
        map.parent_business_id !== null ||
        !Number.isSafeInteger(map.created_at_ms)
      )
        fail();
      if (
        conversation.id !== Number(seed.conversationId) ||
        conversation.owner_conversation_id !== null ||
        conversation.owner_task_id !== null ||
        JSON.stringify(JSON.parse(String(conversation.record))) !==
          JSON.stringify({ id: Number(seed.conversationId) })
      )
        fail();
      const scope = owner.parse(JSON.parse(String(authority.owner_scope_json)));
      const controls = JSON.parse(
        JSON.parse(String(authority.revisions_json))['closure.turn-controls'],
      );
      if (
        authority.scope !== 'conversation' ||
        authority.scope_id !== seed.conversationId ||
        authority.project_path !== seed.projectPath ||
        authority.actor !== 'desktop-main' ||
        authority.cancelled !== 0 ||
        Number(authority.input_revision) < 1 ||
        Number(authority.basis_epoch) < 1 ||
        scope.projectPath !== seed.projectPath ||
        scope.workId !== seed.identity.workId ||
        scope.registryId !== seed.identity.registryId ||
        controls.originRequestId !== seed.original.requestId
      )
        fail();
    } catch {
      fail();
    }
  });
export type RefusalSeed = z.infer<typeof schema>;
export function parseRefusalSeed(value: unknown): RefusalSeed {
  return schema.parse(value);
}

/** Canonical row order, retaining every duplicate and therefore multiplicity. */
export function stableRows(rows: Record<string, Array<Record<string, string | number | null>>>) {
  return Object.fromEntries(
    Object.keys(rows)
      .sort()
      .map((table) => [
        table,
        [...rows[table]].sort((a, b) => {
          const left = canonicalJsonHash(a),
            right = canonicalJsonHash(b);
          return left < right ? -1 : left > right ? 1 : 0;
        }),
      ]),
  );
}
export function readRefusalState(seed: Pick<RefusalSeed, 'projectPath' | 'conversationId'>) {
  const db = new Database(path.join(seed.projectPath, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return Object.fromEntries(
      refusalTables.map((table) => {
        const column =
          table === 'closure_pi_authority'
            ? 'scope_id'
            : table === 'conversations'
              ? 'id'
              : 'conversation_id';
        const scope = table === 'closure_pi_authority' ? " AND scope='conversation'" : '';
        return [
          table,
          db
            .prepare(`SELECT * FROM ${table} WHERE ${column}=?${scope}`)
            .all(seed.conversationId) as Array<Record<string, string | number | null>>,
        ];
      }),
    );
  } finally {
    db.close();
  }
}
export function validateRefusalSeed(
  value: unknown,
  actualIdentity: RefusalSeed['identity'],
): RefusalSeed {
  const seed = parseRefusalSeed(value);
  if (
    canonicalJsonHash(actualIdentity) !== canonicalJsonHash(seed.identity) ||
    canonicalJsonHash(stableRows(readRefusalState(seed))) !==
      canonicalJsonHash(stableRows(seed.rows))
  )
    throw new Error('Refusal seed does not match actual retained identity/rows');
  return seed;
}

export function exactLoopbackFetch(endpoint: string, physicalFetch: typeof fetch): typeof fetch {
  return (input, init) => {
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    if (url !== `${endpoint}/v1/chat/completions`) throw new Error('TEST external egress denied');
    return physicalFetch(input, init);
  };
}
export function listenLoopback(server: Server, port = 0): Promise<void> {
  return new Promise((resolve, reject) => {
    const clear = () => {
      server.off('error', failed);
      server.off('listening', ready);
    };
    const failed = (error: Error) => {
      clear();
      reject(error);
    };
    const ready = () => {
      clear();
      resolve();
    };
    server.once('error', failed);
    server.once('listening', ready);
    try {
      server.listen(port, '127.0.0.1');
    } catch (error) {
      clear();
      reject(error);
    }
  });
}
export async function terminalTurn<T>(
  turn: Promise<T>,
): Promise<{ status: 'fulfilled'; value: T } | { status: 'rejected'; error: unknown }> {
  try {
    return { status: 'fulfilled', value: await turn };
  } catch (error) {
    return { status: 'rejected', error };
  }
}
