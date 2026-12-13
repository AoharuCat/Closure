import { createHash } from 'node:crypto';
import type { InquiryNodeView, InquiryPendingAuthorPrompt } from '@closure/shared-contracts';

export interface AwaitingAuthorDispatchInput {
  readonly sourceSessionId?: string;
  readonly nodeId: string;
  readonly revision: number;
  readonly title: string;
  readonly dedupeKey: string;
  readonly digest: string;
  readonly userContent: string;
  readonly logMeta: Record<string, unknown>;
}

export interface AwaitingAuthorNotifyOptions {
  readonly runParked: boolean;
  readonly awaitingNodes?: readonly InquiryNodeView[];
  readonly completedCount?: number;
}

export function buildAwaitingAuthorDedupeKey(input: {
  readonly runId: string;
  readonly nodeId: string;
  readonly promptCreatedAtMs?: number;
  readonly fallbackUpdatedAtMs?: number;
}): string {
  const ts = Math.max(0, Math.trunc(input.promptCreatedAtMs ?? input.fallbackUpdatedAtMs ?? 0));
  return `deep-inquiry:awaiting_author_focus:${input.runId}:${input.nodeId}:prompt-${ts}`;
}

export function buildBatchAwaitingAuthorDedupeKey(
  runId: string,
  nodes: readonly InquiryNodeView[],
): string {
  const parts = nodes
    .map(
      (n) =>
        `${n.nodeId}:${Math.max(0, Math.trunc(n.pendingAuthorPrompt?.createdAtMs ?? n.updatedAtMs ?? 0))}`,
    )
    .sort();
  const digest = createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 12);
  return `deep-inquiry:awaiting_author_focus:${runId}:batch-${nodes.length}-${digest}`;
}

export function shouldDowngradeContradictionCriticalToDigest(input: {
  readonly touchedLockedCanonCount: number;
  readonly hasCanonicalRuling: boolean;
  readonly unresolvedEscalationCount: number;
  readonly willRunRevisionCards: boolean;
}): boolean {
  return (
    (input.touchedLockedCanonCount > 0 && !input.hasCanonicalRuling) ||
    (!input.willRunRevisionCards && input.unresolvedEscalationCount > 0)
  );
}

function formatUserContent(
  runId: string,
  runTitle: string,
  targets: readonly InquiryNodeView[],
  awaitingList: readonly InquiryNodeView[],
  opts: AwaitingAuthorNotifyOptions,
  effectivePrompt?: InquiryPendingAuthorPrompt,
): string {
  const formatLines = (nodes: readonly InquiryNodeView[], limit: number): string =>
    nodes
      .slice(0, limit)
      .map(
        (n) =>
          `- [${n.nodeId} · L${n.realDepth ?? n.depth ?? 0} · ${n.pendingAuthorPrompt?.kind ?? 'review'}] ${n.title}：${n.pendingAuthorPrompt?.summary ?? n.question}`,
      )
      .join('\n');
  if (targets.length === 1) {
    const node = targets[0]!;
    if (opts.runParked) {
      return [
        `[系统里程碑：awaiting_author_focus · runId=${runId}]`,
        `课题：《${runTitle}》（其余独立分支已并行完成 ${opts.completedCount ?? 0} 个节点）`,
        '待拍板支线：',
        formatLines(awaitingList, 5),
        '',
        '请坦诚指出关键风险（仅一次、不强迫），待作者明确决定后立即调用 `deep_inquiry_decide` 将作者意志落盘为最高权威 `canonical ruling`。',
      ].join('\n');
    }
    return [
      `[系统里程碑：awaiting_author_focus · runId=${runId} · nodeId=${node.nodeId}]`,
      `课题：《${runTitle}》单分支已挂起待作者拍板（其他独立兄弟分支仍在后台并行推进，无需等待整轮结束）。`,
      `- [${node.nodeId} · L${node.realDepth ?? node.depth ?? 0} · ${effectivePrompt?.kind ?? 'review'}] ${node.title}：${effectivePrompt?.summary ?? node.question}`,
      ...(effectivePrompt?.candidateImpact
        ? [`- 拟议重构方向：${effectivePrompt.candidateImpact}`]
        : []),
      '',
      '请简明呈现该支线的关键分歧与风险（仅一次、不强迫），待作者拍板后可随时调用 `deep_inquiry_decide` 放行该支线，后台其余兄弟分支将继续推进。',
    ].join('\n');
  }
  const display = opts.runParked ? awaitingList : targets;
  const overflow = Math.max(0, display.length - 8);
  const header = opts.runParked
    ? [
        `[系统里程碑：awaiting_author_focus · runId=${runId} · 批量 ${awaitingList.length} 项]`,
        `课题：《${runTitle}》（其余独立分支已并行完成 ${opts.completedCount ?? 0} 个节点）`,
        '待拍板支线：',
      ]
    : [
        `[系统里程碑：awaiting_author_focus · runId=${runId} · 批量 ${targets.length} 项]`,
        `课题：《${runTitle}》有 ${targets.length} 个新支线同时挂起待作者拍板（其余独立兄弟分支仍在后台并行推进）。`,
      ];
  return [
    ...header,
    formatLines(display, 8),
    ...(overflow > 0 ? [`- （其余 ${overflow} 个待拍板支线见活缺口树摘要）`] : []),
    '',
    '请一次性简明呈现上述待拍板支线的关键分歧与风险（仅一次、不强迫），待作者明确决定后调用 `deep_inquiry_decide` 放行。',
  ].join('\n');
}

export function createAwaitingAuthorNotifier(deps: {
  readonly runId: string;
  readonly lastPromptTsByNode: Map<string, number>;
  readonly getRunMeta: () => {
    readonly sourceSessionId?: string;
    readonly runTitle: string;
    readonly revision: number;
  };
  readonly dispatch: (payload: AwaitingAuthorDispatchInput) => Promise<boolean>;
}) {
  const dispatched = new Map<string, Promise<boolean>>();
  const recordPromptTs = (node: InquiryNodeView, prompt?: InquiryPendingAuthorPrompt): void => {
    const ts = prompt?.createdAtMs ?? node.updatedAtMs;
    if (typeof ts === 'number' && Number.isFinite(ts)) {
      deps.lastPromptTsByNode.set(
        node.nodeId,
        Math.max(deps.lastPromptTsByNode.get(node.nodeId) ?? 0, Math.trunc(ts)),
      );
    }
  };
  const keyFor = (node: InquiryNodeView, prompt?: InquiryPendingAuthorPrompt): string =>
    buildAwaitingAuthorDedupeKey({
      runId: deps.runId,
      nodeId: node.nodeId,
      promptCreatedAtMs: prompt?.createdAtMs,
      fallbackUpdatedAtMs: node.updatedAtMs,
    });
  const sendAndRecord = (
    payload: Omit<AwaitingAuthorDispatchInput, 'sourceSessionId' | 'revision'>,
    keys: readonly string[],
  ): Promise<boolean> => {
    const meta = deps.getRunMeta();
    const pending = deps
      .dispatch({ sourceSessionId: meta.sourceSessionId, revision: meta.revision, ...payload })
      .catch(() => false);
    for (const k of keys) dispatched.set(k, pending);
    return pending;
  };

  const notifySingle = (
    targetNode: InquiryNodeView,
    prompt: InquiryPendingAuthorPrompt | undefined,
    opts: AwaitingAuthorNotifyOptions,
  ): Promise<boolean> => {
    const effectivePrompt = prompt ?? targetNode.pendingAuthorPrompt;
    recordPromptTs(targetNode, effectivePrompt);
    const dedupeKey = keyFor(targetNode, effectivePrompt);
    const existing = dispatched.get(dedupeKey);
    if (existing) return existing;
    const { runTitle } = deps.getRunMeta();
    const promptKind = effectivePrompt?.kind ?? 'review';
    const awaitingList = opts.awaitingNodes?.length ? opts.awaitingNodes : [targetNode];
    const digest = opts.runParked
      ? `待作者拍板（${awaitingList.length} 个支线）：${targetNode.title}`
      : `单分支待拍板（L${targetNode.realDepth ?? targetNode.depth ?? 0} · ${promptKind}）：${targetNode.title}`;
    return sendAndRecord(
      {
        nodeId: targetNode.nodeId,
        title: `待作者聚焦拍板：${targetNode.title}`,
        dedupeKey,
        digest,
        userContent: formatUserContent(
          deps.runId,
          runTitle,
          [targetNode],
          awaitingList,
          opts,
          effectivePrompt,
        ),
        logMeta: {
          runId: deps.runId,
          nodeId: targetNode.nodeId,
          promptKind,
          runParked: opts.runParked,
          awaitingCount: awaitingList.length,
        },
      },
      [dedupeKey],
    );
  };

  const notifyBatch = (
    targetNodes: readonly InquiryNodeView[],
    opts: AwaitingAuthorNotifyOptions,
  ): Promise<boolean> => {
    if (targetNodes.length === 0) return Promise.resolve(false);
    const existingPromises: Promise<boolean>[] = [];
    const unnotifiedNodes: InquiryNodeView[] = [];
    const unnotifiedKeys: string[] = [];
    for (const n of targetNodes) {
      recordPromptTs(n, n.pendingAuthorPrompt);
      const key = keyFor(n, n.pendingAuthorPrompt);
      const prev = dispatched.get(key);
      if (prev) existingPromises.push(prev);
      else {
        unnotifiedNodes.push(n);
        unnotifiedKeys.push(key);
      }
    }
    if (unnotifiedNodes.length === 0)
      return Promise.all(existingPromises).then((r) => r.some(Boolean));
    if (unnotifiedNodes.length === 1)
      return notifySingle(unnotifiedNodes[0]!, unnotifiedNodes[0]!.pendingAuthorPrompt, opts);
    const batchDedupeKey = buildBatchAwaitingAuthorDedupeKey(deps.runId, unnotifiedNodes);
    const existingBatch = dispatched.get(batchDedupeKey);
    if (existingBatch) return existingBatch;
    const { runTitle } = deps.getRunMeta();
    const awaitingList = opts.awaitingNodes?.length ? opts.awaitingNodes : unnotifiedNodes;
    const first = unnotifiedNodes[0]!;
    return sendAndRecord(
      {
        nodeId: first.nodeId,
        title: `待作者聚焦拍板（${unnotifiedNodes.length} 个支线）：${first.title}`,
        dedupeKey: batchDedupeKey,
        digest: `待作者拍板（${unnotifiedNodes.length} 个支线）：${unnotifiedNodes
          .slice(0, 3)
          .map((n) => n.title)
          .join('、')}`,
        userContent: formatUserContent(deps.runId, runTitle, unnotifiedNodes, awaitingList, opts),
        logMeta: {
          runId: deps.runId,
          nodeIds: unnotifiedNodes.map((n) => n.nodeId),
          runParked: opts.runParked,
          awaitingCount: awaitingList.length,
          batchCount: unnotifiedNodes.length,
        },
      },
      [batchDedupeKey, ...unnotifiedKeys],
    );
  };

  return { notifySingle, notifyBatch };
}
