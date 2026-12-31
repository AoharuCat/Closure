// ── MR-6 R5（MR-3 唯一集成 owner）：exact author application host 服务 lane ──
//
// 冻结源：m6-r5-author-application interface-contract（2026-10-06）§3（安全桥）/§4（writer 桥）/§6（stale/索引）。
//
// 职责：generic staged generated-proposal 协议的 host 面——
//   stage   不可变提案版本 + 宿主计算 manifest hash（append-only；同 payload 幂等 replay）
//   decide  真实用户动作 → 既有 closure_pi_decisions 权威决策 + 宿主决策行
//   apply   逐目标 leaf occurrence（begin→dispatch→效果→settle）+ 一次
//           withProjectLock(path.resolve(projectPath)) 内 fresh-read + 精确 baseline
//           equality + 既有 bounded writer 直接调用
//   detail  版本/决策/回执/stale 披露视图
//   repairIndex  仅派生索引修复（先核目标字节 = post-apply 期望 hash）
//
// 安全语义（§0/§3）：批准权威 = closure_pi_decisions（toolId 'closure.author-apply'，
// requiresConfirmation——方向/计划/autoApply 载荷 hash ≠ 本面载荷 → begin 即
// decision-required 拒）；逐目标真值 = closure_pi_occurrences；零第二 approval
// issuer / write ledger / scheduler / DB。withProjectLock 是进程内串行（非 OS 锁）。
import {
  PROMISE_AUTHOR_PROPOSAL_KIND,
  preparePromiseAuthorTarget,
  readPromiseAuthorDocument,
} from '../../foreshadow/promiseAuthorTarget';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import {
  AuthorProfileScopeRefusal,
  withAuthorProfileScope,
  qualifyAuthorProfileTarget,
} from '@closure/pi-runtime-host/runtime/researchAuthor/authorProfileScope';
import { appendAuthorProfileNote } from '@closure/storage-engine/fs/authorProfileStore';
import type {
  AuthorApplyInput,
  AuthorApplyResult,
  AuthorApplyTarget,
  AuthorApplyTargetOutcome,
  AuthorDecideInput,
  AuthorDecideResult,
  AuthorDetailResult,
  AuthorIndexObservation,
  AuthorProposalVersion,
  AuthorRepairIndexInput,
  AuthorRepairIndexResult,
  AuthorStageInput,
  AuthorStageResult,
  AuthorReviseChoicesInput,
  AuthorSessionPendingResult,
  AuthorProposalPayload,
  NativeAuthorToolSourceRef,
  Json,
} from '@closure/shared-contracts';
import { applyAssetCardActions, assetCardsSchema } from '@closure/shared-contracts';
import type { AssetCard, AssetCardAction } from '@closure/shared-contracts';
import {
  acceptChapterCandidate,
  applyFieldPatchesWithSkipped,
  loadProject,
  saveProject,
} from '../../sync';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import {
  LeafAuthorityRefusedError,
  LeafDispatchRefusedError,
  LeafOccurrenceConflictError,
  ModelAdmissionDeniedError,
  newDecisionId,
} from '@closure/shell-core/core/piDurableLeafErrors';
import { getPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  nativeToolSourceOf,
  nativeToolOccurrenceKey,
  NATIVE_AUTHOR_PROPOSAL_KIND,
  NATIVE_AUTHOR_SCAN_LIMIT,
} from '@closure/pi-runtime-host/runtime/researchAuthor/nativeToolProposal';
import { projectNativeAuthorCandidate } from '@closure/pi-runtime-host/runtime/researchAuthor/nativeProposalProjection';
import { projectAuthorSessionPending } from '@closure/pi-runtime-host/runtime/researchAuthor/authorSessionPresentation';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { isSafeSettingSlug } from '@closure/shell-core/core/settingSlug';
export function normalizeSettingMdTargetSlug(rawTargetId: string): string | null {
  const trimmed = rawTargetId.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes('..') || /^[a-zA-Z]:/.test(trimmed)) {
    return null;
  }
  let slug = trimmed;
  if (slug.toLowerCase().startsWith('settings/')) {
    slug = slug.slice('settings/'.length);
  }
  if (slug.toLowerCase().endsWith('.md')) {
    slug = slug.slice(0, -'.md'.length);
  }
  return isSafeSettingSlug(slug) ? slug : null;
}
import { reindexAssetCards } from '../../db/assetCardsIndexer';
import { reindexSettingMd } from '../../db/settingMdIndexer';
import {
  AUTHOR_APPLY_EVIDENCE_KIND,
  AUTHOR_APPLY_MANIFEST_REVISION,
  AUTHOR_APPLY_ORIGIN,
  AUTHOR_APPLY_TOOL_ID,
  AUTHOR_APPLY_UNCERTAIN_CLAIM_KIND,
  aggregateApplyStatus,
  applyParamsOf,
  authorSessionScopeId,
  chapterMdPathOf,
  manifestHashOf,
  normalizeSelectedTargetIds,
  occurrenceKeyInProject,
  occurrenceKeyOf,
  observeCreativeFieldBaseline,
  observeOverviewBaseline,
  reportRefStaleFindings,
  reportVersionNumberOf,
  sha256Hex,
  sourceRefStaleFindings,
  targetIdOfOccurrenceKey,
  validateProposalPayload,
  graphWithAuthorOverrides,
  type ApplyParams,
  type StaleSourceFinding,
} from '@closure/pi-runtime-host/runtime/researchAuthor/authorApplicationState';
// ── 进程内 lane 注册表（mirror researchMaterial 惰性解析 idiom）──

const authorApplicationLanes = new Map<string, ClosureAuthorApplicationLane>();

/** 供 host/IPC 消费方观察的 lane 注册表只读视图（host 重开后指向当前 lane）。 */
export const authorApplicationLaneFor = (
  projectPath: string,
): ClosureAuthorApplicationLane | undefined => authorApplicationLanes.get(projectPath);

// ── internals（dialogueHost 装配；单项目 host——projectPath 即门面权限域）──

export interface ResearchAuthorHostInternals {
  readonly projectPath: string;
  /** 宿主 actor 字面量（dialogueHost 同源；authority 行/决策签发比对——非 renderer 传入）。 */
  readonly actor: string;
  readonly now: () => number;
  readonly context: Context;
  readonly getRuntime: () => ClosurePiDurableRuntime | undefined;
  readonly qualifyNativeAuthorSession?: (
    tx: BetterSqliteTransactionContext,
    sessionId: string,
  ) => void;
  readonly qualifyNativeToolSource?: (
    tx: BetterSqliteTransactionContext,
    source: NativeAuthorToolSourceRef,
    publication?: { proposalId: string; version: number; manifestHash: string },
  ) => void;
  /**
   * §3 诊断缝（生产 undefined = 零行为）：单目标文件效果完成之后、settle 之前同步
   * 触发——fresh-process fixture 的确定性崩溃锚（mirror onResearchReportPublishAccepted）。
   */
  readonly onAuthorApplyPreSettle?: (facts: {
    readonly occurrenceKey: string;
    readonly targetId: string;
    readonly targetKind: string;
  }) => void;
}

// ── DB 行形状（host schema10 + closure_pi_occurrences 只读投影）──

interface ProposalRow {
  readonly proposal_id: string;
  readonly version: number;
  readonly activity_id: string | null;
  readonly proposal_kind: string;
  readonly source_refs_json: string;
  readonly targets_json: string;
  readonly manifest_hash: string;
  readonly payload_json: string;
  readonly created_at_ms: number;
}

interface DecisionRow {
  readonly action_key: string;
  readonly proposal_id: string;
  readonly proposal_version: number;
  readonly manifest_hash: string;
  readonly payload_hash: string;
  readonly decision_id: string;
  readonly session_id: string;
  readonly actor: string;
  readonly decision: 'approved' | 'rejected';
  readonly selected_target_ids_json: string;
  readonly granted_at_ms: number;
  readonly expires_at_ms: number | null;
}

interface OccurrenceProjection {
  readonly occurrence_key: string;
  readonly status: string;
  readonly evidence_json: string | null;
  readonly result_json: string | null;
}

const parseJson = <T>(raw: string, fallback: T): T => {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

// ── 单目标效果执行结果（锁回调内收集；settle 在锁外逐目标独立结算）──

type TargetEffectResult =
  | {
      readonly kind: 'applied';
      readonly writeReceipt: Record<string, unknown>;
      readonly postHashes: Record<string, string>;
      readonly indexObservation: AuthorIndexObservation;
    }
  | {
      readonly kind: 'conflict';
      readonly reason: string;
      readonly expectedBaseline: unknown;
      readonly observed: unknown;
    }
  | { readonly kind: 'exception'; readonly error: string };

interface AuthorBatchMetaProgress {
  readonly initialVersion: number;
  currentVersion: number;
}

function yamlMetaVersionOf(doc: Record<string, unknown>): number | undefined {
  const version = (doc.meta as Record<string, unknown> | undefined)?.version;
  return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0
    ? version
    : undefined;
}

/** Only successful writer receipts in this same locked apply may advance a frozen baseline. */
function batchMetaVersion(baseline: number, progress?: AuthorBatchMetaProgress): number {
  return progress?.initialVersion === baseline ? progress.currentVersion : baseline;
}

export class ClosureAuthorApplicationLane {
  private seeded = false;

  constructor(private readonly internals: ResearchAuthorHostInternals) {
    authorApplicationLanes.set(internals.projectPath, this);
  }

  private runtime(): ClosurePiDurableRuntime {
    const runtime = this.internals.getRuntime();
    if (runtime === undefined) throw new Error('author-application-lane-runtime-closed');
    return runtime;
  }

  /** 稳定 session scopeId（§3：realpath 派生，跨进程稳定）。 */
  private scopeId(): string {
    try {
      return authorSessionScopeId(realpathSync(this.internals.projectPath));
    } catch {
      return authorSessionScopeId(this.internals.projectPath);
    }
  }

  /**
   * §3 安全桥装配（幂等；lane 首次操作前）：registerToolManifest（INSERT OR REPLACE
   * 幂等，同 revision 重注册不失效既有决策）+ authority 行播种——**先读后写**，行
   * 缺失或 (actor|projectPath) 变化才 setAuthority（writeAuthorityRow ON CONFLICT 恒
   * basis_epoch+1，无条件重写会使跨进程决策全部 stale-decision 拒）。
   */
  private ensureSeeded(): void {
    if (this.seeded) return;
    const runtime = this.runtime();
    const scopeId = this.scopeId();
    runtime.authority.registerToolManifest({
      toolId: AUTHOR_APPLY_TOOL_ID,
      revision: AUTHOR_APPLY_MANIFEST_REVISION,
      requiresConfirmation: true,
    });
    const existing = runtime.adapter.transactionSync((tx) =>
      tx.getSync<{ actor: string; project_path: string }>(
        'SELECT actor, project_path FROM closure_pi_authority WHERE scope = ? AND scope_id = ?',
        'session',
        scopeId,
      ),
    );
    if (
      existing === undefined ||
      existing.actor !== this.internals.actor ||
      existing.project_path !== this.internals.projectPath
    ) {
      runtime.authority.setAuthority({
        scope: 'session',
        scopeId,
        actor: this.internals.actor,
        projectPath: this.internals.projectPath,
        permissions: [`tool:${AUTHOR_APPLY_TOOL_ID}`],
      });
    }
    this.seeded = true;
  }

  // ── stage：不可变提案版本（append-only；同 payload 幂等 replay）──

  async stage(input: AuthorStageInput): Promise<AuthorStageResult> {
    if (
      input.payload.sourceRefs.some((ref) => ref.kind === 'native-tool') ||
      input.payload.proposalKind === NATIVE_AUTHOR_PROPOSAL_KIND ||
      input.payload.targets.some((target) => target.targetKind === 'author-profile-note')
    ) {
      return { status: 'rejected', reason: 'native-author-trusted-producer-required' };
    }
    return this.stagePayload(input);
  }

  /** Called only by the native host; renderer staging cannot rewrite these bindings. */
  async stageNative(input: AuthorStageInput): Promise<AuthorStageResult> {
    const source = nativeToolSourceOf(input.payload.sourceRefs);
    if (!source || input.payload.proposalKind !== NATIVE_AUTHOR_PROPOSAL_KIND)
      return { status: 'rejected', reason: 'native-author-source-unavailable' };
    try {
      await this.runtime().adapter.transactionSyncQueued((tx) => {
        if (!this.internals.qualifyNativeToolSource)
          throw new Error('native-author-proof-unavailable');
        this.internals.qualifyNativeToolSource(tx, source);
      });
      return await this.stagePayload(input, true);
    } catch (error) {
      return { status: 'rejected', reason: error instanceof Error ? error.message : String(error) };
    }
  }

  private async stagePayload(
    input: AuthorStageInput,
    nativeProducer = false,
  ): Promise<AuthorStageResult> {
    if (input.projectPath !== this.internals.projectPath) {
      return { status: 'rejected', reason: 'cross-project' };
    }
    const parsed = validateProposalPayload(input.payload);
    if (!parsed.ok) return { status: 'rejected', reason: parsed.reason };
    if (
      parsed.value.proposalKind === PROMISE_AUTHOR_PROPOSAL_KIND &&
      (parsed.value.targets.length !== 1 ||
        parsed.value.targets[0].targetKind !== 'creative-field' ||
        parsed.value.targets[0].targetId !== 'promise_registry')
    ) {
      return { status: 'rejected', reason: 'promise-author-target-invalid' };
    }
    let payload: AuthorProposalPayload = input.payload;
    const runtime = this.runtime();
    const createdAt = this.internals.now();

    return runtime.adapter.transactionSyncQueued((tx) => {
      const source = nativeToolSourceOf(payload.sourceRefs);
      if (nativeProducer && source) {
        const nativeRows = tx.allSync<ProposalRow>(
          `SELECT * FROM closure_research_author_proposals WHERE project_path = ? AND proposal_kind = ? LIMIT ${NATIVE_AUTHOR_SCAN_LIMIT + 1}`,
          input.projectPath,
          NATIVE_AUTHOR_PROPOSAL_KIND,
        );
        if (nativeRows.length > NATIVE_AUTHOR_SCAN_LIMIT)
          return { status: 'rejected' as const, reason: 'native-author-proposal-window-exhausted' };
        const matches = nativeRows.flatMap((row) => {
          const refs = parseJson<NativeAuthorToolSourceRef[]>(row.source_refs_json, []);
          const found = refs.find(
            (ref) =>
              ref.kind === 'native-tool' &&
              nativeToolOccurrenceKey(ref) === nativeToolOccurrenceKey(source),
          );
          return found && found.publicationVersion === row.version ? [{ row, found }] : [];
        });
        if (matches.length > 1)
          return { status: 'rejected' as const, reason: 'native-author-occurrence-ambiguous' };
        if (matches.length) {
          const { row, found } = matches[0];
          const { publicationVersion: _existingPublication, ...existingSource } = found;
          const { publicationVersion: _incomingPublication, ...incomingSource } = source;
          if (
            canonicalJsonHash(existingSource as unknown as Json) !==
            canonicalJsonHash(incomingSource as unknown as Json)
          )
            return { status: 'rejected' as const, reason: 'native-author-occurrence-conflict' };
          return {
            status: 'accepted' as const,
            proposalId: row.proposal_id,
            version: row.version,
            manifestHash: row.manifest_hash,
            replayed: true,
          };
        }
      }
      // proposalId 铸造：显式传入沿用；缺省 p<max+1> per project（数字 max，防字典序）。
      let proposalId = payload.proposalId;
      if (proposalId === undefined) {
        const last = tx.getSync(
          `SELECT MAX(CAST(SUBSTR(proposal_id, 2) AS INTEGER)) AS max_n
             FROM closure_research_author_proposals WHERE project_path = ?`,
          input.projectPath,
        ) as { max_n: number | null } | undefined;
        proposalId = `p${(last?.max_n ?? 0) + 1}`;
      }
      const rows = tx.allSync(
        `SELECT version, manifest_hash, payload_json FROM closure_research_author_proposals
          WHERE project_path = ? AND proposal_id = ? ORDER BY version`,
        input.projectPath,
        proposalId,
      ) as { version: number; manifest_hash: string; payload_json: string }[];
      if (rows.length > 0) {
        // append-only 版本语义：完全相同 payload_json（含 display 字段）→ replay 最新
        // 同版；任何变化 → 新 version 追加（作者编辑/换 refs/换 targets 都不开旧版）。
        const replayRow = [...rows]
          .reverse()
          .find((row) => row.payload_json === JSON.stringify(input.payload));
        if (replayRow !== undefined) {
          return {
            status: 'accepted' as const,
            proposalId,
            version: replayRow.version,
            manifestHash: replayRow.manifest_hash,
            replayed: true,
          };
        }
      }
      const version = (rows.at(-1)?.version ?? 0) + 1;
      if (nativeProducer && source) {
        payload = {
          ...payload,
          sourceRefs: payload.sourceRefs.map((ref) =>
            ref === source ? { ...source, publicationVersion: version } : ref,
          ),
        };
      }
      const finalManifestHash = manifestHashOf({
        proposalId,
        version,
        proposalKind: payload.proposalKind,
        ...(payload.activityId !== undefined ? { activityId: payload.activityId } : {}),
        sourceRefs: payload.sourceRefs,
        targets: payload.targets,
        ...(payload.draftChoices === undefined ? {} : { draftChoices: payload.draftChoices }),
        ...(payload.parent === undefined ? {} : { parent: payload.parent }),
      });
      tx.runSync(
        `INSERT INTO closure_research_author_proposals (
           project_path, proposal_id, version, activity_id, proposal_kind,
           source_refs_json, targets_json, manifest_hash, payload_json, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.projectPath,
        proposalId,
        version,
        payload.activityId ?? null,
        payload.proposalKind,
        JSON.stringify(payload.sourceRefs),
        JSON.stringify(payload.targets),
        finalManifestHash,
        JSON.stringify(payload),
        createdAt,
      );
      return {
        status: 'accepted' as const,
        proposalId,
        version,
        manifestHash: finalManifestHash,
        replayed: false,
      };
    });
  }

  // ── decide：真实用户动作 → native 权威决策 + 宿主决策行 ──

  async decide(input: AuthorDecideInput): Promise<AuthorDecideResult> {
    if (input.projectPath !== this.internals.projectPath) {
      return { status: 'rejected', reason: 'cross-project' };
    }
    if (
      typeof input.actionKey !== 'string' ||
      input.actionKey.length === 0 ||
      input.actionKey.includes('\0')
    ) {
      return { status: 'rejected', reason: 'invalid-action-key' };
    }
    const runtime = this.runtime();
    const proposal = await runtime.adapter.transactionSyncQueued((tx) =>
      tx.getSync<ProposalRow>(
        `SELECT proposal_id, version, activity_id, proposal_kind, source_refs_json, targets_json,
                manifest_hash, payload_json, created_at_ms
           FROM closure_research_author_proposals
          WHERE project_path = ? AND proposal_id = ? AND version = ?`,
        input.projectPath,
        input.proposalId,
        input.proposalVersion,
      ),
    );
    if (proposal === undefined) {
      // 与 proposal-unknown 同形（版本不存在不单独泄漏版本历史）。
      return { status: 'rejected', reason: 'proposal-version-unknown' };
    }
    const targets = parseJson<AuthorApplyTarget[]>(proposal.targets_json, []);
    const targetIds = new Set(targets.map((t) => t.targetId));
    const selected = normalizeSelectedTargetIds(input.selectedTargetIds);
    if (selected.length === 0) return { status: 'rejected', reason: 'target-unknown' };
    if (selected.some((id) => !targetIds.has(id))) {
      return { status: 'rejected', reason: 'target-unknown' };
    }

    this.ensureSeeded();
    const profileAcceptedAtMs = targets.some(
      (target) => target.targetKind === 'author-profile-note',
    )
      ? ((
          await runtime.adapter.transactionSyncQueued((tx) =>
            tx.getSync<{ granted_at_ms: number }>(
              'SELECT granted_at_ms FROM closure_research_author_decisions WHERE project_path=? AND action_key=?',
              input.projectPath,
              input.actionKey,
            ),
          )
        )?.granted_at_ms ?? this.internals.now())
      : undefined;
    const applyParams = applyParamsOf({
      proposalId: input.proposalId,
      proposalVersion: input.proposalVersion,
      manifestHash: proposal.manifest_hash,
      actionKey: input.actionKey,
      selectedTargetIds: selected,
      ...(profileAcceptedAtMs === undefined ? {} : { profileAcceptedAtMs }),
    });
    const payloadHash = canonicalJsonHash(applyParams as unknown as Json);
    const scopeId = this.scopeId();

    // 宿主决策行幂等 replay / typed 冲突（§1：同 actionKey 换 payload = decision-conflict）。
    const existing = await runtime.adapter.transactionSyncQueued((tx) =>
      tx.getSync<DecisionRow>(
        `SELECT action_key, proposal_id, proposal_version, manifest_hash, payload_hash, decision_id,
                session_id, actor, decision, selected_target_ids_json, granted_at_ms, expires_at_ms
           FROM closure_research_author_decisions WHERE project_path = ? AND action_key = ?`,
        input.projectPath,
        input.actionKey,
      ),
    );
    const decisionId = newDecisionId();
    if (existing !== undefined) {
      const samePayload =
        existing.payload_hash === payloadHash &&
        existing.proposal_id === input.proposalId &&
        existing.proposal_version === input.proposalVersion &&
        existing.decision === input.decision;
      if (samePayload) {
        return {
          status: 'accepted',
          actionKey: input.actionKey,
          proposalId: existing.proposal_id,
          proposalVersion: existing.proposal_version,
          manifestHash: existing.manifest_hash,
          payloadHash: existing.payload_hash,
          decision: existing.decision,
          replayed: true,
        };
      }
      return { status: 'rejected', reason: 'decision-conflict' };
    }

    if (proposal.proposal_kind === NATIVE_AUTHOR_PROPOSAL_KIND) {
      const detail = await this.detail(input.projectPath, input.proposalId);
      if (detail.status !== 'accepted') return detail;
      let candidate = projectNativeAuthorCandidate(detail.view);
      if (
        candidate.proposal.version !== input.proposalVersion ||
        candidate.proposal.manifestHash !== proposal.manifest_hash
      )
        return { status: 'rejected', reason: 'native-author-version-stale' };
      if (
        detail.view.staleDisclosure.some((finding) =>
          finding.reason.includes('native-author-publication-uncommitted'),
        )
      )
        return { status: 'rejected', reason: 'native-author-publication-uncommitted' };
      if (input.decision === 'approved') {
        const source = nativeToolSourceOf(candidate.proposal.sourceRefs);
        if (!source) return { status: 'rejected', reason: 'native-author-source-unavailable' };
        const pending = await this.sessionPendingForAction(
          input.projectPath,
          source.ownerSessionId,
        );
        if (pending.status !== 'accepted') return pending;
        const current = pending.candidates.find(
          (entry) =>
            entry.proposal.proposalId === input.proposalId &&
            entry.proposal.version === input.proposalVersion,
        );
        if (!current)
          return { status: 'rejected', reason: 'native-author-outstanding-proposal-unavailable' };
        candidate = current;
      }
      const chosen = candidate.targets.filter((target) => selected.includes(target.targetId));
      if (
        chosen.some((target) =>
          input.decision === 'approved'
            ? target.state !== 'pending'
            : ['applied', 'rejected', 'reconciliation-waiting'].includes(target.state),
        )
      )
        return { status: 'rejected', reason: 'native-author-target-settled-or-unqualified' };
    }

    // native 权威决策（同一决策载荷跨全部选定目标 occurrence 与跨 replay 完全一致）。
    // approved/rejected → native 'approved'/'denied'（PiDecisionSpec 词表）。
    try {
      runtime.authority.recordDecision({
        decisionId,
        scope: 'session',
        scopeId,
        toolId: AUTHOR_APPLY_TOOL_ID,
        payloadHash,
        actor: this.internals.actor,
        decision: input.decision === 'approved' ? 'approved' : 'denied',
        ...(input.expiresAtMs !== undefined ? { expiresAtMs: input.expiresAtMs } : {}),
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'PiAdmissionAuthorityError') {
        return { status: 'rejected', reason: `decision-mint-refused: ${err.message}` };
      }
      throw err;
    }
    // 崩溃窗（native 决策已记、宿主行未落）：下次同 actionKey decide 重铸 native 决策
    // （同 payloadHash → 查询结果等价）+ 落宿主行；无害重复，如实不静默（§1）。
    const grantedAt = profileAcceptedAtMs ?? this.internals.now();
    await runtime.adapter.transactionSyncQueued((tx) => {
      tx.runSync(
        `INSERT INTO closure_research_author_decisions (
           project_path, action_key, proposal_id, proposal_version, manifest_hash, payload_hash,
           decision_id, session_id, actor, decision, selected_target_ids_json, granted_at_ms, expires_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.projectPath,
        input.actionKey,
        input.proposalId,
        input.proposalVersion,
        proposal.manifest_hash,
        payloadHash,
        decisionId,
        scopeId,
        this.internals.actor,
        input.decision,
        JSON.stringify(selected),
        grantedAt,
        input.expiresAtMs ?? null,
      );
    });
    return {
      status: 'accepted',
      actionKey: input.actionKey,
      proposalId: input.proposalId,
      proposalVersion: input.proposalVersion,
      manifestHash: proposal.manifest_hash,
      payloadHash,
      decision: input.decision,
      replayed: false,
    };
  }

  // ── apply：逐目标 occurrence + 一次锁回调内效果 ──

  async apply(
    input: AuthorApplyInput,
    assertCurrent?: () => Promise<void>,
  ): Promise<AuthorApplyResult> {
    if (input.projectPath !== this.internals.projectPath) {
      return { status: 'rejected', reason: 'cross-project' };
    }
    const runtime = this.runtime();
    const nowMs = this.internals.now();

    // admission：提案版本 + 宿主决策行（§4 admission 复核——任何效果前）。
    const proposal = await runtime.adapter.transactionSyncQueued((tx) =>
      tx.getSync<ProposalRow>(
        `SELECT proposal_id, version, activity_id, proposal_kind, source_refs_json, targets_json,
                manifest_hash, payload_json, created_at_ms
           FROM closure_research_author_proposals
          WHERE project_path = ? AND proposal_id = ? AND version = ?`,
        input.projectPath,
        input.proposalId,
        input.proposalVersion,
      ),
    );
    if (proposal === undefined) return { status: 'rejected', reason: 'proposal-version-unknown' };
    if (proposal.proposal_kind === NATIVE_AUTHOR_PROPOSAL_KIND) {
      const latest = await runtime.adapter.transactionSyncQueued((tx) =>
        tx.getSync<{ version: number }>(
          'SELECT version FROM closure_research_author_proposals WHERE project_path = ? AND proposal_id = ? ORDER BY version DESC LIMIT 1',
          input.projectPath,
          input.proposalId,
        ),
      );
      if (latest?.version !== input.proposalVersion)
        return { status: 'rejected', reason: 'native-author-version-stale' };
    }
    const decision = await runtime.adapter.transactionSyncQueued((tx) =>
      tx.getSync<DecisionRow>(
        `SELECT action_key, proposal_id, proposal_version, manifest_hash, payload_hash, decision_id,
                session_id, actor, decision, selected_target_ids_json, granted_at_ms, expires_at_ms
           FROM closure_research_author_decisions WHERE project_path = ? AND action_key = ?`,
        input.projectPath,
        input.actionKey,
      ),
    );
    if (decision === undefined) return { status: 'rejected', reason: 'decision-unknown' };
    if (decision.decision !== 'approved')
      return { status: 'rejected', reason: 'decision-rejected' };
    if (decision.expires_at_ms !== null && nowMs > decision.expires_at_ms) {
      return { status: 'rejected', reason: 'decision-expired' };
    }
    if (
      decision.proposal_id !== input.proposalId ||
      decision.proposal_version !== input.proposalVersion ||
      decision.manifest_hash !== proposal.manifest_hash
    ) {
      return { status: 'rejected', reason: 'decision-manifest-mismatch' };
    }
    const allTargets = parseJson<AuthorApplyTarget[]>(proposal.targets_json, []);
    const selectedIds = normalizeSelectedTargetIds(
      parseJson<string[]>(decision.selected_target_ids_json, []),
    );
    const targetById = new Map(allTargets.map((t) => [t.targetId, t]));
    if (selectedIds.some((id) => !targetById.has(id))) {
      return { status: 'rejected', reason: 'decision-selection-mismatch' };
    }
    const selectedTargets = selectedIds
      .map((id) => targetById.get(id) as AuthorApplyTarget)
      .filter((t) => t !== undefined);
    if (proposal.proposal_kind === NATIVE_AUTHOR_PROPOSAL_KIND) {
      const detail = await this.detail(input.projectPath, input.proposalId);
      if (detail.status !== 'accepted') return detail;
      if (
        detail.view.decisions.some(
          (choice) =>
            choice.decision === 'rejected' &&
            choice.selectedTargetIds.some((id) => selectedIds.includes(id)),
        )
      )
        return { status: 'rejected', reason: 'native-author-target-rejected' };
    }

    // §6 stale 检查（如实披露；绝不静默换 latest——refs 冻结在提案版本里）。
    const staleFindings = await this.staleFindingsOf(proposal);
    if (staleFindings.length > 0) {
      return {
        status: 'rejected',
        reason: `proposal-stale-source ${JSON.stringify(staleFindings)}`,
      };
    }

    this.ensureSeeded();
    const scopeId = this.scopeId();
    const applyParams = applyParamsOf({
      proposalId: input.proposalId,
      proposalVersion: input.proposalVersion,
      manifestHash: proposal.manifest_hash,
      actionKey: input.actionKey,
      selectedTargetIds: selectedIds,
      ...(selectedTargets.some((target) => target.targetKind === 'author-profile-note')
        ? { profileAcceptedAtMs: decision.granted_at_ms }
        : {}),
    });

    // §3 全局 waiting 闸：origin 命名空间内任何 prepared/dispatching/unknown 目标与
    // 本次选定集命中 → 该目标 reconciliation-waiting（零效果，不 begin 不放行）；
    // 未收口目标对一切后续 actionKey 保持等待（换 actionKey 不逃逸）。
    const inFlight = await runtime.adapter.transactionSyncQueued((tx) =>
      tx.allSync<{ occurrence_key: string; status: string }>(
        `SELECT occurrence_key, status FROM closure_pi_occurrences
          WHERE origin = ? AND status IN ('prepared', 'dispatching', 'unknown')`,
        AUTHOR_APPLY_ORIGIN,
      ),
    );
    const inFlightByTarget = new Map<string, 'prepared' | 'dispatching' | 'unknown'>();
    for (const row of inFlight) {
      if (!occurrenceKeyInProject(row.occurrence_key, input.projectPath)) continue;
      const targetId = targetIdOfOccurrenceKey(row.occurrence_key);
      if (targetId !== undefined && selectedIds.includes(targetId)) {
        inFlightByTarget.set(
          targetId,
          row.status === 'prepared' || row.status === 'dispatching' ? row.status : 'unknown',
        );
      }
    }

    const outcomes: AuthorApplyTargetOutcome[] = [];
    const started: {
      readonly target: AuthorApplyTarget;
      readonly occurrenceKey: string;
    }[] = [];

    // begin + dispatch 标记（效果严格只在 dispatch 标记成功之后——prepared ⇒ 零效果）。
    for (const target of selectedTargets) {
      const occurrenceKey = occurrenceKeyOf({
        projectPath: input.projectPath,
        proposalId: input.proposalId,
        proposalVersion: input.proposalVersion,
        actionKey: input.actionKey,
        targetId: target.targetId,
      });
      const waitingStatus = inFlightByTarget.get(target.targetId);
      if (waitingStatus !== undefined) {
        outcomes.push(await this.waitingOutcome(target, occurrenceKey, waitingStatus));
        continue;
      }
      try {
        const begin = runtime.services.beginLeafOccurrence({
          occurrenceKey,
          toolId: AUTHOR_APPLY_TOOL_ID,
          origin: AUTHOR_APPLY_ORIGIN,
          sessionId: scopeId,
          params: applyParams as unknown as Parameters<
            typeof runtime.services.beginLeafOccurrence
          >[0]['params'],
          manifestRevision: AUTHOR_APPLY_MANIFEST_REVISION,
        });
        if (begin.status === 'reused') {
          // lost-ACK / 终态重放：只回放已提交结果，零新效果（§3.1）。
          const stored = begin.result as AuthorApplyTargetOutcome | undefined;
          if (stored !== undefined && typeof stored === 'object' && stored.status !== undefined) {
            outcomes.push(stored);
          } else {
            outcomes.push({
              targetId: target.targetId,
              status: 'reconciliation-waiting',
              occurrenceKey,
              occurrenceStatus: 'unknown',
              currentBytes: {},
              note: 'terminal occurrence without typed result payload',
            });
          }
          continue;
        }
        runtime.services.markLeafDispatching({
          occurrenceKey,
          toolId: AUTHOR_APPLY_TOOL_ID,
          origin: AUTHOR_APPLY_ORIGIN,
          sessionId: scopeId,
          params: applyParams as unknown as Parameters<
            typeof runtime.services.beginLeafOccurrence
          >[0]['params'],
          manifestRevision: AUTHOR_APPLY_MANIFEST_REVISION,
        });
        started.push({ target, occurrenceKey });
      } catch (err) {
        if (err instanceof LeafAuthorityRefusedError) {
          // 权威拒绝（decision-required/stale-decision/wrong-actor/…）：零效果、零
          // occurrence 行——整批 admission 拒（同一决策对所有目标等价）。
          return { status: 'rejected', reason: `authority-${err.code}` };
        }
        if (err instanceof LeafOccurrenceConflictError) {
          if (err.conflictReason === 'in-flight') {
            outcomes.push(await this.waitingOutcome(target, occurrenceKey, 'dispatching'));
            continue;
          }
          // proposal 版本不可变，args/manifest 漂移正常不可达——防御性 typed 拒。
          return { status: 'rejected', reason: `occurrence-conflict-${err.conflictReason}` };
        }
        if (err instanceof LeafDispatchRefusedError) {
          // begin 与 dispatch 之间 authority 变更：零效果已证（效果只在 dispatch 之后）
          // → failed-no-effect settle + typed 冲突回执。
          runtime.services.settleLeafOccurrence(occurrenceKey, {
            status: 'failed-no-effect',
            result: {
              targetId: target.targetId,
              status: 'rejected-conflict',
              occurrenceKey,
              reason: `authority-${err.code}-at-dispatch`,
              detail: { expectedBaseline: null, observed: null },
            },
          });
          outcomes.push({
            targetId: target.targetId,
            status: 'rejected-conflict',
            occurrenceKey,
            reason: `authority-${err.code}-at-dispatch`,
            detail: { expectedBaseline: null, observed: null },
          });
          continue;
        }
        if (err instanceof ModelAdmissionDeniedError) {
          // latch：occurrence 保持非终态（prepared/dispatching）→ reconciliation-waiting。
          outcomes.push(await this.waitingOutcome(target, occurrenceKey, 'prepared'));
          continue;
        }
        throw err;
      }
    }

    if (started.length > 0) {
      // §4：一次锁回调承载全部选定目标的 fresh-read + 精确 equality + 既有 writer。
      // 锁键 = path.resolve(projectPath)（settingMdIpc 先例；进程内串行）。writer 均
      // 为直接函数调用——绝不在锁内调用会 reacquire withProjectLock 的 IPC。
      const effectResults = new Map<string, TargetEffectResult>();
      await withProjectLock(path.resolve(input.projectPath), async () => {
        const initial = this.loadFreshDoc(
          input.projectPath,
          proposal.proposal_kind === PROMISE_AUTHOR_PROPOSAL_KIND,
        );
        const initialVersion = initial.ok ? yamlMetaVersionOf(initial.doc) : undefined;
        let batchProgress: AuthorBatchMetaProgress | undefined =
          initialVersion === undefined
            ? undefined
            : { initialVersion, currentVersion: initialVersion };
        for (const { target, occurrenceKey } of started) {
          // §4 admission 复核 @ effect boundary（root effect-admission intake
          // 2026-10-06）：admission 读与 begin/markLeafDispatching 的权威裁决都发生在
          // 进锁队列之前（:441 的 nowMs 是一次性捕获；leaf-a-effect fixture 证明
          // 排队等待窗内决策过期/native 撤销后放行仍写盘+confirmed）。每个目标
          // mutation 前在此 fresh 复核——拦截即该目标 conflict（可证 pre-effect：
          // 复核严格先于任何 writer 调用）。
          const admission =
            target.targetKind === 'author-profile-note'
              ? undefined
              : await this.requalifyAdmissionAtEffectBoundary(
                  input,
                  proposal,
                  applyParams,
                  scopeId,
                );
          if (admission !== undefined) {
            effectResults.set(occurrenceKey, admission);
            continue;
          }
          if (
            assertCurrent &&
            proposal.proposal_kind === PROMISE_AUTHOR_PROPOSAL_KIND &&
            target.targetKind === 'creative-field' &&
            target.targetId === 'promise_registry'
          ) {
            try {
              await assertCurrent();
            } catch (error) {
              effectResults.set(occurrenceKey, {
                kind: 'conflict',
                reason: error instanceof Error ? error.message : String(error),
                expectedBaseline: null,
                observed: null,
              });
              continue;
            }
          }
          let result: TargetEffectResult;
          try {
            if (target.targetKind === 'author-profile-note') {
              result = await withAuthorProfileScope(
                target.baseline,
                async () => {
                  const refusal = await this.requalifyAdmissionAtEffectBoundary(
                    input,
                    proposal,
                    applyParams,
                    scopeId,
                  );
                  if (refusal)
                    throw new AuthorProfileScopeRefusal(
                      refusal.kind === 'conflict'
                        ? refusal.reason
                        : 'author-profile-original-refused',
                    );
                  if (
                    !Number.isSafeInteger(applyParams.profileAcceptedAtMs) ||
                    applyParams.profileAcceptedAtMs! < 0
                  )
                    throw new AuthorProfileScopeRefusal('author-profile-acceptance-time-invalid');
                  return { projectPath: input.projectPath, occurrenceKey };
                },
                () => {
                  const applied = appendAuthorProfileNote(
                    target.note,
                    new Date(applyParams.profileAcceptedAtMs!),
                  );
                  if (!applied.ok) {
                    if (applied.effectUncertain)
                      throw new Error(`author-profile-append-unknown: ${applied.reason}`);
                    throw new AuthorProfileScopeRefusal(
                      `author-profile-append-refused: ${applied.reason}`,
                    );
                  }
                  return {
                    kind: 'applied' as const,
                    writeReceipt: {
                      writer: 'appendAuthorProfileNote',
                      filePath: applied.filePath,
                      acceptedAtMs: applyParams.profileAcceptedAtMs!,
                      noteSha256: sha256Hex(target.note),
                    },
                    postHashes: { fileSha256: sha256Hex(readFileSync(applied.filePath, 'utf8')) },
                    indexObservation: { kind: 'none' as const },
                  };
                },
              );
            } else result = await this.applyTargetEffects(target, input, proposal, batchProgress);
          } catch (err) {
            // dispatch 后异常：效果可能已发生 → unknown 语义（绝不 failed-no-effect）。
            result =
              err instanceof AuthorProfileScopeRefusal
                ? {
                    kind: 'conflict',
                    reason: err.code,
                    expectedBaseline: target.baseline,
                    observed: null,
                  }
                : {
                    kind: 'exception',
                    error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
                  };
          }
          effectResults.set(occurrenceKey, result);
          // §3 诊断缝：文件效果完成之后、settle 之前（fresh-process 崩溃锚；生产
          // undefined 零行为）。hook 异常视同 post-dispatch 异常（效果已发生）。
          if (result.kind === 'applied' && this.internals.onAuthorApplyPreSettle !== undefined) {
            try {
              this.internals.onAuthorApplyPreSettle({
                occurrenceKey,
                targetId: target.targetId,
                targetKind: target.targetKind,
              });
            } catch (hookErr) {
              effectResults.set(occurrenceKey, {
                kind: 'exception',
                error: `pre-settle-hook: ${hookErr instanceof Error ? hookErr.message : String(hookErr)}`,
              });
            }
          }
          const finalResult = effectResults.get(occurrenceKey);
          if (finalResult?.kind === 'exception') batchProgress = undefined;
          else if (
            finalResult?.kind === 'applied' &&
            target.targetKind !== 'setting-md' &&
            target.targetKind !== 'author-profile-note'
          ) {
            const writtenVersion = Number(
              finalResult.postHashes.yamlMetaVersion ?? finalResult.postHashes.metaVersion,
            );
            if (
              batchProgress !== undefined &&
              Number.isSafeInteger(writtenVersion) &&
              writtenVersion === batchProgress.currentVersion + 1
            ) {
              batchProgress.currentVersion = writtenVersion;
            } else batchProgress = undefined;
          }
        }
      });

      // settle（逐目标独立；锁外——pi-durable SQLite 写不受项目文件锁管辖）。
      for (const { target, occurrenceKey } of started) {
        const result = effectResults.get(occurrenceKey) ?? {
          kind: 'exception' as const,
          error: 'effect-result-missing',
        };
        if (result.kind === 'applied') {
          runtime.services.settleLeafOccurrence(occurrenceKey, {
            status: 'confirmed',
            evidence: {
              kind: AUTHOR_APPLY_EVIDENCE_KIND,
              targetId: target.targetId,
              targetKind: target.targetKind,
              writeReceipt: result.writeReceipt,
              postHashes: result.postHashes,
              indexObservation: result.indexObservation,
              manifestHash: proposal.manifest_hash,
              proposalVersion: input.proposalVersion,
            } as unknown as Json,
            result: {
              targetId: target.targetId,
              status: 'applied',
              occurrenceKey,
              writeReceipt: result.writeReceipt,
              postHashes: result.postHashes,
              indexObservation: result.indexObservation,
            } as unknown as Json,
          });
          outcomes.push({
            targetId: target.targetId,
            status: 'applied',
            occurrenceKey,
            writeReceipt: result.writeReceipt,
            postHashes: result.postHashes,
            indexObservation: result.indexObservation,
          });
        } else if (result.kind === 'conflict') {
          runtime.services.settleLeafOccurrence(occurrenceKey, {
            status: 'failed-no-effect',
            result: {
              targetId: target.targetId,
              status: 'rejected-conflict',
              occurrenceKey,
              reason: result.reason,
              detail: { expectedBaseline: result.expectedBaseline, observed: result.observed },
            } as unknown as Json,
          });
          outcomes.push({
            targetId: target.targetId,
            status: 'rejected-conflict',
            occurrenceKey,
            reason: result.reason,
            detail: { expectedBaseline: result.expectedBaseline, observed: result.observed },
          });
        } else {
          runtime.services.settleLeafOccurrence(occurrenceKey, {
            status: 'unknown',
            claim: {
              kind: AUTHOR_APPLY_UNCERTAIN_CLAIM_KIND,
              targetId: target.targetId,
              failedAt: 'post-dispatch-exception',
              error: result.error,
            },
          });
          outcomes.push({
            targetId: target.targetId,
            status: 'reconciliation-waiting',
            occurrenceKey,
            occurrenceStatus: 'unknown',
            currentBytes: this.currentBytesOf(target, input.projectPath),
            note: `post-dispatch exception: ${result.error}`,
          });
        }
      }
    }

    // §2.4 聚合。
    const aggregate = aggregateApplyStatus(outcomes);
    if (aggregate.status === 'applied') {
      // 全部目标 terminal replay（本次零 started）→ lost-ACK 重放已提交结果。
      const allReused = started.length === 0 && outcomes.length === selectedTargets.length;
      return { status: 'applied', actionKey: input.actionKey, outcomes, replayed: allReused };
    }
    if (aggregate.status === 'partially_applied') {
      return { status: 'partially_applied', actionKey: input.actionKey, outcomes };
    }
    if (aggregate.status === 'reconciliation-waiting') {
      return { status: 'reconciliation-waiting', reason: aggregate.reason, outcomes };
    }
    return { status: 'rejected', reason: aggregate.reason, outcomes };
  }

  // ── detail：版本/决策/回执/stale 披露视图 ──

  /**
   * MR-6 R6 producer bridge 只读辅助：本活动全部 deep-research 提案（含 payload_json
   * 原文）。幂等检索/候选 replay 判定用（bridge 侧 canonical 字符串等值比较）；不
   * 产第二索引——直读既有 closure_research_author_proposals 行。
   */
  async latestProducerProposals(
    projectPath: string,
    activityId: string,
  ): Promise<
    readonly { proposalId: string; version: number; manifestHash: string; payloadJson: string }[]
  > {
    if (projectPath !== this.internals.projectPath) return [];
    const runtime = this.runtime();
    const rows = await runtime.adapter.transactionSyncQueued((tx) =>
      tx.allSync<{
        proposal_id: string;
        version: number;
        manifest_hash: string;
        payload_json: string;
      }>(
        `SELECT proposal_id, version, manifest_hash, payload_json
           FROM closure_research_author_proposals
          WHERE project_path = ? AND activity_id = ? AND proposal_kind = 'deep-research'
          ORDER BY CAST(SUBSTR(proposal_id, 2) AS INTEGER), version`,
        projectPath,
        activityId,
      ),
    );
    return rows.map((row) => ({
      proposalId: row.proposal_id,
      version: row.version,
      manifestHash: row.manifest_hash,
      payloadJson: row.payload_json,
    }));
  }

  async detail(projectPath: string, proposalId: string): Promise<AuthorDetailResult> {
    if (projectPath !== this.internals.projectPath) {
      return { status: 'rejected', reason: 'cross-project' };
    }
    const runtime = this.runtime();
    const rows = await runtime.adapter.transactionSyncQueued((tx) =>
      tx.allSync<ProposalRow>(
        `SELECT proposal_id, version, activity_id, proposal_kind, source_refs_json, targets_json,
                manifest_hash, payload_json, created_at_ms
           FROM closure_research_author_proposals
          WHERE project_path = ? AND proposal_id = ? ORDER BY version DESC`,
        projectPath,
        proposalId,
      ),
    );
    if (rows.length === 0) return { status: 'rejected', reason: 'proposal-unknown' };
    const versions: AuthorProposalVersion[] = [];
    for (const row of rows) {
      const payload = parseJson<Record<string, unknown>>(row.payload_json, {});
      versions.push({
        proposalId: row.proposal_id,
        version: row.version,
        ...(row.activity_id !== null ? { activityId: row.activity_id } : {}),
        proposalKind: row.proposal_kind,
        sourceRefs: parseJson(row.source_refs_json, []),
        targets: parseJson(row.targets_json, []),
        summaryText: typeof payload.summaryText === 'string' ? payload.summaryText : '',
        generatedBy: typeof payload.generatedBy === 'string' ? payload.generatedBy : '',
        manifestHash: row.manifest_hash,
        createdAtMs: row.created_at_ms,
        ...(payload.draftChoices === undefined
          ? {}
          : { draftChoices: payload.draftChoices as AuthorProposalVersion['draftChoices'] }),
        ...(payload.parent === undefined
          ? {}
          : { parent: payload.parent as AuthorProposalVersion['parent'] }),
      });
    }
    const decisions = (
      await runtime.adapter.transactionSyncQueued((tx) =>
        tx.allSync<DecisionRow>(
          `SELECT action_key, proposal_id, proposal_version, manifest_hash, payload_hash, decision_id,
                  session_id, actor, decision, selected_target_ids_json, granted_at_ms, expires_at_ms
             FROM closure_research_author_decisions
            WHERE project_path = ? AND proposal_id = ? ORDER BY granted_at_ms DESC`,
          projectPath,
          proposalId,
        ),
      )
    ).map((row) => ({
      actionKey: row.action_key,
      proposalId: row.proposal_id,
      proposalVersion: row.proposal_version,
      manifestHash: row.manifest_hash,
      payloadHash: row.payload_hash,
      decisionId: row.decision_id,
      sessionId: row.session_id,
      actor: row.actor,
      decision: row.decision,
      selectedTargetIds: parseJson<string[]>(row.selected_target_ids_json, []),
      grantedAtMs: row.granted_at_ms,
      ...(row.expires_at_ms !== null ? { expiresAtMs: row.expires_at_ms } : {}),
    }));
    const receipts = await this.receiptsOf(projectPath, proposalId);
    const staleDisclosure = await this.staleFindingsOf(rows[0]);
    return {
      status: 'accepted',
      view: { proposalId, versions, decisions, receipts, staleDisclosure },
    };
  }

  /** Display uses committed read entitlement, independently of current execution grants. */
  async sessionPending(
    projectPath: string,
    sessionId: string,
  ): Promise<AuthorSessionPendingResult> {
    if (projectPath !== this.internals.projectPath)
      return { status: 'rejected', reason: 'cross-project' };
    try {
      return await this.runtime().adapter.transactionSyncQueued((tx) =>
        projectAuthorSessionPending(tx, { projectPath, sessionId, actor: this.internals.actor }),
      );
    } catch (error) {
      return {
        status: 'rejected',
        reason: error instanceof Error ? error.message : 'native-author-presentation-unavailable',
      };
    }
  }

  /** Existing action qualification stays strict; passive display cannot supply its grant. */
  private async sessionPendingForAction(
    projectPath: string,
    sessionId: string,
  ): Promise<AuthorSessionPendingResult> {
    if (projectPath !== this.internals.projectPath)
      return { status: 'rejected', reason: 'cross-project' };
    try {
      const runtime = this.runtime();
      const rows = await runtime.adapter.transactionSyncQueued((tx) => {
        if (!this.internals.qualifyNativeAuthorSession)
          throw new Error('native-author-session-proof-unavailable');
        this.internals.qualifyNativeAuthorSession(tx, sessionId);
        return tx.allSync<ProposalRow>(
          `SELECT * FROM closure_research_author_proposals WHERE project_path = ? AND proposal_kind = ? ORDER BY proposal_id, version LIMIT ${NATIVE_AUTHOR_SCAN_LIMIT + 1}`,
          projectPath,
          NATIVE_AUTHOR_PROPOSAL_KIND,
        );
      });
      if (rows.length > NATIVE_AUTHOR_SCAN_LIMIT)
        return { status: 'rejected', reason: 'native-author-proposal-window-exhausted' };
      for (const row of rows) {
        const payload = JSON.parse(row.payload_json) as AuthorProposalPayload;
        if (
          manifestHashOf({
            ...payload,
            proposalId: row.proposal_id,
            version: row.version,
            sourceRefs: JSON.parse(row.source_refs_json),
            targets: JSON.parse(row.targets_json),
          }) !== row.manifest_hash
        )
          return { status: 'rejected', reason: 'native-author-manifest-corrupt' };
      }
      const ids = new Set(
        rows
          .filter((row) => {
            const source = nativeToolSourceOf(parseJson(row.source_refs_json, []));
            return source?.ownerSessionId === sessionId || source?.producerSessionId === sessionId;
          })
          .map((row) => row.proposal_id),
      );
      const candidates = [];
      for (const proposalId of ids) {
        let detail = await this.detail(projectPath, proposalId);
        if (detail.status !== 'accepted') return detail;
        while (
          detail.view.staleDisclosure.some((finding) =>
            finding.reason.includes('native-author-publication-uncommitted'),
          )
        ) {
          const versions = detail.view.versions.slice(1);
          if (!versions.length) break;
          const row = rows.find(
            (entry) => entry.proposal_id === proposalId && entry.version === versions[0].version,
          )!;
          detail = {
            status: 'accepted',
            view: { ...detail.view, versions, staleDisclosure: await this.staleFindingsOf(row) },
          };
        }
        if (
          detail.view.staleDisclosure.some((finding) =>
            finding.reason.includes('native-author-publication-uncommitted'),
          )
        )
          continue;
        if (
          detail.view.versions.length > NATIVE_AUTHOR_SCAN_LIMIT ||
          detail.view.decisions.length > NATIVE_AUTHOR_SCAN_LIMIT ||
          detail.view.receipts.length > NATIVE_AUTHOR_SCAN_LIMIT
        )
          return { status: 'rejected', reason: 'native-author-detail-window-exhausted' };
        for (const version of detail.view.versions) {
          if (manifestHashOf(version) !== version.manifestHash)
            return { status: 'rejected', reason: 'native-author-manifest-corrupt' };
          if (version.version > 1) {
            const parent = detail.view.versions.find(
              (entry) => entry.version === version.parent?.version,
            );
            if (
              !parent ||
              parent.version !== version.version - 1 ||
              parent.manifestHash !== version.parent?.manifestHash
            )
              return { status: 'rejected', reason: 'native-author-parent-unavailable' };
            if (
              version.parent.reason === 'draft-choices' &&
              (canonicalJsonHash(parent.targets as unknown as Json) !==
                canonicalJsonHash(version.targets as unknown as Json) ||
                canonicalJsonHash(parent.sourceRefs as unknown as Json) !==
                  canonicalJsonHash(version.sourceRefs as unknown as Json))
            )
              return { status: 'rejected', reason: 'native-author-draft-binding-corrupt' };
          }
        }
        const candidate = projectNativeAuthorCandidate(detail.view);
        const fresh = this.loadFreshDoc(projectPath);
        const targets = candidate.targets.map((target) => {
          if (target.state !== 'pending' && target.state !== 'approved') return target;
          const declared = candidate.proposal.targets.find(
            (entry) => entry.targetId === target.targetId,
          )!;
          if (declared.targetKind === 'author-profile-note') {
            try {
              qualifyAuthorProfileTarget(declared.baseline);
            } catch (error) {
              return {
                ...target,
                state: 'blocked' as const,
                reason: error instanceof Error ? error.message : String(error),
              };
            }
            return target;
          }
          const check =
            declared.targetKind === 'setting-md'
              ? this.settingMdBaselineCheck(declared, projectPath)
              : fresh.ok &&
                  (declared.targetKind === 'creative-field' ||
                    declared.targetKind === 'asset-cards')
                ? this.creativeFieldBaselineCheck(declared, fresh.doc)
                : undefined;
          const conflict = !fresh.ok
            ? fresh.reason
            : check?.kind === 'conflict'
              ? check.reason
              : undefined;
          return conflict ? { ...target, state: 'blocked' as const, reason: conflict } : target;
        });
        if (targets.some((target) => target.state !== 'applied' && target.state !== 'rejected'))
          candidates.push({ ...candidate, targets });
      }
      // Recheck the requesting session after all reads; no partial empty result escapes a failed witness.
      await runtime.adapter.transactionSyncQueued((tx) =>
        this.internals.qualifyNativeAuthorSession!(tx, sessionId),
      );
      return {
        status: 'accepted',
        candidates,
        historicalQualification: 'pre-adapter-outcomes-unrecorded',
      };
    } catch (error) {
      return { status: 'rejected', reason: error instanceof Error ? error.message : String(error) };
    }
  }

  async reviseChoices(input: AuthorReviseChoicesInput): Promise<AuthorStageResult> {
    if (input.projectPath !== this.internals.projectPath)
      return { status: 'rejected', reason: 'cross-project' };
    return withProjectLock(input.projectPath, async () => {
      const pending = await this.sessionPendingForAction(input.projectPath, input.sessionId);
      if (pending.status !== 'accepted') return pending;
      const candidate = pending.candidates.find(
        (entry) => entry.proposal.proposalId === input.proposalId,
      );
      if (!candidate)
        return { status: 'rejected', reason: 'native-author-outstanding-proposal-unavailable' };
      const selected = normalizeSelectedTargetIds(input.selectedTargetIds);
      const latest = candidate.proposal;
      if (latest.version !== input.proposalVersion || latest.manifestHash !== input.manifestHash) {
        if (
          latest.parent?.reason === 'draft-choices' &&
          latest.parent.version === input.proposalVersion &&
          latest.parent.manifestHash === input.manifestHash &&
          JSON.stringify(latest.draftChoices?.selectedTargetIds) === JSON.stringify(selected)
        )
          return {
            status: 'accepted',
            proposalId: latest.proposalId,
            version: latest.version,
            manifestHash: latest.manifestHash,
            replayed: true,
          };
        return { status: 'rejected', reason: 'native-author-version-stale' };
      }
      if (
        candidate.targets.some(
          (target) => target.state === 'reconciliation-waiting' || target.state === 'blocked',
        ) ||
        selected.some(
          (id) =>
            !candidate.targets.some(
              (target) =>
                target.targetId === id &&
                (target.state === 'pending' || target.state === 'approved'),
            ),
        )
      )
        return { status: 'rejected', reason: 'native-author-draft-target-settled-or-unqualified' };
      const row = await this.runtime().adapter.transactionSyncQueued((tx) =>
        tx.getSync<ProposalRow>(
          'SELECT * FROM closure_research_author_proposals WHERE project_path = ? AND proposal_id = ? ORDER BY version DESC LIMIT 1',
          input.projectPath,
          input.proposalId,
        ),
      );
      if (!row || row.version !== latest.version)
        return { status: 'rejected', reason: 'native-author-version-stale' };
      const payload = JSON.parse(row.payload_json) as AuthorProposalPayload;
      return this.stagePayload({
        projectPath: input.projectPath,
        payload: {
          ...payload,
          proposalId: input.proposalId,
          parent: {
            version: latest.version,
            manifestHash: latest.manifestHash,
            reason: 'draft-choices',
          },
          draftChoices: { parentVersion: latest.version, selectedTargetIds: selected },
        },
      });
    });
  }

  // ── repair-index：仅派生索引修复（绝不重复文件 mutation）──

  async repairIndex(input: AuthorRepairIndexInput): Promise<AuthorRepairIndexResult> {
    if (input.projectPath !== this.internals.projectPath) {
      return { status: 'rejected', reason: 'cross-project' };
    }
    const runtime = this.runtime();
    const proposal = await runtime.adapter.transactionSyncQueued((tx) =>
      tx.getSync<ProposalRow>(
        `SELECT proposal_id, version, activity_id, proposal_kind, source_refs_json, targets_json,
                manifest_hash, payload_json, created_at_ms
           FROM closure_research_author_proposals
          WHERE project_path = ? AND proposal_id = ? AND version = ?`,
        input.projectPath,
        input.proposalId,
        input.proposalVersion,
      ),
    );
    if (proposal === undefined) return { status: 'rejected', reason: 'proposal-version-unknown' };
    const target = parseJson<AuthorApplyTarget[]>(proposal.targets_json, []).find(
      (t) => t.targetId === input.targetId,
    );
    if (target === undefined) return { status: 'rejected', reason: 'target-unknown' };

    // 已 applied（confirmed）occurrence 的 evidence.postHashes 是期望字节真相。
    const prefix = `author-apply:${sha256Hex(input.projectPath).slice(0, 8)}:${input.proposalId}:v${input.proposalVersion}:`;
    const occurrences = await runtime.adapter.transactionSyncQueued((tx) =>
      tx.allSync<OccurrenceProjection>(
        `SELECT occurrence_key, status, evidence_json, result_json FROM closure_pi_occurrences
          WHERE origin = ? AND occurrence_key LIKE ?`,
        AUTHOR_APPLY_ORIGIN,
        `${prefix}%`,
      ),
    );
    const confirmed = occurrences
      .filter(
        (row) =>
          row.status === 'confirmed' &&
          targetIdOfOccurrenceKey(row.occurrence_key) === input.targetId,
      )
      .map((row) =>
        parseJson<{ postHashes?: Record<string, string> }>(row.evidence_json ?? '{}', {}),
      )[0];
    if (
      typeof confirmed !== 'object' ||
      confirmed === null ||
      Array.isArray(confirmed) ||
      confirmed.postHashes === undefined
    ) {
      return { status: 'rejected', reason: 'index-repair-refused' };
    }
    const expected = confirmed.postHashes;
    const current = this.currentBytesOf(target, input.projectPath);
    const requiredKeys =
      target.targetKind === 'setting-md'
        ? ['fileSha256']
        : target.targetKind === 'asset-cards'
          ? ['valueSha256', 'fieldVersion']
          : [];
    if (
      typeof expected !== 'object' ||
      expected === null ||
      Array.isArray(expected) ||
      requiredKeys.length === 0 ||
      requiredKeys.some((key) => typeof expected[key] !== 'string' || expected[key].length === 0) ||
      [expected, input.expectedPostHash ?? {}].some((hashes) =>
        Object.entries(hashes).some(
          ([key, value]) =>
            typeof value !== 'string' ||
            value.length === 0 ||
            !Object.hasOwn(current, key) ||
            current[key] !== value,
        ),
      )
    ) {
      // 目标字节不是 post-apply 期望值 → 拒（绝不重复文件 mutation；差异留作者裁决）。
      // 调用方期望只能收紧 committed evidence，不能覆盖它；缺失当前 hash 也不是相等。
      return { status: 'rejected', reason: 'index-repair-refused' };
    }
    if (target.targetKind === 'setting-md') {
      const slug = normalizeSettingMdTargetSlug(target.targetId);
      if (!slug) return { status: 'rejected', reason: 'path-unsafe' };
      const filePath = path.join(input.projectPath, 'settings', `${slug}.md`);
      const indexed = await reindexSettingMd(path.resolve(input.projectPath), filePath);
      return {
        status: 'accepted',
        targetId: input.targetId,
        observation: { kind: 'setting-md', indexed },
      };
    }
    if (target.targetKind === 'asset-cards') {
      await reindexAssetCards(path.resolve(input.projectPath));
      return {
        status: 'accepted',
        targetId: input.targetId,
        observation: { kind: 'asset-cards', mode: 'async-watcher' },
      };
    }
    // creative-field / chapter-candidate / story-decision / overview 无派生索引面。
    return { status: 'rejected', reason: 'index-repair-refused' };
  }

  /**
   * §4 admission 复核 @ effect boundary（锁回调内、逐目标 mutation 前调用）：
   * 锁等待窗内决策过期、native 权威撤销（decision 删除/权限收紧/取消/basisEpoch
   * 漂移/manifest 换版）或 source 变质，都必须在该目标首个 writer 调用前拦截。
   * 三段 fresh 复验——
   * (1) lane 决策行重读 + **fresh now**（apply 头部的 nowMs 是进锁队列前捕获，
   *     不可复用）：still-approved / 未过期 / proposal-manifest 同一性；
   * (2) native 权威纯读复验：与 begin/markLeafDispatching 消费的**同一裁决面**
   *     （adjudicateInTx + checkForLeaf）——零 occurrence 写、零重标记已
   *     dispatching 的 occurrence、不铸造第二批准发行者；
   * (3) staleFindingsOf 复核（source qualification 同函数——refs 冻结提案版本内）。
   * 通过返回 undefined；拦截返回 conflict（reason `*-at-effect`）——可证
   * pre-effect（复核严格先于 writer），走既有 failed-no-effect settle 路径，
   * 绝不 confirmed。多目标部分已应用部分被拦 = 如实 partially_applied（不回滚
   * 已成功 canon）。terminal replay（reused）/ reconciliation-waiting 路径零
   * mutation，不经此闸。
   */
  private async requalifyAdmissionAtEffectBoundary(
    input: AuthorApplyInput,
    proposal: ProposalRow,
    applyParams: ApplyParams,
    scopeId: string,
  ): Promise<TargetEffectResult | undefined> {
    const runtime = this.runtime();
    // (1) lane 决策行 fresh 重读（与 apply 头部 admission 同一查询/同一判定序）。
    const decision = await runtime.adapter.transactionSyncQueued((tx) =>
      tx.getSync<DecisionRow>(
        `SELECT action_key, proposal_id, proposal_version, manifest_hash, payload_hash, decision_id,
                session_id, actor, decision, selected_target_ids_json, granted_at_ms, expires_at_ms
           FROM closure_research_author_decisions WHERE project_path = ? AND action_key = ?`,
        input.projectPath,
        input.actionKey,
      ),
    );
    if (decision === undefined || decision.decision !== 'approved') {
      return {
        kind: 'conflict',
        reason: 'decision-not-approved-at-effect',
        expectedBaseline: null,
        observed: null,
      };
    }
    const boundaryNow = this.internals.now();
    if (decision.expires_at_ms !== null && boundaryNow > decision.expires_at_ms) {
      return {
        kind: 'conflict',
        reason: 'decision-expired-at-effect',
        expectedBaseline: null,
        observed: null,
      };
    }
    if (
      decision.proposal_id !== input.proposalId ||
      decision.proposal_version !== input.proposalVersion ||
      decision.manifest_hash !== proposal.manifest_hash
    ) {
      return {
        kind: 'conflict',
        reason: 'decision-manifest-mismatch-at-effect',
        expectedBaseline: null,
        observed: null,
      };
    }
    // (2) native 权威纯读复验（begin/dispatch 同一裁决面；对话等待窗内的撤销在此拦截）。
    const verdict = await runtime.adapter.transactionSyncQueued((tx) =>
      runtime.authority.adjudicateInTx(
        tx,
        'session',
        scopeId,
        runtime.authority.checkForLeaf({
          actor: this.internals.actor,
          expectedProjectPath: this.internals.projectPath,
          toolId: AUTHOR_APPLY_TOOL_ID,
          manifestRevision: AUTHOR_APPLY_MANIFEST_REVISION,
          payloadHash: canonicalJsonHash(applyParams as unknown as Json),
        }),
      ),
    );
    if (!verdict.ok) {
      return {
        kind: 'conflict',
        reason: `authority-${verdict.code}-at-effect${verdict.detail ? `: ${verdict.detail}` : ''}`,
        expectedBaseline: null,
        observed: null,
      };
    }
    // (3) source qualification fresh 复核（§6 stale 检查同函数）。
    const staleFindings = await this.staleFindingsOf(proposal);
    if (staleFindings.length > 0) {
      return {
        kind: 'conflict',
        reason: `proposal-stale-source-at-effect ${JSON.stringify(staleFindings)}`,
        expectedBaseline: null,
        observed: null,
      };
    }
    return undefined;
  }

  // ── 内部：单目标效果（锁回调内；fresh-read → 精确 equality → 既有 writer）──

  private async applyTargetEffects(
    target: AuthorApplyTarget,
    input: AuthorApplyInput,
    proposal: ProposalRow,
    batchProgress?: AuthorBatchMetaProgress,
  ): Promise<TargetEffectResult> {
    const projectPath = input.projectPath;
    switch (target.targetKind) {
      case 'creative-field':
        return this.applyCreativeField(target, projectPath, input, proposal);
      case 'asset-cards':
        return this.applyAssetCards(target, projectPath, input, proposal);
      case 'setting-md':
        return this.applySettingMd(target, projectPath);
      case 'chapter-candidate':
        return this.applyChapterCandidate(target, projectPath, batchProgress);
      case 'story-decision':
        return this.applyStoryDecision(target, projectPath, input, proposal, batchProgress);
      case 'overview':
        return this.applyOverview(target, projectPath, input, proposal, batchProgress);
      default:
        return {
          kind: 'conflict',
          reason: `unknown-target-kind:${(target as { targetKind: string }).targetKind}`,
          expectedBaseline: null,
          observed: null,
        };
    }
  }

  private loadFreshDoc(
    projectPath: string,
    strictPromiseSource = false,
  ): { ok: true; doc: Record<string, unknown> } | { ok: false; reason: string } {
    if (strictPromiseSource) {
      try {
        return {
          ok: true,
          doc: readPromiseAuthorDocument(projectPath).document as unknown as Record<
            string,
            unknown
          >,
        };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    }
    const doc = loadProject(projectPath);
    if (doc === null) return { ok: false, reason: 'project-read-failed' };
    return { ok: true, doc: doc as unknown as Record<string, unknown> };
  }

  /** creative-field 基线精确 equality（版本 + canonical 值 hash + 独立锁态复核）。 */
  private creativeFieldBaselineCheck(
    target:
      | Extract<AuthorApplyTarget, { targetKind: 'creative-field' }>
      | Extract<AuthorApplyTarget, { targetKind: 'asset-cards' }>,
    doc: Record<string, unknown>,
  ): TargetEffectResult | undefined {
    const observed = observeCreativeFieldBaseline(doc, target.targetId);
    if (observed === undefined) {
      return {
        kind: 'conflict',
        reason: 'field-unmapped',
        expectedBaseline: target.baseline,
        observed: null,
      };
    }
    const mismatched: string[] = [];
    if (observed.fieldVersion !== target.baseline.fieldVersion) {
      mismatched.push(`fieldVersion ${observed.fieldVersion} != ${target.baseline.fieldVersion}`);
    }
    if (observed.valueSha256 !== target.baseline.valueSha256)
      mismatched.push('valueSha256 mismatch');
    if (observed.locked !== target.baseline.locked) {
      mismatched.push(
        `locked ${observed.locked} != ${target.baseline.locked}（锁 toggle 不 bump 版本——独立复核）`,
      );
    }
    if (target.baseline.locked) {
      mismatched.push('baseline locked=true（提案基线即锁定态，拒写）');
    }
    if (mismatched.length > 0) {
      return {
        kind: 'conflict',
        reason: `baseline-conflict: ${mismatched.join('; ')}`,
        expectedBaseline: target.baseline,
        observed,
      };
    }
    return undefined;
  }

  private async applyCreativeField(
    target: Extract<AuthorApplyTarget, { targetKind: 'creative-field' }>,
    projectPath: string,
    input: AuthorApplyInput,
    proposal: ProposalRow,
  ): Promise<TargetEffectResult> {
    const fresh = this.loadFreshDoc(
      projectPath,
      proposal.proposal_kind === PROMISE_AUTHOR_PROPOSAL_KIND,
    );
    if (!fresh.ok) {
      return {
        kind: 'conflict',
        reason: fresh.reason,
        expectedBaseline: target.baseline,
        observed: null,
      };
    }
    const baselineConflict = this.creativeFieldBaselineCheck(target, fresh.doc);
    if (baselineConflict !== undefined) return baselineConflict;
    if (proposal.proposal_kind === PROMISE_AUTHOR_PROPOSAL_KIND) {
      const prepared = preparePromiseAuthorTarget(projectPath, target);
      if (!prepared.ok)
        return {
          kind: 'conflict',
          reason: prepared.reason,
          expectedBaseline: target.baseline,
          observed: null,
        };
      target = prepared.target;
    }
    const result = applyFieldPatchesWithSkipped(projectPath, {
      runId: `research-author:${input.proposalId}:v${input.proposalVersion}`,
      createdAt: new Date(this.internals.now()).toISOString(),
      patches: target.ops.map((op) => ({
        field: target.targetId,
        action: op.action,
        data:
          target.targetId === 'scene_graph' && op.action === 'set'
            ? graphWithAuthorOverrides(op.data)
            : op.data,
        fieldVersion: target.outputFieldVersion,
        generatedBy: proposal.proposal_kind,
      })),
    });
    if (result.skipped.length > 0) {
      // 前置精确 equality 下不可达（防御：writer 侧宽松 skip 不当 CAS 用）。
      return {
        kind: 'conflict',
        reason: `writer-skipped: ${JSON.stringify(result.skipped)}`,
        expectedBaseline: target.baseline,
        observed: null,
      };
    }
    const after = this.loadFreshDoc(
      projectPath,
      proposal.proposal_kind === PROMISE_AUTHOR_PROPOSAL_KIND,
    );
    const observed = after.ok
      ? observeCreativeFieldBaseline(after.doc, target.targetId)
      : undefined;
    const afterMetaVersion = after.ok ? yamlMetaVersionOf(after.doc) : undefined;
    return {
      kind: 'applied',
      writeReceipt: { writer: 'applyFieldPatchesWithSkipped', field: target.targetId },
      postHashes: {
        ...(afterMetaVersion !== undefined ? { yamlMetaVersion: String(afterMetaVersion) } : {}),
        ...(observed !== undefined
          ? { valueSha256: observed.valueSha256, fieldVersion: String(observed.fieldVersion) }
          : {}),
      },
      indexObservation: { kind: 'none' },
    };
  }

  /**
   * MR-6 R6 overview 目标（bounded exact-baseline）：锁内 fresh 读 doc.meta 子集 +
   * meta.version 精确比对 → 仅写声明子集键（mirror project:sync-meta version+1/
   * updated_at 语义）→ saveProject。绝不调 IPC handler（同进程锁重入）；空有效
   * diff = 防御 writer-skipped 冲突（mirror asset-cards）。无派生索引面。
   */
  private async applyOverview(
    target: Extract<AuthorApplyTarget, { targetKind: 'overview' }>,
    projectPath: string,
    input: AuthorApplyInput,
    proposal: ProposalRow,
    batchProgress?: AuthorBatchMetaProgress,
  ): Promise<TargetEffectResult> {
    void input;
    void proposal;
    const fresh = this.loadFreshDoc(projectPath);
    if (!fresh.ok) {
      return {
        kind: 'conflict',
        reason: fresh.reason,
        expectedBaseline: target.baseline,
        observed: null,
      };
    }
    const observed = observeOverviewBaseline(fresh.doc);
    if (observed === undefined) {
      return {
        kind: 'conflict',
        reason: 'overview-meta-missing',
        expectedBaseline: target.baseline,
        observed: null,
      };
    }
    const mismatched: string[] = [];
    const expectedMetaVersion = batchMetaVersion(target.baseline.metaVersion, batchProgress);
    if (observed.metaVersion !== expectedMetaVersion) {
      mismatched.push(`metaVersion ${observed.metaVersion} != ${expectedMetaVersion}`);
    }
    if (observed.subsetSha256 !== target.baseline.subsetSha256)
      mismatched.push('subsetSha256 mismatch');
    if (mismatched.length > 0) {
      return {
        kind: 'conflict',
        reason: `baseline-conflict: overview ${mismatched.join('; ')}`,
        expectedBaseline: target.baseline,
        observed,
      };
    }
    const next = structuredClone(fresh.doc) as Record<string, unknown> & {
      meta: Record<string, unknown>;
    };
    if (next.meta === null || typeof next.meta !== 'object') next.meta = {};
    for (const [key, value] of Object.entries(target.subset)) {
      next.meta[key] = value;
    }
    if (JSON.stringify(next) === JSON.stringify(fresh.doc)) {
      // 前置精确 equality 下不可达（防御：同值声明不当写入用）。
      return {
        kind: 'conflict',
        reason: 'writer-skipped: overview subset is a no-op against the observed baseline',
        expectedBaseline: target.baseline,
        observed: null,
      };
    }
    next.meta.updated_at = new Date(this.internals.now()).toISOString();
    // 版本递增 = writer 事实（mirror sync-meta version+1）；outputMetaVersion 仅入回执
    // metadata（producer 声明，不供 CAS——mirror outputFieldVersion 分离语义）。
    next.meta.version = observed.metaVersion + 1;
    saveProject(projectPath, next as unknown as Parameters<typeof saveProject>[1]);
    const after = this.loadFreshDoc(projectPath);
    const afterObserved = after.ok ? observeOverviewBaseline(after.doc) : undefined;
    return {
      kind: 'applied',
      writeReceipt: {
        writer: 'meta-subset+saveProject',
        kind: 'overview',
        bounded: true,
        keys: Object.keys(target.subset),
        outputMetaVersion: target.outputMetaVersion,
      },
      postHashes: {
        ...(afterObserved !== undefined
          ? {
              subsetSha256: afterObserved.subsetSha256,
              metaVersion: String(afterObserved.metaVersion),
            }
          : {}),
      },
      indexObservation: { kind: 'none' },
    };
  }

  private async applyAssetCards(
    target: Extract<AuthorApplyTarget, { targetKind: 'asset-cards' }>,
    projectPath: string,
    input: AuthorApplyInput,
    proposal: ProposalRow,
  ): Promise<TargetEffectResult> {
    const fresh = this.loadFreshDoc(projectPath);
    if (!fresh.ok) {
      return {
        kind: 'conflict',
        reason: fresh.reason,
        expectedBaseline: target.baseline,
        observed: null,
      };
    }
    const baselineConflict = this.creativeFieldBaselineCheck(target, fresh.doc);
    if (baselineConflict !== undefined) return baselineConflict;
    // bounded ID-aware 投影预演：schema 校验当前卡 → 重复 add 预拒 → 投影 → 再校验。
    const currentRaw = fresh.doc.asset_cards ?? [];
    const currentParse = assetCardsSchema.safeParse(currentRaw);
    if (!currentParse.success) {
      return {
        kind: 'conflict',
        reason: `asset-cards-schema-invalid: ${currentParse.error.message}`,
        expectedBaseline: target.baseline,
        observed: null,
      };
    }
    const current = currentParse.data as AssetCard[];
    for (const op of target.ops) {
      if (op.op === 'add_card' && current.some((c) => c.id === op.card.id)) {
        return {
          kind: 'conflict',
          reason: `duplicate-add-card: ${op.card.id}`,
          expectedBaseline: target.baseline,
          observed: null,
        };
      }
    }
    const projected = applyAssetCardActions(current, [...target.ops] as AssetCardAction[]);
    const projectedParse = assetCardsSchema.safeParse(projected);
    if (!projectedParse.success) {
      return {
        kind: 'conflict',
        reason: `asset-cards-projection-invalid: ${projectedParse.error.message}`,
        expectedBaseline: target.baseline,
        observed: null,
      };
    }
    // 投影 full-array set 走 creative-field 同通道（保 bounded ID 语义 + 保留无关卡；
    // 绝不 generic merge）。
    const setTarget: Extract<AuthorApplyTarget, { targetKind: 'creative-field' }> = {
      targetKind: 'creative-field',
      targetId: 'asset_cards',
      ops: [{ action: 'set', data: projected }],
      outputFieldVersion: target.outputFieldVersion,
      baseline: {
        fieldVersion: target.baseline.fieldVersion,
        valueSha256: target.baseline.valueSha256,
        locked: target.baseline.locked,
        schemaVersion: 1,
      },
    };
    const applied = await this.applyCreativeField(setTarget, projectPath, input, proposal);
    if (applied.kind !== 'applied') return applied;
    return {
      kind: 'applied',
      writeReceipt: { ...applied.writeReceipt, writer: 'applyAssetCardActions+set', bounded: true },
      postHashes: applied.postHashes,
      // 索引真相：asset watcher 异步派生，无逐目标 ACK（观察≠成功；§6）。
      indexObservation: { kind: 'asset-cards', mode: 'async-watcher' },
    };
  }

  private settingMdBaselineCheck(
    target: Extract<AuthorApplyTarget, { targetKind: 'setting-md' }>,
    projectPath: string,
  ): TargetEffectResult | undefined {
    const slug = normalizeSettingMdTargetSlug(target.targetId);
    if (!slug) {
      return {
        kind: 'conflict',
        reason: 'path-unsafe',
        expectedBaseline: target.baseline,
        observed: null,
      };
    }
    const filePath = path.join(projectPath, 'settings', `${slug}.md`);
    assertWithinProject(projectPath, filePath);
    const exists = existsSync(filePath);
    if (target.baseline.absent !== !exists) {
      return {
        kind: 'conflict',
        reason: `baseline-conflict: mdAbsent ${target.baseline.absent} != ${!exists}`,
        expectedBaseline: target.baseline,
        observed: { absent: !exists },
      };
    }
    if (!target.baseline.absent) {
      const bytes = readFileSync(filePath);
      if (
        target.baseline.byteSha256 !== undefined &&
        createHash('sha256').update(bytes).digest('hex') !== target.baseline.byteSha256
      ) {
        return {
          kind: 'conflict',
          reason: 'baseline-conflict: file bytes mismatch',
          expectedBaseline: target.baseline,
          observed: null,
        };
      }
      const text = decodeFileToUtf8(bytes);
      const fileSha256 = sha256Hex(text);
      if (fileSha256 !== target.baseline.fileSha256) {
        return {
          kind: 'conflict',
          reason: 'baseline-conflict: fileSha256 mismatch',
          expectedBaseline: target.baseline,
          observed: { fileSha256 },
        };
      }
    }
    return undefined;
  }

  private async applySettingMd(
    target: Extract<AuthorApplyTarget, { targetKind: 'setting-md' }>,
    projectPath: string,
  ): Promise<TargetEffectResult> {
    const conflict = this.settingMdBaselineCheck(target, projectPath);
    if (conflict) return conflict;
    const slug = normalizeSettingMdTargetSlug(target.targetId)!;
    const filePath = path.join(projectPath, 'settings', `${slug}.md`);
    const applySettingMd = getPiDurableHostPorts().settingMdApply?.applyAndPersistSettingMd;
    if (typeof applySettingMd !== 'function')
      throw new Error(
        'core-port-unregistered:piDurableHostPorts.settingMdApply.applyAndPersistSettingMd',
      );
    const result = (await applySettingMd(path.resolve(projectPath), slug, target.ops)) as
      | { ok: true; filePath: string; appliedCount: number; indexed: boolean }
      | { ok: false; reason: string };
    if (!result.ok) {
      // writer 在写盘前拒绝（读/apply 失败）→ 零文件效果。
      return {
        kind: 'conflict',
        reason: `setting-md-writer-refused: ${result.reason}`,
        expectedBaseline: target.baseline,
        observed: null,
      };
    }
    const afterText = decodeFileToUtf8(readFileSync(filePath));
    return {
      kind: 'applied',
      writeReceipt: {
        writer: 'applyAndPersistSettingMd',
        appliedCount: result.appliedCount,
        filePath: result.filePath,
      },
      postHashes: { fileSha256: sha256Hex(afterText) },
      // indexed 布林单独如实记录（false ≠ 回滚 ≠ 必不可检索：unregistered|hash-skip|collision）。
      indexObservation: { kind: 'setting-md', indexed: result.indexed },
    };
  }

  private async applyChapterCandidate(
    target: Extract<AuthorApplyTarget, { targetKind: 'chapter-candidate' }>,
    projectPath: string,
    batchProgress?: AuthorBatchMetaProgress,
  ): Promise<TargetEffectResult> {
    const fresh = this.loadFreshDoc(projectPath);
    if (!fresh.ok) {
      return {
        kind: 'conflict',
        reason: fresh.reason,
        expectedBaseline: target.baseline,
        observed: null,
      };
    }
    const metaVersion = (fresh.doc.meta as Record<string, unknown> | undefined)?.version;
    const expectedMetaVersion = batchMetaVersion(target.baseline.yamlMetaVersion, batchProgress);
    if (typeof metaVersion !== 'number' || metaVersion !== expectedMetaVersion) {
      return {
        kind: 'conflict',
        reason: `baseline-conflict: yamlMetaVersion ${String(metaVersion)} != ${expectedMetaVersion}`,
        expectedBaseline: target.baseline,
        observed: { yamlMetaVersion: metaVersion ?? null },
      };
    }
    const mdRelative = chapterMdPathOf(fresh.doc, target.targetId);
    if (mdRelative === undefined) {
      return {
        kind: 'conflict',
        reason: 'chapter-or-section-missing',
        expectedBaseline: target.baseline,
        observed: null,
      };
    }
    const mdPath = path.join(projectPath, mdRelative);
    const mdExists = existsSync(mdPath);
    if (target.baseline.mdAbsent !== !mdExists) {
      return {
        kind: 'conflict',
        reason: `baseline-conflict: mdAbsent ${target.baseline.mdAbsent} != ${!mdExists}`,
        expectedBaseline: target.baseline,
        observed: { mdAbsent: !mdExists },
      };
    }
    if (!target.baseline.mdAbsent) {
      const mdSha = sha256Hex(decodeFileToUtf8(readFileSync(mdPath)));
      if (mdSha !== target.baseline.mdFileSha256) {
        return {
          kind: 'conflict',
          reason: 'baseline-conflict: mdFileSha256 mismatch',
          expectedBaseline: target.baseline,
          observed: { mdFileSha256: mdSha },
        };
      }
    }
    // 既有 writer（MD + project.yaml 多文件；story_decisions append 非幂等——由
    // occurrence replay + 精确 baseline 双闸保护，unknown 后零重放）。跨文件不承诺原子。
    acceptChapterCandidate(
      projectPath,
      target.targetId,
      target.runId,
      target.candidate,
      target.storyDecisions !== undefined && target.storyDecisions.length > 0
        ? [...target.storyDecisions]
        : undefined,
    );
    const after = this.loadFreshDoc(projectPath);
    const afterMeta = after.ok
      ? (after.doc.meta as Record<string, unknown> | undefined)?.version
      : undefined;
    const afterDecisions = after.ok ? this.decisionsOf(after.doc) : undefined;
    const afterMdSha = existsSync(mdPath)
      ? sha256Hex(decodeFileToUtf8(readFileSync(mdPath)))
      : undefined;
    return {
      kind: 'applied',
      writeReceipt: { writer: 'acceptChapterCandidate', mdPath: mdRelative },
      postHashes: {
        ...(afterMdSha !== undefined ? { mdFileSha256: afterMdSha } : {}),
        ...(typeof afterMeta === 'number' ? { yamlMetaVersion: String(afterMeta) } : {}),
        ...(afterDecisions !== undefined ? { decisionsSha256: afterDecisions } : {}),
      },
      indexObservation: { kind: 'none' },
    };
  }

  private async applyStoryDecision(
    target: Extract<AuthorApplyTarget, { targetKind: 'story-decision' }>,
    projectPath: string,
    input: AuthorApplyInput,
    proposal: ProposalRow,
    batchProgress?: AuthorBatchMetaProgress,
  ): Promise<TargetEffectResult> {
    const fresh = this.loadFreshDoc(projectPath);
    if (!fresh.ok) {
      return {
        kind: 'conflict',
        reason: fresh.reason,
        expectedBaseline: target.baseline,
        observed: null,
      };
    }
    const metaVersion = (fresh.doc.meta as Record<string, unknown> | undefined)?.version;
    const expectedMetaVersion = batchMetaVersion(target.baseline.yamlMetaVersion, batchProgress);
    if (typeof metaVersion !== 'number' || metaVersion !== expectedMetaVersion) {
      return {
        kind: 'conflict',
        reason: `baseline-conflict: yamlMetaVersion ${String(metaVersion)} != ${expectedMetaVersion}`,
        expectedBaseline: target.baseline,
        observed: { yamlMetaVersion: metaVersion ?? null },
      };
    }
    const decisionsSha = this.decisionsOf(fresh.doc);
    if (decisionsSha !== target.baseline.decisionsSha256) {
      return {
        kind: 'conflict',
        reason: 'baseline-conflict: decisionsSha256 mismatch',
        expectedBaseline: target.baseline,
        observed: { decisionsSha256: decisionsSha },
      };
    }
    // 既有 story_decisions 分支（actions 重放守卫：assertTransition/id 唯一/force 保护）。
    const result = applyFieldPatchesWithSkipped(projectPath, {
      runId: `research-author:${input.proposalId}:v${input.proposalVersion}`,
      createdAt: new Date(this.internals.now()).toISOString(),
      patches: [
        {
          field: 'story_decisions',
          action: 'set',
          data: { actions: [...target.ops] },
          fieldVersion: 0,
          generatedBy: proposal.proposal_kind,
        },
      ],
    });
    if (result.skipped.length > 0) {
      return {
        kind: 'conflict',
        reason: `writer-skipped: ${JSON.stringify(result.skipped)}`,
        expectedBaseline: target.baseline,
        observed: null,
      };
    }
    const after = this.loadFreshDoc(projectPath);
    const afterMeta = after.ok
      ? (after.doc.meta as Record<string, unknown> | undefined)?.version
      : undefined;
    const afterDecisions = after.ok ? this.decisionsOf(after.doc) : undefined;
    return {
      kind: 'applied',
      writeReceipt: { writer: 'applyFieldPatchesWithSkipped:story_decisions' },
      postHashes: {
        ...(afterDecisions !== undefined ? { decisionsSha256: afterDecisions } : {}),
        ...(typeof afterMeta === 'number' ? { yamlMetaVersion: String(afterMeta) } : {}),
      },
      indexObservation: { kind: 'none' },
    };
  }

  // ── 内部：观察辅助 ──

  private decisionsOf(doc: Record<string, unknown>): string {
    const decisions = (doc.novel as Record<string, unknown> | undefined)?.story_decisions ?? null;
    return canonicalJsonHash(decisions as unknown as Json);
  }

  /** 当前目标字节 hash 如实读回（waiting 披露用；不据此下效果结论）。 */
  private currentBytesOf(
    target: AuthorApplyTarget,
    projectPath: string,
  ): Record<string, string | undefined> {
    try {
      const doc = loadProject(projectPath) as unknown as Record<string, unknown> | null;
      if (doc === null) return {};
      switch (target.targetKind) {
        case 'creative-field':
        case 'asset-cards': {
          const observed = observeCreativeFieldBaseline(doc, target.targetId);
          const metaVersion = yamlMetaVersionOf(doc);
          return observed === undefined
            ? {}
            : {
                valueSha256: observed.valueSha256,
                fieldVersion: String(observed.fieldVersion),
                ...(metaVersion === undefined ? {} : { yamlMetaVersion: String(metaVersion) }),
              };
        }
        case 'setting-md': {
          const slug = normalizeSettingMdTargetSlug(target.targetId);
          if (!slug) return { fileSha256: undefined };
          const filePath = path.join(projectPath, 'settings', `${slug}.md`);
          return existsSync(filePath)
            ? { fileSha256: sha256Hex(decodeFileToUtf8(readFileSync(filePath))) }
            : { fileSha256: undefined };
        }
        case 'chapter-candidate': {
          const mdRelative = chapterMdPathOf(doc, target.targetId);
          const meta = (doc.meta as Record<string, unknown> | undefined)?.version;
          return {
            ...(mdRelative !== undefined && existsSync(path.join(projectPath, mdRelative))
              ? {
                  mdFileSha256: sha256Hex(
                    decodeFileToUtf8(readFileSync(path.join(projectPath, mdRelative))),
                  ),
                }
              : { mdFileSha256: undefined }),
            ...(typeof meta === 'number' ? { yamlMetaVersion: String(meta) } : {}),
          };
        }
        case 'story-decision': {
          const meta = (doc.meta as Record<string, unknown> | undefined)?.version;
          return {
            decisionsSha256: this.decisionsOf(doc),
            ...(typeof meta === 'number' ? { yamlMetaVersion: String(meta) } : {}),
          };
        }
        case 'overview': {
          const observedOverview = observeOverviewBaseline(doc);
          return observedOverview === undefined
            ? {}
            : {
                subsetSha256: observedOverview.subsetSha256,
                metaVersion: String(observedOverview.metaVersion),
              };
        }
        default:
          return {};
      }
    } catch {
      return {};
    }
  }

  private async waitingOutcome(
    target: AuthorApplyTarget,
    occurrenceKey: string,
    status: 'prepared' | 'dispatching' | 'unknown',
  ): Promise<AuthorApplyTargetOutcome> {
    return {
      targetId: target.targetId,
      status: 'reconciliation-waiting',
      occurrenceKey,
      occurrenceStatus: status,
      currentBytes: this.currentBytesOf(target, this.internals.projectPath),
      note:
        'occurrence in reconciliation waiting: zero new effects, no automatic unknown release; ' +
        'matching desired bytes cannot prove which occurrence wrote them, baseline bytes cannot prove nothing happened',
    };
  }

  private async receiptsOf(
    projectPath: string,
    proposalId: string,
  ): Promise<
    {
      occurrenceKey: string;
      targetId: string;
      proposalId: string;
      proposalVersion: number;
      actionKeyHash: string;
      status: 'applied' | 'rejected-conflict' | 'reconciliation-waiting';
      occurrenceStatus: string;
      outcome?: AuthorApplyTargetOutcome;
    }[]
  > {
    const runtime = this.runtime();
    const prefix = `author-apply:${sha256Hex(projectPath).slice(0, 8)}:${proposalId}:`;
    const rows = await runtime.adapter.transactionSyncQueued((tx) =>
      tx.allSync<OccurrenceProjection>(
        `SELECT occurrence_key, status, evidence_json, result_json FROM closure_pi_occurrences
          WHERE origin = ? AND occurrence_key LIKE ?`,
        AUTHOR_APPLY_ORIGIN,
        `${prefix}%`,
      ),
    );
    const receipts = [];
    for (const row of rows) {
      if (!occurrenceKeyInProject(row.occurrence_key, projectPath)) continue;
      const segments = row.occurrence_key.split(':');
      if (segments.length < 6) continue;
      const versionMatch = /^v([1-9][0-9]*)$/.exec(segments[3] ?? '');
      if (versionMatch === null) continue;
      const targetId = targetIdOfOccurrenceKey(row.occurrence_key);
      if (targetId === undefined) continue;
      // result_json 为 NULL 的行 = 非终态（prepared/dispatching/unknown——恢复路径
      // 核心行）。不能用 `?? 'null'` 哨兵：JSON.parse('null') 合法返回 null 而非
      // 触发 parseJson fallback，下游 `outcome !== undefined` 守卫对 null 失效。
      // 显式映射 NULL → undefined，非终态回执不带 outcome（§2.4 waiting 形态）。
      const outcome =
        row.result_json === null
          ? undefined
          : parseJson<AuthorApplyTargetOutcome | undefined>(row.result_json, undefined);
      const projected: 'applied' | 'rejected-conflict' | 'reconciliation-waiting' =
        row.status === 'confirmed'
          ? 'applied'
          : row.status === 'failed-no-effect'
            ? 'rejected-conflict'
            : 'reconciliation-waiting';
      receipts.push({
        occurrenceKey: row.occurrence_key,
        targetId,
        proposalId,
        proposalVersion: Number(versionMatch[1]),
        actionKeyHash: segments[4] ?? '',
        status: projected,
        occurrenceStatus: row.status,
        ...(outcome !== undefined && outcome.status === projected ? { outcome } : {}),
      });
    }
    return receipts;
  }

  /** §6 stale 检查：report refs（更高 report 版本）+ source refs（披露/观察更新）。 */
  private async staleFindingsOf(proposal: ProposalRow): Promise<StaleSourceFinding[]> {
    const sourceRefs = parseJson<
      {
        kind: string;
        activityId?: string;
        reportVersionRef?: string;
        sourceKey?: string;
        revision?: string;
      }[]
    >(proposal.source_refs_json, []);
    if (sourceRefs.length === 0) return [];
    const runtime = this.runtime();
    const findings: StaleSourceFinding[] = [];
    const nativeRefs = parseJson<NativeAuthorToolSourceRef[]>(proposal.source_refs_json, []).filter(
      (ref) => ref.kind === 'native-tool',
    );
    for (const source of nativeRefs) {
      try {
        await runtime.adapter.transactionSyncQueued((tx) => {
          if (!this.internals.qualifyNativeToolSource || !source.publicationVersion)
            throw new Error('native-author-publication-proof-unavailable');
          const published = tx.getSync<ProposalRow>(
            'SELECT * FROM closure_research_author_proposals WHERE project_path = ? AND proposal_id = ? AND version = ?',
            this.internals.projectPath,
            proposal.proposal_id,
            source.publicationVersion,
          );
          if (!published) throw new Error('native-author-publication-version-unavailable');
          const payload = JSON.parse(published.payload_json) as AuthorProposalPayload;
          const publishedRefs = JSON.parse(
            published.source_refs_json,
          ) as NativeAuthorToolSourceRef[];
          if (
            manifestHashOf({
              ...payload,
              proposalId: published.proposal_id,
              version: published.version,
              sourceRefs: publishedRefs,
              targets: JSON.parse(published.targets_json),
            }) !== published.manifest_hash ||
            !publishedRefs.some(
              (ref) =>
                canonicalJsonHash(ref as unknown as Json) ===
                canonicalJsonHash(source as unknown as Json),
            )
          )
            throw new Error('native-author-publication-manifest-corrupt');
          this.internals.qualifyNativeToolSource(tx, source, {
            proposalId: proposal.proposal_id,
            version: published.version,
            manifestHash: published.manifest_hash,
          });
        });
      } catch (error) {
        findings.push({
          ref: nativeToolOccurrenceKey(source),
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const activityIds = [
      ...new Set(
        sourceRefs.map((r) => r.activityId).filter((id): id is string => id !== undefined),
      ),
    ];
    for (const activityId of activityIds) {
      const hasReportRef = sourceRefs.some(
        (r) => r.kind === 'report' && r.activityId === activityId,
      );
      const hasSourceRef = sourceRefs.some(
        (r) => r.kind === 'source' && r.activityId === activityId,
      );
      if (!hasReportRef && !hasSourceRef) continue;
      const rows = await runtime.adapter.transactionSyncQueued((tx) => {
        const reportIds = hasReportRef
          ? tx.allSync(
              `SELECT report_id FROM closure_research_report_manifests WHERE activity_id = ?`,
              activityId,
            )
          : [];
        const pinned = hasSourceRef
          ? tx.allSync(
              `SELECT source_key, newer_revision FROM closure_research_domain_pinned_inputs WHERE activity_id = ?`,
              activityId,
            )
          : [];
        const versionRefs = hasSourceRef
          ? tx.allSync(
              `SELECT ref_key, ref_revision FROM closure_research_domain_version_refs
                WHERE activity_id = ? AND ref_kind = 'source'`,
              activityId,
            )
          : [];
        return { reportIds, pinned, versionRefs };
      });
      const maxReportVersion = (rows.reportIds as { report_id: string }[])
        .map((r) => reportVersionNumberOf(r.report_id))
        .filter((n): n is number => n !== undefined)
        .reduce<number | undefined>(
          (max, n) => (max === undefined || n > max ? n : max),
          undefined,
        );
      const pinnedNewerByKey = new Map(
        (rows.pinned as { source_key: string; newer_revision: string | null }[])
          .filter((r) => r.newer_revision !== null)
          .map((r) => [r.source_key, r.newer_revision as string]),
      );
      const maxCounterByKey = new Map<string, number>();
      for (const ref of rows.versionRefs as { ref_key: string; ref_revision: string }[]) {
        const m = /^r([1-9][0-9]*)-[0-9a-f]{8}$/.exec(ref.ref_revision);
        if (m === null) continue;
        const counter = Number(m[1]);
        const prev = maxCounterByKey.get(ref.ref_key);
        if (prev === undefined || counter > prev) maxCounterByKey.set(ref.ref_key, counter);
      }
      for (const ref of sourceRefs) {
        if (ref.activityId !== activityId) continue;
        if (ref.kind === 'report' && ref.reportVersionRef !== undefined) {
          findings.push(
            ...reportRefStaleFindings(
              {
                kind: 'report',
                activityId,
                reportId: ref.reportVersionRef,
                reportVersionRef: ref.reportVersionRef,
                manifestInputSnapshotHash: '',
              },
              maxReportVersion,
            ),
          );
        } else if (
          ref.kind === 'source' &&
          ref.sourceKey !== undefined &&
          ref.revision !== undefined
        ) {
          findings.push(
            ...sourceRefStaleFindings(
              { kind: 'source', activityId, sourceKey: ref.sourceKey, revision: ref.revision },
              pinnedNewerByKey.get(ref.sourceKey),
              maxCounterByKey.get(ref.sourceKey),
            ),
          );
        }
      }
    }
    return findings;
  }
}
