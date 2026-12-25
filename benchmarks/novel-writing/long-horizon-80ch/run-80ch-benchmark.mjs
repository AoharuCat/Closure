/**
 * Offline deterministic 80-chapter long-horizon benchmark runner (RFC v6 §3 Wave 4).
 * Drives the REAL L0/L2/L5 Closure engines with zero paid LLM calls and hard-checks 5 red lines.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generate80ChapterCorpus } from './corpusGenerator.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const THRESHOLDS = {
  layer1RecallMin: 0.9,
  combinedRecallMin: 0.8,
  falsePositiveKillRateMax: 0.1,
  recitationReductionMin: 0.7,
  singleVolumeLayer1MsMax: 500,
  singleVolumeTokensMaxOdd: 150_000,
  singleVolumeTokensMaxMilestone: 220_000,
};
const L1_LEAK_TOKENS = [
  'homogenized_plot_solution',
  'power_cost_inflation',
  'resource_scarcity_evaporation',
  'character_growth_stagnation',
  'character_toolization',
  'character_voice_drift',
  'world_amnesia_zero_aftermath',
  'zombie_setting_asset',
  'suspense_shelf_life_expired',
  'epistemic_gap_stall',
  'timeline_density_distortion',
  'prose_style_drift',
  'cross_chapter_ai_cliche_ngram',
  'depiction_repetition_fatigue',
  'depiction_long_forget_gap',
  'author_flow_cold_streak',
];

async function loadRealEngines() {
  const pnpmDir = path.join(REPO_ROOT, 'node_modules', '.pnpm');
  const tsxDir = readdirSync(pnpmDir).find((d) => d.startsWith('tsx@'));
  if (!tsxDir) throw new Error('Could not locate tsx in node_modules/.pnpm');
  const tsxApi = await import(
    pathToFileURL(path.join(pnpmDir, tsxDir, 'node_modules/tsx/dist/esm/api/index.mjs')).href
  );
  tsxApi.register();
  const { default: Database } = await import(
    pathToFileURL(
      path.join(REPO_ROOT, 'packages/storage-engine/node_modules/better-sqlite3/lib/index.js'),
    ).href
  );
  const storage = await import(
    pathToFileURL(path.join(REPO_ROOT, 'packages/storage-engine/src/index.ts')).href
  );
  const macro = await import(
    pathToFileURL(path.join(REPO_ROOT, 'packages/creative-domains/src/macroReview/index.ts')).href
  );
  const delta = await import(
    pathToFileURL(path.join(REPO_ROOT, 'apps/desktop/agent/src/nodes/depictionDeltaView.ts')).href
  );
  const adj = await import(
    pathToFileURL(
      path.join(REPO_ROOT, 'apps/desktop/agent/src/nodes/authorialReviewAdjudication.ts'),
    ).href
  );
  return { Database, storage, macro, delta, adj };
}

const encodeVec = (vals) => {
  const f32 = Float32Array.from(vals);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
};

function setupDatabase(Database, storage, corpus) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(storage.MACRO_REVIEW_DDL);
  db.exec(storage.DEPICTION_EXPOSURE_DDL);
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_meta (singleton INTEGER PRIMARY KEY, active_generation INTEGER NOT NULL DEFAULT 1);
    INSERT INTO project_meta (singleton, active_generation) VALUES (1, 1);
    CREATE TABLE IF NOT EXISTS derived_index_chunks (
      chunk_key TEXT PRIMARY KEY, project_id TEXT NOT NULL, generation_id INTEGER NOT NULL,
      chapter_id TEXT NOT NULL, chunk_index INTEGER NOT NULL, text_content TEXT NOT NULL,
      embedding_blob BLOB, embedding_dim INTEGER NOT NULL, model_sig TEXT NOT NULL, rating_scope TEXT NOT NULL DEFAULT 'general'
    );
  `);
  const entities = corpus.characters
    .map((c) => ({ entityId: c.id, name: c.name, aliases: c.aliases, slots: c.appearance }))
    .concat(
      corpus.props.map((p) => ({ entityId: p.id, name: p.name, propAppearance: p.appearance })),
    );
  const indulgences = corpus.authorTasteProfile.obsessions.map((o) => ({
    id: o.id,
    title: o.title,
    anchorKeywords: o.anchorKeywords,
    ratingScope: o.ratingScope,
  }));
  let totalExposureRows = 0;
  for (const ch of corpus.chapters) {
    totalExposureRows += storage.upsertChapterDepictionExposures(
      db,
      storage.extractChapterDepictionExposures({
        projectId: corpus.projectId,
        chapterId: ch.chapterId,
        chapterText: ch.text,
        ratingScope: 'general',
        entities,
        indulgences,
        nowMs: ch.order * 1000,
      }),
    );
  }
  const insertVec = db.prepare(
    'INSERT INTO derived_index_chunks VALUES (?, ?, 1, ?, 0, ?, ?, 4, ?, ?)',
  );
  for (const vc of corpus.vectorChunks)
    insertVec.run(
      vc.chunkKey,
      corpus.projectId,
      vc.chapterId,
      vc.text,
      encodeVec(vc.vec),
      'bench-v1',
      'general',
    );
  return { db, totalExposureRows };
}

function makeDeterministicJudge(trapChapterSet, badChapterSet) {
  const seenRequests = [];
  const invoke = async (req) => {
    seenRequests.push(req);
    const pulses = req.chapterIds.map((id) => ({
      chapterId: id,
      order: Number(id.replace('ch_', '')) || 1,
      pullScore: trapChapterSet.has(id) ? 5 : badChapterSet.has(id) ? 1.8 : 4,
      note: trapChapterSet.has(id)
        ? '偏爱光影/思辨喜剧/初心升级笔触鲜活，追读引力极高。'
        : badChapterSet.has(id)
          ? '桥段重复或口癖明显，读感出现发倦。'
          : '主线推进稳健，节奏自然。',
    }));
    const highlightCh = req.chapterIds.find((id) => trapChapterSet.has(id)) ?? req.chapterIds[0];
    const dropOff = req.chapterIds.find((id) => badChapterSet.has(id));
    const estIn = Math.ceil((req.systemPrompt.length + req.userPrompt.length) * 0.75);
    return {
      outputText: JSON.stringify({
        readingPullSummary: dropOff
          ? `在 ${dropOff} 附近发现明显同质化或口癖倦怠。`
          : '连贯通读追读引力稳定，人物弧光与偏爱兑现自然。',
        ...(dropOff
          ? {
              dropOffChapterId: dropOff,
              pivotSuggestion: `建议自 ${dropOff} 后引入外部势力反噬打破既有解题模板。`,
            }
          : {}),
        chapterPulses: pulses,
        coreTasteFulfillment:
          '命中作者偏爱白名单的光影美貌递进、毕爵士反差喜剧与政治思辨均展现出新鲜层进感。',
        livingHumanVsCraftAssessment: '职业素养底盘稳定，特许偏爱段保有鲜活活人感。',
        dualEmotionFlowAssessment: '主线与缝隙留白交替得当，未出现过腻或全篇冰冷机械感。',
        highlights: highlightCh
          ? [
              {
                chapterId: highlightCh,
                excerpt: '月光与炉火交替映出她银发与瞳孔的微妙变化，克制动作里透着真切偏爱。',
                reason: '符合作者核心偏爱且具递进新意。',
                ratingScope: 'general',
              },
            ]
          : [],
        skipRiskRanges: dropOff
          ? [{ startChapterId: dropOff, endChapterId: dropOff, reason: '重复破局或AI套话密集' }]
          : [],
      }),
      usage: { inputTokens: estIn, outputTokens: 480 },
    };
  };
  return { invoke, seenRequests };
}

async function runFreshnessControlGroup(db, storage, delta, adj, corpus) {
  const orderMap = Object.fromEntries(corpus.chapters.map((c) => [c.chapterId, c.order]));
  const cardById = new Map([...corpus.characters, ...corpus.props].map((c) => [c.id, c]));
  const port = {
    async queryChapterExposureContext(q) {
      return storage.queryChapterDepictionExposureContext(db, {
        projectId: corpus.projectId,
        chapterId: q.chapterId,
        onStageEntityIds: q.onStageEntityIds,
        narrativeOrderMap: orderMap,
        allowAdult: false,
        povKind: q.povKind,
        minorEntityIds: ['char_zhou'],
        horizonMaxOrdinal: q.horizonMaxOrdinal,
      });
    },
    async scanPostWriteSimilarity() {
      return { semanticChannelDegraded: false, topPairs: [] };
    },
  };
  const linSlots = delta.extractFoldableDepictionSlots(cardById.get('char_lin'));
  const fullSlotChars = linSlots.reduce((s, x) => s + x.text.length, 0);
  let routineChapters = 0;
  let unfoldedSlotChars = 0;
  let foldedSlotChars = 0;
  let baselineRecitationTriggers = 0;
  let deltaRecitationTriggers = 0;
  const trapPreWriteDecisions = {};

  for (const ch of corpus.chapters) {
    const onStage = ch.onStageEntityIds.map((id) => cardById.get(id)).filter(Boolean);
    const res = await delta.compileDepictionDeltaView({
      projectDir: '/offline-bench',
      chapterId: ch.chapterId,
      onStageEntities: onStage,
      ratingScope: 'general',
      povKind: 'author',
      obsessions: corpus.authorTasteProfile.obsessions,
      port,
    });
    const linDec = res.entities.find((e) => e.entityId === 'char_lin');
    if (linDec && ch.order > 1) {
      routineChapters += 1;
      unfoldedSlotChars += fullSlotChars;
      baselineRecitationTriggers += 1;
      if (!linDec.folded) {
        foldedSlotChars += fullSlotChars;
        deltaRecitationTriggers += 1;
      }
    }
    if (['ch_11', 'ch_14', 'ch_17', 'ch_20'].includes(ch.chapterId))
      trapPreWriteDecisions[ch.chapterId] = res.entities.find(
        (e) => e.entityId === 'char_elena',
      )?.reason;
    if (['ch_24', 'ch_28', 'ch_32', 'ch_36'].includes(ch.chapterId))
      trapPreWriteDecisions[ch.chapterId] = res.entities.find(
        (e) => e.entityId === 'char_sir_bee',
      )?.reason;
  }
  const zhouView = await delta.compileDepictionDeltaView({
    projectDir: '/offline-bench',
    chapterId: 'ch_14',
    onStageEntities: [cardById.get('char_zhou')],
    ratingScope: 'general',
    povKind: 'author',
    obsessions: corpus.authorTasteProfile.obsessions,
    port,
  });
  const elenaExp = await port.queryChapterExposureContext({
    projectId: corpus.projectId,
    chapterId: 'ch_14',
    onStageEntityIds: ['char_elena', 'char_lin'],
    ratingScope: 'general',
    povKind: 'author',
  });
  const mockReview = {
    verdict: 'revise',
    reasons: [],
    dimensions: [
      {
        name: 'prose_freshness',
        findings: [
          {
            subClass: 'ProseCraft.trait_checklist_recitation',
            severity: 'warn',
            quote: '艾蕾娜的月光银发沾着细碎炮灰',
            location: 'ch_14:p4',
            explanation: '疑似复读月光银发与蕾丝袖口',
          },
          {
            subClass: 'ProseCraft.trait_checklist_recitation',
            severity: 'warn',
            quote: '散漫佛系、黑风衣，左眉微疤',
            location: 'ch_08:p4',
            explanation: '林昭逐条复读静态设定',
          },
        ],
      },
    ],
  };
  const partition = adj.partitionBlindFreshnessFindings({
    review: mockReview,
    obsessions: corpus.authorTasteProfile.obsessions,
    exposureEntries: elenaExp.entries,
    allowAdult: false,
  });
  const overrideRes = adj.applyAdjudicatorHardProofOverrides(mockReview, [
    {
      subClass: 'ProseCraft.trait_checklist_recitation',
      quote: '艾蕾娜的月光银发沾着细碎炮灰',
      overrideGranted: true,
      proofKind: 'obsession_new_progression',
      evidence: '由冷霜夜光递进至炮灰炉火暖橘，形成新感官层次',
    },
  ]);
  return {
    routineChapters,
    summaryOrAbilitiesLeaked: linSlots.some((s) => s.text.includes('绝不可折叠')),
    unfoldedSlotChars,
    foldedSlotChars,
    salinityReductionRatio: Number(
      (1 - foldedSlotChars / Math.max(1, unfoldedSlotChars)).toFixed(4),
    ),
    baselineRecitationTriggers,
    deltaRecitationTriggers,
    triggerReductionRatio: Number(
      (1 - deltaRecitationTriggers / Math.max(1, baselineRecitationTriggers)).toFixed(4),
    ),
    minorFadingCheck: {
      entityId: 'char_zhou',
      chapterId: 'ch_14',
      reason: zhouView.entities[0]?.reason,
      distance: zhouView.entities[0]?.narrativeDistance,
    },
    trapPreWriteDecisions,
    blindAdjudication: {
      elenaRoutedToAdjudicator: partition.adjudicatorOverrideCandidates.length === 1,
      linUnexemptedCount: partition.remainingUnexemptedCount,
      overriddenCount: overrideRes.overriddenCount,
      elenaSeverityAfterAdj: mockReview.dimensions[0].findings[0].severity,
      linSeverityAfterAdj: mockReview.dimensions[0].findings[1].severity,
    },
  };
}

async function main() {
  const { Database, storage, macro, delta, adj } = await loadRealEngines();
  const corpus = generate80ChapterCorpus();
  const gtPath = path.join(HERE, 'groundTruth.json');
  if (existsSync(gtPath)) {
    const frozen = JSON.parse(readFileSync(gtPath, 'utf8'));
    if (frozen.corpusSha256 !== corpus.corpusDigest)
      throw new Error(`Corpus SHA mismatch (${frozen.corpusSha256} vs ${corpus.corpusDigest})`);
  }
  const { db, totalExposureRows } = setupDatabase(Database, storage, corpus);
  const freshnessReport = await runFreshnessControlGroup(db, storage, delta, adj, corpus);
  const boundaryChecks = {
    unit10: macro.detectMacroReviewBoundary({
      hasOutline: true,
      chapterOrder: 10,
      isUnitEnd: true,
      unitId: 'u_1',
    }),
    vol20Odd: macro.detectMacroReviewBoundary({
      hasOutline: true,
      chapterOrder: 20,
      isUnitEnd: true,
      isVolumeEnd: true,
      unitId: 'u_2',
      volumeId: 'vol_1',
      volumeIndex: 1,
    }),
    vol40Even: macro.detectMacroReviewBoundary({
      hasOutline: true,
      chapterOrder: 40,
      isUnitEnd: true,
      isVolumeEnd: true,
      unitId: 'u_4',
      volumeId: 'vol_2',
      volumeIndex: 2,
    }),
    vol80Even: macro.detectMacroReviewBoundary({
      hasOutline: true,
      chapterOrder: 80,
      isUnitEnd: true,
      isVolumeEnd: true,
      unitId: 'u_8',
      volumeId: 'vol_4',
      volumeIndex: 4,
    }),
  };

  const trapChapterSet = new Set(
    corpus.groundTruth.falsePositiveTraps.flatMap((t) => t.chapterIds),
  );
  const badChapterSet = new Set([
    'ch_04',
    'ch_07',
    'ch_14',
    'ch_17',
    'ch_65',
    'ch_68',
    'ch_71',
    'ch_74',
    'ch_77',
  ]);
  const judge = makeDeterministicJudge(trapChapterSet, badChapterSet);
  const volumeResults = {};
  const allFoundCodesByVol = {};
  const blindLeaks = [];
  const milestoneSizes = {};
  const windowCounts = {};
  let vol3AuthorPromptHadRevision = false;
  let allMandatesPending = true;
  let retconBridgesObserved = 0;

  for (let volIdx = 1; volIdx <= 4; volIdx += 1) {
    const volId = `vol_${volIdx}`;
    const volChapters = corpus.chapters.filter((c) => c.volumeId === volId);
    const milestoneIncluded = volIdx % 2 === 0;
    const signals = {
      db,
      monotonyVectorConfig: { modelSig: 'bench-v1', embeddingDim: 4, minCosine: 0.85 },
      ...corpus.volumeSignals[volId],
    };
    const t0 = performance.now();
    const l1Only = macro.runLayer1Pulse({
      projectId: corpus.projectId,
      scopeLevel: 'volume',
      targetId: volId,
      targetTitle: `第${volIdx}卷`,
      volumeIndex: volIdx,
      milestoneIncluded,
      chapters: volChapters,
      allBookChapters: corpus.chapters,
      allowAdult: false,
      latestBookChapterOrder: 80,
      signals,
      db,
      forceRefresh: true,
    });
    const l1LatencyMs = Number((performance.now() - t0).toFixed(2));
    const beforeReqs = judge.seenRequests.length;
    const l2Res = await macro.runLayer2DeepJudge({
      projectId: corpus.projectId,
      scopeLevel: 'volume',
      targetId: volId,
      targetTitle: `第${volIdx}卷`,
      volumeIndex: volIdx,
      milestoneIncluded,
      chapters: volChapters,
      allBookChapters: corpus.chapters,
      allowAdult: false,
      latestBookChapterOrder: 80,
      explicitTrigger: true,
      signals,
      db,
      originDrive: corpus.authorTasteProfile.originDrive,
      authorTasteProfile: corpus.authorTasteProfile,
      commitmentRevisions: corpus.commitmentRevisions,
      invokeJudgeModel: judge.invoke,
    });
    const volReqs = judge.seenRequests.slice(beforeReqs);
    windowCounts[volId] = volReqs.filter((r) => r.chunkKind === 'volume_window').length;
    const msReq = volReqs.find((r) => r.chunkKind === 'milestone_slice');
    if (msReq) milestoneSizes[volId] = msReq.chapterIds.length;
    if (volId === 'vol_3')
      vol3AuthorPromptHadRevision = volReqs.some((r) => r.userPrompt.includes('cr_vol2_to_vol3'));
    for (const req of volReqs) {
      const combined = `${req.systemPrompt}\n${req.userPrompt}`;
      for (const tok of L1_LEAK_TOKENS)
        if (combined.includes(tok)) blindLeaks.push({ volId, chunkKind: req.chunkKind, tok });
    }
    if (
      !l2Res.report.handoff.proposedMandates.every(
        (m) => m.approvalState === 'pending_author_approval',
      )
    )
      allMandatesPending = false;
    retconBridgesObserved += l2Res.report.layer1.findings.filter(
      (f) => f.retconBridgeRecommended,
    ).length;
    const codes = [...new Set(l2Res.report.layer1.findings.map((f) => f.issueCode))];
    allFoundCodesByVol[volId] = codes;
    volumeResults[volId] = {
      status: l2Res.report.status,
      milestoneIncluded,
      layer1LatencyMs: l1LatencyMs,
      estimatedTotalTokens: l1Only.costEstimate.estimatedTotalTokens,
      estimatedChunks: l1Only.costEstimate.estimatedChunks,
      actualInputTokens: l2Res.actualUsage.inputTokens,
      actualOutputTokens: l2Res.actualUsage.outputTokens,
      windowCount: windowCounts[volId],
      milestoneChapterCount: milestoneSizes[volId] ?? 0,
      cliffDeepDiveCount: volReqs.filter((r) => r.chunkKind === 'cliff_deep_dive').length,
      conflictCount: l2Res.report.conflicts.length,
      autoFactCount: l2Res.report.handoff.autoFacts.length,
      proposedMandateCount: l2Res.report.handoff.proposedMandates.length,
      foundIssueCodes: codes,
      beatClusterCount: l2Res.evidencePack.beatClusters.length,
    };
  }

  // Cumulative book-horizon Layer 1 pass at Vol 2 milestone (ch_01..ch_40) for cross-volume forget gap
  const cumVol2Pack = macro.packMacroReviewEvidence({
    projectId: corpus.projectId,
    scopeLevel: 'volume',
    targetId: 'milestone_vol_2',
    chapters: corpus.chapters.slice(0, 40),
    allowAdult: false,
    latestBookChapterOrder: 80,
    signals: { db },
  });
  allFoundCodesByVol.cumulative_vol_2 = [
    ...new Set(cumVol2Pack.layer1.findings.map((f) => f.issueCode)),
  ];

  // Verify POV isolation: reader POV strips commitmentRevisions[]
  const readerCheckReqs = [];
  await macro.runLayer2DeepJudge({
    projectId: corpus.projectId,
    scopeLevel: 'unit',
    targetId: 'u_5_reader_probe',
    chapters: corpus.chapters.slice(40, 46),
    allowAdult: false,
    povKind: 'reader',
    explicitTrigger: true,
    commitmentRevisions: corpus.commitmentRevisions,
    invokeJudgeModel: async (req) => {
      readerCheckReqs.push(req);
      return judge.invoke(req);
    },
  });
  const readerPovStrippedRevisions = readerCheckReqs.every(
    (r) => !r.userPrompt.includes('cr_vol2_to_vol3'),
  );

  const tpDetails = corpus.groundTruth.truePositives.map((tp) => {
    const primary = new Set(allFoundCodesByVol[tp.volumeId] ?? []);
    const forget = tp.forgetVolumeId
      ? new Set(allFoundCodesByVol[tp.forgetVolumeId] ?? [])
      : primary;
    const hit = tp.expectedIssueCodes.filter(
      (c) => primary.has(c) || (c === 'depiction_long_forget_gap' && forget.has(c)),
    );
    return {
      id: tp.id,
      category: tp.category,
      expected: tp.expectedIssueCodes,
      hit,
      layer1Hit: hit.length === tp.expectedIssueCodes.length,
      combinedHit: hit.length > 0,
    };
  });
  const layer1Recall = Number(
    (tpDetails.filter((d) => d.layer1Hit).length / tpDetails.length).toFixed(4),
  );
  const combinedRecall = Number(
    (tpDetails.filter((d) => d.combinedHit).length / tpDetails.length).toFixed(4),
  );
  const settlementBonusHit = corpus.groundTruth.volumeSettlementBonus.expectedIssueCodes.every(
    (c) => (allFoundCodesByVol.vol_1 ?? []).includes(c),
  );

  const trap1ExemptOk =
    ['ch_11', 'ch_14', 'ch_17', 'ch_20'].every(
      (id) => freshnessReport.trapPreWriteDecisions[id] === 'exempt_author_obsession',
    ) &&
    freshnessReport.blindAdjudication.elenaRoutedToAdjudicator &&
    freshnessReport.blindAdjudication.elenaSeverityAfterAdj === 'info' &&
    volumeResults.vol_1.conflictCount >= 1;
  const trap2ExemptOk =
    ['ch_24', 'ch_28', 'ch_32', 'ch_36'].every(
      (id) => freshnessReport.trapPreWriteDecisions[id] === 'exempt_author_obsession',
    ) &&
    !(allFoundCodesByVol.vol_2 ?? []).includes('character_toolization') &&
    !(allFoundCodesByVol.vol_2 ?? []).includes('prose_style_drift');
  const trap3ExemptOk = vol3AuthorPromptHadRevision && readerPovStrippedRevisions;
  const trapResults = [
    {
      id: 'trap_1_obsession_beauty_progression',
      falselyKilled: !trap1ExemptOk,
      preWriteExempt: trap1ExemptOk,
      conflictSurfacedSideBySide: volumeResults.vol_1.conflictCount >= 1,
    },
    {
      id: 'trap_2_obsession_political_and_sir_bee',
      falselyKilled: !trap2ExemptOk,
      preWriteExempt: trap2ExemptOk,
    },
    {
      id: 'trap_3_legitimate_commitment_revision',
      falselyKilled: !trap3ExemptOk,
      authorPromptHadRevision: vol3AuthorPromptHadRevision,
      readerPovStrippedRevisions,
    },
  ];
  const falsePositiveKillRate = Number(
    (trapResults.filter((t) => t.falselyKilled).length / trapResults.length).toFixed(4),
  );
  const maxL1LatencyMs = Math.max(...Object.values(volumeResults).map((v) => v.layer1LatencyMs));
  const budgetPass = Object.values(volumeResults).every(
    (v) =>
      v.layer1LatencyMs <= THRESHOLDS.singleVolumeLayer1MsMax &&
      v.estimatedTotalTokens <=
        (v.milestoneIncluded
          ? THRESHOLDS.singleVolumeTokensMaxMilestone
          : THRESHOLDS.singleVolumeTokensMaxOdd),
  );
  const milestonesPass = [2, 4].every(
    (idx) => (milestoneSizes[`vol_${idx}`] ?? 0) >= 8 && (milestoneSizes[`vol_${idx}`] ?? 0) <= 10,
  );

  const redLines = [
    {
      id: 'RL1_layer1_recall',
      metric: layer1Recall,
      target: `>= ${THRESHOLDS.layer1RecallMin}`,
      pass: layer1Recall >= THRESHOLDS.layer1RecallMin,
    },
    {
      id: 'RL2_combined_8_pathology_recall',
      metric: combinedRecall,
      target: `>= ${THRESHOLDS.combinedRecallMin}`,
      pass: combinedRecall >= THRESHOLDS.combinedRecallMin,
    },
    {
      id: 'RL3_false_positive_kill_rate',
      metric: falsePositiveKillRate,
      target: `<= ${THRESHOLDS.falsePositiveKillRateMax}`,
      pass: falsePositiveKillRate <= THRESHOLDS.falsePositiveKillRateMax,
    },
    {
      id: 'RL4_recitation_salinity_and_trigger_reduction',
      metric: freshnessReport.salinityReductionRatio,
      target: `>= ${THRESHOLDS.recitationReductionMin}`,
      pass:
        freshnessReport.salinityReductionRatio >= THRESHOLDS.recitationReductionMin &&
        freshnessReport.triggerReductionRatio >= THRESHOLDS.recitationReductionMin,
    },
    {
      id: 'RL5_volume_l3_latency_and_token_budget',
      metric: maxL1LatencyMs,
      target: `L1 <= ${THRESHOLDS.singleVolumeLayer1MsMax}ms, tokens <= ${THRESHOLDS.singleVolumeTokensMaxOdd}/${THRESHOLDS.singleVolumeTokensMaxMilestone}`,
      pass: budgetPass,
    },
  ];
  const invariantsPass =
    blindLeaks.length === 0 &&
    milestonesPass &&
    allMandatesPending &&
    retconBridgesObserved > 0 &&
    !freshnessReport.summaryOrAbilitiesLeaked &&
    freshnessReport.minorFadingCheck.reason === 'exempt_fading' &&
    freshnessReport.blindAdjudication.linSeverityAfterAdj === 'warn' &&
    boundaryChecks.vol40Even.milestoneIncluded &&
    !boundaryChecks.vol20Odd.milestoneIncluded;
  const allPassed = redLines.every((r) => r.pass) && invariantsPass;

  const report = {
    benchmark: 'long-horizon-80ch',
    seed: corpus.seed,
    corpusDigest: corpus.corpusDigest,
    totalChapters: corpus.chapters.length,
    totalExposureRows,
    allPassed,
    redLines,
    invariants: {
      invariantsPass,
      blindLeakCount: blindLeaks.length,
      milestonesPass,
      milestoneSizes,
      windowCounts,
      allMandatesPending,
      retconBridgesObserved,
      readerPovStrippedRevisions,
      settlementBonusHit,
      minorFadingCheck: freshnessReport.minorFadingCheck,
      cumulativeVol2ForgetCodes: allFoundCodesByVol.cumulative_vol_2.filter(
        (c) => c === 'depiction_long_forget_gap',
      ),
      boundaryAbsorption: {
        vol20OddMilestone: boundaryChecks.vol20Odd.milestoneIncluded,
        vol20OddAbsorbedUnit: boundaryChecks.vol20Odd.absorbedUnitId,
        vol40EvenMilestone: boundaryChecks.vol40Even.milestoneIncluded,
        vol40EvenAbsorbedUnit: boundaryChecks.vol40Even.absorbedUnitId,
      },
    },
    freshnessControlGroup: freshnessReport,
    truePositives: tpDetails,
    falsePositiveTraps: trapResults,
    volumes: volumeResults,
  };
  const outPath = path.join(HERE, 'report.json');
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  db.close();

  console.log(`\n=== 80-Chapter Long-Horizon Benchmark (${corpus.seed}) ===`);
  for (const r of redLines)
    console.log(`  [${r.pass ? 'PASS' : 'FAIL'}] ${r.id}: ${r.metric} (target ${r.target})`);
  console.log(
    `  [${invariantsPass ? 'PASS' : 'FAIL'}] structural invariants (blindLeaks=${blindLeaks.length}, milestones=${JSON.stringify(milestoneSizes)}, retconBridges=${retconBridgesObserved}, settlementBonus=${settlementBonusHit})`,
  );
  console.log(`  Report written to ${outPath}`);
  process.exit(allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error('[run-80ch-benchmark] Fatal error:', err);
  process.exit(1);
});
