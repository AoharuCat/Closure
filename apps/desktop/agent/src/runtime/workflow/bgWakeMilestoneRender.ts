import type { LeaderMilestoneEventPayload } from '@closure/shared-contracts';
import { renderBgDigestLine } from './eventsAndGuards';
import type { BgWakeEntry } from './types/runtimeOptionsAndLeaderTypes';

const wakeEntryMilestones = new WeakMap<BgWakeEntry, readonly LeaderMilestoneEventPayload[]>();

export function attachWakeEntryMilestones(
  entry: BgWakeEntry,
  milestones: readonly LeaderMilestoneEventPayload[],
): BgWakeEntry {
  if (milestones.length > 0) wakeEntryMilestones.set(entry, [...milestones]);
  return entry;
}

export function getWakeEntryMilestones(entry: BgWakeEntry): readonly LeaderMilestoneEventPayload[] {
  return wakeEntryMilestones.get(entry) ?? [];
}

export function isDeepInquiryWakeEntry(entry: BgWakeEntry): boolean {
  if (entry.infos.length > 0) {
    return entry.infos.every((info) => info.role === 'deep-inquiry');
  }
  return getWakeEntryMilestones(entry).length > 0;
}

/** Merged Leader wake message for 2+ queued Deep Inquiry milestones (never uses `bg_task_result`). */
export function renderDeepInquiryMilestoneAggregateMessage(
  entries: readonly BgWakeEntry[],
): string {
  const milestones: LeaderMilestoneEventPayload[] = [];
  const fallbackFacts: string[] = [];
  const runIds = new Set<string>();
  for (const entry of entries) {
    const attached = getWakeEntryMilestones(entry);
    if (attached.length > 0) {
      for (const m of attached) {
        milestones.push(m);
        runIds.add(m.runId);
      }
      continue;
    }
    for (const info of entry.infos) {
      if (info.taskId.trim()) runIds.add(info.taskId.trim());
      const errSuffix = info.error ? `（异常——${info.error}）` : '';
      fallbackFacts.push(
        `- [deep-inquiry · runId=${info.taskId}] ${renderBgDigestLine(info.digest)}${errSuffix}`,
      );
    }
  }
  const factLines =
    milestones.length > 0
      ? milestones.map(
          (m) =>
            `- [${m.eventKind} · runId=${m.runId}${m.nodeId ? ` · nodeId=${m.nodeId}` : ''}] ${m.title}：${renderBgDigestLine(m.digest)}`,
        )
      : fallbackFacts;
  const hasAwaiting = milestones.some(
    (m) => m.eventKind === 'awaiting_author_focus' || m.eventKind === 'contradiction_critical',
  );
  const hasCompleted = milestones.some((m) => m.eventKind === 'run_completed');
  const runIdList = [...runIds].join('、') || 'unknown';
  const totalCount = factLines.length || entries.length;
  const hints: string[] = [];
  if (hasAwaiting) {
    hints.push(
      '如含待确认支线，请结合 `<session_state>` 待补设定清单或 `deep_inquiry_control(action="living_tree_snapshot")` / `deep_inquiry_read` 一次性呈报全部待确认项（风险仅坦诚指出一次、不强迫），待作者明确决定后调用 `deep_inquiry_decide` 放行。',
    );
  }
  if (hasCompleted) {
    hints.push('如含已收敛完成的推演，可用 `deep_inquiry_read` 查看最终结论并向作者汇总。');
  }
  if (hints.length === 0) {
    hints.push('请结合 `<session_state>` 或 `deep_inquiry_read` 汇总最新进展并向作者简要汇报。');
  }
  return [
    `[深度推演里程碑汇总 · 系统回注] 后台深度推演（runId: ${runIdList}）连续产生了 ${totalCount} 条待唤醒事件，已自动合并为单次通知。本条是系统事件，不是作者发言。`,
    `${hints.join('')}最后请用 \`present_result\` 收尾，不要机械复述原始列表，也不要调用 \`bg_task_result\`。`,
    '',
    `合并里程碑（共 ${totalCount} 条）：`,
    ...factLines,
  ].join('\n');
}
