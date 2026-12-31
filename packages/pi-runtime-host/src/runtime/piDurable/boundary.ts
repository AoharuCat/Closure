import type {
  DomainBoundaryDecision,
  DomainBoundaryHook,
  DomainBoundaryResult,
  SubmissionDraft,
} from '@earendil-works/pi-durable';
import type {
  Json,
  PiAuthorityBinding,
  PiAuthorityVerdict,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { readRunBudgetFromBindingJson } from './runBudget';
import type { HostFactBuffer } from './hostFacts';
import type { PiGatewayServices } from './gatewayServices';

// ── MR-3 D1：D-PORT-02 提交绑定 + D-PORT-03 领域屏障 gate ──
//
// gate 是同步的（admission 在 Session mutation line 的接纳 commit 内执行），不能走
// facade 读（会与本事务死锁）。绑定判重用进程内镜像：open 时 `hydrate()` 水合，之后
// 由同批 drain 落盘的 INSERT 维护——镜像与 durable 行在同一事务更新，回滚一并丢弃
// （rollback 钩子 discard staged 后镜像由事务失败路径同步回退，见 `stageBinding`）。
//
// 失败语义（E-D04/E-D13）：
// - same key + same full payload hash → proceed（幂等重投递）。
// - same key + different payload → 抛 `PiSubmissionConflictError`：接纳 commit 整批
//   零写拒绝，native submission 不落库（不是"重用旧 submission"）。
// - latch / unknown present / author waiting → hold/wait，保存用户意图不消费。

export class PiSubmissionConflictError extends Error {
  constructor(
    readonly conversationId: string,
    readonly requestId: string,
    readonly detail: { existingPayloadHash: string; incomingPayloadHash: string },
  ) {
    super(
      `pi submission conflict: conversation ${conversationId} request ${requestId} payload hash ${detail.incomingPayloadHash} != committed ${detail.existingPayloadHash}`,
    );
    this.name = 'PiSubmissionConflictError';
  }
}

/**
 * D5 run-budget：同 (conversation, request) 已接纳绑定的冻结预算域不可被换值重置
 * （changed cap/reference/source/selection 不能 reseed 已接纳 binding）。typed
 * 零写拒绝——throw→接纳 commit 整批不落库，与 PiSubmissionConflictError 同通道。
 */
export class PiRunBudgetReseedError extends Error {
  constructor(
    readonly conversationId: string,
    readonly requestId: string,
    readonly detail: {
      frozenBudgetRef: string | undefined;
      incomingBudgetRef: string | undefined;
      /** CR-49（§5h.2）：既有绑定行的 runBudget 原始字节损坏——身份不可证，任何
       * 同 key 再准入（带块或换块）零写 typed 拒；不是指纹漂移变体。 */
      readonly damagedIdentity?: true;
    },
  ) {
    super(
      detail.damagedIdentity === true
        ? `pi run-budget reseed refused: conversation ${conversationId} request ${requestId} committed binding budget identity damaged (unparseable original bytes) — cannot justify any re-admission on this key`
        : `pi run-budget reseed refused: conversation ${conversationId} request ${requestId} committed binding budget ${detail.frozenBudgetRef ?? '<none>'} != incoming ${detail.incomingBudgetRef ?? '<none>'}`,
    );
    this.name = 'PiRunBudgetReseedError';
  }
}

/** 宿主可注入的领域策略：对 final/tools 屏障给出 end/wait/hold；默认只看可信状态。 */
export type DomainBoundaryPolicy = (
  decision: DomainBoundaryDecision,
  trusted: { authorWaiting: string | undefined; unknownPresent: boolean; latched: boolean },
) =>
  | { action: 'proceed' }
  | { action: 'end' }
  | { action: 'wait'; reason: string }
  | { action: 'hold'; reason: string }
  | undefined;

export interface DomainGateOptions {
  readonly services: PiGatewayServices;
  readonly facts: HostFactBuffer;
  /** 提交绑定的当前 actor（宿主签发；wrong-actor 拒绝由上层 service 裁决）。 */
  readonly actor: string;
  /** G1-I01 follow-up：宿主配置项目身份——已配置时 authority 行 projectPath 必须一致。 */
  readonly projectPath?: string;
  /** Exact namespace-aware owner scope; omit only on the legacy project facade. */
  readonly ownerScope?: import('@closure/shared-contracts').PiNativeOwnerScope;
  readonly policy?: DomainBoundaryPolicy;
  /**
   * D5 run-budget：本会话当前 in-flight originating-run 冻结块（宿主 activeRunBudget
   * 映射闭包）。返回块 → stageBinding 嵌入 binding_json.runBudget（同域成员共持
   * 冻结副本）；与已接纳绑定冻结块不一致 → PiRunBudgetReseedError（零写）。
   * 未配置/返回 undefined = 本提交无预算声明（standalone/legacy 语义不变）。
   */
  readonly runBudgetOf?: (conversationId: string) => PiRunBudgetBindingBlock | undefined;
  readonly now?: () => number;
}

interface BindingRow {
  conversation_id: string;
  request_id: string;
  payload_hash: string;
  binding_json: string | null;
}

/** 进程内绑定镜像值：payloadHash + 已冻结 run-budget 块（与 DB 行同事务更新）。 */
interface BindingCacheValue {
  payloadHash: string;
  runBudget?: PiRunBudgetBindingBlock;
  /** CR-49（§5h.2）：水合时 binding_json 损坏（不可解析/非对象）——冻结指纹不可
   * 证。该 key 的任何后续再准入（既有 key 路径）零写 typed 拒，绝不静默当缺席
   * （否则 reseed 保护失效：换块/去块重投都能过）。 */
  runBudgetCorrupt?: true;
}

/** The same immutable binding representation for input admission and the closed
 * main-author native write path. Neither caller issues authority here. */
export function nativeSubmissionBinding(
  conversationId: string,
  requestId: string,
  payloadHash: string,
  authority: PiAuthorityBinding,
  runBudget: PiRunBudgetBindingBlock | undefined,
  createdAtMs: number,
) {
  return {
    conversationId,
    requestId,
    payloadHash,
    authority: {
      actor: authority.actor,
      projectPath: authority.projectPath,
      inputRevision: authority.inputRevision,
      cancelGeneration: authority.cancelGeneration,
      permissions: authority.permissions,
      ...(authority.policyCeiling !== undefined ? { policyCeiling: authority.policyCeiling } : {}),
      ...(authority.role !== undefined ? { role: authority.role } : {}),
      ...(authority.model !== undefined ? { model: authority.model } : {}),
      ...(authority.media !== undefined ? { media: authority.media } : {}),
      ...(authority.ownerScope !== undefined ? { ownerScope: authority.ownerScope } : {}),
      revisions: authority.revisions,
    },
    ...(authority.ownerScope !== undefined ? { ownerScope: authority.ownerScope } : {}),
    ...(runBudget !== undefined ? { runBudget } : {}),
    createdAtMs,
  };
}

/**
 * 装进 `HarnessOptions.domainBoundary` 的同步领域 gate。非 extension：selection 卸载
 * 不了它（设计 §6：真实安全闸不能随 extension selection 消失）。
 */
export class PiDomainGate {
  /** (conversationId, requestId) → {payloadHash, 冻结 run-budget 块} 镜像（与 DB 行同事务更新）。 */
  private readonly bindingCache = new Map<string, BindingCacheValue>();

  constructor(private readonly options: DomainGateOptions) {}

  /** open 时水合既有绑定（existing-only 恢复后重投递仍能判重/判冲突/reseed）。 */
  hydrate(rows: readonly BindingRow[]): void {
    for (const row of rows) {
      const read = readRunBudgetFromBindingJson(row.binding_json);
      this.bindingCache.set(`${row.conversation_id}\u0000${row.request_id}`, {
        payloadHash: row.payload_hash,
        ...(read.kind === 'block' ? { runBudget: read.block } : {}),
        ...(read.kind === 'corrupt' ? { runBudgetCorrupt: true as const } : {}),
      });
    }
  }

  /** 测试/诊断：读取镜像。 */
  bindingHashFor(conversationId: string, requestId: string): string | undefined {
    return this.bindingCache.get(`${conversationId}\u0000${requestId}`)?.payloadHash;
  }

  /** 测试/诊断：读取冻结 run-budget 块。 */
  bindingRunBudgetFor(
    conversationId: string,
    requestId: string,
  ): PiRunBudgetBindingBlock | undefined {
    return this.bindingCache.get(`${conversationId}\u0000${requestId}`)?.runBudget;
  }

  /** 装配为 HarnessOptions.domainBoundary。 */
  asHook(): DomainBoundaryHook {
    return (decision) => this.decide(decision);
  }

  private decide(decision: DomainBoundaryDecision): DomainBoundaryResult {
    // 上游 conversationId 是 branded number；宿主事实行用 string 键，在此归一。
    const conversationId = String(decision.conversationId);
    if (decision.kind === 'admission')
      return this.decideAdmission(conversationId, decision.submission);
    return this.decideBarrier(conversationId, decision);
  }

  private decideAdmission(
    conversationId: string,
    submission: SubmissionDraft,
  ): DomainBoundaryResult {
    const requestId = submission.requestId;
    // 无 requestId 的提交（如 compaction 内部 write）没有幂等键：只走可信状态门 + 资格门。
    if (requestId !== undefined) {
      const payloadHash = canonicalJsonHash(submission as unknown as Json);
      const cacheKey = `${conversationId}\u0000${requestId}`;
      const existing = this.bindingCache.get(cacheKey);
      if (existing !== undefined) {
        if (existing.payloadHash !== payloadHash) {
          // 同 key 异载荷：整批拒绝（throw→commit 零写），不静默重用旧 submission。
          throw new PiSubmissionConflictError(conversationId, requestId, {
            existingPayloadHash: existing.payloadHash,
            incomingPayloadHash: payloadHash,
          });
        }
        // CR-49（§5h.2）：既有绑定行 runBudget 原始字节损坏（水合标记）——身份
        // 不可证：同 key 再准入（无论带块/换块/去块）零写 typed 拒，先于指纹比对。
        if (existing.runBudgetCorrupt === true) {
          throw new PiRunBudgetReseedError(conversationId, requestId, {
            frozenBudgetRef: undefined,
            incomingBudgetRef: this.options.runBudgetOf?.(conversationId)?.budgetRef,
            damagedIdentity: true,
          });
        }
        // D5：同 key 同载荷但预算域漂移（changed cap/reference/source/selection）＝
        // 对已接纳绑定的 reseed——typed 零写拒绝，不是幂等重投递。
        this.assertNoBudgetReseed(conversationId, requestId, existing);
        // 同 key 同载荷：幂等重投递——绑定不重复写，native 侧自行去重；但资格照常
        // 全量重验（G1-I01：重复同 payload 不得绕过当前 actor/cancel/input 裁决）。
        const blocked = this.blockOrLog(conversationId, 'admission');
        if (blocked !== undefined) return blocked;
        const verdict = this.authorityMirrorVerdict(conversationId);
        if (!verdict.ok) return this.logAuthorityHold(conversationId, verdict);
        this.stageAuthorityAssertion(conversationId);
        return { action: 'proceed' };
      }
      const blocked = this.blockOrLog(conversationId, 'admission');
      if (blocked !== undefined) return blocked;
      const verdict = this.authorityMirrorVerdict(conversationId);
      if (!verdict.ok) return this.logAuthorityHold(conversationId, verdict);
      this.stageBinding(conversationId, requestId, payloadHash, verdict.binding);
      this.stageAuthorityAssertion(conversationId);
    } else {
      const blocked = this.blockOrLog(conversationId, 'admission');
      if (blocked !== undefined) return blocked;
      const verdict = this.authorityMirrorVerdict(conversationId);
      if (!verdict.ok) return this.logAuthorityHold(conversationId, verdict);
    }
    this.logBoundary(conversationId, 'admission', 'proceed');
    return { action: 'proceed' };
  }

  /** G1-I01：mutation line 上的同步资格初判（镜像）；DB 行级复核由 drain 断言完成。 */
  private authorityMirrorVerdict(conversationId: string): PiAuthorityVerdict {
    return this.options.services.authority.adjudicateMirror(
      'conversation',
      conversationId,
      this.admissionQuery(),
    );
  }

  /** G1-I01 follow-up：统一 admission 查询形态（actor + 已配置项目身份）。 */
  private admissionQuery() {
    return this.options.services.authority.checkForAdmission({
      actor: this.options.actor,
      ...(this.options.projectPath !== undefined
        ? { expectedProjectPath: this.options.projectPath }
        : {}),
      ...(this.options.ownerScope === undefined
        ? {}
        : { expectedOwnerScope: this.options.ownerScope }),
    });
  }

  /**
   * 镜像资格拒绝 → admission hold：输入保持排队不消费（D-FR-07），boundary 行留
   * `authority-${code}` 审计出处。注意与 drain 断言的区别：这里资格在决定时已明确
   * 失效（hold 排队可自愈）；断言 throw 处理的是决定后、COMMIT 前的跨进程漂移窗。
   */
  private logAuthorityHold(
    conversationId: string,
    verdict: Extract<PiAuthorityVerdict, { ok: false }>,
  ): DomainBoundaryResult {
    const reason = `authority-${verdict.code}${verdict.detail ? `: ${verdict.detail}` : ''}`;
    this.logBoundary(conversationId, 'admission', 'hold', reason);
    return { action: 'hold', reason };
  }

  /**
   * drain 时同事务资格重验断言（G1-I01）：镜像初判放行后、本批 COMMIT 前，对 DB 行
   * 重验当前 actor/cancel/input——跨进程 authority 变更在 intent 提交窗被此断言堵死
   * （typed throw → 整批零写，native submission 不落库）。
   */
  private stageAuthorityAssertion(conversationId: string): void {
    this.options.facts.stageAssertion((tx) => {
      this.options.services.authority.assertInTx(
        tx,
        'conversation',
        conversationId,
        this.admissionQuery(),
      );
    });
  }

  private decideBarrier(
    conversationId: string,
    decision: Extract<DomainBoundaryDecision, { kind: 'final' | 'tools' }>,
  ): DomainBoundaryResult {
    const trusted = {
      authorWaiting: this.options.services.isAuthorWaiting(conversationId),
      unknownPresent: this.options.services.isUnknownPresent(conversationId),
      latched: this.options.services.isLatched(),
    };
    const direct = this.blockOrLog(conversationId, decision.kind);
    if (direct !== undefined) {
      return direct;
    }
    const policy = this.options.policy?.(decision, trusted);
    if (policy !== undefined && policy.action !== 'proceed') {
      if (policy.action === 'end') {
        this.logBoundary(conversationId, decision.kind, 'end');
        return { action: 'end' };
      }
      // wait，或 hold 在 barrier 处降级为 wait：上游 hold 只对 admission 有排队语义。
      this.logBoundary(conversationId, decision.kind, 'wait', policy.reason);
      return { action: 'wait', reason: policy.reason };
    }
    this.logBoundary(conversationId, decision.kind, 'proceed');
    return { action: 'proceed' };
  }

  /**
   * 可信状态阻断（latch/unknown/author-waiting）；被阻断的决定同时记 boundary 行
   * （admission 与 barrier 一致：hold/wait 也是可审计事实，不只有 proceed 留痕）。
   */
  private blockOrLog(conversationId: string, kind: string): DomainBoundaryResult | undefined {
    const blocked = this.trustedBlock(conversationId);
    if (blocked !== undefined) {
      this.logBoundary(
        conversationId,
        kind,
        blocked.action,
        'reason' in blocked ? blocked.reason : undefined,
      );
    }
    return blocked;
  }

  /** 可信状态阻断：unknown 不推业务、author 等待保持、latch fail-closed。 */
  private trustedBlock(conversationId: string): DomainBoundaryResult | undefined {
    if (this.options.services.isLatched()) {
      return {
        action: 'hold',
        reason: `admission-latch: ${this.options.services.latchReason() ?? 'critical save failure'}`,
      };
    }
    if (this.options.services.isUnknownPresent(conversationId)) {
      return { action: 'hold', reason: 'unknown-effect-pending' };
    }
    const waiting = this.options.services.isAuthorWaiting(conversationId);
    if (waiting !== undefined) {
      return { action: 'hold', reason: `author-waiting: ${waiting}` };
    }
    return undefined;
  }

  /**
   * D5：in-flight 预算声明 vs 已接纳绑定冻结块的 reseed 检查（canonical 指纹比对：
   * budgetRef/version/unit/ceiling/boundPolicy 全量）。漂移 → typed 零写拒绝。
   */
  private assertNoBudgetReseed(
    conversationId: string,
    requestId: string,
    committed: BindingCacheValue,
  ): void {
    const incoming = this.options.runBudgetOf?.(conversationId);
    const frozenFingerprint =
      committed.runBudget === undefined
        ? undefined
        : canonicalJsonHash(committed.runBudget as unknown as Json);
    const incomingFingerprint =
      incoming === undefined ? undefined : canonicalJsonHash(incoming as unknown as Json);
    if (frozenFingerprint !== incomingFingerprint) {
      throw new PiRunBudgetReseedError(conversationId, requestId, {
        frozenBudgetRef: committed.runBudget?.budgetRef,
        incomingBudgetRef: incoming?.budgetRef,
      });
    }
  }

  /**
   * stage 绑定行（同批 drain 落盘）；镜像先记，事务失败由 `rollbackStagedBindings` 回退。
   * G1-I01：binding_json 嵌入裁决通过的**完整资格 binding**（实际 actor/inputRevision/
   * cancel 代际/权限/role/model/media/revisions），不只拿 SubmissionDraft hash 充数。
   * D5：宿主 in-flight 冻结块存在时嵌入 `runBudget`（同域成员共持冻结副本——
   * durable 恢复窗与 reseed 检查的数据源）。
   */
  private stageBinding(
    conversationId: string,
    requestId: string,
    payloadHash: string,
    authority: PiAuthorityBinding,
  ): void {
    const runBudget = this.options.runBudgetOf?.(conversationId);
    const binding = nativeSubmissionBinding(
      conversationId,
      requestId,
      payloadHash,
      authority,
      runBudget,
      this.options.now?.() ?? Date.now(),
    );
    this.options.facts.stage(
      `INSERT INTO closure_pi_bindings (conversation_id, request_id, payload_hash, binding_json, created_at_ms)
       VALUES (?, ?, ?, ?, ?)`,
      conversationId,
      requestId,
      payloadHash,
      JSON.stringify(binding),
      binding.createdAtMs,
    );
    const cacheKey = `${conversationId}\u0000${requestId}`;
    this.bindingCache.set(cacheKey, {
      payloadHash,
      ...(runBudget !== undefined ? { runBudget } : {}),
    });
    this.stagedSinceFlush.push(cacheKey);
  }

  /** drain 成功后调用：清空 staged 追踪（绑定已持久化，镜像与 DB 一致）。 */
  commitFlushed(): void {
    this.stagedSinceFlush.length = 0;
  }

  /** 事务回滚后调用（factory 组合进 adapter onRollback）：镜像回退 staged 绑定。 */
  rollbackStagedBindings(): void {
    for (const key of this.stagedSinceFlush) this.bindingCache.delete(key);
    this.stagedSinceFlush.length = 0;
  }

  private readonly stagedSinceFlush: string[] = [];

  private logBoundary(conversationId: string, kind: string, action: string, reason?: string): void {
    this.options.facts.stage(
      `INSERT INTO closure_pi_boundary (conversation_id, kind, action, reason, decided_at_ms)
       VALUES (?, ?, ?, ?, ?)`,
      conversationId,
      kind,
      action,
      reason ?? null,
      this.options.now?.() ?? Date.now(),
    );
  }
}
