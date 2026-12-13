import {
  actorAgendaClockSchema,
  applyCustomTableMutation,
  causalRippleSchema,
  checkLockedCardMutation,
  factionWorldClockSchema,
  isAssetCardLocked,
  resolveAssetCardLockScope,
  worldSimAtlasOverlaySchema,
  worldSimAuditLogSchema,
  worldSimEdgeSchema,
  worldSimPatchSchema,
  type ActorAgendaClock,
  type AssetCard,
  type CardSchemaSpec,
  type CausalRipple,
  type FactionWorldClock,
  type WorldGuardrails,
  type WorldSimAtlasOverlay,
  type WorldSimAuditLog,
  type WorldSimAuditVerdict,
  type WorldSimAutonomyMode,
  type WorldSimEdge,
  type WorldSimPatch,
} from '@closure/shared-contracts';
import type {
  ActorIsolatedWorldView,
  AuditableActorAgendaUpdate,
  AuditableActorSimEdge,
  AuditableActorSimPatch,
} from './actorAgendaDriver';
import type {
  ProposedCustomTableMutation,
  WorldSimCustomTableSnapshot,
} from './factionClockDriver';

// 自动审核器：AuthorLock、CognitionGraph 认知隔离、系统表 AST 不变量与护栏校验，局部剔除不阻断。

export interface ProposedCardMutationAttempt {
  mutationId: string;
  cardId: string;
  patch: Record<string, unknown>;
  reason?: string;
}

export interface AuditableRippleCandidate {
  ripple: CausalRipple;
  sourceActorId?: string;
  evidenceFactIds?: readonly string[];
}

export interface WorldSimTickProposal {
  projectId: string;
  simTickId: string;
  autonomyMode: WorldSimAutonomyMode;
  asOfEpisodeId?: string;
  actorClockUpdates: AuditableActorAgendaUpdate[];
  factionClockUpdates: FactionWorldClock[];
  /** 含来源棋手与认知证据溯源的补丁候选（人物驱动产出的补丁）。 */
  actorPatches: AuditableActorSimPatch[];
  /** 宏观时钟或涟漪抵达产出的系统性暗流补丁。 */
  systemPatches: WorldSimPatch[];
  ripples: AuditableRippleCandidate[];
  edges: AuditableActorSimEdge[];
  atlasOverlays: WorldSimAtlasOverlay[];
  customTableMutations: ProposedCustomTableMutation[];
  /** 可选对设定卡的修改尝试（正常 V2 流程应为空，若上游/LLM 越权提出，Step 1 必硬拦截）。 */
  cardMutationAttempts?: ProposedCardMutationAttempt[];
}

export interface WorldSimLlmAuditInput {
  projectId: string;
  simTickId: string;
  autonomyMode: WorldSimAutonomyMode;
  asOfEpisodeId?: string;
  proposalSummary: {
    actorClocks: Array<{ clockId: string; actorId: string; summary: string }>;
    factionClocks: Array<{
      clockId: string;
      title: string;
      segmentsFilled: number;
      segmentsTotal: number;
    }>;
    patches: Array<{
      simPatchId: string;
      subjectId: string;
      axis: string;
      fieldKey: string;
      summary?: string;
    }>;
    edges: Array<{
      simEdgeId: string;
      fromActorId: string;
      toActorId: string;
      track: string;
      relationType: string;
      summary: string;
    }>;
    ripples: Array<{
      rippleId: string;
      originEventSummary: string;
      channelKind: string;
      status: string;
    }>;
  };
  worldConstitution?: readonly string[];
  outlineSummary?: string;
  cognitionWhitelistSummary: string;
}

export interface WorldSimLlmAuditOutput {
  verdict: 'pass' | 'partial_block' | 'warn';
  blockedItems?: Array<{
    itemKind: WorldSimAuditLog['itemKind'];
    itemRefId: string;
    ruleCode?: string;
    message: string;
  }>;
  warnings?: Array<{
    itemKind: WorldSimAuditLog['itemKind'];
    itemRefId: string;
    message: string;
  }>;
  note?: string;
}

export interface AuditWorldSimProposalInput {
  proposal: WorldSimTickProposal;
  assetCards: readonly AssetCard[];
  cardSchema?: CardSchemaSpec | null;
  isolatedViewsByActor: Readonly<Record<string, ActorIsolatedWorldView>>;
  previousFactionClocks?: readonly FactionWorldClock[];
  customTables?: readonly WorldSimCustomTableSnapshot[];
  worldConstitution?: readonly string[];
  worldGuardrails?: WorldGuardrails | null;
  outlineSummary?: string;
  /** 是否有 LLM 生成的策略项（仅在 true 且提供 semanticAuditor 时触发轻量语义审核）。 */
  hasLlmGeneratedProposals?: boolean;
  semanticAuditor?: (input: WorldSimLlmAuditInput) => Promise<WorldSimLlmAuditOutput | null>;
  nowIso?: () => string;
  createId?: (prefix: string) => string;
}

export interface AcceptedWorldSimProposal {
  actorClocks: ActorAgendaClock[];
  factionClocks: FactionWorldClock[];
  patches: WorldSimPatch[];
  ripples: CausalRipple[];
  edges: WorldSimEdge[];
  atlasOverlays: WorldSimAtlasOverlay[];
  customTableMutations: ProposedCustomTableMutation[];
}

export interface WorldSimAuditResult {
  accepted: AcceptedWorldSimProposal;
  auditLogs: WorldSimAuditLog[];
  blockedLogs: WorldSimAuditLog[];
  gentleReminders: string[];
  summary: {
    passedCount: number;
    blockedCount: number;
    warningCount: number;
    note?: string;
  };
}

const LETHAL_PATCH_FIELD_PATTERN =
  /(?:^|\/)(?:alive|is_alive|vital|life_status|mortality|status|hp)$/i;
const LETHAL_VALUE_PATTERN =
  /(?:^|[\s,:])(?:dead|deceased|killed|死亡|身死|陨落|阵亡|毙命)(?:$|[\s,.!！。])/i;

function fieldKeyToNestedPatch(fieldKey: string, value: unknown): Record<string, unknown> {
  const clean = fieldKey.replace(/^\/+/, '').trim();
  if (!clean) return { _unknown: value ?? '__sim__' };
  const segments = clean
    .split(/[/.]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return { _unknown: value ?? '__sim__' };

  const root: Record<string, unknown> = {};
  let cursor = root;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (i === segments.length - 1) {
      cursor[seg] = value !== undefined ? value : '__sim__';
    } else {
      const next: Record<string, unknown> = {};
      cursor[seg] = next;
      cursor = next;
    }
  }
  return root;
}

function checkCognitionLeak(
  actorId: string | undefined,
  evidenceFactIds: readonly string[] | undefined,
  textToInspect: string | undefined,
  isolatedViewsByActor: Readonly<Record<string, ActorIsolatedWorldView>>,
): { violated: boolean; reason?: string } {
  if (!actorId) return { violated: false };
  const view = isolatedViewsByActor[actorId];
  if (!view) return { violated: false };

  const allowedSet = new Set(view.allowedEvidenceFactIds);
  for (const r of view.conflictRumors ?? []) if (r.rumorId) allowedSet.add(r.rumorId);
  const prunedIdSet = new Set(view.prunedSecretFactIds);

  for (const factId of evidenceFactIds ?? []) {
    if (prunedIdSet.has(factId) || !allowedSet.has(factId)) {
      return {
        violated: true,
        reason: `角色「${view.actorName}」(${actorId})越权引用了其认知盲区/未抵达情报「${factId}」`,
      };
    }
  }

  if (textToInspect && view.prunedSecretTokens.length > 0) {
    for (const token of view.prunedSecretTokens) {
      const minLen = /[\u4e00-\u9fff]/.test(token) ? 3 : 4;
      if (token.length >= minLen && textToInspect.includes(token)) {
        return {
          violated: true,
          reason: `角色「${view.actorName}」(${actorId})行动内容泄露了未暴露机密片段`,
        };
      }
    }
  }

  return { violated: false };
}

function isUnauthorizedLethalPatch(
  patch: WorldSimPatch,
  autonomyMode: WorldSimAutonomyMode,
): boolean {
  if (autonomyMode !== 'undercurrent_auto') return false;
  if (!LETHAL_PATCH_FIELD_PATTERN.test(patch.fieldKey)) return false;
  if (
    patch.fieldKey.toLowerCase().endsWith('/hp') &&
    typeof patch.value === 'number' &&
    patch.value <= 0
  ) {
    return true;
  }
  if (patch.fieldKey.toLowerCase().endsWith('/alive') && patch.value === false) {
    return true;
  }
  const serialized =
    typeof patch.value === 'string' ? patch.value : JSON.stringify(patch.value ?? '');
  if (LETHAL_VALUE_PATTERN.test(serialized)) {
    return true;
  }
  if (patch.summary && LETHAL_VALUE_PATTERN.test(patch.summary)) {
    return true;
  }
  return false;
}

/**
 * Step 1 自动审核入口（纯代码硬闸 + 可选轻量语义审核，局部剔除不阻断）。
 */
export async function auditWorldSimProposal(
  input: AuditWorldSimProposalInput,
): Promise<WorldSimAuditResult> {
  const { proposal } = input;
  const nowIso = input.nowIso ?? (() => new Date().toISOString());
  const timestamp = nowIso();
  let seq = 0;
  const createId =
    input.createId ?? ((prefix: string) => `${prefix}_${proposal.simTickId}_${++seq}`);

  const cardById = new Map(input.assetCards.map((c) => [c.id, c]));
  const prevFactionById = new Map((input.previousFactionClocks ?? []).map((c) => [c.clockId, c]));
  const workingTables = new Map<
    string,
    { def: WorldSimCustomTableSnapshot['def']; rows: WorldSimCustomTableSnapshot['rows'] }
  >();
  for (const tbl of input.customTables ?? []) {
    workingTables.set(tbl.tableId, {
      def: structuredClone(tbl.def),
      rows: structuredClone(tbl.rows),
    });
  }

  const auditLogs: WorldSimAuditLog[] = [];
  const blockedLogs: WorldSimAuditLog[] = [];
  const gentleReminders: string[] = [];

  const pushLog = (
    itemKind: WorldSimAuditLog['itemKind'],
    itemRefId: string,
    verdict: WorldSimAuditVerdict,
    ruleCode: string,
    message: string,
  ) => {
    const entry = worldSimAuditLogSchema.parse({
      auditLogId: createId('audit'),
      projectId: proposal.projectId,
      simTickId: proposal.simTickId,
      itemKind,
      itemRefId,
      verdict,
      ruleCode,
      message,
      createdAt: timestamp,
    });
    auditLogs.push(entry);
    if (verdict.startsWith('blocked_')) {
      blockedLogs.push(entry);
      gentleReminders.push(`已自动跳过冲突项：${message}（其余安全暗流已正常落盘）`);
    }
  };

  // 0. 拦截任何直接改写锁定设定卡的越权尝试
  for (const attempt of proposal.cardMutationAttempts ?? []) {
    const card = cardById.get(attempt.cardId);
    if (!card) {
      pushLog(
        'actor_agenda',
        attempt.mutationId,
        'blocked_conflict',
        'CARD_NOT_FOUND',
        `设定卡「${attempt.cardId}」不存在，拒绝越权写卡`,
      );
      continue;
    }
    const lockCheck = checkLockedCardMutation(card, attempt.patch, 'agent_tool', {
      cardSchema: input.cardSchema,
    });
    if (lockCheck.blocked) {
      pushLog(
        'actor_agenda',
        attempt.mutationId,
        'blocked_author_lock',
        'AUTHOR_LOCK_PROTECTED',
        lockCheck.reason ?? `设定卡「${card.name}」受作者锁保护，已禁止覆写`,
      );
    } else {
      // V2 铁律：后台时钟永不直接改写设定卡，统一拦截
      pushLog(
        'actor_agenda',
        attempt.mutationId,
        'blocked_author_lock',
        'WORLD_SIM_CARD_READONLY',
        `世界模拟 V2 严禁后台直接覆写设定卡「${card.name}」，请仅写入暗流时钟层`,
      );
    }
  }

  // 1. 审核活棋手时钟更新
  const acceptedActorClocks: ActorAgendaClock[] = [];
  for (const upd of proposal.actorClockUpdates) {
    const parsed = actorAgendaClockSchema.safeParse(upd.clock);
    if (!parsed.success) {
      pushLog(
        'actor_agenda',
        upd.clock?.clockId || upd.actorId,
        'blocked_conflict',
        'SCHEMA_VALIDATION_FAILED',
        `活棋手时钟结构校验未通过：${parsed.error.issues[0]?.message ?? '格式错误'}`,
      );
      continue;
    }
    const clock = parsed.data;

    // 检查作者延后/忽略覆盖位
    if (
      upd.previousOverride === 'ignored' ||
      (upd.previousOverride === 'deferred' &&
        upd.previousDeferredUntilEpisodeId !== proposal.asOfEpisodeId)
    ) {
      pushLog(
        'actor_agenda',
        clock.clockId,
        'blocked_author_lock',
        'AUTHOR_OVERRIDE_PROTECTED',
        `活棋手「${clock.actorName}」已被作者标记为「${upd.previousOverride === 'ignored' ? '忽略' : '延后'}」，已跳过自动推进`,
      );
      continue;
    }

    // 检查整卡冻结 full_card：若角色卡被作者设为 full_card，严禁自动改动其核心立场/密谋
    const actorCard = cardById.get(clock.actorId);
    if (
      actorCard &&
      isAssetCardLocked(actorCard) &&
      resolveAssetCardLockScope(actorCard) === 'full_card'
    ) {
      const fullLockCheck = checkLockedCardMutation(
        actorCard,
        { npcAutonomy: { independentAgenda: clock.privateScheme } },
        'agent_tool',
        { cardSchema: input.cardSchema },
      );
      if (fullLockCheck.blocked) {
        pushLog(
          'actor_agenda',
          clock.clockId,
          'blocked_author_lock',
          'AUTHOR_FULL_CARD_LOCK',
          `活棋手「${clock.actorName}」设定卡已设为整卡冻结（full_card），已自动剔除该项推演`,
        );
        continue;
      }
    }

    // 认知隔离硬检
    const cogCheck = checkCognitionLeak(
      upd.actorId,
      upd.evidenceFactIds,
      upd.summary,
      input.isolatedViewsByActor,
    );
    if (cogCheck.violated) {
      pushLog(
        'actor_agenda',
        clock.clockId,
        'blocked_cognition_leak',
        'COGNITION_ISOLATION_VIOLATION',
        cogCheck.reason ?? `活棋手「${clock.actorName}」触发认知越权拦截`,
      );
      continue;
    }

    acceptedActorClocks.push(clock);
    pushLog(
      'actor_agenda',
      clock.clockId,
      'passed',
      'ACTOR_CLOCK_OK',
      `活棋手「${clock.actorName}」暗流步进审核通过`,
    );
  }

  // 2. 审核宏观势力时钟更新
  const acceptedFactionClocks: FactionWorldClock[] = [];
  for (const fc of proposal.factionClockUpdates) {
    const parsed = factionWorldClockSchema.safeParse(fc);
    if (!parsed.success) {
      pushLog(
        'faction_clock',
        fc?.clockId || 'unknown_faction_clock',
        'blocked_conflict',
        'SCHEMA_VALIDATION_FAILED',
        `宏观时钟结构校验未通过：${parsed.error.issues[0]?.message ?? '格式错误'}`,
      );
      continue;
    }
    const clock = parsed.data;
    const prev = prevFactionById.get(clock.clockId);
    if (
      prev &&
      (prev.authorOverride === 'ignored' ||
        prev.authorOverride === 'paused' ||
        (prev.authorOverride === 'deferred' &&
          prev.deferredUntilEpisodeId !== proposal.asOfEpisodeId))
    ) {
      pushLog(
        'faction_clock',
        clock.clockId,
        'blocked_author_lock',
        'AUTHOR_OVERRIDE_PROTECTED',
        `宏观时钟「${clock.title}」已由作者暂停/延后/忽略，已跳过推进`,
      );
      continue;
    }

    acceptedFactionClocks.push(clock);
    pushLog(
      'faction_clock',
      clock.clockId,
      'passed',
      'FACTION_CLOCK_OK',
      `宏观时钟「${clock.title}」(${clock.segmentsFilled}/${clock.segmentsTotal}) 审核通过`,
    );
  }

  // 3. 审核暗流补丁（AuthorLock core_identity/full_card + 认知越权 + undercurrent_auto 禁杀角色）
  const acceptedPatches: WorldSimPatch[] = [];
  const auditOnePatch = (
    patchCandidate: WorldSimPatch,
    actorId?: string,
    evidenceFactIds?: readonly string[],
  ) => {
    const parsed = worldSimPatchSchema.safeParse(patchCandidate);
    if (!parsed.success) {
      pushLog(
        'sim_patch',
        patchCandidate?.simPatchId || 'unknown_patch',
        'blocked_conflict',
        'SCHEMA_VALIDATION_FAILED',
        `暗流补丁结构非法：${parsed.error.issues[0]?.message ?? '格式错误'}`,
      );
      return;
    }
    const patch = parsed.data;

    // AuthorLock 校验：若 subjectId 对应带锁设定卡，检查是否触碰受保护字段或 full_card
    const targetCard = cardById.get(patch.subjectId);
    if (targetCard && isAssetCardLocked(targetCard)) {
      const nested = fieldKeyToNestedPatch(patch.fieldKey, patch.value);
      const lockCheck = checkLockedCardMutation(targetCard, nested, 'agent_tool', {
        cardSchema: input.cardSchema,
      });
      if (lockCheck.blocked) {
        pushLog(
          'sim_patch',
          patch.simPatchId,
          'blocked_author_lock',
          'AUTHOR_LOCK_PROTECTED',
          lockCheck.reason ??
            `补丁试图触碰受作者锁保护的「${targetCard.name}」字段 ${patch.fieldKey}`,
        );
        return;
      }
    }

    // 认知隔离校验
    const cogCheck = checkCognitionLeak(
      actorId,
      evidenceFactIds,
      patch.summary,
      input.isolatedViewsByActor,
    );
    if (cogCheck.violated) {
      pushLog(
        'sim_patch',
        patch.simPatchId,
        'blocked_cognition_leak',
        'COGNITION_ISOLATION_VIOLATION',
        cogCheck.reason ?? `暗流补丁 ${patch.simPatchId} 触发认知越权拦截`,
      );
      return;
    }

    // undercurrent_auto 护栏：严禁未经授权杀掉角色
    if (isUnauthorizedLethalPatch(patch, proposal.autonomyMode)) {
      pushLog(
        'sim_patch',
        patch.simPatchId,
        'blocked_conflict',
        'UNDERCURRENT_AUTO_NO_UNAPPROVED_DEATH',
        `「暗流演化」模式下禁止后台擅自置角色死亡（${patch.subjectId} ${patch.fieldKey}）`,
      );
      return;
    }

    acceptedPatches.push(patch);
    pushLog(
      'sim_patch',
      patch.simPatchId,
      'passed',
      'SIM_PATCH_OK',
      `暗流补丁 ${patch.simPatchId} 审核通过`,
    );
  };

  for (const ap of proposal.actorPatches) {
    auditOnePatch(ap.patch, ap.actorId, ap.evidenceFactIds);
  }
  for (const sp of proposal.systemPatches) {
    auditOnePatch(sp);
  }

  // 4. 审核关系图谱双轨边
  const acceptedEdges: WorldSimEdge[] = [];
  for (const ae of proposal.edges) {
    const parsed = worldSimEdgeSchema.safeParse(ae.edge);
    if (!parsed.success) {
      pushLog(
        'sim_edge',
        ae.edge?.simEdgeId || 'unknown_edge',
        'blocked_conflict',
        'SCHEMA_VALIDATION_FAILED',
        `关系暗流边结构校验未通过：${parsed.error.issues[0]?.message ?? '格式错误'}`,
      );
      continue;
    }
    const edge = parsed.data;
    const cogCheck = checkCognitionLeak(
      ae.actorId,
      ae.evidenceFactIds,
      edge.summary,
      input.isolatedViewsByActor,
    );
    if (cogCheck.violated) {
      pushLog(
        'sim_edge',
        edge.simEdgeId,
        'blocked_cognition_leak',
        'COGNITION_ISOLATION_VIOLATION',
        cogCheck.reason ?? `关系边 ${edge.simEdgeId} 触发认知越权拦截`,
      );
      continue;
    }
    acceptedEdges.push(edge);
    pushLog(
      'sim_edge',
      edge.simEdgeId,
      'passed',
      'SIM_EDGE_OK',
      `关系暗流边 ${edge.simEdgeId}（${edge.track}）审核通过`,
    );
  }

  // 5. 审核延迟因果涟漪
  const acceptedRipples: CausalRipple[] = [];
  for (const rc of proposal.ripples) {
    const parsed = causalRippleSchema.safeParse(rc.ripple);
    if (!parsed.success) {
      pushLog(
        'causal_ripple',
        rc.ripple?.rippleId || 'unknown_ripple',
        'blocked_conflict',
        'SCHEMA_VALIDATION_FAILED',
        `因果涟漪结构校验未通过：${parsed.error.issues[0]?.message ?? '格式错误'}`,
      );
      continue;
    }
    const ripple = parsed.data;
    const cogCheck = checkCognitionLeak(
      rc.sourceActorId,
      rc.evidenceFactIds,
      ripple.originEventSummary,
      input.isolatedViewsByActor,
    );
    if (cogCheck.violated) {
      pushLog(
        'causal_ripple',
        ripple.rippleId,
        'blocked_cognition_leak',
        'COGNITION_ISOLATION_VIOLATION',
        cogCheck.reason ?? `因果涟漪 ${ripple.rippleId} 触发认知越权拦截`,
      );
      continue;
    }
    acceptedRipples.push(ripple);
    pushLog(
      'causal_ripple',
      ripple.rippleId,
      'passed',
      'CAUSAL_RIPPLE_OK',
      `因果涟漪 ${ripple.rippleId}（${ripple.status}）审核通过`,
    );
  }

  // 6. 审核 Atlas 暗流叠层（只读叠层，绝不写作者底图）
  const acceptedAtlasOverlays: WorldSimAtlasOverlay[] = [];
  for (const ov of proposal.atlasOverlays) {
    const parsed = worldSimAtlasOverlaySchema.safeParse(ov);
    if (!parsed.success) {
      pushLog(
        'atlas_overlay',
        ov?.overlayId || 'unknown_overlay',
        'blocked_conflict',
        'SCHEMA_VALIDATION_FAILED',
        `图册暗流叠层校验未通过：${parsed.error.issues[0]?.message ?? '格式错误'}`,
      );
      continue;
    }
    acceptedAtlasOverlays.push(parsed.data);
    pushLog(
      'atlas_overlay',
      parsed.data.overlayId,
      'passed',
      'ATLAS_OVERLAY_OK',
      `图册暗流叠层 ${parsed.data.overlayId} 审核通过`,
    );
  }

  // 7. 审核自定义系统表增量（AST 不变量 + 值域边界 + source==='world_sim_v2'）
  const acceptedTableMutations: ProposedCustomTableMutation[] = [];
  for (const mut of proposal.customTableMutations) {
    if (mut.source !== 'world_sim_v2') {
      pushLog(
        'custom_table_delta',
        mut.mutationId,
        'blocked_table_invariant',
        'CUSTOM_TABLE_SOURCE_MISMATCH',
        `自定义系统表增量 ${mut.mutationId} 必须标记 source='world_sim_v2'`,
      );
      continue;
    }
    const table = workingTables.get(mut.tableId);
    if (!table) {
      pushLog(
        'custom_table_delta',
        mut.mutationId,
        'blocked_table_invariant',
        'CUSTOM_TABLE_NOT_FOUND',
        `自定义系统表 '${mut.tableId}' 不存在，已跳过变更 ${mut.mutationId}`,
      );
      continue;
    }
    const dryRes = applyCustomTableMutation(table.def, table.rows, mut.ops, {
      dryRun: true,
      episodeId: mut.episodeId ?? proposal.asOfEpisodeId,
      storyTime: mut.storyTime,
    });
    if (!dryRes.ok || dryRes.violations.length > 0) {
      const reason = dryRes.violations.map((v) => v.message).join('；') || '不变量校验失败';
      pushLog(
        'custom_table_delta',
        mut.mutationId,
        'blocked_table_invariant',
        'CUSTOM_TABLE_INVARIANT_VIOLATION',
        `系统表 '${table.def.name}' 变更被不变量拦截：${reason}`,
      );
      continue;
    }
    // 顺序累积通过的干跑结果，确保同批后续增量也在合法状态上校验
    table.def = dryRes.def;
    table.rows = dryRes.rows;
    acceptedTableMutations.push(mut);
    pushLog(
      'custom_table_delta',
      mut.mutationId,
      'passed',
      'CUSTOM_TABLE_OK',
      `系统表 '${table.def.name}' 增量 ${mut.mutationId} 校验通过`,
    );
  }

  // 8. 可选轻量语义审核（仅在有 LLM 草案且注入 semanticAuditor 时运行；失败温和降级）
  let semanticNote: string | undefined;
  if (
    input.hasLlmGeneratedProposals &&
    input.semanticAuditor &&
    (acceptedActorClocks.length > 0 || acceptedPatches.length > 0 || acceptedEdges.length > 0)
  ) {
    try {
      const whitelistLines = Object.values(input.isolatedViewsByActor).map(
        (v) =>
          `${v.actorName}(${v.actorId}): 允许引用=[${v.allowedEvidenceFactIds.join(',')}]，误判=${v.primaryMisbeliefs.length}条，裁切未知=${v.prunedUnawareCount}条`,
      );
      const llmRes = await input.semanticAuditor({
        projectId: proposal.projectId,
        simTickId: proposal.simTickId,
        autonomyMode: proposal.autonomyMode,
        ...(proposal.asOfEpisodeId ? { asOfEpisodeId: proposal.asOfEpisodeId } : {}),
        proposalSummary: {
          actorClocks: acceptedActorClocks.map((c) => ({
            clockId: c.clockId,
            actorId: c.actorId,
            summary: c.recentMoves?.[c.recentMoves.length - 1]?.summary ?? c.agendaTitle,
          })),
          factionClocks: acceptedFactionClocks.map((c) => ({
            clockId: c.clockId,
            title: c.title,
            segmentsFilled: c.segmentsFilled,
            segmentsTotal: c.segmentsTotal,
          })),
          patches: acceptedPatches.map((p) => ({
            simPatchId: p.simPatchId,
            subjectId: p.subjectId,
            axis: p.axis,
            fieldKey: p.fieldKey,
            ...(p.summary ? { summary: p.summary } : {}),
          })),
          edges: acceptedEdges.map((e) => ({
            simEdgeId: e.simEdgeId,
            fromActorId: e.fromActorId,
            toActorId: e.toActorId,
            track: e.track,
            relationType: e.relationType,
            summary: e.summary,
          })),
          ripples: acceptedRipples.map((r) => ({
            rippleId: r.rippleId,
            originEventSummary: r.originEventSummary,
            channelKind: r.channelKind,
            status: r.status,
          })),
        },
        ...(input.worldConstitution ? { worldConstitution: input.worldConstitution } : {}),
        ...(input.outlineSummary ? { outlineSummary: input.outlineSummary } : {}),
        cognitionWhitelistSummary: whitelistLines.join('\n') || '无',
      });

      if (llmRes) {
        semanticNote = llmRes.note;
        const blockedBySemantic = new Set<string>();
        for (const blk of llmRes.blockedItems ?? []) {
          blockedBySemantic.add(`${blk.itemKind}::${blk.itemRefId}`);
          pushLog(
            blk.itemKind,
            blk.itemRefId,
            'blocked_conflict',
            blk.ruleCode || 'SEMANTIC_AUDIT_CONFLICT',
            blk.message,
          );
        }
        for (const warn of llmRes.warnings ?? []) {
          pushLog(
            warn.itemKind,
            warn.itemRefId,
            'passed_with_warning',
            'SEMANTIC_AUDIT_WARNING',
            warn.message,
          );
        }

        if (blockedBySemantic.size > 0) {
          const keep = <T>(arr: T[], kind: WorldSimAuditLog['itemKind'], getId: (x: T) => string) =>
            arr.filter((x) => !blockedBySemantic.has(`${kind}::${getId(x)}`));

          const filteredActorClocks = keep(acceptedActorClocks, 'actor_agenda', (x) => x.clockId);
          acceptedActorClocks.length = 0;
          acceptedActorClocks.push(...filteredActorClocks);

          const filteredFactionClocks = keep(
            acceptedFactionClocks,
            'faction_clock',
            (x) => x.clockId,
          );
          acceptedFactionClocks.length = 0;
          acceptedFactionClocks.push(...filteredFactionClocks);

          const filteredPatches = keep(acceptedPatches, 'sim_patch', (x) => x.simPatchId);
          acceptedPatches.length = 0;
          acceptedPatches.push(...filteredPatches);

          const filteredEdges = keep(acceptedEdges, 'sim_edge', (x) => x.simEdgeId);
          acceptedEdges.length = 0;
          acceptedEdges.push(...filteredEdges);

          const filteredRipples = keep(acceptedRipples, 'causal_ripple', (x) => x.rippleId);
          acceptedRipples.length = 0;
          acceptedRipples.push(...filteredRipples);
        }
      }
    } catch (err) {
      pushLog(
        'actor_agenda',
        proposal.simTickId,
        'passed_with_warning',
        'SEMANTIC_AUDIT_DEGRADED',
        `轻量语义审核异常降级（已由纯代码硬闸兜底）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const passedCount =
    acceptedActorClocks.length +
    acceptedFactionClocks.length +
    acceptedPatches.length +
    acceptedRipples.length +
    acceptedEdges.length +
    acceptedAtlasOverlays.length +
    acceptedTableMutations.length;
  const blockedCount = blockedLogs.length;
  const warningCount = auditLogs.filter((l) => l.verdict === 'passed_with_warning').length;

  return {
    accepted: {
      actorClocks: acceptedActorClocks,
      factionClocks: acceptedFactionClocks,
      patches: acceptedPatches,
      ripples: acceptedRipples,
      edges: acceptedEdges,
      atlasOverlays: acceptedAtlasOverlays,
      customTableMutations: acceptedTableMutations,
    },
    auditLogs,
    blockedLogs,
    gentleReminders,
    summary: {
      passedCount,
      blockedCount,
      warningCount,
      ...(semanticNote ? { note: semanticNote } : {}),
    },
  };
}
