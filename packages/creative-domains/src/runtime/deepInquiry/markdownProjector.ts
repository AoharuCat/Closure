import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type {
  DeepInquiryRunSummary,
  InquiryContradictionView,
  InquiryDivergenceOptionView,
  InquiryNodeView,
  InquirySisterCardView,
  InquirySourceCitationView,
  LandingExecutionReport,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { sanitizeDiskName } from '@closure/shared-contracts/fs/naming';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { buildInquiryTrackFrontmatter } from './deepInquiryDualTrackGuard';
import { contradictionCategoryBadge } from './genreSisterTemplates';
import { extractCollisionFreeArtifactIdSegment } from './multiOpenConcurrency';
import type { StoredApplyPlanCandidate, StoredInquiryRunConfig } from './sqliteStore';

export const MAX_CARD_DELIVERY_BYTES = 1_048_576;

function sha256Hex(input: Uint8Array | string): string {
  return createHash('sha256').update(input).digest('hex');
}

export function formatDateStampYYYYMMDD(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

function sanitizeArtifactSegment(raw: string, fallback: string, maxLen = 48): string {
  const sanitized = sanitizeDiskName(raw.trim())
    .replace(/[\\/]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.\-]+|[.\-]+$/g, '')
    .slice(0, maxLen);
  if (!sanitized || sanitized === '.' || sanitized === '..') return fallback;
  return sanitized;
}

export function buildWorkspaceArtifactRelDir(
  kind: 'research' | 'reading',
  titleOrQuestion: string,
  shortId: string,
  nowMs = Date.now(),
): { slug: string; artifactDirRelPath: string } {
  const cleanSlug = sanitizeArtifactSegment(titleOrQuestion.slice(0, 32), 'inquiry', 28);
  const cleanId = extractCollisionFreeArtifactIdSegment(shortId, sanitizeArtifactSegment);
  const slug = `${formatDateStampYYYYMMDD(nowMs)}-${cleanSlug}-${cleanId}`;
  return { slug, artifactDirRelPath: `${kind}/${slug}` };
}

function writeArtifactFile(
  projectPath: string,
  artifactDirRelPath: string,
  relFile: string,
  content: string | Buffer,
): string {
  const root = path.resolve(projectPath);
  const fullRel = `${artifactDirRelPath.replace(/\\/g, '/')}/${relFile.replace(/\\/g, '/')}`;
  const fullAbs = path.join(root, fullRel);
  assertWithinProject(root, fullAbs);
  mkdirSync(path.dirname(fullAbs), { recursive: true });
  if (typeof content === 'string') {
    atomicWriteFileSync(fullAbs, content, 'utf8');
  } else {
    atomicWriteFileSync(fullAbs, content);
  }
  return fullRel;
}

/**
 * R52 Atomic Card Sealing: enforces <= 1 MiB single-file limit, writes via
 * `atomicWriteFileSync`, and re-reads disk bytes to verify SHA-256 integrity.
 */
export function sealCardDeliveryOnDisk(input: {
  projectPath: string;
  artifactDirRelPath: string;
  cardId: string;
  markdown: string;
}): {
  deliveryRelPath: string;
  deliverySha256: string;
  deliveryBytes: number;
} {
  const buf = Buffer.from(input.markdown, 'utf8');
  if (buf.byteLength > MAX_CARD_DELIVERY_BYTES) {
    throw new Error(
      `card-delivery-oversize-1mib: card ${input.cardId} is ${buf.byteLength} bytes (> ${MAX_CARD_DELIVERY_BYTES})`,
    );
  }
  const expectedSha = sha256Hex(buf);
  const safeCardFile = `${sanitizeArtifactSegment(input.cardId, 'card', 64)}.md`;
  const deliveryRelPath = writeArtifactFile(
    input.projectPath,
    input.artifactDirRelPath,
    `cards/${safeCardFile}`,
    buf,
  );

  const fullAbs = path.join(path.resolve(input.projectPath), deliveryRelPath);
  const diskBytes = readFileSync(fullAbs);
  const diskSha = sha256Hex(diskBytes);
  if (diskSha !== expectedSha || diskBytes.byteLength !== buf.byteLength) {
    throw new Error(`card-delivery-sha256-mismatch: card ${input.cardId}`);
  }

  return {
    deliveryRelPath,
    deliverySha256: diskSha,
    deliveryBytes: diskBytes.byteLength,
  };
}

/**
 * L2/L4 Resumability Verification: checks whether a card marked `'completed'`
 * still has an intact, SHA-256-verified `<= 1 MiB` delivery file on disk.
 */
export function verifySealedCardOnDisk(
  projectPath: string,
  card: InquirySisterCardView,
): { verified: boolean; markdown?: string } {
  if (card.status !== 'completed' || !card.deliveryRelPath || !card.deliverySha256) {
    return { verified: false };
  }
  const root = path.resolve(projectPath);
  const fullAbs = path.join(root, card.deliveryRelPath);
  try {
    assertWithinProject(root, fullAbs);
    if (!existsSync(fullAbs)) return { verified: false };
    const st = statSync(fullAbs);
    if (!st.isFile() || st.size > MAX_CARD_DELIVERY_BYTES) return { verified: false };
    const bytes = readFileSync(fullAbs);
    if (sha256Hex(bytes) !== card.deliverySha256) return { verified: false };
    return { verified: true, markdown: bytes.toString('utf8') };
  } catch {
    return { verified: false };
  }
}

export function projectInquiryBriefMarkdown(input: {
  summary: DeepInquiryRunSummary;
  config: StoredInquiryRunConfig;
}): string {
  const { summary, config } = input;
  const content = [
    `# 深度推演任务书：${summary.title}`,
    '',
    `- **Run ID**：\`${summary.runId}\``,
    `- **根问题**：${summary.rootQuestion}`,
    `- **题材专家组**：\`${summary.genrePreset}\``,
    `- **规模档位**：\`${summary.scalePreset}\`（深度 ${config.depth} / 并发调查员 ${config.sisterParallel}）`,
    ...(config.asOfEpisodeId ? [`- **时态 H 闸锚点**：\`${config.asOfEpisodeId}\``] : []),
    ...(config.povCharacterId ? [`- **视角认知锚点（POV）**：\`${config.povCharacterId}\``] : []),
    `- **动态租约预算**：${summary.unlimitedCeiling ? '无硬性静态上限（按实际结算）' : `软性护栏 ${summary.softCeilingTokens ?? 0} tokens`}`,
    `- **创建时间**：${new Date(summary.createdAtMs).toISOString()}`,
    '',
  ].join('\n');
  return writeArtifactFile(summary.projectPath, summary.artifactDirRelPath, '00-brief.md', content);
}

export function projectInquiryPlanMarkdown(input: {
  summary: DeepInquiryRunSummary;
  nodes: readonly InquiryNodeView[];
  cards: readonly InquirySisterCardView[];
}): string {
  const { summary, nodes, cards } = input;
  const subNodes = nodes.filter((n) => n.kind === 'card_pack' || n.kind === 'fork_branch');
  const lines = [
    `# 01 · 调查拆解计划：${summary.title}`,
    '',
    `> 根问题：${summary.rootQuestion}`,
    '',
    '## 子问题拆解（回答森林节点）',
    ...subNodes.map(
      (n, idx) =>
        `${idx + 1}. **${n.title}**（\`${n.nodeId}\`）\n   - 追问：${n.question}\n   - 覆盖状态：\`${n.coverageStatus ?? 'gap'}\`（关联卡片：${n.coveredByCardIds.join(', ') || '待指派'}）`,
    ),
    '',
    '## 平行调查员指派（Sister Network）',
    ...cards.map(
      (c, idx) => `${idx + 1}. **${c.sisterPersona}**（\`${c.cardId}\`）→ ${c.question}`,
    ),
    '',
  ];
  return writeArtifactFile(
    summary.projectPath,
    summary.artifactDirRelPath,
    '01-plan.md',
    lines.join('\n'),
  );
}

export function projectRedTeamRoundMarkdown(input: {
  summary: DeepInquiryRunSummary;
  round: number;
  contradictions: readonly InquiryContradictionView[];
  sources: readonly InquirySourceCitationView[];
}): string {
  const { summary, round, contradictions, sources } = input;
  const lines = [
    `# 红队独立质询与矛盾四分法回执（第 ${round} 轮）`,
    '',
    '## 一、 原典引文反幻觉抽检（`doc_verify`）',
    ...(sources.length === 0
      ? ['- 本轮无本地材料直接页码引文，仅做设定内在一致性审计。']
      : sources.map(
          (s) =>
            `- \`[${s.verifyStatus}]\` **${s.docTitle}**（声称页：${s.claimedPage ?? '-'} → 核实物理 p.${s.physicalPage ?? '-'} / 印刷 p.${s.printedPage ?? '-'}）：「${s.quoteExcerpt}」`,
        )),
    '',
    '## 二、 矛盾四分法分类与处置建议',
    ...(contradictions.length === 0
      ? ['- 未检出未解冲突，各项推演结论内在自洽。']
      : contradictions.map((c) => {
          const ruling = c.authorRuling
            ? `｜作者裁决：\`${c.authorRuling.disposition}\`${c.authorRuling.note ? `（${c.authorRuling.note}）` : ''}`
            : `｜建议分流：\`${c.recommendedDisposition}\``;
          return [
            `### ${contradictionCategoryBadge(c.category)} · ${c.title}（\`${c.contradictionId}\`，严重度：${c.severity}）`,
            `- **命题 A**：${c.claimA.text}${c.claimA.sourceRef ? ` _(${c.claimA.sourceRef})_` : ''}`,
            `- **命题 B**：${c.claimB.text}${c.claimB.sourceRef ? ` _(${c.claimB.sourceRef})_` : ''}`,
            ...(c.nwmDomainHint ? [`- **NWM 认知分域建议**：\`${c.nwmDomainHint}\``] : []),
            `- **处置方向**：\`${c.recommendedDisposition}\`${ruling}`,
            '',
          ].join('\n');
        })),
  ];
  return writeArtifactFile(
    summary.projectPath,
    summary.artifactDirRelPath,
    `red-team/round-${round}.md`,
    lines.join('\n'),
  );
}

export function projectAuthorRulingMarkdown(input: {
  summary: DeepInquiryRunSummary;
  selectedOptionIds?: readonly string[];
  contradictions: readonly InquiryContradictionView[];
  authorNote?: string;
}): string {
  const lines = [
    `# 作者拍板裁决记录：${input.summary.title}`,
    '',
    `- **记录时间**：${new Date().toISOString()}`,
    ...(input.selectedOptionIds?.length
      ? [`- **选定分歧路线**：${input.selectedOptionIds.map((id) => `\`${id}\``).join(', ')}`]
      : []),
    ...(input.authorNote ? [`- **作者批注**：${input.authorNote}`] : []),
    '',
    '## 矛盾裁决明细',
    ...input.contradictions
      .filter((c) => c.authorRuling !== undefined)
      .map(
        (c) =>
          `- **${c.title}**（\`${c.contradictionId}\`）→ \`${c.authorRuling!.disposition}\`${c.authorRuling!.overrideCategory ? `（重分类：${c.authorRuling!.overrideCategory}）` : ''}${c.authorRuling!.note ? `：${c.authorRuling!.note}` : ''}`,
      ),
    '',
  ];
  return writeArtifactFile(
    input.summary.projectPath,
    input.summary.artifactDirRelPath,
    'decisions/author-ruling.md',
    lines.join('\n'),
  );
}

export function projectFinalReportsAndSources(input: {
  summary: DeepInquiryRunSummary;
  nodes: readonly InquiryNodeView[];
  cards: readonly InquirySisterCardView[];
  contradictions: readonly InquiryContradictionView[];
  divergenceOptions: readonly InquiryDivergenceOptionView[];
  sources: readonly InquirySourceCitationView[];
  narrativeReportMarkdown: string;
  applyPlanCandidates: readonly StoredApplyPlanCandidate[];
}): {
  narrativeReportMarkdown: string;
  auditReportMarkdown: string;
  reportRelPath: string;
  auditRelPath: string;
  sourcesRelPath: string;
  applyPlanRelPath: string;
} {
  const { summary, nodes, cards, contradictions, divergenceOptions, sources, applyPlanCandidates } =
    input;

  const resolveEffectiveBucket = (
    c: InquiryContradictionView,
  ): 'tension' | 'partition' | 'ambiguity' | 'revise' | 'other' => {
    const ruledDisposition = c.authorRuling?.disposition;
    if (ruledDisposition) {
      if (ruledDisposition === 'preserve_tension') return 'tension';
      if (ruledDisposition === 'partition_cognition') return 'partition';
      if (ruledDisposition === 'concede_ambiguity') return 'ambiguity';
      if (ruledDisposition === 'accept_and_revise') return 'revise';
      return 'other';
    }
    const effectiveCategory = c.authorRuling?.overrideCategory ?? c.category;
    if (
      c.recommendedDisposition === 'preserve_tension' ||
      effectiveCategory === 'dramatic_tension'
    ) {
      return 'tension';
    }
    if (
      c.recommendedDisposition === 'partition_cognition' ||
      effectiveCategory === 'subjective_cognition'
    ) {
      return 'partition';
    }
    if (
      c.recommendedDisposition === 'concede_ambiguity' ||
      effectiveCategory === 'poetic_ambiguity'
    ) {
      return 'ambiguity';
    }
    if (c.recommendedDisposition === 'accept_and_revise' || effectiveCategory === 'fact_error') {
      return 'revise';
    }
    return 'other';
  };

  const tensions: InquiryContradictionView[] = [];
  const partitions: InquiryContradictionView[] = [];
  const ambiguities: InquiryContradictionView[] = [];
  const revisions: InquiryContradictionView[] = [];
  for (const c of contradictions) {
    const bucket = resolveEffectiveBucket(c);
    if (bucket === 'tension') tensions.push(c);
    else if (bucket === 'partition') partitions.push(c);
    else if (bucket === 'ambiguity') ambiguities.push(c);
    else if (bucket === 'revise') revisions.push(c);
  }

  const appendixBlocks: string[] = [];
  if (tensions.length > 0) {
    appendixBlocks.push(
      '## 🔥 戏剧张力源保护清单（严禁在后续润色中抹平）',
      ...tensions.map(
        (t) =>
          `- **[🔥戏剧张力源] ${t.title}**：保留「${t.claimA.text}」与「${t.claimB.text}」之间的拉扯冲突。`,
      ),
      '',
    );
  }
  if (revisions.length > 0) {
    appendixBlocks.push(
      '## 🛠️ 修订补丁与设定对齐清单',
      ...revisions.map(
        (r) =>
          `- **[🛠️修订补丁] ${r.title}**：按修订结论对齐「${r.claimA.text}」与「${r.claimB.text}」${r.authorRuling?.note ? `（作者批注：${r.authorRuling.note}）` : ''}。`,
      ),
      '',
    );
  }
  if (partitions.length > 0) {
    appendixBlocks.push(
      '## 🎭 角色主观认知分域（NWM 四域防穿帮）',
      ...partitions.map(
        (p) =>
          `- **[🎭主观认知分域 · \`${p.nwmDomainHint ?? 'character_belief'}\`] ${p.title}**：表层/信念为「${p.claimA.text}」，潜台词/底牌为「${p.claimB.text}」。`,
      ),
      '',
    );
  }
  if (ambiguities.length > 0) {
    appendixBlocks.push(
      '## 🌙 诗意留白与未解之谜',
      ...ambiguities.map(
        (a) => `- **[🌙诗意留白] ${a.title}**：刻意保留多重解释空间，不强打机械圆谎补丁。`,
      ),
      '',
    );
  }
  if (divergenceOptions.length > 0) {
    appendixBlocks.push(
      '## 🌿 剧情与设定分歧方案对照',
      ...divergenceOptions.map(
        (o) =>
          `### ${o.recommended ? '⭐ ' : ''}${o.title}（\`${o.optionId}\`）\n${o.summary}\n- **收益**：${o.pros.join('；')}\n- **代价/风险**：${o.cons.join('；')}${o.affectedChaptersHint ? `\n- **波及章节**：${o.affectedChaptersHint}` : ''}`,
      ),
      '',
    );
  }

  const fullNarrativeReport = [
    input.narrativeReportMarkdown.trim(),
    ...(appendixBlocks.length > 0 ? ['', ...appendixBlocks] : []),
  ].join('\n');

  const auditLines = [
    `# 严谨考据与双闭环审计报告：${summary.title}`,
    '',
    `- **Run ID**：\`${summary.runId}\`｜**双闭环轮次**：${summary.dualLoopRound}｜**累计结算 Token**：${summary.tokensSettled}`,
    '',
    '## 一、 回答森林 `covered_by` 机械对账矩阵',
    '| 节点 ID | 子问题标题 | 覆盖状态 | 交付卡片 (`covered_by`) |',
    '| --- | --- | --- | --- |',
    ...nodes
      .filter((n) => n.kind === 'card_pack' || n.kind === 'fork_branch')
      .map(
        (n) =>
          `| \`${n.nodeId}\` | ${n.title.replace(/\|/g, '\\|')} | \`${n.coverageStatus ?? 'verified'}\` | ${n.coveredByCardIds.map((id) => `\`${id}\``).join(', ') || '—'} |`,
      ),
    '',
    '## 二、 平行卡片 R52 SHA-256 封存台账',
    '| 卡片 ID | 调查员角色 | 状态 | 字节数 | SHA-256 前缀 | 路径 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...cards.map(
      (c) =>
        `| \`${c.cardId}\` | ${c.sisterPersona.replace(/\|/g, '\\|')} | \`${c.status}\` | ${c.deliveryBytes ?? 0} | \`${(c.deliverySha256 ?? '').slice(0, 12) || '—'}\` | \`${c.deliveryRelPath ?? '—'}\` |`,
    ),
    '',
    '## 三、 原典页码反幻觉校验表（`doc_verify`）',
    ...(sources.length === 0
      ? ['_本轮无外部或材料库逐字页码引用。_']
      : [
          '| 引用 ID | 文档 | 校验状态 | 声称页 | 物理页 / 印刷页 | 摘录 |',
          '| --- | --- | --- | --- | --- | --- |',
          ...sources.map(
            (s) =>
              `| \`${s.citationId}\` | ${s.docTitle.replace(/\|/g, '\\|')} | \`${s.verifyStatus}\` | ${s.claimedPage ?? '—'} | p.${s.physicalPage ?? '—'} / ${s.printedPage ?? '—'} | ${s.quoteExcerpt.slice(0, 60).replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`,
          ),
        ]),
    '',
    '## 四、 红队矛盾四分法分流明细',
    ...(contradictions.length === 0
      ? ['_零未处置冲突。_']
      : contradictions.map(
          (c) =>
            `- **${contradictionCategoryBadge(c.authorRuling?.overrideCategory ?? c.category)} ${c.title}** → 处置：\`${c.authorRuling?.disposition ?? c.recommendedDisposition}\``,
        )),
    '',
  ].join('\n');

  const sourcesMarkdown = [
    `# 信源与原典索引（SOURCES）：${summary.title}`,
    '',
    ...(sources.length === 0
      ? ['- 本次推演主要基于项目现有上下文与内部逻辑推演，未产生外部文献摘录。']
      : sources.map(
          (s, idx) =>
            `${idx + 1}. **[${s.verifyStatus}] ${s.docTitle}**（\`${s.docId}\`，物理 p.${s.physicalPage ?? '?'} / 印刷 p.${s.printedPage ?? '?'}）\n   > ${s.quoteExcerpt}`,
        )),
    '',
  ].join('\n');

  const reportWithFrontmatter = fullNarrativeReport.startsWith('---\n')
    ? fullNarrativeReport
    : `${buildInquiryTrackFrontmatter({ effectiveRatingTrack: summary.ratingTrack, targetChapterId: summary.targetChapterId })}${fullNarrativeReport}`;
  const reportRelPath = writeArtifactFile(
    summary.projectPath,
    summary.artifactDirRelPath,
    'REPORT.md',
    reportWithFrontmatter,
  );
  const auditRelPath = writeArtifactFile(
    summary.projectPath,
    summary.artifactDirRelPath,
    'AUDIT_REPORT.md',
    auditLines,
  );
  const sourcesRelPath = writeArtifactFile(
    summary.projectPath,
    summary.artifactDirRelPath,
    'SOURCES.md',
    sourcesMarkdown,
  );
  const applyPlanRelPath = writeArtifactFile(
    summary.projectPath,
    summary.artifactDirRelPath,
    'APPLY_PLAN.json',
    JSON.stringify(
      {
        version: 1,
        runId: summary.runId,
        generatedAtMs: Date.now(),
        candidates: applyPlanCandidates,
      },
      null,
      2,
    ),
  );

  return {
    narrativeReportMarkdown: reportWithFrontmatter,
    auditReportMarkdown: auditLines,
    reportRelPath,
    auditRelPath,
    sourcesRelPath,
    applyPlanRelPath,
  };
}

export function formatLandingExecutionReportMarkdown(
  summary: DeepInquiryRunSummary,
  report: LandingExecutionReport,
): string {
  const domainLines =
    report.appliedDomains.length > 0
      ? report.appliedDomains.map(
          (d) =>
            `- **${d.domain}**（${d.itemCount} 项）：${d.summary}${
              d.affectedIds.length > 0 ? ` — IDs: \`${d.affectedIds.join('`, `')}\`` : ''
            }`,
        )
      : ['- （本次无变更域写入）'];
  const skippedLines =
    report.skippedLockedItems.length > 0
      ? report.skippedLockedItems.map(
          (s) => `- [${s.domain}] \`${s.itemId}\` (${s.reason})${s.label ? `：${s.label}` : ''}`,
        )
      : ['- 无跳过锁定条目'];
  return [
    `# 深度推演审定落盘执行报告：${summary.title}`,
    '',
    `- **Run ID**：\`${report.runId}\``,
    `- **落盘时间**：${new Date(report.appliedAtMs).toISOString()}`,
    `- **本地历史快照 ID**：\`${report.snapshotId}\``,
    `- **锁策略**：\`${report.lockPolicy}\``,
    `- **设定档案留档路径**：\`${report.reportFilePath}\``,
    ...(report.storyDecisionId ? [`- **关联创作决议 ID**：\`${report.storyDecisionId}\``] : []),
    '',
    '## 已落盘权威域',
    ...domainLines,
    '',
    '## 变更摘要（Diff Summary）',
    report.diffSummaryMarkdown || '（无增量摘要）',
    '',
    '## 跳过锁定项',
    ...skippedLines,
    '',
    '## 异常记录',
    ...(report.errors.length > 0 ? report.errors.map((e) => `- ${e}`) : ['- 无错误']),
  ].join('\n');
}

export function projectLandingExecutionReportArtifacts(
  summary: DeepInquiryRunSummary,
  report: LandingExecutionReport,
): { landingReportRelPath: string; markdown: string } {
  const markdown = formatLandingExecutionReportMarkdown(summary, report);
  const { projectPath, artifactDirRelPath } = summary;
  return {
    landingReportRelPath: writeArtifactFile(
      projectPath,
      artifactDirRelPath,
      'LANDING_REPORT.md',
      markdown,
    ),
    markdown,
  };
}
