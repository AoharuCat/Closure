import {
  workbenchAuthoritySchema,
  nativeGlobalMaterialScopeSchema,
  qualifyWorkbenchEffect,
  type WorkbenchAuthority,
  type WorkbenchEffect,
} from '@closure/shared-contracts';
import { randomUUID } from 'node:crypto';
import type {
  PiAdmissionAuthorityQuery,
  PiAuthorityBinding,
  PiAuthorityRefusalCode,
  PiAuthorityScopeKind,
  PiAuthoritySpec,
  PiAuthorityVerdict,
  PiDecisionSpec,
  PiLeafAuthorityQuery,
  PiModelAuthorityQuery,
  PiToolManifestSpec,
  PiNativeOwnerScope,
} from '@closure/shared-contracts';
import type { BetterSqliteAdapter, BetterSqliteTransactionContext } from './sqliteAdapter';
import {
  commitPendingPiBlobs,
  flushPendingPiBlobsInTx,
  registerPiBlobAdapter,
} from './piBlobStore';

// ── MR-3 D1（G1-I01 + follow-up）：typed 宿主 authority / 资格裁决 ──
//
// closure_pi_authority 行由宿主签发（actor/project/inputRevision/cancel 代际/basis
// epoch/策略上限/权限/role/model/media/revisions = 完整 binding）。裁决在消费点同一
// 事务内对 DB 行执行（跨进程 authority 变更到 intent 提交窗被同事务 SELECT 复核堵
// 死）；mutation line 上无法读库的路径（PiDomainGate 初判）用进程内镜像，drain 断言
// 在同一 native 批的 beforeCommit 内重验（facts.stageAssertion）。
//
// follow-up 资格绑定收口（G1-I01 第二轮）：
// - 决定按宿主计算的**实际生效参数 canonical hash** 检索（check.payloadHash），
//   caller 不再自带独立 requiredDecision.hash——对 payload A 的批准无法授权 B。
// - 强制确认位来自宿主 manifest 目录（requiresConfirmation），caller 省略可选位
//   不能使强制确认 tool 变为可执行；已签发的决定（含显式 denied）一旦存在即按
//   同规则全量校验。
// - authority 行单调 upsert：重签不重置 inputRevision/cancelGeneration/cancelled，
//   basis_epoch 每次 +1；决定签发时锚定 granted_basis_epoch/granted_input_revision，
//   authority 任何写之后旧批准按 stale-decision 拒绝（单调失效）。
// - cancelled 是当前 generation 的 live 取消态（cancel_generation 单调永不复位）；
//   wrong-project / granted_tool_revision / 不可变 track_scope 一律 fail-closed。

/** 同事务重验失败（drain 断言）的 typed 领域错误——不是基础设施故障，不闩库。 */
export class PiAdmissionAuthorityError extends Error {
  constructor(
    readonly code: PiAuthorityRefusalCode,
    readonly detail: string,
    readonly scope?: PiAuthorityScopeKind,
    readonly scopeId?: string,
  ) {
    super(`admission-authority(${code}): ${detail}`);
    this.name = 'PiAdmissionAuthorityError';
  }
}

/**
 * 裁决检查项（内部规范化形态；DTO 查询类型在此面展开）。
 * payloadHash 是宿主对实际生效参数的 canonical hash——决定检索的唯一键。
 */
export interface PiAuthorityCheckSpec {
  readonly actor: string;
  readonly expectedProjectPath?: string;
  readonly expectedOwnerScope?: PiNativeOwnerScope;
  readonly expectedInputRevision?: number;
  readonly permissions?: readonly string[];
  readonly toolId?: string;
  readonly manifestRevision?: string;
  readonly payloadHash?: string;
  // ── MR-3 D2：权威行限定值的消费面（行记录了限定才比较；fail-closed）。──
  readonly expectedRole?: string;
  readonly expectedModel?: { readonly provider: string; readonly modelId: string };
  /** 请求的 media 标识；权威行 media.allowed 记录时逐项须在允许集内。 */
  readonly requestedMedia?: readonly string[];
  /** 逐 key 期望修订；权威行记录的 key 必须逐一匹配。 */
  readonly expectedRevisions?: Record<string, string>;
}

interface AuthorityMirrorRow {
  actor: string;
  projectPath: string | null;
  inputRevision: number;
  cancelGeneration: number;
  cancelled: boolean;
  basisEpoch: number;
  permissions: string[];
  workbench?: WorkbenchAuthority;
  policyCeiling?: string;
  role?: string;
  model?: Record<string, unknown>;
  media?: Record<string, unknown>;
  revisions: Record<string, string>;
  trackScope?: 'public' | 'adult';
  ownerScope?: PiNativeOwnerScope;
  retainedProjectScope?: Extract<PiNativeOwnerScope, { kind: 'project' }>;
}

interface AuthorityDbRow {
  scope: string;
  scope_id: string;
  actor: string;
  project_path: string | null;
  input_revision: number;
  cancel_generation: number;
  cancelled: number;
  basis_epoch: number;
  policy_ceiling: string | null;
  permissions_json: string;
  role: string | null;
  model_json: string | null;
  media_json: string | null;
  revisions_json: string;
  workbench_json: string | null;
  owner_scope_json: string | null;
  track_scope?: string | null;
}

interface DecisionMirrorRow {
  actor: string;
  decision: 'approved' | 'denied';
  expiresAtMs?: number;
  grantedBasisEpoch: number;
  /** 签发时宿主 manifest 目录的真实 revision（R01）；未锚定（v3 历史行）= undefined。 */
  grantedToolRevision?: string;
}

interface ManifestMirrorRow {
  revision: string;
  requiresConfirmation: boolean;
}

export interface ClosurePiAuthorityOptions {
  /** 宿主当前 actor（factory 装配面传入；authority 行 actor 与消费点 actor 比对）。 */
  readonly defaultActor: string;
  /** 宿主当前 project 路径（binding 记录；未提供记 '<unattributed>'）。 */
  readonly defaultProjectPath?: string;
  /** Exact namespace scope issued/checked by this authority, when namespace-aware. */
  readonly defaultOwnerScope?: PiNativeOwnerScope;
  /** Exact committed native IDs captured by the factory before installing commit hooks. */
  readonly existingConversationIds?: readonly string[];
  readonly now?: () => number;
}

function safeParseArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function safeParseObject(raw: string | null): Record<string, unknown> | undefined {
  if (raw === null) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function safeParseStringMap(raw: string): Record<string, string> {
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null) {
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') out[key] = value;
      }
      return out;
    }
    return {};
  } catch {
    return {};
  }
}

function readWorkbench(raw: string | null): WorkbenchAuthority | undefined {
  if (!raw) return undefined;
  try {
    const result = workbenchAuthoritySchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}
function rowToMirror(row: AuthorityDbRow, tx?: BetterSqliteTransactionContext): AuthorityMirrorRow {
  let ownerScope: PiNativeOwnerScope | undefined;
  if (row.owner_scope_json !== null) {
    try {
      const parsed: unknown = JSON.parse(row.owner_scope_json);
      ownerScope = isNativeOwnerScope(parsed) ? parsed : undefined;
    } catch {
      throw new PiAdmissionAuthorityError('wrong-owner-scope', 'damaged native owner scope');
    }
    if (ownerScope === undefined)
      throw new PiAdmissionAuthorityError('wrong-owner-scope', 'damaged native owner scope');
  }
  return {
    actor: row.actor,
    projectPath: row.project_path,
    inputRevision: Number(row.input_revision),
    cancelGeneration: Number(row.cancel_generation),
    cancelled: Number(row.cancelled) === 1,
    basisEpoch: Number(row.basis_epoch),
    permissions: safeParseArray(row.permissions_json),
    workbench: readWorkbench(row.workbench_json),
    policyCeiling: row.policy_ceiling ?? undefined,
    role: row.role ?? undefined,
    model: safeParseObject(row.model_json),
    media: safeParseObject(row.media_json),
    revisions: safeParseStringMap(row.revisions_json),
    ...(row.track_scope === 'public' || row.track_scope === 'adult'
      ? { trackScope: row.track_scope }
      : {}),
    ...(ownerScope === undefined ? {} : { ownerScope }),
    ...(ownerScope === undefined && tx
      ? { retainedProjectScope: retainedLegacyProjectScope(tx, row) }
      : {}),
  };
}

/** Legacy scope must come from retained native bindings, never the reopening host's defaults. */
function retainedLegacyProjectScope(
  tx: BetterSqliteTransactionContext,
  row: AuthorityDbRow,
): Extract<PiNativeOwnerScope, { kind: 'project' }> | undefined {
  if (row.scope !== 'conversation' || row.project_path === null) return undefined;
  const bindings = tx.allSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? LIMIT 32769',
    row.scope_id,
  );
  if (bindings.length > 32768) return undefined;
  let evidence: Extract<PiNativeOwnerScope, { kind: 'project' }> | undefined;
  for (const binding of bindings) {
    let saved: { authority?: PiAuthorityBinding };
    try {
      saved = JSON.parse(binding.binding_json);
    } catch {
      return undefined;
    }
    const prior = saved?.authority,
      scope = prior?.ownerScope;
    if (scope === undefined) continue;
    if (
      !prior ||
      prior.scope !== 'conversation' ||
      prior.scopeId !== row.scope_id ||
      prior.actor !== row.actor ||
      prior.projectPath !== row.project_path ||
      !isNativeOwnerScope(scope) ||
      scope.kind !== 'project' ||
      scope.projectPath !== row.project_path ||
      (evidence && !sameNativeOwnerScope(evidence, scope))
    )
      return undefined;
    evidence = scope;
  }
  return evidence;
}

function isNativeOwnerScope(value: unknown): value is PiNativeOwnerScope {
  if (typeof value !== 'object' || value === null) return false;
  const scope = value as {
    kind?: unknown;
    projectPath?: unknown;
    workId?: unknown;
    registryId?: unknown;
    storeId?: unknown;
    libraryId?: unknown;
    libraryGeneration?: unknown;
    rootBindingRevision?: unknown;
  };
  if (scope.kind === 'project') {
    return (
      Object.keys(value).length === 4 &&
      typeof scope.projectPath === 'string' &&
      scope.projectPath.length > 0 &&
      typeof scope.workId === 'string' &&
      scope.workId.length > 0 &&
      typeof scope.registryId === 'string' &&
      scope.registryId.length > 0
    );
  }
  if (scope.kind === 'global-materials') {
    return nativeGlobalMaterialScopeSchema.safeParse(value).success;
  }
  return false;
}

function sameNativeOwnerScope(left: PiNativeOwnerScope, right: PiNativeOwnerScope): boolean {
  if (!isNativeOwnerScope(left) || !isNativeOwnerScope(right)) return false;
  if (left.kind === 'project' && right.kind === 'project')
    return (
      left.projectPath === right.projectPath &&
      left.workId === right.workId &&
      left.registryId === right.registryId
    );
  if (left.kind === 'global-materials' && right.kind === 'global-materials')
    return (
      left.storeId === right.storeId &&
      left.libraryId === right.libraryId &&
      left.libraryGeneration === right.libraryGeneration &&
      left.rootBindingRevision === right.rootBindingRevision
    );
  return false;
}

function mirrorToBinding(
  scope: PiAuthorityScopeKind,
  scopeId: string,
  row: AuthorityMirrorRow,
): PiAuthorityBinding {
  return {
    scope,
    scopeId,
    actor: row.actor,
    projectPath: row.projectPath,
    inputRevision: row.inputRevision,
    cancelGeneration: row.cancelGeneration,
    basisEpoch: row.basisEpoch,
    permissions: row.permissions,
    ...(row.policyCeiling !== undefined ? { policyCeiling: row.policyCeiling } : {}),
    ...(row.role !== undefined ? { role: row.role } : {}),
    ...(row.model !== undefined ? { model: row.model } : {}),
    ...(row.media !== undefined ? { media: row.media } : {}),
    revisions: row.revisions,
    ...(row.ownerScope === undefined ? {} : { ownerScope: row.ownerScope }),
  };
}

function decisionKey(
  scope: PiAuthorityScopeKind,
  scopeId: string,
  toolId?: string,
  payloadHash?: string,
): string {
  return `${scope}\u0000${scopeId}\u0000${toolId ?? ''}\u0000${payloadHash ?? ''}`;
}

function authorityKey(scope: PiAuthorityScopeKind, scopeId: string): string {
  return `${scope}\u0000${scopeId}`;
}

export class ClosurePiAuthority {
  private readonly authorityMirror = new Map<string, AuthorityMirrorRow>();
  private readonly manifestMirror = new Map<string, ManifestMirrorRow>();
  private readonly decisionMirror = new Map<string, DecisionMirrorRow>();
  /** drain 内播种、尚未提交的镜像键（onRollback 回滚镜像；afterCommit 清单）。 */
  private pendingSeedKeys: string[] = [];
  private committedConversationIds: ReadonlySet<string> | undefined;
  private pendingConversationIds: ReadonlySet<string> | undefined;
  private readonly now: () => number;

  constructor(
    private readonly adapter: BetterSqliteAdapter,
    private readonly options: ClosurePiAuthorityOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.committedConversationIds =
      options.existingConversationIds !== undefined
        ? new Set(options.existingConversationIds)
        : undefined;
    registerPiBlobAdapter(this.adapter, this.options.defaultProjectPath);
    // 构造期水合镜像（构造点队列空闲；与 PiGatewayServices 的 latch 水合同形态）。
    this.adapter.transactionSync((tx) => {
      for (const row of tx.allSync<AuthorityDbRow>('SELECT * FROM closure_pi_authority')) {
        this.authorityMirror.set(
          authorityKey(row.scope as PiAuthorityScopeKind, row.scope_id),
          rowToMirror(row, tx),
        );
      }
      for (const row of tx.allSync<{
        tool_id: string;
        revision: string;
        requires_confirmation: number;
      }>('SELECT tool_id, revision, requires_confirmation FROM closure_pi_tool_manifest')) {
        this.manifestMirror.set(row.tool_id, {
          revision: row.revision,
          requiresConfirmation: Number(row.requires_confirmation) === 1,
        });
      }
      for (const row of tx.allSync<{
        scope: string;
        scope_id: string;
        tool_id: string | null;
        payload_hash: string | null;
        actor: string;
        decision: string;
        expires_at_ms: number | null;
        granted_basis_epoch: number;
        granted_tool_revision: string | null;
      }>(`SELECT scope, scope_id, tool_id, payload_hash, actor, decision, expires_at_ms, granted_basis_epoch, granted_tool_revision
           FROM closure_pi_decisions
           ORDER BY granted_at_ms ASC, rowid ASC`)) {
        if (row.decision !== 'approved' && row.decision !== 'denied') continue;
        // 升序遍历后写覆盖 → mirror 持有每个键的最新决定；撤销（DELETE）由
        // revokeDecision 同步删除镜像条目。
        this.decisionMirror.set(
          decisionKey(
            row.scope as PiAuthorityScopeKind,
            row.scope_id,
            row.tool_id ?? undefined,
            row.payload_hash ?? undefined,
          ),
          {
            actor: row.actor,
            decision: row.decision,
            ...(row.expires_at_ms !== null ? { expiresAtMs: Number(row.expires_at_ms) } : {}),
            grantedBasisEpoch: Number(row.granted_basis_epoch),
            ...(row.granted_tool_revision !== null
              ? { grantedToolRevision: row.granted_tool_revision }
              : {}),
          },
        );
      }
    });
  }

  /** 纯评估（行级检查 + 注入的 manifest/decision 查找）；镜像与 DB 路径共用。 */
  private evaluate(
    scope: PiAuthorityScopeKind,
    scopeId: string,
    row: AuthorityMirrorRow,
    check: PiAuthorityCheckSpec,
    findManifest: (toolId: string) => ManifestMirrorRow | undefined,
    findDecision: (
      toolId: string | undefined,
      payloadHash: string,
    ) => DecisionMirrorRow | undefined,
  ): PiAuthorityVerdict {
    return evaluateNativeAuthority(
      { defaultOwnerScope: this.options.defaultOwnerScope, now: this.now },
      scope,
      scopeId,
      row,
      check,
      findManifest,
      findDecision,
    );
  }

  /** 同事务裁决（直接短事务路径：model attempt / leaf intent 提交内，读 DB 行）。 */
  adjudicateInTx(
    tx: BetterSqliteTransactionContext,
    scope: PiAuthorityScopeKind,
    scopeId: string,
    check: PiAuthorityCheckSpec,
  ): PiAuthorityVerdict {
    return adjudicateNativeAuthorityInTx(tx, scope, scopeId, check, this.options);
  }

  /** 镜像初判（mutation line 路径：gate decide-time；不可在 native 批内读库）。 */
  adjudicateMirror(
    scope: PiAuthorityScopeKind,
    scopeId: string,
    check: PiAuthorityCheckSpec,
  ): PiAuthorityVerdict {
    const row = this.authorityMirror.get(authorityKey(scope, scopeId));
    if (row === undefined) {
      return {
        ok: false,
        code: 'authority-missing',
        detail: `${scope}:${scopeId} has no host authority`,
      };
    }
    return this.evaluate(
      scope,
      scopeId,
      row,
      check,
      (toolId) => this.manifestMirror.get(toolId),
      (toolId, payloadHash) =>
        this.decisionMirror.get(decisionKey(scope, scopeId, toolId, payloadHash)),
    );
  }

  /** drain 断言：同事务重验当前资格；漂移 → typed throw → 整批零写（非闩）。 */
  assertInTx(
    tx: BetterSqliteTransactionContext,
    scope: PiAuthorityScopeKind,
    scopeId: string,
    check: PiAuthorityCheckSpec,
  ): void {
    const verdict = this.adjudicateInTx(tx, scope, scopeId, check);
    if (!verdict.ok) {
      throw new PiAdmissionAuthorityError(verdict.code, verdict.detail ?? '', scope, scopeId);
    }
  }

  /** 便捷映射：D-PORT-02 admission 查询 → 检查项。 */
  checkForAdmission(query: PiAdmissionAuthorityQuery): PiAuthorityCheckSpec {
    return {
      actor: query.actor,
      ...(query.expectedProjectPath !== undefined
        ? { expectedProjectPath: query.expectedProjectPath }
        : {}),
      ...(query.expectedInputRevision !== undefined
        ? { expectedInputRevision: query.expectedInputRevision }
        : {}),
      ...(query.expectedRole !== undefined ? { expectedRole: query.expectedRole } : {}),
      ...(query.expectedRevisions !== undefined
        ? { expectedRevisions: query.expectedRevisions }
        : {}),
      ...(query.expectedOwnerScope !== undefined
        ? { expectedOwnerScope: query.expectedOwnerScope }
        : {}),
    };
  }

  /** 便捷映射：D-PORT-01 model attempt 查询 → 检查项（无工具/决定面；附 model 限定）。 */
  checkForModelAttempt(query: PiModelAuthorityQuery): PiAuthorityCheckSpec {
    return {
      ...this.checkForAdmission(query),
      ...(query.expectedModel !== undefined ? { expectedModel: query.expectedModel } : {}),
    };
  }

  /** 便捷映射：A-01 leaf 查询 → 检查项（附 `tool:${toolId}` 权限要求）。 */
  checkForLeaf(query: PiLeafAuthorityQuery): PiAuthorityCheckSpec {
    return {
      actor: query.actor,
      ...(query.expectedProjectPath !== undefined
        ? { expectedProjectPath: query.expectedProjectPath }
        : {}),
      ...(query.expectedInputRevision !== undefined
        ? { expectedInputRevision: query.expectedInputRevision }
        : {}),
      ...(query.expectedOwnerScope !== undefined
        ? { expectedOwnerScope: query.expectedOwnerScope }
        : {}),
      permissions: [`tool:${query.toolId}`],
      toolId: query.toolId,
      ...(query.manifestRevision !== undefined ? { manifestRevision: query.manifestRevision } : {}),
      payloadHash: query.payloadHash,
    };
  }

  /** Existing authority row owns the workbench state. No legacy mode or tool decision issues a scope. */
  readWorkbenchInTx(
    tx: BetterSqliteTransactionContext,
    conversationId: string,
  ): WorkbenchAuthority | undefined {
    if (this.options.defaultOwnerScope?.kind === 'global-materials') return undefined;
    const row = tx.getSync<{ workbench_json: string | null }>(
      "SELECT workbench_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
      conversationId,
    );
    return row === undefined ? undefined : readWorkbench(row.workbench_json);
  }

  updateWorkbenchInTx(
    tx: BetterSqliteTransactionContext,
    conversationId: string,
    expectedRevision: number,
    next: WorkbenchAuthority,
  ): void {
    if (this.options.defaultOwnerScope?.kind === 'global-materials')
      throw new PiAdmissionAuthorityError(
        'wrong-owner-scope',
        'global material owner has no workbench capability',
      );
    const parsed = workbenchAuthoritySchema.parse(next);
    const row = tx.getSync<AuthorityDbRow>(
      "SELECT * FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
      conversationId,
    );
    if (
      !row ||
      row.actor !== this.options.defaultActor ||
      row.project_path !== (this.options.defaultProjectPath ?? null)
    ) {
      throw new PiAdmissionAuthorityError('policy-denied', 'workbench authority unavailable');
    }
    const previous = readWorkbench(row.workbench_json);
    if (
      (previous?.revision ?? 0) !== expectedRevision ||
      parsed.revision !== expectedRevision + 1 ||
      (previous && (previous.workId !== parsed.workId || previous.sessionId !== parsed.sessionId))
    ) {
      throw new PiAdmissionAuthorityError('stale-input', 'workbench revision or owner changed');
    }
    tx.runSync(
      "UPDATE closure_pi_authority SET workbench_json=?, updated_at_ms=? WHERE scope='conversation' AND scope_id=?",
      JSON.stringify(parsed),
      this.now(),
      conversationId,
    );
    // Do not publish an uncommitted authority mirror. Native effect checks read this same SQL row.
  }

  assertWorkbenchEffectInTx(
    tx: BetterSqliteTransactionContext,
    conversationId: string,
    workId: string,
    sessionId: string,
    effect: WorkbenchEffect,
  ): WorkbenchAuthority {
    if (this.options.defaultOwnerScope?.kind === 'global-materials')
      throw new PiAdmissionAuthorityError(
        'wrong-owner-scope',
        'global material owner has no project effect capability',
      );
    this.assertInTx(tx, 'conversation', conversationId, {
      actor: this.options.defaultActor,
      ...(this.options.defaultProjectPath === undefined
        ? {}
        : { expectedProjectPath: this.options.defaultProjectPath }),
      ...(this.options.defaultOwnerScope === undefined
        ? {}
        : { expectedOwnerScope: this.options.defaultOwnerScope }),
    });
    const current = this.readWorkbenchInTx(tx, conversationId);
    if (!current || current.workId !== workId || current.sessionId !== sessionId)
      throw new PiAdmissionAuthorityError('policy-denied', 'workbench owner mismatch');
    const result = qualifyWorkbenchEffect(current, effect);
    if (!result.ok)
      throw new PiAdmissionAuthorityError('policy-denied', `workbench-${result.reason}`);
    return result.authority;
  }

  // ── 宿主签发面（独立短事务；镜像随成功更新）──

  setAuthority(spec: PiAuthoritySpec & { readonly trackScope?: 'public' | 'adult' }): void {
    const actual = this.adapter.transactionSync((tx) =>
      this.writeAuthorityRow(tx, spec, this.now()),
    );
    this.authorityMirror.set(authorityKey(spec.scope, spec.scopeId), actual);
  }

  setAuthorityInTx(
    tx: BetterSqliteTransactionContext,
    spec: PiAuthoritySpec & { readonly trackScope?: 'public' | 'adult' },
  ): void {
    const actual = this.writeAuthorityRow(tx, spec, this.now());
    this.authorityMirror.set(authorityKey(spec.scope, spec.scopeId), actual);
  }

  /** 排队版 turn 起始签发：单事务合一 issue + inputRevision bump + 置 live cancelled=0。 */
  issueTurnAuthorityQueued(
    spec: PiAuthoritySpec,
    qualify?: (tx: BetterSqliteTransactionContext) => boolean | void,
  ): Promise<PiAuthorityBinding | undefined> {
    let flushedBlobKeys: readonly string[] = [];
    return this.adapter
      .transactionSyncQueued((tx) => {
        if (qualify?.(tx) === false) {
          const row = tx.getSync<AuthorityDbRow>(
            'SELECT * FROM closure_pi_authority WHERE scope=? AND scope_id=?',
            spec.scope,
            spec.scopeId,
          );
          return row === undefined ? undefined : rowToMirror(row, tx);
        }
        const nowMs = this.now();
        flushedBlobKeys = flushPendingPiBlobsInTx(tx, this.adapter, nowMs);
        this.writeAuthorityRow(tx, spec, nowMs);
        tx.runSync(
          `UPDATE closure_pi_authority
           SET input_revision = input_revision + 1, basis_epoch = basis_epoch + 1,
               cancelled = 0, updated_at_ms = ?
           WHERE scope = ? AND scope_id = ?`,
          this.now(),
          spec.scope,
          spec.scopeId,
        );
        const row = tx.getSync<AuthorityDbRow>(
          'SELECT * FROM closure_pi_authority WHERE scope = ? AND scope_id = ?',
          spec.scope,
          spec.scopeId,
        );
        return row === undefined ? undefined : rowToMirror(row, tx);
      })
      .then((finalRow) => {
        commitPendingPiBlobs(this.adapter, flushedBlobKeys);
        if (finalRow !== undefined)
          this.authorityMirror.set(authorityKey(spec.scope, spec.scopeId), finalRow);
        return finalRow === undefined
          ? undefined
          : mirrorToBinding(spec.scope, spec.scopeId, finalRow);
      });
  }

  registerToolManifest(spec: PiToolManifestSpec): void {
    this.adapter.transactionSync((tx) => {
      tx.runSync(
        `INSERT OR REPLACE INTO closure_pi_tool_manifest (tool_id, revision, requires_confirmation, updated_at_ms)
         VALUES (?, ?, ?, ?)`,
        spec.toolId,
        spec.revision,
        spec.requiresConfirmation === true ? 1 : 0,
        this.now(),
      );
    });
    this.manifestMirror.set(spec.toolId, {
      revision: spec.revision,
      requiresConfirmation: spec.requiresConfirmation === true,
    });
  }
  registerToolManifestQueued(
    spec: PiToolManifestSpec,
    qualify: (tx: BetterSqliteTransactionContext) => void,
  ): Promise<void> {
    return this.adapter
      .transactionSyncQueued((tx) => {
        qualify(tx);
        const existing = tx.getSync<{ revision: string; requires_confirmation: number }>(
          'SELECT revision,requires_confirmation FROM closure_pi_tool_manifest WHERE tool_id=?',
          spec.toolId,
        );
        if (existing !== undefined) {
          if (existing.revision !== spec.revision) {
            const inFlight = tx.getSync<{ found: number }>(
              `SELECT 1 AS found FROM closure_pi_occurrences
             WHERE tool_id = ? AND manifest_revision = ? AND status IN ('prepared', 'dispatching')
             LIMIT 1`,
              spec.toolId,
              existing.revision,
            );
            if (inFlight !== undefined) throw new Error('native-operation-tool-manifest-conflict');
            const requiresConfirmation =
              spec.requiresConfirmation === undefined
                ? existing.requires_confirmation === 1
                : spec.requiresConfirmation === true;
            tx.runSync(
              'UPDATE closure_pi_tool_manifest SET revision = ?, requires_confirmation = ?, updated_at_ms = ? WHERE tool_id = ?',
              spec.revision,
              requiresConfirmation ? 1 : 0,
              this.now(),
              spec.toolId,
            );
            return { revision: spec.revision, requiresConfirmation };
          }
          return {
            revision: existing.revision,
            requiresConfirmation: existing.requires_confirmation === 1,
          };
        }
        tx.runSync(
          'INSERT INTO closure_pi_tool_manifest(tool_id,revision,requires_confirmation,updated_at_ms) VALUES(?,?,?,?)',
          spec.toolId,
          spec.revision,
          spec.requiresConfirmation === true ? 1 : 0,
          this.now(),
        );
        return {
          revision: spec.revision,
          requiresConfirmation: spec.requiresConfirmation === true,
        };
      })
      .then((manifest) => {
        this.manifestMirror.set(spec.toolId, manifest);
      });
  }

  /**
   * 签发决定：同事务读取 authority 行并锚定签发时 basis epoch / input revision——
   * authority 行缺失时 fail-closed 拒签（决定不能凭空挂在无权威的 scope 上）。
   * R01：绑定工具的决定同时锚定宿主 manifest 目录的**当前真实 revision**
   * （granted_tool_revision）；目录未登记该工具 → tool-unregistered 拒签（不存在
   * 无锚定的工具决定），事务回滚零行。
   */
  recordDecision(spec: PiDecisionSpec): void {
    const granted = this.adapter.transactionSync((tx) => {
      const row = tx.getSync<{ basis_epoch: number; input_revision: number }>(
        'SELECT basis_epoch, input_revision FROM closure_pi_authority WHERE scope = ? AND scope_id = ?',
        spec.scope,
        spec.scopeId,
      );
      if (row === undefined) {
        throw new PiAdmissionAuthorityError(
          'authority-missing',
          `cannot record decision without host authority for ${spec.scope}:${spec.scopeId}`,
          spec.scope,
          spec.scopeId,
        );
      }
      let toolRevision: string | undefined;
      if (spec.toolId !== undefined) {
        const manifest = tx.getSync<{ revision: string }>(
          'SELECT revision FROM closure_pi_tool_manifest WHERE tool_id = ?',
          spec.toolId,
        );
        if (manifest === undefined) {
          throw new PiAdmissionAuthorityError(
            'tool-unregistered',
            `cannot record decision for tool ${spec.toolId}: not in host manifest catalog`,
            spec.scope,
            spec.scopeId,
          );
        }
        toolRevision = manifest.revision;
      }
      const basisEpoch = Number(row.basis_epoch);
      const inputRevision = Number(row.input_revision);
      tx.runSync(
        `INSERT OR REPLACE INTO closure_pi_decisions
           (decision_id, scope, scope_id, tool_id, payload_hash, actor, decision, granted_at_ms,
            expires_at_ms, granted_basis_epoch, granted_input_revision, granted_tool_revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        spec.decisionId,
        spec.scope,
        spec.scopeId,
        spec.toolId ?? null,
        spec.payloadHash ?? null,
        spec.actor,
        spec.decision,
        this.now(),
        spec.expiresAtMs ?? null,
        basisEpoch,
        inputRevision,
        toolRevision ?? null,
      );
      return { basisEpoch, toolRevision };
    });
    this.decisionMirror.set(decisionKey(spec.scope, spec.scopeId, spec.toolId, spec.payloadHash), {
      actor: spec.actor,
      decision: spec.decision,
      ...(spec.expiresAtMs !== undefined ? { expiresAtMs: spec.expiresAtMs } : {}),
      grantedBasisEpoch: granted.basisEpoch,
      ...(granted.toolRevision !== undefined ? { grantedToolRevision: granted.toolRevision } : {}),
    });
  }

  revokeDecision(target: {
    scope: PiAuthorityScopeKind;
    scopeId: string;
    toolId?: string;
    payloadHash?: string;
  }): void {
    this.adapter.transactionSync((tx) => {
      tx.runSync(
        `DELETE FROM closure_pi_decisions
         WHERE scope = ? AND scope_id = ? AND ((? IS NULL AND tool_id IS NULL) OR tool_id = ?)
           AND ((? IS NULL AND payload_hash IS NULL) OR payload_hash = ?)`,
        target.scope,
        target.scopeId,
        target.toolId ?? null,
        target.toolId ?? null,
        target.payloadHash ?? null,
        target.payloadHash ?? null,
      );
    });
    this.decisionMirror.delete(
      decisionKey(target.scope, target.scopeId, target.toolId, target.payloadHash),
    );
  }

  /**
   * MR-6 R6 撤销审计修复（scope-wide）：删除 (scope, scopeId[, toolId]) 的**全部**
   * decisions 行（不限 payload_hash）。revokeDecision 的 payload 精确语义对 exact-hash
   * 撤销（R5）不变；但 recordMcpApproval 逐 payload 签发（payload_hash =
   * canonicalJsonHash(params)），无 payloadHash 的 revokeDecision 只命中 NULL-payload
   * 行 ⇒ MCP 会话/工具撤销此前是 no-op。镜像同步删除；返回删除行数（调用方证据）。
   * 撤销后不可复活（无 reseed；reseedSessionAuthorities 只重建 authority 行权限目录）。
   */
  revokeDecisionsForScope(target: {
    scope: PiAuthorityScopeKind;
    scopeId: string;
    toolId?: string;
  }): number {
    let removed = 0;
    this.adapter.transactionSync((tx) => {
      const rows = tx.allSync<{ tool_id: string | null; payload_hash: string | null }>(
        `SELECT tool_id, payload_hash FROM closure_pi_decisions
         WHERE scope = ? AND scope_id = ? AND ((? IS NULL) OR tool_id = ?)`,
        target.scope,
        target.scopeId,
        target.toolId ?? null,
        target.toolId ?? null,
      );
      for (const row of rows) {
        this.decisionMirror.delete(
          decisionKey(
            target.scope,
            target.scopeId,
            row.tool_id ?? undefined,
            row.payload_hash ?? undefined,
          ),
        );
      }
      const result = tx.runSync(
        `DELETE FROM closure_pi_decisions
         WHERE scope = ? AND scope_id = ? AND ((? IS NULL) OR tool_id = ?)`,
        target.scope,
        target.scopeId,
        target.toolId ?? null,
        target.toolId ?? null,
      );
      removed = Number(result.changes);
    });
    return removed;
  }

  /**
   * CR-48（root disposition 2026-10-07，interface-contract §5h.1）：取消是**当前代**
   * 的终局——cancelled 记录当前 generation 的 live 取消态；历史永久留在
   * cancel_generation（单调，永不复位）。取消同时推进 input_revision：被打断代的
   * inputRevision 锚从此不可能再等于行当前值（evaluate 的 exact-match 修订检查 =
   * 旧代工作永久 stale，不可复活/不可记账到新 run）。旧代在途 attempt 的下一次
   * 物理准入在 cancelled=1 期间直接 conversation-cancelled typed 拒（I/O 前）。
   * 取消不重置任何单调字段；后续 intentional 新轮签发
   * （issueTurnAuthorityQueued）开新代并记录新代 live 态。
   */
  cancelAuthority(scope: PiAuthorityScopeKind, scopeId: string): void {
    this.adapter.transactionSync((tx) => {
      tx.runSync(
        `UPDATE closure_pi_authority
         SET cancelled = 1, cancel_generation = cancel_generation + 1,
             input_revision = input_revision + 1, basis_epoch = basis_epoch + 1, updated_at_ms = ?
         WHERE scope = ? AND scope_id = ?`,
        this.now(),
        scope,
        scopeId,
      );
    });
    const key = authorityKey(scope, scopeId);
    const row = this.authorityMirror.get(key);
    if (row !== undefined) {
      this.authorityMirror.set(key, {
        ...row,
        cancelled: true,
        cancelGeneration: row.cancelGeneration + 1,
        inputRevision: row.inputRevision + 1,
        basisEpoch: row.basisEpoch + 1,
      });
    }
  }

  /** Existing cancellation writer on the native queue; qualification runs after queue waits. */
  cancelAuthorityQueued(
    scope: PiAuthorityScopeKind,
    scopeId: string,
    qualify?: (tx: BetterSqliteTransactionContext) => void,
  ): Promise<void> {
    return this.adapter
      .transactionSyncQueued((tx) => {
        qualify?.(tx);
        tx.runSync(
          `UPDATE closure_pi_authority SET cancelled = 1, cancel_generation = cancel_generation + 1,
        input_revision = input_revision + 1, basis_epoch = basis_epoch + 1, updated_at_ms = ?
        WHERE scope = ? AND scope_id = ? AND cancelled = 0`,
          this.now(),
          scope,
          scopeId,
        );
        const row = tx.getSync<AuthorityDbRow>(
          'SELECT * FROM closure_pi_authority WHERE scope = ? AND scope_id = ?',
          scope,
          scopeId,
        );
        return row === undefined ? undefined : rowToMirror(row, tx);
      })
      .then((row) => {
        if (row !== undefined) this.authorityMirror.set(authorityKey(scope, scopeId), row);
      });
  }

  bumpInputRevision(scope: PiAuthorityScopeKind, scopeId: string): void {
    this.adapter.transactionSync((tx) => {
      tx.runSync(
        `UPDATE closure_pi_authority
         SET input_revision = input_revision + 1, basis_epoch = basis_epoch + 1, updated_at_ms = ?
         WHERE scope = ? AND scope_id = ?`,
        this.now(),
        scope,
        scopeId,
      );
    });
    const key = authorityKey(scope, scopeId);
    const row = this.authorityMirror.get(key);
    if (row !== undefined) {
      this.authorityMirror.set(key, {
        ...row,
        inputRevision: row.inputRevision + 1,
        basisEpoch: row.basisEpoch + 1,
      });
    }
  }

  // ── factory drain 面：新会话 authority 同事务播种 + 镜像回滚/固化 ──

  /**
   * 在 factory beforeCommit 内为尚无 authority 行的会话播种默认行（actor =
   * 宿主当前 actor；permissions 默认空 → leaf 需显式授予，admission/model 不要求
   * 权限面）。与 native 会话创建同一提交 → 无窗口；镜像即时更新 + pendingSeeds
   * 供 onRollback 回滚 / afterCommit 固化。同批 create+admit 在镜像初判处
   * fail-closed（authority-missing → hold），与上游 ReadAfterWrite 哲学一致。
   */
  ensureConversationAuthorities(tx: BetterSqliteTransactionContext, nowMs: number): void {
    if (this.committedConversationIds === undefined) {
      throw new PiAdmissionAuthorityError(
        'authority-missing',
        'native conversation creation witness unavailable',
      );
    }
    this.pendingConversationIds = new Set(
      tx.allSync<{ id: number }>('SELECT id FROM conversations').map((row) => String(row.id)),
    );
    const missing = tx.allSync<{ id: number }>(
      `SELECT c.id FROM conversations c
       LEFT JOIN closure_pi_authority a
         ON a.scope = 'conversation' AND a.scope_id = CAST(c.id AS TEXT)
       WHERE a.scope_id IS NULL`,
    );
    for (const conversation of missing) {
      const scopeId = String(conversation.id);
      // A missing row on a committed conversation is a damaged current fact.
      // Only IDs first appearing in this native transaction may receive a seed.
      if (this.committedConversationIds.has(scopeId)) continue;
      const actual = this.writeAuthorityRow(
        tx,
        {
          scope: 'conversation',
          scopeId,
          actor: this.options.defaultActor,
          projectPath:
            this.options.defaultOwnerScope?.kind === 'global-materials'
              ? null
              : (this.options.defaultProjectPath ?? '<unattributed>'),
          permissions: [],
          ...(this.options.defaultOwnerScope === undefined
            ? {}
            : { ownerScope: this.options.defaultOwnerScope }),
        },
        nowMs,
      );
      this.authorityMirror.set(authorityKey('conversation', scopeId), actual);
      this.pendingSeedKeys.push(authorityKey('conversation', scopeId));
    }
  }

  /** onRollback：drain 内播种的镜像键回滚（DB 行已随整批回滚）。 */
  rollbackSeeds(): void {
    for (const key of this.pendingSeedKeys) this.authorityMirror.delete(key);
    this.pendingSeedKeys = [];
    this.pendingConversationIds = undefined;
  }

  /** afterCommit：播种行已固化；镜像保留，清除 pending。 */
  commitSeeds(): void {
    this.pendingSeedKeys = [];
    if (this.pendingConversationIds !== undefined)
      this.committedConversationIds = this.pendingConversationIds;
    this.pendingConversationIds = undefined;
  }

  /**
   * 权威行单调 upsert：fresh INSERT 取 spec 值（inputRevision 1 / cancel 0 /
   * basisEpoch 1）；重签（冲突分支）保留既有 inputRevision / cancelGeneration /
   * cancelled 的单调最大值（不重置取消与输入修订状态），basis_epoch +1，其余
   * spec 字段覆盖。写后 SELECT 回读**实际行**返回——镜像从真实保留值更新，
   * 不再假设 1/0/0。
   */
  private writeAuthorityRow(
    tx: BetterSqliteTransactionContext,
    spec: PiAuthoritySpec,
    nowMs: number,
  ): AuthorityMirrorRow {
    const ownerScope = spec.ownerScope ?? this.options.defaultOwnerScope;
    if (
      (ownerScope !== undefined && !isNativeOwnerScope(ownerScope)) ||
      (ownerScope?.kind === 'global-materials' && spec.projectPath !== null) ||
      (spec.projectPath === null && ownerScope?.kind !== 'global-materials') ||
      (ownerScope?.kind === 'project' && ownerScope.projectPath !== spec.projectPath) ||
      (this.options.defaultOwnerScope !== undefined &&
        ownerScope !== undefined &&
        !sameNativeOwnerScope(ownerScope, this.options.defaultOwnerScope))
    ) {
      throw new PiAdmissionAuthorityError('wrong-owner-scope', 'issuer namespace mismatch');
    }
    const specWithTrack = spec as PiAuthoritySpec & { readonly trackScope?: 'public' | 'adult' };
    const revScope = spec.revisions?.['closure.track-scope'];
    const incomingTrackScope =
      specWithTrack.trackScope ??
      (revScope === 'public' || revScope === 'adult' ? revScope : undefined);
    const existingTrack = tx.getSync<{ track_scope: string | null }>(
      'SELECT track_scope FROM closure_pi_authority WHERE scope = ? AND scope_id = ?',
      spec.scope,
      spec.scopeId,
    )?.track_scope;
    if (existingTrack === 'public' && incomingTrackScope === 'adult') {
      throw new PiAdmissionAuthorityError(
        'policy-denied',
        'cannot widen immutable authority trackScope from public to adult',
        spec.scope,
        spec.scopeId,
      );
    }
    tx.runSync(
      `INSERT INTO closure_pi_authority
         (scope, scope_id, actor, project_path, input_revision, cancel_generation, cancelled,
          policy_ceiling, permissions_json, role, model_json, media_json, revisions_json, owner_scope_json, track_scope, basis_epoch, updated_at_ms)
       VALUES (?, ?, ?, ?, 1, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(scope, scope_id) DO UPDATE SET
         actor = excluded.actor,
         project_path = excluded.project_path,
         input_revision = MAX(closure_pi_authority.input_revision, 1),
         cancel_generation = MAX(closure_pi_authority.cancel_generation, 0),
         cancelled = MAX(closure_pi_authority.cancelled, 0),
         policy_ceiling = excluded.policy_ceiling,
         permissions_json = excluded.permissions_json,
         role = excluded.role,
         model_json = excluded.model_json,
         media_json = excluded.media_json,
         revisions_json = excluded.revisions_json,
         owner_scope_json = excluded.owner_scope_json,
         track_scope = COALESCE(closure_pi_authority.track_scope, excluded.track_scope),
         basis_epoch = closure_pi_authority.basis_epoch + 1,
         updated_at_ms = excluded.updated_at_ms`,
      spec.scope,
      spec.scopeId,
      spec.actor,
      spec.projectPath,
      spec.policyCeiling ?? null,
      JSON.stringify(spec.permissions ?? []),
      spec.role ?? null,
      spec.model === undefined ? null : JSON.stringify(spec.model),
      spec.media === undefined ? null : JSON.stringify(spec.media),
      JSON.stringify(spec.revisions ?? {}),
      ownerScope === undefined ? null : JSON.stringify(ownerScope),
      incomingTrackScope ?? null,
      nowMs,
    );
    const row = tx.getSync<AuthorityDbRow>(
      'SELECT * FROM closure_pi_authority WHERE scope = ? AND scope_id = ?',
      spec.scope,
      spec.scopeId,
    );
    if (row === undefined) {
      throw new PiAdmissionAuthorityError(
        'authority-missing',
        `authority row for ${spec.scope}:${spec.scopeId} vanished after upsert`,
        spec.scope,
        spec.scopeId,
      );
    }
    return rowToMirror(row, tx);
  }
}

/** 新决定 id 的便捷铸造（宿主侧；无全局状态）。 */
import { newDecisionId } from '@closure/shell-core/core/piDurableLeafErrors';
export { newDecisionId };

function evaluateNativeAuthority(
  defaults: { defaultOwnerScope?: PiNativeOwnerScope; now: () => number },
  scope: PiAuthorityScopeKind,
  scopeId: string,
  row: AuthorityMirrorRow,
  check: PiAuthorityCheckSpec,
  findManifest: (toolId: string) => ManifestMirrorRow | undefined,
  findDecision: (toolId: string | undefined, payloadHash: string) => DecisionMirrorRow | undefined,
): PiAuthorityVerdict {
  if (row.cancelled) {
    return { ok: false, code: 'conversation-cancelled', detail: `${scope}:${scopeId} cancelled` };
  }
  if (row.actor !== check.actor) {
    return {
      ok: false,
      code: 'wrong-actor',
      detail: `authority actor ${row.actor} != current ${check.actor}`,
    };
  }
  if (check.expectedProjectPath !== undefined && row.projectPath !== check.expectedProjectPath) {
    return {
      ok: false,
      code: 'wrong-project',
      detail: `authority project ${row.projectPath} != current ${check.expectedProjectPath}`,
    };
  }
  const expectedScope =
    check.expectedOwnerScope ??
    (defaults.defaultOwnerScope?.kind === 'project' ? defaults.defaultOwnerScope : undefined);
  const actualScope = row.ownerScope;
  if (row.projectPath === null && actualScope?.kind !== 'global-materials')
    return { ok: false, code: 'wrong-owner-scope', detail: 'unbound null project identity' };
  const legacyProject =
    actualScope === undefined &&
    expectedScope?.kind === 'project' &&
    row.retainedProjectScope !== undefined &&
    sameNativeOwnerScope(expectedScope, row.retainedProjectScope) &&
    row.projectPath === expectedScope.projectPath &&
    check.expectedProjectPath === row.projectPath;
  if (
    expectedScope !== undefined &&
    !legacyProject &&
    (actualScope === undefined || !sameNativeOwnerScope(actualScope, expectedScope))
  ) {
    return { ok: false, code: 'wrong-owner-scope', detail: 'native owner scope mismatch' };
  }
  if (expectedScope === undefined && actualScope?.kind === 'global-materials') {
    return {
      ok: false,
      code: 'wrong-owner-scope',
      detail: 'global-material authority requires an explicit owner scope',
    };
  }
  if (actualScope?.kind === 'global-materials' && check.expectedProjectPath !== undefined) {
    return {
      ok: false,
      code: 'wrong-owner-scope',
      detail: 'global-material authority cannot be consumed as a project',
    };
  }
  if (
    actualScope?.kind === 'project' &&
    expectedScope !== undefined &&
    (check.expectedProjectPath === undefined ||
      check.expectedProjectPath !== actualScope.projectPath)
  ) {
    return {
      ok: false,
      code: 'wrong-owner-scope',
      detail: 'project owner scope and authority project differ',
    };
  }
  if (
    check.expectedInputRevision !== undefined &&
    row.inputRevision !== check.expectedInputRevision
  ) {
    return {
      ok: false,
      code: 'stale-input',
      detail: `input revision ${row.inputRevision} != expected ${check.expectedInputRevision}`,
    };
  }
  if (check.permissions !== undefined) {
    for (const permission of check.permissions) {
      if (!row.permissions.includes(permission) && !row.permissions.includes('*')) {
        return { ok: false, code: 'policy-denied', detail: `missing permission ${permission}` };
      }
    }
  }
  // ── MR-3 D2：权威行限定值消费（行记录了限定而消费查询未匹配 → typed 拒绝）──
  if (
    check.expectedRole !== undefined &&
    row.role !== undefined &&
    row.role !== check.expectedRole
  ) {
    return {
      ok: false,
      code: 'role-mismatch',
      detail: `authority role ${row.role} != current ${check.expectedRole}`,
    };
  }
  if (check.expectedModel !== undefined && row.model !== undefined) {
    const recorded = row.model as { provider?: unknown; modelId?: unknown };
    if (
      recorded.provider !== check.expectedModel.provider ||
      recorded.modelId !== check.expectedModel.modelId
    ) {
      return {
        ok: false,
        code: 'model-mismatch',
        detail: `authority model ${String(recorded.provider)}::${String(recorded.modelId)} != current ${check.expectedModel.provider}::${check.expectedModel.modelId}`,
      };
    }
  }
  if (
    check.requestedMedia !== undefined &&
    check.requestedMedia.length > 0 &&
    row.media !== undefined
  ) {
    const allowed = row.media['allowed'];
    if (Array.isArray(allowed)) {
      const allowedSet = new Set(allowed.filter((v): v is string => typeof v === 'string'));
      for (const requested of check.requestedMedia) {
        if (!allowedSet.has(requested) && !allowedSet.has('*')) {
          return {
            ok: false,
            code: 'media-denied',
            detail: `media ${requested} not allowed by authority`,
          };
        }
      }
    }
  }
  if (check.expectedRevisions !== undefined) {
    for (const [key, expected] of Object.entries(check.expectedRevisions)) {
      const recorded = row.revisions[key];
      if (recorded !== undefined && recorded !== expected) {
        return {
          ok: false,
          code: 'revision-mismatch',
          detail: `revision ${key} ${recorded} != expected ${expected}`,
        };
      }
    }
  }
  // 策略上限：权威行签发 policyCeiling 时，本次请求的权限必须落在上限内（复用
  // policy-denied；语义 = 上限收紧而非缺失）。
  if (check.permissions !== undefined && row.policyCeiling !== undefined) {
    const ceiling =
      row.policyCeiling === '*'
        ? undefined
        : new Set(
            row.policyCeiling
              .split(',')
              .map((s) => s.trim())
              .filter((s) => s.length > 0),
          );
    if (ceiling !== undefined) {
      for (const permission of check.permissions) {
        if (!ceiling.has(permission)) {
          return {
            ok: false,
            code: 'policy-denied',
            detail: `permission ${permission} exceeds policy ceiling`,
          };
        }
      }
    }
  }
  const manifest = check.toolId !== undefined ? findManifest(check.toolId) : undefined;
  if (check.toolId !== undefined) {
    if (manifest === undefined) {
      return {
        ok: false,
        code: 'tool-unregistered',
        detail: `tool ${check.toolId} not in host manifest catalog`,
      };
    }
    if (check.manifestRevision !== undefined && manifest.revision !== check.manifestRevision) {
      return {
        ok: false,
        code: 'manifest-mismatch',
        detail: `manifest revision ${manifest.revision} != caller-claimed ${check.manifestRevision}`,
      };
    }
  }
  // 确认门：强制位来自宿主 manifest（caller 省略可选位不能放行强制确认 tool）；
  // 该 (tool, canonical payload) 键上已签发的决定（含显式 denied）一律全量校验。
  const decision =
    check.payloadHash !== undefined ? findDecision(check.toolId, check.payloadHash) : undefined;
  const mandatory = manifest?.requiresConfirmation ?? false;
  if (mandatory || decision !== undefined) {
    if (decision === undefined) {
      return {
        ok: false,
        code: 'decision-required',
        detail: `no host decision for ${check.toolId ?? 'tool'} payload ${check.payloadHash}`,
      };
    }
    if (decision.decision !== 'approved' || decision.actor !== row.actor) {
      return {
        ok: false,
        code: 'decision-invalid',
        detail: 'decision denied or granted to another actor',
      };
    }
    if (decision.expiresAtMs !== undefined && decision.expiresAtMs <= defaults.now()) {
      return { ok: false, code: 'decision-invalid', detail: 'decision expired' };
    }
    if (decision.grantedBasisEpoch !== row.basisEpoch) {
      return {
        ok: false,
        code: 'stale-decision',
        detail: `decision basis ${decision.grantedBasisEpoch} != authority basis ${row.basisEpoch}`,
      };
    }
    // R01：决定锚定宿主 manifest 基代。目录换版后旧批准不再覆盖新 revision 的
    // 请求；v3 未锚定历史行（grantedToolRevision undefined）同样 fail-closed。
    // 同 revision 重注册不失效（比较相等即通过）。
    if (
      check.toolId !== undefined &&
      manifest !== undefined &&
      decision.grantedToolRevision !== manifest.revision
    ) {
      return {
        ok: false,
        code: 'stale-decision',
        detail: `decision manifest revision ${decision.grantedToolRevision ?? '<unanchored>'} != catalog ${manifest.revision}`,
      };
    }
  }
  return { ok: true, binding: mirrorToBinding(scope, scopeId, row) };
}

/** Same original row/retained-scope/decision evaluation; no authority construction. */
export function adjudicateNativeAuthorityInTx(
  tx: BetterSqliteTransactionContext,
  scope: PiAuthorityScopeKind,
  scopeId: string,
  check: PiAuthorityCheckSpec,
  options: { defaultOwnerScope?: PiNativeOwnerScope; now?: () => number } = {},
): PiAuthorityVerdict {
  const row = tx.getSync<AuthorityDbRow>(
    'SELECT * FROM closure_pi_authority WHERE scope = ? AND scope_id = ?',
    scope,
    scopeId,
  );
  if (row === undefined) {
    return {
      ok: false,
      code: 'authority-missing',
      detail: `${scope}:${scopeId} has no host authority`,
    };
  }
  return evaluateNativeAuthority(
    { defaultOwnerScope: options.defaultOwnerScope, now: options.now ?? Date.now },
    scope,
    scopeId,
    rowToMirror(row, tx),
    check,
    (toolId) => {
      const manifest = tx.getSync<{ revision: string; requires_confirmation: number }>(
        'SELECT revision, requires_confirmation FROM closure_pi_tool_manifest WHERE tool_id = ?',
        toolId,
      );
      return manifest === undefined
        ? undefined
        : {
            revision: manifest.revision,
            requiresConfirmation: Number(manifest.requires_confirmation) === 1,
          };
    },
    (toolId, payloadHash) => {
      const decision = tx.getSync<{
        actor: string;
        decision: string;
        expires_at_ms: number | null;
        granted_basis_epoch: number;
        granted_tool_revision: string | null;
      }>(
        `SELECT actor, decision, expires_at_ms, granted_basis_epoch, granted_tool_revision FROM closure_pi_decisions
           WHERE scope = ? AND scope_id = ? AND ((? IS NULL AND tool_id IS NULL) OR tool_id = ?)
             AND ((? IS NULL AND payload_hash IS NULL) OR payload_hash = ?)
           ORDER BY granted_at_ms DESC, rowid DESC LIMIT 1`,
        scope,
        scopeId,
        toolId ?? null,
        toolId ?? null,
        payloadHash ?? null,
        payloadHash ?? null,
      );
      if (decision === undefined) return undefined;
      if (decision.decision !== 'approved' && decision.decision !== 'denied') return undefined;
      return {
        actor: decision.actor,
        decision: decision.decision,
        ...(decision.expires_at_ms !== null ? { expiresAtMs: Number(decision.expires_at_ms) } : {}),
        grantedBasisEpoch: Number(decision.granted_basis_epoch),
        ...(decision.granted_tool_revision !== null
          ? { grantedToolRevision: decision.granted_tool_revision }
          : {}),
      };
    },
  );
}
