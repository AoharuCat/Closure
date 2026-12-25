import {
  coverageMapAuditReportSchema,
  type CoverageDimensionAudit,
  type CoverageMapAuditReport,
  type InquiryContradictionView,
  type InquiryDivergenceOptionView,
  type InquiryNodeView,
  type InquiryPathEntry,
  type InquirySisterCardView,
  type InquirySourceCitationView,
  type LivingGapTreeSnapshot,
  type PresuppositionSymptom,
  type WorldbuildingCoverageScores,
} from '@closure/shared-contracts';
import {
  estimateTextTokens,
  extractStructuredJson,
  type DynamicRequestLeaseTracker,
  type InquiryModelDriver,
} from './modelDriver';

export type CoverageDimensionKey = keyof WorldbuildingCoverageScores;

interface DimensionDescriptor {
  readonly key: CoverageDimensionKey;
  readonly label: string;
  readonly sisterIdPrefixes: readonly string[];
  readonly anchorDomains: readonly string[];
  readonly defaultPremise: string;
  readonly defaultRisk: string;
  readonly defaultProbe: string;
}

const COVERAGE_DIMENSIONS: readonly DimensionDescriptor[] = [
  {
    key: 'rulesAndCost',
    label: '核心法则与代价耦合',
    sisterIdPrefixes: ['wb-rules-cost', 'mys-timeline-ledger', 'lore-canon-verifier'],
    anchorDomains: [
      'rules',
      'cost',
      'power',
      'magic',
      'tech',
      'world_constitution',
      'rulesAndCost',
    ],
    defaultPremise: '默认力量/制度体系可以稳定运转而无需承担不可逆代价或失效边界',
    defaultRisk: '后续写章易滑向无代价超模或机械降神，削弱核心冲突可信度',
    defaultProbe: '检验核心法则的失效条件、不可逆代价与被排斥群体（公理四问）',
  },
  {
    key: 'factionsAndStakes',
    label: '势力生态与利益链',
    sisterIdPrefixes: [
      'wb-factions-stakes',
      'psy-attachment-wound',
      'antagonist-philosophy-redteam',
    ],
    anchorDomains: [
      'factions',
      'politics',
      'stakes',
      'character',
      'relationship',
      'factionsAndStakes',
    ],
    defaultPremise:
      '默认各势力/角色立场合情合理，尚未拆解资源垄断层、受损底层与摇摆中间派的真实利益摩擦',
    defaultRisk: '阵营易扁平化为纸片工具人，缺乏自驱动的博弈张力',
    defaultProbe: '梳理核心稀缺资源归属、既得利益者防线与对手方的 80/20 动机闭环',
  },
  {
    key: 'dailyTexture',
    label: '日常质感与感官落地',
    sisterIdPrefixes: ['wb-daily-texture', 'psy-subtext-duality', 'lore-wiki-synthesizer'],
    anchorDomains: ['daily', 'texture', 'culture', 'setting', 'subtext', 'dailyTexture'],
    defaultPremise: '默认宏大设定自然成立，尚未落到普通人与主角可触摸的衣食住行、器物行话与微动作',
    defaultRisk: '开篇易沦为大段架空说明文，读者缺乏代入感与具象锚点',
    defaultProbe: '将核心法则转译为 3 处市井日常细节、专有器物磨损与行业潜规则',
  },
  {
    key: 'historyAndTaboos',
    label: '历史断层与禁忌真相',
    sisterIdPrefixes: ['wb-history-hooks', 'mys-pov-isolation', 'lore-canon-verifier'],
    anchorDomains: ['history', 'taboo', 'canon', 'lore', 'pov', 'timeline', 'historyAndTaboos'],
    defaultPremise: '默认官方口径或既有记忆即为真实历史，未排查历史断层、被掩盖真相与角色认知盲区',
    defaultRisk: '长线推进易出现时间线穿帮或角色全知剧透（POV 越知）',
    defaultProbe: '区分公开正史、角色主观误信与作者底牌，核查关键历史断层证据',
  },
  {
    key: 'narrativeHooks',
    label: '入章叙事钩子与冲突张力',
    sisterIdPrefixes: [
      'wb-history-hooks',
      'psy-arc-catalysts',
      'mys-clue-fairness',
      'lore-adaptation-bridge',
    ],
    anchorDomains: ['hook', 'plot', 'conflict', 'catalyst', 'clue', 'divergence', 'narrativeHooks'],
    defaultPremise: '默认设定完善即可自然出戏，尚未锚定可直接引爆近几章抉择的危机导火索',
    defaultRisk: '报告停留在静态百科层级，难以直接转化为章节 brief 与剧情推力',
    defaultProbe: '提炼至少 2–3 条带代价取舍的章节冲突钩子或分歧路线',
  },
];

export interface CoverageMapAuditInput {
  readonly runId: string;
  readonly rootQuestion: string;
  readonly nodes: readonly InquiryNodeView[];
  readonly cards: readonly InquirySisterCardView[];
  readonly paths: readonly InquiryPathEntry[];
  readonly contradictions: readonly InquiryContradictionView[];
  readonly divergenceOptions: readonly InquiryDivergenceOptionView[];
  readonly sources: readonly InquirySourceCitationView[];
  readonly livingGapTree?: LivingGapTreeSnapshot;
  readonly narrativeReportMarkdown?: string;
  readonly nowMs?: number;
}

export interface SemanticCoverageMapAuditOptions extends CoverageMapAuditInput {
  readonly projectPath?: string;
  readonly driver?: InquiryModelDriver;
  readonly leaseTracker?: DynamicRequestLeaseTracker;
  readonly roleModels?: { readonly reviewModelKey?: string };
  readonly signal?: AbortSignal;
}

function classifyCardDimensions(card: InquirySisterCardView): CoverageDimensionKey[] {
  const matched = new Set<CoverageDimensionKey>();
  const sid = (card.sisterId || '').toLowerCase();
  for (const dim of COVERAGE_DIMENSIONS) {
    if (dim.sisterIdPrefixes.some((p) => sid === p || sid.startsWith(`${p}-`) || sid.includes(p))) {
      matched.add(dim.key);
    }
  }
  if (matched.size > 0) return [...matched];

  // Non-preset or custom experts: map structurally by focus role semantics in sisterId/persona
  const meta = `${card.sisterId} ${card.sisterPersona}`.toLowerCase();
  if (
    meta.includes('rule') ||
    meta.includes('cost') ||
    meta.includes('法则') ||
    meta.includes('代价') ||
    meta.includes('timeline') ||
    meta.includes('时间')
  ) {
    matched.add('rulesAndCost');
  }
  if (
    meta.includes('faction') ||
    meta.includes('stake') ||
    meta.includes('势力') ||
    meta.includes('依恋') ||
    meta.includes('反派') ||
    meta.includes('利益')
  ) {
    matched.add('factionsAndStakes');
  }
  if (
    meta.includes('daily') ||
    meta.includes('texture') ||
    meta.includes('日常') ||
    meta.includes('潜台词') ||
    meta.includes('风物') ||
    meta.includes('百科')
  ) {
    matched.add('dailyTexture');
  }
  if (
    meta.includes('history') ||
    meta.includes('taboo') ||
    meta.includes('历史') ||
    meta.includes('原典') ||
    meta.includes('pov') ||
    meta.includes('考据')
  ) {
    matched.add('historyAndTaboos');
  }
  if (
    meta.includes('hook') ||
    meta.includes('catalyst') ||
    meta.includes('clue') ||
    meta.includes('钩子') ||
    meta.includes('拐点') ||
    meta.includes('反转') ||
    meta.includes('融合')
  ) {
    matched.add('narrativeHooks');
  }
  return matched.size > 0 ? [...matched] : ['narrativeHooks'];
}

function classifyNodeDimensions(node: InquiryNodeView): CoverageDimensionKey[] {
  const domain = (node.anchorRef?.domain ?? '').toLowerCase();
  if (domain) {
    for (const dim of COVERAGE_DIMENSIONS) {
      if (dim.anchorDomains.some((d) => d.toLowerCase() === domain)) {
        return [dim.key];
      }
    }
  }
  return [];
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/**
 * Deterministic structural + presuppose semantic coverage audit grounded strictly in
 * the real Living Gap Tree state, verified sealed cards, unresolved contradictions,
 * verified citations, and open/deferred paths. Zero regex keyword-counting fake scores.
 */
export function buildStructuralCoverageMapAudit(
  input: CoverageMapAuditInput,
): CoverageMapAuditReport {
  const nowMs = input.nowMs ?? Date.now();
  const activeNodes = input.nodes.filter((n) => n.lifecycleState !== 'cancelled');
  const totalNodes = activeNodes.length;
  const completedNodes = activeNodes.filter((n) =>
    n.lifecycleState ? n.lifecycleState === 'completed' : n.status === 'completed',
  ).length;
  const awaitingNodes = activeNodes.filter((n) => n.lifecycleState === 'awaiting_author');
  const failedNodes = activeNodes.filter(
    (n) => n.lifecycleState === 'failed' || n.status === 'error',
  );

  const nonCancelledCards = input.cards.filter((c) => c.status !== 'interrupted');
  const totalCards = nonCancelledCards.length;
  const verifiedCards = nonCancelledCards.filter(
    (c) => c.status === 'completed' && Boolean(c.deliverySha256 || c.summaryExcerpt),
  );

  const openGaps = input.paths.filter(
    (p) => p.kind === 'gap' && (p.status === 'proposed' || p.status === 'active'),
  );
  const deferredPaths = input.paths.filter((p) => p.status === 'deferred');
  const rejectedPaths = input.paths.filter((p) => p.status === 'rejected_with_reason');
  const unresolvedContradictions = input.contradictions.filter(
    (c) =>
      !c.authorRuling &&
      (c.recommendedDisposition === 'escalate_to_author' ||
        c.recommendedDisposition === 'accept_and_revise' ||
        c.recommendedDisposition === 'supplement_card'),
  );
  const unverifiedCitations = input.sources.filter((s) => s.verifyStatus === 'not_found');

  const nodeClosureRatio = totalNodes > 0 ? completedNodes / totalNodes : 0;
  const cardClosureRatio = totalCards > 0 ? verifiedCards.length / totalCards : 0;

  // Map verified evidence & unresolved items into the 5 dimensions
  const evidenceByDim = new Map<CoverageDimensionKey, Set<string>>();
  const gapsByDim = new Map<CoverageDimensionKey, number>();
  const contraByDim = new Map<CoverageDimensionKey, number>();
  const nodeIdsByDim = new Map<CoverageDimensionKey, Set<string>>();
  for (const dim of COVERAGE_DIMENSIONS) {
    evidenceByDim.set(dim.key, new Set());
    gapsByDim.set(dim.key, 0);
    contraByDim.set(dim.key, 0);
    nodeIdsByDim.set(dim.key, new Set());
  }

  for (const card of verifiedCards) {
    for (const dimKey of classifyCardDimensions(card)) {
      evidenceByDim.get(dimKey)!.add(card.cardId);
      nodeIdsByDim.get(dimKey)!.add(card.nodeId);
    }
  }

  for (const node of activeNodes) {
    const dims = classifyNodeDimensions(node);
    const isCompleted = node.lifecycleState
      ? node.lifecycleState === 'completed'
      : node.status === 'completed';
    for (const dimKey of dims) {
      nodeIdsByDim.get(dimKey)!.add(node.nodeId);
      if (isCompleted && node.coveredByCardIds.length > 0) {
        evidenceByDim.get(dimKey)!.add(`node:${node.nodeId}`);
      } else if (!isCompleted) {
        gapsByDim.set(dimKey, (gapsByDim.get(dimKey) ?? 0) + 1);
      }
    }
  }

  for (const contra of unresolvedContradictions) {
    const dimKey: CoverageDimensionKey =
      contra.category === 'fact_error'
        ? 'historyAndTaboos'
        : contra.category === 'subjective_cognition'
          ? 'factionsAndStakes'
          : contra.category === 'dramatic_tension'
            ? 'narrativeHooks'
            : 'rulesAndCost';
    contraByDim.set(dimKey, (contraByDim.get(dimKey) ?? 0) + 1);
  }

  // Divergence options & verified dramatic tension count as grounded narrativeHooks evidence
  for (const opt of input.divergenceOptions) {
    evidenceByDim.get('narrativeHooks')!.add(`option:${opt.optionId}`);
  }
  for (const src of input.sources) {
    if (src.verifyStatus === 'on_page' || src.verifyStatus === 'elsewhere') {
      evidenceByDim.get('historyAndTaboos')!.add(`src:${src.citationId}`);
    }
  }

  const presuppositionSymptoms: PresuppositionSymptom[] = [];
  const globalBlindSpots: string[] = [];
  const dimensions: CoverageDimensionAudit[] = [];

  for (const dim of COVERAGE_DIMENSIONS) {
    const evCount = evidenceByDim.get(dim.key)!.size;
    const openGapCount = gapsByDim.get(dim.key) ?? 0;
    const unresolvedContraCount = contraByDim.get(dim.key) ?? 0;
    const dimBlindSpots: string[] = [];

    // Grounded structural score:
    // - 0 verified evidence => strictly low score (bounded by overall node closure, never fake 60-90!)
    // - Scales with verified evidence count (saturates smoothly around 3+ distinct verified artifacts)
    // - Penalized explicitly by open gaps, unresolved contradictions, and unverified citations
    const evidenceBase =
      evCount === 0
        ? Math.round(nodeClosureRatio * 20)
        : Math.min(82, 34 + evCount * 18) + Math.round(nodeClosureRatio * 18);
    const penalty =
      openGapCount * 12 +
      unresolvedContraCount * 14 +
      (dim.key === 'historyAndTaboos' ? unverifiedCitations.length * 10 : 0);
    const closureScore = clampScore(evidenceBase - penalty);

    if (evCount === 0) {
      dimBlindSpots.push(`维度「${dim.label}」尚无任何经 SHA-256 封存验证的专属卡片或节点实证`);
      globalBlindSpots.push(`${dim.label}：缺少专项实证覆盖`);
      presuppositionSymptoms.push({
        symptomId: `presuppose-missing-${dim.key}`,
        dimension: dim.key,
        premise: dim.defaultPremise,
        unexaminedRisk: dim.defaultRisk,
        severity: dim.key === 'rulesAndCost' || dim.key === 'narrativeHooks' ? 'high' : 'medium',
        evidenceNodeIds: [...nodeIdsByDim.get(dim.key)!],
        suggestedProbe: dim.defaultProbe,
      });
    } else if (unresolvedContraCount > 0) {
      dimBlindSpots.push(
        `维度「${dim.label}」存在 ${unresolvedContraCount} 项尚未闭环的高敏冲突/待补查条目`,
      );
      presuppositionSymptoms.push({
        symptomId: `presuppose-contra-${dim.key}`,
        dimension: dim.key,
        premise: `「${dim.label}」下存在相互冲突的隐含前提未裁决`,
        unexaminedRisk: `若直接保存可能将未决冲突带入正文，引发设定自相矛盾`,
        severity: 'high',
        evidenceNodeIds: [...nodeIdsByDim.get(dim.key)!],
        suggestedProbe: `通过 deep_inquiry_decide 或补充卡片明确该维度冲突的权威口径`,
      });
    }

    dimensions.push({
      dimension: dim.key,
      label: dim.label,
      closureScore,
      verifiedEvidenceCount: evCount,
      openGapCount,
      unresolvedContradictionCount: unresolvedContraCount,
      blindSpots: dimBlindSpots,
      presuppositionCount: presuppositionSymptoms.filter((s) => s.dimension === dim.key).length,
    });
  }

  // Mine presuppose symptoms from deferred paths, awaiting nodes, and unverified citations
  for (const dp of deferredPaths.slice(0, 4)) {
    globalBlindSpots.push(`延后未深挖分支「${dp.topic}」(${dp.reason ?? 'limit_reached'})`);
    presuppositionSymptoms.push({
      symptomId: `presuppose-deferred-${dp.pathKey.slice(0, 24)}`,
      dimension: 'narrativeHooks',
      premise: `分支「${dp.topic}」因深度/节点软上限被延后，其前置假设尚未验证`,
      unexaminedRisk: '当前结论依赖未经展开的下层前提，长线扩展时可能产生结构断层',
      severity: 'medium',
      evidenceNodeIds: dp.nodeId ? [dp.nodeId] : [],
      suggestedProbe: `上调 maxDepth/maxNodes 或在下一阶段展开分支「${dp.topic}」`,
    });
  }

  for (const aw of awaitingNodes.slice(0, 3)) {
    globalBlindSpots.push(
      `需要你确认的节点「${aw.title}」(${aw.pendingAuthorPrompt?.kind ?? 'review'})`,
    );
  }

  if (unverifiedCitations.length > 0) {
    globalBlindSpots.push(`存在 ${unverifiedCitations.length} 条未通过原文核验（not_found）的引文`);
    presuppositionSymptoms.push({
      symptomId: 'presuppose-unverified-citations',
      dimension: 'historyAndTaboos',
      premise: '部分结论引用了未能在原典文档中定位的段落',
      unexaminedRisk: '存在记忆漂移或误引风险，不宜作为硬设定依据',
      severity: 'high',
      evidenceNodeIds: [],
      suggestedProbe: '使用 doc_find / doc_verify 复核原文或显式标明为创作推演而非原典铁证',
    });
  }

  if (failedNodes.length > 0) {
    globalBlindSpots.push(`${failedNodes.length} 个推演节点执行失败未能闭环`);
  }

  const treeClosurePenalty =
    openGaps.length * 6 +
    deferredPaths.length * 4 +
    awaitingNodes.length * 8 +
    unresolvedContradictions.length * 7 +
    failedNodes.length * 10;
  const rawOverall =
    totalNodes === 0 && totalCards === 0
      ? 0
      : Math.round(nodeClosureRatio * 55 + cardClosureRatio * 45) - treeClosurePenalty;
  const overallClosureRate = clampScore(rawOverall);

  const legacyScores = buildLegacyScoresFromDimensions(dimensions);
  const summaryMarkdown = formatCoverageAuditMarkdown({
    overallClosureRate,
    completedNodes,
    totalNodes,
    verifiedCards: verifiedCards.length,
    totalCards,
    openGapsCount: openGaps.length,
    deferredPathsCount: deferredPaths.length,
    rejectedPathsCount: rejectedPaths.length,
    unresolvedContradictionsCount: unresolvedContradictions.length,
    dimensions,
    presuppositionSymptoms,
    blindSpots: globalBlindSpots,
  });

  return coverageMapAuditReportSchema.parse({
    runId: input.runId,
    auditMethod: 'semantic_gap_tree_presuppose',
    overallClosureRate,
    completedNodes,
    totalNodes,
    verifiedCards: verifiedCards.length,
    totalCards,
    openGapsCount: openGaps.length,
    deferredPathsCount: deferredPaths.length,
    rejectedPathsCount: rejectedPaths.length,
    unresolvedContradictionsCount: unresolvedContradictions.length,
    dimensions,
    presuppositionSymptoms,
    blindSpots: globalBlindSpots,
    legacyScores,
    summaryMarkdown,
    generatedAtMs: nowMs,
  });
}

interface ParsedPresupposeLlmOutput {
  symptoms?: Array<{
    dimension?: CoverageDimensionKey;
    premise?: string;
    unexaminedRisk?: string;
    severity?: 'high' | 'medium' | 'low';
    suggestedProbe?: string;
  }>;
  blindSpots?: string[];
}

/**
 * Full semantic CoverageMapAudit: starts from deterministic Living Gap Tree closure audit,
 * and when a live `driver` is supplied, enriches with a bounded Misaka `presuppose` pass
 * to surface implicit author/worldbuilding assumptions that structural topology alone misses.
 */
export async function runSemanticCoverageMapAudit(
  options: SemanticCoverageMapAuditOptions,
): Promise<CoverageMapAuditReport> {
  const base = buildStructuralCoverageMapAudit(options);
  if (!options.driver || !options.projectPath || !options.narrativeReportMarkdown?.trim()) {
    return base;
  }

  const systemPrompt = [
    '你是深度创作的语义覆盖率与隐含前提审计官（CoverageMapAudit · Misaka Presuppose）。',
    '请基于待补设定清单的完成状态与报告内容，挖掘报告中「理所当然跳过未论证的隐含前提（presuppositions）」与结构盲区。',
    '严格输出 JSON：{"symptoms":[{"dimension":"rulesAndCost|factionsAndStakes|dailyTexture|historyAndTaboos|narrativeHooks","premise":"被默认的前提","unexaminedRisk":"未检视带来的创作风险","severity":"high|medium|low","suggestedProbe":"建议追问"}],"blindSpots":["一句盲区摘要"]}。最多返回 4 条高价值症候，严禁编造不存在的设定。',
  ].join('\n');

  const userPrompt = [
    `## 根问题\n${options.rootQuestion}`,
    ...(options.livingGapTree
      ? [`## 待补设定清单快照\n${options.livingGapTree.compactMarkdown}`]
      : []),
    `## 结构审计基线\n总闭环率=${base.overallClosureRate}% | 完成节点=${base.completedNodes}/${base.totalNodes} | 封存卡片=${base.verifiedCards}/${base.totalCards} | 未解冲突=${base.unresolvedContradictionsCount}`,
    `## 报告节选\n${options.narrativeReportMarkdown.slice(0, 3200)}`,
  ].join('\n\n');

  let leaseId = '';
  try {
    if (options.leaseTracker) {
      const resv = options.leaseTracker.reserve({
        category: 'red_team',
        estimatedInputTokens: estimateTextTokens(`${systemPrompt}\n${userPrompt}`),
        requestedMaxOutputTokens: 1024,
        thinkingAllowanceTokens: 256,
      });
      if (!resv.ok) return base;
      leaseId = resv.leaseId;
    }

    const llmRes = await options.driver.complete({
      projectPath: options.projectPath,
      role: 'review',
      roleModels: options.roleModels,
      systemPrompt,
      userPrompt,
      maxOutputTokens: 2048,
      thinkingAllowanceTokens: 256,
      signal: options.signal,
      leaseCategory: 'red_team',
      traceContext: {
        runId: options.runId,
        idempotencyKey: `${options.runId}:coverage-map-audit`,
      },
    });
    if (leaseId && options.leaseTracker) {
      options.leaseTracker.settle(leaseId, llmRes.totalTokens, 'red_team');
      leaseId = '';
    }

    const parsed = extractStructuredJson<ParsedPresupposeLlmOutput>(llmRes.text);
    const llmSymptoms = (parsed?.symptoms ?? [])
      .filter((s) =>
        Boolean(s?.premise?.trim() && s?.unexaminedRisk?.trim() && s?.suggestedProbe?.trim()),
      )
      .slice(0, 4)
      .map(
        (s, idx): PresuppositionSymptom => ({
          symptomId: `presuppose-llm-${idx + 1}`,
          dimension: isCoverageDimensionKey(s.dimension) ? s.dimension : 'narrativeHooks',
          premise: s.premise!.trim(),
          unexaminedRisk: s.unexaminedRisk!.trim(),
          severity: s.severity === 'high' || s.severity === 'low' ? s.severity : 'medium',
          evidenceNodeIds: [],
          suggestedProbe: s.suggestedProbe!.trim(),
        }),
      );

    if (llmSymptoms.length === 0 && (!parsed?.blindSpots || parsed.blindSpots.length === 0)) {
      return base;
    }

    const mergedSymptoms = [...base.presuppositionSymptoms, ...llmSymptoms];
    const mergedBlindSpots = [
      ...new Set([
        ...base.blindSpots,
        ...(parsed?.blindSpots ?? []).map((b) => b.trim()).filter(Boolean),
      ]),
    ];

    const updatedDims = base.dimensions.map((d) => {
      const addedForDim = llmSymptoms.filter((s) => s.dimension === d.dimension);
      if (addedForDim.length === 0) return d;
      const highCount = addedForDim.filter((s) => s.severity === 'high').length;
      const medCount = addedForDim.filter((s) => s.severity === 'medium').length;
      return {
        ...d,
        closureScore: clampScore(d.closureScore - highCount * 8 - medCount * 4),
        presuppositionCount: d.presuppositionCount + addedForDim.length,
        blindSpots: [...d.blindSpots, ...addedForDim.map((s) => `隐含前提：${s.premise}`)],
      };
    });

    const legacyScores = buildLegacyScoresFromDimensions(updatedDims);
    const summaryMarkdown = formatCoverageAuditMarkdown({
      overallClosureRate: base.overallClosureRate,
      completedNodes: base.completedNodes,
      totalNodes: base.totalNodes,
      verifiedCards: base.verifiedCards,
      totalCards: base.totalCards,
      openGapsCount: base.openGapsCount,
      deferredPathsCount: base.deferredPathsCount,
      rejectedPathsCount: base.rejectedPathsCount,
      unresolvedContradictionsCount: base.unresolvedContradictionsCount,
      dimensions: updatedDims,
      presuppositionSymptoms: mergedSymptoms,
      blindSpots: mergedBlindSpots,
    });

    return coverageMapAuditReportSchema.parse({
      ...base,
      auditMethod: 'semantic_llm_enriched',
      dimensions: updatedDims,
      presuppositionSymptoms: mergedSymptoms,
      blindSpots: mergedBlindSpots,
      legacyScores,
      summaryMarkdown,
    });
  } catch {
    if (leaseId && options.leaseTracker) {
      options.leaseTracker.releaseWithoutCharge(leaseId);
    }
    return base;
  }
}

function isCoverageDimensionKey(v: unknown): v is CoverageDimensionKey {
  return (
    v === 'rulesAndCost' ||
    v === 'factionsAndStakes' ||
    v === 'dailyTexture' ||
    v === 'historyAndTaboos' ||
    v === 'narrativeHooks'
  );
}

function buildLegacyScoresFromDimensions(
  dimensions: readonly CoverageDimensionAudit[],
): WorldbuildingCoverageScores {
  const byKey = new Map(dimensions.map((d) => [d.dimension, d.closureScore]));
  return {
    rulesAndCost: byKey.get('rulesAndCost') ?? 0,
    factionsAndStakes: byKey.get('factionsAndStakes') ?? 0,
    dailyTexture: byKey.get('dailyTexture') ?? 0,
    historyAndTaboos: byKey.get('historyAndTaboos') ?? 0,
    narrativeHooks: byKey.get('narrativeHooks') ?? 0,
  };
}

/** Backward-compatible projection for UI / SQLite `worldbuildingCoverage` consumers. */
export function toLegacyWorldbuildingCoverageScores(
  report: CoverageMapAuditReport,
): WorldbuildingCoverageScores {
  return { ...report.legacyScores };
}

function formatCoverageAuditMarkdown(input: {
  overallClosureRate: number;
  completedNodes: number;
  totalNodes: number;
  verifiedCards: number;
  totalCards: number;
  openGapsCount: number;
  deferredPathsCount: number;
  rejectedPathsCount: number;
  unresolvedContradictionsCount: number;
  dimensions: readonly CoverageDimensionAudit[];
  presuppositionSymptoms: readonly PresuppositionSymptom[];
  blindSpots: readonly string[];
}): string {
  const lines: string[] = [
    '## 语义覆盖率与隐含前提审计（CoverageMapAudit）',
    `- **待补设定清单完成度**：${input.overallClosureRate}%（节点 ${input.completedNodes}/${input.totalNodes} · 封存实证卡 ${input.verifiedCards}/${input.totalCards} · 待补缺口 ${input.openGapsCount} · 延后分支 ${input.deferredPathsCount} · 已否决方向 ${input.rejectedPathsCount} · 未决冲突 ${input.unresolvedContradictionsCount}）`,
    '',
    '### 五维实证覆盖度',
    ...input.dimensions.map(
      (d) =>
        `- **${d.label}**：${d.closureScore}%（封存实证 ${d.verifiedEvidenceCount} 份 · 待补缺口 ${d.openGapCount} · 未决冲突 ${d.unresolvedContradictionCount} · 隐含前提症候 ${d.presuppositionCount}）`,
    ),
  ];

  if (input.presuppositionSymptoms.length > 0) {
    lines.push('', '### 隐含前提症候（Presuppose 挖掘）');
    for (const sym of input.presuppositionSymptoms.slice(0, 8)) {
      lines.push(
        `- [${sym.severity.toUpperCase()} · ${sym.dimension}] **默认前提**：${sym.premise}｜**潜在风险**：${sym.unexaminedRisk}｜**建议追问**：${sym.suggestedProbe}`,
      );
    }
  }

  if (input.blindSpots.length > 0) {
    lines.push('', '### 维度盲区清单');
    for (const spot of input.blindSpots.slice(0, 8)) {
      lines.push(`- ${spot}`);
    }
  }

  return lines.join('\n');
}
