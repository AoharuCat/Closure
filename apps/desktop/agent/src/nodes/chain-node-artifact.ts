import {
  FEEDBACK_LEDGER_ARTIFACT_KEYS,
  projectFiveSignalAuditSummary,
  projectNeedsVerificationSummaries,
  type ChainNodeArtifactFindingRow,
  type ChainNodeArtifactSummary,
} from '@closure/shared-contracts';
import type { ChainNodeDef, NodeResult, NodeRunInput, RunSnapshot } from '../contracts/run';
import { recountDraftWordCount } from './chapter-nodes';
import { sanitizeAuthorFacingPauseText } from '../tool/writeChapter/workflowAuthorTextSanitizer';
import { logger } from '../logger';

// Node artifact snapshot projection: turns terminal node artifacts into bounded UI summaries before `onNodeDone`.

export type ChainNodeArtifactEmit = (data: {
  nodeId: string;
  role: string;
  summary: ChainNodeArtifactSummary;
}) => void;

export type NodeArtifactProjector = (
  run: RunSnapshot,
  result: { stateKey: string; artifact: unknown },
) => ChainNodeArtifactSummary;

export const CHAIN_ARTIFACT_ITEMS_CAP = 50;
export const CHAIN_ARTIFACT_TEXT_CAP = 200;
/** Brief-card serialized character budget; oversized briefs compact to core summary before line fallback. */
export const CHAIN_ARTIFACT_BRIEF_CARD_CHAR_CAP = 8192;

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
const strOf = (value: unknown): string => (typeof value === 'string' ? value : '');
const numCount = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;
const truncate = (text: string, cap = CHAIN_ARTIFACT_TEXT_CAP): string =>
  text.length > cap ? `${text.slice(0, cap)}…` : text;
const cleanText = (v: unknown): string => truncate(sanitizeAuthorFacingPauseText(strOf(v)));
const rowsCapped = (rows: ChainNodeArtifactFindingRow[]) => ({
  findings: rows.slice(0, CHAIN_ARTIFACT_ITEMS_CAP),
  total: rows.length,
});

const MISSING_SUMMARY: ChainNodeArtifactSummary = { kind: 'line', line: '（快照缺失）' };

function isErrorArtifactShape(artifact: unknown): boolean {
  return Boolean(
    artifact && typeof artifact === 'object' && (artifact as { error?: unknown }).error === true,
  );
}

export function errorChainNodeArtifactLine(artifact: unknown): ChainNodeArtifactSummary {
  const message = strOf(recordOf(artifact)?.message) || 'unknown error';
  return { kind: 'line', line: `节点失败：${truncate(message)}` };
}

export function blockedChainNodeArtifactLine(message: string): ChainNodeArtifactSummary {
  return { kind: 'line', line: `节点受阻：${truncate(message)}` };
}

const BRIEF_ITEM_LABEL_KEYS =
  'name,title,label,summary,directive,instruction,rule,goal,beat,sceneTitle,note,sceneId,promiseId,id'.split(
    ',',
  );
const extractBriefRecordLabel = (rec: Record<string, unknown>): string =>
  BRIEF_ITEM_LABEL_KEYS.map((k) => strOf(rec[k]).trim()).find(Boolean) ?? '';

function collectBriefLabels(value: unknown, maxItems: number, itemCap: number): string[] {
  if (!Array.isArray(value) || value.length === 0) return [];
  const out: string[] = [];
  for (const item of value) {
    if (out.length >= maxItems) break;
    const raw = typeof item === 'string' ? item : extractBriefRecordLabel(recordOf(item) ?? {});
    if (raw.trim()) out.push(truncate(raw.trim(), itemCap));
  }
  return out;
}

function compactBriefText(value: unknown, charCap: number): string | undefined {
  if (typeof value === 'string') return value.trim() ? truncate(value.trim(), charCap) : undefined;
  if (!Array.isArray(value)) {
    const label = extractBriefRecordLabel(recordOf(value) ?? {});
    return label ? truncate(label, charCap) : undefined;
  }
  const parts = collectBriefLabels(value, 8, Math.min(charCap, 160));
  if (parts.length === 0) return undefined;
  const suffix = value.length > parts.length ? `…等共 ${value.length} 项` : '';
  return truncate(`${parts.join('；')}${suffix}`, charCap);
}

function compactBriefList(value: unknown, maxItems: number, itemCap: number): string[] | undefined {
  const titles = collectBriefLabels(value, maxItems, itemCap);
  if (titles.length === 0) return undefined;
  if (Array.isArray(value) && value.length > titles.length) titles.push(`…等共 ${value.length} 项`);
  return titles;
}

function buildCompactBriefCandidate(
  brief: Record<string, unknown>,
  originalSize: number,
  tier: 'standard' | 'tight' | 'minimal',
): Record<string, unknown> | null {
  const cap = tier === 'standard' ? 320 : tier === 'tight' ? 140 : 60;
  const shortCap = tier === 'standard' ? 180 : tier === 'tight' ? 90 : 48;
  const info = recordOf(brief.infoControl);
  const compact: Record<string, unknown> = {};
  const entries: Array<[string, unknown, number]> = [
    ['goal', brief.goal, cap],
    ['pov', brief.pov, shortCap],
    ['tone', brief.tone, shortCap],
    ['doNotWrite', brief.doNotWrite, cap],
    ['mustHide', brief.mustHide ?? info?.mustHide, cap],
    ['authorDirectives', brief.authorDirectives, cap],
    ...(tier === 'standard'
      ? ([
          ['hintOnly', brief.hintOnly ?? info?.hintOnly, shortCap],
          ['opening', brief.opening, shortCap],
          ['ending', brief.ending, shortCap],
          ['pacing', brief.pacing, shortCap],
          ['nextHook', brief.nextHook, shortCap],
        ] as Array<[string, unknown, number]>)
      : []),
  ];
  for (const [k, v, lim] of entries) {
    const text = compactBriefText(v, lim);
    if (text !== undefined) compact[k] = text;
  }
  const plotPoints =
    tier !== 'minimal'
      ? compactBriefList(
          brief.plotPoints,
          tier === 'standard' ? 10 : 5,
          tier === 'standard' ? 100 : 60,
        )
      : undefined;
  if (plotPoints) compact.plotPoints = plotPoints;
  if (tier === 'standard') {
    const promiseTasks = compactBriefList(brief.promiseTasks, 6, 80);
    if (promiseTasks) compact.promiseTasks = promiseTasks;
    if (typeof brief.readiness === 'string' && brief.readiness)
      compact.readiness = truncate(brief.readiness, 64);
  }
  if (Object.keys(compact).length === 0) return null;
  return { ...compact, truncated: true, originalCharCount: originalSize };
}

const briefCompilerProjector: NodeArtifactProjector = (_run, result) => {
  const brief = recordOf(result.artifact);
  if (!brief) return MISSING_SUMMARY;
  const size = JSON.stringify(brief).length;
  if (size <= CHAIN_ARTIFACT_BRIEF_CARD_CHAR_CAP) return { kind: 'brief-card', brief };
  for (const tier of ['standard', 'tight', 'minimal'] as const) {
    const compact = buildCompactBriefCandidate(brief, size, tier);
    if (compact && JSON.stringify(compact).length <= CHAIN_ARTIFACT_BRIEF_CARD_CHAR_CAP)
      return { kind: 'brief-card', brief: compact };
  }
  return { kind: 'line', line: `任务卡过大（${size} 字符）已省略展示` };
};

const mapFindingRows = (
  raw: unknown,
  map: (fr: Record<string, unknown>) => ChainNodeArtifactFindingRow,
): ChainNodeArtifactFindingRow[] => {
  const rows: ChainNodeArtifactFindingRow[] = [];
  for (const f of Array.isArray(raw) ? raw : []) {
    const fr = recordOf(f);
    if (fr) rows.push(map(fr));
  }
  return rows;
};

const briefReviewerProjector: NodeArtifactProjector = (_run, result) => {
  const rec = recordOf(result.artifact);
  if (!rec) return MISSING_SUMMARY;
  const rows = mapFindingRows(rec.findings, (fr) => ({
    label: truncate(strOf(fr.dimension)),
    severity: strOf(fr.severity) || 'soft',
    quote: truncate(strOf(fr.grounding)),
    note: cleanText(fr.note),
  }));
  return {
    kind: 'findings',
    ...(strOf(rec.verdict) ? { verdict: truncate(strOf(rec.verdict)) } : {}),
    summary: cleanText(rec.summary),
    ...rowsCapped(rows),
  };
};

const revisionOptimizerProjector: NodeArtifactProjector = (_run, result) => {
  const rec = recordOf(result.artifact);
  if (!rec) return MISSING_SUMMARY;
  if (rec.optimizer_failed === true)
    return {
      kind: 'line',
      line: `意图编译失败：${truncate(strOf(rec.message) || 'unknown error')}`,
    };
  if (rec.optimizerNoOp === true)
    return { kind: 'line', line: `直通（${truncate(strOf(rec.reason) || 'no-op')}）` };
  const changeSummary = strOf(recordOf(rec.change)?.summary);
  if (!changeSummary) return MISSING_SUMMARY;
  const anchored = recordOf(recordOf(rec.scope)?.anchor) !== undefined;
  return {
    kind: 'line',
    line: anchored
      ? `选区改稿意图：${truncate(changeSummary)}`
      : `整章改稿意图：${truncate(changeSummary)}（引文不可定位降级）`,
  };
};

const draftWriterProjector: NodeArtifactProjector = (_run, result) => {
  if (result.stateKey === 'research_brief') {
    const suspended = recordOf(recordOf(result.artifact)?.suspended);
    if (!suspended) return MISSING_SUMMARY;
    return {
      kind: 'line',
      line: `出发核查挂起：${truncate(strOf(suspended.kind) || 'unknown')}（${numCount(suspended.rounds)} 回合）`,
    };
  }
  const draft = recordOf(result.artifact);
  if (!draft) return MISSING_SUMMARY;
  const passage = strOf(draft.passageText);
  if (passage.trim().length > 0)
    return {
      kind: 'line',
      line: `段落级修订产出：${recountDraftWordCount(passage)} 字（待保义护栏 splice）`,
    };
  const words =
    typeof draft.wordCount === 'number' && draft.wordCount > 0
      ? draft.wordCount
      : recountDraftWordCount(strOf(draft.text));
  const title = strOf(draft.title);
  return { kind: 'line', line: `整章交付${title ? `《${truncate(title)}》` : ''}：${words} 字` };
};

const revisionGuardProjector: NodeArtifactProjector = (run, result) => {
  const guard = recordOf(run.artifacts['revision_guard']) ?? recordOf(result.artifact);
  const verdict = strOf(guard?.verdict);
  if (!guard || !verdict) return MISSING_SUMMARY;
  const findingsCount = Array.isArray(guard.findings) ? guard.findings.length : 0;
  const marks: string[] = [];
  if (guard.skipped === true) marks.push('整章路径跳过');
  if (guard.forceAccepted === true) marks.push('作者强行放行');
  const summary = strOf(guard.summary);
  return {
    kind: 'line',
    line: `保义护栏：${verdict}${marks.length > 0 ? `（${marks.join('；')}）` : ''} · 发现 ${findingsCount} 条${summary ? `——${truncate(summary)}` : ''}`,
  };
};

const lintProjector: NodeArtifactProjector = (_run, result) => {
  const rec = recordOf(result.artifact);
  const summaryRec = recordOf(rec?.summary);
  if (!rec || !summaryRec) return MISSING_SUMMARY;
  if (rec.degraded === true) {
    return { kind: 'line', line: '去味扫描：引擎缺位降级（本章无静态扫描）' };
  }
  const total = numCount(summaryRec.total);
  if (total === 0) return { kind: 'line', line: '去味扫描：0 命中' };
  const top = (Array.isArray(rec.issues) ? rec.issues : [])
    .map(recordOf)
    .find((i) => i !== undefined);
  const topStr = top ? ` · 首项：[${strOf(top.level) || '?'}] ${strOf(top.title)}` : '';
  return {
    kind: 'line',
    line: `去味扫描：${total} 命中（高优 ${numCount(summaryRec.high)} / 中优 ${numCount(summaryRec.medium)} / 低优 ${numCount(summaryRec.low)}）${truncate(topStr)}`,
  };
};

const multiReviewProjector: NodeArtifactProjector = (run, result) => {
  const rec = recordOf(result.artifact);
  if (!rec) return MISSING_SUMMARY;
  const rows = (Array.isArray(rec.dimensions) ? rec.dimensions : []).flatMap((dim) => {
    const d = recordOf(dim);
    const name = strOf(d?.name);
    return mapFindingRows(d?.findings, (fr) => {
      const sub = strOf(fr.subClass);
      return {
        label: sub ? `${name}/${sub}` : name,
        severity: strOf(fr.severity) || 'info',
        quote: truncate(strOf(fr.quote)),
        note: cleanText(fr.explanation),
      };
    });
  });
  const fiveSignalAudit = projectFiveSignalAuditSummary(run.artifacts['screenwriting_prose_audit']);
  return {
    kind: 'findings',
    ...(strOf(rec.verdict) ? { verdict: truncate(strOf(rec.verdict)) } : {}),
    summary: cleanText(rec.summary),
    ...rowsCapped(rows),
    ...(fiveSignalAudit ? { fiveSignalAudit } : {}),
  };
};

const completenessProjector: NodeArtifactProjector = (_run, result) => {
  const rec = recordOf(result.artifact);
  if (!rec) return MISSING_SUMMARY;
  const rows = mapFindingRows(rec.findings, (fr) => ({
    label: truncate(strOf(fr.entityLabel) || strOf(fr.entityId)),
    severity: strOf(fr.verdict),
    quote: truncate(strOf(fr.quote)),
    note: cleanText(fr.explanation),
  }));
  return {
    kind: 'findings',
    ...(rec.degraded === true ? { verdict: 'degraded' } : {}),
    summary: cleanText(rec.summary),
    ...rowsCapped(rows),
  };
};

const routeProjector: NodeArtifactProjector = (run, result) => {
  const rec = recordOf(result.artifact);
  const decision = strOf(rec?.decision);
  if (!rec || !decision) return MISSING_SUMMARY;
  const baseReason = sanitizeAuthorFacingPauseText(strOf(rec.reason));
  const fullReason =
    recordOf(rec.auditRescueSuggestion)?.tool === 'run_audit_rescue'
      ? `${baseReason ? `${baseReason} · ` : ''}建议一键调用 run_audit_rescue 过审急救`
      : baseReason;
  const nv = projectNeedsVerificationSummaries(
    run.artifacts['review.latest'],
    rec,
    run.artifacts['needs_verification'],
  );
  return {
    kind: 'route-decision',
    decision: truncate(decision),
    reason: truncate(fullReason),
    ...(nv ? { needsVerificationCount: nv.count, needsVerification: nv.items } : {}),
  };
};

const WORLD_AXIS_LABELS: Readonly<Record<string, string>> = {
  physical: '物理',
  cognitive: '认知',
  emotional: '情绪',
  relational: '关系',
  factional: '阵营',
};
const PROMISE_ACTION_LABELS: Readonly<Record<string, string>> = {
  add_promise: '新增伏笔',
  add_beat: '登记推进',
  update_promise: '更新伏笔',
};
const FEEDBACK_LEDGER_KEY_LABELS: Readonly<Record<string, string>> = {
  'review.latest': '审读结论',
  emotion_verify_result: '情绪轨迹校验',
  completeness_verify_result: '完整性核查',
};

const compactLineProjector =
  (
    okText: (rec: Record<string, unknown>) => string,
    errText: (rec: Record<string, unknown>) => string,
  ): NodeArtifactProjector =>
  (_run, result) => {
    const rec = recordOf(result.artifact);
    return rec
      ? { kind: 'line', line: rec.ok === true ? okText(rec) : errText(rec) }
      : MISSING_SUMMARY;
  };

const worldExtractorProjector =
  (axis: string): NodeArtifactProjector =>
  (_run, result) => {
    const rec = recordOf(result.artifact);
    if (!rec) return MISSING_SUMMARY;
    const patches = Array.isArray(rec.patches) ? rec.patches : [];
    const subjects = Array.isArray(rec.subjects) ? rec.subjects.length : 0;
    const items = patches.flatMap((p) => {
      const pr = recordOf(p);
      if (!pr) return [];
      const base = `${strOf(pr.subjectId)} ${strOf(pr.path)} ${strOf(pr.op)}`.trim();
      const summary = strOf(pr.summary);
      return [summary ? `${truncate(base)}——${truncate(summary)}` : truncate(base)];
    });
    return {
      kind: 'items',
      label: `${WORLD_AXIS_LABELS[axis] ?? axis}轴提取：${patches.length} 条状态变化 · ${subjects} 主体`,
      items: items.slice(0, CHAIN_ARTIFACT_ITEMS_CAP),
      total: patches.length,
    };
  };

const worldMergeProjector: NodeArtifactProjector = (_run, result) => {
  const rec = recordOf(result.artifact);
  if (!rec) return MISSING_SUMMARY;
  const writes = Array.isArray(rec.writes) ? rec.writes.length : 0;
  const errors = Array.isArray(rec.writeErrors) ? rec.writeErrors.length : 0;
  return {
    kind: 'line',
    line: `世界状态落表：${writes} 片 · ${numCount(rec.totalPatches)} 条变更 · ${numCount(rec.totalSubjects)} 主体${errors > 0 ? ` · ${errors} 片写失败` : ''}`,
  };
};

const emotionVerifyProjector: NodeArtifactProjector = (_run, result) => {
  const rec = recordOf(result.artifact);
  if (!rec) return MISSING_SUMMARY;
  if (rec.degraded === true) {
    return {
      kind: 'line',
      line: `情绪轨迹校验：降级（${truncate(strOf(rec.degradationNote) || '数据源缺失')}）`,
    };
  }
  const flags = (Array.isArray(rec.flags) ? rec.flags : []).map((f) => String(f));
  const flagsText =
    flags.length > CHAIN_ARTIFACT_ITEMS_CAP
      ? `${flags.slice(0, CHAIN_ARTIFACT_ITEMS_CAP).join('、')}……等 ${flags.length} 项`
      : flags.join('、');
  const dtw =
    typeof rec.chapterDtwDistance === 'number' && Number.isFinite(rec.chapterDtwDistance)
      ? ` · DTW ${rec.chapterDtwDistance}`
      : '';
  return {
    kind: 'line',
    line: `情绪轨迹校验：${flags.length === 0 ? '无违规标记' : flagsText}${dtw}`,
  };
};

const promiseEmergenceProjector: NodeArtifactProjector = (_run, result) => {
  const rec = recordOf(result.artifact);
  if (!rec) return MISSING_SUMMARY;
  const actions = Array.isArray(rec.actions) ? rec.actions : [];
  if (actions.length === 0) {
    const skipped = strOf(rec.skipped);
    return {
      kind: 'line',
      line: `伏笔涌现：缺口 ${numCount(rec.gapsDetected)} · 无登记动作${skipped ? `（${truncate(skipped)}）` : ''}`,
    };
  }
  const items = actions.flatMap((a) => {
    const ar = recordOf(a);
    if (!ar) return [];
    const promise = recordOf(ar.promise);
    const beat = recordOf(ar.beat);
    const name =
      strOf(promise?.title) ||
      strOf(promise?.id) ||
      strOf(ar.beatId) ||
      strOf(ar.promiseId) ||
      strOf(beat?.id);
    const rawType = strOf(ar.type);
    const actionLabel = PROMISE_ACTION_LABELS[rawType] ?? rawType;
    return [`${actionLabel}${name ? ` · ${truncate(name)}` : ''}`];
  });
  const total = numCount(rec.actionsProduced) > 0 ? numCount(rec.actionsProduced) : actions.length;
  const stateNote =
    rec.writeError !== undefined ? '（写盘失败）' : rec.applied === true ? '（已落盘）' : '';
  return {
    kind: 'items',
    label: `伏笔涌现登记：${total} 项${stateNote}`,
    items: items.slice(0, CHAIN_ARTIFACT_ITEMS_CAP),
    total,
  };
};

const arcEmergenceProjector: NodeArtifactProjector = (_run, result) => {
  const rec = recordOf(result.artifact);
  if (!rec) return MISSING_SUMMARY;
  const beats = Array.isArray(rec.beats) ? rec.beats.length : 0;
  if (beats === 0) {
    const skipped = strOf(rec.skipped);
    return { kind: 'line', line: `弧节拍：0 条${skipped ? `（${truncate(skipped)}）` : ''}` };
  }
  return {
    kind: 'line',
    line: `弧节拍声明：${beats} 条（候选 线 ${numCount(rec.lineCandidates)} / 卷 ${numCount(rec.volumeCandidates)} / 成长 ${numCount(rec.growthCandidates)}）${rec.writeError !== undefined ? ' · 写盘失败' : ''}`,
  };
};

const chapterSummaryProjector: NodeArtifactProjector = (_run, result) => {
  const rec = recordOf(result.artifact);
  if (!rec) return MISSING_SUMMARY;
  if (rec.ok === true) {
    const firstLine = truncate(
      strOf(rec.summary)
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l.length > 0) ?? '',
    );
    return {
      kind: 'line',
      line: `章摘要已物化：~${numCount(rec.tokenEstimate)} tokens${rec.truncated === true ? '（截断）' : ''}${firstLine ? `——${firstLine}` : ''}`,
    };
  }
  return {
    kind: 'line',
    line: `章摘要降级：${truncate(strOf(rec.reason) || strOf(rec.summary) || 'unknown')}`,
  };
};

const storytimeDriftProjector: NodeArtifactProjector = (_run, result) => {
  const rec = recordOf(result.artifact);
  if (!rec) return MISSING_SUMMARY;
  if (rec.checked !== true)
    return {
      kind: 'line',
      line: `故事时间漂移守卫：跳过（${truncate(strOf(rec.skipped) || 'unknown')}）`,
    };
  const n = Array.isArray(rec.warnings) ? rec.warnings.length : 0;
  return {
    kind: 'line',
    line:
      n > 0 ? `故事时间漂移：${n} 条片段落在本章场窗外` : '故事时间漂移：0 告警（片段均在场窗内）',
  };
};

const mentionLedgerProjector = compactLineProjector(
  (rec) =>
    `出场台账：${numCount(rec.rowCount)} 行 · ${Array.isArray(rec.signals) ? rec.signals.length : 0} 条共现信号`,
  (rec) => `出场台账：跳过（${truncate(strOf(rec.reason) || 'unknown')}）`,
);

const storySyncProjector: NodeArtifactProjector = (_run, result) => {
  const rec = recordOf(result.artifact);
  if (!rec) return MISSING_SUMMARY;
  const n = Array.isArray(rec.patches) ? rec.patches.length : 0;
  return { kind: 'line', line: `正文反哺：${n} 条设定补丁——${truncate(strOf(rec.summary))}` };
};

const feedbackLedgerProjector: NodeArtifactProjector = (_run, result) => {
  const rec = recordOf(result.artifact);
  if (!rec) return MISSING_SUMMARY;
  const written = (Array.isArray(rec.written) ? rec.written : []).map((w) => {
    const key = String(w);
    return FEEDBACK_LEDGER_KEY_LABELS[key] ?? key;
  });
  if (written.length === 0)
    return {
      kind: 'line',
      line: `反馈台账：未写入（${truncate(strOf(rec.summary) || 'unknown')}）`,
    };
  return {
    kind: 'line',
    line: `反馈台账：${written.length}/${FEEDBACK_LEDGER_ARTIFACT_KEYS.length} 项已写（${written.join('、')}）`,
  };
};

const compactPostWriteExtractProjector = compactLineProjector(
  (rec) =>
    `精简写后提取：${numCount(rec.llmCallsUsed)} 次模型调用（${strOf(recordOf(rec.budgetDecision)?.mode) || 'auto-with-budget'}）${rec.entityChannelDegraded === true ? ' · 实体通道降级' : ''}`,
  (rec) => `精简写后提取失败：${truncate(strOf(rec.primaryError) || 'unknown')}`,
);

const compactPostWriteSettleProjector = compactLineProjector(
  (rec) => {
    const mode = strOf(rec.mode) || 'auto-with-budget';
    const st = typeof rec.effectiveStoryTime === 'number' ? ` · t=${rec.effectiveStoryTime}` : '';
    const errN = Array.isArray(rec.worldWriteErrors) ? rec.worldWriteErrors.length : 0;
    return `精简写后结算：完成（${mode}${st}${errN > 0 ? ` · ${errN} 条世界落表告警` : ''}）`;
  },
  (rec) =>
    `精简写后结算降级：${truncate(strOf(rec.error) || strOf(rec.primaryError) || 'unknown')}`,
);

interface ChainNodeArtifactSpec {
  /** 事件 role（mirror withNodeStreaming 接线的 yaml 角色名；纯代码节点 = nodeId 本身）。 */
  role: string;
  project: NodeArtifactProjector;
}

const CHAIN_NODE_ARTIFACT_SPECS: Record<string, ChainNodeArtifactSpec> = {
  'brief-compiler-node': { role: 'brief-compiler-node', project: briefCompilerProjector },
  'brief-reviewer-node': { role: 'brief-reviewer-agent', project: briefReviewerProjector },
  'revision-optimizer-node': {
    role: 'revision-optimizer-agent',
    project: revisionOptimizerProjector,
  },
  'draft-writer-agent': { role: 'draft-writer-agent', project: draftWriterProjector },
  'revision-guard-agent': { role: 'revision-guard-agent', project: revisionGuardProjector },
  'lint-node': { role: 'lint-node', project: lintProjector },
  'multi-review-agent': { role: 'multi-review-agent', project: multiReviewProjector },
  'completeness-verify-node': { role: 'completeness-verify-agent', project: completenessProjector },
  'route-agent': { role: 'route-agent', project: routeProjector },
  ...Object.fromEntries(
    ['physical', 'cognitive', 'emotional', 'relational', 'factional'].map((axis) => [
      `world-extractor-${axis}`,
      { role: `event-extractor-${axis}`, project: worldExtractorProjector(axis) },
    ]),
  ),
  'world-merge-node': { role: 'world-merge-node', project: worldMergeProjector },
  'emotion-verify-node': { role: 'emotion-verify-node', project: emotionVerifyProjector },
  'promise-emergence-node': { role: 'promise-emergence-agent', project: promiseEmergenceProjector },
  'arc-emergence-node': { role: 'arc-emergence-agent', project: arcEmergenceProjector },
  'chapter-summary-node': { role: 'chapter-summary-node', project: chapterSummaryProjector },
  'storytime-drift-node': { role: 'storytime-drift-node', project: storytimeDriftProjector },
  'mention-ledger-node': { role: 'mention-ledger-node', project: mentionLedgerProjector },
  'story-sync-agent': { role: 'story-sync-agent', project: storySyncProjector },
  'feedback-ledger-node': { role: 'feedback-ledger-node', project: feedbackLedgerProjector },
  // 8-step compact chapter chain (`COMPACT_CHAPTER_CHAIN_STEP_IDS`)
  'brief-plan': { role: 'brief-compiler-node', project: briefCompilerProjector },
  'draft-write': { role: 'draft-writer-agent', project: draftWriterProjector },
  'revision-guard': { role: 'revision-guard-agent', project: revisionGuardProjector },
  'deterministic-lint': { role: 'lint-node', project: lintProjector },
  'quality-review': { role: 'multi-review-agent', project: multiReviewProjector },
  'route-decide': { role: 'route-agent', project: routeProjector },
  'post-write-extract': { role: 'post-write-extract', project: compactPostWriteExtractProjector },
  'post-write-settle': { role: 'post-write-settle', project: compactPostWriteSettleProjector },
};

/** Resolves event role for a node id, falling back to the node id itself for unmapped nodes. */
export function chainNodeArtifactRoleOf(nodeId: string): string {
  return CHAIN_NODE_ARTIFACT_SPECS[nodeId]?.role ?? nodeId;
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const tryEmit = (
  emit: ChainNodeArtifactEmit,
  nodeId: string,
  role: string,
  summary: ChainNodeArtifactSummary,
): void => {
  try {
    emit({ nodeId, role, summary });
  } catch (err) {
    logger.debug({ nodeId, err: errMsg(err) }, 'chain-node-artifact: emit failed');
  }
};

/** Re-projects and emits an overwritten loop-through verdict artifact; never throws into the chain. */
export function emitChainNodeArtifactFor(
  nodeId: string,
  run: RunSnapshot,
  result: { stateKey: string; artifact: unknown },
  emit: ChainNodeArtifactEmit | undefined,
): void {
  const spec = emit ? CHAIN_NODE_ARTIFACT_SPECS[nodeId] : undefined;
  if (!spec || !emit) return;
  let summary: ChainNodeArtifactSummary = MISSING_SUMMARY;
  try {
    summary = spec.project(run, result);
  } catch (err) {
    logger.debug({ nodeId, err: errMsg(err) }, 'chain-node-artifact: overwrite re-emit degraded');
  }
  tryEmit(emit, nodeId, spec.role, summary);
}

/** Wraps a chain node to emit projected artifact summaries before `onNodeDone`; never breaks node execution. */
export function withNodeArtifact(
  def: ChainNodeDef,
  emit: ChainNodeArtifactEmit | undefined,
): ChainNodeDef {
  const spec = emit ? CHAIN_NODE_ARTIFACT_SPECS[def.id] : undefined;
  if (!spec || !emit) return def;
  return {
    ...def,
    node: {
      ...def.node,
      run: async (input: NodeRunInput): Promise<NodeResult> => {
        let result: NodeResult;
        try {
          result = await def.node.run(input);
        } catch (err) {
          if (!(err instanceof Error && err.name === 'AbortError'))
            tryEmit(emit, def.id, spec.role, errorChainNodeArtifactLine({ message: errMsg(err) }));
          throw err;
        }
        try {
          tryEmit(
            emit,
            def.id,
            spec.role,
            isErrorArtifactShape(result.artifact)
              ? errorChainNodeArtifactLine(result.artifact)
              : spec.project(input.run, result),
          );
        } catch (err) {
          logger.debug({ nodeId: def.id, err: errMsg(err) }, 'chain-node-artifact: degraded');
          tryEmit(emit, def.id, spec.role, MISSING_SUMMARY);
        }
        return result;
      },
    },
  };
}
