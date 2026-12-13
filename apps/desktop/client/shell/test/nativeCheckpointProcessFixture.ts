import { openDurableNativeWorkflow } from './durableGatewayNativeWorkflowFixture';
import { nativeCheckpointFacts } from './nativeCheckpointConsumerFixture';
import { RunStateStore } from '@closure/desktop-agent';

interface RecordedCall {
  sys: string;
  firstUserContent: string;
}

/** 链 generate 桩（mirror durableGatewayWorkflowResume.test.ts makeChainRecorder——按 system
 * 段标记返 fixture）+ 记录面：每次调用记 (sys, 首条 user content) 供可观察计数断言。 */
function makeChainRecorder(calls: RecordedCall[]) {
  const draft = {
    title: '第二章 B 城',
    text: '黄昏的荒野上，主角深吸一口气。',
    wordCount: 2800,
    chapterId: 'ep1',
  };
  const review = { verdict: 'pass', summary: '节奏合理', dimensions: [], reasons: [] };
  const route = { decision: 'accept_as_truth', reason: '正文把动机写实了，是升级' };
  const extractor = { storyTime: 5, title: '状态切面', subjects: [], patches: [] };
  const completeness = { findings: [], summary: '无缺漏', degraded: false };
  const storySync = { runId: 'r', chapterId: 'ep1', patches: [], summary: '无可提取' };
  const planReview = { verdict: 'pass', summary: '卡可写', findings: [] };
  return async (_msgs: unknown, sys?: string) => {
    const s = sys ?? '';
    calls.push({ sys: s, firstUserContent: extractFirstUserContent(_msgs) });
    if (s.includes('规划审核'))
      return { content: JSON.stringify(planReview), finishReason: 'stop' };
    if (s.includes('路由判决')) return { content: JSON.stringify(route), finishReason: 'stop' };
    if (s.includes('完整性审核'))
      return { content: JSON.stringify(completeness), finishReason: 'stop' };
    if (s.includes('Reader-Audit') || s.includes('多维度') || s.includes('审核'))
      return { content: JSON.stringify(review), finishReason: 'stop' };
    if (s.includes('状态提取')) return { content: JSON.stringify(extractor), finishReason: 'stop' };
    if (s.includes('story-sync-agent'))
      return { content: JSON.stringify(storySync), finishReason: 'stop' };
    return { content: JSON.stringify(draft), finishReason: 'stop' };
  };
}

function extractFirstUserContent(msgs: unknown): string {
  if (!Array.isArray(msgs) || msgs.length === 0) return '';
  const first = msgs[0] as { content?: unknown } | undefined;
  if (first && typeof first.content === 'string') return first.content;
  if (first && Array.isArray(first.content)) {
    const block = first.content[0] as { text?: unknown } | undefined;
    return typeof block?.text === 'string' ? block.text : '';
  }
  return '';
}

/** draft-writer 调用谓词（mirror durableGatewayWorkflowResume.test.ts isDraftSystem）。 */
function isDraftSystem(sys: string): boolean {
  return (
    !sys.includes('规划审核') &&
    !sys.includes('路由判决') &&
    !sys.includes('Reader-Audit') &&
    !sys.includes('多维度') &&
    !sys.includes('审核') &&
    !sys.includes('完整性审核') &&
    !sys.includes('改稿意图编译器') &&
    !sys.includes('修订编辑') &&
    !sys.includes('状态提取') &&
    !sys.includes('story-sync-agent')
  );
}

function makeInitialArtifacts(): Record<string, unknown> {
  return {
    scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
    chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'REACH_B_CITY_GOAL', tone: '紧张' } },
    settings_context: 'PREFIX_SETTINGS_TEXT',
    promise_registry: { promises: [], beats: [], version: 0 },
  };
}

/** Actual current native workflow/process consumer. Only model replies are scripted. No SQLite writes, synthetic checkpoints or grants. */
export async function runNativeCheckpointProcessPhase(
  root: string,
  phase: 'produce' | 'resume',
  graceful: boolean,
  parentId?: string,
) {
  const calls: RecordedCall[] = [];
  const native = await openDurableNativeWorkflow(
    root,
    makeChainRecorder(calls),
    new RunStateStore(),
  );
  const runtime = native.runtime;
  if (phase === 'produce') {
    const parent = runtime.createSession({ agentName: 'creative-director', projectPath: root });
    const artifacts = makeInitialArtifacts();
    await native.prepare(parent.id, artifacts);
    const summary = await runtime.runChapterChain(parent.id, artifacts, {
      mode: { pauseStages: ['brief'], escalateMode: 'ask' },
    });
    const facts = nativeCheckpointFacts(root, parent.id);
    const snapshot = await runtime.loadChainSnapshotForResume(parent.id, root, facts.run_id);
    if (!snapshot) throw new Error('native paused checkpoint absent');
    const result = {
      producerPid: process.pid,
      parentId: parent.id,
      status: summary.status,
      planCalls: calls.filter((c) => c.sys.includes('规划审核')).length,
      draftCalls: calls.filter((c) => isDraftSystem(c.sys)).length,
      completedNodes: snapshot.completedNodes,
      hasChapterBrief: Boolean(snapshot.artifacts.chapter_brief),
      nativeRunId: facts.run_id,
      originalOperation: facts.operation_json,
      bindingHash: facts.binding_hash,
      revision: facts.revision,
      checkpointStatus: facts.status,
      checkpointUnclaimed: facts.claim_id === null,
      graceful,
    };
    if (graceful) await native.close();
    // crash form intentionally exits with its native host open; the OS/process boundary supplies death.
    return result;
  }
  try {
    if (!parentId) throw new Error('exact parent missing');
    const restored = runtime.getSession(parentId, root);
    const before = nativeCheckpointFacts(root, parentId);
    const snapshot = await runtime.loadChainSnapshotForResume(parentId, root, before.run_id);
    if (!snapshot) throw new Error('native cold checkpoint absent');
    await runtime.claimChapterSnapshotForResume(parentId, root, before.run_id);
    const claimed = nativeCheckpointFacts(root, parentId);
    const summary = await runtime.runChapterChain(parentId, {}, { resume: { fromSnapshot: true } });
    const after = nativeCheckpointFacts(root, parentId);
    let refused = false;
    try {
      await runtime.loadChainSnapshotForResume(parentId, root, before.run_id);
    } catch (error) {
      if (!/native-chapter-checkpoint-(terminal|run-mismatch)/.test(String(error))) throw error;
      refused = true;
    }
    const draft = calls.filter((c) => isDraftSystem(c.sys));
    return {
      consumerPid: process.pid,
      parentRestored: Boolean(restored),
      preResumeCompletedNodes: snapshot.completedNodes,
      nativeRunId: before.run_id,
      originalOperation: before.operation_json,
      bindingHash: before.binding_hash,
      priorRevision: before.revision,
      claimedStatus: claimed.status,
      claimPresent: Boolean(claimed.claim_id),
      status: summary.status,
      planCalls: calls.filter((c) => c.sys.includes('规划审核')).length,
      draftCalls: draft.length,
      goalInDraft: draft.some((c) => c.firstUserContent.includes('REACH_B_CITY_GOAL')),
      finalRevision: after.revision,
      finalStatus: after.status,
      postSealSnapshotNull: refused && after.status === 'terminal',
    };
  } finally {
    await native.close();
  }
}
