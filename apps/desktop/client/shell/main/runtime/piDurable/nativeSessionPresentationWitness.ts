import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { isPlainObject } from './runBudget';

export const DEFAULT_NATIVE_DIALOGUE_ACTOR = 'desktop-main';
export const READABLE_NATIVE_SESSION_PERMISSIONS: readonly string[] = [
  '*',
  'discussion',
  'execution',
  'readonly',
  'suggest',
  'auto',
];
export function hasReadableNativeSessionPermission(permissions: readonly string[]): boolean {
  return permissions.some((value) => READABLE_NATIVE_SESSION_PERMISSIONS.includes(value));
}
type Reader = Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>;
export type NativeSessionPresentationWitness =
  | {
      readonly status: 'accepted';
      readonly conversationId: string;
      readonly ancestry: readonly {
        readonly conversationId: string;
        readonly cutoffEntryId?: string;
      }[];
    }
  | { readonly status: 'empty-before-admission'; readonly conversationId: string }
  | { readonly status: 'rejected'; readonly reason: string };
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const refuse = (reason: string): never => {
  throw new Error(`native-author-presentation-${reason}`);
};

/** A read snapshot locator for committed presentation only. Cancellation is retained,
 * not revived. This carries no execution, model, approval or accounting authority. */
export function readNativeSessionPresentationWitness(
  tx: Reader,
  input: {
    readonly projectPath: string;
    readonly sessionId: string;
    readonly actor: string;
  },
): NativeSessionPresentationWitness {
  try {
    if (!input.projectPath || !input.sessionId || !input.actor) return refuse('input-invalid');
    const maps = tx.allSync<{
      conversation_id: string;
      map_kind: string;
      parent_business_id: string | null;
    }>(
      "SELECT conversation_id,map_kind,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child') LIMIT 2",
      input.projectPath,
      input.sessionId,
    );
    if (maps.length !== 1) return refuse('session-map-unavailable');
    const read = (table: 'conversations' | 'entries', id: number) => {
      const row = tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id);
      const record: unknown = row ? JSON.parse(row.record) : undefined;
      if (!isPlainObject(record) || record.id !== id) return refuse('record-unavailable');
      return record;
    };
    const conversationId = maps[0].conversation_id;
    if (!/^[1-9][0-9]*$/.test(conversationId)) return refuse('conversation-invalid');
    let current = Number(conversationId),
      cutoff: number | undefined;
    const ancestry: { conversationId: string; cutoffEntryId?: string }[] = [];
    const cutoffs: { entryId: number; parentIndex: number }[] = [];
    for (;;) {
      if (
        !positive(current) ||
        ancestry.some((node) => node.conversationId === String(current)) ||
        ancestry.length >= 128
      )
        return refuse('ancestry-invalid');
      const record = read('conversations', current);
      const authority = tx.getSync<{
        actor: string;
        project_path: string;
        permissions_json: string;
        input_revision: number;
        cancel_generation: number;
        cancelled: number;
        basis_epoch: number;
        role: string | null;
        model_json: string | null;
        media_json: string | null;
        policy_ceiling: string | null;
        revisions_json: string;
      }>(
        "SELECT actor,project_path,permissions_json,input_revision,cancel_generation,cancelled,basis_epoch,role,model_json,media_json,policy_ceiling,revisions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        String(current),
      );
      if (
        !authority ||
        authority.actor !== input.actor ||
        authority.project_path !== input.projectPath
      )
        return refuse('identity-unavailable');
      const permissions: unknown = JSON.parse(authority.permissions_json);
      if (!Array.isArray(permissions) || !permissions.every((value) => typeof value === 'string'))
        return refuse('read-denied');
      const readable = hasReadableNativeSessionPermission(permissions);
      if (!readable) {
        // Authentication may fail after creating the mapped root but before any
        // input is admitted. Only an unchanged seed with no native work proves
        // there is nothing to recover; this is not a readable-history witness.
        if (
          ancestry.length === 0 &&
          maps[0].map_kind === 'session' &&
          maps[0].parent_business_id === null &&
          record.parent === undefined &&
          record.owner === undefined &&
          permissions.length === 0 &&
          authority.input_revision === 1 &&
          authority.cancel_generation === 0 &&
          authority.cancelled === 0 &&
          authority.basis_epoch === 1 &&
          authority.role === null &&
          authority.model_json === null &&
          authority.media_json === null &&
          authority.policy_ceiling === null &&
          authority.revisions_json === '{}' &&
          !tx.getSync(
            'SELECT 1 FROM closure_pi_bindings WHERE conversation_id=? LIMIT 1',
            String(current),
          ) &&
          !tx.getSync(
            'SELECT 1 FROM closure_pi_attempts WHERE conversation_id=? LIMIT 1',
            String(current),
          ) &&
          !tx.getSync('SELECT 1 FROM entries WHERE conversation_id=? LIMIT 1', current) &&
          !tx.getSync('SELECT 1 FROM submissions WHERE conversation_id=? LIMIT 1', current) &&
          !tx.getSync('SELECT 1 FROM tasks WHERE conversation_id=? LIMIT 1', current)
        ) {
          return { status: 'empty-before-admission', conversationId };
        }
        // An untouched native fork has no local execution grant yet. Display only
        // its exact committed parent range, after every ancestor's read proof below.
        // Any local input, charge, binding or entry prevents this projection exception.
        if (
          permissions.length !== 0 ||
          record.parent === undefined ||
          tx.getSync(
            'SELECT 1 FROM closure_pi_bindings WHERE conversation_id=? LIMIT 1',
            String(current),
          ) ||
          tx.getSync(
            'SELECT 1 FROM closure_pi_attempts WHERE conversation_id=? LIMIT 1',
            String(current),
          ) ||
          tx.getSync('SELECT 1 FROM entries WHERE conversation_id=? LIMIT 1', current) ||
          tx.getSync(
            "SELECT 1 FROM submissions WHERE conversation_id=? AND json_extract(record,'$.type')='input' LIMIT 1",
            current,
          )
        )
          return refuse('read-denied');
      }
      ancestry.push({
        conversationId: String(current),
        ...(cutoff === undefined ? {} : { cutoffEntryId: String(cutoff) }),
      });
      if (record.parent === undefined) break;
      if (
        !isPlainObject(record.parent) ||
        !positive(record.parent.conversationId) ||
        !positive(record.parent.at)
      )
        return refuse('cutoff-invalid');
      current = record.parent.conversationId;
      cutoff = Math.min(cutoff ?? Number.MAX_SAFE_INTEGER, record.parent.at);
      cutoffs.push({ entryId: record.parent.at, parentIndex: ancestry.length });
    }
    // A fork can point at an inherited entry. It must be present in the exact
    // permitted ancestor range, never at that parent's latest publication.
    for (const point of cutoffs) {
      const entry = read('entries', point.entryId);
      const index = ancestry.findIndex(
        (node) => node.conversationId === String(entry.conversationId),
      );
      if (
        index < point.parentIndex ||
        (ancestry[index].cutoffEntryId !== undefined &&
          point.entryId > Number(ancestry[index].cutoffEntryId))
      )
        return refuse('cutoff-unavailable');
    }
    return { status: 'accepted', conversationId, ancestry };
  } catch (error) {
    return {
      status: 'rejected',
      reason: error instanceof Error ? error.message : 'native-author-presentation-record-invalid',
    };
  }
}
