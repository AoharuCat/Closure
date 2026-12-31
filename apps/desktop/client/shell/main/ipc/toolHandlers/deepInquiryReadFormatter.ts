import { existsSync } from 'node:fs';
import path from 'node:path';
import type {
  BranchDryRunMergeReport,
  DeepInquiryBranchMetadata,
  DeepInquiryDetailResult,
  DeepInquiryReadSection,
} from '@closure/shared-contracts';
import { sliceTextByUtf8Budget } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpMcpPayloadGuard';
import { stripRestrictedTextBlocks } from '@closure/shell-core/core/restrictedBlockSanitizer';

type BranchConflictItem = BranchDryRunMergeReport['conflicts'][number];

export const DEEP_INQUIRY_READ_DEFAULT_MAX_CHARS = 3200;
export const DEEP_INQUIRY_READ_PAGE_MAX_UTF8_BYTES = 10_500;
export const DEEP_INQUIRY_READ_SUMMARY_MAX_UTF8_BYTES = 9_500;

const ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;

export interface FormatDeepInquiryReadInput {
  readonly projectDir: string;
  readonly detail: DeepInquiryDetailResult;
  readonly branchMetadata?: DeepInquiryBranchMetadata;
  readonly liveBranchReport?: BranchDryRunMergeReport;
  readonly includeApplyPlanCandidates: boolean;
  readonly allowAdult: boolean;
  readonly section?: DeepInquiryReadSection;
  readonly offsetChar?: number;
  readonly maxChars?: number;
  readonly branchId?: string;
  readonly formatConflictLine: (conflict: BranchConflictItem, prefix: string) => string;
}

export interface FormattedDeepInquiryReadResult {
  readonly output: string;
  readonly paginationMeta: {
    readonly section: DeepInquiryReadSection;
    readonly offsetChar: number;
    readonly returnedChars: number;
    readonly totalChars: number;
    readonly hasMore: boolean;
    readonly nextOffsetChar?: number;
    readonly branchId?: string;
    readonly archiveRelPath?: string;
  };
}

function sanitize(text: string, allowAdult: boolean): string {
  return allowAdult ? text : stripRestrictedTextBlocks(text, ADULT_PRUNE);
}

function clipText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  let end = maxChars;
  if (end > 0 && /[\uD800-\uDBFF]/.test(trimmed[end - 1]!)) end -= 1;
  return `${trimmed.slice(0, end)}…`;
}

function normalizeResearchRelPath(projectDir: string, candidate: string): string | undefined {
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  const resolvedRoot = path.resolve(projectDir);
  const resolvedCandidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(resolvedRoot, trimmed);
  const rel = path.relative(resolvedRoot, resolvedCandidate).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  if (!/^research\//i.test(rel)) return undefined;
  return rel;
}

function resolveProjectResearchArchiveRelPath(
  projectDir: string,
  detail: DeepInquiryDetailResult,
): string | undefined {
  const landed = detail.landingExecutionReport?.reportFilePath;
  if (typeof landed === 'string') {
    const normalized = normalizeResearchRelPath(projectDir, landed);
    if (normalized) return normalized;
  }
  for (const entry of detail.paths ?? []) {
    const rec = entry as unknown as Record<string, unknown>;
    const p =
      typeof rec.relPath === 'string'
        ? rec.relPath
        : typeof rec.path === 'string'
          ? rec.path
          : undefined;
    if (!p) continue;
    const normalized = normalizeResearchRelPath(projectDir, p);
    if (normalized && /REPORT\.md$/i.test(normalized)) return normalized;
  }
  const slug = detail.run?.slug?.trim();
  if (slug) {
    const rel = `research/${slug}/REPORT.md`;
    if (existsSync(path.join(projectDir, rel))) return rel;
  }
  return undefined;
}

function buildBranchLines(
  branchMetadata: DeepInquiryBranchMetadata | undefined,
  liveBranchReport: BranchDryRunMergeReport | undefined,
  formatConflictLine: (c: BranchConflictItem, prefix: string) => string,
  compact: boolean,
): string[] {
  if (!branchMetadata?.branchName) return [];
  const fileLimit = compact ? 8 : 25;
  const conflictLimit = compact ? 3 : 25;
  const lines: string[] = [
    '',
    '## 影子分支工作区与三方合并预览（Shadow Branch）',
    `- 工作区模式：${branchMetadata.workspaceMode} · 分支：${branchMetadata.branchName} · 合并状态：${branchMetadata.mergeStatus} · 提交数：${branchMetadata.commitCount} · 派生日志：${branchMetadata.journalOpCount}`,
  ];
  if (!liveBranchReport) return lines;
  lines.push(
    `- 实时三方合并预览：status=${liveBranchReport.status} · canDirectMerge=${liveBranchReport.canDirectMerge} · 变更文件=${liveBranchReport.changedFiles.length} · 冲突=${liveBranchReport.conflicts.length}（其中锁定字段冲突=${liveBranchReport.lockedConflictCount}）`,
  );
  if (liveBranchReport.domainChanges.length > 0) {
    lines.push(
      `- 影响领域：${liveBranchReport.domainChanges.map((d) => `${d.domain}(+${d.added}/~${d.modified}/-${d.deleted})`).join('、')}`,
    );
  }
  if (liveBranchReport.changedFiles.length > 0) {
    lines.push(
      ...liveBranchReport.changedFiles
        .slice(0, fileLimit)
        .map(
          (f) =>
            `  · [${f.status}] ${f.filePath} (${f.domain}, +${f.addedLines}/-${f.removedLines})`,
        ),
    );
    if (liveBranchReport.changedFiles.length > fileLimit) {
      lines.push(
        `  · …其余 ${liveBranchReport.changedFiles.length - fileLimit} 个变更文件请调用 deep_inquiry_read({ runId, section: "branch" }) 查看。`,
      );
    }
  }
  if (liveBranchReport.conflicts.length > 0) {
    lines.push('- 待作者确认冲突明细：');
    for (const c of liveBranchReport.conflicts.slice(0, conflictLimit)) {
      lines.push(formatConflictLine(c, '  ·'));
    }
    if (liveBranchReport.conflicts.length > conflictLimit) {
      lines.push(
        `  · …其余 ${liveBranchReport.conflicts.length - conflictLimit} 项冲突请调用 deep_inquiry_read({ runId, section: "branch" }) 查看。`,
      );
    }
    lines.push(
      '- 合并指引：存在未解决冲突或锁定字段保护，请先向作者清晰呈现上述冲突项与方案，取得作者逐项裁决后再调用 deep_inquiry_merge({ runId, selection: { resolutions, allowLockedOverride, ... } })，或若作者决定放弃分支则调 deep_inquiry_discard_branch。',
    );
  } else if (liveBranchReport.canDirectMerge) {
    lines.push(
      '- 合并指引：当前分支 0 冲突，可直接引导作者一键合并，或在作者确认后调用 deep_inquiry_merge({ runId, requireCleanDirectMerge: true }) 合入主项目。',
    );
  }
  return lines;
}

function buildSectionRawBody(
  section: Exclude<DeepInquiryReadSection, 'summary'>,
  input: FormatDeepInquiryReadInput,
): string {
  const { detail, branchMetadata, liveBranchReport, branchId, formatConflictLine } = input;
  switch (section) {
    case 'narrative':
      return detail.narrativeReportMarkdown?.trim() || '（暂无故事圣经体正文报告）';
    case 'audit':
      return detail.auditReportMarkdown?.trim() || '（暂无严谨考据体报告）';
    case 'candidates': {
      const list = detail.applyPlanCandidates ?? [];
      if (list.length === 0) return '（无结构化提案候选）';
      return list
        .map(
          (c, i) =>
            `${i + 1}. [${c.candidateId}] (${c.creativeField ?? c.targetKind}) ${c.title}\n   ${c.summary}`,
        )
        .join('\n');
    }
    case 'contradictions': {
      if (detail.contradictions.length === 0) return '（无矛盾与张力记录）';
      return detail.contradictions
        .map((c, i) => {
          const rec = c as unknown as { description?: string; detail?: string };
          const extra = rec.description?.trim() || rec.detail?.trim();
          return `${i + 1}. [${c.category} -> ${c.authorRuling?.disposition ?? c.recommendedDisposition}] ${c.title}${extra ? `\n   ${extra}` : ''}`;
        })
        .join('\n');
    }
    case 'options': {
      if (detail.divergenceOptions.length === 0) return '（无分歧方案）';
      return detail.divergenceOptions
        .map(
          (o, i) =>
            `${i + 1}. [${o.optionId}${o.recommended ? ' · 推荐' : ''}] ${o.title}\n   ${o.summary}`,
        )
        .join('\n');
    }
    case 'branch': {
      const parts: string[] = [];
      const bLines = buildBranchLines(branchMetadata, liveBranchReport, formatConflictLine, false);
      if (bLines.length > 0) parts.push(bLines.join('\n').trim());
      const filterId = branchId?.trim();
      const cards = filterId
        ? detail.cards.filter(
            (c) => c.cardId === filterId || c.nodeId === filterId || c.sisterId === filterId,
          )
        : detail.cards;
      const nodes = filterId ? detail.nodes.filter((n) => n.nodeId === filterId) : detail.nodes;
      if (nodes.length > 0) {
        parts.push(
          '## 推演分支节点',
          ...nodes.map(
            (n) =>
              `- [${n.nodeId}] (${n.status}) ${n.title}：${n.summaryExcerpt?.trim() || n.question}`,
          ),
        );
      }
      if (cards.length > 0) {
        parts.push(
          '## 分支实证卡详情',
          ...cards.map(
            (c) =>
              `### [${c.cardId}] ${c.sisterPersona}（node=${c.nodeId}，status=${c.status}）\n问题：${c.question}\n${c.sealedBodyMarkdown?.trim() || c.summaryExcerpt?.trim() || '（无正文摘要）'}`,
          ),
        );
      }
      if (parts.length === 0) {
        return filterId
          ? `未找到匹配 branchId="${filterId}" 的分支或实证卡。`
          : '（当前运行无分支明细）';
      }
      return parts.join('\n\n');
    }
  }
}

export function formatDeepInquiryReadOutput(
  input: FormatDeepInquiryReadInput,
): FormattedDeepInquiryReadResult {
  const { detail, allowAdult, branchMetadata, liveBranchReport, formatConflictLine } = input;
  const run = detail.run!;
  const readableTitle = run.title?.trim() || '深度推演报告';
  const inquiryRef = /^[A-Za-z0-9][A-Za-z0-9_-]{1,127}$/.test(run.runId)
    ? `closure-ref://inquiry/${run.runId}`
    : undefined;
  const archiveRelPath = resolveProjectResearchArchiveRelPath(input.projectDir, detail);
  const section: DeepInquiryReadSection = input.section ?? 'summary';

  if (section !== 'summary') {
    const rawBody = buildSectionRawBody(section, input);
    const sanitizedFull = sanitize(rawBody, allowAdult);
    const totalChars = sanitizedFull.length;
    const safeOffset = Math.min(Math.max(0, Math.floor(input.offsetChar ?? 0)), totalChars);
    const requestedMaxChars = Math.max(
      500,
      Math.min(24_000, Math.floor(input.maxChars ?? DEEP_INQUIRY_READ_DEFAULT_MAX_CHARS)),
    );
    const header = `# 深度推演分段读取：${readableTitle}（section=${section}${input.branchId ? ` · branchId=${input.branchId}` : ''}）\n- 内部运行 ID（仅工具调用使用）：${run.runId}`;
    const remaining = sanitizedFull.slice(safeOffset);
    const sliced = sliceTextByUtf8Budget(
      remaining,
      requestedMaxChars,
      DEEP_INQUIRY_READ_PAGE_MAX_UTF8_BYTES,
      { preferLineBoundary: true },
    );
    let keptChars = sliced.keptChars;
    let sliceText = sliced.text;
    if (remaining.length > 0 && keptChars === 0) {
      keptChars = /[\uD800-\uDBFF]/.test(remaining[0]!) && remaining.length > 1 ? 2 : 1;
      sliceText = remaining.slice(0, keptChars);
    }
    const nextOffsetChar = safeOffset + keptChars;
    const hasMore = nextOffsetChar < totalChars;
    const footer = hasMore
      ? `[分页信息：section=${section} | offsetChar=${safeOffset} | returnedChars=${keptChars} | totalChars=${totalChars} | hasMore=true | nextOffsetChar=${nextOffsetChar}。续读请调用 deep_inquiry_read({ runId: "${run.runId}", section: "${section}", offsetChar: ${nextOffsetChar}, maxChars: ${requestedMaxChars}${input.branchId ? `, branchId: "${input.branchId}"` : ''} })，勿猜测 .closure/ 路径。]`
      : `[分页信息：section=${section} | offsetChar=${safeOffset} | returnedChars=${keptChars} | totalChars=${totalChars} | hasMore=false（本节已读完）。]`;
    const output = sanitize(`${header}\n\n${sliceText}\n\n${footer}`, allowAdult);
    return {
      output,
      paginationMeta: {
        section,
        offsetChar: safeOffset,
        returnedChars: keptChars,
        totalChars,
        hasMore,
        ...(hasMore ? { nextOffsetChar } : {}),
        ...(input.branchId ? { branchId: input.branchId } : {}),
        ...(archiveRelPath ? { archiveRelPath } : {}),
      },
    };
  }

  const candidates = detail.applyPlanCandidates ?? [];
  const candidateTotal = detail.applyPlanCandidateCount ?? candidates.length;
  const narrativeClean = sanitize(detail.narrativeReportMarkdown ?? '', allowAdult);
  const auditClean = sanitize(detail.auditReportMarkdown ?? '', allowAdult);

  const summaryLines: string[] = [
    `# 深度推演结果（紧凑总览）：${readableTitle}`,
    ...(inquiryRef
      ? [
          `- 站内引用：[${readableTitle}](${inquiryRef})`,
          '- 引用提示：下文内部 ID（runId / optionId / candidateId）仅用于后续工具调用，向作者汇报请使用可读标题与上述 closure-ref:// 链接，勿暴露内部 ID 或本地路径。',
        ]
      : [
          '- 引用提示：下文内部 ID（runId / optionId / candidateId）仅用于后续工具调用，向作者汇报请使用可读标题，勿暴露内部 ID 或本地路径。',
        ]),
    `- 内部运行 ID（仅工具调用使用）：${run.runId}`,
    `- 状态：${run.status} / 阶段：${run.currentPhase}`,
    `- 统计：分支节点 ${detail.nodes.length} · 实证卡 ${detail.cards.length} · 矛盾 ${detail.contradictions.length} · 分歧方案 ${detail.divergenceOptions.length} · 结构化提案候选 ${candidateTotal}`,
    ...(detail.coverageAudit
      ? [
          `- 语义覆盖率审计：闭环率 ${detail.coverageAudit.overallClosureRate}%（节点 ${detail.coverageAudit.completedNodes}/${detail.coverageAudit.totalNodes}，封存卡 ${detail.coverageAudit.verifiedCards}/${detail.coverageAudit.totalCards}，隐含前提 ${detail.coverageAudit.presuppositionSymptoms.length}，盲区 ${detail.coverageAudit.blindSpots.length}）`,
        ]
      : []),
    ...(detail.livingGapTree?.compactMarkdown
      ? ['', clipText(sanitize(detail.livingGapTree.compactMarkdown, allowAdult), 600)]
      : []),
    ...(detail.landingExecutionReport
      ? [`- 已审定落盘快照：${detail.landingExecutionReport.snapshotId}`]
      : []),
    ...(archiveRelPath
      ? [`- 归档报告相对路径（仅内部读取工具使用，勿向作者暴露本地路径）：${archiveRelPath}`]
      : []),
    ...buildBranchLines(branchMetadata, liveBranchReport, formatConflictLine, true),
    '',
    `## 矛盾与张力（共 ${detail.contradictions.length} 条）`,
    ...(detail.contradictions.length > 0
      ? [
          ...detail.contradictions
            .slice(0, 5)
            .map(
              (c) =>
                `- [${c.category} -> ${c.authorRuling?.disposition ?? c.recommendedDisposition}] ${clipText(c.title, 70)}`,
            ),
          ...(detail.contradictions.length > 5
            ? [
                `- …其余 ${detail.contradictions.length - 5} 条请用 section="contradictions" 分页查看。`,
              ]
            : []),
        ]
      : ['- （无矛盾记录）']),
    '',
    `## 分歧方案（共 ${detail.divergenceOptions.length} 条）`,
    ...(detail.divergenceOptions.length > 0
      ? [
          ...detail.divergenceOptions
            .slice(0, 5)
            .map(
              (o) =>
                `- [${o.optionId}${o.recommended ? ' · 推荐' : ''}] ${clipText(o.title, 60)}：${clipText(o.summary, 60)}`,
            ),
          ...(detail.divergenceOptions.length > 5
            ? [`- …其余 ${detail.divergenceOptions.length - 5} 条请用 section="options" 分页查看。`]
            : []),
        ]
      : ['- （无分歧方案）']),
    '',
    `## 结构化提案候选（共 ${candidateTotal} 项）`,
    ...(input.includeApplyPlanCandidates && candidates.length > 0
      ? [
          ...candidates
            .slice(0, 15)
            .map(
              (c) =>
                `- [${c.candidateId}] (${c.creativeField ?? c.targetKind}) ${clipText(c.title, 60)}`,
            ),
          ...(candidates.length > 15
            ? [`- …其余 ${candidates.length - 15} 项请用 section="candidates" 分页查看完整摘要。`]
            : []),
        ]
      : [
          candidateTotal > 0
            ? `- 共 ${candidateTotal} 项候选，请用 section="candidates" 查看。`
            : '- （无提案候选）',
        ]),
    '',
    `## 故事圣经体报告摘要（全文共 ${narrativeClean.length} 字符）`,
    clipText(narrativeClean, 700) || '（暂无正文报告）',
    ...(auditClean
      ? [`\n- 严谨考据体报告：全文共 ${auditClean.length} 字符，请用 section="audit" 分段读取。`]
      : []),
  ];

  const navFooter = [
    '',
    '## 分节与分页读取指引',
    `- 请按需调用 deep_inquiry_read({ runId: "${run.runId}", section, offsetChar, maxChars }) 续读，切勿猜测 .closure/ 路径或外部临时文件。`,
    '- 可用 section：narrative（故事圣经正文）| audit（严谨考据报告）| candidates（全部提案候选详情）| contradictions（矛盾详情）| options（分歧方案）| branch（影子分支与实证卡，可传 branchId）。',
  ].join('\n');

  const rawBody = sanitize(summaryLines.join('\n'), allowAdult);
  const footerBytes = Buffer.byteLength(navFooter, 'utf8');
  const maxBodyBytes = Math.max(1024, DEEP_INQUIRY_READ_SUMMARY_MAX_UTF8_BYTES - footerBytes - 64);
  const bounded = sliceTextByUtf8Budget(rawBody, rawBody.length, maxBodyBytes, {
    preferLineBoundary: true,
  });
  const finalBody = bounded.truncated
    ? `${bounded.text}\n…（总览已按字节预算紧凑截断）`
    : bounded.text;
  const output = sanitize(`${finalBody}${navFooter}`, allowAdult);

  return {
    output,
    paginationMeta: {
      section: 'summary',
      offsetChar: 0,
      returnedChars: output.length,
      totalChars: output.length,
      hasMore: false,
      ...(archiveRelPath ? { archiveRelPath } : {}),
    },
  };
}
