import type {
  DeepInquiryDecisionInput,
  InquiryDivergenceOptionView,
  InquiryPhase,
  InquiryRunStatus,
  InquirySisterCardView,
} from '@closure/shared-contracts';
import type { DeepInquirySqliteStore, StoredInquiryRunConfig } from './sqliteStore';

export const DIVERGENCE_SELECTION_INSTRUCTION_PREFIX = '【作者已拍板路线】';

function dedupeTrimmed(items: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items ?? []) {
    const t = raw.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

export function formatDivergenceSelectionInstruction(
  selectedOptionIds: readonly string[] | undefined,
  divergenceOptions: readonly InquiryDivergenceOptionView[],
): string | undefined {
  const uniqueIds = dedupeTrimmed(selectedOptionIds);
  if (uniqueIds.length === 0) return undefined;
  const byId = new Map(divergenceOptions.map((opt) => [opt.optionId, opt]));
  const parts = uniqueIds.map((id) => {
    const opt = byId.get(id);
    if (!opt) return id;
    const title = opt.title.trim() || id;
    const brief = opt.summary.replace(/\s+/g, ' ').trim().slice(0, 80);
    return brief ? `${title}（${brief}）` : title;
  });
  return `${DIVERGENCE_SELECTION_INSTRUCTION_PREFIX}${parts.join('；')}`;
}

export function formatUserInstructionsBlock(instructions: readonly string[]): string {
  if (instructions.length === 0) return '';
  return [
    '## 作者全局与父级硬约束（`user_instructions` — 必须 100% 严守，绝不可越界或擅自改写）',
    ...instructions.map((line, i) => `${i + 1}. ${line}`),
  ].join('\n');
}

export function formatQuestionWithInstructions(question: string, inst: readonly string[]): string {
  return inst.length > 0 ? `${question}\n\n[作者硬约束] ${inst.join('；')}` : question;
}

export function resolveLiveNodeInstructions(
  store: DeepInquirySqliteStore,
  runId: string,
  nodeId?: string,
  fallbackRun: readonly string[] = [],
  fallbackNode?: readonly string[],
): string[] {
  const liveRun = store.getRunUserInstructions(runId);
  const runBase = liveRun.length > 0 ? liveRun : fallbackRun;
  const hasDiv = runBase.some((l) => l.startsWith(DIVERGENCE_SELECTION_INSTRUCTION_PREFIX));
  const fallbackDiv = hasDiv
    ? undefined
    : formatDivergenceSelectionInstruction(
        store.getRunConfig(runId)?.selectedOptionIds,
        store.listDivergenceOptions(runId),
      );
  const mergedRun = fallbackDiv ? [...runBase, fallbackDiv] : runBase;
  const nodeInst = nodeId ? (store.getNode(nodeId)?.userInstructions ?? fallbackNode ?? []) : [];
  const keptNode =
    hasDiv || fallbackDiv
      ? nodeInst.filter((l) => !l.startsWith(DIVERGENCE_SELECTION_INSTRUCTION_PREFIX))
      : nodeInst;
  return dedupeTrimmed([...mergedRun, ...keptNode]);
}

export function resolveDetailDecisionEcho(input: {
  divergenceOptions: InquiryDivergenceOptionView[];
  runConfig: StoredInquiryRunConfig | undefined;
  allowAdult: boolean;
  hasAdultPayload: (payload: unknown) => boolean;
  hasRestrictedFrontmatter: (text: string) => boolean;
  stripRestrictedBlocks: (text: string) => string;
}): {
  visibleDivergenceOptions: InquiryDivergenceOptionView[];
  selectedDivergenceOptionIds?: string[];
  authorDecisionNote?: string;
} {
  const visibleDivergenceOptions = input.allowAdult
    ? input.divergenceOptions
    : input.divergenceOptions.filter((opt) => !input.hasAdultPayload(opt));
  const visibleIds = new Set(visibleDivergenceOptions.map((opt) => opt.optionId));
  const rawSelected = dedupeTrimmed(input.runConfig?.selectedOptionIds);
  const selectedIds = input.allowAdult
    ? rawSelected
    : rawSelected.filter((id) => visibleIds.has(id) && !input.hasAdultPayload(id));
  const rawNote =
    typeof input.runConfig?.authorNote === 'string' ? input.runConfig.authorNote.trim() : '';
  let authorDecisionNote: string | undefined;
  if (rawNote) {
    if (input.allowAdult) authorDecisionNote = rawNote;
    else if (!input.hasRestrictedFrontmatter(rawNote)) {
      const cleaned = input.stripRestrictedBlocks(rawNote).trim();
      if (cleaned && !input.hasAdultPayload(cleaned)) authorDecisionNote = cleaned;
    }
  }
  return {
    visibleDivergenceOptions,
    ...(selectedIds.length > 0 ? { selectedDivergenceOptionIds: selectedIds } : {}),
    ...(authorDecisionNote ? { authorDecisionNote } : {}),
  };
}

export type ApplyAuthorDecisionOutcome =
  | { ok: false; error: string }
  | {
      ok: true;
      nextConfig: StoredInquiryRunConfig;
      divergenceOptions: InquiryDivergenceOptionView[];
      remainingPendingCount: number;
      unblockedAnyNode: boolean;
      nodeMutated: boolean;
    };

export function applyAuthorDecisionToStore(params: {
  store: DeepInquirySqliteStore;
  input: DeepInquiryDecisionInput;
  existingStatus: InquiryRunStatus;
  existingPhase: InquiryPhase;
  config: StoredInquiryRunConfig;
  hasActiveController: boolean;
  nowMs: number;
  isBudgetInterruptedCard: (card: InquirySisterCardView) => boolean;
}): ApplyAuthorDecisionOutcome {
  const { store, input, existingStatus, existingPhase, config, hasActiveController, nowMs } =
    params;
  const runId = input.runId;
  const hasExplicitOptions = input.selectedOptionIds !== undefined;
  const hasExplicitNote = input.authorNote !== undefined;
  const selectedIds = dedupeTrimmed(input.selectedOptionIds);
  const trimmedNote = input.authorNote?.trim() ?? '';
  const hasContras = Boolean(input.contradictionRulings?.length);
  const hasDiv = selectedIds.length > 0 || trimmedNote.length > 0;
  const hasLevel = store
    .listNodes(runId)
    .some(
      (n) =>
        n.lifecycleState === 'awaiting_author' && n.pendingAuthorPrompt?.kind === 'level_approval',
    );
  const isLegacyPlan = existingStatus === 'awaiting-author' && existingPhase === 'plan';
  if (!hasDiv && !hasContras && !hasLevel && !isLegacyPlan) {
    return { ok: false, error: '请至少选择一条路线、填写拍板批注或提交矛盾裁决' };
  }

  const prevConfig = store.getRunConfig(runId) ?? config;
  const prevNote = typeof prevConfig.authorNote === 'string' ? prevConfig.authorNote.trim() : '';

  if (input.contradictionRulings?.length) {
    const current = store.listContradictions(runId);
    for (const r of input.contradictionRulings) {
      const target = current.find((c) => c.contradictionId === r.contradictionId);
      if (!target) continue;
      const authorRuling = {
        disposition: r.disposition,
        ...(r.overrideCategory ? { overrideCategory: r.overrideCategory } : {}),
        ...(r.note ? { note: r.note } : {}),
        decidedAtMs: nowMs,
      };
      store.upsertContradiction(
        {
          ...target,
          ...(r.overrideCategory ? { category: r.overrideCategory } : {}),
          authorRuling,
        },
        nowMs,
      );
    }
  }

  const divergenceOptions = store.listDivergenceOptions(runId);
  const divInst = formatDivergenceSelectionInstruction(selectedIds, divergenceOptions);
  const baseInst = store.getRunUserInstructions(runId);
  const shouldDropPrevNote = hasExplicitNote && Boolean(prevNote) && prevNote !== trimmedNote;
  const filteredBase = baseInst.filter(
    (l) =>
      !(hasExplicitOptions && l.startsWith(DIVERGENCE_SELECTION_INSTRUCTION_PREFIX)) &&
      !(shouldDropPrevNote && l.trim() === prevNote),
  );
  const nextUserInstructions = dedupeTrimmed([
    ...filteredBase,
    ...(divInst ? [divInst] : []),
    ...(trimmedNote ? [trimmedNote] : []),
  ]);

  if (hasExplicitOptions || shouldDropPrevNote) {
    for (const node of store.listNodes(runId)) {
      if (!node.userInstructions?.length || node.lifecycleState === 'completed') continue;
      const cleaned = node.userInstructions.filter(
        (l) =>
          !(hasExplicitOptions && l.startsWith(DIVERGENCE_SELECTION_INSTRUCTION_PREFIX)) &&
          !(shouldDropPrevNote && l.trim() === prevNote),
      );
      if (cleaned.length !== node.userInstructions.length) {
        store.upsertNode({ ...node, userInstructions: cleaned, updatedAtMs: nowMs });
      }
    }
  }

  const latestContras = store.listContradictions(runId);
  const sharedRuling = {
    ...(trimmedNote ? { overrideNote: trimmedNote } : {}),
    ...(divInst ? { authorConstraints: [divInst] } : {}),
    ...(selectedIds.length > 0 ? { selectedOptionIds: selectedIds } : {}),
  };
  let unblockedAnyNode = false;
  let nodeMutated = false;

  const approveNode = (nodeId: string, toDiverging = false): void => {
    const res = store.resolveBranchRuling(
      runId,
      { nodeId, action: 'approve', ...sharedRuling },
      nowMs,
    );
    if (res.ok) {
      unblockedAnyNode = true;
      nodeMutated = true;
    }
    if (!toDiverging) return;
    const ref = store.getNode(nodeId);
    if (ref && ref.lifecycleState !== 'cancelled') {
      store.upsertNode({
        ...ref,
        lifecycleState: 'diverging',
        status: 'pending',
        updatedAtMs: nowMs,
      });
    }
  };

  for (const node of store.listNodes(runId)) {
    if (node.lifecycleState !== 'awaiting_author') continue;
    const kind = node.pendingAuthorPrompt?.kind;
    if (kind === 'contradiction') {
      const unresolved = latestContras.some(
        (c) =>
          c.nodeId === node.nodeId &&
          !c.authorRuling &&
          c.recommendedDisposition === 'escalate_to_author',
      );
      if (!unresolved) approveNode(node.nodeId, true);
    } else if ((kind === 'divergence' && hasDiv) || (kind === 'level_approval' && !hasContras)) {
      approveNode(node.nodeId);
    }
  }

  if (existingStatus === 'partial' && !hasActiveController) {
    const excludedCardNodeIds = new Set<string>();
    for (const node of store.listNodes(runId)) {
      if (node.lifecycleState === 'cancelled' || node.canonicalRuling?.action === 'defer') {
        excludedCardNodeIds.add(node.nodeId);
        continue;
      }
      if (node.lifecycleState === 'partial') {
        store.upsertNode({
          ...node,
          status: 'pending',
          lifecycleState: 'planning',
          updatedAtMs: nowMs,
        });
        nodeMutated = true;
      }
    }
    for (const card of store.listCards(runId)) {
      if (!excludedCardNodeIds.has(card.nodeId) && params.isBudgetInterruptedCard(card)) {
        store.upsertCard({
          ...card,
          status: 'pending',
          errorReason: undefined,
          updatedAtMs: nowMs,
        });
      }
    }
  }

  const remainingPendingCount = Math.max(
    store
      .listNodes(runId)
      .filter((n) => n.lifecycleState === 'awaiting_author' && n.pendingAuthorPrompt).length,
    store
      .listContradictions(runId)
      .filter((c) => !c.authorRuling && c.recommendedDisposition === 'escalate_to_author').length,
  );
  const mergedConfig: StoredInquiryRunConfig & {
    authorNote?: string;
    selectedOptionIds?: string[];
  } = {
    ...(store.getRunConfig(runId) ?? config),
    userInstructions: nextUserInstructions,
  };
  if (hasExplicitNote) {
    if (trimmedNote) mergedConfig.authorNote = trimmedNote;
    else delete mergedConfig.authorNote;
  }
  if (hasExplicitOptions) {
    if (selectedIds.length > 0) mergedConfig.selectedOptionIds = selectedIds;
    else delete mergedConfig.selectedOptionIds;
  }
  const nextConfig: StoredInquiryRunConfig = mergedConfig;
  store.updateRun(runId, {
    config: nextConfig,
    userInstructions: nextUserInstructions,
    pendingAuthorDecisionCount: remainingPendingCount,
    updatedAtMs: nowMs,
  });
  return {
    ok: true,
    nextConfig,
    divergenceOptions,
    remainingPendingCount,
    unblockedAnyNode,
    nodeMutated,
  };
}
