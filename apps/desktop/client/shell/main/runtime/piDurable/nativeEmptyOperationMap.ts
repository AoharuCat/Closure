import { isDeepStrictEqual } from 'node:util';
import type { BetterSqliteAdapter, BetterSqliteTransactionContext } from './sqliteAdapter';

interface Mapping {
  project_path: string;
  map_kind: string;
  business_id: string;
  conversation_id: string;
  parent_business_id: string | null;
}
interface Authority {
  scope: string;
  scope_id: string;
  actor: string;
  project_path: string;
  input_revision: number;
  basis_epoch: number;
  cancel_generation: number;
  cancelled: number;
  policy_ceiling: string | null;
  permissions_json: string;
  role: string | null;
  model_json: string | null;
  media_json: string | null;
  revisions_json: string;
}
interface Document {
  id: number;
  kind: string;
  family: number;
  key_value: string;
  scope_kind: string;
  owner_id: number;
  created_at: number;
  retired_at: number | null;
  record: string;
}
const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Read-side proof only. Never grants/reconstructs an original or reports a synthetic zero attempt. */
export function isNeverAdmittedOperationMap(
  tx: BetterSqliteTransactionContext,
  input: { projectPath: string; actor: string; conversationId: string },
): boolean {
  const { projectPath, actor, conversationId } = input;
  if (!/^[1-9][0-9]*$/.test(conversationId) || !Number.isSafeInteger(Number(conversationId)))
    return false;
  const id = Number(conversationId);
  const maps = tx.allSync<Mapping>(
    'SELECT project_path,map_kind,business_id,conversation_id,parent_business_id FROM closure_pi_session_map WHERE conversation_id=? LIMIT 2',
    conversationId,
  );
  if (maps.length !== 1 || maps[0].project_path !== projectPath || maps[0].map_kind !== 'oneshot')
    return false;
  const businessId = maps[0].business_id;
  const conversation = tx.getSync<{
    id: number;
    owner_conversation_id: number | null;
    owner_task_id: number | null;
    record: string;
  }>('SELECT * FROM conversations WHERE id=?', id);
  if (
    !conversation ||
    conversation.owner_conversation_id !== null ||
    conversation.owner_task_id !== null ||
    !isDeepStrictEqual(parse(conversation.record), { id })
  )
    return false;
  if (
    tx.getSync<{ record_type: string }>('SELECT record_type FROM record_ids WHERE id=?', id)
      ?.record_type !== 'conversation'
  )
    return false;
  const authorities = tx.allSync<Authority>(
    'SELECT * FROM closure_pi_authority WHERE scope_id IN (?,?) LIMIT 3',
    conversationId,
    businessId,
  );
  if (authorities.length !== 1) return false;
  const authority = authorities[0];
  if (
    authority.scope !== 'conversation' ||
    authority.scope_id !== conversationId ||
    authority.actor !== actor ||
    authority.project_path !== projectPath ||
    authority.input_revision !== 1 ||
    authority.basis_epoch !== 1 ||
    authority.cancel_generation !== 0 ||
    authority.cancelled !== 0 ||
    authority.policy_ceiling !== null ||
    authority.role !== null ||
    authority.model_json !== null ||
    authority.media_json !== null ||
    !isDeepStrictEqual(parse(authority.permissions_json), []) ||
    !isDeepStrictEqual(parse(authority.revisions_json), {})
  )
    return false;
  const docs = tx.allSync<Document>(
    "SELECT * FROM documents WHERE scope_kind='conversation' AND owner_id=? LIMIT 6",
    id,
  );
  // pi-durable 1.3.0：conversation 新增内建 pi.provider 文档（ProviderDoc，每 fork 新
  // 身份，initial={sessionId:uuidv7()}，非 CLI 条件性）。1.3.0 新会话恒 5 文档；
  // 1.0.0 遗留会话在首次 provider 使用前仍 4 文档（ensureProviderSessionId 惰性迁移
  // 补建）。两种 pristine 形状均接受；pi.provider 按形状验证——sessionId 单键非空串，
  // 值逐会话生成不可深比对。其余内建文档集合外多任何文档仍判非 pristine。
  if (docs.length !== 4 && docs.length !== 5) return false;
  const expected = new Map<
    string,
    | { history: string; fork: string; versions: readonly number[]; content: unknown }
    | {
        history: 'latest';
        fork: 'initial';
        versions: readonly number[];
        providerSessionId: true;
      }
  >([
    ['pi.live', { history: 'latest', fork: 'initial', versions: [1, 2, 3], content: {} }],
    ['pi.inbox', { history: 'latest', fork: 'initial', versions: [1], content: { items: [] } }],
    [
      'pi.usage',
      { history: 'latest', fork: 'initial', versions: [1], content: { models: {}, tools: {} } },
    ],
    ['pi.provider', { history: 'latest', fork: 'initial', versions: [1], providerSessionId: true }],
    ['pi.agent', { history: 'rewindable', fork: 'asOf', versions: [1], content: {} }],
  ]);
  const seen = new Set<string>();
  const created = docs[0].created_at;
  for (const doc of docs) {
    const kind = doc.kind;
    if (typeof kind !== 'string' || seen.has(kind)) return false;
    seen.add(kind);
    const spec = expected.get(kind);
    if (
      !spec ||
      !Number.isSafeInteger(doc.id) ||
      doc.id < 1 ||
      doc.family !== 0 ||
      doc.key_value !== '' ||
      doc.retired_at !== null ||
      doc.scope_kind !== 'conversation' ||
      doc.owner_id !== id ||
      !Number.isSafeInteger(created) ||
      created < 1 ||
      doc.created_at !== created ||
      !isDeepStrictEqual(parse(doc.record), {
        id: doc.id,
        kind,
        scope: { kind: 'conversation', conversationId: id },
        history: spec.history,
        fork: spec.fork,
        createdAt: created,
      }) ||
      tx.getSync<{ record_type: string }>('SELECT record_type FROM record_ids WHERE id=?', doc.id)
        ?.record_type !== 'document'
    )
      return false;
    const revisions = tx.allSync<{ seq: number; kind: string; version: number; content: string }>(
      'SELECT seq,kind,version,content FROM document_revisions WHERE document_id=? LIMIT 2',
      doc.id,
    );
    if (
      revisions.length !== 1 ||
      revisions[0].seq !== created ||
      revisions[0].kind !== 'base' ||
      !spec.versions.includes(revisions[0].version)
    )
      return false;
    const revision = parse(revisions[0].content);
    if ('providerSessionId' in spec) {
      if (spec.providerSessionId !== true) return false;
      const providerRecord =
        revision !== null && typeof revision === 'object'
          ? (revision as Record<string, unknown>)
          : undefined;
      const keys = providerRecord === undefined ? [] : Object.keys(providerRecord);
      if (
        keys.length !== 1 ||
        keys[0] !== 'sessionId' ||
        typeof providerRecord!['sessionId'] !== 'string' ||
        providerRecord!['sessionId'] === ''
      )
        return false;
    } else if (!isDeepStrictEqual(revision, spec.content)) return false;
  }
  // 四个核心内建文档缺一即非 pristine——防「删除一个核心文档」被 1.0.0 遗留形状
  // （无 pi.provider 的 4 文档）别名冒充。pi.provider 本身可缺席：它只是未使用的
  // 身份种子，删除不构成入场证据，语义上仍是 never-admitted。
  if (
    !seen.has('pi.live') ||
    !seen.has('pi.inbox') ||
    !seen.has('pi.usage') ||
    !seen.has('pi.agent')
  )
    return false;
  for (const table of [
    'submissions',
    'tasks',
    'entries',
    'closure_pi_bindings',
    'closure_pi_attempts',
    'closure_pi_boundary',
    'closure_pi_compaction',
    'closure_pi_compaction_staging',
    'closure_pi_manual_compactions',
    'closure_pi_card_runs',
  ]) {
    if (tx.getSync(`SELECT 1 FROM ${table} WHERE conversation_id=? LIMIT 1`, conversationId))
      return false;
  }
  for (const legacyTable of ['closure_research_card_runs', 'closure_research_activity_cards']) {
    if (
      tx.getSync(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1",
        legacyTable,
      ) &&
      tx.getSync(`SELECT 1 FROM ${legacyTable} WHERE conversation_id=? LIMIT 1`, conversationId)
    )
      return false;
  }
  // Even a surviving child/fork edge disproves a pristine unadmitted conversation.
  if (
    tx.getSync(
      "SELECT 1 FROM conversations WHERE owner_conversation_id=? OR json_extract(record,'$.parent.conversationId')=? LIMIT 1",
      id,
      id,
    )
  )
    return false;
  if (
    tx.getSync(
      'SELECT 1 FROM closure_pi_decisions WHERE scope_id IN (?,?) LIMIT 1',
      conversationId,
      businessId,
    )
  )
    return false;
  const occurrences = tx.allSync<{
    session_id: string;
    authority_json: string | null;
    claim_json: string | null;
    evidence_json: string | null;
    result_json: string | null;
  }>(
    'SELECT session_id,authority_json,claim_json,evidence_json,result_json FROM closure_pi_occurrences LIMIT 32769',
  );
  if (occurrences.length > 32768) return false;
  let visited = 0;
  const associated = (value: unknown, depth = 0, contextKey?: string): boolean => {
    if (++visited > 262144 || depth > 32) return true; // unprovable is never empty
    if (
      typeof value === 'string' &&
      (value.trimStart().startsWith('{') || value.trimStart().startsWith('['))
    ) {
      const nested = parse(value);
      return nested === undefined
        ? ['operation', 'authority', 'binding', 'claim', 'evidence', 'closure.operation'].includes(
            contextKey ?? '',
          )
        : associated(nested, depth + 1, contextKey);
    }
    if (!value || typeof value !== 'object') return false;
    for (const [key, item] of Object.entries(value)) {
      if (
        ['conversationId', 'conversation_id', 'scopeId', 'scope_id'].includes(key) &&
        String(item) === conversationId
      )
        return true;
      if (
        ['sessionId', 'session_id', 'businessId', 'business_id'].includes(key) &&
        item === businessId
      )
        return true;
      if (
        ['originalRequestId', 'requestId', 'request_id'].includes(key) &&
        typeof item === 'string' &&
        item.startsWith(businessId + '#')
      )
        return true;
      if (associated(item, depth + 1, key)) return true;
    }
    return false;
  };
  for (const occurrence of occurrences) {
    if (occurrence.session_id === businessId || occurrence.session_id === conversationId)
      return false;
    for (const key of ['authority_json', 'claim_json', 'evidence_json', 'result_json'] as const) {
      const text = occurrence[key];
      if (
        text !== null &&
        (text.length > 8 * 1024 * 1024 || parse(text) === undefined || associated(parse(text)))
      )
        return false;
    }
  }
  return true;
}

interface IdentityCleanup {
  projectPath: string;
  actor: string;
  conversationId: string;
  requestId: string;
  expectedHash: string;
  token: object;
  activeTurns: ReadonlyMap<string, object>;
  identities: Map<string, string>;
}
/** Forget only a failed pre-admission identity, after a successful fenced proof. */
export async function discardNeverAdmittedTurnIdentity(
  adapter: Pick<BetterSqliteAdapter, 'transactionSyncQueued'>,
  input: IdentityCleanup,
): Promise<boolean> {
  const { conversationId, requestId, expectedHash, token, activeTurns, identities } = input;
  const key = conversationId + '\0' + requestId;
  const own = () =>
    activeTurns.get(conversationId) === token && identities.get(key) === expectedHash;
  if (!own() || !/^[a-f0-9]{64}$/.test(expectedHash)) return false;
  const proven = await adapter.transactionSyncQueued((tx) => {
    if (!own() || !isNeverAdmittedOperationMap(tx, input)) return false;
    const map = tx.getSync<{ business_id: string }>(
      'SELECT business_id FROM closure_pi_session_map WHERE conversation_id=?',
      conversationId,
    );
    if (!map || !requestId.startsWith(map.business_id + '#')) return false;
    const attempt = requestId.slice(map.business_id.length + 1);
    return /^[1-9][0-9]*$/.test(attempt) && Number.isSafeInteger(Number(attempt));
  });
  // The host keeps this turn active until we return. A late old cleanup must not
  // erase a replacement token/hash, and a failed/unknown commit never reaches here.
  if (!proven || !own()) return false;
  return identities.delete(key);
}
